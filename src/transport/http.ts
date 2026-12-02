import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer } from 'node:http'
import { createHash, timingSafeEqual } from 'node:crypto'
import { BusinessError, clock, identifier, quantity, requireCondition, unique } from '../domain.js'
import type { Operator } from '../turnover/handoff.js'
import { CommandRouter } from './commands.js'
import type { Credential } from './input.js'

type ResponseBody = unknown
const MAX_BODY = 64 * 1024
const utf8 = new TextDecoder('utf-8', { fatal: true })

function verifyClock(minute: number) {
  return clock(minute)
}

export class OperatorDirectory {
  private readonly records: { digest: Buffer; operator: Operator }[]

  constructor(credentials: Credential[]) {
    requireCondition(credentials.length > 0, 'NO_OPERATORS', 'At least one operator must be configured')
    unique(credentials.map(item => item.id), 'operator id')
    unique(credentials.map(item => item.token), 'operator token')
    this.records = credentials.map(({ id, role, token }) => ({
      digest: this.digest(token), operator: { id, role },
    }))
  }

  private digest(value: string) {
    return createHash('sha256').update(value).digest()
  }

  authenticate(header: string | undefined): Operator {
    const match = /^Bearer ([A-Za-z0-9._~-]{24,128})$/.exec(header ?? '')
    requireCondition(match, 'UNAUTHENTICATED', 'A valid operator token is required')
    const actual = this.digest(match[1])
    let found: Operator | undefined
    for (const entry of this.records) {
      if (timingSafeEqual(actual, entry.digest)) found = entry.operator
    }
    requireCondition(found, 'UNAUTHENTICATED', 'A valid operator token is required')
    return found
  }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const type = req.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
  if (type !== 'application/json') {
    req.resume()
    throw new BusinessError('UNSUPPORTED_MEDIA', 'Send a JSON body')
  }
  const length = Number(req.headers['content-length'] ?? 0)
  if (length > MAX_BODY) {
    req.resume()
    throw new BusinessError('BODY_TOO_LARGE', 'JSON body exceeds 64 KiB')
  }
  const chunks: Buffer[] = []
  let read = 0
  // Continue draining an oversized request without retaining its body.
  for await (const raw of req) {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    read += chunk.length
    if (read <= MAX_BODY) chunks.push(chunk)
  }
  requireCondition(read <= MAX_BODY, 'BODY_TOO_LARGE', 'JSON body exceeds 64 KiB')
  try {
    return JSON.parse(utf8.decode(Buffer.concat(chunks))) as unknown
  } catch {
    throw new BusinessError('INVALID_JSON', 'Body must be UTF-8 JSON')
  }
}

function allowedQuery(url: URL, allowed: string[]) {
  for (const [key] of url.searchParams) {
    requireCondition(allowed.includes(key) && url.searchParams.getAll(key).length === 1,
      'INVALID_QUERY', 'Unexpected or duplicate query parameter: ' + key)
  }
}

function queryInt(url: URL, key: string, fallback: number, min: number, max: number): number {
  const raw = url.searchParams.get(key)
  if (raw === null) return fallback
  requireCondition(/^(0|[1-9][0-9]*)$/.test(raw), 'INVALID_QUERY', 'Invalid numeric query value: ' + key)
  return quantity(Number(raw), key, min, max)
}

function queryId(url: URL, key: string): string | undefined {
  const value = url.searchParams.get(key)
  return value === null ? undefined : identifier(value, key)
}

function pathId(encoded: string) {
  try {
    return identifier(decodeURIComponent(encoded))
  } catch (error) {
    if (error instanceof URIError) throw new BusinessError('INVALID_QUERY', 'Malformed resource name')
    throw error
  }
}

function send(res: ServerResponse, status: number, response: ResponseBody): void {
  const data = JSON.stringify(response)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-length': Buffer.byteLength(data),
    ...(status === 401 ? { 'www-authenticate': 'Bearer' } : {}),
  })
  res.end(data)
}

