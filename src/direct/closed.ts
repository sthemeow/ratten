import { z } from 'zod'

// These are the only post-shutdown diagnostics allowed across the socket.
export const closeCode = z.enum([
  'CANCELLED',
  'PROMPT_LIMIT',
  'BAD_GRANT',
  'SIZE',
  'WORKER_FAILED',
  'NO_QUOTA',
  'PREFLIGHT_FAILED',
  'LAUNCH_FAILED',
])
type Code = z.infer<typeof closeCode>
export function diagnostic(e: unknown, fallback: Code): Code {
  const parsed = closeCode.safeParse(e instanceof Error ? e.message : null)
  return parsed.success ? parsed.data : fallback
}
export type Closed =
  { error?: never; evidence?: import('../executor/evidence.ts').Evidence } | { error: Code }

// Only a known idle seat, never a transport error or a timeout, may raise this.
export class IdleFailure extends Error {
  constructor(e: unknown, fallback: Code) {
    super(diagnostic(e, fallback))
  }
}
