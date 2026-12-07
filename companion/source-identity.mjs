// A source-tree snapshot does not attest to loaded code, installed dependencies, or run-long stability.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, openSync, opendirSync,
  readlinkSync, readSync, realpathSync,
} from 'node:fs'
import { devNull } from 'node:os'
import { extname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'

const SCOPE = 'crazyagent-source-v1'
const DIRECTORIES = ['companion', 'extension', 'packages', 'config', 'scripts']
// Explicit scope also covers untracked source and Git-less installations.
const EXTENSIONS = new Set([
  '.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx', '.html', '.css', '.json',
  '.yml', '.yaml', '.sh', '.py', '.service', '.svg', '.png', '.jpg', '.txt',
])
const EXCLUDED = new Set([
  'node_modules', 'logs', 'baselines', 'dist', 'release', 'coverage',
  'artifacts', 'tmp', 'temp', 'private', 'secrets', 'credentials', 'profiles',
  'user-data',
])
const PRIVATE_DATA = /(?:^|[._-])(?:private|secrets?|credentials?|tokens?|api[._-]?key|service[._-]?account|local|settings)(?:[._-]|$)/iu
export const SOURCE_IDENTITY_LIMITS = Object.freeze({
  entries: 20_000, depth: 32, fileBytes: 8 * 1024 * 1024,
  totalBytes: 64 * 1024 * 1024, scanMs: 3_000,
})

function excluded(name) {
  return name.startsWith('.') || EXCLUDED.has(name.toLowerCase())
    || (/\.(?:json|ya?ml|txt)$/iu.test(name) && PRIVATE_DATA.test(name))
}

function gitIdentity(root, run) {
  const identity = { state: 'unknown', commit: null, dirty: null }
  try {
    // Do not accidentally attribute a nested archive to its enclosing checkout.
    lstatSync(join(root, '.git'))
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
    Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull })
    const git = args => {
      const result = run('git', ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args], {
        cwd: root, env, encoding: 'utf8', shell: false,
        stdio: ['ignore', 'pipe', 'pipe'], timeout: 1_000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024,
      })
      if (result.error || result.status !== 0 || typeof result.stdout !== 'string') throw new Error('git unavailable')
      return result.stdout
    }
    if (realpathSync(git(['rev-parse', '--show-toplevel']).trim()) !== root) return Object.freeze(identity)
    const commit = git(['rev-parse', '--verify', 'HEAD']).trim()
    if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit)) identity.commit = commit
    // Dirty state covers the repository, but status paths and diagnostics stay private.
    identity.dirty = git(['status', '--porcelain=v1', '-z', '--untracked-files=normal']).length > 0
    if (identity.commit !== null) identity.state = 'complete'
  } catch { /* Git is optional, and must never prevent normal startup. */ }
  return Object.freeze(identity)
}

const sameFile = (a, b) => ['dev', 'ino', 'mode', 'size', 'mtimeNs', 'ctimeNs'].every(key => a[key] === b[key])

