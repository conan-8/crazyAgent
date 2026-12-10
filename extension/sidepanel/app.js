/**
 * crazyAgent side panel: chat UI, bridge client, and browser-command executor.
 *
 * The panel owns the WebSocket to the local companion. It renders model text
 * and tool activity, executes browser commands from the DSH provider, and
 * attaches a fresh DOM/text or screenshot view to each user turn.
 */

import { DEFAULT_SETTINGS, execute, testCapture, imageDataUrl, beginDebuggerRun, endDebuggerRun, cleanImageFor, displayImageField } from './browser.js'
import { createPromptHistory, errorHelp } from './panel-ux.js'
import { foreignPrompt, helpNotice, confirmNotice, isBusyRefusal, runningTurnPrompt } from './remote-turn.js'
import { textStreamDeltaAction, hasLeakedReplyRow, removeLeakedReplyRows } from './leaked-markup.js'
import { ClientLogger } from './logger.js'
import { renderMarkdown } from './markdown.js'
import { createPlanPanelModel, renderPlanPanel } from './plan-panel.js'
import { watchNotice, watchNoticeFromOpen, watchStatus as normalizeWatchStatus, renderWatchRow, renderWatchCard, updateWatchCardTiming, watchIsActionable } from './watch-row.js'
import { PROTOCOL_VERSION, truncate, errorMessage, formatBytes, classifyBridgeClose } from './protocol.js'
import { matchSlashCommands, nextSlashIndex, resolveSlashCommand, slashQuery } from './slash.js'
import { completedUpdateNotice, settingsUpdateAction, settingsUpdateDetails, updateNotice } from './update-notice.js'
import { formatCompactTokenCount, formatLifetimeDuration, formatLifetimeDurationLong, formatTokenRatio, formatUsdCost, normalizeLifetimeUsage, resolveLifetimeCost } from './usage-meter.js'
import { DIARY_CONTENT_MAX_CHARS, filterDiaryEntries, formatDiaryAppliedText, formatDiaryHeaderPill, mergeDiaryAppliedEntries, normalizeDiarySnapshot, normalizeDiarySuggestions, parseSitesInput, siteFromTabUrl } from './diary-panel.js'
import { PROVIDERS_KEY, PROVIDER_PRESETS, PROVIDER_PRESET_OTHER, addManualModel, addProvider, defaultProviderPreset, findProviderByBaseUrl, maskApiKey, normalizeProviderBaseUrl, normalizeProviders, providerDisplayName, providerLabel, removeManualModel, removeProvider, resolveProviderBaseUrl } from './providers.js'
import { RECENT_MODELS_KEY, normalizeRecentModels, pickRecentEntries, recordRecentModel, sameRecentModels } from './recent-models.js'
import { createInteractiveAuraState, createSpeechAuraState, estimateCaretFocusX, measureAudioFrame, stepInteractiveAura, stepSpeechAura, transcriptImpulse } from './speech-aura.js'
import { browserErrorSummary, browserResultSummary, browserRunningText, chatErrorSummary, reasoningActivityText, toolResultSummary, toolRunningText } from './activity-presenter.js'
import { createStreamBatcher } from './stream-batcher.js'

const SETTINGS_KEY = 'crazyagent.settings'
const EXECUTOR_CLAIM_TIMEOUT_MS = 15_000
const DISCLAIMER_KEY = 'crazyagent.disclaimerPending'
const UPDATE_NOTICE_PREFS_KEY = 'crazyagent.updateNoticePrefs'
const RECONNECT_MS = 2_500
const STOP_CONFIRM_TIMEOUT_MS = 15_000
const HISTORY_KEY = 'crazyagent.history'
const MAX_HISTORY = 12
const MAX_RECENT_SESSIONS = 3
const MAX_IMAGES = 4
const MAX_IMAGE_BYTES = 5_000_000
const MAX_TOTAL_IMAGE_BYTES = 12_000_000
const IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
let conversationHistory = []
let currentConversationId = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
let newChatOnNextConnect = true
let newChatDraft = false
let historySaveTimer = null
let conversationStopped = false
let attachedImages = []
/**
 * The companion-owned marathon switch, mirrored from marathon.state /
 * chat.hello. The chip renders ONLY from this state — never an optimistic
 * local flip (MARATHON-PLAN.md §3.5).
 * @type {{enabled: boolean, sessionId: string | null, since: string | null, origin: string | null, plan: Record<string, any> | null, watcher: {active: boolean, checks: number, lastCheckAt: string | null, lastVerdict: string | null}}}
 */
let marathonState = { enabled: false, sessionId: null, since: null, origin: null, plan: null, watcher: { active: false, checks: 0, lastCheckAt: null, lastVerdict: null } }
/** The open watch alert mirrored from chat.watch (null when none); amber chip. */
let watchAlert = null
let watchStatusState = null
let watchHistory = []
let watchCardPinned = false
let watchTimingTimer = null
/** @type {Array<{id: string, text: string, images: Array<{name: string, size: number, mimeType: string, data: string}>}>} */
let queuedMessages = []
let dictation = null
let queuedMessageSequence = 0
let steeringMessageId = null
/** The panel's last sent chat.send item, kept until the companion accepts or refuses it. */
let lastDispatchedItem = null
/** A phone/remote prompt that won the turn slot while our own send was in flight. */
let pendingForeignPrompt = null
let queueDispatchTimer = null
let renderedQueueKey = ''

/** @type {import('./protocol.js').Settings} */
let settings = { ...DEFAULT_SETTINGS }
/** @type {WebSocket | null} */
let ws = null
let reconnectTimer = null
let manualDisconnect = false
let authFailed = false
/** @type {'auth' | 'executor' | 'replaced' | 'offline' | null} */
let bridgeCloseKind = null
let connected = false
let busy = false
let stopAvailable = false
let stopping = false
let stopTimer = null
let dshState = 'unknown'
let lastAssistantText = ''
let lastAnswerText = ''
let sessionId = ''
let bannerAction = () => {}
let updateNoticePrefs = { completed: '', dismissed: '' }
let companionVersion = ''
let updateStatus = null
const UPDATE_ACTION_TIMEOUT_MS = 12_000
let updateActionPending = false
let manualUpdateSupported = false
let updateActionTimer = null
let updateActionFeedback = ''
let updateActionFeedbackTone = 'muted'
let lifetimeUsage = normalizeLifetimeUsage(null)
let statusKind = 'offline'
let statusLabel = 'Connecting…'
let toastTimer = null
let tabRefreshTimer = null
let lastTabSignature = ''
let currentActiveTabUrl = ''
/** @type {Record<string, any> | null} */
let currentLogStats = null
let currentLogPath = ''
let copySummaryRequested = false
/** @type {{provider: string, baseUrl: string, model: Record<string, any> | null, reasoningEffort?: string | null}} */
let llmState = { provider: 'openrouter', baseUrl: '', model: null }
/** Last few applied models, most recent first; shown atop the model menu. */
let recentModels = []
/** @type {{configured: boolean, source: string}} */
let credentialState = { configured: false, source: 'none' }
/** Companion-owned behavior settings, mirrored from chat.hello / settings.updated. */
let companionSettings = { confirmIrreversible: false, watchAutoSteer: true, diaryAutoSuggest: true }
let sentCompanionSettings = {}
let settingsStatusTimer = null
/** Saved custom providers (base URL + API key), stored in this browser profile. */
let customProviders = []
/** The open approval request shown in the confirm card, if any. */
let confirmRequest = null
/** Diary state mirrored from companion. */
let diaryState = normalizeDiarySnapshot(null)
let diarySuggestions = []
let diaryFilter = 'all'
let diaryEditorOpen = false
let diaryEditingId = null
let diaryEditingEnabled = true
let diaryEditorScope = 'global'
let diaryDeleteConfirmId = null
const DIARY_REQUEST_TIMEOUT_MS = 8_000
let companionHelloReceived = false
let diarySupported = false
/** @type {Array<{id: string, text: string}>} */
let sessionRules = []
let diaryBusy = false
let diaryBusyTimer = null
let diaryEditorAwaitingSave = false
let diarySuggestEditingId = null
const diarySuggestPendingIds = new Set()
const diarySuggestPinnedIds = new Set()
/** Per-provider scanned catalog cache, keyed by normalized baseUrl. */
const providerCatalogs = new Map()
/** Tracks the last API key sent to the companion per normalized baseUrl (in-memory only). */
const lastConfiguredKeyByBaseUrl = new Map()
/** Whether the Thinking slider panel inside #model-menu is expanded. */
let modelEffortOpen = false
/** Provider id whose inline "+ Model" form is currently open in Settings. */
let openManualModelProviderId = ''
/** Inline error message for the open manual-model form. */
let manualModelError = ''
/** Debounce timer for autosaving text/number inputs in Advanced settings. */
let settingsAutosaveTimer = null
let latestContextTokens = 0
/** Live streaming + last-step token throughput tracker for the compact bottom TPS badge. */
const tpsState = {
  streaming: false,
  startedAt: 0,
  firstTokenAt: 0,
  lastChunkAt: 0,
  chars: 0,
  charsPerToken: 4.0,
  lastRenderAt: 0,
  displayTps: null,
  displayE2eS: null,
  live: false,
  title: '',
}
/** @type {Record<string, any> | null} */
let pendingLlmConfig = null
/** Key/URL pair sent in the active llm.configure request, cached only on ok:true. */
let inFlightConfigureCredentials = null
let setupPrompted = false
let activityTurnStart = 0
/** @type {{entry: HTMLElement, textEl: HTMLElement, kind: string, id?: string, toolName?: string} | null} */
let lastStreamEntry = null
let lastReasoningStreamText = ''
let lastReasoningPolishedText = ''
let lastReasoningDomText = ''
let lastReasoningPolishAt = 0
let lastReasoningIncremental = false
let lastTextStreamText = ''
let sawReasoningStream = false
let sawTextStream = false
/** The current reply stream leaked tool-call markup; drop its remaining deltas. */
let textStreamSuppressed = false
const cancelledCommandIds = new Set()
/** AbortControllers for browser commands still running, keyed by command id. */
const activeCommandAborts = new Map()
const streamBatcher = createStreamBatcher({
  schedule: cb => {
    let done = false
    let rafId = null
    let timerId = null
    const run = () => {
      if (done) return
      done = true
      if (rafId !== null) cancelAnimationFrame(rafId)
      if (timerId !== null) clearTimeout(timerId)
      cb()
    }
    rafId = requestAnimationFrame(run)
    timerId = setTimeout(run, 80)
    return { rafId, timerId }
  },
  cancelSchedule: handle => {
    if (!handle) return
    if (handle.rafId !== null) cancelAnimationFrame(handle.rafId)
    if (handle.timerId !== null) clearTimeout(handle.timerId)
  },
  onFlush: (kind, text) => {
    appendStreamActivity(kind, text)
  },
})
let liveClockTimer = null
let turnNumber = 0
/** @type {{number: number, startedAt: number, root: HTMLElement, divider: HTMLElement, durationEl: HTMLElement, stepCount: number, totalMs: number | null, done: boolean} | null} */
let currentTurn = null
let lastAgentTurn = null
let planTerminalPhase = null
/** A help/confirmation wait outlives the idle status frame that follows chat.done. */
let waitingPhase = null
/** @type {{index: number, block: HTMLElement, head: HTMLElement, titleEl: HTMLElement, metaEl: HTMLElement, durationEl: HTMLElement, bodyEl: HTMLElement, startedAt: number, modelStartedAt: number, modelMs?: number, liveMs: number, open: boolean, collapsed: boolean, finish?: string, totalMs?: number} | null} */
let currentStep = null
/** Completed step durations for the current turn (ms), rendered in the footer. */
let lastStepDurations = []
/** Live footer chip element, updated without rebuilding the footer each tick. */
let footerLiveEl = null
/** In-flight tool activity rows by call id. */
const toolRows = new Map()
/** Streamed tool-call rows keyed by call id, reused when the call commits. */
const streamToolEntries = new Map()
/** Browser-command activity rows keyed by call id, reused if the tool call lands late. */
const browserRows = new Map()

const $ = id => document.getElementById(id)

const els = {
  app: document.querySelector('.app'),
  input: $('input'),
  send: $('send'),
  stop: $('stop'),
  statusDot: $('status-dot'),
  statusText: $('status-text'),
  activeTab: $('active-tab'),
  activity: $('activity'),
  activityDot: $('activity-dot'),
  activityPhase: $('activity-phase'),
  activityLatest: $('activity-latest'),
  activityLog: $('activity-log'),
  planDock: $('plan-dock'),
  activityEmpty: $('activity-empty'),
  activityTimer: $('activity-timer'),
  recentSessions: $('recent-sessions'),
  recentSessionsList: $('recent-sessions-list'),
  recentSessionsAll: $('recent-sessions-all'),
  banner: $('banner'),
  bannerText: $('banner-text'),
  bannerAction: $('banner-action'),
  updateNotice: $('update-notice'),
  updateNoticeText: $('update-notice-text'),
  updateNoticeDismiss: $('update-notice-dismiss'),
  sessionInfo: $('session-info'),
  timing: $('timing'),
  topbar: document.querySelector('.topbar'),
  utilitiesToggle: $('utilities-toggle'),
  newChat: $('new-chat'),
  backHome: $('back-home'),
  settings: $('settings'),
  settingsModal: $('settings-modal'),
  settingsBody: document.querySelector('#settings-modal .settings-body'),
  settingsClose: $('settings-close'),
  settingsAdvanced: $('settings-advanced'),
  settingUrl: $('setting-url'),
  settingToken: $('setting-token'),
  providerAdd: $('provider-add'),
  providerStatus: $('provider-status'),
  providerForm: $('provider-form'),
  providerName: $('provider-name'),
  providerBaseUrlPreset: $('provider-base-url-preset'),
  providerBaseUrlHint: $('provider-base-url-hint'),
  providerBaseUrlCustomField: $('provider-base-url-custom-field'),
  providerBaseUrl: $('provider-base-url'),
  providerApiKey: $('provider-api-key'),
  providerSave: $('provider-save'),
  providerCancel: $('provider-cancel'),
  providerList: $('provider-list'),
  settingWidth: $('setting-width'),
  settingQuality: $('setting-quality'),
  settingAutoCapture: $('setting-autocapture'),
  settingConfirmIrreversible: $('setting-confirm-irreversible'),
  settingWatchAutoSteer: $('setting-watch-auto-steer'),
  settingDiaryAutoSuggest: $('setting-diary-auto-suggest'),
  settingVerboseActivity: $('setting-verbose-activity'),
  settingsDebugLog: $('settings-debug-log'),
  debugLogToggle: $('debug-log-toggle'),
  settingsVersion: $('settings-version'),
  settingsUpdated: $('settings-updated'),
  settingsCheckUpdate: $('settings-check-update'),
  settingsUpdateStatus: $('settings-update-status'),
  usageCard: $('usage-card'),
  settingsUsageTurns: $('settings-usage-turns'),
  settingsUsageTotal: $('settings-usage-total'),
  settingsUsageCost: $('settings-usage-cost'),
  settingsUsageRatio: $('settings-usage-ratio'),
  settingsUsageDuration: $('settings-usage-duration'),
  settingsUsageLongest: $('settings-usage-longest'),
  settingsUsageSince: $('settings-usage-since'),
  watchCard: $('watch-card'),
  confirmCard: $('confirm-card'),
  confirmAction: $('confirm-card-action'),
  confirmTarget: $('confirm-card-target'),
  confirmApprove: $('confirm-approve'),
  confirmDeny: $('confirm-deny'),
  diarySuggestCard: $('diary-suggest-card'),
  testCapture: $('test-capture'),
  imageModal: $('image-modal'),
  imageModalImg: $('image-modal-img'),
  imageClose: $('image-close'),
  disclaimer: $('disclaimer'),
  disclaimerDismiss: $('disclaimer-dismiss'),
  toast: $('toast'),
  diary: $('diary'),
  diaryModal: $('diary-modal'),
  diaryClose: $('diary-close'),
  diaryOfflineNote: $('diary-offline-note'),
  diarySearch: $('diary-search'),
  diaryAdd: $('diary-add'),
  diaryFilters: document.querySelectorAll('[data-diary-filter]'),
  diaryEditor: $('diary-editor'),
  diaryScopeGlobal: $('diary-scope-global'),
  diaryScopeSite: $('diary-scope-site'),
  diarySitesField: $('diary-sites-field'),
  diaryFieldSites: $('diary-field-sites'),
  diaryUseCurrentTab: $('diary-use-current-tab'),
  diaryFieldTitle: $('diary-field-title'),
  diaryFieldContent: $('diary-field-content'),
  diaryContentCount: $('diary-content-count'),
  diaryEditorError: $('diary-editor-error'),
  diaryEditorCancel: $('diary-editor-cancel'),
  diaryEditorSave: $('diary-editor-save'),
  diaryList: $('diary-list'),
  diaryEmpty: $('diary-empty'),
  diaryClearSuppressed: $('diary-clear-suppressed'),
  logStats: $('log-stats'),
  logSignals: $('log-signals'),
  logIncludeScreenshots: $('log-include-screenshots'),
  logIncludeSession: $('log-include-session'),
  logCopySummary: $('log-copy-summary'),
  logCopyPath: $('log-copy-path'),
  logExport: $('log-export'),
  history: $('history'),
  historyModal: $('history-modal'),
  historyClose: $('history-close'),
  historySearch: $('history-search'),
  historyList: $('history-list'),
  historyCurrent: $('history-current'),
  historyCurrentTitle: $('history-current-title'),
  historyEmpty: $('history-empty'),
  composer: $('composer'),
  composerShell: document.querySelector('.composer-shell'),
  composerModel: $('composer-model'),
  composerModelName: $('composer-model-name'),
  composerModelEffort: $('composer-model-effort'),
  composerTps: $('composer-tps'),
  composerModelContext: $('composer-model-context'),
  composerContextProgress: $('composer-context-progress'),
  composerContextUsage: $('composer-context-usage'),
  composerContextPercent: $('composer-context-percent'),
  modelMenu: $('model-menu'),
  modelMenuClose: $('model-menu-close'),
  modelMenuList: $('model-menu-list'),
  modelSearch: $('model-search'),
  modelEffortSection: $('model-effort-section'),
  modelEffortToggle: $('model-effort-toggle'),
  modelEffortValue: $('model-effort-value'),
  modelEffortPanel: $('model-effort-panel'),
  modelEffortSlider: $('model-effort-slider'),
  slashMenu: $('slash-menu'),
  slashMenuList: $('slash-menu-list'),
  mic: $('mic'),
  imageChips: $('image-chips'),
  messageQueue: $('message-queue'),
  marathonMode: $('marathon-mode'),
  marathonModeCancel: $('marathon-mode-cancel'),
  sessionRulesBar: $('session-rules-bar'),
  promptRail: $('prompt-rail'),
  promptRailList: $('prompt-rail-list'),
  promptRailPopup: $('prompt-rail-popup'),
  settingsStatus: $('settings-status'),
}

const logger = new ClientLogger({
  send: frame => sendLogFrame(frame),
  context: clientContext(),
})

window.addEventListener('error', event => {
  logger.log('ui.error', {
    message: event.message,
    filename: event.filename,
    lineno: event.lineno,
    colno: event.colno,
  }, 'error')
})
window.addEventListener('unhandledrejection', event => {
  logger.log('ui.unhandled_rejection', { reason: String(event.reason).slice(0, 2_000) }, 'error')
})
const originalConsoleError = console.error.bind(console)
console.error = (...args) => {
  logger.log('ui.console.error', {
    args: args.map(value => typeof value === 'string' ? truncate(value, 2_000) : String(value).slice(0, 2_000)),
  }, 'error')
  originalConsoleError(...args)
}

/* ------------------------------------------------------------------ */
/* settings                                                            */
/* ------------------------------------------------------------------ */

function isVerboseActivity() {
  return settings.verboseActivity === true
}

function renderVerboseToggle() {
  if (!els.settingVerboseActivity) return
  const verbose = isVerboseActivity()
  for (const button of els.settingVerboseActivity.querySelectorAll('[data-verbose]')) {
    const selected = (button.dataset.verbose === 'true') === verbose
    button.classList.toggle('active', selected)
    button.setAttribute('aria-pressed', String(selected))
  }
}

function applyVerboseActivityMode() {
  els.app?.classList.toggle('verbose-activity', isVerboseActivity())
  renderVerboseToggle()
  syncCompactTickerScroll(currentTurn)
}

async function loadSettings() {
  try {
    const stored = await chrome.storage.local.get([SETTINGS_KEY, UPDATE_NOTICE_PREFS_KEY, PROVIDERS_KEY, RECENT_MODELS_KEY])
    recentModels = normalizeRecentModels(stored?.[RECENT_MODELS_KEY])
    const value = stored?.[SETTINGS_KEY]
    if (value && typeof value === 'object') {
      settings = { ...DEFAULT_SETTINGS, ...value }
    }
    const prefs = stored?.[UPDATE_NOTICE_PREFS_KEY]
    if (prefs && typeof prefs === 'object') {
      updateNoticePrefs = {
        completed: typeof prefs.completed === 'string' ? prefs.completed : '',
        dismissed: typeof prefs.dismissed === 'string' ? prefs.dismissed : '',
      }
    }
    customProviders = normalizeProviders(stored?.[PROVIDERS_KEY])
  } catch {
    settings = { ...DEFAULT_SETTINGS }
    customProviders = []
  }
  const clearLegacyPause = settings.paused === true
  settings.paused = false
  applyVerboseActivityMode()
  if (clearLegacyPause) void saveSettings()
}

async function saveSettings() {
  try {
    await chrome.storage.local.set({ [SETTINGS_KEY]: settings })
  } catch (error) {
    toast(`Could not save settings: ${errorMessage(error)}`)
  }
}

/** Moves the applied model to the front of the recent list and persists it. */
function noteRecentModel() {
  const baseUrl = normalizeProviderBaseUrl(llmState.baseUrl)
  const next = recordRecentModel(recentModels, { baseUrl, id: llmState.model?.id })
  if (sameRecentModels(next, recentModels)) return
  recentModels = next
  void chrome.storage.local.set({ [RECENT_MODELS_KEY]: recentModels }).catch(() => {})
}

async function saveProviders() {
  try {
    await chrome.storage.local.set({ [PROVIDERS_KEY]: customProviders })
    return true
  } catch (error) {
    toast(`Could not save providers: ${errorMessage(error)}`)
    return false
  }
}

function populateSettings() {
  els.settingUrl.value = settings.bridgeUrl
  els.settingToken.value = settings.token
  els.settingWidth.value = String(settings.captureWidth)
  els.settingQuality.value = String(settings.quality)
  els.settingAutoCapture.checked = settings.autoCapture !== false
  renderVerboseToggle()
}

function modelIdOf(id) {
  return typeof id === 'string' ? id : ''
}

function shortModelName(model) {
  const baseId = modelIdOf(model?.id)
  if (baseId === 'deepseek/deepseek-v4.1-flash-1017') return 'DS V4.1 1017'
  const raw = model?.name || baseId.split('/').pop() || 'Select model'
  const withoutPath = raw.includes('/') ? raw.split('/').pop() : raw
  const cleaned = withoutPath.replace(/^[^:]+:\s*/u, '')
  return cleaned || withoutPath
}

function isAgentModel(model) {
  return model?.imageInput !== false && model?.tools !== false
}

function contextWindowBadge(model) {
  const tokens = Number(model?.contextWindow)
  return {
    tokens: Number.isFinite(tokens) && tokens > 0 ? tokens : 0,
    title: tokens > 0 ? `${tokens.toLocaleString('en-US')} token context window` : '',
  }
}

function providerCatalog(baseUrl) {
  const normalized = normalizeProviderBaseUrl(baseUrl)
  if (!normalized) return { models: [], loading: false, error: '', fetchedAt: 0, timer: null }
  return providerCatalogs.get(normalized) ?? { models: [], loading: false, error: '', fetchedAt: 0, timer: null }
}

function findCatalogModel(baseUrl, modelId) {
  if (!baseUrl || !modelId) return undefined
  const catalog = providerCatalog(baseUrl)
  return catalog.models.find(item => item.id === modelId)
}

