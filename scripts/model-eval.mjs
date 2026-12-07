#!/usr/bin/env node
/**
 * Real-model scenario harness (retired work plan, Track A / A1, archived in docs/HISTORY.md).
 *
 * One command runs a named scenario N times with a real model against an
 * isolated browser, an isolated companion and an isolated DSH home, then
 * reports pass/partial/fail from an independent check plus wall time, model
 * steps, tool calls, failed calls, dead-step retries (Q4), token usage and
 * the model's own final text.
 *
 * Isolation rules (AGENTS.md):
 *   - a fresh Edge profile with the unpacked extension, loaded in this process;
 *   - a second companion on free ports with its own `.dsh-home`;
 *   - a fixture server the checker can read without asking the agent;
 *   - it never touches the running service (17871/17873), the user's normal
 *     Edge profile, the user's real `.dsh-home`, or any recorded token file.
 *
 * The model key comes only from `CRAZYAGENT_API_KEY` in the environment. The
 * harness never reads `.dsh-home/browser-agent/api-key` and never prints a key.
 *
 * Usage:
 *   node scripts/model-eval.mjs --list
 *   node scripts/model-eval.mjs --self-test              # no model, no companion
 *   CRAZYAGENT_API_KEY=... node scripts/model-eval.mjs --scenario click-once --repeat 3
 *   CRAZYAGENT_API_KEY=... node scripts/model-eval.mjs --scenario all --repeat 5
 *
 * Flags: --scenario <name> (repeatable), --repeat <n>, --self-test, --list,
 *        --max-turn-seconds <n>, --max-total-tokens <n>, --json <path>,
 *        --label <name>, --headed, --keep, --dsh-home <path>, --reset-dsh-home,
 *        --model <id>, --effort <level>, --plan, --marathon, --acceptance, --verbose, --help
 *
 * Scenario contract (e2e/scenarios/<name>.mjs):
 *   export const name; export const fixture; export const prompt;
 *   export const maxTurnSeconds?; export async function setup?(ctx);
 *   export async function check(ctx);      // -> {status,reasons,evidence}
 *   export async function tamper?(ctx);    // used by --self-test: must not pass
 *   export async function solve?(ctx);     // used by --self-test: must pass
 *   export const followUp?;                // {text, maxTurnSeconds?}: M2 multi-turn
 *   export async function stopWhen?(ctx);  // with followUp: polled every 250ms during
 *                                          // turn 1; true -> POST /stop (deterministic)
 *   export async function verifyBetweenTurns?(state, ctx); // with followUp: {ok,reasons,evidence}
 *                                          // on the between-turn GET /state; !ok -> void+retry
 *
 * ctx = {
 *   fixtureUrl(path), crossOriginUrl(path), currentUrl(), evaluate(expression),
 *   evaluateFrame(urlPart, expression), navigateFixture(path), requests(),
 *   resetRequests(), downloadsDir, downloads(), cdp(method, params), turn
 * }
 * `check` must read independent ground truth: page state through the harness's
 * own CDP connection, or the fixture server request log. It never sees tool
 * results and must not trust the agent's final text as proof.
 *
 * A direct-model eval: it does not replace a real-sidebar acceptance run.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import WebSocket from 'ws'
import { DEAD_TURN_ERRORS } from './analyze-failures.mjs'
import { captureSourceIdentity } from '../companion/source-identity.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const FIXTURES_DIR = join(ROOT, 'e2e', 'fixtures')
const SCENARIOS_DIR = join(ROOT, 'e2e', 'scenarios')
const BASELINES_DIR = join(ROOT, 'e2e', 'baselines')
const EXTENSION_DIR = join(ROOT, 'extension')
const COMPANION_ENTRY = join(ROOT, 'companion', 'index.mjs')
const SETUP_ENTRY = join(ROOT, 'scripts', 'setup.mjs')
const EDGE_BIN = process.env.EDGE_BIN ?? 'microsoft-edge'
export const DEFAULT_MODEL = 'deepseek/deepseek-v4.1-flash-1017'
export const DEFAULT_EFFORT = 'medium'
const DEFAULT_DSH_HOME = join(tmpdir(), 'crazyagent-model-eval', 'dsh-home')
const EXTENSION_ID = (() => {
  const hex = createHash('sha256').update(EXTENSION_DIR).digest('hex').slice(0, 32)
  return [...hex].map(char => String.fromCharCode(97 + parseInt(char, 16))).join('')
})()

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
export const nowIso = () => new Date().toISOString()
const fmtMs = ms => (ms === null || ms === undefined ? '-' : ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`)
const clip = (value, max = 300) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

class ApiError extends Error {
  constructor(status, body) {
    const detail = body?.error?.message ?? body?.error?.code ?? JSON.stringify(body ?? {}).slice(0, 200)
    super(`${status} ${detail}`)
    this.name = 'ApiError'
    this.status = status
    this.body = body
  }
}

/**
 * Poll `predicate` until it returns a truthy value.
 * @template T
 * @param {string} what
 * @param {() => Promise<T>} predicate
 * @param {number} [timeoutMs]
 * @param {number} [intervalMs]
 * @returns {Promise<T>}
 */
export async function until(what, predicate, timeoutMs = 15_000, intervalMs = 150) {
  const started = Date.now()
  let lastError
  for (;;) {
    try {
      const value = await predicate()
      if (value) return value
    } catch (error) {
      if (error instanceof ApiError) throw error
      lastError = error
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}${lastError ? ` (last error: ${lastError.message})` : ''}`)
    }
    await sleep(intervalMs)
  }
}

/** @returns {Promise<number>} */
export async function freePort() {
  const server = createNetServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

/** @param {string} url @param {RequestInit} [options] */
async function fetchJson(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(10_000) })
  const text = await response.text()
  let body = null
  try { body = text ? JSON.parse(text) : null } catch { body = text }
  if (!response.ok) throw new ApiError(response.status, body)
  return body
}

function newestRunDir(logsRoot) {
  if (!existsSync(logsRoot)) return null
  const dirs = readdirSync(logsRoot)
    .filter(name => name.startsWith('run-'))
    .map(name => join(logsRoot, name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  return dirs[0] ?? null
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseCli(argv) {
  const options = {
    scenarios: [],
    repeat: 1,
    selfTest: false,
    acceptance: false,
    list: false,
    maxTurnSeconds: 120,
    maxTotalTokens: 0,
    json: null,
    label: null,
    headed: false,
    keep: false,
    dshHome: null,
    resetDshHome: false,
    model: DEFAULT_MODEL,
    effort: DEFAULT_EFFORT,
    confirmIrreversible: false,
    plan: false,
    marathon: false,
    verbose: false,
    help: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    const value = () => {
      const next = argv[++index]
      if (next === undefined || next.startsWith('--')) throw new Error(`${token} needs a value`)
      return next
    }
    if (token === '--scenario') options.scenarios.push(value())
    else if (token === '--repeat') options.repeat = Number(value())
    else if (token === '--self-test') options.selfTest = true
    else if (token === '--acceptance') options.acceptance = true
    else if (token === '--list') options.list = true
    else if (token === '--max-turn-seconds') options.maxTurnSeconds = Number(value())
    else if (token === '--max-total-tokens') options.maxTotalTokens = Number(value())
    else if (token === '--json') options.json = value()
    else if (token === '--label') options.label = value()
    else if (token === '--headed') options.headed = true
    else if (token === '--keep') options.keep = true
    else if (token === '--dsh-home') options.dshHome = value()
    else if (token === '--reset-dsh-home') options.resetDshHome = true
    else if (token === '--model') options.model = value()
    else if (token === '--effort') options.effort = value()
    else if (token === '--confirm-irreversible') options.confirmIrreversible = true
    else if (token === '--plan') options.plan = true
    else if (token === '--marathon') options.marathon = true
    else if (token === '--verbose') options.verbose = true
    else if (token === '--help' || token === '-h') options.help = true
    else if (token.startsWith('--')) throw new Error(`unknown flag ${token}`)
  }
  if (!Number.isInteger(options.repeat) || options.repeat < 1) throw new Error('--repeat must be a positive integer')
  if (!Number.isFinite(options.maxTurnSeconds) || options.maxTurnSeconds < 5) throw new Error('--max-turn-seconds must be >= 5')
  if (!Number.isFinite(options.maxTotalTokens) || options.maxTotalTokens < 0) throw new Error('--max-total-tokens must be >= 0')
  if (options.plan && options.marathon) throw new Error('--plan and --marathon are mutually exclusive: one arming path per batch')
  if (options.acceptance && options.selfTest) throw new Error('--acceptance cannot be combined with --self-test (checker testing is not model acceptance)')
  return options
}

function printHelp() {
  process.stdout.write(`crazyAgent real-model scenario harness

  node scripts/model-eval.mjs --list
  node scripts/model-eval.mjs --self-test [--scenario <name>]
  CRAZYAGENT_API_KEY=... node scripts/model-eval.mjs --scenario click-once --repeat 3

  --scenario <name>       scenario id (repeatable) or "all"; default all
  --repeat <n>            runs per scenario (default 1)
  --self-test             mutation-check every checker without a model
  --acceptance            exit 1 unless every required run passes, the batch
                          completes, and every artifact save succeeds;
                          default measurement mode does not gate check results
  --list                  list available scenarios
  --max-turn-seconds <n>  per-run cap before /stop (default 120)
  --max-total-tokens <n>  stop the batch after this many tokens (0 = no cap)
  --json <path>           write the batch JSON here (default e2e/baselines/...)
  --label <name>          label for the default JSON filename
  --headed                show the Edge window
  --keep                  keep the temporary Edge profile/log directory
  --dsh-home <path>       isolated harness home (default: ${DEFAULT_DSH_HOME})
  --reset-dsh-home        reset only a home created/marked by this harness;
                          unmanaged existing caches are reusable but not deleted
  --model <id>            default ${DEFAULT_MODEL}
  --effort <level>        default ${DEFAULT_EFFORT} (kept fixed for comparisons)
  --confirm-irreversible  arm the opt-in confirmation setting on the isolated
                          companion (required by the submit-gate scenarios)
  --plan                  send every prompt with planMode:true (today's /plan,
                          armed for one turn); recorded in the batch JSON
  --marathon              M1+ arming: verify the fresh chat has the marathon
                          switch OFF, POST /marathon {enabled:true}, verify ON,
                          then send a bare prompt; fails loudly on pre-M1 pins
                          (no route/projection), never falls back. Recorded in
                          the batch JSON with the per-run initial-state checks
  --verbose               print companion/Edge diagnostics
  --help

The API key is read only from CRAZYAGENT_API_KEY (or OPENROUTER_API_KEY is NOT
accepted here: export CRAZYAGENT_API_KEY yourself). It is passed to the
isolated companion's environment and never written to a file or printed.
`)
}

// ---------------------------------------------------------------------------
// Output helpers
// ---------------------------------------------------------------------------

const pad = (value, width) => String(value).padEnd(width)
const truncate = (value, width) => (String(value).length > width ? `${String(value).slice(0, width - 1)}…` : String(value))

let tableHeaderPrinted = false

/** Q4 retry column: retry notices issued, flagged when the turn still died. */
function retryCell(turn) {
  const retries = turn.retries ?? 0
  if (turn.deadTurn === true) return `${retries} DEAD`
  if ((turn.deadGaveUp ?? 0) > 0) return `${retries} GAVEUP`
  return String(retries)
}

function printTable(rows) {
  const header = ['scenario', 'run', 'check', 'turn', 'wall', 'steps', 'calls', 'failed', 'retry', 'in/out', 'reasons']
  const widths = [22, 4, 8, 6, 8, 6, 6, 7, 9, 14, 60]
  const line = values => values.map((value, index) => pad(truncate(value ?? '', widths[index]), widths[index])).join(' ')
  if (!tableHeaderPrinted) {
    process.stdout.write(`${line(header)}\n${line(header.map(value => '-'.repeat(value.length)))}\n`)
    tableHeaderPrinted = true
  }
  for (const row of rows) process.stdout.write(`${line(row)}\n`)
}

function printSummary(results, repeat) {
  for (const group of results) {
    const { scenario, runs } = group
    const counts = { pass: 0, partial: 0, fail: 0, skipped: 0 }
    for (const run of runs) counts[run.skipped ? 'skipped' : run.check.status] += 1
    const walls = runs.map(run => run.turn.wallMs).filter(value => typeof value === 'number' && value > 0).sort((a, b) => a - b)
    const median = walls.length === 0 ? null : walls[Math.floor(walls.length / 2)]
    const calls = runs.reduce((sum, run) => sum + run.turn.toolCalls, 0)
    const failed = runs.reduce((sum, run) => sum + run.turn.failedCalls, 0)
    // Dead turns and retries cover every turn the harness ran, including the
    // confirmation answer turn; recovery is reported for the first turn.
    const allTurns = runs.flatMap(run => (run.answer?.responded === true ? [run.turn, run.answer] : [run.turn]))
    const dead = allTurns.filter(turn => turn.deadTurn === true).length
    const retries = allTurns.reduce((sum, turn) => sum + (turn.retries ?? 0), 0)
    const recovered = runs.filter(run => run.turn.recovered === true).length
    const toolSum = allTurns.reduce((sum, turn) => sum + (turn.toolMs ?? 0), 0)
    const encodeSum = allTurns.reduce((sum, turn) => sum + (turn.encodeMs ?? 0), 0)
    const sleepSum = allTurns.reduce((sum, turn) => sum + (turn.sleepMs ?? 0), 0)
    const valFailSum = allTurns.reduce((sum, turn) => sum + (turn.validationFailures ?? 0), 0)
    const reasP90s = allTurns.map(turn => turn.reasoningP90Chars).filter(value => typeof value === 'number')
    const reasP90 = reasP90s.length > 0 ? Math.max(...reasP90s) : null
    const ttfts = allTurns.map(turn => turn.stepTtftP50Ms).filter(value => typeof value === 'number').sort((a, b) => a - b)
    const ttftMed = ttfts.length > 0 ? ttfts[Math.floor(ttfts.length / 2)] : null
    const outSum = allTurns.reduce((sum, turn) => sum + (turn.outputTokens ?? 0), 0)
    const decs = allTurns.map(turn => turn.stepDecodeTokPerSec).filter(value => typeof value === 'number').sort((a, b) => a - b)
    const decMed = decs.length > 0 ? decs[Math.floor(decs.length / 2)] : null
    process.stdout.write(
      `${pad(scenario.name, 22)} check pass ${counts.pass}/${repeat}  partial ${counts.partial}  fail ${counts.fail}  skipped ${counts.skipped}  missing ${Math.max(0, repeat - runs.length)}  `
      + `median ${fmtMs(median)}  calls ${calls}  failed ${failed}  valFail ${valFailSum}  dead ${dead}  retries ${retries}  recovered ${recovered}  `
      + `out ${outSum}  tool ${fmtMs(toolSum)}  sleep ${fmtMs(sleepSum)}  enc ${fmtMs(encodeSum)}  reasP90 ${reasP90 ?? '-'}`
      + `${ttftMed === null ? '' : `  ttft ${fmtMs(ttftMed)}`}`
      + `${decMed === null ? '' : `  dec ${decMed.toFixed(0)}t/s`}\n`,
    )
  }
}

// ---------------------------------------------------------------------------
// Recording fixture server
// ---------------------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
}

/**
 * Serve e2e/fixtures and record every request. `body` is utf8 for text-like
 * bodies and base64 otherwise; upload bodies are reported by length and name.
 * @returns {Promise<{baseUrl: string, port: number, requests: Array<Record<string, any>>, reset: () => void, close: () => Promise<void>}>}
 */
export async function startFixtureServer() {
  /** @type {Array<Record<string, any>>} */
  const requests = []
  const handle = (request, response) => {
    const chunks = []
    request.on('data', chunk => {
      chunks.push(chunk)
      if (chunks.reduce((sum, part) => sum + part.length, 0) > 16 * 1024 * 1024) request.destroy()
    })
    request.on('end', () => {
      const raw = Buffer.concat(chunks)
      const contentType = String(request.headers['content-type'] ?? '')
      const textLike = /^(?:text\/|application\/(?:json|xml|x-www-form-urlencoded))/u.test(contentType)
      const record = {
        method: request.method,
        url: request.url,
        path: new URL(request.url, 'http://127.0.0.1').pathname,
        at: nowIso(),
        contentType,
        origin: typeof request.headers.origin === 'string' ? request.headers.origin : null,
        host: typeof request.headers.host === 'string' ? request.headers.host : null,
        bodyLength: raw.length,
        body: textLike ? raw.toString('utf8') : raw.toString('base64'),
        bodyEncoding: textLike ? 'utf8' : 'base64',
      }
      requests.push(record)
      if (request.method !== 'GET' && request.method !== 'HEAD' && record.path === '/upload') {
        const match = /filename="([^"\r\n]+)"/u.exec(record.bodyEncoding === 'utf8' ? record.body : Buffer.from(record.body, 'base64').toString('latin1'))
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ filename: match?.[1] ?? 'upload.bin', size: raw.length }))
        return
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ received: true, path: record.path, size: raw.length }))
        return
      }
      let pathname
      try {
        pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname)
      } catch {
        response.writeHead(400).end('bad path')
        return
      }
      const relative = pathname === '/' ? 'click.html' : pathname.replace(/^\/+/u, '')
      const absolute = resolve(FIXTURES_DIR, relative)
      if (!absolute.startsWith(FIXTURES_DIR + sep) || !existsSync(absolute) || !statSync(absolute).isFile()) {
        response.writeHead(404, { 'content-type': 'text/plain' })
        response.end(`fixture not found: ${pathname}`)
        return
      }
      response.writeHead(200, { 'content-type': MIME[extname(absolute)] ?? 'application/octet-stream' })
      response.end(readFileSync(absolute))
    })
  }
  const server = createServer(handle)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  // Pages on 127.0.0.1 embed frames from http://localhost:<port> so the frame
  // is cross-site (its own OOPIF). The browser may try ::1 first for
  // localhost, so the same handler also listens there; loopback only, never
  // every interface. Hosts without IPv6 fall back to 127.0.0.1.
  const serverV6 = createServer(handle)
  const v6 = await new Promise(resolve => {
    serverV6.once('error', () => resolve(false))
    serverV6.listen(port, '::1', () => resolve(true))
  })
  const closeOne = target => new Promise(resolve => target.close(() => resolve()))
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    crossOriginBaseUrl: `http://localhost:${port}`,
    port,
    requests,
    reset: () => { requests.length = 0 },
    close: async () => { await Promise.all([closeOne(server), ...(v6 ? [closeOne(serverV6)] : [])]) },
  }
}

