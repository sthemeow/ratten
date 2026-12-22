import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { canonical, freeze, sha, type Plan, type Step } from '../plan/index.ts'

export type Outcome = 'ok' | 'failed' | 'unknown' | 'cancelled' | 'skipped'
export type Result = {
  repositoryTest?: import('../verify/command.ts').TestResult
  suitePassed?: boolean
  cliVersion?: string
  code: string
  head?: string
  tree?: string
  patch?: string
  base?: string
  issues?: number
  findings?: NonNullable<ReturnType<typeof import('../review/index.ts').review>>['findings']
  usage?: import('../executor/usage.ts').Usage[]
  evidence?: import('../executor/evidence.ts').Evidence
  binding?: { run: string; plan: string; step: string; epoch: number; model: string | null }
}
export type Row = {
  verifiedSession?: string
  epoch?: number
  id: string
  status: Outcome | 'pending' | 'active'
  result: Result
}
export type Run = {
  id: string
  plan: Plan
  plan_sha256: string
  status: 'running' | 'cancelled' | 'complete' | 'expired'
  deadline: number
  rows: Row[]
  truncated?: boolean
  stopPending: number
}
export type Lease = { run: string; step: string; epoch: number; until: number }

export class Store {
  private db: DatabaseSync
  private clock: () => number
  constructor(file: string, clock: () => number = Date.now) {
    this.clock = clock
    this.db = new DatabaseSync(file)
    this.db.exec(`
    PRAGMA foreign_keys=ON;
    PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS run(
      id TEXT PRIMARY KEY, principal TEXT NOT NULL, request_key TEXT NOT NULL, input_hash TEXT NOT NULL,
      plan TEXT NOT NULL, plan_sha256 TEXT NOT NULL, status TEXT NOT NULL, deadline INTEGER NOT NULL,
      UNIQUE(principal,request_key));
    CREATE TABLE IF NOT EXISTS step(
      run TEXT NOT NULL REFERENCES run(id), id TEXT NOT NULL, status TEXT NOT NULL,
      result TEXT NOT NULL DEFAULT '{}', PRIMARY KEY(run,id));
    CREATE TABLE IF NOT EXISTS attempt(
      epoch INTEGER PRIMARY KEY AUTOINCREMENT,run TEXT NOT NULL,step TEXT NOT NULL,
      at INTEGER NOT NULL,status TEXT NOT NULL, FOREIGN KEY(run,step) REFERENCES step(run,id));
    CREATE TABLE IF NOT EXISTS lease(
      run TEXT NOT NULL,step TEXT NOT NULL,epoch INTEGER UNIQUE REFERENCES attempt(epoch),
      until INTEGER NOT NULL,PRIMARY KEY(run,step));
    CREATE TABLE IF NOT EXISTS receipt(
      epoch INTEGER REFERENCES attempt(epoch),seq INTEGER PRIMARY KEY,
      operation TEXT NOT NULL,payload TEXT NOT NULL);
  `)
  }
  close() {
    this.db.close()
  }
  private tx<T>(body: () => T) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const v = body()
      this.db.exec('COMMIT')
      return v
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
  start(
    principal: string,
    key: string,
    input: unknown,
    make: () => { plan: Plan; plan_sha256: string },
    queued = false,
  ) {
    if (!principal.trim() || !key.trim()) throw Error('MISSING_KEY')
    const hash = sha(canonical(input))
    return this.tx(() => {
      const prior = this.db
        .prepare('SELECT id,input_hash FROM run WHERE principal=? AND request_key=?')
        .get(principal, key)
      if (prior) {
        if (prior.input_hash !== hash) throw Error('KEY_CONFLICT')
        return String(prior.id)
      }
      const { plan, plan_sha256 } = make()
      const id = randomUUID(),
        json = canonical(plan)
      if (sha(json) !== plan_sha256) throw Error('PLAN_CHANGED')
      this.db
        .prepare("INSERT INTO run VALUES (?,?,?,?,?,?,'running',?)")
        .run(
          id,
          principal,
          key,
          hash,
          json,
          plan_sha256,
          queued ? 0 : this.clock() + plan.workflow.limits.runMs,
        )
      const insert = this.db.prepare("INSERT INTO step(run,id,status) VALUES(?,?,'pending')")
      for (const step of plan.steps) insert.run(id, step.id)
      return id
    })
  }
  private read(id: string): Run {
    const r = this.db.prepare('SELECT * FROM run WHERE id=?').get(id)
    if (!r) throw Error('NO_RUN')
    if (sha(String(r.plan)) !== r.plan_sha256) throw Error('PLAN_CHANGED')
    // Bind the summary back to the same attempt's launch, evidence and stop receipts.
    const session = this.db.prepare(`
      SELECT json_extract(l.payload,'$.session') AS id FROM receipt l
      JOIN receipt e USING(epoch) JOIN receipt t USING(epoch)
      WHERE l.epoch=? AND l.operation='launch' AND e.operation='model.evidence'
        AND t.operation='stopped'
        AND json_extract(t.payload,'$.session')=json_extract(l.payload,'$.session')
        AND e.payload=?`)
    const rows = this.db
      .prepare(
        `SELECT step.*, (SELECT MAX(a.epoch) FROM attempt a
       WHERE a.run=step.run AND a.step=step.id AND a.status='ok') AS epoch
       FROM step WHERE run=? ORDER BY rowid`,
      )
      .all(id)
      .map((s) => {
        const result = JSON.parse(String(s.result)) as Result
        return {
          id: String(s.id),
          epoch: s.epoch == null ? undefined : Number(s.epoch),
          status: s.status as Row['status'],
          result,
          ...(s.epoch && result.evidence
            ? {
                verifiedSession: session.get(s.epoch, canonical(result.evidence))?.id as
                  string | undefined,
              }
            : {}),
        }
      })
    return {
      id,
      status: r.status as Run['status'],
      deadline: Number(r.deadline),
      truncated: !!this.db
        .prepare(
          `SELECT 1 FROM attempt a JOIN receipt r ON a.epoch=r.epoch
        WHERE a.run=? AND r.operation='transcript' AND json_extract(r.payload,'$.truncated')=1 LIMIT 1`,
        )
        .get(id),
      stopPending: Number(
        this.db
          .prepare(
            `SELECT COUNT(*) AS n FROM attempt a WHERE a.run=?
        AND EXISTS (SELECT 1 FROM receipt WHERE epoch=a.epoch AND operation='launch.intent')
        AND NOT EXISTS (SELECT 1 FROM receipt WHERE epoch=a.epoch AND operation='stopped')`,
          )
          .get(id)!.n,
      ),
      plan: freeze(JSON.parse(String(r.plan))),
      plan_sha256: String(r.plan_sha256),
      rows,
    }
  }
  get(id: string) {
    return this.tx(() => this.read(id))
  }
  private abort(id: string, reason: 'cancelled' | 'expired') {
    this.db.prepare("UPDATE run SET status=? WHERE id=? AND status='running'").run(reason, id)
    this.db
      .prepare(
        "UPDATE step SET status='cancelled',result=? WHERE run=? AND status IN ('active','pending')",
      )
      .run(canonical({ code: reason }), id)
    this.db.prepare("UPDATE attempt SET status='cancelled' WHERE run=? AND status='active'").run(id)
    this.db.prepare('DELETE FROM lease WHERE run=?').run(id)
  }
  cancel(id: string) {
    return this.tx(() => {
      this.abort(id, 'cancelled')
      return this.read(id)
    })
  }

