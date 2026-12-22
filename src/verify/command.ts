import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { RepositoryChecks } from '../service/config.ts'

export type TestResult = {
  phase: 'setup' | 'test'
  status: 'passed' | 'failed' | 'error'
  exitCode: number | null
  reason?: 'timeout' | 'cancelled' | 'launch' | 'signal'
  tail: string
  truncated: boolean
}

const limit = 2048

// Each phase owns a process group, including tools spawned by npm or pytest.
async function execute(
  cwd: string,
  env: NodeJS.ProcessEnv,
  phase: TestResult['phase'],
  { command, timeoutMs }: RepositoryChecks['test'],
  signal: AbortSignal,
): Promise<TestResult> {
  let tail: Buffer = Buffer.alloc(0)
  let truncated = false
  let reason: TestResult['reason']
  let exitCode: number | null = null
  const append = (data: Buffer) => {
    if (tail.length + data.length > limit) truncated = true
    tail = Buffer.concat([tail, data]).subarray(-limit)
  }
  const aborted = (): TestResult['reason'] => (signal.reason === 'timeout' ? 'timeout' : 'cancelled')
  if (signal.aborted) reason = aborted()
  else {
    try {
      const child = spawn(command[0], command.slice(1), {
        cwd,
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      child.stdout.on('data', append)
      child.stderr.on('data', append)
      const stop = (why?: TestResult['reason']) => {
        reason ??= why
        if (why) {
          child.stdout.destroy()
          child.stderr.destroy()
        }
        if (!child.pid) return
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ESRCH') reason = 'signal'
        }
      }
      const abort = () => stop(aborted())
      signal.addEventListener('abort', abort, { once: true })
      const timer = setTimeout(() => stop('timeout'), timeoutMs)
      try {
        exitCode = await new Promise<number | null>((resolve) => {
          child.once('error', () => stop('launch'))
          child.once('exit', () => stop())
          child.once('close', resolve)
        })
      } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
      }
      if (exitCode === null) reason ??= 'signal'
    } catch {
      reason = 'launch'
    }
  }
  return {
    phase,
    status: reason ? 'error' : exitCode === 0 ? 'passed' : 'failed',
    exitCode,
    ...(reason ? { reason } : {}),
    tail: stripVTControlCharacters(tail.toString()).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ''),
    truncated,
  }
}

export async function runChecks(cwd: string, checks: RepositoryChecks, signal: AbortSignal) {
  // Keep package-manager state away from the service account's dotfiles and the snapshot.
  const home = mkdtempSync(join(dirname(cwd), 'home-'))
  const env = { HOME: home, PATH: process.env.PATH, LANG: 'C.UTF-8' }
  try {
    if (checks.setup) {
      const setup = await execute(cwd, env, 'setup', checks.setup, signal)
      if (setup.status !== 'passed') return setup
    }
    return await execute(cwd, env, 'test', checks.test, signal)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}
