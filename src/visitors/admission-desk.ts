import { BusinessError, requireCondition } from '../domain.js'
import { type Action, VenueState } from '../service-state.js'
import type { ScheduledEvent } from '../planning/agenda.js'
import type { WriteView } from '../storage/ledger.js'
import type { Fitout } from '../turnover/fitout.js'
import { roleIs } from '../turnover/handoff.js'
import { activeHolds, admission, close, hold, lift, open, type Gate } from './gate.js'
import { reservedOutstanding, type OfflineGrant, type OfflineRecord } from './offline.js'
import { pendingFor, requireGrant } from './offline-desk.js'
import { admit, exit, issue, ticketTotals, type Ticket, type TicketInput, voidTicket } from './tickets.js'

export class AdmissionDesk {
  constructor(private readonly service: VenueState) {}

  issue(action: Action, data: TicketInput) {
    return this.service.run(action, 'ticket-issue', data, db => {
      const event = this.service.event(db, data.eventId)
      this.service.requireOrganizer(action.actor, event)
      const ticket = issue(event, data, action.minute, db.list<Ticket>('tickets').values())
      db.emit('ticket.issued', event.id, { ticket: ticket.id, party: ticket.party, class: ticket.ticketClass })
      return db.set('tickets', ticket.id, ticket)
    })
  }

  void(action: Action, id: string, reason: string) {
    return this.service.run(action, 'ticket-void', { id, reason }, db => {
      const ticket = this.service.ticket(db, id)
      const event = this.service.event(db, ticket.eventId)
      this.service.requireOrganizer(action.actor, event)
      const value = voidTicket(ticket, reason)
      db.emit('ticket.void', event.id, { ticket: value.id, party: value.party })
      return db.set('tickets', id, value)
    })
  }

  open(action: Action, eventId: string) {
    return this.service.run(action, 'gate-open', { eventId }, db => {
      const event = this.service.event(db, eventId)
      const old = this.service.gate(db, event)
      const previous = this.service.predecessorBlock(db, event, action.minute)
      const fitout = db.get<Fitout>('fitouts', event.id)
      requireCondition(fitout?.stage === 'accepted' && fitout.revision === event.revision &&
        fitout.acceptedAt !== null && fitout.acceptedAt <= action.minute, 'FITOUT_PENDING', 'Event is not commissioned')
      const gate = open(old, event, action.actor, previous, action.minute)
      this.service.send(db, event, 'admissions-open', action.minute, 'Admissions are open')
      return this.writeGate(db, event, gate, 'gate.opened')
    })
  }

  close(action: Action, eventId: string) {
    return this.service.run(action, 'gate-close', { eventId }, db => {
      const event = this.service.event(db, eventId)
      const gate = close(this.service.gate(db, event), event, action.actor, action.minute)
      this.service.send(db, event, 'admissions-closed', action.minute, 'Admissions are closed')
      return this.writeGate(db, event, gate, 'gate.closed')
    })
  }

  hold(action: Action, eventId: string, id: string, reason: string) {
    return this.service.run(action, 'gate-hold', { eventId, id, reason }, db => {
      const event = this.service.event(db, eventId)
      const old = this.service.gate(db, event)
      const gate = hold(old, event, action.actor, id, reason, action.minute)
      if (activeHolds(old, action.minute).length === 0) {
        this.service.send(db, event, 'admissions-held', action.minute, 'Admissions temporarily suspended')
      }
      return this.writeGate(db, event, gate, 'gate.hold-recorded', { holdId: id })
    })
  }

  lift(action: Action, eventId: string, id: string) {
    return this.service.run(action, 'gate-lift', { eventId, id }, db => {
      const event = this.service.event(db, eventId)
      const gate = lift(this.service.gate(db, event), event, action.actor, id, action.minute)
      const previous = this.service.predecessorBlock(db, event, action.minute)
      if (admission(gate, event, previous, action.minute).allowed) {
        this.service.send(db, event, 'admissions-restored', action.minute, 'Admissions have resumed')
      }
      return this.writeGate(db, event, gate, 'gate.hold-cleared', { holdId: id })
    })
  }

