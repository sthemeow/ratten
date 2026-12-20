import { spawnSync } from 'node:child_process'
import { Vault, removeCopy, type Snapshot } from '../seal/index.ts'
import type { Plan } from '../plan/index.ts'

// The suite is a frozen, trusted single-file Node module. No shell, inherited
// credentials or candidate-side package scripts. This is not an OS sandbox.
export function verify(
  vault: Vault,
  s: Snapshot | null,
  suite: Pick<Plan['suite'], 'script' | 'timeoutMs' | 'source'>,
) {
  const { dir, tree } = s ? { dir: vault.copy(s), tree: s.tree } : vault.baseline()
  try {
    const result = spawnSync(
      process.execPath,
      ['--permission', '--allow-fs-read=' + dir, '--input-type=module', '-'],
      {
        cwd: dir,
        env: {},
        // Reserve exit 1 for a negative test. Syntax/runtime errors must not
        // accidentally satisfy an expected-red baseline.
        input:
          "try { await import('data:text/javascript;base64," +
          Buffer.from(suite.source).toString('base64') +
          "') } catch { process.exit(2) }",
        timeout: suite.timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024,
      },
    )
    if (vault.tree(dir) !== tree) throw Error('TREE_MISMATCH')
    if (result.error || (result.status !== 0 && result.status !== 1)) throw Error('SUITE_ERROR')
    return result.status === 0
  } finally {
    removeCopy(dir)
  }
}
