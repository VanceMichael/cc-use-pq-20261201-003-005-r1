import { BusinessError, identifier, label, requireCondition } from '../domain.js'
import { eventKinds, zonesKinds, type EventProposal, type ResourcePool, type Site, type Zone } from '../planning/agenda.js'
import { purposes, type BookingInput } from '../operations/freight.js'
import { ticketClasses, type TicketInput } from '../visitors/tickets.js'
import type { FitoutReport } from '../turnover/fitout.js'
import { roles, type Operator } from '../turnover/handoff.js'

export type Fields = Record<string, unknown>

export function fields(data: unknown, name = 'request'): Fields {
  requireCondition(data !== null && typeof data === 'object' && !Array.isArray(data),
    'INVALID_BODY', name + ' must be a JSON object')
  return data as Fields
}

export function known(object: Fields, names: readonly string[]): Fields {
  const unexpected = Object.keys(object).filter(key => !names.includes(key))
  if (unexpected.length) throw new BusinessError('INVALID_BODY', 'Unknown fields are not accepted', { fields: unexpected })
  return object
}

export function string(object: Fields, key: string): string {
  const value = object[key]
  requireCondition(typeof value === 'string', 'INVALID_BODY', key + ' must be a string')
  return value
}

export function integer(object: Fields, key: string): number {
  const value = object[key]
  requireCondition(typeof value === 'number' && Number.isSafeInteger(value), 'INVALID_BODY', key + ' must be an integer')
  return value
}

export function option<T extends string>(object: Fields, key: string, options: readonly T[]): T {
  const value = string(object, key)
  const parsed = options.find(item => item === value)
  requireCondition(parsed !== undefined, 'INVALID_BODY', key + ' must be one of: ' + options.join(', '))
  return parsed
}

function array(object: Fields, key: string): unknown[] {
  const value = object[key]
  requireCondition(Array.isArray(value), 'INVALID_BODY', key + ' must be an array')
  return value
}

export function timeRange(value: unknown) {
  const object = known(fields(value, 'time range'), ['start', 'end'])
  return { start: integer(object, 'start'), end: integer(object, 'end') }
}

export function eventProposal(value: unknown): EventProposal {
  const body = known(fields(value), [
    'id', 'title', 'kind', 'zoneId', 'organizerId', 'setup', 'publicHours', 'teardown', 'audienceLimit', 'crew', 'watts',
  ])
  return {
    id: identifier(string(body, 'id')),
    title: label(string(body, 'title')),
    kind: option(body, 'kind', eventKinds),
    zoneId: identifier(string(body, 'zoneId')),
    organizerId: identifier(string(body, 'organizerId')),
    setup: timeRange(body.setup),
    publicHours: timeRange(body.publicHours),
    teardown: timeRange(body.teardown),
    audienceLimit: integer(body, 'audienceLimit'),
    crew: integer(body, 'crew'),
    watts: integer(body, 'watts'),
  }
}

export function freightInput(value: unknown): BookingInput {
  const object = known(fields(value), ['id', 'eventId', 'vehicle', 'purpose', 'bays', 'start', 'end', 'contact', 'cargo'])
  return {
    id: identifier(string(object, 'id')), eventId: identifier(string(object, 'eventId')),
    vehicle: string(object, 'vehicle'), purpose: option(object, 'purpose', purposes),
    bays: integer(object, 'bays'), start: integer(object, 'start'), end: integer(object, 'end'),
    contact: string(object, 'contact'), cargo: string(object, 'cargo'),
  }
}

export function ticketInput(value: unknown): TicketInput {
  const body = known(fields(value), ['id', 'eventId', 'ticketClass', 'holder', 'party'])
  return {
    id: identifier(string(body, 'id')), eventId: identifier(string(body, 'eventId')),
    ticketClass: option(body, 'ticketClass', ticketClasses), holder: string(body, 'holder'),
    party: integer(body, 'party'),
  }
}

function pools(value: unknown): ResourcePool {
  const pool = known(fields(value), ['id', 'capacity'])
  return { id: identifier(string(pool, 'id')), capacity: integer(pool, 'capacity') }
}

function zone(value: unknown): Zone {
  const body = known(fields(value), ['id', 'name', 'kind', 'personLimit', 'dock', 'crewPool', 'powerBus'])
  return {
    id: identifier(string(body, 'id')), name: label(string(body, 'name')), kind: option(body, 'kind', zonesKinds),
    personLimit: integer(body, 'personLimit'), dock: identifier(string(body, 'dock')),
    crewPool: identifier(string(body, 'crewPool')), powerBus: identifier(string(body, 'powerBus')),
  }
}

export function siteConfig(value: unknown): Site {
  const body = known(fields(value, 'site'), ['zones', 'docks', 'crewPools', 'powerBuses'])
  return { zones: array(body, 'zones').map(zone), docks: array(body, 'docks').map(pools),
    crewPools: array(body, 'crewPools').map(pools), powerBuses: array(body, 'powerBuses').map(pools) }
}

export interface Credential extends Operator {
  token: string
}

export function operatorConfig(value: unknown): Credential[] {
  const data = fields(value, 'operators')
  known(data, ['operators'])
  return array(data, 'operators').map(value => {
    const object = known(fields(value), ['id', 'role', 'token'])
    const token = string(object, 'token')
    requireCondition(/^[A-Za-z0-9._~-]{24,128}$/.test(token), 'INVALID_CREDENTIAL', 'Invalid operator token format')
    return { id: identifier(string(object, 'id')), role: option(object, 'role', roles), token }
  })
}


export function fitoutReport(value: unknown): FitoutReport {
  const object = fields(value, 'report')
  const type = option(object, 'type', ['power', 'layout', 'egress'] as const)
  if (type === 'power') {
    known(object, ['type', 'measuredWatts', 'circuit'])
    return { type, measuredWatts: integer(object, 'measuredWatts'), circuit: string(object, 'circuit') }
  }
  if (type === 'layout') {
    known(object, ['type', 'installedPlaces', 'reference'])
    return { type, installedPlaces: integer(object, 'installedPlaces'), reference: string(object, 'reference') }
  }
  known(object, ['type', 'clear', 'inspection'])
  const clear = object.clear
  requireCondition(typeof clear === 'boolean', 'INVALID_BODY', 'clear must be a boolean')
  return { type, clear, inspection: string(object, 'inspection') }
}
