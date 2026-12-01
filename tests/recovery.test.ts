import assert from 'node:assert/strict'
import test from 'node:test'
import { ground, freight, plan } from './fixture.js'

test('identical command retries across process restart return the original result and preserve audit order', async t => {
  const v = await ground(t)
  const first = plan('one')
  const payload = { type: 'schedule', data: first, commandId: 'persist', expectedVersion: 0 }
  const saved = await v.request('/v1/commands', 'org', payload)
  assert.equal(saved.status, 200)
  assert.equal(saved.data.replayed, false)
  assert.equal(saved.data.version, 1)

  await v.reopen()
  v.time(60)
  const replayed = await v.request('/v1/commands', 'org', { ...payload, data: { ...first, id: 'one' } })
  assert.equal(replayed.status, 200)
  assert.equal(replayed.data.replayed, true)
  assert.deepEqual(replayed.data.result, saved.data.result)
  const savedAgenda = await v.request('/v1/public/schedule')
  assert.equal(savedAgenda.data.events.length, 1)

  await v.denied('IDEMPOTENCY_CONFLICT', 'org', 'schedule', plan('two', 160), { commandId: 'persist' })
  const outdated = await v.denied('VERSION_CONFLICT', 'org', 'schedule', plan('two', 160),
    { commandId: 'reusable', expectedVersion: 0 })
  assert.equal(outdated.version, 1)
  await v.ok('org', 'schedule', plan('two', 160), { commandId: 'reusable', expectedVersion: 1 })
  const audit1 = (await v.request('/v1/audit?limit=1', 'crew')).data
  assert.deepEqual(audit1.entries.map((x: { topic: string }) => x.topic), ['event.scheduled', 'notice.published'])
  assert.equal(audit1.entries[0].ordinal, 1)
  assert.equal(audit1.entries[1].ordinal, 2)
  assert.equal(audit1.next, 1)
  const audit2 = (await v.request('/v1/audit?after=1&limit=1', 'crew')).data
  assert.equal(audit2.next, 2)
  assert(audit2.entries.every((x: { eventId: string }) => x.eventId === 'two'))
})

test('a vehicle overstaying its reservation blocks dock arrival and a no-show does not erase an occupied bay', async t => {
  const v = await ground(t)
  await v.ok('org', 'schedule', plan('one', 100))
  await v.ok('org', 'schedule', plan('two', 100, 'yard'))
  await v.ok('org', 'dock-reserve', freight('large', 'one', 100, 105, 'inbound', 2))
  await v.denied('DOCK_CAPACITY', 'org', 'dock-reserve', freight('small', 'two', 104, 110))
  await v.denied('VEHICLE_BOOKED', 'org', 'dock-reserve', freight('alias', 'one', 101, 105, 'inbound', 1, 'LARGE'))
  await v.ok('org', 'dock-reserve', freight('small', 'two', 105, 110))
  v.time(100)
  await v.ok('yardman', 'dock-arrive', {bookingId: 'large', vehicle: 'large'})
  v.time(105)
  const full = await v.denied('DOCK_FULL', 'yardman', 'dock-arrive', { bookingId: 'small', vehicle: 'small' })
  assert.equal(full.occupied, 2)
  await v.denied('WRONG_VEHICLE', 'yardman', 'dock-arrive', { bookingId: 'small', vehicle: 'different' })
  v.time(110)
  const expiry = await v.ok('yardman', 'dock-expire', {})
  assert.deepEqual(expiry.result.missed, ['small'])
  const board = (await v.request('/v1/docks/east', 'yardman')).data
  assert.equal(board.occupancy, 2)
  assert.deepEqual(board.inside.map((row: {id: string}) => row.id), ['large'])
  await v.ok('yardman', 'dock-depart', {bookingId: 'large', dockId: 'east'})
  assert.equal((await v.request('/v1/docks/east', 'yardman')).data.occupancy, 0)
})

