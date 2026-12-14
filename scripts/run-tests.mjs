#!/usr/bin/env node
/**
 * Unified unit-test runner for crazyAgent.
 *
 *   node scripts/run-tests.mjs                          # full suite (default)
 *   node scripts/run-tests.mjs --suite docs             # one domain or layer suite
 *   node scripts/run-tests.mjs --suite docs,watcher     # combine suites
 *   node scripts/run-tests.mjs --changed                # git working tree + import graph
 *   node scripts/run-tests.mjs --changed --base main    # branch changes vs base + working tree
 *   node scripts/run-tests.mjs --files a.js,b.mjs       # explicit changed-file simulation
 *   node scripts/run-tests.mjs --list                   # list suites and file counts
 *   node scripts/run-tests.mjs --dry-run                # print selected files without running
 *
 * Any unknown/unmapped source change under companion/, extension/, or
 * packages/dsh-browser-extension/ fails closed by selecting that layer's suite.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, globSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const TEST_PATTERNS = Object.freeze([
  'companion/test/**/*.test.mjs',
  'extension/test/**/*.test.mjs',
  'packages/dsh-browser-extension/test/**/*.test.mjs',
])

const GRAPH_ROOTS = Object.freeze([
  'companion',
  'extension',
  'packages/dsh-browser-extension',
  'scripts',
])

const FULL_SUITE_MANIFESTS = new Set([
  'package.json',
  'package-lock.json',
  'packages/dsh-browser-extension/package.json',
])

const DIRECT_PASSTHROUGH_VALUE_FLAGS = new Set([
  '--test-reporter',
  '--test-reporter-destination',
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-concurrency',
  '--test-timeout',
  '--test-shard',
])

const DIRECT_PASSTHROUGH_BOOL_FLAGS = new Set([
  '--test-only',
  '--test-update-snapshots',
])

export const SUITES = Object.freeze({
  docs: Object.freeze({
    kind: 'domain',
    description: 'Google Docs executor, export parser, site-pack gating, and provider guidance/final-check tests',
    patterns: Object.freeze([
      'extension/test/docs/**/*.test.mjs',
      'packages/dsh-browser-extension/test/docs/**/*.test.mjs',
    ]),
  }),
  sheets: Object.freeze({
    kind: 'domain',
    description: 'Google Sheets & shared Google Workspace executor, CSV/XLSX parser, site-pack, and provider tool tests',
    patterns: Object.freeze([
      'extension/test/sheets/**/*.test.mjs',
      'packages/dsh-browser-extension/test/sheets/**/*.test.mjs',
    ]),
  }),
  targeting: Object.freeze({
    kind: 'domain',
    description: 'DOM/canvas targeting, labels, views, deltas, batch/expectation, and non-Docs actions',
    patterns: Object.freeze([
      'extension/test/targeting/**/*.test.mjs',
      'packages/dsh-browser-extension/test/views/**/*.test.mjs',
    ]),
  }),
  executor: Object.freeze({
    kind: 'domain',
    description: 'Side-panel/background executor, clipboard, files/downloads, batch, dialog, and resilience',
    patterns: Object.freeze([
      'extension/test/executor/**/*.test.mjs',
      'packages/dsh-browser-extension/test/files/**/*.test.mjs',
    ]),
  }),
  ui: Object.freeze({
    kind: 'domain',
    description: 'Side-panel UI presenters, providers, composer/slash, diary, updates, and watch/plan panels',
    patterns: Object.freeze([
      'extension/test/ui/**/*.test.mjs',
    ]),
  }),
  watcher: Object.freeze({
    kind: 'domain',
    description: 'Marathon switch, plan lifecycle, watch ledger/judge/steer, and panel watch/plan UI',
    patterns: Object.freeze([
      'companion/test/watcher/**/*.test.mjs',
      'packages/dsh-browser-extension/test/watcher/**/*.test.mjs',
      'extension/test/ui/plan-panel.test.mjs',
      'extension/test/ui/watch-row.test.mjs',
    ]),
  }),
  remote: Object.freeze({
    kind: 'domain',
    description: 'Remote HTTP/SSE/WS server, hub, history, push notifications, protocol fixtures, and UI turn cards',
    patterns: Object.freeze([
      'companion/test/remote/**/*.test.mjs',
      'extension/test/ui/remote-turn.test.mjs',
    ]),
  }),
  companion: Object.freeze({
    kind: 'domain',
    description: 'Companion runtime: session controller, bridge, OpenRouter/proxy, diary, settings, prompt, and updater',
    patterns: Object.freeze([
      'companion/test/runtime/**/*.test.mjs',
    ]),
  }),
  scripts: Object.freeze({
    kind: 'domain',
    description: 'Repository/doc invariants, failure/context-load/prune analyzers, and unit test runner tests',
    patterns: Object.freeze([
      'companion/test/scripts/**/*.test.mjs',
    ]),
  }),
  provider: Object.freeze({
    kind: 'layer',
    description: 'All DSH browser-extension provider unit tests',
    patterns: Object.freeze([
      'packages/dsh-browser-extension/test/**/*.test.mjs',
    ]),
  }),
  extension: Object.freeze({
    kind: 'layer',
    description: 'All Chrome/Edge extension unit tests',
    patterns: Object.freeze([
      'extension/test/**/*.test.mjs',
    ]),
  }),
  'companion-all': Object.freeze({
    kind: 'layer',
    description: 'All companion, watcher, remote, and script unit tests',
    patterns: Object.freeze([
      'companion/test/**/*.test.mjs',
    ]),
  }),
})

