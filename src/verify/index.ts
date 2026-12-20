import { spawnSync } from 'node:child_process'
import { Vault, removeCopy, type Snapshot } from '../seal/index.ts'
import type { Plan } from '../plan/index.ts'

// The suite is a frozen, trusted single-file Node module. No shell, inherited
// credentials or candidate-side package scripts. This is not an OS sandbox.
export function verify(vault: Vault, s: Snapshot, suite: Plan['suite']) {
  const dir = vault.copy(s)
  try {
    const result = spawnSync(
      process.execPath,
      ['--permission', '--allow-fs-read=' + dir, '--input-type=module', '-'],
      {
        cwd: dir,
        env: {},
        input: suite.source,
        timeout: suite.timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024,
      },
    )
    if (vault.tree(dir) !== s.tree) throw Error('TREE_MISMATCH')
    if (result.error) throw Error('SUITE_ERROR')
    return result.status === 0
  } finally {
    removeCopy(dir)
  }
}
