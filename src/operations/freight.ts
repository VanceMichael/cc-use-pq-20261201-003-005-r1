import { at, BusinessError, clock, identifier, interval, label, peakDemand, quantity, requireCondition,
  textCompare, type Interval } from '../domain.js'
import { Agenda, type ScheduledEvent } from '../planning/agenda.js'

export const purposes = ['inbound', 'outbound'] as const
export type Purpose = typeof purposes[number]

export interface BookingInput extends Interval {
  id: string
  eventId: string
  vehicle: string
  purpose: Purpose
  bays: number
  contact: string
  cargo: string
}

export interface FreightBooking extends BookingInput {
  dockId: string
  eventRevision: number
  state: 'reserved' | 'inside' | 'departed' | 'void' | 'missed'
  createdAt: number
  arrivedAt: number | null
  departedAt: number | null
  voidReason: string | null
}

export function vehicleCode(value: string): string {
  const normalized = label(value, 'vehicle').toUpperCase()
  requireCondition(/^[A-Z0-9-]{3,16}$/.test(normalized), 'BAD_VEHICLE', 'Vehicle code is invalid')
  return normalized
}

function eventMatch(event: ScheduledEvent, booking: FreightBooking): void {
  requireCondition(booking.eventId === event.id && booking.eventRevision === event.revision && event.state === 'scheduled',
    'STALE_DOCK_SLOT', 'Booking does not match the current event revision')
}

export function book(agenda: Agenda, event: ScheduledEvent, proposal: BookingInput,
  bookings: Iterable<FreightBooking>, minute: number): FreightBooking {
  clock(minute)
  requireCondition(event.state === 'scheduled' && proposal.eventId === event.id, 'BAD_EVENT', 'Event is not scheduled')
  requireCondition(purposes.includes(proposal.purpose), 'BAD_PURPOSE', 'Unknown booking purpose')
  const window = interval(proposal.start, proposal.end)
  requireCondition(minute <= window.start, 'BOOKING_PAST', 'Cannot reserve past work')
  const dockId = agenda.dockWindow(event, window, proposal.purpose)
  const capacity = agenda.dock(dockId).capacity
  const bays = quantity(proposal.bays, 'bay count', 1, capacity)
  const vehicle = vehicleCode(proposal.vehicle)
  const existing = [...bookings]
  requireCondition(!existing.some(item => item.id === proposal.id), 'BOOKING_EXISTS', 'Booking identifier already exists')
  const held = existing.filter(item => item.state === 'reserved' || item.state === 'inside')
  if (held.some(item => item.vehicle === vehicle && window.start < item.end && item.start < window.end)) {
    throw new BusinessError('VEHICLE_BOOKED', 'Vehicle has an overlapping reservation', { vehicle })
  }
  const reservations = held.filter(item => item.dockId === dockId)
    .map(item => ({ key: item.id, start: item.start, end: item.end, demand: item.bays }))
  reservations.push({ key: proposal.id, ...window, demand: bays })
  if (peakDemand(reservations, window) > capacity) {
    throw new BusinessError('DOCK_CAPACITY', 'Dock has no remaining booked bays in this window', { dockId })
  }
  return {
    ...window, id: identifier(proposal.id), eventId: event.id, vehicle, dockId,
    purpose: proposal.purpose, eventRevision: event.revision, bays,
    contact: label(proposal.contact), cargo: label(proposal.cargo),
    state: 'reserved', createdAt: minute, arrivedAt: null, departedAt: null, voidReason: null,
  }
}

export function checkIn(booking: FreightBooking, event: ScheduledEvent, vehicle: string, minute: number,
  current: Iterable<FreightBooking>, capacity: number, blockingPredecessor: string | null): FreightBooking {
  clock(minute)
  eventMatch(event, booking)
  requireCondition(booking.vehicle === vehicleCode(vehicle), 'WRONG_VEHICLE', 'Vehicle does not match the booking')
  requireCondition(booking.state === 'reserved', 'BOOKING_INACTIVE', 'Booking is not available for arrival')
  requireCondition(minute >= booking.createdAt && at(booking, minute), 'OUTSIDE_DOCK_WINDOW', 'Arrival is outside its booking window')
  if (booking.purpose === 'inbound' && blockingPredecessor) {
    throw new BusinessError('TURNOVER_PENDING', 'Previous event has not released the zone', { eventId: blockingPredecessor })
  }
  const inside = [...current].filter(item => item.state === 'inside')
  requireCondition(!inside.some(item => item.vehicle === booking.vehicle), 'VEHICLE_ALREADY_INSIDE', 'Vehicle is still inside on another reservation')
  const occupied = inside.filter(item => item.dockId === booking.dockId).reduce((total, item) => total + item.bays, 0)
  if (occupied + booking.bays > capacity) {
    throw new BusinessError('DOCK_FULL', 'Previous arrivals still occupy the dock', { occupied, capacity })
  }
  return { ...booking, state: 'inside', arrivedAt: minute }
}

export function checkOut(booking: FreightBooking, minute: number): FreightBooking {
  clock(minute)
  requireCondition(booking.state === 'inside' && booking.arrivedAt !== null, 'VEHICLE_NOT_INSIDE', 'Vehicle has not arrived')
  requireCondition(minute >= booking.arrivedAt, 'OUT_OF_ORDER', 'Departure cannot precede arrival')
  return { ...booking, state: 'departed', departedAt: minute }
}

export function voidBooking(booking: FreightBooking, message: string): FreightBooking {
  requireCondition(booking.state === 'reserved', 'BOOKING_INACTIVE', 'Only a reserved slot can be withdrawn')
  return { ...booking, state: 'void', voidReason: label(message) }
}

export function invalidateBookings(bookings: Map<string, FreightBooking>, eventId: string, reason: string): string[] {
  const affected = [...bookings.values()].filter(item => item.eventId === eventId)
  requireCondition(!affected.some(item => item.state === 'inside'), 'VEHICLE_ALREADY_INSIDE', 'Event has an inside vehicle')
  const ids: string[] = []
  for (const entry of affected) {
    if (entry.state !== 'reserved') continue
    bookings.set(entry.id, voidBooking(entry, reason))
    ids.push(entry.id)
  }
  return ids.sort(textCompare)
}

export function expireBookings(bookings: Map<string, FreightBooking>, minute: number): string[] {
  clock(minute)
  const ids: string[] = []
  for (const entry of bookings.values()) {
    if (entry.state !== 'reserved' || minute < entry.end) continue
    bookings.set(entry.id, { ...entry, state: 'missed' })
    ids.push(entry.id)
  }
  return ids.sort(textCompare)
}

export function dockBoard(bookings: Iterable<FreightBooking>, id: string, minute: number) {
  clock(minute)
  const list = [...bookings].filter(item => item.dockId === id)
  const select = (state: FreightBooking['state']) =>
    list.filter(item => item.state === state).sort((a, b) => a.start - b.start || textCompare(a.id, b.id))
  return {
    dockId: id,
    occupancy: select('inside').reduce((sum, item) => sum + item.bays, 0),
    inside: select('inside'),
    due: select('reserved').filter(item => at(item, minute)),
    upcoming: select('reserved').filter(item => item.start > minute),
    noShow: select('reserved').filter(item => item.end <= minute),
  }
}