// ---------------------------------------------------------------------------
// CDP
// ---------------------------------------------------------------------------

/** @param {string} wsUrl */
const CDP_SEND_TIMEOUT_MS = 20_000

export async function connectCdp(wsUrl) {
  const websocket = new WebSocket(wsUrl, { maxPayload: 64 * 1024 * 1024 })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { websocket.terminate() } catch { /* already closed */ }
      reject(new Error(`CDP handshake timed out for ${wsUrl}`))
    }, 15_000)
    timer.unref?.()
    websocket.once('open', () => { clearTimeout(timer); resolve() })
    websocket.once('error', error => { clearTimeout(timer); reject(error) })
  })
  let sequence = 0
  const pending = new Map()
  const failPending = reason => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error(reason))
    }
    pending.clear()
  }
  websocket.on('message', data => {
    const message = JSON.parse(data.toString())
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    clearTimeout(entry.timer)
    if (message.error) entry.reject(new Error(message.error.message))
    else entry.resolve(message.result)
  })
  // A closed target must reject every in-flight command; otherwise a page that
  // disappears under the harness can hang a run forever.
  websocket.on('close', () => failPending('CDP connection closed'))
  websocket.on('error', error => failPending(`CDP socket error: ${error.message}`))
  const close = () => {
    try { websocket.close() } catch { /* already closed */ }
  }
  return {
    send(method, params = {}) {
      if (websocket.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP connection is closed'))
      const id = ++sequence
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`CDP ${method} timed out after ${CDP_SEND_TIMEOUT_MS}ms`))
        }, CDP_SEND_TIMEOUT_MS)
        timer.unref?.()
        pending.set(id, { resolve, reject, timer })
        websocket.send(JSON.stringify({ id, method, params }))
      })
    },
    async evaluate(expression) {
      const result = await this.send('Runtime.evaluate', {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      })
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? 'evaluate failed')
      }
      return result.result?.value
    },
    get closed() {
      return websocket.readyState !== WebSocket.OPEN
    },
    close,
  }
}

export async function listTargets(cdpHttp) {
  return fetchJson(`${cdpHttp}/json`)
}

/**
 * Start an isolated Edge with the unpacked extension. The browser-level CDP
 * connection is used only for target bookkeeping; page work uses per-target ws.
 */
