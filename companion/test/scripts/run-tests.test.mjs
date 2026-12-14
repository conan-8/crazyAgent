import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildDependencyGraph,
  discoverAllTestFiles,
  EXPLICIT_RULES,
  getChangedFiles,
  parseCli,
  resolveSuiteFiles,
  selectAffectedTests,
  SUITES,
} from '../../../scripts/run-tests.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const SCRIPT = join(ROOT, 'scripts', 'run-tests.mjs')

const allTestFiles = discoverAllTestFiles(ROOT)
const graph = buildDependencyGraph(ROOT)
const suiteResolver = name => resolveSuiteFiles([name], ROOT)

test('unit test directories keep tests in domain subdirectories rather than flat roots', () => {
  for (const dir of ['companion/test', 'extension/test', 'packages/dsh-browser-extension/test']) {
    const flatTests = readdirSync(join(ROOT, dir)).filter(name => name.endsWith('.test.mjs'))
    assert.deepEqual(flatTests, [], `${dir} must not have flat *.test.mjs files`)
  }
})

test('SUITES covers every unit test file with valid non-empty suites and valid EXPLICIT_RULES', () => {
  const union = new Set()
  for (const [name, suite] of Object.entries(SUITES)) {
    const files = resolveSuiteFiles([name], ROOT)
    assert.ok(files.length > 0, `suite "${name}" (${suite.kind}) must resolve at least one test`)
    for (const file of files) {
      assert.ok(existsSync(join(ROOT, file)), `missing suite file: ${file}`)
      union.add(file)
    }
  }
  assert.deepEqual([...union].sort(), allTestFiles, 'union of SUITES must equal all discovered unit tests')

  for (const rule of EXPLICIT_RULES) {
    for (const testPath of rule.tests ?? []) {
      assert.ok(existsSync(join(ROOT, testPath)) && statSync(join(ROOT, testPath)).isFile(), `EXPLICIT_RULES[${rule.id}] missing test: ${testPath}`)
      assert.ok(allTestFiles.includes(testPath), `EXPLICIT_RULES[${rule.id}] not in discovered tests: ${testPath}`)
    }
    for (const suiteName of rule.suites ?? []) {
      assert.ok(Object.hasOwn(SUITES, suiteName), `EXPLICIT_RULES[${rule.id}] references unknown suite: ${suiteName}`)
    }
  }
})

test('parseCli supports default, suites, changed/base, files, passthrough args, and rejects conflicts', () => {
  assert.deepEqual(parseCli([], ROOT), {
    suites: [],
    changed: false,
    base: null,
    files: [],
    list: false,
    dryRun: false,
    help: false,
    passthrough: [],
  })

  assert.deepEqual(parseCli(['--suite', 'docs,watcher', '--suite=ui'], ROOT).suites, ['docs', 'watcher', 'ui'])
  assert.deepEqual(parseCli(['--changed', '--base', 'main', '--dry-run'], ROOT), {
    suites: [],
    changed: true,
    base: 'main',
    files: [],
    list: false,
    dryRun: true,
    help: false,
    passthrough: [],
  })
  assert.deepEqual(parseCli(['--files', 'companion/bridge.mjs,extension/sidepanel/watch-row.js'], ROOT).files, [
    'companion/bridge.mjs',
    'extension/sidepanel/watch-row.js',
  ])
  assert.deepEqual(parseCli(['--test-reporter=dot', '--test-only', '--', '--test-name-pattern', 'foo'], ROOT).passthrough, [
    '--test-reporter=dot',
    '--test-only',
    '--test-name-pattern',
    'foo',
  ])
  assert.deepEqual(parseCli(['--test-name-pattern', '-negated'], ROOT).passthrough, [
    '--test-name-pattern',
    '-negated',
  ])

  assert.throws(() => parseCli(['--suite', 'does-not-exist'], ROOT), /unknown suite/u)
  assert.throws(() => parseCli(['--suite', 'docs', '--changed'], ROOT), /cannot be combined/u)
  assert.throws(() => parseCli(['--suite', 'docs', '--files', 'README.md'], ROOT), /cannot be combined/u)
  assert.throws(() => parseCli(['--changed', '--files', 'README.md'], ROOT), /cannot be combined/u)
  assert.throws(() => parseCli(['--base', 'main'], ROOT), /--base requires --changed/u)
})

test('selectAffectedTests narrows direct tests, isolated modules, and watcher dependents accurately', () => {
  const select = files => selectAffectedTests(files, { root: ROOT, allTestFiles, graph, suiteResolver })

  assert.deepEqual(select(['extension/test/ui/watch-row.test.mjs']).tests, ['extension/test/ui/watch-row.test.mjs'])
  assert.deepEqual(select(['extension/sidepanel/watch-row.js']).tests, ['extension/test/ui/watch-row.test.mjs'])

  const judgeResult = select(['companion/watch-judge.mjs'])
  assert.ok(judgeResult.tests.includes('companion/test/watcher/watch-judge.test.mjs'))
  assert.ok(judgeResult.tests.includes('companion/test/runtime/session-controller.test.mjs'))
  assert.ok(judgeResult.tests.includes('companion/test/runtime/decision-client.test.mjs'))
  assert.ok(!judgeResult.tests.some(t => t.startsWith('extension/test/docs/')))
  assert.ok(!judgeResult.tests.includes('extension/test/ui/providers.test.mjs'))
})

