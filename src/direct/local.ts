import { spawn } from 'node:child_process'
import { userInfo, tmpdir } from 'node:os'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Direct, quota, type Raw } from './cli.ts'
import { readEvidence } from './evidence.ts'
import type { Seat } from './protocol.ts'
import { redact } from '../executor/usage.ts'

export type Slot = { name: string; agent: 'claude' | 'codex'; cli?: string }
export const home = () => userInfo().homedir

// Each command owns a process group so cancellation also reaches its tools.
function terminate(pid?: number) {
  if (!pid) return
  try {
    process.kill(-pid, 'SIGKILL')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e
  }
}

export function createSeat(slot: Slot, write: boolean, cwd?: string): Seat {
  const dir = home()
  const path = slot.cli ?? '~/.local/bin/' + slot.agent
  const binary = path.startsWith('~/') ? join(dir, path.slice(2)) : path
  let running: { pid?: number; done: Promise<Raw> } | undefined
  let stopped = false
  const work = cwd ?? mkdtempSync(join(tmpdir(), 'ratten-probe-'))
  async function run(args: string[], input = '', limit = 65536, timeout = 0) {
    if (stopped || running) throw Error('WORKER_FAILED')
    const child = spawn(binary, args, {
      cwd: work,
      detached: true,
      env: {
        HOME: dir,
        USER: userInfo().username,
        PATH: join(dir, '.local/bin') + ':' + process.env.PATH,
        LANG: 'C.UTF-8',
      },
    })
    const kill = () => terminate(child.pid)
    const timer = timeout ? setTimeout(kill, timeout) : undefined
    const done = new Promise<Raw>((resolve, reject) => {
      const chunks: Buffer[] = []
      let size = 0
      let tail: Buffer = Buffer.alloc(0)
      child.stderr.on('data', (b: Buffer) => {
        tail = Buffer.concat([tail, b]).subarray(-16384)
      })
      child.stdout.on('data', (b: Buffer) => {
        size += b.length
        if (size > limit) kill()
        else chunks.push(b)
      })
      child.once('error', reject)
      child.once('exit', kill)
      child.once('close', (code) => {
        const text = tail.toString()
        resolve({
          code: size > limit ? 1 : (code ?? 1),
          stdout: size > limit ? '' : Buffer.concat(chunks).toString(),
          stderr: size > limit ? 'stdout limit' : redact(text),
          noQuota: code !== 0 && quota.test(text),
        })
      })
      child.stdin.on('error', () => {})
      child.stdin.end(input)
    })
    running = { pid: child.pid, done }
    try {
      return await done
    } finally {
      clearTimeout(timer)
      running = undefined
    }
  }
  const cli = new Direct(async (cmd) => {
    if ('check' in cmd) {
      const v = await run(['--version'], '', 65536, 5000)
      return { code: 0, stdout: v.code === 0 ? v.stdout : '' }
    }
    return run(cmd.args, cmd.prompt, cmd.stdoutBytes)
  }, write)
  return {
    cli,
    async close() {
      stopped = true
      if (running) {
        terminate(running.pid)
        await Promise.race([
          running.done,
          delay(10000, undefined, { ref: false }).then(() => {
            throw Error('STOP_UNKNOWN')
          }),
        ])
      }
      if (!cwd) rmSync(work, { recursive: true, force: true })
      return { evidence: readEvidence(dir, cli.identity()) }
    },
  }
}