function buildManualModelDescriptor(manualModel, catalogModel) {
  if (catalogModel && isAgentModel(catalogModel)) {
    return {
      ...catalogModel,
      id: manualModel.id,
      name: manualModel.name || catalogModel.name,
      manual: true,
    }
  }
  return {
    id: manualModel.id,
    name: manualModel.name || manualModel.id,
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
}

function usableModelsAcrossProviders() {
  /** @type {Array<{provider: any, providerName: string, model: Record<string, any>, displayName: string, manual: boolean}>} */
  const out = []
  for (const provider of customProviders) {
    const providerName = providerDisplayName(provider)
    const catalogModels = providerCatalog(provider.baseUrl).models.filter(isAgentModel)
    const catalogById = new Map(catalogModels.map(item => [item.id, item]))
    const manualModels = Array.isArray(provider.manualModels) ? provider.manualModels : []
    const manualIds = new Set()
    for (const manual of manualModels) {
      manualIds.add(manual.id)
      const catalogMatch = catalogById.get(manual.id)
      const model = buildManualModelDescriptor(manual, catalogMatch)
      out.push({
        provider,
        providerName,
        model,
        displayName: manual.name || shortModelName(model),
        manual: true,
      })
    }
    for (const model of catalogModels) {
      if (manualIds.has(model.id)) continue
      out.push({
        provider,
        providerName,
        model,
        displayName: shortModelName(model),
        manual: false,
      })
    }
  }
  const activeProvider = appliedProvider()
  const activeBaseId = modelIdOf(llmState.model?.id)
  if (activeProvider && llmState.model && isAgentModel(llmState.model)) {
    const exists = out.some(entry =>
      entry.provider.baseUrl === activeProvider.baseUrl && modelIdOf(entry.model.id) === activeBaseId,
    )
    if (!exists) {
      const displayName = llmState.model.manual
        ? (llmState.model.name || activeBaseId)
        : shortModelName(llmState.model)
      out.unshift({
        provider: activeProvider,
        providerName: providerDisplayName(activeProvider),
        model: llmState.model,
        displayName,
        manual: llmState.model.manual === true,
      })
    }
  }
  return out
}

function activeComposerEntry() {
  const activeProvider = appliedProvider()
  const currentId = llmState.model?.id
  const baseId = modelIdOf(currentId)
  if (!activeProvider || !baseId) return null
  return usableModelsAcrossProviders().find(entry =>
    entry.provider.baseUrl === activeProvider.baseUrl && modelIdOf(entry.model.id) === baseId,
  ) ?? null
}

function renderComposerModel() {
  const currentId = llmState.model?.id
  const activeProvider = appliedProvider()
  const activeEntry = activeComposerEntry()
  const model = activeEntry?.model ?? llmState.model
  const policy = llmState.reasoningEffort ?? settings.reasoningEffort ?? 'auto'
  const context = contextWindowBadge(model)
  // `med` / `min` keep the footer compact so more of the model name fits; the
  // tooltip still spells out the full effort label.
  const compactEffort = policy === 'medium' ? 'med' : policy === 'minimal' ? 'min' : policy
  const effortText = model?.reasoning === false ? 'no CoT' : compactEffort
  const effortTitle = model?.reasoning === false
    ? 'This model does not support reasoning'
    : `Reasoning effort: ${effortLabel(policy)}`
  const used = Number.isFinite(latestContextTokens) ? Math.max(0, latestContextTokens) : 0
  const ratio = context.tokens > 0 ? used / context.tokens : 0
  const percentage = ratio * 100
  const percentText = percentage > 0 && percentage < 0.1 ? '<0.1' : percentage.toFixed(1)
  const circumference = 2 * Math.PI * 7
  const progressRatio = Math.min(1, Math.max(0, ratio))
  const displayName = activeEntry?.displayName
    || (llmState.model?.manual ? llmState.model.name : shortModelName(llmState.model ?? model))
    || 'Select model'
  els.composerModelName.textContent = displayName
  els.composerModelName.title = currentId
    ? `${displayName}${activeProvider ? ` · ${providerDisplayName(activeProvider)}` : ''}`
    : customProviders.length === 0 ? 'Add a provider in Settings' : 'Choose a model'
  els.composerModelEffort.textContent = model ? `· ${effortText}` : ''
  els.composerModelEffort.hidden = !model
  els.composerModelEffort.title = effortTitle
  els.composerModelEffort.classList.toggle('muted', model?.reasoning === false)
  els.composerContextProgress.style.strokeDasharray = circumference.toFixed(2)
  els.composerContextProgress.style.strokeDashoffset = (circumference * (1 - progressRatio)).toFixed(2)
  els.composerContextUsage.textContent = `${used.toLocaleString('en-US')} / ${context.tokens.toLocaleString('en-US')} tokens`
  els.composerContextPercent.textContent = `${percentText}%`
  els.composerModelContext.hidden = !context.tokens
  els.composerModelContext.setAttribute('aria-label', `${used.toLocaleString('en-US')} of ${context.tokens.toLocaleString('en-US')} tokens used, ${percentText}%`)
  els.composerModel.title = model
    ? `${displayName}${activeProvider ? ` · ${providerDisplayName(activeProvider)}` : ''} · ${effortTitle}${context.title ? ` · ${context.title}` : ''}`
    : customProviders.length === 0 ? 'Add a provider in Settings' : 'Choose a model'
  els.composerModel.disabled = busy
  renderModelEffortControl()
}

function renderComposerTps() {
  const el = els.composerTps
  if (!el) return
  const hasTps = tpsState.displayTps !== null && Number.isFinite(tpsState.displayTps) && tpsState.displayTps > 0
  const hasE2e = tpsState.displayE2eS !== null && Number.isFinite(tpsState.displayE2eS) && tpsState.displayE2eS >= 0
  if (!hasTps && !hasE2e) {
    el.hidden = true
    el.textContent = ''
    el.title = ''
    el.classList.remove('live')
    return
  }
  const parts = []
  if (hasTps) {
    const rounded = tpsState.displayTps >= 100
      ? String(Math.round(tpsState.displayTps))
      : tpsState.displayTps.toFixed(1)
    parts.push(`${rounded} t/s`)
  }
  if (hasE2e) {
    parts.push(`${tpsState.displayE2eS.toFixed(1)}s`)
  }
  el.textContent = parts.join(' · ')
  el.title = tpsState.title || el.textContent
  el.classList.toggle('live', tpsState.live)
  el.hidden = false
}

function resetComposerTps() {
  tpsState.streaming = false
  tpsState.startedAt = 0
  tpsState.firstTokenAt = 0
  tpsState.lastChunkAt = 0
  tpsState.chars = 0
  tpsState.lastRenderAt = 0
  tpsState.displayTps = null
  tpsState.displayE2eS = null
  tpsState.live = false
  tpsState.title = ''
  renderComposerTps()
}

function noteTpsModelStart() {
  tpsState.streaming = true
  tpsState.startedAt = performance.now()
  tpsState.firstTokenAt = 0
  tpsState.lastChunkAt = 0
  tpsState.chars = 0
  tpsState.lastRenderAt = 0
  tpsState.live = false
  renderComposerTps()
}

/** @param {unknown} chunkText */
function noteTpsChunk(chunkText) {
  if (typeof chunkText !== 'string' || chunkText.length === 0) return
  const now = performance.now()
  if (!tpsState.streaming) {
    tpsState.streaming = true
    tpsState.startedAt = now
    tpsState.firstTokenAt = 0
    tpsState.chars = 0
  }
  if (tpsState.firstTokenAt === 0) tpsState.firstTokenAt = now
  tpsState.lastChunkAt = now
  tpsState.chars += chunkText.length
  const elapsedS = (now - tpsState.firstTokenAt) / 1000
  if (elapsedS < 0.15 || tpsState.chars < 16) return
  if (now - tpsState.lastRenderAt < 120) return
  const estTokens = tpsState.chars / tpsState.charsPerToken
  const tps = estTokens / elapsedS
  if (!Number.isFinite(tps) || tps <= 0) return
  const e2eS = tpsState.startedAt > 0 ? Math.max(0, (now - tpsState.startedAt) / 1000) : elapsedS
  const ttftS = tpsState.startedAt > 0 ? Math.max(0, (tpsState.firstTokenAt - tpsState.startedAt) / 1000) : 0
  tpsState.lastRenderAt = now
  tpsState.displayTps = tps
  tpsState.displayE2eS = e2eS
  tpsState.live = true
  tpsState.title = `Live: ~${Math.round(tps)} tok/s · E2E ${e2eS.toFixed(2)}s · TTFT ${ttftS.toFixed(2)}s`
  renderComposerTps()
}

/** @param {Record<string, any> | undefined} usage */
function noteTpsUsage(usage) {
  const outTokens = Number(usage?.outputTokens ?? usage?.completionTokens ?? 0)
  if (!Number.isFinite(outTokens) || outTokens <= 0) return
  const now = performance.now()
  if (tpsState.firstTokenAt > 0) {
    const endAt = tpsState.lastChunkAt >= tpsState.firstTokenAt ? tpsState.lastChunkAt : now
    const genS = Math.max(0.05, (endAt - tpsState.firstTokenAt) / 1000)
    const e2eS = tpsState.startedAt > 0 ? Math.max(genS, (now - tpsState.startedAt) / 1000) : genS
    const exactTps = outTokens / genS
    if (tpsState.chars >= 40 && outTokens >= 10) {
      const ratio = tpsState.chars / outTokens
      if (ratio >= 2.2 && ratio <= 6.0) {
        tpsState.charsPerToken = tpsState.charsPerToken * 0.5 + ratio * 0.5
      }
    }
    if (Number.isFinite(exactTps) && exactTps > 0) {
      const ttftS = tpsState.startedAt > 0 ? Math.max(0, (tpsState.firstTokenAt - tpsState.startedAt) / 1000) : 0
      tpsState.displayTps = exactTps
      tpsState.displayE2eS = e2eS
      tpsState.live = false
      tpsState.title = `Last step: ${exactTps >= 100 ? Math.round(exactTps) : exactTps.toFixed(1)} tok/s · E2E ${e2eS.toFixed(2)}s · TTFT ${ttftS.toFixed(2)}s · gen ${genS.toFixed(2)}s (${outTokens} tok)`
      renderComposerTps()
    }
  }
}

function noteTpsModelEnd() {
  const now = performance.now()
  if (tpsState.streaming && tpsState.startedAt > 0) {
    tpsState.displayE2eS = Math.max(0, (now - tpsState.startedAt) / 1000)
  }
  tpsState.streaming = false
  tpsState.live = false
  renderComposerTps()
}

/**
 * Close the composer model picker. `focusComposer` is set by the dismissal
 * paths (Escape, outside click, row selection) so the composer is ready for
 * typing again; toggling the picker closed from its own button keeps focus there.
 */
function closeModelMenu({ focusComposer = false } = {}) {
  const hadFocus = els.modelMenu.contains(document.activeElement)
  els.modelMenu.classList.add('hidden')
  els.composerModel.setAttribute('aria-expanded', 'false')
  if (focusComposer || hadFocus) els.input.focus({ preventScroll: true })
}

function syncModelEffortPanelVisibility() {
  if (!els.modelEffortSection) return
  els.modelEffortSection.classList.toggle('open', modelEffortOpen)
  els.modelEffortToggle?.setAttribute('aria-expanded', String(modelEffortOpen))
  els.modelEffortPanel?.setAttribute('aria-hidden', String(!modelEffortOpen))
}

function openModelMenu() {
  closeSlashMenu()
  els.modelSearch.value = ''
  modelEffortOpen = false
  syncModelEffortPanelVisibility()
  if (connected) void scanAllProviders()
  renderModelMenu()
  els.modelMenu.classList.remove('hidden')
  els.composerModel.setAttribute('aria-expanded', 'true')
  setTimeout(() => els.modelSearch.focus(), 0)
}

const THINKING_EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

function modelOfferedEfforts(model) {
  if (!model || !isAgentModel(model) || model.reasoning === false) return []
  const raw = Array.isArray(model.reasoningEfforts)
    ? model.reasoningEfforts
    : model.reasoningMandatory
      ? ['low', 'medium', 'high']
      : ['off', 'low', 'medium', 'high']
  const ordered = THINKING_EFFORT_ORDER.filter(level => raw.includes(level) && !(level === 'off' && model.reasoningMandatory === true))
  return ordered.length > 0 ? ['auto', ...ordered] : []
}

function applyConfiguredModelChoice(entry, effort) {
  const currentPolicy = llmState.reasoningEffort ?? settings.reasoningEffort ?? 'auto'
  const offeredEfforts = modelOfferedEfforts(entry.model)
  const nextPolicy = effort ?? (offeredEfforts.includes(currentPolicy) ? currentPolicy : 'auto')
  const needsKey = lastConfiguredKeyByBaseUrl.get(entry.provider.baseUrl) !== entry.provider.apiKey
    || normalizeProviderBaseUrl(llmState.baseUrl) !== entry.provider.baseUrl
    || !credentialState.configured
  sendLlmConfigure({
    baseUrl: entry.provider.baseUrl,
    model: entry.model.id,
    remember: true,
    reasoningEffort: nextPolicy,
    ...(needsKey ? { apiKey: entry.provider.apiKey } : {}),
    ...(entry.manual ? { manual: true, displayName: entry.displayName } : {}),
  })
}

function renderModelEffortControl() {
  if (!els.modelEffortSection || !els.modelEffortToggle || !els.modelEffortSlider || !els.modelEffortValue) return
  const activeEntry = activeComposerEntry()
  const activeModel = activeEntry?.model ?? (appliedProvider() ? llmState.model : null)
  const offered = modelOfferedEfforts(activeModel)
  const currentPolicy = pendingLlmConfig?.reasoningEffort ?? llmState.reasoningEffort ?? settings.reasoningEffort ?? 'auto'
  els.modelEffortSlider.replaceChildren()
  if (!activeModel) {
    modelEffortOpen = false
    els.modelEffortToggle.disabled = true
    els.modelEffortValue.textContent = 'Select a model'
    syncModelEffortPanelVisibility()
    return
  }
  if (offered.length === 0) {
    modelEffortOpen = false
    els.modelEffortToggle.disabled = true
    els.modelEffortValue.textContent = 'Not supported'
    syncModelEffortPanelVisibility()
    return
  }
  const resolvedPolicy = offered.includes(currentPolicy) ? currentPolicy : 'auto'
  els.modelEffortToggle.disabled = false
  els.modelEffortValue.textContent = EFFORT_DISPLAY_LABELS[resolvedPolicy] ?? resolvedPolicy
  for (const effort of offered) {
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.effort = effort
    const active = effort === resolvedPolicy
    button.classList.toggle('active', active)
    button.setAttribute('aria-pressed', String(active))
    button.textContent = EFFORT_CHIP_LABELS[effort] ?? effort
    button.title = effortLabel(effort)
    button.disabled = busy
    button.addEventListener('click', event => {
      event.stopPropagation()
      if (busy || effort === resolvedPolicy) return
      const provider = appliedProvider()
      if (!provider) {
        toast('Add a provider in Settings before changing thinking effort')
        return
      }
      const needsKey = lastConfiguredKeyByBaseUrl.get(provider.baseUrl) !== provider.apiKey
        || normalizeProviderBaseUrl(llmState.baseUrl) !== provider.baseUrl
        || !credentialState.configured
      // Optimistically show the chosen yellow pill while llm.configure applies.
      for (const sibling of els.modelEffortSlider.querySelectorAll('[data-effort]')) {
        const match = sibling.dataset.effort === effort
        sibling.classList.toggle('active', match)
        sibling.setAttribute('aria-pressed', String(match))
      }
      els.modelEffortValue.textContent = EFFORT_DISPLAY_LABELS[effort] ?? effort
      sendLlmConfigure({
        baseUrl: provider.baseUrl,
        model: llmState.model.id,
        remember: true,
        reasoningEffort: effort,
        ...(needsKey ? { apiKey: provider.apiKey } : {}),
        ...(activeEntry?.manual || activeModel?.manual
          ? { manual: true, displayName: activeEntry?.displayName ?? activeModel?.name }
          : {}),
      })
    })
    els.modelEffortSlider.appendChild(button)
  }
  syncModelEffortPanelVisibility()
}

function renderModelMenu() {
  const query = els.modelSearch.value.trim().toLowerCase()
  const available = usableModelsAcrossProviders()
  const activeBaseUrl = normalizeProviderBaseUrl(llmState.baseUrl) ?? ''
  const activeBaseId = modelIdOf(llmState.model?.id)
  const models = available.filter(entry =>
    !query
    || entry.displayName.toLowerCase().includes(query)
    || entry.model.id.toLowerCase().includes(query)
    || entry.providerName.toLowerCase().includes(query),
  )
  els.modelMenuList.replaceChildren()
  if (models.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'model-menu-empty'
    if (query) {
      empty.textContent = 'No models match your search'
    } else if (customProviders.length === 0) {
      empty.textContent = 'Add a provider in Settings to load models'
    } else if (!connected) {
      empty.textContent = 'Connect to the companion to load models'
    } else if (customProviders.some(provider => providerCatalog(provider.baseUrl).loading)) {
      empty.textContent = 'Scanning providers…'
    } else {
      empty.textContent = 'No models found — add one manually in Settings'
    }
    els.modelMenuList.appendChild(empty)
    renderModelEffortControl()
    return
  }
  // With no search, recently used models get their own group above the full
  // list (which still contains them); a search shows one flat result list.
  const recent = query ? [] : pickRecentEntries(available, recentModels)
  const appendSection = label => {
    const heading = document.createElement('div')
    heading.className = 'model-menu-section'
    heading.setAttribute('role', 'presentation')
    heading.textContent = label
    els.modelMenuList.appendChild(heading)
  }
  if (recent.length > 0) {
    appendSection('Recent')
    for (const entry of recent) appendModelMenuRow(entry, activeBaseUrl, activeBaseId, true)
    appendSection('All models')
  }
  for (const entry of models.slice(0, 100)) appendModelMenuRow(entry, activeBaseUrl, activeBaseId)
  renderModelEffortControl()
}

/**
 * @param {ReturnType<typeof usableModelsAcrossProviders>[number]} entry
 * @param {string} activeBaseUrl
 * @param {string} activeBaseId
 * @param {boolean} [recent] row belongs to the Recent group
 */
function appendModelMenuRow(entry, activeBaseUrl, activeBaseId, recent = false) {
  const selected = entry.provider.baseUrl === activeBaseUrl && modelIdOf(entry.model.id) === activeBaseId

  const row = document.createElement('div')
  row.className = 'model-menu-row'
  row.classList.toggle('selected', selected)
  row.classList.toggle('recent', recent)
  row.dataset.modelId = entry.model.id
  row.dataset.providerUrl = entry.provider.baseUrl

  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'model-menu-item'
  button.title = `${entry.displayName} · ${entry.providerName}`
  button.setAttribute('role', 'option')
  button.setAttribute('aria-selected', String(selected))
  const copy = document.createElement('span')
  const name = document.createElement('span')
  name.textContent = entry.displayName
  const providerSub = document.createElement('small')
  providerSub.textContent = entry.providerName
  copy.append(name, providerSub)
  const check = document.createElement('span')
  check.textContent = selected ? '✓' : ''
  button.append(copy, check)
  button.addEventListener('click', () => {
    closeModelMenu({ focusComposer: true })
    if (selected || busy) return
    applyConfiguredModelChoice(entry)
  })
  row.appendChild(button)
  els.modelMenuList.appendChild(row)
}

/* ------------------------------------------------------------------ */
/* slash commands                                                      */
/* ------------------------------------------------------------------ */

/** Palette state: open while the composer holds a `/name` filter token. */
let slashMenuOpen = false
let slashMenuQuery = ''
/** @type {Array<{id: string, usage: string, description: string}>} */
let slashMenuMatches = []
let slashMenuIndex = 0

function closeSlashMenu() {
  if (!slashMenuOpen && els.slashMenu.classList.contains('hidden')) return
  slashMenuOpen = false
  slashMenuQuery = ''
  slashMenuMatches = []
  slashMenuIndex = 0
  els.slashMenu.classList.add('hidden')
  els.slashMenuList.replaceChildren()
  els.input.setAttribute('aria-expanded', 'false')
  els.input.removeAttribute('aria-activedescendant')
}

function updateSlashSelection() {
  const options = [...els.slashMenuList.children]
  options.forEach((option, index) => option.setAttribute('aria-selected', String(index === slashMenuIndex)))
  const selected = options[slashMenuIndex]
  if (!selected) return
  els.input.setAttribute('aria-activedescendant', selected.id)
  selected.scrollIntoView({ block: 'nearest' })
}

/** Show commands matching the current draft; hide the palette for prose. */
function renderSlashMenu() {
  const query = slashQuery(els.input.value)
  const matches = query === null ? [] : matchSlashCommands(query)
  if (matches.length === 0) {
    closeSlashMenu()
    return
  }
  if (!slashMenuOpen || slashMenuQuery !== query) slashMenuIndex = 0
  slashMenuOpen = true
  slashMenuQuery = query
  slashMenuMatches = matches
  slashMenuIndex = Math.min(slashMenuIndex, matches.length - 1)
  els.slashMenuList.replaceChildren()
  matches.forEach((command, index) => {
    const option = document.createElement('div')
    option.id = `slash-command-${command.id}`
    option.className = 'slash-command'
    option.dataset.command = command.id
    option.setAttribute('role', 'option')
    option.setAttribute('aria-selected', String(index === slashMenuIndex))
    const name = document.createElement('span')
    name.className = 'slash-command-name'
    name.textContent = command.usage
    const description = document.createElement('span')
    description.className = 'slash-command-description'
    description.textContent = command.description
    option.append(name, description)
    // Keep the textarea focused so the click never races the blur handler, and
    // keep the click from bubbling to the outside-click closers after the
    // palette has already detached this option.
    option.addEventListener('pointerdown', event => event.preventDefault())
    option.addEventListener('click', event => {
      event.stopPropagation()
      executeSlashCommand(command)
    })
    els.slashMenuList.appendChild(option)
  })
  els.slashMenu.classList.remove('hidden')
  els.input.setAttribute('aria-expanded', 'true')
  updateSlashSelection()
}

function moveSlashSelection(delta) {
  if (!slashMenuOpen || slashMenuMatches.length === 0) return
  slashMenuIndex = nextSlashIndex(slashMenuIndex, slashMenuMatches.length, delta)
  updateSlashSelection()
}

/** Drop the typed command without touching attachments; the command decides their fate. */
function clearSlashDraft() {
  els.input.value = ''
  resizeInput()
}

/** Render the marathon chip strictly from the companion's state (§3.5). */
function renderMarathonChip() {
  els.marathonMode.classList.toggle('hidden', !marathonState.enabled)
  els.marathonMode.classList.toggle('alert', watchAlert !== null)
  els.input.placeholder = marathonState.enabled ? 'Describe a long task to plan and complete…' : 'Ask or tell me what to do…'
  const copy = els.marathonMode.querySelector('.marathon-mode-copy')
  if (!copy) return
  if (!marathonState.enabled) {
    copy.textContent = 'Every turn uses a live checklist'
    return
  }
  if (watchAlert !== null) {
    copy.textContent = 'May be stuck — review the alert'
    return
  }
  const watcher = marathonState.watcher
  if (watcher.active) copy.textContent = 'Watching this turn'
  else if (watcher.checks > 0 && watcher.lastCheckAt) copy.textContent = `Checked ${watchCheckedAgo(watcher.lastCheckAt)}`
  else copy.textContent = 'Every turn uses a live checklist'
}

/** "3m ago" style relative label for the last deterministic watch check. */
function watchCheckedAgo(iso) {
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return 'recently'
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  return `${Math.round(minutes / 60)}h ago`
}

/**
 * Mirror one authoritative marathon.state (or the chat.hello copy). Malformed
 * frames fail closed to off rather than guessing a state.
 * @param {unknown} value
 */
function applyMarathonState(value) {
  const frame = value && typeof value === 'object' ? value : {}
  const watcher = frame.watcher && typeof frame.watcher === 'object' ? frame.watcher : {}
  marathonState = {
    enabled: frame.enabled === true,
    sessionId: typeof frame.sessionId === 'string' ? frame.sessionId : null,
    since: typeof frame.since === 'string' ? frame.since : null,
    origin: typeof frame.origin === 'string' ? frame.origin : null,
    plan: frame.plan && typeof frame.plan === 'object' ? frame.plan : null,
    watcher: {
      active: watcher.active === true,
      checks: Number.isSafeInteger(watcher.checks) && watcher.checks >= 0 ? watcher.checks : 0,
      lastCheckAt: typeof watcher.lastCheckAt === 'string' ? watcher.lastCheckAt : null,
      lastVerdict: typeof watcher.lastVerdict === 'string' ? watcher.lastVerdict : null,
    },
  }
  if (!marathonState.enabled && watchAlert?.kind === 'ended-incomplete') {
    watchCardPinned = false
    watchStatusState = null
    stopWatchTimingTimer()
    syncWatchAlert(null)
    return
  }
  renderMarathonChip()
}

function watchActionHandlers(notice) {
  if (!notice) return {}
  return {
    onStop: () => stopTurn(),
    onSteer: () => {
      els.input.focus({ preventScroll: true })
      toast(busy ? 'Type a steer message and send — it replaces the running turn' : 'Type a message and send')
    },
    onDismiss: () => {
      if (!connected) {
        toast('Not connected to the companion')
        return
      }
      if (sendFrame({ v: PROTOCOL_VERSION, type: 'marathon.watch.ack', id: notice.id })) {
        logger.log('ui.watch.ack', { id: notice.id, kind: notice.kind }, 'info')
      }
    },
  }
}

function stopWatchTimingTimer() {
  if (watchTimingTimer === null) return
  clearInterval(watchTimingTimer)
  watchTimingTimer = null
}

function renderWatchBar() {
  if (!els.watchCard) return
  renderWatchCard(
    els.watchCard,
    watchAlert,
    {
      ...watchActionHandlers(watchAlert),
      onTogglePin: () => {
        watchCardPinned = !watchCardPinned
        els.watchCard.classList.toggle('pinned', watchCardPinned)
      },
    },
    {
      status: watchStatusState,
      history: watchHistory,
      pinned: watchCardPinned,
    },
  )
  const visible = !els.watchCard.classList.contains('hidden')
  if (visible) {
    if (watchTimingTimer === null) {
      watchTimingTimer = setInterval(() => {
        if (!els.watchCard || els.watchCard.classList.contains('hidden')) {
          stopWatchTimingTimer()
          return
        }
        updateWatchCardTiming(els.watchCard, watchAlert, watchStatusState)
      }, 1000)
    }
  } else {
    stopWatchTimingTimer()
  }
}

/** Keep the pinned sidebar watch card and marathon chip in sync with the active alert. */
function syncWatchAlert(notice) {
  watchAlert = watchIsActionable(notice) ? notice : null
  if (watchAlert === null) watchCardPinned = false
  renderWatchBar()
  renderMarathonChip()
}

function applyWatchStatus(frameOrRaw) {
  watchStatusState = normalizeWatchStatus(frameOrRaw)
  renderWatchBar()
}

function recordWatchHistory(notice) {
  const existing = watchHistory.findIndex(item => item.id === notice.id)
  const entry = {
    id: notice.id,
    kind: notice.kind,
    state: notice.state,
    at: notice.at,
    reason: notice.reason,
    steerId: notice.steer?.id ?? null,
    steerText: notice.steer?.text ?? null,
  }
  if (notice.state === 'open') {
    if (existing >= 0) {
      const prev = watchHistory[existing]
      if (entry.steerText && (prev.steerId !== entry.steerId || prev.steerText !== entry.steerText)) {
        watchHistory.push(entry)
      } else {
        watchHistory[existing] = entry
      }
    } else {
      watchHistory.push(entry)
    }
  } else {
    watchHistory.push(entry)
  }
  if (watchHistory.length > 20) watchHistory = watchHistory.slice(-20)
}

/**
 * Toggle the shared switch through the companion. No optimistic flip: the
 * chip changes only when marathon.state arrives. Accepted mid-turn too — the
 * running turn keeps its modes; the next turn picks the new state up.
 */
function toggleMarathon() {
  if (!connected) {
    toast('Not connected to the companion')
    return
  }
  const enabled = !marathonState.enabled
  if (!sendFrame({ v: PROTOCOL_VERSION, type: 'marathon.set', enabled })) return
  logger.log('ui.marathon.toggle', { enabled }, 'info')
}

function normalizeSessionRules(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue
    if (typeof entry.id !== 'string' || entry.id.length === 0) continue
    if (typeof entry.text !== 'string' || entry.text.trim().length === 0) continue
    out.push({ id: entry.id, text: entry.text.trim() })
  }
  return out
}

function applySessionRules(list) {
  sessionRules = normalizeSessionRules(list)
  renderSessionRules()
}

function removePinnedRule(id) {
  if (!connected) {
    toast('Not connected to the companion')
    return
  }
  if (sendFrame({ v: PROTOCOL_VERSION, type: 'session_rules.remove', id })) {
    logger.log('ui.session_rules.remove', { id }, 'info')
  }
}

function renderSessionRules() {
  if (!els.sessionRulesBar) return
  els.sessionRulesBar.replaceChildren()
  els.sessionRulesBar.classList.toggle('hidden', sessionRules.length === 0)
  if (sessionRules.length === 0) return

  const badge = document.createElement('span')
  badge.className = 'session-rules-badge'
  badge.textContent = 'Pinned'
  els.sessionRulesBar.appendChild(badge)

  for (const rule of sessionRules) {
    const chip = document.createElement('span')
    chip.className = 'session-rule-chip'
    chip.dataset.ruleId = rule.id

    const label = document.createElement('span')
    label.className = 'session-rule-text'
    label.textContent = rule.text
    label.title = rule.text

    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'session-rule-remove'
    remove.textContent = '×'
    remove.title = `Unpin rule: ${rule.text}`
    remove.setAttribute('aria-label', `Unpin rule ${rule.text}`)
    remove.addEventListener('click', () => removePinnedRule(rule.id))

    chip.append(label, remove)
    els.sessionRulesBar.appendChild(chip)
  }
}

function parsePinUiCommand(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  const addMatch = /^\/pin\s+([\s\S]+)$/iu.exec(trimmed)
  if (addMatch !== null) {
    const ruleText = addMatch[1].trim()
    if (ruleText.length > 0) return { action: 'add', text: ruleText }
  }
  if (/^\/unpin(?:\s+all)?$/iu.test(trimmed)) return { action: 'clear' }
  const removeMatch = /^\/unpin\s+(\d+)$/iu.exec(trimmed)
  if (removeMatch !== null) {
    const index = Number(removeMatch[1])
    if (Number.isSafeInteger(index) && index >= 1) return { action: 'remove', index }
  }
  return null
}

/**
 * A watch notice. Render/update a durable transcript row at the turn root
 * (never inside a collapsible step body) and mirror actionable alerts into the
 * pinned sidebar Watch Card above the composer; recovered/dismissed/closed
 * notices collapse the row and hide the card.
 * @param {Record<string, any>} frame
 */
function handleWatch(frame) {
  const notice = watchNotice(frame)
  if (notice === null) return
  logger.log('chat.watch', { id: notice.id, kind: notice.kind, state: notice.state, source: notice.source }, notice.state === 'open' ? 'warn' : 'info')
  recordWatchHistory(notice)
  const container = currentTurn?.root ?? els.activityLog
  if (watchIsActionable(notice)) {
    for (const prevRow of container.querySelectorAll('.watch-row.alert')) {
      if (prevRow.dataset.watchId !== notice.id) {
        prevRow.classList.remove('alert')
        prevRow.classList.add('collapsed')
      }
    }
  }
  let root = els.activityLog.querySelector(`.watch-row[data-watch-id="${CSS.escape(notice.id)}"]`)
  if (!root) {
    root = document.createElement('div')
    // Place on the turn root (sibling of .agent-turn-steps), never inside
    // currentStep.bodyEl, so collapsing a completed step never hides the row.
    container.appendChild(root)
    enterRow(root)
  }
  const steerCount = watchHistory.filter(item => item.id === notice.id && item.steerText).length
  renderWatchRow(root, notice, { steerCount })
  const nextAlert = watchIsActionable(notice)
    ? notice
    : (watchAlert && watchAlert.id !== notice.id ? watchAlert : null)
  if (!watchIsActionable(notice) && watchStatusState && (!notice.turnId || !watchStatusState.turnId || watchStatusState.turnId === notice.turnId)) {
    watchStatusState = null
  }
  syncWatchAlert(nextAlert)
  if (notice.state === 'open' && notice.kind !== 'info') {
    els.activityLatest.textContent = activityPreview(`Watch: ${notice.reason}`)
    scrollActivity()
  }
  trimActivity()
}

function executeSlashCommand(command) {
  if (!command) return
  closeSlashMenu()
  clearSlashDraft()
  logger.log('ui.slash', { command: command.id }, 'info')
  if (command.id === 'new') {
    newChat()
    return
  }
  if (command.id === 'model') {
    if (busy) {
      toast('Wait for the current operation to finish')
      return
    }
    openModelMenu()
    return
  }
  if (command.id === 'marathon') {
    toggleMarathon()
    return
  }
  if (command.id === 'pin') {
    els.input.value = '/pin '
    resizeInput()
    els.input.focus({ preventScroll: true })
    els.input.setSelectionRange(els.input.value.length, els.input.value.length)
  }
}

function formatFileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function renderImageChips() {
  els.imageChips.replaceChildren()
  els.imageChips.classList.toggle('hidden', attachedImages.length === 0)
  attachedImages.forEach((image, index) => {
    const chip = document.createElement('span')
    chip.className = 'image-chip'
    const thumbnail = document.createElement('img')
    thumbnail.src = imageDataUrl(image)
    thumbnail.alt = ''
    const name = document.createElement('span')
    name.textContent = image.name
    name.title = image.name
    const size = document.createElement('small')
    size.textContent = formatFileSize(image.size)
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.title = `Remove ${image.name}`
    remove.setAttribute('aria-label', `Remove ${image.name}`)
    remove.textContent = '×'
    remove.addEventListener('click', () => {
      attachedImages.splice(index, 1)
      renderImageChips()
    })
    chip.append(thumbnail, name, size, remove)
    els.imageChips.appendChild(chip)
  })
  updateComposerDraftState()
}

function readImage(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = String(reader.result ?? '')
      const comma = result.indexOf(',')
      if (!result.startsWith('data:') || comma < 0) reject(new Error('invalid image data'))
      else resolve(result.slice(comma + 1))
    }
    reader.onerror = () => reject(reader.error ?? new Error('could not read image'))
    reader.readAsDataURL(file)
  })
}

async function addImages(fileList) {
  const files = [...fileList]
  let used = attachedImages.reduce((sum, image) => sum + image.size, 0)
  for (const file of files) {
    if (attachedImages.length >= MAX_IMAGES) {
      toast(`Up to ${MAX_IMAGES} images can be attached`)
      break
    }
    if (!IMAGE_MIME_TYPES.has(file.type)) {
      toast(`${file.name || 'Clipboard item'}: paste a PNG, JPEG, WebP, or GIF image`)
      continue
    }
    if (file.size > MAX_IMAGE_BYTES || used + file.size > MAX_TOTAL_IMAGE_BYTES) {
      toast(`Images are limited to ${formatFileSize(MAX_IMAGE_BYTES)} each and ${formatFileSize(MAX_TOTAL_IMAGE_BYTES)} total`)
      continue
    }
    try {
      const data = await readImage(file)
      const extension = file.type.split('/')[1]
      attachedImages.push({
        name: file.name || `pasted-image.${extension}`,
        size: file.size,
        mimeType: file.type,
        data,
      })
      used += file.size
    } catch {
      toast(`Could not read ${file.name || 'pasted image'}`)
    }
  }
  renderImageChips()
}

async function loadHistory() {
  try {
    const stored = await chrome.storage.local.get(HISTORY_KEY)
    conversationHistory = Array.isArray(stored?.[HISTORY_KEY])
      ? stored[HISTORY_KEY].filter(item => item && typeof item.html === 'string').slice(0, MAX_HISTORY)
      : []
  } catch {
    conversationHistory = []
  }
  renderRecentSessions()
}

function persistHistory(immediate = false) {
  clearTimeout(historySaveTimer)
  historySaveTimer = null
  const save = () => {
    void chrome.storage.local.set({ [HISTORY_KEY]: conversationHistory }).catch(error => {
      toast(`Could not save chat history: ${errorMessage(error)}`)
    })
  }
  if (immediate) save()
  else historySaveTimer = setTimeout(save, 100)
}

function conversationTitle() {
  return els.activityLog.querySelector('.turn-prompt')?.textContent || 'Untitled chat'
}

function hasConversation() {
  return Boolean(els.activityLog.querySelector('.activity-turn'))
}

