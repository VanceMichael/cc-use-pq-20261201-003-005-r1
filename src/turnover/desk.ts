import { BusinessError, clock, requireCondition, textCompare } from '../domain.js'
import { type Action, VenueState } from '../service-state.js'
import { begin, release, type Handoff, type Step, addCheck, raiseObstruction, resolveObstruction } from './handoff.js'
import { type FreightBooking } from '../operations/freight.js'
import { unverifiedCount, type OfflineRecord } from '../visitors/offline.js'
import { ticketTotals, type Ticket } from '../visitors/tickets.js'
import type { ScheduledEvent } from '../planning/agenda.js'
import type { WriteView } from '../storage/ledger.js'

export class TurnoverDesk {
  constructor(private readonly service: VenueState) {}

  start(action: Action, eventId: string) {
    return this.service.run(action, 'handoff-start', { eventId }, db => {
      const event = this.service.event(db, eventId)
      const gate = this.service.gate(db, event)
      requireCondition(gate.stage !== 'open' || action.minute >= event.publicHours.end,
        'VISITORS_ARRIVING', 'Cannot start while event receives visitors')
      const record = begin(this.service.handoff(db, event), event, action.actor, action.minute)
      return this.persist(db, event, record, 'handoff.started')
    })
  }

  sign(action: Action, eventId: string, step: Step, receipt: string) {
    return this.service.run(action, 'handoff-sign', { eventId, step, receipt }, db => {
      const event = this.service.event(db, eventId)
      const record = addCheck(this.service.handoff(db, event), event, action.actor, step, action.minute, receipt)
      return this.persist(db, event, record, 'handoff.signed', { step, receipt })
    })
  }

  block(action: Action, eventId: string, obstructionId: string, description: string) {
    return this.service.run(action, 'handoff-block', { eventId, obstructionId, description }, db => {
      const event = this.service.event(db, eventId)
      const record = raiseObstruction(this.service.handoff(db, event), event, action.actor,
        action.minute, obstructionId, description)
      return this.persist(db, event, record, 'handoff.obstructed', { obstructionId })
    })
  }

  resolve(action: Action, eventId: string, obstructionId: string) {
    return this.service.run(action, 'handoff-resolve', { eventId, obstructionId }, db => {
      const event = this.service.event(db, eventId)
      const record = resolveObstruction(this.service.handoff(db, event), event, action.actor, action.minute, obstructionId)
      return this.persist(db, event, record, 'handoff.unobstructed', { obstructionId })
    })
  }

  complete(action: Action, eventId: string) {
    return this.service.run(action, 'handoff-release', { eventId }, db => {
      const event = this.service.event(db, eventId)
      const trucks = [...db.list<FreightBooking>('freight').values()]
        .filter(item => item.eventId === event.id && item.state === 'inside')
        .map(item => item.id).sort(textCompare)
      const visitors = ticketTotals(db.list<Ticket>('tickets').values(), event).inside
      const unverified = unverifiedCount(db.list<OfflineRecord>('offlineRecords').values(), event.id)
      if (unverified > 0) {
        throw new BusinessError('UNVERIFIED_ADMISSIONS',
          'Offline admissions still await verification and cannot be counted as gone', { unverified })
      }
      const record = release(this.service.handoff(db, event), event, action.actor, clock(action.minute), trucks, visitors)
      this.service.send(db, event, 'released', action.minute, 'Zone released by facilities')
      this.persist(db, event, record, 'handoff.released', { releasedAt: record.releasedAt })
      return record
    })
  }

  private persist(db: WriteView, event: ScheduledEvent, record: Handoff, topic: string, data: object = {}) {
    db.emit(topic, event.id, { stage: record.stage, updatedAt: record.lastAction, ...data })
    return db.set('handoffs', event.id, record)
  }
}

