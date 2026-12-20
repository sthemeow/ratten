import { spawn, execFileSync } from 'node:child_process'
import { createConnection, createServer, type Socket } from 'node:net'
import { once } from 'node:events'
import { chmodSync } from 'node:fs'
import { z } from 'zod'
export const maxFrame = 26 * 1024 * 1024
export function uid(name: 'ratten' | 'ratten-runner') {
  const id = Number(execFileSync('/usr/bin/id', ['-u', name], { env: {}, timeout: 3000 }).toString())
  if (!Number.isSafeInteger(id) || id <= 0) throw Error('BAD_UID')
  return id
}
// Pass a duplicate of this *connected socket* to a fixed helper. Neither
// ownership of the directory nor a UID in an application frame is sufficient.
async function authenticate(socket: Socket, expected: number) {
  const code =
    'import socket,struct,sys;s=socket.socket(fileno=3);p,u,g=struct.unpack("3i",s.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12));sys.exit(0 if p>0 and u==int(sys.argv[1]) else 1)'
  const proc = spawn('/usr/bin/python3', ['-I', '-S', '-c', code, String(expected)], {
    env: {},
    stdio: ['ignore', 'ignore', 'ignore', socket],
    timeout: 3000,
    killSignal: 'SIGKILL',
  })
  if ((await once(proc, 'close'))[0] !== 0 || socket.destroyed) throw Error('PEER_UID')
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
export async function connect(path: string, peer: number) {
  const s = createConnection(path)
  guard(s)
  try {
    await once(s, 'connect')
    await authenticate(s, peer)
    return new Channel(s)
  } catch (e) {
    s.destroy()
    throw e
  }
}
export async function listen(
  path: string,
  peer: number,
  serve: (channel: Channel, signal: AbortSignal) => Promise<void>,
) {
  const server = createServer(async (s) => {
    guard(s)
    const ac = new AbortController()
    s.once('close', () => ac.abort())
    try {
      await authenticate(s, peer)
      await serve(new Channel(s), ac.signal)
      s.end()
    } catch {
      s.destroy()
    }
  })
  server.maxConnections = 32
  server.listen(path)
  await once(server, 'listening')
  chmodSync(path, 0o660)
  return server
}