  // An expired intent may already have reached the executor. Never retry it implicitly.
  private recover(id: string, now: number) {
    for (const l of this.db.prepare('SELECT * FROM lease WHERE run=? AND until<=?').all(id, now)) {
      this.end(
        { run: id, step: String(l.step), epoch: Number(l.epoch), until: Number(l.until) },
        'unknown',
        { code: 'lease_expired' },
      )
    }
  }
  claim(id: string, allowModel = true): { lease: Lease; step: Step; run: Run } | null {
    return this.tx(() => {
      const now = this.clock()
      this.recover(id, now)
      const run = this.read(id)
      if (run.status !== 'running') return null
      // A durable waiting job starts its clock at the first admitted claim.
      if (!run.deadline) {
        run.deadline = now + run.plan.workflow.limits.runMs
        this.db.prepare('UPDATE run SET deadline=? WHERE id=?').run(run.deadline, id)
      }
      if (now >= run.deadline) {
        this.abort(id, 'expired')
        return null
      }
      const active = run.rows.filter((r) => r.status === 'active').length
      if (active >= run.plan.workflow.limits.parallel) return null
      const rows = new Map(run.rows.map((r) => [r.id, r]))
      let delayed = false
      for (const step of run.plan.steps) {
        const row = rows.get(step.id)!
        if (row.status !== 'pending') continue
        const prerequisites = step.needs.map((d) => rows.get(d)!)
        if (prerequisites.some((r) => r.status === 'pending' || r.status === 'active')) continue
        if (step.kind !== 'report' && prerequisites.some((r) => r.status !== 'ok')) {
          row.status = 'skipped'
          this.db
            .prepare("UPDATE step SET status='skipped',result=? WHERE run=? AND id=?")
            .run('{"code":"prerequisite"}', id, step.id)
          continue
        }
        if (!allowModel && step.actor) {
          delayed = true
          continue
        }
        const epoch = Number(
          this.db
            .prepare("INSERT INTO attempt(run,step,at,status) VALUES(?,?,?,'active')")
            .run(id, step.id, now).lastInsertRowid,
        )
        const until = Math.min(now + run.plan.workflow.limits.stepMs, run.deadline)
        this.db.prepare("UPDATE step SET status='active' WHERE run=? AND id=?").run(id, step.id)
        this.db.prepare('INSERT INTO lease VALUES(?,?,?,?)').run(id, step.id, epoch, until)
        return { run, step, lease: { run: id, step: step.id, epoch, until } }
      }
      if (!active && !delayed) this.db.prepare("UPDATE run SET status='complete' WHERE id=?").run(id)
      return null
    })
  }
  private current(l: Lease) {
    return !!this.db
      .prepare('SELECT 1 FROM lease WHERE run=? AND step=? AND epoch=? AND until>?')
      .get(l.run, l.step, l.epoch, this.clock())
  }
  record(l: Lease, op: string, data: unknown) {
    this.tx(() => {
      if (!this.current(l)) throw Error('STALE')
      this.db
        .prepare('INSERT INTO receipt(epoch,operation,payload) VALUES(?,?,?)')
        .run(l.epoch, op, canonical(data))
    })
  }
  // Only a stop acknowledgement may outlive cancellation. It cannot complete a step.
  confirmStop(l: Lease, session: string | null) {
    this.tx(() => {
      const change = this.db
        .prepare(
          `INSERT INTO receipt(epoch,operation,payload)
        SELECT epoch,'stopped',? FROM attempt WHERE epoch=? AND run=? AND step=?
        AND EXISTS (SELECT 1 FROM receipt WHERE epoch=? AND operation='launch.intent')
        AND NOT EXISTS (SELECT 1 FROM receipt WHERE epoch=? AND operation='stopped')`,
        )
        .run(canonical({ session }), l.epoch, l.run, l.step, l.epoch, l.epoch)
      if (change.changes !== 1) throw Error('INVALID_STOP')
    })
  }
  private end(l: Lease, status: Outcome, result: Result) {
    this.db
      .prepare('UPDATE step SET status=?,result=? WHERE run=? AND id=?')
      .run(status, canonical(result), l.run, l.step)
    this.db.prepare('UPDATE attempt SET status=? WHERE epoch=?').run(status, l.epoch)
    this.db.prepare('DELETE FROM lease WHERE epoch=?').run(l.epoch)
  }
  finish(l: Lease, status: Outcome, result: Result) {
    return this.tx(() => {
      if (!this.current(l)) return false
      if (status === 'ok') {
        const run = this.read(l.run)
        const step = run.plan.steps.find((s) => s.id === l.step)!
        result = {
          ...result,
          binding: {
            run: l.run,
            step: l.step,
            plan: run.plan_sha256,
            epoch: l.epoch,
            model: step.actor?.model ?? null,
          },
        }
      }
      this.end(l, status, result)
      return true
    })
  }
}
