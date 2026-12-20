import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import type { Envelope, File, Identity, Recipient } from './port.ts'
import type { Command } from './commands.ts'
export type Incoming = { m: Envelope; owner?: Recipient; cmd: Command }
export type SavedPlan = {
  m: Envelope
  owner?: Recipient
  alias: string
  request: unknown
  hash: string
  expires: number
}
export type Race = { m: Envelope; owner?: Recipient; alias: string; id: string; repository: string }
export type Out = { m: Recipient; alias?: string; race?: string; content: string; file?: File }
export type Pending = Out & { key: string; attachment?: string }
type Tables = { commands: Incoming; previews: SavedPlan; races: Race }
export class Journal {
  private db: DatabaseSync
  constructor(file: string, identity: Identity) {
    this.db = new DatabaseSync(file)
    this.db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS position (slot INTEGER PRIMARY KEY CHECK(slot=1), server TEXT, self TEXT, cursor INTEGER);
    CREATE TABLE IF NOT EXISTS observed(channel TEXT,target TEXT,seq INTEGER,PRIMARY KEY(channel,target,seq));
    CREATE TABLE IF NOT EXISTS commands(id TEXT PRIMARY KEY,data TEXT NOT NULL,done INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS previews(id TEXT PRIMARY KEY,data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS races(id TEXT PRIMARY KEY,data TEXT NOT NULL,done INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS picks(run TEXT PRIMARY KEY,candidate INTEGER,digest TEXT,actor TEXT,message TEXT);
    CREATE TABLE IF NOT EXISTS outbox(key TEXT PRIMARY KEY,source TEXT UNIQUE,data TEXT,bytes BLOB,attachment TEXT,done INTEGER DEFAULT 0);
  `)
    this.db
      .prepare('INSERT OR IGNORE INTO position VALUES (1,?,?,NULL)')
      .run(identity.server, identity.self)
    if (
      !this.db
        .prepare('SELECT 1 FROM position WHERE server=? AND self=?')
        .get(identity.server, identity.self)
    ) {
      this.close()
      throw Error('WRONG_JOURNAL')
    }
  }
  close() {
    this.db.close()
  }
  private tx(f: () => void) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      f()
      this.db.exec('COMMIT')
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  cursor() {
    return this.db.prepare('SELECT cursor FROM position').get()!.cursor as number | null
  }
  seen(m: Recipient) {
    const rows = this.db
      .prepare('SELECT seq FROM observed WHERE channel=? AND target=? ORDER BY seq DESC LIMIT 2499')
      .all(m.channel, m.target)
    return [
      ...new Set([...(m.seq === undefined ? [] : [m.seq]), ...rows.map((r) => Number(r.seq))]),
    ].sort((a, b) => a - b)
  }
  ingest(
    commands: Incoming[],
    next: number | null,
    observed: Pick<Envelope, 'channel' | 'target' | 'seq'>[],
  ) {
    this.tx(() => {
      const mark = this.db.prepare('INSERT OR IGNORE INTO observed VALUES (?,?,?)')
      for (const m of observed) mark.run(m.channel, m.target, m.seq)
      const save = this.db.prepare('INSERT OR IGNORE INTO commands(id,data) VALUES(?,?)')
      for (const c of commands) save.run(c.m.id, JSON.stringify(c))
      if (next !== null) {
        if (!Number.isSafeInteger(next) || next < (this.cursor() ?? 0)) throw Error('INVALID_CURSOR')
        this.db.prepare('UPDATE position SET cursor=?').run(next)
      }
    })
  }
  get<K extends keyof Tables>(table: K, id: string): Tables[K] | undefined {
    const row = this.db.prepare('SELECT data FROM ' + table + ' WHERE id=?').get(id)
    return row ? JSON.parse(String(row.data)) : undefined
  }
  pending<K extends 'commands' | 'races'>(table: K): Tables[K][] {
    return this.db
      .prepare('SELECT data FROM ' + table + ' WHERE done=0 ORDER BY rowid')
      .all()
      .map((r) => JSON.parse(String(r.data)))
  }
  preview(id: string, p: SavedPlan) {
    this.db.prepare('INSERT OR IGNORE INTO previews VALUES(?,?)').run(id, JSON.stringify(p))
    return this.get('previews', id)!
  }
  bind(r: Race) {
    this.db.prepare('INSERT OR IGNORE INTO races(id,data) VALUES(?,?)').run(r.id, JSON.stringify(r))
  }
  warned(message: string, m: Envelope, run: string, candidate: number) {
    const row = this.db
      .prepare('SELECT data FROM outbox WHERE source=? AND done=1')
      .get('commands/' + message)
    if (!row) return false
    const out: Out = JSON.parse(String(row.data))
    return (
      out.m.sender.type === 'human' &&
      out.m.sender.id === m.sender.id &&
      out.m.channel === m.channel &&
      out.m.target === m.target &&
      out.race === run &&
      out.content ===
        'Racer ' +
          run +
          ' candidate=' +
          candidate +
          ' cross_model_requested_unverified confirm=' +
          message
    )
  }
  picked(run: string, candidate: number, actor: string, digest: string) {
    return !!this.db
      .prepare('SELECT 1 FROM picks WHERE run=? AND candidate=? AND actor=? AND digest=?')
      .get(run, candidate, actor, digest)
  }
  pick(run: string, candidate: number, digest: string, m: Envelope) {
    this.db
      .prepare('INSERT OR IGNORE INTO picks VALUES(?,?,?,?,?)')
      .run(run, candidate, digest, m.sender.id, m.id)
    return !!this.db
      .prepare('SELECT 1 FROM picks WHERE run=? AND candidate=? AND digest=? AND actor=?')
      .get(run, candidate, digest, m.sender.id)
  }
  finish(table: 'commands' | 'races', id: string, reply?: Out, owner?: Recipient) {
    this.tx(() => {
      // Store both private deliveries atomically with completion. Replays
      // keep independent send keys, seen frontiers and attachment IDs.
      const deliveries = reply ? [reply, ...(owner ? [{ ...reply, m: owner }] : [])] : []
      for (const [index, { file, ...data }] of deliveries.entries()) {
        this.db
          .prepare('INSERT OR IGNORE INTO outbox(key,source,data,bytes) VALUES(?,?,?,?)')
          .run(
            randomUUID(),
            table + '/' + id + (index ? '/owner' : ''),
            JSON.stringify({ ...data, name: file?.name }),
            file?.bytes ?? null,
          )
      }
      this.db.prepare('UPDATE ' + table + ' SET done=1 WHERE id=?').run(id)
    })
  }
  messages(): Pending[] {
    return this.db
      .prepare('SELECT * FROM outbox WHERE done=0 ORDER BY rowid')
      .all()
      .map((row) => {
        const { name, ...data } = JSON.parse(String(row.data))
        return {
          ...data,
          key: row.key,
          attachment: row.attachment ?? undefined,
          file: name ? { name, bytes: row.bytes } : undefined,
        }
      })
  }
  uploaded(key: string, attachment: string) {
    this.db.prepare('UPDATE outbox SET attachment=? WHERE key=?').run(attachment, key)
  }
  settle(key: string, revoked = false) {
    this.db.prepare('UPDATE outbox SET done=?,bytes=NULL WHERE key=?').run(revoked ? -1 : 1, key)
  }
}
