import { BusinessError, clock, identifier, label, requireCondition, requireItem, textCompare } from '../domain.js'
import type { ScheduledEvent } from '../planning/agenda.js'

export const steps = ['clear', 'clean', 'isolate', 'inspect'] as const
export type Step = typeof steps[number]
export const roles = ['organizer', 'logistics', 'facilities', 'electrical', 'inspector', 'gate'] as const
export type Role = typeof roles[number]

export interface Operator {
  id: string
  role: Role
}

export interface Check {
  step: Step
  actor: string
  minute: number
  receipt: string
}

export interface Obstruction {
  id: string
  description: string
  raisedBy: string
  raisedAt: number
  resolvedAt: number | null
  resolvedBy: string | null
}

export interface Handoff {
  eventId: string
  revision: number
  previousEventId: string | null
  stage: 'waiting' | 'working' | 'released'
  checks: Check[]
  obstructions: Obstruction[]
  startedAt: number | null
  releasedAt: number | null
  lastAction: number | null
}

const staff: Record<Step, Role> = {
  clear: 'logistics',
  clean: 'facilities',
  isolate: 'electrical',
  inspect: 'inspector',
}

const dependencies: Record<Step, readonly Step[]> = {
  clear: [],
  clean: ['clear'],
  isolate: ['clear'],
  inspect: ['clean', 'isolate'],
}

export function roleIs(actor: Operator, ...allowed: Role[]): void {
  identifier(actor.id, 'operator')
  requireCondition(allowed.includes(actor.role), 'ROLE_REQUIRED', 'Operator lacks the required role')
}

export function newHandoff(event: ScheduledEvent, predecessor: ScheduledEvent | undefined): Handoff {
  return {
    eventId: event.id, revision: event.revision, previousEventId: predecessor?.id ?? null, stage: 'waiting',
    checks: [], obstructions: [], startedAt: null, releasedAt: null, lastAction: null,
  }
}

function chronological(record: Handoff, minute: number): void {
  clock(minute)
  requireCondition(record.lastAction === null || minute >= record.lastAction, 'OUT_OF_ORDER', 'An action cannot precede a logged action')
}

function verifyVersion(record: Handoff, event: ScheduledEvent): void {
  requireCondition(event.state === 'scheduled' && record.eventId === event.id && record.revision === event.revision,
    'STALE_HANDOFF', 'Handoff belongs to a different schedule revision')
}

export function begin(record: Handoff, event: ScheduledEvent, actor: Operator, minute: number): Handoff {
  roleIs(actor, 'facilities')
  verifyVersion(record, event)
  chronological(record, minute)
  requireCondition(record.stage === 'waiting', 'HANDOFF_STARTED', 'Handoff already started')
  requireCondition(minute >= event.teardown.start, 'TOO_EARLY', 'Public hours have not cleared')
  return { ...record, stage: 'working', startedAt: minute, lastAction: minute }
}

export function addCheck(record: Handoff, event: ScheduledEvent, actor: Operator, step: Step,
  minute: number, receipt: string): Handoff {
  requireCondition(steps.includes(step), 'BAD_STEP', 'Unknown handoff step')
  roleIs(actor, staff[step])
  verifyVersion(record, event)
  chronological(record, minute)
  requireCondition(record.stage === 'working', 'HANDOFF_NOT_WORKING', 'Handoff is not in progress')
  requireCondition(!record.checks.some(check => check.step === step), 'CHECK_EXISTS', 'Step is already signed')
  requireCondition(!record.checks.some(check => check.receipt === receipt), 'RECEIPT_REUSED', 'Evidence receipt is already in use')
  const present = new Set(record.checks.map(check => check.step))
  const missing = dependencies[step].filter(dependency => !present.has(dependency))
  if (missing.length) throw new BusinessError('PREREQUISITES', 'Handoff steps are missing', { missing })
  if (step === 'inspect') {
    requireCondition(!record.obstructions.some(entry => entry.resolvedAt === null), 'OPEN_OBSTRUCTION', 'Resolve obstructions before inspection')
    requireCondition(!record.checks.some(check => check.actor === actor.id), 'INDEPENDENT_INSPECTION', 'Inspector must differ from prior signers')
  }
  return {
    ...record,
    lastAction: minute,
    checks: [...record.checks, { step, actor: actor.id, minute, receipt: identifier(receipt, 'receipt') }],
  }
}

