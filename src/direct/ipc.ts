import { join } from 'node:path'
import { createConnection, createServer, type Socket } from 'node:net'
import { once } from 'node:events'
import { chmodSync, mkdirSync, realpathSync, lstatSync } from 'node:fs'
import { z } from 'zod'
export const maxFrame = 26 * 1024 * 1024
export const socketName = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,32}\.sock$/)
  .default('arena.sock')

// App and arena run under the same login. Only that login can reach the socket.
export function socketPath(root: string, name: string) {
  const dir = join(root, 'ipc')
  const path = join(dir, socketName.parse(name))
  if (Buffer.byteLength(path) > 107) throw Error('SOCKET_PATH_TOO_LONG')
  for (const current of [root, dir]) {
    mkdirSync(current, { recursive: true, mode: 0o700 })
    const st = lstatSync(current)
    if (
      !st.isDirectory() ||
      realpathSync(current) !== current ||
      st.uid !== process.getuid!() ||
      (st.mode & 0o7777) !== 0o700
    )
      throw Error('PRIVATE_STATE_REQUIRED')
  }
  return path
}

export class Channel {
  private socket: Socket
  private source: AsyncIterator<Buffer>
  constructor(socket: Socket) {
    this.socket = socket
    this.source = socket[Symbol.asyncIterator]()
  }
  close() {
    this.socket.destroy()
  }
  async receive(): Promise<unknown> {
    const parts: Buffer[] = []
    let size = 0
    for (;;) {
      const { done, value } = await this.source.next()
      if (done) throw Error('EOF')
      size += value.length
      if (size > maxFrame) throw Error('IPC_LIMIT')
      const end = value.indexOf(10)
      parts.push(value)
      if (end >= 0) {
        if (end !== value.length - 1) throw Error('PIPELINED')
        return JSON.parse(Buffer.concat(parts).toString('utf8'))
      }
    }
  }
  async send(obj: unknown) {
    const wire = JSON.stringify(obj) + '\n'
    if (Buffer.byteLength(wire) > maxFrame) throw Error('IPC_LIMIT')
    if (!this.socket.write(wire)) await once(this.socket, 'drain')
  }
  async rpc(request: unknown, signal?: AbortSignal) {
    const abort = () => this.close()
    signal?.throwIfAborted()
    signal?.addEventListener('abort', abort, { once: true })
    try {
      await this.send(request)
      const r = z
        .strictObject({ ok: z.literal(true), value: z.unknown() })
        .safeParse(await this.receive())
      if (!r.success) throw Error('EXECUTOR_REFUSED')
      return r.data.value
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  }
}
function guard(s: Socket) {
  s.on('error', () => {})
  s.setTimeout(90000, () => s.destroy())
}
export async function connect(path: string) {
  const s = createConnection(path)
  guard(s)
  try {
    await once(s, 'connect')
    return new Channel(s)
  } catch (e) {
    s.destroy()
    throw e
  }
}
export async function listen(
  path: string,
  serve: (channel: Channel, signal: AbortSignal) => Promise<void>,
) {
  const server = createServer(async (s) => {
    guard(s)
    const ac = new AbortController()
    s.once('close', () => ac.abort())
    try {
      await serve(new Channel(s), ac.signal)
      s.end()
    } catch {
      s.destroy()
    }
  })
  server.maxConnections = 32
  server.listen(path)
  await once(server, 'listening')
  chmodSync(path, 0o600)
  return server
}
