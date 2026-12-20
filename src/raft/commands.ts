import { isDm, uuid, type Envelope } from './port.ts'

type Start = { op: 'plan' | 'run'; repo: string; file: string; key?: string }
type Resume = { op: 'resume'; plan: string; expected: string }
export type Command =
  | Start
  | Resume
  | { op: 'cancel' | 'status' | 'report'; run: string }
  | { op: 'export' | 'pick'; run: string; candidate: number; confirm?: string }
const valid = (s: string) => uuid.safeParse(s).success
// Parse one entire line. No trimming, multiline mode, Markdown unwrapping or fallback.
export function parseCommand(m: Envelope, handle: string): Command | null {
  const prefix = '@' + handle + ' '
  if (/[^\x20-\x7e]/.test(m.content)) return null
  const addressed = m.content.startsWith(prefix)
  if ((!isDm(m.target) && !addressed) || (addressed && !m.mentioned)) return null
  const line = addressed ? m.content.slice(prefix.length) : m.content
  const start = /^(plan|run) v1 repo=([a-z][a-z0-9_-]{0,47})(?: key=([a-zA-Z0-9_-]{1,64}))?$/.exec(line)
  if (start) {
    const [, op, repo, key] = start
    if (
      m.attachments.length !== 1 ||
      (op === 'plan' && key) ||
      (op === 'run' && m.sender.type !== 'human')
    )
      return null
    return { op: op === 'plan' ? 'plan' : 'run', repo, file: m.attachments[0], key }
  }
  if (m.attachments.length) return null
  const resume = /^run v1 plan=([a-f0-9-]+) expected=([a-f0-9]{64})$/.exec(line)
  if (resume && valid(resume[1])) return { op: 'resume', plan: resume[1], expected: resume[2] }
  const read = /^(status|cancel|report) run=([a-f0-9-]+)$/.exec(line)
  if (read && valid(read[2])) return { op: read[1] as 'status' | 'cancel' | 'report', run: read[2] }
  const select = /^(pick|export) run=([a-f0-9-]+) candidate=([1-8])(?: confirm=([0-9a-f-]+))?$/.exec(
    line,
  )
  if (select && valid(select[2]) && (!select[4] || (select[1] === 'pick' && valid(select[4]))))
    return {
      op: select[1] === 'pick' ? 'pick' : 'export',
      run: select[2],
      candidate: Number(select[3]),
      confirm: select[4],
    }
  return null
}
