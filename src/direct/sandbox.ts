import { spawn } from 'node:child_process'
import { userInfo } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { dirname, join } from 'node:path'
import {
  mkdirSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  lstatSync,
  realpathSync,
  existsSync,
} from 'node:fs'
import { z } from 'zod'
import { stderr } from '../executor/usage.ts'
import { diagnostic, type Closed } from './closed.ts'
import { collectFiles, restore } from './files.ts'
import { readEvidence } from './evidence.ts'
import { Direct, versions } from './cli.ts'
import type { Seat } from './protocol.ts'
export type Slot = { name: string; agent: 'claude' | 'codex' }
const node = '/opt/node-v24.24.0'
const tools = '/opt/ratten-tools'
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
// Only a dedicated subscription profile can cross the sandbox boundary.
// The CLI owns refresh and rename within this directory. Other seats' profiles,
// the runner HOME and the app are never mounted.
export function subscription(dir: string, slot: Slot) {
  const file = loginFile(dir, slot)
  const parent = dirname(file)
  const st = lstatSync(parent)
  if (st.uid !== process.getuid!() || st.mode & 0o077 || lstatSync(file).size > 1024 * 1024)
    throw Error('LOGIN_REQUIRED')
  try {
    const doc = JSON.parse(readFileSync(file, 'utf8'))
    const token = slot.agent === 'claude' ? doc?.claudeAiOauth?.accessToken : doc?.tokens?.access_token
    if (typeof token !== 'string' || !token.trim() || doc.OPENAI_API_KEY) throw Error()
  } catch {
    throw Error('LOGIN_REQUIRED')
  }
  return file
}
function transient(agent: Slot['agent']) {
  return agent === 'codex'
    ? ['sessions', 'archived_sessions', 'log', 'memories', 'shell_snapshots']
    : [
        'projects',
        'debug',
        'todos',
        'tasks',
        'session-env',
        'file-history',
        'shell-snapshots',
        'sessions',
      ]
}
function logs(agent: Slot['agent']) {
  return agent === 'codex' ? ['history.jsonl', 'session_index.jsonl'] : ['history.jsonl']
}
export function prepareHistory(slot: Slot, login: string, history: string) {
  const config = slot.agent === 'codex' ? '.codex' : '.claude'
  for (const name of logs(slot.agent)) {
    const dest = join(dirname(login), name)
    const current = lstatSync(dest, { throwIfNoEntry: false })
    if (current && (!current.isFile() || current.nlink !== 1 || current.uid !== process.getuid!()))
      throw Error('LOGIN_REQUIRED')
    if (!current) writeFileSync(dest, '', { flag: 'wx', mode: 0o600 })
    mkdirSync(join(history, config), { recursive: true, mode: 0o700 })
    writeFileSync(join(history, config, name), '', { flag: 'wx', mode: 0o600 })
  }
  for (const name of transient(slot.agent)) {
    const dest = join(dirname(login), name)
    const current = lstatSync(dest, { throwIfNoEntry: false })
    if (current && (!current.isDirectory() || current.uid !== process.getuid!()))
      throw Error('LOGIN_REQUIRED')
    if (!current) mkdirSync(dest, { mode: 0o700 })
    mkdirSync(join(history, config, name), { recursive: true, mode: 0o700 })
  }
}

export function args(slot: Slot, login: string, work: string, write: boolean, history: string) {
  const auth = slot.agent === 'codex' ? '.codex' : '.claude'
  const env = {
    PATH: '/opt/node/bin:/opt/tools/bin:/usr/bin:/bin',
    HOME: '/home/seat',
    USER: 'ratten-runner',
    LANG: 'C.UTF-8',
    CODEX_HOME: '/home/seat/.codex',
    CODEX_SQLITE_HOME: '/tmp/codex-db',
    CLAUDE_CONFIG_DIR: '/home/seat/.claude',
    DISABLE_AUTOUPDATER: '1',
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
    '--bind',
    dirname(login),
    '/home/seat/' + auth,
    ...[...transient(slot.agent), ...logs(slot.agent)].flatMap((name) => [
      '--bind',
      join(history, auth, name),
      '/home/seat/' + auth + '/' + name,
    ]),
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
}
export function createSeat(slot: Slot, write: boolean, files: unknown, patch?: Buffer): Sandbox {
  const dir = home(),
    login = subscription(dir, slot)
  for (const f of ['/usr/bin/bwrap', tools + '/bin/claude', tools + '/bin/codex', node + '/bin/node']) {
    const st = lstatSync(realpathSync(f))
    if (!st.isFile() || st.uid !== 0 || st.mode & 0o022) throw Error('UNTRUSTED_BINARY')
  }
  const root = join(dir, 'work')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const work = mkdtempSync(join(root, 'lane-'))
  let history: string | undefined
  try {
    history = mkdtempSync(join(root, 'home-'))
    prepareHistory(slot, login, history)
    const tracked = restore(work, files)
    // Only the disposable reviewer copy receives this reserved directory.
    // Its entire /work mount is read-only and visible to cwd-scoped tools.
    if (!write) {
      mkdirSync(join(work, '.ratten'), { mode: 0o700 })
      writeFileSync(join(work, '.ratten/review.patch'), patch ?? Buffer.alloc(0), {
        flag: 'wx',
        mode: 0o400,
      })
    }
    return supervise(
      spawn('/usr/bin/bwrap', args(slot, login, work, write, history), {
        env: {},
        stdio: ['pipe', 'pipe', 'ignore'],
      }),
      work,
      tracked,
      history,
      write,
      () => subscription(dir, slot),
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
  write = false,
  validateLogin?: () => void,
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
  let peak = 0
  const cli = new Direct(async (cmd) => {
    const timeout = 'check' in cmd && setTimeout(() => worker.kill('SIGKILL'), 65000)
    try {
      worker.stdin.write(JSON.stringify(cmd) + '\n')
      const line = await lines.next()
      if (line.done) throw Error(failure(await exit))
      const r = z
        .object({
          code: z.int(),
          stdout: z.string().max('check' in cmd ? 65536 : cmd.stdoutBytes),
          stderr: stderr.optional(),
          noQuota: z.boolean().optional(),
          memory: z.int().positive(),
        })
        .parse(JSON.parse(line.value))
      peak = Math.max(peak, r.memory)
      return r
    } finally {
      if (timeout) clearTimeout(timeout)
    }
  }, write)
  return {
    cli,
    memory: () => peak,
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
        validateLogin?.()
        const evidence = history && readEvidence(history, cli.identity())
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
