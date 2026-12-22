import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { z } from 'zod'
import type { Engine } from '../engine/index.ts'
import { canonical, sha, type Plan } from '../plan/index.ts'
import type { HostQueue } from '../service/queue.ts'
import { repositories, repositoryChecks, target, type Config } from '../service/config.ts'
import { inputs, type Action } from './manifest.ts'

export type Actor = { type: 'agent' | 'human'; sub: string }
type Ticket = {
  id: string
  kind: Actor['type']
  sub: string
  owner: string
  pipeline: string
  binding: string
  body: string
  hash: string
  expires: number
  run: string
  done: number
}
export type Notify = (agent: string, run: string) => Promise<void>
const pick = inputs.status.extend({ candidate: z.int().min(1).max(8) })
const who = (r: Ticket): Actor => ({ type: r.kind, sub: r.sub })
function description(pipeline: string, plan: Plan) {
  const { workflow: w, matrix, jobs } = plan
  if (!w.display) throw Error('MISSING_DISPLAY')
  return {
    pipeline,
    ...w.display,
    models: matrix,
    selection: w.selection,
    limits: w.limits,
    jobs,
    mode: plan.execution === 'fake' ? 'simulation' : 'direct',
  }
}
export class Jobs {
  private cfg: Config
  private engine: Pick<
    Engine,
    'start' | 'preview' | 'tick' | 'status' | 'report' | 'inspect' | 'patch' | 'cancel'
  >
  private queue: HostQueue
  private db: DatabaseSync
  private running = new Map<string, Promise<void>>()
  private sending?: Promise<void>
  private fault = false
  constructor(dir: string, cfg: Config, engine: Jobs['engine'], queue: HostQueue) {
    this.cfg = cfg
    this.engine = engine
    this.queue = queue
    this.db = new DatabaseSync(join(dir, 'app.db'))
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
 CREATE TABLE IF NOT EXISTS previews(
 id TEXT PRIMARY KEY,kind TEXT,sub TEXT,owner TEXT,pipeline TEXT,binding TEXT,body TEXT,hash TEXT,expires INTEGER,
 run TEXT UNIQUE,done INTEGER DEFAULT 0,notify INTEGER DEFAULT 0,retry INTEGER DEFAULT 0);
 CREATE TABLE IF NOT EXISTS picks(run TEXT PRIMARY KEY REFERENCES previews(run),candidate INTEGER,digest TEXT,chosenBy TEXT);`)
  }
  private access(a: Actor, key: string) {
    const owner = a.type === 'human' ? a.sub : this.cfg.agents[a.sub]
    const p = this.cfg.pipelines[key]
    if (
      !Object.hasOwn(this.cfg.pipelines, key) ||
      !p.owners.includes(owner) ||
      (a.type === 'agent' && !p.agents.includes(a.sub))
    )
      throw Error('FORBIDDEN')
    return { owner, p }
  }
  private selected(p: Config['pipelines'][string], repoKey: string) {
    const t = target(this.cfg, p, repoKey)
    const { repo, config, workflow, base, protectedPaths } = t
    return {
      binding: sha(canonical({ repoKey, ...t })),
      input: (task: unknown) => ({
        repo,
        repoKey,
        checks: repositoryChecks(this.cfg, repoKey),
        config,
        protectedPaths,
        request: { workflow, base, task },
      }),
    }
  }
  private activeRepo(r: Ticket): string | undefined {
    try {
      const { owner, p } = this.access(who(r), r.pipeline)
      if (owner !== r.owner) return
      const { repo } = JSON.parse(r.body)
      if (typeof repo === 'string') {
        return this.selected(p, repo).binding === r.binding ? repo : undefined
      }
      // Existing runs predate repository keys. Match the original path and policy exactly.
      if (!r.run) return
      const matches = repositories(this.cfg, p).filter(
        (name) => sha(canonical(target(this.cfg, p, name))) === r.binding,
      )
      if (matches.length === 1) return matches[0]
    } catch {
      return
    }
  }
  permitted(a: Actor) {
    return Object.keys(this.cfg.pipelines).filter((key) => {
      try {
        this.access(a, key)
        return true
      } catch {
        return false
      }
    })
  }
  private get(a: Actor, id: string) {
    const r = this.db.prepare('SELECT * FROM previews WHERE run=?').get(id) as Ticket | undefined
    const repo = r && this.activeRepo(r)
    if (!r || !repo || (a.type === 'human' ? r.owner !== a.sub : r.kind !== 'agent' || r.sub !== a.sub))
      throw Error('FORBIDDEN')
    return { ...r, repo }
  }
  private describe(a: Actor, key: string) {
    const { p } = this.access(a, key)
    const repos = repositories(this.cfg, p)
    const input = this.selected(p, repos[0]).input({
      title: 'Preview',
      objective: 'Preview',
      acceptance: ['Preview'],
    })
    return { ...description(key, this.engine.preview(input).plan), repos: [...repos] }
  }
  private save(r: Ticket, n: number, by: string) {
    const digest = sha(this.engine.patch(r.run, n))
    this.db.prepare('INSERT OR IGNORE INTO picks VALUES(?,?,?,?)').run(r.run, n, digest, by)
    const selected = this.selection(r.run)
    if (selected?.candidate !== n || selected.digest !== digest) throw Error('CHOICE_LOCKED')
  }
  private selection(id: string) {
    return this.db.prepare('SELECT * FROM picks WHERE run=?').get(id) as
      { candidate: number; digest: string } | undefined
  }
  private settle(r: Ticket) {
    const status = this.engine.status(r.run)
    if (status.automatic && !this.selection(r.run) && this.activeRepo(r))
      this.save(r, status.automatic, 'automatic')
    if (status.outcome && !status.unconfirmed_stops && !r.done) {
      this.queue.finish(r.run)
      this.db.prepare('UPDATE previews SET done=1 WHERE run=?').run(r.run)
    }
    return status
  }
  private result(r: Ticket & { repo: string }) {
    const state = this.engine.status(r.run)
    const position = state.outcome ? 0 : this.queue.position(r.run)
    return {
      ...state,
      run: r.run,
      pipeline: r.pipeline,
      repo: r.repo,
      plan_sha256: r.hash,
      position,
      status: position ? 'queued' : state.status,
      selected: this.selection(r.run)?.candidate ?? null,
    }
  }
  invoke(a: Actor, op: Action, body: unknown) {
    switch (op) {
      case 'list_pipelines':
        inputs[op].parse(body)
        return { pipelines: this.permitted(a).map((k) => this.describe(a, k)) }
      case 'describe_pipeline':
        return this.describe(a, inputs[op].parse(body).pipeline)
      case 'preview': {
        const { pipeline, repo, task } = inputs.preview.parse(body)
        const { p, owner } = this.access(a, pipeline)
        const { binding, input } = this.selected(p, repo)
        const { plan, plan_sha256 } = this.engine.preview(input(task))
        const preview = randomUUID(),
          expires = Date.now() + 900000
        const info = {
          ...description(pipeline, plan),
          repo,
          base: plan.base,
          ...(plan.checks ? { checks: plan.checks } : {}),
        }
        this.db.prepare('DELETE FROM previews WHERE run IS NULL AND expires<?').run(Date.now())
        this.db
          .prepare(
            'INSERT INTO previews(id,kind,sub,owner,pipeline,binding,body,hash,expires) VALUES(?,?,?,?,?,?,?,?,?)',
          )
          .run(
            preview,
            a.type,
            a.sub,
            owner,
            pipeline,
            binding,
            JSON.stringify({ repo, task }),
            plan_sha256,
            expires,
          )
        return { ...info, preview, plan_sha256, expires }
      }
      case 'run': {
        const { preview, expected } = inputs.run.parse(body)
        const r = this.db
          .prepare('SELECT * FROM previews WHERE id=? AND kind=? AND sub=?')
          .get(preview, a.type, a.sub) as Ticket | undefined
        const repo = r && this.activeRepo(r)
        if (!r || !repo || r.hash !== expected) throw Error('INVALID_PREVIEW')
        if (!r.run) {
          if (r.expires <= Date.now()) throw Error('PREVIEW_EXPIRED')
          // A retry in the crash window between databases recovers the same engine run.
          const input = this.selected(this.cfg.pipelines[r.pipeline], repo).input(
            JSON.parse(r.body).task,
          )
          r.run = this.engine.start({
            ...input,
            key: preview,
            expected,
            principal: a.type + ':' + a.sub,
            queued: true,
          })
          this.db
            .prepare('UPDATE previews SET run=?, notify=? WHERE id=?')
            .run(r.run, Number(a.type === 'agent' && !!this.cfg.eventServerSlug), preview)
        }
        if (!r.done) this.queue.enter(r.run)
        return this.result({ ...r, repo })
      }
      default: {
        const r = this.get(a, inputs[op].parse(body).run)
        if (op === 'cancel') {
          this.engine.cancel(r.run)
          this.settle(r)
        }
        const out = this.result(r)
        return op === 'report' ? { ...out, text: this.engine.report(r.run) } : out
      }
    }
  }
  history(a: Actor) {
    if (a.type !== 'human') throw Error('FORBIDDEN')
    const rows = this.db
      .prepare('SELECT * FROM previews WHERE owner=? AND run IS NOT NULL ORDER BY rowid DESC LIMIT 100')
      .all(a.sub) as Ticket[]
    return {
      runs: rows.flatMap((r) => {
        const repo = this.activeRepo(r)
        if (!repo) return []
        const body = JSON.parse(r.body)
        return [
          {
            repo,
            run: r.run,
            pipeline: r.pipeline,
            title: (body.task ?? body).title,
            done: !!r.done,
            from: r.kind,
          },
        ]
      }),
    }
  }
  inspect(a: Actor, body: unknown) {
    if (a.type !== 'human') throw Error('FORBIDDEN')
    const { run, candidate, page } = pick
      .extend({ page: z.int().min(0).max(255).default(0) })
      .parse(body)
    this.get(a, run)
    return this.engine.inspect(run, candidate, page)
  }
  pick(a: Actor, body: unknown) {
    if (a.type !== 'human') throw Error('FORBIDDEN')
    const { run, candidate } = pick.parse(body)
    const r = this.get(a, run)
    this.settle(r)
    this.save(r, candidate, a.sub)
    return this.result(r)
  }
  export(a: Actor, body: unknown) {
    if (a.type !== 'human') throw Error('FORBIDDEN')
    const { run } = this.get(a, inputs.status.parse(body).run)
    const selected = this.selection(run)
    if (!selected) throw Error('NO_SELECTION')
    const bytes = this.engine.patch(run, selected.candidate)
    if (sha(bytes) !== selected.digest) throw Error('MISMATCH')
    return bytes
  }
  // Independent batches keep HTTP, cancellation and unrelated runs responsive.
  pump(notify?: Notify) {
    if (this.fault) throw Error('WORKER_FAILED')
    const rows = this.db
      .prepare('SELECT * FROM previews WHERE run IS NOT NULL AND done=0 ORDER BY rowid')
      .all() as Ticket[]
    for (const r of rows) {
      if (this.running.has(r.run)) continue
      if (!this.activeRepo(r)) this.engine.cancel(r.run)
      if (this.settle(r).outcome) continue
      const { capacity } = this.queue.enter(r.run)
      if (!capacity) continue
      const p = this.engine
        .tick(r.run, capacity)
        .then(() => {
          this.settle(r)
        })
        .catch(() => {
          this.fault = true
        })
        .finally(() => {
          this.running.delete(r.run)
        })
      this.running.set(r.run, p)
    }
    if (notify && !this.sending && this.cfg.eventServerSlug) {
      const r = this.db
        .prepare('SELECT * FROM previews WHERE done=1 AND notify=1 AND retry<=? ORDER BY rowid LIMIT 1')
        .get(Date.now()) as Ticket | undefined
      if (r) {
        const sent = () => {
          this.db.prepare('UPDATE previews SET notify=0 WHERE run=?').run(r.run)
        }
        if (!this.activeRepo(r)) sent()
        else
          this.sending = notify(r.sub, r.run)
            .then(sent, () => {
              this.db.prepare('UPDATE previews SET retry=? WHERE run=?').run(Date.now() + 60000, r.run)
            })
            .catch(() => {
              this.fault = true
            })
            .finally(() => {
              this.sending = undefined
            })
      }
    }
  }
  async idle() {
    await Promise.all([...this.running.values(), this.sending])
  }
  async close() {
    await this.idle()
    this.db.close()
  }
}
