#!/usr/bin/env node
import { userInfo } from 'node:os'
import { settings } from '../service/config.ts'
import { healthy, preflight, serve, execution } from '../service/index.ts'

process.umask(0o077)
const abort = new AbortController()
process.once('SIGTERM', () => abort.abort())
process.once('SIGINT', () => abort.abort())
try {
  const [action, file, ...extra] = process.argv.slice(2)
  if (!file || extra.length || !['check', 'start', 'health'].includes(action)) throw Error('USAGE')
  const s = settings(file, userInfo().homedir)
  if (action === 'check') {
    preflight(s)
    await execution(s)
    console.log('valid ' + s.cfg.executor.mode)
  } else if (action === 'health') {
    if (!healthy(s)) throw Error('UNHEALTHY')
    console.log('healthy ' + s.cfg.executor.mode)
  } else await serve(s, abort.signal)
} catch (e) {
  if (!abort.signal.aborted) {
    const known = [
      'BAD_CONFIG',
      'MODE_CHANGED',
      'USAGE',
      'UNHEALTHY',
      'INVALID_CREDENTIAL',
      'WRONG_USER',
      'BAD_UID',
      'PEER_UID',
      'MODEL_UNAVAILABLE',
      'IDENTITY_BUSY',
      'IDENTITY',
      'PRIVATE_STATE_REQUIRED',
      'HOST_POLICY_MISMATCH',
      'STREAM_CLOSED',
    ]
    console.error(e instanceof Error && known.includes(e.message) ? e.message : 'SERVICE_ERROR')
    process.exitCode = 1
  }
}
