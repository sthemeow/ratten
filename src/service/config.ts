import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, normalize } from 'node:path'
import { z } from 'zod'
import { yaml } from '../config/index.ts'
import { policySchema } from '../raft/port.ts'

const path = z.string().refine((v) => isAbsolute(v) && normalize(v) === v && !v.includes('\0'))
const origin = z.string().refine((v) => {
  try {
    const u = new URL(v)
    return u.protocol === 'https:' && u.origin === v
  } catch {
    return false
  }
})
const config = z.strictObject({
  version: z.literal(1),
  origin,
  policyFile: path,
  identity: z.union([z.strictObject({ profileDir: path }), z.strictObject({ credentialFile: path })]),
  executor: z.union([
    z.strictObject({ mode: z.literal('simulation') }),
    z.strictObject({
      mode: z.literal('direct'),
      address: z.string().regex(/^unix:\/\/\/srv\/racer\/ipc\/[A-Za-z0-9_-]+\.sock$/),
    }),
  ]),
})
const host = z.strictObject({
  version: z.literal(1),
  runs: z.int().min(1).max(256),
  sessions: z.int().min(1).max(256),
})
function load(file: string) {
  const st = statSync(file)
  if (!st.isFile() || st.size > 262144 || st.mode & 0o022 || ![0, process.getuid!()].includes(st.uid))
    throw Error('BAD_CONFIG')
  return yaml(readFileSync(file, 'utf8'))
}
export function settings(file: string, home: string) {
  const cfg = config.parse(load(file))
  const limits = host.parse(load(join(home, '.config/orcaft/host.yaml')))
  const parsePolicy = () => {
    const p = policySchema.parse(load(cfg.policyFile))
    for (const r of Object.values(p.repositories)) {
      path.parse(r.repo)
      path.parse(r.config)
    }
    return p
  }
  const who = parsePolicy()
  const policy = () => {
    const p = parsePolicy()
    if (p.server !== who.server || p.self !== who.self || p.handle !== who.handle)
      throw Error('IDENTITY')
    return p
  }
  const owner = who.server + '-' + who.self
  const root = join(home, '.local/state/orcaft')
  return { cfg, limits, owner, root, state: join(root, owner), policy, who }
}
export type Settings = ReturnType<typeof settings>

// Never look up the ambient CLI login or let an unverified profile choose
// the destination of its own credential. Read through the checked descriptor.
export function credential({ cfg, who }: Settings) {
  const spec = cfg.identity
  const file = 'profileDir' in spec ? join(spec.profileDir, 'credential.json') : spec.credentialFile
  try {
    const raw = readPrivateFile(file, 65536)
    let value: unknown
    if ('profileDir' in spec) {
      const data = JSON.parse(raw)
      if (
        data.agentId !== who.self ||
        data.serverUrl !== cfg.origin ||
        (data.serverId != null && data.serverId !== who.server)
      )
        throw Error()
      value = data.apiKey
    } else value = raw.replace(/\r?\n$/, '')
    if (typeof value !== 'string' || !/^[!-~]{1,8192}$/.test(value)) throw Error()
    return value
  } catch {
    throw Error('INVALID_CREDENTIAL')
  }
}

function readPrivateFile(file: string, maxBytes: number) {
  if (realpathSync(file) !== file) throw Error()
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = fstatSync(fd)
    if (
      !st.isFile() ||
      st.uid !== process.getuid!() ||
      (st.mode & 0o7777) !== 0o600 ||
      st.nlink !== 1 ||
      !st.size ||
      st.size > maxBytes
    )
      throw Error()
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

export function privateConfig(file: string) {
  try {
    return yaml(readPrivateFile(file, 262144))
  } catch {
    throw Error('BAD_CONFIG')
  }
}