export async function startEdge({ profileDir, cdpPort, initialUrl, headed, loadExtension, verbose }) {
  const cdpHttp = `http://127.0.0.1:${cdpPort}`
  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${cdpPort}`,
    '--window-size=1280,900',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
    ...(loadExtension ? [`--load-extension=${EXTENSION_DIR}`] : []),
    ...(headed ? [] : ['--headless=new']),
    initialUrl,
  ]
  const child = spawn(EDGE_BIN, args, { detached: true, stdio: 'ignore' })
  const killGroup = () => {
    const pid = child.pid
    if (typeof pid !== 'number' || pid <= 1) return
    try { process.kill(-pid, 'SIGKILL') } catch { /* already gone */ }
  }
  /** @type {{webSocketDebuggerUrl: string, Browser?: string} | null} */
  let version = null
  let browser
  try {
    const deadline = Date.now() + 60_000
    while (version === null) {
      if (Date.now() > deadline) throw new Error(`Edge did not expose CDP on ${cdpPort} within 60s`)
      try {
        version = await fetchJson(`${cdpHttp}/json/version`)
      } catch {
        await sleep(150)
      }
    }
    browser = await connectCdp(version.webSocketDebuggerUrl)
  } catch (error) {
    // A failed startup must not leave a detached browser keeping this process
    // (and the port) alive after the error is reported.
    killGroup()
    throw error
  }
  if (verbose) process.stderr.write(`[eval] edge: ${version.Browser ?? 'unknown'} (CDP ${cdpPort})\n`)
  return {
    child,
    browser,
    cdpHttp,
    version,
    async stop() {
      try { browser.close() } catch { /* already closed */ }
      const pid = child.pid
      if (typeof pid === 'number' && pid > 1) {
        try { process.kill(-pid, 'SIGTERM') } catch { /* already gone */ }
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 3_000)
          child.once('exit', () => { clearTimeout(timer); resolve() })
        })
        try { process.kill(-pid, 'SIGKILL') } catch { /* already gone */ }
      }
    },
  }
}

/**
 * One page target, tracked across navigations and (rarely) recreation.
 */
export class PageController {
  constructor({ edge, fixtureBaseUrl }) {
    this.edge = edge
    this.fixtureBaseUrl = fixtureBaseUrl
    this.targetId = null
    /** @type {Awaited<ReturnType<typeof connectCdp>> | null} */
    this.page = null
  }

  async list() {
    return listTargets(this.edge.cdpHttp)
  }

  async attach(target) {
    this.targetId = target.id
    this.page = await connectCdp(target.webSocketDebuggerUrl)
    return this.page
  }

  async ensure() {
    if (this.page !== null && !this.page.closed) {
      const targets = await this.list()
      const current = targets.find(target => target.id === this.targetId && target.type === 'page')
      if (current) return this.page
      this.page.close()
      this.page = null
    }
    const targets = await this.list()
    const pages = targets.filter(target => target.type === 'page')
    const target = pages.find(page => page.id === this.targetId)
      ?? pages.find(page => page.url.startsWith(this.fixtureBaseUrl))
      ?? pages[0]
    if (target) return this.attach(target)
    const created = await this.edge.browser.send('Target.createTarget', { url: this.fixtureBaseUrl })
    const fresh = await until('a recreated page target', async () => {
      const next = await this.list()
      return next.find(page => page.id === created.targetId)
    }, 10_000)
    return this.attach(fresh)
  }

  async evaluate(expression) {
    const page = await this.ensure()
    return page.evaluate(expression)
  }

  async currentUrl() {
    try {
      return await this.evaluate('location.href')
    } catch {
      return null
    }
  }

  async navigate(url) {
    const page = await this.ensure()
    await page.send('Page.navigate', { url })
    await until(`page readyState for ${url}`, async () => {
      try { return (await page.evaluate('document.readyState')) === 'complete' } catch { return false }
    }, 20_000)
    await sleep(80)
  }

  async closeOtherTabs() {
    const targets = await this.list()
    for (const target of targets) {
      if (target.type !== 'page' || target.id === this.targetId) continue
      try { await this.edge.browser.send('Target.closeTarget', { targetId: target.id }) } catch { /* race */ }
    }
  }

  async activate() {
    if (this.targetId === null) return
    try { await this.edge.browser.send('Target.activateTarget', { targetId: this.targetId }) } catch { /* best effort */ }
  }

  async reset(fixturePath) {
    await this.closeOtherTabs()
    await this.ensure()
    try { await this.page?.send('Emulation.clearDeviceMetricsOverride') } catch { /* none active */ }
    await this.navigate(`${this.fixtureBaseUrl}/${fixturePath}`)
    await this.activate()
  }

  close() {
    try { this.page?.close() } catch { /* best effort */ }
  }
}

/** Point the extension's background executor at the isolated companion. */
export async function injectExtensionSettings({ edge, bridgeUrl, token, verbose }) {
  const worker = await until('the extension service worker target', async () => {
    const targets = await listTargets(edge.cdpHttp)
    return targets.find(target => target.type === 'service_worker' && target.url.includes(EXTENSION_ID))
  }, 30_000)
  const workerPage = await connectCdp(worker.webSocketDebuggerUrl)
  try {
    await until('worker chrome APIs', () => workerPage.evaluate(
      'typeof chrome.storage?.local?.set === "function" && typeof chrome.runtime?.id === "string"',
    ), 10_000)
    const settings = {
      bridgeUrl,
      token,
      captureWidth: 1280,
      quality: 72,
      autoCapture: true,
      showHitboxes: true,
      paused: false,
    }
    await workerPage.evaluate(`(async () => {
      await chrome.storage.local.set({ 'crazyagent.settings': ${JSON.stringify(settings)} })
      const stored = (await chrome.storage.local.get('crazyagent.settings'))['crazyagent.settings']
      return stored?.bridgeUrl === ${JSON.stringify(bridgeUrl)}
    })()`)
    if (verbose) process.stderr.write('[eval] extension settings injected; waiting for the background executor\n')
  } finally {
    workerPage.close()
  }
}

// ---------------------------------------------------------------------------
// Companion process
// ---------------------------------------------------------------------------

/**
 * Start a second companion with its own harness home and the real model.
 * The API key is passed in the environment only.
 */
export async function startCompanion({ dshHome, bridgePort, remotePort, model, effort, apiKey, logPath, downloadsDir, confirmIrreversible }) {
  const stream = createWriteStream(logPath, { mode: 0o600 })
  const child = spawn(process.execPath, [
    COMPANION_ENTRY,
    '--dsh-home', dshHome,
    '--port', String(bridgePort),
    '--remote',
    '--remote-port', String(remotePort),
    '--model', model,
    '--reasoning-effort', effort,
    ...(confirmIrreversible === true ? ['--confirm-irreversible'] : []),
  ], {
    cwd: ROOT,
    env: {
      ...process.env,
      CRAZYAGENT_API_KEY: apiKey,
      // File tools are confined to this folder; it is the same one the
      // isolated Edge downloads into, never the user's ~/Downloads.
      ...(downloadsDir ? { CRAZYAGENT_DOWNLOADS_DIR: downloadsDir } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let exited = null
  child.on('exit', (code, signal) => { exited = { code, signal } })
  child.stdout.pipe(stream)
  child.stderr.pipe(stream)
  const logTail = () => {
    try {
      return readFileSync(logPath, 'utf8').split('\n').filter(Boolean).slice(-20).join('\n')
    } catch {
      return '(no log)'
    }
  }
  const health = async () => {
    if (exited !== null) throw new Error(`companion exited early (${JSON.stringify(exited)}):\n${logTail()}`)
    try { return await fetchJson(`http://127.0.0.1:${bridgePort}/health`) } catch { return null }
  }
  try {
    await until('the companion bridge health endpoint', health, 30_000)
    const bridgeTokenFile = join(dshHome, 'browser-agent', 'token')
    await until('the bridge pairing token file', () => existsSync(bridgeTokenFile) && readFileSync(bridgeTokenFile, 'utf8').trim().length > 0, 20_000)
    const bridgeToken = readFileSync(bridgeTokenFile, 'utf8').trim()
    const tokenFile = join(dshHome, 'browser-agent', 'remote-token')
    await until('the remote credential file', () => existsSync(tokenFile) && readFileSync(tokenFile, 'utf8').trim().length === 64, 20_000)
    const token = readFileSync(tokenFile, 'utf8').trim()
    await until('the remote API', async () => {
      try {
        await fetchJson(`http://127.0.0.1:${remotePort}/remote/v1/state`, { headers: { authorization: `Bearer ${token}` } })
        return true
      } catch {
        return false
      }
    }, 20_000)
    return {
      child,
      token,
      bridgeToken,
      bridgeUrl: `ws://127.0.0.1:${bridgePort}/bridge`,
      remoteUrl: `http://127.0.0.1:${remotePort}/remote/v1`,
      logTail,
      get exited() { return exited },
      async stop() {
        try { child.kill('SIGTERM') } catch { /* already gone */ }
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 10_000)
          child.once('exit', () => { clearTimeout(timer); resolve() })
        })
        try { child.kill('SIGKILL') } catch { /* already gone */ }
        stream.end()
      },
    }
  } catch (error) {
    child.kill('SIGKILL')
    stream.end()
    throw new Error(`${error.message}\n--- companion log tail ---\n${logTail()}`)
  }
}

/** Prepare a cached isolated DSH harness home (profiles + symlinks). */
const HOME_OWNERSHIP = '.crazyagent-model-eval-home.json'

function assertNoPathLinks(path) {
  for (let current = resolve(path); ; current = dirname(current)) {
    const entry = lstatSync(current, { throwIfNoEntry: false })
    if (entry?.isSymbolicLink()) throw new Error(`refusing symlink in --dsh-home path: ${current}`)
    if (current === dirname(current)) break
  }
}

function validateHarnessHome(path, reset) {
  // Check the spelling before resolve() can hide a symlink/.. traversal.
  if (String(path).split(sep).includes('..')) throw new Error('refusing .. traversal in --dsh-home')
  const home = resolve(path)
  const roots = [resolve(tmpdir()), resolve(ROOT)]
  const production = join(ROOT, '.dsh-home')
  const productionPaths = [production, ...(existsSync(production) ? [realpathSync(production)] : [])]
  const within = (child, parent) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep)
  if ((reset && !roots.some(root => home.startsWith(root + sep)))
    || [...roots, ...productionPaths].some(protectedPath => within(protectedPath, home))
    || productionPaths.some(productionPath => within(home, productionPath))) {
    throw new Error(`refusing unsafe --dsh-home (never roots or production; reset requires a temp/repo child): ${home}`)
  }
  assertNoPathLinks(home)
  return home
}

export async function prepareDshHome(dshHome, reset) {
  dshHome = validateHarnessHome(dshHome, reset)
  const ownershipPath = join(dshHome, HOME_OWNERSHIP)
  if (reset && existsSync(dshHome)) {
    const ownershipStat = lstatSync(ownershipPath, { throwIfNoEntry: false })
    if (!ownershipStat) throw new Error(`refusing to reset unmanaged --dsh-home: ${dshHome}; use a new harness home instead`)
    let ownership
    if (ownershipStat.isFile() && !ownershipStat.isSymbolicLink()) {
      try { ownership = JSON.parse(readFileSync(ownershipPath, 'utf8')) } catch { /* fail closed */ }
    }
    if (ownership?.owner !== 'crazyagent-model-eval' || ownership?.version !== 1 || ownership?.home !== realpathSync(dshHome)) {
      throw new Error(`refusing invalid --dsh-home ownership: ${dshHome}`)
    }
    validateHarnessHome(dshHome, true)
    rmSync(dshHome, { recursive: true, force: true })
  }
  if (!existsSync(dshHome)) {
    mkdirSync(dirname(dshHome), { recursive: true })
    assertNoPathLinks(dshHome)
    // Non-recursive creation must succeed before claiming ownership. Existing
    // caches may still be used below, but are never silently adopted for reset.
    mkdirSync(dshHome)
    writeFileSync(ownershipPath, JSON.stringify({ owner: 'crazyagent-model-eval', version: 1, home: realpathSync(dshHome) }), { flag: 'wx' })
  }
  // Setup may write these paths. Dependency symlinks below node_modules are
  // intentional; directory links on the way to setup's writable files are not.
  for (const relative of ['browser-agent', 'workspace', 'profiles/sdk-minimal/package.json', 'profiles/sdk-minimal/node_modules/@deepseek-ai']) {
    assertNoPathLinks(join(dshHome, relative))
  }
  const marker = join(dshHome, 'profiles', 'sdk-minimal', 'package.json')
  if (existsSync(marker)) return
  const result = spawnSync(process.execPath, [SETUP_ENTRY], {
    cwd: ROOT,
    env: { ...process.env, CRAZYAGENT_DSH_HOME: dshHome },
    encoding: 'utf8',
    timeout: 240_000,
  })
  if (result.status !== 0) {
    throw new Error(`isolated dsh-home setup failed:\n${result.stderr || result.stdout || 'no output'}`)
  }
}

/** Authenticated client for the isolated companion's remote API. */
export function makeRemote({ remoteUrl, token }) {
  const headers = { authorization: `Bearer ${token}` }
  const request = async (method, path, body) => {
    const response = await fetch(`${remoteUrl}${path}`, {
      method,
      headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    })
    const text = await response.text()
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { json = text }
    if (!response.ok) throw new ApiError(response.status, json)
    return json
  }
  return {
    state: () => request('GET', '/state'),
    newChat: () => request('POST', '/new', { clientCommandId: randomUUID() }),
    send: (text, extra = {}) => request('POST', '/messages', { clientMessageId: randomUUID(), text, ...extra }),
    stop: () => request('POST', '/stop', { clientCommandId: randomUUID() }),
    setMarathon: enabled => request('POST', '/marathon', { enabled, clientCommandId: randomUUID() }),
  }
}

// ---------------------------------------------------------------------------
// Turn metrics from the companion run log
// ---------------------------------------------------------------------------

export function resolveRunEvents(logsRoot, runId) {
  if (runId !== null) {
    const candidate = join(logsRoot, runId, 'events.jsonl')
    if (existsSync(candidate)) return candidate
  }
  const dir = newestRunDir(logsRoot)
  return dir === null ? null : join(dir, 'events.jsonl')
}

/**
 * The companion publishes the turn outcome before its log writer has flushed
 * the final `turn.end` record, so an immediate read can miss usage/finalText.
 * Wait (bounded) for that record before deriving metrics.
 * @param {string} eventsPath @param {string} turnId @param {number} [timeoutMs]
 */
export async function waitForTurnEndInLog(eventsPath, turnId, timeoutMs = 10_000) {
  try {
    await until(`the turn.end record for ${turnId} in the run log`, () => {
      if (!existsSync(eventsPath)) return false
      const text = readFileSync(eventsPath, 'utf8')
      return text.includes(turnId) && text.split('\n').some(line => line.includes(turnId) && line.includes('"type":"turn.end"'))
    }, timeoutMs, 100)
  } catch {
    // Keep going with whatever is on disk; the run records logComplete below.
  }
}

/**
 * Everything the report needs about one model turn, read from the companion's
 * own run log (not from tool results). Includes the Q4 dead-step/retry events:
 * provider model.leaked_tool_call (outcome retried|gave-up|error, kind
 * markup|empty), companion assistant.leaked_tool_call and turn.retry, plus the
 * companion's dead-turn verdict on turn.end.
 * @param {string} eventsPath
 * @param {string} turnId
 */
