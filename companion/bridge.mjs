/**
 * Loopback WebSocket bridge.
 *
 * Two authenticated roles share one port:
 *   ui    — the Chrome side panel, which owns chrome.* and executes browser ops
 *   tools — the DSH browser-use provider, which issues browser ops
 *
 * The companion itself also sends `auto_view` commands to the UI for the
 * per-turn DOM-first view with screenshot fallback. Plugin-issued commands and
 * companion-issued commands are correlated independently but share the same wire frame shape.
 *
 * Every inbound/outbound frame and client log event is optionally forwarded to
 * `onLog` for the debug bundle. Images are passed through to the debug store,
 * which saves them separately instead of writing base64 into events.jsonl.
 */

import { createServer } from 'node:http'
import { timingSafeEqual, randomUUID } from 'node:crypto'
import { WebSocketServer } from 'ws'
import {
  BRIDGE_PATH,
  HANDSHAKE_TIMEOUT_MS,
  MAX_PAYLOAD_BYTES,
  PROTOCOL_VERSION,
  UI_COMMAND_TIMEOUT_MS,
  errorMessage,
  isRecord,
  send,
} from './protocol.mjs'

/** Default side-panel reconnect grace window before browser commands fail. */
export const DEFAULT_UI_GRACE_MS = 8_000
/** Environment override for the side-panel reconnect grace window. */
export const UI_GRACE_ENV = 'CRAZYAGENT_UI_GRACE_MS'
/** Default coalesce window for streamed text/reasoning chat.activity deltas. */
export const DEFAULT_ACTIVITY_COALESCE_MS = 40
/** Environment override for activity delta coalescing (0 disables). */
export const ACTIVITY_COALESCE_ENV = 'CRAZYAGENT_ACTIVITY_COALESCE_MS'
const ACTIVITY_COALESCE_MAX_CHARS = 2_048
/** Retryable error code used when the side panel is gone or reloading. */
export const SIDE_PANEL_CLOSED = 'SIDE_PANEL_CLOSED'
/** Window in which an identical UI-connect notice is counted instead of printed. */
const CONNECT_NOTICE_WINDOW_MS = 60_000

/** Failure message for companion-issued commands (auto-capture). */
const REQUEST_UI_CLOSED_MESSAGE = 'the crazyAgent side panel is not connected; it may be reloading. Retry this call once; if it fails again, stop and ask the user to reopen the side panel'
/** Failure message returned to the provider when its command cannot reach the side panel. */
const PROVIDER_UI_CLOSED_MESSAGE = 'the crazyAgent side panel is disconnected or reloading. Retry this call once; if it fails again, stop and report BLOCKED so the user can reopen the side panel'

export class Bridge {
  /**
   * @param {{
   *   host: string,
   *   port: number,
   *   token: string,
   *   log: (message: string) => void,
   *   onChat: (text: string, ui: import('ws').WebSocket, message: Record<string, unknown>) => void | Promise<void>,
   *   onNewChat: (ui: import('ws').WebSocket) => void | Promise<void>,
   *   onResumeChat?: (sessionId: string, ui: import('ws').WebSocket) => void | Promise<void>,
   *   onStop?: (ui: import('ws').WebSocket, message: Record<string, unknown>) => void | Promise<void>,
   *   onMarathonSet?: (message: Record<string, unknown>, ui: import('ws').WebSocket) => void | Promise<void>,
   *   onMarathonWatchAck?: (message: Record<string, unknown>, ui: import('ws').WebSocket) => void | Promise<void>,
   *   onConnectionChange?: () => void,
   *   onLog?: (entry: {direction: 'in'|'out'|'event', role?: string, frame: Record<string, any>}) => void,
   *   onControl?: (message: Record<string, any>, ui: import('ws').WebSocket) => void | Promise<void>,
   *   onActivity?: (frame: Record<string, any>) => void,
   *   onImage?: (info: {image: Record<string, any>, turnId?: string, callId?: string, source: 'auto' | 'tool'}) => void,
   *   uiGraceMs?: number,
   *   activityCoalesceMs?: number,
   * }} options
   */
  constructor(options) {
    this.host = options.host
    this.requestedPort = options.port
    this.token = options.token
    this.log = options.log
    this.onChat = options.onChat
    this.onNewChat = options.onNewChat
    this.onResumeChat = options.onResumeChat
    this.onStop = options.onStop
    this.onMarathonSet = options.onMarathonSet
    this.onMarathonWatchAck = options.onMarathonWatchAck
    this.onConnectionChange = options.onConnectionChange
    this.onLog = options.onLog
    this.onControl = options.onControl
    /** Observer for provider chat.activity frames (remote hub copy; never browser commands). */
    this.onActivity = options.onActivity
    /** Observer for images the side panel captured (remote hub mirror; read-only copy). */
    this.onImage = options.onImage
    /** Optional opt-in pre-input decision gate for confirmIrreversible turns (DM2). */
    this.confirmGate = options.confirmGate ?? null
    /** Latest observed page URL/title from browser.result frames (diagnostic context for confirmGate). */
    this.lastPageUrl = ''
    this.lastPageTitle = ''
    /** Reconnect grace window before browser commands fail with SIDE_PANEL_CLOSED. */
    this.uiGraceMs = resolveUiGraceMs(options.uiGraceMs)
    /** Coalesce window for streamed reasoning/text activity deltas. */
    this.activityCoalesceMs = resolveActivityCoalesceMs(options.activityCoalesceMs)
    /** @type {(() => Record<string, unknown>) | undefined} */
    this.healthExtra = undefined
    /** @type {import('ws').WebSocket | undefined} */
    this.ui = undefined
    /** @type {import('ws').WebSocket | undefined} */
    this.tools = undefined
    this.port = options.port
    this.currentTurnId = undefined
    this.currentPlanMode = false
    this.currentConfirmMode = false
    this.currentDocsMode = false
    this.currentTurnPrompt = ''
    this.currentEffortCarry = null
    this.currentDiaryContext = null
    /** @type {Map<string, {ws: import('ws').WebSocket, turnId?: string, callId?: string, command?: Record<string, unknown>}>} */
    this.upstream = new Map()
    /** @type {Set<string>} */
    this.cancelledCommandIds = new Set()
    /** @type {{frame: Record<string, any>, timer: NodeJS.Timeout} | null} */
    this.pendingActivity = null
    /** @type {Map<string, {resolve: (v: any) => void, reject: (e: Error) => void, timer: NodeJS.Timeout, turnId?: string, callId?: string, command?: Record<string, unknown>}>} */
    this.uiRequests = new Map()
    /** @type {import('node:http').Server | undefined} */
    this.http = undefined
    /** @type {WebSocketServer | undefined} */
    this.wss = undefined
    /** @type {Set<{resolve: () => void, reject: (error: Error) => void, timer: NodeJS.Timeout}>} */
    this.uiWaiters = new Set()
    /** @type {boolean} */
    this.stopped = false
    /** @type {{key: string, since: number, suppressed: number} | undefined} */
    this.connectNotice = undefined
  }

