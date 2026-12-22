import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { sha } from '../plan/index.ts'

export type Snapshot = { base: string; head: string; tree: string; patch: string }
export function git(dir: string, args: string[], input?: Buffer | string, index?: string) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.autocrlf=false', ...args], {
    cwd: dir,
    input,
    maxBuffer: 32 * 1024 * 1024,
    timeout: 10000,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      PATH: process.env.PATH,
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ALLOW_PROTOCOL: 'file',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Ratten',
      GIT_COMMITTER_NAME: 'Ratten',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
      GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
      ...(index ? { GIT_INDEX_FILE: index } : {}),
    },
  })
}
export function resolveBase(repo: string, ref: string) {
  return git(repo, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'])
    .toString()
    .trim()
}
function validateName(name: string) {
  if (!name || name === '.' || name === '..') throw Error('UNSUPPORTED_PATH')
  if (
    /^\.git$|^\.env($|\.)|^node_modules$|^\.(ratten|codex|claude|mcp\.json)$/i.test(name) ||
    /[\x00-\x1f\\]/.test(name)
  )
    throw Error('UNSUPPORTED_PATH')
}

// Neither checkout nor checkout-index is byte-preserving under .gitattributes.
// Only restore regular files from verified object IDs into a fresh directory.
function restoreBlobs(repo: string, tree: string, dest: string) {
  const raw = git(repo, ['ls-tree', '-rlz', '--full-tree', tree])
  const entries = new TextDecoder('utf-8', { fatal: true }).decode(raw).split('\0')
  let total = 0,
    count = 0
  for (const entry of entries) {
    if (!entry) continue
    const match = /^(100644|100755) blob ([0-9a-f]+) +(\d+)\t(.+)$/su.exec(entry)
    if (!match) throw Error('UNSUPPORTED_ENTRY')
    const [, mode, oid, size, name] = match
    name.split('/').forEach(validateName)
    total += Number(size)
    if (total > 16 * 1024 * 1024 || ++count > 2000) throw Error('FIXTURE_LIMIT')
    const path = join(dest, name)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const bytes = git(repo, ['cat-file', 'blob', oid])
    if (bytes.length !== Number(size)) throw Error('BLOB_SIZE')
    writeFileSync(path, bytes, { flag: 'wx', mode: mode === '100755' ? 0o755 : 0o644 })
  }
}
function walk(
  dir: string,
  visit: (path: string, rel: string) => void,
  rel = '',
  included?: Set<string>,
) {
  for (const name of readdirSync(join(dir, rel))) {
    if (!rel && name === '.git') continue
    const key = join(rel, name),
      full = join(dir, key)
    if (included && !included.has(key)) continue
    validateName(name)
    const st = lstatSync(full)
    if (st.isDirectory()) walk(dir, visit, key, included)
    else if (st.isFile() && st.nlink === 1) visit(full, key)
    else throw Error('UNSUPPORTED_ENTRY')
  }
}
export function readOnly(dir: string) {
  for (const name of readdirSync(dir)) {
    const file = join(dir, name)
    const st = lstatSync(file)
    if (st.isDirectory()) readOnly(file)
    else if (st.isFile()) chmodSync(file, st.mode & 0o111 ? 0o555 : 0o444)
    else throw Error('UNSUPPORTED_ENTRY')
  }
  chmodSync(dir, 0o555)
}
export function removeCopy(dir: string) {
  if (!existsSync(dir)) return
  function unlock(path: string) {
    if (!lstatSync(path).isDirectory()) return
    chmodSync(path, 0o700)
    for (const f of readdirSync(path)) unlock(join(path, f))
  }
  unlock(dir)
  rmSync(dir, { recursive: true, force: true })
}

// A private clone per run keeps worktree registrations out of the source repo.
export class Vault {
  root: string
  repo: string
  base: string
  private work: string
  constructor(root: string, base: string, work = root) {
    this.work = resolve(work)
    this.root = resolve(root)
    this.repo = join(this.root, 'vault')
    this.base = base
  }
  init(source: string) {
    mkdirSync(this.root, { recursive: true, mode: 0o700 })
    if (!existsSync(this.repo)) {
      // Publish only a completely prepared clone. Another worker may win this race.
      const temp = mkdtempSync(join(this.root, 'init-'))
      try {
        git(this.root, ['clone', '--no-local', '--no-checkout', '--', resolve(source), temp])
        git(temp, ['update-ref', '--no-deref', 'HEAD', this.base])
        git(temp, ['read-tree', this.base])
        git(temp, ['remote', 'remove', 'origin'])
        try {
          renameSync(temp, this.repo)
        } catch (e) {
          if (!['ENOTEMPTY', 'EEXIST'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e
        }
      } finally {
        rmSync(temp, { recursive: true, force: true })
      }
    }
    if (resolveBase(this.repo, 'HEAD') !== this.base) throw Error('BASE_MISMATCH')
    const entries = git(this.repo, ['ls-tree', '-r', this.base]).toString()
    if (/^(120000|160000) /m.test(entries)) throw Error('UNSUPPORTED_ENTRY')
  }
  writer(lane: string) {
    if (!/^[A-Za-z][a-zA-Z0-9_-]*$/.test(lane)) throw Error('INVALID_LANE')
    return join(this.work, 'writer-' + lane)
  }
  checkout(lane: string) {
    const dest = this.writer(lane)
    mkdirSync(this.work, { recursive: true, mode: 0o700 })
    git(this.repo, ['worktree', 'add', '--detach', '--no-checkout', dest, this.base])
    git(dest, ['read-tree', this.base])
    restoreBlobs(this.repo, this.base, dest)
    return dest
  }
  private indexed<T>(work: (idx: string) => T) {
    const idx = join(this.root, randomUUID() + '.index')
    try {
      return work(idx)
    } finally {
      rmSync(idx, { force: true })
      rmSync(idx + '.lock', { force: true })
    }
  }
  tree(dir: string, included?: Set<string>) {
    if (!lstatSync(dir).isDirectory()) throw Error('INVALID_ROOT')
    return this.indexed((idx) => {
      git(this.repo, ['read-tree', '--empty'], undefined, idx)
      const records: string[] = []
      let total = 0
      walk(
        dir,
        (path, rel) => {
          const st = lstatSync(path)
          total += st.size
          if (total > 16 * 1024 * 1024 || records.length >= 2000) throw Error('FIXTURE_LIMIT')
          const blob = git(this.repo, ['hash-object', '-w', '--stdin'], readFileSync(path))
            .toString()
            .trim()
          records.push((st.mode & 0o111 ? '100755' : '100644') + ' ' + blob + '\t' + rel + '\0')
        },
        '',
        included,
      )
      git(this.repo, ['update-index', '-z', '--index-info'], records.join(''), idx)
      return git(this.repo, ['write-tree'], undefined, idx).toString().trim()
    })
  }
  seal(lane: string, excludeVenv = false): Snapshot {
    const dir = this.writer(lane)
    // Use the frozen index, not the writer's staging area or current HEAD.
    const names = git(dir, [
      '--git-dir=' + join(this.repo, '.git'),
      '--work-tree=' + dir,
      'ls-files',
      '--cached',
      '--others',
      '--exclude-standard',
      '--exclude=node_modules/',
      ...(excludeVenv ? ['--exclude=.venv/'] : []),
      '-z',
    ])
    const included = new Set<string>()
    for (const name of new TextDecoder('utf8', { fatal: true, ignoreBOM: true })
      .decode(names)
      .split('\0')) {
      if (!name) continue
      if (name.endsWith('/')) throw Error('UNSUPPORTED_ENTRY')
      included.add(name)
      for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1))
        included.add(name.slice(0, i))
    }
    const tree = this.tree(dir, included)
    const base = this.base
    const bytes = git(this.repo, [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--binary',
      '--full-index',
      '--no-renames',
      base,
      tree,
      '--',
    ])
    if (!bytes.length) throw Error('EMPTY_CHANGE')
    const head = git(this.repo, ['commit-tree', tree, '-p', base, '-m', 'Anonymous candidate'])
      .toString()
      .trim()
    const patch = sha(bytes)
    git(this.repo, ['update-ref', 'refs/ratten/' + lane, head])
    const temp = join(this.root, randomUUID() + '.tmp')
    writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx' })
    renameSync(temp, join(this.root, patch + '.patch'))
    const snapshot = { base, tree, head, patch }
    this.check(snapshot)
    return snapshot
  }
  private materialize(s: Snapshot, dest?: string) {
    if (
      !/^[0-9a-f]{64}$/.test(s.patch) ||
      !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(s.head) ||
      s.base !== this.base
    )
      throw Error('INVALID_SNAPSHOT')
    const info = git(this.repo, ['show', '-s', '--format=%P %T', s.head]).toString().trim()
    if (info !== s.base + ' ' + s.tree) throw Error('TREE_MISMATCH')
    const bytes = readFileSync(join(this.root, s.patch + '.patch'))
    if (sha(bytes) !== s.patch) throw Error('PATCH_CHANGED')
    this.indexed((idx) => {
      git(this.repo, ['read-tree', s.base], undefined, idx)
      git(this.repo, ['apply', '--cached', '--binary', '--whitespace=nowarn', '-'], bytes, idx)
      if (git(this.repo, ['write-tree'], undefined, idx).toString().trim() !== s.tree)
        throw Error('TREE_MISMATCH')
      if (dest) restoreBlobs(this.repo, s.tree, dest)
    })
    return bytes
  }
  protectedChange(s: Snapshot, paths: string[]) {
    // Check both sides of renames and deletions, including executable-bit changes.
    const names = git(this.repo, [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--name-only',
      '-z',
      this.base,
      s.head,
      '--',
    ])
      .toString()
      .split('\0')
    return names.some(
      (name) =>
        name &&
        (/(^|\/)(tests?|__tests__|spec|acceptance|ci)(\/|$)|(^|\/)(test_|verify[._-]|acceptance[._-])|[._](spec|test)\.|(jest|vitest|playwright)\.config\./i.test(
          name,
        ) ||
          paths.some(
            (p) =>
              name.toLowerCase() === p.toLowerCase() ||
              name.toLowerCase().startsWith(p.toLowerCase() + '/'),
          )),
    )
  }
  inspect(s: Snapshot, page: number) {
    this.check(s)
    const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color']
    const files = git(this.repo, [...args, '--name-only', '-z', s.base, s.head, '--'])
      .toString()
      .split('\0')
      .filter(Boolean)
    // Omit binary payloads. This view cannot be substituted for the export.
    const text = git(this.repo, [...args, s.base, s.head, '--']).toString()
    const size = 128 * 1024
    return {
      files,
      text: text.slice(page * size, (page + 1) * size),
      page,
      pages: Math.ceil(text.length / size),
      digest: s.patch,
    }
  }
  check(s: Snapshot) {
    return this.materialize(s)
  }
  baseline() {
    const dir = mkdtempSync(join(this.root, 'base-'))
    try {
      restoreBlobs(this.repo, this.base, dir)
      const tree = git(this.repo, ['rev-parse', this.base + '^{tree}'])
        .toString()
        .trim()
      if (this.tree(dir) !== tree) throw Error('BASE_MISMATCH')
      return { dir, tree }
    } catch (e) {
      removeCopy(dir)
      throw e
    }
  }
  copy(s: Snapshot, readOnlyMode = false, review = false) {
    const dir = mkdtempSync(join(this.root, 'copy-'))
    try {
      const patch = this.materialize(s, dir)
      if (this.tree(dir) !== s.tree) throw Error('TREE_MISMATCH')
      if (review) {
        mkdirSync(join(dir, '.ratten'))
        writeFileSync(join(dir, '.ratten/review.patch'), patch)
      }
      if (readOnlyMode) readOnly(dir)
      return dir
    } catch (e) {
      removeCopy(dir)
      throw e
    }
  }
}