test('organization ownership applies to event queries, internal delivery acknowledgments and audits', async t => {
  const v = await ground(t)
  await v.ok('org', 'schedule', plan('restricted'))
  const anonymous = await v.request('/v1/events/restricted')
  assert.equal(anonymous.status, 401)
  const other = await v.request('/v1/events/restricted', 'other')
  assert.equal(other.status, 403)
  const notAny = await v.request('/v1/audit', 'org')
  assert.equal(notAny.status, 403)
  assert.equal((await v.request('/v1/audit?event=restricted', 'other')).status, 403)
  assert.equal((await v.request('/v1/inbox', 'other')).data.entries.length, 0)
  const mine = (await v.request('/v1/inbox?event=restricted', 'org')).data.entries
  assert.equal(mine.length, 1)
  assert.equal(mine[0].delivery.acknowledgedAt, null)
  await v.denied('ROLE_REQUIRED', 'other', 'notice-acknowledge', { deliveryId: mine[0].delivery.id })
  await v.ok('org', 'notice-acknowledge', { deliveryId: mine[0].delivery.id })
  await v.denied('ACK_ALREADY_RECORDED', 'org', 'notice-acknowledge', { deliveryId: mine[0].delivery.id })
  const delivered = (await v.request('/v1/inbox?event=restricted', 'org')).data.entries
  assert.equal(delivered[0].delivery.acknowledgedBy, 'org')
  assert.equal((await v.request('/v1/public/notices')).data.entries[0].acknowledgedBy, undefined)
})

test('HTTP request validation preserves ledger after rejected input', async t => {
  const v = await ground(t)
  const invalid = await v.command('org', 'schedule', { ...plan('one'), extra: 'invalid' })
  assert.equal(invalid.status, 400)
  assert.deepEqual(invalid.data.error.detail.fields, ['extra'])
  const duplicate = await v.request('/v1/public/schedule?horizon=4&horizon=5')
  assert.equal(duplicate.status, 400)
  assert.equal(duplicate.data.error.code, 'INVALID_QUERY')
  const media = await v.request('/v1/commands', 'org', undefined, { method: 'POST', body: 'raw', headers: {'content-type': 'text/plain'} })
  assert.equal(media.status, 415)
  const broken = await v.request('/v1/commands', 'org', undefined, { method: 'POST', body: '{', headers: {'content-type': 'application/json'} })
  assert.equal(broken.status, 400)
  assert.equal(broken.data.error.code, 'INVALID_JSON')
  const large = await v.request('/v1/commands', 'org', { data: 'x'.repeat(65536), type: 'schedule', commandId: 'oversize' })
  assert.equal(large.status, 413)
  assert.equal((await v.request('/v1/public/notices')).data.version, 0)
  const route = await v.request('/v1/unknown', 'org')
  assert.equal(route.status, 404)
})


test('cancel leaves a durable notice and prevents reusing its tickets and reserved trucks', async t => {
  const v = await ground(t)
  const event = plan('cancelled')
  await v.ok('org', 'schedule', event)
  await v.ok('org', 'dock-reserve', freight('truck', event.id, 100, 104))
  await v.ok('org', 'ticket-issue', {id: 'ticket', eventId: event.id, ticketClass: 'standard', holder: 'Visitor', party: 1})
  const before = (await v.request('/v1/public/notices')).data.next
  const stop = await v.ok('org', 'cancel', {eventId: event.id, revision: 1, reason: 'Event withdrawn'})
  assert.deepEqual(stop.result.voidSlots, ['truck'])
  assert.deepEqual(stop.result.ticketIds, ['ticket'])
  const updated = await v.request('/v1/public/notices?after=' + before)
  assert.equal(updated.data.entries.length, 1)
  assert.equal(updated.data.entries[0].kind, 'cancelled')
  const schedule = await v.request('/v1/public/schedule')
  assert.deepEqual(schedule.data.events, [])
  assert.equal((await v.request('/v1/docks/east', 'yardman')).data.upcoming.length, 0)
  assert.equal((await v.request('/v1/events/cancelled', 'org')).data.attendance.void, 1)
  await v.denied('BAD_EVENT', 'org', 'ticket-issue',
    {id: 'ticket2', eventId: event.id, ticketClass: 'standard', holder: 'Visitor', party: 1})
  await v.ok('org', 'schedule', plan('replacement', 100))
})
