import { BusinessError, clock, identifier, label, quantity, requireCondition, textCompare } from '../domain.js'
import type { ScheduledEvent } from '../planning/agenda.js'
import { roleIs, type Operator } from '../turnover/handoff.js'
import type { Gate } from './gate.js'
import type { Ticket } from './tickets.js'

export interface OfflineGrant {
  id: string
  eventId: string
  revision: number
  checkpoint: string
  quota: number
  used: number
  state: 'active' | 'recalled'
  issuedBy: string
  issuedAt: number
  recalledBy: string | null
  recalledAt: number | null
}

export interface GrantInput {
  id: string
  eventId: string
  checkpoint: string
  quota: number
}

export interface OfflineEntry {
  recordId: string
  ticketId: string
  party: number
  localMinute: number | null
}

export type RecordStatus = 'confirmed' | 'duplicate' | 'rejected' | 'quarantined'

export interface OfflineRecord {
  id: string
  eventId: string
  grantId: string
  checkpoint: string
  recordId: string
  ticketId: string
  party: number
  localMinute: number | null
  status: RecordStatus
  reason: string | null
  detail: unknown
  insideRisk: boolean
  receivedAt: number
  receivedBy: string
  resolvedBy: string | null
  resolvedAt: number | null
  resolution: string | null
}

export interface Verdict {
  status: RecordStatus
  reason: string | null
  detail: unknown
  insideRisk: boolean
}

export function recordKey(grantId: string, recordId: string): string {
  return grantId + '.' + identifier(recordId, 'record id')
}

export function reservedOutstanding(grants: Iterable<OfflineGrant>, eventId: string): number {
  let total = 0
  for (const grant of grants) {
    if (grant.eventId === eventId && grant.state === 'active') total += Math.max(0, grant.quota - grant.used)
  }
  return total
}

export function unverifiedCount(records: Iterable<OfflineRecord>, eventId: string): number {
  let total = 0
  for (const record of records) {
    if (record.eventId === eventId && record.status === 'quarantined') total += record.party
  }
  return total
}

export function issueGrant(event: ScheduledEvent, actor: Operator, input: GrantInput, minute: number,
  grants: Iterable<OfflineGrant>, inside: number): OfflineGrant {
  roleIs(actor, 'facilities')
  clock(minute)
  requireCondition(event.state === 'scheduled' && input.eventId === event.id, 'BAD_EVENT', 'Event is not scheduled')
  const all = [...grants]
  const id = identifier(input.id, 'grant id')
  requireCondition(!all.some(grant => grant.id === id), 'GRANT_EXISTS', 'Grant identifier already exists')
  const checkpoint = identifier(input.checkpoint, 'checkpoint')
  requireCondition(!all.some(grant => grant.eventId === event.id && grant.checkpoint === checkpoint && grant.state === 'active'),
    'CHECKPOINT_RESERVED', 'Checkpoint already holds an active grant')
  const quota = quantity(input.quota, 'offline quota', 1, 100_000)
  const reserved = reservedOutstanding(all, event.id)
  if (inside + reserved + quota > event.audienceLimit) {
    throw new BusinessError('OFFLINE_CAPACITY', 'Audience limit cannot cover the reserved offline quota',
      { inside, reserved, audienceLimit: event.audienceLimit })
  }
  return {
    id, eventId: event.id, revision: event.revision, checkpoint, quota, used: 0,
    state: 'active', issuedBy: actor.id, issuedAt: minute, recalledBy: null, recalledAt: null,
  }
}

export function recallGrant(grant: OfflineGrant, actor: Operator, minute: number): OfflineGrant {
  roleIs(actor, 'facilities')
  clock(minute)
  requireCondition(grant.state === 'active', 'GRANT_NOT_ACTIVE', 'Grant is no longer active')
  requireCondition(minute >= grant.issuedAt, 'OUT_OF_ORDER', 'Recall precedes the grant')
  return { ...grant, state: 'recalled', recalledAt: minute, recalledBy: actor.id }
}

function stoppedAt(gate: Gate, grant: OfflineGrant, minute: number): string | null {
  for (const hold of gate.holds) {
    if (hold.openedAt <= minute && (hold.closedAt === null || minute < hold.closedAt)) return 'DURING_STOP'
  }
  if (grant.recalledAt !== null && minute >= grant.recalledAt) return 'AFTER_RECALL'
  if (gate.closedAt !== null && minute >= gate.closedAt) return 'AFTER_CLOSE'
  return null
}

