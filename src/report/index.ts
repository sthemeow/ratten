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
  'version_mismatch',
  'preflight_failed',
  'launch_failed',
  'final_missing',
  'not_structured',
  'model_mismatch',
  'working',
  'snapshot_invalid',
])
export function summary(run: Run) {
  const pilot = run.plan.execution !== 'fake'
  const candidates = run.plan.matrix.map((m, i) => {
    const rows = run.rows.filter((r) => r.id === 'baseline' || r.id.startsWith(m.lane + '.'))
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
      status:
        reason === 'protected_path'
          ? 'manual_review'
          : pilot && status === 'eligible'
            ? 'model_unverified'
            : status,
      reason: safe.has(reason) ? reason : 'internal',
      tests: rows.filter((r) => r.id.endsWith('.test') && r.status === 'ok').length,
      reviews: rows.filter((r) => r.id.includes('.review.') && r.status === 'ok').length,
    }
  })
  return {
    run_id: run.id,
    status: run.status !== 'running' && run.stopPending > 0 ? 'stop_pending' : run.status,
    outcome: run.status === 'running' ? null : run.status,
    unconfirmed_stops: run.stopPending,
    mode: pilot ? 'orca' : 'offline_simulation',
    eligible: candidates.filter((c) => c.status === 'eligible').length,
    candidates,
  }
}
// No prompt, display name, free text, provider or repository strings in a chat body.
export function render(run: Run) {
  const r = summary(run)
  if (!/^[0-9a-f-]{36}$/.test(r.run_id)) throw Error('INVALID_ID')
  return [
    ...(run.truncated ? ['Transcript truncated (对话记录已截断).'] : []),
    ...(r.mode === 'orca'
      ? [
          'Cross-model requested, unverified. No live GUI. No automatic selection.',
          ...run.plan.steps
            .filter((s) => s.actor)
            .map((s, i) => {
              const row = run.rows.find((x) => x.id === s.id)!
              return (
                'Role ' +
                (i + 1) +
                ' ' +
                s.kind +
                ' candidate=' +
                (run.plan.matrix.findIndex((m) => m.lane === s.lane) + 1) +
                ' ' +
                (row.epoch ? 'model_level=1 family_level=1 actual=unknown' : 'actual=unknown')
              )
            }),
        ]
      : []),
    (r.mode === 'orca' ? 'Orcaft pilot ' : 'Racer R0 (simulated) ') +
      r.run_id +
      ' ' +
      r.status +
      ' outcome=' +
      (r.outcome ?? 'pending') +
      ' unconfirmed_stops=' +
      r.unconfirmed_stops +
      ' eligible=' +
      r.eligible,
    ...r.candidates.map(
      (c) =>
        'Candidate ' +
        c.candidate +
        ' ' +
        c.status +
        ' ' +
        c.reason +
        ' tests=' +
        c.tests +
        ' reviews=' +
        c.reviews,
    ),
  ].join('\n')
}
