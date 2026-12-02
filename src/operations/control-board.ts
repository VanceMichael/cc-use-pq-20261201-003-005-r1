import { at, clock, identifier, quantity, requireCondition, textCompare } from '../domain.js'
import { pendingTests, type Fitout } from '../turnover/fitout.js'
import { type Closure, occupation, type ScheduledEvent } from '../planning/agenda.js'
import { type Action, VenueState } from '../service-state.js'
import { roleIs, type Handoff, type Operator } from '../turnover/handoff.js'
import { admission, type Gate, activeHolds } from '../visitors/gate.js'
import { reconciliation, unverifiedCount, type OfflineGrant, type OfflineRecord } from '../visitors/offline.js'
import { ticketTotals, type Ticket } from '../visitors/tickets.js'
import { operationsBoard } from './readiness.js'
import { dockBoard, type FreightBooking } from './freight.js'
import { acknowledge, inbox, publicNotices, type Delivery, type Notice } from './notices.js'

export class ControlBoard {
  constructor(private readonly service: VenueState) {}

  publicSchedule(minute: number, horizon: number) {
    return this.service.ledger.read(db => {
      const current = clock(minute)
      const events = this.service.agenda.scheduled(this.service.events(db), current, horizon)
      const summaries = events.map(event => {
        const gate = this.service.gate(db, event)
        const previous = this.service.predecessorBlock(db, event, current)
        const state = current >= event.publicHours.end ? 'ended'
          : current < event.publicHours.start ? 'upcoming'
            : admission(gate, event, previous, current).allowed ? 'admitting'
              : gate.closedAt !== null && gate.closedAt <= current ? 'closed' : 'waiting'
        return {
          id: event.id, title: event.title, kind: event.kind, revision: event.revision,
          zone: this.service.agenda.zone(event.zoneId).name, publicHours: event.publicHours, state,
        }
      })
      return { version: db.version, events: summaries }
    })
  }

  publicBulletins(after: number, max: number) {
    return this.service.ledger.read(db => {
      const entries = publicNotices(db.list<Notice>('bulletins').values(), after, max)
      return { version: db.version, entries, next: entries.at(-1)?.version ?? after }
    })
  }

  event(id: string, actor: Operator, minute: number) {
    return this.service.ledger.read(db => {
      const event = this.service.event(db, id)
      if (actor.role === 'organizer') this.service.requireOrganizer(actor, event)
      const now = clock(minute)
      const handoff = this.service.handoff(db, event)
      const fitout = db.get<Fitout>('fitouts', event.id)
      requireCondition(fitout, 'UNKNOWN_ITEM', 'No fit-out assigned')
      const gate = this.service.gate(db, event)
      const predecessor = event.state === 'scheduled'
        ? this.service.predecessorBlock(db, event, now) : null
      const attendance = ticketTotals(db.list<Ticket>('tickets').values(), event)
      const vehicles = [...db.list<FreightBooking>('freight').values()]
        .filter(item => item.eventId === event.id && item.state === 'inside').map(item => item.id)
      return {
        version: db.version, event, handoff, gate, fitout, attendance, vehicles,
        current: {
          predecessor, commissioning: { state: fitout.stage, pending: pendingTests(fitout) },
          admissions: admission(gate, event, predecessor, now),
          safetyHolds: activeHolds(gate, now).map(item => item.id),
          insideWorkWindow: at(occupation(event), now),
        },
      }
    })
  }

  zone(zoneId: string, actor: Operator, minute: number, horizon: number) {
    roleIs(actor, 'facilities', 'electrical', 'logistics', 'inspector', 'gate')
    const zone = this.service.agenda.zone(identifier(zoneId))
    return this.service.ledger.read(db => {
      const now = clock(minute)
      const window = quantity(horizon, 'horizon', 1, 10080)
      const all = this.service.events(db)
      const events = this.service.agenda.scheduled(all, now, window).filter(item => item.zoneId === zone.id)
      const closures = [...db.list<Closure>('closures').values()]
        .filter(item => item.zoneId === zone.id && item.end > now && item.start < now + window)
        .sort((a, b) => a.start - b.start || textCompare(a.id, b.id))
      const openHandoffs = [...db.list<Handoff>('handoffs').values()].filter(item =>
        item.stage === 'working' && all.some(event => event.id === item.eventId && event.zoneId === zone.id))
      return {
        version: db.version, zone,
        events: events.map(event => ({
          id: event.id, title: event.title, occupation: occupation(event), phase: [
            ['setup', event.setup], ['public', event.publicHours], ['teardown', event.teardown],
          ].find(([, interval]) => typeof interval !== 'string' && at(interval, now))?.[0] ?? 'idle',
          previous: this.service.agenda.predecessor(all, event)?.id ?? null,
          receivedClearance: this.service.predecessorBlock(db, event, now) === null,
        })),
        closures, openHandoffs,
      }
    })
  }

