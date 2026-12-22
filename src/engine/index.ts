import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { requestSchema } from '../config/index.ts'
import { modelIssue } from '../executor/evidence.ts'
import { ConfirmedFailure, Failure, validateWait, type Executor } from '../executor/index.ts'
import { compile, canonical, type Step, type Plan } from '../plan/index.ts'
import { render, summary } from '../report/index.ts'
import { review } from '../review/index.ts'
import { Vault, removeCopy, resolveBase, type Snapshot } from '../seal/index.ts'
import { Store, type Lease, type Run, type Result } from '../store/index.ts'
import { verify } from '../verify/index.ts'

type Input = {
  repo: string
  repoKey?: string
  checks?: Plan['checks']
  config: string
  request: unknown
  protectedPaths?: string[]
}
type Start = Input & { key: string; principal: string; expected?: string; queued?: boolean }
type Claim = { lease: Lease; step: Step; run: Run }
function snapshot(run: Run, lane: string): Snapshot {
  const row = run.rows.find((r) => r.id === lane + '.seal')
  const s = row?.result
  if (row?.status !== 'ok' || !s?.head || !s.tree || !s.patch || !s.base)
    throw new Failure('snapshot_invalid')
  return { head: s.head, tree: s.tree, patch: s.patch, base: s.base }
}
function eligible(run: Run, lane: string, vault: Vault) {
  const s = snapshot(run, lane)
  const proof = run.plan.steps.filter(
    (st) => st.kind === 'baseline' || (st.lane === lane && st.kind !== 'report'),
  )
  for (const step of proof) {
    const row = run.rows.find((r) => r.id === step.id)
    const b = row?.result.binding
    if (
      !row ||
      row.status !== 'ok' ||
      row.result.code !== 'ok' ||
      !b ||
      b.run !== run.id ||
      b.plan !== run.plan_sha256 ||
      b.step !== step.id ||
      !row.epoch ||
      b.epoch !== row.epoch ||
      b.model !== (step.actor?.model ?? null)
    )
      throw new Failure('mismatch')
    if (run.plan.checks && (step.kind === 'baseline' || step.kind === 'test')) {
      const test = row.result.repositoryTest
      if (
        test?.phase !== 'test' ||
        test.exitCode === null ||
        (test.status === 'passed'
          ? test.exitCode !== 0
          : step.kind !== 'baseline' || test.status !== 'failed' || test.exitCode === 0)
      )
        throw new Failure('mismatch')
    }
    if (step.actor && run.plan.execution !== 'fake') {
      const issue = modelIssue(step.actor, row.result.evidence)
      if (issue) throw new Failure(issue)
      if (row.verifiedSession !== row.result.evidence?.session) throw new Failure('mismatch')
    }
    if (step.kind === 'baseline' || step.kind === 'write' || step.kind === 'seal') continue
    if (
      row.result.head !== s.head ||
      row.result.tree !== s.tree ||
      row.result.patch !== s.patch ||
      row.result.base !== s.base
    )
      throw new Failure('mismatch')
  }
  if (run.plan.protectedPaths && vault.protectedChange(s, run.plan.protectedPaths))
    throw new Failure('protected_path')
  try {
    return vault.check(s)
  } catch {
    throw new Failure('snapshot_invalid')
  }
}

export function preview(input: Input, execution = 'fake') {
  const request = requestSchema.parse(input.request)
  const repo = resolve(input.repo)
  return compile(
    input.config,
    request,
    repo,
    resolveBase(repo, request.base),
    input.protectedPaths,
    execution,
    input.repoKey,
    input.checks,
  )
}