function statusFor(code: string): number {
  if (code === 'UNAUTHENTICATED') return 401
  if (code === 'ROLE_REQUIRED') return 403
  if (code === 'METHOD_NOT_ALLOWED') return 405
  if (code === 'UNKNOWN_ROUTE' || code === 'UNKNOWN_EVENT' || code === 'UNKNOWN_BOOKING' ||
      code === 'UNKNOWN_TICKET' || code === 'UNKNOWN_ITEM' ||
      code === 'UNKNOWN_GRANT' || code === 'UNKNOWN_RECORD') return 404
  if (code === 'UNSUPPORTED_MEDIA') return 415
  if (code === 'BODY_TOO_LARGE') return 413
  if (code.startsWith('BAD_') || code.startsWith('INVALID_') ||
      ['DUPLICATE_INPUT', 'UNKNOWN_COMMAND'].includes(code)) return 400
  return 409
}

function getResponse(router: CommandRouter, directory: OperatorDirectory, req: IncomingMessage, url: URL, now: number) {
  const path = url.pathname
  if (path === '/health') {
    allowedQuery(url, [])
    return { ok: true }
  }
  if (path === '/v1/public/schedule') {
    allowedQuery(url, ['horizon'])
    return router.board.publicSchedule(now, queryInt(url, 'horizon', 1440, 1, 10080))
  }
  if (path === '/v1/public/notices') {
    allowedQuery(url, ['after', 'limit'])
    return router.board.publicBulletins(queryInt(url, 'after', 0, 0, Number.MAX_SAFE_INTEGER), queryInt(url, 'limit', 100, 1, 500))
  }
  const actor = directory.authenticate(req.headers.authorization)
  if (path === '/v1/operations') {
    allowedQuery(url, ['horizon'])
    return router.board.operations(actor, now, queryInt(url, 'horizon', 1440, 1, 10080))
  }
  if (path === '/v1/inbox') {
    allowedQuery(url, ['event'])
    return router.board.inbox(actor, queryId(url, 'event'))
  }
  if (path === '/v1/audit') {
    allowedQuery(url, ['after', 'limit', 'event'])
    return router.board.audit(actor, queryInt(url, 'after', 0, 0, Number.MAX_SAFE_INTEGER),
      queryInt(url, 'limit', 100, 1, 500), queryId(url, 'event'))
  }
  const offlinePath = /^\/v1\/events\/([^/]+)\/offline$/.exec(path)
  if (offlinePath) {
    allowedQuery(url, [])
    return router.board.offline(pathId(offlinePath[1]), actor)
  }
  const resource = /^\/v1\/(events|zones|docks|gates)\/([^/]+)$/.exec(path)
  if (resource) {
    const id = pathId(resource[2])
    if (resource[1] === 'zones') {
      allowedQuery(url, ['horizon'])
      return router.board.zone(id, actor, now, queryInt(url, 'horizon', 1440, 1, 10080))
    }
    allowedQuery(url, [])
    if (resource[1] === 'events') return router.board.event(id, actor, now)
    if (resource[1] === 'docks') return router.board.dock(id, actor, now)
    return router.board.gateQueue(actor, id)
  }
  throw new BusinessError('UNKNOWN_ROUTE', 'Route not found')
}

export function serviceHttp(router: CommandRouter, directory: OperatorDirectory,
  currentMinute = () => Math.floor(Date.now() / 60000),
  onError: (error: unknown) => void = console.error) {
  const server = createServer(async (req, res) => {
    try {
      const target = req.url
      requireCondition(target && target.startsWith('/') && !target.startsWith('//') && target.length <= 2048,
        'INVALID_QUERY', 'Invalid request target')
      const url = new URL(target, 'http://local')
      const minute = verifyClock(currentMinute())
      if (req.method === 'POST' && url.pathname === '/v1/commands') {
        const actor = directory.authenticate(req.headers.authorization)
        allowedQuery(url, [])
        const result = router.dispatch({ body: await readJson(req), actor, minute: verifyClock(currentMinute()) })
        send(res, 200, result)
        return
      }
      requireCondition(req.method === 'GET', 'METHOD_NOT_ALLOWED', 'Method is not supported')
      send(res, 200, getResponse(router, directory, req, url, minute))
    } catch (error) {
      if (!req.readableEnded) req.resume()
      if (res.destroyed) return
      if (error instanceof BusinessError) {
        send(res, statusFor(error.code), { error: { code: error.code, message: error.message, detail: error.detail } })
      } else {
        onError(error)
        send(res, 500, { error: { code: 'INTERNAL', message: 'Operation failed' } })
      }
    }
  })
  server.requestTimeout = 15000
  server.headersTimeout = 10000
  server.keepAliveTimeout = 3000
  return server
}

