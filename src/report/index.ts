import { cliVersion, usage } from '../executor/usage.ts'
import { evidence, modelIssue } from '../executor/evidence.ts'
import type { TestResult } from '../verify/command.ts'
import type { Run } from '../store/index.ts'
const safe = new Set([
  'ok',
  'model_failure',
  'cancelled',
  'unknown',
  'timeout',
  'lease_expired',
  'unbound',
  'unproven',
  'receipt_lost',
  'no_change',
  'seal_failed',
  'verification_failed',
  'review_invalid',
  'blocked',
  'protected_path',
  'baseline_failed',
  'baseline_also_failed',
  'repository_test_failed',
  'repository_test_error',
  'setup_failed',
  'mismatch',
  'internal',
  'expired',
  'prerequisite',
  'executor_error',
  'stop_unknown',
  'bad_file',
  'bad_path',
  'size',
  'delivery_invalid',
  'worker_failed',
  'no_quota',
  'login_required',
  'preflight_failed',
  'bad_grant',
  'prompt_limit',
  'launch_failed',
  'final_missing',
  'not_structured',
  'model_mismatch',
  'model_switched',
  'model_missing',
  'working',
  'snapshot_invalid',
])
export function summary(run: Run) {
  const baseline = run.rows.find((r) => r.id === 'baseline')?.result.repositoryTest
  const pilot = run.plan.execution !== 'fake'
  const candidates = run.plan.matrix.map((m, i) => {
    const rows = run.rows.filter((r) => r.id === 'baseline' || r.id.startsWith(m.lane + '.'))
    const repositoryTest = rows.find((r) => r.id === m.lane + '.test')?.result.repositoryTest
    const done = rows.find((r) => r.id === m.lane + '.report')!
    const failed = rows.find(
      (r) => r.status === 'failed' || r.status === 'unknown' || r.status === 'cancelled',
    )
    const cancelled = run.status === 'cancelled' || run.status === 'expired'
    const status =
      cancelled && !failed
        ? 'cancelled'
        : done.status === 'ok'
          ? 'eligible'
          : (failed?.status ?? 'working')
    const reason =
      failed?.result.code ?? (cancelled ? run.status : status === 'eligible' ? 'ok' : 'working')
    return {
      candidate: i + 1,
      ...(repositoryTest ? { repositoryTest } : {}),
      status:
        reason === 'baseline_failed' && run.plan.checks
          ? 'skipped'
          : reason === 'protected_path' || reason === 'baseline_also_failed'
            ? 'manual_review'
            : status,
      reason: safe.has(reason) ? reason : 'internal',
      issues: rows
        .filter((r) => r.id.includes('.review.'))
        .reduce((sum, r) => sum + (r.result.issues ?? 0), 0),
      tests: rows.filter((r) => r.id.endsWith('.test') && r.status === 'ok').length,
      reviews: rows.filter((r) => r.id.includes('.review.') && r.status === 'ok').length,
    }
  })
  const automatic =
    run.plan.workflow.selection === 'auto' && run.status === 'complete'
      ? candidates
          .filter((c) => c.status === 'eligible')
          .sort((a, b) => a.issues - b.issues || a.candidate - b.candidate)[0]?.candidate
      : undefined
  return {
    ...(baseline ? { baseline } : {}),
    automatic,
    run_id: run.id,
    status: run.status !== 'running' && run.stopPending > 0 ? 'stop_pending' : run.status,
    outcome: run.status === 'running' ? null : run.status,
    unconfirmed_stops: run.stopPending,
    mode: pilot ? 'direct' : 'offline_simulation',
    eligible: candidates.filter((c) => c.status === 'eligible').length,
    candidates,
  }
}
// Keep untrusted command output quoted on a single line, separate from the verdict.
function diagnostic(label: string, test: TestResult) {
  const detail = test.reason ?? 'exit=' + test.exitCode
  return (
    label +
    ' repository ' +
    test.phase +
    ' ' +
    test.status +
    ' ' +
    detail +
    ' output' +
    (test.truncated ? ' (truncated)' : '') +
    '=' +
    JSON.stringify(test.tail)
  )
}
export function render(run: Run) {
  const r = summary(run)
  if (!/^[0-9a-f-]{36}$/.test(r.run_id)) throw Error('INVALID_ID')
  return [
    ...(run.truncated ? ['Transcript truncated.'] : []),
    ...(r.mode === 'direct'
      ? [
          'CLI session records. Remaining quota unknown.',
          ...run.plan.steps
            .filter((s) => s.actor)
            .map((s, i) => {
              const row = run.rows.find((x) => x.id === s.id)!
              const parsed = evidence.safeParse(row.result.evidence)
              const e = parsed.success ? parsed.data : undefined
              return (
                'Role ' +
                (i + 1) +
                ' ' +
                s.kind +
                ' candidate=' +
                (run.plan.matrix.findIndex((m) => m.lane === s.lane) + 1) +
                ' ' +
                'cli=' +
                s.actor!.agent +
                ' version=' +
                cliVersion.parse(row.result.cliVersion) +
                ' requested=' +
                s.actor!.model +
                ' actual=' +
                (e?.actual ?? 'unknown') +
                ' source=' +
                (e?.source ?? 'none') +
                ' observations=' +
                (e?.observations ?? 0) +
                ' result=' +
                (modelIssue(s.actor!, e) ?? 'matched') +
                ' ' +
                (row.result.usage
                  ?.map((u, n) => {
                    const x = usage.safeParse(u).data
                    if (!x) return 'usage=unknown'
                    return (
                      'call=' +
                      (n + 1) +
                      ' ' +
                      Object.entries(x)
                        .map(([key, v]) => key + '=' + (v ?? 'unknown'))
                        .join(' ')
                    )
                  })
                  .join(' | ') ?? 'usage=unknown usd=unknown')
              )
            }),
        ]
      : []),
    (r.mode === 'direct' ? 'Ratten pilot ' : 'Ratten (simulated) ') +
      r.run_id +
      ' ' +
      r.status +
      ' outcome=' +
      (r.outcome ?? 'pending') +
      ' unconfirmed_stops=' +
      r.unconfirmed_stops +
      ' eligible=' +
      r.eligible,
    ...(r.automatic ? ['Automatic candidate=' + r.automatic] : []),
    ...(r.baseline ? [diagnostic('Baseline', r.baseline)] : []),
    ...r.candidates.flatMap((c) => [
      'Candidate ' +
        c.candidate +
        ' ' +
        c.status +
        ' ' +
        c.reason +
        ' tests=' +
        c.tests +
        ' reviews=' +
        c.reviews +
        ' issues=' +
        c.issues,
      ...(c.repositoryTest ? [diagnostic('Candidate ' + c.candidate, c.repositoryTest)] : []),
    ]),
  ].join('\n')
}