function conversationDate(item) {
  return new Date(item.updatedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

/** Serialize one feed child without elements that exist only for a running animation. */
function archivableHtml(child) {
  // Leaked-markup reply rows never belong in saved history, even if one ever
  // reached the feed (the stream guard removes them; this is the backstop).
  const leaked = hasLeakedReplyRow(child)
  if (!leaked && !child.querySelector('.motion-ghost, .leaving, .gliding')) return child.outerHTML
  const copy = child.cloneNode(true)
  copy.querySelectorAll('.motion-ghost, .leaving').forEach(node => node.remove())
  // A row still gliding open is saved at its full height.
  copy.querySelectorAll('.gliding').forEach(node => {
    node.classList.remove('gliding')
    node.style.removeProperty('height')
    node.style.removeProperty('overflow')
    if (node.getAttribute('style') === '') node.removeAttribute('style')
  })
  if (leaked) removeLeakedReplyRows(copy)
  return copy.outerHTML
}

function archiveCurrentConversation({ immediate = false } = {}) {
  if (!hasConversation()) return
  const html = [...els.activityLog.children]
    .map(archivableHtml)
    .join('')
  const record = {
    id: currentConversationId,
    title: conversationTitle(),
    updatedAt: Date.now(),
    turnNumber,
    sessionId,
    stopped: conversationStopped,
    html,
  }
  conversationHistory = [record, ...conversationHistory.filter(item => item.id !== record.id)].slice(0, MAX_HISTORY)
  persistHistory(immediate)
  renderRecentSessions()
}

function renderRecentSessions() {
  const recent = conversationHistory.slice(0, MAX_RECENT_SESSIONS)
  els.recentSessions.classList.toggle('hidden', recent.length === 0)
  els.recentSessionsList.replaceChildren()
  for (const item of recent) {
    const running = busy && stopAvailable && (item.id === currentConversationId || (sessionId && item.sessionId === sessionId))
    const open = document.createElement('button')
    open.type = 'button'
    open.className = `recent-session-open${running ? ' running' : ''}`
    open.setAttribute('aria-label', `${item.title}${running ? ', running' : ''}`)
    const copy = document.createElement('span')
    copy.className = 'recent-session-copy'
    const title = document.createElement('span')
    title.className = 'recent-session-title'
    title.textContent = item.title
    title.title = item.title
    const when = document.createElement('small')
    when.textContent = conversationDate(item)
    copy.append(title, when)
    open.appendChild(copy)
    if (running) {
      const status = document.createElement('span')
      status.className = 'recent-session-running'
      const spinner = document.createElement('span')
      spinner.className = 'recent-session-spinner'
      spinner.setAttribute('aria-hidden', 'true')
      status.append(spinner, document.createTextNode('Running'))
      open.appendChild(status)
    }
    open.addEventListener('click', () => restoreConversation(item.id))
    els.recentSessionsList.appendChild(open)
  }
}

function setNewChatDraft(value) {
  newChatDraft = value
  els.app.classList.toggle('new-chat-draft', value)
  if (value) els.activityEmpty.classList.remove('hidden')
  const waitingForSession = value && busy
  els.send.disabled = waitingForSession || (busy && !stopAvailable)
  const sendLabel = waitingForSession ? 'Wait for the running session' : busy && stopAvailable ? 'Queue message' : 'Send'
  els.send.title = sendLabel
  els.send.setAttribute('aria-label', sendLabel)
  renderPromptRail()
  renderRecentSessions()
}

function renderHistory() {
  const query = els.historySearch.value.trim().toLowerCase()
  els.historyCurrent.classList.toggle('hidden', !hasConversation() || Boolean(query))
  els.historyCurrentTitle.textContent = conversationTitle()
  for (const row of els.historyList.querySelectorAll('.history-item')) row.remove()
  const matches = conversationHistory.filter(item => item.title.toLowerCase().includes(query))
  for (const item of matches) {
    const row = document.createElement('div')
    row.className = 'history-item'
    const open = document.createElement('button')
    open.type = 'button'
    open.className = 'history-open'
    const title = document.createElement('span')
    title.textContent = item.title
    const when = document.createElement('small')
    when.textContent = conversationDate(item)
    open.append(title, when)
    open.addEventListener('click', () => restoreConversation(item.id))
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.className = 'history-delete'
    remove.title = `Delete ${item.title}`
    remove.setAttribute('aria-label', `Delete ${item.title}`)
    remove.textContent = '×'
    remove.addEventListener('click', () => {
      conversationHistory = conversationHistory.filter(entry => entry.id !== item.id)
      persistHistory()
      renderHistory()
      renderRecentSessions()
    })
    row.append(open, remove)
    els.historyList.appendChild(row)
  }
  els.historyEmpty.classList.toggle('hidden', matches.length > 0 || (hasConversation() && !query))
}

function syncUtilitiesAria() {
  const expanded = !els.app.classList.contains('chat-open') || els.app.classList.contains('utilities-open')
  els.utilitiesToggle?.setAttribute('aria-expanded', String(expanded))
}

function setUtilitiesOpen(open) {
  els.app.classList.toggle('utilities-open', open)
  syncUtilitiesAria()
}

function openHistory() {
  setUtilitiesOpen(false)
  closeModelMenu()
  renderHistory()
  els.historyModal.classList.remove('hidden')
  setTimeout(() => els.historySearch.focus(), 10)
}

function closeHistory() {
  const hadFocus = els.historyModal.contains(document.activeElement)
  els.historyModal.classList.add('hidden')
  els.historySearch.value = ''
  if (hadFocus) els.input.focus({ preventScroll: true })
}

function restoreConversation(id) {
  const item = conversationHistory.find(entry => entry.id === id)
  if (!item) return
  if (busy && newChatDraft && item.id === currentConversationId) {
    setNewChatDraft(false)
    els.activityEmpty.classList.add('hidden')
    closeHistory()
    scrollActivity()
    return
  }
  if (busy) {
    toast('Wait for the current turn to finish')
    return
  }
  archiveCurrentConversation()
  clearChat()
  if (!newChatDraft) els.activityEmpty?.classList.add('hidden')
  els.activityLog.insertAdjacentHTML('beforeend', item.html)
  // History saved before the stream guard existed may carry leaked reply rows.
  removeLeakedReplyRows(els.activityLog)
  if (!reducedMotion.matches) els.activityLog.animate({ opacity: [0, 1] }, { duration: MOTION.base, easing: MOTION.ease })
  for (const head of els.activityLog.querySelectorAll('.step-head')) {
    head.addEventListener('click', () => {
      const block = head.closest('.activity-step')
      const collapsed = block.classList.toggle('collapsed')
      head.setAttribute('aria-expanded', String(!collapsed))
    })
  }
  for (const summary of els.activityLog.querySelectorAll('.agent-turn-summary')) {
    summary.addEventListener('click', () => {
      const collapsed = summary.closest('.agent-turn').classList.toggle('collapsed')
      summary.setAttribute('aria-expanded', String(!collapsed))
    })
  }
  lastAgentTurn = els.activityLog.querySelector('.agent-turn:last-of-type')
  turnNumber = item.turnNumber || els.activityLog.querySelectorAll('.activity-turn').length
  currentConversationId = item.id
  conversationStopped = item.stopped === true
  if (conversationStopped) {
    for (const entry of els.activityLog.querySelectorAll('.running, .streaming')) entry.classList.remove('running', 'streaming')
    if (lastAgentTurn) {
      lastAgentTurn.classList.add('collapsed')
      const summary = lastAgentTurn.querySelector('.agent-turn-summary')
      if (summary) {
        summary.textContent = summary.textContent.includes('Stopped') ? summary.textContent : 'Stopped'
        summary.setAttribute('aria-expanded', 'false')
      }
    }
  }
  const resume = conversationStopped && typeof item.sessionId === 'string' && item.sessionId.length > 0
  sessionId = resume ? item.sessionId : ''
  sendFrame(resume
    ? { v: PROTOCOL_VERSION, type: 'chat.resume', sessionId: item.sessionId }
    : { v: PROTOCOL_VERSION, type: 'chat.new' })
  if (conversationStopped && !resume) toast('Saved model session unavailable; started a new chat')
  updateFooter()
  closeHistory()
  renderPromptRail()
  scrollActivity()
}

const EFFORT_LABELS = {
  auto: 'Auto (task-based)',
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
}

const EFFORT_CHIP_LABELS = {
  auto: 'Auto',
  off: 'Off',
  minimal: 'Min',
  low: 'Low',
  medium: 'Med',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
}

const EFFORT_DISPLAY_LABELS = {
  auto: 'Auto',
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
}

function effortLabel(value) {
  return EFFORT_LABELS[value] ?? EFFORT_LABELS.auto
}

function newProviderId() {
  const random = globalThis.crypto?.randomUUID?.()
    ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return `prov-${random}`
}

function setProviderStatus(text, isError = false) {
  if (!els.providerStatus) return
  els.providerStatus.textContent = text
  els.providerStatus.classList.toggle('error', isError)
}

/** The saved provider the companion is configured with right now. */
function appliedProvider() {
  return findProviderByBaseUrl(customProviders, llmState.baseUrl) ?? null
}

function syncProviderBaseUrlField({ focusCustom = false } = {}) {
  const preset = els.providerBaseUrlPreset?.value ?? PROVIDER_PRESET_OTHER
  const isOther = preset === PROVIDER_PRESET_OTHER
  els.providerBaseUrlCustomField?.classList.toggle('hidden', !isOther)
  if (els.providerBaseUrlHint) {
    els.providerBaseUrlHint.textContent = isOther ? '' : preset
    els.providerBaseUrlHint.classList.toggle('hidden', isOther)
  }
  if (isOther && focusCustom) els.providerBaseUrl?.focus()
}

function populateProviderPresets() {
  if (!els.providerBaseUrlPreset) return
  els.providerBaseUrlPreset.replaceChildren()
  for (const preset of PROVIDER_PRESETS) {
    const option = document.createElement('option')
    option.value = preset.baseUrl
    option.textContent = preset.label
    els.providerBaseUrlPreset.appendChild(option)
  }
  const other = document.createElement('option')
  other.value = PROVIDER_PRESET_OTHER
  other.textContent = 'Other'
  els.providerBaseUrlPreset.appendChild(other)
  syncProviderBaseUrlField()
}

function setProviderFormOpen(open) {
  if (!els.providerForm) return
  els.providerForm.classList.toggle('hidden', !open)
  els.providerAdd?.setAttribute('aria-expanded', String(open))
  // Never leave a typed key sitting in a hidden input.
  if (els.providerName) els.providerName.value = ''
  els.providerBaseUrl.value = ''
  els.providerApiKey.value = ''
  if (els.providerBaseUrlPreset) {
    els.providerBaseUrlPreset.value = open
      ? defaultProviderPreset(customProviders)
      : (PROVIDER_PRESETS[0]?.baseUrl ?? PROVIDER_PRESET_OTHER)
  }
  syncProviderBaseUrlField({ focusCustom: false })
  if (open) {
    const focusTarget = els.providerBaseUrlPreset?.value === PROVIDER_PRESET_OTHER
      ? els.providerBaseUrl
      : (els.providerBaseUrlPreset ?? els.providerBaseUrl)
    focusTarget?.focus()
  }
}

function renderProviders() {
  if (!els.providerList) return
  els.providerList.replaceChildren()
  if (customProviders.length === 0) {
    setProviderStatus('Add a provider to auto-scan its models.')
    const empty = document.createElement('div')
    empty.className = 'provider-empty'
    empty.textContent = 'No providers added yet. Click + Add to connect a model gateway.'
    els.providerList.appendChild(empty)
    return
  }
  setProviderStatus('')
  for (const provider of customProviders) {
    const catalog = providerCatalog(provider.baseUrl)
    const compatibleCount = catalog.models.filter(isAgentModel).length
    const manualModels = Array.isArray(provider.manualModels) ? provider.manualModels : []

    const card = document.createElement('div')
    card.className = 'provider-card'
    card.dataset.providerId = provider.id

    const head = document.createElement('div')
    head.className = 'provider-card-head'

    const info = document.createElement('div')
    info.className = 'provider-card-info'
    const nameEl = document.createElement('div')
    nameEl.className = 'provider-card-name'
    nameEl.textContent = providerDisplayName(provider)
    const metaEl = document.createElement('div')
    metaEl.className = 'provider-card-meta'
    metaEl.textContent = `${providerLabel(provider)} · key ${maskApiKey(provider.apiKey)}`
    metaEl.title = provider.baseUrl
    const scanEl = document.createElement('div')
    scanEl.className = 'provider-card-scan'
    if (catalog.loading) {
      scanEl.textContent = 'Scanning models…'
    } else if (catalog.error) {
      scanEl.classList.add('error')
      scanEl.textContent = `Scan failed: ${catalog.error}`
    } else if (catalog.fetchedAt > 0) {
      const baseText = `${compatibleCount} ${compatibleCount === 1 ? 'model' : 'models'} scanned`
      scanEl.textContent = manualModels.length > 0 ? `${baseText} · ${manualModels.length} manual` : baseText
    } else if (!connected) {
      scanEl.textContent = manualModels.length > 0
        ? `Offline · ${manualModels.length} manual`
        : 'Connect to companion to scan models'
    } else {
      scanEl.textContent = manualModels.length > 0 ? `Waiting to scan… · ${manualModels.length} manual` : 'Waiting to scan…'
    }
    info.append(nameEl, metaEl, scanEl)

    const actions = document.createElement('div')
    actions.className = 'provider-card-actions'

    const rescanBtn = document.createElement('button')
    rescanBtn.type = 'button'
    rescanBtn.className = 'provider-mini-btn provider-mini-icon provider-rescan'
    rescanBtn.title = 'Rescan models'
    rescanBtn.setAttribute('aria-label', `Rescan models for ${providerDisplayName(provider)}`)
    rescanBtn.disabled = !connected || catalog.loading
    rescanBtn.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#icon-refresh" /></svg>'
    rescanBtn.addEventListener('click', () => {
      void scanProviderModels(provider, { force: true })
    })

    const addModelBtn = document.createElement('button')
    addModelBtn.type = 'button'
    addModelBtn.className = 'provider-mini-btn provider-add-model'
    addModelBtn.title = 'Add model manually'
    addModelBtn.textContent = '+ Model'
    addModelBtn.setAttribute('aria-expanded', String(openManualModelProviderId === provider.id))
    addModelBtn.addEventListener('click', () => {
      manualModelError = ''
      openManualModelProviderId = openManualModelProviderId === provider.id ? '' : provider.id
      renderProviders()
      if (openManualModelProviderId === provider.id) {
        const input = els.providerList.querySelector(`[data-provider-id="${provider.id}"] .provider-manual-id-input`)
        input?.focus()
      }
    })

    const removeBtn = document.createElement('button')
    removeBtn.type = 'button'
    removeBtn.className = 'provider-mini-btn provider-mini-icon provider-card-remove'
    removeBtn.title = 'Remove provider'
    removeBtn.setAttribute('aria-label', `Remove ${providerDisplayName(provider)}`)
    removeBtn.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#icon-close" /></svg>'
    removeBtn.addEventListener('click', () => {
      void handleRemoveProvider(provider.id)
    })

    actions.append(rescanBtn, addModelBtn, removeBtn)
    head.append(info, actions)
    card.appendChild(head)

    if (manualModels.length > 0) {
      const list = document.createElement('div')
      list.className = 'provider-manual-models'
      for (const manual of manualModels) {
        const row = document.createElement('div')
        row.className = 'provider-manual-row'
        const copy = document.createElement('div')
        copy.className = 'provider-manual-copy'
        const mName = document.createElement('span')
        mName.className = 'provider-manual-name'
        mName.textContent = manual.name || manual.id
        const mId = document.createElement('span')
        mId.className = 'provider-manual-id'
        mId.textContent = manual.id
        copy.append(mName, mId)
        const del = document.createElement('button')
        del.type = 'button'
        del.className = 'provider-manual-remove'
        del.title = `Remove ${manual.name || manual.id}`
        del.setAttribute('aria-label', `Remove ${manual.name || manual.id}`)
        del.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#icon-close" /></svg>'
        del.addEventListener('click', () => {
          void handleRemoveManualModel(provider.id, manual.id)
        })
        row.append(copy, del)
        list.appendChild(row)
      }
      card.appendChild(list)
    }

    if (openManualModelProviderId === provider.id) {
      const form = document.createElement('div')
      form.className = 'provider-model-form'
      const grid = document.createElement('div')
      grid.className = 'provider-model-form-grid'

      const idField = document.createElement('label')
      idField.className = 'field'
      const idSpan = document.createElement('span')
      idSpan.textContent = 'Model name'
      const idInput = document.createElement('input')
      idInput.type = 'text'
      idInput.className = 'provider-manual-id-input'
      idInput.spellcheck = false
      idInput.autocomplete = 'off'
      idInput.placeholder = 'e.g. gpt-4o'
      idField.append(idSpan, idInput)

      const nameField = document.createElement('label')
      nameField.className = 'field'
      const nameSpan = document.createElement('span')
      nameSpan.textContent = 'Display name'
      const nameInput = document.createElement('input')
      nameInput.type = 'text'
      nameInput.className = 'provider-manual-name-input'
      nameInput.spellcheck = false
      nameInput.autocomplete = 'off'
      nameInput.placeholder = 'e.g. GPT-4o'
      nameField.append(nameSpan, nameInput)

      grid.append(idField, nameField)
      form.appendChild(grid)

      const errEl = document.createElement('p')
      errEl.className = `provider-model-error${manualModelError ? '' : ' hidden'}`
      errEl.textContent = manualModelError
      form.appendChild(errEl)

      const formActions = document.createElement('div')
      formActions.className = 'provider-model-form-actions'
      const submitBtn = document.createElement('button')
      submitBtn.type = 'button'
      submitBtn.className = 'primary provider-manual-save'
      submitBtn.textContent = 'Add model'
      const cancelBtn = document.createElement('button')
      cancelBtn.type = 'button'
      cancelBtn.className = 'secondary provider-manual-cancel'
      cancelBtn.textContent = 'Cancel'
      formActions.append(submitBtn, cancelBtn)
      form.appendChild(formActions)

      const submitManual = () => {
        void handleAddManualModel(provider.id, idInput.value, nameInput.value)
      }
      submitBtn.addEventListener('click', submitManual)
      cancelBtn.addEventListener('click', () => {
        openManualModelProviderId = ''
        manualModelError = ''
        renderProviders()
      })
      for (const input of [idInput, nameInput]) {
        input.addEventListener('keydown', event => {
          if (event.key === 'Enter') {
            event.preventDefault()
            submitManual()
          }
        })
      }
      card.appendChild(form)
    }

    els.providerList.appendChild(card)
  }
}

async function handleAddProvider() {
  const result = addProvider(
    customProviders,
    {
      name: els.providerName?.value ?? '',
      baseUrl: resolveProviderBaseUrl(els.providerBaseUrlPreset?.value ?? PROVIDER_PRESET_OTHER, els.providerBaseUrl.value),
      apiKey: els.providerApiKey.value,
    },
    newProviderId(),
  )
  if (!result.ok) {
    setProviderStatus(result.error, true)
    return
  }
  customProviders = result.providers
  if (result.replaced) {
    lastConfiguredKeyByBaseUrl.delete(result.provider.baseUrl)
  }
  const saved = await saveProviders()
  logger.log('provider.add', {
    baseUrl: result.provider.baseUrl,
    replaced: result.replaced,
    count: customProviders.length,
    saved,
  }, 'info')
  setProviderFormOpen(false)
  renderProviders()
  renderComposerModel()
  if (saved) flashSettingsStatus('Saved')
  else setProviderStatus('Added, but saving to this browser profile failed.', true)
  if (connected) void scanProviderModels(result.provider, { force: true })
}

async function handleRemoveProvider(id) {
  const provider = customProviders.find(item => item.id === id)
  if (!provider) return
  const existingCatalog = providerCatalogs.get(provider.baseUrl)
  if (existingCatalog?.timer) clearTimeout(existingCatalog.timer)
  providerCatalogs.delete(provider.baseUrl)
  lastConfiguredKeyByBaseUrl.delete(provider.baseUrl)
  if (openManualModelProviderId === provider.id) {
    openManualModelProviderId = ''
    manualModelError = ''
  }
  customProviders = removeProvider(customProviders, provider.id)
  const saved = await saveProviders()
  logger.log('provider.remove', {
    baseUrl: provider.baseUrl,
    count: customProviders.length,
    saved,
  }, 'info')
  renderProviders()
  renderComposerModel()
  if (!els.modelMenu.classList.contains('hidden')) renderModelMenu()
  if (saved) flashSettingsStatus('Saved')
  else setProviderStatus('Removed, but saving to this browser profile failed.', true)
}

async function handleAddManualModel(providerId, modelId, displayName) {
  const result = addManualModel(customProviders, providerId, { id: modelId, name: displayName })
  if (!result.ok) {
    manualModelError = result.error
    renderProviders()
    return
  }
  customProviders = result.providers
  openManualModelProviderId = ''
  manualModelError = ''
  const saved = await saveProviders()
  logger.log('provider.manual_model.add', {
    modelId: result.model.id,
    replaced: result.replaced,
    saved,
  }, 'info')
  renderProviders()
  renderComposerModel()
  if (!els.modelMenu.classList.contains('hidden')) renderModelMenu()
  if (saved) flashSettingsStatus('Saved')
}

async function handleRemoveManualModel(providerId, modelId) {
  customProviders = removeManualModel(customProviders, providerId, modelId)
  const saved = await saveProviders()
  logger.log('provider.manual_model.remove', { modelId, saved }, 'info')
  renderProviders()
  renderComposerModel()
  if (!els.modelMenu.classList.contains('hidden')) renderModelMenu()
  if (saved) flashSettingsStatus('Saved')
}

async function scanProviderModels(provider, { force = false } = {}) {
  const baseUrl = normalizeProviderBaseUrl(provider?.baseUrl)
  if (!baseUrl || !connected) return
  const prev = providerCatalogs.get(baseUrl)
  if (!force && prev && (prev.loading || (prev.fetchedAt > 0 && Date.now() - prev.fetchedAt < 5 * 60 * 1000))) {
    return
  }
  if (prev?.timer) clearTimeout(prev.timer)
  const timer = setTimeout(() => {
    const current = providerCatalogs.get(baseUrl)
    if (!current || !current.loading) return
    providerCatalogs.set(baseUrl, {
      ...current,
      loading: false,
      error: 'Timed out waiting for model list',
      timer: null,
    })
    renderProviders()
    if (!els.modelMenu.classList.contains('hidden')) renderModelMenu()
  }, 30_000)
  providerCatalogs.set(baseUrl, {
    models: prev?.models ?? [],
    loading: true,
    error: '',
    fetchedAt: prev?.fetchedAt ?? 0,
    timer,
  })
  renderProviders()
  if (!els.modelMenu.classList.contains('hidden')) renderModelMenu()
  const sent = sendFrame({
    v: PROTOCOL_VERSION,
    type: 'llm.models',
    baseUrl,
    apiKey: provider.apiKey,
    force,
  })
  if (!sent) {
    clearTimeout(timer)
    providerCatalogs.set(baseUrl, {
      models: prev?.models ?? [],
      loading: false,
      error: 'Not connected to companion',
      fetchedAt: prev?.fetchedAt ?? 0,
      timer: null,
    })
    renderProviders()
    if (!els.modelMenu.classList.contains('hidden')) renderModelMenu()
    return
  }
  logger.log('llm.models.request', { baseUrl }, 'info')
}

async function scanAllProviders({ force = false } = {}) {
  if (!connected) return
  for (const provider of customProviders) {
    void scanProviderModels(provider, { force })
  }
}

/** @param {Record<string, any>} frame */
function handleModelsResult(frame) {
  const frameBaseUrl = normalizeProviderBaseUrl(frame.baseUrl)
  if (!frameBaseUrl) return
  const prev = providerCatalogs.get(frameBaseUrl)
  if (prev?.timer) clearTimeout(prev.timer)
  if (!findProviderByBaseUrl(customProviders, frameBaseUrl)) {
    providerCatalogs.delete(frameBaseUrl)
    return
  }
  if (frame.ok !== true) {
    const error = String(frame.error ?? 'model list request failed')
    providerCatalogs.set(frameBaseUrl, {
      models: prev?.models ?? [],
      loading: false,
      error,
      fetchedAt: prev?.fetchedAt ?? 0,
      timer: null,
    })
    renderProviders()
    if (!els.modelMenu.classList.contains('hidden')) renderModelMenu()
    logger.log('llm.models.result', { ok: false, baseUrl: frameBaseUrl, error: frame.error }, 'error')
    return
  }
  const models = Array.isArray(frame.models) ? frame.models : []
  providerCatalogs.set(frameBaseUrl, {
    models,
    loading: false,
    error: '',
    fetchedAt: Date.now(),
    timer: null,
  })
  renderProviders()
  renderComposerModel()
  if (!els.modelMenu.classList.contains('hidden')) renderModelMenu()
  renderLifetimeUsage()
  logger.log('llm.models.result', { ok: true, count: models.length, baseUrl: frameBaseUrl }, 'info')
}

/** @param {Record<string, any>} frame */
function handleLlmConfigured(frame) {
  pendingLlmConfig = null
  inFlightLlmConfig = null
  const configuredCreds = inFlightConfigureCredentials
  inFlightConfigureCredentials = null
  setBusy(false)
  if (frame.llm && typeof frame.llm === 'object') llmState = { ...llmState, ...frame.llm }
  if (frame.credentials && typeof frame.credentials === 'object') credentialState = { ...credentialState, ...frame.credentials }
  if (llmState.baseUrl) {
    settings.modelBaseUrl = llmState.baseUrl
  }
  if (llmState.model?.id) {
    settings.modelId = llmState.model.id
    els.sessionInfo.dataset.model = llmState.model.id
  }
  if (llmState.reasoningEffort) {
    settings.reasoningEffort = llmState.reasoningEffort
  }
  if (frame.dsh?.state) dshState = frame.dsh.state
  renderProviders()
  renderComposerModel()
  if (!els.modelMenu.classList.contains('hidden')) renderModelMenu()
  renderLifetimeUsage()
  if (frame.ok === true) {
    noteRecentModel()
    if (configuredCreds?.baseUrl && configuredCreds?.apiKey) {
      lastConfiguredKeyByBaseUrl.set(configuredCreds.baseUrl, configuredCreds.apiKey)
    }
    hideBanner()
    void saveSettings()
    const activeEntry = activeComposerEntry()
    const name = activeEntry?.displayName ?? llmState.model?.name ?? llmState.model?.id ?? 'model'
    setActivityPhase('Ready', 'online')
    toast(`Provider ready: ${name}`)
    logger.log('llm.configured', {
      ok: true,
      model: llmState.model?.id,
      baseUrl: llmState.baseUrl,
      source: credentialState.source,
      resumed: frame.resumed === true,
    }, 'info')
    refreshStatus()
    if (dshState === 'error') showBanner(`DSH error: ${frame.dsh?.message ?? 'unknown'}`, 'Open settings', openSettings)
  } else {
    const message = String(frame.error ?? 'configuration failed')
    pushActivity('error', 'error', `Provider setup failed: ${message}`)
    setActivityPhase('Model setup failed', 'error')
    toast(`Provider setup failed: ${message}`)
    showBanner(`Provider setup failed: ${message}`, 'Open settings', openSettings)
    logger.log('llm.configured', { ok: false, error: message }, 'error')
    setStatus('error', 'Model setup failed')
  }
}

/**
 * Signature of the configure request still awaiting `llm.configured`. A single
 * toggle can ask twice (model change plus a refresh), and the duplicate frame
 * used to re-run the whole configure path (2026-12-02: two
 * `llm.configure.request` events and two resume warnings on one toggle).
 */
let inFlightLlmConfig = null

/** @param {{baseUrl: string, model: string, remember: boolean, apiKey?: string, reasoningEffort?: string, manual?: boolean, displayName?: string} | null} update */
function sendLlmConfigure(update) {
  if (!update) {
    refreshStatus()
    return
  }
  const signature = JSON.stringify([
    update.baseUrl,
    update.model,
    update.remember,
    update.reasoningEffort ?? null,
    Boolean(update.apiKey),
    update.manual === true,
    update.displayName ?? null,
  ])
  if (inFlightLlmConfig === signature) {
    logger.log('llm.configure.request.deduped', { model: update.model }, 'info')
    return
  }
  if (!connected) {
    pendingLlmConfig = update
    return
  }
  setBusy(true, { stoppable: false })
  setStatus('busy', 'Configuring provider…')
  pendingLlmConfig = update
  const frame = {
    v: PROTOCOL_VERSION,
    type: 'llm.configure',
    baseUrl: update.baseUrl,
    model: update.model,
    remember: update.remember,
    ...(update.reasoningEffort === undefined ? {} : { reasoningEffort: update.reasoningEffort }),
    ...(update.manual === true ? { manual: true } : {}),
    ...(typeof update.displayName === 'string' && update.displayName.length > 0 ? { displayName: update.displayName } : {}),
  }
  if (update.apiKey) frame.apiKey = update.apiKey
  const sent = sendFrame(frame)
  if (!sent) {
    setBusy(false)
    pendingLlmConfig = update
    return
  }
  inFlightLlmConfig = signature
  inFlightConfigureCredentials = update.apiKey
    ? { baseUrl: normalizeProviderBaseUrl(update.baseUrl) ?? update.baseUrl, apiKey: update.apiKey }
    : null
  logger.log('llm.configure.request', {
    baseUrl: update.baseUrl,
    model: update.model,
    keyUpdated: Boolean(update.apiKey),
    keyLength: update.apiKey?.length ?? 0,
    remember: update.remember,
    manual: update.manual === true,
  }, 'info')
  toast('Applying provider settings…')
}

function activeModelPricing() {
  const baseUrl = normalizeProviderBaseUrl(llmState.baseUrl)
  const catalogModel = baseUrl ? findCatalogModel(baseUrl, llmState.model?.id) : undefined
  const catalogPricing = catalogModel?.pricing
  if (catalogPricing && (Number.isFinite(Number(catalogPricing.prompt)) || Number.isFinite(Number(catalogPricing.completion)))) {
    return catalogPricing
  }
  return llmState.model?.pricing ?? null
}

function renderLifetimeUsage() {
  const usage = lifetimeUsage
  els.usageCard.dataset.state = usage.turns > 0 ? 'active' : 'empty'
  els.settingsUsageTotal.textContent = formatCompactTokenCount(usage.totalTokens)
  els.settingsUsageTotal.title = `${usage.totalTokens.toLocaleString('en-US')} total agent tokens (input: ${usage.inputTokens.toLocaleString('en-US')}, output: ${usage.outputTokens.toLocaleString('en-US')}, cache read: ${usage.cacheReadTokens.toLocaleString('en-US')}, cache write: ${usage.cacheWriteTokens.toLocaleString('en-US')})`
  if (els.settingsUsageCost) {
    const resolved = resolveLifetimeCost(usage, activeModelPricing())
    els.settingsUsageCost.textContent = `${resolved.estimated && resolved.costUsd > 0 ? '~' : ''}${formatUsdCost(resolved.costUsd)}`
    if (resolved.estimated && resolved.costUsd > 0) {
      els.settingsUsageCost.title = `Estimated from token counts using current model rates: $${resolved.costUsd.toFixed(6)} USD`
    } else if (resolved.costUsd > 0) {
      els.settingsUsageCost.title = `Total cost: $${resolved.costUsd.toFixed(6)} USD`
    } else if (usage.totalTokens > 0 && !resolved.hasRates) {
      els.settingsUsageCost.title = 'Select or load a model with pricing to estimate token cost'
    } else {
      els.settingsUsageCost.title = 'Total cost: $0.00 USD'
    }
  }
  if (els.settingsUsageRatio) {
    els.settingsUsageRatio.textContent = formatTokenRatio(usage)
    const cacheTotal = usage.cacheReadTokens + usage.cacheWriteTokens
    els.settingsUsageRatio.title = usage.totalTokens === 0
      ? 'No token breakdown recorded yet'
      : `Input ${usage.inputTokens.toLocaleString('en-US')} · Output ${usage.outputTokens.toLocaleString('en-US')} · Cache ${cacheTotal.toLocaleString('en-US')}`
  }
  if (els.settingsUsageDuration) {
    els.settingsUsageDuration.textContent = formatLifetimeDuration(usage.totalDurationMs)
    els.settingsUsageDuration.title = `Total time running: ${formatLifetimeDurationLong(usage.totalDurationMs)}`
  }
  els.settingsUsageTurns.textContent = usage.turns.toLocaleString('en-US')
  els.settingsUsageTurns.title = `${usage.turns.toLocaleString('en-US')} ${usage.turns === 1 ? 'turn' : 'turns'}`
  if (els.settingsUsageLongest) {
    els.settingsUsageLongest.textContent = formatLifetimeDuration(usage.longestRunMs)
    els.settingsUsageLongest.title = `Longest run: ${formatLifetimeDurationLong(usage.longestRunMs)}`
  }
  if (usage.turns === 0) {
    els.settingsUsageSince.textContent = 'Your first recorded turn will appear here. Restarts and updates preserve this history.'
    els.settingsUsageSince.removeAttribute('title')
  } else {
    const since = usage.startedAt === null ? null : new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(usage.startedAt))
    els.settingsUsageSince.textContent = `${since === null ? 'Saved on this device' : `Tracking since ${since}`} · watcher tokens are reported separately.`
    if (usage.updatedAt === null) els.settingsUsageSince.removeAttribute('title')
    else els.settingsUsageSince.title = `Last recorded turn: ${usage.updatedAt}`
  }
}

function applyLifetimeUsage(value) {
  lifetimeUsage = normalizeLifetimeUsage(value)
  renderLifetimeUsage()
}

function renderSettingsAbout() {
  const manifestVersion = chrome.runtime.getManifest().version
  const details = settingsUpdateDetails(updateStatus, companionVersion || manifestVersion)
  els.settingsVersion.textContent = details.version ?? 'Unavailable'
  if (details.updatedAt === null) {
    els.settingsUpdated.textContent = 'No completed update recorded'
    els.settingsUpdated.removeAttribute('title')
  } else {
    const updatedAt = new Date(details.updatedAt)
    els.settingsUpdated.textContent = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(updatedAt)
    els.settingsUpdated.title = `Last successful update: ${details.updatedAt}`
  }
  if (els.settingsCheckUpdate) {
    const actionState = settingsUpdateAction(updateStatus, { connected, requesting: updateActionPending })
    els.settingsCheckUpdate.textContent = actionState.label
    els.settingsCheckUpdate.disabled = actionState.disabled
    els.settingsCheckUpdate.classList.toggle('primary', actionState.primary)
    els.settingsCheckUpdate.classList.toggle('secondary', !actionState.primary)
    if (els.settingsUpdateStatus) {
      const text = updateActionFeedback || actionState.statusText
      const tone = updateActionFeedback ? updateActionFeedbackTone : actionState.tone
      els.settingsUpdateStatus.textContent = text
      els.settingsUpdateStatus.dataset.tone = tone
      els.settingsUpdateStatus.classList.toggle('hidden', text.length === 0)
    }
  }
}

function openSettings() {
  setUtilitiesOpen(false)
  els.settingsBody.scrollTo({ top: 0, behavior: 'instant' })
  populateSettings()
  renderSettingsAbout()
  renderLifetimeUsage()
  if (els.settingsAdvanced) els.settingsAdvanced.open = !settings.token || authFailed
  if (els.settingsDebugLog) els.settingsDebugLog.open = false
  if (els.settingsStatus) {
    els.settingsStatus.textContent = ''
    els.settingsStatus.classList.remove('error')
  }
  clearTimeout(settingsStatusTimer)
  settingsStatusTimer = null
  openManualModelProviderId = ''
  manualModelError = ''
  setProviderFormOpen(false)
  renderProviders()
  els.settingConfirmIrreversible.checked = companionSettings.confirmIrreversible
  if (els.settingWatchAutoSteer) els.settingWatchAutoSteer.checked = companionSettings.watchAutoSteer !== false
  if (els.settingDiaryAutoSuggest) els.settingDiaryAutoSuggest.checked = companionSettings.diaryAutoSuggest !== false
  els.settingsModal.classList.remove('hidden')
  // Stats sits at the very top of Settings. On an already-configured setup,
  // focus without scrolling so scrollTop stays 0 and Stats remains visible.
  setTimeout(() => {
    if (!settings.token || authFailed) {
      els.settingToken.focus()
    } else if (customProviders.length === 0) {
      els.providerAdd?.focus({ preventScroll: true })
      els.settingsBody.scrollTo({ top: 0, behavior: 'instant' })
    } else {
      els.settingsClose.focus({ preventScroll: true })
      els.settingsBody.scrollTo({ top: 0, behavior: 'instant' })
    }
  }, 10)
  if (connected) void scanAllProviders()
}

function closeSettings() {
  if (settingsAutosaveTimer !== null) {
    clearTimeout(settingsAutosaveTimer)
    settingsAutosaveTimer = null
    autosaveAdvancedSettings({ showEmptyTokenError: false })
  }
  const hadFocus = els.settingsModal.contains(document.activeElement)
  els.settingsModal.classList.add('hidden')
  if (hadFocus) els.input.focus({ preventScroll: true })
}

/* ------------------------------------------------------------------ */
/* one-time disclaimer                                                 */
/* ------------------------------------------------------------------ */

/**
 * The background worker flags this after the extension is installed or
 * reloaded. Show it on the first panel use after that, then clear the flag so
 * ordinary panel opens stay quiet until the next reload.
 */
async function showDisclaimerIfPending() {
  let pending = false
  try {
    const stored = await chrome.storage.local.get(DISCLAIMER_KEY)
    pending = stored?.[DISCLAIMER_KEY] === true
  } catch (error) {
    logger.log('disclaimer.read_failed', { message: errorMessage(error) }, 'error')
    return false
  }
  if (!pending) return false
  // Consume the flag before showing so reopening the panel cannot repeat it.
  try {
    await chrome.storage.local.set({ [DISCLAIMER_KEY]: false })
  } catch (error) {
    logger.log('disclaimer.clear_failed', { message: errorMessage(error) }, 'error')
  }
  showDisclaimer()
  return true
}

function showDisclaimer() {
  if (els.disclaimer.open) return
  els.disclaimer.showModal()
  els.disclaimerDismiss.focus({ preventScroll: true })
  logger.log('disclaimer.shown', {}, 'info')
}

function dismissDisclaimer() {
  if (!els.disclaimer.open) return
  const hadFocus = els.disclaimer.contains(document.activeElement)
  els.disclaimer.close()
  if (hadFocus) els.input.focus({ preventScroll: true })
  logger.log('disclaimer.dismissed', {}, 'info')
}

/* ------------------------------------------------------------------ */
/* status / banner / toast                                             */
/* ------------------------------------------------------------------ */

function setStatus(kind, label) {
  statusKind = kind
  statusLabel = label
  els.statusDot.className = `dot ${kind}`
  els.statusText.textContent = label
}

function refreshStatus() {
  if (settings.paused) {
    setStatus('paused', 'Paused')
    return
  }
  if (!connected) {
    if (authFailed) {
      setStatus('error', 'Pairing failed')
      return
    }
    if (bridgeCloseKind === 'replaced') {
      setStatus('offline', 'Replaced by another panel')
      return
    }
    setStatus('offline', 'Companion offline')
    return
  }
  if (dshState === 'error') {
    setStatus('error', 'DSH error')
    return
  }
  if (dshState === 'disabled') {
    setStatus('error', 'DSH disabled')
    return
  }
  if (busy) {
    setStatus('busy', statusLabel === 'Connected' ? 'Working…' : statusLabel)
    return
  }
  setStatus('online', dshState === 'starting' ? 'Starting DSH…' : 'Connected')
}

function showBanner(text, actionLabel = 'Reconnect', action = () => connect()) {
  els.bannerText.textContent = text
  els.bannerAction.textContent = actionLabel
  bannerAction = action
  els.banner.classList.remove('hidden')
}

function hideBanner() {
  els.banner.classList.add('hidden')
}

function saveUpdateNoticePrefs() {
  void chrome.storage.local.set({ [UPDATE_NOTICE_PREFS_KEY]: updateNoticePrefs }).catch(() => {})
}

function setUpdateActionPending(nextPending) {
  if (updateActionTimer !== null) {
    clearTimeout(updateActionTimer)
    updateActionTimer = null
  }
  updateActionPending = nextPending === true
  if (!updateActionPending) return
  updateActionTimer = setTimeout(() => {
    updateActionTimer = null
    if (!updateActionPending) return
    updateActionPending = false
    updateActionFeedback = 'Update check timed out. Check your connection or restart the companion.'
    updateActionFeedbackTone = 'error'
    renderSettingsAbout()
  }, UPDATE_ACTION_TIMEOUT_MS)
}

function applyUpdateStatus(status) {
  if (status !== undefined) updateStatus = status
  if (status?.state && status.state !== 'checking') {
    setUpdateActionPending(false)
    updateActionFeedback = ''
  }
  renderSettingsAbout()
  const notice = updateNotice(status)
  if (notice && notice.key !== updateNoticePrefs.dismissed) {
    els.updateNoticeText.textContent = notice.text
    els.updateNotice.dataset.tone = notice.tone
    els.updateNotice.dataset.noticeKey = notice.key
    els.updateNotice.classList.remove('hidden')
  } else {
    els.updateNotice.classList.add('hidden')
    els.updateNotice.dataset.noticeKey = ''
  }
  const completed = completedUpdateNotice(status)
  if (completed && completed.key !== updateNoticePrefs.completed) {
    updateNoticePrefs.completed = completed.key
    saveUpdateNoticePrefs()
    toast(completed.text)
    logger.log('update.completed', { from: status.last.from, to: status.last.to }, 'info')
  }
}

/**
 * Show the B9b approval card for a structured confirmation request. The card
 * stays until the user decides, another prompt abandons the request, or the
 * companion reports it is no longer pending.
 * @param {{action: string, target: string}} notice
 */
function showConfirmCard(notice) {
  confirmRequest = notice
  els.confirmAction.textContent = notice.action
  els.confirmTarget.textContent = `Target: ${notice.target}`
  els.confirmCard.classList.remove('hidden')
  renderDiarySuggestCard()
  els.confirmApprove.focus({ preventScroll: true })
}

function hideConfirmCard() {
  if (confirmRequest === null) return
  confirmRequest = null
  const hadFocus = els.confirmCard.contains(document.activeElement)
  els.confirmCard.classList.add('hidden')
  renderDiarySuggestCard()
  if (hadFocus) els.input.focus({ preventScroll: true })
}

/**
 * Approve/Deny answer the open confirmation through the same chat.send path as
 * an ordinary prompt; the companion writes the decision block. The local echo
 * names the decision so the transcript shows what was answered.
 * @param {'approve' | 'deny'} decision
 */
function sendConfirmation(decision) {
  if (confirmRequest === null) return
  if (busy || stopping) {
    toast('Wait for the current turn to finish before answering')
    return
  }
  const action = confirmRequest.action
  const item = {
    id: `confirm-${Date.now().toString(36)}`,
    text: '',
    confirm: decision,
    confirmAction: action,
    images: [],
  }
  if (!dispatchMessage(item)) return
  logger.log('confirm.answer', { decision, actionChars: action.length }, 'info')
}

function toast(text) {
  els.toast.textContent = text
  els.toast.classList.remove('hidden')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => els.toast.classList.add('hidden'), 2_600)
}

function setBusy(value, options = {}) {
  busy = value
  stopAvailable = value && options.stoppable !== false
  const waitingForSession = value && newChatDraft
  els.send.disabled = waitingForSession || (value && !stopAvailable)
  const sendLabel = waitingForSession ? 'Wait for the running session' : value && stopAvailable ? 'Queue message' : 'Send'
  els.send.title = sendLabel
  els.send.setAttribute('aria-label', sendLabel)
  renderComposerModel()
  updateStopButton()
  refreshStatus()
  renderRecentSessions()
}

/** Reflect the stop affordance: visible whenever a stoppable turn is running. */
function updateStopButton() {
  if (!els.stop) return
  const visible = stopAvailable
  els.stop.classList.toggle('hidden', !visible)
  els.stop.hidden = !visible
  els.stop.disabled = stopping
  els.stop.classList.toggle('stopping', stopping)
  const label = stopping ? 'Stopping…' : 'Stop the current turn'
  els.stop.title = label
  els.stop.setAttribute('aria-label', label)
  els.stop.setAttribute('aria-busy', String(stopping))
  renderQueuedMessages()
}

function setActivity(active) {
  try {
    chrome.runtime.sendMessage({ type: 'activity', active }).catch(() => {})
  } catch {
    // The badge is a nicety.
  }
}

/* ------------------------------------------------------------------ */
/* websocket                                                           */
/* ------------------------------------------------------------------ */

