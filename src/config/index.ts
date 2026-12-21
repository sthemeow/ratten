import { readFileSync, realpathSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { parseDocument } from 'yaml'
import { z } from 'zod'

const name = z
  .string()
  .regex(/^[A-Za-z][a-zA-Z0-9_-]{0,63}$/)
  .refine((x) => !['constructor', 'prototype', 'toString'].includes(x))
const text = z.string().trim().min(1).max(65536)
export const model = z.strictObject({
  agent: name,
  model: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9./:_-]*$/)
    .refine((v) => !/(^|[/:])(auto|default|latest)$/i.test(v)),
  family: name.transform((s) => s.toLowerCase()),
  effort: z.enum(['low', 'medium', 'high', 'xhigh']),
})
export const catalog = z.strictObject({
  models: z.record(name, model),
  aliases: z.record(name, name).default({}),
})
const lane = z.strictObject({ id: name, author: name, reviewers: z.array(name).min(1).max(8) })
export const stage = z.enum(['write', 'seal', 'test', 'review', 'report'])
const deps = z.array(stage).max(4)
const lanes = z.array(lane).min(1).max(8)
const overrides = z.strictObject({
  lanes: lanes.optional(),
  suite: name.optional(),
  formatRetries: z.int().min(0).max(2).optional(),
})
export const requestSchema = z.strictObject({
  workflow: name,
  base: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,190}$/),
  task: z.strictObject({ title: text, objective: text, acceptance: z.array(text).min(1).max(64) }),
  overrides: overrides.default({}),
})
const duration = z.int().min(50).max(3_600_000)
export const seatPolicy = z.strictObject({
  claudeWriter: z
    .array(z.enum(['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash']))
    .min(1)
    .max(6)
    .refine((v) => new Set(v).size === v.length)
    .default(['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash']),
  codexSandbox: z.enum(['nested', 'outer']).default('outer'),
  stdoutBytes: z
    .int()
    .min(65536)
    .max(32 * 1024 * 1024)
    .default(16 * 1024 * 1024),
})
export type SeatPolicy = z.infer<typeof seatPolicy>
const workflow = z.strictObject({
  version: z.literal(1),
  tools: seatPolicy.prefault({}),
  display: z
    .strictObject({
      name: z.string().trim().min(1).max(80),
      purpose: z.string().trim().min(1).max(240),
      inputs: z.tuple([z.literal('title'), z.literal('objective'), z.literal('acceptance')]),
      estimateUSD: z.number().nonnegative(),
    })
    .optional(),
  lanes,
  allow: z.array(z.enum(['lanes', 'suite', 'formatRetries'])),
  steps: z.strictObject({ write: deps, seal: deps, test: deps, review: deps, report: deps }),
  prompts: z.strictObject({ write: name, review: name }),
  suite: name,
  formatRetries: z.int().min(0).max(2),
  limits: z.strictObject({
    jobs: z.int().positive().max(100),
    parallel: z.int().min(1).max(16),
    stepMs: duration.default(600000),
    runMs: duration.default(2700000),
  }),
  selection: z.enum(['manual', 'auto']).default('manual'),
  blockOn: z.enum(['major', 'critical']),
})
const suites = z.strictObject({
  suites: z.record(
    name,
    z.strictObject({
      script: name,
      timeoutMs: duration,
      baseline: z.enum(['pass', 'fail']).default('pass'),
    }),
  ),
})
export type Model = z.infer<typeof model>
export type Request = z.input<typeof requestSchema>
export type Stage = z.infer<typeof stage>

function read(root: string, path: string) {
  const dir = realpathSync(root)
  const file = realpathSync(join(dir, path))
  if (relative(dir, file).split(sep).includes('..')) throw Error('CONFIG_ESCAPE')
  const b = readFileSync(file)
  if (b.length > 256 * 1024 || !b.length) throw Error('CONFIG_SIZE')
  return b.toString('utf8')
}

export function yaml(source: string): unknown {
  const doc = parseDocument(source, { uniqueKeys: true, strict: true, stringKeys: true })
  if (doc.errors.length || doc.warnings.length) throw Error('INVALID_YAML')
  return doc.toJS({ maxAliasCount: 0 })
}

export function load(root: string, raw: unknown) {
  const req = requestSchema.parse(raw)
  const models = catalog.parse(yaml(read(root, 'models.yaml')))
  const wf = workflow.parse(yaml(read(root, 'workflows/' + req.workflow + '.yaml')))
  const all = suites.parse(yaml(read(root, 'suites.yaml'))).suites
  for (const key of Object.keys(req.overrides)) {
    if (!wf.allow.some((k) => k === key)) throw Error('FORBIDDEN_OVERRIDE')
  }
  const cfg = workflow.parse({ ...wf, ...req.overrides })
  if (!Object.hasOwn(all, cfg.suite)) throw Error('UNKNOWN_SUITE')
  const suite = all[cfg.suite]
  return {
    req,
    models,
    cfg,
    suite: { ...suite, source: read(root, 'suites/' + suite.script + '.mjs') },
    prompts: {
      write: read(root, 'templates/' + cfg.prompts.write + '.md'),
      review: read(root, 'templates/' + cfg.prompts.review + '.md'),
    },
  }
}
