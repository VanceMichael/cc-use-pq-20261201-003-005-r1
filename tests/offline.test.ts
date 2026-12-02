import assert from 'node:assert/strict'
import test from 'node:test'
import { ground, plan } from './fixture.js'

test('reserved offline quota cannot be double-booked by online entrances and recall frees it', async t => {
  const v = await ground(t)
  const event = plan('quota', 100, 'hall', { audienceLimit: 20 })
  await v.ok('org', 'schedule', event)
  await v.ok('org', 'ticket-issue', { id: 't1', eventId: event.id, holder: 'One', party: 10, ticketClass: 'standard' })
  await v.ok('org', 'ticket-issue', { id: 't2', eventId: event.id, holder: 'Two', party: 6, ticketClass: 'standard' })
  await v.ok('org', 'ticket-issue', { id: 't3', eventId: event.id, holder: 'Three', party: 4, ticketClass: 'standard' })
  v.time(100)
  await v.commission(event)
  await v.denied('ROLE_REQUIRED', 'gate', 'offline-grant',
    { id: 'g1', eventId: event.id, checkpoint: 'east', quota: 5 })
  await v.denied('OFFLINE_CAPACITY', 'crew', 'offline-grant',
    { id: 'big', eventId: event.id, checkpoint: 'east', quota: 21 })
  const grant = await v.ok('crew', 'offline-grant', { id: 'g1', eventId: event.id, checkpoint: 'east', quota: 5 })
  assert.equal(grant.result.state, 'active')
  await v.denied('CHECKPOINT_RESERVED', 'crew', 'offline-grant',
    { id: 'g2', eventId: event.id, checkpoint: 'east', quota: 1 })
  v.time(110)
  await v.ok('gate', 'gate-open', { eventId: event.id })
  await v.ok('gate', 'gate-scan', { eventId: event.id, ticketId: 't1' })
  // 10 inside + 6 more + 5 reserved would exceed the audience limit of 20.
  await v.denied('AUDIENCE_OVERFLOW', 'gate', 'gate-scan', { eventId: event.id, ticketId: 't2' })
  const recalled = await v.ok('crew', 'offline-recall', { grantId: 'g1' })
  assert.equal(recalled.result.state, 'recalled')
  await v.ok('gate', 'gate-scan', { eventId: event.id, ticketId: 't2' })
  await v.ok('gate', 'gate-scan', { eventId: event.id, ticketId: 't3' })
  const board = (await v.request('/v1/gates/quota', 'gate')).data
  assert.equal(board.counts.inside, 20)
  const view = (await v.request('/v1/events/quota/offline', 'crew')).data
  assert.equal(view.reserved, 0)
  assert.equal(view.grants[0].state, 'recalled')
})

