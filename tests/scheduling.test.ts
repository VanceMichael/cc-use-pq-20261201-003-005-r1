import assert from 'node:assert/strict'
import test from 'node:test'
import { Agenda } from '../src/planning/agenda.js'
import { BusinessError, peakDemand } from '../src/domain.js'
import { ground, plan, site, freight } from './fixture.js'

test('physical use prevents overlapping intervals but allows exact adjacency', async t => {
  const v = await ground(t)
  const before = plan('before', 100)
  const writes = await v.ok('org', 'schedule', before)
  assert.equal(writes.result.event.revision, 1)
  const overlap = await v.denied('ZONE_OCCUPIED', 'org', 'schedule', plan('overlap', 124))
  assert.equal(overlap.eventId, 'before')
  await v.ok('org', 'schedule', plan('after', 125))
  v.time(126)
  const board = await v.request('/v1/zones/hall', 'crew')
  assert.equal(board.status, 200)
  assert.deepEqual(board.data.events.map((r: {id: string}) => r.id), ['after'])
  assert.equal(board.data.events[0].phase, 'setup')
  assert.equal(board.data.events[0].previous, 'before')
  assert.equal(board.data.events[0].receivedClearance, false)
})

test('same equipment pool clips half-open intervals and prevents double commitment', async t => {
  const v = await ground(t)
  const before = plan('primary', 100, 'hall', { crew: 6, watts: 260 })
  await v.ok('org', 'schedule', before)
  const busyCrew = plan('busycrew', 102, 'yard', { crew: 3, watts: 80 })
  const crewDenial = await v.denied('CREW_CAPACITY', 'org', 'schedule', busyCrew)
  assert.equal(crewDenial.pool, 'main')
  const busyPower = plan('busypower', 106, 'yard', { crew: 2, watts: 150 })
  const powerDenial = await v.denied('POWER_CAPACITY', 'org', 'schedule', busyPower)
  assert.equal(powerDenial.bus, 'day')
  await v.ok('org', 'schedule', plan('shifted', 120, 'yard', { crew: 2, watts: 150 }))
  const agenda = await v.request('/v1/public/schedule')
  assert.equal(agenda.data.version, 2)
  assert.deepEqual(agenda.data.events.map((x: {id: string}) => x.id), ['primary', 'shifted'])
})

test('scheduled closure respects occupied plans and cannot be inserted retroactively', async t => {
  const v = await ground(t)
  const closure = { id: 'wash', zoneId: 'hall', start: 110, end: 130, reason: 'Floor seal' }
  await v.denied('ROLE_REQUIRED', 'org', 'close-zone', closure)
  await v.ok('org', 'schedule', plan('demo'))
  const occupied = await v.denied('ACTIVITY_BOOKED', 'crew', 'close-zone', closure)
  assert.deepEqual(occupied.affected, ['demo'])
  await v.ok('org', 'cancel', { eventId: 'demo', revision: 1, reason: 'Relocated externally' })
  await v.ok('crew', 'close-zone', closure)
  await v.denied('ZONE_CLOSED', 'org', 'schedule', plan('new', 125))
  await v.ok('org', 'schedule', plan('after', 130))
  v.time(90)
  await v.denied('CLOSURE_IN_PAST', 'crew', 'close-zone', { ...closure, id: 'late', start: 80, end: 85 })
  const board = await v.request('/v1/zones/hall', 'crew')
  assert.deepEqual(board.data.closures, [closure])
})

test('revision updates admission commitments, voids freight and leaves an attributable notice atomically', async t => {
  const v = await ground(t)
  const first = plan('revision')
  await v.ok('org', 'schedule', first)
  const slot = freight('truck1', first.id, 100, 104)
  await v.ok('org', 'dock-reserve', slot)
  const input = { id: 'guest1', eventId: first.id, holder: 'Guest', ticketClass: 'accessible', party: 4 }
  await v.ok('org', 'ticket-issue', input)
  const after = plan(first.id, 150)
  await v.denied('ROLE_REQUIRED', 'other', 'revise', { proposal: after, revision: 1, reason: 'Move' })
  await v.denied('OUTSTANDING_TICKETS', 'org', 'revise', {
    proposal: { ...after, audienceLimit: 2 }, revision: 1, reason: 'Move',
  })
  const dockBefore = await v.request('/v1/docks/east', 'yardman')
  assert.equal(dockBefore.data.upcoming[0].id, 'truck1')
  await v.denied('STALE_EVENT', 'org', 'revise', { proposal: after, revision: 2, reason: 'Move' })
  const saved = await v.ok('org', 'revise', { proposal: after, revision: 1, reason: 'Later timetable' })
  assert.equal(saved.result.event.revision, 2)
  assert.deepEqual(saved.result.ticketIds, ['guest1'])
  assert.deepEqual(saved.result.voidSlots, ['truck1'])
  assert.deepEqual((await v.request('/v1/docks/east', 'yardman')).data.upcoming, [])
  const notices = (await v.request('/v1/public/notices')).data.entries
  assert.equal(notices.length, 2)
  assert.equal(notices[1].publicStart, 160)
  assert.equal(notices[1].text, 'Later timetable')
  v.time(151)
  await v.commission(after)
  v.time(160)
  await v.ok('gate', 'gate-open', { eventId: first.id })
  const scan = await v.ok('gate', 'gate-scan', { eventId: first.id, ticketId: 'guest1' })
  assert.equal(scan.result.ticket.eventRevision, 2)
  assert.equal(scan.result.inside, 4)
})

test('immutable site configuration rejects incompatible source files and valid unsupported event kinds', () => {
  assert.throws(() => new Agenda({ ...site, zones: [site.zones[0], site.zones[0]] }),
    (error: unknown) => error instanceof BusinessError && error.code === 'DUPLICATE_INPUT')
  assert.throws(() => new Agenda({ ...site, docks: [{id: 'single', capacity: 2}] }),
    (error: unknown) => error instanceof BusinessError && error.code === 'UNKNOWN_ITEM')
  const agenda = new Agenda(site)
  assert.throws(() => agenda.proposal(plan('a', 100, 'court')),
    (error: unknown) => error instanceof BusinessError && error.code === 'ZONE_KIND')
  assert.throws(() => agenda.proposal(plan('a', 100, 'court', {kind: 'sport', audienceLimit: 65})),
    (error: unknown) => error instanceof BusinessError && error.code === 'BAD_QUANTITY')
  assert.equal(agenda.proposal(plan('a', 100, 'court', {kind: 'sport'})).zoneId, 'court')
  const reservations = [
    {key: 'too-old', start: 2, end: 9, demand: 25},
    {key: 'first', start: 5, end: 12, demand: 2},
    {key: 'second', start: 12, end: 15, demand: 3},
    {key: 'boundary', start: 16, end: 18, demand: 8},
  ]
  assert.equal(peakDemand(reservations, {start: 10, end: 16}), 3)
})