/**
 * Non-import contracts where tests read files by path, check repo invariants,
 * or exercise an entry module with no direct unit-test importer.
 */
export const EXPLICIT_RULES = Object.freeze([
  Object.freeze({
    id: 'agents-doc',
    description: 'AGENTS.md size, link, and docs/invariants indexing checks',
    match: file => file === 'AGENTS.md' || /^docs\/invariants\/[^/]+\.md$/u.test(file),
    tests: Object.freeze(['companion/test/scripts/agents-doc.test.mjs']),
  }),
  Object.freeze({
    id: 'remote-protocol',
    description: 'Committed Android remote-protocol fixture parity checks',
    match: file => file.startsWith('android/app/src/test/resources/remote-protocol/'),
    tests: Object.freeze(['companion/test/remote/remote-protocol-fixtures.test.mjs']),
  }),
  Object.freeze({
    id: 'watcher-corpus',
    description: 'Watcher evaluation corpus replay smoke test',
    match: file => file === 'scripts/watcher-eval.mjs' || file.startsWith('e2e/watch-corpus/'),
    tests: Object.freeze(['companion/test/watcher/watcher-eval-corpus.test.mjs']),
  }),
  Object.freeze({
    id: 'companion-entry',
    description: 'Companion entry wiring (covers runtime suite and source-identity check)',
    match: file => file === 'companion/index.mjs',
    tests: Object.freeze(['companion/test/runtime/source-identity.test.mjs']),
    suites: Object.freeze(['companion']),
  }),
  Object.freeze({
    id: 'session-controller-strings',
    description: 'Failure-analyzer assertions against companion/session-controller.mjs error literals',
    match: file => file === 'companion/session-controller.mjs',
    tests: Object.freeze(['companion/test/scripts/analyze-failures.test.mjs']),
  }),
  Object.freeze({
    id: 'eval-and-gate-scripts',
    description: 'VM harness/source-identity checks reading model-eval.mjs and run-e2e-gates.mjs',
    match: file => file === 'scripts/run-e2e-gates.mjs' || file === 'scripts/model-eval.mjs',
    tests: Object.freeze([
      'companion/test/scripts/analyze-failures.test.mjs',
      'companion/test/runtime/source-identity.test.mjs',
    ]),
  }),
  Object.freeze({
    id: 'extension-background',
    description: 'Extension service worker entry triggers background executor and self-update tests',
    match: file => file === 'extension/background.js',
    tests: Object.freeze([
      'extension/test/executor/background-executor.test.mjs',
      'extension/test/ui/self-update.test.mjs',
    ]),
  }),
  Object.freeze({
    id: 'extension-ui-shell',
    description: 'Side-panel shell/DOM/styles/manifest trigger UI unit tests',
    match: file => file === 'extension/sidepanel/app.js'
      || file === 'extension/sidepanel/index.html'
      || file === 'extension/sidepanel/style.css'
      || file === 'extension/sidepanel/markdown.js'
      || file === 'extension/manifest.json',
    suites: Object.freeze(['ui']),
  }),
  Object.freeze({
    id: 'run-tests',
    description: 'Unit test runner changes run its own invariant and selection tests',
    match: file => file === 'scripts/run-tests.mjs',
    tests: Object.freeze(['companion/test/scripts/run-tests.test.mjs']),
  }),
])