test('offline sync confirms within quota, quarantines excess, and replays re-uploads', async t => {
  const v = await ground(t)
  const event = plan('sync', 100, 'hall', { audienceLimit: 20 })
  await v.ok('org', 'schedule', event)
  for (const [id, party] of [['a', 2], ['b', 3], ['c', 4], ['d', 2]] as const) {
    await v.ok('org', 'ticket-issue', { id, eventId: event.id, holder: 'Party ' + id, party, ticketClass: 'standard' })
  }
  v.time(100)
  await v.commission(event)
  await v.ok('crew', 'offline-grant', { id: 'g1', eventId: event.id, checkpoint: 'east', quota: 5 })
  v.time(110)
  await v.ok('gate', 'gate-open', { eventId: event.id })
  v.time(115)
  const batch = {
    grantId: 'g1',
    records: [
      { recordId: 'r1', ticketId: 'a', party: 2, localMinute: 111 },
      { recordId: 'r2', ticketId: 'b', party: 3, localMinute: 112 },
      { recordId: 'r3', ticketId: 'c', party: 4, localMinute: 113 },
      { recordId: 'r4', ticketId: 'd', party: 5, localMinute: 113 },
      { recordId: 'r5', ticketId: 'ghost', party: 1, localMinute: 113 },
    ],
  }
  const first = await v.ok('gate', 'offline-sync', batch)
  assert.deepEqual(first.result.outcomes.map((o: any) => [o.recordId, o.status, o.reason]), [
    ['r1', 'confirmed', null],
    ['r2', 'confirmed', null],
    ['r3', 'quarantined', 'OVER_QUOTA'],
    ['r4', 'rejected', 'PARTY_MISMATCH'],
    ['r5', 'rejected', 'UNKNOWN_TICKET'],
  ])
  assert.equal(first.result.grant.used, 5)
  const during = (await v.request('/v1/events/sync/offline', 'crew')).data
  assert.equal(during.unverified, 4)
  assert.equal(during.records.find((r: any) => r.recordId === 'r3').insideRisk, true)
  // A repeated upload of the same device records returns the stored outcomes.
  const replay = await v.ok('gate', 'offline-sync', batch)
  assert(replay.result.outcomes.every((o: any) => o.replayed === true))
  assert.equal(replay.result.outcomes[2].status, 'quarantined')
  // A re-upload under a known record id but different content is flagged, not applied.
  const drift = await v.ok('gate', 'offline-sync',
    { grantId: 'g1', records: [{ recordId: 'r1', ticketId: 'a', party: 3, localMinute: 111 }] })
  assert.deepEqual(drift.result.outcomes[0],
    { recordId: 'r1', status: 'confirmed', reason: null, replayed: true, mismatch: true })
  await v.denied('ROLE_REQUIRED', 'gate', 'offline-resolve',
    { grantId: 'g1', recordId: 'r3', decision: 'reject', note: 'not my call' })
  const settled = await v.ok('crew', 'offline-resolve',
    { grantId: 'g1', recordId: 'r3', decision: 'reject', note: 'Party turned away at the fence' })
  assert.equal(settled.result.record.status, 'rejected')
  assert.equal(settled.result.record.resolution, 'Party turned away at the fence')
  const after = (await v.request('/v1/events/sync/offline', 'crew')).data
  assert.equal(after.unverified, 0)
  assert.equal(after.grants[0].used, 5)
  assert.equal(after.records.find((r: any) => r.recordId === 'r3').reason, 'OVER_QUOTA')
  await v.ok('gate', 'gate-exit', { eventId: event.id, ticketId: 'a' })
  const queue = (await v.request('/v1/gates/sync', 'gate')).data
  assert.equal(queue.counts.inside, 3)
  assert.equal(queue.counts.used, 2)
})

test('a ticket reported by two entrances is confirmed once and duplicates point at the holder', async t => {
  const v = await ground(t)
  const event = plan('clash', 100, 'hall', { audienceLimit: 20 })
  await v.ok('org', 'schedule', event)
  await v.ok('org', 'ticket-issue', { id: 'x', eventId: event.id, holder: 'X', party: 1, ticketClass: 'standard' })
  await v.ok('org', 'ticket-issue', { id: 'y', eventId: event.id, holder: 'Y', party: 1, ticketClass: 'standard' })
  v.time(100)
  await v.commission(event)
  await v.ok('crew', 'offline-grant', { id: 'ga', eventId: event.id, checkpoint: 'east', quota: 2 })
  await v.ok('crew', 'offline-grant', { id: 'gb', eventId: event.id, checkpoint: 'west', quota: 2 })
  v.time(110)
  await v.ok('gate', 'gate-open', { eventId: event.id })
  await v.ok('gate', 'gate-scan', { eventId: event.id, ticketId: 'x' })
  v.time(114)
  const east = await v.ok('gate', 'offline-sync', {
    grantId: 'ga',
    records: [
      { recordId: 'n1', ticketId: 'x', party: 1, localMinute: 111 },
      { recordId: 'n2', ticketId: 'y', party: 1, localMinute: 112 },
    ],
  })
  assert.deepEqual(east.result.outcomes.map((o: any) => [o.recordId, o.status]), [
    ['n1', 'duplicate'], ['n2', 'confirmed'],
  ])
  const west = await v.ok('gate', 'offline-sync', {
    grantId: 'gb', records: [{ recordId: 'm1', ticketId: 'y', party: 1, localMinute: 112 }],
  })
  assert.equal(west.result.outcomes[0].status, 'duplicate')
  const view = (await v.request('/v1/events/clash/offline', 'crew')).data
  const online = view.records.find((r: any) => r.recordId === 'n1')
  assert.equal(online.reason, 'ALREADY_ADMITTED')
  assert.equal(online.detail.source, 'online')
  const loser = view.records.find((r: any) => r.recordId === 'm1')
  assert.equal(loser.detail.source, 'east')
  assert.equal(view.grants.find((g: any) => g.id === 'ga').used, 1)
  assert.equal(view.grants.find((g: any) => g.id === 'gb').used, 0)
})

