import { at, BusinessError, clock, identifier, label, requireCondition, textCompare } from '../domain.js'
import type { ScheduledEvent } from '../planning/agenda.js'
import { roleIs, type Operator } from '../turnover/handoff.js'

export interface Hold {
  id: string
  reason: string
  createdBy: string
  openedAt: number
  closedBy: string | null
  closedAt: number | null
}

export interface Gate {
  eventId: string
  revision: number
  stage: 'locked' | 'open' | 'closed'
  openedAt: number | null
  closedAt: number | null
  holds: Hold[]
  lastAction: number | null
}

export interface GateDecision {
  allowed: boolean
  reasons: string[]
}

export function newGate(event: ScheduledEvent): Gate {
  return { eventId: event.id, revision: event.revision, stage: 'locked', holds: [],
    openedAt: null, closedAt: null, lastAction: null }
}

function clockGate(gate: Gate, event: ScheduledEvent, minute: number) {
  clock(minute)
  requireCondition(gate.eventId === event.id && gate.revision === event.revision && event.state === 'scheduled',
    'STALE_GATE', 'Gate belongs to a different event revision')
  requireCondition(gate.lastAction === null || minute >= gate.lastAction, 'OUT_OF_ORDER', 'Gate action predates the previous action')
}

export function activeHolds(gate: Gate, minute: number): Hold[] {
  clock(minute)
  return gate.holds.filter(item => item.openedAt <= minute && (item.closedAt === null || minute < item.closedAt))
    .sort((a, b) => textCompare(a.id, b.id))
}

export function hold(gate: Gate, event: ScheduledEvent, actor: Operator, id: string, reason: string, minute: number): Gate {
  roleIs(actor, 'facilities', 'gate')
  clockGate(gate, event, minute)
  requireCondition(gate.stage !== 'closed', 'GATE_CLOSED', 'Closed event cannot be held')
  requireCondition(!gate.holds.some(item => item.id === id), 'DUPLICATE_HOLD', 'Hold already exists')
  return { ...gate, lastAction: minute, holds: [...gate.holds, {
    id: identifier(id), reason: label(reason), createdBy: actor.id, openedAt: minute, closedBy: null, closedAt: null,
  }] }
}

export function lift(gate: Gate, event: ScheduledEvent, actor: Operator, id: string, minute: number): Gate {
  roleIs(actor, 'facilities')
  clockGate(gate, event, minute)
  const item = gate.holds.find(entry => entry.id === id)
  requireCondition(item && item.closedAt === null, 'NO_ACTIVE_HOLD', 'No active hold with that id')
  return { ...gate, lastAction: minute, holds: gate.holds.map(entry =>
    entry.id === id ? { ...entry, closedAt: minute, closedBy: actor.id } : entry) }
}

function publicRestrictions(gate: Gate, event: ScheduledEvent, previous: string | null, minute: number): string[] {
  const reasons: string[] = []
  if (event.state !== 'scheduled' || gate.revision !== event.revision) reasons.push('EVENT_UNAVAILABLE')
  if (!at(event.publicHours, minute)) reasons.push('OUTSIDE_PUBLIC_HOURS')
  if (previous) reasons.push('TURNOVER_PENDING')
  if (activeHolds(gate, minute).length) reasons.push('SAFETY_HOLD')
  return reasons
}

export function open(gate: Gate, event: ScheduledEvent, actor: Operator, previous: string | null, minute: number): Gate {
  roleIs(actor, 'gate')
  clockGate(gate, event, minute)
  requireCondition(gate.stage === 'locked', 'GATE_ALREADY_CHANGED', 'Only a locked gate can open')
  const reasons = publicRestrictions(gate, event, previous, minute)
  if (reasons.length) throw new BusinessError('OPEN_BLOCKED', 'Public gate cannot open', { reasons })
  return { ...gate, stage: 'open', openedAt: minute, lastAction: minute }
}

export function close(gate: Gate, event: ScheduledEvent, actor: Operator, minute: number): Gate {
  roleIs(actor, 'gate')
  clockGate(gate, event, minute)
  requireCondition(gate.stage === 'open', 'GATE_NOT_OPEN', 'Gate is not open')
  return { ...gate, stage: 'closed', closedAt: minute, lastAction: minute }
}

export function admission(gate: Gate, event: ScheduledEvent, previous: string | null, minute: number): GateDecision {
  clock(minute)
  const reasons = publicRestrictions(gate, event, previous, minute)
  if (gate.openedAt === null || minute < gate.openedAt ||
      (gate.closedAt !== null && minute >= gate.closedAt)) reasons.push('GATE_NOT_OPEN')
  return { allowed: reasons.length === 0, reasons }
}

