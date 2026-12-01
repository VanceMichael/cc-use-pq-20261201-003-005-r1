import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { startService } from '../src/main.js'
import type { EventProposal, Site } from '../src/planning/agenda.js'
import type { BookingInput, Purpose } from '../src/operations/freight.js'
import type { Credential } from '../src/transport/input.js'
import type { Role } from '../src/turnover/handoff.js'

export const site: Site = {
  zones: [
    { id: 'hall', name: 'River Hall', kind: 'hall', personLimit: 140, dock: 'east', crewPool: 'main', powerBus: 'day' },
    { id: 'yard', name: 'Outdoor Court', kind: 'outdoor', personLimit: 220, dock: 'east', crewPool: 'main', powerBus: 'day' },
    { id: 'court', name: 'Match Hall', kind: 'court', personLimit: 50, dock: 'west', crewPool: 'sport', powerBus: 'night' },
  ],
  docks: [{ id: 'east', capacity: 2 }, { id: 'west', capacity: 1 }],
  crewPools: [{ id: 'main', capacity: 8 }, { id: 'sport', capacity: 3 }],
  powerBuses: [{ id: 'day', capacity: 400 }, { id: 'night', capacity: 100 }],
}

const assignments: [string, Role][] = [
  ['org', 'organizer'], ['other', 'organizer'], ['yardman', 'logistics'],
  ['crew', 'facilities'], ['tech', 'electrical'], ['examiner', 'inspector'], ['gate', 'gate'],
]

export function plan(id: string, begin = 100, zoneId = 'hall', props: Partial<EventProposal> = {}): EventProposal {
  return {
    id, title: 'Public event ' + id, kind: 'fair', zoneId, organizerId: 'org',
    setup: { start: begin, end: begin + 10 },
    publicHours: { start: begin + 10, end: begin + 20 },
    teardown: { start: begin + 20, end: begin + 25 },
    audienceLimit: 20, crew: 3, watts: 120, ...props,
  }
}

export function freight(id: string, eventId: string, start: number, end: number,
  purpose: Purpose = 'inbound', bays = 1, vehicle = id): BookingInput {
  return { id, eventId, vehicle, start, end, purpose, bays, contact: 'Freight office', cargo: 'Staging material' }
}

export interface Reply {
  status: number
  data: any
}

export async function ground(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'venue-testing-'))
  const database = join(directory, 'venue.sqlite')
  const credentials: Credential[] = assignments.map(([id, role]) => ({ id, role, token: randomBytes(32).toString('hex') }))
  const tokenMap = new Map(credentials.map(c => [c.id, c.token]))
  let now = 50
  const options = {
    database, credentials, site, host: '127.0.0.1', port: 0,
    currentMinute: () => now, onError: (error: unknown) => { throw error },
  }
  let service = await startService(options)
  let sequence = 0

  t.after(async () => {
    await service.stop()
    await rm(directory, { recursive: true, force: true })
  })

  async function request(route: string, user?: string, body?: unknown, options: RequestInit = {}): Promise<Reply> {
    const headers = new Headers(options.headers)
    if (user) headers.set('authorization', 'Bearer ' + tokenMap.get(user))
    if (body !== undefined) headers.set('content-type', 'application/json')
    const res = await fetch('http://127.0.0.1:' + service.port + route, {
      method: body === undefined ? 'GET' : 'POST',
      ...options,
      headers,
      body: body === undefined ? options.body : JSON.stringify(body),
    })
    return { status: res.status, data: await res.json() }
  }

  async function command(user: string, type: string, data: unknown, extra: object = {}) {
    return request('/v1/commands', user, { commandId: 'k' + ++sequence, type, data, ...extra })
  }

  async function ok(user: string, type: string, data: unknown, extra: object = {}) {
    const res = await command(user, type, data, extra)
    assert.equal(res.status, 200, JSON.stringify(res.data))
    return res.data
  }

  async function denied(expected: string, user: string, type: string, data: unknown, extra: object = {}) {
    const res = await command(user, type, data, extra)
    assert.notEqual(res.status, 200)
    assert.equal(res.data.error.code, expected, JSON.stringify(res.data))
    return res.data.error.detail
  }

  return {
    request, command, ok, denied,
    time(value: number) { now = value },
    async reopen() {
      await service.stop()
      service = await startService(options)
    },
    async commission(event: EventProposal) {
      const eventId = event.id
      await ok('crew', 'fitout-start', { eventId })
      await ok('tech', 'fitout-measure', { eventId,
        report: { type: 'power', measuredWatts: event.watts - 1, circuit: 'north' } })
      await ok('crew', 'fitout-measure', { eventId,
        report: { type: 'layout', installedPlaces: event.audienceLimit, reference: 'auditorium map' } })
      await ok('examiner', 'fitout-measure', { eventId,
        report: { type: 'egress', clear: true, inspection: 'ramp check' } })
      await ok('examiner', 'fitout-accept', { eventId })
    },
    async signRelease(eventId: string) {
      await ok('yardman', 'handoff-sign', { eventId, step: 'clear', receipt: 'cleared' })
      await ok('crew', 'handoff-sign', { eventId, step: 'clean', receipt: 'cleaned' })
      await ok('tech', 'handoff-sign', { eventId, step: 'isolate', receipt: 'isolated' })
      await ok('examiner', 'handoff-sign', { eventId, step: 'inspect', receipt: 'certified' })
    },
  }
}

