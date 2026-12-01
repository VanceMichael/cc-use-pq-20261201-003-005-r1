import { BusinessError, clock, identifier, label, requireCondition } from '../domain.js'
import { Agenda, type Closure, type EventProposal, type ScheduledEvent } from './agenda.js'
import { requireItem } from '../domain.js'
import { linkHandoffs, roleIs, type Handoff } from '../turnover/handoff.js'
import { invalidateBookings, type FreightBooking } from '../operations/freight.js'
import { freshFitout, type Fitout } from '../turnover/fitout.js'
import { newGate } from '../visitors/gate.js'
import { transferTickets, voidEventTickets, type Ticket } from '../visitors/tickets.js'
import { type Action, VenueState } from '../service-state.js'
import type { WriteView } from '../storage/ledger.js'

export class Bookings {
  constructor(private readonly state: VenueState) {}

  schedule(action: Action, proposal: EventProposal) {
    this.state.requireOrganizer(action.actor, proposal)
    return this.state.run(action, 'schedule', proposal, db => {
      requireCondition(!db.get('events', proposal.id), 'EVENT_EXISTS', 'Event already exists')
      requireCondition(clock(action.minute) <= proposal.setup.start, 'EVENT_IN_PAST', 'Cannot book an event after its setup starts')
      const description = this.reserve(db, this.state.agenda, proposal)
      const event: ScheduledEvent = { ...description, revision: 1, state: 'scheduled' }
      this.putWithHandoff(db, event)
      db.emit('event.scheduled', event.id, { event })
      this.state.send(db, event, 'scheduled', action.minute, 'Activity scheduled')
      return { event }
    })
  }

  revise(action: Action, proposal: EventProposal, revision: number, reason: string) {
    return this.state.run(action, 'revise', { proposal, revision, reason }, db => {
      const old = this.state.event(db, proposal.id)
      this.state.requireOrganizer(action.actor, old)
      requireCondition(proposal.organizerId === old.organizerId, 'OWNER_LOCKED', 'Organizer cannot be reassigned')
      this.canAlter(db, old, revision, action.minute)
      requireCondition(clock(action.minute) <= proposal.setup.start, 'EVENT_IN_PAST', 'New setup is already under way')
      const event: ScheduledEvent = { ...this.reserve(db, this.state.agenda, proposal),
        revision: old.revision + 1, state: 'scheduled' }
      const tickets = db.list<Ticket>('tickets')
      const ticketIds = transferTickets(tickets, old, event)
      db.setAll('tickets', ticketIds.map(id => requireItem(tickets, id, 'Ticket')))
      const freight = db.list<FreightBooking>('freight')
      const voidSlots = invalidateBookings(freight, old.id, 'Schedule changed')
      db.setAll('freight', voidSlots.map(id => requireItem(freight, id, 'Booking')))
      this.putWithHandoff(db, event)
      db.emit('event.revised', event.id, { previousRevision: old.revision, event, ticketIds, voidSlots })
      this.state.send(db, event, 'revised', action.minute, label(reason))
      return { event, ticketIds, voidSlots }
    })
  }

  cancel(action: Action, id: string, revision: number, reason: string) {
    return this.state.run(action, 'cancel', { id, revision, reason }, db => {
      const old = this.state.event(db, id)
      this.state.requireOrganizer(action.actor, old)
      this.canAlter(db, old, revision, action.minute)
      const event: ScheduledEvent = { ...old, revision: old.revision + 1, state: 'cancelled' }
      const freight = db.list<FreightBooking>('freight')
      const voidSlots = invalidateBookings(freight, id, 'Event cancelled')
      const tickets = db.list<Ticket>('tickets')
      const ticketIds = voidEventTickets(tickets, id)
      db.setAll('freight', voidSlots.map(key => requireItem(freight, key, 'Booking')))
      db.setAll('tickets', ticketIds.map(key => requireItem(tickets, key, 'Ticket')))
      this.putWithHandoff(db, event)
      db.emit('event.cancelled', id, { previousRevision: old.revision, ticketIds, voidSlots })
      this.state.send(db, event, 'cancelled', action.minute, label(reason))
      return { event, ticketIds, voidSlots }
    })
  }

  closeZone(action: Action, value: Closure) {
    roleIs(action.actor, 'facilities')
    return this.state.run(action, 'close-zone', value, db => {
      requireCondition(clock(action.minute) <= value.start, 'CLOSURE_IN_PAST', 'Closure starts in the past')
      const closure = this.state.agenda.closure(value, [...db.list<Closure>('closures').values()], this.state.events(db))
      db.set('closures', closure.id, closure)
      db.emit('zone.closure-recorded', null, { closure })
      return closure
    })
  }

  private canAlter(db: WriteView, record: ScheduledEvent, revision: number, minute: number): void {
    if (record.revision !== revision || record.state !== 'scheduled') {
      throw new BusinessError('STALE_EVENT', 'The event no longer has that scheduled revision', { revision: record.revision })
    }
    requireCondition(clock(minute) < record.setup.start, 'EVENT_UNDER_WAY', 'Cannot change a schedule once setup starts')
    requireCondition(db.get<Fitout>('fitouts', record.id)?.stage === 'waiting',
      'EVENT_UNDER_WAY', 'Fit-out already started')
    requireCondition(this.state.handoff(db, record).stage === 'waiting' && this.state.gate(db, record).stage === 'locked',
      'EVENT_UNDER_WAY', 'Physical operations already started')
  }

  private reserve(db: WriteView, agenda: Agenda, proposal: EventProposal) {
    return agenda.reserve(proposal, this.state.events(db), [...db.list<Closure>('closures').values()])
  }

  private putWithHandoff(db: WriteView, event: ScheduledEvent): void {
    identifier(event.id)
    db.set('events', event.id, event)
    db.set('gates', event.id, newGate(event))
    db.set('fitouts', event.id, freshFitout(event))
    const current = db.list<Handoff>('handoffs')
    const before = new Map(current)
    linkHandoffs(current, this.state.events(db))
    for (const [id, record] of current) {
      if (before.get(id) !== record) db.set('handoffs', id, record)
    }
  }
}