  dock(dockId: string, actor: Operator, minute: number) {
    roleIs(actor, 'logistics', 'facilities')
    return this.service.ledger.read(db => {
      const dock = this.service.agenda.dock(identifier(dockId))
      return { version: db.version, capacity: dock.capacity,
        ...dockBoard(db.list<FreightBooking>('freight').values(), dock.id, minute) }
    })
  }

  inbox(actor: Operator, eventId?: string) {
    return this.service.ledger.read(db => {
      if (actor.role === 'organizer' && eventId) this.service.requireOrganizer(actor, this.service.event(db, eventId))
      const entries = inbox(db.list<Delivery>('deliveries').values(), db.list<Notice>('bulletins'), actor, eventId)
      const own = actor.role === 'organizer'
        ? entries.filter(item => this.service.event(db, item.notice.eventId).organizerId === actor.id)
        : entries
      return { version: db.version, entries: own }
    })
  }

  acknowledge(action: Action, id: string) {
    return this.service.run(action, 'notice-acknowledge', { id }, db => {
      const notices = db.list<Notice>('bulletins')
      const delivery = acknowledge(db.list<Delivery>('deliveries'), notices, id, action.actor, action.minute)
      const bulletin = notices.get(delivery.noticeId)
      requireCondition(bulletin, 'UNKNOWN_ITEM', 'Missing notice')
      if (action.actor.role === 'organizer') this.service.requireOrganizer(action.actor, this.service.event(db, bulletin.eventId))
      db.emit('notice.acknowledged', bulletin.eventId, { noticeId: bulletin.id, audience: delivery.audience })
      return db.set('deliveries', delivery.id, delivery)
    })
  }

  audit(actor: Operator, after: number, limit: number, eventId?: string) {
    roleIs(actor, 'facilities', 'inspector', 'organizer')
    return this.service.ledger.read(db => {
      if (eventId !== undefined) identifier(eventId)
      if (actor.role === 'organizer') {
        requireCondition(eventId, 'ROLE_REQUIRED', 'An organizer must select their own event')
        this.service.requireOrganizer(actor, this.service.event(db, eventId))
      }
      const entries = db.history(after, limit, eventId)
      return { version: db.version, entries, next: entries.at(-1)?.version ?? after }
    })
  }

  operations(actor: Operator, minute: number, horizon: number) {
    roleIs(actor, 'facilities', 'inspector', 'logistics', 'gate')
    return this.service.ledger.read(db => ({
      version: db.version,
      ...operationsBoard(this.service.agenda, {
        events: this.service.events(db),
        handoffs: db.list<Handoff>('handoffs'),
        fitouts: db.list<Fitout>('fitouts'),
        gates: db.list<Gate>('gates'),
        freight: [...db.list<FreightBooking>('freight').values()],
        tickets: [...db.list<Ticket>('tickets').values()],
        offline: [...db.list<OfflineRecord>('offlineRecords').values()],
      }, clock(minute), quantity(horizon, 'horizon', 1, 10080)),
    }))
  }

  gateQueue(actor: Operator, eventId: string) {
    roleIs(actor, 'gate', 'facilities')
    return this.service.ledger.read(db => {
      const event: ScheduledEvent = this.service.event(db, eventId)
      const gates = db.get<Gate>('gates', event.id)
      const tickets = [...db.list<Ticket>('tickets').values()].filter(item => item.eventId === event.id)
      return {
        version: db.version, stage: gates?.stage, counts: ticketTotals(tickets, event),
        unverified: unverifiedCount(db.list<OfflineRecord>('offlineRecords').values(), event.id),
        inside: tickets.filter(item => item.state === 'inside').map(item =>
          ({ id: item.id, party: item.party, class: item.ticketClass, arrived: item.enteredAt })),
      }
    })
  }

  offline(eventId: string, actor: Operator) {
    return this.service.ledger.read(db => {
      const event = this.service.event(db, eventId)
      if (actor.role === 'organizer') this.service.requireOrganizer(actor, event)
      else roleIs(actor, 'facilities', 'gate', 'inspector')
      const report = reconciliation(db.list<OfflineGrant>('grants').values(),
        db.list<OfflineRecord>('offlineRecords').values(), event)
      return { version: db.version, eventId: event.id, ...report }
    })
  }
}