  scan(action: Action, ticketId: string, presentedEvent: string) {
    roleIs(action.actor, 'gate')
    return this.service.run(action, 'gate-scan', { ticketId, presentedEvent }, db => {
      const ticket = this.service.ticket(db, ticketId)
      requireCondition(ticket.eventId === presentedEvent, 'WRONG_EVENT', 'Ticket belongs to another event')
      const event = this.service.event(db, presentedEvent)
      const gate = this.service.gate(db, event)
      const previous = this.service.predecessorBlock(db, event, action.minute)
      const verdict = admission(gate, event, previous, action.minute)
      if (!verdict.allowed) throw new BusinessError('ENTRY_BLOCKED', 'Ticket cannot enter now', verdict)
      requireCondition(gate.lastAction === null || gate.lastAction <= action.minute,
        'OUT_OF_ORDER', 'Scan precedes latest gate action')
      const next = admit(ticket, event, action.minute)
      db.set('tickets', ticketId, next)
      db.set('gates', event.id, { ...gate, lastAction: action.minute })
      const totals = ticketTotals(db.list<Ticket>('tickets').values(), event)
      const reserved = reservedOutstanding(db.list<OfflineGrant>('grants').values(), event.id)
      requireCondition(totals.inside + reserved <= event.audienceLimit, 'AUDIENCE_OVERFLOW', 'Audience limit exceeded')
      db.emit('gate.check-in', event.id, { ticket: ticketId, party: ticket.party, inside: totals.inside })
      return { ticket: next, inside: totals.inside }
    })
  }

  exit(action: Action, ticketId: string, presentedEvent: string) {
    roleIs(action.actor, 'gate')
    return this.service.run(action, 'gate-exit', { ticketId, presentedEvent }, db => {
      let ticket = this.service.ticket(db, ticketId)
      requireCondition(ticket.eventId === presentedEvent, 'WRONG_EVENT', 'Ticket belongs to another event')
      const event = this.service.event(db, ticket.eventId)
      const gate = this.service.gate(db, event)
      requireCondition(gate.lastAction === null || gate.lastAction <= action.minute,
        'OUT_OF_ORDER', 'Exit precedes latest gate action')
      if (ticket.state === 'issued') {
        // A queued offline record means the party may be inside; a physical exit proves the entry.
        const pending = pendingFor(db.list<OfflineRecord>('offlineRecords').values(), event.id, ticket.id)[0]
        if (pending) {
          const grant = requireGrant(db, pending.grantId)
          const enteredAt = pending.localMinute !== null && pending.localMinute >= ticket.issuedAt &&
            pending.localMinute <= action.minute ? pending.localMinute : action.minute
          ticket = admit(ticket, event, enteredAt)
          db.set('grants', grant.id, { ...grant, used: grant.used + ticket.party })
          db.set('offlineRecords', pending.id, { ...pending, status: 'confirmed',
            resolvedBy: action.actor.id, resolvedAt: action.minute, resolution: 'Settled by gate exit' })
          db.emit('offline.record-resolved', event.id,
            { record: pending.id, decision: 'confirm', status: 'confirmed' })
        }
      }
      db.set('tickets', ticketId, exit(ticket, action.minute))
      db.set('gates', event.id, { ...gate, lastAction: action.minute })
      const totals = ticketTotals(db.list<Ticket>('tickets').values(), event)
      db.emit('gate.check-out', event.id, { ticket: ticketId, party: ticket.party, inside: totals.inside })
      return { ticket: ticketId, inside: totals.inside }
    })
  }

  private writeGate(db: WriteView, event: ScheduledEvent, gate: Gate, topic: string, extra: object = {}) {
    db.emit(topic, event.id, { stage: gate.stage, minute: gate.lastAction, ...extra })
    return db.set('gates', event.id, gate)
  }
}