const UI_OR_STANDALONE_SCRIPTS = new Set([
  'scripts/analyze-latency.mjs',
  'scripts/bench.mjs',
  'scripts/c1-acceptance.mjs',
  'scripts/clean.mjs',
  'scripts/dev.mjs',
  'scripts/fake-ui.mjs',
  'scripts/log-probe.mjs',
  'scripts/marathon-independent-check.mjs',
  'scripts/print-system-prompt.mjs',
  'scripts/reload-midturn-accept.mjs',
  'scripts/setup.mjs',
  'scripts/ui-preview.mjs',
  'scripts/v1-lifecycle-check.mjs',
  'scripts/watch-fixtures-e2e.mjs',
  'scripts/watch-label.mjs',
])

function toPosix(filePath) {
  const normalized = sep === '/' ? filePath : filePath.split(sep).join('/')
  return normalized.replace(/^\.\//u, '').replace(/\/+$/u, '')
}

function normalizeRepoPath(filePath, root) {
  const trimmed = String(filePath ?? '').trim()
  if (!trimmed) throw new Error('file path cannot be empty')
  const rel = isAbsolute(trimmed) ? relative(root, trimmed) : trimmed
  return toPosix(rel)
}

function parseListItems(raw, flag) {
  const items = String(raw ?? '').split(',').map(part => part.trim()).filter(Boolean)
  if (items.length === 0) throw new Error(`${flag} requires at least one non-empty value`)
  return items
}

/** Parse CLI flags into runner mode, suite/file filters, and `node --test` passthrough args. */
export function parseCli(argv, root = DEFAULT_ROOT) {
  const options = {
    suites: [],
    changed: false,
    base: null,
    files: [],
    list: false,
    dryRun: false,
    help: false,
    passthrough: [],
  }
  const tokens = [...argv]
  const takeValue = (index, flag, inlineValue, { allowDash = false } = {}) => {
    if (inlineValue !== undefined) {
      if (inlineValue === '') throw new Error(`${flag} requires a value`)
      return { value: inlineValue, nextIndex: index }
    }
    const next = tokens[index + 1]
    if (next === undefined || next === '--' || (!allowDash && next.startsWith('-'))) {
      throw new Error(`${flag} requires a value`)
    }
    return { value: next, nextIndex: index + 1 }
  }

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === '--') {
      options.passthrough.push(...tokens.slice(i + 1))
      break
    }
    if (token === '--help' || token === '-h') {
      options.help = true
      continue
    }
    if (token === '--list') {
      options.list = true
      continue
    }
    if (token === '--dry-run') {
      options.dryRun = true
      continue
    }
    if (token === '--changed') {
      options.changed = true
      continue
    }
    const eqIndex = token.indexOf('=')
    const flag = eqIndex >= 0 ? token.slice(0, eqIndex) : token
    const inlineValue = eqIndex >= 0 ? token.slice(eqIndex + 1) : undefined

    if (flag === '--suite') {
      const { value, nextIndex } = takeValue(i, flag, inlineValue)
      i = nextIndex
      for (const name of parseListItems(value, flag)) {
        if (!Object.hasOwn(SUITES, name)) {
          throw new Error(`unknown suite "${name}" (see --list)`)
        }
        if (!options.suites.includes(name)) options.suites.push(name)
      }
      continue
    }
    if (flag === '--base') {
      const { value, nextIndex } = takeValue(i, flag, inlineValue)
      i = nextIndex
      options.base = value
      continue
    }
    if (flag === '--files') {
      const { value, nextIndex } = takeValue(i, flag, inlineValue)
      i = nextIndex
      for (const item of parseListItems(value, flag)) {
        const normalized = normalizeRepoPath(item, root)
        if (!options.files.includes(normalized)) options.files.push(normalized)
      }
      continue
    }
    if (DIRECT_PASSTHROUGH_BOOL_FLAGS.has(token)) {
      options.passthrough.push(token)
      continue
    }
    if (DIRECT_PASSTHROUGH_VALUE_FLAGS.has(flag)) {
      const allowDash = flag === '--test-name-pattern' || flag === '--test-skip-pattern'
      const { value, nextIndex } = takeValue(i, flag, inlineValue, { allowDash })
      i = nextIndex
      options.passthrough.push(inlineValue !== undefined ? `${flag}=${value}` : flag, ...(inlineValue !== undefined ? [] : [value]))
      continue
    }
    throw new Error(`unknown argument ${token} (see --help)`)
  }

  if (options.suites.length > 0 && options.changed) {
    throw new Error('--suite cannot be combined with --changed')
  }
  if (options.suites.length > 0 && options.files.length > 0) {
    throw new Error('--suite cannot be combined with --files')
  }
  if (options.changed && options.files.length > 0) {
    throw new Error('--changed cannot be combined with --files')
  }
  if (options.base !== null && !options.changed) {
    throw new Error('--base requires --changed')
  }
  return options
}

