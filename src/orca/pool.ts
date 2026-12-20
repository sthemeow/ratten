import { z } from 'zod'
import { readFileSync } from 'node:fs'
import { setTimeout as pause } from 'node:timers/promises'
import { model, type Model } from '../config/index.ts'
import { canonical, sha } from '../plan/index.ts'
import { IdleFailure } from './closed.ts'
import { versions } from './cli.ts'
import { createSeat, type Slot } from './sandbox.ts'
import { accepts, type Pool } from './protocol.ts'

export const arena = z
  .strictObject({
    version: z.literal(1),
    address: z.string().regex(/^unix:\/\/\/srv\/racer\/ipc\/[a-zA-Z0-9_-]+\.sock$/),
    reserveMiB: z.int().min(1024),
    extraPerSeatMiB: z.int().min(512),
    seats: z
      .array(
        z.strictObject({
          name: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
          agent: z.enum(['codex', 'claude']),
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

export async function prepare(
  raw: unknown,
  reserve: (key: string) => void,
  factory = createSeat,
  available = memory,
) {
  const config = arena.parse(raw)
  const report = []
  const models = (slot: Slot) => config.actors.filter((a) => a.agent === slot.agent).map((a) => a.model)
  // Real bwrap launch and actual local account/model discovery for each
  // seat. A CLI --version probe on its own cannot satisfy this preflight.
  for (const slot of config.seats) {
    const seat = factory(slot, false, [])
    let checked = false
    try {
      const usage = await seat.cli.check(slot.agent, models(slot))
      checked = true
      report.push({
        seat: slot.name,
        usage: usage ?? 'unknown',
        peakMiB: seat.memory(),
        port: seat.port(),
      })
    } finally {
      const result = await seat.close(false)
      if (checked && result.error) throw Error(result.error)
    }
  }
  const peak = Math.max(...report.map((r) => r.peakMiB))
  if (!(peak > 0)) throw Error('MEMORY_UNKNOWN')
  const per = peak + config.extraPerSeatMiB
  const capacity = Math.min(config.seats.length, Math.floor((available() - config.reserveMiB) / per))
  if (capacity < 1) throw Error('MEMORY_LOW')
  const info = {
    profile: 'orca-' + versions.orca + '-' + sha(canonical({ config, versions, protocol: 3 })),
    actors: config.actors,
    capacity,
  }
  const busy = new Set<Slot>()
  const open = async (actor: Model, write: boolean, files: unknown, signal: AbortSignal) => {
    if (!accepts(info, actor)) throw Error('NOT_IN_CATALOG')
    for (;;) {
      signal.throwIfAborted()
      const slot = config.seats.find((s) => s.agent === actor.agent && !busy.has(s))
      if (slot && busy.size < capacity && available() >= config.reserveMiB + per) {
        busy.add(slot)
        let seat
        try {
          seat = factory(slot, write, files)
        } catch (e) {
          busy.delete(slot)
          throw new IdleFailure(e, 'PREFLIGHT_FAILED')
        }
        const close = async (collect: boolean) => {
          let confirmed = false
          try {
            const result = await seat.close(collect)
            confirmed = true
            return result
          } finally {
            if (confirmed) busy.delete(slot)
          }
        }
        try {
          const usage = await seat.cli.check(slot.agent, [actor.model])
          if (usage && (usage.week === 100 || usage.session === 100)) throw Error('NO_QUOTA')
          return { cli: seat.cli, close }
        } catch (e) {
          await close(false)
          throw new IdleFailure(e, 'PREFLIGHT_FAILED')
        }
      }
      await pause(500, undefined, { signal })
    }
  }
  const pool: Pool = { info, reserve, open }
  return { pool, report, per }
}
