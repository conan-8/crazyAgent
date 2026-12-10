import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { captureSourceIdentity, SOURCE_IDENTITY_LIMITS } from '../../source-identity.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const HEAD = 'a'.repeat(40)
const put = (root, name, text = 'synthetic source\n') => {
  const file = path.join(root, name)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  return file
}
function tree(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'ca-source-identity-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  put(root, 'package.json', '{"name":"synthetic"}\n')
  put(root, 'package-lock.json', '{"lockfileVersion":3}\n')
  put(root, 'companion/main.mjs', 'export const value = 1\n')
  return root
}
function fakeGit(root, status = '') {
  fs.mkdirSync(path.join(root, '.git'), { recursive: true })
  return (_command, args) => ({ status: 0, stdout: args.includes('--show-toplevel') ? `${root}\n` : args.includes('HEAD') ? `${HEAD}\n` : status })
}
const complete = identity => {
  assert.equal(identity.kind, 'source-tree')
  assert.equal(identity.state, 'complete')
  assert.match(identity.fingerprint, /^[a-f0-9]{64}$/)
  assert.equal(identity.reason, null)
  assert.equal(identity.node, process.version)
}

test('source identity: content and untracked additions change identity without changing HEAD', t => {
  const root = tree(t)
  const git = fakeGit(root, ' M companion/main.mjs\0')
  const first = captureSourceIdentity(root, { git })
  complete(first)
  put(root, 'companion/main.mjs', 'export const value = 2\n')
  const edited = captureSourceIdentity(root, { git })
  put(root, 'extension/untracked.js', 'export const fresh = true\n')
  const added = captureSourceIdentity(root, { git })
  assert.notEqual(first.fingerprint, edited.fingerprint)
  assert.notEqual(edited.fingerprint, added.fingerprint)
  assert.equal(added.files, edited.files + 1)
  for (const identity of [first, edited, added]) assert.deepEqual(identity.git, { state: 'complete', commit: HEAD, dirty: true })
  fs.unlinkSync(path.join(root, 'extension/untracked.js'))
  assert.equal(captureSourceIdentity(root, { git }).fingerprint, edited.fingerprint)
})

test('source identity: stable order, paths, timestamps, and lockfile coverage', t => {
  const left = tree(t)
  const right = tree(t)
  const files = ['scripts/z.mjs', 'scripts/a.mjs', 'config/browser.patch.yml', 'packages/p/lib/index.js', 'e2e/fixtures/page.html', 'e2e/scenarios/check.mjs']
  for (const name of files) put(left, name, name)
  for (const name of [...files].reverse()) {
    const file = put(right, name, name)
    fs.utimesSync(file, new Date(0), new Date(0))
  }
  const first = captureSourceIdentity(left)
  assert.equal(first.fingerprint, captureSourceIdentity(right).fingerprint)
  assert.equal(first.fingerprint, captureSourceIdentity(left).fingerprint)
  for (const name of ['package.json', 'package-lock.json', ...files]) {
    const old = fs.readFileSync(path.join(left, name))
    put(left, name, 'changed')
    assert.notEqual(first.fingerprint, captureSourceIdentity(left).fingerprint, name)
    put(left, name, old)
  }
  fs.renameSync(path.join(left, 'scripts/a.mjs'), path.join(left, 'scripts/b.mjs'))
  assert.notEqual(first.fingerprint, captureSourceIdentity(left).fingerprint, 'relative paths are part of the identity')
})

test('source identity: runtime, private files and generated baselines are excluded, without exporting contents', t => {
  const root = tree(t)
  const before = captureSourceIdentity(root)
  const secret = 'PRIVATE_SENTINEL_NOT_FOR_LOGS'
  for (const name of [
    '.dsh-home/browser-agent/llm.patch.yml', '.git/private.json', 'logs/runtime.js',
    'node_modules/dependency/index.js', 'e2e/baselines/generated.json', 'docs/notes.md',
    'companion/logs/events.json', 'companion/.env', 'companion/.env.local',
    'companion/node_modules/dependency.js', 'extension/.git/objects/abc.js',
    'scripts/baselines/result.json', 'scripts/.dsh-home/session.json',
    'config/private.json', 'config/credentials.json', 'config/fcm-service-account.json',
    'config/api-key.txt', 'config/local.yml', 'config/private/anything.js',
  ]) put(root, name, secret)
  const after = captureSourceIdentity(root, { git: () => { throw new Error(secret) } })
  complete(after)
  assert.equal(after.fingerprint, before.fingerprint)
  assert.equal(after.files, before.files)
  assert.equal(after.bytes, before.bytes)
  assert.equal(JSON.stringify(after).includes(secret), false)
  assert.equal(JSON.stringify(after).includes(root), false)
  // These source modules must NOT be mistaken for private credential data.
  for (const name of ['companion/credentials.mjs', 'companion/settings.mjs', 'packages/p/lib/secret.js']) {
    const previous = captureSourceIdentity(root).fingerprint
    put(root, name)
    assert.notEqual(captureSourceIdentity(root).fingerprint, previous)
  }
})

