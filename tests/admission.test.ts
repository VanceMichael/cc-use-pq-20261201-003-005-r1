import assert from 'node:assert/strict'
import test from 'node:test'
import { ground, plan } from './fixture.js'

test('a hold pauses new arrivals but allows departures, with a public resumption only after the last hold', async t => {
  const v = await ground(t)
  const event = plan('entry', 100, 'hall', { audienceLimit: 7 })
  await v.ok('org', 'schedule', event)
  await v.ok('org', 'ticket-issue', {id: 'alice', eventId: event.id, holder: 'Party Alice', party: 4, ticketClass: 'accessible'})
  await v.ok('org', 'ticket-issue', {id: 'wren', eventId: event.id, holder: 'Party Wren', party: 2, ticketClass: 'standard'})
  const rejected = await v.denied('TICKET_CAPACITY', 'org', 'ticket-issue',
    {id: 'excess', eventId: event.id, holder: 'Other party', party: 2, ticketClass: 'standard'})
  assert.equal(rejected.remaining, 1)
  v.time(100)
  await v.commission(event)
  await v.denied('OPEN_BLOCKED', 'gate', 'gate-open', {eventId: event.id})
  v.time(110)
  await v.ok('gate', 'gate-open', {eventId: event.id})
  await v.denied('WRONG_EVENT', 'gate', 'gate-scan', {eventId: 'bogus', ticketId: 'alice'})
  await v.ok('gate', 'gate-scan', {eventId: event.id, ticketId: 'alice'})
  await v.denied('TICKET_ALREADY_USED', 'gate', 'gate-scan', {eventId: event.id, ticketId: 'alice'})
  await v.ok('gate', 'gate-hold', {eventId: event.id, holdId: 'one', reason: 'Do not expose this detail'})
  await v.ok('crew', 'gate-hold', {eventId: event.id, holdId: 'two', reason: 'Operator inspecting queue'})
  const blocked = await v.denied('ENTRY_BLOCKED', 'gate', 'gate-scan', {eventId: event.id, ticketId: 'wren'})
  assert.deepEqual(blocked.reasons, ['SAFETY_HOLD'])
  await v.ok('gate', 'gate-exit', {eventId: event.id, ticketId: 'alice'})
  await v.denied('ROLE_REQUIRED', 'gate', 'gate-lift', {eventId: event.id, holdId: 'one'})
  v.time(113)
  await v.ok('crew', 'gate-lift', {eventId: event.id, holdId: 'one'})
  await v.denied('ENTRY_BLOCKED', 'gate', 'gate-scan', {eventId: event.id, ticketId: 'wren'})
  const pending = (await v.request('/v1/public/schedule')).data.events[0]
  assert.equal(pending.state, 'waiting')
  await v.ok('crew', 'gate-lift', {eventId: event.id, holdId: 'two'})
  await v.ok('gate', 'gate-scan', {eventId: event.id, ticketId: 'wren'})
  const notices = await v.request('/v1/public/notices')
  const kinds = notices.data.entries.map((r: {kind: string}) => r.kind)
  assert.deepEqual(kinds, ['scheduled', 'admissions-open', 'admissions-held', 'admissions-restored'])
  assert(!JSON.stringify(notices.data).includes('Do not expose this detail'))
  assert(!JSON.stringify(notices.data).includes('Party Alice'))
  const gate = (await v.request('/v1/gates/entry', 'gate')).data
  assert.equal(gate.counts.inside, 2)
  assert.equal(gate.counts.used, 4)
  assert.equal(gate.counts.available, 1)
})

test('visitor occupancy blocks outgoing release even after admission ends', async t => {
  const v = await ground(t)
  const event = plan('first')
  await v.ok('org', 'schedule', event)
  await v.ok('org', 'schedule', plan('second', 125))
  await v.ok('org', 'ticket-issue', {id: 'special', eventId: event.id, holder: 'Visitor', party: 3, ticketClass: 'standard'})
  v.time(100)
  await v.commission(event)
  v.time(110)
  await v.ok('gate', 'gate-open', {eventId: event.id})
  await v.ok('gate', 'gate-scan', {eventId: event.id, ticketId: 'special'})
  v.time(120)
  await v.ok('gate', 'gate-close', {eventId: event.id})
  await v.ok('crew', 'handoff-start', {eventId: event.id})
  await v.signRelease(event.id)
  const refusal = await v.denied('OCCUPANTS_REMAIN', 'crew', 'handoff-release', {eventId: event.id})
  assert.equal(refusal.attendance, 3)
  assert.deepEqual(refusal.trucksStillInside, [])
  v.time(126)
  await v.denied('TURNOVER_PENDING', 'crew', 'fitout-start', {eventId: 'second'})
  await v.ok('gate', 'gate-exit', {eventId: event.id, ticketId: 'special'})
  await v.ok('crew', 'handoff-release', {eventId: event.id})
  await v.ok('crew', 'fitout-start', {eventId: 'second'})
  const outgoing = (await v.request('/v1/events/first', 'crew')).data
  assert.equal(outgoing.attendance.used, 3)
  const incoming = (await v.request('/v1/events/second', 'crew')).data
  assert.equal(incoming.fitout.stage, 'working')
})

test('parallel scan commands cannot admit a ticket twice', async t => {
  const v = await ground(t)
  const event = plan('parallel')
  await v.ok('org', 'schedule', event)
  await v.ok('org', 'ticket-issue', { id: 'one', eventId: event.id, holder: 'Group', party: 5, ticketClass: 'standard' })
  v.time(100)
  await v.commission(event)
  v.time(110)
  await v.ok('gate', 'gate-open', {eventId: event.id})
  const runs = await Promise.all([
    v.command('gate', 'gate-scan', {eventId: event.id, ticketId: 'one'}),
    v.command('gate', 'gate-scan', {eventId: event.id, ticketId: 'one'}),
  ])
  assert.deepEqual(runs.map(r => r.status).sort(), [200, 409])
  const denied = runs.find(r => r.status === 409)
  assert.equal(denied?.data.error.code, 'TICKET_ALREADY_USED')
  const board = (await v.request('/v1/gates/parallel', 'gate')).data
  assert.equal(board.counts.inside, 5)
  assert.equal(board.inside.length, 1)
})

