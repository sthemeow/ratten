import { parseDocument } from 'yaml'
import { z } from 'zod'
const field = z.string().trim().min(1).max(4096)
const schema = z.strictObject({
  verdict: z.enum(['pass', 'reject']),
  findings: z
    .array(
      z.strictObject({
        severity: z.enum(['minor', 'major', 'critical']),
        path: field,
        line: z.int().positive(),
        reason: field,
        reproduce: field,
      }),
    )
    .max(100),
})
export function review(text: string, block: 'major' | 'critical') {
  if (Buffer.byteLength(text) > 65536) return null
  try {
    const value = JSON.parse(text)
    // JSON.parse silently keeps the last verdict in a duplicate-key object.
    const doc = parseDocument(text, { schema: 'json', uniqueKeys: true })
    if (doc.errors.length || doc.warnings.length) return null
    const { verdict, findings } = schema.parse(value)
    if (verdict === 'reject' && !findings.length) return null
    const blocked =
      verdict === 'reject' ||
      findings.some((f) => f.severity === 'critical' || (block === 'major' && f.severity === 'major'))
    return { passed: !blocked, issues: findings.length, findings }
  } catch {
    return null
  }
}