/**
 * Tell the background worker this panel exists, so it stops executing browser
 * commands. Resolves once it has let go (after any command in flight) or after
 * a bound, so a stuck worker cannot keep the panel offline. The port stays
 * open for the panel's lifetime: closing it hands execution back.
 * @returns {Promise<void>}
 */
function claimExecutor() {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, EXECUTOR_CLAIM_TIMEOUT_MS)
    const attach = () => {
      let port
      try {
        port = chrome.runtime.connect({ name: 'crazyagent-panel' })
      } catch {
        clearTimeout(timer)
        resolve()
        return
      }
      port.onMessage.addListener(message => {
        if (message?.type !== 'executor.released') return
        clearTimeout(timer)
        resolve()
      })
      // The worker stopped; a new one must still see this panel. Reading
      // lastError consumes Chrome's expected "receiving end does not exist"
      // warning while the worker is restarting, rather than leaving it unchecked.
      port.onDisconnect.addListener(() => {
        if (chrome.runtime.lastError) {
          logger.log('executor.claim.disconnected', { message: chrome.runtime.lastError.message }, 'debug')
        }
        setTimeout(attach, 500)
      })
    }
    attach()
  })
}

function connect() {
  manualDisconnect = false
  authFailed = false
  bridgeCloseKind = null
  logger.log('bridge.connect.start', { bridgeUrl: settings.bridgeUrl, hasToken: settings.token.length > 0 }, 'info')
  clearTimeout(reconnectTimer)
  reconnectTimer = null
  if (ws) {
    // The old socket can no longer deliver these results; stop its work.
    abortActiveCommandWork()
    try {
      ws.onclose = null
      ws.close()
    } catch {
      // ignore
    }
    ws = null
  }
  connected = false
  companionHelloReceived = false
  diarySupported = false
  setDiaryBusy(false)
  dshState = 'unknown'
  refreshStatus()

  if (!settings.token) {
    showBanner('Pair first: start the companion with npm run dev, then paste its token here.', 'Open settings', openSettings)
    setStatus('offline', 'Not paired')
    return
  }

  let socket
  try {
    socket = new WebSocket(settings.bridgeUrl)
  } catch (error) {
    showBanner(`Invalid bridge URL: ${errorMessage(error)}`, 'Open settings', openSettings)
    return
  }
  ws = socket
  setStatus('busy', 'Connecting…')

  socket.onopen = () => {
    if (ws !== socket) return
    cancelledCommandIds.clear()
    logger.log('bridge.open', { bridgeUrl: settings.bridgeUrl }, 'info')
    sendFrame({
      v: PROTOCOL_VERSION,
      type: 'hello',
      role: 'ui',
      token: settings.token,
      version: PROTOCOL_VERSION,
    })
  }

  socket.onmessage = event => {
    if (ws !== socket) return
    let frame
    try {
      frame = JSON.parse(String(event.data))
    } catch {
      return
    }
    if (frame && typeof frame === 'object') handleFrame(frame)
  }

  socket.onerror = () => {
    logger.log('bridge.error', {}, 'error')
    // The close handler owns user-facing state.
  }

  socket.onclose = event => {
    if (ws !== socket) return
    ws = null
    connected = false
    companionHelloReceived = false
    diarySupported = false
    stopping = false
    steeringMessageId = null
    lastDispatchedItem = null
    pendingForeignPrompt = null
    clearTimeout(stopTimer)
    stopTimer = null
    clearTimeout(queueDispatchTimer)
    queueDispatchTimer = null
    setBusy(false)
    abandonLiveTurnAfterDisconnect()
    // Stop multi-step docs/batch work before cleanup detaches: an evicted panel
    // must not keep typing or re-attach chrome.debugger for a later step.
    abortActiveCommandWork()
    void endDebuggerRun()
    const closed = classifyBridgeClose(event)
    bridgeCloseKind = closed.kind
    setActivity(false)
    setActivityPhase(closed.phase, 'offline')
    finalizeStreamActivity()
    for (const [baseUrl, catalog] of providerCatalogs.entries()) {
      clearTimeout(catalog.timer)
      if (catalog.loading) {
        providerCatalogs.set(baseUrl, { ...catalog, loading: false, error: 'Companion disconnected', timer: null })
      } else if (catalog.timer) {
        providerCatalogs.set(baseUrl, { ...catalog, timer: null })
      }
    }
    if (!els.settingsModal.classList.contains('hidden')) renderProviders()
    if (!els.modelMenu.classList.contains('hidden')) renderModelMenu()
    logger.log('bridge.closed', { code: event.code, reason: event.reason, wasAuthFailure: event.code === 4001 }, event.code === 4001 ? 'warn' : 'info')
    logger.setReady(false)
    setDiaryBusy(false)
    diaryEditorAwaitingSave = false
    diarySuggestPendingIds.clear()
    manualUpdateSupported = false
    setUpdateActionPending(false)
    updateActionFeedback = ''
    if (!els.settingsModal.classList.contains('hidden')) renderSettingsAbout()
    if (!els.diaryModal.classList.contains('hidden')) renderDiaryModal()
    if (els.settingsDebugLog?.open) {
      els.logStats.textContent = 'Companion offline. Start it with npm run dev, then reconnect to export logs.'
      els.logSignals.replaceChildren()
    }
    if (closed.kind === 'auth') {
      authFailed = true
      showBanner(closed.message, closed.actionLabel, openSettings)
      setStatus('error', 'Pairing failed')
      return
    }
    if (manualDisconnect) return
    showBanner(closed.message, closed.actionLabel, () => connect())
    refreshStatus()
    if (closed.reconnect) scheduleReconnect()
  }
}

function scheduleReconnect() {
  if (authFailed || manualDisconnect) return
  clearTimeout(reconnectTimer)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    if (ws === null && !authFailed) connect()
  }, RECONNECT_MS)
}

/**
 * The bridge is gone, so a rendered turn can never finish: close the live step
 * and its 100 ms clock, and retire the /new draft view so a later send cannot
 * stall on "Wait for the running session to finish". Called from socket.onclose.
 */
function abandonLiveTurnAfterDisconnect() {
  if (currentTurn !== null || currentStep !== null) {
    finishTurn({})
    if (lastAgentTurn) {
      const summary = lastAgentTurn.querySelector('.agent-turn-summary')
      if (summary && !summary.textContent.includes('Disconnected')) summary.textContent += ' · Disconnected'
    }
  } else {
    stopLiveClocks()
  }
  if (newChatDraft) {
    setNewChatDraft(false)
    if (hasConversation()) els.activityEmpty?.classList.add('hidden')
  }
}

function sendFrame(frame) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    toast('Not connected to the companion')
    return false
  }
  try {
    ws.send(JSON.stringify(frame))
    return true
  } catch (error) {
    toast(`Send failed: ${errorMessage(error)}`)
    return false
  }
}

/** Bridge-only log transport; never toasts and never throws at callers. */
function sendLogFrame(frame) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false
  try {
    ws.send(JSON.stringify(frame))
    return true
  } catch {
    return false
  }
}

/** Environment and safe settings sent with the debug context. No token value. */
function clientContext() {
  let extensionVersion = '2.0.0-beta'
  try {
    const manifest = chrome.runtime.getManifest()
    extensionVersion = manifest.version_name || manifest.version
  } catch {
    // Development fallback.
  }
  return {
    extensionVersion,
    userAgent: navigator.userAgent,
    language: navigator.language,
    platform: navigator.platform,
    screen: { width: screen.width, height: screen.height, dpr: window.devicePixelRatio },
    settings: {
      bridgeUrl: settings.bridgeUrl,
      captureWidth: settings.captureWidth,
      quality: settings.quality,
      autoCapture: settings.autoCapture,
      paused: settings.paused,
      tokenLength: settings.token.length,
      provider: llmState.provider,
      modelBaseUrl: llmState.baseUrl,
      modelId: llmState.model?.id ?? settings.modelId,
      reasoningEffort: llmState.reasoningEffort ?? settings.reasoningEffort,
      credentialSource: credentialState.source,
    },
  }
}

/* ------------------------------------------------------------------ */
/* live activity feed                                                  */
/* ------------------------------------------------------------------ */

const LIVE_TICK_MS = 100

/** Monotonic clock used for every duration shown in the UI. */
function now() {
  return performance.now()
}

/** Compact duration for completed spans: 812ms / 1.4s / 1m 05s. */
function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`
}

/** Live clock with tenths of a second so running steps visibly tick. */
function formatClock(ms) {
  const value = Math.max(0, Number(ms) || 0)
  if (value < 60_000) return `${(value / 1000).toFixed(1)}s`
  const minutes = Math.floor(value / 60_000)
  const seconds = Math.floor((value % 60_000) / 1000)
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`
}

function activityPreview(text, max = 190) {
  return truncate(String(text ?? '').replace(/\s+/gu, ' ').trim(), max)
}

function setActivityPhase(phase, state = 'online', latest) {
  if (els.activityPhase.textContent !== phase) els.activityPhase.textContent = phase
  const dotClass = `dot ${state}`
  if (els.activityDot.className !== dotClass) els.activityDot.className = dotClass
  if (latest !== undefined) {
    els.activityLatest.textContent = activityPreview(latest)
    els.activityLatest.title = String(latest ?? '')
  }
}

/* Shared motion: quick enough to never feel like waiting, long enough to read as movement. */
const MOTION = Object.freeze({ fast: 120, base: 180, slow: 240, ease: 'cubic-bezier(0.2, 0, 0, 1)' })
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')

/**
 * Bring a just-created row in by growing its height and fading it, so the rows
 * around it glide instead of jumping. Web Animations, not a CSS animation: it
 * runs once at creation and never replays when a collapsed parent reopens or a
 * saved chat is restored.
 */
function enterRow(element, duration = MOTION.base) {
  if (reducedMotion.matches) return
  const { height } = element.getBoundingClientRect()
  element.animate(
    [
      { opacity: 0, height: '0px', minHeight: '0px', marginTop: '0px', marginBottom: '0px', transform: 'translateY(4px)', overflow: 'clip' },
      { height: `${height}px`, overflow: 'clip' },
    ],
    { duration, easing: MOTION.ease },
  )
}

/** Fade and shrink a row, then remove it. `.leaving` keeps it out of later queries and saved chats. */
function removeRow(element) {
  if (!element?.isConnected || element.classList.contains('leaving')) return
  if (reducedMotion.matches) {
    element.remove()
    return
  }
  element.classList.add('leaving')
  element.animate(
    [
      { opacity: 1, height: `${element.offsetHeight}px`, minHeight: '0px', overflow: 'clip' },
      { opacity: 0, height: '0px', minHeight: '0px', marginTop: '0px', marginBottom: '0px', overflow: 'clip' },
    ],
    { duration: MOTION.base, easing: MOTION.ease, fill: 'forwards' },
  ).finished.catch(() => {}).finally(() => element.remove())
}

const labelGhosts = new WeakMap()

/**
 * Change a label so the old words fade out as the new ones fade in. textContent
 * is updated at once; the old words live on a short-lived aria-hidden sibling.
 */
function crossfadeLabel(element, text) {
  const previous = element.textContent
  if (previous === text) return
  element.textContent = text
  if (reducedMotion.matches || !previous || !element.isConnected || element.offsetParent === null) return
  labelGhosts.get(element)?.remove()
  const ghost = element.cloneNode(false)
  ghost.removeAttribute('id')
  ghost.removeAttribute('title')
  ghost.setAttribute('aria-hidden', 'true')
  ghost.classList.add('motion-ghost')
  ghost.textContent = previous
  ghost.style.left = `${element.offsetLeft}px`
  ghost.style.top = `${element.offsetTop}px`
  element.after(ghost)
  labelGhosts.set(element, ghost)
  ghost.animate(
    { opacity: [1, 0], transform: ['none', 'translateY(-3px)'] },
    { duration: MOTION.fast, easing: MOTION.ease, fill: 'forwards' },
  ).finished.catch(() => {}).finally(() => ghost.remove())
  element.animate(
    { opacity: [0, 1], transform: ['translateY(3px)', 'none'] },
    { duration: MOTION.base, easing: MOTION.ease },
  )
}

/** Fade the whole feed out over its replacement when a chat is cleared. */
function fadeOutFeed() {
  if (reducedMotion.matches || !els.activityLog.querySelector('.activity-turn')) return
  const feed = els.activityLog
  const ghost = feed.cloneNode(true)
  ghost.removeAttribute('id')
  ghost.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'))
  ghost.classList.add('feed-ghost')
  ghost.setAttribute('aria-hidden', 'true')
  ghost.inert = true
  ghost.style.left = `${feed.offsetLeft}px`
  ghost.style.top = `${feed.offsetTop}px`
  ghost.style.width = `${feed.offsetWidth}px`
  ghost.style.height = `${feed.offsetHeight}px`
  feed.after(ghost)
  ghost.scrollTop = feed.scrollTop
  ghost.animate({ opacity: [1, 0] }, { duration: MOTION.base, easing: MOTION.ease, fill: 'forwards' })
    .finished.catch(() => {}).finally(() => ghost.remove())
}

let newChatFlash = null
let newChatSpin = null
let newChatConfirmTimer = null

/**
 * Localized yellow ripple and icon pulse on #new-chat so clicking it always
 * registers visually, whether clearing a chat or already on the new-chat page.
 */
function pulseNewChat() {
  const button = els.newChat
  if (!button?.isConnected) return
  if (reducedMotion.matches) {
    clearTimeout(newChatConfirmTimer)
    button.classList.add('new-chat-confirmed')
    newChatConfirmTimer = setTimeout(() => {
      button.classList.remove('new-chat-confirmed')
      newChatConfirmTimer = null
    }, MOTION.slow)
    return
  }
  const ring = document.createElement('span')
  ring.className = 'new-chat-ripple'
  ring.setAttribute('aria-hidden', 'true')
  button.prepend(ring)
  ring.animate(
    [
      { opacity: 0.95, transform: 'scale(0.85)' },
      { opacity: 0.85, transform: 'scale(1.42)', offset: 0.35 },
      { opacity: 0.42, transform: 'scale(1.8)', offset: 0.7 },
      { opacity: 0, transform: 'scale(2)' },
    ],
    { duration: 460, easing: 'cubic-bezier(0.22, 1, 0.36, 1)', fill: 'forwards' },
  ).finished.catch(() => {}).finally(() => ring.remove())

  newChatFlash?.cancel()
  newChatFlash = button.animate(
    [
      { backgroundColor: 'rgba(255, 195, 0, 0.3)', color: '#ffc300' },
      { backgroundColor: 'rgba(255, 195, 0, 0.22)', color: '#ffc300', offset: 0.45 },
      {},
    ],
    { duration: 420, easing: MOTION.ease },
  )

  const icon = button.querySelector('.icon')
  newChatSpin?.cancel()
  newChatSpin = icon?.animate(
    [
      { transform: 'rotate(0deg) scale(0.88)' },
      { transform: 'rotate(90deg) scale(1)' },
    ],
    { duration: MOTION.slow, easing: MOTION.ease },
  ) ?? null
}

const SCROLL_FOLLOW_MS = MOTION.slow + 40
let scrollFollowFrame = null
let scrollFollowUntil = 0
/** The running step's own scroll box, followed too while it is at its bottom. */
let scrollFollowBody = null
/**
 * The turn's final answer. While set, the feed never scrolls past the
 * answer's first line: a short answer still ends at the bottom, a long one
 * stays anchored at its top. Cleared by the next turn or the user's own scroll.
 */
let answerAnchor = null
const ANSWER_TOP_GAP = 12
const CHAT_TOP_FADE_HEIGHT = 64

function answerTopGap() {
  if (!els.app?.classList.contains('chat-open')) return ANSWER_TOP_GAP
  // When #plan-dock sits above #activity-log, the feed starts below the top fade scrim.
  const dockHeight = els.planDock && !els.planDock.hidden ? els.planDock.getBoundingClientRect().height : 0
  return Math.max(ANSWER_TOP_GAP, Math.max(0, CHAT_TOP_FADE_HEIGHT - dockHeight) + 8)
}

function stopScrollFollow() {
  if (scrollFollowFrame !== null) cancelAnimationFrame(scrollFollowFrame)
  scrollFollowFrame = null
  scrollFollowBody = null
  answerAnchor = null
}

/** Where the feed should rest: its bottom, or no lower than the answer's top. */
function feedScrollTarget() {
  const feed = els.activityLog
  const bottom = Math.max(0, feed.scrollHeight - feed.clientHeight)
  if (!answerAnchor?.isConnected) return { top: bottom, anchored: false }
  const answerTop = answerAnchor.getBoundingClientRect().top - feed.getBoundingClientRect().top + feed.scrollTop
  return { top: Math.min(bottom, Math.max(0, answerTop - answerTopGap())), anchored: true }
}

function syncCompactTickerScroll(turn) {
  const steps = turn?.stepsEl
  if (!steps) return
  if (!turn || turn.done || isVerboseActivity()) {
    steps.classList.remove('ticker-scrolling')
    return
  }
  const overflowing = steps.scrollHeight > steps.clientHeight + 2
  steps.classList.toggle('ticker-scrolling', overflowing)
  if (overflowing) {
    steps.scrollTo({ top: steps.scrollHeight, behavior: reducedMotion.matches ? 'instant' : 'smooth' })
  }
}

/** Stay pinned to the bottom for as long as new rows are still growing in. */
function scrollActivity() {
  scrollFollowUntil = performance.now() + SCROLL_FOLLOW_MS
  if (scrollFollowFrame !== null) return
  const follow = () => {
    if (currentTurn && !currentTurn.done) syncCompactTickerScroll(currentTurn)
    const body = currentStep?.bodyEl
    if (body && body !== scrollFollowBody && body.scrollHeight - body.scrollTop - body.clientHeight < 64) {
      scrollFollowBody = body
    }
    const feed = els.activityLog
    const target = feedScrollTarget()
    let settling = false
    if (target.anchored && !reducedMotion.matches) {
      // Glide to the answer rather than jumping; at least 1px a frame so rounding never stalls it.
      const gap = target.top - feed.scrollTop
      if (Math.abs(gap) > 1) {
        feed.scrollTo({ top: feed.scrollTop + Math.sign(gap) * Math.max(1, Math.abs(gap) * 0.2), behavior: 'instant' })
        settling = true
      } else {
        feed.scrollTo({ top: target.top, behavior: 'instant' })
      }
    } else {
      // The feed has CSS scroll-behavior:smooth; per-frame positioning must be instant.
      feed.scrollTo({ top: target.top, behavior: 'instant' })
    }
    if (scrollFollowBody?.isConnected) scrollFollowBody.scrollTop = scrollFollowBody.scrollHeight
    if (settling || performance.now() < scrollFollowUntil) {
      scrollFollowFrame = requestAnimationFrame(follow)
    } else {
      scrollFollowFrame = null
      scrollFollowBody = null
    }
  }
  scrollFollowFrame = requestAnimationFrame(follow)
}

// A wheel gesture wins over a follow still in flight.
els.activityLog.addEventListener('wheel', stopScrollFollow, { passive: true })

function renderPromptRail() {
  const prompts = [...els.activityLog.querySelectorAll('.activity-turn')]
  const chatOpen = prompts.length > 0 && !newChatDraft
  els.app.classList.toggle('chat-open', chatOpen)
  syncUtilitiesAria()
  syncComposerFocusAura()
  els.backHome.classList.toggle('hidden', !chatOpen)
  els.promptRail.classList.toggle('hidden', !chatOpen)
  els.promptRailList.replaceChildren()
  els.promptRailPopup.replaceChildren()
  prompts.forEach((prompt, index) => {
    const title = prompt.querySelector('.turn-prompt')?.textContent || `Message ${index + 1}`
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'prompt-rail-dot'
    button.title = title
    button.setAttribute('aria-label', title)
    const row = document.createElement('button')
    row.type = 'button'
    row.className = 'prompt-rail-row'
    row.textContent = title
    row.title = title
    const jump = () => prompt.scrollIntoView({ behavior: 'smooth', block: 'start' })
    button.addEventListener('click', jump)
    row.addEventListener('click', jump)
    // Hovering either surface widens the dash and highlights the matching row.
    button.addEventListener('mouseenter', () => row.classList.add('hover'))
    button.addEventListener('mouseleave', () => row.classList.remove('hover'))
    row.addEventListener('mouseenter', () => button.classList.add('hover'))
    row.addEventListener('mouseleave', () => button.classList.remove('hover'))
    els.promptRailList.appendChild(button)
    els.promptRailPopup.appendChild(row)
  })
  updatePromptRail()
}

function updatePromptRail() {
  const prompts = [...els.activityLog.querySelectorAll('.activity-turn')]
  const dots = [...els.promptRailList.children]
  const rows = [...els.promptRailPopup.children]
  const feedTop = els.activityLog.getBoundingClientRect().top
  let active = 0
  prompts.forEach((prompt, index) => {
    if (prompt.getBoundingClientRect().top - feedTop < els.activityLog.clientHeight * 0.4) active = index
  })
  dots.forEach((dot, index) => dot.classList.toggle('active', index === active))
  rows.forEach((row, index) => row.classList.toggle('active', index === active))
}

/** True while a turn is being rendered (used by the live footer). */
function turnIsLive() {
  return currentTurn !== null
}

/** Where new activity rows go: inside the live step, else the turn, else the log. */
function activityContainer() {
  return currentStep?.bodyEl ?? currentTurn?.root ?? els.activityLog
}

function trimActivity() {
  const steps = [...els.activityLog.querySelectorAll('.activity-step')]
  for (const step of steps.slice(0, Math.max(0, steps.length - 60))) step.remove()
  const entries = [...els.activityLog.querySelectorAll('.activity-entry')]
  for (const entry of entries.slice(0, Math.max(0, entries.length - 400))) entry.remove()
}

/* ----- live ticker ------------------------------------------------- */

function startLiveClocks() {
  if (liveClockTimer !== null) return
  liveClockTimer = setInterval(refreshLiveClocks, LIVE_TICK_MS)
  refreshLiveClocks()
}

function stopLiveClocks() {
  if (liveClockTimer === null) return
  clearInterval(liveClockTimer)
  liveClockTimer = null
}

/** Tick every visible running clock: step header, tool cards, footer, activity head. */
function refreshLiveClocks() {
  const at = now()
  const stepMs = currentStep?.open ? at - currentStep.startedAt : undefined
  if (currentStep?.open && stepMs !== undefined) updateStepDuration(currentStep, stepMs)
  if (currentTurn && !currentTurn.done) currentTurn.summaryEl.textContent = `Working… · ${formatClock(at - currentTurn.startedAt)}`
  updateActivityTimer(stepMs)
  updateFooterLive(stepMs)
}

function updateStepDuration(step, ms) {
  step.liveMs = ms
  step.durationEl.textContent = formatClock(ms)
  step.durationEl.classList.add('live')
}

function updateActivityTimer(stepMs) {
  if (!els.activityTimer) return
  const show = currentStep?.open === true && Number.isFinite(stepMs)
  els.activityTimer.classList.toggle('hidden', !show)
  if (!show) {
    els.activityTimer.textContent = ''
    return
  }
  els.activityTimer.textContent = `step ${currentStep.index} · ${formatClock(stepMs)}`
}

/* ----- footer timing ------------------------------------------------- */

/**
 * Render the footer timing strip. During a turn the running step is shown
 * live; when the turn ends every step keeps its own duration plus the total.
 * @param {{steps?: number[], liveMs?: number, totalMs?: number}} [options]
 */
function renderTiming({ steps = [], liveMs, totalMs } = {}) {
  footerLiveEl = null
  if (steps.length === 0 && !Number.isFinite(liveMs) && !Number.isFinite(totalMs)) {
    els.timing.replaceChildren()
    els.timing.removeAttribute('title')
    return
  }
  els.timing.replaceChildren()
  const clock = document.createElement('span')
  clock.className = 'timing-clock'
  clock.textContent = '⏱'
  els.timing.appendChild(clock)
  steps.forEach((ms, index) => {
    const chip = document.createElement('span')
    chip.className = 'timing-step'
    chip.textContent = `s${index + 1} ${formatDuration(ms)}`
    chip.title = `Step ${index + 1}: ${formatDuration(ms)}`
    els.timing.appendChild(chip)
  })
  if (Number.isFinite(liveMs)) {
    const live = document.createElement('span')
    live.className = 'timing-live'
    live.textContent = `s${steps.length + 1} ${formatClock(liveMs)}`
    els.timing.appendChild(live)
    footerLiveEl = live
  }
  if (Number.isFinite(totalMs)) {
    const total = document.createElement('span')
    total.className = 'timing-total'
    total.textContent = `total ${formatDuration(totalMs)}`
    els.timing.appendChild(total)
  }
  if (Number.isFinite(totalMs) && steps.length > 0) {
    els.timing.title = [
      ...steps.map((ms, index) => `step ${index + 1} ${formatDuration(ms)}`),
      `total ${formatDuration(totalMs)}`,
    ].join(' · ')
  }
}

function updateFooterLive(stepMs) {
  if (!turnIsLive()) return
  if (currentStep?.open && Number.isFinite(stepMs)) {
    if (footerLiveEl !== null && footerLiveEl.isConnected) {
      footerLiveEl.textContent = `s${lastStepDurations.length + 1} ${formatClock(stepMs)}`
      return
    }
    renderTiming({ steps: lastStepDurations, liveMs: stepMs })
    return
  }
  renderTiming({ steps: lastStepDurations })
}

/* ----- turns and steps ----------------------------------------------- */

/**
 * Start rendering a new turn: divider in the timeline, fresh step list and
 * live clocks. Called when the user sends a message.
 * @param {string} text
 */
function startTurn(text, attachments = [], options = {}) {
  closeStep()
  turnNumber += 1
  activityTurnStart = now()
  lastStepDurations = []
  footerLiveEl = null
  stopAllWaitCountdowns()
  toolRows.clear()
  streamToolEntries.clear()
  browserRows.clear()
  if (options.preserveWatch !== true) {
    watchHistory = []
    watchCardPinned = false
    watchStatusState = null
    renderWatchBar()
  }
  if (!newChatDraft) els.activityEmpty?.classList.add('hidden')

  const divider = document.createElement('div')
  divider.className = 'activity-turn'
  const bubble = document.createElement('div')
  bubble.className = 'user-bubble'
  const label = document.createElement('span')
  label.className = 'turn-label hidden'
  label.textContent = `Turn ${turnNumber}`
  const prompt = document.createElement('span')
  prompt.className = 'turn-prompt'
  prompt.textContent = text || 'Attached images'
  prompt.title = String(text ?? '')
  if (options.marathon === true) {
    divider.dataset.marathon = 'true'
    const marathonBadge = document.createElement('span')
    marathonBadge.className = 'user-origin marathon-turn-badge'
    marathonBadge.textContent = 'Marathon'
    bubble.append(marathonBadge)
  }
  if (typeof options.originLabel === 'string') {
    divider.dataset.origin = options.origin ?? 'remote'
    const origin = document.createElement('span')
    origin.className = 'user-origin'
    origin.textContent = options.originLabel
    bubble.append(origin)
  }
  bubble.append(prompt)
  if (attachments.length > 0) {
    const images = document.createElement('span')
    images.className = 'user-images'
    images.textContent = attachments.map(image => image.name).join(' · ')
    bubble.appendChild(images)
  }
  const duration = document.createElement('span')
  duration.className = 'turn-duration hidden'
  divider.append(label, bubble, duration)
  els.activityLog.appendChild(divider)
  enterRow(divider)
  renderPromptRail()

  const agentTurn = document.createElement('section')
  agentTurn.className = 'agent-turn running'
  const turnHead = document.createElement('div')
  turnHead.className = 'agent-turn-head'
  const summary = document.createElement('button')
  summary.type = 'button'
  summary.className = 'agent-turn-summary'
  summary.setAttribute('aria-expanded', 'true')
  summary.textContent = 'Working…'
  summary.addEventListener('click', () => {
    const collapsed = agentTurn.classList.toggle('collapsed')
    summary.setAttribute('aria-expanded', String(!collapsed))
  })
  const diaryPill = document.createElement('span')
  diaryPill.className = 'turn-diary-pill hidden'
  diaryPill.setAttribute('role', 'status')
  turnHead.append(summary, diaryPill)
  const steps = document.createElement('div')
  steps.className = 'agent-turn-steps'
  const initialPlanItems = Array.isArray(options.initialPlan?.items)
    ? options.initialPlan.items
    : (options.marathon === true && marathonState.plan && Array.isArray(marathonState.plan.items) ? marathonState.plan.items : null)
  const planModel = (options.marathon === true || initialPlanItems !== null) ? createPlanPanelModel() : null
  const planRoot = planModel ? document.createElement('div') : null
  if (planRoot) {
    // M2: a carried plan (or mid-turn reconnect plan) renders at the start of
    // the turn; live plan activities then update it as usual.
    if (planModel && initialPlanItems !== null) {
      planModel.update(initialPlanItems)
    }
    els.planDock.replaceChildren(planRoot)
    els.planDock.hidden = true
  }
  agentTurn.append(turnHead, steps)
  els.activityLog.appendChild(agentTurn)
  enterRow(agentTurn)
  lastAgentTurn = agentTurn
  currentTurn = {
    number: turnNumber,
    startedAt: activityTurnStart,
    root: agentTurn,
    stepsEl: steps,
    summaryEl: summary,
    diaryPillEl: diaryPill,
    diaryApplied: [],
    divider,
    durationEl: duration,
    planModel,
    planRoot,
    stepCount: 0,
    totalMs: null,
    done: false,
  }
  if (currentTurn.planRoot) renderTurnPlan(currentTurn)
  renderTiming({})
  trimActivity()
  startLiveClocks()
  scrollActivity()
}

function renderTurnPlan(turn) {
  if (!turn?.planModel || !turn.planRoot) return
  const state = turn.planModel.getState()
  const heightBefore = els.planDock.hidden ? 0 : els.planDock.offsetHeight
  const statusesBefore = new Map([...turn.planRoot.querySelectorAll('.plan-panel-item')].map((row, index) => [index, row.dataset.status]))
  renderPlanPanel(turn.planRoot, state, {
    onToggle() {
      turn.planModel.toggle()
      renderTurnPlan(turn)
    },
  })
  els.planDock.hidden = !state.visible
  if (reducedMotion.matches || !state.visible) return
  const heightAfter = els.planDock.offsetHeight
  if (heightBefore !== heightAfter) {
    els.planDock.animate(
      { height: [`${heightBefore}px`, `${heightAfter}px`], overflow: ['clip', 'clip'] },
      { duration: MOTION.base, easing: MOTION.ease },
    )
  }
  turn.planRoot.querySelectorAll('.plan-panel-item').forEach((row, index) => {
    const before = statusesBefore.get(index)
    if (before !== undefined && before !== row.dataset.status) {
      row.animate({ opacity: [0.35, 1] }, { duration: MOTION.slow, easing: MOTION.ease })
    }
  })
}

function createStepIcon() {
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  icon.setAttribute('class', 'step-icon')
  icon.setAttribute('aria-hidden', 'true')
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use')
  use.setAttribute('href', '#icon-step-think')
  icon.appendChild(use)
  return icon
}

/** Show what the step is doing now. `settled` means the action is over and this is only its outcome. */
function setStepTitle(step, text, { settled = false } = {}) {
  crossfadeLabel(step.titleEl, text)
  step.block.classList.toggle('settled', settled)
  if (currentTurn && !currentTurn.done) syncCompactTickerScroll(currentTurn)
}

function setStepKind(step, kind) {
  step.block.dataset.kind = kind
  step.block.querySelector('.step-icon use').setAttribute('href', `#icon-step-${kind}`)
}

/**
 * Open a new step group. The step header carries the step's own live and
 * final duration, so every model step is measurable at a glance.
 * @param {Record<string, any>} frame
 */
function beginStep(frame) {
  const at = now()
  closeStep(at)
  footerLiveEl = null
  const index = Number.isFinite(frame?.step) ? frame.step : (currentTurn?.stepCount ?? 0) + 1

  const block = document.createElement('div')
  block.className = 'activity-step running entering'
  block.dataset.kind = 'think'
  const head = document.createElement('button')
  head.type = 'button'
  head.className = 'step-head'
  head.setAttribute('aria-expanded', 'true')
  const caret = document.createElement('span')
  caret.className = 'step-caret'
  caret.textContent = '▾'
  const title = document.createElement('span')
  title.className = 'step-title'
  title.textContent = 'Thinking…'
  const meta = document.createElement('span')
  meta.className = 'step-meta'
  const duration = document.createElement('span')
  duration.className = 'step-duration live'
  duration.textContent = '0.0s'
  head.append(createStepIcon(), caret, title, meta, duration)
  const body = document.createElement('div')
  body.className = 'step-body'
  const waiting = document.createElement('div')
  waiting.className = 'thinking-wait'
  waiting.setAttribute('role', 'status')
  waiting.textContent = 'gathering thoughts'
  body.appendChild(waiting)
  block.append(head, body)

  const step = {
    index,
    block,
    head,
    titleEl: title,
    metaEl: meta,
    durationEl: duration,
    bodyEl: body,
    startedAt: at,
    modelStartedAt: at,
    modelMs: undefined,
    liveMs: 0,
    open: true,
    collapsed: false,
    finish: undefined,
  }
  head.addEventListener('click', () => {
    if (!isVerboseActivity() && block.closest('.agent-turn.running')) return
    step.collapsed = !step.collapsed
    block.classList.toggle('collapsed', step.collapsed)
    head.setAttribute('aria-expanded', String(!step.collapsed))
    if (!step.collapsed) scrollActivity()
  })

  ;(currentTurn?.stepsEl ?? activityContainer()).appendChild(block)
  if (!isVerboseActivity() && currentTurn?.stepsEl) {
    if (!reducedMotion.matches) {
      block.animate(
        { opacity: [0, 1], transform: ['translateY(10px)', 'translateY(0)'] },
        { duration: MOTION.slow, easing: MOTION.ease },
      )
    }
  } else {
    enterRow(block)
  }
  currentStep = step
  if (currentTurn) currentTurn.stepCount = Math.max(currentTurn.stepCount ?? 0, index)
  refreshLiveClocks()
  syncCompactTickerScroll(currentTurn)
  scrollActivity()
}

/** Mark the model portion of the live step as finished (tool execution follows). */
function endModelStep(outcome) {
  if (currentStep === null) return
  currentStep.modelMs = Math.max(0, now() - currentStep.modelStartedAt)
  currentStep.metaEl.textContent = `model ${formatDuration(currentStep.modelMs)}`
  if (outcome?.kind === 'abandoned') currentStep.block.classList.add('abandoned')
}

/**
 * Close the live step: freeze its total duration (model + tool round trip)
 * and add it to the footer breakdown.
 * @param {number} [at]
 */