test('source identity: links hash link text, not outside content, including scoped parents and dangling/cyclic links', t => {
  const root = tree(t)
  const outside = tree(t)
  put(outside, 'fixtures/private.html', 'do not read')
  fs.symlinkSync(outside, path.join(root, 'e2e'))
  fs.symlinkSync(outside, path.join(root, 'extension'))
  fs.symlinkSync(path.join(outside, 'package.json'), path.join(root, 'companion/outside.json'))
  fs.symlinkSync('missing.mjs', path.join(root, 'companion/dangling.mjs'))
  fs.symlinkSync('.', path.join(root, 'companion/cycle'))
  fs.symlinkSync('main.mjs', path.join(root, 'companion/internal.mjs'))
  const first = captureSourceIdentity(root)
  complete(first)
  assert.equal(first.symlinks, 6)
  put(outside, 'package.json', 'changed external content')
  put(outside, 'fixtures/private.html', 'changed external content')
  assert.equal(captureSourceIdentity(root).fingerprint, first.fingerprint)
  fs.unlinkSync(path.join(root, 'companion/dangling.mjs'))
  fs.symlinkSync('other-missing.mjs', path.join(root, 'companion/dangling.mjs'))
  assert.notEqual(captureSourceIdentity(root).fingerprint, first.fingerprint)
  assert.equal(JSON.stringify(first).includes(outside), false, 'link text is not exported')
})

test('source identity: an installed archive has a content identity even inside an unrelated checkout', t => {
  const parent = tree(t)
  fs.mkdirSync(path.join(parent, '.git'))
  const root = path.join(parent, 'archive')
  put(root, 'companion/main.mjs')
  put(root, 'package.json', '{}')
  const identity = captureSourceIdentity(root, { git: () => assert.fail('must not inspect the enclosing repository') })
  complete(identity)
  assert.deepEqual(identity.git, { state: 'unknown', commit: null, dirty: null })
})

test('source identity: missing Git executable leaves content identity operational', t => {
  const root = tree(t)
  fs.mkdirSync(path.join(root, '.git'))
  const identity = captureSourceIdentity(root, {
    git: (command, args, options) => spawnSync(command, args, { ...options, env: { ...options.env, PATH: path.join(root, 'no-executables') } }),
  })
  complete(identity)
  assert.deepEqual(identity.git, { state: 'unknown', commit: null, dirty: null })
})

test('source identity: Git inspection is bounded, shell-free, read-only and unknown on failure', t => {
  const root = tree(t)
  const clean = fakeGit(root)
  let calls = 0
  const identity = captureSourceIdentity(root, { git: (command, args, options) => {
    calls += 1
    assert.equal(command, 'git')
    assert.equal(options.shell, false)
    assert.equal(options.cwd, root)
    assert.equal(options.timeout, 1000)
    assert.equal(options.maxBuffer, 1024 * 1024)
    assert.equal(options.env.GIT_OPTIONAL_LOCKS, '0')
    assert.equal(options.env.GIT_DIR, undefined)
    assert.equal(args.includes('diff'), false)
    assert.equal(args.includes('config'), false)
    return clean(command, args)
  } })
  assert.equal(calls, 3)
  assert.deepEqual(identity.git, { state: 'complete', commit: HEAD, dirty: false })
  const failed = captureSourceIdentity(root, { git: (command, args, options) => args.includes('status')
    ? { status: 1, stdout: 'PRIVATE STATUS', stderr: 'PRIVATE ERROR' } : clean(command, args, options) })
  complete(failed)
  assert.deepEqual(failed.git, { state: 'unknown', commit: HEAD, dirty: null })
  assert.equal(JSON.stringify(failed).includes('PRIVATE'), false)
})

test('source identity: inspection and resource-limit failures never publish a partial digest', t => {
  const root = tree(t)
  for (const limits of [{ entries: 0 }, { depth: 0 }, { fileBytes: 1 }, { totalBytes: 1 }, { scanMs: 0 }]) {
    const identity = captureSourceIdentity(root, { limits })
    assert.equal(identity.state, 'unknown')
    assert.equal(identity.fingerprint, null)
    assert.match(identity.reason, /_LIMIT$/)
  }
  const missing = captureSourceIdentity(path.join(root, 'absent'))
  assert.equal(missing.state, 'unknown')
  assert.equal(missing.fingerprint, null)
  assert.equal(missing.reason, 'INSPECTION_FAILED')
  assert.ok(Object.isFrozen(SOURCE_IDENTITY_LIMITS))
})

test('source identity: unreadable source is unknown, not silently excluded', t => {
  if (process.getuid?.() === 0) return t.skip('root bypasses file permission checks')
  const root = tree(t)
  const file = path.join(root, 'companion/main.mjs')
  fs.chmodSync(file, 0)
  try {
    const identity = captureSourceIdentity(root)
    assert.equal(identity.state, 'unknown')
    assert.equal(identity.fingerprint, null)
    assert.equal(identity.reason, 'INSPECTION_FAILED')
  } finally { fs.chmodSync(file, 0o600) }
})

