import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { git, resolveBase, Vault } from '../src/seal/index.ts'
import type { TestContext } from 'node:test'
export function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'ratten-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  mkdirSync(source)
  git(source, ['init', '-q', '-b', 'main'])
  for (const name of ['a', 'mode', 'remove', 'stage', 'disk'])
    writeFileSync(join(source, name), 'original\n')
  git(source, ['add', '.'])
  git(source, ['commit', '-qm', 'start'])
  const base = resolveBase(source, 'HEAD')
  const vault = new Vault(join(root, 'sandbox'), base)
  return { root, source, base, vault }
}
