import { z } from 'zod'
import type { Files } from './files.ts'

// These are the only post-shutdown diagnostics allowed across the socket.
export const closeCode = z.enum([
  'CANCELLED',
  'PROMPT_LIMIT',
  'BAD_GRANT',
  'BAD_FILE',
  'BAD_PATH',
  'SIZE',
  'DELIVERY_INVALID',
  'WORKER_FAILED',
  'NO_QUOTA',
  'LOGIN_REQUIRED',
  'VERSION_MISMATCH',
  'PREFLIGHT_FAILED',
  'LAUNCH_FAILED',
])
type Code = z.infer<typeof closeCode>
export function diagnostic(e: unknown, fallback: Code): Code {
  const parsed = closeCode.safeParse(e instanceof Error ? e.message : null)
  return parsed.success ? parsed.data : fallback
}
export type Closed =
  | { files: Files; error?: never; evidence?: import('../executor/evidence.ts').Evidence }
  | { error: Code; files?: never }

// Only a known idle seat, never a transport error or a timeout, may raise this.
export class IdleFailure extends Error {
  constructor(e: unknown, fallback: Code) {
    super(diagnostic(e, fallback))
  }
}
