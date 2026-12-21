import {
  existsSync,
  mkdirSync,
  realpathSync,
  statSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { Engine, preview } from '../engine/index.ts'
import { Remote } from '../direct/client.ts'
import { socketPath } from '../direct/ipc.ts'
import { catalog, yaml } from '../config/index.ts'
import { FakeExecutor } from '../executor/fake.ts'
import { Jobs } from '../app/jobs.ts'
import { Auth } from '../app/auth.ts'
import { http } from '../app/http.ts'
import { credential, repositories, target, type Settings } from './config.ts'
import { HostQueue } from './queue.ts'

function privateDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const st = statSync(dir)
  if (realpathSync(dir) !== dir || st.uid !== process.getuid!() || (st.mode & 0o077) !== 0)
    throw Error('PRIVATE_STATE_REQUIRED')
}
function heartbeat(state: string, status: string) {
  const file = join(state, 'health.json')
  const tmp = file + '.' + randomUUID()
  writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: Date.now(), status }), {
    mode: 0o600,
    flag: 'wx',
  })
  renameSync(tmp, file)
}
export function healthy({ state }: Settings, now = Date.now()) {
  try {
    const { pid, at, status } = JSON.parse(readFileSync(join(state, 'health.json'), 'utf8'))
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !Number.isSafeInteger(at) ||
      at > now ||
      now - at > 90000 ||
      status !== 'ok'
    )
      return false
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function preflight(s: Settings) {
  const secret = credential(s)
  for (const pipeline of Object.values(s.cfg.pipelines)) {
    for (const name of repositories(s.cfg, pipeline)) {
      const { repo, config, workflow, base, protectedPaths } = target(s.cfg, pipeline, name)
      const task = { title: 'Check', objective: 'Check', acceptance: ['Check'] }
      if (
        !preview({ repo, config, request: { workflow, base, task }, protectedPaths }).plan.workflow
          .display
      )
        throw Error('BAD_CONFIG')
    }
  }
  return secret
}
export async function execution(s: Settings) {
  if (s.cfg.executor.mode === 'simulation') return new FakeExecutor()
  const remote = await Remote.open(socketPath(s.root, s.cfg.executor.socket))
  for (const pipeline of Object.values(s.cfg.pipelines)) {
    const { models } = catalog.parse(yaml(readFileSync(join(pipeline.config, 'models.yaml'), 'utf8')))
    if (!Object.keys(models).length || Object.values(models).some((m) => !remote.accepts(m)))
      throw Error('MODEL_UNAVAILABLE')
  }
  return remote
}

export async function waitForRunner<T>(probe: () => Promise<T>, signal: AbortSignal, interval = 3000) {
  let warned = false
  for (;;) {
    signal.throwIfAborted()
    try {
      return await probe()
    } catch (e) {
      if (!(e instanceof Error && 'code' in e && ['ENOENT', 'ECONNREFUSED'].includes(String(e.code))))
        throw e
      if (!warned) console.error('WAITING_FOR_RUNNER')
      warned = true
      await delay(interval, undefined, { signal })
    }
  }
}
export async function serve(s: Settings, signal: AbortSignal, fetcher = fetch) {
  const secret = preflight(s)
  const { root, state, owner, limits, cfg } = s
  privateDir(root)
  privateDir(state)
  const executor = await waitForRunner(() => execution(s), signal)
  // Persist configured ceilings only. The runner enforces instantaneous
  // capacity across every App, including after a lower-memory restart.
  const admission = new HostQueue(root, owner, limits)
  let engine: Engine | undefined, jobs: Jobs | undefined, server: ReturnType<typeof http> | undefined
  try {
    const marker = join(state, 'executor-mode')
    if (existsSync(marker)) {
      if (readFileSync(marker, 'utf8') !== cfg.executor.mode) throw Error('MODE_CHANGED')
    } else writeFileSync(marker, cfg.executor.mode, { mode: 0o600, flag: 'wx' })
    heartbeat(state, 'starting')
    const auth = new Auth(cfg, secret, fetcher)
    engine = new Engine(state, executor, cfg.executor.mode === 'direct' ? join(root, 'work') : undefined)
    jobs = new Jobs(state, cfg, engine, admission)
    for (const [pipeline, p] of Object.entries(cfg.pipelines))
      jobs.invoke({ type: 'human', sub: p.owners[0] }, 'describe_pipeline', { pipeline })
    server = http(cfg, auth, jobs)
    server.listen(cfg.port, cfg.host)
    await once(server, 'listening')
    let next = 0
    while (!signal.aborted) {
      jobs.pump((agent, run) => auth.notify(agent, run))
      if (Date.now() >= next) {
        heartbeat(state, 'ok')
        next = Date.now() + 30000
      }
      await delay(500)
    }
  } finally {
    try {
      if (server?.listening) {
        server.close()
        server.closeAllConnections()
      }
      await jobs?.close()
      heartbeat(state, signal.aborted ? 'stopped' : 'error')
    } finally {
      engine?.close()
      admission.close()
    }
  }
}
