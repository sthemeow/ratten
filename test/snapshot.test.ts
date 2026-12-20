import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, chmodSync, unlinkSync, symlinkSync, statSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { git, removeCopy } from '../src/seal/index.ts'
import { verify } from '../src/verify/index.ts'
import { fixture } from './fixture.ts'

test('anonymous Git snapshot includes all six change types and rejects stale evidence', (t) => {
  const { source, base, vault } = fixture(t)
  vault.init(source)
  assert.throws(
    () =>
      verify(vault, null, { script: 'invalid', timeoutMs: 2000, source: "throw Error('broken suite')" }),
    /SUITE_ERROR/,
  )
  const w = vault.checkout('X')
  const file = (name: string) => join(w, name)
  assert.throws(() => vault.seal('X'), /EMPTY_CHANGE/)
  writeFileSync(file('a'), 'committed')
  git(w, ['commit', '-qam', 'secret author metadata'])
  writeFileSync(file('stage'), 'staged')
  git(w, ['add', 'stage'])
  writeFileSync(file('disk'), 'disk')
  unlinkSync(file('remove'))
  chmodSync(file('mode'), 0o755)
  writeFileSync(file('new.bin'), Buffer.from([0, 254, 255]))
  const before = git(w, ['status', '--porcelain'])
  const s = vault.seal('X')
  assert.deepEqual(git(w, ['status', '--porcelain']), before)
  assert.equal(
    git(vault.repo, ['show', '-s', '--format=%P %s', s.head]).toString().trim(),
    base + ' Anonymous candidate',
  )
  const patch = vault.check(s)
  assert.equal(
    git(vault.repo, ['diff', '--name-only', base, s.head]).toString().trim().split('\n').length,
    6,
  )
  git(source, ['apply', '--index', '--binary', '-'], patch)
  assert.equal(git(source, ['write-tree']).toString().trim(), s.tree)
  const review = vault.copy(s, true)
  try {
    assert.equal(statSync(join(review, 'a')).mode & 0o222, 0)
    assert.deepEqual(readFileSync(join(review, 'new.bin')), Buffer.from([0, 254, 255]))
    assert.ok(statSync(join(review, 'mode')).mode & 0o111)
    assert.ok(
      verify(vault, s, {
        script: 'fixture',
        timeoutMs: 2000,
        source: "import fs from 'node:fs'; if(fs.readFileSync('a','utf8')!=='committed')process.exit(1)",
      }),
    )
  } finally {
    removeCopy(review)
  }
  writeFileSync(file('disk'), 'after test')
  const newer = vault.seal('X')
  assert.notEqual(newer.tree, s.tree)
  assert.throws(() => vault.check({ ...s, tree: newer.tree }), /MISMATCH/)
  assert.deepEqual(vault.check(s), patch)
  writeFileSync(join(vault.root, s.patch + '.patch'), 'bad')
  assert.throws(() => vault.check(s), /CHANGED/)
  symlinkSync('a', file('link'))
  assert.throws(() => vault.seal('X'), /UNSUPPORTED_ENTRY/)
})