function stopKnownBy(gate: Gate, grant: OfflineGrant, minute: number): boolean {
  return (grant.recalledAt !== null && grant.recalledAt <= minute) ||
    (gate.closedAt !== null && gate.closedAt <= minute) ||
    gate.holds.some(hold => hold.openedAt <= minute)
}

export function classify(entry: OfflineEntry, grant: OfflineGrant, event: ScheduledEvent, gate: Gate,
  ticket: Ticket | undefined, records: Iterable<OfflineRecord>, inside: number, receivedAt: number): Verdict {
  const reject = (reason: string, insideRisk = false): Verdict => ({ status: 'rejected', reason, detail: null, insideRisk })
  if (!ticket || ticket.eventId !== event.id) return reject('UNKNOWN_TICKET')
  if (ticket.eventRevision !== event.revision) return reject('STALE_TICKET')
  if (entry.party !== ticket.party) return reject('PARTY_MISMATCH')
  if (ticket.state === 'void') return reject('VOID_TICKET')
  if (ticket.state !== 'issued') {
    const holder = [...records].find(record => record.ticketId === ticket.id && record.status === 'confirmed')
    return {
      status: 'duplicate', reason: 'ALREADY_ADMITTED', insideRisk: false,
      detail: { enteredAt: ticket.enteredAt, source: holder ? holder.checkpoint : 'online' },
    }
  }
  const local = entry.localMinute
  if (local !== null && (local < grant.issuedAt || local < ticket.issuedAt || local > receivedAt)) {
    return { status: 'quarantined', reason: 'LOCAL_TIME_IMPLAUSIBLE', detail: { localMinute: local }, insideRisk: true }
  }
  if (local === null) {
    if (stopKnownBy(gate, grant, receivedAt)) {
      return { status: 'quarantined', reason: 'STOP_TIMING_UNKNOWN', detail: null, insideRisk: true }
    }
  } else {
    const stop = stoppedAt(gate, grant, local)
    if (stop) return { status: 'rejected', reason: stop, detail: { localMinute: local }, insideRisk: true }
  }
  if (grant.used + ticket.party > grant.quota) {
    return { status: 'quarantined', reason: 'OVER_QUOTA',
      detail: { remaining: Math.max(0, grant.quota - grant.used) }, insideRisk: true }
  }
  if (inside + ticket.party > event.audienceLimit) {
    return { status: 'quarantined', reason: 'OVER_CAPACITY', detail: { audienceLimit: event.audienceLimit }, insideRisk: true }
  }
  return { status: 'confirmed', reason: null, detail: null, insideRisk: false }
}

export function settleRecord(record: OfflineRecord, actor: Operator, decision: 'confirm' | 'reject',
  note: string, minute: number): OfflineRecord {
  roleIs(actor, 'facilities')
  clock(minute)
  requireCondition(record.status === 'quarantined', 'NOT_QUARANTINED', 'Only a quarantined record awaits a decision')
  requireCondition(minute >= record.receivedAt, 'OUT_OF_ORDER', 'Decision precedes the upload')
  return {
    ...record, status: decision === 'confirm' ? 'confirmed' : 'rejected',
    resolvedBy: actor.id, resolvedAt: minute, resolution: label(note),
  }
}

export function reconciliation(grants: Iterable<OfflineGrant>, records: Iterable<OfflineRecord>,
  event: ScheduledEvent) {
  const mine = [...grants].filter(grant => grant.eventId === event.id)
    .sort((a, b) => textCompare(a.id, b.id))
  const entries = [...records].filter(record => record.eventId === event.id)
    .sort((a, b) => a.receivedAt - b.receivedAt || textCompare(a.id, b.id))
  return {
    reserved: reservedOutstanding(mine, event.id),
    unverified: unverifiedCount(entries, event.id),
    grants: mine.map(grant => ({
      id: grant.id, checkpoint: grant.checkpoint, quota: grant.quota, used: grant.used,
      remaining: Math.max(0, grant.quota - grant.used), state: grant.state,
      issuedAt: grant.issuedAt, recalledAt: grant.recalledAt,
    })),
    records: entries.map(record => ({
      id: record.id, recordId: record.recordId, checkpoint: record.checkpoint, ticket: record.ticketId,
      party: record.party, localMinute: record.localMinute, status: record.status, reason: record.reason,
      detail: record.detail, insideRisk: record.insideRisk, receivedAt: record.receivedAt,
      resolvedBy: record.resolvedBy, resolvedAt: record.resolvedAt, resolution: record.resolution,
    })),
  }
}