test('a stop order splits offline records into before, after, and undecidable', async t => {
  const v = await ground(t)
  const event = plan('stop', 100, 'hall', { audienceLimit: 20 })
  await v.ok('org', 'schedule', event)
  for (const id of ['p', 'q', 's']) {
    await v.ok('org', 'ticket-issue', { id, eventId: event.id, holder: 'Party ' + id, party: 1, ticketClass: 'standard' })
  }
  v.time(100)
  await v.commission(event)
  await v.ok('crew', 'offline-grant', { id: 'g1', eventId: event.id, checkpoint: 'east', quota: 5 })
  v.time(110)
  await v.ok('gate', 'gate-open', { eventId: event.id })
  v.time(115)
  await v.ok('crew', 'gate-hold', { eventId: event.id, holdId: 'halt', reason: 'Crowd surge at the doors' })
  v.time(118)
  await v.ok('crew', 'gate-lift', { eventId: event.id, holdId: 'halt' })
  v.time(119)
  const sync = await v.ok('gate', 'offline-sync', {
    grantId: 'g1',
    records: [
      { recordId: 'r1', ticketId: 'p', party: 1, localMinute: 114 },
      { recordId: 'r2', ticketId: 'q', party: 1, localMinute: 116 },
      { recordId: 'r3', ticketId: 's', party: 1, localMinute: null },
    ],
  })
  assert.deepEqual(sync.result.outcomes.map((o: any) => [o.recordId, o.status, o.reason]), [
    ['r1', 'confirmed', null],
    ['r2', 'rejected', 'DURING_STOP'],
    ['r3', 'quarantined', 'STOP_TIMING_UNKNOWN'],
  ])
  const queue = (await v.request('/v1/gates/stop', 'gate')).data
  assert.equal(queue.unverified, 1)
  const view = (await v.request('/v1/events/stop/offline', 'crew')).data
  const stopped = view.records.find((r: any) => r.recordId === 'r2')
  assert.equal(stopped.insideRisk, true)
  const resolved = await v.ok('crew', 'offline-resolve',
    { grantId: 'g1', recordId: 'r3', decision: 'confirm', note: 'Guard saw them enter before the stop' })
  assert.equal(resolved.result.record.status, 'confirmed')
  assert.equal(resolved.result.grant.used, 2)
  const final = (await v.request('/v1/events/stop/offline', 'crew')).data
  assert.equal(final.unverified, 0)
  assert.equal(final.records.find((r: any) => r.recordId === 'r3').resolvedBy, 'crew')
})

