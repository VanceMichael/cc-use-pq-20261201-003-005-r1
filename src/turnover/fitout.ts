import { BusinessError, clock, identifier, label, quantity, requireCondition } from '../domain.js'
import type { ScheduledEvent } from '../planning/agenda.js'
import { roleIs, type Operator } from './handoff.js'

export const fitoutTests = ['power', 'layout', 'egress'] as const
export type FitoutTest = typeof fitoutTests[number]

type Report =
  | { type: 'power'; measuredWatts: number; circuit: string }
  | { type: 'layout'; installedPlaces: number; reference: string }
  | { type: 'egress'; clear: boolean; inspection: string }

interface Inspection {
  report: Report
  actor: string
  minute: number
  result: 'pass' | 'fail'
}

export interface Fitout {
  id: string
  revision: number
  stage: 'waiting' | 'working' | 'accepted'
  startedAt: number | null
  acceptedAt: number | null
  acceptedBy: string | null
  lastAction: number | null
  inspections: Inspection[]
}

export type FitoutReport = Report

export function freshFitout(event: ScheduledEvent): Fitout {
  return { id: event.id, revision: event.revision, stage: 'waiting', startedAt: null,
    lastAction: null, acceptedAt: null, acceptedBy: null, inspections: [] }
}

function consistent(record: Fitout, event: ScheduledEvent, minute: number): void {
  clock(minute)
  requireCondition(record.id === event.id && record.revision === event.revision && event.state === 'scheduled',
    'STALE_FITOUT', 'Fit-out belongs to another event revision')
  requireCondition(record.lastAction === null || minute >= record.lastAction, 'OUT_OF_ORDER', 'Fit-out cannot be backdated')
}

export function startFitout(record: Fitout, event: ScheduledEvent, actor: Operator, minute: number,
  previous: string | null): Fitout {
  roleIs(actor, 'facilities')
  consistent(record, event, minute)
  requireCondition(record.stage === 'waiting', 'FITOUT_STARTED', 'Fit-out has already started')
  requireCondition(minute >= event.setup.start && minute < event.publicHours.end,
    'FITOUT_WINDOW', 'Work is outside the event setup and public window')
  if (previous) throw new BusinessError('TURNOVER_PENDING', 'The prior event has not released the zone', { previous })
  return { ...record, stage: 'working', startedAt: minute, lastAction: minute }
}

function normalizeReport(report: Report, event: ScheduledEvent, actor: Operator): [Report, boolean] {
  switch (report.type) {
    case 'power': {
      roleIs(actor, 'electrical')
      const measuredWatts = quantity(report.measuredWatts, 'measured watts', 0)
      return [{ type: 'power', measuredWatts, circuit: identifier(report.circuit) }, measuredWatts <= event.watts]
    }
    case 'layout': {
      roleIs(actor, 'facilities')
      const installedPlaces = quantity(report.installedPlaces, 'installed places', 0)
      return [{ type: 'layout', installedPlaces, reference: label(report.reference) }, installedPlaces === event.audienceLimit]
    }
    case 'egress':
      roleIs(actor, 'inspector')
      return [{ type: 'egress', clear: report.clear, inspection: label(report.inspection) }, report.clear]
  }
}

export function logReport(record: Fitout, event: ScheduledEvent, actor: Operator,
  minute: number, report: Report): Fitout {
  consistent(record, event, minute)
  requireCondition(record.stage === 'working', 'FITOUT_NOT_WORKING', 'Fit-out is not in progress')
  const [clean, passed] = normalizeReport(report, event, actor)
  return { ...record, lastAction: minute, inspections: [...record.inspections,
    { report: clean, result: passed ? 'pass' : 'fail', actor: actor.id, minute }] }
}

export function pendingTests(record: Fitout): FitoutTest[] {
  const active = new Map<FitoutTest, Inspection>()
  for (const evidence of record.inspections) active.set(evidence.report.type, evidence)
  return fitoutTests.filter(type => active.get(type)?.result !== 'pass')
}

export function acceptFitout(record: Fitout, event: ScheduledEvent, actor: Operator, minute: number): Fitout {
  roleIs(actor, 'inspector')
  consistent(record, event, minute)
  requireCondition(record.stage === 'working', 'FITOUT_NOT_WORKING', 'Fit-out is not in progress')
  const missing = pendingTests(record)
  if (missing.length) throw new BusinessError('FITOUT_TESTS_PENDING', 'Unresolved commissioning tests', { missing })
  return { ...record, stage: 'accepted', acceptedAt: minute, acceptedBy: actor.id, lastAction: minute }
}

