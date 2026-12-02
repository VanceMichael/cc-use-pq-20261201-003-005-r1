import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { BusinessError, identifier, quantity, requireCondition } from '../domain.js'

export type Bucket = 'events' | 'fitouts' | 'handoffs' | 'closures' | 'freight' | 'tickets' | 'gates' | 'bulletins' | 'deliveries' | 'grants' | 'offlineRecords'

interface Entity {
  id: string
}

type Meta = { version: number; fingerprint: string }
type CommandRow = { fingerprint: string; response: string; version: number }
type EntityRow = { id: string; body: string }

const schema = [
  'CREATE TABLE IF NOT EXISTS ledger_meta (singleton INTEGER PRIMARY KEY CHECK (singleton=1), version INTEGER NOT NULL, fingerprint TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS ledger_entities (bucket TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (bucket,id))',
  'CREATE TABLE IF NOT EXISTS ledger_commands (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, response TEXT NOT NULL, version INTEGER NOT NULL UNIQUE)',
  'CREATE TABLE IF NOT EXISTS ledger_activity (version INTEGER NOT NULL, ordinal INTEGER NOT NULL, topic TEXT NOT NULL, event_id TEXT, data TEXT NOT NULL, PRIMARY KEY (version,ordinal))',
  'CREATE INDEX IF NOT EXISTS activity_by_event ON ledger_activity(event_id,version,ordinal)',
].join(';\n')

function canonical(input: unknown): string {
  if (input === null || typeof input !== 'object') {
    const encoded = JSON.stringify(input)
    requireCondition(encoded !== undefined && (typeof input !== 'number' || Number.isFinite(input)),
      'BAD_VALUE', 'Cannot fingerprint this value')
    return encoded
  }
  if (Array.isArray(input)) return '[' + input.map(canonical).join(',') + ']'
  return '{' + Object.entries(input).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => JSON.stringify(key) + ':' + canonical(value)).join(',') + '}'
}

function signature(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex')
}

export interface Envelope {
  commandId: string
  expectedVersion?: number
}

export interface Commit<T> {
  version: number
  replayed: boolean
  result: T
}

export interface Activity {
  version: number
  ordinal: number
  topic: string
  eventId: string | null
  data: unknown
}

export class ReadView {
  constructor(protected readonly db: DatabaseSync, readonly version: number) {}

  get<T>(bucket: Bucket, id: string): T | undefined {
    const row = this.db.prepare('SELECT body FROM ledger_entities WHERE bucket=? AND id=?').get(bucket, id) as Pick<EntityRow, 'body'> | undefined
    return row ? JSON.parse(row.body) as T : undefined
  }

  list<T>(bucket: Bucket): Map<string, T> {
    const rows = this.db.prepare('SELECT id,body FROM ledger_entities WHERE bucket=? ORDER BY id').all(bucket) as EntityRow[]
    return new Map(rows.map(row => [row.id, JSON.parse(row.body) as T]))
  }

  history(afterVersion: number, limit: number, eventId?: string): Activity[] {
    quantity(afterVersion, 'cursor', 0, Number.MAX_SAFE_INTEGER)
    quantity(limit, 'page size', 1, 500)
    // Advance by version, keeping all records of one transaction on the same page.
    const eventClause = eventId === undefined ? '' : ' AND event_id=?'
    const args = eventId === undefined ? [afterVersion, limit] : [afterVersion, eventId, limit]
    const versions = this.db.prepare(
      'SELECT DISTINCT version FROM ledger_activity WHERE version>?' + eventClause + ' ORDER BY version LIMIT ?',
    ).all(...args) as { version: number }[]
    const last = versions.at(-1)
    if (!last) return []
    const range = eventId === undefined ? [afterVersion, last.version] : [afterVersion, last.version, eventId]
    const rows = this.db.prepare(
      'SELECT version,ordinal,topic,event_id,data FROM ledger_activity WHERE version>? AND version<=?' +
      eventClause + ' ORDER BY version,ordinal',
    ).all(...range) as {version: number; ordinal: number; topic: string; event_id: string | null; data: string}[]
    return rows.map(row => ({
      version: row.version, ordinal: row.ordinal, topic: row.topic, eventId: row.event_id, data: JSON.parse(row.data),
    }))
  }
}

export class WriteView extends ReadView {
  private ordinal = 0

  set<T>(bucket: Bucket, key: string, entity: T): T {
    this.db.prepare('INSERT INTO ledger_entities VALUES (?,?,?) ON CONFLICT(bucket,id) DO UPDATE SET body=excluded.body')
      .run(bucket, key, JSON.stringify(entity))
    return entity
  }

  setAll<T extends Entity>(bucket: Bucket, entities: Iterable<T>): void {
    for (const entity of entities) this.set(bucket, entity.id, entity)
  }

  emit(topic: string, eventId: string | null, data: unknown): void {
    this.db.prepare('INSERT INTO ledger_activity VALUES (?,?,?,?,?)')
      .run(this.version, ++this.ordinal, topic, eventId, JSON.stringify(data))
  }
}

export class Ledger {
  private readonly db: DatabaseSync

  constructor(file: string, site: unknown) {
    this.db = new DatabaseSync(file)
    try {
      this.db.exec('PRAGMA busy_timeout=5000')
      this.db.exec('PRAGMA journal_mode=WAL')
      this.db.exec(schema)
      this.db.prepare('INSERT OR IGNORE INTO ledger_meta VALUES (1,0,?)').run(signature(site))
      const meta = this.meta()
      requireCondition(meta.fingerprint === signature(site), 'SITE_CHANGED', 'Existing database belongs to a different site configuration')
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  close(): void {
    this.db.close()
  }

  private meta(): Meta {
    return this.db.prepare('SELECT version,fingerprint FROM ledger_meta WHERE singleton=1').get() as Meta
  }

  read<T>(op: (view: ReadView) => T): T {
    this.db.exec('BEGIN')
    try {
      const output = op(new ReadView(this.db, this.meta().version))
      this.db.exec('COMMIT')
      return output
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  execute<T>(request: Envelope, intent: unknown, op: (view: WriteView) => T): Commit<T> {
    const commandId = identifier(request.commandId, 'command id')
    if (request.expectedVersion !== undefined) quantity(request.expectedVersion, 'expected version', 0, Number.MAX_SAFE_INTEGER)
    const fingerprint = signature(intent)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.db.prepare('SELECT fingerprint,response,version FROM ledger_commands WHERE id=?')
        .get(commandId) as CommandRow | undefined
      if (existing) {
        requireCondition(existing.fingerprint === fingerprint, 'IDEMPOTENCY_CONFLICT', 'Command id was used for a different intent')
        this.db.exec('COMMIT')
        return { version: existing.version, replayed: true, result: JSON.parse(existing.response) as T }
      }
      const { version } = this.meta()
      if (request.expectedVersion !== undefined && version !== request.expectedVersion) {
        throw new BusinessError('VERSION_CONFLICT', 'Site changed after it was read', { version })
      }
      const next = version + 1
      const result = op(new WriteView(this.db, next))
      this.db.prepare('INSERT INTO ledger_commands VALUES (?,?,?,?)')
        .run(commandId, fingerprint, JSON.stringify(result), next)
      this.db.prepare('UPDATE ledger_meta SET version=? WHERE singleton=1').run(next)
      this.db.exec('COMMIT')
      return { version: next, replayed: false, result }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}

