import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, basename } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { evidence, modelId, type Evidence } from '../executor/evidence.ts'

// A fresh, private seat HOME, inspected only after its PID namespace exits.
// Search managed account homes as well as the standard CLI directories.
// Never follow a seat-supplied link, or use the newest file as an identity.
function logs(home: string) {
  const files: string[] = []
  let remaining = 30000
  function visit(dir: string, depth: number) {
    if (depth > 16) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (--remaining < 0) throw Error('SCAN_LIMIT')
      const file = join(dir, entry.name)
      if (entry.isDirectory()) visit(file, depth + 1)
      else if (
        entry.isFile() &&
        (entry.name === 'agent-session-domain.db' || entry.name.endsWith('.jsonl'))
      )
        files.push(file)
    }
  }
  if (realpathSync(home) !== home) throw Error('BAD_HOME')
  visit(home, 0)
  return files
}

function journal(path: string, session: string, agent: string) {
  // Orca v1.4.316 journal-domain-schema-001. Avoid following SQLite sidecar links.
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const file = path + suffix
    const st = lstatSync(file, { throwIfNoEntry: false })
    if (!st) continue
    if (!st.isFile() || st.nlink !== 1 || st.size > 256 * 1024 * 1024) throw Error('INVALID_DB')
  }
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
    const record = db
      .prepare('SELECT record_json FROM agent_session_records WHERE session_id=?')
      .get(session)
    if (!record) return
    const row = JSON.parse(String(record.record_json))
    if (row.provider !== agent || row.sessionId !== session) throw Error('WRONG_SESSION')
    const ids = new Set<string>()
    for (const { handle: h } of row.providerHandleChain) {
      if (h.provider !== agent) throw Error('WRONG_PROVIDER')
      ids.add(z.uuid().parse(h.nativeId ?? (agent === 'codex' ? h.threadId : h.sessionId)))
    }
    if (ids.size !== 1) throw Error('AMBIGUOUS_SESSION')
    const [native] = ids
    let rerouted: string | undefined
    if (agent === 'codex') {
      const events =
        db.prepare(`SELECT json_extract(payload_json,'$.body.providerFrame.payload') AS frame
        FROM journal_items WHERE session_id=? AND subagent_row=0
        AND json_extract(payload_json,'$.body.providerFrame.kind')='notification:model/rerouted'
        ORDER BY sequence,sequence_index`)
      for (const row of events.iterate(session)) {
        const payload = JSON.parse(String(row.frame))
        if (payload.truncated) throw Error('INCOMPLETE_FRAME')
        const info = JSON.parse(payload.head)
        if (info.threadId !== native) throw Error('WRONG_THREAD')
        rerouted = modelId.parse(info.toModel)
      }
    }
    return { native, rerouted }
  } finally {
    db.close()
  }
}

export function readEvidence(
  home: string,
  session: string,
  agent: string,
  turns: number,
): Evidence | undefined {
  if (!session || !turns) return
  try {
    const files = logs(home)
    const journals = files.filter((f) => basename(f) === 'agent-session-domain.db')
    if (journals.length !== 1) return
    const binding = journal(journals[0], session, agent)
    if (!binding) return
    const { native, rerouted } = binding
    const claude = agent === 'claude'
    const matches = files.filter((f) =>
      claude
        ? f.includes('/projects/') && basename(f) === native + '.jsonl'
        : f.includes('/sessions/') &&
          basename(f).startsWith('rollout-') &&
          f.endsWith('-' + native + '.jsonl'),
    )
    // Orca can link the same native rollout into multiple managed homes.
    const unique = new Map(matches.map((f) => [lstatSync(f).ino, f]))
    if (unique.size !== 1) return
    const [file] = unique.values()
    if (lstatSync(file).size > 64 * 1024 * 1024) return
    let actual: string | undefined,
      changed = false,
      observations = 0,
      meta = false
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      const r = JSON.parse(line)
      if (claude) {
        if (r.type !== 'assistant') continue
        if (r.sessionId !== native) return
      } else {
        if (r.type === 'session_meta') {
          if (meta || r.payload.id !== native) return
          meta = true
        }
        if (r.type !== 'turn_context') continue
        if (!meta) return
      }
      const model = modelId.parse(claude ? r.message.model : r.payload.model)
      if (actual && actual !== model) changed = true
      actual = model
      observations++
    }
    if (!actual || observations < turns) return
    return evidence.parse({
      session,
      native,
      observations,
      actual: rerouted ?? actual,
      changed: changed || !!rerouted,
      source: claude ? 'message.model' : rerouted ? 'model/rerouted' : 'turn_context.model',
    })
  } catch {
    // No exception text, raw conversation data or account details leave the seat.
    return
  }
}