  /** Extra read-only /health fields (version, update status). Never secrets. */
  #healthExtra() {
    try {
      const extra = this.healthExtra?.()
      return extra !== null && typeof extra === 'object' ? extra : {}
    } catch {
      return {}
    }
  }

  async start() {
    this.stopped = false
    const http = createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, ui: this.hasUi(), tools: this.tools !== undefined, port: this.port, ...this.#healthExtra() }))
        return
      }
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
    })
    this.http = http
    this.wss = new WebSocketServer({ server: http, path: BRIDGE_PATH, maxPayload: MAX_PAYLOAD_BYTES })
    this.wss.on('connection', (ws, request) => this.#attach(ws, request))

    await new Promise((resolve, reject) => {
      const onError = (error) => {
        http.off('listening', onListening)
        reject(error)
      }
      const onListening = () => {
        http.off('error', onError)
        const address = http.address()
        if (address !== null && typeof address === 'object') this.port = address.port
        resolve()
      }
      http.once('error', onError)
      http.once('listening', onListening)
      http.listen(this.requestedPort, this.host)
    })
    this.log(`bridge: listening on ws://${this.host}:${this.port}${BRIDGE_PATH}`)
    this.#emit({ direction: 'event', role: 'companion', frame: { type: 'bridge.listen', host: this.host, port: this.port } })
  }

  async stop() {
    this.stopped = true
    this.#flushConnectNotice()
    this.#clearPendingActivity()
    for (const waiter of this.uiWaiters) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error('bridge stopped'))
    }
    this.uiWaiters.clear()
    for (const request of this.uiRequests.values()) {
      clearTimeout(request.timer)
      request.reject(new Error('bridge stopped'))
    }
    this.uiRequests.clear()
    this.upstream.clear()
    this.#emit({ direction: 'event', role: 'companion', frame: { type: 'bridge.stop' } })
    this.wss?.close()
    this.http?.close()
    this.wss = undefined
    this.http = undefined
    this.ui = undefined
    this.tools = undefined
  }

  hasUi() {
    return this.ui !== undefined && this.ui.readyState === 1
  }

  /** Where the browser executor runs: the side panel, the background worker, or nowhere. */
  executorHost() {
    return this.hasUi() ? this.uiHost ?? 'panel' : null
  }

  hasTools() {
    return this.tools !== undefined && this.tools.readyState === 1
  }

  /**
   * Resolve once a side panel is connected (a `ui` hello was accepted), or
   * immediately when one already is. Rejects after `timeoutMs`, when the
   * bridge is stopped, or immediately for a non-positive timeout.
   *
   * This is a pre-send gate only: callers must not queue or replay a browser
   * command that was already forwarded to a side panel (a click must not run
   * twice).
   * @param {number} [timeoutMs]
   * @returns {Promise<void>}
   */
  waitForUi(timeoutMs = this.uiGraceMs) {
    if (this.hasUi()) return Promise.resolve()
    if (this.stopped) return Promise.reject(new Error('bridge stopped'))
    const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0
    if (timeout === 0) {
      return Promise.reject(sidePanelClosedError('the crazyAgent side panel is not connected'))
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, timer: undefined }
      waiter.timer = setTimeout(() => {
        // Deleting first makes stop() and the timeout mutually exclusive.
        if (!this.uiWaiters.delete(waiter)) return
        reject(sidePanelClosedError(`the crazyAgent side panel did not reconnect within ${timeout}ms`))
      }, timeout)
      waiter.timer.unref?.()
      this.uiWaiters.add(waiter)
    })
  }

  /** @param {string | undefined} turnId @param {{planMode?: boolean, confirmMode?: boolean, confirmGuard?: boolean, docsMode?: boolean, sheetsMode?: boolean, slidesMode?: boolean, userPrompt?: string, planSeed?: {revision: number, items: Array<{content: string, status: string, reason?: string}>} | null, diaryContext?: {entries?: unknown[], deliveredIds?: unknown[]}}} [options] */
  setTurnId(turnId, options = {}) {
    this.currentTurnId = turnId
    this.currentPlanMode = turnId !== undefined && options.planMode === true
    this.currentConfirmMode = turnId !== undefined && options.confirmMode === true
    this.currentDocsMode = turnId !== undefined && options.docsMode === true
    this.currentSheetsMode = turnId !== undefined && options.sheetsMode === true
    this.currentSlidesMode = turnId !== undefined && options.slidesMode === true
    this.currentTurnPrompt = turnId !== undefined && typeof options.userPrompt === 'string' ? options.userPrompt : ''
    this.currentEffortCarry = turnId !== undefined && isRecord(options.effortCarry) ? options.effortCarry : null
    // Backstop for the confirmation setting: on for a turn that has the
    // setting on and did not start from the user's approval.
    this.currentConfirmGuard = turnId !== undefined && options.confirmGuard === true
    // M2: the carried plan snapshot for this turn (null when none). The
    // provider validates it strictly (seedPlanState) and fails closed.
    this.currentPlanSeed = turnId !== undefined && isRecord(options.planSeed) ? options.planSeed : null
    if (isRecord(options.diaryContext)) {
      this.currentDiaryContext = {
        entries: Array.isArray(options.diaryContext.entries) ? options.diaryContext.entries : [],
        deliveredIds: Array.isArray(options.diaryContext.deliveredIds) ? options.diaryContext.deliveredIds : [],
      }
    } else if (turnId === undefined && this.currentDiaryContext !== null) {
      this.currentDiaryContext = {
        entries: this.currentDiaryContext.entries,
        deliveredIds: [],
      }
    }
    this.#syncPlanMode()
    this.#syncConfirmMode()
    this.#syncTurnContext()
    this.#syncDiaryContext()
  }

  setDocsMode(enabled) {
    this.currentDocsMode = enabled === true
    this.#syncTurnContext()
  }

  setSheetsMode(enabled) {
    this.currentSheetsMode = enabled === true
    this.#syncTurnContext()
  }

  setSlidesMode(enabled) {
    this.currentSlidesMode = enabled === true
    this.#syncTurnContext()
  }

  setWorkspaceModes({ docsMode, sheetsMode, slidesMode } = {}) {
    if (docsMode !== undefined) this.currentDocsMode = docsMode === true
    if (sheetsMode !== undefined) this.currentSheetsMode = sheetsMode === true
    if (slidesMode !== undefined) this.currentSlidesMode = slidesMode === true
    this.#syncTurnContext()
  }

  /**
   * Push updated Diary site entries to the DSH provider (used at turn start,
   * provider reconnect, and mid-turn manual edits).
   * @param {{entries?: unknown[], deliveredIds?: unknown[]}} context
   */
  syncDiaryContext(context) {
    if (isRecord(context)) {
      this.currentDiaryContext = {
        entries: Array.isArray(context.entries) ? context.entries : [],
        deliveredIds: Array.isArray(context.deliveredIds)
          ? context.deliveredIds
          : this.currentDiaryContext?.deliveredIds ?? [],
      }
    }
    return this.#syncDiaryContext()
  }

  #syncDiaryContext() {
    if (this.currentDiaryContext === null) return false
    return this.sendToTools({
      v: PROTOCOL_VERSION,
      type: 'diary.context',
      turnId: this.currentTurnId ?? null,
      entries: this.currentDiaryContext.entries,
      deliveredIds: this.currentDiaryContext.deliveredIds,
    })
  }

  #syncTurnContext() {
    this.sendToTools({
      v: PROTOCOL_VERSION,
      type: 'turn.context',
      turnId: this.currentTurnId ?? null,
      prompt: this.currentTurnPrompt,
      ...(this.currentDocsMode ? { docsMode: true } : {}),
      ...(this.currentSheetsMode ? { sheetsMode: true } : {}),
      ...(this.currentSlidesMode ? { slidesMode: true } : {}),
      ...(this.currentEffortCarry === null ? {} : { effortCarry: this.currentEffortCarry }),
    })
  }

  #syncPlanMode() {
    this.sendToTools({
      v: PROTOCOL_VERSION,
      type: 'plan.mode',
      turnId: this.currentTurnId ?? null,
      enabled: this.currentPlanMode,
      seed: this.currentPlanSeed ?? null,
    })
  }

  #syncConfirmMode() {
    this.sendToTools({
      v: PROTOCOL_VERSION,
      type: 'confirm.mode',
      turnId: this.currentTurnId ?? null,
      enabled: this.currentConfirmMode === true,
    })
  }

  /**
   * Forward one bounded advisory watcher steer to the DSH provider for the
   * active running turn. Fail-closed when turnId does not match the current
   * turn or the tools socket is unavailable.
   * @param {{turnId?: unknown, steerId?: unknown, text?: unknown, kind?: unknown, blocker?: unknown}} payload
   * @returns {boolean}
   */
  sendWatchSteer(payload) {
    if (!isRecord(payload)) return false
    if (typeof payload.turnId !== 'string' || payload.turnId.length === 0 || payload.turnId !== this.currentTurnId) return false
    if (typeof payload.text !== 'string' || payload.text.trim().length === 0) return false
    return this.sendToTools({
      v: PROTOCOL_VERSION,
      type: 'watch.steer',
      turnId: payload.turnId,
      steerId: typeof payload.steerId === 'string' && payload.steerId.length > 0 ? payload.steerId : randomUUID(),
      text: payload.text.trim().slice(0, 300),
      kind: typeof payload.kind === 'string' ? payload.kind : 'stuck',
      blocker: typeof payload.blocker === 'string' ? payload.blocker : null,
    })
  }

  /**
   * Stamp click and type commands of a guarded turn so the executor refuses
   * controls that submit, send, pay, or delete (and type's submit:true).
   * Other commands pass through unchanged.
   * @param {Record<string, any>} command
   */
  #guardedCommand(command) {
    if (this.currentConfirmGuard !== true || !['click', 'click_role', 'batch', 'type'].includes(command?.op)) return command
    return { ...command, args: { ...(isRecord(command.args) ? command.args : {}), confirm_guard: true } }
  }

  /** @param {Record<string, unknown>} frame */
  sendToUi(frame) {
    // Transient model activity is logged on the inbound side only; skip the
    // duplicate outbound copy in events.jsonl.
    if (frame.type === 'chat.activity') {
      return this.ui === undefined ? false : send(this.ui, frame)
    }
    this.#flushPendingActivity()
    if (this.ui === undefined) return false
    return this.#send(this.ui, 'ui', frame)
  }

  #dispatchActivity(frame) {
    if (frame.kind !== 'reasoning-policy') this.sendToUi(frame)
    try {
      this.onActivity?.(frame)
    } catch {
      // An observer must never break provider activity forwarding.
    }
  }

  #flushPendingActivity() {
    const pending = this.pendingActivity
    if (pending === null) return
    this.pendingActivity = null
    clearTimeout(pending.timer)
    this.#dispatchActivity(pending.frame)
  }

  #clearPendingActivity() {
    if (this.pendingActivity === null) return
    clearTimeout(this.pendingActivity.timer)
    this.pendingActivity = null
  }

  /** @param {Record<string, unknown>} frame */
  sendToTools(frame) {
    if (this.tools === undefined) return false
    return this.#send(this.tools, 'tools', frame)
  }

  /**
   * Ask the side panel to execute one browser command (used for auto-capture).
   * When the panel is absent, wait up to `uiGraceMs` for a reconnect before
   * failing with the retry-once SIDE_PANEL_CLOSED code. The per-command timeout
   * only starts once the command has actually been sent.
   * @param {{op: string, args?: Record<string, unknown>}} command
   * @param {string} callId
   * @param {number} [timeoutMs]
   * @param {{source?: string, wait?: boolean}} [options] `source` labels an image
   *   result for the image observer; `wait: false` fails at once without a panel
   * @returns {Promise<Record<string, any>>}
   */
  async requestUi(command, callId, timeoutMs = UI_COMMAND_TIMEOUT_MS, options = {}) {
    if (!this.hasUi() && options.wait === false) throw sidePanelClosedError(REQUEST_UI_CLOSED_MESSAGE)
    if (!this.hasUi()) {
      const { connected, error } = await this.#awaitUiGrace(command)
      if (!connected) {
        if (error?.code === SIDE_PANEL_CLOSED) throw sidePanelClosedError(REQUEST_UI_CLOSED_MESSAGE)
        throw error ?? sidePanelClosedError(REQUEST_UI_CLOSED_MESSAGE)
      }
    }
    if (!this.hasUi()) throw sidePanelClosedError(REQUEST_UI_CLOSED_MESSAGE)
    return new Promise((resolve, reject) => {
      const id = `auto-${randomUUID()}`
      const turnId = this.currentTurnId
      const deadlineAt = Date.now() + timeoutMs
      const timer = setTimeout(() => {
        this.uiRequests.delete(id)
        this.#emit({
          direction: 'event',
          role: 'companion',
          frame: { type: 'bridge.timeout', id, command, turnId, callId },
        })
        this.sendToUi({ v: PROTOCOL_VERSION, type: 'browser.cancel', id, reason: 'timeout' })
        reject(new Error(`side panel did not answer ${command.op} within ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref?.()
      this.uiRequests.set(id, { resolve, reject, timer, turnId, callId, command, source: options.source })
      const sent = this.sendToUi({
        v: PROTOCOL_VERSION,
        type: 'browser.command',
        id,
        callId,
        command,
        turnId,
        deadlineAt,
      })
      if (!sent) {
        clearTimeout(timer)
        this.uiRequests.delete(id)
        reject(sidePanelClosedError(REQUEST_UI_CLOSED_MESSAGE))
      }
    })
  }

  /**
   * @param {import('ws').WebSocket} ws
   * @param {import('node:http').IncomingMessage} request
   */
  #attach(ws, request) {
    const origin = request.headers.origin
    let role
    let handshakeTimer = setTimeout(() => {
      this.#emit({ direction: 'event', role: 'companion', frame: { type: 'bridge.handshake.timeout', origin } })
      close(ws, 4008, 'handshake timeout')
    }, HANDSHAKE_TIMEOUT_MS)
    handshakeTimer.unref?.()

    /** @param {import('ws').RawData} data */
    const onFirst = (data) => {
      const message = parse(data)
      if (message === undefined || message.type !== 'hello' || !this.#tokenOk(message.token) || (message.role !== 'ui' && message.role !== 'tools')) {
        this.#emit({
          direction: 'event',
          role: 'companion',
          frame: { type: 'bridge.auth.failed', origin, requestedRole: message?.role },
        })
        close(ws, 4001, 'invalid pairing token or role')
        return
      }
      clearTimeout(handshakeTimer)
      handshakeTimer = undefined
      role = message.role
      ws.off('message', onFirst)
      if (role === 'ui') this.#claimUi(ws, origin, message.host === 'background' ? 'background' : 'panel')
      else this.#claimTools(ws, origin)
      this.#emit({ direction: 'in', role, frame: { ...message, token: '[redacted]' } })
      this.#send(ws, role, { v: PROTOCOL_VERSION, type: 'hello.ok', version: PROTOCOL_VERSION })
      if (role === 'tools') {
        this.#syncPlanMode()
        this.#syncConfirmMode()
        this.#syncTurnContext()
        this.#syncDiaryContext()
      }
      ws.on('message', data2 => this.#onMessage(ws, role, data2))
      this.onConnectionChange?.()
    }

    ws.on('message', onFirst)
    ws.on('close', (code, reason) => {
      if (handshakeTimer !== undefined) clearTimeout(handshakeTimer)
      if (this.ui === ws) {
        this.#flushPendingActivity()
        this.ui = undefined
        this.#failUpstream(new Error('the crazyAgent side panel disconnected'))
        for (const request of this.uiRequests.values()) {
          clearTimeout(request.timer)
          request.reject(sidePanelClosedError('the crazyAgent side panel disconnected'))
        }
        this.uiRequests.clear()
        this.#emit({
          direction: 'event',
          role: 'companion',
          frame: { type: 'bridge.disconnect', role: 'ui', code, reason: String(reason ?? '') },
        })
        this.onConnectionChange?.()
      }
      if (this.tools === ws) {
        this.#flushPendingActivity()
        this.tools = undefined
        this.upstream.clear()
        this.cancelledCommandIds.clear()
        this.#emit({
          direction: 'event',
          role: 'companion',
          frame: { type: 'bridge.disconnect', role: 'tools', code, reason: String(reason ?? '') },
        })
        this.onConnectionChange?.()
      }
    })
    ws.on('error', error => {
      this.log(`bridge: socket error: ${errorMessage(error)}`)
      this.#emit({
        direction: 'event',
        role: 'companion',
        frame: { type: 'bridge.socket.error', role, message: errorMessage(error) },
      })
    })
  }

  /** @param {import('ws').WebSocket} ws */
  #claimUi(ws, origin, host) {
    if (this.ui !== undefined && this.ui !== ws) {
      this.#flushPendingActivity()
      this.#emit({ direction: 'event', role: 'companion', frame: { type: 'bridge.ui.replaced' } })
      this.#failUpstream(new Error('the crazyAgent side panel was replaced'))
      // The evicted client needs to know who took the slot: a panel that was
      // replaced by another panel must not reconnect, or the two evict each
      // other forever.
      close(this.ui, 4000, host === 'background' ? 'replaced by the background executor' : 'replaced by another side panel')
    }
    this.ui = ws
    this.uiHost = host
    this.#resolveUiWaiters()
    this.#logConnect(`bridge: ${host === 'background' ? 'background executor' : 'side panel'} connected${origin === undefined ? '' : ` (${origin})`}`)
    this.#emit({ direction: 'event', role: 'companion', frame: { type: 'bridge.connected', role: 'ui', origin } })
  }

  /**
   * An MV3 service worker wakes and reconnects dozens of times per session, so
   * an identical connect notice is counted inside a window instead of printed
   * every time. The count is reported by the next different notice or by stop().
   * @param {string} message
   */
  #logConnect(message) {
    const now = Date.now()
    const notice = this.connectNotice
    if (notice && notice.key === message && now - notice.since < CONNECT_NOTICE_WINDOW_MS) {
      notice.suppressed += 1
      return
    }
    this.#flushConnectNotice()
    this.connectNotice = { key: message, since: now, suppressed: 0 }
    this.log(message)
  }

  #flushConnectNotice() {
    const notice = this.connectNotice
    this.connectNotice = undefined
    if (notice && notice.suppressed > 0) {
      this.log(`bridge: ${notice.suppressed} more identical "${notice.key}" notice(s) in the previous ${Math.round(CONNECT_NOTICE_WINDOW_MS / 1000)}s`)
    }
  }

  /** Resolve every pending waitForUi() call after a `ui` hello was accepted. */
  #resolveUiWaiters() {
    if (this.uiWaiters.size === 0) return
    const waiters = [...this.uiWaiters]
    this.uiWaiters.clear()
    for (const waiter of waiters) {
      clearTimeout(waiter.timer)
      waiter.resolve()
    }
  }

  /**
   * Pre-send gate used by browser-command paths: wait up to `uiGraceMs` for a
   * side panel and emit one `bridge.ui.wait` observability frame when a wait
   * was needed. `connected` is false when the grace window elapsed or the
   * bridge stopped first; `error` carries the waitForUi() rejection.
   * @param {Record<string, unknown>} command
   * @returns {Promise<{connected: boolean, error?: Error & {code?: string}}>}
   */
  async #awaitUiGrace(command) {
    if (this.hasUi()) return { connected: true }
    const started = Date.now()
    let error
    try {
      await this.waitForUi(this.uiGraceMs)
    } catch (failure) {
      error = failure
    }
    const connected = error === undefined
    this.#emit({
      direction: 'event',
      role: 'companion',
      frame: { type: 'bridge.ui.wait', command, waitedMs: Date.now() - started, connected },
    })
    return connected ? { connected } : { connected, error }
  }

  /** @param {import('ws').WebSocket} ws */
  #claimTools(ws, origin) {
    if (this.tools !== undefined && this.tools !== ws) {
      this.#emit({ direction: 'event', role: 'companion', frame: { type: 'bridge.provider.replaced' } })
      close(this.tools, 4000, 'replaced by a newer provider')
      this.upstream.clear()
    }
    this.tools = ws
    this.log('bridge: DSH provider connected')
    this.#emit({ direction: 'event', role: 'companion', frame: { type: 'bridge.connected', role: 'tools', origin } })
  }

  /**
   * @param {import('ws').WebSocket} ws
   * @param {'ui' | 'tools'} role
   * @param {import('ws').RawData} data
   */
  #onMessage(ws, role, data) {
    const message = parse(data)
    if (message === undefined) return

    if (message.type === 'log.event') {
      this.#emit({ direction: 'event', role, frame: message })
      return
    }

    if (role === 'ui') {
      if (message.type === 'browser.result') {
        this.#onBrowserResult(message)
        return
      }
      this.#emit({ direction: 'in', role, frame: message })
      if (message.type === 'chat.send' && typeof message.text === 'string') {
        Promise.resolve(this.onChat(message.text, ws, message)).catch(error => {
          this.#send(ws, role, { v: PROTOCOL_VERSION, type: 'chat.error', message: errorMessage(error), recoverable: true })
        })
        return
      }
      if (message.type === 'chat.new') {
        Promise.resolve(this.onNewChat(ws)).catch(error => {
          this.#send(ws, role, { v: PROTOCOL_VERSION, type: 'chat.error', message: errorMessage(error), recoverable: true })
        })
        return
      }
      if (message.type === 'chat.resume' && typeof message.sessionId === 'string') {
        Promise.resolve(this.onResumeChat?.(message.sessionId, ws)).catch(error => {
          this.#send(ws, role, { v: PROTOCOL_VERSION, type: 'chat.error', message: errorMessage(error), recoverable: true })
        })
        return
      }
      if (message.type === 'chat.stop') {
        // A stop is a lifecycle request, not a prompt: route it to its own
        // callback so it cannot be mistaken for chat.send (and vice versa).
        Promise.resolve()
          .then(() => this.onStop?.(ws, message))
          .catch(error => {
            this.log(`bridge: chat.stop handler failed: ${errorMessage(error)}`)
          })
        return
      }
      if (message.type === 'marathon.set') {
        // Chat-level state, not a prompt: the shared controller owns the
        // switch and answers with marathon.state (no optimistic client flip).
        Promise.resolve()
          .then(() => this.onMarathonSet?.(message, ws))
          .catch(error => {
            this.log(`bridge: marathon.set handler failed: ${errorMessage(error)}`)
          })
        return
      }
      if (message.type === 'marathon.watch.ack') {
        // "It's fine": dismiss the open watch alert. The watcher answers with
        // chat.watch (state dismissed) or a refusal for an unknown id.
        Promise.resolve()
          .then(() => this.onMarathonWatchAck?.(message, ws))
          .catch(error => {
            this.log(`bridge: marathon.watch.ack handler failed: ${errorMessage(error)}`)
          })
        return
      }
      if (message.type === 'ping') {
        this.#send(ws, role, { v: PROTOCOL_VERSION, type: 'pong' })
        return
      }
      if (typeof message.type === 'string' && (message.type.startsWith('log.') || message.type.startsWith('llm.') || message.type.startsWith('settings.') || message.type.startsWith('diary.') || message.type.startsWith('session_rules.') || message.type.startsWith('update.')) && this.onControl !== undefined) {
        Promise.resolve(this.onControl(message, ws)).catch(error => {
          this.#send(ws, role, { v: PROTOCOL_VERSION, type: 'log.error', message: errorMessage(error) })
        })
      }
      return
    }

    if (message.type === 'activity' && isRecord(message.activity)) {
      const activity = { ...message.activity, turnId: this.currentTurnId }
      this.#emit({ direction: 'in', role: 'tools', frame: { ...message, activity } })
      const frame = { v: PROTOCOL_VERSION, type: 'chat.activity', ...activity }
      const coalescable = this.activityCoalesceMs > 0
        && (frame.kind === 'reasoning' || frame.kind === 'text')
        && typeof frame.text === 'string'
      if (!coalescable) {
        this.#flushPendingActivity()
        this.#dispatchActivity(frame)
        return
      }
      const pending = this.pendingActivity
      if (pending !== null && (pending.frame.kind !== frame.kind || pending.frame.turnId !== frame.turnId)) {
        this.#flushPendingActivity()
      }
      if (this.pendingActivity === null) {
        if (frame.text.length >= ACTIVITY_COALESCE_MAX_CHARS) {
          this.#dispatchActivity(frame)
          return
        }
        const timer = setTimeout(() => {
          this.#flushPendingActivity()
        }, this.activityCoalesceMs)
        timer.unref?.()
        this.pendingActivity = { frame, timer }
        return
      }
      this.pendingActivity.frame = {
        ...this.pendingActivity.frame,
        text: this.pendingActivity.frame.text + frame.text,
      }
      if (this.pendingActivity.frame.text.length >= ACTIVITY_COALESCE_MAX_CHARS) {
        this.#flushPendingActivity()
      }
      return
    }

    if (message.type === 'browser.cancel' && typeof message.id === 'string') {
      this.upstream.delete(message.id)
      this.cancelledCommandIds.add(message.id)
      if (this.cancelledCommandIds.size > 200) {
        const oldest = this.cancelledCommandIds.values().next().value
        if (oldest !== undefined) this.cancelledCommandIds.delete(oldest)
      }
      this.#emit({ direction: 'in', role: 'tools', frame: message })
      this.sendToUi({
        v: PROTOCOL_VERSION,
        type: 'browser.cancel',
        id: message.id,
        reason: typeof message.reason === 'string' ? message.reason : 'cancelled',
      })
      return
    }

    if (message.type === 'browser.command' && typeof message.id === 'string' && isRecord(message.command)) {
      const enriched = {
        ...message,
        turnId: typeof message.turnId === 'string' ? message.turnId : this.currentTurnId,
      }
      this.#emit({ direction: 'in', role: 'tools', frame: enriched })
      this.#onToolsBrowserCommand(ws, role, message, enriched).catch(error => {
        this.log(`bridge: browser.command ${message.id} failed: ${errorMessage(error)}`)
      })
      return
    }

    this.#emit({ direction: 'in', role: 'tools', frame: message })
    if (message.type === 'ping') this.#send(ws, role, { v: PROTOCOL_VERSION, type: 'pong' })
  }

  /**
   * Forward one provider browser command to the side panel. When the panel is
   * absent the command is held for the reconnect grace window before failing;
   * it is never queued or replayed after it has been sent (a click must not
   * double-execute).
   * @param {import('ws').WebSocket} ws
   * @param {'ui' | 'tools'} role
   * @param {Record<string, any>} message
   * @param {Record<string, any>} enriched
   */
  async #onToolsBrowserCommand(ws, role, message, enriched) {
    if (this.cancelledCommandIds.delete(message.id)) return
    if (!this.hasUi()) {
      const { connected } = await this.#awaitUiGrace(message.command)
      if (this.cancelledCommandIds.delete(message.id) || this.tools !== ws) return
      if (!connected) {
        this.#send(ws, role, {
          v: PROTOCOL_VERSION,
          type: 'browser.result',
          id: message.id,
          ok: false,
          error: { code: SIDE_PANEL_CLOSED, message: PROVIDER_UI_CLOSED_MESSAGE },
        })
        return
      }
    }
    if (this.currentConfirmGuard === true && this.confirmGate !== null) {
      const verdict = await this.confirmGate.evaluate({
        turnId: enriched.turnId,
        userPrompt: this.currentTurnPrompt,
        pageUrl: this.lastPageUrl,
        pageTitle: this.lastPageTitle,
        command: message.command,
      })
      if (this.cancelledCommandIds.delete(message.id) || this.tools !== ws) return
      if (verdict?.action === 'block') {
        this.#send(ws, role, {
          v: PROTOCOL_VERSION,
          type: 'browser.result',
          id: message.id,
          ok: false,
          error: {
            code: verdict.code ?? 'CONFIRMATION_REQUIRED',
            message: verdict.message ?? 'This action needs user confirmation before dispatching.',
          },
        })
        return
      }
    }
    this.upstream.set(message.id, {
      ws,
      turnId: enriched.turnId,
      callId: typeof enriched.callId === 'string' ? enriched.callId : undefined,
      command: enriched.command,
    })
    const sent = this.sendToUi({
      v: PROTOCOL_VERSION,
      type: 'browser.command',
      id: message.id,
      callId: message.callId ?? null,
      command: this.#guardedCommand(message.command),
      turnId: enriched.turnId,
      ...(Number.isFinite(message.deadlineAt) ? { deadlineAt: message.deadlineAt } : {}),
    })
    if (!sent) {
      this.upstream.delete(message.id)
      this.#send(ws, role, {
        v: PROTOCOL_VERSION,
        type: 'browser.result',
        id: message.id,
        ok: false,
        error: { code: SIDE_PANEL_CLOSED, message: PROVIDER_UI_CLOSED_MESSAGE },
      })
    }
  }

  /** @param {Record<string, any>} frame */
  #onBrowserResult(frame) {
    // People see `displayImage`, the capture without the model's numbered boxes.
    // It stops here: the model, the logs, and later clients get the normal frame.
    const { displayImage, ...message } = frame
    const tab = message?.result?.view?.tab ?? message?.result?.tab
    if (isRecord(tab)) {
      if (typeof tab.url === 'string') this.lastPageUrl = tab.url
      if (typeof tab.title === 'string') this.lastPageTitle = tab.title
    }
    const id = typeof message.id === 'string' ? message.id : undefined
    if (id === undefined) return
    const request = this.uiRequests.get(id)
    const upstream = this.upstream.get(id)
    let outbound
    if (upstream !== undefined) {
      this.upstream.delete(id)
      outbound = {
        ...message,
        turnId: upstream.turnId,
        callId: upstream.callId,
      }
      // Forward to the provider before logging or RemoteHub work so disk/image
      // serialization cannot delay the next model step.
      send(upstream.ws, outbound)
    } else if (request !== undefined) {
      this.uiRequests.delete(id)
      clearTimeout(request.timer)
      if (message.ok === true) request.resolve(message.result)
      else request.reject(new Error(message.error?.message ?? 'browser command failed'))
    }
    const annotated = {
      ...message,
      ...(request?.turnId !== undefined || upstream?.turnId !== undefined
        ? { turnId: request?.turnId ?? upstream?.turnId }
        : this.currentTurnId === undefined ? {} : { turnId: this.currentTurnId }),
      ...(request?.callId !== undefined || upstream?.callId !== undefined
        ? { callId: request?.callId ?? upstream?.callId }
        : {}),
      ...(request?.command !== undefined || upstream?.command !== undefined
        ? { command: request?.command ?? upstream?.command }
        : {}),
    }
    this.#emit({ direction: 'in', role: 'ui', frame: annotated })
    const image = message.ok === true && isRecord(message.result) ? message.result.image : undefined
    if (this.onImage !== undefined && isRecord(image) && typeof image.data === 'string') {
      try {
        this.onImage({
          image: isRecord(displayImage) && typeof displayImage.data === 'string' ? displayImage : image,
          turnId: annotated.turnId,
          callId: annotated.callId,
          source: request !== undefined ? (request.source ?? 'auto') : 'tool',
        })
      } catch {
        // An observer must never break result delivery.
      }
    }
    if (outbound !== undefined) {
      this.#emit({ direction: 'out', role: 'tools', frame: outbound })
    }
  }

  #failUpstream(error) {
    for (const [id, entry] of this.upstream) {
      this.#send(entry.ws, 'tools', {
        v: PROTOCOL_VERSION,
        type: 'browser.result',
        id,
        ok: false,
        error: { code: SIDE_PANEL_CLOSED, message: error.message },
      })
    }
    this.upstream.clear()
  }

  /** @param {unknown} token */
  #tokenOk(token) {
    if (typeof token !== 'string' || token.length === 0) return false
    const given = Buffer.from(token)
    const expected = Buffer.from(this.token)
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  /**
   * @param {{direction: 'in'|'out'|'event', role?: string, frame: Record<string, any>}} entry
   */
  #emit(entry) {
    try {
      this.onLog?.(entry)
    } catch {
      // Logging must never break the bridge.
    }
  }

  /**
   * @param {import('ws').WebSocket | undefined} ws
   * @param {'ui'|'tools'} role
   * @param {Record<string, any>} frame
   */
  #send(ws, role, frame) {
    this.#emit({ direction: 'out', role, frame })
    return send(ws, frame)
  }
}

/** @param {string} message @returns {Error & {code: string}} */
function sidePanelClosedError(message) {
  const error = new Error(message)
  error.code = SIDE_PANEL_CLOSED
  return error
}

/**
 * Resolve the reconnect grace window: explicit constructor option first, then
 * the CRAZYAGENT_UI_GRACE_MS environment variable, then the default.
 * @param {unknown} configured
 * @returns {number}
 */
function resolveUiGraceMs(configured) {
  const explicit = parseGraceMs(configured)
  if (explicit !== undefined) return explicit
  const fromEnv = parseGraceMs(process.env[UI_GRACE_ENV])
  if (fromEnv !== undefined) return fromEnv
  return DEFAULT_UI_GRACE_MS
}

function resolveActivityCoalesceMs(configured) {
  const explicit = parseGraceMs(configured)
  if (explicit !== undefined) return explicit
  const fromEnv = parseGraceMs(process.env[ACTIVITY_COALESCE_ENV])
  if (fromEnv !== undefined) return fromEnv
  return DEFAULT_ACTIVITY_COALESCE_MS
}

/** @param {unknown} value @returns {number | undefined} */
function parseGraceMs(value) {
  if (value === undefined || value === null || value === '') return undefined
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) return undefined
  return Math.floor(parsed)
}

/** @param {import('ws').WebSocket} ws @param {number} code @param {string} reason */
function close(ws, code, reason) {
  try {
    ws.close(code, reason)
  } catch {
    ws.terminate()
  }
}

/** @param {import('ws').RawData} data */
function parse(data) {
  try {
    const value = JSON.parse(data.toString())
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}