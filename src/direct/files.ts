import { tmpdir } from 'node:os'
import { git } from '../seal/index.ts'
import {
  mkdtempSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, dirname } from 'node:path'
import { z } from 'zod'

const rows = z
  .array(
    z.strictObject({ path: z.string().min(1).max(2048), executable: z.boolean(), data: z.base64() }),
  )
  .max(2000)
export type Files = z.infer<typeof rows>
function check(raw: unknown) {
  const files = rows.parse(raw)
  let size = 0
  const seen = new Set<string>()
  for (const f of files) {
    if (
      f.path
        .split('/')
        .some(
          (p) =>
            !p ||
            p === '.' ||
            p === '..' ||
            /^(\.git$|\.env($|\.)|node_modules$|\.(ratten|codex|claude|mcp\.json)$)|[\\\x00-\x1f]/i.test(
              p,
            ),
        ) ||
      seen.has(f.path)
    )
      throw Error('BAD_PATH')
    seen.add(f.path)
    size += Buffer.byteLength(f.data, 'base64')
    if (size > 16 * 1024 * 1024) throw Error('SIZE')
  }
  return files
}
// The input manifest came from the frozen tree. Never use a writer's index,
// repository configuration or hooks to decide which tracked files survive.
export function collectFiles(root: string, tracked: readonly string[]) {
  const meta = mkdtempSync(join(tmpdir(), 'ratten-index-'))
  try {
    git(meta, ['init', '--bare', '--quiet', '--template='])
    const raw = git(root, [
      '--git-dir=' + meta,
      '--work-tree=' + root,
      'ls-files',
      '--others',
      '--exclude-standard',
      '--exclude=node_modules/',
      '-z',
    ])
    const included = new Set(tracked)
    for (const name of new TextDecoder('utf8', { fatal: true, ignoreBOM: true })
      .decode(raw)
      .split('\0')) {
      if (!name) continue
      if (name.endsWith('/')) throw Error('BAD_PATH')
      included.add(name)
      if (included.size > 4000) throw Error('SIZE')
    }
    return pack(root, false, included)
  } finally {
    rmSync(meta, { recursive: true, force: true })
  }
}

export function pack(root: string, local = false, included?: Set<string>) {
  const dirs = new Set<string>()
  for (const name of included ?? []) {
    for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1)) dirs.add(name.slice(0, i))
  }
  const files: Files = []
  let size = 0,
    entries = 0
  function walk(dir: string, prefix: string) {
    for (const name of readdirSync(dir)) {
      if (local && !prefix && name === '.git') continue
      const rel = prefix + name
      if (included && !included.has(rel) && !dirs.has(rel)) continue
      if (++entries > 5000 || prefix.length > 2048) throw Error('SIZE')
      const path = join(dir, name),
        st = lstatSync(path)
      if (st.isDirectory()) walk(path, prefix + name + '/')
      else {
        if (included && !included.has(rel)) {
          if (st.isSymbolicLink()) throw Error('BAD_FILE')
          continue
        }
        size += st.size
        if (!st.isFile() || st.nlink !== 1 || size > 16 * 1024 * 1024) throw Error('BAD_FILE')
        files.push({
          path: prefix + name,
          executable: !!(st.mode & 0o111),
          data: readFileSync(path).toString('base64'),
        })
      }
    }
  }
  if (!lstatSync(root).isDirectory()) throw Error('BAD_ROOT')
  walk(root, '')
  return check(files)
}
// Both destinations are private and quiescent. Never extract a tar stream
// or follow paths supplied by the other account.
export function restore(root: string, raw: unknown) {
  const files = check(raw)
  if (!lstatSync(root).isDirectory()) throw Error('BAD_ROOT')
  for (const name of readdirSync(root))
    if (name !== '.git') rmSync(join(root, name), { recursive: true, force: true })
  for (const f of files) {
    const dest = join(root, f.path)
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 })
    writeFileSync(dest, Buffer.from(f.data, 'base64'), {
      mode: f.executable ? 0o700 : 0o600,
      flag: 'wx',
    })
  }
  return files.map((f) => f.path)
}
