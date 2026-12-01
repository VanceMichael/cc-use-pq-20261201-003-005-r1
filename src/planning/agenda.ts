import { at, BusinessError, clock, contains, identifier, interval, label, overlaps, peakDemand,
  quantity, requireCondition, requireItem, textCompare, unique, type Interval, type Reservation } from '../domain.js'

export const zonesKinds = ['hall', 'outdoor', 'court'] as const
export type ZoneKind = typeof zonesKinds[number]
export const eventKinds = ['fair', 'concert', 'sport', 'conference'] as const
export type EventKind = typeof eventKinds[number]

export interface Zone {
  id: string
  name: string
  kind: ZoneKind
  personLimit: number
  dock: string
  crewPool: string
  powerBus: string
}

export interface ResourcePool {
  id: string
  capacity: number
}

export interface Site {
  zones: Zone[]
  docks: ResourcePool[]
  crewPools: ResourcePool[]
  powerBuses: ResourcePool[]
}

export interface EventProposal {
  id: string
  title: string
  kind: EventKind
  zoneId: string
  organizerId: string
  setup: Interval
  publicHours: Interval
  teardown: Interval
  audienceLimit: number
  crew: number
  watts: number
}

export interface ScheduledEvent extends EventProposal {
  revision: number
  state: 'scheduled' | 'cancelled'
}

export interface Closure extends Interval {
  id: string
  zoneId: string
  reason: string
}

const allowedZones: Record<EventKind, readonly ZoneKind[]> = {
  fair: ['hall', 'outdoor'],
  concert: ['hall', 'outdoor'],
  sport: ['court', 'hall'],
  conference: ['hall'],
}

export function occupation(event: EventProposal): Interval {
  return { start: event.setup.start, end: event.teardown.end }
}

function loadPools(items: ResourcePool[], noun: string): Map<string, ResourcePool> {
  unique(items.map(item => identifier(item.id)), noun)
  return new Map(items.map(item => [item.id, { ...item, capacity: quantity(item.capacity, noun) }]))
}

export class Agenda {
  private readonly zones = new Map<string, Zone>()
  private readonly crews: Map<string, ResourcePool>
  private readonly power: Map<string, ResourcePool>
  private readonly docks: Map<string, ResourcePool>

  constructor(readonly site: Site) {
    this.docks = loadPools(site.docks, 'dock limit')
    this.crews = loadPools(site.crewPools, 'crew limit')
    this.power = loadPools(site.powerBuses, 'power limit')
    requireCondition(site.zones.length > 0, 'BAD_SITE', 'At least one zone is required')
    unique(site.zones.map(zone => identifier(zone.id)), 'zone')
    for (const zone of site.zones) {
      requireCondition(zonesKinds.includes(zone.kind), 'BAD_SITE', 'Invalid zone kind')
      requireItem(this.docks, zone.dock, 'Dock')
      requireItem(this.crews, zone.crewPool, 'Crew pool')
      requireItem(this.power, zone.powerBus, 'Power bus')
      this.zones.set(zone.id, {
        ...zone, name: label(zone.name), personLimit: quantity(zone.personLimit, 'person limit'),
      })
    }
  }

  zone(id: string): Zone {
    return requireItem(this.zones, id, 'Zone')
  }

  dock(id: string): ResourcePool {
    return requireItem(this.docks, id, 'Dock')
  }

  proposal(value: EventProposal): EventProposal {
    const zone = this.zone(value.zoneId)
    const setup = interval(value.setup.start, value.setup.end)
    const publicHours = interval(value.publicHours.start, value.publicHours.end)
    const teardown = interval(value.teardown.start, value.teardown.end)
    requireCondition(eventKinds.includes(value.kind), 'BAD_EVENT_KIND', 'Unknown event kind')
    requireCondition(allowedZones[value.kind].includes(zone.kind), 'ZONE_KIND', 'Zone does not support that event kind')
    requireCondition(setup.end <= publicHours.start && publicHours.end <= teardown.start,
      'EVENT_PHASES', 'Setup, public hours and teardown must follow in order')
    return {
      id: identifier(value.id), title: label(value.title), kind: value.kind,
      zoneId: zone.id, organizerId: identifier(value.organizerId), setup, publicHours, teardown,
      audienceLimit: quantity(value.audienceLimit, 'audience limit', 1, zone.personLimit),
      crew: quantity(value.crew, 'crew'), watts: quantity(value.watts, 'watts'),
    }
  }