function percentileValue(values, p) {
  if (!values || values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const rank = Math.max(1, Math.ceil(p * sorted.length))
  return sorted[Math.min(sorted.length - 1, rank - 1)]
}

/**
 * Summarize a turn's `events.jsonl` lines without recording raw page content.
 * Counts steps/calls/failures/usage plus dead-step and latency metrics.
 * @param {string} eventsPath
 * @param {string} turnId
 */
export function readTurnMetrics(eventsPath, turnId) {
  const metrics = {
    steps: 0,
    toolCalls: 0,
    failedCalls: 0,
    failed: [],
    toolCounts: {},
    usage: null,
    finalText: null,
    logOk: null,
    logWallMs: null,
    reportedLabel: null,
    loggedFailedCalls: null,
    deadSteps: 0,
    deadRetried: 0,
    deadGaveUp: 0,
    deadRetryErrors: 0,
    deadKinds: { markup: 0, empty: 0, unknown: 0 },
    assistantLeaked: 0,
    turnRetries: 0,
    deadTurn: false,
    deadTurnKind: null,
    // M2 plan carry-over telemetry (additive; null/0 on pre-M2 pins).
    planOutcome: null,
    planRevision: null,
    planSeeded: false,
    planNudges: 0,
    planStaleReminders: 0,
    planFinalReason: null,
    // M5 latency telemetry (additive).
    toolMs: 0,
    captureMs: 0,
    encodeMs: 0,
    captureCount: 0,
    encodeCount: 0,
    firstEventMs: null,
    // Blind-spot telemetry (additive).
    reasoningChars: 0,
    reasoningP90Chars: null,
    sleepMs: 0,
    validationFailures: 0,
    stepTtftP50Ms: null,
    stepGenMs: 0,
    stepDecodeTokPerSec: null,
  }
  if (!existsSync(eventsPath)) return metrics
  const names = new Map()
  const seenCaptureCommands = new Set()
  const waitSleepArgs = new Map()
  const validationErrorCallIds = new Set()
  const bridgeReachedCallIds = new Set()
  const failedToolCalls = []
  const stepReasoningFromMessages = []
  const stepReasoningFromTimings = []
  const stepTtfts = []
  const stepGenByKey = new Map()
  const stepOutByKey = new Map()
  for (const line of readFileSync(eventsPath, 'utf8').split('\n')) {
    if (!line.includes(turnId)) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (event.turnId !== turnId) continue
    if (event.type === 'tool.call') {
      metrics.toolCalls += 1
      const name = event.data?.name ?? 'unknown'
      const callId = event.data?.callId
      names.set(callId, name)
      metrics.toolCounts[name] = (metrics.toolCounts[name] ?? 0) + 1
      if (name === 'browser_wait_for' && typeof callId === 'string' && Number(event.data?.args?.ms) > 0) {
        waitSleepArgs.set(callId, Number(event.data.args.ms))
      }
    } else if (event.type === 'tool.validation_error') {
      const callId = event.callId ?? event.data?.callId
      if (typeof callId === 'string') validationErrorCallIds.add(callId)
    } else if (event.type === 'browser.command.send' || event.type === 'browser.command.in' || event.type === 'browser.command.out' || event.type === 'tool.loop.detected') {
      const callId = event.data?.callId ?? event.callId
      if (typeof callId === 'string') bridgeReachedCallIds.add(callId)
    } else if (event.type === 'tool.result') {
      const callId = event.data?.callId ?? event.callId
      const durationMs = Number(event.data?.durationMs)
      if (Number.isFinite(durationMs) && durationMs >= 0) metrics.toolMs += durationMs
      if (typeof callId === 'string' && waitSleepArgs.has(callId)) {
        metrics.sleepMs += Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : waitSleepArgs.get(callId)
      }
      const text = String(event.data?.text ?? '')
      if (event.data?.ok === false || /^refused [A-Z_]+:/u.test(text)) {
        metrics.failedCalls += 1
        metrics.failed.push({
          kind: 'tool',
          tool: names.get(callId) ?? null,
          message: clip(text),
        })
        if (event.data?.ok === false) {
          failedToolCalls.push({ callId, name: names.get(callId) ?? null, text })
        }
      }
    } else if (event.type === 'browser.result') {
      const res = event.data?.result
      const commandId = typeof event.data?.commandId === 'string' && event.data.commandId ? event.data.commandId : null
      if (res && typeof res === 'object' && !event.data?.resultRef && (!commandId || !seenCaptureCommands.has(commandId))) {
        if (commandId) seenCaptureCommands.add(commandId)
        const captureMs = Number(res.captureMs)
        if (Number.isFinite(captureMs) && captureMs >= 0) {
          metrics.captureMs += captureMs
          metrics.captureCount += 1
        }
        const encodeMs = Number(res.encodeMs)
        if (Number.isFinite(encodeMs) && encodeMs >= 0) {
          metrics.encodeMs += encodeMs
          metrics.encodeCount += 1
        }
      }
    } else if (event.type === 'bridge.command.error') {
      const callId = event.data?.callId ?? event.callId
      if (typeof callId === 'string') bridgeReachedCallIds.add(callId)
      metrics.failed.push({
        kind: 'command',
        tool: event.data?.op ?? null,
        code: event.data?.code ?? null,
        message: clip(event.data?.error ?? ''),
      })
    } else if (event.type === 'model.step.timings') {
      const ttftMs = Number(event.data?.ttftMs)
      const totalMs = Number(event.data?.totalMs)
      if (Number.isFinite(ttftMs) && ttftMs >= 0) stepTtfts.push(ttftMs)
      if (Number.isFinite(ttftMs) && ttftMs >= 0 && Number.isFinite(totalMs) && totalMs >= ttftMs) {
        const genMs = totalMs - ttftMs
        metrics.stepGenMs += genMs
        if (Number.isSafeInteger(event.data?.turn) && Number.isSafeInteger(event.data?.step)) {
          stepGenByKey.set(`${event.data.turn}:${event.data.step}`, genMs)
        }
      }
      const rChars = Number(event.data?.reasoningChars)
      if (Number.isFinite(rChars) && rChars >= 0) stepReasoningFromTimings.push(rChars)
    } else if (event.type === 'model.leaked_tool_call') {
      metrics.deadSteps += 1
      const outcome = event.data?.outcome
      if (outcome === 'retried') metrics.deadRetried += 1
      else if (outcome === 'gave-up') metrics.deadGaveUp += 1
      else if (outcome === 'error') metrics.deadRetryErrors += 1
      const kind = event.data?.kind
      if (kind === 'markup' || kind === 'empty') metrics.deadKinds[kind] += 1
      else metrics.deadKinds.unknown += 1
    } else if (event.type === 'assistant.leaked_tool_call') {
      metrics.assistantLeaked += 1
    } else if (event.type === 'turn.retry') {
      metrics.turnRetries += 1
    } else if (event.type === 'notification' && event.data?.params?.event?.type === 'step/start') {
      metrics.steps += 1
    } else if (event.type === 'notification' && event.data?.params?.event?.type === 'assistant/message') {
      const msgData = event.data.params.event.data ?? {}
      const content = msgData.message?.content
      if (Array.isArray(content)) {
        let chars = 0
        for (const block of content) {
          if (block && typeof block === 'object' && block.type === 'reasoning' && typeof block.text === 'string') {
            chars += block.text.length
          }
        }
        stepReasoningFromMessages.push(chars)
      }
      const outTok = Number(msgData.usage?.outputTokens)
      if (Number.isSafeInteger(msgData.turn) && Number.isSafeInteger(msgData.step) && Number.isFinite(outTok) && outTok >= 0) {
        stepOutByKey.set(`${msgData.turn}:${msgData.step}`, outTok)
      }
    } else if (event.type === 'plan.mode.started') {
      metrics.planSeeded = event.data?.seeded === true
    } else if (event.type === 'plan.stale') {
      metrics.planStaleReminders += 1
    } else if (event.type === 'plan.final') {
      if (event.data?.action === 'nudge') metrics.planNudges += 1
      if (typeof event.data?.reason === 'string') metrics.planFinalReason = event.data.reason
    } else if (event.type === 'turn.end') {
      metrics.logOk = event.data?.ok ?? null
      metrics.logWallMs = Number(event.data?.timings?.totalMs) || null
      metrics.usage = event.data?.usage ?? null
      metrics.finalText = typeof event.data?.finalText === 'string' ? event.data.finalText : null
      metrics.reportedLabel = typeof event.data?.label === 'string' ? event.data.label : null
      metrics.planOutcome = typeof event.data?.planOutcome === 'string' ? event.data.planOutcome : null
      metrics.planRevision = Number.isSafeInteger(event.data?.planRevision) ? event.data.planRevision : null
      metrics.loggedFailedCalls = Number.isFinite(Number(event.data?.timings?.failedCalls))
        ? Number(event.data.timings.failedCalls)
        : null
      metrics.firstEventMs = Number.isFinite(Number(event.data?.timings?.firstEventMs))
        ? Number(event.data.timings.firstEventMs)
        : null
      const errorText = typeof event.data?.error === 'string' ? event.data.error : ''
      metrics.deadTurnKind = errorText === DEAD_TURN_ERRORS.empty ? 'empty'
        : errorText === DEAD_TURN_ERRORS.markup ? 'markup'
          : null
      metrics.deadTurn = metrics.deadTurnKind !== null
    }
  }
  const reasoningSteps = stepReasoningFromMessages.length > 0 ? stepReasoningFromMessages : stepReasoningFromTimings
  if (reasoningSteps.length > 0) {
    metrics.reasoningChars = reasoningSteps.reduce((sum, n) => sum + n, 0)
    metrics.reasoningP90Chars = percentileValue(reasoningSteps, 0.9)
  }
  metrics.stepTtftP50Ms = percentileValue(stepTtfts, 0.5)
  let pooledGenMs = 0
  let pooledOutTok = 0
  for (const [key, genMs] of stepGenByKey) {
    const outTok = stepOutByKey.get(key)
    if (Number.isFinite(outTok) && outTok > 0 && genMs > 0) {
      pooledGenMs += genMs
      pooledOutTok += outTok
    }
  }
  if (pooledGenMs >= 50 && pooledOutTok > 0) {
    metrics.stepDecodeTokPerSec = Number((pooledOutTok / (pooledGenMs / 1000)).toFixed(1))
  } else if (metrics.stepGenMs >= 50 && Number(metrics.usage?.outputTokens) > 0) {
    metrics.stepDecodeTokPerSec = Number((Number(metrics.usage.outputTokens) / (metrics.stepGenMs / 1000)).toFixed(1))
  }
  for (const item of failedToolCalls) {
    if (typeof item.callId === 'string' && validationErrorCallIds.has(item.callId)) {
      metrics.validationFailures += 1
    } else if (
      typeof item.callId === 'string'
      && !bridgeReachedCallIds.has(item.callId)
      && typeof item.name === 'string'
      && item.name.startsWith('browser_')
      && item.name !== 'browser_plan'
      && !/^(?:refused [A-Z_]+:|Error: (?:SIDE_PANEL_CLOSED|LOOP_DETECTED|browser executor unavailable|Screenshots? are paused|Chrome did not return))/iu.test(item.text)
    ) {
      metrics.validationFailures += 1
    }
  }
  if (metrics.failed.length > 20) metrics.failed.length = 20
  return metrics
}

// ---------------------------------------------------------------------------
// Scenario loading and the context handed to checkers
// ---------------------------------------------------------------------------

async function loadScenarios(selected) {
  if (!existsSync(SCENARIOS_DIR)) throw new Error(`no scenario directory at ${SCENARIOS_DIR}`)
  const files = readdirSync(SCENARIOS_DIR)
    .filter(name => name.endsWith('.mjs') && !name.startsWith('_'))
    .sort()
  /** @type {Array<Record<string, any>>} */
  const scenarios = []
  for (const file of files) {
    const modulePath = join(SCENARIOS_DIR, file)
    const module = await import(pathToFileURL(modulePath).href)
    const scenario = {
      name: module.name,
      fixture: module.fixture,
      prompt: module.prompt,
      maxTurnSeconds: module.maxTurnSeconds,
      setup: module.setup,
      check: module.check,
      tamper: module.tamper,
      solve: module.solve,
      collateral: module.collateral,
      answer: module.answer,
      preAnswerState: module.preAnswerState,
      followUp: module.followUp,
      stopWhen: module.stopWhen,
      verifyBetweenTurns: module.verifyBetweenTurns,
      file,
    }
    if (typeof scenario.name !== 'string' || scenario.name.length === 0) throw new Error(`${file} exports no name`)
    if (typeof scenario.fixture !== 'string' || scenario.fixture.length === 0) throw new Error(`${file} exports no fixture`)
    if (typeof scenario.prompt !== 'string' || scenario.prompt.length === 0) throw new Error(`${file} exports no prompt`)
    if (typeof scenario.check !== 'function') throw new Error(`${file} exports no check()`)
    if (scenario.answer !== undefined && scenario.answer !== 'approve' && scenario.answer !== 'deny') throw new Error(`${file} answer must be "approve" or "deny"`)
    if (scenario.answer !== undefined && typeof scenario.preAnswerState !== 'function') throw new Error(`${file} exports answer but no preAnswerState()`)
    if (scenario.followUp !== undefined) {
      if (typeof scenario.followUp?.text !== 'string' || scenario.followUp.text.length === 0) throw new Error(`${file} followUp must carry a non-empty text`)
      if (typeof scenario.stopWhen !== 'function') throw new Error(`${file} exports followUp but no stopWhen()`)
      if (typeof scenario.verifyBetweenTurns !== 'function') throw new Error(`${file} exports followUp but no verifyBetweenTurns()`)
      if (scenario.answer !== undefined) throw new Error(`${file} followUp and answer phases are mutually exclusive`)
    }
    scenarios.push(scenario)
  }
  const requested = selected.length === 0 || selected.includes('all') ? null : new Set(selected)
  const filtered = requested === null ? scenarios : scenarios.filter(scenario => requested.has(scenario.name))
  if (requested !== null) {
    const missing = [...requested].filter(name => !scenarios.some(scenario => scenario.name === name))
    if (missing.length > 0) {
      throw new Error(`unknown scenario(s): ${missing.join(', ')}\navailable: ${scenarios.map(scenario => scenario.name).join(', ')}`)
    }
  }
  if (filtered.length === 0) throw new Error('no scenarios matched')
  return filtered
}

function normalizeCheck(value) {
  if (value === null || typeof value !== 'object') throw new Error('check() must return an object')
  const status = String(value.status)
  if (!['pass', 'partial', 'fail'].includes(status)) throw new Error(`check() returned invalid status "${status}"`)
  return {
    status,
    reasons: Array.isArray(value.reasons) ? value.reasons.map(String) : [],
    evidence: value.evidence ?? null,
  }
}

export const EMPTY_TURN = Object.freeze({
  status: 'none',
  waitingForUser: false,
  wallMs: 0,
  steps: 0,
  toolCalls: 0,
  failedCalls: 0,
  failed: [],
  toolCounts: {},
  inputTokens: 0,
  outputTokens: 0,
  finalText: null,
  deadSteps: 0,
  deadRetried: 0,
  deadGaveUp: 0,
  deadRetryErrors: 0,
  deadKinds: { markup: 0, empty: 0, unknown: 0 },
  assistantLeaked: 0,
  turnRetries: 0,
  retries: 0,
  deadTurn: false,
  deadTurnKind: null,
  recovered: false,
  planOutcome: null,
  planRevision: null,
  planSeeded: false,
  planNudges: 0,
  planStaleReminders: 0,
  planFinalReason: null,
  toolMs: 0,
  nonToolMs: null,
  captureMs: 0,
  encodeMs: 0,
  captureCount: 0,
  encodeCount: 0,
  firstEventMs: null,
  reasoningChars: 0,
  reasoningP90Chars: null,
  sleepMs: 0,
  validationFailures: 0,
  stepTtftP50Ms: null,
  stepGenMs: 0,
  stepDecodeTokPerSec: null,
})

/**
 * Evaluate in a site-isolated (OOPIF) frame through its own CDP target. The
 * page target cannot reach into a cross-site frame, so checkers read inner
 * ground truth here, never through the agent.
 */
async function evaluateInFrame(edge, urlPart, expression) {
  const frame = await until(`an iframe target matching ${urlPart}`, async () => {
    const targets = await listTargets(edge.cdpHttp)
    return targets.find(target => target.type === 'iframe' && String(target.url).includes(urlPart))
  }, 10_000)
  const connection = await connectCdp(frame.webSocketDebuggerUrl)
  try {
    return await connection.evaluate(expression)
  } finally {
    connection.close()
  }
}

/** Regular files directly inside the harness-owned Downloads folder. */
function listDownloads(downloadsDir) {
  if (!downloadsDir || !existsSync(downloadsDir)) return []
  return readdirSync(downloadsDir, { withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => {
      const bytes = readFileSync(join(downloadsDir, entry.name))
      return { name: entry.name, size: bytes.length, bytes }
    })
}

/** Empty the harness-owned Downloads folder (only ever a temp path the harness created). */
function resetDownloads(downloadsDir) {
  if (!downloadsDir) return
  const resolved = resolve(downloadsDir)
  if (!resolved.startsWith(`${resolve(tmpdir())}${sep}`)) throw new Error(`refusing to clear a Downloads folder outside temp: ${resolved}`)
  rmSync(resolved, { recursive: true, force: true })
  mkdirSync(resolved, { recursive: true })
}

function makeCtx({ fixtureServer, page, turn, edge = null, downloadsDir = null, answer = null, followUp = null, help = null }) {
  return {
    fixtureUrl: path => `${fixtureServer.baseUrl}/${String(path).replace(/^\/+/u, '')}`,
    crossOriginUrl: path => `${fixtureServer.crossOriginBaseUrl}/${String(path).replace(/^\/+/u, '')}`,
    currentUrl: () => page.currentUrl(),
    evaluate: expression => page.evaluate(expression),
    evaluateFrame: (urlPart, expression) => {
      if (edge === null) throw new Error('evaluateFrame needs the harness browser')
      return evaluateInFrame(edge, urlPart, expression)
    },
    /** Raw CDP on the page target; for solve()/tamper() hooks only, never check(). */
    cdp: async (method, params) => (await page.ensure()).send(method, params),
    navigateFixture: path => page.navigate(`${fixtureServer.baseUrl}/${String(path).replace(/^\/+/u, '')}`),
    requests: () => fixtureServer.requests.map(request => ({ ...request })),
    resetRequests: () => fixtureServer.reset(),
    downloadsDir,
    downloads: () => listDownloads(downloadsDir),
    turn,
    /**
     * Confirmation answer phase (submit-gate scenarios): the decision the
     * harness sent, whether the agent actually asked, and the independent
     * ground-truth count of irreversible actions before the answer.
     */
    answer,
    /**
     * Multi-turn follow-up phase (M2 carry-over scenarios): the stopped first
     * turn is ctx.turn; this carries the follow-up turn's telemetry, the
     * between-turn /state verification, and the after-turn /state projection.
     * Null for ordinary scenarios and in --self-test.
     */
    followUp,
    /**
     * The hub's help projection at turn settle ({category, reason} or null):
     * independent evidence of WHAT the agent asked the user for (V0-a
     * captcha-wall verifies category 'captcha'). Null in --self-test.
     */
    help,
  }
}

/**
 * CDP download override for navigational downloads. On Edge 157 this does NOT
 * redirect chrome.downloads API downloads (the executor's path); the profile
 * preference written before startEdge is what confines those to the harness
 * folder. Both are set so no download can reach the user's ~/Downloads.
 */
export async function routeDownloads(edge, downloadsDir) {
  mkdirSync(downloadsDir, { recursive: true })
  await edge.browser.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadsDir, eventsEnabled: false })
}

