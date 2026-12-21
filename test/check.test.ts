import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile, canonical, sha } from '../src/plan/index.ts'
import { yaml } from '../src/config/index.ts'

const req = {
  workflow: 'race',
  base: 'HEAD',
  task: { title: 'test', objective: 'fixture', acceptance: ['ok'] },
}
const build = (root = 'examples', input: unknown = req) =>
  compile(root, input, 'fixture', 'a'.repeat(40))
test('plan: strict parser and allow list', () => {
  for (const bad of ['a: 1\na: 2', 'x: &a [1]\ny: *a']) assert.throws(() => yaml(bad))
  for (const extra of [
    { shell: 'echo' },
    { overrides: { suite: 'smoke' } },
    { workflow: '../traversal' },
  ])
    assert.throws(() => build('examples', { ...req, ...extra }))
  assert.equal(build('examples', { ...req, overrides: { formatRetries: 0 } }).plan.jobs, 4)
})
test('plan: aliases, cycle, duplicate, unknown and budget rejected; digest covers executable content', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'plans-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  cpSync('examples', dir, { recursive: true })
  const file = join(dir, 'workflows/race.yaml')
  const src = readFileSync(file, 'utf8')
  const original = build(dir)
  assert.throws(() => {
    original.plan.workflow.limits.jobs = 1
  })
  for (const [a, b] of [
    ['reviewers: [alpha]', 'reviewers: [fast]'],
    ['id: Y', 'id: X'],
    ['jobs: 6', 'jobs: 5'],
    ['write: []', 'write: [report]'],
    ['report: [test, review]', 'report: [test]'],
    ['review: [test]', 'review: [write]'],
    ['reviewers: [beta]', 'reviewers: []'],
    ['version: 1', 'version: 1\nunknown: true'],
  ]) {
    writeFileSync(file, src.replace(a, b))
    assert.throws(() => build(dir), b)
  }
  for (const [p, a, b] of [
    ['workflows/race.yaml', '600000', '590000'],
    ['workflows/race.yaml', 'major', 'critical'],
    ['workflows/race.yaml', 'review: [test]', 'review: [seal]'],
    ['templates/review.md', 'Review', 'Examine'],
    ['suites/smoke.mjs', '42', '10'],
    ['models.yaml', 'beta-1', 'beta-2'],
  ]) {
    writeFileSync(file, src)
    const path = join(dir, p),
      before = readFileSync(path, 'utf8')
    writeFileSync(path, before.replace(a, b))
    assert.notEqual(build(dir).plan_sha256, original.plan_sha256, p)
    writeFileSync(path, before)
  }
  assert.equal(sha(canonical(original.plan)), original.plan_sha256)
})
