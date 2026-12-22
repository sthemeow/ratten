import { privateConfig } from '../src/service/config.ts'
import test from 'node:test'

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, symlinkSync, chmodSync, rmSync, linkSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fixture } from './fixture.ts'
import { createSeat } from '../src/direct/local.ts'
import { git } from '../src/seal/index.ts'
import { readFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { setTimeout as pause } from 'node:timers/promises'
test('collect only tracked files and Git-visible additions without trusting worktree metadata', (t) => {
  const { source: repo, vault, base } = fixture(t)
  vault.init(repo)
  const source = vault.checkout('X')
  assert.equal(git(source, ['rev-parse', 'HEAD']).toString().trim(), base)
  assert.ok(
    git(vault.repo, ['worktree', 'list', '--porcelain'])
      .toString()
      .includes('worktree ' + source),
  )
  assert.equal(git(repo, ['worktree', 'list', '--porcelain']).toString().includes(source), false)
  const path = (name: string) => join(source, name)
  rmSync(path('remove'))
  writeFileSync(path('.gitignore'), 'a\n*.log\ncache/\n!keep.log\n')
  writeFileSync(path('a'), 'tracked but now ignored')
  chmodSync(path('mode'), 0o755)
  mkdirSync(path('cache'))
  writeFileSync(path('cache/build'), 'generated')
  mkdirSync(path('.venv/bin'), { recursive: true })
  symlinkSync('/usr/bin/python3', path('.venv/bin/python'))
  mkdirSync(path('node_modules/.bin'), { recursive: true })
  symlinkSync('../bin', path('node_modules/.bin/tool'))
  mkdirSync(path('src'))
  writeFileSync(path('src/skip.log'), 'skip')
  writeFileSync(path('src/keep.log'), 'keep')
  writeFileSync(path('src/.gitignore'), 'compiled\n')
  writeFileSync(path('src/compiled'), 'generated')
  writeFileSync(path('src/new 📄 file'), 'new')
  writeFileSync(path('.gitignore'), '*.log\na\ncache/\n!keep.log\n')
  const { tree } = vault.seal('X', true)
  const out = git(vault.repo, ['-c', 'core.quotePath=false', 'ls-tree', '--name-only', '-r', tree])
    .toString()
    .trim()
    .split('\n')
  assert.deepEqual(out.sort(), [
    '.gitignore',
    'a',
    'disk',
    'mode',
    'src/.gitignore',
    'src/keep.log',
    'src/new 📄 file',
    'stage',
  ])
  assert.equal(git(vault.repo, ['show', tree + ':a']).toString(), 'tracked but now ignored')
  assert.match(git(vault.repo, ['ls-tree', tree, 'mode']).toString(), /^100755 /)
  symlinkSync('a', path('link'))
  assert.throws(() => vault.seal('X', true), /UNSUPPORTED_ENTRY/)
  rmSync(path('link'))
  linkSync(path('a'), path('copy'))
  assert.throws(() => vault.seal('X', true), /UNSUPPORTED_ENTRY/)
})

test('arena config must be an owned private 0600 regular file without links', (t) => {
  const { root } = fixture(t)
  const conf = join(root, 'arena.yaml')
  writeFileSync(conf, 'version: 1', { mode: 0o600 })
  assert.deepEqual(privateConfig(conf), { version: 1 })
  chmodSync(conf, 0o640)
  assert.throws(() => privateConfig(conf), /BAD_CONFIG/)
  chmodSync(conf, 0o600)
  symlinkSync(conf, conf + '.link')
  symlinkSync(root, root + '/alias')
  assert.throws(() => privateConfig(conf + '.link'), /BAD_CONFIG/)
  assert.throws(() => privateConfig(join(root, 'alias', 'arena.yaml')), /BAD_CONFIG/)
  linkSync(conf, conf + '.hard')
  assert.throws(() => privateConfig(conf), /BAD_CONFIG/)
})

test('parallel local CLIs use the current HOME, record updated versions and write to separate worktrees', async (t) => {
  const { root, source, vault } = fixture(t)
  vault.init(source)
  const actor = { agent: 'claude', family: 'claude', model: 'alpha', effort: 'high' as const }
  const cli = join(root, 'mock-cli')
  const dirs = ['X', 'Y'].map((lane) => vault.checkout(lane))
  const slot = { name: 'author', agent: 'claude' as const, cli }
  const session = '550e8400-e29b-41d4-a716-446655440000'
  for (const [probe, version] of [
    ['echo "9.0.123 (Claude Code)"', '9.0.123'],
    ['echo unknown', 'unknown'],
    ['exit 1', 'unknown'],
  ]) {
    writeFileSync(
      cli,
      `#!/bin/sh
if [ "$1" = --version ]; then ${probe}; exit; fi
git rev-parse --is-inside-work-tree > in-tree
printf '%s' "$HOME" > home
cat > answer
echo '{"type":"system","subtype":"init","session_id":"${session}"}'
echo '{"type":"assistant","session_id":"${session}","message":{"model":"alpha"}}'
echo '{"type":"result","subtype":"success","session_id":"${session}","is_error":false,"result":"ok"}'
`,
      { mode: 0o700 },
    )
    await Promise.all(
      dirs.map(async (work, i) => {
        const seat = createSeat(slot, true, work)
        await seat.cli.check('claude', ['alpha'])
        assert.equal(seat.cli.version, version)
        await seat.cli.launch(actor)
        const r = await seat.cli.send('hello ' + i)
        assert.equal((await seat.cli.wait(r)).outcome, 'success')
        const result = await seat.close()
        assert.ok(!result.error && result.evidence?.actual === 'alpha')
      }),
    )
    for (const [i, work] of dirs.entries()) {
      assert.equal(readFileSync(join(work, 'home'), 'utf8'), userInfo().homedir)
      assert.equal(readFileSync(join(work, 'in-tree'), 'utf8').trim(), 'true')
      assert.equal(readFileSync(join(work, 'answer'), 'utf8'), 'hello ' + i)
    }
    assert.equal(existsSync(join(source, 'answer')), false)
  }
})
test('closing a local seat terminates the CLI and its subprocesses', async (t) => {
  const { root } = fixture(t)
  const cli = join(root, 'mock-cli')
  writeFileSync(
    cli,
    `#!/bin/sh
if [ "$1" = --version ]; then echo codex-cli 99.0.1; exit; fi
(sleep 0.5; touch late) &
touch ready
wait
`,
    { mode: 0o700 },
  )
  const seat = createSeat({ name: 'writer', agent: 'codex', cli }, true, root)
  try {
    await seat.cli.check('codex', ['beta'])
    await seat.cli.launch({ agent: 'codex', family: 'openai', model: 'beta', effort: 'high' })
    await seat.cli.send('hello')
    for (let i = 0; i < 100 && !existsSync(join(root, 'ready')); i++) await pause(10)
    assert.ok(existsSync(join(root, 'ready')))
  } finally {
    await seat.close()
  }
  await pause(600)
  assert.ok(!existsSync(join(root, 'late')))
})
