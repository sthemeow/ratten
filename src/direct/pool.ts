import { socketName } from './ipc.ts'
import { z } from 'zod'
import { readFileSync } from 'node:fs'
import { setTimeout as pause } from 'node:timers/promises'
import { model, type Model } from '../config/index.ts'
import { canonical, sha } from '../plan/index.ts'
import { IdleFailure } from './closed.ts'
import { modelIssue } from '../executor/evidence.ts'
import { validateWait } from '../executor/index.ts'
import { createSeat, type Slot } from './local.ts'
import { accepts, type Pool } from './protocol.ts'

const localPath = z
  .string()
  .regex(/^(?:~)?\/[^\0\r\n]+$/)
  .refine(
    (path) =>
      !path
        .split('/')
        .slice(1)
        .some((part) => !part || part === '.' || part === '..'),
  )
export const arena = z
  .strictObject({
    version: z.literal(1),
    socket: socketName,
    reserveMiB: z.int().min(1024),
    extraPerSeatMiB: z.int().min(512),
    seats: z
      .array(
        z.strictObject({
          name: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
          agent: z.enum(['codex', 'claude']),
          cli: localPath.optional(),
        }),
      )
      .min(2)
      .max(16),
    actors: z.array(model).min(2).max(64),
  })
  .refine(
    (c) =>
      new Set(c.seats.map((s) => s.name)).size === c.seats.length &&
      ['claude', 'codex'].every(
        (agent) => c.seats.some((s) => s.agent === agent) && c.actors.some((a) => a.agent === agent),
      ) &&
      c.actors.every(
        (a) =>
          ((a.agent === 'claude' && a.family === 'claude') ||
            (a.agent === 'codex' && a.family === 'openai')) &&
          !a.model.startsWith('-'),
      ),
  )
function memory() {
  const free = /^MemAvailable:\s+(\d+) kB/m.exec(readFileSync('/proc/meminfo', 'utf8'))
  if (!free) throw Error('MEMORY_UNKNOWN')
  return Math.floor(Number(free[1]) / 1024)
}

// Explicit operator check only. No probe is issued by a daemon restart,
// admission, health check or a model job's own local preflight.
export async function probeLogin(cli: import('./cli.ts').Direct, actor: Model, timeout = 90000) {
  let timer: NodeJS.Timeout | undefined
  const signal = new AbortController()
  const run = async () => {
    const session = await cli.launch(actor)
    const r = await cli.send('Reply with OK only. Do not use tools or inspect files.')
    for (;;) {
      signal.signal.throwIfAborted()
      const w = await cli.wait(r)
      if (w.noQuota) throw Error('NO_QUOTA')
      if (w.outcome === 'failure') {
        if (w.exit) console.error(JSON.stringify({ probe: actor.agent, ...w.exit }))
        throw Error('PROBE_FAILED')
      }
      if (!validateWait(r, w)) continue
      const answer = await cli.read(r)
      if (
        !answer.complete ||
        !answer.text.trim() ||
        answer.session !== session ||
        answer.request !== r.request
      )
        throw Error('PROBE_FAILED')
      return { session, usage: w.usage ?? null }
    }
  }
  try {
    return await Promise.race([
      run(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          signal.abort()
          reject(Error('PROBE_TIMEOUT'))
        }, timeout)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
export async function prepare(
  raw: unknown,
  reserve: (key: string) => void,
  factory = createSeat,
  available = memory,
  online = false,
) {
  const config = arena.parse(raw)
  const report = []
  const models = (slot: Slot) => config.actors.filter((a) => a.agent === slot.agent).map((a) => a.model)
  for (const slot of config.seats) {
    const seat = factory(slot, false)
    const actor = config.actors.find((a) => a.agent === slot.agent)!
    let checked = false
    let probe: Awaited<ReturnType<typeof probeLogin>> | undefined
    try {
      await seat.cli.check(slot.agent, models(slot))
      if (online) probe = await probeLogin(seat.cli, actor)
      checked = true
      report.push({
        seat: slot.name,
        cliVersion: seat.cli.version,
        login: online ? 'online' : 'unchecked',
        ...(probe ? { model: actor.model, probeUsage: probe.usage } : {}),
        usage: 'unknown',
      })
    } finally {
      const result = await seat.close()
      if (checked && result.error) throw Error(result.error)
      if (
        probe &&
        (result.error ||
          result.evidence?.session !== probe.session ||
          modelIssue(actor, result.evidence))
      )
        throw Error('PROBE_MODEL_MISMATCH')
    }
  }
  const per = config.extraPerSeatMiB
  const capacity = Math.min(config.seats.length, Math.floor((available() - config.reserveMiB) / per))
  if (capacity < 1) throw Error('MEMORY_LOW')
  const info = {
    profile: 'direct-' + sha(canonical({ config, protocol: 9 })),
    actors: config.actors,
    capacity,
  }
  const busy = new Set<Slot>()
  const open = async (
    actor: Model,
    write: boolean,
    cwd: string,
    signal: AbortSignal,
    waiting?: () => Promise<void>,
  ) => {
    if (!accepts(info, actor)) throw Error('NOT_IN_CATALOG')
    for (;;) {
      signal.throwIfAborted()
      const slot = config.seats.find((s) => s.agent === actor.agent && !busy.has(s))
      if (slot && busy.size < capacity && available() >= config.reserveMiB + per) {
        busy.add(slot)
        let seat
        try {
          seat = factory(slot, write, cwd)
        } catch (e) {
          busy.delete(slot)
          throw new IdleFailure(e, 'PREFLIGHT_FAILED')
        }
        const close = async () => {
          let confirmed = false
          try {
            const result = await seat.close()
            confirmed = true
            return result
          } finally {
            if (confirmed) busy.delete(slot)
          }
        }
        try {
          await seat.cli.check(slot.agent, [actor.model])
          return { cli: seat.cli, close }
        } catch (e) {
          await close()
          throw new IdleFailure(e, 'PREFLIGHT_FAILED')
        }
      }
      await waiting?.()
      await pause(500, undefined, { signal })
    }
  }
  const pool: Pool = { info, reserve, open }
  return { pool, report, per }
}