function closeStep(at = now()) {
  const step = currentStep
  if (step === null) return null
  currentStep = null
  step.open = false
  // Finished steps collapse to their header (title + own duration); the user can
  // expand any step again by clicking it.
  step.collapsed = true
  step.block.classList.add('collapsed')
  step.block.classList.remove('entering')
  step.head.setAttribute('aria-expanded', 'false')
  step.totalMs = Math.max(0, at - step.startedAt)
  step.block.classList.remove('running')
  if (!step.block.classList.contains('abandoned')) {
    if (step.titleEl.textContent === 'Responding…') step.titleEl.textContent = 'Responded'
    else if (step.titleEl.textContent === 'Thinking…') step.titleEl.textContent = 'Thought'
  }
  step.durationEl.classList.remove('live')
  step.durationEl.textContent = formatDuration(step.totalMs)
  step.durationEl.title = [
    `Step ${step.index}: ${formatDuration(step.totalMs)}`,
    Number.isFinite(step.modelMs) ? `Thinking: ${formatDuration(step.modelMs)}` : '',
  ].filter(Boolean).join(' · ')
  lastStepDurations.push(step.totalMs)
  renderTiming({ steps: lastStepDurations })
  footerLiveEl = null
  scrollActivity()
  return step
}

/**
 * Finish the turn: close the open step, stamp the turn divider with the total,
 * and render the final per-step + total footer.
 * @param {{totalMs?: number}} [options]
 */
function finishTurn({ totalMs, usage, failedCalls } = {}) {
  stopAllWaitCountdowns()
  const at = now()
  closeStep(at)
  const total = Number.isFinite(totalMs) ? totalMs : (currentTurn ? at - currentTurn.startedAt : undefined)
  if (currentTurn) {
    currentTurn.done = true
    currentTurn.totalMs = total
    currentTurn.divider.classList.add('done')
    currentTurn.durationEl.textContent = formatDuration(total)
    currentTurn.durationEl.title = `turn ${currentTurn.number} total`
    currentTurn.root.classList.remove('running')
    currentTurn.root.classList.add('collapsed')
    currentTurn.diaryPillEl?.classList.add('hidden')
    currentTurn.stepsEl?.classList.remove('ticker-scrolling')
    currentTurn.summaryEl.setAttribute('aria-expanded', 'false')
    const actions = currentTurn.root.querySelectorAll('.activity-entry.tool, .activity-entry.browser').length
    const observedFailures = currentTurn.root.querySelectorAll('.activity-entry.fail').length
    const failures = Number.isFinite(failedCalls) ? Math.max(0, Math.round(failedCalls)) : observedFailures
    const summary = actions > 0 ? `${actions} action${actions === 1 ? '' : 's'}` : `${currentTurn.stepCount} step${currentTurn.stepCount === 1 ? '' : 's'}`
    const tokens = turnTokenText(usage)
    currentTurn.summaryEl.textContent = `${summary}${failures ? ` · ${failures} failed` : ''}${tokens ? ` · ${tokens}` : ''} · ${formatDuration(total)}`
    currentTurn.summaryEl.setAttribute('aria-label', `${summary}${tokens ? `, ${tokens}` : ''}, ${formatDuration(total)}. Toggle activity details`)
  }
  renderTiming({ steps: lastStepDurations, totalMs: total })
  updateActivityTimer(undefined)
  stopLiveClocks()
  currentTurn = null
  scrollActivity()
}

/**
 * Append one activity row to the current step (or turn/log when no step is
 * open). Returns a handle that lets callers finish the row with a duration.
 * @param {string} kind
 * @param {string} label
 * @param {string} text
 * @param {{durationMs?: number, running?: boolean, latest?: string}} [options]
 */
function pushActivity(kind, label, text, options = {}) {
  if ((kind === 'error' || currentTurn !== null) && !newChatDraft) els.activityEmpty?.classList.add('hidden')
  removeRow(activityContainer().querySelector(':scope > .thinking-wait:not(.leaving)'))
  const entry = document.createElement('div')
  entry.className = `activity-entry ${kind}${options.running ? ' running' : ''}`
  const kindEl = document.createElement('span')
  kindEl.className = 'act-kind'
  kindEl.textContent = label
  const textEl = document.createElement('span')
  textEl.className = 'activity-text'
  textEl.textContent = String(text ?? '')
  entry.append(kindEl, textEl)
  const created = { entry, kindEl, textEl, kind, durationEl: null }
  if (kind === 'error') {
    const help = errorHelp(text)
    if (help) appendErrorHelp(entry, help)
  }
  if (Number.isFinite(options.durationMs)) setEntryDuration(created, options.durationMs)
  activityContainer().appendChild(entry)
  if (options.glide === true && !reducedMotion.matches) {
    entry.animate({ opacity: [0, 1] }, { duration: MOTION.slow, easing: MOTION.ease })
    glideStreamRow(entry, 0)
  } else {
    enterRow(entry)
  }
  trimActivity()
  const latest = options.latest ?? `${label}: ${text}`
  els.activityLatest.textContent = activityPreview(latest)
  els.activityLatest.title = String(latest ?? '')
  scrollActivity()
  return created
}

/** Plain-language recovery actions under an error row; they only open existing UI. */
function appendErrorHelp(entry, help) {
  const box = document.createElement('div')
  box.className = 'act-help'
  const title = document.createElement('div')
  title.className = 'act-help-title'
  title.textContent = help.title
  const detail = document.createElement('div')
  detail.className = 'act-help-detail'
  detail.textContent = help.detail
  box.append(title, detail)
  for (const action of help.actions) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'act-help-action'
    button.textContent = action.label
    button.addEventListener('click', () => {
      if (action.id === 'settings') openSettings()
      else if (action.id === 'model') openModelMenu()
    })
    box.append(button)
  }
  entry.append(box)
}

/** @param {{entry: HTMLElement, durationEl: HTMLElement | null}} created @param {number} ms */
function setEntryDuration(created, ms) {
  if (!Number.isFinite(ms)) return
  if (created.durationEl === null) {
    created.durationEl = document.createElement('span')
    created.durationEl.className = 'act-time'
    created.entry.appendChild(created.durationEl)
  }
  created.durationEl.textContent = formatDuration(ms)
}

/**
 * Complete a running activity row with its measured duration.
 * @param {any} created
 * @param {{text?: string, ok?: boolean, durationMs?: number}} [result]
 */
function finishActivityEntry(created, result = {}) {
  if (!created) return
  created.entry.classList.remove('running')
  if (result.ok === true) created.entry.classList.add('ok')
  if (result.ok === false) created.entry.classList.add('fail')
  if (typeof result.text === 'string' && result.text !== created.textEl.textContent) {
    created.textEl.textContent = result.text
    if (!reducedMotion.matches) created.textEl.animate({ opacity: [0.3, 1] }, { duration: MOTION.base, easing: MOTION.ease })
  }
  if (Number.isFinite(result.durationMs)) setEntryDuration(created, result.durationMs)
}

/** Reuse the in-progress streamed tool-call row for the committed tool call. */
function takeStreamedToolEntry(id) {
  /** @type {any} */
  let entry = null
  if (typeof id === 'string' && streamToolEntries.has(id)) {
    entry = streamToolEntries.get(id)
    streamToolEntries.delete(id)
    if (lastStreamEntry === entry) lastStreamEntry = null
  } else if (lastStreamEntry !== null && lastStreamEntry.kind === 'tool') {
    if (typeof id === 'string' && lastStreamEntry.id !== id) return null
    entry = lastStreamEntry
    lastStreamEntry = null
  }
  if (entry !== null) entry.entry.classList.remove('streaming')
  return entry
}

function appendStreamActivity(kind, text) {
  if (typeof text !== 'string' || text.length === 0) return
  if (kind === 'reasoning') {
    sawReasoningStream = true
    const prevLen = lastReasoningStreamText.length
    lastReasoningStreamText = truncate(lastReasoningStreamText + text, 40_000)
    const ts = performance.now()
    let polished
    if (lastReasoningStreamText.length <= 4_000 || prevLen === 0 || ts - lastReasoningPolishAt >= 250) {
      polished = reasoningActivityText(lastReasoningStreamText)
      lastReasoningPolishAt = ts
      lastReasoningIncremental = false
    } else {
      polished = truncate(lastReasoningPolishedText + reasoningActivityText(text), 40_000)
      lastReasoningIncremental = true
    }
    lastReasoningPolishedText = polished
    if (lastStreamEntry !== null && lastStreamEntry.kind === 'reasoning') {
      if (polished !== lastReasoningDomText) {
        if (polished.startsWith(lastReasoningDomText) && polished.length < 40_000) {
          appendStreamText(lastStreamEntry, polished.slice(lastReasoningDomText.length), polished)
        } else {
          const entry = lastStreamEntry.entry
          const shownHeight = !reducedMotion.matches && !streamGlides.has(entry)
            ? entry.getBoundingClientRect().height
            : 0
          lastStreamEntry.textEl.textContent = polished
          glideStreamRow(entry, shownHeight)
        }
        lastReasoningDomText = polished
      }
      lastStreamEntry.entry.classList.add('streaming')
    } else {
      retireActiveStreamRow()
      const created = pushActivity('reasoning', 'thinking', polished, { glide: true })
      created.kind = 'reasoning'
      created.entry.classList.add('streaming')
      lastStreamEntry = created
      lastReasoningDomText = polished
      if (currentStep) setStepTitle(currentStep, 'Thinking…')
    }
    els.activityLatest.textContent = activityPreview(`thinking: ${polished.slice(0, 400)}`)
    scrollActivity()
    return
  }
  if (lastStreamEntry !== null && lastStreamEntry.kind === kind) {
    appendStreamText(lastStreamEntry, text)
    lastStreamEntry.entry.classList.add('streaming')
  } else {
    retireActiveStreamRow()
    const label = 'reply'
    const created = pushActivity(kind, label, text, { glide: true })
    created.kind = kind
    created.entry.classList.add('streaming')
    lastStreamEntry = created
    if (currentStep) setStepTitle(currentStep, 'Responding…')
  }
  els.activityLatest.textContent = activityPreview(`assistant: ${text.slice(0, 400)}`)
  scrollActivity()
}

/**
 * Add streamed words to a row without re-laying out what is already there.
 * The new words fade in, and the row glides open to show them (`glideStreamRow`).
 */
function appendStreamText(created, text, totalText = lastTextStreamText) {
  const { entry, textEl } = created
  const shownHeight = !reducedMotion.matches && !streamGlides.has(entry)
    ? entry.getBoundingClientRect().height
    : 0
  if (totalText.length >= 40_000) {
    textEl.textContent = totalText
  } else {
    if (textEl.childElementCount >= 120) {
      textEl.textContent = textEl.textContent
    }
    const chunk = document.createElement('span')
    chunk.className = 'stream-chunk'
    chunk.textContent = text
    textEl.appendChild(chunk)
  }
  glideStreamRow(entry, shownHeight)
}

/*
 * Streamed text arrives in bursts. Rather than showing each burst at once, a
 * row's visible height glides toward its real height: the speed follows how
 * far behind it is (a ~0.2 s catch-up), with limited acceleration so it never
 * lurches, and the feed and the step's own scroll box ride along with it,
 * trailing the stream only slightly.
 */
const GLIDE = Object.freeze({ catchUpSeconds: 0.2, minSpeed: 40, acceleration: 2600, pinSlack: 32 })
const streamGlides = new Map()
let streamGlideFrame = null
let streamGlideLast = 0

function glideStreamRow(entry, shownHeight) {
  if (reducedMotion.matches) return
  if (!streamGlides.has(entry)) {
    streamGlides.set(entry, { height: shownHeight, velocity: 0 })
    entry.classList.add('gliding')
    entry.style.height = `${shownHeight}px`
    entry.style.overflow = 'clip'
  }
  if (streamGlideFrame === null) {
    streamGlideLast = performance.now()
    streamGlideFrame = requestAnimationFrame(stepStreamGlides)
  }
}

function endStreamGlide(entry) {
  streamGlides.delete(entry)
  entry.classList.remove('gliding')
  entry.style.removeProperty('height')
  entry.style.removeProperty('overflow')
}

function stepStreamGlides(time) {
  const dt = Math.min(0.05, Math.max(0, (time - streamGlideLast) / 1000))
  streamGlideLast = time
  const feed = els.activityLog
  const feedPinned = feed.scrollHeight - feed.scrollTop - feed.clientHeight < GLIDE.pinSlack
  for (const [entry, glide] of streamGlides) {
    if (!entry.isConnected) {
      streamGlides.delete(entry)
      continue
    }
    const body = entry.closest('.step-body')
    const bodyPinned = body !== null && body.scrollHeight - body.scrollTop - body.clientHeight < GLIDE.pinSlack
    const target = entry.scrollHeight
    const gap = target - glide.height
    if (gap <= 0.5) {
      endStreamGlide(entry)
      if (bodyPinned) body.scrollTop = body.scrollHeight
      continue
    }
    const desired = Math.max(GLIDE.minSpeed, gap / GLIDE.catchUpSeconds)
    const change = GLIDE.acceleration * dt
    glide.velocity += Math.max(-change, Math.min(change, desired - glide.velocity))
    glide.height = Math.min(target, glide.height + Math.max(0, glide.velocity) * dt)
    entry.style.height = `${glide.height}px`
    if (bodyPinned) body.scrollTop = body.scrollHeight
  }
  if (feedPinned) {
    if (answerAnchor?.isConnected) scrollActivity()
    else feed.scrollTo({ top: feed.scrollHeight, behavior: 'instant' })
  }
  streamGlideFrame = streamGlides.size > 0 ? requestAnimationFrame(stepStreamGlides) : null
}

function retireActiveStreamRow() {
  if (lastStreamEntry?.kind === 'reasoning') {
    if (lastReasoningIncremental) {
      const full = reasoningActivityText(lastReasoningStreamText)
      if (full !== lastReasoningDomText) {
        lastStreamEntry.textEl.textContent = full
      }
      lastReasoningPolishedText = full
      lastReasoningIncremental = false
    }
    lastReasoningDomText = ''
  }
  if (lastStreamEntry?.kind === 'text') {
    lastTextStreamText = ''
  }
  for (const entry of els.activityLog.querySelectorAll('.activity-entry.streaming')) {
    entry.classList.remove('streaming')
    // Plain text again, so saved chats carry no per-chunk markup.
    const textEl = entry.querySelector('.activity-text')
    if (textEl?.querySelector('.stream-chunk')) textEl.textContent = textEl.textContent
  }
  lastStreamEntry = null
  // The reply stream ended; a later stream starts with a clean guard.
  textStreamSuppressed = false
}

function finalizeStreamActivity() {
  streamBatcher.flush()
  retireActiveStreamRow()
  lastTextStreamText = ''
}

function clearActivity() {
  streamBatcher.discard()
  fadeOutFeed()
  for (const child of [...els.activityLog.children]) {
    if (child !== els.activityEmpty) child.remove()
  }
  els.planDock.replaceChildren()
  els.planDock.hidden = true
  els.activityEmpty?.classList.remove('hidden')
  answerAnchor = null
  lastStreamEntry = null
  lastReasoningStreamText = ''
  lastReasoningPolishedText = ''
  lastReasoningDomText = ''
  lastReasoningPolishAt = 0
  lastReasoningIncremental = false
  lastTextStreamText = ''
  sawReasoningStream = false
  sawTextStream = false
  liveClockTimer !== null && stopLiveClocks()
  currentTurn = null
  lastAgentTurn = null
  planTerminalPhase = null
  currentStep = null
  lastStepDurations = []
  footerLiveEl = null
  stopAllWaitCountdowns()
  toolRows.clear()
  streamToolEntries.clear()
  browserRows.clear()
  els.activityTimer?.classList.add('hidden')
  els.activityLatest.textContent = 'Waiting for a turn'
  els.activityLatest.title = ''
  latestContextTokens = 0
  resetComposerTps()
  renderComposerModel()
  renderPromptRail()
}

/** Compact per-turn token count for the turn divider; '' when absent. */
function turnTokenText(usage) {
  if (!usage || typeof usage !== 'object') return ''
  let value = Number(usage.totalTokens)
  if (!Number.isFinite(value) || value <= 0) {
    const input = Number(usage.inputTokens)
    const output = Number(usage.outputTokens)
    value = (Number.isFinite(input) ? input : 0) + (Number.isFinite(output) ? output : 0)
  }
  return Number.isFinite(value) && value > 0 ? `${Math.round(value).toLocaleString('en-US')} tok` : ''
}

function formatTokenUsage(usage) {
  if (!usage || typeof usage !== 'object') return ''
  const parts = []
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
    if (Number.isFinite(usage[key]) && usage[key] !== 0) {
      parts.push(`${key.replace(/Tokens$/u, '').toLowerCase()} ${usage[key]}`)
    }
  }
  return parts.join(' · ')
}

function handleActivity(frame) {
  switch (frame.kind) {
    case 'plan': {
      const turn = currentTurn
      if (!turn) return
      let update
      if (turn.planModel && turn.planRoot) {
        update = turn.planModel.update(frame.items)
      } else {
        const model = createPlanPanelModel()
        update = model.update(frame.items)
        if (!update.accepted || !update.state.visible) return
        turn.planModel = model
        turn.planRoot = document.createElement('div')
        els.planDock.replaceChildren(turn.planRoot)
        els.planDock.hidden = true
      }
      if (!update?.accepted) return
      renderTurnPlan(turn)
      const state = update.state
      const latest = frame.awaitingUser === true
        ? 'Plan is waiting for your input'
        : state.current ? `Plan: ${state.current.content}` : `Plan: ${state.done}/${state.total} done`
      setActivityPhase(frame.awaitingUser === true ? 'Waiting for you…' : `Plan ${state.done}/${state.total}`, 'busy', latest)
      return
    }
    case 'policy':
      return
    case 'diary-applied':
      pushDiaryAppliedRow(frame)
      return
    case 'model-start':
      finalizeStreamActivity()
      noteTpsModelStart()
      sawReasoningStream = false
      lastReasoningStreamText = ''
      lastReasoningPolishedText = ''
      lastReasoningDomText = ''
      lastReasoningPolishAt = 0
      lastReasoningIncremental = false
      lastTextStreamText = ''
      sawTextStream = false
      setActivityPhase('Thinking…', 'busy')
      beginStep(frame)
      return
    case 'reasoning':
      sawReasoningStream = true
      noteTpsChunk(frame.text)
      setActivityPhase('Thinking…', 'busy')
      streamBatcher.push('reasoning', frame.text)
      return
    case 'text': {
      noteTpsChunk(frame.text)
      // A dead step can stream its tool call as literal DSML markup. Match on
      // the accumulated reply so split tags are caught too, and never let the
      // markup render: drop the row at once (no fade-out that shows it) and
      // discard the rest of this stream. The ending still arrives as a
      // BLOCKED answer or a chat.error, never as the markup itself.
      const action = textStreamDeltaAction(lastTextStreamText, frame.text, textStreamSuppressed)
      if (action === 'drop') return
      if (action === 'suppress') {
        textStreamSuppressed = true
        streamBatcher.discard()
        lastTextStreamText = ''
        if (lastStreamEntry !== null && lastStreamEntry.kind === 'text') {
          endStreamGlide(lastStreamEntry.entry)
          lastStreamEntry.entry.remove()
          lastStreamEntry = null
        }
        // A fully suppressed step would otherwise keep its "gathering thoughts"
        // placeholder, which the first rendered row normally retires.
        removeRow(activityContainer().querySelector(':scope > .thinking-wait:not(.leaving)'))
        return
      }
      lastTextStreamText = truncate(lastTextStreamText + frame.text, 40_000)
      sawTextStream = true
      setActivityPhase('Responding…', 'busy')
      streamBatcher.push('text', frame.text)
      return
    }
    case 'tool-call-delta': {
      noteTpsChunk(frame.argumentsDelta)
      const sameTool = lastStreamEntry !== null && lastStreamEntry.kind === 'tool' && lastStreamEntry.id === frame.id
      if (sameTool && (!frame.name || lastStreamEntry.toolName === frame.name)) return
      const label = toolLabel(frame.name)
      const running = toolRunningText(frame.name)
      setActivityPhase(running, 'busy')
      if (currentStep) {
        setStepTitle(currentStep, running)
        setStepKind(currentStep, toolKind(frame.name))
      }
      if (!sameTool) {
        finalizeStreamActivity()
        const created = pushActivity('tool', label, running)
        created.kind = 'tool'
        created.id = frame.id
        created.toolName = frame.name
        lastStreamEntry = created
        if (typeof frame.id === 'string') streamToolEntries.set(frame.id, created)
        scrollActivity()
      } else {
        lastStreamEntry.toolName = frame.name
        lastStreamEntry.kindEl.textContent = label
        lastStreamEntry.textEl.textContent = running
      }
      return
    }
    case 'usage': {
      const tokens = Number(frame.usage?.totalTokens ?? frame.usage?.inputTokens ?? 0)
      latestContextTokens = Number.isFinite(tokens) ? Math.max(0, tokens) : 0
      noteTpsUsage(frame.usage)
      renderComposerModel()
      return
    }
    case 'finish': {
      const reason = frame.reason && typeof frame.reason === 'object'
        ? (frame.reason.kind ?? JSON.stringify(frame.reason))
        : (frame.reason ?? 'finished')
      if (currentStep) currentStep.finish = String(reason)
      finalizeStreamActivity()
      return
    }
    case 'model-end':
      finalizeStreamActivity()
      noteTpsModelEnd()
      endModelStep(frame.outcome)
      return
    case 'reasoning-committed':
      if (sawReasoningStream) return
      finalizeStreamActivity()
      setActivityPhase('Thinking…', 'busy')
      pushActivity('reasoning', 'thinking', reasoningActivityText(frame.text))
      return
    default:
      return
  }
}

/* ------------------------------------------------------------------ */
/* frame handling                                                      */
/* ------------------------------------------------------------------ */

/** @param {Record<string, any>} frame */
function handleFrame(frame) {
  switch (frame.type) {
    case 'hello.ok':
      connected = true
      authFailed = false
      hideBanner()
      logger.setReady(true)
      logger.log('bridge.connected', { version: frame.version }, 'info')
      logger.setContext(clientContext())
      if (pendingLlmConfig) {
        const update = pendingLlmConfig
        pendingLlmConfig = null
        sendLlmConfigure(update)
      } else {
        refreshStatus()
      }
      if (!els.settingsModal.classList.contains('hidden')) {
        renderSettingsAbout()
      }
      if (!els.diaryModal.classList.contains('hidden')) renderDiaryModal()
      return
    case 'chat.hello':
      companionHelloReceived = true
      diarySupported = frame.diary !== null && typeof frame.diary === 'object'
      manualUpdateSupported = frame.manualUpdate === true
      dshState = frame.dsh?.state ?? 'unknown'
      if (typeof frame.companion === 'string') companionVersion = frame.companion
      if (frame.llm && typeof frame.llm === 'object') {
        llmState = { ...llmState, ...frame.llm }
        noteRecentModel()
      }
      if (frame.credentials && typeof frame.credentials === 'object') credentialState = { ...credentialState, ...frame.credentials }
      renderProviders()
      renderComposerModel()
      if (frame.settings && typeof frame.settings === 'object') {
        companionSettings = {
          confirmIrreversible: frame.settings.confirmIrreversible === true,
          watchAutoSteer: frame.settings.watchAutoSteer !== false,
          diaryAutoSuggest: frame.settings.diaryAutoSuggest !== false,
        }
        sentCompanionSettings = {}
        if (!els.settingsModal.classList.contains('hidden')) {
          els.settingConfirmIrreversible.checked = companionSettings.confirmIrreversible
          if (els.settingWatchAutoSteer) els.settingWatchAutoSteer.checked = companionSettings.watchAutoSteer
          if (els.settingDiaryAutoSuggest) els.settingDiaryAutoSuggest.checked = companionSettings.diaryAutoSuggest
        }
      }
      // The hello carries the authoritative switch state and open watch alert (reconnect resync).
      applyMarathonState(frame.marathon)
      watchHistory = []
      watchCardPinned = false
      const helloWatchOpen = watchNoticeFromOpen(frame.watch?.open)
      if (helloWatchOpen) recordWatchHistory(helloWatchOpen)
      watchStatusState = normalizeWatchStatus(frame.watchStatus)
      syncWatchAlert(helloWatchOpen)
      applyUpdateStatus(frame.update)
      applyLifetimeUsage(frame.lifetimeUsage)
      applyDiarySnapshot(frame.diary)
      applyDiarySuggestions(frame.diarySuggestions)
      applySessionRules(frame.sessionRules)
      if (llmState.model?.id) {
        settings.modelId = llmState.model.id
        els.sessionInfo.dataset.model = llmState.model.id
      }
      if (llmState.reasoningEffort) settings.reasoningEffort = llmState.reasoningEffort
      if (llmState.baseUrl) settings.modelBaseUrl = llmState.baseUrl
      if (typeof frame.log?.path === 'string') currentLogPath = frame.log.path
      logger.log('companion.hello', {
        companion: frame.companion,
        provider: frame.provider,
        model: frame.model,
        autoCapture: frame.autoCapture,
        dsh: frame.dsh,
        credentials: { configured: credentialState.configured, source: credentialState.source },
        runId: frame.log?.runId,
        logPath: frame.log?.path,
      }, 'info')
      if (customProviders.length === 0) setActivityPhase('Setup needed', 'error')
      else if (!llmState.model || !appliedProvider()) setActivityPhase('Choose model', 'idle')
      else if (dshState === 'ready') setActivityPhase('Ready', 'online')
      else if (dshState === 'error') setActivityPhase('Model setup failed', 'error')
      renderProviders()
      renderComposerModel()
      if (!els.settingsModal.classList.contains('hidden')) {
        if (connected && els.settingsDebugLog?.open) sendFrame({ v: PROTOCOL_VERSION, type: 'log.stats' })
      }
      if (connected) void scanAllProviders()
      if (!setupPrompted && customProviders.length === 0) {
        setupPrompted = true
        showBanner('Add a provider in Settings to start.', 'Open settings', openSettings)
        openSettings()
      } else if (!setupPrompted && (!llmState.model || !appliedProvider())) {
        setupPrompted = true
        showBanner('Choose a model to start.', 'Choose model', openModelMenu)
      }
      if (dshState === 'error') {
        showBanner(`DSH failed to start: ${frame.dsh?.message ?? 'unknown error'}`, 'Open settings', openSettings)
      } else if (dshState === 'disabled') {
        showBanner('DSH is disabled (companion started with --no-dsh).', 'Reconnect', () => connect())
      } else if (customProviders.length > 0 && llmState.model && appliedProvider()) {
        hideBanner()
      }
      // A reconnect after a dropped bridge must not revive a stale /new draft.
      if (newChatDraft) {
        setNewChatDraft(false)
        if (hasConversation()) els.activityEmpty?.classList.add('hidden')
      }
      // A turn already running (this panel reopened mid-turn, or another
      // client's turn) is shown as it runs: a new chat would only be refused
      // as busy and leave the panel in an error state.
      const runningTurn = runningTurnPrompt(frame.turn)
      if (runningTurn !== null) {
        newChatOnNextConnect = false
        if (!busy && !stopping) {
          logger.log('chat.turn.attached', { origin: runningTurn.origin, turnId: runningTurn.turnId }, 'info')
          startForeignTurn(runningTurn, { preserveWatch: true })
        }
      } else if (newChatOnNextConnect) newChat()
      refreshStatus()
      return
    case 'chat.status':
      handleStatus(frame)
      return
    case 'chat.activity':
      handleActivity(frame)
      if (stopping) setActivityPhase('Stopping…', 'busy')
      return
    case 'chat.assistant':
      if (typeof frame.text === 'string' && frame.text.length > 0) {
        lastAssistantText = frame.text.trim()
        if (!sawTextStream) pushActivity('text', 'reply', frame.text)
      }
      return
    case 'chat.tool_call':
      handleToolCall(frame)
      return
    case 'chat.tool_result':
      handleToolResult(frame)
      return
    case 'chat.done':
      handleDone(frame)
      return
    case 'chat.error':
      handleChatError(frame)
      return
    case 'chat.stopping':
      handleStopping(frame)
      return
    case 'chat.stopped':
      handleStopped(frame)
      return
    case 'chat.user':
      handleForeignPrompt(frame)
      return
    case 'chat.session':
      hideConfirmCard()
      if (typeof frame.sessionId === 'string') {
        sessionId = frame.sessionId
        updateFooter()
      }
      return
    case 'marathon.state':
      applyMarathonState(frame)
      logger.log('marathon.state', { enabled: marathonState.enabled, origin: marathonState.origin }, 'info')
      return
    case 'update.state':
      applyUpdateStatus(frame.update)
      return
    case 'update.result':
      setUpdateActionPending(false)
      if (frame.update) applyUpdateStatus(frame.update)
      if (frame.ok === false && typeof frame.error === 'string' && frame.error.length > 0) {
        updateActionFeedback = frame.error
        updateActionFeedbackTone = 'error'
      } else {
        updateActionFeedback = ''
      }
      renderSettingsAbout()
      return
    case 'usage.updated':
      applyLifetimeUsage(frame.lifetimeUsage)
      return
    case 'chat.watch':
      handleWatch(frame)
      return
    case 'watch.status':
      applyWatchStatus(frame)
      return
    case 'browser.command':
      void handleBrowserCommand(frame)
      return
    case 'browser.cancel':
      if (typeof frame.id === 'string' && frame.id.length > 0) {
        cancelledCommandIds.add(frame.id)
        activeCommandAborts.get(frame.id)?.abort()
        if (cancelledCommandIds.size > 200) {
          const oldest = cancelledCommandIds.values().next().value
          if (oldest !== undefined) cancelledCommandIds.delete(oldest)
        }
      }
      return
    case 'llm.models.result':
      handleModelsResult(frame)
      return
    case 'llm.configured':
      handleLlmConfigured(frame)
      return
    case 'settings.updated':
      sentCompanionSettings = {}
      if (frame.ok === true && frame.settings && typeof frame.settings === 'object') {
        companionSettings = {
          confirmIrreversible: frame.settings.confirmIrreversible === true,
          watchAutoSteer: frame.settings.watchAutoSteer !== false,
          diaryAutoSuggest: frame.settings.diaryAutoSuggest !== false,
        }
        els.settingConfirmIrreversible.checked = companionSettings.confirmIrreversible
        if (els.settingWatchAutoSteer) els.settingWatchAutoSteer.checked = companionSettings.watchAutoSteer
        if (els.settingDiaryAutoSuggest) els.settingDiaryAutoSuggest.checked = companionSettings.diaryAutoSuggest
        logger.log('settings.updated', {
          confirmIrreversible: companionSettings.confirmIrreversible,
          watchAutoSteer: companionSettings.watchAutoSteer,
          diaryAutoSuggest: companionSettings.diaryAutoSuggest,
        }, 'info')
      } else {
        toast(typeof frame.error === 'string' ? frame.error : 'The companion refused the settings change')
      }
      return
    case 'diary.state':
      handleDiaryStateFrame(frame)
      return
    case 'diary.suggestions':
      diarySupported = true
      applyDiarySuggestions(frame.suggestions)
      return
    case 'session_rules.state':
      applySessionRules(frame.rules)
      if (frame.ok === false && typeof frame.error === 'string' && frame.error.length > 0) {
        toast(frame.error)
      }
      return
    case 'log.stats.result':
      renderLogStats(frame.stats)
      return
    case 'log.summary.result':
      handleSummaryResult(frame)
      return
    case 'log.export.result':
      handleExportResult(frame)
      return
    case 'log.error':
      els.logExport.disabled = false
      toast(`Log request failed: ${frame.message ?? 'unknown error'}`)
      logger.log('log.request.error', { message: frame.message, request: frame.request }, 'error')
      return
    case 'pong':
      return
    default:
      return
  }
}

/** @param {Record<string, any>} frame */
function handleStatus(frame) {
  const status = frame.status
  logger.log('bridge.status', { status: frame.status, tool: frame.tool }, 'debug')
  if (stopping && status !== 'ready' && status !== 'idle' && status !== 'error') {
    // The stop request owns the visible state until chat.stopped/chat.error lands.
    setStatus('busy', 'Stopping…')
    setActivityPhase('Stopping…', 'busy')
    return
  }
  if (status === 'ready' || status === 'idle') {
    connected = true
    if (dshState === 'unknown' || dshState === 'starting') dshState = 'ready'
    stopAllWaitCountdowns()
    setBusy(false)
    setActivityPhase(planTerminalPhase?.label ?? waitingPhase?.label ?? 'Ready', planTerminalPhase?.kind ?? waitingPhase?.kind ?? 'online')
    finalizeStreamActivity()
    refreshStatus()
    scheduleQueuedMessage()
    return
  }
  if (status === 'capturing') {
    setStatus('busy', 'Seeing the page…')
    setActivityPhase('Seeing the page…', 'busy')
    return
  }
  if (status === 'thinking') {
    setStatus('busy', 'Thinking…')
    setActivityPhase('Thinking…', 'busy')
    return
  }
  if (status === 'tool') {
    const running = toolRunningText(frame.tool)
    setStatus('busy', running)
    setActivityPhase(running, 'busy')
    return
  }
  if (status === 'error') {
    stopAllWaitCountdowns()
    setStatus('error', 'Error')
    setActivityPhase('Error', 'error')
    finalizeStreamActivity()
    return
  }
  if (status === 'starting') {
    setStatus('busy', 'Starting DSH…')
    setActivityPhase('Starting DSH…', 'busy')
  }
}

/* ------------------------------------------------------------------ */
/* activity rendering                                                  */
/* ------------------------------------------------------------------ */

/** @param {string} name */
function toolLabel(name) {
  switch (name) {
    case 'browser_screenshot': return 'screenshot'
    case 'browser_click': return 'click'
    case 'browser_click_at': return 'click at'
    case 'browser_hover': return 'hover'
    case 'browser_scroll': return 'scroll'
    case 'browser_tabs': return 'tabs'
    case 'browser_switch_tab': return 'switch tab'
    case 'browser_read_text': return 'read text'
    case 'browser_find': return 'find'
    case 'browser_type': return 'type'
    case 'browser_press_key': return 'press key'
    case 'browser_navigate': return 'navigate'
    case 'browser_wait_for': return 'wait'
    case 'browser_select': return 'select'
    case 'browser_select_option': return 'select option'
    case 'browser_batch': return 'batch'
    case 'browser_clipboard': return 'clipboard'
    case 'auto': return 'current view'
    default: return String(name ?? 'tool').replace(/^browser_/, '').replaceAll('_', ' ')
  }
}

/** Running wait countdowns by tool call ID: `{ timer, ms, endsAt }`. */
const waitCountdowns = new Map()

