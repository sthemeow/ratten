import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import { z } from 'zod'
import { inputs, manifest, type Action } from './manifest.ts'
import type { Auth } from './auth.ts'
import type { Jobs } from './jobs.ts'
import type { Config } from '../service/config.ts'
const known = new Set([
  'BUSY',
  'CHOICE_LOCKED',
  'LOGIN_REQUIRED',
  'FORBIDDEN',
  'PREVIEW_EXPIRED',
  'INVALID_PREVIEW',
  'PLAN_CHANGED',
  'NOT_ELIGIBLE',
  'MISMATCH',
  'NO_SELECTION',
  'BAD_REQUEST',
])
async function json(req: IncomingMessage) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json')
    throw Error('BAD_REQUEST')
  let n = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    n += chunk.length
    if (n > 196608) throw Error('BAD_REQUEST')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    throw Error('BAD_REQUEST')
  }
}
export function http(cfg: Config, auth: Auth, jobs: Jobs) {
  const files = new Map(
    [
      ['/', ['index.html', 'text/html']],
      ['/app.js', ['app.js', 'text/javascript']],
      ['/app.css', ['app.css', 'text/css']],
    ].map(
      ([k, [file, type]]) =>
        [k, { type, data: readFileSync(new URL('./web/' + file, import.meta.url)) }] as const,
    ),
  )
  const schema = manifest(cfg.origin)
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    )
    const send = (value: unknown, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(value))
    }
    const cookies = req.headers.cookie ?? ''
    try {
      const url = new URL(req.url!, cfg.origin),
        path = url.pathname
      if (url.origin !== cfg.origin) throw Error('BAD_REQUEST')
      if (req.method === 'GET') {
        const file = files.get(path)
        if (file) {
          res.writeHead(200, { 'Content-Type': file.type + '; charset=utf-8' })
          res.end(file.data)
          return
        }
        if (path === '/.well-known/raft-agent-manifest.json') return send(schema)
        if (path === '/login') {
          const start = auth.begin()
          res.writeHead(302, { Location: start.location, 'Set-Cookie': start.cookie })
          res.end()
          return
        }
        if (path === '/callback') {
          const session = await auth.callback(url.searchParams, cookies)
          if (!jobs.permitted(session.actor).length) throw Error('FORBIDDEN')
          res.setHeader('Set-Cookie', session.cookie)
          if (session.actor.type === 'agent') return send({ ok: true })
          res.writeHead(303, { Location: '/' })
          res.end()
          return
        }
        if (path === '/auth/agent/session')
          return send({ principal: { ...(await auth.actor(cookies, 'agent')), serverId: cfg.server } })
      }
      if (req.method !== 'POST') return send({ error: 'NOT_FOUND' }, 404)
      if (path === '/auth/agent/complete' && req.headers['x-raft-agent-handoff'] === 'v1') {
        const session = await auth.complete(await json(req))
        if (!jobs.permitted(session.actor).length) throw Error('FORBIDDEN')
        res.setHeader('Set-Cookie', session.cookie)
        return send({ ok: true })
      }
      const web = path.startsWith('/web/')
      if (!web && !path.startsWith('/actions/')) throw Error('FORBIDDEN')
      if (
        web
          ? req.headers.origin !== cfg.origin || req.headers['x-racer'] !== '1'
          : req.headers.origin !== undefined
      )
        throw Error('FORBIDDEN')
      const op = path.slice(web ? 5 : 9)
      const data = await json(req)
      const actor = await auth.actor(cookies, web ? 'human' : 'agent')
      if (!jobs.permitted(actor).length) throw Error('FORBIDDEN')
      if (web) {
        if (op === 'logout') {
          res.setHeader('Set-Cookie', auth.logout(cookies))
          return send({ ok: true })
        }
        if (op === 'history') return send(jobs.history(actor))
        if (op === 'pick') return send(jobs.pick(actor, data))
        if (op === 'export') {
          const patch = jobs.export(actor, data)
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': 'attachment; filename="candidate.patch"',
          })
          res.end(patch)
          return
        }
      }
      if (!Object.hasOwn(inputs, op)) throw Error('BAD_REQUEST')
      send(jobs.invoke(actor, op as Action, data))
    } catch (e) {
      const code =
        e instanceof Error && known.has(e.message)
          ? e.message
          : e instanceof z.ZodError
            ? 'BAD_REQUEST'
            : 'UNAVAILABLE'
      send(
        { error: code },
        code === 'LOGIN_REQUIRED'
          ? 401
          : code === 'FORBIDDEN'
            ? 403
            : code === 'BAD_REQUEST'
              ? 400
              : code === 'UNAVAILABLE'
                ? 503
                : 409,
      )
    }
  })
  server.requestTimeout = 15000
  server.headersTimeout = 10000
  return server
}