  reserve(value: EventProposal, events: ScheduledEvent[], closures: Closure[]): EventProposal {
    const event = this.proposal(value)
    const zone = this.zone(event.zoneId)
    const window = occupation(event)
    const scheduled = events.filter(item => item.state === 'scheduled' && item.id !== event.id)
    for (const old of scheduled) {
      if (old.zoneId === zone.id && overlaps(window, occupation(old))) {
        throw new BusinessError('ZONE_OCCUPIED', 'Occupation windows overlap', { eventId: old.id, zoneId: zone.id })
      }
    }
    for (const closure of closures) {
      if (closure.zoneId === zone.id && overlaps(window, closure)) {
        throw new BusinessError('ZONE_CLOSED', 'The zone has a scheduled closure', { closureId: closure.id })
      }
    }
    const combined = [...scheduled, { ...event, revision: 0, state: 'scheduled' } satisfies ScheduledEvent]
    const crewSlots: Reservation[] = []
    const powerSlots: Reservation[] = []
    for (const item of combined) {
      const itemZone = this.zone(item.zoneId)
      if (itemZone.crewPool === zone.crewPool) {
        crewSlots.push(
          { ...item.setup, key: item.id + '.setup', demand: item.crew },
          { ...item.teardown, key: item.id + '.teardown', demand: item.crew },
        )
      }
      if (itemZone.powerBus === zone.powerBus) {
        powerSlots.push({ start: item.setup.start, end: item.publicHours.end, key: item.id, demand: item.watts })
      }
    }
    const crewLimit = requireItem(this.crews, zone.crewPool, 'Crew pool').capacity
    const powerLimit = requireItem(this.power, zone.powerBus, 'Power bus').capacity
    if (peakDemand(crewSlots, window) > crewLimit) {
      throw new BusinessError('CREW_CAPACITY', 'Shared crews are overbooked', { pool: zone.crewPool })
    }
    if (peakDemand(powerSlots, window) > powerLimit) {
      throw new BusinessError('POWER_CAPACITY', 'Shared power is overbooked', { bus: zone.powerBus })
    }
    return event
  }

  closure(value: Closure, existing: Closure[], events: ScheduledEvent[]): Closure {
    const zone = this.zone(value.zoneId)
    const candidate = {
      id: identifier(value.id), zoneId: zone.id, reason: label(value.reason), ...interval(value.start, value.end),
    }
    requireCondition(!existing.some(item => item.id === value.id), 'DUPLICATE_CLOSURE', 'Closure already exists')
    requireCondition(!existing.some(item => item.zoneId === zone.id && overlaps(candidate, item)),
      'CLOSURE_OVERLAP', 'Closure overlaps another closure')
    const affected = events.filter(event => event.state === 'scheduled' && event.zoneId === zone.id &&
      overlaps(candidate, occupation(event))).map(event => event.id)
    if (affected.length) throw new BusinessError('ACTIVITY_BOOKED', 'An event still occupies the closure window', { affected })
    return candidate
  }

  dockWindow(event: ScheduledEvent, window: Interval, purpose: 'inbound' | 'outbound'): string {
    const phase = purpose === 'inbound' ? event.setup : event.teardown
    requireCondition(contains(phase, window), 'DOCK_OUTSIDE_PHASE', 'Dock window is outside the work phase')
    return this.zone(event.zoneId).dock
  }

  scheduled(events: ScheduledEvent[], time: number, horizon: number): ScheduledEvent[] {
    const range = interval(clock(time), clock(time) + quantity(horizon, 'horizon', 1, 10080))
    return events.filter(event => event.state === 'scheduled' && overlaps(occupation(event), range))
      .sort((a, b) => a.setup.start - b.setup.start || textCompare(a.id, b.id))
  }

  predecessor(events: ScheduledEvent[], next: ScheduledEvent): ScheduledEvent | undefined {
    return events.filter(item => item.id !== next.id && item.state === 'scheduled' &&
      item.zoneId === next.zoneId && item.teardown.end <= next.setup.start)
      .sort((a, b) => b.teardown.end - a.teardown.end || textCompare(a.id, b.id))[0]
  }

  canReceiveVisitors(event: ScheduledEvent, time: number): boolean {
    return event.state === 'scheduled' && at(event.publicHours, clock(time))
  }
}