function globRepoFiles(patterns, root = DEFAULT_ROOT) {
  const matched = new Set()
  for (const pattern of patterns) {
    for (const entry of globSync(pattern, { cwd: root })) {
      matched.add(toPosix(entry))
    }
  }
  return [...matched].sort()
}

/** Discover all unit test files across companion, extension, and provider test roots. */
export function discoverAllTestFiles(root = DEFAULT_ROOT) {
  return globRepoFiles(TEST_PATTERNS, root)
}

/** Resolve one or more named suites from `SUITES` to sorted unique repo-relative test paths. */
export function resolveSuiteFiles(suiteNames, root = DEFAULT_ROOT) {
  const list = Array.isArray(suiteNames) ? suiteNames : [suiteNames]
  const patterns = []
  for (const name of list) {
    const suite = SUITES[name]
    if (!suite) throw new Error(`unknown suite "${name}" (see --list)`)
    patterns.push(...suite.patterns)
  }
  return globRepoFiles(patterns, root)
}

function collectJsFiles(root) {
  const files = []
  const walk = relDir => {
    const absDir = join(root, relDir)
    if (!existsSync(absDir)) return
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'logs' || entry.name.startsWith('.')) continue
      const rel = toPosix(join(relDir, entry.name))
      if (entry.isDirectory()) walk(rel)
      else if (entry.isFile() && /\.(?:m?js)$/u.test(entry.name)) files.push(rel)
    }
  }
  for (const top of GRAPH_ROOTS) walk(top)
  return files.sort()
}

function stripCommentLines(source) {
  return source
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/^\s*\/\*.*$/gm, '')
    .replace(/^\s*\*.*$/gm, '')
}

