import { BusinessError, identifier, quantity, requireCondition } from '../domain.js'
import { Bookings } from '../planning/bookings.js'
import { TurnoverDesk } from '../turnover/desk.js'
import { CommissioningDesk } from '../turnover/commissioning.js'
import { DockDesk } from '../operations/dock-desk.js'
import { AdmissionDesk } from '../visitors/admission-desk.js'
import { OfflineDesk } from '../visitors/offline-desk.js'
import { ControlBoard } from '../operations/control-board.js'
import { steps } from '../turnover/handoff.js'
import { type Action, VenueState } from '../service-state.js'
import { eventProposal, fields, fitoutReport, freightInput, integer, known, offlineGrantInput,
  offlineResolveInput, offlineSyncInput, option, string, ticketInput } from './input.js'

type Handler = (action: Action, raw: unknown) => unknown

export interface IncomingAction {
  body: unknown
  actor: Action['actor']
  minute: number
}

export class CommandRouter {
  private readonly commands: ReadonlyMap<string, Handler>
  readonly board: ControlBoard

  constructor(state: VenueState) {
    const agenda = new Bookings(state)
    const turnover = new TurnoverDesk(state)
    const freight = new DockDesk(state)
    const fitout = new CommissioningDesk(state)
    const admissions = new AdmissionDesk(state)
    const offline = new OfflineDesk(state)
    const board = this.board = new ControlBoard(state)
    this.commands = new Map<string, Handler>([
      ['schedule', (action, raw) => agenda.schedule(action, eventProposal(raw))],
      ['revise', (action, raw) => {
        const data = known(fields(raw), ['proposal', 'revision', 'reason'])
        return agenda.revise(action, eventProposal(data.proposal), integer(data, 'revision'), string(data, 'reason'))
      }],
      ['cancel', (action, raw) => {
        const data = known(fields(raw), ['eventId', 'revision', 'reason'])
        return agenda.cancel(action, string(data, 'eventId'), integer(data, 'revision'), string(data, 'reason'))
      }],
      ['close-zone', (action, raw) => {
        const data = known(fields(raw), ['id', 'zoneId', 'start', 'end', 'reason'])
        return agenda.closeZone(action, {
          id: string(data, 'id'), zoneId: string(data, 'zoneId'),
          start: integer(data, 'start'), end: integer(data, 'end'), reason: string(data, 'reason'),
        })
      }],
      ['handoff-start', (action, raw) => {
        const data = known(fields(raw), ['eventId'])
        return turnover.start(action, string(data, 'eventId'))
      }],
      ['handoff-sign', (action, raw) => {
        const data = known(fields(raw), ['eventId', 'step', 'receipt'])
        return turnover.sign(action, string(data, 'eventId'), option(data, 'step', steps), string(data, 'receipt'))
      }],
      ['handoff-block', (action, raw) => {
        const data = known(fields(raw), ['eventId', 'obstructionId', 'description'])
        return turnover.block(action, string(data, 'eventId'), string(data, 'obstructionId'), string(data, 'description'))
      }],
      ['handoff-resolve', (action, raw) => {
        const data = known(fields(raw), ['eventId', 'obstructionId'])
        return turnover.resolve(action, string(data, 'eventId'), string(data, 'obstructionId'))
      }],
      ['handoff-release', (action, raw) => {
        const data = known(fields(raw), ['eventId'])
        return turnover.complete(action, string(data, 'eventId'))
      }],
      ['fitout-start', (action, raw) => {
        const data = known(fields(raw), ['eventId'])
        return fitout.start(action, string(data, 'eventId'))
      }],
      ['fitout-measure', (action, raw) => {
        const data = known(fields(raw), ['eventId', 'report'])
        return fitout.measure(action, string(data, 'eventId'), fitoutReport(data.report))
      }],
      ['fitout-accept', (action, raw) => {
        const data = known(fields(raw), ['eventId'])
        return fitout.accept(action, string(data, 'eventId'))
      }],
      ['dock-reserve', (action, raw) => freight.reserve(action, freightInput(raw))],
      ['dock-withdraw', (action, raw) => {
        const data = known(fields(raw), ['bookingId', 'reason'])
        return freight.withdraw(action, string(data, 'bookingId'), string(data, 'reason'))
      }],
      ['dock-arrive', (action, raw) => {
        const data = known(fields(raw), ['bookingId', 'vehicle'])
        return freight.arrive(action, string(data, 'bookingId'), string(data, 'vehicle'))
      }],
      ['dock-depart', (action, raw) => {
        const data = known(fields(raw), ['bookingId', 'dockId'])
        return freight.depart(action, string(data, 'bookingId'), string(data, 'dockId'))
      }],
      ['dock-expire', (action, raw) => {
        known(fields(raw), [])
        return freight.expire(action)
      }],
      ['ticket-issue', (action, raw) => admissions.issue(action, ticketInput(raw))],
      ['ticket-void', (action, raw) => {
        const data = known(fields(raw), ['ticketId', 'reason'])
        return admissions.void(action, string(data, 'ticketId'), string(data, 'reason'))
      }],
      ['gate-open', (action, raw) => {
        const data = known(fields(raw), ['eventId'])
        return admissions.open(action, string(data, 'eventId'))
      }],
      ['gate-close', (action, raw) => {
        const data = known(fields(raw), ['eventId'])
        return admissions.close(action, string(data, 'eventId'))
      }],
      ['gate-hold', (action, raw) => {
        const data = known(fields(raw), ['eventId', 'holdId', 'reason'])
        return admissions.hold(action, string(data, 'eventId'), string(data, 'holdId'), string(data, 'reason'))
      }],
      ['gate-lift', (action, raw) => {
        const data = known(fields(raw), ['eventId', 'holdId'])
        return admissions.lift(action, string(data, 'eventId'), string(data, 'holdId'))
      }],
      ['gate-scan', (action, raw) => {
        const data = known(fields(raw), ['ticketId', 'eventId'])
        return admissions.scan(action, string(data, 'ticketId'), string(data, 'eventId'))
      }],
      ['gate-exit', (action, raw) => {
        const data = known(fields(raw), ['ticketId', 'eventId'])
        return admissions.exit(action, string(data, 'ticketId'), string(data, 'eventId'))
      }],
      ['offline-grant', (action, raw) => offline.grant(action, offlineGrantInput(raw))],
      ['offline-recall', (action, raw) => {
        const data = known(fields(raw), ['grantId'])
        return offline.recall(action, string(data, 'grantId'))
      }],
      ['offline-sync', (action, raw) => offline.sync(action, offlineSyncInput(raw))],
      ['offline-resolve', (action, raw) => offline.resolve(action, offlineResolveInput(raw))],
      ['notice-acknowledge', (action, raw) => {
        const data = known(fields(raw), ['deliveryId'])
        return board.acknowledge(action, string(data, 'deliveryId'))
      }],
    ])
  }

  dispatch(incoming: IncomingAction) {
    const body = known(fields(incoming.body), ['commandId', 'expectedVersion', 'type', 'data'])
    const type = string(body, 'type')
    const commandId = identifier(string(body, 'commandId'))
    const expectedVersion = body.expectedVersion === undefined ? undefined
      : quantity(integer(body, 'expectedVersion'), 'expectedVersion', 0, Number.MAX_SAFE_INTEGER)
    const handler = this.commands.get(type)
    if (!handler) throw new BusinessError('UNKNOWN_COMMAND', 'Command is not supported')
    requireCondition(body.data !== undefined, 'INVALID_BODY', 'data is required')
    return handler({ actor: incoming.actor, envelope: { commandId, expectedVersion }, minute: incoming.minute }, body.data)
  }
}