test('source identity: snapshots are deeply immutable and never update after later edits', t => {
  const root = tree(t)
  const snapshot = captureSourceIdentity(root, { git: fakeGit(root) })
  const saved = JSON.stringify(snapshot)
  assert.ok(Object.isFrozen(snapshot))
  assert.ok(Object.isFrozen(snapshot.git))
  assert.throws(() => { snapshot.fingerprint = 'replacement' }, TypeError)
  assert.throws(() => { snapshot.git.commit = 'replacement' }, TypeError)
  assert.throws(() => { delete snapshot.git.dirty }, TypeError)
  put(root, 'companion/main.mjs', 'new source')
  assert.notEqual(captureSourceIdentity(root).fingerprint, snapshot.fingerprint)
  assert.equal(JSON.stringify(snapshot), saved)
  assert.deepEqual(JSON.parse(saved), snapshot)
})

// Run the actual artifact-building consumers in a VM with fake browser/runtime
// dependencies. No setup process, browser, service, network or model can run.
for (const script of ['model-eval.mjs', 'run-e2e-gates.mjs']) {
  test(`source identity: ${script} artifacts retain their start snapshot and actual Browser value`, async t => {
    const root = tree(t)
    const output = path.join(root, 'artifact.json')
    const source = fs.readFileSync(path.join(ROOT, 'scripts', script), 'utf8')
    const isModel = script === 'model-eval.mjs'
    const start = source.indexOf(isModel ? 'function summarizeBatch(' : 'async function main()')
    const end = source.indexOf(isModel ? '// ---------------------------------------------------------------------------\n// Main' : '\nmain()\n', start)
    assert.ok(start >= 0 && end > start)
    let captures = 0
    let snapshot
    const stop = async () => {}
    const options = { json: output, repeat: 1, selected: [], keep: false }
    const bindings = {
      ...fs, ...path, ROOT: root, tmpdir: () => root, nowIso: () => 'synthetic-time', randomUUID: () => 'unit-save',
      process: { version: process.version, env: { CRAZYAGENT_API_KEY: 'synthetic' }, argv: [], stdout: { write() {} }, stderr: { write() {} } },
      captureSourceIdentity: target => { captures += 1; snapshot = captureSourceIdentity(target); return snapshot },
      startEdge: async () => {
        put(root, 'companion/main.mjs', 'changed after start')
        return { version: { Browser: 'Edg/157.synthetic' }, browser: { send: async () => {} }, child: { pid: 123 }, stop }
      },
      startFixtureServer: async () => ({ baseUrl: 'http://fixture.invalid', port: 17872, requests: [], close: stop }),
      freePort: async () => 12345, prepareDshHome: async () => {},
      DEFAULT_DSH_HOME: path.join(root, 'home'), BASELINES_DIR: root,
      startCompanion: async () => ({ stop }), makeRemote: () => ({}),
      routeDownloads: async () => {}, injectExtensionSettings: async () => {}, waitForRemoteReady: async () => {}, until: async () => {},
      PageController: class { async ensure() {} close() {} }, resolveRunEvents: () => null,
      safeRemoveTemp: () => {}, printSummary() {},
      parseCli: () => options, DOCS_PROFILE: path.join(root, 'forbidden'), EXCLUDED: [], SUITES: [], PREFERRED_FIXTURE_PORT: 17872,
      pad: (value, width) => String(value ?? '').padEnd(width),
    }
    const run = runInNewContext(`${source.slice(start, end)}\n${isModel ? 'runModelBatch' : 'main'}`, bindings)
    assert.equal(await (isModel ? run(options, []) : run()), 0)
    const artifact = JSON.parse(fs.readFileSync(output, 'utf8'))
    assert.equal(captures, 1, 'never recompute the start identity while saving')
    complete(snapshot)
    assert.deepEqual(artifact.sourceIdentity, snapshot)
    assert.equal(artifact.browser, 'Edg/157.synthetic')
    assert.equal(artifact.node, process.version)
    assert.notEqual(artifact.sourceIdentity.fingerprint, captureSourceIdentity(root).fingerprint)
  })
}

test('source identity: companion metadata captures the same frozen snapshot helper', () => {
  const source = fs.readFileSync(path.join(ROOT, 'companion/index.mjs'), 'utf8')
  assert.match(source, /import \{ captureSourceIdentity \} from '\.\/source-identity\.mjs'/)
  const meta = source.slice(source.indexOf('logStore = new LogStore({'), source.indexOf('await logStore.init()'))
  assert.match(meta, /meta: \{[\s\S]*sourceIdentity: captureSourceIdentity\(ROOT\)/)
  assert.equal((source.match(/captureSourceIdentity\(ROOT\)/g) ?? []).length, 1)
})
