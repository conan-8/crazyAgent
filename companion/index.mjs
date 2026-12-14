#!/usr/bin/env node
/**
 * crazyAgent companion: the local bridge between the Chrome side panel and a
 * DSH 0.2.1 runtime (sdk-minimal profile + browser-use provider).
 *
 * The model route is OpenRouter. The side panel supplies the API key and picks
 * an image-capable model; the companion writes a small generated DSH overlay,
 * passes the key to DSH as CRAZYAGENT_API_KEY, and warms/restarts the runtime.
 *
 * The companion prints a pairing token. Paste it into the side panel Settings.
 * It binds loopback only; nothing is exposed to the network.
 *
 * Debug logs: .dsh-home/browser-agent/logs/<runId>/
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Bridge } from './bridge.mjs'
import { DshRunner } from './dsh.mjs'
import { LogStore, formatTerminalMessage } from './log-store.mjs'
import { captureSourceIdentity } from './source-identity.mjs'
import { LifetimeUsageStore, createTurnCostTracker } from './lifetime-usage.mjs'
import { SessionController, uiRejectionFrame } from './session-controller.mjs'
import { marathonFrameBody } from './marathon.mjs'
import { createAdaptiveWatchJudge } from './watch-judge.mjs'
import { createConfirmGate } from './confirm-gate.mjs'
import { DECISION_WATCH_JUDGE_LIMITS, WATCH_JUDGE_LIMITS } from './watcher.mjs'
import { RemoteHub } from './remote-hub.mjs'
import { DEFAULT_REMOTE_PORT, RemoteServer } from './remote-server.mjs'
import { createRemoteTokenSource, resolveRemoteToken } from './remote-token.mjs'
import { PushRegistry, PushService, createFcmProvider, pushTypeForTurn } from './remote-push.mjs'
import { PROTOCOL_VERSION, errorMessage } from './protocol.mjs'
import { clearKeyFile, resolveApiKey, writeKeyFile } from './credentials.mjs'
import { normalizeDecisionModelPolicy, readSettings, writeSettings } from './settings.mjs'
import { DiaryStore } from './diary.mjs'
import { createDiarySuggester } from './diary-suggester.mjs'
import { Updater } from './updater.mjs'
import {
  DEFAULT_BASE_URL,
  baseEffortFor,
  buildLlmConfig,
  fetchModels,
  findModel,
  normalizeBaseUrl,
  normalizeReasoningEffort,
  readLlmConfig,
  resolveRequestMaxTokens,
  splitRoutingSuffix,
  validateApiKey,
  writeLlmConfig,
  writeLlmPatch,
} from './openrouter.mjs'
import {
  createOpenRouterRoutingProxy,
  effectiveOpenRouterRouting,
  isOpenRouterBaseUrl,
  normalizeOpenRouterRouting,
} from './openrouter-proxy.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const VERSION = '2.8.0'
const PROVIDER = 'openrouter'

const BOOLEAN_FLAGS = new Set(['no-dsh', 'no-auto-capture', 'new-token', 'help', 'remote', 'pair-remote', 'new-remote-token', 'confirm-irreversible', 'no-auto-update'])

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {Record<string, string | boolean>} */
  const out = {}
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === undefined) continue
    if (!token.startsWith('--')) continue
    const raw = token.slice(2)
    const eq = raw.indexOf('=')
    if (eq !== -1) {
      out[raw.slice(0, eq)] = raw.slice(eq + 1)
      continue
    }
    if (BOOLEAN_FLAGS.has(raw)) {
      out[raw] = true
      continue
    }
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      out[raw] = next
      i += 1
    } else {
      out[raw] = true
    }
  }
  return out
}

const cli = parseArgs(process.argv.slice(2))

if (cli.help === true) {
  process.stdout.write(`crazyAgent companion ${VERSION}

  --port <n>                    bridge port (default 17871)
  --token <token>               fixed pairing token (default: .dsh-home/browser-agent/token)
  --new-token                   rotate the pairing token
  --base-url <url>              OpenRouter-compatible base URL
                                (default ${DEFAULT_BASE_URL})
  --openrouter-routing <mode>   OpenRouter provider sort: latency (default) or off
                                (also CRAZYAGENT_OPENROUTER_ROUTING)
  --model <id>                  optional initial model id; otherwise choose it in
                                the side panel after entering your API key
  --reasoning-effort <level>    auto (default), off, low, medium, or high
  --max-tokens <n>              output cap (default: selected model's maximum)
  --dsh-home <path>             harness home (default .dsh-home)
  --patch <path>                base profile overlay (default config/browser.patch.yml)
  --credentials <path>         fallback DSH credential file
  --no-dsh                      bridge-only test mode
  --no-auto-capture             do not attach a fresh DOM/text or screenshot view
  --confirm-irreversible        ask before submitting, sending, paying, or deleting
                                (opt-in; overrides the stored setting for this process)
  --remote                      also serve the phone remote API on 127.0.0.1
                                (opt-in; publish only via tailnet-only Tailscale Serve)
  --remote-port <n>             remote API port (default ${DEFAULT_REMOTE_PORT})
  --remote-public-host <host>   accepted Tailscale Serve authority, e.g.
                                host.tailnet.ts.net
  --fcm-credentials <path>      Firebase service-account key for phone push
                                (default .dsh-home/browser-agent/fcm-service-account.json
                                when present; without one, push is off)
  --no-auto-update              never install newer releases automatically
                                (also CRAZYAGENT_AUTO_UPDATE=0)
  --pair-remote                 print the remote token and pairing details, then exit
  --new-remote-token            rotate the remote token (revokes paired phones; a
                                running companion picks it up), then exit
  --help                        this text

The provider API key is entered in the side panel (Settings -> Providers),
or supplied through CRAZYAGENT_API_KEY / OPENROUTER_API_KEY. It is passed to DSH as
CRAZYAGENT_API_KEY and redacted from debug logs.
`)
  process.exit(0)
}

/** @type {LogStore | null} */
let logStore = null

/** @param {string} message */
function log(message) {
  process.stderr.write(formatTerminalMessage(message))
  try {
    logStore?.record('companion', 'terminal', { message }, { severity: 'info', noSignal: true })
  } catch {
    // Logging must never break startup or a turn.
  }
}

const port = Number(cli.port ?? process.env.CRAZYAGENT_PORT ?? 17871)
const host = '127.0.0.1'
const dshHome = resolve(String(cli['dsh-home'] ?? process.env.CRAZYAGENT_DSH_HOME ?? join(ROOT, '.dsh-home')))
const workspace = join(dshHome, 'workspace')
const browserDir = join(dshHome, 'browser-agent')
const tokenFile = join(browserDir, 'token')
const apiKeyFile = join(browserDir, 'api-key')
const llmConfigPath = join(browserDir, 'llm.json')
const llmPatchPath = join(browserDir, 'llm.patch.yml')
const patchFile = resolve(String(cli.patch ?? process.env.CRAZYAGENT_PATCH ?? join(ROOT, 'config', 'browser.patch.yml')))
const credentialsPath = resolve(String(
  cli.credentials
  ?? process.env.CRAZYAGENT_CREDENTIALS_PATH
  ?? join(homedir(), '.dsh', '.credentials.yaml'),
))
const baseUrlOption = normalizeBaseUrl(
  typeof cli['base-url'] === 'string'
    ? cli['base-url']
    : process.env.CRAZYAGENT_BASE_URL ?? DEFAULT_BASE_URL,
)
const modelOverride = typeof cli.model === 'string'
  ? cli.model
  : process.env.CRAZYAGENT_MODEL ?? undefined
