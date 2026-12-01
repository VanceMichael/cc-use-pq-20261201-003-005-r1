import { clock, identifier, label, quantity, requireCondition, requireItem, textCompare } from '../domain.js'
import type { ScheduledEvent } from '../planning/agenda.js'
import { roleIs, type Operator, type Role } from '../turnover/handoff.js'

export type Audience = 'organizer' | 'logistics' | 'gate' | 'public'
export type NoticeKind = 'scheduled' | 'revised' | 'cancelled' | 'released' | 'admissions-open' | 'admissions-held' | 'admissions-restored' | 'admissions-closed'

export interface Notice {
  id: string
  version: number
  eventId: string
  eventRevision: number
  kind: NoticeKind
  zoneId: string
  title: string
  minute: number
  publicStart: number
  publicEnd: number
  text: string
  targets: Audience[]
}

export interface Delivery {
  id: string
  noticeId: string
  audience: Exclude<Audience, 'public'>
  acknowledgedAt: number | null
  acknowledgedBy: string | null
}

const targets: Record<NoticeKind, Audience[]> = {
  scheduled: ['organizer', 'logistics', 'gate', 'public'],
  revised: ['organizer', 'logistics', 'gate', 'public'],
  cancelled: ['organizer', 'logistics', 'gate', 'public'],
  released: ['logistics', 'gate'],
  'admissions-open': ['organizer', 'gate', 'public'],
  'admissions-held': ['organizer', 'gate', 'public'],
  'admissions-restored': ['organizer', 'gate', 'public'],
  'admissions-closed': ['gate', 'public'],
}

export function notice(event: ScheduledEvent, version: number, kind: NoticeKind,
  minute: number, text: string): { bulletin: Notice; deliveries: Delivery[] } {
  const id = 'n' + version + '-' + kind
  const audience = targets[kind]
  const bulletin = {
    id, version, eventId: event.id, eventRevision: event.revision, kind, zoneId: event.zoneId,
    title: event.title, minute: clock(minute), publicStart: event.publicHours.start,
    publicEnd: event.publicHours.end, text: label(text), targets: [...audience],
  }
  const deliveries: Delivery[] = []
  for (const target of audience) {
    if (target !== 'public') deliveries.push({
      id: id + '-' + target, noticeId: id, audience: target, acknowledgedAt: null, acknowledgedBy: null,
    })
  }
  return { bulletin, deliveries }
}

export function acknowledge(deliveries: Map<string, Delivery>, bulletins: Map<string, Notice>, id: string,
  actor: Operator, minute: number): Delivery {
  const delivery = requireItem(deliveries, identifier(id), 'Delivery')
  const source = requireItem(bulletins, delivery.noticeId, 'Notice')
  roleIs(actor, delivery.audience satisfies Role)
  requireCondition(clock(minute) >= source.minute, 'OUT_OF_ORDER', 'Cannot acknowledge before dispatch')
  requireCondition(delivery.acknowledgedAt === null, 'ACK_ALREADY_RECORDED', 'Delivery was already acknowledged')
  return { ...delivery, acknowledgedAt: minute, acknowledgedBy: actor.id }
}

export function publicNotices(notices: Iterable<Notice>, after: number, max: number) {
  quantity(after, 'after', 0, Number.MAX_SAFE_INTEGER)
  quantity(max, 'limit', 1, 500)
  return [...notices].filter(notice => notice.targets.includes('public') && notice.version > after)
    .sort((a, b) => a.version - b.version || textCompare(a.id, b.id)).slice(0, max)
    .map(({ id, version, eventId, kind, zoneId, title, minute, publicStart, publicEnd, text }) =>
      ({ id, version, eventId, kind, zoneId, title, minute, publicStart, publicEnd, text }))
}

export function inbox(deliveries: Iterable<Delivery>, notices: Map<string, Notice>, actor: Operator, event?: string) {
  roleIs(actor, 'organizer', 'logistics', 'gate')
  if (event) identifier(event)
  return [...deliveries].filter(item => item.audience === actor.role)
    .map(delivery => ({ delivery, notice: requireItem(notices, delivery.noticeId, 'Notice') }))
    .filter(row => !event || row.notice.eventId === event)
    .sort((a, b) => a.notice.version - b.notice.version || textCompare(a.delivery.id, b.delivery.id))
}

