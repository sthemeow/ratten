import { createHash } from 'node:crypto'
import { load, stage, type Model, type Stage } from '../config/index.ts'

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value !== null && typeof value === 'object') {
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => JSON.stringify(k) + ':' + canonical(v))
        .join(',') +
      '}'
    )
  }
  if (value === undefined || (typeof value === 'number' && !Number.isFinite(value)))
    throw Error('NOT_JSON')
  return JSON.stringify(value)
}
export function sha(bytes: string | Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}
export function freeze<T>(x: T): T {
  if (x && typeof x === 'object') {
    for (const v of Object.values(x)) freeze(v)
    Object.freeze(x)
  }
  return x
}
function validateGraph(steps: Record<Stage, Stage[]>) {
  const visiting = new Set<Stage>(),
    seen = new Set<Stage>()
  function visit(s: Stage) {
    if (visiting.has(s)) throw Error('CYCLE')
    if (seen.has(s)) return
    visiting.add(s)
    if (new Set(steps[s]).size !== steps[s].length) throw Error('DUPLICATE_EDGE')
    steps[s].forEach(visit)
    visiting.delete(s)
    seen.add(s)
  }
  stage.options.forEach(visit)
  // Test and review may run side by side. Report always waits for both.
  if (
    steps.write.length ||
    !steps.seal.includes('write') ||
    !steps.test.includes('seal') ||
    (!steps.review.includes('seal') && !steps.review.includes('test')) ||
    !steps.report.includes('test') ||
    !steps.report.includes('review') ||
    steps.test.includes('review')
  )
    throw Error('UNSAFE_GRAPH')
}
export type Step = {
  id: string
  kind: Stage | 'baseline'
  lane: string
  needs: string[]
  actor: Model | null
}
const protectedDefaults = [
  '.github',
  '.gitlab-ci.yml',
  '.circleci',
  '.buildkite',
  '.gitlab',
  '.ratten',
  'ci',
  'test',
  'tests',
  '__tests__',
  'spec',
  'acceptance',
  'suites',
  'scripts/verify',
  'scripts/acceptance',
  'Jenkinsfile',
  'azure-pipelines.yml',
  'CODEOWNERS',
  'package.json',
  'Makefile',
  'Dockerfile',
]
export function compile(
  root: string,
  raw: unknown,
  repo: string,
  base: string,
  protectedPaths: string[] = [],
  execution = 'fake',
  repoKey?: string,
  checks?: import('../service/config.ts').RepositoryChecks,
) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(base)) throw Error('INVALID_BASE')
  const { cfg, models, req, prompts, suite } = load(root, raw)
  validateGraph(cfg.steps)
  if (suite.timeoutMs > cfg.limits.stepMs || cfg.limits.stepMs > cfg.limits.runMs)
    throw Error('INVALID_TIMEOUT')
  const resolve = (key: string) => {
    const visited = new Set<string>()
    while (Object.hasOwn(models.aliases, key)) {
      if (visited.has(key) || Object.hasOwn(models.models, key)) throw Error('INVALID_ALIAS')
      visited.add(key)
      key = models.aliases[key]
    }
    if (!Object.hasOwn(models.models, key)) throw Error('UNKNOWN_MODEL')
    return models.models[key]
  }
  Object.keys(models.aliases).forEach(resolve)
  const families = new Map<string, string>()
  for (const m of Object.values(models.models)) {
    const id = m.model.toLowerCase()
    if (families.has(id) && families.get(id) !== m.family) throw Error('AMBIGUOUS_MODEL')
    families.set(id, m.family)
  }
  const steps: Step[] = [{ id: 'baseline', kind: 'baseline', lane: '', actor: null, needs: [] }]
  const ids = new Set<string>()
  let jobs = 0
  const matrix = cfg.lanes.map((l) => {
    if (ids.has(l.id)) throw Error('DUPLICATE_LANE')
    ids.add(l.id)
    const author = resolve(l.author),
      reviewers = l.reviewers.map(resolve)
    if (
      reviewers.some(
        (r) => r.family === author.family || r.model.toLowerCase() === author.model.toLowerCase(),
      )
    )
      throw Error('SELF_REVIEW')
    if (new Set(reviewers.map((r) => r.model.toLowerCase())).size !== reviewers.length)
      throw Error('DUPLICATE_REVIEWER')
    jobs += 1 + reviewers.length * (1 + cfg.formatRetries)
    const keys = (s: Stage) =>
      s === 'review' ? reviewers.map((_, i) => l.id + '.review.' + i) : [l.id + '.' + s]
    for (const kind of stage.options) {
      keys(kind).forEach((id, i) =>
        steps.push({
          id,
          kind,
          lane: l.id,
          needs: kind === 'write' ? ['baseline'] : cfg.steps[kind].flatMap(keys),
          actor: kind === 'write' ? author : kind === 'review' ? reviewers[i] : null,
        }),
      )
    }
    return { lane: l.id, author, reviewers }
  })
  if (jobs > cfg.limits.jobs) throw Error('OVER_BUDGET')
  const plan = freeze({
    schema: 1,
    engine: 'ratten-r1',
    protectedPaths: [...new Set([...protectedDefaults, ...protectedPaths])].sort(),
    execution,
    repo,
    ...(repoKey ? { repoKey } : {}),
    ...(checks ? { checks } : {}),
    base,
    request: req,
    workflow: cfg,
    prompts,
    suite,
    matrix,
    steps,
    jobs,
  })
  return { plan, plan_sha256: sha(canonical(plan)) }
}
export type Plan = ReturnType<typeof compile>['plan']