const reasoningEffort = normalizeReasoningEffort(
  typeof cli['reasoning-effort'] === 'string'
    ? cli['reasoning-effort']
    : process.env.CRAZYAGENT_REASONING_EFFORT ?? 'auto',
)
// An explicit process flag/env overrides the saved UI choice for this process;
// without either, saved settings remain authoritative.
const reasoningEffortOverride = typeof cli['reasoning-effort'] === 'string' || typeof process.env.CRAZYAGENT_REASONING_EFFORT === 'string'
  ? reasoningEffort
  : undefined
const maxTokensOption = cli['max-tokens'] ?? process.env.CRAZYAGENT_MAX_TOKENS
const maxTokens = maxTokensOption === undefined ? undefined : Number(maxTokensOption)
const noDsh = cli['no-dsh'] === true
const autoCapture = cli['no-auto-capture'] !== true
let openRouterRouting = 'latency'
try {
  openRouterRouting = normalizeOpenRouterRouting(
    typeof cli['openrouter-routing'] === 'string'
      ? cli['openrouter-routing']
      : process.env.CRAZYAGENT_OPENROUTER_ROUTING,
  )
} catch (error) {
  log(errorMessage(error))
  process.exit(2)
}

if (typeof cli.provider === 'string' && cli.provider !== PROVIDER) {
  log(`only the ${PROVIDER} provider is supported in this build (got ${cli.provider})`)
  process.exit(2)
}
if (!Number.isFinite(port) || port < 0 || port > 65535) {
  log(`invalid port ${String(cli.port)}`)
  process.exit(2)
}
if (maxTokens !== undefined && (!Number.isFinite(maxTokens) || maxTokens <= 0)) {
  log(`invalid max tokens ${String(cli['max-tokens'])}`)
  process.exit(2)
}

mkdirSync(workspace, { recursive: true })
mkdirSync(browserDir, { recursive: true })

const remoteEnabled = cli.remote === true
const remotePort = Number(cli['remote-port'] ?? process.env.CRAZYAGENT_REMOTE_PORT ?? DEFAULT_REMOTE_PORT)
const remotePublicHost = typeof cli['remote-public-host'] === 'string'
  ? cli['remote-public-host']
  : process.env.CRAZYAGENT_REMOTE_PUBLIC_HOST ?? undefined
const remoteTokenFile = join(browserDir, 'remote-token')
const defaultFcmCredentials = join(browserDir, 'fcm-service-account.json')
const fcmCredentialsFile = typeof cli['fcm-credentials'] === 'string'
  ? resolve(cli['fcm-credentials'])
  : process.env.CRAZYAGENT_FCM_CREDENTIALS?.trim()
    ? resolve(process.env.CRAZYAGENT_FCM_CREDENTIALS.trim())
    : existsSync(defaultFcmCredentials) ? defaultFcmCredentials : undefined

if (!Number.isInteger(remotePort) || remotePort < 0 || remotePort > 65535 || (remotePort === port && port !== 0)) {
  log(`invalid remote port ${String(cli['remote-port'])}`)
  process.exit(2)
}

// One-shot remote credential operations; they never start the companion.
if (cli['pair-remote'] === true || cli['new-remote-token'] === true) {
  const rotate = cli['new-remote-token'] === true
  const { token: remoteToken, created, rotated } = resolveRemoteToken(remoteTokenFile, { rotate })
  if (rotated) process.stderr.write(formatTerminalMessage('remote token rotated; previously paired phones are revoked (a running companion picks this up within a few seconds)'))
  else if (created) process.stderr.write(formatTerminalMessage('remote token created'))
  if (cli['pair-remote'] === true) {
    const base = remotePublicHost ? `https://${remotePublicHost}/remote/v1` : `https://<your-host>.<tailnet>.ts.net/remote/v1`
    process.stdout.write(`crazyAgent remote pairing

  server URL:   ${base}
  remote token: ${remoteToken}

Paste both into the Android app. The token is a bearer credential for this
browser agent: do not share, screenshot, or commit it. Rotate it with
--new-remote-token. Start the companion with --remote and publish only
127.0.0.1:${remotePort} through tailnet-only Tailscale Serve (never Funnel).
`)
  } else {
    process.stderr.write(formatTerminalMessage('run --pair-remote to show the new token'))
  }
  process.exit(0)
}

/** @returns {string} */
function resolveToken() {
  if (typeof cli.token === 'string' && cli.token.length > 0) return cli.token
  if (cli['new-token'] !== true && existsSync(tokenFile)) {
    const existing = readFileSync(tokenFile, 'utf8').trim()
    if (existing.length > 0) return existing
  }
  const generated = randomBytes(32).toString('hex')
  writeFileSync(tokenFile, generated, { mode: 0o600 })
  try {
    chmodSync(tokenFile, 0o600)
  } catch {
    // Best effort on filesystems without POSIX modes.
  }
  return generated
}

const token = resolveToken()

