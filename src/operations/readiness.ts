import { at, overlaps, peakDemand, textCompare, type Interval } from '../domain.js'
import { Agenda, type ScheduledEvent } from '../planning/agenda.js'
import type { FreightBooking } from './freight.js'
import type { Fitout } from '../turnover/fitout.js'
import { pendingTests } from '../turnover/fitout.js'
import type { Handoff } from '../turnover/handoff.js'
import { activeHolds, type Gate } from '../visitors/gate.js'
import type { OfflineRecord } from '../visitors/offline.js'
import type { Ticket } from '../visitors/tickets.js'
import { ticketTotals } from '../visitors/tickets.js'

interface Snapshot {
  events: ScheduledEvent[]
  handoffs: Map<string, Handoff>
  fitouts: Map<string, Fitout>
  gates: Map<string, Gate>
  freight: FreightBooking[]
  tickets: Ticket[]
  offline: OfflineRecord[]
}

interface Condition {
  code: string
  owner: 'facilities' | 'crew' | 'logistics' | 'gate'
  reference: string
}

function progressFor(agenda: Agenda, event: ScheduledEvent, snapshot: Snapshot, now: number) {
  const { handoffs, fitouts, gates, freight } = snapshot
  const predecessor = agenda.predecessor(snapshot.events, event)
  const previous = predecessor && handoffs.get(predecessor.id)
  const fitout = fitouts.get(event.id)
  const gate = gates.get(event.id)
  const occupancy = ticketTotals(snapshot.tickets, event)
  const unverified = snapshot.offline
    .filter(item => item.eventId === event.id && item.status === 'quarantined')
    .reduce((sum, item) => sum + item.party, 0)
  const releasing = now >= event.teardown.start
  const conditions: Condition[] = []
  if (!releasing) {
    if (predecessor && (previous?.stage !== 'released' || previous.revision !== predecessor.revision ||
        previous.releasedAt === null || previous.releasedAt > now)) {
      conditions.push({ code: 'PRIOR_RELEASE', owner: 'facilities', reference: predecessor.id })
    }
    if (!fitout || fitout.stage === 'waiting') {
      conditions.push({ code: 'FITOUT_NOT_STARTED', owner: 'facilities', reference: event.id })
    } else if (fitout.stage === 'working') {
      const failed = pendingTests(fitout)
      for (const name of failed) conditions.push({ code: 'FITOUT_MEASUREMENT', owner: 'crew', reference: name })
      if (!failed.length) conditions.push({ code: 'FITOUT_ACCEPTANCE', owner: 'facilities', reference: event.id })
    }
    if (gate) {
      for (const hold of activeHolds(gate, now)) {
        conditions.push({ code: 'GATE_HOLD', owner: 'gate', reference: hold.id })
      }
      if (gate.stage === 'locked' && at(event.publicHours, now)) {
        conditions.push({ code: 'GATE_WAITING', owner: 'gate', reference: event.id })
      }
    }
  } else {
    const handoff = handoffs.get(event.id)
    if (handoff?.stage !== 'released') {
      if (occupancy.inside) conditions.push({ code: 'VISITORS_REMAIN', owner: 'gate', reference: event.id })
      if (unverified) conditions.push({ code: 'UNVERIFIED_ADMISSIONS', owner: 'gate', reference: event.id })
      for (const booking of freight) {
        if (booking.eventId === event.id && booking.state === 'inside') {
          conditions.push({ code: 'TRUCK_INSIDE', owner: 'logistics', reference: booking.id })
        }
      }
      for (const item of handoff?.obstructions ?? []) {
        if (item.resolvedAt === null) conditions.push({ code: 'OPEN_OBSTRUCTION', owner: 'facilities', reference: item.id })
      }
      conditions.push({ code: 'ZONE_NOT_RELEASED', owner: 'facilities', reference: event.id })
    }
  }
  const latestPreparation = event.publicHours.start
  const plannedRelease = event.teardown.end
  return {
    eventId: event.id,
    title: event.title,
    zoneId: event.zoneId,
    publicHours: event.publicHours,
    conditions,
    readiness: conditions.length ? 'attention' : 'clear',
    overdue: conditions.length > 0 && (releasing ? now >= plannedRelease : now >= latestPreparation),
    inside: occupancy.inside,
    unverified,
  }
}

function dockForecast(agenda: Agenda, window: Interval, bookings: FreightBooking[]) {
  return agenda.site.docks.map(dock => {
    const list = bookings.filter(item => item.dockId === dock.id)
    const recordedInside = list.filter(item => item.state === 'inside')
    const queued = list.filter(item => item.state === 'reserved' && overlaps(item, window))
    const overdueVehicles = recordedInside.filter(item => item.end <= window.start)
    const reservations = [...queued, ...recordedInside].map(item => ({
      key: item.id,
      start: item.start,
      end: item.state === 'inside' ? Math.max(item.end, window.start + 1) : item.end,
      demand: item.bays,
    }))
    return {
      dockId: dock.id,
      capacity: dock.capacity,
      insideBays: recordedInside.reduce((sum, item) => sum + item.bays, 0),
      plannedPeak: peakDemand(reservations, window),
      due: queued.filter(item => at(item, window.start)).map(item => item.id).sort(textCompare),
      overdueVehicles: overdueVehicles.map(item => item.id).sort(textCompare),
      laterBookings: queued.filter(item => item.start > window.start)
        .sort((a, b) => a.start - b.start || textCompare(a.id, b.id))
        .map(({ id, start, end, bays }) => ({ id, start, end, bays })),
    }
  })
}

export function operationsBoard(agenda: Agenda, snapshot: Snapshot, now: number, horizon: number) {
  const items = agenda.scheduled(snapshot.events, now, horizon)
  // Late cleanup can hold the next event even when this event fell off the timetable.
  const late = snapshot.events.filter(event => event.state === 'scheduled' && event.teardown.end <= now &&
    snapshot.handoffs.get(event.id)?.stage !== 'released')
  const active = [...items, ...late].sort((a, b) => a.setup.start - b.setup.start || textCompare(a.id, b.id))
  return {
    asOf: now,
    horizon,
    activities: active.map(event => progressFor(agenda, event, snapshot, now)),
    docks: dockForecast(agenda, { start: now, end: now + horizon }, snapshot.freight),
  }
}