// Callers supply a principal from a trusted adapter. No chat/network code here.
export class Engine {
  private root: string
  private executor: Executor
  private controllers = new Map<string, Set<AbortController>>()
  store: Store
  private workRoot?: string
  constructor(root: string, executor: Executor, workRoot?: string) {
    this.workRoot = workRoot
    this.root = resolve(root)
    mkdirSync(this.root, { recursive: true, mode: 0o700 })
    this.store = new Store(join(this.root, 'ratten.db'))
    this.executor = executor
  }
  close() {
    this.store.close()
  }
  private vault(run: Run) {
    return new Vault(
      join(this.root, run.id),
      run.plan.base,
      this.workRoot && join(this.workRoot, run.id),
    )
  }
  start(input: Start) {
    const request = requestSchema.parse(input.request)
    const binding = {
      request,
      ...(this.executor.profile ? { execution: this.executor.profile } : {}),
      repo: resolve(input.repo),
      ...(input.repoKey ? { repoKey: input.repoKey } : {}),
      ...(input.checks ? { checks: input.checks } : {}),
      config: resolve(input.config),
      expected: input.expected ?? null,
      protectedPaths: input.protectedPaths ?? [],
    }
    return this.store.start(
      input.principal,
      input.key,
      binding,
      () => {
        const built = this.preview(input)
        if (input.expected !== undefined && built.plan_sha256 !== input.expected)
          throw Error('PLAN_CHANGED')
        return built
      },
      input.queued,
    )
  }
  private checked(id: string) {
    const run = this.store.get(id)
    for (const { lane } of run.plan.matrix) {
      const report = run.rows.find((r) => r.id === lane + '.report')!
      if (report.status !== 'ok') continue
      try {
        eligible(run, lane, this.vault(run))
      } catch (error) {
        report.status = 'failed'
        report.result = { code: error instanceof Failure ? error.message : 'snapshot_invalid' }
      }
    }
    return run
  }
  status(id: string) {
    return summary(this.checked(id))
  }
  report(id: string) {
    return render(this.checked(id))
  }
  // Only the human view exposes changes and review findings.
  inspect(id: string, candidate: number, page: number) {
    const run = this.store.get(id)
    const lane = run.plan.matrix[candidate - 1]?.lane
    if (!lane || run.status === 'running') throw Error('BAD_REQUEST')
    const test = run.rows.find((r) => r.id === lane + '.test')!
    const reviews = run.rows
      .filter((r) => r.id.startsWith(lane + '.review.'))
      .map((r) => ({
        status: r.status,
        reason: r.result.code,
        findings: r.result.findings ?? [],
      }))
    let changes = null
    const seal = run.rows.find((r) => r.id === lane + '.seal')!
    if (seal.status === 'ok' || seal.result.code === 'protected_path') {
      const { head, tree, base, patch } = seal.result
      if (head && tree && base && patch) {
        try {
          changes = this.vault(run).inspect({ head, tree, base, patch }, page)
        } catch {
          /* Unverified bytes are never displayed. */
        }
      }
    }
    return {
      candidate,
      changes,
      reviews,
      test: {
        suite: run.plan.workflow.suite,
        status: test.status,
        reason: test.result.code,
        ...(test.result.suitePassed !== undefined ? { suitePassed: test.result.suitePassed } : {}),
      },
    }
  }
  cancel(id: string) {
    this.store.cancel(id)
    for (const controller of this.controllers.get(id) ?? []) controller.abort()
    return this.status(id)
  }
  preview(input: Input) {
    const built = preview(input, this.executor.profile)
    if (
      this.executor.accepts &&
      built.plan.steps.some((s) => s.actor && !this.executor.accepts!(s.actor))
    )
      throw Error('MODEL_UNAVAILABLE')
    return built
  }
  export(id: string, candidate: number, path: string) {
    writeFileSync(path, this.patch(id, candidate), { flag: 'wx', mode: 0o600 })
  }
  patch(id: string, candidate: number) {
    const run = this.store.get(id)
    if (run.plan.execution !== (this.executor.profile ?? 'fake')) throw Error('UNVERIFIED')
    const lane = run.plan.matrix[candidate - 1]?.lane
    if (
      run.status !== 'complete' ||
      !lane ||
      !run.rows.some((r) => r.id === lane + '.report' && r.status === 'ok')
    )
      throw Error('NOT_ELIGIBLE')
    return eligible(run, lane, this.vault(run))
  }
  // One bounded batch. A restarting caller reads the stored graph, never recompiles.
  async tick(id: string, sessionCap = Infinity) {
    const work: Claim[] = []
    const run = this.store.get(id)
    if (run.status !== 'running') return 0
    if (run.plan.execution !== (this.executor.profile ?? 'fake')) throw Error('EXECUTION_CHANGED')
    const vault = this.vault(run)
    let free = sessionCap - run.stopPending
    for (let i = 0; i < run.plan.workflow.limits.parallel; i++) {
      const job = this.store.claim(id, free > 0)
      if (!job) break
      if (job.step.actor) free--
      work.push(job)
    }
    await Promise.all(work.map((job) => this.execute(job, vault)))
    return work.length
  }
  async run(id: string) {
    while (await this.tick(id)) {
      /* drain ready nodes */
    }
    return this.status(id)
  }
  private async execute(job: Claim, vault: Vault) {
    const { lease, run, step } = job
    const c = new AbortController()
    const group = this.controllers.get(run.id) ?? new Set<AbortController>()
    this.controllers.set(run.id, group)
    group.add(c)
    // Leave time to reap children, remove dependencies and record a timeout before the lease expires.
    const cleanupMs =
      run.plan.checks && (step.kind === 'test' || step.kind === 'baseline')
        ? Math.min(1000, run.plan.workflow.limits.stepMs / 20)
        : 0
    const monitor = setInterval(() => {
      if (Date.now() >= lease.until - cleanupMs) c.abort(cleanupMs ? 'timeout' : undefined)
      else if (this.store.get(run.id).status !== 'running') c.abort()
    }, 50)
    let result: Result = { code: 'ok' }
    try {
      switch (step.kind) {
        case 'baseline': {
          try {
            vault.init(run.plan.repo)
            const { suitePassed, repositoryTest } = await verify(
              vault,
              null,
              run.plan.suite,
              run.plan.checks,
              c.signal,
            )
            if (repositoryTest) result.repositoryTest = repositoryTest
            if (suitePassed !== (run.plan.suite.baseline === 'pass')) throw Error('UNEXPECTED_BASELINE')
            // A failing test may be the bug to fix. A broken setup or runner cannot establish a baseline.
            if (
              repositoryTest &&
              (repositoryTest.phase === 'setup' || repositoryTest.status === 'error')
            )
              throw Error('INVALID_BASELINE')
          } catch {
            throw new Failure('baseline_failed')
          }
          break
        }
        case 'write':
          await this.session(job, vault.checkout(step.lane), c.signal, result)
          break
        case 'seal': {
          const s = vault.seal(step.lane, !!run.plan.checks)
          if (vault.protectedChange(s, run.plan.protectedPaths ?? [])) {
            this.store.finish(lease, 'failed', { code: 'protected_path', ...s })
            return
          }
          result = { code: 'ok', ...s }
          break
        }
        case 'test': {
          const s = snapshot(run, step.lane)
          const { suitePassed, repositoryTest } = await verify(
            vault,
            s,
            run.plan.suite,
            run.plan.checks,
            c.signal,
          )
          if (repositoryTest) result = { ...result, suitePassed, repositoryTest }
          if (!suitePassed) throw new Failure('verification_failed')
          if (repositoryTest && repositoryTest.status !== 'passed') {
            if (repositoryTest.status === 'error') throw new Failure('repository_test_error')
            if (repositoryTest.phase === 'setup') throw new Failure('setup_failed')
            const baseline = run.rows.find((r) => r.id === 'baseline')!.result.repositoryTest
            throw new Failure(
              baseline?.status === 'failed' ? 'baseline_also_failed' : 'repository_test_failed',
            )
          }
          result = { ...result, ...s }
          break
        }
        case 'review': {
          const s = snapshot(run, step.lane)
          const dir = vault.copy(s, true, true)
          try {
            const issues = await this.session(job, dir, c.signal, result)
            chmodSync(dir, 0o700)
            removeCopy(join(dir, '.ratten'))
            if (vault.tree(dir) !== s.tree) throw new Failure('mismatch')
            result = { ...result, ...s, issues }
          } finally {
            removeCopy(dir)
          }
          break
        }
        case 'report':
          if (
            run.rows.some(
              (r) => r.id.startsWith(step.lane + '.') && r.id !== step.id && r.status !== 'ok',
            )
          )
            throw new Failure('prerequisite')
          eligible(run, step.lane, vault)
          break
      }
      if (step.actor && run.plan.execution !== 'fake') {
        const issue = modelIssue(step.actor, result.evidence)
        if (issue) throw new Failure(issue)
      }
      this.store.finish(lease, 'ok', result)
    } catch (e) {
      const f =
        e instanceof Failure
          ? e
          : new Failure(
              e instanceof Error && e.message === 'EMPTY_CHANGE'
                ? 'no_change'
                : step.kind === 'seal'
                  ? 'seal_failed'
                  : step.kind === 'test'
                    ? 'verification_failed'
                    : 'internal',
            )
      this.store.finish(lease, f.unknown ? 'unknown' : 'failed', { ...result, code: f.message })
    } finally {
      clearInterval(monitor)
      group.delete(c)
      if (!group.size) this.controllers.delete(run.id)
    }
  }
  private async session({ lease, step, run }: Claim, cwd: string, signal: AbortSignal, result: Result) {
    const actor = step.actor!
    const role = step.kind === 'write' ? 'write' : 'review'
    const exec = this.executor
    const record = (op: string, payload: unknown) => this.store.record(lease, op, payload)
    const grant = {
      run: run.id,
      step: step.id,
      epoch: lease.epoch,
      plan: run.plan,
      hash: run.plan_sha256,
    }
    record('launch.intent', { role, model: actor.model, family: actor.family })
    const handle = await exec.launch({ actor, role, cwd, signal, grant }).catch((e) => {
      if (e instanceof ConfirmedFailure) {
        this.store.confirmStop(lease, null)
        throw e
      }
      throw new Failure('executor_error', true)
    })
    try {
      if (handle.kind !== 'structured' || !handle.session) throw new Failure('not_structured')
      if (handle.model !== actor.model || handle.family !== actor.family)
        throw new Failure('model_mismatch')
      record('launch', handle)
      if (handle.cliVersion) result.cliVersion = handle.cliVersion
      const plan = run.plan
      const prompt = canonical({
        instructions: plan.prompts[role],
        task: plan.request.task,
        patch: role === 'review' ? '.ratten/review.patch' : null,
      })
      for (let turn = 0; turn <= plan.workflow.formatRetries; turn++) {
        signal.throwIfAborted()
        record('send.intent', { turn })
        const r = await exec
          .send(handle, turn === 0 ? prompt : 'Reformat your previous review as JSON only.', signal)
          .catch(() => {
            throw new Failure('receipt_lost', true)
          })
        if (r.session !== handle.session || !r.request) throw new Failure('unbound', true)
        record('send', r)
        while (true) {
          signal.throwIfAborted()
          const w = await exec.wait(r, signal)
          if (
            w.status === 'done' &&
            w.turn === 'own' &&
            w.session === r.session &&
            w.request === r.request
          ) {
            if (w.exit) {
              record('cli.exit', { turn, ...w.exit })
              if (w.exit.code !== 0 || w.outcome === 'failure')
                console.error(JSON.stringify({ run: run.id, step: step.id, turn, ...w.exit }))
            }
            if (w.usage) {
              record('usage', { turn, ...w.usage })
              ;(result.usage ??= []).push(w.usage)
            }
          }
          if (validateWait(r, w)) {
            record('wait', w)
            break
          }
          await delay(10, undefined, { signal })
        }
        const answer = await exec.read(r, signal)
        if (answer.session !== r.session || answer.request !== r.request)
          throw new Failure('unbound', true)
        if (answer.entries !== undefined)
          record('transcript', { turn, entries: answer.entries, truncated: answer.truncated === true })
        if (!answer.complete) {
          if (answer.entries !== undefined) throw new Failure('final_missing')
          throw new Failure('unbound', true)
        }
        if (role === 'write') return 0
        const parsed = review(answer.text, plan.workflow.blockOn)
        if (!parsed) continue
        result.issues = parsed.issues
        result.findings = parsed.findings
        record('verdict', parsed)
        if (!parsed.passed) throw new Failure('blocked')
        return parsed.issues
      }
      throw new Failure('review_invalid')
    } catch (e) {
      if (e instanceof Failure) throw e
      throw new Failure('executor_error', true)
    } finally {
      let timer: NodeJS.Timeout | undefined
      let evidence
      try {
        evidence = await Promise.race([
          exec.stop(handle),
          new Promise<never>((_, reject) => {
            timer = setTimeout(reject, exec.stopMs ?? 15000)
          }),
        ])
      } catch (e) {
        if (e instanceof ConfirmedFailure) {
          this.store.confirmStop(lease, handle.session)
          throw e
        }
        throw new Failure('stop_unknown', true)
      } finally {
        clearTimeout(timer)
      }
      this.store.confirmStop(lease, handle.session)
      if (evidence && evidence.session === handle.session && run.plan.execution !== 'fake') {
        result.evidence = evidence
        record('model.evidence', evidence)
      }
    }
  }
}