test('selectAffectedTests enforces non-import contracts, shared harnesses, and cross-package URL parity', () => {
  const select = files => selectAffectedTests(files, { root: ROOT, allTestFiles, graph, suiteResolver })

  assert.deepEqual(select(['AGENTS.md']).tests, ['companion/test/scripts/agents-doc.test.mjs'])
  assert.deepEqual(select(['docs/invariants/google-docs.md']).tests, ['companion/test/scripts/agents-doc.test.mjs'])
  assert.deepEqual(select(['android/app/src/test/resources/remote-protocol/lifecycle.json']).tests, [
    'companion/test/remote/remote-protocol-fixtures.test.mjs',
  ])

  const uiShell = select(['extension/sidepanel/app.js', 'extension/sidepanel/style.css'])
  assert.deepEqual(uiShell.tests, suiteResolver('ui'))

  const companionEntry = select(['companion/index.mjs'])
  assert.ok(companionEntry.tests.includes('companion/test/runtime/source-identity.test.mjs'))
  for (const runtimeTest of suiteResolver('companion')) {
    assert.ok(companionEntry.tests.includes(runtimeTest), `missing companion test ${runtimeTest}`)
  }

  const controllerResult = select(['companion/session-controller.mjs'])
  assert.ok(controllerResult.tests.includes('companion/test/scripts/analyze-failures.test.mjs'))
  assert.ok(controllerResult.tests.includes('packages/dsh-browser-extension/test/runtime/tools-guards-and-retries.test.mjs'))
  assert.ok(!controllerResult.tests.includes('packages/dsh-browser-extension/test/docs/tools-docs.test.mjs'))

  const expectParity = select(['packages/dsh-browser-extension/lib/action-expect.js'])
  assert.ok(expectParity.tests.includes('extension/test/targeting/action-expect-parity.test.mjs'))

  const harness = select(['packages/dsh-browser-extension/test/provider-harness.mjs'])
  assert.deepEqual(harness.tests, [
    'packages/dsh-browser-extension/test/docs/tools-docs.test.mjs',
    'packages/dsh-browser-extension/test/files/tools-clipboard.test.mjs',
    'packages/dsh-browser-extension/test/runtime/task-anchor-provider.test.mjs',
    'packages/dsh-browser-extension/test/runtime/tools-core.test.mjs',
    'packages/dsh-browser-extension/test/runtime/tools-guards-and-retries.test.mjs',
    'packages/dsh-browser-extension/test/sheets/sheets-final-check.test.mjs',
    'packages/dsh-browser-extension/test/sheets/tools-sheets.test.mjs',
    'packages/dsh-browser-extension/test/views/tools-actions.test.mjs',
    'packages/dsh-browser-extension/test/views/tools-batch-and-expect.test.mjs',
    'packages/dsh-browser-extension/test/views/tools-views.test.mjs',
  ])

  assert.deepEqual(select(['package.json']).tests, allTestFiles)
})

test('selectAffectedTests ignores docs/android-only edits, hints Android checks, and fails closed on unknown files', () => {
  const select = files => selectAffectedTests(files, { root: ROOT, allTestFiles, graph, suiteResolver })

  const docsOnly = select(['README.md', 'docs/STATUS.md'])
  assert.deepEqual(docsOnly.tests, [])
  assert.deepEqual(docsOnly.hints, [])

  const androidOnly = select(['android/app/src/main/java/dev/crazyagent/remote/MainActivity.kt'])
  assert.deepEqual(androidOnly.tests, [])
  assert.equal(androidOnly.hints.length, 1)
  assert.match(androidOnly.hints[0], /gradlew testDebugUnitTest lintDebug/u)

  const unmappedExtension = select(['extension/sidepanel/brand-new-module.js'])
  assert.deepEqual(unmappedExtension.tests, suiteResolver('extension'))

  const deletedTest = select(['extension/test/ui/removed.test.mjs'])
  assert.deepEqual(deletedTest.tests, [])
  assert.equal(deletedTest.reasons[0].kind, 'deleted-test')
})

test('getChangedFiles fails closed outside git, rejects bad --base refs, and CLI runs cleanly', t => {
  const nonGitDir = mkdtempSync(join(tmpdir(), 'crazyagent-nongit-'))
  t.after(() => rmSync(nonGitDir, { recursive: true, force: true }))
  assert.deepEqual(getChangedFiles(nonGitDir), { inGitRepo: false, files: [] })
  assert.throws(() => getChangedFiles(ROOT, { base: 'nonexistent-ref-xyz-123' }), /invalid --base ref/u)

  const listOut = execFileSync(process.execPath, [SCRIPT, '--list'], { cwd: ROOT, encoding: 'utf8' })
  assert.match(listOut, /Domain suites:/u)
  assert.match(listOut, /Layer suites:/u)

  const dryOut = execFileSync(process.execPath, [SCRIPT, '--files', 'extension/sidepanel/watch-row.js', '--dry-run'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  assert.match(dryOut, /Running 1\/\d+ unit test files/u)
  assert.match(dryOut, /extension\/test\/ui\/watch-row\.test\.mjs/u)
})
