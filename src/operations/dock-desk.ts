import { BusinessError, requireCondition, requireItem } from '../domain.js'
import { type Action, VenueState } from '../service-state.js'
import { roleIs } from '../turnover/handoff.js'
import { type BookingInput, type FreightBooking, book, checkIn, checkOut, expireBookings, voidBooking } from './freight.js'

export class DockDesk {
  constructor(private readonly service: VenueState) {}

  reserve(action: Action, input: BookingInput) {
    return this.service.run(action, 'dock-reserve', input, db => {
      const event = this.service.event(db, input.eventId)
      this.service.requireOrganizer(action.actor, event)
      const value = book(this.service.agenda, event, input, db.list<FreightBooking>('freight').values(), action.minute)
      db.emit('dock.reserved', event.id, { booking: value.id, dockId: value.dockId, start: value.start, end: value.end })
      return db.set('freight', value.id, value)
    })
  }

  withdraw(action: Action, id: string, reason: string) {
    return this.service.run(action, 'dock-withdraw', { id, reason }, db => {
      const booking = this.service.freight(db, id)
      const event = this.service.event(db, booking.eventId)
      this.service.requireOrganizer(action.actor, event)
      const value = voidBooking(booking, reason)
      db.emit('dock.withdrawn', event.id, { booking: id, reason: value.voidReason })
      return db.set('freight', id, value)
    })
  }

  arrive(action: Action, id: string, vehicle: string) {
    roleIs(action.actor, 'logistics')
    return this.service.run(action, 'dock-arrive', { id, vehicle }, db => {
      const booking = this.service.freight(db, id)
      const event = this.service.event(db, booking.eventId)
      if (booking.purpose === 'outbound') {
        const handoff = this.service.handoff(db, event)
        requireCondition(handoff.stage !== 'released', 'ALREADY_RELEASED', 'Cannot return trucks to a released zone')
      }
      const previous = booking.purpose === 'inbound' ? this.service.predecessorBlock(db, event, action.minute) : null
      const capacity = this.service.agenda.dock(booking.dockId).capacity
      const value = checkIn(booking, event, vehicle, action.minute, db.list<FreightBooking>('freight').values(), capacity, previous)
      db.emit('dock.arrived', event.id, { booking: id, dockId: booking.dockId, arrivedAt: value.arrivedAt })
      return db.set('freight', id, value)
    })
  }

  depart(action: Action, id: string, dockId: string) {
    roleIs(action.actor, 'logistics')
    return this.service.run(action, 'dock-depart', { id, dockId }, db => {
      const booking = this.service.freight(db, id)
      if (booking.dockId !== dockId) throw new BusinessError('WRONG_DOCK', 'Departure recorded at wrong dock', { dockId })
      const value = checkOut(booking, action.minute)
      db.emit('dock.departed', booking.eventId, { booking: id, departedAt: value.departedAt })
      return db.set('freight', id, value)
    })
  }

  expire(action: Action) {
    roleIs(action.actor, 'logistics')
    return this.service.run(action, 'dock-expire', {}, db => {
      const bookings = db.list<FreightBooking>('freight')
      const ids = expireBookings(bookings, action.minute)
      for (const id of ids) {
        const booking = requireItem(bookings, id, 'Booking')
        db.set('freight', id, booking)
        db.emit('dock.missed', booking.eventId, { booking: id, dockId: booking.dockId })
      }
      return { missed: ids }
    })
  }
}