let dshVersion = 'unknown'
try {
  dshVersion = JSON.parse(readFileSync(join(ROOT, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8')).version
} catch {
  // Diagnostic only.
}

const keyState = resolveApiKey({
  manualKeyPath: apiKeyFile,
  credentialsPath,
  ref: 'OPENROUTER_API_KEY',
})
let apiKey = keyState.apiKey
let apiKeySource = keyState.source
let llmConfig = readLlmConfig(llmConfigPath)
const modelCatalogs = new Map()

// Behavior settings live with the companion so phone-started and panel-less
// turns honor them. The stored value is the default; the CLI flag (or env)
// forces the confirmation flow on for this process, which the harness uses.
const settingsPath = join(browserDir, 'settings.json')
let settings = readSettings(settingsPath)
const confirmIrreversibleOverride = cli['confirm-irreversible'] === true || process.env.CRAZYAGENT_CONFIRM_IRREVERSIBLE === '1'
function confirmIrreversiblePolicy() {
  return confirmIrreversibleOverride || settings.confirmIrreversible === true
}
const watchAutoSteerDisableOverride = process.env.CRAZYAGENT_WATCH_AUTO_STEER === '0'
function watchAutoSteerPolicy() {
  return !watchAutoSteerDisableOverride && settings.watchAutoSteer !== false
}
const diaryAutoSuggestDisableOverride = process.env.CRAZYAGENT_DIARY_AUTO_SUGGEST === '0'
function diaryAutoSuggestPolicy() {
  return !diaryAutoSuggestDisableOverride && settings.diaryAutoSuggest !== false
}
const decisionModelEnvOverride = typeof process.env.CRAZYAGENT_DECISION_MODEL === 'string' && process.env.CRAZYAGENT_DECISION_MODEL.trim().length > 0
  ? normalizeDecisionModelPolicy(process.env.CRAZYAGENT_DECISION_MODEL)
  : null
function decisionModelPolicy() {
  return decisionModelEnvOverride ?? normalizeDecisionModelPolicy(settings.decisionModel)
}

const runId = `run-${new Date().toISOString().replace(/[:.]/gu, '-')}-${randomBytes(3).toString('hex')}`
logStore = new LogStore({
  root: join(browserDir, 'logs'),
  runId,
  secret: token,
  meta: {
    companionVersion: VERSION,
    sourceIdentity: captureSourceIdentity(ROOT),
    dshVersion,
    provider: PROVIDER,
    model: llmConfig?.model.id ?? 'unconfigured',
    baseUrl: llmConfig?.baseUrl ?? baseUrlOption,
    reasoningEffort: llmConfig?.model?.reasoning ? (llmConfig.reasoningEffort ?? reasoningEffort) : null,
    maxTokens: maxTokens ?? llmConfig?.model.maxTokens ?? null,
    bridgeUrl: `ws://${host}:${port}/bridge`,
    dshHome,
    workspace,
    patchFile,
    autoCapture,
  },
})
try {
  await logStore.init()
} catch (error) {
  log(`debug log init failed: ${errorMessage(error)}`)
}

const lifetimeUsage = new LifetimeUsageStore({ file: join(browserDir, 'usage.json') })
const diaryStore = new DiaryStore({ file: join(browserDir, 'diary.json'), log })

if (!existsSync(patchFile)) {
  log(`patch: ${patchFile} not found; the DSH runtime will boot the stock sdk-minimal profile`)
}

/** @type {{state: 'starting' | 'ready' | 'error' | 'disabled', message?: string}} */
let dshStatus = noDsh ? { state: 'disabled' } : { state: 'starting' }
/** @type {DshRunner | undefined} */
let runner
/** @type {RemoteHub | undefined} */
let remoteHub
/** @type {RemoteServer | undefined} */
let remoteServer
/** @type {PushService | undefined} */
let pushService
/** @type {Updater | undefined} */
let updater

/** @param {string} baseUrl @param {boolean} [force] @param {string} [requestApiKey] */
async function getModels(baseUrl, force = false, requestApiKey = undefined) {
  const normalized = normalizeBaseUrl(baseUrl)
  const cached = modelCatalogs.get(normalized)
  if (
    !force
    && cached
    && Date.now() - cached.fetchedAt < 5 * 60 * 1000
    && cached.models.length > 0
  ) {
    return cached.models
  }
  const models = await fetchModels(normalized, requestApiKey ? { apiKey: requestApiKey } : {})
  modelCatalogs.set(normalized, { baseUrl: normalized, fetchedAt: Date.now(), models })
  return models
}

function effortPolicy() {
  return reasoningEffortOverride ?? llmConfig?.reasoningEffort ?? reasoningEffort
}

function currentModelPricing() {
  const modelId = llmConfig?.model?.id
  const baseUrl = llmConfig?.baseUrl ? normalizeBaseUrl(llmConfig.baseUrl) : ''
  const catalog = baseUrl ? modelCatalogs.get(baseUrl) : undefined
  const catalogModel = typeof modelId === 'string' && catalog
    ? catalog.models.find(item => item.id === modelId)
    : undefined
  return catalogModel?.pricing ?? llmConfig?.model?.pricing
}

function llmInfo() {
  return {
    provider: PROVIDER,
    baseUrl: llmConfig?.baseUrl ?? baseUrlOption,
    model: llmConfig?.model ?? null,
    reasoningEffort: llmConfig?.model?.reasoning ? effortPolicy() : null,
  }
}

function credentialsInfo() {
  return {
    configured: typeof apiKey === 'string' && apiKey.length > 0,
    source: apiKeySource,
  }
}

/** @param {import('ws').WebSocket | undefined} _ui */
function sendCompanionHello(_ui) {
  bridge.sendToUi({
    v: PROTOCOL_VERSION,
    type: 'chat.hello',
    companion: VERSION,
    provider: PROVIDER,
    model: llmConfig?.model.id ?? null,
    autoCapture,
    dsh: dshStatus,
    llm: llmInfo(),
    credentials: credentialsInfo(),
    settings: {
      confirmIrreversible: confirmIrreversiblePolicy(),
      watchAutoSteer: watchAutoSteerPolicy(),
      diaryAutoSuggest: diaryAutoSuggestPolicy(),
      decisionModel: decisionModelPolicy(),
    },
    marathon: { ...marathonFrameBody(controller.marathonState()), watcher: controller.watcherPanelState() },
    watch: controller.watchState(),
    watchStatus: controller.watchStatusState(),
    diary: diaryStore.snapshot(),
    diarySuggestions: controller.diarySuggestionsState(),
    sessionRules: controller.sessionRulesState(),
    update: updater?.status() ?? null,
    manualUpdate: true,
    lifetimeUsage: lifetimeUsage.snapshot(),
    // A panel that opens mid-turn shows the running turn instead of starting a new chat.
    turn: controller.runningTurn(),
    log: { runId, path: logStore.path },
  })
}

/** @param {string} status @param {Record<string, unknown>} [extra] */
function sendStatus(status, extra = {}) {
  publish({ v: PROTOCOL_VERSION, type: 'chat.status', status, ...extra })
}

/**
 * Chat broadcaster for allowlisted lifecycle frames: the side panel receives
 * exactly the frame it always did, and the remote hub a normalized copy.
 * Browser commands never pass through here (they stay on bridge.sendToUi).
 * @param {Record<string, any>} frame
 */
function publish(frame) {
  bridge.sendToUi(frame)
  remoteHub?.ingest(frame)
}

/** @param {{state: 'starting' | 'ready' | 'error' | 'disabled', message?: string}} next */
function setDshStatus(next) {
  dshStatus = next
  remoteHub?.updateHealth()
}

function remoteHealth() {
  return {
    uiConnected: bridge.hasUi(),
    executorHost: bridge.executorHost(),
    toolsConnected: bridge.hasTools(),
    dsh: dshStatus.state,
    dshMessage: dshStatus.message ?? null,
    provider: PROVIDER,
    model: llmConfig?.model.id ?? null,
    contextWindow: llmConfig?.model.contextWindow ?? null,
    autoCapture,
    pushConfigured: pushService?.configured === true,
    confirmIrreversible: confirmIrreversiblePolicy(),
  }
}

/** @type {Awaited<ReturnType<typeof createOpenRouterRoutingProxy>> | undefined} */
let openRouterProxy
const turnCostTracker = createTurnCostTracker()

/** @param {string} baseUrl */
async function syncOpenRouterProxy(baseUrl) {
  const activeUrl = normalizeBaseUrl(baseUrl)
  const shouldProxy = !noDsh && isOpenRouterBaseUrl(activeUrl)
  if (!shouldProxy) {
    if (openRouterProxy) {
      await openRouterProxy.stop().catch(() => {})
      openRouterProxy = undefined
    }
    return
  }
  if (openRouterProxy) {
    openRouterProxy.setUpstreamBaseUrl(activeUrl)
    return
  }
  openRouterProxy = await createOpenRouterRoutingProxy({
    upstreamBaseUrl: activeUrl,
    routing: openRouterRouting,
    onUsage: event => turnCostTracker.recordStep(event),
    onError: message => {
      logStore?.error(`OpenRouter routing proxy error: ${message}`, { code: 'OPENROUTER_PROXY_ERROR' })
    },
  })
}

/** @param {Record<string, any>} config */
function writeActiveLlmPatch(config) {
  const useProxy = Boolean(openRouterProxy && isOpenRouterBaseUrl(config?.baseUrl))
  writeLlmPatch(llmPatchPath, config, useProxy ? { proxyBaseUrl: openRouterProxy.baseUrl } : undefined)
}

function makeRunner() {
  if (!llmConfig) throw new Error('No model is configured')
  if (!apiKey) throw new Error('No provider API key is configured')
  writeActiveLlmPatch(llmConfig)
  return new DshRunner({
    bridgeUrl: `ws://${host}:${bridge.port}/bridge`,
    bridgeToken: token,
    dshHome,
    workspace,
    processCwd: ROOT,
    patchFiles: [patchFile, llmPatchPath],
    provider: PROVIDER,
    model: llmConfig.model.id,
    reasoningEffort: llmConfig.model.reasoning ? baseEffortFor(effortPolicy()) : undefined,
    reasoningPolicy: llmConfig.model.reasoning ? effortPolicy() : 'off',
    maxTokens: resolveRequestMaxTokens(llmConfig.model, maxTokens),
    apiKey,
    credentialsPath,
    log,
  })
}

/** @param {string | undefined} resumeSessionId @param {boolean} [resumable] */
async function warmRunner(resumeSessionId, resumable = true) {
  if (!llmConfig) throw new Error('No model is configured')
  if (!apiKey) throw new Error('No provider API key is configured')
  setDshStatus({ state: 'starting' })
  await syncOpenRouterProxy(llmConfig.baseUrl)
  const routingMode = effectiveOpenRouterRouting({
    baseUrl: llmConfig.baseUrl,
    modelId: llmConfig.model.id,
    routing: openRouterRouting,
    proxyActive: Boolean(openRouterProxy),
  })
  logStore.record('dsh', 'startup', {
    provider: PROVIDER,
    model: llmConfig.model.id,
    baseUrl: llmConfig.baseUrl,
    routing: routingMode,
    profile: 'sdk-minimal',
  }, { severity: 'info' })
  const next = makeRunner()
  try {
    await next.ensureStarted()
    let resumed = false
    if (resumeSessionId && !resumable) {
      logStore.record('dsh', 'session.resume.skipped', { sessionId: resumeSessionId, reason: 'no-turns-in-session' }, { severity: 'info' })
    } else if (resumeSessionId) {
      try {
        await next.resume(resumeSessionId)
        resumed = true
        logStore.record('dsh', 'session.resumed', { sessionId: resumeSessionId }, { severity: 'info' })
      } catch (error) {
        logStore.record('dsh', 'session.resume.error', { message: errorMessage(error) }, { severity: 'warn' })
      }
    }
    runner = next
    if (!resumed) logStore.sessionStart(next.sessionId)
    else logStore.sessionStart(resumeSessionId)
    setDshStatus({ state: 'ready' })
    logStore.meta.provider = PROVIDER
    logStore.meta.model = llmConfig.model.id
    logStore.meta.baseUrl = llmConfig.baseUrl
    logStore.record('dsh', 'ready', {
      model: llmConfig.model.id,
      baseUrl: llmConfig.baseUrl,
      routing: routingMode,
      reasoningEffort: llmConfig.model.reasoning ? effortPolicy() : null,
      sessionId: runner.sessionId,
      resumed,
    }, { severity: 'info' })
    return { resumed }
  } catch (error) {
    await next.close().catch(() => {})
    throw error
  }
}

/**
 * @param {{baseUrl: string, model: string, apiKey: string, remember?: boolean, reasoningEffort?: string, manual?: boolean, displayName?: string}} input
 */
async function configureLlm(input) {
  if (controller.running) throw new Error('A turn is running. Wait for it to finish before changing the model or key.')
  const baseUrl = normalizeBaseUrl(input.baseUrl)
  const modelId = input.model.trim()
  const newKey = input.apiKey.trim()
  const key = newKey || apiKey
  const rememberKey = input.remember !== false
  const displayName = typeof input.displayName === 'string' ? input.displayName.trim() : ''
  const sameManualBase = llmConfig?.model?.manual === true && normalizeBaseUrl(llmConfig.baseUrl) === baseUrl
  const activeBaseId = splitRoutingSuffix(llmConfig?.model?.id).baseId
  const requestedBaseId = splitRoutingSuffix(modelId).baseId
  const isManual = input.manual === true || (sameManualBase && requestedBaseId.length > 0 && requestedBaseId === activeBaseId)
  const preservedManualName = sameManualBase && requestedBaseId === activeBaseId ? llmConfig.model.name : ''
  if (modelId.length === 0) throw new Error('Select a model first')
  if (!key) throw new Error('Enter your provider API key')

  if (newKey) await validateApiKey(baseUrl, key)
  let models = []
  try {
    models = await getModels(baseUrl, false, key)
  } catch (error) {
    if (!isManual) throw error
  }
  let model = findModel(models, modelId)
  if (!model && isManual) {
    model = {
      id: modelId,
      name: displayName || preservedManualName || modelId,
      contextWindow: 128_000,
      maxTokens: 16_384,
      reasoning: true,
      reasoningEfforts: ['off', 'low', 'medium', 'high'],
      reasoningMandatory: false,
      imageInput: true,
      tools: true,
      pricing: {},
      manual: true,
    }
  } else if (model && (displayName || isManual)) {
    model = {
      ...model,
      ...(displayName ? { name: displayName } : {}),
      ...(isManual ? { manual: true } : {}),
    }
  }
  if (!model) {
    throw new Error(`Model "${modelId}" was not found in the provider's model list.`)
  }

  const previousSessionId = runner?.sessionId ?? logStore.sessionId
  // A chat with no turns was never persisted, so resuming it only logs
  // `dsh.session.resume.error` (2026-12-02: two warnings from one Nitro toggle
  // in a fresh chat). A resumed chat keeps its history and still resumes.
  const resumable = runner === undefined || controller.sessionHasTurns()
  if (runner) {
    await runner.close().catch(() => {})
    runner = undefined
  }

  llmConfig = buildLlmConfig(baseUrl, model, input.reasoningEffort ?? effortPolicy())
  writeLlmConfig(llmConfigPath, llmConfig)
  await syncOpenRouterProxy(llmConfig.baseUrl)
  writeActiveLlmPatch(llmConfig)
  apiKey = key
  apiKeySource = newKey ? 'manual' : apiKeySource
  if (newKey) {
    if (rememberKey) {
      writeKeyFile(apiKeyFile, key)
      apiKeySource = 'stored'
    } else {
      clearKeyFile(apiKeyFile)
      apiKeySource = 'manual'
    }
  }

  setDshStatus({ state: 'starting' })
  sendCompanionHello(bridge.ui)
  sendStatus('starting')
  logStore.record('companion', 'llm.configured', {
    provider: PROVIDER,
    baseUrl,
    model: modelId,
    reasoningEffort: model.reasoning ? normalizeReasoningEffort(input.reasoningEffort ?? effortPolicy()) : null,
    keyUpdated: Boolean(newKey),
    keyLength: key.length,
    remember: rememberKey,
    manual: model.manual === true,
  }, { severity: 'info' })

  try {
    const { resumed } = await warmRunner(previousSessionId, resumable)
    sendCompanionHello(bridge.ui)
    sendStatus('ready')
    bridge.sendToUi({
      v: PROTOCOL_VERSION,
      type: 'llm.configured',
      ok: true,
      llm: llmInfo(),
      credentials: credentialsInfo(),
      dsh: dshStatus,
      resumed,
      sessionId: runner?.sessionId,
    })
  } catch (error) {
    const message = errorMessage(error)
    setDshStatus({ state: 'error', message })
    logStore.error(`OpenRouter configuration failed: ${message}`, { code: 'LLM_CONFIGURE_FAILED' })
    sendCompanionHello(bridge.ui)
    sendStatus('error')
    bridge.sendToUi({
      v: PROTOCOL_VERSION,
      type: 'llm.configured',
      ok: false,
      error: message,
      llm: llmInfo(),
      credentials: credentialsInfo(),
      dsh: dshStatus,
    })
  }
}

/**
 * Side-panel transport for chat.send. Rejections reply to the panel only; the
 * accepted turn's lifecycle is published to the panel and remote clients.
 * @param {string} text @param {import('ws').WebSocket} _ui @param {Record<string, unknown>} [message]
 */
async function handleChat(text, _ui, message) {
  const result = controller.submit({
    text,
    images: message?.images,
    autoCapture: message?.autoCapture,
    planMode: message?.planMode === true,
    ...(message?.confirm !== undefined ? { confirm: message.confirm } : {}),
    origin: 'ui',
  })
  if (result.ok) {
    await result.done
    return
  }
  if (result.code === 'EMPTY_PROMPT') return
  // The bridge reports a thrown error to the panel as chat.error.
  if (result.code === 'INVALID_ATTACHMENT') throw new Error(result.message)
  bridge.sendToUi(uiRejectionFrame(result))
}

/**
 * Side-panel transport for chat.stop. The shared controller owns the single
 * stop path (runtime interrupt + resume).
 * @param {import('ws').WebSocket} _ui
 * @param {Record<string, unknown>} [_message]
 */
async function handleStop(_ui, _message) {
  const result = controller.stop()
  if (result.state === 'idle') {
    bridge.sendToUi({
      v: PROTOCOL_VERSION,
      type: 'chat.stopped',
      reason: 'idle',
      message: 'No turn is running.',
    })
    return
  }
  await result.done
}

/** @param {import('ws').WebSocket} _ui */
async function handleNewChat(_ui) {
  const result = await controller.newChat()
  if (!result.ok) bridge.sendToUi(uiRejectionFrame(result))
}

/** @param {string} sessionId @param {import('ws').WebSocket} _ui */
async function handleResumeChat(sessionId, _ui) {
  const result = await controller.resumeChat(sessionId)
  if (!result.ok) bridge.sendToUi(uiRejectionFrame(result))
}

/**
 * Side-panel transport for marathon.set. The shared controller owns the
 * switch; its marathon.state publication is the answer to every client (the
 * panel never flips its chip optimistically).
 * @param {Record<string, unknown>} message @param {import('ws').WebSocket} _ui
 */
async function handleMarathonSet(message, _ui) {
  const result = controller.setMarathon({ enabled: message.enabled, origin: 'ui' })
  if (!result.ok) bridge.sendToUi(uiRejectionFrame(result))
}

/**
 * Side-panel transport for marathon.watch.ack ("It's fine"). The watcher
 * dismisses the open alert and snoozes its kind; an unknown id is a refusal.
 * @param {Record<string, unknown>} message @param {import('ws').WebSocket} _ui
 */
async function handleMarathonWatchAck(message, _ui) {
  const result = controller.watchAck(message.id)
  if (!result.ok) bridge.sendToUi(uiRejectionFrame(result))
}

/** @param {Record<string, any>} message */
async function handleControl(message) {
  try {
    if (message.type === 'llm.models') {
      const baseUrl = normalizeBaseUrl(
        typeof message.baseUrl === 'string' ? message.baseUrl : llmConfig?.baseUrl ?? baseUrlOption,
      )
      const requestApiKey = typeof message.apiKey === 'string' && message.apiKey.trim().length > 0
        ? message.apiKey.trim()
        : undefined
      const force = message.force !== false
      logStore.record('extension', 'llm.models.request', { baseUrl, hasApiKey: Boolean(requestApiKey) }, { severity: 'info' })
      const models = await getModels(baseUrl, force, requestApiKey)
      bridge.sendToUi({
        v: PROTOCOL_VERSION,
        type: 'llm.models.result',
        ok: true,
        baseUrl,
        models,
        count: models.length,
        fetchedAt: new Date().toISOString(),
      })
      return
    }
    if (message.type === 'llm.configure') {
      logStore.record('extension', 'llm.configure.request', {
        baseUrl: message.baseUrl,
        model: message.model,
        keyUpdated: typeof message.apiKey === 'string' && message.apiKey.trim().length > 0,
        remember: message.remember !== false,
        manual: message.manual === true,
      }, { severity: 'info' })
      await configureLlm({
        baseUrl: typeof message.baseUrl === 'string' ? message.baseUrl : baseUrlOption,
        model: typeof message.model === 'string' ? message.model : '',
        apiKey: typeof message.apiKey === 'string' ? message.apiKey : '',
        remember: message.remember !== false,
        reasoningEffort: typeof message.reasoningEffort === 'string' ? message.reasoningEffort : undefined,
        manual: message.manual === true,
        displayName: typeof message.displayName === 'string' ? message.displayName : '',
      })
      return
    }
    if (message.type === 'settings.update') {
      if (message.confirmIrreversible !== undefined && typeof message.confirmIrreversible !== 'boolean') {
        bridge.sendToUi({ v: PROTOCOL_VERSION, type: 'settings.updated', ok: false, error: 'confirmIrreversible must be a boolean.' })
        return
      }
      if (message.watchAutoSteer !== undefined && typeof message.watchAutoSteer !== 'boolean') {
        bridge.sendToUi({ v: PROTOCOL_VERSION, type: 'settings.updated', ok: false, error: 'watchAutoSteer must be a boolean.' })
        return
      }
      if (message.diaryAutoSuggest !== undefined && typeof message.diaryAutoSuggest !== 'boolean') {
        bridge.sendToUi({ v: PROTOCOL_VERSION, type: 'settings.updated', ok: false, error: 'diaryAutoSuggest must be a boolean.' })
        return
      }
      if (message.decisionModel !== undefined && typeof message.decisionModel !== 'string') {
        bridge.sendToUi({ v: PROTOCOL_VERSION, type: 'settings.updated', ok: false, error: 'decisionModel must be a string.' })
        return
      }
      settings = writeSettings(settingsPath, {
        confirmIrreversible: message.confirmIrreversible === undefined ? settings.confirmIrreversible : message.confirmIrreversible,
        watchAutoSteer: message.watchAutoSteer === undefined ? settings.watchAutoSteer : message.watchAutoSteer,
        diaryAutoSuggest: message.diaryAutoSuggest === undefined ? settings.diaryAutoSuggest : message.diaryAutoSuggest,
        decisionModel: message.decisionModel === undefined ? settings.decisionModel : message.decisionModel,
      })
      logStore.record('extension', 'settings.updated', {
        confirmIrreversible: settings.confirmIrreversible,
        watchAutoSteer: settings.watchAutoSteer,
        diaryAutoSuggest: settings.diaryAutoSuggest,
        decisionModel: settings.decisionModel,
      }, { severity: 'info' })
      remoteHub?.updateHealth()
      bridge.sendToUi({
        v: PROTOCOL_VERSION,
        type: 'settings.updated',
        ok: true,
        settings: {
          confirmIrreversible: confirmIrreversiblePolicy(),
          watchAutoSteer: watchAutoSteerPolicy(),
          diaryAutoSuggest: diaryAutoSuggestPolicy(),
          decisionModel: decisionModelPolicy(),
        },
      })
      return
    }
    if (message.type === 'update.check') {
      if (!updater) {
        bridge.sendToUi({ v: PROTOCOL_VERSION, type: 'update.result', action: 'check', ok: false, code: 'UPDATE_UNAVAILABLE', error: 'Updater is unavailable.' })
        return
      }
      logStore.record('extension', 'update.check.request', {}, { severity: 'info' })
      const result = await updater.checkNow()
      bridge.sendToUi({ v: PROTOCOL_VERSION, type: 'update.result', action: 'check', ...result })
      return
    }
    if (message.type === 'update.install') {
      if (!updater) {
        bridge.sendToUi({ v: PROTOCOL_VERSION, type: 'update.result', action: 'install', ok: false, code: 'UPDATE_UNAVAILABLE', error: 'Updater is unavailable.' })
        return
      }
      const ready = updater.canInstallNow()
      if (!ready.ok) {
        bridge.sendToUi({ v: PROTOCOL_VERSION, type: 'update.result', action: 'install', ...ready, update: updater.status() })
        return
      }
      logStore.record('extension', 'update.install.request', { version: ready.version }, { severity: 'info' })
      bridge.sendToUi({
        v: PROTOCOL_VERSION,
        type: 'update.result',
        action: 'install',
        ok: true,
        update: { ...updater.status(), state: 'installing' },
      })
      const timer = setTimeout(() => { void updater.installNow() }, 60)
      timer.unref?.()
      return
    }
    if (message.type === 'diary.list') {
      bridge.sendToUi({
        v: PROTOCOL_VERSION,
        type: 'diary.state',
        ok: true,
        diary: diaryStore.snapshot(),
        requestId: message.requestId,
      })
      return
    }
    if (message.type === 'diary.create') {
      const result = diaryStore.create({
        scope: message.scope,
        sites: message.sites,
        title: message.title,
        content: message.content,
        enabled: message.enabled,
        source: 'manual',
      })
      if (result.ok) {
        controller.syncDiaryToTools()
        logStore.record('extension', 'diary.created', { scope: result.entry.scope, entryId: result.entry.id }, { severity: 'info' })
      }
      bridge.sendToUi({
        v: PROTOCOL_VERSION,
        type: 'diary.state',
        ok: result.ok,
        ...(result.ok ? { entry: result.entry } : { code: result.code, error: result.error }),
        diary: diaryStore.snapshot(),
        requestId: message.requestId,
      })
      return
    }
    if (message.type === 'diary.update') {
      const result = diaryStore.update(message.id, {
        scope: message.scope,
        sites: message.sites,
        title: message.title,
        content: message.content,
        enabled: message.enabled,
      })
      if (result.ok) {
        controller.syncDiaryToTools()
        logStore.record('extension', 'diary.updated', { scope: result.entry.scope, entryId: result.entry.id, enabled: result.entry.enabled }, { severity: 'info' })
      }
      bridge.sendToUi({
        v: PROTOCOL_VERSION,
        type: 'diary.state',
        ok: result.ok,
        ...(result.ok ? { entry: result.entry } : { code: result.code, error: result.error }),
        diary: diaryStore.snapshot(),
        requestId: message.requestId,
      })
      return
    }
    if (message.type === 'diary.delete') {
      const result = diaryStore.remove(message.id)
      if (result.ok) {
        controller.syncDiaryToTools()
        logStore.record('extension', 'diary.deleted', { entryId: message.id }, { severity: 'info' })
      }
      bridge.sendToUi({
        v: PROTOCOL_VERSION,
        type: 'diary.state',
        ok: result.ok,
        ...(result.ok ? {} : { code: result.code, error: result.error }),
        diary: diaryStore.snapshot(),
        requestId: message.requestId,
      })
      return
    }
    if (message.type === 'diary.suggestion.accept') {
      const result = controller.acceptDiarySuggestion(message.id, {
        scope: message.scope,
        sites: message.sites,
        title: message.title,
        content: message.content,
      })
      bridge.sendToUi({
        v: PROTOCOL_VERSION,
        type: 'diary.state',
        ok: result.ok,
        ...(result.ok ? { entry: result.entry } : { code: result.code, error: result.error }),
        diary: diaryStore.snapshot(),
        requestId: message.requestId,
      })
      if (result.ok || result.code === 'NOT_FOUND') {
        bridge.sendToUi({
          v: PROTOCOL_VERSION,
          type: 'diary.suggestions',
          suggestions: controller.diarySuggestionsState(),
        })
      }
      return
    }
    if (message.type === 'diary.suggestion.dismiss') {
      const result = controller.dismissDiarySuggestion(message.id, { all: message.all === true })
      bridge.sendToUi({
        v: PROTOCOL_VERSION,
        type: 'diary.suggestions',
        suggestions: result.suggestions,
      })
      bridge.sendToUi({
        v: PROTOCOL_VERSION,
        type: 'diary.state',
        ok: result.ok,
        ...(result.ok ? {} : { code: result.code, error: result.error }),
        diary: diaryStore.snapshot(),
        requestId: message.requestId,
      })
      return
    }
    if (message.type === 'diary.suppressed.clear') {
      const result = diaryStore.clearSuppressed()
      if (result.cleared > 0) {
        logStore.record('extension', 'diary.suppressed.cleared', { cleared: result.cleared }, { severity: 'info' })
      }
      bridge.sendToUi({
        v: PROTOCOL_VERSION,
        type: 'diary.state',
        ok: true,
        diary: diaryStore.snapshot(),
        requestId: message.requestId,
      })
      return
    }
    if (message.type === 'session_rules.list') {
      bridge.sendToUi({
        v: PROTOCOL_VERSION,
        type: 'session_rules.state',
        ok: true,
        rules: controller.sessionRulesState(),
        ...(message.requestId === undefined ? {} : { requestId: message.requestId }),
      })
      return
    }
    if (message.type === 'session_rules.add') {
      const result = controller.addSessionRule(message.text, 'control')
      if (!result.ok || message.requestId !== undefined) {
        bridge.sendToUi({
          v: PROTOCOL_VERSION,
          type: 'session_rules.state',
          ok: result.ok,
          rules: result.rules,
          ...(result.ok ? { added: result.added, rule: result.rule } : { code: result.code, error: result.error }),
          ...(message.requestId === undefined ? {} : { requestId: message.requestId }),
        })
      }
      return
    }
    if (message.type === 'session_rules.remove') {
      const target = message.id !== undefined ? message.id : (message.index !== undefined ? message.index : message.target)
      const result = controller.removeSessionRule(target, 'control')
      if (!result.ok || message.requestId !== undefined) {
        bridge.sendToUi({
          v: PROTOCOL_VERSION,
          type: 'session_rules.state',
          ok: result.ok,
          rules: result.rules,
          ...(result.ok ? { removed: result.removed } : { code: result.code, error: result.error }),
          ...(message.requestId === undefined ? {} : { requestId: message.requestId }),
        })
      }
      return
    }
    if (message.type === 'session_rules.clear') {
      const result = controller.clearSessionRules('control')
      if (message.requestId !== undefined) {
        bridge.sendToUi({
          v: PROTOCOL_VERSION,
          type: 'session_rules.state',
          ok: true,
          cleared: result.cleared,
          rules: result.rules,
          requestId: message.requestId,
        })
      }
      return
    }
    if (message.type === 'log.stats') {
      bridge.sendToUi({ v: PROTOCOL_VERSION, type: 'log.stats.result', stats: logStore.stats() })
      return
    }
    if (message.type === 'log.summary') {
      logStore.record('extension', 'log.summary.request', {}, { severity: 'info' })
      await logStore.flush()
      bridge.sendToUi({
        v: PROTOCOL_VERSION,
        type: 'log.summary.result',
        summary: logStore.summary(),
        stats: logStore.stats(),
      })
      return
    }
    if (message.type === 'log.export') {
      const includeScreenshots = message.includeScreenshots !== false
      const includeSession = message.includeSession !== false
      logStore.record('extension', 'log.export.request', { includeScreenshots, includeSession }, { severity: 'info' })
      const result = await logStore.exportBundle({ includeScreenshots, includeSession })
      bridge.sendToUi({
        v: PROTOCOL_VERSION,
        type: 'log.export.result',
        ...result,
        requestId: message.requestId,
      })
      return
    }
    bridge.sendToUi({ v: PROTOCOL_VERSION, type: 'log.error', message: `unknown control request: ${String(message.type)}` })
  } catch (error) {
    const msg = errorMessage(error)
    logStore.error(`${String(message.type)} failed: ${msg}`, { code: 'CONTROL_REQUEST_FAILED' })
    if (message.type === 'llm.models') {
      bridge.sendToUi({ v: PROTOCOL_VERSION, type: 'llm.models.result', ok: false, error: msg, baseUrl: message.baseUrl })
    } else if (message.type === 'llm.configure') {
      bridge.sendToUi({ v: PROTOCOL_VERSION, type: 'llm.configured', ok: false, error: msg, llm: llmInfo(), credentials: credentialsInfo(), dsh: dshStatus })
    } else {
      bridge.sendToUi({
        v: PROTOCOL_VERSION,
        type: 'log.error',
        message: msg,
        request: message.type,
        requestId: message.requestId,
      })
    }
  }
}

const confirmGate = createConfirmGate({
  getApiKey: () => apiKey,
  getBaseUrl: () => llmConfig?.baseUrl ?? baseUrlOption,
  getDecisionModelPolicy: decisionModelPolicy,
  log: (type, data, severity) => logStore.record('companion', type, data, { severity: severity ?? 'info' }),
})

/** @type {Bridge} */
const bridge = new Bridge({
  host,
  port,
  token,
  log,
  confirmGate,
  onChat: handleChat,
  onNewChat: handleNewChat,
  onResumeChat: handleResumeChat,
  onStop: handleStop,
  onMarathonSet: handleMarathonSet,
  onMarathonWatchAck: handleMarathonWatchAck,
  onLog: entry => logStore.recordBridge(entry),
  onControl: handleControl,
  onActivity: frame => {
    controller.noteActivity(frame)
    remoteHub?.ingest(frame)
  },
  onImage: ({ image, turnId, callId, source }) => {
    remoteHub?.addScreenshot({ data: image.data, mimeType: image.mimeType, width: image.width, height: image.height, turnId, callId, source })
  },
  onConnectionChange: () => {
    controller.setConnectivity({ uiConnected: bridge.hasUi(), toolsConnected: bridge.hasTools() })
    remoteHub?.updateHealth()
    if (bridge.hasUi()) {
      sendCompanionHello(bridge.ui)
      // A panel that connects mid-turn must not be told the runtime is idle.
      sendStatus(controller.running ? 'thinking' : dshStatus.state === 'ready' ? 'ready' : dshStatus.state === 'error' ? 'error' : 'starting')
    }
  },
})

// M4 + DM1: adaptive watcher judge prefers OpenRouter Decisions (`liquid/d1.3-ultra`)
// with automatic fallback to Chat Completions when disabled or on non-OpenRouter hosts.
const watchJudge = createAdaptiveWatchJudge({
  getApiKey: () => apiKey,
  getBaseUrl: () => llmConfig?.baseUrl ?? baseUrlOption,
  getModel: () => llmConfig?.model ?? null,
  getDecisionModelPolicy: decisionModelPolicy,
  log: (type, data, severity) => logStore.record('companion', type, data, { severity: severity ?? 'info' }),
})

const diarySuggester = createDiarySuggester({
  getApiKey: () => apiKey,
  getBaseUrl: () => llmConfig?.baseUrl ?? baseUrlOption,
  getModel: () => llmConfig?.model ?? null,
  getDecisionModelPolicy: decisionModelPolicy,
  log: (type, data, severity) => logStore.record('companion', type, data, { severity: severity ?? 'info' }),
})

const controller = new SessionController({
  bridge,
  getRunner: () => runner,
  isDisabled: () => noDsh,
  logStore,
  log,
  autoCapture,
  provider: PROVIDER,
  getModelId: () => llmConfig?.model.id,
  getConfirmIrreversible: confirmIrreversiblePolicy,
  getWatchAutoSteer: watchAutoSteerPolicy,
  getDiaryAutoSuggest: diaryAutoSuggestPolicy,
  diaryStore,
  diarySuggester,
  publish,
  watch: {
    judge: watchJudge,
    judgeLimits: decisionModelPolicy() === 'off' ? WATCH_JUDGE_LIMITS : DECISION_WATCH_JUDGE_LIMITS,
  },
})
controller.syncDiaryToTools()

controller.addObserver({
  turnStarted: info => {
    turnCostTracker.beginTurn(info.turnId)
  },
  turnEnded: info => {
    const tracked = turnCostTracker.finishTurn(info.turnId)
    try {
      const result = lifetimeUsage.record(info.turnId, info.usage, {
        pricing: currentModelPricing(),
        durationMs: info.timings?.totalMs,
        ...(tracked?.hasExactCost
          ? {
              costUsd: tracked.costUsd,
              ...(tracked.allStepsExact ? {} : { costedTokens: tracked.exactTokens }),
            }
          : {}),
      })
      if (!result.changed) return
      bridge.sendToUi({ v: PROTOCOL_VERSION, type: 'usage.updated', lifetimeUsage: result.usage })
      logStore.record('companion', 'usage.lifetime', result.usage, { severity: 'debug', turnId: info.turnId, noSignal: true })
    } catch (error) {
      logStore.record('companion', 'usage.lifetime.error', { message: errorMessage(error) }, { severity: 'warn', turnId: info.turnId })
    }
  },
})

if (remoteEnabled) {
  remoteHub = new RemoteHub({ serverVersion: VERSION, getHealth: remoteHealth, historyFile: join(browserDir, 'remote-history.json'), log })
  controller.addObserver({
    turnStarted: info => remoteHub?.turnStarted(info),
    turnEnded: info => remoteHub?.turnEnded(info),
  })
  let pushProvider
  try {
    pushProvider = await createFcmProvider({ credentialsFile: fcmCredentialsFile })
  } catch (error) {
    log(`push: disabled, the FCM credentials could not be used (${errorMessage(error)})`)
  }
  pushService = new PushService({
    registry: new PushRegistry({ file: join(browserDir, 'push-devices.json'), log }),
    provider: pushProvider,
    log,
    audit: (event, data) => {
      try {
        logStore.record('remote', event, data, { severity: 'info', noSignal: true })
      } catch {
        // Logging must never break a turn.
      }
    },
  })
  // Registered after the hub's observer: the state a notification points at
  // is already committed when the push goes out.
  controller.addObserver({
    turnEnded: info => {
      const type = pushTypeForTurn(info)
      if (type === null || remoteHub === undefined) return
      void pushService?.notify({ type, turnId: info.turnId, instanceId: remoteHub.instanceId, sequence: remoteHub.seq })
    },
  })
}

// Automatic updates: only a clean checkout of a release tag is ever touched,
// and only while no turn runs and marathon is off (see updater.mjs).
const autoUpdateOff = cli['no-auto-update'] === true || process.env.CRAZYAGENT_AUTO_UPDATE === '0'
updater = new Updater({
  root: ROOT,
  version: VERSION,
  stateFile: join(browserDir, 'update-state.json'),
  enabled: !autoUpdateOff && !noDsh,
  disabledReason: autoUpdateOff ? 'switched off (--no-auto-update / CRAZYAGENT_AUTO_UPDATE=0)' : 'bridge-only test mode',
  supervised: process.env.CRAZYAGENT_SUPERVISED === '1',
  isIdle: () => controller.running !== true && controller.marathonState().enabled !== true,
  beforeInstall: () => stopServices('update'),
  exit: code => process.exit(code),
  log,
  record: (event, data) => {
    try {
      if (event === 'update.state') bridge.sendToUi({ v: PROTOCOL_VERSION, type: 'update.state', update: data })
      logStore.record('companion', event, data, { severity: 'info', noSignal: true })
    } catch {
      // Logging must never break the updater.
    }
  },
})
controller.addObserver({
  turnStarted: () => updater?.noteActivity(),
  turnEnded: () => updater?.noteActivity(),
})
bridge.healthExtra = () => ({ version: VERSION, update: updater?.status() ?? null })

await bridge.start()
updater.start()

if (remoteHub !== undefined) {
  // Ensure a credential exists without printing it.
  resolveRemoteToken(remoteTokenFile)
  remoteServer = new RemoteServer({
    host,
    port: remotePort,
    getToken: createRemoteTokenSource(remoteTokenFile),
    publicHost: remotePublicHost,
    hub: remoteHub,
    controller,
    push: pushService,
    log,
    audit: (event, data) => {
      try {
        logStore.record('remote', event, data, { severity: event === 'request' ? 'debug' : 'info', noSignal: true })
      } catch {
        // Logging must never break the remote API.
      }
    },
  })
  try {
    await remoteServer.start()
    remoteHub.updateHealth()
  } catch (error) {
    log(`remote: failed to listen on ${host}:${remotePort}: ${errorMessage(error)}`)
    remoteServer = undefined
  }
}

process.stderr.write(`
crazyAgent companion ${VERSION}
  bridge:  ws://${host}:${bridge.port}/bridge
  token:   ${token.slice(0, 6)}… (full value in ${tokenFile}; this banner is often redirected into a log file)
  provider: ${PROVIDER}
  model:   ${llmConfig?.model.id ?? 'not selected — choose one in the side panel'}
  base:    ${llmConfig?.baseUrl ?? baseUrlOption}
  effort:  ${llmConfig?.model?.reasoning ? effortPolicy() : 'n/a (model has no reasoning)'}
  confirm: ${confirmIrreversiblePolicy() ? 'on (ask before submitting, sending, paying, or deleting)' : 'off'}
  api key: ${credentialsInfo().configured ? `configured (${apiKeySource})` : 'not configured — enter it in the side panel'}
  dsh:     ${noDsh ? 'disabled (--no-dsh)' : !llmConfig ? 'waiting for model selection' : !apiKey ? 'waiting for API key' : 'warming...'}
  push:    ${pushService?.configured ? `FCM (${pushService.registry.size} device${pushService.registry.size === 1 ? '' : 's'})` : remoteEnabled ? 'off (no FCM service-account key)' : 'off'}
  update:  ${updater.status().state === 'disabled' ? `off (${updater.status().reason})` : process.env.CRAZYAGENT_SUPERVISED === '1' ? 'automatic (newest release, installed while idle)' : 'notify only (start with "npm run dev" for automatic installs)'}
  remote:  ${remoteServer ? `${remoteServer.address} (instance ${remoteHub?.instanceId}; token via --pair-remote)` : remoteEnabled ? 'failed to start' : 'off (enable with --remote)'}
  logs:    ${logStore.path}
  run:     ${runId}

Load extension/ unpacked in chrome://extensions, open the side panel, and paste
the token from the file above into Settings (copy it without printing it).
Add your provider in Settings, then pick a model under the composer. After that the panel can be closed: the extension keeps running
browser actions in the background while Edge is open.
The side panel's Settings → Debug log exports a detailed ZIP bundle.
`)

if (!noDsh) {
  if (!llmConfig && modelOverride) {
    try {
      const models = await getModels(baseUrlOption)
      const model = findModel(models, modelOverride)
      if (model) {
        llmConfig = buildLlmConfig(baseUrlOption, model)
        writeLlmConfig(llmConfigPath, llmConfig)
        await syncOpenRouterProxy(llmConfig.baseUrl)
        writeActiveLlmPatch(llmConfig)
      } else {
        log(`model "${modelOverride}" is not in the image-capable OpenRouter list`)
      }
    } catch (error) {
      log(`could not resolve initial model: ${errorMessage(error)}`)
    }
  }
  if (!llmConfig) {
    setDshStatus({ state: 'error', message: 'No model selected. Add a provider in Settings, then pick a model under the composer.' })
    log('dsh: no model selected; waiting for side-panel configuration')
  } else if (!apiKey) {
    setDshStatus({ state: 'error', message: 'No provider API key. Add one in Settings -> Providers.' })
    log('dsh: no provider API key; waiting for side-panel configuration')
  } else {
    try {
      await warmRunner(undefined)
      log('dsh: warm start complete')
    } catch (error) {
      setDshStatus({ state: 'error', message: errorMessage(error) })
      logStore.error(`dsh warm start failed: ${errorMessage(error)}`, { code: 'DSH_START_FAILED' })
      log(`dsh: warm start failed: ${errorMessage(error)}`)
      log('dsh: check the OpenRouter model, key, and generated patch')
    }
  }
  if (bridge.hasUi()) {
    sendCompanionHello(bridge.ui)
    sendStatus(dshStatus.state === 'ready' ? 'ready' : dshStatus.state === 'error' ? 'error' : 'starting')
  }
} else {
  logStore.record('dsh', 'disabled', { reason: '--no-dsh' }, { severity: 'info' })
}

/** @type {Promise<void> | undefined} */
let stoppingServices

/**
 * Stop every server and close the log; the process is still alive afterwards.
 * A second signal (the supervisor forwards the one its process group also got)
 * joins the stop already under way instead of stopping everything twice.
 * @param {string} signal
 */
function stopServices(signal) {
  stoppingServices ??= (async () => {
    log(`shutting down (${signal})`)
    logStore.record('companion', 'shutdown', { signal }, { severity: 'info' })
    updater?.stop()
    // Before the runtime goes away, so a running turn ends as stopped by the
    // shutdown instead of as a runtime crash.
    controller.dispose(signal)
    await remoteServer?.stop().catch(() => {})
    remoteHub?.close()
    await bridge.stop().catch(() => {})
    await runner?.close().catch(() => {})
    await openRouterProxy?.stop().catch(() => {})
    await logStore.close().catch(() => {})
  })()
  return stoppingServices
}

/** @param {string} signal */
async function shutdown(signal) {
  // An install is already past the point of stopping the servers; let it
  // finish (it restores the old version itself on failure) and exit on its own.
  if (updater?.status().state === 'installing') {
    log(`${signal} received during an update; exiting when the install finishes`)
    return
  }
  await stopServices(signal)
  process.exit(0)
}
process.on('SIGINT', () => { void shutdown('SIGINT') })
process.on('SIGTERM', () => { void shutdown('SIGTERM') })
process.on('uncaughtException', error => {
  const message = errorMessage(error)
  log(`uncaught: ${message}`)
  logStore?.error(`uncaught: ${message}`, { code: 'UNCAUGHT' })
})
process.on('unhandledRejection', error => {
  const message = errorMessage(error)
  log(`unhandled: ${message}`)
  logStore?.error(`unhandled: ${message}`, { code: 'UNHANDLED_REJECTION' })
})