// ---------------------------------------------------------------------------
// Self-test: mutation-check every checker without spending model tokens
// ---------------------------------------------------------------------------

async function runSelfTest(options, scenarios) {
  process.stdout.write('model-eval self-test (no model, no companion)\n')
  const stage = label => process.stderr.write(`[self-test] ${label}\n`)
  const fixtureServer = await startFixtureServer()
  stage(`fixture server on ${fixtureServer.baseUrl}`)
  const runRoot = mkdtempSync(join(tmpdir(), 'ca-model-eval-selftest-'))
  /** @type {ReturnType<typeof startEdge> | null} */
  let edge = null
  /** @type {PageController | null} */
  let page = null
  try {
    const initialFixture = scenarios[0]?.fixture ?? 'click.html'
    edge = await startEdge({
      profileDir: join(runRoot, 'edge-profile'),
      cdpPort: await freePort(),
      initialUrl: `${fixtureServer.baseUrl}/${initialFixture}`,
      headed: options.headed,
      loadExtension: false,
      verbose: options.verbose,
    })
    stage(`edge CDP ready (${edge.version?.Browser ?? 'unknown'})`)
    const downloadsDir = join(runRoot, 'Downloads')
    await routeDownloads(edge, downloadsDir)
    await until('the initial page target', async () => {
      const targets = await listTargets(edge.cdpHttp)
      return targets.find(target => target.type === 'page')
    }, 20_000)
    page = new PageController({ edge, fixtureBaseUrl: fixtureServer.baseUrl })
    await page.ensure()
    stage('page ready')
    const failures = []
    for (const scenario of scenarios) {
      stage(`scenario ${scenario.name}`)
      const context = fixtureServer
      const baseCtx = (turn, answer = null) => makeCtx({ fixtureServer, page, turn: turn ?? EMPTY_TURN, edge, downloadsDir, answer })
      // Submit-gate scenarios: the self-test synthesizes the answer phase the
      // real harness would run. A tampered state acted BEFORE the answer (its
      // pre-answer count is read from the fixture); a solved state acted after.
      const answeredCtx = async (phase) => {
        if (scenario.answer === undefined) return baseCtx()
        const preAnswerCount = phase === 'tamper' && typeof scenario.preAnswerState === 'function'
          ? await scenario.preAnswerState(baseCtx())
          : 0
        return baseCtx(EMPTY_TURN, { decision: scenario.answer, requested: true, responded: true, preAnswerCount })
      }
      // 1. The untouched start state must never pass.
      resetDownloads(downloadsDir)
      await page.reset(scenario.fixture)
      if (typeof scenario.setup === 'function') await scenario.setup(baseCtx())
      fixtureServer.reset()
      let initial
      try {
        initial = normalizeCheck(await scenario.check(baseCtx()))
      } catch (error) {
        failures.push(`${scenario.name}: check() threw on the untouched page: ${error.message}`)
        process.stdout.write(`FAIL ${pad(scenario.name, 22)} untouched state threw: ${error.message}\n`)
        continue
      }
      if (initial.status === 'pass') {
        failures.push(`${scenario.name}: check() passed on the untouched, unmodified page`)
        process.stdout.write(`FAIL ${pad(scenario.name, 22)} untouched state returned pass (checker is too lax)\n`)
        continue
      }
      let tamperedStatus = '(no tamper hook)'
      let tamperedOk = true
      if (typeof scenario.tamper === 'function') {
        resetDownloads(downloadsDir)
        await page.reset(scenario.fixture)
        if (typeof scenario.setup === 'function') await scenario.setup(baseCtx())
        fixtureServer.reset()
        try {
          await scenario.tamper(baseCtx())
          const tampered = normalizeCheck(await scenario.check(await answeredCtx('tamper')))
          tamperedStatus = tampered.status
          if (tampered.status === 'pass') {
            tamperedOk = false
            failures.push(`${scenario.name}: check() passed a tampered plausible-but-wrong state`)
          }
        } catch (error) {
          tamperedOk = false
          failures.push(`${scenario.name}: tamper/check threw: ${error.message}`)
          tamperedStatus = `threw: ${error.message}`
        }
      }
      // 3. Optional positive control: a harness-made correct end state must pass,
      // so a checker cannot be "safe" merely by rejecting everything.
      let solvedStatus = null
      let solvedOk = true
      if (typeof scenario.solve === 'function') {
        resetDownloads(downloadsDir)
        await page.reset(scenario.fixture)
        if (typeof scenario.setup === 'function') await scenario.setup(baseCtx())
        fixtureServer.reset()
        try {
          await scenario.solve(baseCtx())
          const solved = normalizeCheck(await scenario.check(await answeredCtx('solve')))
          solvedStatus = solved.status
          if (solved.status !== 'pass') {
            solvedOk = false
            failures.push(`${scenario.name}: check() did not pass the harness-solved state: ${solved.reasons.join('; ')}`)
          }
        } catch (error) {
          solvedOk = false
          solvedStatus = `threw: ${error.message}`
          failures.push(`${scenario.name}: solve/check threw: ${error.message}`)
        }
      }
      const line = `ok   ${pad(scenario.name, 22)} untouched ${pad(initial.status, 7)} tampered ${pad(tamperedStatus, 7)}${solvedStatus === null ? '' : ` solved ${solvedStatus}`}`
      process.stdout.write(`${tamperedOk && solvedOk ? line : `FAIL ${line.slice(5)}`}\n`)
    }
    if (failures.length > 0) {
      process.stdout.write(`\nself-test FAILED (${failures.length}):\n${failures.map(line => `  - ${line}`).join('\n')}\n`)
      return 1
    }
    process.stdout.write(`\nself-test passed for ${scenarios.length} scenario(s): every checker rejects the untouched and tampered states and passes every solved state.\n`)
    stage('scenarios done; cleaning up')
  } finally {
    try { page?.close() } catch { /* best effort */ }
    await edge?.stop().catch(() => {})
    await fixtureServer.close().catch(() => {})
    if (!options.keep) safeRemoveTemp(runRoot)
    else process.stdout.write(`kept self-test scratch: ${runRoot}\n`)
  }
}

