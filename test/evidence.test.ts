import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join, dirname } from 'node:path'
import { mkdirSync, writeFileSync, symlinkSync, unlinkSync, linkSync, appendFileSync } from 'node:fs'
import { fixture } from './fixture.ts'
import { readEvidence } from '../src/orca/evidence.ts'

function setup(t: TestContext, provider: 'codex' | 'claude') {
  const { root } = fixture(t)
  const home = join(root, 'seat')
  const native = randomUUID(),
    session = randomUUID()
  const claude = provider === 'claude'
  const path = join(
    home,
    claude
      ? '.claude/projects/-work/' + native + '.jsonl'
      : '.codex/sessions/2026/12/20/rollout-ts-' + native + '.jsonl',
  )
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(join(home, 'agent-session-domain.db'))
  db.exec(`CREATE TABLE agent_session_records(session_id TEXT PRIMARY KEY,record_json TEXT);
    CREATE TABLE journal_items(session_id TEXT,sequence INT, sequence_index INT,subagent_row INT,payload_json TEXT)`)
  const handle = claude ? { provider, sessionId: native } : { provider, threadId: native }
  db.prepare('INSERT INTO agent_session_records VALUES(?,?)').run(
    session,
    JSON.stringify({
      sessionId: session,
      provider,
      providerHandleChain: [{ handle }],
    }),
  )
  const event = (threadId: string, toModel: string, sub = 0) => {
    const head = JSON.stringify({ threadId, turnId: 'turn', fromModel: 'beta', toModel })
    const frame = { provider, kind: 'notification:model/rerouted', payload: { head, truncated: false } }
    db.prepare('INSERT INTO journal_items VALUES(?,1,1,?,?)').run(
      session,
      sub,
      JSON.stringify({ body: { providerFrame: frame } }),
    )
  }
  t.after(() => db.close())
  const line = (data: unknown) => appendFileSync(path, JSON.stringify(data) + '\n')
  return {
    root,
    home,
    path,
    native,
    session,
    line,
    event,
    read: (turns = 1) => readEvidence(home, session, provider, turns),
  }
}
test('Claude binds the native session and checks every assistant message, including tools', (t) => {
  const { home, path, native, session, line, read } = setup(t, 'claude')
  const msg = (model?: string) => ({ type: 'assistant', sessionId: native, message: { model } })
  line({ type: 'user', message: { model: 'ignore' } })
  line(msg('alpha'))
  writeFileSync(join(dirname(path), randomUUID() + '.jsonl'), JSON.stringify(msg('ignore')))
  assert.deepEqual(read(), {
    source: 'message.model',
    session,
    native,
    actual: 'alpha',
    observations: 1,
    changed: false,
  })
  assert.equal(read(2), undefined)
  assert.equal(readEvidence(home, randomUUID(), 'claude', 1), undefined)
  line(msg('other'))
  line(msg('alpha'))
  assert.equal(read()?.changed, true)
  line(msg())
  assert.equal(read(), undefined)
})
test('Codex turn_context and main-thread Orca reroute, including account-linked rollout', (t) => {
  const { native, session, path, line, read, event } = setup(t, 'codex')
  line({ type: 'session_meta', payload: { id: native } })
  line({ type: 'turn_context', payload: { model: 'beta' } })
  event(randomUUID(), 'subagent', 1)
  linkSync(path, join(dirname(path), 'rollout-linked-' + native + '.jsonl'))
  assert.deepEqual(read(), {
    session,
    native,
    source: 'turn_context.model',
    actual: 'beta',
    changed: false,
    observations: 1,
  })
  event(native, 'alternate')
  assert.deepEqual(read(), {
    session,
    native,
    source: 'model/rerouted',
    actual: 'alternate',
    changed: true,
    observations: 1,
  })
  event(randomUUID(), 'unrelated')
  assert.equal(read(), undefined)
})
test('Codex rejects missing, unrelated, malformed and linked external records', (t) => {
  const { root, path, native, line, read } = setup(t, 'codex')
  assert.equal(read(), undefined)
  line({ type: 'session_meta', payload: { id: randomUUID() } })
  line({ type: 'turn_context', payload: { model: 'beta' } })
  assert.equal(read(), undefined)
  unlinkSync(path)
  line({ type: 'session_meta', payload: { id: native } })
  line({ type: 'turn_context', payload: { model: 'beta' } })
  line({ type: 'turn_context', payload: { model: 'wrong' } })
  assert.equal(read()?.changed, true)
  line({ type: 'turn_context', payload: { model: 'bad @input' } })
  assert.equal(read(), undefined)
  unlinkSync(path)
  const target = join(root, 'other')
  writeFileSync(
    target,
    JSON.stringify({ type: 'session_meta', payload: { id: native } }) +
      '\n' +
      JSON.stringify({ type: 'turn_context', payload: { model: 'beta' } }),
  )
  symlinkSync(target, path)
  assert.equal(read(), undefined)
})
