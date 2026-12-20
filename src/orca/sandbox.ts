import { spawn } from 'node:child_process'
import { userInfo } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { mkdirSync, mkdtempSync, rmSync, lstatSync, realpathSync, existsSync } from 'node:fs'
import { z } from 'zod'
import { diagnostic, type Closed } from './closed.ts'
import { collectFiles, restore } from './files.ts'
import { readEvidence } from './evidence.ts'
import { Orca, versions } from './cli.ts'
import type { Seat } from './protocol.ts'
export type Slot = { name: string; agent: 'claude' | 'codex' }
const orca = '/opt/orca-server-' + versions.orca
const node = '/opt/node-v24.24.0'
const tools = '/opt/orcaft-tools'
export const home = () => userInfo().homedir
export function loginFile(dir: string, slot: Slot) {
  const file = join(
    dir,
    'seats',
    slot.name,
    slot.agent === 'claude' ? '.claude/.credentials.json' : '.codex/auth.json',
  )
  if (!existsSync(file)) throw Error('LOGIN_REQUIRED')
  const st = lstatSync(file)
  if (
    realpathSync(file) !== file ||
    !st.isFile() ||
    st.uid !== process.getuid!() ||
    st.nlink !== 1 ||
    !st.size ||
    (st.mode & 0o777) !== 0o600
  )
    throw Error('LOGIN_REQUIRED')
  return file
}
export function args(slot: Slot, login: string, work: string, write: boolean, history: string) {
  const auth = slot.agent === 'codex' ? '.codex/auth.json' : '.claude/.credentials.json'
  const env = {
    PATH: '/opt/orca/bin:/opt/node/bin:/opt/tools/bin:/usr/bin:/bin',
    HOME: '/home/seat',
    USER: 'orca-racer',
    LANG: 'C.UTF-8',
    ORCA_USER_DATA_PATH: '/home/seat/orca',
    CODEX_HOME: '/home/seat/.codex',
    CLAUDE_CONFIG_DIR: '/home/seat/.claude',
    DISABLE_AUTOUPDATER: '1',
    ORCA_TERMINAL_MEMORY_MAX: '4G',
    ORCA_TERMINAL_MEMORY_SWAP_MAX: '0',
  }
  return [
    '--unshare-user',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--die-with-parent',
    '--new-session',
    '--clearenv',
    '--ro-bind',
    '/usr',
    '/usr',
    '--symlink',
    'usr/bin',
    '/bin',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--ro-bind',
    node,
    '/opt/node',
    '--ro-bind',
    orca,
    '/opt/orca',
    '--ro-bind',
    tools,
    '/opt/tools',
    ...[
      '/etc/ssl/certs',
      '/etc/passwd',
      '/etc/group',
      '/etc/nsswitch.conf',
      '/etc/hosts',
      '/etc/resolv.conf',
      '/etc/ld.so.cache',
    ]
      .filter((f) => existsSync(f))
      .flatMap((f) => ['--ro-bind', f, f]),
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/home',
    '--bind',
    history,
    '/home/seat',
    '--ro-bind',
    login,
    '/home/seat/' + auth,
    '--ro-bind',
    fileURLToPath(new URL('worker.py', import.meta.url)),
    '/worker.py',
    write ? '--bind' : '--ro-bind',
    work,
    '/work',
    '--chdir',
    '/home/seat',
    ...Object.entries(env).flatMap(([k, v]) => ['--setenv', k, v]),
    '--',
    '/usr/bin/python3',
    '-I',
    '-S',
    '-u',
    '/worker.py',
    slot.agent,
    versions[slot.agent],
  ]
}
export interface Sandbox extends Seat {
  memory: () => number
  port: () => number
}
export function createSeat(slot: Slot, write: boolean, files: unknown): Sandbox {
  const dir = home(),
    login = loginFile(dir, slot)
  for (const f of [
    '/usr/bin/bwrap',
    orca + '/bin/orca-ide',
    tools + '/bin/claude',
    tools + '/bin/codex',
    node + '/bin/node',
  ]) {
    const st = lstatSync(realpathSync(f))
    if (!st.isFile() || st.uid !== 0 || st.mode & 0o022) throw Error('UNTRUSTED_BINARY')
  }
  const root = join(dir, 'work')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const work = mkdtempSync(join(root, 'lane-'))
  let history: string | undefined
  try {
    history = mkdtempSync(join(root, 'home-'))
    const tracked = restore(work, files)
    return supervise(
      spawn('/usr/bin/bwrap', args(slot, login, work, write, history), {
        env: {},
        stdio: ['pipe', 'pipe', 'ignore'],
      }),
      work,
      tracked,
      history,
    )
  } catch (e) {
    if (history) rmSync(history, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
    throw e
  }
}

export function supervise(
  worker: import('node:child_process').ChildProcessByStdio<
    import('node:stream').Writable,
    import('node:stream').Readable,
    null
  >,
  work: string,
  tracked: readonly string[],
  history?: string,
): Sandbox {
  worker.stdin.on('error', () => {})
  const exit = new Promise<number | null>((resolve) => {
    worker.on('error', () => {
      if (!worker.pid) resolve(-1)
    })
    worker.once('close', (code) => resolve(code))
  })
  const failure = (code: number | null) =>
    code === 21 ? 'LOGIN_REQUIRED' : code === 20 ? 'VERSION_MISMATCH' : 'WORKER_FAILED'
  const lines = createInterface({ input: worker.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
  let peak = 0,
    port = 0
  const cli = new Orca(async (cmd) => {
    const timeout = setTimeout(() => worker.kill('SIGKILL'), 65000)
    try {
      worker.stdin.write(JSON.stringify(cmd) + '\n')
      const line = await lines.next()
      if (line.done) throw Error(failure(await exit))
      const r = z
        .object({
          code: z.int(),
          stdout: z.string().max(8000000),
          memory: z.int().positive(),
          port: z.int().min(1).max(65535),
        })
        .parse(JSON.parse(line.value))
      if (port && r.port !== port) throw Error('PORT_CHANGED')
      port = r.port
      peak = Math.max(peak, r.memory)
      return r
    } finally {
      clearTimeout(timeout)
    }
  })
  return {
    cli,
    memory: () => peak,
    port: () => port,
    close: async (collect): Promise<Closed> => {
      worker.stdin.end()
      let timer: NodeJS.Timeout | undefined
      const code = await Promise.race([
        exit,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            worker.kill('SIGKILL')
            resolve(null)
          }, 10000)
        }),
      ]).finally(() => clearTimeout(timer))
      // A signal or missed deadline is not an acknowledgement from the
      // namespace supervisor. Keep the reservation and workspace for inspection.
      if (code === null) throw Error('STOP_UNKNOWN')
      let result: Closed
      try {
        if (code !== 0) return { error: failure(code) }
        const { session, agent, turns } = cli.identity()
        const evidence = history && readEvidence(history, session, agent, turns)
        result = { files: collect ? collectFiles(work, tracked) : [], ...(evidence ? { evidence } : {}) }
      } catch (e) {
        return { error: diagnostic(e, 'DELIVERY_INVALID') }
      } finally {
        for (const path of [history, work]) {
          try {
            if (path) rmSync(path, { recursive: true, force: true })
          } catch {
            console.error('WORKSPACE_CLEANUP_FAILED')
          }
        }
      }
      return result
    },
  }
}
