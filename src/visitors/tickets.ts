import { BusinessError, clock, identifier, label, quantity, requireCondition, textCompare } from '../domain.js'
import type { ScheduledEvent } from '../planning/agenda.js'

export const ticketClasses = ['standard', 'accessible', 'staff'] as const
export type TicketClass = typeof ticketClasses[number]

export interface Ticket {
  id: string
  eventId: string
  eventRevision: number
  ticketClass: TicketClass
  holder: string
  party: number
  state: 'issued' | 'inside' | 'used' | 'void'
  issuedAt: number
  enteredAt: number | null
  exitedAt: number | null
  voidReason: string | null
}

export interface TicketInput {
  id: string
  eventId: string
  ticketClass: TicketClass
  holder: string
  party: number
}

export interface TicketTotals {
  issued: number
  inside: number
  used: number
  void: number
  available: number
  byClass: Record<TicketClass, number>
}

export function ticketTotals(tickets: Iterable<Ticket>, event: ScheduledEvent): TicketTotals {
  const totals: TicketTotals = { issued: 0, inside: 0, used: 0, void: 0, available: 0,
    byClass: { standard: 0, accessible: 0, staff: 0 } }
  for (const ticket of tickets) {
    if (ticket.eventId !== event.id) continue
    if (ticket.state === 'void') {
      totals.void += ticket.party
      continue
    }
    totals[ticket.state] += ticket.party
    totals.byClass[ticket.ticketClass] += ticket.party
  }
  if (event.state === 'scheduled') {
    totals.available = event.audienceLimit - totals.issued - totals.inside - totals.used
  }
  return totals
}

export function issue(event: ScheduledEvent, input: TicketInput, minute: number, all: Iterable<Ticket>): Ticket {
  clock(minute)
  requireCondition(event.id === input.eventId && event.state === 'scheduled', 'BAD_EVENT', 'Event is not scheduled')
  requireCondition(minute < event.publicHours.end, 'SALES_CLOSED', 'Event no longer issues tickets')
  requireCondition(ticketClasses.includes(input.ticketClass), 'BAD_TICKET_CLASS', 'Unknown ticket class')
  const id = identifier(input.id)
  const tickets = [...all]
  requireCondition(!tickets.some(ticket => ticket.id === id), 'TICKET_EXISTS', 'Ticket identifier already exists')
  const party = quantity(input.party, 'ticket party', 1, 30)
  const remaining = ticketTotals(tickets, event).available
  if (party > remaining) throw new BusinessError('TICKET_CAPACITY', 'Event has insufficient ticket inventory', { remaining })
  return {
    id, eventId: event.id, eventRevision: event.revision, ticketClass: input.ticketClass,
    holder: label(input.holder, 'ticket holder'), party, state: 'issued', issuedAt: minute,
    enteredAt: null, exitedAt: null, voidReason: null,
  }
}

export function voidTicket(ticket: Ticket, reason: string): Ticket {
  requireCondition(ticket.state === 'issued', 'TICKET_ALREADY_USED', 'Only an unused ticket can be voided')
  return { ...ticket, state: 'void', voidReason: label(reason) }
}

export function transferTickets(tickets: Map<string, Ticket>, previous: ScheduledEvent, future: ScheduledEvent): string[] {
  const entries = [...tickets.values()].filter(ticket => ticket.eventId === previous.id && ticket.state !== 'void')
  requireCondition(entries.every(ticket => ticket.state === 'issued'), 'TICKET_ALREADY_USED', 'Cannot revise an event with scanned tickets')
  const required = entries.reduce((sum, ticket) => sum + ticket.party, 0)
  if (required > future.audienceLimit) {
    throw new BusinessError('OUTSTANDING_TICKETS', 'New audience limit would strand issued tickets', { required })
  }
  for (const ticket of entries) {
    tickets.set(ticket.id, { ...ticket, eventRevision: future.revision })
  }
  return entries.map(item => item.id).sort(textCompare)
}

export function voidEventTickets(tickets: Map<string, Ticket>, eventId: string): string[] {
  const entries = [...tickets.values()].filter(ticket => ticket.eventId === eventId && ticket.state !== 'void')
  requireCondition(entries.every(ticket => ticket.state === 'issued'), 'TICKET_ALREADY_USED', 'Scanned tickets prevent cancellation')
  for (const ticket of entries) tickets.set(ticket.id, voidTicket(ticket, 'Event cancelled'))
  return entries.map(item => item.id).sort(textCompare)
}

export function admit(ticket: Ticket, event: ScheduledEvent, minute: number): Ticket {
  clock(minute)
  requireCondition(ticket.eventId === event.id && ticket.eventRevision === event.revision,
    'STALE_TICKET', 'Ticket does not match the current event')
  requireCondition(ticket.state === 'issued', 'TICKET_ALREADY_USED', 'Ticket cannot be admitted again')
  requireCondition(minute >= ticket.issuedAt, 'OUT_OF_ORDER', 'Cannot admit before issue')
  return { ...ticket, state: 'inside', enteredAt: minute }
}

export function exit(ticket: Ticket, minute: number): Ticket {
  clock(minute)
  requireCondition(ticket.state === 'inside' && ticket.enteredAt !== null, 'TICKET_NOT_INSIDE', 'Party is not inside')
  requireCondition(minute >= ticket.enteredAt, 'OUT_OF_ORDER', 'Cannot exit before entry')
  return { ...ticket, state: 'used', exitedAt: minute }
}