/** Tool arguments arrive as a JSON string from the model and as an object in browser commands. */
function parseToolArgs(raw) {
  if (raw !== null && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

/** What a browser_wait_for call waits for, in words, or its fixed time. Null for anything else. */
function describeWait(args) {
  if (args === null || typeof args !== 'object') return null
  if (typeof args.text === 'string' && args.text.length > 0) return { title: `Wait for “${truncate(args.text, 48)}”` }
  if (typeof args.url === 'string' && args.url.length > 0) return { title: `Wait for URL “${truncate(args.url, 48)}”` }
  if (args.idle === true) return { title: 'Wait for the page to settle' }
  if (Number.isFinite(args.ms) && args.ms >= 0) return { ms: args.ms }
  return null
}

/**
 * Show a wait as words on the step title and the activity phase. A fixed wait
 * of a second or more counts down once a second. The tool row stays hidden, so
 * the title is the only text; only a failed wait reveals it (`revealWaitRow`). Calling it
 * again for the same call keeps the original end time. Returns whether the
 * arguments were a wait it could describe.
 */
function startWaitCountdown(callId, row, rawArgs, step = currentStep) {
  const wait = describeWait(parseToolArgs(rawArgs))
  if (wait === null || typeof callId !== 'string' || !row) return false
  const previous = waitCountdowns.get(callId)
  stopWaitCountdown(callId)
  row.entry.classList.add('wait-hidden')
  const show = (title, first) => {
    if (step) {
      if (first) setStepTitle(step, title)
      else step.titleEl.textContent = title
    }
    setActivityPhase(`${title}…`, 'busy')
  }
  if (wait.ms === undefined) {
    show(wait.title, true)
    return true
  }
  if (wait.ms < 1000) {
    show(`Wait ${Number((wait.ms / 1000).toFixed(2))}s`, true)
    return true
  }
  const endsAt = previous?.ms === wait.ms ? previous.endsAt : now() + wait.ms
  let shown = -1
  const tick = (first = false) => {
    const left = Math.max(0, Math.ceil((endsAt - now()) / 1000))
    if (left === shown) return
    shown = left
    show(`Wait ${left}s`, first)
  }
  tick(true)
  waitCountdowns.set(callId, { timer: setInterval(tick, 200), ms: wait.ms, endsAt })
  return true
}

/** A finished wait's step title: just "Done", or "Timed out" when its condition never came. */
function waitOutcome(wait, text) {
  if (!wait) return null
  return /\btimed out after\b/u.test(String(text ?? '')) ? 'Timed out' : 'Done'
}

/** Grow a finished wait's row in, now that it has its result to show. */
function revealWaitRow(row) {
  if (!row?.entry.classList.contains('wait-hidden')) return
  row.entry.classList.remove('wait-hidden')
  enterRow(row.entry)
}

function stopWaitCountdown(callId) {
  const countdown = waitCountdowns.get(callId)
  if (countdown === undefined) return
  clearInterval(countdown.timer)
  waitCountdowns.delete(callId)
}

function stopAllWaitCountdowns() {
  for (const countdown of waitCountdowns.values()) clearInterval(countdown.timer)
  waitCountdowns.clear()
}

function toolKind(name) {
  if (/click/.test(name)) return 'click'
  if (/type|press_key/.test(name)) return 'type'
  if (/scroll/.test(name)) return 'scroll'
  if (/navigate|switch_tab/.test(name)) return 'open'
  if (/read|tabs/.test(name)) return 'read'
  if (/screenshot/.test(name)) return 'shot'
  if (/wait/.test(name)) return 'wait'
  return 'tool'
}

/** @param {Record<string, any>} frame */
function handleToolCall(frame) {
  logger.log('ui.tool_call', { callId: frame.callId, name: frame.name, args: truncate(frame.args, 500) }, 'debug')
  finalizeStreamActivity()
  const label = toolLabel(frame.name)
  const running = toolRunningText(frame.name, frame.args)
  setActivityPhase(running, 'busy')
  let streamed = takeStreamedToolEntry(frame.callId)
  let startedAtOverride
  if (streamed === null && typeof frame.callId === 'string' && browserRows.has(frame.callId)) {
    // The provider's browser.command can reach the UI before chat.tool_call;
    // adopt the row (and clock) the browser command already opened.
    const browserRow = browserRows.get(frame.callId)
    browserRows.delete(frame.callId)
    streamed = browserRow.row
    startedAtOverride = browserRow.startedAt
  }
  const row = streamed ?? pushActivity('tool', label, running)
  row.entry.classList.add('running')
  row.textEl.textContent = running
  if (typeof frame.callId === 'string') {
    toolRows.set(frame.callId, { row, name: frame.name, args: parseToolArgs(frame.args) ?? frame.args, startedAt: startedAtOverride ?? now() })
  }
  if (currentStep) {
    setStepTitle(currentStep, running)
    setStepKind(currentStep, toolKind(frame.name))
  }
  setBusy(true)
  setStatus('busy', running)
  if (frame.name === 'browser_wait_for' && startWaitCountdown(frame.callId, row, frame.args)) {
    toolRows.get(frame.callId).wait = describeWait(parseToolArgs(frame.args))
  }
  scrollActivity()
}

/** @param {Record<string, any>} frame */
function handleToolResult(frame) {
  logger.log('ui.tool_result', { callId: frame.callId, ok: frame.ok !== false, text: truncate(frame.text, 500) }, 'debug')
  stopWaitCountdown(frame.callId)
  const ok = frame.ok !== false
  const at = now()
  const record = typeof frame.callId === 'string' ? toolRows.get(frame.callId) : undefined
  const summary = truncate(toolResultSummary({
    name: record?.name,
    args: record?.args,
    text: frame.text,
    ok,
    browserSummary: record?.uiSummary,
  }), 320)
  if (record) {
    finishActivityEntry(record.row, {
      text: summary,
      ok,
      durationMs: at - record.startedAt,
    })
    record.row.entry.title = summary
    // A wait that worked says only "Done"; a failed one shows why.
    if (!ok) revealWaitRow(record.row)
    toolRows.delete(frame.callId)
  } else {
    const created = pushActivity('tool', ok ? 'done' : 'failed', summary)
    finishActivityEntry(created, { ok })
    created.entry.title = summary
  }
  if (currentStep !== null) {
    // The collapsed step header carries the latest outcome, so a finished step
    // stays readable as a one-line summary without expanding it.
    const outcome = ok ? waitOutcome(record?.wait, frame.text) : null
    setStepTitle(currentStep, outcome ?? activityPreview(summary, 66), { settled: true })
    currentStep.titleEl.title = summary
  }
  setActivityPhase('Thinking…', 'busy', summary)
  finalizeStreamActivity()
  scrollActivity()
}

/**
 * Append the turn's final answer as a highlighted block outside the step list,
 * so it stays readable after every step collapses.
 * @param {string} text
 */
function pushAnswer(text) {
  const value = String(text ?? '').trim()
  if (value.length === 0 || value === lastAnswerText) return
  lastAnswerText = value
  if (!newChatDraft) els.activityEmpty?.classList.add('hidden')
  const block = document.createElement('div')
  block.className = 'activity-answer'
  const body = document.createElement('div')
  body.className = 'answer-text'
  renderMarkdown(body, value)
  block.appendChild(body)
  ;(lastAgentTurn ?? activityContainer()).appendChild(block)
  answerAnchor = block
  enterRow(block, MOTION.slow)
  trimActivity()
  els.activityLatest.textContent = activityPreview(value)
  els.activityLatest.title = value
  scrollActivity()
  return block
}

/** Reset per-turn state and open the turn divider when a message is sent. */
function beginUserTurn(text, attachments = [], options = {}) {
  setUtilitiesOpen(false)
  answerAnchor = null
  conversationStopped = false
  planTerminalPhase = null
  waitingPhase = null
  lastAssistantText = ''
  lastAnswerText = ''
  sawReasoningStream = false
  sawTextStream = false
  lastReasoningStreamText = ''
  lastReasoningPolishedText = ''
  lastReasoningDomText = ''
  lastReasoningPolishAt = 0
  lastReasoningIncremental = false
  lastTextStreamText = ''
  finalizeStreamActivity()
  setActivityPhase('Sending…', 'busy')
  startTurn(text, attachments, options)
}

/**
 * Another client (the phone) started a turn. Show it like a normal turn and go
 * busy so desktop input queues instead of colliding with the shared turn slot.
 * @param {Record<string, any>} frame
 */
function handleForeignPrompt(frame) {
  const prompt = foreignPrompt(frame)
  if (prompt === null) return
  // Any prompt from another client abandons an open confirmation.
  hideConfirmCard()
  applyDiarySuggestions([])
  logger.log('chat.user.foreign', {
    origin: prompt.origin,
    turnId: prompt.turnId,
    textLength: prompt.text.length,
    images: prompt.attachments.length,
    pendingLocalSend: lastDispatchedItem !== null,
  }, 'info')
  if (busy || stopping) {
    // Our own chat.send is in flight and the companion will refuse it as busy;
    // start this turn when that refusal arrives (handleRefusedSend).
    pendingForeignPrompt = prompt
    return
  }
  startForeignTurn(prompt)
}

/** @param {{text: string, attachments: Array<{name: string}>, label: string, origin: string}} prompt */
function startForeignTurn(prompt, options = {}) {
  pendingForeignPrompt = null
  clearTimeout(queueDispatchTimer)
  queueDispatchTimer = null
  void beginDebuggerRun().catch(() => {})
  beginUserTurn(prompt.text, prompt.attachments, {
    originLabel: prompt.label,
    origin: prompt.origin,
    marathon: prompt.marathon ?? marathonState.enabled,
    initialPlan: prompt.plan ?? null,
    preserveWatch: options.preserveWatch === true,
  })
  setActivityPhase('Working…', 'busy')
  setBusy(true)
  setStatus('busy', 'Working…')
}

/**
 * The companion refused our send because another client holds the turn slot.
 * Nothing ran for it: put it back at the front of the queue (it dispatches when
 * the other turn ends) and show the other turn instead.
 * @param {Record<string, any>} frame
 */
function handleRefusedSend(frame) {
  const item = lastDispatchedItem
  lastDispatchedItem = null
  queuedMessages.unshift({ ...item, id: `queue-${Date.now().toString(36)}-${++queuedMessageSequence}` })
  finishTurn({})
  if (lastAgentTurn) {
    lastAgentTurn.classList.add('refused')
    const summary = lastAgentTurn.querySelector('.agent-turn-summary')
    if (summary) summary.textContent = 'Not sent · queued until the other turn finishes'
  }
  renderQueuedMessages()
  logger.log('chat.send.refused', { code: frame.code, requeued: true, foreign: pendingForeignPrompt !== null }, 'info')
  toast('Another turn is running; your message is queued')
  if (pendingForeignPrompt !== null) {
    startForeignTurn(pendingForeignPrompt)
  } else {
    setBusy(true)
    setStatus('busy', 'Waiting for another turn…')
    setActivityPhase('Waiting for another turn…', 'busy')
  }
}

/** Shared terminal cleanup for a turn: clear busy, pending stop, streaming markers, labels. */
function cleanupAfterTurn() {
  lastDispatchedItem = null
  pendingForeignPrompt = null
  stopping = false
  waitingPhase = null
  clearTimeout(stopTimer)
  stopTimer = null
  setBusy(false)
  void endDebuggerRun()
  void execute('labels.clear', {}, settings).catch(() => {})
  finalizeStreamActivity()
}

/** @param {Record<string, any>} frame */
function handleDone(frame) {
  conversationStopped = false
  cleanupAfterTurn()
  dshState = 'ready'
  const timing = frame.timings
  const totalMs = Number.isFinite(timing?.totalMs) ? timing.totalMs : undefined
  finishTurn({ totalMs, usage: frame.usage, failedCalls: timing?.failedCalls })
  const finalText = typeof frame.text === 'string' ? frame.text.trim() : ''
  if (finalText.length > 0) pushAnswer(finalText)
  const unverified = frame.docsVerification === 'unverified'
  const planOutcome = typeof frame.planOutcome === 'string' ? frame.planOutcome : undefined
  const planIncomplete = planOutcome === 'unfinished' || planOutcome === 'blocked'
  // A structured agent_request_help from this turn: the chat now waits for the user.
  const help = helpNotice(frame)
  // A structured confirmation request (B9b): the chat waits for Approve/Deny.
  const confirm = help === null ? confirmNotice(frame) : null
  const phase = unverified ? 'Verification incomplete'
    : planOutcome === 'unfinished' ? 'Plan unfinished'
      : planOutcome === 'blocked' ? 'Plan blocked'
        : help !== null ? 'Waiting for you' : confirm !== null ? 'Waiting for approval' : 'Ready'
  planTerminalPhase = planIncomplete ? { label: phase, kind: 'error' } : null
  waitingPhase = help !== null ? { label: 'Waiting for you', kind: 'online' }
    : confirm !== null ? { label: 'Waiting for approval', kind: 'online' } : null
  setActivityPhase(phase, unverified || planIncomplete ? 'error' : 'online')
  logger.log('chat.done', {
    sessionId: frame.sessionId,
    timings: frame.timings,
    usage: frame.usage,
    label: frame.label,
    stepDurations: lastStepDurations,
    textLength: typeof frame.text === 'string' ? frame.text.length : 0,
    docsVerification: frame.docsVerification,
    docsVerificationReason: frame.docsVerificationReason,
    planOutcome,
    planRevision: frame.planRevision,
  }, 'info')
  if (typeof frame.sessionId === 'string' && frame.sessionId.length > 0) {
    sessionId = frame.sessionId
  }
  updateFooter()
  refreshStatus()
  if (unverified) toast(`Docs verification incomplete${typeof frame.docsVerificationReason === 'string' ? `: ${frame.docsVerificationReason}` : ''}`)
  else if (planOutcome === 'unfinished') toast('Plan unfinished: open checklist items remain')
  else if (planOutcome === 'blocked') toast('Plan blocked: review the checklist for the reason')
  else if (help !== null) toast(`${help.label}: ${help.reason}`)
  else if (confirm !== null) toast(`Approval needed: ${confirm.action}`)
  if (confirm !== null) showConfirmCard(confirm)
  else hideConfirmCard()
  archiveCurrentConversation()
  if (newChatDraft) newChat()
}

/** @param {Record<string, any>} frame */
function handleChatError(frame) {
  if (frame.code === 'NO_CONFIRMATION_PENDING' || frame.code === 'INVALID_CONFIRMATION') {
    // Another client answered first, or the request was abandoned: retire the card.
    hideConfirmCard()
    toast('That confirmation is no longer waiting for an answer')
    return
  }
  if (frame.code === 'SESSION_NOT_RESUMABLE') {
    const message = typeof frame.message === 'string' ? frame.message : 'This saved chat can no longer be continued.'
    logger.log('chat.resume.error', { message }, 'warn')
    newChat()
    showBanner(message, 'Open history', openHistory)
    toast('The saved model session is unavailable; started a new chat.')
    return
  }
  if (isBusyRefusal(frame) && lastDispatchedItem !== null) {
    handleRefusedSend(frame)
    return
  }
  if (stopping) {
    // A stop can race an in-flight error; the user asked to stop, so report a stop.
    logger.log('chat.error.after_stop', { message: frame.message }, 'info')
    handleStopped({ turnId: frame.turnId, reason: 'user', message: frame.message })
    return
  }
  cleanupAfterTurn()
  const detail = typeof frame.message === 'string' ? frame.message : 'Unknown companion error'
  const message = chatErrorSummary(detail, frame.code)
  finishTurn({})
  pushActivity('error', 'error', message)
  setActivityPhase('Error', 'error')
  logger.log('chat.error', { message: detail, recoverable: frame.recoverable !== false }, 'error')
  setStatus('error', 'Error')
  if (/companion|not connected|script|invalid pairing|dsh/i.test(message)) {
    showBanner(message, 'Open settings', openSettings)
  }
  if (newChatDraft) newChat()
}

/** @param {Record<string, any>} frame */
function handleStopping(frame = {}) {
  if (!busy && !stopping) return
  stopping = true
  updateStopButton()
  setStatus('busy', 'Stopping…')
  setActivityPhase('Stopping…', 'busy')
  logger.log('chat.stopping', { turnId: frame.turnId }, 'info')
}

/** @param {Record<string, any>} frame */
function handleStopped(frame = {}) {
  const wasActive = busy || stopping
  const reason = frame.reason === 'idle' ? 'idle' : 'user'
  conversationStopped = reason === 'user'
  if (frame.local === true) steeringMessageId = null
  cleanupAfterTurn()
  dshState = 'ready'
  finishTurn({ totalMs: frame.timings?.totalMs, usage: frame.usage, failedCalls: frame.timings?.failedCalls })
  if (lastAgentTurn) {
    const summary = lastAgentTurn.querySelector('.agent-turn-summary')
    if (summary && !summary.textContent.includes('Stopped')) summary.textContent += ' · Stopped'
  }
  setActivityPhase('Stopped', 'idle')
  setStatus('idle', 'Stopped')
  logger.log('chat.stopped', { turnId: frame.turnId, reason, timings: frame.timings, usage: frame.usage, stepDurations: lastStepDurations }, 'info')
  if (wasActive) {
    if (frame.local === true) {
      toast('Stop requested — no confirmation from the companion')
    } else if (reason === 'user') {
      toast('Stopped')
    } else {
      toast('No turn was running')
    }
  }
  if (typeof frame.sessionId === 'string' && frame.sessionId.length > 0) sessionId = frame.sessionId
  updateFooter()
  archiveCurrentConversation({ immediate: true })
  if (newChatDraft) newChat()
}

function updateFooter() {
  els.sessionInfo.textContent = ''
  els.sessionInfo.title = ''
}

/* ------------------------------------------------------------------ */
/* browser commands                                                    */
/* ------------------------------------------------------------------ */

/** Stop every browser command still running after the bridge closed. */
function abortActiveCommandWork() {
  for (const controller of activeCommandAborts.values()) controller.abort()
}

async function handleBrowserCommand(frame) {
  const command = frame.command ?? {}
  const op = String(command.op ?? '')
  if (typeof frame.id === 'string' && cancelledCommandIds.delete(frame.id)) {
    logger.log('browser.command.skipped', {
      commandId: frame.id,
      callId: frame.callId,
      turnId: frame.turnId,
      op,
      reason: 'cancelled',
    }, 'info')
    return
  }
  if (Number.isFinite(frame.deadlineAt) && Date.now() >= frame.deadlineAt) {
    logger.log('browser.command.skipped', {
      commandId: frame.id,
      callId: frame.callId,
      turnId: frame.turnId,
      op,
      reason: 'expired',
      expiredByMs: Date.now() - frame.deadlineAt,
    }, 'warn')
    return
  }
  const args = command.args && typeof command.args === 'object' ? command.args : {}
  const started = now()
  // Auto-capture outcomes stay in the debug log rather than the conversation.
  const isAutoCapture = (op === 'snapshot' || op === 'auto_view') && frame.callId === 'auto'
  const toolRecord = typeof frame.callId === 'string' ? toolRows.get(frame.callId) : undefined
  const running = toolRecord ? toolRunningText(toolRecord.name, args) : browserRunningText(op, args)
  setActivityPhase(running, 'busy')
  const rowKey = typeof frame.callId === 'string' ? frame.callId : String(frame.id)
  const ownRow = toolRecord === undefined && !isAutoCapture
    ? pushActivity('browser', op === 'tabs.list' ? 'tabs' : op.replaceAll('_', ' '), running, { running: true })
    : null
  if (ownRow !== null) browserRows.set(rowKey, { row: ownRow, startedAt: started })
  const waitShown = op === 'wait_for' && startWaitCountdown(rowKey, ownRow ?? toolRecord?.row, args)
  if (toolRecord !== undefined && !waitShown) {
    toolRecord.row.textEl.textContent = running
  }
  logger.log('browser.command.start', {
    commandId: frame.id,
    callId: frame.callId,
    turnId: frame.turnId,
    op,
    args,
  }, 'debug')
  if (settings.paused) {
    const error = { code: 'PAUSED', message: 'Browser access is paused in the side panel.' }
    if (ownRow !== null) {
      finishActivityEntry(ownRow, { text: error.message, ok: false, durationMs: now() - started })
      browserRows.delete(rowKey)
    } else if (!isAutoCapture) {
      pushActivity('error', 'browser', error.message)
    }
    setActivityPhase('Paused', 'paused')
    logger.log('browser.command.error', { commandId: frame.id, callId: frame.callId, op, error, durationMs: Math.round(performance.now() - started) }, 'warn')
    sendBrowserResult(frame.id, false, undefined, error)
    return
  }

  setActivity(true)
  setStatus('busy', 'Seeing the page…')
  const abort = new AbortController()
  if (typeof frame.id === 'string') activeCommandAborts.set(frame.id, abort)
  try {
    const result = await execute(op, args, settings, { signal: abort.signal })
    stopWaitCountdown(rowKey)
    const uiMs = now() - started
    const summary = browserResultSummary(op, result, args)
    if (ownRow !== null) {
      finishActivityEntry(ownRow, { text: summary, ok: true, durationMs: uiMs })
      ownRow.entry.title = summary
      browserRows.delete(rowKey)
    } else if (toolRecord !== undefined) {
      toolRecord.uiSummary = summary
      toolRecord.row.textEl.textContent = summary
      toolRecord.row.entry.title = summary
    }
    if (op === 'snapshot' && toolRecord !== undefined) showStepScreenshot(cleanImageFor(result.image) ?? result.image)
    setActivityPhase('Thinking…', 'busy', summary)
    logger.log('browser.command.result', {
      commandId: frame.id,
      callId: frame.callId,
      turnId: frame.turnId,
      op,
      durationMs: Math.round(performance.now() - started),
      captureMs: result.captureMs,
      encodeMs: result.encodeMs,
      totalMs: result.totalMs,
      image: result.image ? {
        width: result.image.width,
        height: result.image.height,
        bytes: result.image.bytes,
        mimeType: result.image.mimeType,
        reencoded: result.image.reencoded,
      } : undefined,
      scroll: result.scroll,
      moved: result.moved,
      tabs: Array.isArray(result.tabs) ? result.tabs.length : undefined,
      places: Array.isArray(result.places) ? result.places.length : undefined,
      placeCounts: result.counts,
      tab: result.tab ? { id: result.tab.id, title: result.tab.title, url: result.tab.url } : undefined,
      typed: result.typed,
      pressed: result.pressed,
      navigated: result.navigated,
      waited: result.waited,
      selected: result.selected,
      view: result.view,
      labelsDelta: result.labelsDelta,
      batch: result.batch,
    }, 'info')
    sendBrowserResult(frame.id, true, result)
  } catch (error) {
    stopWaitCountdown(rowKey)
    const message = errorMessage(error)
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'BROWSER_ERROR'
    const summary = browserErrorSummary(op, message, code)
    if (ownRow !== null) {
      finishActivityEntry(ownRow, { text: summary, ok: false, durationMs: now() - started })
      ownRow.entry.title = summary
      revealWaitRow(ownRow)
      browserRows.delete(rowKey)
    } else if (!isAutoCapture) {
      pushActivity('error', 'browser', summary)
    }
    setActivityPhase('Browser error', 'error')
    logger.log('browser.command.error', {
      commandId: frame.id,
      callId: frame.callId,
      turnId: frame.turnId,
      op,
      durationMs: Math.round(performance.now() - started),
      error: { code, message },
    }, 'error')
    sendBrowserResult(frame.id, false, undefined, {
      code,
      message,
      ...(typeof error?.attempted === 'boolean' ? { attempted: error.attempted } : {}),
      ...(typeof error?.mutationPossible === 'boolean' ? { mutationPossible: error.mutationPossible } : {}),
    })
  } finally {
    if (typeof frame.id === 'string' && activeCommandAborts.get(frame.id) === abort) activeCommandAborts.delete(frame.id)
    setActivity(false)
    if (!busy) refreshStatus()
  }
}

function showStepScreenshot(image) {
  const src = imageDataUrl(image)
  const container = currentStep?.bodyEl
  if (!src || !container) return
  container.querySelectorAll('.activity-screenshot').forEach(element => element.remove())
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'activity-screenshot'
  button.title = 'Open screenshot'
  button.setAttribute('aria-label', `Open screenshot ${image.width} by ${image.height}`)
  const img = document.createElement('img')
  img.src = src
  img.alt = `Screenshot captured at ${image.width} by ${image.height}`
  const caption = document.createElement('span')
  caption.textContent = `${image.width}×${image.height} · click to expand`
  button.append(img, caption)
  button.addEventListener('click', () => openImage(src))
  container.appendChild(button)
  enterRow(button)
  scrollActivity()
}

function sendBrowserResult(id, ok, result, error) {
  if (typeof id !== 'string') return
  sendFrame({
    v: PROTOCOL_VERSION,
    type: 'browser.result',
    id,
    ok,
    ...(ok ? { result } : { error }),
    ...displayImageField(result),
  })
}

function openImage(src) {
  els.imageModalImg.src = src
  els.imageModal.classList.remove('hidden')
}

function closeImage() {
  const hadFocus = els.imageModal.contains(document.activeElement)
  els.imageModal.classList.add('hidden')
  els.imageModalImg.removeAttribute('src')
  if (hadFocus) els.input.focus({ preventScroll: true })
}

/* ------------------------------------------------------------------ */
/* composer / controls                                                 */
/* ------------------------------------------------------------------ */

const interactiveAura = createInteractiveAuraState()
let interactiveAuraRaf = 0
let interactiveAuraLastTime = 0
let caretMirrorEl = null
let caretMarkerEl = null

function isComposerAuraActive() {
  return !els.app?.classList.contains('chat-open')
    || document.activeElement === els.input
    || dictation !== null
}

function resetInteractiveAura() {
  if (interactiveAuraRaf) {
    cancelAnimationFrame(interactiveAuraRaf)
    interactiveAuraRaf = 0
  }
  interactiveAuraLastTime = 0
  interactiveAura.x = 50
  interactiveAura.y = 50
  interactiveAura.vx = 0
  interactiveAura.vy = 0
  interactiveAura.hoverEnergy = 0
  interactiveAura.wake = 0
  interactiveAura.typeEnergy = 0
  interactiveAura.typeY = 26
  interactiveAura.lastInputSource = 'caret'
  if (!els.composer) return
  els.composer.classList.remove('fluid-active')
  els.composer.style.removeProperty('--fluid-x')
  els.composer.style.removeProperty('--fluid-y')
  els.composer.style.removeProperty('--fluid-energy')
  els.composer.style.removeProperty('--fluid-type')
  els.composer.style.removeProperty('--fluid-stretch')
  els.composer.style.removeProperty('--fluid-dx')
  els.composer.style.removeProperty('--fluid-dy')
  els.composer.style.removeProperty('--fluid-angle')
}

function syncComposerFocusAura() {
  const focused = document.activeElement === els.input
  els.composer?.classList.toggle('input-focused', focused)
  if (!isComposerAuraActive()) {
    resetInteractiveAura()
    return
  }
  if (focused && els.app?.classList.contains('chat-open')) startInteractiveAuraLoop()
}

function measureCaretFocusInShell(textarea, shell) {
  const caret = textarea.selectionEnd ?? textarea.value.length
  if (!shell || typeof document === 'undefined') {
    return { x: estimateCaretFocusX(textarea.value, caret), y: 26 }
  }
  const shellRect = shell.getBoundingClientRect()
  const areaRect = textarea.getBoundingClientRect()
  if (shellRect.width <= 0 || shellRect.height <= 0 || areaRect.width <= 0) {
    return { x: estimateCaretFocusX(textarea.value, caret), y: 26 }
  }
  if (!caretMirrorEl) {
    caretMirrorEl = document.createElement('div')
    caretMirrorEl.setAttribute('aria-hidden', 'true')
    caretMirrorEl.style.cssText = 'position:fixed;top:-9999px;left:-9999px;visibility:hidden;pointer-events:none;white-space:pre-wrap;overflow-wrap:break-word;word-wrap:break-word;box-sizing:border-box;overflow:hidden;'
    caretMarkerEl = document.createElement('span')
    caretMarkerEl.textContent = '\u200b'
    document.body.appendChild(caretMirrorEl)
  }
  const cs = getComputedStyle(textarea)
  caretMirrorEl.style.width = `${areaRect.width}px`
  caretMirrorEl.style.font = cs.font
  caretMirrorEl.style.letterSpacing = cs.letterSpacing
  caretMirrorEl.style.lineHeight = cs.lineHeight
  caretMirrorEl.style.padding = cs.padding
  caretMirrorEl.style.border = cs.border
  caretMirrorEl.style.tabSize = cs.tabSize
  caretMirrorEl.style.textIndent = cs.textIndent
  caretMirrorEl.style.wordBreak = cs.wordBreak
  caretMirrorEl.textContent = textarea.value.slice(0, caret)
  caretMirrorEl.appendChild(caretMarkerEl)

  const lineHeightPx = Number.parseFloat(cs.lineHeight) || 18
  const caretClientX = areaRect.left + caretMarkerEl.offsetLeft - textarea.scrollLeft
  const caretClientY = areaRect.top + caretMarkerEl.offsetTop - textarea.scrollTop + lineHeightPx * 0.5
  const rawX = ((caretClientX - shellRect.left) / shellRect.width) * 100
  const rawY = ((caretClientY - shellRect.top) / shellRect.height) * 100
  return {
    x: Math.max(6, Math.min(94, rawX)),
    y: Math.max(14, Math.min(76, rawY)),
  }
}

function applyInteractiveAuraFrame(frame) {
  if (!els.composer) return
  els.composer.classList.add('fluid-active')
  els.composer.style.setProperty('--fluid-x', `${frame.x.toFixed(1)}%`)
  els.composer.style.setProperty('--fluid-y', `${frame.y.toFixed(1)}%`)
  els.composer.style.setProperty('--fluid-energy', frame.hoverEnergy.toFixed(3))
  els.composer.style.setProperty('--fluid-type', frame.typeEnergy.toFixed(3))
  els.composer.style.setProperty('--fluid-stretch', frame.stretch.toFixed(3))
  els.composer.style.setProperty('--fluid-dx', frame.dx.toFixed(3))
  els.composer.style.setProperty('--fluid-dy', frame.dy.toFixed(3))
  els.composer.style.setProperty('--fluid-angle', `${frame.angle.toFixed(1)}deg`)
}

function startInteractiveAuraLoop() {
  if (!isComposerAuraActive()) {
    resetInteractiveAura()
    return
  }
  if (interactiveAuraRaf) return
  interactiveAuraLastTime = performance.now()
  const tick = frameTime => {
    interactiveAuraRaf = 0
    if (!isComposerAuraActive()) {
      resetInteractiveAura()
      return
    }
    const dtMs = frameTime - interactiveAuraLastTime
    interactiveAuraLastTime = frameTime
    const frame = stepInteractiveAura(interactiveAura, {
      dtMs,
      reducedMotion: reducedMotion.matches,
    })
    if (!frame.active) {
      resetInteractiveAura()
      return
    }
    applyInteractiveAuraFrame(frame)
    interactiveAuraRaf = requestAnimationFrame(tick)
  }
  interactiveAuraRaf = requestAnimationFrame(tick)
}

function handleComposerAuraPointer(event) {
  if (els.modelMenu?.contains(event.target)) return
  const shell = els.composerShell
  if (!shell) return
  const rect = shell.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return
  const nextX = Math.max(4, Math.min(96, ((event.clientX - rect.left) / rect.width) * 100))
  const nextY = Math.max(4, Math.min(96, ((event.clientY - rect.top) / rect.height) * 100))
  const dist = Math.hypot(nextX - interactiveAura.targetX, nextY - interactiveAura.targetY)
  const wakeBoost = event.type === 'pointerenter' ? 0.45 : Math.min(0.65, dist / 24)
  interactiveAura.wake = Math.min(1, interactiveAura.wake + wakeBoost)
  interactiveAura.hovering = true
  if (event.type === 'pointerenter' || dist > 1.2) interactiveAura.lastInputSource = 'pointer'
  interactiveAura.targetX = nextX
  interactiveAura.targetY = nextY
  if (isComposerAuraActive()) startInteractiveAuraLoop()
}

function pulseInteractiveTyping(boost = 0.62) {
  if (!els.input) return
  const pos = measureCaretFocusInShell(els.input, els.composerShell)
  interactiveAura.typeX = pos.x
  interactiveAura.typeY = pos.y
  interactiveAura.lastInputSource = 'caret'
  interactiveAura.typeEnergy = Math.min(1, Math.max(interactiveAura.typeEnergy + boost * 0.68, boost))
  if (isComposerAuraActive()) startInteractiveAuraLoop()
}

function resetComposerSpeechAura() {
  if (!els.composer) return
  els.composer.classList.remove('speaking')
  els.composer.style.removeProperty('--speech-level')
  els.composer.style.removeProperty('--speech-peak')
  els.composer.style.removeProperty('--speech-focus-x')
  els.composer.style.removeProperty('--speech-angle')
}

function cleanupDictationSession(session) {
  if (session?.rafId) {
    cancelAnimationFrame(session.rafId)
    session.rafId = 0
  }
  if (session?.mediaStream) {
    for (const track of session.mediaStream.getTracks()) track.stop()
    session.mediaStream = null
  }
  if (session?.audioContext) {
    void session.audioContext.close().catch(() => {})
    session.audioContext = null
  }
  if (session) {
    session.analyser = null
    session.timeData = null
    session.freqData = null
  }
  if (dictation === null) {
    els.composer?.classList.remove('dictating')
    resetComposerSpeechAura()
  }
}

async function startAudioMeter(session) {
  if (!session || session.audioStarted || dictation !== session) return
  session.audioStarted = true
  const getUserMedia = navigator.mediaDevices?.getUserMedia?.bind(navigator.mediaDevices)
  const AudioCtx = window.AudioContext || window.webkitAudioContext
  if (!getUserMedia || !AudioCtx) return
  let stream
  try {
    stream = await getUserMedia({ audio: true })
  } catch {
    return
  }
  if (dictation !== session) {
    for (const track of stream.getTracks()) track.stop()
    return
  }
  try {
    const audioContext = new AudioCtx()
    if (audioContext.state === 'suspended') {
      await audioContext.resume().catch(() => {})
    }
    if (dictation !== session) {
      for (const track of stream.getTracks()) track.stop()
      void audioContext.close().catch(() => {})
      return
    }
    const source = audioContext.createMediaStreamSource(stream)
    const analyser = audioContext.createAnalyser()
    analyser.fftSize = 256
    analyser.smoothingTimeConstant = 0.45
    source.connect(analyser)
    session.mediaStream = stream
    session.audioContext = audioContext
    session.analyser = analyser
    session.timeData = new Uint8Array(analyser.fftSize)
    session.freqData = new Uint8Array(analyser.frequencyBinCount)
  } catch {
    for (const track of stream.getTracks()) track.stop()
  }
}

function startDictationAuraLoop(session) {
  let lastTime = performance.now()
  const tick = frameTime => {
    if (dictation !== session) return
    const dtMs = frameTime - lastTime
    lastTime = frameTime
    let micLevel = 0
    let micBalance = 0
    if (session.analyser && session.timeData && session.freqData) {
      session.analyser.getByteTimeDomainData(session.timeData)
      session.analyser.getByteFrequencyData(session.freqData)
      const measured = measureAudioFrame(session.timeData, session.freqData, session.aura.noiseFloor)
      session.aura.noiseFloor = measured.noiseFloor
      micLevel = measured.level
      micBalance = measured.balance
    }
    const frame = stepSpeechAura(session.aura, {
      now: frameTime,
      dtMs,
      micLevel,
      micBalance,
      hasMicStream: Boolean(session.analyser),
      reducedMotion: reducedMotion.matches,
    })
    if (els.composer) {
      els.composer.style.setProperty('--speech-level', frame.level.toFixed(3))
      els.composer.style.setProperty('--speech-peak', frame.peak.toFixed(3))
      els.composer.style.setProperty('--speech-focus-x', `${frame.focusX.toFixed(1)}%`)
      els.composer.style.setProperty('--speech-angle', `${frame.angle.toFixed(1)}deg`)
      els.composer.classList.toggle('speaking', frame.speaking)
    }
    session.rafId = requestAnimationFrame(tick)
  }
  session.rafId = requestAnimationFrame(tick)
}

function updateMicButton() {
  const supported = Boolean(window.SpeechRecognition || window.webkitSpeechRecognition)
  const active = dictation !== null
  const label = active ? 'Stop dictation' : supported ? 'Start dictation' : 'Dictation is not supported in this browser'
  els.mic.disabled = !supported
  els.mic.classList.toggle('recording', active)
  els.mic.title = label
  els.mic.setAttribute('aria-label', label)
  els.mic.setAttribute('aria-pressed', String(active))
  els.composer?.classList.toggle('dictating', active)
  if (!active) resetComposerSpeechAura()
  else if (interactiveAura.hovering || interactiveAura.hoverEnergy > 0.004 || interactiveAura.typeEnergy > 0.004) {
    startInteractiveAuraLoop()
  }
}

function stopDictation() {
  if (dictation === null) return
  const session = dictation
  dictation = null
  try {
    session.recognition.stop()
  } catch {
    // The recognition may already have ended.
  }
  cleanupDictationSession(session)
  updateMicButton()
  logger.log('speech.stop', {}, 'info')
}

function dictationError(code) {
  switch (code) {
    case 'not-allowed':
    case 'service-not-allowed': return 'Microphone permission was denied'
    case 'audio-capture': return 'No microphone is available'
    case 'network': return 'The speech recognition service is unavailable'
    case 'no-speech': return 'No speech was detected'
    case 'language-not-supported': return 'This browser does not support dictation in your language'
    default: return `Dictation stopped${code ? `: ${code}` : ''}`
  }
}

function toggleDictation() {
  if (dictation !== null) {
    stopDictation()
    return
  }
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition
  if (!Recognition) {
    toast('Dictation is not supported in this browser')
    return
  }
  const recognition = new Recognition()
  const start = els.input.selectionStart ?? els.input.value.length
  const end = els.input.selectionEnd ?? start
  const rawBefore = els.input.value.slice(0, start)
  const rawAfter = els.input.value.slice(end)
  const before = rawBefore && !/\s$/u.test(rawBefore) ? `${rawBefore} ` : rawBefore
  const after = rawAfter && !/^\s/u.test(rawAfter) ? ` ${rawAfter}` : rawAfter
  const session = {
    recognition,
    before,
    after,
    aura: createSpeechAuraState(),
    rafId: 0,
    audioStarted: false,
    mediaStream: null,
    audioContext: null,
    analyser: null,
    timeData: null,
    freqData: null,
  }
  recognition.continuous = true
  recognition.interimResults = true
  recognition.lang = navigator.language || 'en-US'
  recognition.onaudiostart = () => {
    if (dictation !== session) return
    void startAudioMeter(session)
  }
  recognition.onsoundstart = () => {
    if (dictation !== session) return
    session.aura.speechActive = true
    session.aura.pulse = Math.max(session.aura.pulse, 0.48)
  }
  recognition.onspeechstart = () => {
    if (dictation !== session) return
    session.aura.speechActive = true
    session.aura.pulse = Math.max(session.aura.pulse, 0.82)
  }
  recognition.onspeechend = () => {
    if (dictation !== session) return
    session.aura.speechActive = false
  }
  recognition.onsoundend = () => {
    if (dictation !== session) return
    session.aura.speechActive = false
  }
  recognition.onresult = event => {
    if (dictation !== session) return
    let transcript = ''
    for (let index = 0; index < event.results.length; index += 1) {
      transcript += event.results[index][0].transcript
    }
    session.aura.pulse = Math.max(session.aura.pulse, transcriptImpulse(session.aura.lastTranscriptLen, transcript.length))
    session.aura.lastTranscriptLen = transcript.length
    session.aura.speechHoldUntil = performance.now() + 380
    els.input.value = `${session.before}${transcript}${session.after}`
    const caret = session.before.length + transcript.length
    els.input.setSelectionRange(caret, caret)
    resizeInput()
  }
  recognition.onerror = event => {
    if (dictation !== session) return
    dictation = null
    cleanupDictationSession(session)
    updateMicButton()
    logger.log('speech.error', { code: event.error }, 'warn')
    toast(dictationError(event.error))
  }
  recognition.onend = () => {
    if (dictation !== session) return
    dictation = null
    cleanupDictationSession(session)
    updateMicButton()
    logger.log('speech.end', {}, 'info')
  }
  try {
    recognition.start()
    dictation = session
    updateMicButton()
    startDictationAuraLoop(session)
    void navigator.permissions?.query({ name: 'microphone' })
      .then(status => {
        if (dictation === session && status.state === 'granted') void startAudioMeter(session)
      })
      .catch(() => {})
    els.input.focus()
    logger.log('speech.start', { language: recognition.lang }, 'info')
  } catch (error) {
    dictation = null
    cleanupDictationSession(session)
    updateMicButton()
    toast(`Could not start dictation: ${errorMessage(error)}`)
  }
}

function updateComposerDraftState() {
  const hasDraft = els.input.value.trim().length > 0 || attachedImages.length > 0
  els.composer?.classList.toggle('has-draft', hasDraft)
}

function resizeInput() {
  els.input.style.height = 'auto'
  els.input.style.height = `${Math.min(els.input.scrollHeight, 132)}px`
  updateComposerDraftState()
}

function queuedMessagePreview(item) {
  return item.text || item.images.map(image => image.name).join(', ') || 'Attached images'
}

function queueIcon(symbol) {
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  icon.setAttribute('class', 'icon')
  icon.setAttribute('aria-hidden', 'true')
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use')
  use.setAttribute('href', `#${symbol}`)
  icon.appendChild(use)
  return icon
}

function renderQueuedMessages() {
  const renderKey = JSON.stringify([queuedMessages.map(item => item.id), busy, stopAvailable, stopping, connected])
  if (renderKey === renderedQueueKey) return
  renderedQueueKey = renderKey
  els.messageQueue.replaceChildren()
  els.messageQueue.classList.toggle('hidden', queuedMessages.length === 0)
  for (const item of queuedMessages) {
    const preview = queuedMessagePreview(item)
    const row = document.createElement('div')
    row.className = 'queued-message'
    row.dataset.queueId = item.id

    const steer = document.createElement('button')
    steer.type = 'button'
    steer.className = 'queued-message-steer'
    steer.disabled = stopping || !connected || (busy && !stopAvailable)
    steer.title = busy ? 'Stop the current turn and steer this message' : 'Send queued message'
    steer.setAttribute('aria-label', `${busy ? 'Steer' : 'Send'} queued message: ${preview}`)
    steer.appendChild(queueIcon('icon-arrow-up'))
    steer.addEventListener('click', () => steerQueuedMessage(item.id))

    const body = document.createElement('div')
    body.className = 'queued-message-body'
    body.title = preview
    const grip = document.createElement('span')
    grip.className = 'queued-message-grip'
    grip.setAttribute('aria-hidden', 'true')
    const text = document.createElement('span')
    text.className = 'queued-message-preview'
    text.textContent = preview
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.className = 'queued-message-cancel'
    cancel.title = 'Remove from queue and edit'
    cancel.setAttribute('aria-label', `Edit queued message: ${preview}`)
    cancel.appendChild(queueIcon('icon-close'))
    cancel.addEventListener('click', () => restoreQueuedMessage(item.id))

    body.append(grip, text, cancel)
    row.append(steer, body)
    els.messageQueue.appendChild(row)
  }
}

function clearComposerDraft() {
  closeSlashMenu()
  attachedImages = []
  renderImageChips()
  els.input.value = ''
  resizeInput()
}

function restoreQueuedMessage(id) {
  const item = queuedMessages.find(entry => entry.id === id)
  if (!item) return
  const images = [...item.images, ...attachedImages]
  const bytes = images.reduce((sum, image) => sum + image.size, 0)
  if (images.length > MAX_IMAGES || bytes > MAX_TOTAL_IMAGE_BYTES) {
    toast('Make room in the composer before restoring these images')
    return
  }
  queuedMessages = queuedMessages.filter(entry => entry.id !== id)
  if (steeringMessageId === id) steeringMessageId = null
  const existing = els.input.value
  els.input.value = item.text && existing.trim() ? `${item.text}\n\n${existing}` : item.text || existing
  attachedImages = images
  renderImageChips()
  renderQueuedMessages()
  resizeInput()
  els.input.focus()
  els.input.setSelectionRange(els.input.value.length, els.input.value.length)
  logger.log('chat.queue.restore', { queueId: id, remaining: queuedMessages.length }, 'info')
}

function dispatchMessage(item) {
  if (busy || stopping) return false
  if (!connected) {
    showBanner('Not connected to the companion. Start it with npm run dev and reconnect.', 'Reconnect', () => connect())
    return false
  }
  if (customProviders.length === 0) {
    showBanner('Add a provider in Settings before asking.', 'Open settings', openSettings)
    openSettings()
    return false
  }
  if (!llmState.model || !appliedProvider()) {
    showBanner('Choose a model before asking.', 'Choose model', openModelMenu)
    openModelMenu()
    return false
  }
  clearTimeout(stopTimer)
  stopTimer = null
  clearTimeout(queueDispatchTimer)
  queueDispatchTimer = null
  const isConfirm = item.confirm === 'approve' || item.confirm === 'deny'
  const prompt = isConfirm ? '' : (item.text || 'Review the attached image(s).')
  const images = item.images.map(image => ({ name: image.name, mimeType: image.mimeType, data: image.data }))
  const frame = {
    v: PROTOCOL_VERSION,
    type: 'chat.send',
    text: prompt,
    autoCapture: settings.autoCapture !== false,
    ...isConfirm ? { confirm: item.confirm } : {},
    ...images.length > 0 ? { images } : {},
  }
  void beginDebuggerRun().catch(() => {})
  if (!sendFrame(frame)) {
    void endDebuggerRun()
    return false
  }
  logger.log('chat.send', {
    textLength: prompt.length,
    autoCapture: settings.autoCapture !== false,
    marathon: marathonState.enabled,
    ...(isConfirm ? { confirm: item.confirm } : {}),
    images: item.images.map(image => ({ name: image.name, size: image.size, mimeType: image.mimeType })),
    preview: truncate(item.text, 300),
  }, 'info')
  lastDispatchedItem = { text: item.text, images: item.images, ...(isConfirm ? { confirm: item.confirm, confirmAction: item.confirmAction } : {}) }
  const echoText = isConfirm
    ? `${item.confirm === 'approve' ? 'Approved' : 'Denied'}: ${item.confirmAction ?? ''}`
    : item.text
  beginUserTurn(echoText, item.images, { marathon: marathonState.enabled })
  // Any prompt answers or abandons an open confirmation.
  hideConfirmCard()
  applyDiarySuggestions([])
  setBusy(true)
  setStatus('busy', 'Sending…')
  return true
}

function dispatchQueuedMessage(id) {
  if (busy || stopping || !connected) return
  const index = queuedMessages.findIndex(item => item.id === id)
  if (index < 0) return
  const [item] = queuedMessages.splice(index, 1)
  steeringMessageId = null
  renderQueuedMessages()
  if (!dispatchMessage(item)) {
    queuedMessages.splice(index, 0, item)
    renderQueuedMessages()
    return
  }
  logger.log('chat.queue.dispatch', { queueId: id, remaining: queuedMessages.length }, 'info')
}

function scheduleQueuedMessage() {
  clearTimeout(queueDispatchTimer)
  queueDispatchTimer = null
  if (busy || stopping || !connected || queuedMessages.length === 0) return
  queueDispatchTimer = setTimeout(() => {
    queueDispatchTimer = null
    if (busy || stopping || !connected) return
    dispatchQueuedMessage(steeringMessageId ?? queuedMessages[0]?.id)
  }, 0)
}

function steerQueuedMessage(id) {
  const item = queuedMessages.find(entry => entry.id === id)
  if (!item || stopping) return
  if (!busy) {
    dispatchQueuedMessage(id)
    return
  }
  if (!stopAvailable) {
    toast('Wait for the current operation to finish')
    return
  }
  steeringMessageId = id
  logger.log('chat.queue.steer', { queueId: id, preview: truncate(item.text, 300) }, 'info')
  stopTurn()
}

/** Sent prompts for terminal-style Up/Down recall in the composer. */
const promptHistory = createPromptHistory()

function sendMessage() {
  stopDictation()
  // Sending an exact `/command` runs it even when the palette was dismissed,
  // so the Send button and Enter agree with the visible command menu.
  const slashCommand = resolveSlashCommand(els.input.value)
  if (slashCommand) {
    executeSlashCommand(slashCommand)
    return
  }
  const text = els.input.value.trim()
  const images = attachedImages
  const pinCommand = images.length === 0 ? parsePinUiCommand(text) : null
  if (pinCommand !== null) {
    if (newChatDraft) {
      toast('Wait for the running session to finish')
      return
    }
    if (!connected) {
      showBanner('Not connected to the companion. Start it with npm run dev and reconnect.', 'Reconnect', () => connect())
      return
    }
    const frame = pinCommand.action === 'add'
      ? { v: PROTOCOL_VERSION, type: 'session_rules.add', text: pinCommand.text }
      : pinCommand.action === 'remove'
        ? { v: PROTOCOL_VERSION, type: 'session_rules.remove', index: pinCommand.index }
        : { v: PROTOCOL_VERSION, type: 'session_rules.clear' }
    if (sendFrame(frame)) {
      logger.log('ui.session_rules.command', { action: pinCommand.action }, 'info')
      clearComposerDraft()
      els.input.focus({ preventScroll: true })
    }
    return
  }
  if (text.length === 0 && images.length === 0) {
    // Enter (or Send) on a blank composer sends the first queued message:
    // immediately when idle, or as a steer while a turn is running — the same
    // action as the first queue row's arrow button. An empty queue stays a no-op.
    if (queuedMessages.length > 0) steerQueuedMessage(queuedMessages[0].id)
    return
  }
  if (newChatDraft) {
    toast('Wait for the running session to finish')
    return
  }
  if (!connected) {
    showBanner('Not connected to the companion. Start it with npm run dev and reconnect.', 'Reconnect', () => connect())
    return
  }
  if (customProviders.length === 0) {
    showBanner('Add a provider in Settings before asking.', 'Open settings', openSettings)
    openSettings()
    return
  }
  if (!llmState.model || !appliedProvider()) {
    showBanner('Choose a model before asking.', 'Choose model', openModelMenu)
    openModelMenu()
    return
  }
  if (busy) {
    if (!stopAvailable) {
      toast('Wait for the current operation to finish')
      return
    }
    const item = {
      id: `queue-${Date.now().toString(36)}-${++queuedMessageSequence}`,
      text,
      images: attachedImages,
    }
    promptHistory.push(text)
    queuedMessages.push(item)
    clearComposerDraft()
    renderQueuedMessages()
    logger.log('chat.queue.add', {
      queueId: item.id,
      textLength: text.length,
      marathon: marathonState.enabled,
      images: item.images.map(image => ({ name: image.name, size: image.size, mimeType: image.mimeType })),
      queued: queuedMessages.length,
    }, 'info')
    return
  }
  promptHistory.push(text)
  if (dispatchMessage({ id: '', text, images })) {
    clearComposerDraft()
  }
}

/** Ask the companion to stop the running turn; the UI waits for chat.stopping/chat.stopped. */
function stopTurn() {
  if (!busy || stopping) return
  if (!connected) {
    toast('Not connected to the companion')
    return
  }
  if (!sendFrame({ v: PROTOCOL_VERSION, type: 'chat.stop' })) return
  stopping = true
  conversationStopped = true
  updateStopButton()
  setStatus('busy', 'Stopping…')
  setActivityPhase('Stopping…', 'busy')
  logger.log('chat.stop.request', { sessionId }, 'info')
  archiveCurrentConversation({ immediate: true })
  clearTimeout(stopTimer)
  stopTimer = setTimeout(() => {
    stopTimer = null
    if (!stopping) return
    logger.log('chat.stop.timeout', {}, 'warn')
    if (!busy) {
      stopping = false
      updateStopButton()
      return
    }
    handleStopped({ reason: 'user', sessionId, local: true })
  }, STOP_CONFIRM_TIMEOUT_MS)
}

function newChat() {
  logger.log('chat.new', {}, 'info')
  if (busy && !stopAvailable) {
    toast('Wait for the current operation to finish')
    return false
  }
  if (busy) {
    archiveCurrentConversation()
    setNewChatDraft(true)
    return true
  }
  newChatOnNextConnect = !connected
  stopDictation()
  stopping = false
  clearTimeout(stopTimer)
  stopTimer = null
  archiveCurrentConversation()
  sendFrame({ v: PROTOCOL_VERSION, type: 'chat.new' })
  clearChat()
  currentConversationId = `chat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  // Keep unsent composer content (text and pasted images) across the reset. The
  // /new draft view lets the user prepare the next message while the old turn
  // finishes, so retiring it must not silently drop the attachments they added.
  sessionId = ''
  updateFooter()
  renderRecentSessions()
  if (connected) setStatus('online', 'Connected')
  return true
}

function clearChat() {
  newChatDraft = false
  conversationStopped = false
  // The marathon chip is companion-owned: it clears when marathon.state off
  // arrives after chat.new, never optimistically here. The local watch-alert
  // mirror and pinned card clear with the transcript (rows removed by clearActivity).
  watchHistory = []
  watchCardPinned = false
  watchStatusState = null
  stopWatchTimingTimer()
  syncWatchAlert(null)
  diarySuggestions = []
  applySessionRules([])
  diarySuggestEditingId = null
  diarySuggestPendingIds.clear()
  diarySuggestPinnedIds.clear()
  renderDiarySuggestCard()
  els.app.classList.remove('new-chat-draft')
  clearTimeout(queueDispatchTimer)
  queueDispatchTimer = null
  queuedMessages = []
  steeringMessageId = null
  renderQueuedMessages()
  stopAllWaitCountdowns()
  toolRows.clear()
  streamToolEntries.clear()
  browserRows.clear()
  lastAssistantText = ''
  lastAnswerText = ''
  turnNumber = 0
  currentTurn = null
  lastAgentTurn = null
  planTerminalPhase = null
  currentStep = null
  lastStepDurations = []
  footerLiveEl = null
  stopLiveClocks()
  els.timing.replaceChildren()
  els.timing.removeAttribute('title')
  clearActivity()
  setActivityPhase('Ready', 'online')
}

/* ------------------------------------------------------------------ */
/* active tab header                                                   */
/* ------------------------------------------------------------------ */

async function refreshActiveTab() {
  try {
    const win = await chrome.windows.getCurrent()
    const tabs = await chrome.tabs.query({ windowId: win.id, active: true })
    const tab = tabs[0]
    if (tab) {
      currentActiveTabUrl = tab.url || ''
      const signature = `${tab.id ?? ''}|${tab.url ?? ''}|${tab.title ?? ''}`
      if (signature !== lastTabSignature) {
        lastTabSignature = signature
        logger.log('tab.active', { id: tab.id, title: tab.title, url: tab.url, status: tab.status }, 'debug')
      }
      els.activeTab.textContent = truncate(tab.title || tab.url || 'Untitled tab', 60)
      els.activeTab.title = tab.url || ''
    } else {
      currentActiveTabUrl = ''
      els.activeTab.textContent = 'No active tab'
      els.activeTab.title = ''
    }
  } catch {
    currentActiveTabUrl = ''
    els.activeTab.textContent = 'No active tab'
  }
  if (els.diaryUseCurrentTab) {
    els.diaryUseCurrentTab.disabled = !diaryCanMutate() || siteFromTabUrl(currentActiveTabUrl) === null
  }
}

function scheduleTabRefresh() {
  clearTimeout(tabRefreshTimer)
  tabRefreshTimer = setTimeout(() => { void refreshActiveTab() }, 120)
}

/* ------------------------------------------------------------------ */
/* diary modal, applied rows, and post-run suggestion cards            */
/* ------------------------------------------------------------------ */

function renderTurnDiaryPill(turn) {
  const pillEl = turn?.diaryPillEl
  if (!pillEl) return
  const state = formatDiaryHeaderPill(turn.diaryApplied)
  if (!state.visible || turn.done) {
    pillEl.classList.add('hidden')
    pillEl.replaceChildren()
    pillEl.removeAttribute('title')
    return
  }
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  icon.setAttribute('class', 'icon turn-diary-icon')
  icon.setAttribute('aria-hidden', 'true')
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use')
  use.setAttribute('href', '#icon-diary')
  icon.appendChild(use)

  const title = document.createElement('span')
  title.className = 'turn-diary-title'
  title.textContent = `Diary · ${state.latest}`

  pillEl.replaceChildren(icon, title)
  if (state.overflow > 0) {
    const more = document.createElement('span')
    more.className = 'turn-diary-more'
    more.textContent = `+${state.overflow}`
    pillEl.append(' ', more)
  }
  pillEl.title = state.tooltip
  pillEl.classList.remove('hidden')
}

function pushDiaryAppliedRow(frame) {
  if (!newChatDraft) els.activityEmpty?.classList.add('hidden')
  if (!currentTurn) return
  currentTurn.diaryApplied = mergeDiaryAppliedEntries(currentTurn.diaryApplied, frame)
  renderTurnDiaryPill(currentTurn)
}

function diaryUnsupportedByCompanion() {
  return connected && companionHelloReceived && !diarySupported
}

function diaryCanMutate() {
  return connected && (!companionHelloReceived || diarySupported)
}

function setDiaryBusy(nextBusy) {
  if (diaryBusyTimer !== null) {
    clearTimeout(diaryBusyTimer)
    diaryBusyTimer = null
  }
  diaryBusy = nextBusy === true
  if (!diaryBusy) return
  diaryBusyTimer = setTimeout(() => {
    diaryBusyTimer = null
    const wasAwaitingEditor = diaryEditorAwaitingSave
    diaryBusy = false
    diaryEditorAwaitingSave = false
    diarySuggestPendingIds.clear()
    const message = 'The companion did not respond. Restart the companion if it is running an older version.'
    if (wasAwaitingEditor && !els.diaryModal.classList.contains('hidden') && diaryEditorOpen) {
      showDiaryEditorError(message)
    } else {
      toast('The companion did not respond to the Diary request. Try restarting the companion.')
    }
    if (!els.diaryModal.classList.contains('hidden')) renderDiaryModal()
    renderDiarySuggestCard()
  }, DIARY_REQUEST_TIMEOUT_MS)
}

function applyDiarySnapshot(value) {
  diaryState = normalizeDiarySnapshot(value)
  if (!els.diaryModal.classList.contains('hidden')) renderDiaryModal()
}

function applyDiarySuggestions(value) {
  diarySuggestions = normalizeDiarySuggestions(value)
  for (const id of [...diarySuggestPendingIds]) {
    if (!diarySuggestions.some(item => item.id === id)) diarySuggestPendingIds.delete(id)
  }
  for (const id of [...diarySuggestPinnedIds]) {
    if (!diarySuggestions.some(item => item.id === id)) diarySuggestPinnedIds.delete(id)
  }
  if (diarySuggestPendingIds.size === 0 && !diaryEditorAwaitingSave && diaryBusy) {
    setDiaryBusy(false)
  }
  if (diarySuggestEditingId !== null && !diarySuggestions.some(item => item.id === diarySuggestEditingId)) {
    diarySuggestEditingId = null
  }
  renderDiarySuggestCard()
}

function handleDiaryStateFrame(frame) {
  diarySupported = true
  setDiaryBusy(false)
  if (els.diaryEditorSave) els.diaryEditorSave.disabled = !diaryCanMutate()
  const hadPendingSuggestion = diarySuggestPendingIds.size > 0
  diarySuggestPendingIds.clear()
  if (frame.diary) diaryState = normalizeDiarySnapshot(frame.diary)
  if (frame.ok === false) {
    const message = typeof frame.error === 'string' && frame.error.length > 0 ? frame.error : 'Diary request failed'
    if (diaryEditorAwaitingSave && !els.diaryModal.classList.contains('hidden') && diaryEditorOpen) {
      diaryEditorAwaitingSave = false
      showDiaryEditorError(message)
    } else {
      diaryEditorAwaitingSave = false
      toast(message)
    }
    if (!els.diaryModal.classList.contains('hidden')) renderDiaryModal()
    renderDiarySuggestCard()
    return
  }
  if (diaryEditorAwaitingSave) {
    diaryEditorAwaitingSave = false
    closeDiaryEditor()
    toast('Saved to Diary')
  } else if (hadPendingSuggestion && frame.entry) {
    toast('Saved to Diary')
  }
  if (!els.diaryModal.classList.contains('hidden')) renderDiaryModal()
  renderDiarySuggestCard()
}

function setDiaryEditorScope(scope) {
  diaryEditorScope = scope === 'site' ? 'site' : 'global'
  const isSite = diaryEditorScope === 'site'
  els.diaryScopeGlobal.classList.toggle('active', !isSite)
  els.diaryScopeGlobal.setAttribute('aria-pressed', String(!isSite))
  els.diaryScopeSite.classList.toggle('active', isSite)
  els.diaryScopeSite.setAttribute('aria-pressed', String(isSite))
  els.diarySitesField.classList.toggle('hidden', !isSite)
  els.diaryUseCurrentTab.disabled = !diaryCanMutate() || siteFromTabUrl(currentActiveTabUrl) === null
}

function updateDiaryContentCount() {
  const len = els.diaryFieldContent.value.length
  els.diaryContentCount.textContent = `${len} / ${DIARY_CONTENT_MAX_CHARS}`
}

function showDiaryEditorError(message) {
  if (!message) {
    els.diaryEditorError.textContent = ''
    els.diaryEditorError.classList.add('hidden')
    return
  }
  els.diaryEditorError.textContent = message
  els.diaryEditorError.classList.remove('hidden')
}

function openDiaryEditor(entry = null) {
  diaryEditorOpen = true
  diaryEditingId = entry ? entry.id : null
  diaryEditingEnabled = entry ? entry.enabled !== false : true
  diaryDeleteConfirmId = null
  showDiaryEditorError('')
  setDiaryEditorScope(entry?.scope === 'site' ? 'site' : 'global')
  els.diaryFieldSites.value = entry?.scope === 'site' ? (entry.sites ?? []).join(', ') : ''
  els.diaryFieldTitle.value = entry?.title ?? ''
  els.diaryFieldContent.value = entry?.content ?? ''
  updateDiaryContentCount()
  els.diaryEditorSave.textContent = entry ? 'Save changes' : 'Save'
  els.diaryEditorSave.disabled = !diaryCanMutate() || diaryBusy
  els.diaryEditor.classList.remove('hidden')
  els.diaryEditor.scrollIntoView({ block: 'nearest' })
  setTimeout(() => {
    if (diaryEditorScope === 'site' && els.diaryFieldSites.value.trim().length === 0) {
      els.diaryFieldSites.focus()
    } else {
      els.diaryFieldTitle.focus()
    }
  }, 10)
}

function closeDiaryEditor() {
  diaryEditorOpen = false
  diaryEditingId = null
  diaryEditingEnabled = true
  if (diaryEditorAwaitingSave) {
    diaryEditorAwaitingSave = false
    setDiaryBusy(false)
  }
  showDiaryEditorError('')
  els.diaryEditor.classList.add('hidden')
}

function openDiary() {
  setUtilitiesOpen(false)
  closeModelMenu()
  closeSlashMenu()
  diaryDeleteConfirmId = null
  renderDiaryModal()
  els.diaryModal.classList.remove('hidden')
  logger.log('diary.modal.open', { count: diaryState.entries.length }, 'debug')
  if (connected && diaryCanMutate()) {
    sendFrame({ v: PROTOCOL_VERSION, type: 'diary.list' })
  }
  setTimeout(() => els.diarySearch.focus({ preventScroll: true }), 10)
}

function closeDiary() {
  const hadFocus = els.diaryModal.contains(document.activeElement)
  closeDiaryEditor()
  diaryDeleteConfirmId = null
  els.diaryModal.classList.add('hidden')
  if (hadFocus) els.input.focus({ preventScroll: true })
}

const DIARY_NOTE_TONES = ['amber', 'slate', 'sage', 'plum']

function renderDiaryModal() {
  if (!connected) {
    els.diaryOfflineNote.textContent = 'Connect to the companion to save, edit, or delete entries.'
    els.diaryOfflineNote.classList.remove('hidden')
  } else if (diaryUnsupportedByCompanion()) {
    els.diaryOfflineNote.textContent = 'Restart the companion to use Diary (the running companion predates Diary support).'
    els.diaryOfflineNote.classList.remove('hidden')
  } else {
    els.diaryOfflineNote.classList.add('hidden')
  }
  const canMutate = diaryCanMutate()
  els.diaryAdd.disabled = !canMutate
  els.diaryEditorSave.disabled = !canMutate || diaryBusy
  els.diaryUseCurrentTab.disabled = !canMutate || siteFromTabUrl(currentActiveTabUrl) === null

  for (const button of els.diaryFilters) {
    const active = button.dataset.diaryFilter === diaryFilter
    button.classList.toggle('active', active)
    button.setAttribute('aria-pressed', String(active))
  }

  const filtered = filterDiaryEntries(diaryState.entries, {
    query: els.diarySearch.value,
    scope: diaryFilter,
  })

  els.diaryList.replaceChildren()
  if (filtered.length === 0) {
    els.diaryEmpty.textContent = diaryState.entries.length > 0
      ? 'No matching diary entries.'
      : 'No diary entries yet. Add your email preferences, site workflows, or standing rules here.'
    els.diaryEmpty.classList.remove('hidden')
  } else {
    els.diaryEmpty.classList.add('hidden')
  }

  for (const [index, entry] of filtered.entries()) {
    const card = document.createElement('article')
    card.className = `diary-entry${entry.enabled === false ? ' paused' : ''}`
    card.dataset.diaryId = entry.id
    card.dataset.noteTone = DIARY_NOTE_TONES[index % DIARY_NOTE_TONES.length]
    card.dataset.noteTilt = String(index % 4)

    const tape = document.createElement('span')
    tape.className = 'diary-note-tape'
    tape.setAttribute('aria-hidden', 'true')

    const head = document.createElement('div')
    head.className = 'diary-entry-head'

    const badges = document.createElement('div')
    badges.className = 'diary-entry-badges'

    const scopeBadge = document.createElement('span')
    scopeBadge.className = entry.scope === 'site' ? 'diary-badge diary-badge-site' : 'diary-badge diary-badge-global'
    scopeBadge.textContent = entry.scope === 'site' ? entry.sites.join(', ') : 'Global'
    badges.appendChild(scopeBadge)

    if (entry.enabled === false) {
      const pausedTag = document.createElement('span')
      pausedTag.className = 'diary-tag diary-tag-paused'
      pausedTag.textContent = 'Paused'
      badges.appendChild(pausedTag)
    }

    const titleEl = document.createElement('h3')
    titleEl.className = 'diary-entry-title'
    titleEl.textContent = entry.title

    head.append(badges, titleEl)

    const contentEl = document.createElement('p')
    contentEl.className = 'diary-entry-content'
    contentEl.textContent = entry.content

    const actions = document.createElement('div')
    actions.className = 'diary-entry-actions'

    const editBtn = document.createElement('button')
    editBtn.type = 'button'
    editBtn.className = 'diary-action-btn'
    editBtn.textContent = 'Edit'
    editBtn.disabled = !canMutate || diaryBusy
    editBtn.addEventListener('click', () => {
      openDiaryEditor(entry)
    })

    const toggleBtn = document.createElement('button')
    toggleBtn.type = 'button'
    toggleBtn.className = 'diary-action-btn'
    toggleBtn.textContent = entry.enabled === false ? 'Enable' : 'Pause'
    toggleBtn.disabled = !canMutate || diaryBusy
    toggleBtn.addEventListener('click', () => {
      if (!canMutate) return
      setDiaryBusy(true)
      renderDiaryModal()
      if (!sendFrame({
        v: PROTOCOL_VERSION,
        type: 'diary.update',
        id: entry.id,
        enabled: entry.enabled === false,
      })) {
        setDiaryBusy(false)
        renderDiaryModal()
        toast('Could not send to the companion')
      }
    })

    actions.append(editBtn, toggleBtn)

    if (diaryDeleteConfirmId === entry.id) {
      const confirmBtn = document.createElement('button')
      confirmBtn.type = 'button'
      confirmBtn.className = 'diary-action-btn danger'
      confirmBtn.textContent = 'Confirm delete'
      confirmBtn.disabled = !canMutate || diaryBusy
      confirmBtn.addEventListener('click', () => {
        if (!canMutate) return
        diaryDeleteConfirmId = null
        setDiaryBusy(true)
        renderDiaryModal()
        if (!sendFrame({ v: PROTOCOL_VERSION, type: 'diary.delete', id: entry.id })) {
          setDiaryBusy(false)
          renderDiaryModal()
          toast('Could not send to the companion')
        }
      })

      const cancelBtn = document.createElement('button')
      cancelBtn.type = 'button'
      cancelBtn.className = 'diary-action-btn'
      cancelBtn.textContent = 'Cancel'
      cancelBtn.addEventListener('click', () => {
        diaryDeleteConfirmId = null
        renderDiaryModal()
      })
      actions.append(confirmBtn, cancelBtn)
    } else {
      const deleteBtn = document.createElement('button')
      deleteBtn.type = 'button'
      deleteBtn.className = 'diary-action-btn danger-text'
      deleteBtn.textContent = 'Delete'
      deleteBtn.disabled = !canMutate || diaryBusy
      deleteBtn.addEventListener('click', () => {
        diaryDeleteConfirmId = entry.id
        renderDiaryModal()
      })
      actions.appendChild(deleteBtn)
    }

    card.append(tape, head, contentEl, actions)
    els.diaryList.appendChild(card)
  }

  els.diaryClearSuppressed.classList.toggle('hidden', diaryState.suppressedCount === 0)
  els.diaryClearSuppressed.disabled = !canMutate || diaryBusy
}

function renderDiarySuggestCard() {
  const card = els.diarySuggestCard
  if (!card) return
  if (diarySuggestions.length === 0 || confirmRequest !== null) {
    card.replaceChildren()
    card.classList.add('hidden')
    return
  }

  card.replaceChildren()

  if (diarySuggestions.length > 1) {
    const head = document.createElement('div')
    head.className = 'diary-suggest-head'

    const heading = document.createElement('span')
    heading.className = 'diary-suggest-badge'
    heading.textContent = `Diary · ${diarySuggestions.length} suggestions`

    const dismissAll = document.createElement('button')
    dismissAll.type = 'button'
    dismissAll.className = 'diary-suggest-close'
    dismissAll.textContent = '×'
    dismissAll.title = 'Dismiss all diary suggestions'
    dismissAll.setAttribute('aria-label', 'Dismiss all diary suggestions')
    dismissAll.addEventListener('click', () => {
      if (!connected) {
        toast('Not connected to the companion')
        return
      }
      if (diaryUnsupportedByCompanion()) {
        toast('Restart the companion to use Diary (the running companion predates Diary support).')
        return
      }
      diarySuggestEditingId = null
      diarySuggestPendingIds.clear()
      diarySuggestPinnedIds.clear()
      if (!sendFrame({ v: PROTOCOL_VERSION, type: 'diary.suggestion.dismiss', all: true })) {
        toast('Could not send to the companion')
      }
    })

    head.append(heading, dismissAll)
    card.appendChild(head)
  }

  const canMutate = diaryCanMutate()

  for (const sug of diarySuggestions) {
    const pending = diarySuggestPendingIds.has(sug.id)
    const row = document.createElement('div')
    row.className = 'diary-suggest-item'
    row.classList.toggle('pinned', diarySuggestPinnedIds.has(sug.id))
    row.dataset.suggestionId = sug.id

    if (diarySuggestEditingId === sug.id) {
      let editScope = sug.scope === 'site' ? 'site' : 'global'
      const form = document.createElement('div')
      form.className = 'diary-suggest-edit'

      const scopeRow = document.createElement('div')
      scopeRow.className = 'diary-scope-toggle'
      const globalBtn = document.createElement('button')
      globalBtn.type = 'button'
      globalBtn.textContent = 'Global'
      const siteBtn = document.createElement('button')
      siteBtn.type = 'button'
      siteBtn.textContent = 'Specific site(s)'

      const sitesInput = document.createElement('input')
      sitesInput.type = 'text'
      sitesInput.className = 'diary-suggest-input'
      sitesInput.placeholder = 'kimi.ai, chat.kimi.ai'
      sitesInput.value = (sug.sites ?? []).join(', ')
      sitesInput.setAttribute('aria-label', 'Suggestion websites')

      const syncScope = nextScope => {
        editScope = nextScope
        globalBtn.classList.toggle('active', nextScope === 'global')
        siteBtn.classList.toggle('active', nextScope === 'site')
        sitesInput.classList.toggle('hidden', nextScope !== 'site')
      }
      globalBtn.addEventListener('click', () => syncScope('global'))
      siteBtn.addEventListener('click', () => syncScope('site'))
      scopeRow.append(globalBtn, siteBtn)

      const titleInput = document.createElement('input')
      titleInput.type = 'text'
      titleInput.className = 'diary-suggest-input'
      titleInput.maxLength = 80
      titleInput.value = sug.title
      titleInput.placeholder = 'Title'
      titleInput.setAttribute('aria-label', 'Suggestion title')

      const contentInput = document.createElement('textarea')
      contentInput.className = 'diary-suggest-textarea'
      contentInput.rows = 2
      contentInput.maxLength = DIARY_CONTENT_MAX_CHARS
      contentInput.value = sug.content
      contentInput.placeholder = 'Instructions or note'
      contentInput.setAttribute('aria-label', 'Suggestion note')

      const errEl = document.createElement('p')
      errEl.className = 'diary-editor-error hidden'

      const actions = document.createElement('div')
      actions.className = 'diary-suggest-actions'

      const saveBtn = document.createElement('button')
      saveBtn.type = 'button'
      saveBtn.className = 'primary diary-suggest-btn'
      saveBtn.textContent = 'Save'
      saveBtn.disabled = !canMutate || pending

      const cancelBtn = document.createElement('button')
      cancelBtn.type = 'button'
      cancelBtn.className = 'secondary diary-suggest-btn'
      cancelBtn.textContent = 'Cancel'
      cancelBtn.disabled = pending
      cancelBtn.addEventListener('click', () => {
        diarySuggestEditingId = null
        renderDiarySuggestCard()
      })

      saveBtn.addEventListener('click', () => {
        if (!connected) {
          toast('Not connected to the companion')
          return
        }
        if (diaryUnsupportedByCompanion()) {
          errEl.textContent = 'Restart the companion to use Diary (the running companion predates Diary support).'
          errEl.classList.remove('hidden')
          return
        }
        let sites = []
        if (editScope === 'site') {
          const parsed = parseSitesInput(sitesInput.value)
          if (parsed.invalid.length > 0) {
            errEl.textContent = `Invalid website: ${parsed.invalid.slice(0, 3).join(', ')}`
            errEl.classList.remove('hidden')
            return
          }
          if (parsed.tooMany || parsed.sites.length === 0) {
            errEl.textContent = parsed.tooMany ? 'At most 5 websites allowed.' : 'Enter at least one valid website domain.'
            errEl.classList.remove('hidden')
            return
          }
          sites = parsed.sites
        }
        const title = titleInput.value.trim()
        const content = contentInput.value.trim()
        if (!title || !content) {
          errEl.textContent = 'Title and note text are required.'
          errEl.classList.remove('hidden')
          return
        }
        errEl.classList.add('hidden')
        diarySuggestPendingIds.add(sug.id)
        const prevEditingId = diarySuggestEditingId
        diarySuggestEditingId = null
        setDiaryBusy(true)
        renderDiarySuggestCard()
        if (!sendFrame({
          v: PROTOCOL_VERSION,
          type: 'diary.suggestion.accept',
          id: sug.id,
          scope: editScope,
          sites,
          title,
          content,
        })) {
          diarySuggestPendingIds.delete(sug.id)
          diarySuggestEditingId = prevEditingId
          setDiaryBusy(false)
          renderDiarySuggestCard()
          toast('Could not send to the companion')
        }
      })

      syncScope(editScope)
      actions.append(cancelBtn, saveBtn)
      form.append(scopeRow, sitesInput, titleInput, contentInput, errEl, actions)
      row.appendChild(form)
      card.appendChild(row)
      continue
    }

    const summary = document.createElement('div')
    summary.className = 'diary-suggest-summary'

    const main = document.createElement('div')
    main.className = 'diary-suggest-main'
    main.title = 'Hover or click to view note'
    main.addEventListener('click', () => {
      if (diarySuggestPinnedIds.has(sug.id)) {
        diarySuggestPinnedIds.delete(sug.id)
        row.classList.remove('pinned')
      } else {
        diarySuggestPinnedIds.add(sug.id)
        row.classList.add('pinned')
      }
    })

    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    icon.setAttribute('class', 'icon diary-suggest-icon')
    icon.setAttribute('aria-hidden', 'true')
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use')
    use.setAttribute('href', '#icon-diary')
    icon.appendChild(use)

    const titleEl = document.createElement('span')
    titleEl.className = 'diary-suggest-title'
    titleEl.textContent = sug.title
    titleEl.title = sug.title

    const scopeEl = document.createElement('span')
    scopeEl.className = 'diary-suggest-scope'
    const scopeText = sug.scope === 'site' ? sug.sites.join(', ') : 'Global'
    scopeEl.textContent = sug.action === 'update' ? `${scopeText} · Update` : scopeText

    main.append(icon, titleEl, scopeEl)

    const quick = document.createElement('div')
    quick.className = 'diary-suggest-quick'

    const saveBtn = document.createElement('button')
    saveBtn.type = 'button'
    saveBtn.className = 'primary diary-suggest-save'
    saveBtn.textContent = sug.action === 'update' ? 'Update' : 'Save'
    saveBtn.disabled = !canMutate || pending
    saveBtn.addEventListener('click', event => {
      event.stopPropagation()
      if (!connected) {
        toast('Not connected to the companion')
        return
      }
      if (diaryUnsupportedByCompanion()) {
        toast('Restart the companion to use Diary (the running companion predates Diary support).')
        return
      }
      diarySuggestPendingIds.add(sug.id)
      setDiaryBusy(true)
      renderDiarySuggestCard()
      if (!sendFrame({ v: PROTOCOL_VERSION, type: 'diary.suggestion.accept', id: sug.id })) {
        diarySuggestPendingIds.delete(sug.id)
        setDiaryBusy(false)
        renderDiarySuggestCard()
        toast('Could not send to the companion')
      }
    })

    const dismissBtn = document.createElement('button')
    dismissBtn.type = 'button'
    dismissBtn.className = 'diary-suggest-dismiss'
    dismissBtn.textContent = '×'
    dismissBtn.title = 'Dismiss suggestion'
    dismissBtn.setAttribute('aria-label', 'Dismiss suggestion')
    dismissBtn.disabled = !canMutate || pending
    dismissBtn.addEventListener('click', event => {
      event.stopPropagation()
      if (!connected) {
        toast('Not connected to the companion')
        return
      }
      if (diaryUnsupportedByCompanion()) {
        toast('Restart the companion to use Diary (the running companion predates Diary support).')
        return
      }
      diarySuggestPendingIds.add(sug.id)
      setDiaryBusy(true)
      renderDiarySuggestCard()
      if (!sendFrame({ v: PROTOCOL_VERSION, type: 'diary.suggestion.dismiss', id: sug.id })) {
        diarySuggestPendingIds.delete(sug.id)
        setDiaryBusy(false)
        renderDiarySuggestCard()
        toast('Could not send to the companion')
      }
    })

    quick.append(saveBtn, dismissBtn)
    summary.append(main, quick)

    const detailsWrap = document.createElement('div')
    detailsWrap.className = 'diary-suggest-details-wrap'
    const details = document.createElement('div')
    details.className = 'diary-suggest-details'

    const contentEl = document.createElement('p')
    contentEl.className = 'diary-suggest-content'
    contentEl.textContent = sug.content
    details.appendChild(contentEl)

    if (sug.action === 'update' && sug.previousEntry) {
      const prevEl = document.createElement('p')
      prevEl.className = 'diary-suggest-prev'
      prevEl.textContent = `Replaces: ${sug.previousEntry.title} — ${sug.previousEntry.content}`
      details.appendChild(prevEl)
    }

    const actions = document.createElement('div')
    actions.className = 'diary-suggest-actions'

    const editBtn = document.createElement('button')
    editBtn.type = 'button'
    editBtn.className = 'secondary diary-suggest-edit-btn'
    editBtn.textContent = 'Edit'
    editBtn.disabled = pending
    editBtn.addEventListener('click', event => {
      event.stopPropagation()
      diarySuggestEditingId = sug.id
      renderDiarySuggestCard()
    })

    actions.appendChild(editBtn)
    details.appendChild(actions)
    detailsWrap.appendChild(details)

    row.append(summary, detailsWrap)
    card.appendChild(row)
  }

  card.classList.remove('hidden')
}

/* ------------------------------------------------------------------ */
/* debug log stats and export (inside Settings)                        */
/* ------------------------------------------------------------------ */

/** @param {Record<string, any> | null} stats */
function renderLogStats(stats) {
  currentLogStats = stats ?? null
  if (stats?.path) currentLogPath = stats.path
  if (!stats) {
    els.logStats.textContent = 'Waiting for the companion…'
    els.logSignals.replaceChildren()
    return
  }
  const lines = [
    `run:        ${stats.runId ?? '?'}`,
    `path:       ${stats.path ?? '?'}`,
    `events:     ${stats.events ?? 0}    screenshots: ${stats.screenshots ?? 0}    turns: ${stats.turns ?? 0}`,
    `warnings:   ${stats.warnings ?? 0}    errors: ${stats.errors ?? 0}    signals: ${stats.signals ?? 0}`,
    `size:       ${formatBytes(stats.bytes ?? 0)}`,
    `session:    ${stats.sessionId ?? '—'}`,
    `model:      ${stats.meta?.provider ?? '—'} / ${stats.meta?.model ?? '—'}`,
    `extension:  ${stats.context?.extensionVersion ?? '—'}   ${stats.context?.platform ?? ''}`,
  ]
  els.logStats.textContent = lines.join('\n')

  els.logSignals.replaceChildren()
  const signals = Array.isArray(stats.recentSignals) ? stats.recentSignals : []
  if (signals.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'log-signal info'
    empty.textContent = 'No recent warnings or errors.'
    els.logSignals.appendChild(empty)
    return
  }
  for (const signal of signals) {
    const row = document.createElement('div')
    row.className = `log-signal ${signal.severity ?? 'info'}`
    row.textContent = `${String(signal.severity ?? 'info').toUpperCase()} ${signal.code ?? 'signal'}: ${signal.message ?? ''}`
    els.logSignals.appendChild(row)
  }
}

/** @param {Record<string, any>} frame */
function handleSummaryResult(frame) {
  const summary = typeof frame.summary === 'string' ? frame.summary : ''
  if (frame.stats) renderLogStats(frame.stats)
  logger.log('log.summary.result', { chars: summary.length }, 'info')
  if (copySummaryRequested) copySummaryRequested = false
  if (summary.length === 0) {
    toast('The summary is empty')
    return
  }
  void copyText(summary).then(copied => {
    toast(copied ? 'Summary copied to clipboard' : 'Could not copy the summary')
  })
}

/** @param {Record<string, any>} frame */
function handleExportResult(frame) {
  els.logExport.disabled = false
  if (frame.ok !== true) {
    const message = frame.error?.message ?? frame.message ?? 'unknown export error'
    toast(`Export failed: ${message}`)
    logger.log('log.export.error', { message }, 'error')
    return
  }
  if (frame.stats) renderLogStats(frame.stats)
  if (typeof frame.path === 'string' && frame.path.length > 0) currentLogPath = frame.path
  if (frame.inline === true && typeof frame.base64 === 'string' && frame.base64.length > 0) {
    downloadBase64(frame.filename, frame.base64)
    toast(`Downloaded ${frame.filename} (${formatBytes(frame.sizeBytes)})`)
  } else {
    toast(`Bundle written to ${currentLogPath || 'the companion log directory'}`)
  }
  logger.log('log.export.result', {
    ok: true,
    inline: frame.inline === true,
    filename: frame.filename,
    sizeBytes: frame.sizeBytes,
    path: frame.path,
    contents: Array.isArray(frame.contents) ? frame.contents.length : undefined,
  }, 'info')
}

function exportLog() {
  if (!connected) {
    toast('Companion offline — start it with npm run dev and reconnect')
    return
  }
  const includeScreenshots = els.logIncludeScreenshots.checked
  const includeSession = els.logIncludeSession.checked
  els.logExport.disabled = true
  const sent = sendFrame({
    v: PROTOCOL_VERSION,
    type: 'log.export',
    includeScreenshots,
    includeSession,
    requestId: `export-${Date.now()}`,
  })
  if (!sent) {
    els.logExport.disabled = false
    return
  }
  logger.log('log.export.request', { includeScreenshots, includeSession }, 'info')
  toast('Building debug bundle…')
}

function copySummary() {
  if (!connected) {
    toast('Companion offline — start it with npm run dev and reconnect')
    return
  }
  copySummaryRequested = true
  logger.log('log.summary.request', {}, 'info')
  toast('Preparing summary…')
  sendFrame({ v: PROTOCOL_VERSION, type: 'log.summary' })
}

function copyLogPath() {
  const path = currentLogPath || currentLogStats?.path || ''
  if (!path) {
    toast('No log path yet')
    return
  }
  void copyText(path).then(copied => toast(copied ? 'Logs path copied' : 'Could not copy the path'))
}

/** @param {string} filename @param {string} base64 */
function downloadBase64(filename, base64) {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  const blob = new Blob([bytes], { type: 'application/zip' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/** @param {string} text @returns {Promise<boolean>} */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    try {
      const area = document.createElement('textarea')
      area.value = text
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      const ok = document.execCommand('copy')
      area.remove()
      return ok
    } catch {
      return false
    }
  }
}

/* ------------------------------------------------------------------ */
/* events                                                              */
/* ------------------------------------------------------------------ */

function flashSettingsStatus(text, isError = false) {
  if (!els.settingsStatus) return
  els.settingsStatus.textContent = text
  els.settingsStatus.classList.toggle('error', isError)
  clearTimeout(settingsStatusTimer)
  settingsStatusTimer = setTimeout(() => {
    if (els.settingsStatus) {
      els.settingsStatus.textContent = ''
      els.settingsStatus.classList.remove('error')
    }
    settingsStatusTimer = null
  }, 1_800)
}

function autosaveAdvancedSettings({ showEmptyTokenError = true } = {}) {
  const url = els.settingUrl.value.trim()
  const token = els.settingToken.value.trim()
  const width = Number(els.settingWidth.value)
  const quality = Number(els.settingQuality.value)
  if (!/^wss?:\/\//u.test(url)) {
    flashSettingsStatus('Bridge URL must start with ws:// or wss://', true)
    return false
  }
  if (token.length === 0) {
    if (showEmptyTokenError) flashSettingsStatus('Paste the pairing token printed by npm run dev', true)
    return false
  }
  if (!Number.isFinite(width) || width < 640 || width > 2048) {
    flashSettingsStatus('Capture width must be 640–2048', true)
    return false
  }
  if (!Number.isFinite(quality) || quality < 40 || quality > 90) {
    flashSettingsStatus('JPEG quality must be 40–90', true)
    return false
  }
  const roundedWidth = Math.round(width)
  const roundedQuality = Math.round(quality)
  const reconnectNeeded = settings.bridgeUrl !== url || settings.token !== token
  if (!reconnectNeeded && settings.captureWidth === roundedWidth && settings.quality === roundedQuality) {
    return true
  }
  if (reconnectNeeded && busy) {
    flashSettingsStatus('Finish the current turn before reconnecting', true)
    return false
  }
  settings = {
    ...settings,
    bridgeUrl: url,
    token,
    captureWidth: roundedWidth,
    quality: roundedQuality,
  }
  logger.log('settings.autosave', {
    bridgeUrl: url,
    captureWidth: settings.captureWidth,
    quality: settings.quality,
    tokenLength: token.length,
    reconnectNeeded,
  }, 'info')
  logger.setContext(clientContext())
  void saveSettings()
  flashSettingsStatus('Saved')
  if (reconnectNeeded || !connected) connect()
  return true
}

function scheduleAdvancedAutosave() {
  clearTimeout(settingsAutosaveTimer)
  settingsAutosaveTimer = setTimeout(() => {
    settingsAutosaveTimer = null
    autosaveAdvancedSettings({ showEmptyTokenError: false })
  }, 450)
}

function syncCompanionToggle(key, value) {
  if (connected) {
    sentCompanionSettings[key] = value
    sendFrame({ v: PROTOCOL_VERSION, type: 'settings.update', [key]: value })
    flashSettingsStatus('Saved')
  } else {
    flashSettingsStatus('Connect to save')
  }
}

els.settingConfirmIrreversible.addEventListener('change', () => {
  syncCompanionToggle('confirmIrreversible', els.settingConfirmIrreversible.checked)
})
els.settingWatchAutoSteer?.addEventListener('change', () => {
  syncCompanionToggle('watchAutoSteer', els.settingWatchAutoSteer.checked)
})
els.settingDiaryAutoSuggest?.addEventListener('change', () => {
  syncCompanionToggle('diaryAutoSuggest', els.settingDiaryAutoSuggest.checked)
})
els.settingAutoCapture.addEventListener('change', () => {
  settings = { ...settings, autoCapture: els.settingAutoCapture.checked }
  void saveSettings()
  flashSettingsStatus('Saved')
})
els.settingVerboseActivity?.addEventListener('click', event => {
  const button = event.target.closest('[data-verbose]')
  if (!button) return
  const verbose = button.dataset.verbose === 'true'
  if (verbose === isVerboseActivity()) return
  settings = { ...settings, verboseActivity: verbose }
  applyVerboseActivityMode()
  void saveSettings()
  flashSettingsStatus('Saved')
})
for (const input of [els.settingUrl, els.settingToken, els.settingWidth, els.settingQuality]) {
  input?.addEventListener('input', scheduleAdvancedAutosave)
  input?.addEventListener('change', () => {
    clearTimeout(settingsAutosaveTimer)
    settingsAutosaveTimer = null
    autosaveAdvancedSettings({ showEmptyTokenError: true })
  })
}

populateProviderPresets()
els.providerBaseUrlPreset?.addEventListener('change', () => {
  syncProviderBaseUrlField({ focusCustom: true })
})
els.providerAdd?.addEventListener('click', () => {
  if (!els.providerForm) return
  setProviderFormOpen(els.providerForm.classList.contains('hidden'))
  if (els.providerForm.classList.contains('hidden')) renderProviders()
})
els.providerCancel?.addEventListener('click', () => {
  setProviderFormOpen(false)
  renderProviders()
})
els.providerSave?.addEventListener('click', () => {
  void handleAddProvider()
})
for (const input of [els.providerName, els.providerBaseUrl, els.providerApiKey]) {
  input?.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault()
      void handleAddProvider()
    }
  })
}

els.testCapture.addEventListener('click', async () => {
  clearToast()
  logger.log('testCapture.start', {}, 'info')
  try {
    const result = await testCapture(settings)
    const src = imageDataUrl(cleanImageFor(result.image) ?? result.image)
    if (src) openImage(src)
    logger.log('testCapture.result', {
      width: result.image.width,
      height: result.image.height,
      bytes: result.image.bytes,
      captureMs: result.captureMs,
      encodeMs: result.encodeMs,
      totalMs: result.totalMs,
    }, 'info')
    toast(`Captured ${result.image.width}×${result.image.height} in ${result.captureMs + result.encodeMs}ms`)
  } catch (error) {
    logger.log('testCapture.error', { message: errorMessage(error) }, 'error')
    toast(errorMessage(error))
  }
})

function clearToast() {
  clearTimeout(toastTimer)
  els.toast.classList.add('hidden')
}

els.settings.addEventListener('click', openSettings)
els.confirmApprove.addEventListener('click', () => sendConfirmation('approve'))
els.confirmDeny.addEventListener('click', () => sendConfirmation('deny'))
els.settingsClose.addEventListener('click', closeSettings)
els.settingsDebugLog?.addEventListener('toggle', () => {
  if (!els.settingsDebugLog.open) return
  logger.log('log.section.open', {}, 'debug')
  if (!connected) {
    els.logStats.textContent = 'Companion offline. Start it with npm run dev, then reconnect to export logs.'
    els.logSignals.replaceChildren()
    return
  }
  els.logStats.textContent = 'Requesting log stats…'
  els.logSignals.replaceChildren()
  sendFrame({ v: PROTOCOL_VERSION, type: 'log.stats' })
})
els.diary.addEventListener('click', openDiary)
els.diaryClose.addEventListener('click', closeDiary)
els.diaryModal.addEventListener('click', event => {
  if (event.target === els.diaryModal) closeDiary()
})
els.diarySearch.addEventListener('input', () => renderDiaryModal())
for (const button of els.diaryFilters) {
  button.addEventListener('click', () => {
    diaryFilter = button.dataset.diaryFilter ?? 'all'
    renderDiaryModal()
  })
}
els.diaryAdd.addEventListener('click', () => openDiaryEditor(null))
els.diaryScopeGlobal.addEventListener('click', () => setDiaryEditorScope('global'))
els.diaryScopeSite.addEventListener('click', () => setDiaryEditorScope('site'))
els.diaryUseCurrentTab.addEventListener('click', () => {
  const host = siteFromTabUrl(currentActiveTabUrl)
  if (host === null) return
  const existing = parseSitesInput(els.diaryFieldSites.value).sites
  if (existing.includes(host)) return
  els.diaryFieldSites.value = existing.length > 0 ? `${existing.join(', ')}, ${host}` : host
  showDiaryEditorError('')
})
els.diaryFieldContent.addEventListener('input', updateDiaryContentCount)
els.diaryEditorCancel.addEventListener('click', closeDiaryEditor)
els.diaryEditor.addEventListener('submit', event => {
  event.preventDefault()
  if (!connected) {
    showDiaryEditorError('Connect to the companion before saving.')
    return
  }
  if (diaryUnsupportedByCompanion()) {
    showDiaryEditorError('Restart the companion to use Diary (the running companion predates Diary support).')
    return
  }
  if (diaryBusy) return
  let sites = []
  if (diaryEditorScope === 'site') {
    const parsedSites = parseSitesInput(els.diaryFieldSites.value)
    if (parsedSites.invalid.length > 0) {
      showDiaryEditorError(`Invalid website domain${parsedSites.invalid.length === 1 ? '' : 's'}: ${parsedSites.invalid.slice(0, 3).join(', ')}.`)
      return
    }
    if (parsedSites.tooMany) {
      showDiaryEditorError('At most 5 websites are allowed per diary entry.')
      return
    }
    if (parsedSites.sites.length === 0) {
      showDiaryEditorError('Enter at least one valid website domain (for example, kimi.ai).')
      return
    }
    sites = parsedSites.sites
  }
  const title = els.diaryFieldTitle.value.trim()
  if (title.length === 0) {
    showDiaryEditorError('Title is required.')
    return
  }
  const content = els.diaryFieldContent.value.trim()
  if (content.length === 0) {
    showDiaryEditorError('Note text is required.')
    return
  }
  showDiaryEditorError('')
  setDiaryBusy(true)
  diaryEditorAwaitingSave = true
  els.diaryEditorSave.disabled = true
  const frame = diaryEditingId !== null
    ? {
      v: PROTOCOL_VERSION,
      type: 'diary.update',
      id: diaryEditingId,
      scope: diaryEditorScope,
      sites,
      title,
      content,
      enabled: diaryEditingEnabled,
    }
    : {
      v: PROTOCOL_VERSION,
      type: 'diary.create',
      scope: diaryEditorScope,
      sites,
      title,
      content,
    }
  if (!sendFrame(frame)) {
    setDiaryBusy(false)
    diaryEditorAwaitingSave = false
    els.diaryEditorSave.disabled = !diaryCanMutate()
    showDiaryEditorError('Could not send to the companion. Check that the companion is running.')
  }
})
els.diaryClearSuppressed.addEventListener('click', () => {
  if (!diaryCanMutate() || diaryBusy) return
  setDiaryBusy(true)
  renderDiaryModal()
  if (!sendFrame({ v: PROTOCOL_VERSION, type: 'diary.suppressed.clear' })) {
    setDiaryBusy(false)
    renderDiaryModal()
    toast('Could not send to the companion')
    return
  }
  toast('Cleared dismissed suggestion history')
})
els.logExport.addEventListener('click', exportLog)
els.logCopySummary.addEventListener('click', copySummary)
els.logCopyPath.addEventListener('click', copyLogPath)
els.history.addEventListener('click', openHistory)
els.recentSessionsAll.addEventListener('click', openHistory)
els.historyClose.addEventListener('click', closeHistory)
els.historyCurrent.addEventListener('click', closeHistory)
els.historySearch.addEventListener('input', renderHistory)
els.historyModal.addEventListener('click', event => {
  if (event.target === els.historyModal) closeHistory()
})
els.composerModel.addEventListener('click', () => {
  if (els.modelMenu.classList.contains('hidden')) openModelMenu()
  else closeModelMenu()
})
els.modelMenuClose?.addEventListener('click', () => closeModelMenu({ focusComposer: true }))
els.modelEffortToggle?.addEventListener('click', () => {
  if (els.modelEffortToggle.disabled) return
  modelEffortOpen = !modelEffortOpen
  syncModelEffortPanelVisibility()
})
els.modelSearch.addEventListener('input', renderModelMenu)
els.modelSearch.addEventListener('keydown', event => {
  if (event.key === 'Enter') {
    event.preventDefault()
    els.modelMenuList.querySelector('.model-menu-item')?.click()
  }
})
els.mic.addEventListener('click', toggleDictation)
els.marathonModeCancel.addEventListener('click', () => {
  if (!marathonState.enabled) return
  if (!connected) {
    toast('Not connected to the companion')
    return
  }
  if (sendFrame({ v: PROTOCOL_VERSION, type: 'marathon.set', enabled: false })) {
    logger.log('ui.marathon.cancel', {}, 'info')
  }
  els.input.focus({ preventScroll: true })
})
els.input.addEventListener('paste', event => {
  const files = [...(event.clipboardData?.items ?? [])]
    .filter(item => item.kind === 'file')
    .map(item => item.getAsFile())
    .filter(file => file && file.type.startsWith('image/'))
  if (files.length === 0) return
  event.preventDefault()
  void addImages(files)
})
els.activityLog.addEventListener('scroll', updatePromptRail, { passive: true })
els.utilitiesToggle?.addEventListener('click', () => {
  if (!els.app.classList.contains('chat-open')) return
  setUtilitiesOpen(!els.app.classList.contains('utilities-open'))
})
document.addEventListener('click', event => {
  if (els.app.classList.contains('utilities-open') && !els.topbar?.contains(event.target)) {
    setUtilitiesOpen(false)
  }
  // A click that runs a slash command may open the model picker, so the
  // palette itself must not count as an outside click. Dismissing the picker
  // from outside hands focus back to the composer instead of dropping it.
  const outsideModelMenu = !els.modelMenu.contains(event.target)
    && !els.composerModel.contains(event.target)
    && !els.slashMenu.contains(event.target)
  if (outsideModelMenu && !els.modelMenu.classList.contains('hidden')) {
    closeModelMenu({ focusComposer: true })
  }
  if (slashMenuOpen && !els.slashMenu.contains(event.target) && event.target !== els.input) closeSlashMenu()
})
els.imageClose.addEventListener('click', closeImage)
els.imageModal.addEventListener('click', event => {
  if (event.target === els.imageModal) closeImage()
})
els.disclaimerDismiss.addEventListener('click', dismissDisclaimer)
els.disclaimer.addEventListener('cancel', event => {
  // Escape while the disclaimer is open should only close the disclaimer.
  event.preventDefault()
  dismissDisclaimer()
})
els.settingsModal.addEventListener('click', event => {
  if (event.target === els.settingsModal) closeSettings()
})

els.bannerAction.addEventListener('click', () => {
  const action = bannerAction
  hideBanner()
  action()
})
els.updateNoticeDismiss.addEventListener('click', () => {
  const key = els.updateNotice.dataset.noticeKey
  if (key) {
    updateNoticePrefs.dismissed = key
    saveUpdateNoticePrefs()
  }
  els.updateNotice.classList.add('hidden')
})
els.settingsCheckUpdate?.addEventListener('click', () => {
  const actionState = settingsUpdateAction(updateStatus, { connected, requesting: updateActionPending })
  if (actionState.disabled) return
  if (connected && companionHelloReceived && !manualUpdateSupported) {
    updateActionFeedback = 'Restart the companion to check for updates (the running companion predates manual updates).'
    updateActionFeedbackTone = 'error'
    renderSettingsAbout()
    return
  }
  setUpdateActionPending(true)
  updateActionFeedback = ''
  renderSettingsAbout()
  const type = actionState.action === 'install' ? 'update.install' : 'update.check'
  if (!sendFrame({ v: PROTOCOL_VERSION, type })) {
    setUpdateActionPending(false)
    updateActionFeedback = 'Could not reach companion.'
    updateActionFeedbackTone = 'error'
    renderSettingsAbout()
  }
})

els.newChat.addEventListener('click', () => {
  if (newChat()) pulseNewChat()
})
els.backHome.addEventListener('click', newChat)
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return
  if (connected) newChat()
  else newChatOnNextConnect = true
})
els.stop.addEventListener('click', () => {
  steeringMessageId = null
  stopTurn()
})

els.composerShell?.addEventListener('pointerenter', handleComposerAuraPointer)
els.composerShell?.addEventListener('pointermove', handleComposerAuraPointer)
els.composerShell?.addEventListener('pointerleave', () => {
  interactiveAura.hovering = false
})

els.input.addEventListener('focus', () => {
  syncComposerFocusAura()
})
els.input.addEventListener('input', event => {
  resizeInput()
  renderSlashMenu()
  pulseInteractiveTyping(0.72)
  if (event.isTrusted) stopDictation()
})
els.input.addEventListener('blur', () => {
  closeSlashMenu()
  syncComposerFocusAura()
})
els.input.addEventListener('keyup', event => {
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'ArrowUp' || event.key === 'ArrowDown' || event.key === 'Home' || event.key === 'End') {
    pulseInteractiveTyping(0.28)
  }
})
els.input.addEventListener('mouseup', () => {
  if (document.activeElement === els.input) pulseInteractiveTyping(0.25)
})
els.input.addEventListener('keydown', event => {
  // Enter during IME composition confirms the candidate, not the draft.
  if (event.isComposing) return
  if (!event.metaKey && !event.ctrlKey && !event.altKey && (event.key.length === 1 || event.key === 'Backspace' || event.key === 'Delete')) {
    pulseInteractiveTyping(0.42)
  }
  if (slashMenuOpen) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      moveSlashSelection(event.key === 'ArrowDown' ? 1 : -1)
      return
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) {
      event.preventDefault()
      executeSlashCommand(slashMenuMatches[slashMenuIndex])
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeSlashMenu()
      return
    }
  }
  // Terminal-style recall: only at the start/end of the draft (or when empty),
  // so ordinary multi-line caret movement is untouched.
  if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
    && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
    const value = els.input.value
    const atStart = els.input.selectionStart === 0 && els.input.selectionEnd === 0
    const atEnd = els.input.selectionStart === value.length && els.input.selectionEnd === value.length
    if (value.length === 0 || atStart || atEnd) {
      const recalled = event.key === 'ArrowUp' ? promptHistory.previous(value) : promptHistory.next()
      if (recalled !== undefined) {
        event.preventDefault()
        els.input.value = recalled
        const caret = event.key === 'ArrowUp' ? 0 : recalled.length
        els.input.setSelectionRange?.(caret, caret)
        return
      }
    }
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault()
    sendMessage()
  }
})
document.getElementById('composer').addEventListener('submit', event => {
  event.preventDefault()
  sendMessage()
})

document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    if (els.disclaimer.open) {
      event.preventDefault()
      dismissDisclaimer()
    } else if (slashMenuOpen) closeSlashMenu()
    else if (!els.modelMenu.classList.contains('hidden')) closeModelMenu({ focusComposer: true })
    else if (!els.imageModal.classList.contains('hidden')) closeImage()
    else if (!els.historyModal.classList.contains('hidden')) closeHistory()
    else if (!els.diaryModal.classList.contains('hidden')) {
      if (diaryEditorOpen) closeDiaryEditor()
      else closeDiary()
    }
    else if (!els.settingsModal.classList.contains('hidden')) closeSettings()
    else if (els.app.classList.contains('utilities-open')) {
      setUtilitiesOpen(false)
      if (els.topbar?.contains(document.activeElement)) els.utilitiesToggle?.blur()
    }
  }
})

window.addEventListener('beforeunload', () => {
  if (stopping || conversationStopped) archiveCurrentConversation({ immediate: true })
  else if (historySaveTimer !== null) persistHistory(true)
  stopDictation()
  manualDisconnect = true
  try {
    ws?.close()
  } catch {
    // ignore
  }
})

chrome.tabs.onActivated.addListener(() => scheduleTabRefresh())
chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (tab.active && (changeInfo.title !== undefined || changeInfo.url !== undefined || changeInfo.status !== undefined)) scheduleTabRefresh()
})
chrome.tabs.onRemoved.addListener(() => scheduleTabRefresh())
chrome.windows.onFocusChanged.addListener(() => scheduleTabRefresh())

/* ------------------------------------------------------------------ */
/* boot                                                                */
/* ------------------------------------------------------------------ */

async function boot() {
  logger.log('app.boot', { href: location.href, userAgent: navigator.userAgent }, 'info')
  await showDisclaimerIfPending()
  await loadSettings()
  await loadHistory()
  populateSettings()
  renderComposerModel()
  renderImageChips()
  updateComposerDraftState()
  syncUtilitiesAria()
  updateMicButton()
  logger.log('settings.loaded', {
    hasToken: settings.token.length > 0,
    bridgeUrl: settings.bridgeUrl,
    captureWidth: settings.captureWidth,
    quality: settings.quality,
    autoCapture: settings.autoCapture,
    paused: settings.paused,
  }, 'debug')
  logger.setContext(clientContext())
  await refreshActiveTab()
  updateFooter()
  setStatus('offline', 'Connecting…')
  if (!settings.token) openSettings()
  await claimExecutor()
  connect()
  logger.log('app.boot.ready', {}, 'info')
}

void boot()