export function raiseObstruction(record: Handoff, event: ScheduledEvent, actor: Operator, minute: number,
  id: string, description: string): Handoff {
  roleIs(actor, 'logistics', 'facilities', 'electrical', 'inspector')
  verifyVersion(record, event)
  chronological(record, minute)
  requireCondition(record.stage === 'working', 'HANDOFF_NOT_WORKING', 'Handoff is not in progress')
  requireCondition(!record.obstructions.some(item => item.id === id), 'OBSTRUCTION_EXISTS', 'Obstruction already logged')
  return {
    ...record,
    checks: record.checks.filter(check => check.step !== 'inspect'),
    lastAction: minute,
    obstructions: [...record.obstructions, {
      id: identifier(id), description: label(description), raisedBy: actor.id, raisedAt: minute,
      resolvedAt: null, resolvedBy: null,
    }],
  }
}

export function resolveObstruction(record: Handoff, event: ScheduledEvent, actor: Operator, minute: number,
  id: string): Handoff {
  roleIs(actor, 'facilities')
  verifyVersion(record, event)
  chronological(record, minute)
  requireCondition(record.stage === 'working', 'HANDOFF_NOT_WORKING', 'Handoff is not in progress')
  const obstruction = record.obstructions.find(item => item.id === id)
  requireCondition(obstruction, 'UNKNOWN_OBSTRUCTION', 'Obstruction is absent')
  requireCondition(obstruction.resolvedAt === null, 'OBSTRUCTION_RESOLVED', 'Obstruction already resolved')
  return {
    ...record, lastAction: minute,
    obstructions: record.obstructions.map(item => item.id === id ? { ...item, resolvedAt: minute, resolvedBy: actor.id } : item),
  }
}

export function release(record: Handoff, event: ScheduledEvent, actor: Operator, minute: number,
  trucksStillInside: string[], attendance: number): Handoff {
  roleIs(actor, 'facilities')
  verifyVersion(record, event)
  chronological(record, minute)
  requireCondition(record.stage === 'working', 'HANDOFF_NOT_WORKING', 'Handoff is not in progress')
  if (trucksStillInside.length || attendance > 0) {
    throw new BusinessError('OCCUPANTS_REMAIN', 'The zone still contains tracked occupants', { trucksStillInside, attendance })
  }
  const missing = steps.filter(step => !record.checks.some(check => check.step === step))
  if (missing.length) throw new BusinessError('CHECKS_MISSING', 'Handoff cannot be released', { missing })
  requireCondition(!record.obstructions.some(entry => entry.resolvedAt === null), 'OPEN_OBSTRUCTION', 'Resolve obstructions before release')
  return { ...record, stage: 'released', releasedAt: minute, lastAction: minute }
}

export function clearance(handoffs: Map<string, Handoff>, event: ScheduledEvent,
  predecessor: ScheduledEvent | undefined, minute: number): string | null {
  if (!predecessor) return null
  const previous = requireItem(handoffs, predecessor.id, 'Predecessor handoff')
  if (previous.stage !== 'released' || previous.revision !== predecessor.revision ||
    previous.releasedAt === null || previous.releasedAt > minute) {
    return predecessor.id
  }
  const inPlan = requireItem(handoffs, event.id, 'Event handoff')
  requireCondition(inPlan.previousEventId === predecessor.id, 'STALE_PREDECESSOR', 'Schedule and handoff disagree')
  return null
}

export function linkHandoffs(handoffs: Map<string, Handoff>, ordered: ScheduledEvent[]): void {
  const sorted = [...ordered].sort((a, b) =>
    a.zoneId.localeCompare(b.zoneId) || a.setup.start - b.setup.start || textCompare(a.id, b.id))
  const last = new Map<string, ScheduledEvent>()
  for (const event of sorted) {
    if (event.state !== 'scheduled') continue
    const previousEventId = last.get(event.zoneId)?.id ?? null
    const record = handoffs.get(event.id)
    if (!record || record.revision !== event.revision) {
      handoffs.set(event.id, newHandoff(event, last.get(event.zoneId)))
    } else if (record.previousEventId !== previousEventId) {
      requireCondition(record.stage === 'waiting', 'HANDOFF_LINK_LOCKED', 'Cannot change the predecessor of an active handoff')
      handoffs.set(event.id, { ...record, previousEventId })
    }
    last.set(event.zoneId, event)
  }
}