function extractRelativeSpecifiers(source) {
  const cleaned = stripCommentLines(source)
  const specifiers = new Set()
  const patterns = [
    /(?:^|[\s;{}(),])(?:import|export)\s+(?:[^'"`]*?\s+from\s+)?['"](\.[^'"]+)['"]/gm,
    /(?:^|[^\w$.])import\s*\(\s*['"](\.[^'"]+)['"]\s*\)/gm,
    /new\s+URL\s*\(\s*['"](\.[^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/gm,
  ]
  for (const pattern of patterns) {
    for (const match of cleaned.matchAll(pattern)) {
      specifiers.add(match[1])
    }
  }
  return [...specifiers]
}

/** Build static import/URL dependency maps across companion, extension, provider, and scripts. */
export function buildDependencyGraph(root = DEFAULT_ROOT) {
  const files = collectJsFiles(root)
  const importsOf = new Map()
  const importedBy = new Map()
  for (const file of files) {
    const absFile = join(root, file)
    const dir = dirname(absFile)
    const source = readFileSync(absFile, 'utf8')
    const deps = new Set()
    for (const spec of extractRelativeSpecifiers(source)) {
      const targetAbs = resolve(dir, spec)
      if (!existsSync(targetAbs) || !statSync(targetAbs).isFile()) continue
      const rel = toPosix(relative(root, targetAbs))
      if (rel.startsWith('..')) continue
      deps.add(rel)
      if (!importedBy.has(rel)) importedBy.set(rel, new Set())
      importedBy.get(rel).add(file)
    }
    importsOf.set(file, deps)
  }
  return { files, importsOf, importedBy }
}

function isUnderTestRoot(file) {
  return file.startsWith('companion/test/')
    || file.startsWith('extension/test/')
    || file.startsWith('packages/dsh-browser-extension/test/')
}

function isNoUnitTestZone(file, hints) {
  if (/^[^/]+\.md$/u.test(file) && file !== 'AGENTS.md') return 'non-invariant root markdown'
  if (file.startsWith('docs/') && !/^docs\/invariants\/[^/]+\.md$/u.test(file)) return 'non-invariant docs'
  if (file.startsWith('e2e/') && !file.startsWith('e2e/watch-corpus/')) return 'e2e fixture/baseline/scenario asset'
  if (/^scripts\/edge-.*-e2e\.mjs$/u.test(file) || UI_OR_STANDALONE_SCRIPTS.has(file)) return 'standalone/e2e script'
  if (file.startsWith('android/') && !file.startsWith('android/app/src/test/resources/remote-protocol/')) {
    hints.add('android/ changed; run `cd android && ./gradlew testDebugUnitTest lintDebug`')
    return 'Android source/resources'
  }
  if (
    file.startsWith('.github/')
    || file === '.gitignore'
    || file.startsWith('config/')
    || file.startsWith('extension/icons/')
    || file.startsWith('logs/')
  ) {
    return 'repo config/assets'
  }
  return null
}

function layerFallbackSuite(file) {
  if (file.startsWith('companion/')) return 'companion-all'
  if (file.startsWith('extension/')) return 'extension'
  if (file.startsWith('packages/dsh-browser-extension/')) return 'provider'
  return null
}

function collectGraphDependents(startFile, importedBy, allTestSet) {
  const seen = new Set([startFile])
  const queue = [startFile]
  const tests = new Set()
  while (queue.length > 0) {
    const current = queue.shift()
    if (allTestSet.has(current)) tests.add(current)
    for (const parent of importedBy.get(current) ?? []) {
      if (!seen.has(parent)) {
        seen.add(parent)
        queue.push(parent)
      }
    }
  }
  return [...tests].sort()
}

/**
 * Map changed repo-relative file paths to affected unit test files, fail-closed fallbacks,
 * per-file selection reasons, and optional cross-runtime hints (e.g. Android Gradle).
 */
export function selectAffectedTests(changedFiles, {
  root = DEFAULT_ROOT,
  allTestFiles = discoverAllTestFiles(root),
  graph = buildDependencyGraph(root),
  suiteResolver = name => resolveSuiteFiles([name], root),
} = {}) {
  const allTestSet = new Set(allTestFiles)
  const selected = new Set()
  const reasons = []
  const hints = new Set()
  let fullSuiteReason = null

  const normalizedFiles = [...new Set(changedFiles.map(f => normalizeRepoPath(f, root)))].sort()

  for (const file of normalizedFiles) {
    if (FULL_SUITE_MANIFESTS.has(file)) {
      fullSuiteReason = `shared manifest (${file})`
      for (const t of allTestFiles) selected.add(t)
      reasons.push({ file, kind: 'full', detail: fullSuiteReason, tests: allTestFiles.length })
      continue
    }

    if (file.endsWith('.test.mjs') && isUnderTestRoot(file)) {
      if (allTestSet.has(file)) {
        selected.add(file)
        reasons.push({ file, kind: 'direct', detail: 'direct test file', tests: 1 })
      } else {
        reasons.push({ file, kind: 'deleted-test', detail: 'deleted test file (skipped)', tests: 0 })
      }
      continue
    }

    const perFileTests = new Set()
    const matchedNotes = []

    for (const rule of EXPLICIT_RULES) {
      if (!rule.match(file)) continue
      matchedNotes.push(rule.id)
      for (const testPath of rule.tests ?? []) {
        if (allTestSet.has(testPath)) perFileTests.add(testPath)
      }
      for (const suiteName of rule.suites ?? []) {
        for (const testPath of suiteResolver(suiteName)) perFileTests.add(testPath)
      }
    }

    const graphHits = collectGraphDependents(file, graph.importedBy, allTestSet)
    for (const hit of graphHits) perFileTests.add(hit)
    if (graphHits.length > 0) matchedNotes.push(`import-graph(${graphHits.length})`)

    if (matchedNotes.length > 0) {
      for (const t of perFileTests) selected.add(t)
      reasons.push({ file, kind: 'matched', detail: matchedNotes.join(' + '), tests: perFileTests.size })
      continue
    }

    const nonUnitReason = isNoUnitTestZone(file, hints)
    if (nonUnitReason !== null) {
      reasons.push({ file, kind: 'ignored', detail: nonUnitReason, tests: 0 })
      continue
    }

    const fallbackSuite = layerFallbackSuite(file)
    if (fallbackSuite) {
      const suiteTests = suiteResolver(fallbackSuite)
      for (const t of suiteTests) selected.add(t)
      reasons.push({
        file,
        kind: 'fallback',
        detail: `unmapped source under layer -> suite "${fallbackSuite}"`,
        tests: suiteTests.length,
      })
      continue
    }

    // Fail closed for any unknown top-level file outside mapped source/docs/e2e/android trees.
    fullSuiteReason = `unmapped repo file (${file})`
    for (const t of allTestFiles) selected.add(t)
    reasons.push({ file, kind: 'fallback-all', detail: fullSuiteReason, tests: allTestFiles.length })
  }

  return {
    tests: [...selected].sort(),
    reasons,
    hints: [...hints].sort(),
    fullSuiteReason,
  }
}

function splitNullPaths(buffer) {
  return buffer.toString('utf8').split('\0').filter(Boolean).map(toPosix)
}

function gitRaw(args, root) {
  return execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
}

/** Collect changed and untracked repo-relative paths via `git ... -z`. */
export function getChangedFiles(root = DEFAULT_ROOT, { base = null } = {}) {
  try {
    const inside = gitRaw(['rev-parse', '--is-inside-work-tree'], root).toString('utf8').trim()
    if (inside !== 'true') return { inGitRepo: false, files: [] }
  } catch {
    return { inGitRepo: false, files: [] }
  }

  if (base !== null) {
    try {
      gitRaw(['rev-parse', '--verify', '--quiet', `${base}^{commit}`], root)
    } catch {
      throw new Error(`invalid --base ref "${base}"`)
    }
  }

  const changed = new Set()
  const addFrom = args => {
    for (const file of splitNullPaths(gitRaw(args, root))) changed.add(file)
  }

  addFrom(['diff', '--name-only', '--no-renames', '-z', '--diff-filter=ACMRTUXBD'])
  addFrom(['diff', '--cached', '--name-only', '--no-renames', '-z', '--diff-filter=ACMRTUXBD'])
  addFrom(['ls-files', '--others', '--exclude-standard', '-z'])
  if (base !== null) {
    addFrom(['diff', '--name-only', '--no-renames', '-z', '--diff-filter=ACMRTUXBD', `${base}...HEAD`])
  }

  return { inGitRepo: true, files: [...changed].sort() }
}

function printHelp() {
  process.stdout.write(`crazyAgent unit test runner

Usage:
  node scripts/run-tests.mjs [options] [-- <node --test args>]

Options:
  --suite <name[,name]>   Run one or more named suites (repeatable; see --list)
  --changed               Run tests affected by git working tree changes
  --base <ref>            Include committed branch diff <ref>...HEAD with --changed
  --files <path[,path]>   Run tests affected by explicit repo-relative paths
  --list                  List available domain and layer suites with file counts
  --dry-run               Print selection summary and files without running node --test
  -h, --help              Show this help
`)
}

function printSuites(root) {
  const all = discoverAllTestFiles(root)
  process.stdout.write(`crazyAgent unit test suites (total unique files: ${all.length})\n\n`)
  for (const kind of ['domain', 'layer']) {
    process.stdout.write(`${kind === 'domain' ? 'Domain suites' : 'Layer suites'}:\n`)
    for (const [name, suite] of Object.entries(SUITES)) {
      if (suite.kind !== kind) continue
      const count = resolveSuiteFiles([name], root).length
      process.stdout.write(`  ${name.padEnd(14)} ${String(count).padStart(3)} files  ${suite.description}\n`)
    }
    process.stdout.write('\n')
  }
}

function printSelectionDetails(reasons, hints, files, dryRun) {
  if (reasons.length > 0) {
    process.stdout.write('Selection mapping:\n')
    for (const entry of reasons) {
      process.stdout.write(`  [${entry.kind}] ${entry.file} -> ${entry.detail}\n`)
    }
  }
  for (const hint of hints) {
    process.stdout.write(`Hint: ${hint}\n`)
  }
  if (dryRun) {
    process.stdout.write(`Selected files (${files.length}):\n`)
    for (const file of files) process.stdout.write(`  ${file}\n`)
  }
}

export function main(argv = process.argv.slice(2), root = DEFAULT_ROOT) {
  const options = parseCli(argv, root)
  if (options.help) {
    printHelp()
    return 0
  }
  if (options.list) {
    printSuites(root)
    return 0
  }

  const allTests = discoverAllTestFiles(root)
  let selectedFiles = allTests
  let modeLabel = 'all suites'
  let reasons = []
  let hints = []

  if (options.suites.length > 0) {
    selectedFiles = resolveSuiteFiles(options.suites, root)
    modeLabel = `suite ${options.suites.join(',')}`
  } else if (options.changed || options.files.length > 0) {
    let inputFiles = options.files
    if (options.changed) {
      const gitState = getChangedFiles(root, { base: options.base })
      if (!gitState.inGitRepo) {
        process.stderr.write('run-tests: not inside a git repository; failing closed to full suite\n')
        inputFiles = []
        modeLabel = 'changed (no git repo fallback -> all)'
      } else {
        inputFiles = gitState.files
        modeLabel = options.base ? `changed vs ${options.base}` : 'changed'
      }
      if (gitState.inGitRepo) {
        const result = selectAffectedTests(inputFiles, { root, allTestFiles: allTests })
        selectedFiles = result.tests
        reasons = result.reasons
        hints = result.hints
      }
    } else {
      modeLabel = `files (${inputFiles.length})`
      const result = selectAffectedTests(inputFiles, { root, allTestFiles: allTests })
      selectedFiles = result.tests
      reasons = result.reasons
      hints = result.hints
    }
  }

  process.stdout.write(`Running ${selectedFiles.length}/${allTests.length} unit test files (${modeLabel})\n`)
  if (options.dryRun || selectedFiles.length === 0) {
    printSelectionDetails(reasons, hints, selectedFiles, options.dryRun)
    if (selectedFiles.length === 0) {
      process.stdout.write('No affected Node unit tests to run.\n')
    }
    return 0
  }

  if (hints.length > 0) {
    for (const hint of hints) process.stdout.write(`Hint: ${hint}\n`)
  }

  const child = spawnSync(
    process.execPath,
    ['--test', ...options.passthrough, ...selectedFiles],
    { cwd: root, stdio: 'inherit' },
  )
  if (child.error) throw child.error
  return child.status ?? 1
}

const isEntrypoint = process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])
if (isEntrypoint) {
  process.stdout.on('error', error => {
    if (error.code === 'EPIPE') process.exit(0)
    throw error
  })
  try {
    process.exitCode = main()
  } catch (error) {
    process.stderr.write(`run-tests: ${error.message}\n`)
    process.exitCode = 1
  }
}
