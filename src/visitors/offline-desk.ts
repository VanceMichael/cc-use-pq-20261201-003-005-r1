import { BusinessError, identifier, requireCondition, textCompare } from '../domain.js'
import { type Action, VenueState } from '../service-state.js'
import type { ReadView } from '../storage/ledger.js'
import { roleIs } from '../turnover/handoff.js'
import {
  classify, issueGrant, recallGrant, recordKey, settleRecord,
  type GrantInput, type OfflineEntry, type OfflineGrant, type OfflineRecord,
} from './offline.js'
import { admit, ticketTotals, type Ticket } from './tickets.js'

export interface SyncInput {
  grantId: string
  records: OfflineEntry[]
}

export interface ResolveInput {
  grantId: string
  recordId: string
  decision: 'confirm' | 'reject'
  note: string
}

export function requireGrant(db: ReadView, id: string): OfflineGrant {
  const grant = db.get<OfflineGrant>('grants', identifier(id, 'grant id'))
  if (!grant) throw new BusinessError('UNKNOWN_GRANT', 'Offline grant does not exist', { id })
  return grant
}

export function pendingFor(records: Iterable<OfflineRecord>, eventId: string, ticketId: string): OfflineRecord[] {
  return [...records]
    .filter(item => item.eventId === eventId && item.ticketId === ticketId && item.status === 'quarantined')
    .sort((a, b) => a.receivedAt - b.receivedAt || textCompare(a.id, b.id))
}

export class OfflineDesk {
  constructor(private readonly service: VenueState) {}

  grant(action: Action, input: GrantInput) {
    return this.service.run(action, 'offline-grant', input, db => {
      const event = this.service.event(db, input.eventId)
      const totals = ticketTotals(db.list<Ticket>('tickets').values(), event)
      const grant = issueGrant(event, action.actor, input, action.minute,
        db.list<OfflineGrant>('grants').values(), totals.inside)
      db.emit('offline.grant-issued', event.id,
        { grant: grant.id, checkpoint: grant.checkpoint, quota: grant.quota })
      return db.set('grants', grant.id, grant)
    })
  }

  recall(action: Action, grantId: string) {
    return this.service.run(action, 'offline-recall', { grantId }, db => {
      const grant = requireGrant(db, grantId)
      const next = recallGrant(grant, action.actor, action.minute)
      db.emit('offline.grant-recalled', grant.eventId,
        { grant: grant.id, checkpoint: grant.checkpoint, freed: Math.max(0, grant.quota - grant.used) })
      return db.set('grants', grant.id, next)
    })
  }

  sync(action: Action, input: SyncInput) {
    roleIs(action.actor, 'gate')
    return this.service.run(action, 'offline-sync', input, db => {
      const stored = requireGrant(db, input.grantId)
      const event = this.service.event(db, stored.eventId)
      requireCondition(event.state === 'scheduled' && stored.revision === event.revision,
        'STALE_GRANT', 'Grant belongs to a different event revision')
      const gate = this.service.gate(db, event)
      const tickets = db.list<Ticket>('tickets')
      const records = db.list<OfflineRecord>('offlineRecords')
      let grant = stored
      let inside = ticketTotals(tickets.values(), event).inside
      const outcomes = []
      for (const entry of input.records) {
        const key = recordKey(grant.id, entry.recordId)
        const existing = records.get(key)
        if (existing) {
          const mismatch = existing.ticketId !== entry.ticketId || existing.party !== entry.party ||
            existing.localMinute !== entry.localMinute
          if (mismatch) {
            db.emit('offline.record-mismatch', event.id, { record: key, ticket: existing.ticketId })
          }
          outcomes.push({ recordId: entry.recordId, status: existing.status, reason: existing.reason,
            replayed: true, mismatch })
          continue
        }
        const ticket = tickets.get(entry.ticketId)
        const verdict = classify(entry, grant, event, gate, ticket, records.values(), inside, action.minute)
        const record: OfflineRecord = {
          id: key, eventId: event.id, grantId: grant.id, checkpoint: grant.checkpoint,
          recordId: entry.recordId, ticketId: entry.ticketId, party: entry.party,
          localMinute: entry.localMinute, status: verdict.status, reason: verdict.reason,
          detail: verdict.detail, insideRisk: verdict.insideRisk,
          receivedAt: action.minute, receivedBy: action.actor.id,
          resolvedBy: null, resolvedAt: null, resolution: null,
        }
        if (record.status === 'confirmed' && ticket) {
          const next = admit(ticket, event, record.localMinute ?? action.minute)
          tickets.set(ticket.id, next)
          db.set('tickets', ticket.id, next)
          inside += ticket.party
          grant = { ...grant, used: grant.used + ticket.party }
        }
        records.set(key, record)
        db.set('offlineRecords', key, record)
        db.emit('offline.record-' + record.status, event.id,
          { record: key, ticket: record.ticketId, party: record.party, reason: record.reason })
        outcomes.push({ recordId: entry.recordId, status: record.status, reason: record.reason,
          replayed: false, mismatch: false })
      }
      db.set('grants', grant.id, grant)
      return { grant, outcomes }
    })
  }

  resolve(action: Action, input: ResolveInput) {
    return this.service.run(action, 'offline-resolve', input, db => {
      const grant = requireGrant(db, input.grantId)
      const event = this.service.event(db, grant.eventId)
      const key = recordKey(grant.id, input.recordId)
      const stored = db.get<OfflineRecord>('offlineRecords', key)
      if (!stored) throw new BusinessError('UNKNOWN_RECORD', 'Offline record does not exist', { id: key })
      const settled = settleRecord(stored, action.actor, input.decision, input.note, action.minute)
      let record = settled
      let nextGrant = grant
      if (input.decision === 'confirm') {
        const ticket = db.get<Ticket>('tickets', settled.ticketId)
        requireCondition(ticket && ticket.eventRevision === event.revision,
          'STALE_TICKET', 'Ticket does not match the current event')
        if (ticket.state === 'issued') {
          const totals = ticketTotals(db.list<Ticket>('tickets').values(), event)
          requireCondition(totals.inside + ticket.party <= event.audienceLimit,
            'AUDIENCE_OVERFLOW', 'Audience limit exceeded')
          const minute = settled.localMinute !== null && settled.localMinute >= ticket.issuedAt &&
            settled.localMinute <= action.minute ? settled.localMinute : action.minute
          db.set('tickets', ticket.id, admit(ticket, event, minute))
          nextGrant = { ...grant, used: grant.used + ticket.party }
          db.set('grants', grant.id, nextGrant)
        } else {
          record = { ...settled, status: 'duplicate', reason: 'ALREADY_ADMITTED' }
        }
      }
      db.emit('offline.record-resolved', event.id,
        { record: record.id, decision: input.decision, status: record.status })
      db.set('offlineRecords', record.id, record)
      return { record, grant: nextGrant }
    })
  }
}
