import { BusinessError, identifier, requireCondition } from './domain.js'
import { Agenda, type ScheduledEvent } from './planning/agenda.js'
import { clearance, type Handoff, type Operator } from './turnover/handoff.js'
import type { FreightBooking } from './operations/freight.js'
import type { Gate } from './visitors/gate.js'
import type { Ticket } from './visitors/tickets.js'
import { notice, type NoticeKind } from './operations/notices.js'
import { Ledger, type Envelope, type ReadView, type WriteView } from './storage/ledger.js'

export interface Action {
  envelope: Envelope
  actor: Operator
  minute: number
}

export class VenueState {
  constructor(readonly agenda: Agenda, readonly ledger: Ledger) {}

  run<T>(action: Action, type: string, data: unknown, operation: (db: WriteView) => T) {
    const { actor } = action
    return this.ledger.execute(action.envelope, { type, data, actor }, operation)
  }

  event(db: ReadView, id: string): ScheduledEvent {
    const row = db.get<ScheduledEvent>('events', identifier(id))
    if (!row) throw new BusinessError('UNKNOWN_EVENT', 'Event does not exist', { id })
    return row
  }

  events(db: ReadView): ScheduledEvent[] {
    return [...db.list<ScheduledEvent>('events').values()]
  }

  freight(db: ReadView, id: string): FreightBooking {
    const row = db.get<FreightBooking>('freight', identifier(id))
    if (!row) throw new BusinessError('UNKNOWN_BOOKING', 'Freight booking does not exist', { id })
    return row
  }

  ticket(db: ReadView, id: string): Ticket {
    const row = db.get<Ticket>('tickets', identifier(id))
    if (!row) throw new BusinessError('UNKNOWN_TICKET', 'Ticket does not exist', { id })
    return row
  }

  gate(db: ReadView, event: ScheduledEvent): Gate {
    const gate = db.get<Gate>('gates', event.id)
    requireCondition(gate, 'UNKNOWN_GATE', 'No admission gate is assigned')
    return gate
  }

  handoff(db: ReadView, event: ScheduledEvent): Handoff {
    const value = db.get<Handoff>('handoffs', event.id)
    requireCondition(value, 'UNKNOWN_HANDOFF', 'No handoff is assigned')
    return value
  }

  predecessorBlock(db: ReadView, event: ScheduledEvent, minute: number): string | null {
    const predecessor = this.agenda.predecessor(this.events(db), event)
    return clearance(db.list<Handoff>('handoffs'), event, predecessor, minute)
  }

  send(db: WriteView, event: ScheduledEvent, kind: NoticeKind, minute: number, text: string): void {
    const { bulletin, deliveries } = notice(event, db.version, kind, minute, text)
    db.set('bulletins', bulletin.id, bulletin)
    db.setAll('deliveries', deliveries)
    db.emit('notice.published', event.id, { bulletinId: bulletin.id, kind })
  }

  requireOrganizer(actor: Operator, event: Pick<ScheduledEvent, 'organizerId'>): void {
    requireCondition(actor.role === 'organizer' && actor.id === event.organizerId,
      'ROLE_REQUIRED', 'Only the assigned event organizer can take this action')
  }
}

