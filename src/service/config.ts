import { socketName } from '../direct/ipc.ts'
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, normalize } from 'node:path'
import { z } from 'zod'
import { yaml } from '../config/index.ts'
import { sha } from '../plan/index.ts'

const path = z.string().refine((v) => isAbsolute(v) && normalize(v) === v && !v.includes('\0'))
const origin = z.string().refine((v) => {
  try {
    const u = new URL(v)
    return u.protocol === 'https:' && u.origin === v
  } catch {
    return false
  }
})
const id = z.uuid()
const key = z.string().regex(/^[a-z][a-z0-9_-]{0,47}$/)
const command = z.strictObject({
  command: z
    .array(z.string().refine((v) => !v.includes('\0')))
    .nonempty()
    .refine((v) => !!v[0]?.trim()),
  timeoutMs: z.int().positive().max(3_600_000),
})
const repository = z.strictObject({
  path,
  base: z.string().min(1).optional(),
  setup: command.optional(),
  test: command.optional(),
})
const pipeline = z.strictObject({
  repos: z
    .array(key)
    .nonempty()
    .refine((v) => new Set(v).size === v.length)
    .optional(),
  config: path,
  workflow: key,
  base: z.string().default('HEAD'),
  protectedPaths: z
    .array(
      z
        .string()
        .regex(/^[a-zA-Z0-9_./-]+$/)
        .refine((x) => x.split('/').every((v) => v && v !== '.' && v !== '..')),
    )
    .default([]),
  owners: z.array(id).nonempty(),
  agents: z.array(id).default([]),
})
const config = z.strictObject({
  agentHandoff: z.enum(['legacy', 'v1']).default('legacy'),
  version: z.literal(1),
  origin,
  issuer: origin,
  server: id,
  clientId: z.string().regex(/^[a-zA-Z0-9._-]{1,150}$/),
  secretFile: path,
  host: z
    .ipv4()
    .refine((v) => v !== '0.0.0.0')
    .default('127.0.0.1'),
  port: z.int().min(1024).max(65535),
  eventServerSlug: key.optional(),
  agents: z.record(id, id).default({}),
  repos: z.record(key, z.union([path, repository])),
  pipelines: z.record(key, pipeline),
  executor: z.union([
    z.strictObject({ mode: z.literal('simulation') }),
    z.strictObject({
      mode: z.literal('direct'),
      socket: socketName,
    }),
  ]),
})
const host = z.strictObject({
  version: z.literal(1),
  runs: z.int().min(1).max(256),
  sessions: z.int().min(1).max(256),
})

export function settings(file: string, home: string) {
  const cfg = config.parse(privateConfig(file))
  if (cfg.agentHandoff === 'v1' && cfg.eventServerSlug) throw Error('BAD_CONFIG')
  const limits = host.parse(privateConfig(join(home, '.config/ratten/host.yaml')))
  const owner = sha(JSON.stringify([cfg.issuer, cfg.server, cfg.clientId]))
  const root = join(home, '.local/state/ratten')
  const list = Object.values(cfg.pipelines)
  if (!list.length || list.some((p) => p.agents.some((a) => !p.owners.includes(cfg.agents[a]))))
    throw Error('BAD_CONFIG')
  for (const p of list) {
    const names = repositories(cfg, p)
    if (!names.length || names.some((name) => !Object.hasOwn(cfg.repos, name))) throw Error('BAD_CONFIG')
  }
  return { cfg, limits, root, owner, state: join(root, owner) }
}
export type Settings = ReturnType<typeof settings>
export type Config = Settings['cfg']
type Pipeline = Config['pipelines'][string]

export function repositories(cfg: Config, p: Pipeline) {
  return p.repos ?? Object.keys(cfg.repos)
}

export function target(cfg: Config, p: Pipeline, name: string) {
  if (!Object.hasOwn(cfg.repos, name) || !repositories(cfg, p).includes(name)) throw Error('FORBIDDEN')
  const entry = cfg.repos[name]
  const { config, workflow, protectedPaths } = p
  return {
    repo: typeof entry === 'string' ? entry : entry.path,
    base: typeof entry === 'string' ? p.base : (entry.base ?? p.base),
    config,
    workflow,
    protectedPaths,
  }
}

// The plan freezes the commands. Keep historical access tied to the original repository policy.
export function repositoryChecks(cfg: Config, name: string) {
  const entry = cfg.repos[name]
  if (typeof entry === 'string' || !entry.test) return
  return { ...(entry.setup ? { setup: entry.setup } : {}), test: entry.test }
}
export type RepositoryChecks = NonNullable<ReturnType<typeof repositoryChecks>>

export function credential({ cfg }: Settings) {
  try {
    const token = readPrivateFile(cfg.secretFile, 8192).replace(/\r?\n$/, '')
    if (!/^[!-~]+$/.test(token)) throw Error()
    return token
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
