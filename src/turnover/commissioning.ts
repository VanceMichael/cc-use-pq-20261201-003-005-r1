import { requireCondition } from '../domain.js'
import { type Action, VenueState } from '../service-state.js'
import { acceptFitout, logReport, pendingTests, startFitout, type Fitout, type FitoutReport } from './fitout.js'

export class CommissioningDesk {
  constructor(private readonly service: VenueState) {}

  start(action: Action, eventId: string) {
    return this.service.run(action, 'fitout-start', { eventId }, db => {
      const event = this.service.event(db, eventId)
      const record = db.get<Fitout>('fitouts', eventId)
      requireCondition(record, 'UNKNOWN_ITEM', 'No fit-out assigned')
      const previous = this.service.predecessorBlock(db, event, action.minute)
      const update = startFitout(record, event, action.actor, action.minute, previous)
      db.emit('fitout.started', eventId, { minute: action.minute, actor: action.actor.id })
      return db.set('fitouts', eventId, update)
    })
  }

  measure(action: Action, eventId: string, report: FitoutReport) {
    return this.service.run(action, 'fitout-measure', { eventId, report }, db => {
      const event = this.service.event(db, eventId)
      const record = db.get<Fitout>('fitouts', eventId)
      requireCondition(record, 'UNKNOWN_ITEM', 'No fit-out assigned')
      const update = logReport(record, event, action.actor, action.minute, report)
      db.emit('fitout.measurement', eventId, { latest: update.inspections.at(-1), pending: pendingTests(update) })
      return db.set('fitouts', eventId, update)
    })
  }

  accept(action: Action, eventId: string) {
    return this.service.run(action, 'fitout-accept', { eventId }, db => {
      const event = this.service.event(db, eventId)
      const record = db.get<Fitout>('fitouts', eventId)
      requireCondition(record, 'UNKNOWN_ITEM', 'No fit-out assigned')
      const update = acceptFitout(record, event, action.actor, action.minute)
      db.emit('fitout.accepted', eventId, { minute: action.minute, actor: action.actor.id })
      return db.set('fitouts', eventId, update)
    })
  }
}