// Retain this frozen snapshot on export; incomplete scans must never publish a partial digest.
export function captureSourceIdentity(root, { limits = {}, git = spawnSync } = {}) {
  const capturedAt = new Date().toISOString()
  const bounds = Object.fromEntries(Object.entries(SOURCE_IDENTITY_LIMITS).map(([key, value]) => [
    key, Number.isSafeInteger(limits[key]) && limits[key] >= 0 ? Math.min(value, limits[key]) : value,
  ]))
  const started = performance.now()
  let entries = 0
  let files = 0
  let symlinks = 0
  let bytes = 0
  let fingerprint = null
  let reason = null
  let canonicalRoot = null
  const records = []
  const fail = code => { throw Object.assign(new Error(code), { identityCode: code }) }
  const checkTime = () => { if (performance.now() - started >= bounds.scanMs) fail('SCAN_LIMIT') }
  const record = (path, kind, data) => {
    bytes += data.length
    if (data.length > bounds.fileBytes || bytes > bounds.totalBytes) fail('BYTE_LIMIT')
    records.push([path, kind, data.length, createHash('sha256').update(data).digest('hex')])
  }
  const visit = (path, depth = 0, optional = false) => {
    checkTime()
    if (++entries > bounds.entries || depth > bounds.depth) fail('ENTRY_LIMIT')
    const absolute = join(canonicalRoot, path)
    let stat
    try { stat = lstatSync(absolute, { bigint: true }) } catch (error) {
      if (!optional || error.code !== 'ENOENT') throw error
      return
    }
    if (stat.isSymbolicLink()) {
      record(path, 'symlink', readlinkSync(absolute, { encoding: 'buffer' }))
      if (!sameFile(stat, lstatSync(absolute, { bigint: true }))) fail('SOURCE_CHANGED')
      symlinks += 1
    } else if (stat.isDirectory()) {
      if (path === 'e2e') {
        // Never traverse the baselines sibling (nor a linked e2e parent).
        visit('e2e/fixtures', depth + 1, true)
        visit('e2e/scenarios', depth + 1, true)
        return
      }
      // Streaming enumeration bounds memory even for an unexpectedly huge dir.
      const dir = opendirSync(absolute)
      try {
        let entry
        while ((entry = dir.readSync()) !== null) {
          checkTime()
          if (++entries > bounds.entries) fail('ENTRY_LIMIT')
          if (excluded(entry.name)) continue
          if (entry.isFile() && !EXTENSIONS.has(extname(entry.name).toLowerCase())) continue
          visit(`${path}/${entry.name}`, depth + 1)
        }
      } finally { dir.closeSync() }
    } else if (stat.isFile()) {
      if (stat.size > BigInt(bounds.fileBytes) || stat.size + BigInt(bytes) > BigInt(bounds.totalBytes)) fail('BYTE_LIMIT')
      // Refuse a raced symlink and avoid blocking on a raced FIFO.
      const fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        if (!sameFile(stat, fstatSync(fd, { bigint: true }))) fail('SOURCE_CHANGED')
        const hash = createHash('sha256')
        const chunk = Buffer.alloc(64 * 1024)
        let length = 0
        let count
        while ((count = readSync(fd, chunk, 0, chunk.length, null)) > 0) {
          checkTime()
          length += count
          bytes += count
          if (length > bounds.fileBytes || bytes > bounds.totalBytes) fail('BYTE_LIMIT')
          hash.update(chunk.subarray(0, count))
        }
        if (!sameFile(stat, fstatSync(fd, { bigint: true })) || !sameFile(stat, lstatSync(absolute, { bigint: true }))) fail('SOURCE_CHANGED')
        records.push([path, 'file', length, hash.digest('hex')])
        files += 1
      } finally { closeSync(fd) }
    } else {
      fail('UNSUPPORTED_ENTRY')
    }
  }
  try {
    canonicalRoot = realpathSync(resolve(root))
    if (!lstatSync(canonicalRoot).isDirectory()) fail('INSPECTION_FAILED')
    for (const path of [...DIRECTORIES, 'e2e', 'package.json', 'package-lock.json']) visit(path, 0, true)
    records.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
    checkTime()
    const hash = createHash('sha256').update(`${SCOPE}\n`)
    for (const record of records) hash.update(`${JSON.stringify(record)}\n`)
    fingerprint = hash.digest('hex')
  } catch (error) {
    reason = error.identityCode ?? 'INSPECTION_FAILED'
  }
  return Object.freeze({
    kind: 'source-tree', scope: SCOPE, algorithm: 'sha256', capturedAt,
    state: fingerprint === null ? 'unknown' : 'complete', fingerprint, reason,
    files, symlinks, bytes, node: process.version,
    git: gitIdentity(canonicalRoot ?? root, git),
  })
}
