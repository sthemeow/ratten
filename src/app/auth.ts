import { createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { Actor, Jobs } from './jobs.ts'
import type { Config } from '../service/config.ts'
const random = () => randomBytes(32).toString('base64url')
const browser = '__Host-ratten',
  // Raft CLI v1 requires this exact cookie name for Agent Login.
  agent = '__Host-raft_app_admin_agent_session',
  stateCookie = '__Host-ratten-login'
const cookie = (name: string, value: string, ttl: number) =>
  name +
  '=' +
  value +
  '; Path=/; Secure; HttpOnly; Max-Age=' +
  ttl +
  '; SameSite=' +
  (name === stateCookie ? 'Lax' : 'Strict')
function get(cookies: string, name: string) {
  const found = cookies
    .split(';')
    .map((v) => v.trim())
    .filter((v) => v.startsWith(name + '='))
  return found.length === 1 ? found[0].slice(name.length + 1) : ''
}
const proof = z.strictObject({ code: z.uuid(), verifier: z.string().regex(/^[A-Za-z0-9_-]{43}$/) })
type Access = Pick<Jobs, 'permitted'>
type Session = { actor: Actor; token: string; expires: number }
export class Auth {
  private cfg: Config
  private secret: string
  private fetcher: typeof fetch
  private sessions = new Map<string, Session>()
  private challenges = new Map<string, { verifier: string; state: string; expires: number }>()
  private grants = new Map<string, string>()
  private events = new Map<string, { token: string; expires: number }>()
  constructor(cfg: Config, secret: string, fetcher = fetch) {
    this.cfg = cfg
    this.secret = secret
    this.fetcher = fetcher
  }
  private purge() {
    for (const map of [this.sessions, this.challenges, this.events])
      for (const [key, s] of map) if (s.expires <= Date.now()) map.delete(key)
  }
  private async call(path: string, init: RequestInit) {
    return this.fetcher(this.cfg.issuer + '/api/oauth/' + path, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    })
  }
  private async exchange(params: Record<string, string>) {
    const res = await this.call('token', {
      method: 'POST',
      body: new URLSearchParams({ ...params, client_id: this.cfg.clientId, client_secret: this.secret }),
    })
    if (!res.ok) throw Error('LOGIN_REQUIRED')
    return z
      .object({
        access_token: z.string().nonempty(),
        expires_in: z.number().int().positive(),
        resource: z.string().optional(),
        scope: z.string(),
      })
      .parse(await res.json())
  }
  private async identity(token: string, type: Actor['type']) {
    const res = await this.call('userinfo', { headers: { Authorization: 'Bearer ' + token } })
    if (!res.ok) throw Error('LOGIN_REQUIRED')
    const u = z
      .object({
        server_id: z.literal(this.cfg.server),
        client_id: z.literal(this.cfg.clientId),
        type: z.literal(type),
        sub: z.uuid(),
        scope: z.string(),
      })
      .parse(await res.json())
    if (!u.scope.split(' ').includes(type === 'agent' ? 'identity' : 'openid'))
      throw Error('LOGIN_REQUIRED')
    return { type, sub: u.sub }
  }
  begin() {
    this.purge()
    if (this.challenges.size >= 1000) throw Error('BUSY')
    const state = random(),
      nonce = random(),
      verifier = random()
    this.challenges.set(nonce, { state, verifier, expires: Date.now() + 300000 })
    const url = new URL(this.cfg.issuer + '/api/oauth/authorize')
    url.search = new URLSearchParams({
      client_id: this.cfg.clientId,
      redirect_uri: this.cfg.origin + '/callback',
      response_type: 'code',
      scope: 'openid profile',
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    }).toString()
    return { location: url.href, cookie: cookie(stateCookie, nonce, 300) }
  }
  async callback(query: URLSearchParams, cookies: string, access: Access) {
    this.purge()
    const code = query.get('code')
    if (!code || query.getAll('code').length !== 1) throw Error('LOGIN_REQUIRED')
    if (!query.has('state')) {
      if (this.cfg.agentHandoff !== 'legacy') throw Error('LOGIN_REQUIRED')
      return this.login(access, 'agent', z.uuid().parse(code), {})
    }
    const nonce = get(cookies, stateCookie),
      c = this.challenges.get(nonce)
    if (!c || c.state !== query.get('state') || query.getAll('state').length !== 1)
      throw Error('LOGIN_REQUIRED')
    this.challenges.delete(nonce)
    return this.login(access, 'human', code, { code_verifier: c.verifier })
  }
  complete(body: unknown, access: Access) {
    if (this.cfg.agentHandoff !== 'v1') throw Error('LOGIN_REQUIRED')
    const { code, verifier } = proof.parse(body)
    return this.login(access, 'agent', code, { agent_handoff_verifier: verifier })
  }
  private async login(
    access: Access,
    type: Actor['type'],
    code: string,
    extras: Record<string, string>,
  ) {
    this.purge()
    const r = await this.exchange({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.cfg.origin + '/callback',
      ...extras,
    })
    const actor = await this.identity(r.access_token, type)
    if (!access.permitted(actor).length) throw Error('FORBIDDEN')
    if (this.sessions.size >= 4096) throw Error('BUSY')
    const ttl = Math.min(3600, r.expires_in),
      sid = random()
    this.sessions.set(sid, { actor, token: r.access_token, expires: Date.now() + ttl * 1000 })
    return { cookie: cookie(type === 'human' ? browser : agent, sid, ttl), actor }
  }
  async actor(cookies: string, type: Actor['type']) {
    this.purge()
    const sid = get(cookies, type === 'human' ? browser : agent),
      s = this.sessions.get(sid)
    if (!s || s.actor.type !== type) throw Error('LOGIN_REQUIRED')
    const actor = await this.identity(s.token, type)
    if (s.actor.sub !== actor.sub || !this.sessions.has(sid) || s.expires <= Date.now())
      throw Error('LOGIN_REQUIRED')
    return actor
  }
  logout(cookies: string) {
    this.sessions.delete(get(cookies, browser))
    return cookie(browser, '', 0)
  }
  // Agent login and the resource-bound inbound event grant have distinct lifetimes.
  private async eventToken(sub: string) {
    this.purge()
    const existing = this.events.get(sub)
    if (existing) return existing.token
    const cfg = this.cfg
    if (!cfg.eventServerSlug || !cfg.agents[sub]) throw Error('FORBIDDEN')
    let request = this.grants.get(sub)
    if (!request) {
      const res = await this.call('requests/agent', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Basic ' + Buffer.from(cfg.clientId + ':' + this.secret).toString('base64'),
        },
        body: JSON.stringify({
          serverSlug: cfg.eventServerSlug,
          agentId: sub,
          scopes: ['agent:event:write'],
        }),
      })
      if (!res.ok) throw Error('EVENTS_DISABLED')
      const grant = z
        .object({
          requestId: z.uuid(),
          agent: z.object({ id: z.literal(sub), serverId: z.literal(cfg.server) }),
          status: z.enum(['pending', 'approved']),
        })
        .parse(await res.json())
      request = grant.requestId
      this.grants.set(sub, request)
      if (grant.status !== 'approved') throw Error('PENDING')
    }
    const resource = 'urn:raft:server:' + cfg.server + ':agent-inbound'
    const r = await this.exchange({
      grant_type: 'urn:slock:grant-type:agent_request',
      requestId: request,
      resource,
    })
    this.grants.delete(sub)
    if (r.resource !== resource || !r.scope.split(' ').includes('agent:event:write'))
      throw Error('EVENTS_DISABLED')
    this.events.set(sub, { token: r.access_token, expires: Date.now() + r.expires_in * 1000 })
    return r.access_token
  }
  async notify(sub: string, run: string) {
    const token = await this.eventToken(sub)
    const res = await this.call('agent-events', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: sub,
        kind: 'event',
        summary: 'Ratten run ' + run + ' finished. Use report to view the results.',
        externalEventId: 'ratten-' + run,
        payload: { run },
      }),
    })
    if (!res.ok) {
      if (res.status === 401) this.events.delete(sub)
      throw Error('EVENT_NOT_SENT')
    }
  }
}