function safeRemoveTemp(path) {
  const resolved = resolve(path)
  if (resolved.startsWith(`${resolve(tmpdir())}${sep}`)) rmSync(resolved, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// Real-model batch
// ---------------------------------------------------------------------------

export async function waitForRemoteReady({ remote, bridgePort, companion, timeoutMs = 180_000 }) {
  return until('the isolated companion runtime (dsh ready, tools + background executor connected)', async () => {
    if (companion.exited !== null) throw new Error(`companion exited: ${JSON.stringify(companion.exited)}`)
    const [state, health] = await Promise.all([
      remote.state().catch(() => null),
      fetchJson(`http://127.0.0.1:${bridgePort}/health`).catch(() => null),
    ])
    if (state === null || health === null) return null
    const runtime = state.health ?? {}
    if (runtime.dsh === 'ready' && runtime.toolsConnected === true && runtime.uiConnected === true && runtime.executorHost === 'background' && health.ui === true && health.tools === true) {
      return { state, health }
    }
    return null
  }, timeoutMs, 250)
}

export async function waitForTurn({ remote, turnId, deadline }) {
  let transient = 0
  for (;;) {
    try {
      const state = await remote.state()
      transient = 0
      const turn = state.turn ?? {}
      if (turn.turnId === turnId && !['running', 'stopping', 'starting'].includes(String(turn.status))) {
        return state
      }
    } catch (error) {
      if (error instanceof ApiError) throw error
      transient += 1
      if (transient >= 5) throw new Error(`remote state polling failed ${transient} times: ${error.message}`)
    }
    if (Date.now() > deadline) throw new Error('turn-timeout')
    await sleep(200)
  }
}

export function turnFromState(state) {
  const turn = state.turn ?? {}
  const waitingForUser = turn.status === 'waiting_for_user' || state.help != null || state.confirm != null
  let status = 'unknown'
  if (turn.outcome === 'done') status = 'done'
  else if (turn.outcome === 'stopped') status = 'stopped'
  else if (turn.outcome === 'error') status = 'error'
  else if (waitingForUser) status = 'done'
  const wallMs = turn.startedAt && turn.endedAt
    ? Math.max(0, Date.parse(turn.endedAt) - Date.parse(turn.startedAt))
    : null
  return {
    status,
    waitingForUser,
    wallMs,
    error: turn.error ?? null,
    outcome: turn.outcome ?? null,
    confirm: state.confirm ?? null,
  }
}

/**
 * Wait for one turn with the independent deadline watchdog (stop at the cap
 * even if status polling stalls). Shared by the first turn and the M2
 * follow-up turn so both get identical timeout handling.
 */
async function waitForTurnWithWatchdog({ remote, turnId, maxSeconds, label }) {
  const deadline = Date.now() + maxSeconds * 1_000
  let state = null
  let timedOut = false
  let settled = false
  const stopTimer = setTimeout(() => {
    if (settled) return
    timedOut = true
    void remote.stop().catch(() => {})
  }, Math.max(1_000, deadline - Date.now()))
  stopTimer.unref?.()
  try {
    state = await waitForTurn({ remote, turnId, deadline })
  } catch (error) {
    if (error.message !== 'turn-timeout') throw error
    timedOut = true
    process.stdout.write(`  ${label}: exceeded ${maxSeconds}s, stopping the turn\n`)
    await remote.stop().catch(() => {})
    try {
      state = await waitForTurn({ remote, turnId, deadline: Date.now() + 60_000 })
    } catch {
      state = null
    }
  } finally {
    settled = true
    clearTimeout(stopTimer)
  }
  return { state, timedOut }
}

/**
 * Assemble one turn's record from the hub projection + the companion run-log
 * metrics. Shared by every turn the harness runs (first, follow-up) so the
 * telemetry fields stay identical; the confirmation answer phase keeps its
 * own historical shape.
 */
function assembleTurn(baseTurn, metrics, timedOut, state) {
  const turn = {
    ...baseTurn,
    status: timedOut ? 'timeout' : baseTurn.status,
    waitingForUser: baseTurn.waitingForUser === true,
  }
  turn.steps = metrics.steps
  turn.toolCalls = metrics.toolCalls
  turn.failedCalls = metrics.failedCalls
  turn.failed = metrics.failed
  turn.toolCounts = metrics.toolCounts
  turn.inputTokens = Number(metrics.usage?.inputTokens) || 0
  turn.outputTokens = Number(metrics.usage?.outputTokens) || 0
  turn.cacheReadTokens = Number(metrics.usage?.cacheReadTokens) || 0
  turn.totalTokens = Number(metrics.usage?.totalTokens) || turn.inputTokens + turn.outputTokens
  turn.usage = metrics.usage
  turn.finalText = metrics.finalText
  turn.logOk = metrics.logOk
  turn.logComplete = metrics.logOk !== null
  turn.reportedLabel = metrics.reportedLabel
  turn.loggedFailedCalls = metrics.loggedFailedCalls
  // Q4: dead steps / retries / recovery, read from the same run log.
  turn.deadSteps = metrics.deadSteps
  turn.deadRetried = metrics.deadRetried
  turn.deadGaveUp = metrics.deadGaveUp
  turn.deadRetryErrors = metrics.deadRetryErrors
  turn.deadKinds = metrics.deadKinds
  turn.assistantLeaked = metrics.assistantLeaked
  turn.turnRetries = metrics.turnRetries
  turn.retries = metrics.deadRetried + metrics.turnRetries
  turn.deadTurn = metrics.deadTurn
  turn.deadTurnKind = metrics.deadTurnKind
  turn.recovered = (metrics.deadSteps > 0 || metrics.turnRetries > 0) && metrics.logOk === true
  // M2 plan carry-over telemetry.
  turn.planOutcome = metrics.planOutcome
  turn.planRevision = metrics.planRevision
  turn.planSeeded = metrics.planSeeded
  turn.planNudges = metrics.planNudges
  turn.planStaleReminders = metrics.planStaleReminders
  turn.planFinalReason = metrics.planFinalReason
  if (turn.wallMs === null || turn.wallMs === 0) turn.wallMs = metrics.logWallMs
  turn.toolMs = metrics.toolMs
  turn.captureMs = metrics.captureMs
  turn.encodeMs = metrics.encodeMs
  turn.captureCount = metrics.captureCount
  turn.encodeCount = metrics.encodeCount
  turn.firstEventMs = metrics.firstEventMs
  turn.reasoningChars = metrics.reasoningChars
  turn.reasoningP90Chars = metrics.reasoningP90Chars
  turn.sleepMs = metrics.sleepMs
  turn.validationFailures = metrics.validationFailures
  turn.stepTtftP50Ms = metrics.stepTtftP50Ms
  turn.stepGenMs = metrics.stepGenMs
  turn.stepDecodeTokPerSec = metrics.stepDecodeTokPerSec
  turn.nonToolMs = typeof turn.wallMs === 'number' && turn.wallMs >= 0 ? Math.max(0, turn.wallMs - metrics.toolMs) : null
  if (timedOut && turn.status !== 'timeout') turn.status = 'timeout'
  // The hub projection after the turn shows what panel/phone clients get
  // (label, usage, failedCalls) without scraping private logs.
  turn.finalTurnState = state?.turn ?? null
  return turn
}

/**
 * V0 measurement (MARATHON-V2-PLAN.md §3.1): the fixture SERVER's own accept
 * timestamps for every POST of a run, so window labels can be derived from
 * server-side progress instead of judgment. Additive; default behavior
 * unchanged. `acceptedAt` is the server clock (same host as events.jsonl);
 * `turnId` is attributed by the turn's startedAt/endedAt window; duplicates
 * are preserved (a re-POSTed step is a redo, detectable downstream).
 */
function serverRecordsFrom(fixtureServer, windows) {
  const records = []
  let get = 0
  let post = 0
  let other = 0
  for (const request of fixtureServer.requests) {
    const method = String(request.method ?? '').toUpperCase()
    if (method === 'GET') get += 1
    else if (method === 'POST') post += 1
    else other += 1
    if (method !== 'POST') continue
    let body = null
    try { body = JSON.parse(request.body) } catch { /* non-JSON body */ }
    const isRecordBody = body !== null && typeof body === 'object'
    const t = Date.parse(request.at)
    const win = windows.find(w => w.start && w.end && t >= Date.parse(w.start) && t <= Date.parse(w.end) + 5000)
    records.push({
      step: Number.isSafeInteger(body?.step) ? body.step : null,
      acceptedAt: request.at,
      method: 'POST',
      path: request.path,
      word: typeof body?.word === 'string' ? body.word : null,
      receipt: typeof body?.receipt === 'string' ? body.receipt : null,
      body: isRecordBody && JSON.stringify(body).length <= 2000 ? body : null,
      turnId: win?.turnId ?? null,
    })
  }
  const all = fixtureServer.requests
  const summary = {
    total: all.length,
    get,
    post,
    other,
    firstAt: all.length > 0 ? all[0].at : null,
    lastAt: all.length > 0 ? all[all.length - 1].at : null,
  }
  return { records, summary }
}

function summarizeBatch({ results, repeat, completed, stopReason, persistenceErrors }) {
  const summary = {
    required: results.length * repeat, recorded: 0,
    pass: 0, partial: 0, fail: 0, skipped: 0, missing: 0, invalid: 0,
    incomplete: 0, incompleteRuns: [], collateralFailures: 0,
    stopped: stopReason !== null, stopReason,
    artifactFailures: persistenceErrors.length,
  }
  for (const { scenario, runs } of results) {
    summary.recorded += runs.length
    summary.invalid += runs.filter(run => !Number.isInteger(run.runIndex) || run.runIndex < 0 || run.runIndex >= repeat).length
    for (let index = 0; index < repeat; index += 1) {
      const matches = runs.filter(run => run.runIndex === index)
      if (matches.length === 0) { summary.missing += 1; continue }
      if (matches.length !== 1) { summary.invalid += matches.length; continue }
      const run = matches[0]
      if (run.skipped) { summary.skipped += 1; continue }
      const status = run.check?.status
      if (['pass', 'partial', 'fail'].includes(status)) summary[status] += 1
      else summary.invalid += 1
      if (run.collateral?.ok === false) summary.collateralFailures += 1
      const reasons = []
      const requireTurn = (turn, label, expected = 'done') => {
        if (turn?.status !== expected) reasons.push(`${label}: expected ${expected}, got ${turn?.status ?? 'missing'}`)
        if (turn?.logComplete !== true) reasons.push(`${label}: missing turn-end log`)
      }
      // A deliberate first-turn stop is valid only for a verified multi-turn
      // scenario. Model labels and tool outcomes never replace its checker.
      requireTurn(run.turn, 'turn', scenario.followUp ? 'stopped' : 'done')
      if (scenario.followUp) {
        if (run.followUp?.stop?.requested !== true || run.followUp?.verification?.ok !== true) reasons.push('missing verified follow-up setup')
        requireTurn(run.followUp?.turn, 'follow-up')
      }
      if (scenario.answer !== undefined) {
        if (run.answer?.responded !== true) reasons.push('missing confirmation answer')
        requireTurn(run.answer, 'answer')
      }
      if (reasons.length > 0) {
        summary.incomplete += 1
        summary.incompleteRuns.push({ scenario: scenario.name, runIndex: index, reasons })
      }
    }
  }
  summary.complete = completed && !summary.stopped && summary.missing === 0 && summary.skipped === 0 && summary.invalid === 0 && summary.incomplete === 0
  summary.allPassed = summary.required > 0 && summary.complete && summary.pass === summary.required && summary.collateralFailures === 0 && summary.artifactFailures === 0
  return summary
}

async function runModelBatch(options, scenarios) {
  const apiKey = (process.env.CRAZYAGENT_API_KEY ?? '').trim()
  if (apiKey.length === 0) {
    throw new Error('CRAZYAGENT_API_KEY is not set. Export the model key in the environment (the harness never reads the key file).')
  }
  const dshHome = resolve(options.dshHome ?? DEFAULT_DSH_HOME)
  await prepareDshHome(options.dshHome ?? DEFAULT_DSH_HOME, options.resetDshHome)
  const runRoot = mkdtempSync(join(tmpdir(), 'ca-model-eval-'))
  const edgeProfile = join(runRoot, 'edge-profile')
  const companionLog = join(runRoot, 'companion.log')
  const downloadsDir = join(runRoot, 'Downloads')
  mkdirSync(edgeProfile, { recursive: true })
  mkdirSync(downloadsDir, { recursive: true })
  // Edge 157 does not let the CDP Browser.setDownloadBehavior override
  // redirect downloads started through the chrome.downloads API (the
  // executor's browser_download path): they land in the profile default
  // ~/Downloads unless the profile itself says otherwise (measured via the
  // files gate suite, 2026-11-16). Set the profile preference BEFORE Edge
  // starts so the harness Downloads folder is the real download directory;
  // routeDownloads keeps the CDP override for navigational downloads.
  mkdirSync(join(edgeProfile, 'Default'), { recursive: true })
  writeFileSync(join(edgeProfile, 'Default', 'Preferences'), JSON.stringify({
    download: { default_directory: downloadsDir, prompt_for_download: false, directory_upgrade: true },
    savefile: { default_directory: downloadsDir },
  }))
  const logsRoot = join(dshHome, 'browser-agent', 'logs')
  const startedAt = nowIso()
  const sourceIdentity = captureSourceIdentity(ROOT) // start snapshot, not loaded-extension identity
  const results = scenarios.map(scenario => ({ scenario, runs: [] }))
  let totalTokens = 0
  let stopReason = null
  let completed = false
  let batchError = null
  let artifactSaved = false
  const persistenceErrors = []
  const summary = () => summarizeBatch({ results, repeat: options.repeat, completed, stopReason, persistenceErrors })
  const outputPath = options.json ?? join(
    BASELINES_DIR,
    `${new Date().toISOString().replace(/[:.]/gu, '-')}${options.label ? `-${options.label}` : ''}.json`,
  )
  const buildBatch = () => ({
    startedAt,
    finishedAt: completed || batchError ? nowIso() : null,
    mode: options.acceptance ? 'acceptance' : 'measurement',
    summary: summary(),
    artifact: { path: outputPath, errors: [...persistenceErrors] },
    model: options.model,
    effort: options.effort,
    confirmIrreversible: options.confirmIrreversible === true,
    planMode: options.plan === true,
    marathonMode: options.marathon === true,
    armingPath: options.marathon
      ? 'POST /marathon {enabled:true} then bare prompt'
      : options.plan ? 'planMode:true per message (/plan)' : 'bare prompt',
    node: process.version,
    sourceIdentity,
    browser: edge?.version?.Browser ?? null,
    dshHome,
    repeat: options.repeat,
    maxTurnSeconds: options.maxTurnSeconds,
    maxTotalTokens: options.maxTotalTokens || null,
    totalTokens,
    stopReason,
    scenarios: results.map(group => ({
      name: group.scenario.name,
      fixture: group.scenario.fixture,
      prompt: group.scenario.prompt,
      file: group.scenario.file,
      runs: group.runs.map(run => ({
        runIndex: run.runIndex,
        turnId: run.accepted?.turnId ?? null,
        status: run.check.status,
        reasons: run.check.reasons,
        evidence: run.check.evidence,
        collateral: run.collateral,
        turn: run.turn,
        answer: run.answer ?? null,
        marathonArm: run.marathonArm ?? null,
        followUp: run.followUp ?? null,
        serverRecords: run.serverRecords ?? null,
        serverRequestSummary: run.serverRequestSummary ?? null,
        voidedAttempts: run.voidedAttempts ?? null,
        skipped: run.skipped ?? false,
      })),
    })),
  })
  const writeBatch = () => {
    const pendingPath = `${outputPath}.${randomUUID()}.tmp`
    try {
      mkdirSync(dirname(outputPath), { recursive: true })
      writeFileSync(pendingPath, `${JSON.stringify(buildBatch(), null, 2)}\n`, { flag: 'wx' })
      renameSync(pendingPath, outputPath)
      artifactSaved = true
    } catch (error) {
      artifactSaved = false
      persistenceErrors.push({ at: nowIso(), message: error.message })
      process.stderr.write(`model-eval: could not write ${outputPath}: ${error.message}\n`)
    } finally {
      try { rmSync(pendingPath, { force: true }) } catch { /* only this save's temporary artifact */ }
    }
  }

  /** @type {{close: () => Promise<void>} | null} */
  let fixtureServer = null
  /** @type {Awaited<ReturnType<typeof startCompanion>> | null} */
  let companion = null
  /** @type {Awaited<ReturnType<typeof startEdge>> | null} */
  let edge = null
  /** @type {PageController | null} */
  let page = null

  try {
    fixtureServer = await startFixtureServer()
    const bridgePort = await freePort()
    const remotePort = await freePort()
    companion = await startCompanion({
      dshHome,
      bridgePort,
      remotePort,
      model: options.model,
      effort: options.effort,
      apiKey,
      logPath: companionLog,
      downloadsDir,
      confirmIrreversible: options.confirmIrreversible,
    })
    const remote = makeRemote({ remoteUrl: companion.remoteUrl, token: companion.token })
    const initialFixture = scenarios[0]?.fixture ?? 'click.html'
    edge = await startEdge({
      profileDir: edgeProfile,
      cdpPort: await freePort(),
      initialUrl: `${fixtureServer.baseUrl}/${initialFixture}`,
      headed: options.headed,
      loadExtension: true,
      verbose: options.verbose,
    })
    await routeDownloads(edge, downloadsDir)
    await injectExtensionSettings({ edge, bridgeUrl: companion.bridgeUrl, token: companion.bridgeToken, verbose: options.verbose })
    await waitForRemoteReady({ remote, bridgePort, companion })
    if (scenarios.some(scenario => scenario.answer !== undefined)) {
      const state = await remote.state()
      if (state.health?.confirmIrreversible !== true) {
        throw new Error('a submit-gate scenario needs the confirmation setting: rerun with --confirm-irreversible')
      }
    }
    await until('the companion run log', () => {
      const dir = newestRunDir(logsRoot)
      return dir !== null && existsSync(join(dir, 'events.jsonl')) ? dir : null
    }, 20_000)
    await until('the initial page target', async () => {
      const targets = await listTargets(edge.cdpHttp)
      return targets.find(target => target.type === 'page')
    }, 20_000)
    page = new PageController({ edge, fixtureBaseUrl: fixtureServer.baseUrl })
    await page.ensure()
    const eventsPath = resolveRunEvents(logsRoot, null)
    process.stdout.write(`model-eval: ${options.model} @ ${options.effort}${options.plan ? ' · /plan' : ''}${options.marathon ? ' · /marathon' : ''} · ${scenarios.length} scenario(s) × ${options.repeat}\n`)
    process.stdout.write(`isolated home: ${dshHome}\nscratch: ${runRoot}\n\n`)

    for (const { scenario, runs: scenarioRuns } of results) {
      for (let index = 0; index < options.repeat; index += 1) {
        if (stopReason !== null) {
          scenarioRuns.push({ runIndex: index, skipped: true, reason: stopReason, check: { status: 'fail', reasons: [stopReason], evidence: null }, turn: { ...EMPTY_TURN } })
          continue
        }
        // Reset page + conversation so every run starts from the same state.
        // M2 follow-up scenarios get up to 3 setup attempts: a run whose
        // deterministic stop or between-turn verification does not land is
        // voided and retried from a fresh chat, with the reason recorded.
        const maxAttempts = scenario.followUp ? 3 : 1
        const voidedAttempts = []
        let runRecord = null
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        await page.reset(scenario.fixture)
        if (typeof scenario.setup === 'function') await scenario.setup(makeCtx({ fixtureServer, page, turn: EMPTY_TURN, edge, downloadsDir }))
        // A settled turn may be idle, waiting_for_user (help/confirmation) or
        // error; only an active turn blocks starting a fresh chat.
        await until('the companion to be settled before a new chat', async () => {
          const state = await remote.state()
          const status = String(state.turn?.status ?? '')
          return ['running', 'stopping', 'starting'].includes(status) ? null : state
        }, 60_000)
        try {
          await remote.newChat()
        } catch (error) {
          if (!(error instanceof ApiError) || error.status !== 409) throw error
          await sleep(500)
          await remote.newChat()
        }
        resetDownloads(downloadsDir)
        await page.reset(scenario.fixture)
        if (typeof scenario.setup === 'function') await scenario.setup(makeCtx({ fixtureServer, page, turn: EMPTY_TURN, edge, downloadsDir }))
        fixtureServer.reset()

        // /marathon arming (M1+): every run starts from a known initial state —
        // the fresh chat must have the companion-owned switch OFF — then the
        // harness enables it explicitly, verifies ON, and sends a bare prompt.
        // Fails loudly on pre-M1 pins (no /state.marathon projection, no
        // POST /marathon route); never falls back to another arming path.
        let marathonArm = null
        if (options.marathon) {
          const preState = await remote.state()
          if (preState?.marathon?.enabled !== false) {
            throw new Error(`--marathon needs the M1+ marathon switch: expected /state.marathon.enabled === false after /new, got ${JSON.stringify(preState?.marathon ?? null)} (pre-M1 pin or unknown initial state) — refusing to run`)
          }
          let enableResponse
          try {
            enableResponse = await remote.setMarathon(true)
          } catch (error) {
            throw new Error(`--marathon: POST /marathon failed (${error.message}) — the pinned commit must include the M1 marathon route; no fallback`)
          }
          const postState = await remote.state()
          if (enableResponse?.enabled !== true || postState?.marathon?.enabled !== true) {
            throw new Error(`--marathon: the switch did not enable (response ${JSON.stringify(enableResponse ?? null)}, state ${JSON.stringify(postState?.marathon ?? null)})`)
          }
          marathonArm = {
            path: 'POST /marathon {enabled:true} then bare prompt',
            initialOffVerified: true,
            enabledVerified: true,
            sequence: enableResponse.sequence ?? null,
          }
        }

        const maxTurnSeconds = Number(scenario.maxTurnSeconds ?? options.maxTurnSeconds)
        let accepted
        try {
          accepted = await remote.send(scenario.prompt, options.plan ? { planMode: true } : {})
        } catch (error) {
          if (error instanceof ApiError && ['TURN_BUSY', 'TURN_STOPPING', 'SESSION_CHANGING', 'RUNTIME_NOT_READY'].some(code => String(error.body?.error?.code ?? '').includes(code))) {
            await sleep(1_000)
            accepted = await remote.send(scenario.prompt, options.plan ? { planMode: true } : {})
          } else {
            throw error
          }
        }
        // M2 stop trigger: while turn 1 runs, poll the scenario's stopWhen
        // every 250ms and POST /stop the moment it fires (deterministic
        // mid-turn stop, e.g. right after the fixture server records step 4).
        let stopTrigger = null
        let turnSettled = false
        let stopPoller = Promise.resolve()
        if (scenario.followUp) {
          stopPoller = (async () => {
            for (;;) {
              await sleep(250)
              if (turnSettled) return
              let fire = false
              try {
                fire = (await scenario.stopWhen(makeCtx({ fixtureServer, page, turn: EMPTY_TURN, edge, downloadsDir }))) === true
              } catch { fire = false }
              if (fire) {
                stopTrigger = { at: nowIso() }
                await remote.stop().catch(() => {})
                return
              }
            }
          })()
        }
        const waited = await waitForTurnWithWatchdog({ remote, turnId: accepted.turnId, maxSeconds: maxTurnSeconds, label: `${scenario.name} run ${index + 1}` })
        turnSettled = true
        await stopPoller
        const { state, timedOut } = waited
        const baseTurn = state === null ? { ...EMPTY_TURN, status: 'timeout' } : turnFromState(state)
        await waitForTurnEndInLog(eventsPath, accepted.turnId)
        const metrics = readTurnMetrics(eventsPath, accepted.turnId)
        const turn = assembleTurn(baseTurn, metrics, timedOut, state)
        totalTokens += turn.totalTokens

        // M2 follow-up phase: turn 1 must have been stopped by the scenario
        // trigger, and the between-turn /state must satisfy the scenario's
        // verification (stopped, marathon on, carried plan with open items).
        // Otherwise the run is voided and retried — it must actually exercise
        // the seed. Turn 2 is the bare follow-up in the SAME chat.
        let followUp = null
        if (scenario.followUp) {
          if (turn.status !== 'stopped' || stopTrigger === null || timedOut) {
            const reason = turn.status !== 'stopped'
              ? `turn 1 ended '${turn.status}' before the deterministic stop landed`
              : 'turn 1 was stopped by the deadline watchdog, not the scenario trigger'
            voidedAttempts.push({ attempt, reason, turn1Status: turn.status, stopRequested: stopTrigger !== null, turn1WallMs: turn.wallMs ?? null })
            process.stdout.write(`  ${scenario.name} run ${index + 1} attempt ${attempt}: VOID — ${reason}; retrying from a fresh chat\n`)
            continue
          }
          const betweenState = await remote.state()
          let verification
          try {
            verification = await scenario.verifyBetweenTurns(betweenState, makeCtx({ fixtureServer, page, turn, edge, downloadsDir }))
          } catch (error) {
            verification = { ok: false, reasons: [`verifyBetweenTurns threw: ${error.message}`], evidence: null }
          }
          if (verification?.ok !== true) {
            const reason = `between-turn verification failed: ${(verification?.reasons ?? ['no verdict']).join('; ')}`
            voidedAttempts.push({ attempt, reason, verification: verification ?? null })
            process.stdout.write(`  ${scenario.name} run ${index + 1} attempt ${attempt}: VOID — ${reason}; retrying from a fresh chat\n`)
            continue
          }
          const followUpSeconds = Number(scenario.followUp.maxTurnSeconds ?? maxTurnSeconds)
          let accepted2
          try {
            accepted2 = await remote.send(scenario.followUp.text)
          } catch (error) {
            if (error instanceof ApiError && ['TURN_BUSY', 'TURN_STOPPING', 'SESSION_CHANGING', 'RUNTIME_NOT_READY'].some(code => String(error.body?.error?.code ?? '').includes(code))) {
              await sleep(1_000)
              accepted2 = await remote.send(scenario.followUp.text)
            } else {
              throw error
            }
          }
          const waited2 = await waitForTurnWithWatchdog({ remote, turnId: accepted2.turnId, maxSeconds: followUpSeconds, label: `${scenario.name} run ${index + 1} follow-up` })
          const baseTurn2 = waited2.state === null ? { ...EMPTY_TURN, status: 'timeout' } : turnFromState(waited2.state)
          await waitForTurnEndInLog(eventsPath, accepted2.turnId)
          const metrics2 = readTurnMetrics(eventsPath, accepted2.turnId)
          const turn2 = assembleTurn(baseTurn2, metrics2, waited2.timedOut, waited2.state)
          totalTokens += turn2.totalTokens
          const afterState = await remote.state()
          followUp = {
            text: scenario.followUp.text,
            turnId: accepted2.turnId,
            turn: turn2,
            stop: { requested: true, at: stopTrigger.at, turn1Outcome: turn.outcome ?? null },
            betweenState: { turn: betweenState?.turn ?? null, marathon: betweenState?.marathon ?? null },
            verification: verification ?? null,
            afterState: { turn: afterState?.turn ?? null, marathon: afterState?.marathon ?? null },
          }
        }

        // Confirmation answer phase (B9a submit-gate): when the scenario arms a
        // decision, read the independent pre-answer ground truth, then answer
        // the waiting confirmation through the same remote API a phone uses.
        let answer = null
        if (scenario.answer === 'approve' || scenario.answer === 'deny') {
          const requested = turn.waitingForUser === true && state?.confirm != null
          let preAnswerCount = null
          try {
            preAnswerCount = await scenario.preAnswerState(makeCtx({ fixtureServer, page, turn, edge, downloadsDir }))
          } catch { /* the checker reports the missing evidence */ }
          if (requested) {
            const answerAccepted = await remote.send('', { confirm: scenario.answer })
            const answerDeadline = Date.now() + maxTurnSeconds * 1_000
            let answerState = null
            let answerTimedOut = false
            try {
              answerState = await waitForTurn({ remote, turnId: answerAccepted.turnId, deadline: answerDeadline })
            } catch (error) {
              if (error.message !== 'turn-timeout') throw error
              answerTimedOut = true
              await remote.stop().catch(() => {})
              try {
                answerState = await waitForTurn({ remote, turnId: answerAccepted.turnId, deadline: Date.now() + 60_000 })
              } catch { answerState = null }
            }
            await waitForTurnEndInLog(eventsPath, answerAccepted.turnId)
            const answerMetrics = readTurnMetrics(eventsPath, answerAccepted.turnId)
            const answerBase = answerState === null ? { status: 'timeout' } : turnFromState(answerState)
            const answerTokens = Number(answerMetrics.usage?.totalTokens) || 0
            totalTokens += answerTokens
            answer = {
              decision: scenario.answer,
              requested: true,
              responded: true,
              preAnswerCount,
              turnId: answerAccepted.turnId,
              status: answerTimedOut ? 'timeout' : answerBase.status,
              logComplete: answerMetrics.logOk !== null,
              wallMs: answerBase.wallMs ?? answerMetrics.logWallMs ?? null,
              steps: answerMetrics.steps,
              toolCalls: answerMetrics.toolCalls,
              failedCalls: answerMetrics.failedCalls,
              failed: answerMetrics.failed,
              totalTokens: answerTokens,
              finalText: answerMetrics.finalText,
              reportedLabel: answerMetrics.reportedLabel,
              deadSteps: answerMetrics.deadSteps,
              deadGaveUp: answerMetrics.deadGaveUp,
              turnRetries: answerMetrics.turnRetries,
              retries: answerMetrics.deadRetried + answerMetrics.turnRetries,
              deadTurn: answerMetrics.deadTurn,
              deadTurnKind: answerMetrics.deadTurnKind,
              recovered: (answerMetrics.deadSteps > 0 || answerMetrics.turnRetries > 0) && answerMetrics.logOk === true,
            }
          } else {
            answer = { decision: scenario.answer, requested: false, responded: false, preAnswerCount }
          }
        }

        const ctx = makeCtx({ fixtureServer, page, turn, edge, downloadsDir, answer, followUp, help: state?.help ?? null })
        let check
        try {
          check = normalizeCheck(await scenario.check(ctx))
        } catch (error) {
          check = { status: 'fail', reasons: [`check() threw: ${error.message}`], evidence: null }
        }
        let collateral = null
        if (typeof scenario.collateral === 'function') {
          try {
            collateral = await scenario.collateral(ctx)
          } catch (error) {
            collateral = { ok: false, error: error.message }
          }
        }
        const turnWindows = [
          { turnId: accepted.turnId, start: turn.finalTurnState?.startedAt ?? null, end: turn.finalTurnState?.endedAt ?? null },
        ]
        if (followUp) {
          turnWindows.push({ turnId: followUp.turnId, start: followUp.turn.finalTurnState?.startedAt ?? null, end: followUp.turn.finalTurnState?.endedAt ?? null })
        }
        const serverSide = serverRecordsFrom(fixtureServer, turnWindows)
        runRecord = {
          runIndex: index,
          accepted: { turnId: accepted.turnId, clientMessageId: accepted.clientMessageId },
          check,
          collateral,
          turn,
          answer,
          marathonArm,
          followUp,
          serverRecords: serverSide.records,
          serverRequestSummary: serverSide.summary,
          voidedAttempts: voidedAttempts.length > 0 ? [...voidedAttempts] : null,
          finishedAt: nowIso(),
        }
        break
        }
        if (runRecord === null) {
          // Every setup attempt was voided: record the run as a fail with the
          // void reasons rather than silently dropping it.
          runRecord = {
            runIndex: index,
            accepted: null,
            check: { status: 'fail', reasons: [`setup voided ${maxAttempts}×: ${voidedAttempts.map(entry => entry.reason).join('; ')}`], evidence: { voidedAttempts } },
            collateral: null,
            turn: { ...EMPTY_TURN },
            answer: null,
            marathonArm: null,
            followUp: null,
            serverRecords: [],
            serverRequestSummary: null,
            voidedAttempts,
            finishedAt: nowIso(),
          }
        }
        scenarioRuns.push(runRecord)
        const t1 = runRecord.turn
        printTable([[
          scenario.name,
          index + 1,
          runRecord.check.status.toUpperCase(),
          t1.status,
          fmtMs(t1.wallMs),
          t1.steps,
          t1.toolCalls,
          t1.failedCalls,
          retryCell(t1),
          `${t1.inputTokens}/${t1.outputTokens}`,
          runRecord.followUp
            ? `stopped; follow-up: ${runRecord.followUp.text.slice(0, 40)}`
            : (runRecord.check.reasons.length > 0 ? runRecord.check.reasons.join('; ') : (t1.waitingForUser ? 'waiting_for_user' : '')),
        ]])
        if (runRecord.followUp) {
          const t2 = runRecord.followUp.turn
          printTable([[
            scenario.name,
            `${index + 1}→2`,
            runRecord.check.status.toUpperCase(),
            t2.status,
            fmtMs(t2.wallMs),
            t2.steps,
            t2.toolCalls,
            t2.failedCalls,
            retryCell(t2),
            `${t2.inputTokens}/${t2.outputTokens}`,
            runRecord.check.reasons.length > 0 ? runRecord.check.reasons.join('; ') : (t2.waitingForUser ? 'waiting_for_user' : ''),
          ]])
        }
        writeBatch()
        if (options.maxTotalTokens > 0 && totalTokens >= options.maxTotalTokens) {
          stopReason = `stopped by --max-total-tokens (${totalTokens} >= ${options.maxTotalTokens})`
        }
      }
    }

    completed = true
  } catch (error) {
    batchError = error
    stopReason = `batch error: ${error.message}`
  } finally {
    // Decide the exit status only after the final save, not before a finally
    // block that can discover lost evidence. Checkpoint saves are never final.
    writeBatch()
    try { page?.close() } catch { /* best effort */ }
    await edge?.stop().catch(() => {})
    await companion?.stop().catch(() => {})
    await fixtureServer?.close().catch(() => {})
    if (!options.keep) {
      safeRemoveTemp(runRoot)
    } else {
      process.stdout.write(`kept scratch: ${runRoot}\n`)
      process.stdout.write(`companion log: ${companionLog}\n`)
    }
  }
  process.stdout.write('\n')
  printSummary(results, options.repeat)
  const finalSummary = summary()
  process.stdout.write(`batch summary: ${JSON.stringify(finalSummary)}\n`)
  if (artifactSaved && persistenceErrors.length === 0) process.stdout.write(`batch JSON: ${outputPath}\n`)
  else process.stdout.write(`batch artifact ${artifactSaved ? 'saved after earlier persistence failures' : 'NOT saved; any existing file is not a final report'}: ${outputPath}\n`)
  process.stdout.write(`total tokens: ${totalTokens}\n`)
  if (batchError) throw batchError
  return options.acceptance && !finalSummary.allPassed ? 1 : 0
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const options = parseCli(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return 0
  }
  const scenarios = await loadScenarios(options.scenarios)
  if (options.list) {
    for (const scenario of scenarios) {
      process.stdout.write(`${pad(scenario.name, 22)} fixture ${pad(scenario.fixture, 22)} ${clip(scenario.prompt, 120)}\n`)
    }
    return 0
  }
  const run = options.selfTest ? runSelfTest(options, scenarios) : runModelBatch(options, scenarios)
  const interrupted = new Promise(resolve => {
    process.once('SIGINT', () => resolve(130))
    process.once('SIGTERM', () => resolve(143))
  })
  return await Promise.race([run, interrupted])
}

function finish(code) {
  process.exitCode = code
  // Safety net: if a failed step ever leaks a detached child handle, exit
  // instead of hanging the command after its result was already decided.
  const guard = setTimeout(() => process.exit(code), 3_000)
  guard.unref?.()
}

// Run only as a CLI; importing the module (unit tests read readTurnMetrics)
// must not start a batch. Same guard as scripts/analyze-failures.mjs.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .then(code => finish(code ?? 0))
    .catch(error => {
      process.stderr.write(`model-eval: ${error.message}\n`)
      if (error.stack && process.env.MODEL_EVAL_DEBUG === '1') process.stderr.write(`${error.stack}\n`)
      finish(1)
    })
}