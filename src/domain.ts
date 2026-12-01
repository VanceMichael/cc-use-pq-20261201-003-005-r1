export class BusinessError extends Error {
  constructor(readonly code: string, message: string, readonly detail: unknown = null) {
    super(message)
    this.name = 'BusinessError'
  }
}

export interface Interval {
  start: number
  end: number
}

export interface Reservation extends Interval {
  key: string
  demand: number
}

export function requireCondition<T>(condition: T, code: string, message: string): asserts condition {
  if (!condition) throw new BusinessError(code, message)
}

export function interval(start: number, end: number): Interval {
  requireCondition(Number.isSafeInteger(start) && Number.isSafeInteger(end), 'BAD_TIME', 'Times must be whole UTC minutes')
  requireCondition(start >= 0 && end > start, 'BAD_TIME', 'End must be after start')
  return { start, end }
}

export function overlaps(a: Interval, b: Interval): boolean {
  return a.start < b.end && b.start < a.end
}

export function contains(outer: Interval, inner: Interval): boolean {
  return outer.start <= inner.start && inner.end <= outer.end
}

export function at(window: Interval, minute: number): boolean {
  return window.start <= minute && minute < window.end
}

export function clock(minute: number): number {
  requireCondition(Number.isSafeInteger(minute) && minute >= 0, 'BAD_TIME', 'Invalid UTC minute')
  return minute
}

export function quantity(value: number, field: string, min = 1, max = 1_000_000): number {
  requireCondition(Number.isSafeInteger(value) && min <= value && value <= max, 'BAD_QUANTITY', field + ' is out of range')
  return value
}

export function identifier(value: string, field = 'identifier'): string {
  requireCondition(typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(value), 'BAD_ID', 'Invalid ' + field)
  return value
}

export function label(value: string, field = 'label'): string {
  requireCondition(typeof value === 'string' && value.trim().length > 0 && value.length <= 200, 'BAD_TEXT', 'Invalid ' + field)
  return value.trim()
}

export function requireItem<T>(map: Map<string, T>, id: string, noun: string): T {
  const item = map.get(id)
  if (item === undefined) throw new BusinessError('UNKNOWN_ITEM', noun + ' not found', { id })
  return item
}

export function textCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function unique<T>(items: readonly T[], noun: string): Set<T> {
  const result = new Set(items)
  requireCondition(result.size === items.length, 'DUPLICATE_INPUT', 'Duplicate ' + noun)
  return result
}

export function peakDemand(reservations: readonly Reservation[], scope: Interval): number {
  const changes = new Map<number, number>()
  for (const r of reservations) {
    if (!overlaps(r, scope)) continue
    const begin = Math.max(r.start, scope.start)
    const finish = Math.min(r.end, scope.end)
    changes.set(begin, (changes.get(begin) ?? 0) + r.demand)
    changes.set(finish, (changes.get(finish) ?? 0) - r.demand)
  }
  let peak = 0
  let balance = 0
  for (const time of [...changes.keys()].sort((a, b) => a - b)) {
    balance += changes.get(time) ?? 0
    peak = Math.max(peak, balance)
  }
  return peak
}

export function unreachable(value: never): never {
  throw new Error('Unhandled value: ' + String(value))
}