test('recalled grants still reconcile late uploads against the recall minute', async t => {
  const v = await ground(t)
  const event = plan('recall', 100, 'hall', { audienceLimit: 20 })
  await v.ok('org', 'schedule', event)
  for (const id of ['w1', 'w2', 'w3']) {
    await v.ok('org', 'ticket-issue', { id, eventId: event.id, holder: 'Party ' + id, party: 1, ticketClass: 'standard' })
  }
  v.time(100)
  await v.commission(event)
  await v.ok('crew', 'offline-grant', { id: 'g1', eventId: event.id, checkpoint: 'east', quota: 3 })
  v.time(110)
  await v.ok('gate', 'gate-open', { eventId: event.id })
  v.time(112)
  await v.ok('crew', 'offline-recall', { grantId: 'g1' })
  v.time(113)
  const sync = await v.ok('gate', 'offline-sync', {
    grantId: 'g1',
    records: [
      { recordId: 'r1', ticketId: 'w1', party: 1, localMinute: 111 },
      { recordId: 'r2', ticketId: 'w2', party: 1, localMinute: 113 },
      { recordId: 'r3', ticketId: 'w3', party: 1, localMinute: null },
    ],
  })
  assert.deepEqual(sync.result.outcomes.map((o: any) => [o.recordId, o.status, o.reason]), [
    ['r1', 'confirmed', null],
    ['r2', 'rejected', 'AFTER_RECALL'],
    ['r3', 'quarantined', 'STOP_TIMING_UNKNOWN'],
  ])
  // The checkpoint can receive a fresh grant once the old one is recalled.
  await v.ok('crew', 'offline-grant', { id: 'g2', eventId: event.id, checkpoint: 'east', quota: 1 })
})

test('quarantined admissions are not counted as gone at exit or handover', async t => {
  const v = await ground(t)
  const event = plan('handover', 100, 'hall', { audienceLimit: 20 })
  await v.ok('org', 'schedule', event)
  await v.ok('org', 'ticket-issue', { id: 'u', eventId: event.id, holder: 'Party U', party: 2, ticketClass: 'standard' })
  await v.ok('org', 'ticket-issue', { id: 'z', eventId: event.id, holder: 'Party Z', party: 1, ticketClass: 'standard' })
  v.time(100)
  await v.commission(event)
  await v.ok('crew', 'offline-grant', { id: 'g1', eventId: event.id, checkpoint: 'east', quota: 3 })
  v.time(110)
  await v.ok('gate', 'gate-open', { eventId: event.id })
  // A ticket with no offline involvement keeps the original online behaviour.
  await v.denied('TICKET_NOT_INSIDE', 'gate', 'gate-exit', { eventId: event.id, ticketId: 'z' })
  v.time(115)
  await v.ok('crew', 'gate-hold', { eventId: event.id, holdId: 'halt', reason: 'Suspicious package' })
  v.time(116)
  await v.ok('crew', 'gate-lift', { eventId: event.id, holdId: 'halt' })
  v.time(119)
  await v.ok('gate', 'offline-sync', {
    grantId: 'g1', records: [{ recordId: 'r1', ticketId: 'u', party: 2, localMinute: null }],
  })
  v.time(120)
  await v.ok('gate', 'gate-close', { eventId: event.id })
  await v.ok('crew', 'handoff-start', { eventId: event.id })
  await v.signRelease(event.id)
  const blocked = await v.denied('UNVERIFIED_ADMISSIONS', 'crew', 'handoff-release', { eventId: event.id })
  assert.equal(blocked.unverified, 2)
  const board = (await v.request('/v1/operations', 'crew')).data
  const activity = board.activities.find((a: any) => a.eventId === event.id)
  assert(activity.conditions.some((c: any) => c.code === 'UNVERIFIED_ADMISSIONS'))
  assert.equal(activity.unverified, 2)
  // The party walks out through an online exit: the exit proves the entry and settles the record.
  v.time(121)
  await v.ok('gate', 'gate-exit', { eventId: event.id, ticketId: 'u' })
  const view = (await v.request('/v1/events/handover/offline', 'crew')).data
  const record = view.records.find((r: any) => r.recordId === 'r1')
  assert.equal(record.status, 'confirmed')
  assert.equal(record.resolution, 'Settled by gate exit')
  assert.equal(view.grants[0].used, 2)
  await v.ok('crew', 'handoff-release', { eventId: event.id })
})
