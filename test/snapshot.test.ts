import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, chmodSync, unlinkSync, symlinkSync, statSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { git, removeCopy } from '../src/seal/index.ts'
import { verify } from '../src/verify/index.ts'
import { fixture } from './fixture.ts'

test('anonymous Git snapshot includes all six change types and rejects stale evidence', async (t) => {
  const { source, base, vault } = fixture(t)
  vault.init(source)
  await assert.rejects(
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
      (
        await verify(vault, s, {
          script: 'fixture',
          timeoutMs: 2000,
          source:
            "import fs from 'node:fs'; if(fs.readFileSync('a','utf8')!=='committed')process.exit(1)",
        })
      ).suitePassed,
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

import { Vault, resolveBase } from '../src/seal/index.ts'
test('raw Git bytes survive EOL and filter attributes in writers, tests and reviews', (t) => {
  const { source, root } = fixture(t)
  writeFileSync(join(source, '.gitattributes'), '*.txt text eol=crlf filter=test\n')
  writeFileSync(join(source, 'hello world.txt'), 'unchanged\n')
  git(source, ['add', '.'])
  git(source, ['commit', '-qm', 'attributes'])
  const base = resolveBase(source, 'HEAD')
  const v = new Vault(join(root, 'raw'), base)
  v.init(source)
  // A filtering checkout would fail or rewrite the bytes. Raw blob reads ignore both.
  for (const key of ['clean', 'smudge']) git(v.repo, ['config', 'filter.test.' + key, 'false'])
  git(v.repo, ['config', 'filter.test.required', 'true'])
  const baseCopy = v.baseline()
  assert.equal(readFileSync(join(baseCopy.dir, 'hello world.txt'), 'utf8'), 'unchanged\n')
  removeCopy(baseCopy.dir)
  const draft = v.checkout('X')
  assert.equal(readFileSync(join(draft, 'hello world.txt'), 'utf8'), 'unchanged\n')
  assert.throws(() => v.seal('X'), /EMPTY_CHANGE/)
  writeFileSync(join(draft, 'answer.txt'), '42\n')
  const s = v.seal('X')
  assert.equal(git(v.repo, ['cat-file', 'blob', s.head + ':answer.txt']).toString(), '42\n')
  assert.equal(git(v.repo, ['diff', '--name-only', base, s.head]).toString(), 'answer.txt\n')
  for (const readonly of [false, true]) {
    const dir = v.copy(s, readonly)
    try {
      assert.equal(readFileSync(join(dir, 'answer.txt'), 'utf8'), '42\n')
      assert.equal(readFileSync(join(dir, 'hello world.txt'), 'utf8'), 'unchanged\n')
      assert.equal(v.tree(dir), s.tree)
    } finally {
      removeCopy(dir)
    }
  }
  git(source, ['apply', '--cached', '--binary', '-'], v.check(s))
  assert.equal(git(source, ['write-tree']).toString().trim(), s.tree)
})
test('identical anonymous commits acquire separate lane refs', (t) => {
  const { source, vault } = fixture(t)
  vault.init(source)
  const X = vault.checkout('X'),
    Y = vault.checkout('Y')
  for (const w of [X, Y]) writeFileSync(join(w, 'new'), 'same')
  const a = vault.seal('X')
  writeFileSync(join(vault.repo, '.git', 'refs', 'ratten', 'X.lock'), 'busy')
  const b = vault.seal('Y')
  assert.deepEqual(a, b)
  for (const lane of ['X', 'Y']) assert.equal(resolveBase(vault.repo, 'refs/ratten/' + lane), a.head)
})
