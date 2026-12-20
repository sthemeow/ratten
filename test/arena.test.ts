import { privateConfig } from '../src/service/config.ts'
import test from 'node:test'

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, symlinkSync, chmodSync, rmSync, linkSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { fixture } from './fixture.ts'
import { collectFiles, pack } from '../src/orca/files.ts'
import { supervise } from '../src/orca/sandbox.ts'

test('both seats report distinct loopback ports and drain 4 MiB each after readiness', () => {
  const output = execFileSync('/usr/bin/python3', ['-I', '-S', '-B', 'test/ports.py'], {
    timeout: 10000,
  })
  assert.equal(output.length, 0)
})

test('collect only tracked files and Git-visible additions without trusting worktree metadata', (t) => {
  const { source } = fixture(t)
  const tracked = pack(source, true).map((r) => r.path)
  const path = (name: string) => join(source, name)
  rmSync(path('remove'))
  writeFileSync(path('.gitignore'), 'a\n*.log\ncache/\n!keep.log\n')
  writeFileSync(path('a'), 'tracked but now ignored')
  chmodSync(path('mode'), 0o755)
  mkdirSync(path('cache'))
  writeFileSync(path('cache/build'), 'generated')
  mkdirSync(path('node_modules/.bin'), { recursive: true })
  symlinkSync('../bin', path('node_modules/.bin/tool'))
  mkdirSync(path('src'))
  writeFileSync(path('src/skip.log'), 'skip')
  writeFileSync(path('src/keep.log'), 'keep')
  writeFileSync(path('src/.gitignore'), 'compiled\n')
  writeFileSync(path('src/compiled'), 'generated')
  writeFileSync(path('src/新增 file'), 'new')
  writeFileSync(path('.git/info/exclude'), '*.log\nsrc/*\n')
  const out = collectFiles(source, tracked)
  assert.deepEqual(out.map((f) => f.path).sort(), [
    '.gitignore',
    'a',
    'disk',
    'mode',
    'src/.gitignore',
    'src/keep.log',
    'src/新增 file',
    'stage',
  ])
  assert.equal(
    Buffer.from(out.find((f) => f.path === 'a')!.data, 'base64').toString(),
    'tracked but now ignored',
  )
  assert.equal(out.find((f) => f.path === 'mode')!.executable, true)
  symlinkSync('a', path('link'))
  assert.throws(() => collectFiles(source, tracked), /BAD_FILE/)
  rmSync(path('link'))
  linkSync(path('a'), path('copy'))
  assert.throws(() => collectFiles(source, tracked), /BAD_FILE/)
})

test('supervisor confirms nonzero worker exits and reports collection errors only after exit', async (t) => {
  const { root } = fixture(t)
  for (const [code, error] of [
    [0, 'BAD_FILE'],
    [21, 'LOGIN_REQUIRED'],
    [20, 'VERSION_MISMATCH'],
    [1, 'WORKER_FAILED'],
  ] as const) {
    const work = join(root, String(code))
    mkdirSync(work)
    symlinkSync('missing', join(work, 'link'))
    const child = spawn('/usr/bin/python3', ['-I', '-S', '-c', 'import sys;sys.exit(' + code + ')'], {
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const seat = supervise(child, work, [])
    if (code === 21) await assert.rejects(seat.cli.check('claude', ['alpha']), /LOGIN_REQUIRED/)
    assert.deepEqual(await seat.close(true), { error })
    assert.equal(existsSync(work), false)
  }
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
