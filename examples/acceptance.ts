import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startService } from '../src/main.js'
import type { EventProposal, Site } from '../src/planning/agenda.js'
import type { Credential } from '../src/transport/input.js'

const site: Site = {
  zones: [{id: 'hall', name: 'River Hall', kind: 'hall', personLimit: 120,
    dock: 'dock', crewPool: 'crew', powerBus: 'bus'}],
  docks: [{id: 'dock', capacity: 2}],
  crewPools: [{id: 'crew', capacity: 6}],
  powerBuses: [{id: 'bus', capacity: 500}],
}

const credentials = (['organizer', 'logistics', 'facilities', 'electrical', 'inspector', 'gate'] as const)
  .map((role): Credential => ({id: role, role, token: randomBytes(32).toString('hex')}))
const tokens = new Map(credentials.map(item => [item.id, item.token]))
const directory = await mkdtemp(join(tmpdir(), 'venue-acceptance-'))
let now = 100
let counter = 0
const options = {
  database: join(directory, 'venue.sqlite'), credentials, site, host: '127.0.0.1', port: 0,
  currentMinute: () => now,
}
let service: Awaited<ReturnType<typeof startService>> | undefined

function proposal(id: string, minute: number, kind: EventProposal['kind']): EventProposal {
  return {id, title: id === 'trade' ? 'Trade Fair' : 'Evening Concert', kind, organizerId: 'organizer',
    zoneId: 'hall', setup: {start: minute, end: minute + 10},
    publicHours: {start: minute + 10, end: minute + 20}, teardown: {start: minute + 20, end: minute + 25},
    audienceLimit: 20, crew: 4, watts: 140}
}

async function request(path: string, actor?: string, body?: unknown) {
  assert(service)
  const headers: Record<string, string> = {}
  if (actor) headers.authorization = 'Bearer ' + tokens.get(actor)
  if (body) headers['content-type'] = 'application/json'
  const result = await fetch('http://127.0.0.1:' + service.port + path, {
    method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
  })
  return {status: result.status, body: await result.json()}
}

async function send(actor: string, type: string, data: object, expected = 200, commandId = 'accept' + ++counter) {
  const r = await request('/v1/commands', actor, {commandId, type, data})
  assert.equal(r.status, expected, JSON.stringify(r.body))
  return r.body
}

try {
  service = await startService(options)
  const trade = proposal('trade', 110, 'fair')
  const music = proposal('music', 135, 'concert')
  await send('organizer', 'schedule', trade)
  await send('organizer', 'schedule', music)
  await send('organizer', 'dock-reserve', {id: 'truck', eventId: 'trade', vehicle: 'TRUCK', purpose: 'outbound',
    bays: 1, start: 130, end: 135, contact: 'Vendor', cargo: 'Exhibition stands'})
  await send('organizer', 'ticket-issue', {id: 'party', eventId: 'music', ticketClass: 'standard', holder: 'Visitor', party: 3})
  now = 130
  await send('facilities', 'handoff-start', {eventId: 'trade'})
  await send('logistics', 'dock-arrive', {bookingId: 'truck', vehicle: 'TRUCK'})
  for (const [actor, step] of [['logistics', 'clear'], ['facilities', 'clean'], ['electrical', 'isolate'], ['inspector', 'inspect']]) {
    await send(actor, 'handoff-sign', {eventId: 'trade', step, receipt: 'verified-' + step})
  }
  now = 137
  const stopped = await send('facilities', 'handoff-release', {eventId: 'trade'}, 409)
  assert.equal(stopped.error.code, 'OCCUPANTS_REMAIN')
  assert.equal((await send('facilities', 'fitout-start', {eventId: 'music'}, 409)).error.code, 'TURNOVER_PENDING')
  console.log('Outgoing truck blocks handover and incoming setup.')
  await send('logistics', 'dock-depart', {bookingId: 'truck', dockId: 'dock'})
  await send('facilities', 'handoff-release', {eventId: 'trade'})
  await send('facilities', 'fitout-start', {eventId: 'music'})
  await send('electrical', 'fitout-measure', {eventId: 'music', report: {type: 'power', measuredWatts: 130, circuit: 'hall'}})
  await send('facilities', 'fitout-measure', {eventId: 'music', report: {type: 'layout', installedPlaces: 20, reference: 'Seating plan'}})
  await send('inspector', 'fitout-measure', {eventId: 'music', report: {type: 'egress', clear: true, inspection: 'Passage checked'}})
  await send('inspector', 'fitout-accept', {eventId: 'music'})
  now = 145
  await send('gate', 'gate-open', {eventId: 'music'})
  const first = await send('gate', 'gate-scan', {eventId: 'music', ticketId: 'party'}, 200, 'scan')
  assert.equal(first.result.inside, 3)
  await service.stop()
  service = await startService(options)
  now++
  const replay = await send('gate', 'gate-scan', {eventId: 'music', ticketId: 'party'}, 200, 'scan')
  assert.equal(replay.replayed, true)
  const current = (await request('/v1/gates/music', 'gate')).body
  assert.equal(current.counts.inside, 3)
  const bulletin = (await request('/v1/public/notices')).body
  assert(bulletin.entries.some((item: {kind: string}) => item.kind === 'admissions-open'))
  console.log('Facility release and commissioning permit admission. Restart preserves one scan and public notice.')
} finally {
  await service?.stop()
  await rm(directory, {recursive:true, force:true})
}

