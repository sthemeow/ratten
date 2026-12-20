import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'

export type Limits = { runs: number; sessions: number }

// Each occupied seat owns a disjoint slice of the session budget. Persist
// reservations across restarts. A lost worker is never proof of a stop.
export class HostQueue {
  private db!: DatabaseSync
  private lock: DatabaseSync
  private owner: string
  private limits: Limits
  constructor(root: string, owner: string, limits: Limits) {
    if (
      !/^[a-z0-9-]+$/.test(owner) ||
      ![limits.runs, limits.sessions].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 256)
    )
      throw Error('INVALID_HOST')
    this.owner = owner
    this.limits = { ...limits }
    this.lock = new DatabaseSync(join(root, owner + '.lock.db'))
    try {
      this.lock.exec('BEGIN EXCLUSIVE')
    } catch {
      this.lock.close()
      throw Error('IDENTITY_BUSY')
    }
    try {
      this.db = new DatabaseSync(join(root, 'queue.db'))
      this.db.exec(`
        PRAGMA busy_timeout=5000;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS policy(single INTEGER PRIMARY KEY CHECK(single=1),runs INTEGER,sessions INTEGER);
        CREATE TABLE IF NOT EXISTS jobs(
          ticket INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, id TEXT NOT NULL UNIQUE,
          seat INTEGER UNIQUE, done INTEGER NOT NULL DEFAULT 0);
        CREATE INDEX IF NOT EXISTS waiting ON jobs(done,seat,ticket);`)
      this.db.prepare('INSERT OR IGNORE INTO policy VALUES(1,?,?)').run(limits.runs, limits.sessions)
      this.tx(() => {})
    } catch (e) {
      this.db?.close()
      this.lock.close()
      throw e
    }
  }
  private tx<T>(f: () => T) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const { runs, sessions } = this.limits
      if (!this.db.prepare('SELECT 1 FROM policy WHERE runs=? AND sessions=?').get(runs, sessions)) {
        if (this.db.prepare('SELECT 1 FROM jobs WHERE done=0').get()) throw Error('HOST_POLICY_MISMATCH')
        this.db.prepare('UPDATE policy SET runs=?,sessions=?').run(runs, sessions)
      }
      const result = f()
      this.db.exec('COMMIT')
      return result
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  private promote() {
    const seats = Math.min(this.limits.runs, this.limits.sessions)
    const taken = new Set(
      this.db
        .prepare('SELECT seat FROM jobs WHERE seat IS NOT NULL')
        .all()
        .map((r) => Number(r.seat)),
    )
    const next = this.db.prepare(
      'UPDATE jobs SET seat=? WHERE ticket=(SELECT ticket FROM jobs WHERE done=0 AND seat IS NULL ORDER BY ticket LIMIT 1)',
    )
    for (let i = 0; i < seats; i++) if (!taken.has(i) && !next.run(i).changes) break
  }
  enter(id: string) {
    return this.tx(() => {
      this.db.prepare('INSERT OR IGNORE INTO jobs(owner,id) VALUES(?,?)').run(this.owner, id)
      this.promote()
      const row = this.db.prepare('SELECT * FROM jobs WHERE owner=? AND id=?').get(this.owner, id)
      if (!row) throw Error('OWNER_MISMATCH')
      if (row.done) return { position: 0, capacity: 0 }
      if (row.seat === null) {
        const rank = this.db
          .prepare('SELECT COUNT(*) AS n FROM jobs WHERE done=0 AND seat IS NULL AND ticket<=?')
          .get(row.ticket)!
        return { position: Number(rank.n), capacity: 0 }
      }
      const n = Math.min(this.limits.runs, this.limits.sessions)
      return {
        position: 0,
        capacity:
          Math.floor(this.limits.sessions / n) + Number(Number(row.seat) < this.limits.sessions % n),
      }
    })
  }
  position(id: string) {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM jobs WHERE done=0 AND seat IS NULL AND ticket<=
    (SELECT ticket FROM jobs WHERE id=? AND owner=? AND done=0 AND seat IS NULL)`,
      )
      .get(id, this.owner)!
    return Number(row.n)
  }
  occupied() {
    return this.db
      .prepare('SELECT id FROM jobs WHERE owner=? AND seat IS NOT NULL')
      .all(this.owner)
      .map((row) => String(row.id))
  }
  finish(id: string) {
    this.tx(() => {
      this.db.prepare('UPDATE jobs SET done=1,seat=NULL WHERE owner=? AND id=?').run(this.owner, id)
      this.promote()
    })
  }
  close() {
    try {
      this.db.close()
    } finally {
      this.lock.close()
    }
  }
}
