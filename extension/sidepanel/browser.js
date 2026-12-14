/**
 * Chrome-side browser executor for Phase 1.
 *
 * Everything here runs in the side panel document. Page code is injected only
 * for the duration of one scroll or metrics call; no persistent content script
 * is installed.
 */

import {
  CLIPBOARD_ACTIONS,
  CLIPBOARD_IMAGE_MAX_BYTES,
  CLIPBOARD_READ_MAX_CHARS,
  CLIPBOARD_SOURCES,
  CLIPBOARD_STORAGE_KEY,
  CLIPBOARD_TARGETS,
  CLIPBOARD_TYPE_MAX_CHARS,
  clipClipboardText,
  clipboardPreview,
  fitClipboardText,
  makeClipboardEntry,
  makeImageClipboardEntry,
  normalizeClipboardEntry,
} from './clipboard.js'
import { captureGeometryDrift, checkedFullPageSize, mapScreenshotRegion, parseScreenshotArgs, planViewportCrop } from './capture.js'
import { nativeInputValueFor, planPlainTextInput } from './plain-input.js'
export { nativeInputValueFor, planPlainTextInput } from './plain-input.js'
import { CANVAS_EDITOR_PATTERNS, canvasEditorForUrl } from './canvas-editors.js'
export { canvasEditorForUrl } from './canvas-editors.js'
import {
  computePixelDiff,
  drawAimMarkers,
  drawRegionCoordinateLoupe,
  drawViewportCoordinateGrid,
  planRegionLoupe,
  planViewportGrid,
  shouldDrawViewportGrid,
} from './coord-overlay.js'
import { docsDocumentId, docsFetchExport, docsTabId, invalidateDocsExportCache, seedDocsExportCache } from './docs-export.js'
import { googleRename as runGoogleRename } from './google-workspace.js'
import { invalidateSheetsExportCache, seedSheetsExportCache, sheetsFetchExport } from './sheets-export.js'
import { sheetsFindReplace as runSheetsFindReplace } from './sheets-find.js'
import { sheetsFormat as runSheetsFormat } from './sheets-format.js'
import { sheetsStructure as runSheetsStructure } from './sheets-structure.js'
import { sheetsWriteRange as runSheetsWriteRange } from './sheets-write.js'
import { sheetsEditCell as runSheetsEditCell, sheetsRead as runSheetsRead } from './sheets.js'
import { comparableParagraphs, docsCountMatchRegions, docsDescribeRegions, docsFormatBaselineState, docsFormatToggleEvidence, planDocsFormatEdits, validateDocsFormatEdits, verifyDocsFormatEdits } from './docs-format.js'
import { applyMarkdownChecklist, canonicalDocsLink, formatOutline, parseDocBookmarks, parseDocImages, parseDocPageGeometry, parseDocStructure, parseDocTableWidths, parseInheritedTextMarks, parseNamedStyleDefaults } from './docs-structure.js'
import {
  docsTableAnchor,
  docsTableAnchorCandidates,
  docsTableBestAnchor,
  docsTableCellBackgroundEdits,
  docsTableCellOrder,
  docsTableCellPlan,
  docsTableCreateHtml,
  docsTableFormatEdits,
  docsTableHasVerticalMerge,
  docsTableNavigationCandidates,
  docsTableNavigationPlan,
  docsTables,
  docsTableStructureRequest,
  parseDocsTableArgs,
  planDocsTableWrite,
  publicDocsTable,
  resolveDocsTableCreateSpec,
  selectDocsTable,
  splitDocsTableFormatEdits,
  verifyDocsTableCellBackgroundBatch,
  verifyDocsTableDelete,
  verifyDocsTableMerge,
  verifyDocsTableUnmerge,
  verifyDocsTableStructure,
  verifyDocsTableWrite,
  verifyDocsTableWriteBatch,
} from './docs-table.js'
import { DialogManager } from './dialogs.js'
import { docsFindReady, docsLiteralPositions, docsSameDocumentUrl, docsUrl } from './docs-ops.js'
export { docsFontName, docsSameDocumentUrl, docsToolbarFont } from './docs-ops.js'
import { executeFind, findProbe, findScrollScanProbe } from './find.js'
import { createAgentCursor } from './agent-cursor.js'
import { executeDrag as executeTrustedDrag, docsDragError, parseDragArgs } from './drag.js'
import { executeDownload, executeUpload, pathInsideRoot } from './files.js'
import { clickRole } from './role-click.js'
import {
  STALE_LABEL_CODES,
  formatMissingLabelMessage,
  inspectLabelAssignment,
  isRecoverableLabelCode,
  normalizeLabelSignature,
  resolveLabelSignature,
} from './labels.js'
export {
  formatMissingLabelMessage,
  inspectLabelAssignment,
  isRecoverableLabelCode,
  resolveLabelSignature,
} from './labels.js'
import { preserveSystemClipboard, restoreSystemClipboard, writeHtmlToSystemClipboard, writeImageToSystemClipboard } from './system-clipboard.js'
import { executeTable, tableProbe } from './table.js'
import {
  actionPixelScope,
  basisSummary,
  canvasBasisError,
  compareLayoutFingerprints,
  findCoordinateBasisMismatch,
  resolveCanvasImageBasis,
  resolveImageBasis,
  sameCoordinateContext,
} from './views.js'
export {
  canvasBasisError,
  compareLayoutFingerprints,
  findCoordinateBasisMismatch,
  resolveCanvasImageBasis,
  resolveImageBasis,
  sameCoordinateContext,
} from './views.js'
import {
  docsExportTextSnapshot,
  docsToolbarSnapshot,
  expectDialogProbe,
  expectFocusedTextProbe,
  expectLabelledTextProbe,
  expectPageTextProbe,
  finalizeActionEvidence,
  finalizeBatchEvidence,
  focusedTextSnapshot,
  labelledTextSnapshot,
  pageTextSnapshot,
  parseOperationExpect,
  supportsActionEvidence,
  unknownToolbarBaseline,
} from './expect-executor.js'
import { assertBatchExpectSequence } from './action-expect.js'
import { unknownArgumentMessage } from './arg-errors.js'

export const DEFAULT_SETTINGS = {
  bridgeUrl: 'ws://127.0.0.1:17871/bridge',
  token: '',
  captureWidth: 1280,
  quality: 72,
  autoCapture: true,
  paused: false,
  modelBaseUrl: 'https://openrouter.ai/api/v1',
  modelId: '',
  reasoningEffort: 'auto',
  verboseActivity: false,
}

const CAPTURE_INTERVAL_MS = 0
const LABEL_LIMIT = 120
/**
 * Most recent labelled view per tab, used for pixel-diff verification, the
 * auto view policy, and compact label deltas.
 */
const lastViewByTab = new Map()
/**
 * Cumulative label registry per tab: global label id -> owning frame + the
 * signature (tag/role/text) recorded when the id was handed out. Labels merge
 * across views so an id from an earlier view on the same page still resolves,
 * and the signature lets a re-rendered element be recovered under its new id.
 * A URL change invalidates the whole entry.
 * @type {Map<number, {url: string, labels: Map<number, {frameId: number, localId: number, tag?: string, role?: string, text?: string}>, at: number}>}
 */
const tabLabelsByTab = new Map()
const MAX_LABEL_TABS = 20
const lastScrollByTab = new Map()
/**
 * Captured views per tab, newest first, kept as coordinate bases for image-space
 * actions. A `detail:"fast"` capture is a 640px image on the same viewport, so
 * its css/imagePx scale is half the normal view's; without a record of which
 * image a coordinate was measured on, a click measured against the old basis
 * silently maps through the new one (2026-10-23 run: 0.817 → 1.021 → 2.042 px
 * scales while the model reused (247, 514)). Every capture gets a monotonic
 * viewId, and click_at can name the basis it measured on.
 * @type {Map<number, Array<{viewId: number, url: string, imageWidth: number, imageHeight: number, viewport: {width: number, height: number}, at: number}>>}
 */
const imageBasesByTab = new Map()
const imageInvalidationByTab = new Map()
/** Recent bases per tab; enough to name the view a stale coordinate fits. */
const MAX_IMAGE_BASES = 8
/** Monotonic across the browser session so a viewId is unique in a transcript. */
let nextViewId = 1
/** Upper bound for one click_at points burst (raised from 8 so a 19-point
 * whack-a-dot burst is one attach, one capture). */
const CLICK_AT_MAX_POINTS = 20
/** Scroll drift (CSS px) that makes a stored screenshot's coordinates stale. */
const STALE_SCROLL_THRESHOLD_PX = 40
/** Margin (CSS px) that still counts as "fully inside" the viewport. */
const SCROLL_VISIBLE_MARGIN_PX = 4
/** Caps for the stale-label retry hint appended to those errors. */
const LABEL_HINT_MAX_LABELS = 25
const LABEL_HINT_MAX_CHARS = 1_200
/** >0 while batch actions run: inner actions must not build their own view. */
let batchDepth = 0
/** Named keys supported by press_key, with DOM and CDP keyboard data. Function keys carry no text; ctrl/cmd+F4 and alt+F4 are refused before dispatch. */
const KEY_SPECS = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  F1: { key: 'F1', code: 'F1', keyCode: 112 },
  F2: { key: 'F2', code: 'F2', keyCode: 113 },
  F3: { key: 'F3', code: 'F3', keyCode: 114 },
  F4: { key: 'F4', code: 'F4', keyCode: 115 },
  F5: { key: 'F5', code: 'F5', keyCode: 116 },
  F6: { key: 'F6', code: 'F6', keyCode: 117 },
  F7: { key: 'F7', code: 'F7', keyCode: 118 },
  F8: { key: 'F8', code: 'F8', keyCode: 119 },
  F9: { key: 'F9', code: 'F9', keyCode: 120 },
  F10: { key: 'F10', code: 'F10', keyCode: 121 },
  F11: { key: 'F11', code: 'F11', keyCode: 122 },
  F12: { key: 'F12', code: 'F12', keyCode: 123 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  Period: { key: '.', code: 'Period', keyCode: 190, text: '.', shifted: '>' },
  Comma: { key: ',', code: 'Comma', keyCode: 188, text: ',', shifted: '<' },
  Semicolon: { key: ';', code: 'Semicolon', keyCode: 186, text: ';', shifted: ':' },
  Colon: { key: ':', code: 'Semicolon', keyCode: 186, text: ':', shift: true },
  Quote: { key: "'", code: 'Quote', keyCode: 222, text: "'", shifted: '"' },
  Backquote: { key: '`', code: 'Backquote', keyCode: 192, text: '`', shifted: '~' },
  Slash: { key: '/', code: 'Slash', keyCode: 191, text: '/', shifted: '?' },
  Backslash: { key: '\\', code: 'Backslash', keyCode: 220, text: '\\', shifted: '|' },
  Minus: { key: '-', code: 'Minus', keyCode: 189, text: '-', shifted: '_' },
  Equal: { key: '=', code: 'Equal', keyCode: 187, text: '=', shifted: '+' },
  BracketLeft: { key: '[', code: 'BracketLeft', keyCode: 219, text: '[', shifted: '{' },
  BracketRight: { key: ']', code: 'BracketRight', keyCode: 221, text: ']', shifted: '}' },
}
const KEY_ALIASES = { right: 'ArrowRight', left: 'ArrowLeft', up: 'ArrowUp', down: 'ArrowDown' }
/** CDP Input.dispatchKeyEvent modifier bits. */
const MODIFIER_BITS = { alt: 1, ctrl: 2, meta: 4, shift: 8 }
/**
 * Modifier keys that can be held down across calls. A modifier is the only key
 * worth holding open-endedly: everything else has a bounded single-call hold.
 */
const MODIFIER_KEY_SPECS = {
  shift: { key: 'Shift', code: 'ShiftLeft', keyCode: 16, bit: MODIFIER_BITS.shift },
  control: { key: 'Control', code: 'ControlLeft', keyCode: 17, bit: MODIFIER_BITS.ctrl },
  ctrl: { key: 'Control', code: 'ControlLeft', keyCode: 17, bit: MODIFIER_BITS.ctrl },
  alt: { key: 'Alt', code: 'AltLeft', keyCode: 18, bit: MODIFIER_BITS.alt },
  meta: { key: 'Meta', code: 'MetaLeft', keyCode: 91, bit: MODIFIER_BITS.meta },
  cmd: { key: 'Meta', code: 'MetaLeft', keyCode: 91, bit: MODIFIER_BITS.meta },
  command: { key: 'Meta', code: 'MetaLeft', keyCode: 91, bit: MODIFIER_BITS.meta },
}
/** A hold can never wedge the executor, and a repeat can never flood the page. */
const KEY_HOLD_MAX_MS = 3_000
const KEY_REPEAT_MAX = 50
const KEY_REPEAT_INTERVAL_MS = 50
const KEY_HOLD_MAX_HELD = 4
const KEY_ACTIONS = new Set(['press', 'down', 'up'])
const PRESS_KEY_ARGS = ['key', 'modifiers', 'action', 'hold_ms', 'repeat', 'view', 'expect']

/**
 * Every printable ASCII character mapped to its physical key and key code.
 * Base characters carry their shifted symbol; shifted variants need shift.
 */
const KEY_CHAR_TABLE = (() => {
  /** @type {Record<string, {key: string, code: string, keyCode: number, shifted?: string, needsShift?: boolean}>} */
  const table = {}
  const add = (key, code, keyCode, extra = {}) => { table[key] = { key, code, keyCode, ...extra } }
  for (let index = 0; index < 26; index += 1) {
    const lower = String.fromCharCode(97 + index)
    const upper = lower.toUpperCase()
    add(lower, `Key${upper}`, 65 + index, { shifted: upper })
    add(upper, `Key${upper}`, 65 + index, { needsShift: true })
  }
  const digitShifted = [')', '!', '@', '#', '$', '%', '^', '&', '*', '(']
  for (let digit = 0; digit <= 9; digit += 1) {
    add(String(digit), `Digit${digit}`, 48 + digit, { shifted: digitShifted[digit] })
    add(digitShifted[digit], `Digit${digit}`, 48 + digit, { needsShift: true })
  }
  const punctuation = [
    ['`', 'Backquote', 192, '~'],
    ['-', 'Minus', 189, '_'],
    ['=', 'Equal', 187, '+'],
    ['[', 'BracketLeft', 219, '{'],
    [']', 'BracketRight', 221, '}'],
    ['\\', 'Backslash', 220, '|'],
    [';', 'Semicolon', 186, ':'],
    ["'", 'Quote', 222, '"'],
    [',', 'Comma', 188, '<'],
    ['.', 'Period', 190, '>'],
    ['/', 'Slash', 191, '?'],
  ]
  for (const [base, code, keyCode, shifted] of punctuation) {
    add(base, code, keyCode, { shifted })
    add(shifted, code, keyCode, { needsShift: true })
  }
  add(' ', 'Space', 32, { shifted: ' ' })
  return table
})()

export class BrowserError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message)
    this.name = 'BrowserError'
    this.code = code
  }
}

// The signal of the browser command whose code is running. The side panel runs
// commands one at a time in model order (same assumption as confirmGuardActive);
// nested execute() calls restore the outer signal.
let activeCommandSignal = null

/**
 * Stop a command whose panel disconnected or whose bridge cancelled it before
 * its next browser step. A closed panel must not keep typing or re-attach
 * chrome.debugger while a replacement panel needs it.
 * @param {AbortSignal | null | undefined} [signal]
 */
function assertCommandActive(signal = activeCommandSignal) {
  if (!signal?.aborted) return
  throw new BrowserError('COMMAND_ABORTED', 'The side panel disconnected or the command was cancelled before the next browser step; no further input was dispatched.')
}

/** @param {number} ms */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * @param {number} width
 * @param {number} height
 * @param {number} maxWidth
 */
export function scaleDimensions(width, height, maxWidth) {
  const w = Math.max(1, Math.round(Number(width) || 0))
  const h = Math.max(1, Math.round(Number(height) || 0))
  const cap = Math.max(1, Math.round(Number(maxWidth) || 0))
  if (w <= cap) return { width: w, height: h }
  const scale = cap / w
  return { width: cap, height: Math.max(1, Math.round(h * scale)) }
}

/**
 * @param {'up'|'down'|'left'|'right'} direction
 * @param {number|undefined} pages
 * @param {number|undefined} amountPx
 * @param {{width:number,height:number}} viewport
 */
export function computeScrollPixels(direction, pages, amountPx, viewport) {
  if (Number.isFinite(amountPx) && Number(amountPx) > 0) return Math.max(1, Math.round(Number(amountPx)))
  const vertical = direction === 'up' || direction === 'down'
  const base = vertical ? viewport.height : viewport.width
  const lengths = Number.isFinite(pages) && Number(pages) > 0 ? Number(pages) : 0.85
  return Math.max(1, Math.round(base * lengths))
}

/** @param {string | undefined} url */
/**
 * A browser-internal page (not about:), where trusted input never attaches.
 * @param {string} url
 */
export function isBrowserPageUrl(url) {
  return typeof url === 'string' && url.length > 0 && !url.toLowerCase().startsWith('about:') && isProtectedUrl(url)
}

export function isProtectedUrl(url) {
  if (typeof url !== 'string' || url.length === 0) return true
  const lower = url.toLowerCase()
  return lower.startsWith('chrome://')
    || lower.startsWith('edge://')
    || lower.startsWith('about:')
    || lower.startsWith('chrome-extension://')
    || lower.startsWith('devtools://')
    || lower.startsWith('view-source:')
    || lower.startsWith('https://chrome.google.com/webstore')
    || lower.startsWith('https://chromewebstore.google.com')
}

/** @param {import('./protocol.js').Settings} [settings] */
function normalizeSettings(settings) {
  return { ...DEFAULT_SETTINGS, ...(settings ?? {}) }
}

/** @returns {Promise<number>} */
async function getWindowId() {
  // A side panel belongs to its window. The background executor has none, so
  // it works in the browser window the user last used.
  if (typeof ServiceWorkerGlobalScope === 'undefined') {
    try {
      const current = await chrome.windows.getCurrent()
      if (current?.id !== undefined) return current.id
    } catch {
      // Fall through to the last focused window.
    }
  }
  const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] })
  if (last?.id === undefined) throw new BrowserError('NO_WINDOW', 'Chrome did not report an open browser window')
  return last.id
}

/**
 * @param {number} windowId
 * @returns {Promise<chrome.tabs.Tab>}
 */
async function getActiveTab(windowId) {
  const tabs = await chrome.tabs.query({ windowId, active: true })
  const tab = tabs[0]
  if (tab?.id === undefined) throw new BrowserError('NO_TAB', 'There is no active tab in this window')
  return tab
}

/**
 * @param {number} tabId
 * @param {number} windowId
 * @param {number} timeoutMs
 */
async function waitForTabComplete(tabId, windowId, timeoutMs) {
  const loaded = new Promise(resolve => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      chrome.tabs.onUpdated.removeListener(listener)
      clearTimeout(timer)
      resolve()
    }
    const listener = (id, info) => {
      if (id === tabId && info.status === 'complete') finish()
    }
    const timer = setTimeout(finish, timeoutMs)
    chrome.tabs.onUpdated.addListener(listener)
    chrome.tabs.get(tabId).then(tab => {
      if (tab.status === 'complete') finish()
    }).catch(finish)
  })
  await dialogManager.racePending(tabId, loaded)
}

async function waitForNewTabTransition(tab, windowId, timeoutMs = 2_500) {
  let current = tab
  const deadline = performance.now() + timeoutMs
  while (current?.id !== undefined && performance.now() < deadline) {
    const url = current.url ?? ''
    const transient = url.length === 0 || url.toLowerCase().startsWith('about:')
    if (!isProtectedUrl(url) && current.status === 'complete') return current
    if (!transient && isProtectedUrl(url) && current.status === 'complete') return current
    await waitForTabComplete(current.id, windowId, Math.max(150, Math.min(800, Math.round(deadline - performance.now()))))
    current = await chrome.tabs.get(current.id).catch(() => current)
    const nextUrl = current?.url ?? ''
    if (!isProtectedUrl(nextUrl) && current?.status === 'complete') return current
    if ((nextUrl.length === 0 || nextUrl.toLowerCase().startsWith('about:')) && current?.status === 'complete') {
      await new Promise(resolve => setTimeout(resolve, 120))
      current = await chrome.tabs.get(current.id).catch(() => current)
    }
  }
  return current
}

/**
 * @param {number} tabId
 * @param {Function} func
 * @param {unknown[]} args
 * @returns {Promise<any>}
 */
async function runInTab(tabId, func, args, timeoutMs = 4_000) {
  let results
  let timer
  try {
    results = await dialogManager.racePending(tabId, Promise.race([
      chrome.scripting.executeScript({
        target: { tabId },
        world: 'ISOLATED',
        func,
        args,
      }),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new BrowserError('SCRIPT_TIMEOUT', `The page script did not finish within ${timeoutMs}ms`)),
          timeoutMs,
        )
      }),
    ]))
  } catch (error) {
    if (error instanceof BrowserError || error?.code === 'DIALOG_PENDING') throw error
    throw new BrowserError('SCRIPT_FAILED', `Chrome could not run in this tab: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    clearTimeout(timer)
  }
  const result = results?.[0]?.result
  if (result === undefined) throw new BrowserError('SCRIPT_EMPTY', 'The page script returned no result')
  return result
}

/**
 * Run one page function in every frame of the tab and return the per-frame
 * results. Canvas apps keep the real editor (or the hidden event-target) in a
 * subframe, so a top-frame-only probe cannot see what happened there; one
 * scripting call covers all frames, which keeps the round-trip count the same as
 * the old top-frame calls. Frames that refuse injection are skipped; when the
 * whole call fails it falls back to the top frame.
 * @param {number} tabId
 * @param {Function} func
 * @param {unknown[]} [args]
 * @param {number} [timeoutMs]
 * @returns {Promise<Array<{frameId: number, result: any}>>}
 */
export async function runInAllFrames(tabId, func, args = [], timeoutMs = 3_000) {
  let results
  let timer
  try {
    results = await dialogManager.racePending(tabId, Promise.race([
      chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        world: 'ISOLATED',
        func,
        args,
      }),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new BrowserError('SCRIPT_TIMEOUT', `The page script did not finish within ${timeoutMs}ms`)),
          timeoutMs,
        )
      }),
    ]))
  } catch (error) {
    if (error?.code === 'DIALOG_PENDING') throw error
    if (error instanceof BrowserError && error.code !== 'SCRIPT_TIMEOUT') throw error
    // A hung third-party iframe (e.g. an embedded media widget) can stall
    // executeScript({allFrames:true}) even while the top frame is healthy.
    // Fall back once to frame 0 so top-frame probes still succeed.
    const fallbackTimeoutMs = error?.code === 'SCRIPT_TIMEOUT' ? Math.min(timeoutMs, 2_000) : timeoutMs
    try {
      const result = await runInTab(tabId, func, args, fallbackTimeoutMs)
      return [{ frameId: 0, result }]
    } catch (fallbackError) {
      if (fallbackError?.code === 'DIALOG_PENDING') throw fallbackError
      if (error instanceof BrowserError) throw error
      throw new BrowserError('SCRIPT_FAILED', `Chrome could not run in this tab: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return (Array.isArray(results) ? results : [])
    .filter(item => item && item.result !== undefined)
    .map(item => ({ frameId: Number(item.frameId) || 0, result: item.result }))
}

/**
 * Page-side timer: the active tab is not throttled like a hidden side panel.
 * A hidden tab clamps setTimeout to >=1 s, which would stretch every drag step
 * into a multi-second wait; MessageChannel tasks are not timer-throttled, so
 * pace with them while the tab is hidden (e.g. the user switched tabs mid-drag).
 */
function waitInPage(ms) {
  if (!document.hidden) return new Promise(resolve => setTimeout(resolve, ms))
  return new Promise(resolve => {
    const deadline = performance.now() + Math.max(0, Number(ms) || 0)
    const channel = new MessageChannel()
    channel.port1.onmessage = () => {
      if (performance.now() >= deadline) {
        channel.port1.close()
        channel.port2.close()
        resolve()
      } else {
        channel.port2.postMessage(0)
      }
    }
    channel.port2.postMessage(0)
  })
}

/** @param {number} tabId @param {number} ms */
async function pauseInTab(tabId, ms) {
  try {
    await runInTab(tabId, waitInPage, [ms], ms + 1_000)
  } catch {
    await sleep(ms)
  }
}

/** DOM-quiet window the post-batch settle waits for before the final view. */
export const BATCH_SETTLE_QUIET_MS = 90
/** Hard ceiling for the post-batch settle; a busy page is captured as it is. */
export const BATCH_SETTLE_MAX_MS = 350
/** Bounded wait for a navigation the last batch action started. */
const BATCH_SETTLE_NAVIGATION_MS = 2_500

/**
 * Wait for a short DOM-quiet window before a view is captured. A CSS exit
 * animation removes or reclasses its overlay first and fades it afterwards, so
 * a mutation-quiet window long enough to outlast the animation is the only
 * DOM-visible signal that the transition finished; capturing inside it
 * photographs a half-faded overlay that a follow-up click_at then aims at.
 * Self-contained page function; exported for unit tests.
 *
 * Bounded and honest: it never waits past `maxMs`, and it reports `settled:false`
 * when the window was never observed (or when the page cannot be observed at
 * all) instead of claiming a settle that did not happen.
 * @param {number} quietMs
 * @param {number} maxMs
 * @returns {Promise<{settled: boolean, waitedMs: number}>}
 */
export function settleQuietWindowPage(quietMs, maxMs) {
  const started = performance.now()
  const quiet = Math.max(0, Number(quietMs) || 0)
  const budget = Math.max(0, Number(maxMs) || 0)
  // Self-contained predicate (chrome.scripting serializes this function): ignore
  // pure CSS/style blink/spinner ticks so carets/spinners do not pin the wait.
  const isNoiseMutation = record => {
    if (record?.type !== 'attributes') return false
    if (record.attributeName !== 'style' && record.attributeName !== 'class') return false
    let cur = record.target
    for (let depth = 0; depth < 3 && cur; depth += 1) {
      if (cur.nodeType === 1) {
        const rawClass = typeof cur.className === 'string'
          ? cur.className
          : typeof cur.className?.baseVal === 'string'
            ? cur.className.baseVal
            : String(cur.getAttribute?.('class') ?? '')
        if (/kix-cursor|sketchy-text-caret|docs-texteventtarget|\b(caret|cursor-blink|blinking-cursor|spinner|loading-spinner)\b/i.test(rawClass)) {
          return true
        }
        const role = String(cur.getAttribute?.('role') ?? '').toLowerCase()
        const busy = String(cur.getAttribute?.('aria-busy') ?? '').toLowerCase()
        if (role === 'progressbar' || busy === 'true') return true
      }
      cur = cur.parentElement ?? null
    }
    return false
  }
  return new Promise(resolve => {
    let done = false
    let observer
    let lastActivityAt = started
    const finish = settled => {
      if (done) return
      done = true
      try { observer?.disconnect() } catch {}
      resolve({ settled, waitedMs: Math.round(performance.now() - started) })
    }
    try {
      if (typeof MutationObserver !== 'function' || !document.documentElement) return finish(false)
      observer = new MutationObserver(records => {
        if (!Array.isArray(records) || records.length === 0 || records.some(r => !isNoiseMutation(r))) {
          lastActivityAt = performance.now()
        }
      })
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true })
    } catch {
      return finish(false)
    }
    const tick = () => {
      if (done) return
      const now = performance.now()
      if (now - lastActivityAt >= quiet) return finish(true)
      if (now - started >= budget) return finish(false)
      setTimeout(tick, 20)
    }
    tick()
  })
}

/**
 * How long a click on a canvas-editor page (Google Docs/Sheets/Slides) looks for
 * a modal iframe that mounts after the click when none was visible at the click
 * result. It is a ceiling, not a delay: the poll ends at the first iframe found.
 */
export const LATE_MODAL_POLL_MS = 600

/**
 * Page-side paint wait for a burst: two animation frames (with a timer
 * fallback) on ordinary pages, or a brief mutation-quiet settle when an active
 * combobox / open listbox or menu popup is present (e.g. Google Docs Alt+/ menu
 * search or Ctrl+K link suggestions, which debounce listbox DOM swaps ~150-250ms).
 * Self-contained page function; exported for unit tests.
 * `lateModalMs` (default 0, max 1000) adds a bounded DOM-only poll for a modal
 * iframe that mounts after the call when none is visible yet; the first one
 * found is settled like an already-visible iframe.
 * @param {number} maxMs
 * @param {number} [lateModalMs]
 */
export function waitForPaint(maxMs, lateModalMs = 0) {
  return new Promise(resolveWith => {
    // Only a late-mount poll reports anything; every other call resolves undefined.
    let lateOutcome
    const resolve = () => resolveWith(lateOutcome)
    const active = document.activeElement
    const activeRole = String(active?.getAttribute?.('role') ?? '').toLowerCase()
    const hasActiveCombobox = Boolean(active) && (
      activeRole === 'combobox'
      || active?.getAttribute?.('aria-autocomplete') != null
      || active?.getAttribute?.('aria-expanded') === 'true'
      || active?.getAttribute?.('aria-controls') != null
      || active?.getAttribute?.('aria-owns') != null
    )
    const hasOpenPopup = hasActiveCombobox || (() => {
      try {
        const popups = document.querySelectorAll?.('[role="listbox"],[role="menu"]') ?? []
        for (const el of popups) {
          if (el.getAttribute?.('aria-hidden') === 'true') continue
          const r = el.getBoundingClientRect?.()
          if (!r || r.width < 10 || r.height < 10) continue
          const s = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null
          if (!s || (s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0)) return true
        }
      } catch {}
      return false
    })()
    let visibleModalCount = 0
    const scanPendingModalIframes = () => {
      const found = []
      visibleModalCount = 0
      try {
        const vw = typeof window !== 'undefined' ? (window.innerWidth || 0) : 0
        const vh = typeof window !== 'undefined' ? (window.innerHeight || 0) : 0
        const settled = typeof WeakMap === 'function'
          ? (globalThis.__crazyagentModalIframes ?? (globalThis.__crazyagentModalIframes = new WeakMap()))
          : null
        const frames = document.querySelectorAll?.('iframe') ?? []
        for (const el of frames) {
          if (String(el?.tagName ?? '').toLowerCase() !== 'iframe') continue
          const src = String(el.getAttribute?.('src') ?? '')
          const r = el.getBoundingClientRect?.()
          const s = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null
          const inDialog = Boolean(el.closest?.('[role="dialog"]:not([aria-hidden="true"]),[aria-modal="true"],dialog[open]'))
          const hiddenByStyle = Boolean(s) && (
            s.display === 'none'
            || s.visibility === 'hidden'
            || (!inDialog && Number(s.opacity) === 0)
          )
          const inViewport = Boolean(r) && r.width >= 200 && r.height >= 120
            && (vw <= 0 || (r.right > 0 && r.left < vw))
            && (vh <= 0 || (r.bottom > 0 && r.top < vh))
          const visible = el.getAttribute?.('aria-hidden') !== 'true' && !hiddenByStyle && inViewport
          if (!visible) {
            if (settled?.has(el)) settled.set(el, { visible: false, src })
            continue
          }
          let isModalOverlay = inDialog
          if (!isModalOverlay) {
            const coversViewport = vw > 0 && vh > 0 && (r.width * r.height) >= (vw * vh * 0.15)
            let cur = el
            for (let depth = 0; depth < 6 && cur; depth += 1) {
              const cs = typeof getComputedStyle === 'function' ? getComputedStyle(cur) : null
              const pos = cs?.position
              const z = Number.parseInt(String(cs?.zIndex ?? ''), 10)
              if ((pos === 'fixed' || pos === 'absolute') && ((Number.isFinite(z) && z >= 10) || coversViewport)) {
                isModalOverlay = true
                break
              }
              cur = cur.parentElement
            }
          }
          if (!isModalOverlay) continue
          visibleModalCount += 1
          const prev = settled?.get(el)
          if (prev?.visible === true && prev.src === src) continue
          found.push({ el, src, settled })
        }
      } catch {}
      return found
    }
    const lateBudgetMs = Math.min(Math.max(Number(lateModalMs) || 0, 0), 1_000)
    const settle = pendingModalIframes => {
      if (!hasOpenPopup && pendingModalIframes.length === 0) {
        let finished = false
        const finish = () => {
          if (finished) return
          finished = true
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(finish, Math.max(0, maxMs))
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => requestAnimationFrame(finish))
        }
        return
      }
      const quietMs = 80
      const hasPendingIframe = pendingModalIframes.length > 0
      const requestedMax = Number(maxMs)
      const idleCapMs = hasPendingIframe
        ? Math.max(requestedMax || 120, 750)
        : hasActiveCombobox
          ? (Number.isFinite(requestedMax) && requestedMax > 0 && requestedMax < 260 ? requestedMax : 260)
          : (Number.isFinite(requestedMax) && requestedMax > 0 && requestedMax < 90 ? requestedMax : 90)
      const hardCapMs = hasPendingIframe
        ? Math.max(idleCapMs, 750)
        : hasActiveCombobox
          ? Math.max(idleCapMs + 180, 440)
          : Math.max(idleCapMs + 160, 250)
      const isNoiseMutation = record => {
        if (record?.type !== 'attributes') return false
        if (record.attributeName !== 'style' && record.attributeName !== 'class') return false
        let cur = record.target
        for (let depth = 0; depth < 3 && cur; depth += 1) {
          if (cur.nodeType === 1) {
            const rawClass = typeof cur.className === 'string'
              ? cur.className
              : typeof cur.className?.baseVal === 'string'
                ? cur.className.baseVal
                : String(cur.getAttribute?.('class') ?? '')
            if (/kix-cursor|sketchy-text-caret|docs-texteventtarget|\b(caret|cursor-blink|blinking-cursor|spinner|loading-spinner)\b/i.test(rawClass)) {
              return true
            }
            const role = String(cur.getAttribute?.('role') ?? '').toLowerCase()
            const busy = String(cur.getAttribute?.('aria-busy') ?? '').toLowerCase()
            if (role === 'progressbar' || busy === 'true') return true
          }
          cur = cur.parentElement ?? null
        }
        return false
      }
      let finished = false
      let settleTimer
      let loadPaintTimer
      let observer
      const loadCleanups = []
      const finish = () => {
        if (finished) return
        finished = true
        clearTimeout(settleTimer)
        clearTimeout(loadPaintTimer)
        clearTimeout(hardTimer)
        observer?.disconnect()
        for (const cleanup of loadCleanups) {
          try { cleanup() } catch {}
        }
        for (const entry of pendingModalIframes) {
          try { entry.settled?.set(entry.el, { visible: true, src: entry.src }) } catch {}
        }
        if (typeof requestAnimationFrame === 'function') {
          let rafDone = false
          const done = () => {
            if (rafDone) return
            rafDone = true
            clearTimeout(rafTimer)
            resolve()
          }
          const rafTimer = setTimeout(done, 50)
          requestAnimationFrame(done)
        } else {
          resolve()
        }
      }
      const hardTimer = setTimeout(finish, hardCapMs)
      if (hasPendingIframe) {
        let remaining = 0
        const schedulePostLoadPaint = () => {
          clearTimeout(loadPaintTimer)
          loadPaintTimer = setTimeout(finish, 120)
        }
        for (const entry of pendingModalIframes) {
          let sameOriginLoaded = false
          try {
            const doc = entry.el.contentDocument
            if (doc && doc.readyState === 'complete' && (doc.body?.childElementCount ?? 0) > 0) {
              sameOriginLoaded = true
            }
          } catch {}
          if (sameOriginLoaded) continue
          if (typeof entry.el.addEventListener === 'function') {
            remaining += 1
            const onLoad = () => {
              remaining -= 1
              if (remaining <= 0) schedulePostLoadPaint()
            }
            entry.el.addEventListener('load', onLoad, { once: true })
            loadCleanups.push(() => entry.el.removeEventListener?.('load', onLoad))
          }
        }
        if (remaining === 0) schedulePostLoadPaint()
      } else {
        settleTimer = setTimeout(finish, idleCapMs)
        try {
          if (typeof MutationObserver === 'function' && document.documentElement) {
            observer = new MutationObserver(records => {
              if (Array.isArray(records) && records.length > 0 && records.every(isNoiseMutation)) return
              clearTimeout(settleTimer)
              settleTimer = setTimeout(finish, quietMs)
            })
            observer.observe(document.documentElement, {
              subtree: true,
              childList: true,
              characterData: true,
              attributes: true,
              attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'aria-expanded', 'aria-activedescendant'],
            })
          }
        } catch {
          // Fall back to the timer when MutationObserver cannot attach.
        }
      }
    }
    const initialPending = scanPendingModalIframes()
    // An overlay that is already visible (even one settled earlier) is in the
    // view the model gets, so there is nothing late to wait for.
    if (hasOpenPopup || initialPending.length > 0 || visibleModalCount > 0 || lateBudgetMs <= 0) {
      settle(initialPending)
      return
    }
    // Nothing is visible yet. A modal iframe that mounts after the click (the
    // Docs Share dialog appears a few hundred ms later) is looked for in the
    // page for a bounded time and then settled like an already-visible one.
    // This only reads the DOM and sends no input.
    const pollStartedAt = performance.now()
    const pollLate = () => {
      const found = scanPendingModalIframes()
      const waitedMs = Math.round(performance.now() - pollStartedAt)
      if (found.length > 0 || waitedMs >= lateBudgetMs) {
        lateOutcome = { lateModal: found.length > 0 ? 'found' : 'none', waitedMs }
        settle(found)
        return
      }
      setTimeout(pollLate, 50)
    }
    setTimeout(pollLate, 50)
  })
}

const NETWORK_QUIET_CAP_MS = 2_500
const NETWORK_QUIET_POLL_MS = 50
const NETWORK_QUIET_POST_MS = 60
const NETWORK_SLOW_URL_LIMIT = 50
/** @type {Map<number, {pending: Map<string, {at: number, urlKey: string}>, slowUrls: Set<string>}>} */
const networkByTab = new Map()
/** @type {Map<number, number>} */
const lastInputAtByTab = new Map()
let networkListenerRegistered = false

function networkUrlKey(url) {
  try {
    const parsed = new URL(String(url ?? ''))
    return `${parsed.origin}${parsed.pathname}`
  } catch {
    return String(url ?? '').slice(0, 200)
  }
}

function onNetworkEvent(source, method, params) {
  const tabId = source?.tabId
  if (!Number.isSafeInteger(tabId)) return
  const state = networkByTab.get(tabId)
  if (!state) return
  if (method === 'Network.requestWillBeSent') {
    if (params?.type !== 'XHR' && params?.type !== 'Fetch') return
    const urlKey = networkUrlKey(params?.request?.url)
    if (state.slowUrls.has(urlKey)) return
    state.pending.set(String(params?.requestId), { at: Date.now(), urlKey })
    return
  }
  if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
    state.pending.delete(String(params?.requestId))
  }
}

async function enableNetworkTracking(tabId) {
  if (!globalThis.chrome?.debugger?.onEvent) return
  if (!networkListenerRegistered) {
    networkListenerRegistered = true
    chrome.debugger.onEvent.addListener(onNetworkEvent)
  }
  if (networkByTab.has(tabId)) return
  networkByTab.set(tabId, { pending: new Map(), slowUrls: new Set() })
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Network.enable', {})
  } catch {
    // Network tracking is a settle optimization; input must never fail for it.
    networkByTab.delete(tabId)
  }
}

function disableNetworkTracking(tabId) {
  networkByTab.delete(tabId)
  lastInputAtByTab.delete(tabId)
}

/**
 * Wait, bounded, for XHR/fetch requests the last action started to finish so a
 * slow SPA response is not photographed half-rendered. URLs still open at the
 * cap (long polls, SSE, analytics) are remembered and never block again.
 * @param {number} tabId
 */
async function awaitNetworkQuiet(tabId) {
  const state = networkByTab.get(tabId)
  if (!state || state.pending.size === 0) return
  const since = lastInputAtByTab.get(tabId) ?? 0
  const tracked = () => [...state.pending.entries()].filter(([, entry]) => entry.at >= since)
  if (tracked().length === 0) return
  const deadline = Date.now() + NETWORK_QUIET_CAP_MS
  while (Date.now() < deadline && tracked().length > 0) {
    if (activeCommandSignal?.aborted === true) return
    await new Promise(resolve => setTimeout(resolve, NETWORK_QUIET_POLL_MS))
  }
  // Anything still open at the cap (long polls, SSE, analytics) is dropped from
  // tracking and remembered, so one slow URL can never block a later action.
  for (const [requestId, entry] of tracked()) {
    if (state.slowUrls.size < NETWORK_SLOW_URL_LIMIT) state.slowUrls.add(entry.urlKey)
    state.pending.delete(requestId)
  }
  await pauseInTab(tabId, NETWORK_QUIET_POST_MS).catch(() => {})
}

/** Network-settle internals, exported for unit tests only. */
export const networkSettle = Object.freeze({
  enable: enableNetworkTracking,
  disable: disableNetworkTracking,
  markActionStart: tabId => { lastInputAtByTab.set(tabId, Date.now()) },
  awaitQuiet: awaitNetworkQuiet,
  pending: tabId => [...(networkByTab.get(tabId)?.pending.values() ?? [])],
  slowUrls: tabId => [...(networkByTab.get(tabId)?.slowUrls ?? [])],
})

/**
 * Settle after input before the capture. Without settle_ms this is an adaptive
 * paint wait (two frames, ~120ms ceiling; up to ~750ms once for a newly opened
 * modal iframe), then a bounded wait for XHR/fetch the action started. An
 * explicit settle_ms waits that long in the page, because the hidden side
 * panel's timers are throttled.
 * @param {number} tabId
 * @param {number|undefined} settleMs
 */
async function settleAfterInput(tabId, settleMs) {
  if (settleMs !== undefined) {
    if (settleMs > 0) await pauseInTab(tabId, settleMs)
    return
  }
  try {
    await runInTab(tabId, waitForPaint, [120], 1_600)
  } catch {
    await pauseInTab(tabId, 120)
  }
  await awaitNetworkQuiet(tabId)
}

let activeDebuggerRun = null
let debuggerCleanup = null
let debuggerDetachWatcher = false
const dialogManager = new DialogManager({ onBlockingDialog: tabId => invalidateRoleClickTab(tabId) })

function throwPendingDialog(tabId) {
  const pending = dialogManager.pending(tabId)
  if (!pending) return
  const error = new BrowserError('DIALOG_PENDING', `A JavaScript ${pending.type} dialog is pending: ${pending.message}`)
  error.dialog = pending
  throw error
}

async function finishDebuggerOperation(tabId) {
  await dialogManager.waitForAutomatic(tabId)
  throwPendingDialog(tabId)
}

const DEBUGGER_BUSY_PATTERN = /already attached|another debugger/i
const DEBUGGER_BUSY_MESSAGE = 'Another debugger (DevTools or another extension) is attached to this tab. Close DevTools and try again.'

/**
 * Release a session this extension itself left attached: a side panel closed
 * mid-turn, or a restarted background executor, keeps its attachment, and only
 * one executor runs at a time, so nothing uses it. Chrome detaches a session
 * only for the extension that attached it, so success proves it was ours;
 * DevTools or another extension makes detach fail and stays a busy debugger.
 * @returns {Promise<boolean>} true when a stale session of ours was released
 */
async function releaseOwnStaleAttachment(tabId) {
  try {
    await chrome.debugger.detach({ tabId })
  } catch {
    return false
  }
  dialogManager.detach(tabId)
  return true
}

/** Attach one tab or preserve the existing external-debugger error contract. */
async function attachDebugger(tabId) {
  try {
    await chrome.debugger.attach({ tabId }, '1.3')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!DEBUGGER_BUSY_PATTERN.test(message)) {
      throw new BrowserError('DEBUGGER_FAILED', `Could not attach trusted input to this tab: ${message}`)
    }
    if (!await releaseOwnStaleAttachment(tabId)) throw new BrowserError('DEBUGGER_BUSY', DEBUGGER_BUSY_MESSAGE)
    try {
      await chrome.debugger.attach({ tabId }, '1.3')
    } catch (retryError) {
      const retryMessage = retryError instanceof Error ? retryError.message : String(retryError)
      if (DEBUGGER_BUSY_PATTERN.test(retryMessage)) throw new BrowserError('DEBUGGER_BUSY', DEBUGGER_BUSY_MESSAGE)
      throw new BrowserError('DEBUGGER_FAILED', `Could not attach trusted input to this tab: ${retryMessage}`)
    }
  }
  try {
    await dialogManager.attach(tabId)
  } catch (error) {
    await detachDebugger(tabId)
    throw new BrowserError('DEBUGGER_FAILED', `Could not initialize native dialog handling: ${error instanceof Error ? error.message : String(error)}`)
  }
  await enableNetworkTracking(tabId)
}

async function detachDebugger(tabId) {
  try {
    await chrome.debugger.detach({ tabId }).catch(() => {})
  } finally {
    dialogManager.detach(tabId)
    disableNetworkTracking(tabId)
  }
}

/**
 * Keys this executor attempted keyDown for and has not released yet, per tab.
 * Even a rejected dispatch may have delivered input, so turn end, a debugger
 * detach, and an explicit action:"up" all try to release them. A key that
 * cannot be released stays tracked: the next release attempt retries it and
 * the model is told it is still held. `url` is the document that received the
 * keydown, so a navigation can drop an entry whose key state is already gone.
 * @type {Map<number, Map<string, {spec: {key: string, code: string, keyCode: number}, bit: number, url?: string, releasing?: Promise<boolean>}>>}
 */
const heldKeysByTab = new Map()

function trackHeldKey(tabId, spec, bit, url) {
  const held = heldKeysByTab.get(tabId) ?? new Map()
  held.set(spec.key, { spec, bit, url })
  heldKeysByTab.set(tabId, held)
}

function untrackHeldKey(tabId, name) {
  const held = heldKeysByTab.get(tabId)
  if (!held) return
  held.delete(name)
  if (held.size === 0) heldKeysByTab.delete(tabId)
}

/** Modifier bits of the keys still held on one tab, for later trusted input. */
function heldModifierMask(tabId) {
  let mask = 0
  for (const entry of heldKeysByTab.get(tabId)?.values() ?? []) mask |= entry.bit
  return mask
}

/** @returns {string[]} canonical names of the keys still held on one tab */
function heldKeyNames(tabId) {
  return [...(heldKeysByTab.get(tabId)?.keys() ?? [])]
}

/**
 * Trusted input params with the modifiers this executor still holds on one
 * tab, so a held shift reaches a later click as `event.shiftKey`.
 * @param {number} tabId
 * @param {string} method
 * @param {Record<string, any>} params
 */
function withHeldModifiers(tabId, method, params) {
  if (method !== 'Input.dispatchMouseEvent' && method !== 'Input.dispatchKeyEvent') return params
  if (!params || typeof params !== 'object') return params
  return { ...params, modifiers: (Number(params.modifiers) || 0) | heldModifierMask(tabId) }
}

/**
 * Release a tracked key, sharing an in-flight keyUp with detach/turn cleanup.
 * Only a successful release removes the entry; failures remain retryable.
 * @param {number} tabId
 * @param {string} name canonical key name
 * @returns {Promise<boolean>} whether the key is released
 */
async function sendHeldKeyUp(tabId, name) {
  const entry = heldKeysByTab.get(tabId)?.get(name)
  if (!entry) return true
  if (entry.releasing) return entry.releasing
  entry.releasing = (async () => {
    try {
      await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: entry.spec.key,
        code: entry.spec.code,
        windowsVirtualKeyCode: entry.spec.keyCode,
        nativeVirtualKeyCode: entry.spec.keyCode,
        modifiers: heldModifierMask(tabId) & ~entry.bit,
      })
      if (heldKeysByTab.get(tabId)?.get(name) === entry) untrackHeldKey(tabId, name)
      return true
    } catch {
      return false
    }
  })()
  const released = await entry.releasing
  if (!released) delete entry.releasing
  return released
}

/**
 * Best-effort keyUp in reverse press order (main key before its modifiers).
 * A failed release stays tracked so a later action:"up" can retry it.
 * @param {number} tabId
 * @returns {Promise<{released: string[], unreleased: string[]}>}
 */
async function releaseHeldKeys(tabId) {
  const held = heldKeysByTab.get(tabId)
  if (!held || held.size === 0) return { released: [], unreleased: [] }
  const released = []
  const unreleased = []
  for (const name of [...held.keys()].reverse()) {
    if (await sendHeldKeyUp(tabId, name)) {
      released.push(name)
    } else {
      unreleased.push(name)
    }
  }
  return { released, unreleased }
}

/**
 * Drop held keys whose document is gone. A key belongs to the document that
 * received its keydown: after a navigation the old key state no longer exists,
 * so keeping the entry would silently apply the modifier to the new page.
 * @param {{id: number, url?: string}} tab
 * @returns {Promise<string[]>} names that were dropped
 */
async function releaseStaleHeldKeys(tab) {
  const held = heldKeysByTab.get(tab.id)
  if (!held) return []
  const dropped = []
  for (const [name, entry] of [...held]) {
    if (entry.url === undefined || entry.url === tab.url) continue
    await sendHeldKeyUp(tab.id, name)
    // The document that held the key is gone either way, so the entry goes.
    untrackHeldKey(tab.id, name)
    dropped.push(name)
  }
  return dropped
}

/**
 * Release after the debugger went away: the session that held the key is gone,
 * so one reattach is tried before giving up. Never throws — an unreleasable
 * key stays tracked and is reported to the model.
 * @param {number} tabId
 */
async function releaseHeldKeysAfterDetach(tabId) {
  const first = await releaseHeldKeys(tabId)
  if (first.unreleased.length === 0) return first
  try {
    await attachDebugger(tabId)
  } catch {
    return first
  }
  try {
    return await releaseHeldKeys(tabId)
  } finally {
    await detachDebugger(tabId)
  }
}

function watchDebuggerDetach() {
  if (debuggerDetachWatcher || !globalThis.chrome?.debugger?.onDetach) return
  debuggerDetachWatcher = true
  chrome.debugger.onDetach.addListener(source => {
    if (source.tabId !== undefined) disableNetworkTracking(source.tabId)
    if (activeDebuggerRun && !debuggerCleanup && source.tabId !== undefined) activeDebuggerRun.attachments.delete(source.tabId)
    if (source.tabId !== undefined && heldKeysByTab.has(source.tabId)) {
      void releaseHeldKeysAfterDetach(source.tabId).catch(() => {})
    }
  })
}

async function ensureDebuggerAttachment(run, tabId) {
  if (!run.active || activeDebuggerRun !== run) throw new BrowserError('DEBUGGER_RUN_ENDED', 'The agent turn ended before trusted input could run.')
  assertCommandActive()
  watchDebuggerDetach()
  let attachment = run.attachments.get(tabId)
  if (attachment === undefined) {
    attachment = attachDebugger(tabId)
    run.attachments.set(tabId, attachment)
  }
  await attachment
  if (!run.active || activeDebuggerRun !== run) {
    await detachDebugger(tabId)
    throw new BrowserError('DEBUGGER_RUN_ENDED', 'The agent turn ended before trusted input could run.')
  }
}

/** Start retaining the debugger banner for one agent turn. */
export function beginDebuggerRun() {
  if (activeDebuggerRun?.active) return activeDebuggerRun.started
  const previousCleanup = debuggerCleanup
  const run = { active: true, attachments: new Map(), operations: new Set(), started: null }
  activeDebuggerRun = run
  agentCursor.start()
  run.started = (async () => {
    if (previousCleanup) await previousCleanup.catch(() => {})
    if (!run.active || activeDebuggerRun !== run) return
    const tab = await getActiveTab(await getWindowId())
    await ensureDebuggerAttachment(run, tab.id)
  })()
  return run.started
}

async function prepareDebuggerRunTab(tabId) {
  const run = activeDebuggerRun
  if (!run?.active) return
  await run.started.catch(() => {})
  if (!run.active || activeDebuggerRun !== run) return
  await ensureDebuggerAttachment(run, tabId)
}

async function prepareDebuggerCommand() {
  const run = activeDebuggerRun
  if (!run?.active) return
  await run.started.catch(() => {})
  if (!run.active || activeDebuggerRun !== run) return
  const tab = await getActiveTab(await getWindowId())
  await ensureDebuggerAttachment(run, tab.id)
}

/** Detach every tab used by the turn after in-flight trusted input settles. */
export async function endDebuggerRun() {
  const run = activeDebuggerRun
  if (!run) {
    if (debuggerCleanup) await debuggerCleanup
    for (const tabId of [...heldKeysByTab.keys()]) await releaseHeldKeys(tabId).catch(() => {})
    return
  }
  run.active = false
  if (activeDebuggerRun === run) activeDebuggerRun = null
  agentCursor.stop()
  const cleanup = (async () => {
    await run.started.catch(() => {})
    await Promise.allSettled([...run.operations])
    // A held key must never survive the turn: release before detaching.
    for (const tabId of [...heldKeysByTab.keys()]) await releaseHeldKeys(tabId).catch(() => {})
    for (const [tabId, attachment] of run.attachments) {
      const attached = await attachment.then(() => true).catch(() => false)
      if (attached) await detachDebugger(tabId)
    }
  })()
  debuggerCleanup = cleanup
  await cleanup
  if (debuggerCleanup === cleanup) debuggerCleanup = null
}

async function runDebuggerOperation(tabId, fn) {
  lastInputAtByTab.set(tabId, Date.now())
  try {
    const result = await fn()
    await finishDebuggerOperation(tabId)
    return result
  } catch (error) {
    await dialogManager.waitForAutomatic(tabId)
    throwPendingDialog(tabId)
    throw error
  }
}

/**
 * Use a turn-scoped debugger lease when active; otherwise detach after one op.
 * @param {number} tabId
 * @param {() => Promise<any>} fn
 */
export async function withDebugger(tabId, fn) {
  assertCommandActive()
  const run = activeDebuggerRun
  if (run?.active) {
    const operation = (async () => {
      await ensureDebuggerAttachment(run, tabId)
      return runDebuggerOperation(tabId, fn)
    })()
    run.operations.add(operation)
    try {
      return await operation
    } finally {
      run.operations.delete(operation)
    }
  }
  await attachDebugger(tabId)
  try {
    return await runDebuggerOperation(tabId, fn)
  } finally {
    await detachDebugger(tabId)
  }
}

const agentCursor = createAgentCursor({
  run: (tabId, func, args, timeoutMs) => {
    // A native dialog blocks every script in the page; waiting on it only adds delay.
    if (dialogManager.pending(tabId)) throw new BrowserError('DIALOG_PENDING', 'A native dialog is open')
    return runInTab(tabId, func, args, timeoutMs)
  },
  activeTabId: async () => (await getActiveTab(await getWindowId())).id,
})

/** Rough centre of a label in its own frame; the click itself re-measures everything. */
function labelCentrePage(label) {
  const element = globalThis.__crazyagent?.byId?.get(label)
  if (!element?.isConnected) return null
  const rect = element.getBoundingClientRect()
  return {
    x: Math.max(0, Math.min(window.innerWidth - 1, rect.left + rect.width / 2)),
    y: Math.max(0, Math.min(window.innerHeight - 1, rect.top + rect.height / 2)),
  }
}

/** Glide the visible cursor to a label before acting on it. */
async function glideToLabel(tab, target, options) {
  if (!agentCursor.isActive()) return
  const centre = await runInFrame(tab.id, target.frameId, labelCentrePage, [target.localId], 400).catch(() => null)
  if (!centre) return
  let { x, y } = centre
  if (target.frameId !== 0) {
    const frames = await listRoleClickFrames(tab.id).catch(() => [])
    const frame = frames.find(item => item.frameId === target.frameId)
    if (!Number.isFinite(frame?.viewportX)) return
    x += frame.viewportX
    y += frame.viewportY
  }
  await agentCursor.moveTo(tab.id, x, y, options)
}

/** Dispatch a trusted left click at CSS viewport coordinates. */
async function trustedClick(tabId, x, y, { glideMs } = {}) {
  void agentCursor.moveTo(tabId, x, y, { press: true, maxMs: glideMs ?? 140 })
  const base = { x, y, button: 'left', clickCount: 1, modifiers: heldModifierMask(tabId) }
  await dialogManager.racePending(tabId, (async () => {
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0, modifiers: base.modifiers })
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...base })
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...base })
  })())
}

/**
 * Dispatch a trusted left click. The cursor is not awaited here: Docs measures
 * these coordinates and needs the click to follow with no added delay.
 */
async function docsTrustedClick(tabId, x, y) {
  void agentCursor.moveTo(tabId, x, y, { press: true, maxMs: 220 })
  const base = { x, y, button: 'left', clickCount: 1, modifiers: heldModifierMask(tabId) }
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0, modifiers: base.modifiers })
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...base })
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...base })
}

async function docsTrustedHover(tabId, x, y) {
  void agentCursor.moveTo(tabId, x, y, { maxMs: 220 })
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0, modifiers: heldModifierMask(tabId) })
}

/** Revalidate after hover, then dispatch or settle the complete trusted click. */
async function roleTrustedClick(tabId, x, y, hooks = {}) {
  void agentCursor.moveTo(tabId, x, y, { press: true, maxMs: 140 })
  const base = { x, y, button: 'left', clickCount: 1, modifiers: heldModifierMask(tabId) }
  const release = () => chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...base })
  let pressed = false
  let released = false
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', clickCount: 0, modifiers: base.modifiers })
    if (await hooks.beforePress?.() === false) throw new BrowserError('ROLE_CLICK_STALE_TARGET', 'The role target changed after hover')
    pressed = true
    hooks.onPress?.()
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...base })
    await release()
    released = true
  } catch (error) {
    if (pressed && !released) {
      try {
        await release()
        released = true
      } catch (settleError) {
        throw new BrowserError('ROLE_CLICK_UNSETTLED', `Trusted mouse input could not be settled: ${settleError instanceof Error ? settleError.message : String(settleError)}`)
      }
    }
    throw error
  }
}

/** Dispatch a trusted wheel event at CSS viewport coordinates. */
async function trustedWheel(tabId, x, y, deltaX, deltaY) {
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x,
    y,
    deltaX,
    deltaY,
    modifiers: heldModifierMask(tabId),
  })
}

/**
 * Synthetic fallback when trusted input is unavailable. A burst dispatches the
 * full pointer/mouse sequence at every point in one page script, so a failed
 * debugger attach costs one round trip rather than one per point.
 * @param {Array<{x: number, y: number}>} points
 * @returns {boolean[]} whether an element existed at each point
 */
function syntheticClickBurst(points) {
  const clickPoint = (x, y) => {
    const el = document.elementFromPoint(x, y)
    if (!el) return false
    const base = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, button: 0, detail: 1 }
    el.dispatchEvent(new PointerEvent('pointerdown', { ...base, buttons: 1, pointerType: 'mouse', isPrimary: true }))
    el.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1 }))
    el.dispatchEvent(new PointerEvent('pointerup', { ...base, buttons: 0, pointerType: 'mouse', isPrimary: true }))
    el.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }))
    el.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0 }))
    return true
  }
  return points.map(point => clickPoint(point.x, point.y))
}

/** Synthetic wheel fallback. */
function syntheticWheelAtPoint(x, y, deltaX, deltaY) {
  const el = document.elementFromPoint(x, y) || document.body
  if (!el) return false
  el.dispatchEvent(new WheelEvent('wheel', { deltaX, deltaY, clientX: x, clientY: y, bubbles: true, cancelable: true }))
  return true
}

function dataUrlToBlob(dataUrl, fallbackMime = 'image/jpeg') {
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return null
  const header = dataUrl.slice(0, comma)
  if (!/;base64$/i.test(header) || typeof atob !== 'function' || typeof Blob !== 'function') return null
  const mimeMatch = /^data:([^;,]+)/i.exec(header)
  const mimeType = mimeMatch?.[1] || fallbackMime
  try {
    const binary = atob(dataUrl.slice(comma + 1))
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
    return new Blob([bytes], { type: mimeType })
  } catch {
    return null
  }
}

async function decodeDataUrlBitmap(dataUrl) {
  const blob = dataUrlToBlob(dataUrl) ?? await (await fetch(dataUrl)).blob()
  return createImageBitmap(blob)
}

async function decodeImageBitmap(image) {
  return decodeDataUrlBitmap(`data:${image.mimeType};base64,${image.data}`)
}

/**
 * Read a square CSS region as a small RGBA sample from a decoded bitmap.
 * @param {ImageBitmap} bitmap
 * @param {{x: number, y: number, w: number, h: number}} rect
 * @param {number} cssPerImagePixel
 * @param {number} size
 */
function sampleBitmapRegion(bitmap, rect, cssPerImagePixel, size = 64) {
  const sx = Math.max(0, Math.round(rect.x / cssPerImagePixel))
  const sy = Math.max(0, Math.round(rect.y / cssPerImagePixel))
  const sw = Math.max(1, Math.min(bitmap.width - sx, Math.round(rect.w / cssPerImagePixel)))
  const sh = Math.max(1, Math.min(bitmap.height - sy, Math.round(rect.h / cssPerImagePixel)))
  const canvas = typeof OffscreenCanvas === 'function'
    ? new OffscreenCanvas(size, size)
    : (() => { const el = document.createElement('canvas'); el.width = size; el.height = size; return el })()
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new BrowserError('DIFF_FAILED', 'Could not sample the screenshot for pixel comparison')
  context.drawImage(bitmap, sx, sy, sw, sh, 0, 0, size, size)
  return context.getImageData(0, 0, size, size).data
}

/**
 * Compare two captured views in a square region around a point, falling back to
 * a tight local window for small icon toggles (< 0.4% of a 240x240 region).
 * @param {{image: Record<string, any>, viewport: Record<string, any>} | undefined} before
 * @param {Record<string, any>} after
 * @param {number} cssX
 * @param {number} cssY
 * @param {number} radius
 */
async function diffRegion(before, after, cssX, cssY, radius = 120) {
  const beforeImage = cleanImageFor(before?.image) ?? before?.image
  const afterImage = cleanImageFor(after?.image) ?? after?.image
  if (!beforeImage?.data || !afterImage?.data) return { changed: false, percent: 0, mean: 0 }
  const beforeScale = before.viewport.width / beforeImage.width
  const afterScale = after.viewport.width / afterImage.width
  let beforeBitmap
  let afterBitmap
  try {
    ;[beforeBitmap, afterBitmap] = await Promise.all([
      decodeImageBitmap(beforeImage),
      decodeImageBitmap(afterImage),
    ])
    const wideRect = { x: cssX - radius, y: cssY - radius, w: radius * 2, h: radius * 2 }
    const wide = computePixelDiff(
      sampleBitmapRegion(beforeBitmap, wideRect, beforeScale, 64),
      sampleBitmapRegion(afterBitmap, wideRect, afterScale, 64),
      { pixelThreshold: 18, percentThreshold: 0.4 },
    )
    if (!wide.changed && radius <= 160) {
      const localRadius = Math.min(28, radius)
      const localRect = { x: cssX - localRadius, y: cssY - localRadius, w: localRadius * 2, h: localRadius * 2 }
      const local = computePixelDiff(
        sampleBitmapRegion(beforeBitmap, localRect, beforeScale, 32),
        sampleBitmapRegion(afterBitmap, localRect, afterScale, 32),
        { pixelThreshold: 24, percentThreshold: 1.5 },
      )
      if (local.changed) return { ...local, local: true }
    }
    return wide
  } finally {
    beforeBitmap?.close?.()
    afterBitmap?.close?.()
  }
}

/**
 * Run one page function in a specific frame.
 * @param {number} tabId
 * @param {number} frameId
 * @param {Function} func
 * @param {unknown[]} args
 * @param {number} [timeoutMs]
 */
async function runInFrame(tabId, frameId, func, args, timeoutMs = 4_000) {
  let results
  let timer
  try {
    results = await dialogManager.racePending(tabId, Promise.race([
      chrome.scripting.executeScript({ target: { tabId, frameIds: [frameId] }, world: 'ISOLATED', func, args }),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new BrowserError('SCRIPT_TIMEOUT', `The frame script did not finish within ${timeoutMs}ms`)),
          timeoutMs,
        )
      }),
    ]))
  } catch (error) {
    if (error instanceof BrowserError || error?.code === 'DIALOG_PENDING') throw error
    throw new BrowserError('SCRIPT_FAILED', `Chrome could not run in this frame: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    clearTimeout(timer)
  }
  const result = results?.[0]?.result
  if (result === undefined) throw new BrowserError('SCRIPT_EMPTY', 'The frame script returned no result')
  return result
}

/**
 * List every frame without dropping errors or substituting a top-only view.
 * @param {number} tabId
 */
async function listFrames(tabId) {
  let frames
  try {
    frames = await chrome.webNavigation.getAllFrames({ tabId })
  } catch (error) {
    throw new BrowserError('FRAME_LIST_FAILED', `Chrome could not list this tab's frames: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new BrowserError('FRAME_LIST_FAILED', 'Chrome returned no frames for this tab')
  }
  const ids = new Set()
  for (const frame of frames) {
    if (!Number.isSafeInteger(frame?.frameId) || frame.frameId < 0 || ids.has(frame.frameId)) {
      throw new BrowserError('FRAME_LIST_FAILED', 'Chrome returned an invalid or duplicate frame id')
    }
    ids.add(frame.frameId)
  }
  if (!ids.has(0)) throw new BrowserError('FRAME_LIST_FAILED', 'Chrome did not include top frame 0')
  return frames
}

/** Source-check and relay direct-child geometry up to the top frame. */
function roleClickFrameOriginProbe(request) {
  const KEY = '__crazyagentRoleClickFrameOrigins'
  const states = globalThis[KEY] ??= {}
  const token = String(request.token)
  if (request.phase === 'collect') {
    const state = states[token]
    return {
      ok: true,
      origins: { ...(state?.origins ?? {}) },
      conflicts: [...(state?.conflicts ?? [])],
    }
  }
  if (request.phase === 'clear') {
    const state = states[token]
    if (state) {
      window.removeEventListener('message', state.listener)
      clearInterval(state.interval)
      clearTimeout(state.timer)
      delete states[token]
    }
    return { ok: true }
  }

  const state = { origins: {}, conflicts: [], listener: undefined, interval: undefined, timer: undefined }
  states[token] = state
  const directChildren = source => {
    const found = []
    const collect = root => {
      for (const element of root.querySelectorAll('iframe,frame')) {
        if (element.contentWindow === source) found.push(element)
      }
      for (const element of root.querySelectorAll('*')) {
        if (element.shadowRoot) collect(element.shadowRoot)
      }
    }
    collect(document)
    return found
  }
  const finish = () => {
    window.removeEventListener('message', state.listener)
    clearInterval(state.interval)
    if (states[token] === state) delete states[token]
  }
  state.listener = event => {
    const data = event.data
    if (!data || data.__crazyagentRoleClickFrame !== token
      || !Number.isSafeInteger(data.frameId) || data.frameId <= 0
      || !Number.isFinite(data.x) || !Number.isFinite(data.y)
      || !Number.isSafeInteger(data.hops) || data.hops < 0 || data.hops >= request.frameCount) return
    const children = directChildren(event.source)
    if (children.length !== 1) return
    const child = children[0]
    const rect = child.getBoundingClientRect()
    const x = Number(data.x) + rect.left + (Number(child.clientLeft) || 0)
    const y = Number(data.y) + rect.top + (Number(child.clientTop) || 0)
    if (!Number.isFinite(x) || !Number.isFinite(y)) return
    child.__crazyagentRoleClickFrameOwnership = { token, frameId: data.frameId, x, y }
    if (window !== window.top) {
      window.parent.postMessage({
        __crazyagentRoleClickFrame: token,
        frameId: data.frameId,
        x,
        y,
        hops: data.hops + 1,
      }, '*')
      return
    }
    const previous = state.origins[data.frameId]
    if (previous && (previous.viewportX !== x || previous.viewportY !== y)) {
      if (!state.conflicts.includes(data.frameId)) state.conflicts.push(data.frameId)
      return
    }
    state.origins[data.frameId] = { viewportX: x, viewportY: y }
  }
  window.addEventListener('message', state.listener)
  if (window !== window.top) {
    const announce = () => {
      window.parent.postMessage({
        __crazyagentRoleClickFrame: token,
        frameId: request.frameId,
        x: 0,
        y: 0,
        hops: 0,
      }, '*')
    }
    state.interval = setInterval(announce, 25)
    announce()
  }
  state.timer = setTimeout(finish, 1_000)
  return { ok: true }
}

/** Resolve verified top-level CSS offsets for every child frame. */
async function listRoleClickFrames(tabId) {
  const frames = await listFrames(tabId)
  if (frames.length === 1) return frames
  const token = crypto.randomUUID()
  const expected = frames.filter(frame => frame.frameId !== 0).map(frame => frame.frameId)
  const request = { token, frameCount: frames.length }
  try {
    await Promise.all(frames.map(frame => runInFrame(
      tabId,
      frame.frameId,
      roleClickFrameOriginProbe,
      [{ ...request, phase: 'listen', frameId: frame.frameId }],
      1_000,
    )))
    const deadline = Date.now() + 900
    for (;;) {
      const collected = await runInFrame(tabId, 0, roleClickFrameOriginProbe, [{ ...request, phase: 'collect' }], 500)
      if (!collected?.ok || !collected.origins || typeof collected.origins !== 'object' || !Array.isArray(collected.conflicts)) {
        throw new BrowserError('FRAME_ORIGIN_FAILED', 'The top frame returned malformed frame-origin evidence')
      }
      if (collected.conflicts.length > 0) {
        throw new BrowserError('FRAME_ORIGIN_FAILED', `Conflicting top-viewport offsets were reported for frame ${collected.conflicts[0]}`)
      }
      const missing = expected.filter(frameId => {
        const origin = collected.origins[frameId]
        return !origin || !Number.isFinite(origin.viewportX) || !Number.isFinite(origin.viewportY)
      })
      if (missing.length === 0) {
        return frames.map(frame => frame.frameId === 0 ? frame : {
          ...frame,
          viewportX: collected.origins[frame.frameId].viewportX,
          viewportY: collected.origins[frame.frameId].viewportY,
          ownershipToken: token,
        })
      }
      if (Date.now() >= deadline) {
        throw new BrowserError('FRAME_ORIGIN_FAILED', `No verified top-viewport offset was available for frame ${missing[0]}`)
      }
      await sleep(20)
    }
  } catch (error) {
    if (error instanceof BrowserError) throw error
    throw new BrowserError('FRAME_ORIGIN_FAILED', `Could not verify child-frame coordinates: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    await runInFrame(tabId, 0, roleClickFrameOriginProbe, [{ ...request, phase: 'clear' }], 250).catch(() => {})
  }
}

function invalidateRoleClickTab(tabId) {
  lastViewByTab.delete(tabId)
  tabLabelsByTab.delete(tabId)
  imageBasesByTab.delete(tabId)
  imageInvalidationByTab.delete(tabId)
  lastScrollByTab.delete(tabId)
}

function roleClickDriver() {
  return {
    getWindowId,
    getActiveTab,
    getTab: tabId => chrome.tabs.get(tabId),
    listFrames: listRoleClickFrames,
    runInFrame,
    withDebugger,
    trustedClick: roleTrustedClick,
    trustedHover: docsTrustedHover,
    snapshot: settings => snapshot('normal', settings),
    assertCapturable,
    invalidateTab: invalidateRoleClickTab,
  }
}

/**
 * Label the top frame and every accessible child frame. Labels from child
 * frames get a globally unique id (`frameId * 100000 + localId`) and are
 * dispatched back into the owning frame.
 * @param {number} tabId
 * @param {number} limit
 */
async function labelAllFrames(tabId, limit) {
  const frames = await listFrames(tabId)
  const topIndex = frames.findIndex(frame => frame.frameId === 0)
  if (topIndex > 0) frames.unshift(frames.splice(topIndex, 1)[0])
  const outcomes = await Promise.all(frames.map(async frame => {
    const cap = frame.frameId === 0 ? limit : Math.min(40, limit)
    try {
      const result = await runInFrame(tabId, frame.frameId, labelPage, [cap], 2_000)
      return { frameId: frame.frameId, result }
    } catch (error) {
      return { frameId: frame.frameId, error }
    }
  }))
  const top = outcomes.find(item => item.frameId === 0)
  if (!top?.result || top.result.__labelError) {
    const detail = top?.result?.__labelError ?? (top?.error instanceof Error ? top.error.message : 'no result')
    throw new BrowserError('LABEL_FAILED', `Could not label the page: ${detail}`)
  }
  const labels = []
  const registry = labelRegistryFor(tabId, top.result.url)
  for (const item of outcomes) {
    const data = item.result
    if (!data || data.__labelError) continue
      for (const label of data.knownLabels ?? data.labels) {
      const globalId = item.frameId === 0 ? label.id : item.frameId * 100_000 + label.id
      registry.labels.set(globalId, {
        frameId: item.frameId,
        localId: label.id,
        tag: label.tag,
        role: label.role,
        text: label.text,
        ...(label.popup === true ? { popup: true } : {}),
        ...(label.dialog === true ? { dialog: true } : {}),
        ...(label.hasPopup === true ? { hasPopup: true } : {}),
      })
    }
    for (const label of data.labels) {
      const globalId = item.frameId === 0 ? label.id : item.frameId * 100_000 + label.id
      labels.push({ ...label, id: globalId, ...item.frameId === 0 ? {} : { frame: item.frameId } })
    }
  }
  registry.at = Date.now()
  pruneLabelRegistry(tabId)
  return { metrics: top.result, labels }
}

/**
 * Compare two tab URLs for label-registry continuity. Exact URL match on all
 * ordinary pages (so hash-routed SPAs invalidate labels on navigation), while
 * allowing Google Docs intra-document `#heading=` / `#bookmark=` fragment
 * changes on the same document and `?tab=` without dropping toolbar labels.
 * @param {unknown} before
 * @param {unknown} after
 * @returns {boolean}
 */
export function sameLabelRegistryUrl(before, after) {
  const left = String(before ?? '')
  const right = String(after ?? '')
  return left === right || docsSameDocumentUrl(left, right)
}

/**
 * Whether a URL change between repeated clicks on one control represents a
 * document/route navigation rather than an in-page query or anchor state update
 * (such as counters or pagination rewriting `?c1=1` via `history.replaceState`).
 * @param {unknown} beforeUrl
 * @param {unknown} afterUrl
 * @returns {boolean}
 */
export function isRepeatNavigationUrlChange(beforeUrl, afterUrl) {
  const left = String(beforeUrl ?? '')
  const right = String(afterUrl ?? '')
  if (left === right) return false
  let parsedBefore
  let parsedAfter
  try {
    parsedBefore = new URL(left)
    parsedAfter = new URL(right)
  } catch {
    return true
  }
  if (parsedBefore.origin !== parsedAfter.origin || parsedBefore.pathname !== parsedAfter.pathname) {
    return true
  }
  if (parsedBefore.hash !== parsedAfter.hash && (/^#(?:!|\/)/u.test(parsedBefore.hash) || /^#(?:!|\/)/u.test(parsedAfter.hash))) {
    return true
  }
  return false
}

/**
 * Cumulative label registry for a tab. A different URL invalidates the whole
 * entry, so labels from the previous page can never resolve to new elements.
 * @param {number} tabId
 * @param {string} url
 */
function labelRegistryFor(tabId, url) {
  let registry = tabLabelsByTab.get(tabId)
  if (registry && !sameLabelRegistryUrl(registry.url, url)) {
    tabLabelsByTab.delete(tabId)
    registry = undefined
  }
  if (!registry) {
    registry = { url, labels: new Map(), at: Date.now() }
    tabLabelsByTab.set(tabId, registry)
  } else {
    registry.url = url
  }
  return registry
}

/**
 * Prune least-recently-used tabs beyond the registry limit.
 * @param {number} currentTabId
 */
function pruneLabelRegistry(currentTabId) {
  if (tabLabelsByTab.size <= MAX_LABEL_TABS) return
  for (const tabId of [...tabLabelsByTab.keys()]) {
    if (tabLabelsByTab.size <= MAX_LABEL_TABS) break
    if (tabId === currentTabId) continue
    tabLabelsByTab.delete(tabId)
  }
}

/**
 * Resolve a label id using the tab's cumulative registry. Returns undefined for
 * labels from a different page or an id this page never produced.
 * @param {chrome.tabs.Tab} tab
 * @param {number} label
 */
function resolveLabelTarget(tab, label) {
  const registry = tabLabelsByTab.get(tab.id)
  if (!registry) return undefined
  if (!sameLabelRegistryUrl(registry.url, tab.url ?? '')) {
    return undefined
  }
  return registry.labels.get(label)
}


/**
 * Describe a label id the registry cannot resolve, using the cumulative label
 * registry of this page. When the tab navigated to a new URL since labels were
 * recorded, say so clearly instead of claiming no labels were ever handed out.
 * @param {chrome.tabs.Tab} tab
 * @param {number} label
 */
function missingLabelError(tab, label) {
  const registry = tabLabelsByTab.get(tab.id)
  const urlChanged = registry !== undefined && !sameLabelRegistryUrl(registry.url, tab.url ?? '')
  if (urlChanged) tabLabelsByTab.delete(tab.id)
  const samePage = registry !== undefined && !urlChanged
  const assignment = inspectLabelAssignment(label, samePage ? registry : undefined)
  const described = formatMissingLabelMessage(label, assignment, { urlChanged })
  return new BrowserError('UNKNOWN_LABEL', described.message)
}

/** Remove overlays from every frame. */
async function clearAllFrames(tabId) {
  const frames = await listFrames(tabId)
  await Promise.all(frames.map(frame => runInFrame(tabId, frame.frameId, clearLabelsPage, [], 1_500).catch(() => {})))
}

/**
 * Collect title, URL, viewport, and document scroll information.
 *
 * The fingerprint also carries a compact layout signature (up to 40 visible
 * controls with their rounded viewport rects). A skipped-view action compares
 * it before/after so an expanding row cannot silently move every coordinate the
 * model is holding; see compareLayoutFingerprints. The signature is duplicated
 * in labelPage because page functions are serialized independently.
 * @returns {Record<string, any>}
 */
export function pageMetrics() {
  const root = document.scrollingElement || document.documentElement
  const rootMaxY = Math.max(0, (root?.scrollHeight || 0) - (root?.clientHeight || 0))
  const rootMaxX = Math.max(0, (root?.scrollWidth || 0) - (root?.clientWidth || 0))
  const vw = window.innerWidth
  const vh = window.innerHeight
  let scrollTarget = root
  if (rootMaxY <= 1 && rootMaxX <= 1 && vw > 0 && vh > 0) {
    const minArea = vw * vh * 0.2
    const minW = vw * 0.3
    const minH = vh * 0.3
    const seen = new Set()
    let best = null
    const consider = el => {
      for (let node = el; node && node !== document.documentElement && node !== root; node = node.parentElement) {
        if (seen.has(node)) break
        seen.add(node)
        if (node.nodeType !== undefined && node.nodeType !== 1) continue
        const ch = Number(node.clientHeight) || 0
        const cw = Number(node.clientWidth) || 0
        if (ch < 20 || cw < 20) continue
        const mY = Math.max(0, (Number(node.scrollHeight) || 0) - ch)
        const mX = Math.max(0, (Number(node.scrollWidth) || 0) - cw)
        if (mY <= 2 && mX <= 2) continue
        const style = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null
        if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue
        const canY = mY > 2 && (style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay')
        const canX = mX > 2 && (style.overflowX === 'auto' || style.overflowX === 'scroll' || style.overflowX === 'overlay')
        if (!canY && !canX) continue
        const rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null
        if (!rect) continue
        const w = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0))
        const h = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0))
        if (w < minW || h < minH) continue
        const area = w * h
        if (area < minArea) continue
        if (!best || area > best.area || (area === best.area && mY > best.maxY)) {
          best = { el: node, area, maxY: mY }
        }
      }
    }
    const points = [
      [vw * 0.5, vh * 0.5],
      [vw * 0.5, vh * 0.25],
      [vw * 0.5, vh * 0.75],
      [vw * 0.25, vh * 0.5],
      [vw * 0.75, vh * 0.5],
      [vw * 0.5, vh * 0.65],
      [vw * 0.35, vh * 0.7],
      [vw * 0.65, vh * 0.35],
    ]
    for (const [px, py] of points) {
      if (typeof document.elementsFromPoint === 'function') {
        for (const hit of document.elementsFromPoint(px, py)) consider(hit)
      } else if (typeof document.elementFromPoint === 'function') {
        const hit = document.elementFromPoint(px, py)
        if (hit) consider(hit)
      }
    }
    if (best) scrollTarget = best.el
  }
  const describeScrollTarget = el => {
    if (!el || el === root) return 'document'
    const tag = el.tagName ? el.tagName.toLowerCase() : 'element'
    const id = el.id ? `#${String(el.id).replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 40)}` : ''
    let cls = ''
    if (!id && typeof el.className === 'string') {
      const first = el.className.trim().split(/\s+/u).find(token => /^[A-Za-z_-][A-Za-z0-9_-]*$/u.test(token))
      if (first) cls = `.${first.slice(0, 40)}`
    }
    const role = el.getAttribute?.('role')
    return `${tag}${id || cls}${role ? `[role=${role}]` : ''}`
  }
  const scrollX = scrollTarget?.scrollLeft || 0
  const scrollY = scrollTarget?.scrollTop || 0
  const maxY = Math.max(0, (scrollTarget?.scrollHeight || 0) - (scrollTarget?.clientHeight || 0))
  const maxX = Math.max(0, (scrollTarget?.scrollWidth || 0) - (scrollTarget?.clientWidth || 0))
  const scrollContainer = describeScrollTarget(scrollTarget)
  const active = document.activeElement
  const layout = (() => {
    const items = []
    const interactiveTags = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary'])
    const interactiveRoles = new Set([
      'button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option',
      'tab', 'checkbox', 'radio', 'switch', 'combobox', 'listbox', 'textbox',
      'searchbox', 'spinbutton', 'slider', 'treeitem',
    ])
    const nodes = document.querySelectorAll('a[href],button,input,select,textarea,summary,[role],[contenteditable]:not([contenteditable="false"]),[onclick],[tabindex]:not([tabindex="-1"]),canvas,iframe')
    let reads = 0
    for (const node of nodes) {
      if (reads >= 600 || items.length >= 40) break
      reads += 1
      const rect = node.getBoundingClientRect()
      if (rect.width < 6 || rect.height < 6) continue
      if (rect.bottom < 1 || rect.right < 1 || rect.top > vh - 1 || rect.left > vw - 1) continue
      // textContent (not innerText) keeps this cheap: no layout/style pass per
      // control, and the key only has to be stable across two views.
      const raw = String(node.textContent ?? '').trim() || String(node.getAttribute?.('aria-label') ?? '')
      const text = raw.slice(0, 256).replace(/\s+/gu, ' ').trim().slice(0, 64)
      const tag = node.tagName.toLowerCase()
      const role = String(node.getAttribute?.('role') ?? '').trim().toLowerCase()
      const ce = node.getAttribute?.('contenteditable')
      const ti = node.getAttribute?.('tabindex')
      const actionable = interactiveTags.has(tag)
        || interactiveRoles.has(role)
        || (ce !== null && ce !== undefined && ce !== 'false')
        || node.hasAttribute?.('onclick') === true
        || (ti !== null && ti !== undefined && ti !== '' && ti !== '-1')
      items.push({
        tag,
        ...(role ? { role } : {}),
        actionable,
        text,
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        w: Math.round(rect.width),
        h: Math.round(rect.height),
      })
    }
    return items
  })()
  const surfaces = []
  for (const candidate of document.querySelectorAll('canvas,video,iframe')) {
    if (surfaces.length >= 8) break
    const box = candidate.getBoundingClientRect()
    if (box.width < 24 || box.height < 24) continue
    if (box.bottom < 1 || box.right < 1 || box.top > vh - 1 || box.left > vw - 1) continue
    surfaces.push({ kind: candidate.tagName.toLowerCase(), x: Math.round(box.left), y: Math.round(box.top), w: Math.round(box.width), h: Math.round(box.height) })
  }
  return {
    title: document.title,
    url: location.href,
    timeOrigin: performance.timeOrigin,
    readyState: document.readyState,
    surfaces,
    fingerprint: {
      url: location.href,
      title: document.title,
      scrollX: Math.round(scrollX),
      scrollY: Math.round(scrollY),
      textLen: String(document.body?.innerText ?? '').length,
      active: active ? `${active.tagName.toLowerCase()}${active.id ? `#${active.id}` : ''}` : '',
      layout,
    },
    viewport: { width: vw, height: vh, dpr: window.devicePixelRatio || 1 },
    scroll: {
      x: scrollX,
      y: scrollY,
      maxX,
      maxY,
      container: scrollContainer,
      pageHeight: scrollTarget?.scrollHeight || 0,
      pageWidth: scrollTarget?.scrollWidth || 0,
      atTop: scrollY <= 1,
      atBottom: scrollY >= maxY - 1,
    },
  }
}

/**
 * Interactive labelling. These functions are serialized into the page and must
 * not reference module state. Label ids are persistent for the lifetime of the
 * page (WeakMap element -> id), so a stale id either resolves to the same
 * element or fails; it never silently lands on a different element.
 *
 * Ids go stale when the page re-renders rather than updates: Gmail-style lists
 * replace list rows and nav links with new nodes, so the labelled element
 * detaches while the replacement is only labelled by the next pass (and gets a
 * new id). The failure shows up as DETACHED while the detached element is still
 * in `byId`; the periodic prune of detached entries above 800 labels drops it,
 * after which the same condition surfaces as UNKNOWN_LABEL from this page
 * context. UNKNOWN_LABEL also covers an id this context never produced (frame
 * navigated, or the registry was reset/pruned). read_text and screenshot do not
 * clear labels themselves — they only give a virtualized page time to re-render.
 * Both codes are recoverable by signature; see resolveLabelSignature below.
 */


/**
 * Label the interactive elements in the current viewport and return view
 * metrics plus the label list. Persistent ids survive relabelling.
 * Nothing is drawn on the page: the boxes and numbers exist only on the model's
 * copy of the screenshot (see drawHitboxes).
 * @param {number} limit maximum labels to report
 */
export async function labelPage(limit) {
  try {
    return await (async () => {
  const LABEL_SELECTOR = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'select',
    'textarea',
    'summary',
    'label',
    '[role="button"]',
    '[role="link"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="menuitemcheckbox"]',
    '[role="menuitemradio"]',
    '[role="checkbox"]',
    '[role="switch"]',
    '[role="radio"]',
    '[role="option"]',
    '[role="combobox"]',
    '[role="textbox"]',
    '[role="searchbox"]',
    '[contenteditable]:not([contenteditable="false"])',
    '[onclick]',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',')
  const SVG_LABEL_SELECTOR = '[aria-label],[role],[tabindex],a[href]'
  const state = globalThis.__crazyagent ??= {
    nextId: 1,
    idsByElement: new WeakMap(),
    byId: new Map(),
    infoById: new Map(),
  }
  // Every page-context label miss classifies itself through this one function,
  // so the model is never told "not in the current view" for an id this context
  // never produced, an id whose element was pruned, or an id that names a
  // control in another frame. It lives on globalThis because page functions are
  // serialized alone and cannot reference module helpers. Message only: the
  // refusal itself stays fail-closed.
  globalThis.__crazyagentDescribeUnknownLabel = label => {
    const id = Number(label)
    const maxAssigned = Math.max(0, (Number(state.nextId) || 1) - 1)
    // A miss on a non-numeric key must never be described as a pruned id.
    const resolvesNumerically = state.byId instanceof Map && state.byId.has(id)
    const recorded = !resolvesNumerically && state.infoById instanceof Map ? state.infoById.get(id) : undefined
    const frameId = Math.floor(id / 100_000)
    if (maxAssigned === 0 && !recorded) {
      return `Label ${label} was never assigned: this frame context has handed out no labels yet (it may have navigated or reloaded since the id was issued). Take a fresh view and use one of its labels.`
    }
    if (frameId > 0 && id > maxAssigned) {
      return `Label ${label} was not assigned by this frame context (its ids are 1..${maxAssigned}); ids of that size name controls in subframe ${frameId} (${frameId}*100000+n), so this id belongs to another frame context. Use a label from the current view.`
    }
    if (!Number.isFinite(id) || id < 1 || id > maxAssigned) {
      return `Label ${label} was never assigned by this page context; the ids it has assigned are 1..${maxAssigned}. No fresh view can resolve it: use a label from the current view, or browser_click_at with screenshot coordinates.`
    }
    if (recorded) {
      const what = `${recorded.tag ?? 'element'}${recorded.text ? ` ${JSON.stringify(String(recorded.text).slice(0, 60))}` : ''}`
      return `Label ${label} (${what}) was assigned by this page context, but its element is gone and the id was pruned; a re-rendered replacement gets a new id. Take a fresh view and use a current label.`
    }
    return `Label ${label} is not in the current view. Take a fresh screenshot to get current labels.`
  }
  const labelRole = el => {
    const explicit = el.getAttribute?.('role')
    if (explicit) return explicit
    const tag = el.tagName?.toLowerCase()
    if (tag === 'a') return 'link'
    if (tag === 'button' || tag === 'summary') return 'button'
    if (tag === 'select') return 'combobox'
    if (tag === 'textarea') return 'textbox'
    if (tag === 'label') return 'label'
    if (el.isContentEditable === true) return 'textbox'
    if (tag === 'input') {
      const type = (el.type || 'text').toLowerCase()
      if (type === 'checkbox') return 'checkbox'
      if (type === 'radio') return 'radio'
      if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image' || type === 'file') return 'button'
      if (type === 'search') return 'searchbox'
      return 'textbox'
    }
    return ''
  }
  const labelText = el => {
    const read = value => String(value ?? '').replace(/\s+/gu, ' ').trim()
    const tag = (el.tagName || '').toLowerCase()
    const type = (el.type || '').toLowerCase()
    const labelledBy = el.getAttribute?.('aria-labelledby')
    const formValue = (tag === 'input' || tag === 'textarea' || tag === 'select')
      ? (type === 'password' ? '' : el.value)
      : ''
    const slottedText = typeof el.querySelectorAll === 'function'
      ? Array.from(el.querySelectorAll('slot'))
        .flatMap(slot => (typeof slot.assignedNodes === 'function' ? slot.assignedNodes({ flatten: true }) : []))
        .map(node => node?.textContent ?? '')
        .join(' ')
      : ''
    const candidates = [
      el.getAttribute?.('aria-label'),
      labelledBy
        ? String(labelledBy).split(/\s+/u).map(id => document.getElementById(id)?.textContent ?? '').join(' ')
        : '',
      el.getAttribute?.('title'),
      el.getAttribute?.('alt'),
      formValue,
      el.innerText,
      el.textContent,
      slottedText,
      el.querySelector?.('img[alt]')?.getAttribute('alt'),
      el.getAttribute?.('aria-placeholder'),
      el.getAttribute?.('data-placeholder'),
      el.querySelector?.('[data-placeholder]')?.getAttribute('data-placeholder'),
      el.getAttribute?.('placeholder'),
      el.getAttribute?.('name'),
    ]
    for (const candidate of candidates) {
      const text = read(candidate)
      if (text.length > 0) return text.slice(0, 80)
    }
    return ''
  }
  const HINT_SKIP = /^(icon|icons|ico|svg|btn|button|img|image|css|jsx|styled|material|symbols|outlined|rounded|filled|sharp|fas|far|fab|glyphicon|component|wrapper|container|root|inner|default|small|large|medium|primary|secondary|tertiary|ghost|base|item|wrap|text|label|style|styles|module|active|hover|focus|disabled|true|false|null|undefined)$/u
  const iconHint = el => {
    const words = []
    const sources = [el, el.querySelector?.('[data-icon]'), el.querySelector?.('use'), el.querySelector?.('svg')].filter(Boolean)
    const seen = new Set()
    for (const node of sources) {
      if (seen.has(node)) continue
      seen.add(node)
      const cls = typeof node.className === 'string' ? node.className : node.getAttribute('class') || ''
      const href = (node.getAttribute('href') || node.getAttribute('xlink:href') || '').split('#')[1]
      const raw = [node.getAttribute('data-testid'), node.getAttribute('data-icon'), href, node.id, cls].filter(Boolean).join(' ')
      for (const word of raw.replace(/([a-z])([A-Z])/gu, '$1 $2').split(/[^A-Za-z]+/u)) {
        const normalized = word.toLowerCase()
        if (normalized.length >= 3 && normalized.length <= 14 && !HINT_SKIP.test(normalized) && !words.includes(normalized)) words.push(normalized)
      }
    }
    return words.length ? `[icon: ${words.slice(0, 3).join(' ')}]` : ''
  }

  const root = document.scrollingElement || document.documentElement
  const rootMaxY = Math.max(0, (root?.scrollHeight || 0) - (root?.clientHeight || 0))
  const rootMaxX = Math.max(0, (root?.scrollWidth || 0) - (root?.clientWidth || 0))
  const vw = window.innerWidth
  const vh = window.innerHeight
  let scrollTarget = root
  if (rootMaxY <= 1 && rootMaxX <= 1 && vw > 0 && vh > 0) {
    const minArea = vw * vh * 0.2
    const minW = vw * 0.3
    const minH = vh * 0.3
    const seen = new Set()
    let best = null
    const consider = el => {
      for (let node = el; node && node !== document.documentElement && node !== root; node = node.parentElement) {
        if (seen.has(node)) break
        seen.add(node)
        if (node.nodeType !== undefined && node.nodeType !== 1) continue
        const ch = Number(node.clientHeight) || 0
        const cw = Number(node.clientWidth) || 0
        if (ch < 20 || cw < 20) continue
        const mY = Math.max(0, (Number(node.scrollHeight) || 0) - ch)
        const mX = Math.max(0, (Number(node.scrollWidth) || 0) - cw)
        if (mY <= 2 && mX <= 2) continue
        const style = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null
        if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue
        const canY = mY > 2 && (style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay')
        const canX = mX > 2 && (style.overflowX === 'auto' || style.overflowX === 'scroll' || style.overflowX === 'overlay')
        if (!canY && !canX) continue
        const rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null
        if (!rect) continue
        const w = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0))
        const h = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0))
        if (w < minW || h < minH) continue
        const area = w * h
        if (area < minArea) continue
        if (!best || area > best.area || (area === best.area && mY > best.maxY)) {
          best = { el: node, area, maxY: mY }
        }
      }
    }
    const points = [
      [vw * 0.5, vh * 0.5],
      [vw * 0.5, vh * 0.25],
      [vw * 0.5, vh * 0.75],
      [vw * 0.25, vh * 0.5],
      [vw * 0.75, vh * 0.5],
      [vw * 0.5, vh * 0.65],
      [vw * 0.35, vh * 0.7],
      [vw * 0.65, vh * 0.35],
    ]
    for (const [px, py] of points) {
      if (typeof document.elementsFromPoint === 'function') {
        for (const hit of document.elementsFromPoint(px, py)) consider(hit)
      } else if (typeof document.elementFromPoint === 'function') {
        const hit = document.elementFromPoint(px, py)
        if (hit) consider(hit)
      }
    }
    if (best) scrollTarget = best.el
  }
  const describeScrollTarget = el => {
    if (!el || el === root) return 'document'
    const tag = el.tagName ? el.tagName.toLowerCase() : 'element'
    const id = el.id ? `#${String(el.id).replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 40)}` : ''
    let cls = ''
    if (!id && typeof el.className === 'string') {
      const first = el.className.trim().split(/\s+/u).find(token => /^[A-Za-z_-][A-Za-z0-9_-]*$/u.test(token))
      if (first) cls = `.${first.slice(0, 40)}`
    }
    const role = el.getAttribute?.('role')
    return `${tag}${id || cls}${role ? `[role=${role}]` : ''}`
  }
  const scrollX = scrollTarget?.scrollLeft || 0
  const scrollY = scrollTarget?.scrollTop || 0
  const maxY = Math.max(0, (scrollTarget?.scrollHeight || 0) - (scrollTarget?.clientHeight || 0))
  const maxX = Math.max(0, (scrollTarget?.scrollWidth || 0) - (scrollTarget?.clientWidth || 0))
  const scrollContainer = describeScrollTarget(scrollTarget)

  const labels = []
  let editableLabelCount = 0
  const cap = Math.max(1, Math.min(200, Math.floor(Number(limit) || 120)))
  const composedParent = node => {
    if (!node) return null
    if (node.assignedSlot) return node.assignedSlot
    if (node.parentElement) return node.parentElement
    const rootNode = node.getRootNode?.()
    return rootNode instanceof ShadowRoot ? rootNode.host : null
  }
  const isMirror = el => {
    for (let current = el, depth = 0; current && depth < 64; depth += 1) {
      if (/^accessibility_dom/u.test(String(current.id ?? current.getAttribute?.('id') ?? ''))) return true
      current = composedParent(current)
    }
    return false
  }
  const closestControl = el => {
    for (let current = el, depth = 0; current && depth < 64; depth += 1) {
      if (current.matches?.(LABEL_SELECTOR)) return current
      current = composedParent(current)
    }
    return null
  }
  // Include open shadow roots: web components keep their controls there.
  const nodes = new Set()
  const collect = root => {
    for (const element of root.querySelectorAll(LABEL_SELECTOR)) {
      if (isMirror(element)) continue
      const svg = element.closest?.('svg')
      if (svg && svg !== element) continue
      nodes.add(element)
    }
    for (const svg of root.querySelectorAll('svg')) {
      if (isMirror(svg) || composedParent(svg)?.closest?.('svg') || closestControl(svg)) continue
      const descendants = Array.from(svg.querySelectorAll(SVG_LABEL_SELECTOR)).filter(element => !isMirror(element))
      if (descendants.length > 80) continue
      for (const element of descendants) {
        if (element.getAttribute('aria-hidden') !== 'true') nodes.add(element)
      }
    }
    for (const element of root.querySelectorAll('*')) {
      if (element.shadowRoot) collect(element.shadowRoot)
    }
  }
  collect(document)
  const candidates = Array.from(nodes).slice(0, 4000)

  for (const el of candidates) {
    if (labels.length >= cap) break
    if (!(el instanceof Element)) continue
    if (el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('inert')) continue
    const tag = el.tagName.toLowerCase()
    if (tag === 'input' && el.type === 'hidden') continue

    const rect = el.getBoundingClientRect()
    if (rect.width < 6 || rect.height < 6) continue
    if (rect.bottom < 1 || rect.right < 1 || rect.top > vh - 1 || rect.left > vw - 1) continue

    const style = getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue
    if (style.pointerEvents === 'none') continue
    if (el.parentElement?.isContentEditable === true) continue
    const editableOnly = tag !== 'input' && tag !== 'textarea'
      && (el.isContentEditable === true || el.matches('[role="textbox"],[role="searchbox"]'))
    if (editableOnly && (editableLabelCount >= 20 || rect.width * rect.height > vw * vh * 0.5)) continue

    // Only label what a real click would hit at the centre. Walk the composed
    // tree (open shadow roots + <slot> projections) so Web Component buttons
    // like <sl-button> inside <sl-dialog> are labelled while covered targets
    // behind overlays stay excluded.
    const cx = Math.max(0, Math.min(vw - 1, rect.left + rect.width / 2))
    const cy = Math.max(0, Math.min(vh - 1, rect.top + rect.height / 2))
    const composedContains = (ancestor, node) => {
      let cur = node
      for (let depth = 0; depth < 32 && cur; depth += 1) {
        if (cur === ancestor) return true
        cur = composedParent(cur)
      }
      return false
    }
    const deepHitAt = (x, y) => {
      let node = document.elementFromPoint(x, y)
      for (let depth = 0; depth < 16 && node; depth += 1) {
        if (node.shadowRoot && typeof node.shadowRoot.elementFromPoint === 'function') {
          const nested = node.shadowRoot.elementFromPoint(x, y)
          if (!nested || nested === node) break
          node = nested
          continue
        }
        if (node.tagName?.toLowerCase() === 'slot' && typeof node.assignedElements === 'function') {
          const assigned = node.assignedElements({ flatten: true })
          let slotted = null
          for (let i = assigned.length - 1; i >= 0; i -= 1) {
            const candidate = assigned[i]
            const box = candidate.getBoundingClientRect?.()
            if (box && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) {
              slotted = candidate
              break
            }
          }
          if (!slotted || slotted === node) break
          node = slotted
          continue
        }
        break
      }
      return node
    }
    const hit = deepHitAt(cx, cy)
    if (!hit) continue
    if (hit !== el && !el.contains(hit) && !hit.contains(el) && !composedContains(el, hit) && !composedContains(hit, el)) continue

    let id = state.idsByElement.get(el)
    if (id === undefined) {
      id = state.nextId++
      state.idsByElement.set(el, id)
      state.byId.set(id, el)
    }
    if (state.byId.get(id) !== el) state.byId.set(id, el)

    const disabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true' || el.matches(':disabled')
    const role = labelRole(el)
    const field = tag === 'input' && !['button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'file'].includes(el.type)
      || tag === 'textarea' || tag === 'select' || el.isContentEditable === true
      || ['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider'].includes(role)
    const text = labelText(el) || (field ? '' : iconHint(el))
    const OVERLAY_SELECTOR = '[role="menu"],[role="dialog"],[role="alertdialog"],dialog[open],[aria-modal="true"],.goog-menu,.docs-bubble,.docs-linkbubble-bubble,.docs-link-insertlinkbubble,.docos-anchoreddocoview,.docos-stream-view,.kix-commentoverlayrenderer-normal,.docs-side-sheet,[role="complementary"]'
    const CHROME_BAR_SELECTOR = '[role="menubar"],[role="toolbar"],.goog-toolbar,#docs-toolbar,.docs-toolbar-wrapper'
    let popup = false
    let dialog = false
    let inChromeBar = false
    let inListbox = false
    let hasPopup = role === 'combobox'
      || (typeof el.getAttribute === 'function' && Boolean(el.getAttribute('aria-haspopup')) && el.getAttribute('aria-haspopup') !== 'false')
    for (let cur = el, depth = 0; depth < 32 && cur; depth += 1, cur = composedParent(cur)) {
      if (typeof cur.matches === 'function') {
        if (depth <= 2 && !hasPopup && typeof cur.getAttribute === 'function') {
          const hp = cur.getAttribute('aria-haspopup')
          if (hp && hp !== 'false') hasPopup = true
        }
        if (cur.matches('[role="dialog"],[role="alertdialog"],dialog[open],[aria-modal="true"]')) {
          popup = true
          dialog = true
          break
        }
        if (cur.matches(OVERLAY_SELECTOR)) { popup = true; break }
        if (cur.matches('[role="listbox"]')) { inListbox = true; continue }
        if (cur.matches(CHROME_BAR_SELECTOR)) { inChromeBar = true; break }
      }
    }
    if (!popup && !inChromeBar && inListbox) popup = true
    if (!popup && !inChromeBar && !hasPopup && (role === 'menuitemcheckbox' || role === 'menuitemradio' || role === 'option' || role === 'dialog' || role === 'alertdialog' || role === 'listbox' || role === 'menu')) {
      popup = true
      if (role === 'dialog' || role === 'alertdialog') dialog = true
    }
    state.infoById.set(id, {
      tag,
      role,
      text,
      disabled,
      ...(popup ? { popup: true } : {}),
      ...(dialog ? { dialog: true } : {}),
      ...(hasPopup ? { hasPopup: true } : {}),
    })
    if (editableOnly) editableLabelCount += 1
    labels.push({
      id,
      tag,
      role,
      text,
      disabled,
      ...(popup ? { popup: true } : {}),
      ...(dialog ? { dialog: true } : {}),
      ...(hasPopup ? { hasPopup: true } : {}),
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
    })

  }

  // Bounded standalone large images (articles, Wikipedia, direct image tabs) so
  // the agent can copy unlinked images by label without bloating the list with
  // decorative icons. Images already inside a labelled link/button stay owned
  // by that interactive label (browser_clipboard source:"image" resolves them).
  const labelledElements = new Set(labels.map(entry => state.byId.get(entry.id)).filter(Boolean))
  let imgLabelCount = 0
  for (const el of document.querySelectorAll('img')) {
    if (imgLabelCount >= 10 || labels.length >= cap) break
    if (!(el instanceof Element)) continue
    if (labelledElements.has(el) || isMirror(el)) continue
    if (el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('inert')) continue
    let insideLabelled = false
    for (let parent = el.parentElement; parent; parent = parent.parentElement) {
      if (labelledElements.has(parent)) { insideLabelled = true; break }
    }
    if (insideLabelled) continue
    if (el.complete === false) continue
    const natW = Number(el.naturalWidth) || 0
    const natH = Number(el.naturalHeight) || 0
    if (natW < 48 || natH < 48) continue
    const rect = el.getBoundingClientRect()
    if (rect.width < 80 || rect.height < 80) continue
    if (rect.bottom < 1 || rect.right < 1 || rect.top > vh - 1 || rect.left > vw - 1) continue
    const style = getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue
    const cx = Math.max(0, Math.min(vw - 1, rect.left + rect.width / 2))
    const cy = Math.max(0, Math.min(vh - 1, rect.top + rect.height / 2))
    const hit = document.elementFromPoint(cx, cy)
    if (!hit || (hit !== el && !el.contains(hit) && !hit.contains(el))) continue
    let id = state.idsByElement.get(el)
    if (id === undefined) {
      id = state.nextId++
      state.idsByElement.set(el, id)
      state.byId.set(id, el)
    }
    if (state.byId.get(id) !== el) state.byId.set(id, el)
    const text = labelText(el) || 'image'
    state.infoById.set(id, { tag: 'img', role: 'img', text, disabled: false })
    imgLabelCount += 1
    labels.push({
      id,
      tag: 'img',
      role: 'img',
      text,
      disabled: false,
      x: Math.round(rect.left),
      y: Math.round(rect.top),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
    })
  }

  const surfaces = []
  for (const candidate of document.querySelectorAll('canvas,video,iframe')) {
    if (surfaces.length >= 8) break
    if (isMirror(candidate)) continue
    const box = candidate.getBoundingClientRect()
    if (box.width < 24 || box.height < 24) continue
    if (box.bottom < 1 || box.right < 1 || box.top > vh - 1 || box.left > vw - 1) continue
    surfaces.push({
      kind: candidate.tagName.toLowerCase(),
      x: Math.round(box.left),
      y: Math.round(box.top),
      w: Math.round(box.width),
      h: Math.round(box.height),
    })
  }

  // Drop ids whose elements are gone so the map does not grow forever.
  if (state.byId.size > 800) {
    for (const [id, el] of state.byId) {
      if (!el.isConnected) state.byId.delete(id)
    }
  }

  const activeElement = document.activeElement
  // Same layout signature as pageMetrics: page functions are serialized one at
  // a time, so it cannot share a module helper. A full view stores it as the
  // baseline every skipped-view action is compared against.
  const layout = (() => {
    const items = []
    const interactiveTags = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary'])
    const interactiveRoles = new Set([
      'button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option',
      'tab', 'checkbox', 'radio', 'switch', 'combobox', 'listbox', 'textbox',
      'searchbox', 'spinbutton', 'slider', 'treeitem',
    ])
    const nodes = document.querySelectorAll('a[href],button,input,select,textarea,summary,[role],[contenteditable]:not([contenteditable="false"]),[onclick],[tabindex]:not([tabindex="-1"]),canvas,iframe')
    let reads = 0
    for (const node of nodes) {
      if (reads >= 600 || items.length >= 40) break
      if (isMirror(node)) continue
      reads += 1
      const box = node.getBoundingClientRect()
      if (box.width < 6 || box.height < 6) continue
      if (box.bottom < 1 || box.right < 1 || box.top > vh - 1 || box.left > vw - 1) continue
      // textContent (not innerText) keeps this cheap: no layout/style pass per
      // control, and the key only has to be stable across two views.
      const raw = String(node.textContent ?? '').trim() || String(node.getAttribute?.('aria-label') ?? '')
      const text = raw.slice(0, 256).replace(/\s+/gu, ' ').trim().slice(0, 64)
      const tag = node.tagName.toLowerCase()
      const role = String(node.getAttribute?.('role') ?? '').trim().toLowerCase()
      const ce = node.getAttribute?.('contenteditable')
      const ti = node.getAttribute?.('tabindex')
      const actionable = interactiveTags.has(tag)
        || interactiveRoles.has(role)
        || (ce !== null && ce !== undefined && ce !== 'false')
        || node.hasAttribute?.('onclick') === true
        || (ti !== null && ti !== undefined && ti !== '' && ti !== '-1')
      items.push({
        tag,
        ...(role ? { role } : {}),
        actionable,
        text,
        x: Math.round(box.left),
        y: Math.round(box.top),
        w: Math.round(box.width),
        h: Math.round(box.height),
      })
    }
    return items
  })()
  const knownLabels = []
  for (const [id, element] of state.byId) {
    if (!element.isConnected || isMirror(element)) continue
    const info = state.infoById.get(id) ?? {}
    knownLabels.push({
      id,
      tag: info.tag ?? element.tagName.toLowerCase(),
      role: info.role ?? labelRole(element),
      text: info.text ?? labelText(element),
      disabled: info.disabled === true || element.disabled === true || element.getAttribute('aria-disabled') === 'true',
      ...(info.popup === true ? { popup: true } : {}),
      ...(info.dialog === true ? { dialog: true } : {}),
      ...(info.hasPopup === true ? { hasPopup: true } : {}),
    })
  }
  return {
    title: document.title,
    url: location.href,
    timeOrigin: performance.timeOrigin,
    readyState: document.readyState,
    fingerprint: {
      url: location.href,
      title: document.title,
      scrollX: Math.round(scrollX),
      scrollY: Math.round(scrollY),
      textLen: String(document.body?.innerText ?? '').length,
      active: activeElement ? `${activeElement.tagName.toLowerCase()}${activeElement.id ? `#${activeElement.id}` : ''}` : '',
      layout,
    },
    viewport: { width: vw, height: vh, dpr: window.devicePixelRatio || 1 },
    scroll: {
      x: scrollX,
      y: scrollY,
      maxX,
      maxY,
      container: scrollContainer,
      pageHeight: scrollTarget?.scrollHeight || 0,
      pageWidth: scrollTarget?.scrollWidth || 0,
      atTop: scrollY <= 1,
      atBottom: scrollY >= maxY - 1,
    },
    labels,
    knownLabels,
    surfaces,
  }
    })()
  } catch (error) {
    return {
      __labelError: error instanceof Error ? error.message : String(error),
      __stack: error instanceof Error ? String(error.stack) : String(error),
    }
  }
}

/**
 * Choose an option on a native select. A synthetic click cannot open the
 * operating-system dropdown, so the value is set and input/change are fired.
 * @param {number} label
 * @param {string} wanted option text or value
 */
async function selectOption(label, wanted) {
  const state = globalThis.__crazyagent
  const el = state?.byId?.get(label)
  if (!el) {
    const describe = globalThis.__crazyagentDescribeUnknownLabel
    return {
      ok: false,
      code: 'UNKNOWN_LABEL',
      message: typeof describe === 'function'
        ? describe(label)
        : `Label ${label} cannot be resolved: this frame context has no label state from the current labelling pass (it may have navigated, reloaded, or never been labelled). Take a fresh view and use one of its labels.`,
    }
  }
  if (el.tagName.toLowerCase() !== 'select') {
    return { ok: false, code: 'NOT_SELECT', message: `Label ${label} is a <${el.tagName.toLowerCase()}>; browser_select_option requires a native <select>. Use browser_type for input/textarea fields or browser_click for custom dropdown controls.` }
  }
  const normalize = value => String(value ?? '').replace(/\s+/gu, ' ').trim().toLowerCase()
  const target = normalize(wanted)
  if (target.length === 0) return { ok: false, code: 'BAD_OPTION', message: 'option must be a non-empty string' }
  const options = Array.from(el.options)
  const match = options.find(option => normalize(option.value) === target)
    ?? options.find(option => normalize(option.textContent) === target)
    ?? options.find(option => normalize(option.textContent).includes(target) || normalize(option.value).includes(target))
  if (!match) {
    return {
      ok: false,
      code: 'OPTION_NOT_FOUND',
      message: `No option matched ${JSON.stringify(wanted)}. Options: ${options.slice(0, 40).map(option => JSON.stringify((option.textContent || '').trim())).join(', ')}`,
    }
  }
  const previousValue = String(el.value ?? '')
  el.focus?.({ preventScroll: true })
  el.value = match.value
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  await new Promise(resolve => setTimeout(resolve, 80))
  return {
    ok: true,
    previousValue,
    selected: { value: match.value, text: (match.textContent || '').trim() },
    selectedIndex: el.selectedIndex,
  }
}

/**
 * Hover a labelled element: menus that open on hover become visible and
 * clickable in the returned view. When `options.dispatch === false`, scrolls
 * only if off-screen and returns viewport coordinates for trusted CDP hover.
 * @param {number} label
 * @param {{dispatch?: boolean}} [options]
 */
async function hoverLabelled(label, options) {
  const state = globalThis.__crazyagent
  const el = state?.byId?.get(label)
  if (!el) {
    const describe = globalThis.__crazyagentDescribeUnknownLabel
    return {
      ok: false,
      code: 'UNKNOWN_LABEL',
      message: typeof describe === 'function'
        ? describe(label)
        : `Label ${label} cannot be resolved: this frame context has no label state from the current labelling pass (it may have navigated, reloaded, or never been labelled). Take a fresh view and use one of its labels.`,
    }
  }
  if (!el.isConnected) return { ok: false, code: 'DETACHED', message: `Label ${label} no longer exists.` }
  const info = state?.infoById?.get(label) ?? {}
  const vw = window.innerWidth
  const vh = window.innerHeight
  const margin = 4
  const documentScrollTop = () => Math.round((document.scrollingElement || document.documentElement).scrollTop || 0)
  const fullyVisible = box => box.width >= 1 && box.height >= 1
    && box.top >= margin && box.left >= margin
    && box.bottom <= vh - margin && box.right <= vw - margin
  let rect = el.getBoundingClientRect()
  const scrollFromY = documentScrollTop()
  let scrolledIntoView = false
  if (!fullyVisible(rect)) {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    scrolledIntoView = true
    await Promise.race([
      new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      new Promise(resolve => setTimeout(resolve, 60)),
    ])
    rect = el.getBoundingClientRect()
  }
  const scrollToY = documentScrollTop()
  const scroll = { fromY: scrollFromY, toY: scrollToY, dy: scrollToY - scrollFromY }
  if (rect.width < 1 || rect.height < 1) {
    return { ok: false, code: 'NOT_VISIBLE', message: `Label ${label} has no visible box. Take a fresh screenshot.` }
  }
  const cx = Math.max(0, Math.min(vw - 1, rect.left + rect.width / 2))
  const cy = Math.max(0, Math.min(vh - 1, rect.top + rect.height / 2))
  const hovered = { label, tag: info.tag ?? el.tagName.toLowerCase(), role: info.role ?? '', text: info.text ?? '' }
  if (options?.dispatch === false) {
    return { ok: true, prepared: true, hovered, point: { x: cx, y: cy }, scroll, scrolledIntoView }
  }
  const base = { bubbles: true, cancelable: true, composed: true, view: window, clientX: cx, clientY: cy, button: 0 }
  el.dispatchEvent(new PointerEvent('pointerover', { ...base, pointerType: 'mouse', isPrimary: true }))
  el.dispatchEvent(new PointerEvent('pointerenter', { ...base, bubbles: false, pointerType: 'mouse', isPrimary: true }))
  el.dispatchEvent(new MouseEvent('mouseover', base))
  el.dispatchEvent(new MouseEvent('mouseenter', { ...base, bubbles: false }))
  el.dispatchEvent(new MouseEvent('mousemove', base))
  await new Promise(resolve => setTimeout(resolve, 220))
  return { ok: true, hovered, point: { x: cx, y: cy }, scroll, scrolledIntoView }
}

/** Remove a label overlay left on a page by an older extension version. */
function clearLabelsPage() {
  document.getElementById('__crazyagent_label_overlay')?.remove()
  return { ok: true }
}

/**
 * True when an element's rect is fully inside the viewport, minus a small
 * margin. This is the scroll policy for labelled clicks. It is a pure copy of
 * the in-page check in clickLabelled because injected functions are serialized
 * alone and cannot reference module helpers.
 * @param {{top: number, left: number, bottom: number, right: number, width?: number, height?: number}} rect
 * @param {{width: number, height: number}} viewport
 * @param {number} [margin]
 */
export function isRectFullyVisible(rect, viewport, margin = SCROLL_VISIBLE_MARGIN_PX) {
  if (!rect) return false
  const width = Number(viewport?.width) || 0
  const height = Number(viewport?.height) || 0
  if (width <= 0 || height <= 0) return false
  if (Number(rect.width) < 1 || Number(rect.height) < 1) return false
  const inset = Math.max(0, Number(margin) || 0)
  return Number(rect.top) >= inset
    && Number(rect.left) >= inset
    && Number(rect.bottom) <= height - inset
    && Number(rect.right) <= width - inset
}

/**
 * Compact retry hint for stale-label failures: the current label list, capped
 * so the error message cannot balloon. Labels whose text matches the failed
 * element's text are listed first so the model can re-aim without paying a
 * fresh view round trip. Pure, so the cap behavior is testable without Chrome.
 * @param {Array<Record<string, any>>} labels
 * @param {{maxLabels?: number, maxChars?: number, preferText?: string}} [options]
 */
export function formatLabelsHint(labels, options = {}) {
  const maxLabels = Math.max(1, Math.min(
    LABEL_HINT_MAX_LABELS,
    Number.isFinite(Number(options.maxLabels)) ? Math.floor(Number(options.maxLabels)) : LABEL_HINT_MAX_LABELS,
  ))
  const maxChars = Math.max(1, Number.isFinite(Number(options.maxChars)) ? Math.floor(Number(options.maxChars)) : LABEL_HINT_MAX_CHARS)
  const prefer = String(options.preferText ?? '').replace(/\s+/gu, ' ').trim().toLowerCase()
  const candidates = []
  for (const label of Array.isArray(labels) ? labels : []) {
    if (!label || !Number.isFinite(Number(label.id))) continue
    const text = String(label.text ?? '').replace(/\s+/gu, ' ').trim()
    const role = String(label.role || label.tag || 'element')
    const haystack = text.toLowerCase()
    let relevance = label.popup === true ? 0.5 : 0
    if (prefer.length > 0 && haystack.length > 0) {
      if (haystack === prefer) relevance = 2
      else if (haystack.includes(prefer) || prefer.includes(haystack)) relevance = 1
    }
    candidates.push({ id: Number(label.id), role, text, disabled: label.disabled === true, relevance })
  }
  // Stable in modern JS: equal relevance keeps the view's (DOM) order.
  candidates.sort((a, b) => b.relevance - a.relevance)
  const parts = []
  let used = 'Current labels: '.length
  for (const label of candidates) {
    if (parts.length >= maxLabels) break
    const quoted = label.text.length > 0 ? ` ${JSON.stringify(label.text.slice(0, 60))}` : ''
    const part = `[${label.id}] ${label.role}${quoted}${label.disabled ? ' (disabled)' : ''}`
    if (parts.length > 0 && used + part.length + 2 > maxChars) break
    parts.push(part)
    used += part.length + 2
  }
  if (parts.length === 0) return 'Current labels: none visible on the page right now.'
  const remaining = candidates.length - parts.length
  return `Current labels: ${parts.join('; ')}${remaining > 0 ? `; … ${remaining} more` : ''}`
}


/**
 * A recovery is only safe while the tab is still on the page the label was
 * recorded for: an identical control on a different page is a different
 * element. Unknown URLs do not block, matching how the registry resolves ids.
 * @param {chrome.tabs.Tab} tab
 * @param {string} url
 */
async function isSamePage(tab, url) {
  if (typeof url !== 'string' || url.length === 0) return true
  const current = await chrome.tabs.get(tab.id).catch(() => undefined)
  return current !== undefined && sameLabelRegistryUrl(current.url ?? '', url)
}


/**
 * Re-label the active page and try to recover a stale label id by the
 * signature recorded in the label registry. Returns the fresh label list even
 * when recovery is refused, so the retry hint can reuse it instead of paying a
 * second labelling pass. Best effort: any labelling failure means no recovery
 * and the caller keeps its original stale-label error. Refused when the tab has
 * left the page the labels came from, because a lookalike elsewhere is a
 * different element.
 * @param {chrome.tabs.Tab} tab
 * @param {{frameId?: number, tag?: string, role?: string, text?: string}} [recorded] registry entry for the stale id
 * @param {string} [pageUrl] URL the labels were recorded for
 * @returns {Promise<{labels?: Array<Record<string, any>>, recovered?: {label: number, frameId: number, localId: number, signature: {tag: string, role: string, text: string, frame: number | undefined}}}>}
 */
async function recoverStaleLabel(tab, recorded, pageUrl) {
  const signature = {
    tag: recorded?.tag,
    role: recorded?.role,
    text: recorded?.text,
    frame: recorded?.frameId,
  }
  // A signature with no text can never match, so do not pay a label pass for
  // it; the caller's stale-label error path gets its own hint pass instead.
  if (normalizeLabelSignature(signature).text.length === 0) return {}
  if (!(await isSamePage(tab, pageUrl))) return {}
  let labelled
  try {
    labelled = await labelOnly(tab)
  } catch {
    return {}
  }
  const resolved = resolveLabelSignature(labelled.labels, signature)
  if (!resolved.matched) return { labels: labelled.labels }
  const fresh = resolveLabelTarget(tab, resolved.label.id)
  if (!fresh) return { labels: labelled.labels }
  return {
    labels: labelled.labels,
    recovered: {
      label: resolved.label.id,
      frameId: fresh.frameId,
      localId: fresh.localId,
      signature: normalizeLabelSignature(signature),
    },
  }
}

/**
 * Append a fresh label list to a stale-label BrowserError before it is logged
 * and forwarded, so the model can retry without paying a whole view round trip.
 * Fail-closed: it never re-resolves or auto-clicks anything, and it only appends
 * to the message — the original error code and message are preserved. Label
 * collection is best effort; a failure here leaves the original error untouched.
 * @param {chrome.tabs.Tab} tab
 * @param {BrowserError} error
 * @param {string} [preferText]
 * @param {Array<Record<string, any>>} [freshLabels] labels already fetched by a recovery attempt
 */
async function decorateStaleLabelError(tab, error, preferText, freshLabels) {
  if (!error || !STALE_LABEL_CODES.has(error.code)) return error
  try {
    const labels = Array.isArray(freshLabels) ? freshLabels : (await labelOnly(tab)).labels
    const hint = formatLabelsHint(labels, { preferText })
    if (typeof hint === 'string' && hint.length > 0) error.message = `${error.message} ${hint}`
  } catch {
    // Best effort only: never mask the original failure.
  }
  return error
}

/**
 * Prepare, finish, abort, or synthetically dispatch a click on one labelled
 * element, then report whether the page changed.
 * @param {number} label persistent label id
 * @param {string} [confirmGuardPattern]
 * @param {{phase?: 'prepare'|'finish'|'abort', obsToken?: string}} [options]
 */
export async function clickLabelled(label, confirmGuardPattern, options) {
  const __t0 = performance.now()
  const phase = options?.phase
  const obsMap = globalThis.__crazyagentClickObs ??= new Map()
  if (phase === 'abort') {
    const obs = obsMap.get(options?.obsToken)
    if (obs) {
      clearTimeout(obs.cleanupTimer)
      try { obs.observer?.disconnect() } catch {}
      obsMap.delete(options.obsToken)
    }
    return { ok: true, aborted: true }
  }

  const visibleModalIframes = () => {
    const out = new Map()
    try {
      const vw = typeof window !== 'undefined' ? (window.innerWidth || 0) : 0
      const vh = typeof window !== 'undefined' ? (window.innerHeight || 0) : 0
      const frames = document.querySelectorAll?.('iframe') ?? []
      for (const frame of frames) {
        if (String(frame?.tagName ?? '').toLowerCase() !== 'iframe') continue
        if (frame.getAttribute?.('aria-hidden') === 'true') continue
        const r = frame.getBoundingClientRect?.()
        if (!r || r.width < 200 || r.height < 120) continue
        if ((vw > 0 && (r.right <= 0 || r.left >= vw)) || (vh > 0 && (r.bottom <= 0 || r.top >= vh))) continue
        const s = typeof getComputedStyle === 'function' ? getComputedStyle(frame) : null
        const inDialog = Boolean(frame.closest?.('[role="dialog"]:not([aria-hidden="true"]),[aria-modal="true"],dialog[open]'))
        if (s && (s.display === 'none' || s.visibility === 'hidden' || (!inDialog && Number(s.opacity) === 0))) continue
        let isModal = inDialog
        if (!isModal) {
          const coversViewport = vw > 0 && vh > 0 && (r.width * r.height) >= (vw * vh * 0.15)
          let cur = frame
          for (let depth = 0; depth < 6 && cur; depth += 1) {
            const cs = typeof getComputedStyle === 'function' ? getComputedStyle(cur) : null
            const pos = cs?.position
            const z = Number.parseInt(String(cs?.zIndex ?? ''), 10)
            if ((pos === 'fixed' || pos === 'absolute') && ((Number.isFinite(z) && z >= 10) || coversViewport)) {
              isModal = true
              break
            }
            cur = cur.parentElement
          }
        }
        if (isModal) out.set(frame, String(frame.getAttribute?.('src') ?? ''))
      }
    } catch {}
    return out
  }
  const fingerprint = () => ({
    url: location.href,
    title: document.title,
    scrollY: Math.round((document.scrollingElement || document.documentElement).scrollTop || 0),
    textLen: (document.body?.innerText || '').length,
    dialogs: document.querySelectorAll('dialog[open],[role="dialog"]:not([aria-hidden="true"]),[role="alertdialog"]').length,
    modalIframes: visibleModalIframes(),
  })
  // The agent cursor's one host element is bookkeeping, not page response. It can
  // be re-added here if the page swapped its root; everything else about the
  // cursor happens in a closed shadow root no observer can see.
  const cursorSelector = '[data-crazyagent-cursor]'
  const selfInjectedNode = node => node?.nodeType === 1 && typeof node.matches === 'function' && node.matches(cursorSelector)
  const selfInjectedRecord = record => {
    const target = record?.target
    if (target?.nodeType === 1 && typeof target.matches === 'function' && target.matches(cursorSelector)) return true
    const nodes = [...record?.addedNodes ?? [], ...record?.removedNodes ?? []]
    return nodes.length > 0 && nodes.every(selfInjectedNode)
  }
  const pageMutations = records => {
    let count = 0
    for (const record of records) if (!selfInjectedRecord(record)) count += 1
    return count
  }

  const collectOutcome = async obs => {
    const __tSettleStart = performance.now()
    await new Promise(resolve => {
      let done = false
      let quietTimer
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        clearTimeout(earlyTimer)
        clearTimeout(quietTimer)
        obs.observer.disconnect()
        settle.disconnect()
        resolve()
      }
      const timer = setTimeout(finish, 150)
      let earlyTimer
      if (obs.mutations > 0) {
        if (obs.inPopupControl) quietTimer = setTimeout(finish, 45)
        else earlyTimer = setTimeout(finish, 20)
      }
      const settle = new MutationObserver(records => {
        if (pageMutations(records) === 0) return
        if (obs.inPopupControl) {
          clearTimeout(quietTimer)
          quietTimer = setTimeout(finish, 45)
          return
        }
        if (performance.now() - __tSettleStart > 20) finish()
      })
      settle.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true })
      setTimeout(() => settle.disconnect(), 160)
    })

    const after = fingerprint()
    const signals = []
    if (after.url !== obs.before.url) signals.push('url-change')
    if (after.title !== obs.before.title) signals.push('title-change')
    if (after.scrollY !== obs.before.scrollY) signals.push('scroll-change')
    if (after.textLen !== obs.before.textLen) signals.push('text-change')
    if (after.dialogs !== obs.before.dialogs) signals.push('dialog-change')
    if (obs.mutations > 0) signals.push(`dom-mutations:${obs.mutations}`)
    if ('checked' in obs.el) signals.push(`checked:${Boolean(obs.el.checked)}`)
    const expanded = obs.el.getAttribute('aria-expanded')
    if (expanded !== null) signals.push(`expanded:${expanded}`)
    const selected = obs.el.getAttribute('aria-selected')
    if (selected !== null) signals.push(`selected:${selected}`)

    const inline = new Set(['A', 'ABBR', 'B', 'BDI', 'BDO', 'CITE', 'CODE', 'DATA', 'DFN', 'EM', 'I', 'IMG', 'KBD', 'MARK', 'Q', 'S', 'SAMP', 'SMALL', 'SPAN', 'STRONG', 'SUB', 'SUP', 'TIME', 'U', 'VAR', 'WBR'])
    const blocks = new Set()
    for (const node of obs.added) {
      let element = node.nodeType === 1 ? node : node.parentElement
      while (element && inline.has(element.tagName) && element.parentElement
        && !['BODY', 'HTML'].includes(element.parentElement.tagName)
        && !element.id && !element.getAttribute('role')) element = element.parentElement
      if (!element?.isConnected || selfInjectedNode(element) || /^(SCRIPT|STYLE|NOSCRIPT|HEAD|TITLE|BODY|HTML)$/u.test(element.tagName)) continue
      blocks.add(element)
    }
    const topBlocks = [...blocks].filter(element => {
      for (let parent = element.parentElement; parent; parent = parent.parentElement) if (blocks.has(parent)) return false
      return true
    })
    const newText = []
    let newTextChars = 0
    for (const element of topBlocks) {
      if (newText.length >= 12 || newTextChars > 1_200) break
      let visible = false
      try {
        const style = getComputedStyle(element)
        const rect = element.getBoundingClientRect()
        visible = style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0
          && rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth
      } catch {
        visible = false
      }
      if (!visible && !element.closest('[role="alert"],[role="status"],[aria-live]')) continue
      const text = String(element.innerText ?? element.textContent ?? '').replace(/\s+/gu, ' ').trim().slice(0, 300)
      if (!text || newText.includes(text)) continue
      newText.push(text)
      newTextChars += text.length
    }

    let modalIframeOpened = false
    for (const [frame, src] of after.modalIframes) {
      if (!obs.before.modalIframes.has(frame) || obs.before.modalIframes.get(frame) !== src) {
        modalIframeOpened = true
        break
      }
    }
    return {
      ok: true,
      clicked: { label: obs.label, tag: obs.tag, role: obs.role, text: obs.text },
      changed: signals.length > 0,
      signals,
      mutations: obs.mutations,
      newText,
      scroll: obs.scroll,
      scrolledIntoView: obs.scrolledIntoView,
      ...(modalIframeOpened ? { modalIframeOpened: true } : {}),
      timings: {
        resolveMs: obs.resolveMs,
        rafMs: obs.rafMs,
        dispatchMs: Math.round(__tSettleStart - obs.rafAt),
        observeMs: Math.round(performance.now() - __tSettleStart),
      },
    }
  }

  if (phase === 'finish') {
    const obs = obsMap.get(options?.obsToken)
    if (!obs) {
      return { ok: false, code: 'CLICK_FAILED', message: 'The click observation session expired; take a fresh view before trying again.' }
    }
    clearTimeout(obs.cleanupTimer)
    obsMap.delete(options.obsToken)
    return collectOutcome(obs)
  }

  const state = globalThis.__crazyagent
  const el = state?.byId?.get(label)
  if (!el) {
    const describe = globalThis.__crazyagentDescribeUnknownLabel
    return {
      ok: false,
      code: 'UNKNOWN_LABEL',
      message: typeof describe === 'function'
        ? describe(label)
        : `Label ${label} cannot be resolved: this frame context has no label state from the current labelling pass (it may have navigated, reloaded, or never been labelled). Take a fresh view and use one of its labels.`,
    }
  }
  if (!el.isConnected) {
    return { ok: false, code: 'DETACHED', message: `Label ${label} no longer exists on the page. Take a fresh screenshot.` }
  }
  const info = state?.infoById?.get(label) ?? {}
  const tag = info.tag ?? el.tagName.toLowerCase()
  const role = info.role ?? ''
  const text = info.text ?? ''
  const isDisabledNow = () => {
    if (el.disabled === true || el.getAttribute?.('aria-disabled') === 'true') return true
    try { if (typeof el.matches === 'function' && el.matches(':disabled')) return true } catch {}
    return false
  }
  const waitEnabledMs = Number.isFinite(Number(options?.waitEnabledMs))
    ? Math.max(0, Math.min(3_000, Math.floor(Number(options.waitEnabledMs))))
    : 0
  let waitedEnabledMs = 0
  if (isDisabledNow() && waitEnabledMs > 0) {
    const waitStarted = performance.now()
    const deadline = waitStarted + waitEnabledMs
    while (el.isConnected && isDisabledNow() && performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, Math.min(50, Math.max(10, deadline - performance.now()))))
    }
    waitedEnabledMs = Math.round(performance.now() - waitStarted)
    if (!el.isConnected) {
      return { ok: false, code: 'DETACHED', message: `Label ${label} disappeared while waiting to become enabled. Take a fresh screenshot.` }
    }
  }
  if (isDisabledNow()) {
    const waitedNote = waitedEnabledMs > 0 ? ` (stayed disabled after waiting ${waitedEnabledMs}ms)` : ''
    // Live 2026-12-01: three Docs turns lost 5–13 calls each on a dialog whose
    // button enables only after Enter in its text field; the wait alone never
    // helped, so the failure itself names the two things that do.
    const enterHint = waitedEnabledMs > 0
      ? ' If it depends on a text field in the same dialog, that field may need Enter (press Enter in it, or re-send its text with browser_type submit:true) before this button enables.'
      : ''
    return { ok: false, code: 'DISABLED', message: `Label ${label} (${tag} ${JSON.stringify(text)}) is disabled and cannot be clicked${waitedNote}.${enterHint}`, clicked: { label, tag, role, text } }
  }
  if ((tag === 'input' && el.type === 'file') || (tag === 'label' && el.control?.type === 'file')) {
    return { ok: false, code: 'FILE_INPUT', message: `Label ${label} selects a file input. Use browser_upload instead of opening a native file picker.`, clicked: { label, tag, role, text } }
  }
  // Confirmation backstop (only when the user's opt-in setting is on and this
  // turn was not approved): refuse a control that submits, sends, pays, or
  // deletes before any input. The model-reported confirmation tool stays the
  // primary mechanism; this catches a turn that skipped it.
  if (typeof confirmGuardPattern === 'string') {
    const control = el.closest('button,input,a,[role="button"],[role="menuitem"],[role="link"]') ?? el
    const kind = control.tagName.toLowerCase()
    const inputType = kind === 'input' ? String(control.type ?? '').toLowerCase() : ''
    const buttonLike = kind === 'button' || kind === 'a' || ['submit', 'button', 'image'].includes(inputType)
      || ['button', 'menuitem', 'link'].includes(control.getAttribute('role') ?? '')
    const controlName = String(control.getAttribute('aria-label') || (kind === 'input' ? control.value : '') || control.innerText || control.textContent || control.getAttribute('title') || text)
      .replace(/\s+/gu, ' ').trim().slice(0, 120)
    const nativeSubmit = (inputType === 'submit' || inputType === 'image' || (kind === 'button' && String(control.type).toLowerCase() === 'submit'))
      && String(control.form?.getAttribute('method') ?? '').toLowerCase() === 'post'
    if (buttonLike && (nativeSubmit || new RegExp(confirmGuardPattern, 'iu').test(controlName))) {
      return {
        ok: false,
        code: 'CONFIRMATION_REQUIRED',
        message: `Label ${label} (${kind} ${JSON.stringify(controlName)}) looks like an irreversible action, and the user's "ask before submitting, sending, paying, or deleting" setting is on. No click was dispatched. Call agent_request_confirmation for this action and end your turn; it can be clicked only in a turn that starts with the user's approval.`,
        clicked: { label, tag, role, text },
      }
    }
  }

  // Scroll only when the target is not already fully inside the viewport: a
  // click that scrolls invalidates the stored screenshot's image coordinates,
  // so an already-visible target must never move the page.
  const vw = window.innerWidth
  const vh = window.innerHeight
  const margin = 4
  const documentScrollTop = () => Math.round((document.scrollingElement || document.documentElement).scrollTop || 0)
  const fullyVisible = box => box.width >= 1 && box.height >= 1
    && box.top >= margin && box.left >= margin
    && box.bottom <= vh - margin && box.right <= vw - margin
  let rect = el.getBoundingClientRect()
  const scrollFromY = documentScrollTop()
  let scrolledIntoView = false
  if (!fullyVisible(rect)) {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    scrolledIntoView = true
    await Promise.race([
      new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      new Promise(resolve => setTimeout(resolve, 60)),
    ])
    rect = el.getBoundingClientRect()
  }
  const __tScroll = performance.now()
  const scrollToY = documentScrollTop()
  const scroll = { fromY: scrollFromY, toY: scrollToY, dy: scrollToY - scrollFromY }

  const __tRaf = performance.now()
  if (rect.width < 1 || rect.height < 1) {
    return { ok: false, code: 'NOT_VISIBLE', message: `Label ${label} has no visible box. Take a fresh screenshot.` }
  }
  const cx = Math.max(0, Math.min(vw - 1, rect.left + rect.width / 2))
  const cy = Math.max(0, Math.min(vh - 1, rect.top + rect.height / 2))
  const composedParent = node => {
    if (!node) return null
    if (node.assignedSlot) return node.assignedSlot
    if (node.parentElement) return node.parentElement
    const r = node.getRootNode?.()
    return r instanceof ShadowRoot ? r.host : null
  }
  const composedContains = (ancestor, node) => {
    let cur = node
    for (let depth = 0; depth < 32 && cur; depth += 1) {
      if (cur === ancestor) return true
      cur = composedParent(cur)
    }
    return false
  }
  let hit = document.elementFromPoint(cx, cy)
  for (let depth = 0; depth < 16 && hit; depth += 1) {
    if (hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function') {
      const nested = hit.shadowRoot.elementFromPoint(cx, cy)
      if (!nested || nested === hit) break
      hit = nested
      continue
    }
    if (hit.tagName?.toLowerCase() === 'slot' && typeof hit.assignedElements === 'function') {
      const assigned = hit.assignedElements({ flatten: true })
      let slotted = null
      for (let i = assigned.length - 1; i >= 0; i -= 1) {
        const candidate = assigned[i]
        const box = candidate.getBoundingClientRect?.()
        if (box && cx >= box.left && cx <= box.right && cy >= box.top && cy <= box.bottom) {
          slotted = candidate
          break
        }
      }
      if (!slotted || slotted === hit) break
      hit = slotted
      continue
    }
    break
  }
  if (!hit || (hit !== el && !el.contains(hit) && !hit.contains(el) && !composedContains(el, hit) && !composedContains(hit, el))) {
    // Say what is on top, and its label when it has one, so the model can
    // dismiss or click it in one step instead of taking a view to find out.
    let cover
    if (hit) {
      let labelled = hit
      let coverLabel
      for (let depth = 0; depth < 12 && labelled && coverLabel === undefined; depth += 1) {
        const id = state?.idsByElement?.get(labelled)
        if (Number.isSafeInteger(id)) coverLabel = id
        else labelled = labelled.parentElement ?? labelled.getRootNode?.()?.host ?? null
      }
      const described = coverLabel === undefined ? hit : labelled
      const coverText = String(described.getAttribute?.('aria-label') ?? described.innerText ?? described.textContent ?? '').replace(/\s+/gu, ' ').trim().slice(0, 80)
      cover = {
        tag: described.tagName.toLowerCase(),
        role: described.getAttribute?.('role') ?? '',
        text: coverText,
        ...(coverLabel === undefined ? {} : { label: coverLabel }),
      }
    }
    const coverNote = !cover
      ? 'nothing hit-testable is at its centre'
      : `it is covered by ${cover.label === undefined ? 'an unlabelled' : `label ${cover.label}, a`} <${cover.tag}>${cover.role ? ` role=${cover.role}` : ''}${cover.text ? ` ${JSON.stringify(cover.text)}` : ''}`
    const obscuredHint = cover?.label !== undefined
      ? `Act on label ${cover.label} first (close or dismiss it), then retry.`
      : cover?.tag === 'iframe'
        ? 'The covering <iframe> may be a dialog or overlay that is still loading — wait briefly or take a fresh view to inspect it before pressing Escape.'
        : 'Dismiss the overlay (Escape or its close control) or take a fresh view.'
    return {
      ok: false,
      code: 'OBSCURED',
      message: `Label ${label} is covered by another element at its centre: ${coverNote}. No click was dispatched. ${obscuredHint}`,
      clicked: { label, tag, role, text },
      ...(cover ? { cover } : {}),
    }
  }

  // Links and in-form submit buttons may unload the frame; observing would hang
  // until the timeout. Report dispatch and let the tab-level wait confirm
  // navigation. Standalone <button> elements default to type="submit" in HTML
  // even with el.form === null, so only form-associated submitters skip the
  // mutation observer.
  const inForm = el.form !== null && el.form !== undefined
  const navigationProne = tag === 'a'
    || (tag === 'button' && inForm && el.type === 'submit')
    || (tag === 'input' && inForm && (el.type === 'submit' || el.type === 'image'))
  const inPopupControl = ['option', 'menuitem', 'menuitemcheckbox', 'menuitemradio'].includes(role)
    || Boolean(el.closest?.('[role="listbox"],[role="menu"]'))

  if (phase === 'prepare') {
    let obsToken
    if (!navigationProne) {
      const obs = {
        el,
        label,
        tag,
        role,
        text,
        before: fingerprint(),
        mutations: 0,
        added: new Set(),
        inPopupControl,
        scroll,
        scrolledIntoView,
        resolveMs: Math.round(__tScroll - __t0),
        rafMs: Math.round(__tRaf - __tScroll),
        rafAt: __tRaf,
      }
      obs.observer = new MutationObserver(records => {
        obs.mutations += pageMutations(records)
        for (const record of records) {
          if (selfInjectedRecord(record)) continue
          if (record.type === 'childList') {
            for (const node of record.addedNodes) obs.added.add(node)
          } else if (record.type === 'characterData') obs.added.add(record.target)
        }
      })
      obs.observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true })
      obsToken = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
      // Heavy main-thread UIs (such as Google Docs' Table options side sheet)
      // can take 5-7s to finish a trusted CDP click; keep the orphan-cleanup
      // safety net well above that (normal finish/abort clear it immediately).
      obs.cleanupTimer = setTimeout(() => {
        try { obs.observer.disconnect() } catch {}
        obsMap.delete(obsToken)
      }, 20_000)
      obsMap.set(obsToken, obs)
    }
    return {
      ok: true,
      prepared: true,
      clicked: { label, tag, role, text },
      point: { x: cx, y: cy },
      scroll,
      scrolledIntoView,
      navigationProne,
      ...(obsToken ? { obsToken } : {}),
    }
  }

  const obs = {
    el,
    label,
    tag,
    role,
    text,
    before: fingerprint(),
    mutations: 0,
    added: new Set(),
    inPopupControl,
    scroll,
    scrolledIntoView,
    resolveMs: Math.round(__tScroll - __t0),
    rafMs: Math.round(__tRaf - __tScroll),
    rafAt: __tRaf,
  }
  obs.observer = new MutationObserver(records => {
    obs.mutations += pageMutations(records)
    for (const record of records) {
      if (selfInjectedRecord(record)) continue
      if (record.type === 'childList') {
        for (const node of record.addedNodes) obs.added.add(node)
      } else if (record.type === 'characterData') obs.added.add(record.target)
    }
  })
  obs.observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true })

  const base = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX: cx,
    clientY: cy,
    screenX: cx,
    screenY: cy,
    button: 0,
    detail: 1,
  }
  try {
    el.dispatchEvent(new PointerEvent('pointerover', { ...base, pointerType: 'mouse', isPrimary: true }))
    el.dispatchEvent(new MouseEvent('mouseover', base))
    el.dispatchEvent(new PointerEvent('pointerdown', { ...base, buttons: 1, pointerType: 'mouse', isPrimary: true }))
    el.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons: 1 }))
    if (typeof el.focus === 'function') el.focus({ preventScroll: true })
    el.dispatchEvent(new PointerEvent('pointerup', { ...base, buttons: 0, pointerType: 'mouse', isPrimary: true }))
    el.dispatchEvent(new MouseEvent('mouseup', { ...base, buttons: 0 }))
    el.dispatchEvent(new MouseEvent('click', { ...base, buttons: 0 }))
  } catch (error) {
    obs.observer.disconnect()
    return { ok: false, code: 'DISPATCH_FAILED', message: error instanceof Error ? error.message : String(error), clicked: { label, tag, role, text } }
  }

  if (navigationProne) {
    obs.observer.disconnect()
    return { ok: true, clicked: { label, tag, role, text }, changed: true, signals: ['navigation-possible'], mutations: 0, pendingNavigation: true, scroll, scrolledIntoView }
  }

  return collectOutcome(obs)
}

/**
 * Type into a labelled field from inside the page. Self-contained: chrome
 * scripting serializes this source, so it must not reference module state.
 * Plain inputs are prepared for trusted typing; textareas and native picker
 * controls keep a native value setter with exact readback. Contenteditable
 * surfaces (Slate, Lexical, ProseMirror, Draft.js, Quill, etc.)
 * are NEVER mutated with document.execCommand — instead we validate, scroll,
 * locate a hit-tested interior point, and hand off to trusted CDP input so the
 * editor's native beforeinput/keydown/selection pipeline stays in sync.
 * @param {number} label
 * @param {string} text
 * @param {'replace'|'append'} mode
 */
async function typeLabelled(label, text, mode) {
  const state = globalThis.__crazyagent
  const el = state?.byId?.get(label)
  if (!el) {
    const describe = globalThis.__crazyagentDescribeUnknownLabel
    return {
      ok: false,
      code: 'UNKNOWN_LABEL',
      message: typeof describe === 'function'
        ? describe(label)
        : `Label ${label} cannot be resolved: this frame context has no label state from the current labelling pass (it may have navigated, reloaded, or never been labelled). Take a fresh view and use one of its labels.`,
    }
  }
  if (!el.isConnected) return { ok: false, code: 'DETACHED', message: `Label ${label} no longer exists.` }
  const tag = el.tagName.toLowerCase()
  const type = (el.type || '').toLowerCase()
  let matchesDisabled = false
  try { matchesDisabled = typeof el.matches === 'function' && el.matches(':disabled') } catch {}
  const disabled = el.disabled === true || el.getAttribute?.('aria-disabled') === 'true' || matchesDisabled
  if (disabled) return { ok: false, code: 'DISABLED', message: `Label ${label} is disabled and cannot be typed into.` }
  if (tag === 'select') {
    return { ok: false, code: 'NOT_SELECT', message: `Label ${label} is a native <select>. Use browser_select_option with the desired option text or value; browser_type did not change it.` }
  }
  const isField = tag === 'input' || tag === 'textarea'
  const isPassword = tag === 'input' && type === 'password'
  const nativePicker = tag === 'input' && ['date', 'time', 'month', 'datetime-local', 'week', 'color', 'range'].includes(type)
  const plainInput = tag === 'input' && !['checkbox', 'radio', 'file', 'hidden', 'button', 'submit', 'reset', 'image'].includes(type) && !nativePicker
  const acceptsText = tag === 'input' ? plainInput || nativePicker : tag === 'textarea'
  const editable = acceptsText || el.isContentEditable === true
  if (!editable) {
    return { ok: false, code: 'NOT_EDITABLE', message: `Label ${label} (${tag}${type ? `:${type}` : ''}) does not accept text.` }
  }
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
  const waitRafs = () => Promise.race([
    typeof requestAnimationFrame === 'function'
      ? new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      : Promise.resolve(),
    new Promise(resolve => setTimeout(resolve, 60)),
  ])
  const readEditable = () => {
    const raw = String(el.innerText ?? el.textContent ?? '')
    const cleaned = raw.replace(/[\u200B\u200C\u200D\uFEFF]/gu, '').replace(/\r\n?/gu, '\n')
    if (/^\n+$/u.test(cleaned)) return ''
    const ph = el.querySelector?.('[data-slate-placeholder="true"]')
    const phText = ph ? String(ph.innerText ?? ph.textContent ?? '').replace(/[\u200B\u200C\u200D\uFEFF]/gu, '').trim() : ''
    if (phText.length > 0 && cleaned.trim() === phText) return ''
    return cleaned
  }
  const preview = value => isPassword ? `[password ${value.length} chars]` : value.slice(0, 120)
  if (!isField) {
    await waitRafs()
    const before = readEditable()
    let point = null
    try {
      const rect = el.getBoundingClientRect()
      const vw = window.innerWidth
      const vh = window.innerHeight
      const left = Math.max(1, rect.left)
      const top = Math.max(1, rect.top)
      const right = Math.min(vw - 1, rect.right)
      const bottom = Math.min(vh - 1, rect.bottom)
      if (right - left >= 4 && bottom - top >= 4) {
        const w = right - left
        const h = bottom - top
        const root = el.getRootNode?.()
        const probeAt = (x, y) => {
          if (typeof root?.elementsFromPoint === 'function') return root.elementsFromPoint(x, y)
          if (typeof document.elementsFromPoint === 'function') return document.elementsFromPoint(x, y)
          const single = document.elementFromPoint?.(x, y)
          return single ? [single] : []
        }
        const candidates = [
          { x: Math.round(left + Math.min(24, w / 2)), y: Math.round(top + Math.min(20, h / 2)) },
          { x: Math.round(left + w / 2), y: Math.round(top + h / 2) },
          { x: Math.round(left + w * 0.25), y: Math.round(top + h * 0.5) },
        ]
        for (const candidate of candidates) {
          const stack = probeAt(candidate.x, candidate.y)
          const topEl = stack[0]
          if (!topEl) continue
          if (topEl !== el && !el.contains(topEl)) continue
          const innerControl = topEl !== el ? topEl.closest?.('a[href],button,[role="button"]') : null
          if (innerControl && el.contains(innerControl) && innerControl !== el) continue
          point = candidate
          break
        }
      }
    } catch {
      point = null
    }
    return {
      ok: true,
      tag,
      type,
      isPassword: false,
      contentEditable: true,
      beforeChars: before.length,
      beforePreview: preview(before),
      afterChars: before.length,
      valuePreview: preview(before),
      hasContent: before.length > 0,
      point,
      verified: false,
    }
  }
  if (typeof el.focus === 'function') el.focus({ preventScroll: true })
  await waitRafs()
  const read = () => String(el.value ?? '')
  const before = read()
  const common = {
    ok: true,
    tag,
    type,
    isPassword,
    beforeChars: before.length,
    beforePreview: preview(before),
    ...(isPassword ? {} : { beforeValue: before }),
  }
  if (plainInput || nativePicker) {
    const role = el.getAttribute?.('role') ?? ''
    return {
      ...common,
      plainInput,
      nativePicker,
      singleLine: plainInput,
      autocomplete: plainInput && (role === 'combobox' || el.getAttribute?.('aria-autocomplete') != null || type === 'search' || el.hasAttribute?.('list')),
      afterChars: before.length,
      valuePreview: preview(before),
      verified: false,
    }
  }
  // The native setter bypasses framework value trackers so React/Vue see the
  // same event a user would produce.
  const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')
  const next = mode === 'append' ? before + text : text
  if (descriptor?.set) descriptor.set.call(el, next)
  else el.value = next
  el.dispatchEvent(new InputEvent('input', {
    bubbles: true,
    inputType: text.length === 0 ? 'deleteContentBackward' : 'insertText',
    data: text,
  }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  const after = read()
  const expected = mode === 'append' ? before + text : text
  const verified = after === expected
  return {
    ...common,
    afterChars: after.length,
    valuePreview: preview(after),
    verified,
  }
}

/** Set an already normalized native picker value and read it back. Self-contained. */
function setLabelledNativeValue(label, value) {
  const el = globalThis.__crazyagent?.byId?.get(label)
  if (!el || !el.isConnected) return { ok: false, code: 'DETACHED', message: `Label ${label} no longer exists.` }
  const tag = el.tagName.toLowerCase()
  const type = (el.type || '').toLowerCase()
  if (tag !== 'input' || !['date', 'time', 'month', 'datetime-local', 'week', 'color', 'range'].includes(type)) {
    return { ok: false, code: 'NOT_EDITABLE', message: `Label ${label} is not a native date/time input.` }
  }
  const before = String(el.value ?? '')
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
  if (descriptor?.set) descriptor.set.call(el, value)
  else el.value = value
  el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: value ? 'insertText' : 'deleteContentBackward', data: value }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  const after = String(el.value ?? '')
  const format = { date: 'YYYY-MM-DD', time: 'HH:MM', month: 'YYYY-MM', 'datetime-local': 'YYYY-MM-DDTHH:MM', week: 'YYYY-W##', color: '#rrggbb', range: 'a number accepted by min/max/step' }[type]
  return {
    ok: after === value,
    code: after === value ? undefined : 'INPUT_VALUE_REJECTED',
    message: after === value ? undefined : `The ${type} input rejected the normalized value ${JSON.stringify(value)} (format: ${format}). Read the field before trying again.`,
    tag,
    type,
    isPassword: false,
    beforeChars: before.length,
    beforePreview: before.slice(0, 120),
    beforeValue: before,
    afterChars: after.length,
    valuePreview: after.slice(0, 120),
    verified: after === value,
  }
}

/** Pre-input trusted-unavailable fallback; no synthetic key validation is claimed. */
function setLabelledPlainValue(label, text, mode) {
  const el = globalThis.__crazyagent?.byId?.get(label)
  if (!el || !el.isConnected) return { ok: false, code: 'DETACHED', message: `Label ${label} no longer exists.` }
  const tag = el.tagName.toLowerCase()
  const type = (el.type || '').toLowerCase()
  if (tag !== 'input' || ['date', 'time', 'month', 'datetime-local', 'week', 'color', 'range'].includes(type)) {
    return { ok: false, code: 'NOT_EDITABLE', message: `Label ${label} is not a plain text input.` }
  }
  const before = String(el.value ?? '')
  const next = mode === 'append' ? before + text : text
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
  if (descriptor?.set) descriptor.set.call(el, next)
  else el.value = next
  el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: text ? 'insertText' : 'deleteContentBackward', data: text }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  const after = String(el.value ?? '')
  const isPassword = type === 'password'
  return {
    ok: true,
    tag,
    type,
    isPassword,
    beforeChars: before.length,
    beforePreview: isPassword ? `[password ${before.length} chars]` : before.slice(0, 120),
    afterChars: after.length,
    valuePreview: isPassword ? `[password ${after.length} chars]` : after.slice(0, 120),
    verified: after === next,
  }
}

/**
 * Verify (or recover) focus on a contenteditable target after trusted click,
 * wait briefly for framework selection/state hooks (Slate/Lexical/ProseMirror),
 * and report whether the editor currently has meaningful content. Self-contained.
 * @param {number} label
 * @param {boolean} fallbackResolve
 */
async function ensureEditableFocus(label, fallbackResolve = false) {
  const state = globalThis.__crazyagent
  const el = state?.byId?.get(label)
  if (!el) {
    const describe = globalThis.__crazyagentDescribeUnknownLabel
    return {
      ok: false,
      code: 'UNKNOWN_LABEL',
      message: typeof describe === 'function'
        ? describe(label)
        : `Label ${label} cannot be resolved: this frame context has no label state from the current labelling pass (it may have navigated, reloaded, or never been labelled). Take a fresh view and use one of its labels.`,
    }
  }
  if (!el.isConnected) return { ok: false, code: 'DETACHED', message: `Label ${label} no longer exists.` }
  let target = el
  if (fallbackResolve && el.isContentEditable !== true) {
    const TYPING_SELECTOR = '[contenteditable]:not([contenteditable="false"]), [role="textbox"]'
    const isCE = node => Boolean(node && node.nodeType === 1 && (node.isContentEditable === true || node.matches?.(TYPING_SELECTOR)))
    const labelElement = el.closest?.('label')
    if (labelElement?.control && isCE(labelElement.control)) target = labelElement.control
    else target = el.querySelector?.(TYPING_SELECTOR) ?? null
    if (!target) {
      let ancestor = el.parentElement
      while (ancestor && !target) {
        if (isCE(ancestor)) target = ancestor
        else target = ancestor.querySelector?.(TYPING_SELECTOR) ?? null
        ancestor = ancestor.parentElement
      }
    }
    if (!target || !target.isConnected) return { ok: false, code: 'DETACHED', message: `Label ${label} editable target no longer exists.` }
  }
  const waitRafs = (count, timeoutMs) => Promise.race([
    typeof requestAnimationFrame === 'function'
      ? new Promise(resolve => count >= 2 ? requestAnimationFrame(() => requestAnimationFrame(resolve)) : requestAnimationFrame(resolve))
      : Promise.resolve(),
    new Promise(resolve => setTimeout(resolve, timeoutMs)),
  ])
  await waitRafs(2, 50)
  const activeElementDeep = () => {
    let active = document.activeElement
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement
    return active
  }
  const isFocusedIn = () => {
    const active = activeElementDeep()
    return Boolean(active && (active === target || target.contains(active)))
  }
  if (!isFocusedIn()) {
    if (typeof target.focus === 'function') target.focus({ preventScroll: true })
    await waitRafs(1, 30)
  }
  const raw = String(target.innerText ?? target.textContent ?? '')
  const cleaned = raw.replace(/[\u200B\u200C\u200D\uFEFF]/gu, '').replace(/\r\n?/gu, '\n')
  const ph = target.querySelector?.('[data-slate-placeholder="true"]')
  const phText = ph ? String(ph.innerText ?? ph.textContent ?? '').replace(/[\u200B\u200C\u200D\uFEFF]/gu, '').trim() : ''
  const normalized = (/^\n+$/u.test(cleaned) || (phText.length > 0 && cleaned.trim() === phText)) ? '' : cleaned
  return {
    ok: true,
    focused: isFocusedIn(),
    hasContent: normalized.length > 0,
  }
}

/**
 * Wait one animation frame (capped for occluded/unfocused tabs) so rich-text
 * editors flush selection/delete updates before the next trusted keystroke.
 */
function waitEditableFrame() {
  return Promise.race([
    typeof requestAnimationFrame === 'function'
      ? new Promise(resolve => requestAnimationFrame(resolve))
      : Promise.resolve(),
    new Promise(resolve => setTimeout(resolve, 25)),
  ])
}

/**
 * Focus a labelled field and place the caret or selection for trusted typing.
 * Self-contained page function.
 * @param {number} label
 * @param {'replace'|'append'} mode
 */
async function prepareLabelledTyping(label, mode) {
  const state = globalThis.__crazyagent
  const el = state?.byId?.get(label)
  if (!el) {
    const describe = globalThis.__crazyagentDescribeUnknownLabel
    return {
      ok: false,
      code: 'UNKNOWN_LABEL',
      message: typeof describe === 'function'
        ? describe(label)
        : `Label ${label} cannot be resolved: this frame context has no label state from the current labelling pass (it may have navigated, reloaded, or never been labelled). Take a fresh view and use one of its labels.`,
    }
  }
  if (!el.isConnected) return { ok: false, code: 'DETACHED', message: `Label ${label} no longer exists.` }
  const tag = el.tagName.toLowerCase()
  const type = (el.type || '').toLowerCase()
  if (tag === 'select') {
    return { ok: false, code: 'NOT_SELECT', message: `Label ${label} is a native <select>. Use browser_select_option instead; browser_type did not change it.` }
  }
  if (!['input', 'textarea'].includes(tag) || (tag === 'input' && ['date', 'time', 'month', 'datetime-local', 'week', 'color', 'range'].includes(type))) {
    return { ok: false, code: 'NOT_EDITABLE', message: `Label ${label} does not accept trusted plain-field typing.` }
  }
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
  if (typeof el.focus === 'function') el.focus({ preventScroll: true })
  await new Promise(resolve => setTimeout(resolve, 80))
  await Promise.race([
    typeof requestAnimationFrame === 'function'
      ? new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      : Promise.resolve(),
    new Promise(resolve => setTimeout(resolve, 60)),
  ])
  const before = String(el.value ?? '')
  let replaceSelected = null
  if (mode === 'replace') {
    try {
      el.select?.()
      replaceSelected = el.selectionStart === 0 && el.selectionEnd === String(el.value ?? '').length
    } catch {
      replaceSelected = null
    }
  } else {
    try {
      const end = String(el.value ?? '').length
      el.setSelectionRange?.(end, end)
    } catch {}
  }
  const isPassword = tag === 'input' && type === 'password'
  const role = el.getAttribute?.('role') ?? ''
  return {
    ok: true,
    tag,
    type,
    isPassword,
    singleLine: tag === 'input',
    autocomplete: tag === 'input' && (role === 'combobox' || el.getAttribute?.('aria-autocomplete') != null || type === 'search' || el.hasAttribute?.('list')),
    focused: document.activeElement === el,
    replaceSelected,
    beforeChars: before.length,
    beforePreview: isPassword ? `[password ${before.length} chars]` : before.slice(0, 120),
    ...(isPassword ? {} : { beforeValue: before }),
  }
}

/**
 * Read a labelled field's value length and masked preview. Self-contained.
 * @param {number} label
 * @param {{value?: string, chars: number}} [expected]
 */
function readLabelledField(label, expected) {
  const state = globalThis.__crazyagent
  const el = state?.byId?.get(label)
  if (!el || !el.isConnected) return { ok: false, code: 'DETACHED', message: `Label ${label} no longer exists.` }
  const tag = el.tagName.toLowerCase()
  const type = (el.type || '').toLowerCase()
  const isPassword = tag === 'input' && type === 'password'
  const isField = tag === 'input' || tag === 'textarea'
  let value
  if (isField) {
    value = String(el.value ?? '')
  } else {
    const raw = String(el.innerText ?? el.textContent ?? '')
    const cleaned = raw.replace(/[\u200B\u200C\u200D\uFEFF]/gu, '').replace(/\r\n?/gu, '\n')
    const ph = el.querySelector?.('[data-slate-placeholder="true"]')
    const phText = ph ? String(ph.innerText ?? ph.textContent ?? '').replace(/[\u200B\u200C\u200D\uFEFF]/gu, '').trim() : ''
    value = (/^\n+$/u.test(cleaned) || (phText.length > 0 && cleaned.trim() === phText)) ? '' : cleaned
  }
  return {
    ok: true,
    chars: value.length,
    preview: isPassword ? `[password ${value.length} chars]` : value.slice(0, 120),
    isPassword,
    ...(expected === undefined ? {} : { matchesExpected: isPassword ? value.length === expected.chars : value === expected.value }),
  }
}

function typeVerificationError(preview) {
  const error = new BrowserError('VERIFY_FAILED', `The field did not hold the requested text after typing and recovery; it now shows ${JSON.stringify(String(preview ?? ''))}. The page changed or rejected the input. Read the field before trying again; Enter was not pressed.`)
  error.mutationPossible = true
  return error
}

/**
 * Read whatever field currently has focus in the top frame. Self-contained.
 * Used by label-less trusted typing, where the caret was placed by a click.
 */
function readFocusedField(expected) {
  let el = document.activeElement
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
  if (!el) return { chars: 0, preview: '', isPassword: false, tag: '' }
  const tag = el.tagName.toLowerCase()
  const type = (el.type || '').toLowerCase()
  const isPassword = tag === 'input' && type === 'password'
  let value = ''
  if (tag === 'input' || tag === 'textarea') {
    value = String(el.value ?? '')
  } else if (el.isContentEditable === true) {
    const raw = String(el.innerText ?? el.textContent ?? '')
    const cleaned = raw.replace(/[\u200B\u200C\u200D\uFEFF]/gu, '').replace(/\r\n?/gu, '\n')
    const ph = el.querySelector?.('[data-slate-placeholder="true"]')
    const phText = ph ? String(ph.innerText ?? ph.textContent ?? '').replace(/[\u200B\u200C\u200D\uFEFF]/gu, '').trim() : ''
    value = (/^\n+$/u.test(cleaned) || (phText.length > 0 && cleaned.trim() === phText)) ? '' : cleaned
  }
  return {
    chars: value.length,
    preview: isPassword ? `[password ${value.length} chars]` : value.slice(0, 120),
    isPassword,
    tag: `${tag}${type ? `:${type}` : ''}`,
    ...(expected === undefined ? {} : { matchesExpected: isPassword ? value.length === expected.chars : value === expected.value }),
  }
}

/**
 * Page-level content probe for label-less trusted typing. `start` installs a
 * short-lived MutationObserver and snapshots the frame's rendered text and its
 * focused element; `end` disconnects the observer and returns the same shape
 * plus the accumulated mutation count. Self-contained page function.
 *
 * A visible input/textarea/contenteditable can verify its own value. Aggregate
 * text length and mutations are only hints: they cannot establish that input
 * landed in a canvas document. Known canvas editors skip this probe entirely and
 * use the full fresh view instead.
 * @param {'start'|'end'|'verify'} phase
 */
export function contentProbePage(phase, onlyIfMeasurable = false, expected) {
  const KEY = '__crazyagentContentProbe'
  const state = globalThis[KEY] ?? { mutations: 0, startedAt: 0, observer: undefined }
  globalThis[KEY] = state
  let lastValue = ''
  const readFocus = expectedValue => {
    let el = document.activeElement
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
    if (!el) return undefined
    let inCanvasProxyFrame = false
    try {
      const frameEl = typeof window !== 'undefined' ? window.frameElement : null
      if (frameEl) {
        const cls = String(frameEl.className ?? '')
        const fRect = typeof frameEl.getBoundingClientRect === 'function' ? frameEl.getBoundingClientRect() : null
        const fStyle = typeof getComputedStyle === 'function' ? getComputedStyle(frameEl) : null
        const fHidden = Boolean(fStyle) && (fStyle.display === 'none' || fStyle.visibility === 'hidden' || Number(fStyle.opacity) === 0)
        const fTiny = Boolean(fRect) && (fRect.width < 8 || fRect.height < 8)
        const fOffscreen = Boolean(fRect) && (fRect.right <= 0 || fRect.bottom <= 0)
        if (/\bdocs-texteventtarget-iframe\b/u.test(cls) || frameEl.getAttribute?.('aria-hidden') === 'true' || fHidden || fTiny || fOffscreen) {
          inCanvasProxyFrame = true
        }
      }
    } catch {
      // Cross-origin parent frame: rely on element box and style below.
    }
    const tag = el.tagName.toLowerCase()
    const type = (el.type || '').toLowerCase()
    const isField = tag === 'input' || tag === 'textarea'
    const editable = el.isContentEditable === true || el.getAttribute?.('contenteditable') === 'true'
    const readable = isField || editable
    const isPassword = isField && type === 'password'
    let value = ''
    if (isField) {
      value = String(el.value ?? '')
    } else if (editable) {
      const raw = String(el.innerText ?? el.textContent ?? '')
      const cleaned = raw.replace(/[\u200B\u200C\u200D\uFEFF]/gu, '').replace(/\r\n?/gu, '\n')
      const ph = el.querySelector?.('[data-slate-placeholder="true"]')
      const phText = ph ? String(ph.innerText ?? ph.textContent ?? '').replace(/[\u200B\u200C\u200D\uFEFF]/gu, '').trim() : ''
      value = (/^\n+$/u.test(cleaned) || (phText.length > 0 && cleaned.trim() === phText)) ? '' : cleaned
    }
    let rect
    try {
      rect = el.getBoundingClientRect()
    } catch {
      rect = undefined
    }
    let elHidden = false
    try {
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null
      if (style && (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0)) {
        elHidden = true
      }
    } catch {}
    const elFarOffscreen = Boolean(rect) && (rect.right < -500 || rect.bottom < -500)
    const elCls = String(el.className ?? '')
    const isCanvasProxyIframe = tag === 'iframe' && (
      /\bdocs-texteventtarget-iframe\b/u.test(elCls)
      || el.getAttribute?.('aria-hidden') === 'true'
      || elHidden
      || (Boolean(rect) && (rect.width < 8 || rect.height < 8 || rect.right <= 0 || rect.bottom <= 0))
    )
    // A contenteditable body inside a hidden/1px event-target iframe (such as
    // Docs' .docs-texteventtarget-iframe) is not a real DOM field and its text
    // is not a measurement of what landed; require a real visible box outside
    // any canvas proxy frame.
    const measurable = !inCanvasProxyFrame && !elHidden && !elFarOffscreen && readable && Boolean(rect) && rect.width >= 8 && rect.height >= 8
    lastValue = value
    let selectionStart = null
    let selectionEnd = null
    if (isField) {
      try {
        selectionStart = Number.isInteger(el.selectionStart) ? el.selectionStart : null
        selectionEnd = Number.isInteger(el.selectionEnd) ? el.selectionEnd : null
      } catch {}
    }
    const path = []
    for (let node = el, depth = 0; node && depth < 8; node = node.parentElement, depth += 1) {
      const nodeTag = node.tagName.toLowerCase()
      if (node.id) {
        path.unshift(`${nodeTag}#${node.id}`)
        break
      }
      const siblings = node.parentElement
        ? [...node.parentElement.children].filter(sibling => sibling.tagName === node.tagName)
        : [node]
      path.unshift(`${nodeTag}[${siblings.indexOf(node)}]`)
    }
    return {
      tag,
      type,
      identity: path.join('/'),
      isField,
      editable,
      readable,
      measurable,
      singleLine: isField && tag === 'input' && !['date', 'time', 'month', 'datetime-local', 'week', 'color', 'range'].includes(type),
      autocomplete: isField && tag === 'input' && (el.getAttribute?.('role') === 'combobox' || el.getAttribute?.('aria-autocomplete') != null || type === 'search' || el.hasAttribute?.('list')),
      selectionStart,
      selectionEnd,
      ...(expectedValue === undefined || !readable ? {} : { matchesExpected: isPassword ? value.length === expectedValue.chars : value === expectedValue.value }),
      ...(inCanvasProxyFrame ? { inCanvasProxyFrame: true } : {}),
      ...(isCanvasProxyIframe ? { isCanvasProxyIframe: true } : {}),
      hasFocus: typeof document.hasFocus === 'function' ? document.hasFocus() : false,
      chars: readable ? value.length : 0,
      // Passwords are masked exactly like readFocusedField did, so a preview
      // never leaks one; the length still distinguishes empty from filled.
      preview: !readable ? '' : isPassword ? `[password ${value.length} chars]` : value.slice(0, 120),
      isPassword,
    }
  }
  const snapshot = expectedValue => ({
    url: location.href,
    title: document.title,
    textLen: String(document.body?.innerText ?? '').length,
    focus: readFocus(expectedValue),
    mutations: Math.max(0, Math.round(Number(state.mutations) || 0)),
  })
  if (phase === 'start') {
    state.observer?.disconnect()
    state.observer = undefined
    state.mutations = 0
    state.startedAt = performance.now()
    const snap = snapshot()
    state.inputBefore = snap.focus?.singleLine === true ? {
      identity: snap.focus.identity,
      tag: snap.focus.tag,
      type: snap.focus.type,
      isPassword: snap.focus.isPassword,
      value: snap.focus.isPassword ? undefined : lastValue,
      chars: snap.focus.chars,
      selectionStart: snap.focus.selectionStart,
      selectionEnd: snap.focus.selectionEnd,
    } : undefined
    if (!onlyIfMeasurable || snap.focus?.measurable === true) {
      state.observer = new MutationObserver(records => { state.mutations += records.length })
      state.observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true })
    }
    return { ...snap, startedAt: state.startedAt, observing: Boolean(state.observer) }
  }
  const inputBefore = state.inputBefore
  let verification = expected
  if (phase === 'end' && typeof expected?.text === 'string' && inputBefore
    && Number.isInteger(inputBefore.selectionStart) && Number.isInteger(inputBefore.selectionEnd)) {
    const beforeValue = inputBefore.isPassword ? '' : inputBefore.value
    const expectedText = inputBefore.isPassword
      ? undefined
      : beforeValue.slice(0, inputBefore.selectionStart) + expected.text + beforeValue.slice(inputBefore.selectionEnd)
    verification = {
      value: expectedText,
      chars: inputBefore.chars - (inputBefore.selectionEnd - inputBefore.selectionStart) + expected.text.length,
    }
  }
  const snapshotAfter = snapshot(verification)
  if (verification !== undefined && inputBefore?.isPassword !== true && typeof verification.value === 'string') {
    snapshotAfter.recoveryValue = verification.value
    snapshotAfter.expectedChars = verification.chars
  }
  const elapsedMs = Math.max(0, Math.round(performance.now() - (Number(state.startedAt) || performance.now())))
  state.observer?.disconnect()
  state.observer = undefined
  state.mutations = 0
  state.inputBefore = undefined
  return { ...snapshotAfter, elapsedMs }
}

/**
 * Synthetic key fallback when the debugger cannot attach. Self-contained page
 * function; dispatches keydown/keyup on the focused element.
 * @param {string} key
 * @param {string} code
 * @param {number} keyCode
 * @param {number} modifiers CDP bitmask (alt=1, ctrl=2, meta=4, shift=8)
 */
function syntheticKeyPage(key, code, keyCode, modifiers) {
  const target = document.activeElement || document.body || document.documentElement
  const init = {
    key,
    code,
    keyCode,
    which: keyCode,
    bubbles: true,
    cancelable: true,
    composed: true,
    ctrlKey: (modifiers & 2) !== 0,
    altKey: (modifiers & 1) !== 0,
    metaKey: (modifiers & 4) !== 0,
    shiftKey: (modifiers & 8) !== 0,
  }
  target.dispatchEvent(new KeyboardEvent('keydown', init))
  target.dispatchEvent(new KeyboardEvent('keyup', init))
  return { dispatched: true, target: target.id || target.tagName || '' }
}

/**
 * Poll page conditions until they all hold or the budget expires. Self-contained
 * page function. `ms` is fulfilled by the caller's page-side delay, so it only
 * has to be reported, not waited for again.
 *
 * `idle` is a quiet window, not proof that a response finished: the DOM must
 * have been still for `idleMs` (default 1000ms, clamped to 300..3000 and to the
 * observation budget), no fetch/XHR started during this wait may still be in
 * flight, and the document must have finished loading. A stream that began
 * before this wait is only visible through its DOM mutations.
 * @param {{text: string|null, url: string|null, idle: boolean, idleMs?: number}} conditions
 * @param {number} timeoutMs
 */
export async function waitForConditionsPage(conditions, timeoutMs) {
  const started = performance.now()
  const deadline = started + Math.max(0, Number(timeoutMs) || 0)
  const idle = conditions.idle === true
  const requestedQuietMs = Math.floor(Number(conditions.idleMs))
  const wantedQuietMs = Number.isFinite(requestedQuietMs) && requestedQuietMs > 0
    ? Math.min(3_000, requestedQuietMs)
    : 1_000
  // A quiet window longer than the observation budget can never be proven, so
  // cap it (never below the historical 300ms floor) instead of never resolving.
  const quietMs = idle
    ? Math.max(300, Math.min(wantedQuietMs, Math.max(300, (Number(timeoutMs) || 0) - 200)))
    : 0
  let lastActivityAt = performance.now()
  let observer
  let resourceObserver
  const restores = []
  const activeXhr = new Set()
  let inflightFetch = 0
  const markActivity = () => { lastActivityAt = performance.now() }
  if (idle) {
    if (typeof MutationObserver === 'function') {
      try {
        observer = new MutationObserver(markActivity)
        observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true })
      } catch {
        observer = undefined
      }
    }
    // Network activity that starts while this wait runs keeps the page busy, so
    // a streaming fetch/XHR is not reported as settled between tokens. Both
    // wrappers are removed again before this function returns.
    const scope = typeof window !== 'undefined' ? window : globalThis
    const patch = (target, key, wrap) => {
      try {
        if (!target || typeof target[key] !== 'function') return
        const original = target[key]
        const hadOwn = Object.prototype.hasOwnProperty.call(target, key)
        target[key] = wrap(original)
        restores.push(() => {
          try {
            if (hadOwn) target[key] = original
            else delete target[key]
          } catch {}
        })
      } catch {}
    }
    patch(scope, 'fetch', original => function (...args) {
      inflightFetch += 1
      markActivity()
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        inflightFetch = Math.max(0, inflightFetch - 1)
        markActivity()
      }
      let result
      try {
        result = original.apply(this, args)
      } catch (error) {
        done()
        throw error
      }
      return Promise.resolve(result).then(value => { done(); return value }, error => { done(); throw error })
    })
    patch(scope.XMLHttpRequest?.prototype, 'send', original => function (...args) {
      activeXhr.add(this)
      markActivity()
      try {
        this.addEventListener?.('loadend', () => { activeXhr.delete(this); markActivity() }, { once: true })
      } catch {}
      return original.apply(this, args)
    })
    try {
      if (typeof PerformanceObserver === 'function') {
        resourceObserver = new PerformanceObserver(list => {
          for (const entry of list.getEntries?.() ?? []) {
            const at = Number(entry?.responseEnd) || Number(entry?.startTime) || 0
            if (at > lastActivityAt) lastActivityAt = at
          }
        })
        resourceObserver.observe({ type: 'resource', buffered: true })
      }
    } catch {
      resourceObserver = undefined
    }
  }
  const inflightRequests = () => {
    let count = inflightFetch
    for (const xhr of activeXhr) {
      if (!xhr || xhr.readyState === 4) activeXhr.delete(xhr)
      else count += 1
    }
    return count
  }
  const isIdle = () => {
    if (performance.now() - lastActivityAt < quietMs) return false
    if (inflightRequests() > 0) return false
    if (String(document.readyState ?? 'complete') !== 'complete') return false
    return true
  }
  const wantedText = typeof conditions.text === 'string' ? conditions.text.toLowerCase() : null
  const gone = conditions.gone === true
  const previous = conditions.goneState
  const goneState = gone
    ? previous?.timeOrigin === performance.timeOrigin
      ? { ...previous }
      : { timeOrigin: performance.timeOrigin, observed: false, startedAt: started }
    : undefined
  const textPresent = () => {
    if (String(document.body?.innerText ?? '').toLowerCase().includes(wantedText)) return true
    for (const element of document.querySelectorAll?.('[aria-label],[title],[placeholder],[alt]') ?? []) {
      if (!['aria-label', 'title', 'placeholder', 'alt'].some(name => String(element.getAttribute(name) ?? '').toLowerCase().includes(wantedText))) continue
      if (!element.getClientRects().length) continue
      let visible = true
      for (let node = element; node; node = node.parentElement) {
        const style = getComputedStyle(node)
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) === 0 || node.getAttribute('aria-hidden') === 'true') {
          visible = false
          break
        }
      }
      if (visible) return true
    }
    return false
  }
  const neverObserved = () => gone && !goneState.observed && performance.now() - goneState.startedAt >= 1_500
  const wantedUrl = typeof conditions.url === 'string' ? conditions.url : null
  const matchUrl = () => {
    if (wantedUrl === null) return true
    if (/[?&#=%]/u.test(wantedUrl)) return String(location.href ?? '').includes(wantedUrl)
    let originAndPath
    try {
      const parsed = new URL(String(location.href ?? ''))
      originAndPath = `${parsed.origin}${parsed.pathname}`
    } catch {
      originAndPath = String(location.href ?? '').split(/[?#]/u)[0]
    }
    return originAndPath.includes(wantedUrl)
  }
  const check = () => {
    if (wantedText !== null) {
      const present = textPresent()
      if (gone) {
        if (present) goneState.observed = true
        if (present || !goneState.observed) return false
      } else if (!present) return false
    }
    if (!matchUrl()) return false
    if (idle && !isIdle()) return false
    return true
  }
  let found = false
  try {
    found = check()
    while (!found && !neverObserved() && performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(0, deadline - performance.now()))))
      found = check()
    }
  } finally {
    try { observer?.disconnect() } catch {}
    try { resourceObserver?.disconnect() } catch {}
    for (const restore of restores) restore()
  }
  return {
    found,
    elapsedMs: Math.round(performance.now() - started),
    ...(gone ? { goneState, status: found ? 'gone' : neverObserved() ? 'not-observed' : 'pending' } : {}),
  }
}

/**
 * Read the current top-frame text selection. Self-contained page function.
 */
function readSelection() {
  const selection = window.getSelection()
  const raw = String(selection?.toString() ?? '')
  let rect = null
  try {
    if (selection && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0).getBoundingClientRect()
      rect = {
        x: Math.round(range.left),
        y: Math.round(range.top),
        w: Math.round(range.width),
        h: Math.round(range.height),
      }
    }
  } catch {
    rect = null
  }
  return {
    text: raw.slice(0, 4_000),
    chars: Math.min(raw.length, 4_000),
    totalChars: raw.length,
    collapsed: selection ? selection.isCollapsed !== false : true,
    rect,
  }
}

/**
 * Read the current top-frame text selection for the clipboard. Self-contained
 * page function: the plain `readSelection` used by the select tool caps text at
 * 4,000 chars for preview, but a copy should carry the whole selection up to the
 * clipboard limit.
 * @param {number} limit
 */
export function readSelectionForClipboard(limit) {
  const cap = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.min(Number(limit), 100_000) : 100_000
  const selection = window.getSelection()
  const raw = String(selection?.toString() ?? '')
  if (raw.length > 0) {
    return {
      text: raw.slice(0, cap),
      chars: Math.min(raw.length, cap),
      totalChars: raw.length,
      collapsed: selection ? selection.isCollapsed !== false : true,
    }
  }
  // Monaco-style editors (Google Apps Script) keep the selection in a hidden
  // textarea, so window.getSelection() is empty even right after Ctrl+A and
  // Ctrl+C (2026-12-02: copy failed with CLIPBOARD_EMPTY). Read the focused
  // field's own selection instead. Password fields are never read.
  const active = document.activeElement
  const tag = String(active?.tagName ?? '').toLowerCase()
  if (tag === 'textarea' || tag === 'input') {
    if (tag === 'input' && String(active.type ?? '').toLowerCase() === 'password') {
      return { text: '', chars: 0, totalChars: 0, collapsed: true }
    }
    const value = String(active.value ?? '')
    const start = Number.isFinite(active.selectionStart) ? active.selectionStart : 0
    const end = Number.isFinite(active.selectionEnd) ? active.selectionEnd : value.length
    const picked = end > start ? value.slice(start, end) : ''
    return {
      text: picked.slice(0, cap),
      chars: Math.min(picked.length, cap),
      totalChars: picked.length,
      collapsed: picked.length === 0,
      fromField: true,
    }
  }
  return { text: '', chars: 0, totalChars: 0, collapsed: true }
}

/**
 * Read one labelled element as clipboard text. Self-contained page function:
 * chrome.scripting serializes this source alone, so it must not reference
 * module constants or helpers.
 *
 * Inputs and textareas contribute their value; other elements contribute their
 * rendered innerText, then aria-label, then textContent. Closed shadow roots are
 * intentionally not reachable. Password fields are refused so secrets never
 * flow into the clipboard through a label.
 * @param {number} label
 */
function readLabelClipboardText(label) {
  const state = globalThis.__crazyagent
  const el = state?.byId?.get(label)
  if (!el) {
    const describe = globalThis.__crazyagentDescribeUnknownLabel
    return {
      ok: false,
      code: 'UNKNOWN_LABEL',
      message: typeof describe === 'function'
        ? describe(label)
        : `Label ${label} cannot be resolved: this frame context has no label state from the current labelling pass (it may have navigated, reloaded, or never been labelled). Take a fresh view and use one of its labels.`,
    }
  }
  if (!el.isConnected) return { ok: false, code: 'DETACHED', message: `Label ${label} no longer exists. Take a fresh screenshot.` }
  const tag = String(el.tagName ?? '').toLowerCase()
  const type = String(el.type ?? '').toLowerCase()
  if (tag === 'input' && type === 'password') {
    return { ok: false, code: 'PROTECTED_FIELD', message: `Label ${label} is a password field; its value cannot be copied.` }
  }
  const LIMIT = 100_000
  let text = ''
  let readFrom = 'innerText'
  if (tag === 'input' || tag === 'textarea') {
    text = String(el.value ?? '')
    readFrom = 'value'
  } else if (el.isContentEditable === true) {
    text = String(el.innerText ?? el.textContent ?? '')
  } else {
    const inner = String(el.innerText ?? '')
    if (inner.trim().length > 0) {
      text = inner
    } else {
      const aria = el.getAttribute?.('aria-label')
      if (typeof aria === 'string' && aria.trim().length > 0) {
        text = aria
        readFrom = 'aria-label'
      } else {
        text = String(el.textContent ?? '')
        readFrom = 'textContent'
      }
    }
  }
  text = text.trim()
  return {
    ok: true,
    text: text.slice(0, LIMIT),
    chars: Math.min(text.length, LIMIT),
    totalChars: text.length,
    tag,
    readFrom,
  }
}

/**
 * Self-contained page script for browser_clipboard copy with source:"image".
 * Resolves an <img>, <canvas>, clickable container holding an <img> (e.g. a
 * Google Images thumbnail link), CSS background-image, or standalone image tab.
 * Fails closed when zero or multiple unlabelled images are visible.
 * @param {number} label
 */
export function extractImageForClipboard(label) {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const visibleRect = el => {
    const rect = el.getBoundingClientRect()
    if (rect.width < 16 || rect.height < 16) return null
    if (rect.bottom < 1 || rect.right < 1 || rect.top > vh - 1 || rect.left > vw - 1) return null
    const style = getComputedStyle(el)
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return null
    return rect
  }
  const bgUrl = el => {
    const raw = String(getComputedStyle(el)?.backgroundImage ?? '')
    const match = /url\(\s*["']?([^"')]+)["']?\s*\)/iu.exec(raw)
    return match?.[1] ? match[1].trim() : ''
  }
  const describeImg = img => {
    const src = String(img.currentSrc || img.getAttribute?.('src') || img.src || '').trim()
    if (!src) return { ok: false, code: 'NO_IMAGE_SRC', message: 'The image element has no loaded source URL.' }
    return {
      ok: true,
      kind: 'url',
      src,
      alt: String(img.getAttribute?.('alt') ?? '').trim().slice(0, 120),
      naturalWidth: Number(img.naturalWidth) || 0,
      naturalHeight: Number(img.naturalHeight) || 0,
    }
  }
  const describeCanvas = canvas => {
    try {
      const src = canvas.toDataURL('image/png')
      return { ok: true, kind: 'dataUrl', src, alt: '', naturalWidth: Number(canvas.width) || 0, naturalHeight: Number(canvas.height) || 0 }
    } catch {
      return { ok: false, code: 'CANVAS_TAINTED', message: 'This canvas is cross-origin tainted and cannot be exported directly; use browser_screenshot scope:"region" with to_clipboard:true instead.' }
    }
  }

  if (label > 0) {
    const state = globalThis.__crazyagent
    const el = state?.byId?.get(label)
    if (!el) {
      const describe = globalThis.__crazyagentDescribeUnknownLabel
      return {
        ok: false,
        code: 'UNKNOWN_LABEL',
        message: typeof describe === 'function'
          ? describe(label)
          : `Label ${label} cannot be resolved: this frame context has no label state from the current labelling pass (it may have navigated, reloaded, or never been labelled). Take a fresh view and use one of its labels.`,
      }
    }
    if (!el.isConnected) return { ok: false, code: 'DETACHED', message: `Label ${label} no longer exists. Take a fresh screenshot.` }
    const tag = String(el.tagName ?? '').toLowerCase()
    if (tag === 'img') return describeImg(el)
    if (tag === 'canvas') return describeCanvas(el)
    const imgs = Array.from(el.querySelectorAll?.('img') ?? [])
      .map(img => ({ img, rect: visibleRect(img) }))
      .filter(entry => entry.rect !== null)
      .sort((a, b) => (b.rect.width * b.rect.height) - (a.rect.width * a.rect.height))
    if (imgs.length > 0) return describeImg(imgs[0].img)
    const canvas = el.querySelector?.('canvas')
    if (canvas) return describeCanvas(canvas)
    const bg = bgUrl(el)
    if (bg) return { ok: true, kind: 'url', src: bg, alt: '', naturalWidth: 0, naturalHeight: 0 }
    return { ok: false, code: 'NO_IMAGE_AT_LABEL', message: `Label ${label} does not contain a visible image. Pick an image label or thumbnail, or open the image in a tab.` }
  }

  const contentType = String(document.contentType ?? '').toLowerCase()
  if (contentType.startsWith('image/')) {
    const solo = document.querySelector('img')
    if (solo) return describeImg(solo)
    return { ok: true, kind: 'url', src: location.href, alt: '', naturalWidth: 0, naturalHeight: 0 }
  }
  const visibleImages = Array.from(document.querySelectorAll('img')).filter(img => {
    const rect = visibleRect(img)
    if (!rect || rect.width < 48 || rect.height < 48) return false
    if (img.complete === false) return false
    const natW = Number(img.naturalWidth) || 0
    const natH = Number(img.naturalHeight) || 0
    return natW >= 48 && natH >= 48
  })
  if (visibleImages.length === 0) {
    return { ok: false, code: 'IMAGE_NOT_FOUND', message: 'No visible image was found on the page. Open an image tab or pass label:<n> for the image you want to copy.' }
  }
  if (visibleImages.length > 1) {
    return { ok: false, code: 'AMBIGUOUS_IMAGE', message: `Multiple visible images (${visibleImages.length}) are on this page. Pass label:<n> to copy a specific image.` }
  }
  return describeImg(visibleImages[0])
}

/**
 * Synthetic drag fallback: one self-contained page script pointer/mouse
 * sequence from one point to another.
 * @param {number} fromX
 * @param {number} fromY
 * @param {number} toX
 * @param {number} toY
 */
async function syntheticDrag(fromX, fromY, toX, toY) {
  const start = document.elementFromPoint(fromX, fromY)
  if (!start) return { ok: false, reason: 'no-element' }
  const base = { bubbles: true, cancelable: true, composed: true, view: window, button: 0, detail: 1 }
  start.dispatchEvent(new PointerEvent('pointerdown', { ...base, clientX: fromX, clientY: fromY, buttons: 1, pointerType: 'mouse', isPrimary: true }))
  start.dispatchEvent(new MouseEvent('mousedown', { ...base, clientX: fromX, clientY: fromY, buttons: 1 }))
  const steps = 4
  for (let step = 1; step <= steps; step += 1) {
    const progress = step / steps
    const x = fromX + (toX - fromX) * progress
    const y = fromY + (toY - fromY) * progress
    const target = document.elementFromPoint(x, y) || start
    target.dispatchEvent(new PointerEvent('pointermove', { ...base, clientX: x, clientY: y, buttons: 1, pointerType: 'mouse', isPrimary: true }))
    target.dispatchEvent(new MouseEvent('mousemove', { ...base, clientX: x, clientY: y, buttons: 1 }))
  }
  start.dispatchEvent(new PointerEvent('pointerup', { ...base, clientX: toX, clientY: toY, buttons: 0, pointerType: 'mouse', isPrimary: true }))
  start.dispatchEvent(new MouseEvent('mouseup', { ...base, clientX: toX, clientY: toY, buttons: 0 }))
  return { ok: true }
}

/**
 * Focus a typing target for a non-editable labelled surface: the element itself
 * when it accepts text, otherwise a descendant or ancestor contenteditable,
 * textarea, input, or [role="textbox"]. Self-contained page function.
 * @param {number} label
 */
async function focusTypingTarget(label, mode) {
  const state = globalThis.__crazyagent
  const el = state?.byId?.get(label)
  if (!el) {
    const describe = globalThis.__crazyagentDescribeUnknownLabel
    return {
      ok: false,
      code: 'UNKNOWN_LABEL',
      message: typeof describe === 'function'
        ? describe(label)
        : `Label ${label} cannot be resolved: this frame context has no label state from the current labelling pass (it may have navigated, reloaded, or never been labelled). Take a fresh view and use one of its labels.`,
    }
  }
  if (!el.isConnected) return { ok: false, code: 'DETACHED', message: `Label ${label} no longer exists.` }
  if (el.tagName?.toLowerCase() === 'select') {
    return { ok: false, code: 'NOT_SELECT', message: `Label ${label} is a native <select>. Use browser_select_option instead; browser_type did not change it.` }
  }
  const TYPING_SELECTOR = 'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]), textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"]'
  const typingTarget = node => {
    if (!node || node.nodeType !== 1) return null
    if (node.matches?.(TYPING_SELECTOR)) return node
    if (node.isContentEditable === true) return node
    return null
  }
  let target = typingTarget(el)
  // A <label> names exactly one control. Resolve it before any nearby-field
  // search, which could otherwise land on a different input in the same form.
  const labelElement = !target ? el.closest?.('label') : null
  if (labelElement) {
    const control = labelElement.control
    if (control) {
      if (control.tagName?.toLowerCase() === 'select') {
        return { ok: false, code: 'NOT_SELECT', message: `Label ${label} names a native <select>. Use browser_select_option instead; browser_type did not change it.` }
      }
      target = typingTarget(control)
      if (!target) return { ok: false, code: 'NOT_EDITABLE', message: `Label ${label} belongs to a control that does not accept text.` }
    }
  }
  if (!target) target = el.querySelector?.(TYPING_SELECTOR) ?? null
  if (!target) {
    let ancestor = el.parentElement
    while (ancestor && !target) {
      target = typingTarget(ancestor) ?? ancestor.querySelector?.(TYPING_SELECTOR) ?? null
      ancestor = ancestor.parentElement
    }
  }
  if (!target) {
    return { ok: false, code: 'NOT_EDITABLE', message: `Label ${label} has no focusable editable target.` }
  }
  if (target.disabled === true || target.getAttribute?.('aria-disabled') === 'true') {
    return { ok: false, code: 'DISABLED', message: `Label ${label} resolves to a disabled editable target.` }
  }
  target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
  const tag = target.tagName.toLowerCase()
  const type = (target.type || '').toLowerCase()
  const isField = tag === 'input' || tag === 'textarea'
  const isPassword = tag === 'input' && type === 'password'
  const isContentEditable = !isField && target.isContentEditable === true
  const read = () => {
    if (isField) return String(target.value ?? '')
    const raw = String(target.innerText ?? target.textContent ?? '')
    const cleaned = raw.replace(/[\u200B\u200C\u200D\uFEFF]/gu, '').replace(/\r\n?/gu, '\n')
    const ph = target.querySelector?.('[data-slate-placeholder="true"]')
    const phText = ph ? String(ph.innerText ?? ph.textContent ?? '').replace(/[\u200B\u200C\u200D\uFEFF]/gu, '').trim() : ''
    return (/^\n+$/u.test(cleaned) || (phText.length > 0 && cleaned.trim() === phText)) ? '' : cleaned
  }
  let before = read()
  if (isContentEditable) {
    let point = null
    try {
      const rect = target.getBoundingClientRect()
      const vw = window.innerWidth
      const vh = window.innerHeight
      const left = Math.max(1, rect.left)
      const top = Math.max(1, rect.top)
      const right = Math.min(vw - 1, rect.right)
      const bottom = Math.min(vh - 1, rect.bottom)
      if (right - left >= 4 && bottom - top >= 4) {
        const w = right - left
        const h = bottom - top
        const root = target.getRootNode?.()
        const probeAt = (x, y) => {
          if (typeof root?.elementsFromPoint === 'function') return root.elementsFromPoint(x, y)
          if (typeof document.elementsFromPoint === 'function') return document.elementsFromPoint(x, y)
          const single = document.elementFromPoint?.(x, y)
          return single ? [single] : []
        }
        const candidates = [
          { x: Math.round(left + Math.min(24, w / 2)), y: Math.round(top + Math.min(20, h / 2)) },
          { x: Math.round(left + w / 2), y: Math.round(top + h / 2) },
          { x: Math.round(left + w * 0.25), y: Math.round(top + h * 0.5) },
        ]
        for (const candidate of candidates) {
          const stack = probeAt(candidate.x, candidate.y)
          const topEl = stack[0]
          if (!topEl) continue
          if (topEl !== target && !target.contains(topEl)) continue
          const innerControl = topEl !== target ? topEl.closest?.('a[href],button,[role="button"]') : null
          if (innerControl && target.contains(innerControl) && innerControl !== target) continue
          point = candidate
          break
        }
      }
    } catch {
      point = null
    }
    return {
      ok: true,
      tag,
      type,
      isPassword: false,
      contentEditable: true,
      hasContent: before.length > 0,
      point,
      replaceSelected: false,
      beforeChars: before.length,
      beforePreview: before.slice(0, 120),
      activeTag: tag,
      activeEditable: true,
    }
  }
  if (['date', 'time', 'month', 'datetime-local', 'week', 'color', 'range'].includes(type)) {
    return { ok: false, code: 'NOT_EDITABLE', message: `Label ${label} resolves to a native ${type} input. Target that input directly so its value can be normalized; nothing was typed.` }
  }
  if (typeof target.focus === 'function') target.focus({ preventScroll: true })
  await new Promise(resolve => setTimeout(resolve, 80))
  await Promise.race([
    typeof requestAnimationFrame === 'function'
      ? new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      : Promise.resolve(),
    new Promise(resolve => setTimeout(resolve, 60)),
  ])
  before = read()
  let replaceSelected = null
  if (mode === 'replace') {
    try {
      target.select?.()
      replaceSelected = target.selectionStart === 0 && target.selectionEnd === String(target.value ?? '').length
    } catch {
      replaceSelected = null
    }
  } else {
    try {
      const end = String(target.value ?? '').length
      target.setSelectionRange?.(end, end)
    } catch {}
  }
  const role = target.getAttribute?.('role') ?? ''
  const active = document.activeElement
  const activeEditable = Boolean(active && (typingTarget(active) || active.isContentEditable === true))
  return {
    ok: true,
    tag,
    type,
    isPassword,
    singleLine: isField && tag === 'input',
    autocomplete: isField && tag === 'input' && (role === 'combobox' || target.getAttribute?.('aria-autocomplete') != null || type === 'search' || target.hasAttribute?.('list')),
    focused: active === target,
    replaceSelected,
    beforeChars: before.length,
    beforePreview: isPassword ? `[password ${before.length} chars]` : before.slice(0, 120),
    ...(isPassword ? {} : { beforeValue: before }),
    activeTag: active ? active.tagName.toLowerCase() : '',
    activeEditable,
  }
}

/**
 * Scroll the document or the largest visible nested scroller.
 * This function is serialized into the page; it must not reference module state.
 * @param {'up'|'down'|'left'|'right'} direction
 * @param {number} pages
 * @param {number|null} amountPx
 */
export async function scrollPage(direction, pages, amountPx, atCssX = null, atCssY = null) {
  const vertical = direction === 'up' || direction === 'down'
  const sign = direction === 'down' || direction === 'right' ? 1 : -1
  const doc = document.scrollingElement || document.documentElement
  const vw = window.innerWidth
  const vh = window.innerHeight
  const requested = Number.isFinite(amountPx) && Number(amountPx) > 0
    ? Number(amountPx)
    : (Number.isFinite(pages) && Number(pages) > 0 ? Number(pages) : 0.85) * (vertical ? vh : vw)
  const px = Math.max(1, Math.round(requested))

  const parentOf = node => node?.parentElement ?? node?.getRootNode?.()?.host ?? null
  const deepHit = (x, y) => {
    let hit = document.elementFromPoint(x, y)
    for (let depth = 0; depth < 16 && hit?.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function'; depth += 1) {
      const nested = hit.shadowRoot.elementFromPoint(x, y)
      if (!nested || nested === hit) break
      hit = nested
    }
    return hit
  }
  const canScroll = (el) => {
    if (!el || el.nodeType !== 1) return false
    const hasRoom = vertical ? el.scrollHeight > el.clientHeight + 1 : el.scrollWidth > el.clientWidth + 1
    if (!hasRoom) return false
    const style = getComputedStyle(el)
    const overflow = vertical ? style.overflowY : style.overflowX
    if (el === doc) {
      if (overflow === 'hidden' || overflow === 'clip') return false
      if (overflow === 'visible' && document.body && document.body !== el) {
        const bodyStyle = getComputedStyle(document.body)
        const bodyOverflow = vertical ? bodyStyle.overflowY : bodyStyle.overflowX
        if (bodyOverflow === 'hidden' || bodyOverflow === 'clip') return false
      }
      return true
    }
    return overflow === 'auto' || overflow === 'scroll' || overflow === 'overlay'
  }
  const position = (el) => vertical ? el.scrollTop : el.scrollLeft
  const maximum = (el) => Math.max(0, vertical ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth)
  const atEdge = (el) => sign > 0 ? position(el) >= maximum(el) - 1 : position(el) <= 1
  const visibleArea = (el) => {
    const rect = el.getBoundingClientRect()
    const w = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0))
    const h = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0))
    return w * h
  }
  const describe = (el) => {
    if (el === doc) return 'document'
    const tag = el.tagName ? el.tagName.toLowerCase() : 'element'
    const id = el.id ? `#${String(el.id).replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 40)}` : ''
    let cls = ''
    if (!id && typeof el.className === 'string') {
      const first = el.className.trim().split(/\s+/u).find(token => /^[A-Za-z_-][A-Za-z0-9_-]*$/u.test(token))
      if (first) cls = `.${first.slice(0, 40)}`
    }
    const role = el.getAttribute ? el.getAttribute('role') : null
    return `${tag}${id || cls}${role ? `[role=${role}]` : ''}`
  }

  let target = null
  if (Number.isFinite(atCssX) && Number.isFinite(atCssY)) {
    let el = deepHit(atCssX, atCssY)
    while (el && el !== document.documentElement && el !== doc) {
      if (canScroll(el) && !atEdge(el)) {
        target = el
        break
      }
      el = parentOf(el)
    }
  }
  if (!target) {
    target = doc
    if (!canScroll(doc) || atEdge(doc)) {
      let best = null
      const seen = new Set()
      const points = [
        [vw / 2, vh / 2],
        [vw / 2, vh * 0.25],
        [vw / 2, vh * 0.75],
        [vw * 0.2, vh / 2],
        [vw * 0.8, vh / 2],
      ]
      for (const [x, y] of points) {
        let el = deepHit(x, y)
        while (el && el !== document.documentElement) {
          if (!seen.has(el)) {
            seen.add(el)
            if (canScroll(el) && !atEdge(el)) {
              const area = visibleArea(el)
              if (best === null || area > best.area) best = { el, area }
            }
          }
          el = parentOf(el)
        }
      }
      if (best !== null) target = best.el
    }
  }

  const before = position(target)
  const max = maximum(target)
  const next = Math.max(0, Math.min(max, before + sign * px))
  if (vertical) target.scrollTo({ top: next, left: target.scrollLeft, behavior: 'instant' })
  else target.scrollTo({ top: target.scrollTop, left: next, behavior: 'instant' })

  await Promise.race([
    new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    new Promise(resolve => setTimeout(resolve, 60)),
  ])
  await new Promise(resolve => setTimeout(resolve, 90))

  const after = position(target)
  const afterMax = maximum(target)
  return {
    moved: {
      dx: vertical ? 0 : after - before,
      dy: vertical ? after - before : 0,
    },
    container: describe(target),
    scroll: {
      x: vertical ? target.scrollLeft || 0 : after,
      y: vertical ? after : target.scrollTop || 0,
      maxX: Math.max(0, target.scrollWidth - target.clientWidth),
      maxY: Math.max(0, target.scrollHeight - target.clientHeight),
      container: describe(target),
      pageHeight: target.scrollHeight,
      pageWidth: target.scrollWidth,
      atTop: vertical ? after <= 1 : (target.scrollTop || 0) <= 1,
      atBottom: vertical ? after >= afterMax - 1 : (target.scrollTop || 0) >= afterMax - 1,
    },
  }
}

let captureGate = Promise.resolve()
let lastCaptureAt = 0
let captureCooldownUntil = 0
const CAPTURE_WATCHDOG_MS = 5_000
const CAPTURE_COOLDOWN_MS = 30_000

/** @param {number} windowId @param {number} quality */
async function captureChromeWithWatchdog(windowId, quality) {
  let timer
  let timedOut = false
  try {
    return await Promise.race([
      Promise.resolve().then(() => chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality })),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          reject(new BrowserError('CAPTURE_TIMEOUT', `Chrome did not return a screenshot within ${CAPTURE_WATCHDOG_MS}ms; captures are paused for ${CAPTURE_COOLDOWN_MS / 1000}s`))
        }, CAPTURE_WATCHDOG_MS)
      }),
    ])
  } catch (error) {
    if (timedOut) throw error
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/**
 * @param {number} windowId
 * @param {number} quality
 * @param {number} [tabId]
 * @returns {Promise<{dataUrl: string, captureMs: number}>}
 */
export async function captureVisibleTab(windowId, quality, tabId) {
  const run = async () => {
    if (tabId !== undefined) throwPendingDialog(tabId)
    const cooldown = captureCooldownUntil - Date.now()
    if (cooldown > 0) {
      throw new BrowserError('CAPTURE_COOLDOWN', `Screenshots are paused for ${Math.ceil(cooldown / 1000)}s after a Chrome capture timeout`)
    }
    const wait = Math.max(0, CAPTURE_INTERVAL_MS - (Date.now() - lastCaptureAt))
    if (wait > 0) await sleep(wait)
    lastCaptureAt = Date.now()
    const started = performance.now()
    let dataUrl
    try {
      dataUrl = await captureChromeWithWatchdog(windowId, quality)
    } catch (error) {
      if (error instanceof BrowserError && error.code === 'CAPTURE_TIMEOUT') {
        // Never focus the window here: that yanks the user's focus away from
        // whatever they switched to. Unfocused and minimized windows take the
        // page-level CDP path in captureViewportImage instead; this cooldown
        // only guards the focused-window capture API against piling up hung
        // calls until that fallback succeeds.
        captureCooldownUntil = Date.now() + CAPTURE_COOLDOWN_MS
        throw error
      }
      const message = error instanceof Error ? error.message : String(error)
      const quotaFailure = /quota|MAX_CAPTURE_VISIBLE_TAB/i.test(message)
      const transientFailure = /image readback failed|failed to capture tab/i.test(message)
      if (quotaFailure || transientFailure) {
        let retryError
        for (const delay of quotaFailure ? [650, 900] : [150, 400]) {
          await sleep(delay)
          lastCaptureAt = Date.now()
          try {
            dataUrl = await captureChromeWithWatchdog(windowId, quality)
            retryError = undefined
            break
          } catch (retryFailure) {
            if (retryFailure instanceof BrowserError && retryFailure.code === 'CAPTURE_TIMEOUT') {
              captureCooldownUntil = Date.now() + CAPTURE_COOLDOWN_MS
              throw retryFailure
            }
            retryError = retryFailure
          }
        }
        if (dataUrl === undefined) {
          throw new BrowserError('CAPTURE_QUOTA', `Chrome refused the screenshot after retries (${retryError instanceof Error ? retryError.message : String(retryError)})`)
        }
      } else {
        throw new BrowserError('CAPTURE_FAILED', `Chrome could not capture this tab: ${message}`)
      }
    }
    captureCooldownUntil = 0
    return { dataUrl, captureMs: Math.round(performance.now() - started) }
  }
  const next = captureGate.then(run, run)
  captureGate = next.catch(() => {})
  return tabId === undefined ? next : dialogManager.racePending(tabId, next)
}

/**
 * Choose a capture strategy for the current viewport from Chrome's window state.
 *
 * `captureVisibleTab` only returns frames for a window Chrome renders on screen;
 * a window behind another app, or minimized, can leave the call pending until
 * the watchdog fires and pauses captures. A page-level CDP capture renders the
 * tab from its own surface, so it does not need focus and never steals it.
 *
 * @param {{focused?: boolean, state?: string}|undefined} windowInfo
 * @returns {'visible-first'|'page-first'|'page-only'}
 */
export function viewportCapturePlan(windowInfo) {
  if (!windowInfo || typeof windowInfo !== 'object') return 'visible-first'
  if (windowInfo.state === 'minimized') return 'page-only'
  return windowInfo.focused === false ? 'page-first' : 'visible-first'
}

/** @param {number} windowId */
async function resolveViewportCapturePlan(windowId) {
  try {
    return viewportCapturePlan(await chrome.windows.get(windowId))
  } catch {
    return 'visible-first'
  }
}

function captureAttemptMessage(error) {
  if (error instanceof BrowserError) return `${error.code}: ${error.message}`
  return error instanceof Error ? error.message : String(error)
}

/** @param {unknown} error @param {unknown} pageError */
function combineCaptureFailure(error, pageError) {
  const visibleMessage = error instanceof BrowserError
    ? error.message
    : `Chrome could not capture this tab: ${captureAttemptMessage(error)}`
  const combined = new BrowserError(
    error instanceof BrowserError ? error.code : 'CAPTURE_FAILED',
    `${visibleMessage} (the page-level capture also failed: ${captureAttemptMessage(pageError)})`,
  )
  combined.visibleError = error
  combined.pageError = pageError
  return combined
}

/** Failures that must reach the caller unchanged instead of retrying another capture path. */
const IMMEDIATE_CAPTURE_CODES = new Set(['DIALOG_PENDING', 'DEBUGGER_RUN_ENDED', 'PAUSED', 'PROTECTED_PAGE', 'NO_TAB'])

/**
 * Capture the current viewport through CDP. The tab is rendered from its own
 * surface, so this works while the window is unfocused, occluded, or minimized.
 * The image keeps the same device-pixel scale as captureVisibleTab.
 * @param {chrome.tabs.Tab} tab
 * @param {number} quality
 */
async function captureViewportPageImage(tab, quality) {
  const started = performance.now()
  return withDebugger(tab.id, async () => {
    const captured = await pageScreenshotCommand(tab.id, {
      format: 'jpeg',
      quality,
      fromSurface: true,
      captureBeyondViewport: false,
    }, CAPTURE_WATCHDOG_MS)
    if (typeof captured?.data !== 'string' || captured.data.length === 0) {
      throw new BrowserError('CAPTURE_EMPTY', 'Chrome returned an empty page capture')
    }
    return { dataUrl: `data:image/jpeg;base64,${captured.data}`, captureMs: Math.round(performance.now() - started) }
  })
}

/**
 * Capture the viewport with the path that matches the window state, and fall
 * back to the other path once before reporting failure. The focused+visible
 * case keeps the existing fast API; everything else prefers the page capture.
 * @param {number} windowId
 * @param {chrome.tabs.Tab} tab
 * @param {number} quality
 */
async function captureViewportImage(windowId, tab, quality) {
  const plan = await resolveViewportCapturePlan(windowId)
  if (plan === 'page-only') {
    return captureViewportPageImage(tab, quality)
  }
  if (plan === 'page-first') {
    try {
      return await captureViewportPageImage(tab, quality)
    } catch (pageError) {
      if (pageError instanceof BrowserError && IMMEDIATE_CAPTURE_CODES.has(pageError.code)) throw pageError
      try {
        return await captureVisibleTab(windowId, quality, tab.id)
      } catch (visibleError) {
        throw combineCaptureFailure(visibleError, pageError)
      }
    }
  }
  try {
    return await captureVisibleTab(windowId, quality, tab.id)
  } catch (visibleError) {
    if (visibleError instanceof BrowserError && IMMEDIATE_CAPTURE_CODES.has(visibleError.code)) throw visibleError
    try {
      return await captureViewportPageImage(tab, quality)
    } catch (pageError) {
      if (pageError instanceof BrowserError && IMMEDIATE_CAPTURE_CODES.has(pageError.code)) throw pageError
      throw combineCaptureFailure(visibleError, pageError)
    }
  }
}

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function bytesToBase64(bytes) {
  const chunk = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function base64ByteLength(base64) {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding)
}

function hasDomCanvas() {
  return typeof document !== 'undefined' && typeof document.createElement === 'function'
}

function makeCanvas(width, height) {
  // HTMLCanvasElement.toDataURL('image/jpeg') is ~20-35x faster than OffscreenCanvas.convertToBlob in Chromium;
  // Node tests leave document undefined and mock OffscreenCanvas.
  if (hasDomCanvas()) {
    const element = document.createElement('canvas')
    element.width = width
    element.height = height
    return element
  }
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height)
  throw new BrowserError('CAPTURE_ENCODE', 'No 2D canvas surface is available for screenshot encoding')
}

async function encodeCanvasJpeg(canvas, quality) {
  const normalizedQuality = Number.isFinite(Number(quality))
    ? (Number(quality) > 1 ? Math.min(1, Number(quality) / 100) : Math.max(0, Number(quality)))
    : 0.72
  if (typeof canvas.toDataURL === 'function') {
    const url = canvas.toDataURL('image/jpeg', normalizedQuality)
    const prefix = 'data:image/jpeg;base64,'
    if (typeof url === 'string' && url.startsWith(prefix)) {
      const data = url.slice(prefix.length)
      return {
        data,
        mimeType: 'image/jpeg',
        width: canvas.width,
        height: canvas.height,
        bytes: base64ByteLength(data),
      }
    }
  }
  const blob = typeof canvas.convertToBlob === 'function'
    ? await canvas.convertToBlob({ type: 'image/jpeg', quality: normalizedQuality })
    : await new Promise((resolve, reject) => {
        canvas.toBlob(value => value ? resolve(value) : reject(new Error('canvas.toBlob returned null')), 'image/jpeg', normalizedQuality)
      })
  const buffer = await blob.arrayBuffer()
  return {
    data: bytesToBase64(new Uint8Array(buffer)),
    mimeType: 'image/jpeg',
    width: canvas.width,
    height: canvas.height,
    bytes: buffer.byteLength,
  }
}

/**
 * @param {string} dataUrl
 * @param {number} maxWidth
 * @param {number} quality
 * @param {{hitboxes?: {labels: Array<any>, viewportWidth: number}, viewportGrid?: boolean, regionLoupe?: Record<string, any>}} [options]
 */
async function compressDataUrl(dataUrl, maxWidth, quality, options = {}) {
  const { hitboxes, viewportGrid, regionLoupe } = options && typeof options === 'object' ? options : {}
  const started = performance.now()
  const comma = dataUrl.indexOf(',')
  if (comma < 0) throw new BrowserError('CAPTURE_FORMAT', 'The screenshot data URL is malformed')
  const sourceBase64 = dataUrl.slice(comma + 1)
  const sourceIsJpeg = dataUrl.startsWith('data:image/jpeg')

  let bitmap
  try {
    bitmap = await decodeDataUrlBitmap(dataUrl)
  } catch (error) {
    throw new BrowserError('CAPTURE_DECODE', `Could not decode the screenshot: ${error instanceof Error ? error.message : String(error)}`)
  }
  const sourceWidth = bitmap.width
  const sourceHeight = bitmap.height
  const target = scaleDimensions(sourceWidth, sourceHeight, maxWidth)

  const canDrawCanvas = typeof OffscreenCanvas === 'function' || hasDomCanvas()
  const wantsOverlay = Boolean(hitboxes || viewportGrid || regionLoupe)
  const unchanged = sourceIsJpeg && target.width === sourceWidth && target.height === sourceHeight
  if (unchanged && (!wantsOverlay || !canDrawCanvas)) {
    bitmap.close?.()
    return {
      data: sourceBase64,
      mimeType: 'image/jpeg',
      width: sourceWidth,
      height: sourceHeight,
      bytes: base64ByteLength(sourceBase64),
      encodeMs: Math.round(performance.now() - started),
      reencoded: false,
    }
  }

  try {
    const canvas = makeCanvas(target.width, target.height)
    const context = canvas.getContext('2d')
    if (!context) throw new BrowserError('CAPTURE_ENCODE', 'Could not get a 2D canvas context for screenshot compression')
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = 'low'
    context.drawImage(bitmap, 0, 0, target.width, target.height)

    const encode = async (targetCanvas = canvas, encodeQuality = quality) => ({
      ...(await encodeCanvasJpeg(targetCanvas, encodeQuality)),
      encodeMs: Math.round(performance.now() - started),
      reencoded: true,
    })
    if (!wantsOverlay || !canDrawCanvas) return await encode()
    const clean = unchanged
      ? { data: sourceBase64, mimeType: 'image/jpeg', width: sourceWidth, height: sourceHeight, bytes: base64ByteLength(sourceBase64) }
      : await encode()

    if (regionLoupe) {
      const plan = planRegionLoupe({
        sourceWidth,
        sourceHeight,
        ...regionLoupe,
        maxCanvasDim: Math.min(maxWidth, regionLoupe.maxCanvasDim ?? 920),
      })
      const loupeCanvas = makeCanvas(plan.canvasWidth, plan.canvasHeight)
      const loupeContext = loupeCanvas.getContext('2d')
      if (!loupeContext) throw new BrowserError('CAPTURE_ENCODE', 'Could not get a 2D canvas context for region coordinate loupe')
      drawRegionCoordinateLoupe(loupeContext, bitmap, plan)
      const encoded = await encode(loupeCanvas, 0.9)
      return {
        ...encoded,
        clean,
        coordGrid: {
          kind: 'region',
          space: plan.space,
          ...(plan.viewId !== undefined ? { viewId: plan.viewId } : {}),
          majorStep: plan.majorStep,
          minorStep: plan.minorStep,
          zoom: plan.zoom,
        },
      }
    }

    let coordGrid
    if (viewportGrid) {
      const gridPlan = planViewportGrid(target.width, target.height)
      drawViewportCoordinateGrid(context, gridPlan)
      coordGrid = {
        kind: 'viewport',
        space: 'image',
        majorStep: gridPlan.majorStep,
        minorStep: gridPlan.minorStep,
      }
    }
    if (hitboxes) {
      drawHitboxes(context, hitboxes.labels, target.width / hitboxes.viewportWidth)
    }
    return {
      ...await encode(),
      clean,
      ...(coordGrid ? { coordGrid } : {}),
    }
  } finally {
    bitmap.close?.()
  }
}

/**
 * Paint missed-click aim reticles onto a returned model screenshot after pixel
 * diffing concludes NO VISIBLE CHANGE, keeping clean `displayImage` untouched.
 * @param {number} tabId
 * @param {Record<string, any>} shot
 * @param {Array<{kind: 'click', cssX: number, cssY: number}>} missedMarkers
 * @param {number} quality
 */
async function annotateMissedClickImage(tabId, shot, missedMarkers, quality) {
  if ((typeof OffscreenCanvas !== 'function' && !hasDomCanvas())
    || !shot?.image?.data
    || !Number(shot?.viewport?.width)
    || !Array.isArray(missedMarkers)
    || missedMarkers.length === 0) {
    return
  }
  const originalClean = cleanImageFor(shot.image) ?? {
    data: shot.image.data,
    mimeType: shot.image.mimeType,
    width: shot.image.width,
    height: shot.image.height,
    bytes: shot.image.bytes,
  }
  let bitmap
  try {
    bitmap = await decodeImageBitmap(shot.image)
    const canvas = makeCanvas(shot.image.width, shot.image.height)
    const context = canvas.getContext('2d')
    if (!context) return
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    drawAimMarkers(context, missedMarkers, shot.image.width / shot.viewport.width, shot.image.width, shot.image.height)
    const annotated = await encodeCanvasJpeg(canvas, quality)
    rememberCleanImage(annotated, originalClean)
    shot.image = { ...shot.image, data: annotated.data, bytes: annotated.bytes, reencoded: true }
    shot.aimMarker = { kind: 'click', count: missedMarkers.length }
    const stored = lastViewByTab.get(tabId)
    if (stored?.image && Number(stored.viewId) === Number(shot.viewId)) {
      stored.image = { ...stored.image, data: annotated.data }
    }
  } finally {
    bitmap?.close?.()
  }
}

/**
 * Draw the numbered boxes onto the model's copy of a screenshot.
 * @param {CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D} context
 * @param {Array<{id: number, x: number, y: number, w: number, h: number}>} labels top-viewport CSS pixels
 * @param {number} scale image pixels per CSS pixel
 */
function drawHitboxes(context, labels, scale) {
  context.save()
  context.scale(scale, scale)
  context.lineWidth = 1
  context.strokeStyle = 'rgba(255,196,0,.7)'
  for (const label of labels) context.strokeRect(label.x + 0.5, label.y + 0.5, Math.max(0, label.w - 1), Math.max(0, label.h - 1))
  context.font = '700 10px ui-sans-serif, system-ui, sans-serif'
  context.textAlign = 'center'
  context.textBaseline = 'middle'
  for (const label of labels) {
    const text = String(label.id)
    const width = Math.max(14, context.measureText(text).width) + 8
    const left = Math.max(0, label.x - 7)
    const top = Math.max(0, label.y - 7)
    context.fillStyle = '#ffd400'
    context.fillRect(left, top, width, 17)
    context.strokeStyle = '#111'
    context.strokeRect(left + 0.5, top + 0.5, width - 1, 16)
    context.fillStyle = '#000'
    context.fillText(text, left + width / 2, top + 9)
  }
  context.restore()
}

/**
 * What people are shown for a capture: the same picture without the agent's
 * boxes. Keyed by the model image's bytes so it survives any copying of the
 * result, and kept out of the result itself so it can never reach the model.
 */
const cleanImages = new Map()

function rememberCleanImage(image, clean) {
  cleanImages.set(image.data, clean)
  while (cleanImages.size > 8) cleanImages.delete(cleanImages.keys().next().value)
}

/** @returns {{data: string, mimeType: string, width: number, height: number, bytes: number} | undefined} */
export function cleanImageFor(image) {
  return image?.data ? cleanImages.get(image.data) : undefined
}

/** Top-level `browser.result` field carrying the clean copy, when there is one. */
export function displayImageField(result) {
  const clean = cleanImageFor(result?.image)
  return clean ? { displayImage: clean } : {}
}

/** Labels in top-viewport coordinates; a child frame's are dropped if its offset is unknown. */
async function hitboxesForImage(tabId, labels) {
  if (!labels.some(label => label.frame !== undefined)) return labels
  const frames = await listRoleClickFrames(tabId).catch(() => [])
  const offsets = new Map(frames.map(frame => [frame.frameId, frame]))
  return labels.flatMap(label => {
    if (label.frame === undefined) return [label]
    const frame = offsets.get(label.frame)
    if (!Number.isFinite(frame?.viewportX)) return []
    return [{ ...label, x: label.x + frame.viewportX, y: label.y + frame.viewportY }]
  })
}

/**
 * @param {chrome.tabs.Tab} tab
 * @param {boolean} [force]
 */
function assertCapturable(tab, force = false) {
  if (tab?.id === undefined) throw new BrowserError('NO_TAB', 'There is no active tab')
  if (isProtectedUrl(tab.url) && !force) {
    throw new BrowserError('PROTECTED_PAGE', 'Chrome blocks screenshots and scripts on this page. Switch to a normal website tab.')
  }
}

async function pageScreenshotCommand(tabId, params, timeoutMs = 20_000) {
  let timer
  try {
    return await Promise.race([
      chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', params),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new BrowserError('CAPTURE_TIMEOUT', `Chrome did not return the page capture within ${timeoutMs}ms`)), timeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function resolveScreenshotRegion(tab, metrics, request) {
  if (request.scope !== 'region') return {}
  const multi = Array.isArray(request.regions)
  const rawRegions = multi ? request.regions : [request.region]
  let basis
  if (request.space === 'image') {
    const history = (imageBasesByTab.get(tab.id) ?? []).filter(item => item.url === (tab.url ?? ''))
    const points = rawRegions.flatMap(rect => [
      { x: rect.x, y: rect.y },
      { x: rect.x + rect.width, y: rect.y + rect.height },
    ])
    const resolved = resolveImageBasis({ space: 'image', viewId: request.viewId, points }, history)
    if (resolved.error) {
      const invalidation = resolved.error.code === 'NO_VIEW' ? imageInvalidationByTab.get(tab.id) : undefined
      throw new BrowserError(resolved.error.code, invalidation?.url === (tab.url ?? '')
        ? imageInvalidationMessage(invalidation)
        : resolved.error.message)
    }
    basis = resolved.basis
    const stored = lastViewByTab.get(tab.id)
    if (!stored?.image?.data || Number(stored.viewId) !== Number(basis.viewId)) {
      throw new BrowserError('NO_VIEW', 'Take a fresh viewport screenshot before measuring a region.')
    }
    const basisError = canvasBasisError(basis, metrics, metrics.scroll)
    if (basisError) throw new BrowserError(basisError.code, basisError.message)
    const mismatch = findCoordinateBasisMismatch(points, basis, history)
    if (request.viewId !== undefined) mismatch.ambiguous = []
    if (mismatch.stale.length > 0 || mismatch.ambiguous.length > 0) {
      const source = mismatch.stale[0]?.from ?? mismatch.ambiguous[0]?.alternatives[0]
      const detail = source ? ` The coordinates fit view #${source.viewId} (${source.imageWidth}x${source.imageHeight} image).` : ''
      throw new BrowserError(mismatch.stale.length > 0 ? 'STALE_VIEW' : 'AMBIGUOUS_VIEW', `The region coordinates fit a different screenshot scale.${detail} Take a fresh viewport screenshot, measure the region again, and pass its view_id.`)
    }
  }
  const scale = request.space === 'image' ? basis.viewport.width / basis.imageWidth : 1
  if (multi) {
    const regions = rawRegions.map((rect, index) => {
      try {
        return mapScreenshotRegion(rect, request.space, metrics.viewport, scale)
      } catch (error) {
        if (error instanceof Error) error.message = `regions[${index}]: ${error.message}`
        throw error
      }
    })
    return { regions, scale, ...(basis ? { basis: basisSummary(basis) } : {}) }
  }
  const region = mapScreenshotRegion(request.region, request.space, metrics.viewport, scale)
  return { region, scale, ...(basis ? { basis: basisSummary(basis) } : {}) }
}

function restorePageScroll(x, y) {
  window.scrollTo({ left: x, top: y, behavior: 'instant' })
  const root = document.scrollingElement || document.documentElement
  return { x: root.scrollLeft || 0, y: root.scrollTop || 0 }
}

async function capturePageImage(tab, metrics, request) {
  const started = performance.now()
  return withDebugger(tab.id, async () => {
    let cssSize = { width: metrics.viewport.width, height: metrics.viewport.height }
    let clip
    let captureBeyondViewport = false
    const docScrollX = metrics.scroll?.container === 'document' ? (metrics.scroll.x || 0) : 0
    const docScrollY = metrics.scroll?.container === 'document' ? (metrics.scroll.y || 0) : 0
    if (request.scope === 'full_page') {
      const layout = await chrome.debugger.sendCommand({ tabId: tab.id }, 'Page.getLayoutMetrics', {})
      const size = layout.cssContentSize ?? layout.contentSize
      cssSize = checkedFullPageSize(size?.width, size?.height)
      clip = { x: 0, y: 0, ...cssSize, scale: 1 }
      captureBeyondViewport = true
    } else {
      const area = { x: docScrollX, y: docScrollY, width: metrics.viewport.width, height: metrics.viewport.height }
      clip = { ...area, scale: 1 }
      cssSize = { width: area.width, height: area.height }
    }
    let metricsOverridden = false
    try {
      if (request.scope === 'full_page') {
        await chrome.debugger.sendCommand({ tabId: tab.id }, 'Emulation.setDeviceMetricsOverride', {
          width: cssSize.width,
          height: cssSize.height,
          deviceScaleFactor: Number(metrics.viewport.dpr) || 1,
          mobile: false,
        })
        metricsOverridden = true
        await pauseInTab(tab.id, 150)
      }
      const captured = await pageScreenshotCommand(tab.id, {
        format: 'png',
        fromSurface: true,
        captureBeyondViewport,
        clip,
      })
      if (typeof captured?.data !== 'string' || captured.data.length === 0) {
        throw new BrowserError('CAPTURE_EMPTY', 'Chrome returned an empty page capture')
      }
      return {
        dataUrl: `data:image/png;base64,${captured.data}`,
        cssSize,
        captureMs: Math.round(performance.now() - started),
      }
    } finally {
      if (metricsOverridden) {
        let cleanupError
        try {
          await chrome.debugger.sendCommand({ tabId: tab.id }, 'Emulation.clearDeviceMetricsOverride', {})
        } catch (error) {
          cleanupError = error
        }
        await pauseInTab(tab.id, 60)
        const restored = await runInTab(tab.id, restorePageScroll, [docScrollX, docScrollY], 2_000).catch(error => {
          cleanupError ??= error
          return undefined
        })
        if (cleanupError) {
          throw new BrowserError('CAPTURE_VIEWPORT_RESTORE', `Could not restore the viewport after full-page capture: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`)
        }
        if (!restored || Math.abs(restored.x - docScrollX) > 1 || Math.abs(restored.y - docScrollY) > 1) {
          throw new BrowserError('CAPTURE_SCROLL_RESTORE', `Could not restore scroll position ${docScrollX},${docScrollY} after full-page capture`)
        }
      }
    }
  })
}

/**
 * Page function: the viewport geometry a region crop depends on, read in the
 * extension's isolated world. Self-contained; exported for unit tests.
 */
export function captureGeometryPage() {
  const visual = window.visualViewport
  return {
    width: window.innerWidth,
    height: window.innerHeight,
    dpr: window.devicePixelRatio || 1,
    visualScale: visual ? visual.scale : 1,
    visualOffsetX: visual ? visual.offsetLeft : 0,
    visualOffsetY: visual ? visual.offsetTop : 0,
    scrollX: window.scrollX,
    scrollY: window.scrollY,
  }
}

/** Measure the capture geometry or refuse the region; never crop from a guess. */
async function measureCaptureGeometry(tabId) {
  try {
    return await runInTab(tabId, captureGeometryPage, [], 1_000)
  } catch (error) {
    throw new BrowserError('CAPTURE_VIEWPORT_MISMATCH', `Could not re-measure the viewport around the region capture (${error instanceof Error ? error.message : String(error)}); no region was cropped. Take a fresh view and try again.`)
  }
}

function refuseCaptureGeometryDrift(drift) {
  if (!drift) return
  throw new BrowserError('CAPTURE_VIEWPORT_MISMATCH', `The viewport the region was measured in changed around the capture (${drift}); no region was cropped. Take a fresh view, measure the region again, and retry.`)
}

/**
 * Region capture: take the whole viewport from the surface with no clip and no
 * captureBeyondViewport (which resizes the page and left Google Docs canvas
 * regions blank), then crop the requested viewport-CSS-px rectangle out of the
 * decoded bitmap. `metrics` was measured before this debugger session, so the
 * geometry is measured again inside it immediately before and after the
 * capture: a resize (the debugger infobar), scale, pinch-zoom, or document
 * scroll change against `metrics`, or between the two readings, refuses the
 * region. The crop then refuses a bitmap that is not that viewport at its
 * device scale, so a misplaced rectangle is never returned.
 * @param {chrome.tabs.Tab} tab
 * @param {{viewport: {width: number, height: number, dpr?: number}, scroll?: {container?: string, x?: number, y?: number}}} metrics
 * @param {{x: number, y: number, width: number, height: number}} region viewport CSS pixels
 */
async function captureRegionImages(tab, metrics, regions) {
  const started = performance.now()
  const expected = {
    width: metrics.viewport.width,
    height: metrics.viewport.height,
    dpr: metrics.viewport.dpr,
    ...(metrics.scroll?.container === 'document' ? { scrollX: metrics.scroll.x ?? 0, scrollY: metrics.scroll.y ?? 0 } : {}),
  }
  const viewportData = await withDebugger(tab.id, async () => {
    const before = await measureCaptureGeometry(tab.id)
    refuseCaptureGeometryDrift(captureGeometryDrift(expected, before))
    const captured = await pageScreenshotCommand(tab.id, {
      format: 'png',
      fromSurface: true,
      captureBeyondViewport: false,
    })
    if (typeof captured?.data !== 'string' || captured.data.length === 0) {
      throw new BrowserError('CAPTURE_EMPTY', 'Chrome returned an empty page capture')
    }
    const after = await measureCaptureGeometry(tab.id)
    refuseCaptureGeometryDrift(captureGeometryDrift(before, after))
    return captured.data
  })
  let bitmap
  try {
    bitmap = await decodeDataUrlBitmap(`data:image/png;base64,${viewportData}`)
  } catch (error) {
    throw new BrowserError('CAPTURE_DECODE', `Could not decode the viewport capture: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    const items = []
    for (const region of regions) {
      let crop
      try {
        crop = planViewportCrop(bitmap, metrics.viewport, region)
      } catch (error) {
        throw new BrowserError(error?.code ?? 'CAPTURE_VIEWPORT_MISMATCH', error instanceof Error ? error.message : String(error))
      }
      const canvas = makeCanvas(crop.sw, crop.sh)
      const context = canvas.getContext('2d')
      if (!context) throw new BrowserError('CAPTURE_ENCODE', 'Could not get a 2D canvas context for the region crop')
      context.imageSmoothingEnabled = false
      context.drawImage(bitmap, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, crop.sw, crop.sh)
      items.push({
        dataUrl: await encodeCanvasPngDataUrl(canvas),
        cssSize: { width: region.width, height: region.height },
      })
    }
    return {
      items,
      captureMs: Math.round(performance.now() - started),
    }
  } finally {
    bitmap.close?.()
  }
}

async function captureRegionImage(tab, metrics, region) {
  const { items, captureMs } = await captureRegionImages(tab, metrics, [region])
  return { ...items[0], captureMs }
}

async function encodeCanvasPngDataUrl(canvas) {
  if (typeof canvas.toDataURL === 'function') {
    const url = canvas.toDataURL('image/png')
    if (typeof url === 'string' && url.startsWith('data:image/png;base64,')) return url
  }
  const blob = typeof canvas.convertToBlob === 'function'
    ? await canvas.convertToBlob({ type: 'image/png' })
    : await new Promise((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('canvas.toBlob returned null')), 'image/png'))
  return `data:image/png;base64,${bytesToBase64(new Uint8Array(await blob.arrayBuffer()))}`
}

async function clipboardImageFromCapture(dataUrl) {
  let bitmap
  try {
    bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob())
  } catch (error) {
    throw new BrowserError('CAPTURE_DECODE', `Could not decode the clipboard capture: ${error instanceof Error ? error.message : String(error)}`)
  }
  const sourceBase64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
  const sourceBytes = Math.max(0, Math.floor(sourceBase64.length * 3 / 4) - (sourceBase64.endsWith('==') ? 2 : sourceBase64.endsWith('=') ? 1 : 0))
  if (sourceBytes <= CLIPBOARD_IMAGE_MAX_BYTES) {
    const image = { data: sourceBase64, mimeType: 'image/png', width: bitmap.width, height: bitmap.height, bytes: sourceBytes }
    bitmap.close?.()
    return image
  }
  let width = bitmap.width
  let height = bitmap.height
  let estimate = sourceBytes
  try {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const ratio = attempt === 0 ? Math.max(0.2, Math.sqrt(CLIPBOARD_IMAGE_MAX_BYTES / estimate) * 0.85) : 0.7
      width = Math.max(1, Math.floor(width * ratio))
      height = Math.max(1, Math.floor(height * ratio))
      const canvas = typeof OffscreenCanvas === 'function'
        ? new OffscreenCanvas(width, height)
        : (() => { const element = document.createElement('canvas'); element.width = width; element.height = height; return element })()
      const context = canvas.getContext('2d')
      if (!context) throw new BrowserError('CAPTURE_ENCODE', 'Could not resize the clipboard capture')
      context.drawImage(bitmap, 0, 0, width, height)
      const blob = typeof canvas.convertToBlob === 'function'
        ? await canvas.convertToBlob({ type: 'image/png' })
        : await new Promise((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('canvas.toBlob returned null')), 'image/png'))
      if (blob.size <= CLIPBOARD_IMAGE_MAX_BYTES) {
        return {
          data: bytesToBase64(new Uint8Array(await blob.arrayBuffer())),
          mimeType: 'image/png',
          width,
          height,
          bytes: blob.size,
        }
      }
      estimate = blob.size
    }
  } finally {
    bitmap.close?.()
  }
  throw new BrowserError('CLIPBOARD_IMAGE_TOO_LARGE', `The capture could not be reduced to the ${CLIPBOARD_IMAGE_MAX_BYTES}-byte clipboard limit; capture a smaller region.`)
}

const CLIPBOARD_IMAGE_FETCH_MAX_BYTES = 25_000_000
const CLIPBOARD_IMAGE_MAX_DIM = 2_048

async function clipboardImageFromBlob(blob, maxDim = CLIPBOARD_IMAGE_MAX_DIM) {
  if (!blob || blob.size === 0) throw new BrowserError('BAD_CLIPBOARD_IMAGE', 'The image data is empty')
  if (blob.size > CLIPBOARD_IMAGE_FETCH_MAX_BYTES) {
    throw new BrowserError('CLIPBOARD_IMAGE_TOO_LARGE', `The image exceeds the ${CLIPBOARD_IMAGE_FETCH_MAX_BYTES}-byte decode limit`)
  }
  let bitmap
  try {
    bitmap = await createImageBitmap(blob)
  } catch (error) {
    throw new BrowserError('BAD_CLIPBOARD_IMAGE', `Could not decode the image: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    const origW = Math.max(1, Math.floor(Number(bitmap.width) || 1))
    const origH = Math.max(1, Math.floor(Number(bitmap.height) || 1))
    if (blob.type === 'image/png' && origW <= maxDim && origH <= maxDim && blob.size <= CLIPBOARD_IMAGE_MAX_BYTES) {
      return {
        data: bytesToBase64(new Uint8Array(await blob.arrayBuffer())),
        mimeType: 'image/png',
        width: origW,
        height: origH,
        bytes: blob.size,
      }
    }
    const maxEdge = Math.max(origW, origH)
    const initialScale = maxEdge > maxDim ? maxDim / maxEdge : 1
    let width = Math.max(1, Math.floor(origW * initialScale))
    let height = Math.max(1, Math.floor(origH * initialScale))
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const canvas = typeof OffscreenCanvas === 'function'
        ? new OffscreenCanvas(width, height)
        : (() => { const element = document.createElement('canvas'); element.width = width; element.height = height; return element })()
      const context = canvas.getContext('2d')
      if (!context) throw new BrowserError('CAPTURE_ENCODE', 'Could not encode the clipboard image')
      context.drawImage(bitmap, 0, 0, width, height)
      const encoded = typeof canvas.convertToBlob === 'function'
        ? await canvas.convertToBlob({ type: 'image/png' })
        : await new Promise((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('canvas.toBlob returned null')), 'image/png'))
      if (encoded.size <= CLIPBOARD_IMAGE_MAX_BYTES) {
        return {
          data: bytesToBase64(new Uint8Array(await encoded.arrayBuffer())),
          mimeType: 'image/png',
          width,
          height,
          bytes: encoded.size,
        }
      }
      const ratio = attempt === 0 ? Math.max(0.25, Math.sqrt(CLIPBOARD_IMAGE_MAX_BYTES / encoded.size) * 0.85) : 0.7
      width = Math.max(1, Math.floor(width * ratio))
      height = Math.max(1, Math.floor(height * ratio))
    }
  } finally {
    bitmap.close?.()
  }
  throw new BrowserError('CLIPBOARD_IMAGE_TOO_LARGE', `The image still exceeded the ${CLIPBOARD_IMAGE_MAX_BYTES}-byte virtual clipboard limit after resizing`)
}

/**
 * @param {'fast'|'normal'|'high'} detail
 * @param {import('./protocol.js').Settings} settings
 * @param {boolean} [retried]
 * @param {number} [delayMs] page-side delay before labelling and capturing
 * @param {ReturnType<typeof parseScreenshotArgs>} [captureRequest]
 * @param {{afterCoordAction?: boolean}} [overlayOptions]
 */
/**
 * Capture a viewport image for a pixel comparison only. Nothing is stored as a
 * view, a coordinate basis, or a model-visible view id, because the caller asked
 * for no image and must never be left aiming at a capture it never saw.
 * @param {chrome.tabs.Tab} tab
 * @param {import('./protocol.js').Settings} settings
 */
async function capturePixelComparisonView(tab, settings) {
  const windowId = await getWindowId()
  const quality = Number(settings.quality) || 72
  const maxWidth = Number(settings.captureWidth) || 1280
  const captured = await agentCursor.whileHidden(tab.id, () => captureViewportImage(windowId, tab, quality))
  const { clean: _clean, coordGrid: _coordGrid, ...image } = await compressDataUrl(captured.dataUrl, maxWidth, quality, {})
  const metrics = await runInTab(tab.id, pageMetrics, [])
  return {
    image,
    viewport: metrics.viewport,
    tab: { id: tab.id, url: metrics.url || tab.url || '' },
    timeOrigin: metrics.timeOrigin,
  }
}

async function snapshot(detail, settings, retried = false, delayMs = 0, captureRequest, overlayOptions) {
  const request = captureRequest ?? { scope: 'viewport', space: 'image', toClipboard: false }
  const started = performance.now()
  const windowId = await getWindowId()
  const tab = await getActiveTab(windowId)
  assertCapturable(tab)
  const pending = dialogManager.pending(tab.id)
  if (pending) return pendingDialogResult('snapshot', tab, pending)
  if (delayMs > 0) await pauseInTab(tab.id, delayMs)
  const quality = detail === 'high' ? 80 : detail === 'fast' ? 50 : Number(settings.quality) || 72
  const maxWidth = detail === 'high' ? 2048 : detail === 'fast' ? 640 : Number(settings.captureWidth) || 1280
  const special = request.scope !== 'viewport' || request.toClipboard
  let labelled
  let metrics
  let labelMs
  let resolved = {}
  let captured
  if (special) {
    // Attach the turn's debugger lease to this tab before measuring, so any
    // attach-time viewport change happens before the region is resolved.
    if (request.scope === 'region') await prepareDebuggerRunTab(tab.id).catch(() => {})
    const labelStarted = performance.now()
    labelled = await labelAllFrames(tab.id, LABEL_LIMIT)
    metrics = labelled.metrics
    metrics.labels = labelled.labels
    labelMs = Math.round(performance.now() - labelStarted)
    resolved = resolveScreenshotRegion(tab, metrics, request)
    captured = await agentCursor.whileHidden(tab.id, () => request.scope === 'region'
      ? (Array.isArray(resolved.regions)
        ? captureRegionImages(tab, metrics, resolved.regions)
        : captureRegionImage(tab, metrics, resolved.region))
      : capturePageImage(tab, metrics, request))
    const tabAfter = await getActiveTab(windowId)
    if ((tabAfter.id !== tab.id || tabAfter.url !== tab.url) && !retried) {
      return snapshot(detail, settings, true, 0, request, overlayOptions)
    }
    if (tabAfter.id !== tab.id || tabAfter.url !== tab.url) {
      throw new BrowserError('STALE_TAB', 'The tab changed during capture; no clipboard content was stored.')
    }
  } else {
    // Capture the viewport BEFORE labelling so cursor-hide, capture interval
    // sleeps, and compositor readback never leave older detached popup labels
    // burned onto newer screenshot pixels.
    captured = await agentCursor.whileHidden(tab.id, () => captureViewportImage(windowId, tab, quality))
    const tabAfter = await getActiveTab(windowId)
    if ((tabAfter.id !== tab.id || (tab.url && tabAfter.url && tabAfter.url !== tab.url)) && !retried) {
      return snapshot(detail, settings, true, 0, request, overlayOptions)
    }
    const labelStarted = performance.now()
    labelled = await labelAllFrames(tab.id, LABEL_LIMIT)
    metrics = labelled.metrics
    metrics.labels = labelled.labels
    labelMs = Math.round(performance.now() - labelStarted)
  }

  if (request.scope === 'region' && Array.isArray(resolved.regions) && Array.isArray(captured?.items)) {
    const scroll = lastScrollFor(tab.id, metrics.url) ?? metrics.scroll
    const encodedRegions = []
    let encodeMs = 0
    for (let index = 0; index < resolved.regions.length; index += 1) {
      const rect = resolved.regions[index]
      const item = captured.items[index]
      const regionLoupe = {
        regionCss: rect,
        space: request.space,
        cssPerImagePx: resolved.scale ?? 1,
        viewId: resolved.basis?.viewId,
        maxCanvasDim: detail === 'high' ? 1024 : detail === 'fast' ? 600 : 920,
        targetMinLongEdge: detail === 'fast' ? 360 : 480,
      }
      const { clean: cleanImage, coordGrid, ...img } = await compressDataUrl(item.dataUrl, maxWidth, quality, { regionLoupe })
      if (cleanImage) rememberCleanImage(img, cleanImage)
      encodeMs += Number(img.encodeMs) || 0
      encodedRegions.push({
        index: index + 1,
        region: rect,
        image: { ...img, cssPerImagePixel: item.cssSize.width / img.width },
        ...(coordGrid ? { coordGrid } : {}),
      })
    }
    const first = encodedRegions[0]
    return {
      op: 'snapshot',
      view: 'full',
      timeOrigin: metrics.timeOrigin,
      labels: [],
      surfaces: [],
      tab: {
        id: tab.id,
        title: metrics.title || tab.title || '',
        url: metrics.url || tab.url || '',
        windowId,
        status: tab.status ?? 'unknown',
      },
      viewport: metrics.viewport,
      scroll,
      labelCount: 0,
      labelMs,
      image: first.image,
      regions: encodedRegions,
      capture: {
        scope: 'region',
        unlabelled: true,
        regionCount: encodedRegions.length,
        regions: resolved.regions,
        cssWidth: metrics.viewport.width,
        cssHeight: metrics.viewport.height,
        ...(first.coordGrid ? { coordGrid: first.coordGrid } : {}),
      },
      ...(resolved.basis ? { basis: resolved.basis } : {}),
      captureMs: captured.captureMs,
      encodeMs,
      totalMs: Math.round(performance.now() - started),
    }
  }

  const hitboxes = !special && metrics.labels.length > 0
    ? { labels: await hitboxesForImage(tab.id, metrics.labels), viewportWidth: metrics.viewport.width }
    : undefined
  const viewportGrid = !special && shouldDrawViewportGrid({
    labels: metrics.labels,
    surfaces: metrics.surfaces,
    viewport: metrics.viewport,
    afterCoordAction: overlayOptions?.afterCoordAction === true,
    isCanvasEditor: Boolean(canvasEditorForUrl(metrics.url || tab.url)),
  })
  const regionLoupe = request.scope === 'region' && !request.toClipboard && resolved.region
    ? {
        regionCss: resolved.region,
        space: request.space,
        cssPerImagePx: resolved.scale ?? 1,
        viewId: resolved.basis?.viewId,
        maxCanvasDim: detail === 'high' ? 1024 : detail === 'fast' ? 600 : 920,
        targetMinLongEdge: detail === 'fast' ? 360 : 480,
      }
    : undefined
  const { clean: cleanImage, coordGrid, ...image } = await compressDataUrl(captured.dataUrl, maxWidth, quality, {
    hitboxes,
    viewportGrid,
    regionLoupe,
  })
  if (cleanImage) rememberCleanImage(image, cleanImage)
  const scroll = lastScrollFor(tab.id, metrics.url) ?? metrics.scroll
  const isViewport = request.scope === 'viewport'
  const cssWidth = isViewport ? metrics.viewport.width : captured.cssSize.width
  const cssPerImagePixel = cssWidth / image.width
  let basis
  if (isViewport) {
    basis = {
      viewId: nextViewId++,
      url: metrics.url,
      timeOrigin: metrics.timeOrigin,
      imageWidth: image.width,
      imageHeight: image.height,
      viewport: metrics.viewport,
      scroll,
      fingerprint: metrics.fingerprint,
      at: Date.now(),
    }
    recordImageBasis(tab.id, basis)
    lastViewByTab.set(tab.id, {
      image: { data: image.data, mimeType: image.mimeType, width: image.width, height: image.height },
      viewId: basis.viewId,
      timeOrigin: metrics.timeOrigin,
      viewport: metrics.viewport,
      tab: { id: tab.id, title: metrics.title, url: metrics.url },
      labels: metrics.labels,
      scroll,
      fingerprint: metrics.fingerprint ?? {
        url: metrics.url,
        title: metrics.title,
        scrollX: Math.round(scroll?.x ?? 0),
        scrollY: Math.round(scroll?.y ?? 0),
        textLen: null,
        active: '',
        layout: [],
      },
      compactStreak: 0,
      at: Date.now(),
    })
    if (lastViewByTab.size > 20) {
      const oldest = lastViewByTab.keys().next().value
      if (oldest !== undefined) lastViewByTab.delete(oldest)
    }
  }
  let clipboard
  if (request.toClipboard) {
    const clipboardImage = await clipboardImageFromCapture(captured.dataUrl)
    await writeVirtualClipboard(makeImageClipboardEntry({
      image: clipboardImage,
      source: 'screenshot',
      tabId: tab.id,
      url: typeof tab.url === 'string' ? tab.url : '',
      at: Date.now(),
    }))
    clipboard = clipboardMeta('virtual', {
      kind: 'image',
      chars: 0,
      source: 'screenshot',
      ...clipboardImage,
    })
  }
  return {
    op: 'snapshot',
    view: 'full',
    timeOrigin: metrics.timeOrigin,
    ...(basis ? { viewId: basis.viewId } : {}),
    labels: isViewport ? metrics.labels : [],
    surfaces: isViewport ? metrics.surfaces : [],
    tab: {
      id: tab.id,
      title: metrics.title || tab.title || '',
      url: metrics.url || tab.url || '',
      windowId,
      status: tab.status ?? 'unknown',
    },
    viewport: metrics.viewport,
    scroll,
    labelCount: isViewport ? metrics.labels.length : 0,
    labelMs,
    image: { ...image, cssPerImagePixel },
    ...(coordGrid && isViewport ? { coordGrid } : {}),
    ...(special ? {
      capture: {
        scope: request.scope,
        unlabelled: true,
        cssWidth: captured.cssSize.width,
        cssHeight: captured.cssSize.height,
        ...(resolved.region ? { region: resolved.region } : {}),
        ...(coordGrid && !isViewport ? { coordGrid } : {}),
      },
    } : {}),
    ...(resolved.basis ? { basis: resolved.basis } : {}),
    ...(clipboard ? { clipboard } : {}),
    captureMs: captured.captureMs,
    encodeMs: image.encodeMs,
    totalMs: Math.round(performance.now() - started),
  }
}

/**
 * Reuse the last scroll container only immediately after a scroll; a later
 * snapshot should not report a stale nested scroll position.
 * @param {number} tabId
 * @param {string} url
 */
function lastScrollFor(tabId, url) {
  const last = lastScrollByTab.get(tabId)
  if (!last) return undefined
  if (Date.now() - last.at > 2_000) {
    lastScrollByTab.delete(tabId)
    return undefined
  }
  if (last.url !== url) return undefined
  return last.scroll
}

/**
 * Parse an optional view mode. Legacy click_at 'fresh' means full.
 * @param {Record<string, any>} args
 * @param {'auto'|'full'|'compact'|'none'} fallback
 * @returns {'auto'|'full'|'compact'|'none'}
 */
function parseViewArg(args, fallback) {
  const raw = args?.view
  if (raw === undefined || raw === null) return fallback
  if (raw === 'fresh') return 'full'
  if (raw === 'auto' || raw === 'full' || raw === 'compact' || raw === 'none') return raw
  return fallback
}

/**
 * Tab summary shared by compact and none views.
 * @param {chrome.tabs.Tab} tab
 * @param {Record<string, any>} metrics
 */
function tabSummary(tab, metrics) {
  return {
    id: tab.id,
    title: metrics?.title || tab.title || '',
    url: metrics?.url || tab.url || '',
    windowId: tab.windowId,
    status: tab.status ?? 'unknown',
  }
}

function pendingDialogResult(op, tab, pending) {
  return {
    op,
    attempted: null,
    ok: null,
    mutationPossible: null,
    view: 'none',
    screenshotSkipped: true,
    ...(tab ? { tab: tabSummary(tab) } : {}),
    dialog: pending,
    capture: { status: 'blocked', reason: 'DIALOG_PENDING' },
  }
}

/**
 * @param {chrome.tabs.Tab} tab
 * @param {Record<string, any>} metrics
 */
function scrollFor(tab, metrics) {
  return lastScrollFor(tab.id, metrics.url) ?? metrics.scroll
}


/**
 * Layout-drift outcome for an action whose view was skipped (view:"none" or
 * compact, where no fresh image is returned): the stored view's layout is
 * compared with the live one, and a shift names itself in the result so the
 * model cannot keep clicking coordinates from a view that no longer matches.
 * Cheap: both signatures were already collected for the fingerprint.
 * @param {Record<string, any> | undefined} stored
 * @param {Record<string, any>} metrics
 * @returns {{layoutChanged: boolean, layoutShift?: Record<string, any>, layoutNote?: string}}
 */
export function deriveLayoutShiftOutcome(stored, metrics) {
  const shift = compareLayoutFingerprints(stored?.fingerprint?.layout, metrics?.fingerprint?.layout)
  // A passive clock or status pill that only rewrites its own text in place
  // leaves every actionable control unchanged, so it is not stale coordinates;
  // an actionable control changing identity (e.g. Cancel -> Delete) still is.
  if (!shift.layoutChanged && !shift.geometryChanged && !shift.actionableChanged) return { layoutChanged: false }
  const px = Math.max(Math.abs(shift.maxDy), Math.abs(shift.maxDx))
  const detail = shift.layoutChanged
    ? `${shift.movedCount} control(s) moved up to ${px}px`
    : 'controls were added, removed, or renamed'
  return {
    layoutChanged: true,
    layoutShift: {
      maxDx: shift.maxDx,
      maxDy: shift.maxDy,
      movedCount: shift.movedCount,
      structural: shift.structural,
      geometryChanged: shift.geometryChanged,
      actionableChanged: shift.actionableChanged,
    },
    layoutNote: `layout changed since your last view (${detail}): screenshot coordinates from that view are stale — take a fresh view before the next coordinate action.`,
  }
}

/**
 * Cheap page fingerprint comparison used when no capture was taken.
 * @param {Record<string, any> | undefined} before
 * @param {Record<string, any> | undefined} after
 */
function fingerprintChanged(before, after) {
  if (!before || !after) return false
  return before.url !== after.url
    || before.title !== after.title
    || Math.abs((Number(before.scrollY) || 0) - (Number(after.scrollY) || 0)) > 2
    || before.textLen !== after.textLen
    || before.active !== after.active
    || compareLayoutFingerprints(before.layout, after.layout).layoutChanged
}

/**
 * Derive a compact outcome from the page fingerprint alone.
 * @param {Record<string, any> | undefined} stored
 * @param {Record<string, any>} metrics
 */
function deriveFingerprintOutcome(stored, metrics) {
  const changed = fingerprintChanged(stored?.fingerprint, metrics?.fingerprint)
  const canvasUnmeasured = !changed && metrics?.surfaces?.some(surface => surface.kind === 'canvas')
  return { changed: canvasUnmeasured ? null : changed, signals: changed ? ['fingerprint-changed'] : [] }
}

/**
 * Derive a compact outcome from the label delta (hover menus etc.).
 * @param {{addedCount: number, removedCount: number} | undefined} delta
 */
function deriveLabelDeltaOutcome(delta) {
  if (!delta) return { changed: false, signals: [] }
  const signals = []
  if (delta.addedCount > 0) signals.push('labels-added')
  if (delta.removedCount > 0) signals.push('labels-removed')
  return { changed: signals.length > 0, signals }
}

/**
 * Collapse per-frame content probes into one page-level snapshot. Rendered text
 * lengths add up across frames (an iframe's text is not part of its parent's
 * innerText), mutations add up, and the focused element is chosen from whichever
 * frame actually has an element in focus, preferring a readable editor over a
 * parent frame that only reports the iframe element itself. Pure.
 * @param {Array<{frameId: number, result: Record<string, any>}>} [frames]
 * @returns {{textLen: number, mutations: number, focus: Record<string, any> | undefined, frameCount: number}}
 */
/**
 * True when the focused element reported by contentProbePage is a real visible
 * DOM input/textarea/contenteditable rather than a canvas surface or hidden
 * event-target iframe (e.g. Google Docs' .docs-texteventtarget-iframe). Pure.
 * @param {Record<string, any> | undefined} focus
 */
export function isRealDomEditableFocus(focus) {
  if (!focus || typeof focus !== 'object') return false
  if (focus.inCanvasProxyFrame === true || focus.isCanvasProxyIframe === true) return false
  return focus.readable === true && focus.measurable === true
}

export function summarizeContentProbe(frames) {
  const list = (Array.isArray(frames) ? frames : []).filter(frame => frame && frame.result && typeof frame.result === 'object')
  let textLen = 0
  let mutations = 0
  const focuses = []
  for (const frame of list) {
    textLen += Math.max(0, Number(frame.result.textLen) || 0)
    mutations += Math.max(0, Number(frame.result.mutations) || 0)
    if (frame.result.focus && typeof frame.result.focus === 'object') {
      focuses.push({ frameId: Number(frame.frameId) || 0, ...frame.result.focus })
    }
  }
  const focused = focuses.filter(entry => entry.hasFocus === true)
  const topFocus = focuses.find(entry => entry.frameId === 0)
  // When the browser window is unfocused (e.g. side panel focused), if frame 0
  // explicitly points at a hidden canvas proxy iframe (.docs-texteventtarget-iframe),
  // do not let an unrelated background iframe claim focus over the canvas.
  if (focused.length === 0 && topFocus?.isCanvasProxyIframe === true) {
    return { textLen, mutations, focus: topFocus, frameCount: list.length }
  }
  const ranked = [...(focused.length > 0 ? focused : focuses)].sort((a, b) =>
    Number(b.measurable === true) - Number(a.measurable === true)
    || Number(b.readable === true) - Number(a.readable === true)
    || Number(a.inCanvasProxyFrame === true) - Number(b.inCanvasProxyFrame === true)
    || Number(a.frameId) - Number(b.frameId))
  const focus = ranked[0]
  return { textLen, mutations, focus, frameCount: list.length }
}

/**
 * Verify a normal focused field from its own value. Canvas and missing-probe
 * outcomes stay unknown: unrelated DOM mutations are not evidence that text
 * landed in the document. Pure.
 * @param {ReturnType<typeof summarizeContentProbe> | undefined} before
 * @param {ReturnType<typeof summarizeContentProbe> | undefined} after
 * @returns {{changed: boolean|null, charsAdded: number|null, measured: 'field'|'none', canvasEditor: boolean, focusEditable?: boolean, fieldChanged: boolean|null, pageChanged: boolean, targetKind: string}}
 */
export function deriveTypeVerdict(before, after) {
  const focus = after?.focus ?? before?.focus
  const targetKind = focus === undefined
    ? 'none'
    : `${focus.tag ?? 'unknown'}${focus.type ? `:${focus.type}` : ''}`
  const pageChanged = Boolean(before && after)
    && (Math.max(0, Number(after.textLen) || 0) !== Math.max(0, Number(before.textLen) || 0)
      || Math.max(0, Number(after.mutations) || 0) > 0)
  const sameIdentity = before?.focus?.identity !== undefined && after?.focus?.identity !== undefined
    ? String(before.focus.identity) === String(after.focus.identity)
    : String(before?.focus?.tag) === String(after?.focus?.tag)
      && String(before?.focus?.type ?? '') === String(after?.focus?.type ?? '')
  const sameField = Boolean(before?.focus && after?.focus)
    && before.focus.measurable === true
    && after.focus.measurable === true
    && sameIdentity
    && String(before.focus.tag) === String(after.focus.tag)
    && String(before.focus.type ?? '') === String(after.focus.type ?? '')
    && Number(before.focus.frameId ?? -1) === Number(after.focus.frameId ?? -1)
  const fieldChanged = sameField
    ? (Number(before.focus.chars) || 0) !== (Number(after.focus.chars) || 0)
      || String(before.focus.preview ?? '') !== String(after.focus.preview ?? '')
    : null
  if (sameField) {
    return {
      changed: fieldChanged === true ? true : pageChanged ? null : false,
      charsAdded: (Number(after.focus.chars) || 0) - (Number(before.focus.chars) || 0),
      measured: 'field',
      canvasEditor: false,
      fieldChanged,
      pageChanged,
      targetKind,
    }
  }
  const knownNonEditable = focus !== undefined && focus.readable === false
    && focus.inCanvasProxyFrame !== true
    && focus.isCanvasProxyIframe !== true
    && !['canvas', 'frame', 'iframe', 'object', 'embed', 'video'].includes(String(focus.tag ?? ''))
  return {
    changed: null,
    charsAdded: null,
    measured: 'none',
    canvasEditor: !knownNonEditable,
    ...(knownNonEditable ? { focusEditable: false } : {}),
    fieldChanged: null,
    pageChanged,
    targetKind,
  }
}

/**
 * Compare the current label ids with the ids stored by the previous view.
 * Ids are persistent per element, so ids are stable within a page.
 * @param {Array<Record<string, any>>} previousLabels
 * @param {Array<Record<string, any>>} currentLabels
 */
export function reconcileClickViewChange({
  changed,
  signals = [],
  pendingNavigation = false,
  navigated = false,
  beforeLabels,
  afterLabels,
  labelsDelta,
  layoutChanged = false,
}) {
  const baseSignals = Array.isArray(signals) ? [...signals] : []
  if (changed === true) return { changed: true, signals: baseSignals }
  const delta = labelsDelta ?? (Array.isArray(beforeLabels) && Array.isArray(afterLabels) ? labelDelta(beforeLabels, afterLabels) : undefined)
  const extra = []
  if (delta && Number(delta.addedCount) > 0) extra.push('labels-added')
  if (delta && Number(delta.removedCount) > 0) extra.push('labels-removed')
  if (layoutChanged === true) extra.push('layout-changed')
  if (extra.length === 0) return { changed: false, signals: baseSignals }
  const kept = pendingNavigation && !navigated
    ? baseSignals.filter(signal => signal !== 'navigation-possible')
    : baseSignals
  return {
    changed: true,
    signals: [...new Set([...kept, ...extra])],
  }
}

export function labelDelta(previousLabels, currentLabels) {
  const previous = new Map()
  for (const label of previousLabels ?? []) {
    if (label && Number.isFinite(label.id)) previous.set(label.id, label)
  }
  const current = new Set()
  const added = []
  let unchanged = 0
  for (const label of currentLabels) {
    if (!label || !Number.isFinite(label.id)) continue
    current.add(label.id)
    if (previous.has(label.id)) unchanged += 1
    else added.push(label)
  }
  const removed = []
  for (const [id, label] of previous) {
    if (!current.has(id)) removed.push(label)
  }
  const DELTA_CAP = 20
  let selected = added
  let prioritized = false
  let prioritizedCount = 0
  if (added.length > DELTA_CAP) {
    const popupRoles = new Set([
      'menu',
      'menuitem',
      'menuitemcheckbox',
      'menuitemradio',
      'listbox',
      'option',
      'dialog',
      'alertdialog',
    ])
    const hasExplicitOverlay = added.some(l => l?.popup === true || l?.dialog === true)
    const isPriority = l => (hasExplicitOverlay
      ? (l?.popup === true || l?.dialog === true)
      : popupRoles.has(String(l?.role ?? '').toLowerCase()))
    const hasOverflowPriority = added.slice(DELTA_CAP).some(isPriority)
    if (hasOverflowPriority) {
      const keepIndices = new Set()
      for (let i = 0; i < added.length && keepIndices.size < DELTA_CAP; i += 1) {
        if (isPriority(added[i])) {
          keepIndices.add(i)
          prioritizedCount += 1
        }
      }
      for (let i = 0; i < added.length && keepIndices.size < DELTA_CAP; i += 1) {
        if (!keepIndices.has(i)) keepIndices.add(i)
      }
      selected = []
      for (let i = 0; i < added.length; i += 1) {
        if (keepIndices.has(i)) selected.push(added[i])
      }
      prioritized = true
    } else {
      selected = added.slice(0, DELTA_CAP)
    }
  }
  const listed = selected.map(label => ({
    id: label.id,
    tag: label.tag,
    role: label.role,
    text: label.text,
    disabled: label.disabled === true,
    ...(label.popup === true ? { popup: true } : {}),
    ...(label.dialog === true ? { dialog: true } : {}),
    ...(label.frame === undefined ? {} : { frame: label.frame }),
  }))
  return {
    count: currentLabels.length,
    unchanged,
    addedCount: added.length,
    removedCount: removed.length,
    added: listed,
    ...(added.length > listed.length ? { truncated: true } : {}),
    ...(prioritized ? { prioritized: true, prioritizedCount } : {}),
  }
}

/**
 * AUTO POLICY: stay compact unless we have no usable image, the page changed
 * identity, or we have been compact for a while. storeCompactView invalidates
 * the old image after scroll, resize, layout movement, or structural control
 * changes, so a later image-space action cannot use stale coordinates.
 * @param {Record<string, any> | undefined} stored
 * @param {Record<string, any>} metrics
 */
function autoEscalate(stored, metrics) {
  if (!stored?.image?.data) return true
  if ((stored.tab?.url ?? '') !== (metrics?.url ?? '')) return true
  if ((stored.tab?.title ?? '') !== (metrics?.title ?? '')) return true
  if ((stored.compactStreak ?? 0) >= 5) return true
  return false
}

/**
 * Labels-only view pass: no capture, no re-encode.
 * @param {chrome.tabs.Tab} tab
 */
async function labelOnly(tab) {
  const started = performance.now()
  const labelled = await labelAllFrames(tab.id, LABEL_LIMIT)
  return { metrics: labelled.metrics, labels: labelled.labels, labelMs: Math.round(performance.now() - started) }
}

/**
 * Compact view payload (without the action outcome fields).
 * @param {chrome.tabs.Tab} tab
 * @param {Record<string, any>} metrics
 * @param {Array<Record<string, any>>} labels
 * @param {number} labelMs
 * @param {Record<string, any>} delta
 */
function compactPayload(tab, metrics, labels, labelMs, delta) {
  return {
    view: 'compact',
    screenshotSkipped: true,
    tab: tabSummary(tab, metrics),
    viewport: metrics.viewport,
    scroll: scrollFor(tab, metrics),
    labelCount: labels.length,
    labelMs,
    labelsDelta: delta,
  }
}

/**
 * Store compact metadata while retaining the previous image only when scroll,
 * viewport, and layout still match it. Any mismatch invalidates the image and
 * every retained coordinate basis.
 * @param {chrome.tabs.Tab} tab
 * @param {Record<string, any>} metrics
 * @param {Array<Record<string, any>>} labels
 */
function storeCompactView(tab, metrics, labels) {
  const stored = lastViewByTab.get(tab.id)
  if (!stored) {
    lastViewByTab.set(tab.id, {
      image: undefined,
      timeOrigin: metrics.timeOrigin,
      viewport: metrics.viewport,
      tab: { id: tab.id, title: metrics.title, url: metrics.url },
      labels,
      scroll: scrollFor(tab, metrics),
      fingerprint: metrics.fingerprint,
      compactStreak: 1,
      at: Date.now(),
    })
    return
  }
  const before = stored.scroll ?? {}
  const beforeViewport = stored.viewport ?? {}
  const layout = compareLayoutFingerprints(stored.fingerprint?.layout, metrics.fingerprint?.layout)
  const after = scrollFor(tab, metrics)
  stored.tab = { id: tab.id, title: metrics.title, url: metrics.url }
  stored.timeOrigin = metrics.timeOrigin
  stored.viewport = metrics.viewport
  stored.labels = labels
  stored.scroll = after
  stored.fingerprint = metrics.fingerprint
  stored.compactStreak = (stored.compactStreak ?? 0) + 1
  stored.at = Date.now()
  const scrolled = Math.abs((after?.y ?? 0) - (before?.y ?? 0)) > 40 || Math.abs((after?.x ?? 0) - (before?.x ?? 0)) > 40
  const resized = Math.abs((beforeViewport.width ?? 0) - (metrics.viewport?.width ?? 0)) > 1
    || Math.abs((beforeViewport.height ?? 0) - (metrics.viewport?.height ?? 0)) > 1
  const layoutDrifted = layout.layoutChanged || layout.geometryChanged || layout.actionableChanged
  if (canvasEditorForUrl(tab?.url) || scrolled || resized || layoutDrifted) {
    if (scrolled || resized || layoutDrifted) {
      recordImageInvalidation(tab, layoutDrifted ? 'layout' : scrolled ? 'scroll' : 'resize', layout)
    }
    delete stored.image
    imageBasesByTab.delete(tab.id)
  }
}

/**
 * Build an action's view payload without any per-action image for compact and
 * none modes. The caller merges the action outcome fields.
 * @param {chrome.tabs.Tab} tab
 * @param {import('./protocol.js').Settings} settings
 * @param {'auto'|'full'|'compact'|'none'} requested
 * @param {{changed?: boolean, signals?: string[], derive?: Function}} [options]
 * @returns {Promise<{payload: Record<string, any>, mode: 'full'|'compact'|'none'}>}
 */
async function buildActionView(tab, settings, requested, options = {}) {
  const pending = dialogManager.pending(tab.id)
  if (pending) return { mode: 'none', payload: pendingDialogResult('action', tab, pending) }
  // null is a real value: "the action ran but its effect could not be measured"
  // (canvas-editor typing). It must reach the payload unchanged so the provider
  // never renders it as NO VISIBLE CHANGE; only an explicit false is a verdict.
  const baseChanged = options.changed === undefined ? false : options.changed
  const baseSignals = Array.isArray(options.signals) ? options.signals : []
  if (requested === 'none') {
    const stored = lastViewByTab.get(tab.id)
    const metrics = await runInTab(tab.id, pageMetrics, [])
    const shift = deriveLayoutShiftOutcome(stored, metrics)
    const actionShift = options.layoutBaseline === undefined ? shift : deriveLayoutShiftOutcome(options.layoutBaseline, metrics)
    const isCanvasTab = Boolean(canvasEditorForUrl(tab?.url))
    const basisViewId = !isCanvasTab && stored?.image?.data ? stored.viewId : undefined
    if ((isCanvasTab || shift.layoutChanged) && stored) {
      if (shift.layoutChanged) recordImageInvalidation(tab, 'layout', shift.layoutShift)
      delete stored.image
      imageBasesByTab.delete(tab.id)
    } else if (isCanvasTab) {
      imageBasesByTab.delete(tab.id)
    }
    let changed = baseChanged
    let signals = baseSignals
    if (typeof options.derive === 'function') {
      const derived = options.derive({ stored, metrics, labels: undefined, delta: undefined }) ?? {}
      changed = derived.changed === true ? true : baseChanged === null || derived.changed === null ? null : false
      signals = Array.isArray(derived.signals) ? derived.signals : []
    } else if (changed === false && actionShift.layoutChanged) {
      // The page did not report a change, but controls moved during this action:
      // that is a state change the old signal missed, and saying otherwise would
      // be a lie. Movement that predates the action is reported only as a
      // stale-view warning below, not as this action's change.
      changed = true
      signals = [...signals, 'layout-changed']
    }
    return {
      mode: 'none',
      payload: {
        view: 'none',
        screenshotSkipped: true,
        tab: tabSummary(tab, metrics),
        viewport: metrics.viewport,
        scroll: scrollFor(tab, metrics),
        changed,
        signals,
        ...(basisViewId === undefined ? {} : { basisViewId }),
        ...shift,
      },
    }
  }
  if (requested === 'full') {
    const shot = await snapshot('normal', settings, false, 0, undefined, options.snapshotOptions)
    return { mode: 'full', payload: shot }
  }
  // compact or auto: one labels-only pass decides and feeds the delta
  const labelled = await labelOnly(tab)
  const stored = lastViewByTab.get(tab.id)
  if (requested === 'auto' && autoEscalate(stored, labelled.metrics)) {
    const shot = await snapshot('normal', settings, false, 0, undefined, options.snapshotOptions)
    return { mode: 'full', payload: shot }
  }
  const delta = labelDelta(stored?.labels ?? [], labelled.labels)
  const shift = deriveLayoutShiftOutcome(stored, labelled.metrics)
  const actionShift = options.layoutBaseline === undefined ? shift : deriveLayoutShiftOutcome(options.layoutBaseline, labelled.metrics)
  let changed = baseChanged
  let signals = baseSignals
  if (typeof options.derive === 'function') {
    const derived = options.derive({ stored, metrics: labelled.metrics, labels: labelled.labels, delta }) ?? {}
    changed = derived.changed === true ? true : baseChanged === null || derived.changed === null ? null : false
    signals = Array.isArray(derived.signals) ? derived.signals : []
  } else if (changed === false && actionShift.layoutChanged) {
    changed = true
    signals = [...signals, 'layout-changed']
  }
  const payload = compactPayload(tab, labelled.metrics, labelled.labels, labelled.labelMs, delta)
  payload.changed = changed
  payload.signals = signals
  payload.layoutChanged = shift.layoutChanged
  if (shift.layoutNote !== undefined) {
    payload.layoutShift = shift.layoutShift
    payload.layoutNote = shift.layoutNote
  }
  if (stored?.image?.data) payload.basisViewId = stored.viewId
  storeCompactView(tab, labelled.metrics, labelled.labels)
  return { mode: 'compact', payload }
}

/**
 * Bounded settle between the last batch action and the single final view.
 *
 * The batch captures exactly one view for every action it ran, so a view taken
 * the instant the last action returns photographs whatever the page is still
 * doing: a navigation the action started, or a CSS exit animation that has
 * removed its overlay but not finished fading it. Both mislead the follow-up
 * action. This waits for the navigation to finish loading and then for a short
 * DOM-quiet window, and it never waits past its ceilings. It only delays the
 * capture: every stale-view, layout-shift, and image-basis guard in
 * buildBatchView still runs unchanged on the settled page.
 * @param {chrome.tabs.Tab} tab
 * @param {number} windowId
 * @returns {Promise<{settled: boolean, waitedMs: number, reason?: string, navigationWaitedMs?: number}>}
 */
async function settleBeforeBatchView(tab, windowId) {
  // A pending dialog is reported by buildBatchView itself; settling around it
  // would only delay that report.
  if (dialogManager.pending(tab.id)) return { settled: false, waitedMs: 0, reason: 'dialog-pending' }
  const started = performance.now()
  const current = await chrome.tabs.get(tab.id).catch(() => undefined)
  const loading = value => value?.status === 'loading'
    || (typeof value?.pendingUrl === 'string' && value.pendingUrl.length > 0)
  let navigationWaitedMs
  if (current !== undefined && loading(current)) {
    const navigationStarted = performance.now()
    await waitForTabComplete(tab.id, windowId, BATCH_SETTLE_NAVIGATION_MS).catch(() => {})
    navigationWaitedMs = Math.round(performance.now() - navigationStarted)
  }
  const quiet = await runInTab(
    tab.id,
    settleQuietWindowPage,
    [BATCH_SETTLE_QUIET_MS, BATCH_SETTLE_MAX_MS],
    BATCH_SETTLE_MAX_MS + 1_000,
  ).catch(() => undefined)
  return {
    settled: quiet?.settled === true,
    ...(quiet === undefined ? { reason: 'settle-unavailable' } : {}),
    waitedMs: Math.round(performance.now() - started),
    ...(navigationWaitedMs === undefined ? {} : { navigationWaitedMs }),
  }
}

/**
 * Batch-level view: exactly one view for the whole batch, no per-action payload.
 * @param {chrome.tabs.Tab} tab
 * @param {import('./protocol.js').Settings} settings
 * @param {'auto'|'full'|'compact'|'none'} requested
 * @returns {Promise<{payload: Record<string, any>, mode: 'full'|'compact'|'none'}>}
 */
async function buildBatchView(tab, settings, requested) {
  const pending = dialogManager.pending(tab.id)
  if (pending) return { mode: 'none', payload: pendingDialogResult('batch', tab, pending) }
  if (requested === 'none') {
    const stored = lastViewByTab.get(tab.id)
    const metrics = await runInTab(tab.id, pageMetrics, [])
    const shift = deriveLayoutShiftOutcome(stored, metrics)
    const isCanvasTab = Boolean(canvasEditorForUrl(tab?.url))
    const basisViewId = !isCanvasTab && stored?.image?.data ? stored.viewId : undefined
    if ((isCanvasTab || shift.layoutChanged) && stored) {
      if (shift.layoutChanged) recordImageInvalidation(tab, 'layout', shift.layoutShift)
      delete stored.image
      imageBasesByTab.delete(tab.id)
    } else if (isCanvasTab) {
      imageBasesByTab.delete(tab.id)
    }
    return {
      mode: 'none',
      payload: {
        view: 'none',
        screenshotSkipped: true,
        tab: tabSummary(tab, metrics),
        viewport: metrics.viewport,
        scroll: scrollFor(tab, metrics),
        ...(basisViewId === undefined ? {} : { basisViewId }),
        ...shift,
      },
    }
  }
  if (requested === 'full') {
    const shot = await snapshot('normal', settings)
    return { mode: 'full', payload: shot }
  }
  const labelled = await labelOnly(tab)
  const stored = lastViewByTab.get(tab.id)
  if (requested === 'auto' && autoEscalate(stored, labelled.metrics)) {
    const shot = await snapshot('normal', settings)
    return { mode: 'full', payload: shot }
  }
  const delta = labelDelta(stored?.labels ?? [], labelled.labels)
  const shift = deriveLayoutShiftOutcome(stored, labelled.metrics)
  const payload = compactPayload(tab, labelled.metrics, labelled.labels, labelled.labelMs, delta)
  payload.layoutChanged = shift.layoutChanged
  if (shift.layoutNote !== undefined) {
    payload.layoutShift = shift.layoutShift
    payload.layoutNote = shift.layoutNote
  }
  if (stored?.image?.data) payload.basisViewId = stored.viewId
  storeCompactView(tab, labelled.metrics, labelled.labels)
  return { mode: 'compact', payload }
}

/**
 * @param {import('./protocol.js').Settings} settings
 */
async function scroll(settings, direction, pages, amountPx, atX, atY, viewArg) {
  if (!['up', 'down', 'left', 'right'].includes(direction)) {
    throw new BrowserError('BAD_DIRECTION', 'direction must be one of up, down, left, or right')
  }
  const viewMode = parseViewArg({ view: viewArg }, 'full')
  const windowId = await getWindowId()
  const tab = await getActiveTab(windowId)
  assertCapturable(tab)
  const metrics = await runInTab(tab.id, pageMetrics, [])
  const pixels = computeScrollPixels(direction, pages, amountPx, metrics.viewport)
  let atCssX = null
  let atCssY = null
  const lastView = lastViewByTab.get(tab.id)
  if (Number.isFinite(Number(atX)) && Number.isFinite(Number(atY)) && lastView?.image?.width) {
    const scale = lastView.viewport.width / lastView.image.width
    atCssX = Math.max(0, Math.min(metrics.viewport.width - 1, Math.round(Number(atX) * scale)))
    atCssY = Math.max(0, Math.min(metrics.viewport.height - 1, Math.round(Number(atY) * scale)))
  }
  const scrollInfo = await runInTab(tab.id, scrollPage, [
    direction,
    pages ?? 0.85,
    Number.isFinite(amountPx) ? Number(amountPx) : null,
    atCssX,
    atCssY,
  ])
  const beforeX = metrics.scroll.x
  const beforeY = metrics.scroll.y
  let wheelUsed = false
  if (Math.abs(scrollInfo.moved.dx) < 1 && Math.abs(scrollInfo.moved.dy) < 1) {
    // Canvas apps keep their own scroll state; a trusted wheel is what their
    // handlers expect. Synthetic wheel is the fallback if DevTools is attached.
    const centerX = atCssX ?? Math.round(metrics.viewport.width / 2)
    const centerY = atCssY ?? Math.round(metrics.viewport.height / 2)
    const deltaX = direction === 'left' ? -pixels : direction === 'right' ? pixels : 0
    const deltaY = direction === 'up' ? -pixels : direction === 'down' ? pixels : 0
    try {
      await withDebugger(tab.id, () => trustedWheel(tab.id, centerX, centerY, deltaX, deltaY))
      wheelUsed = true
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'DEBUGGER_BUSY') throw error
      try {
        await runInTab(tab.id, syntheticWheelAtPoint, [centerX, centerY, deltaX, deltaY], 2_000)
        wheelUsed = true
      } catch {
        wheelUsed = false
      }
    }
    if (wheelUsed) await pauseInTab(tab.id, 180)
  }
  let scroll
  let moved
  if (wheelUsed) {
    const metricsAfter = await runInTab(tab.id, pageMetrics, [])
    scroll = metricsAfter.scroll
    moved = { dx: Math.round(scroll.x - beforeX), dy: Math.round(scroll.y - beforeY) }
  } else {
    scroll = scrollInfo.scroll
    moved = scrollInfo.moved
  }
  lastScrollByTab.set(tab.id, { at: Date.now(), url: metrics.url, scroll })
  if (batchDepth > 0) {
    // Inner batch actions return outcome only; the batch builds one final view.
    return {
      op: 'scroll',
      changed: Math.abs(moved.dx) >= 1 || Math.abs(moved.dy) >= 1,
      signals: [],
      scroll,
      moved,
      wheel: wheelUsed,
      requestedPixels: pixels,
      container: scrollInfo.container,
    }
  }
  if (viewMode === 'compact' || viewMode === 'none') {
    const changed = Math.abs(moved.dx) >= 1 || Math.abs(moved.dy) >= 1
    if (changed) {
      const stored = lastViewByTab.get(tab.id)
      if (stored?.image) delete stored.image
      imageBasesByTab.delete(tab.id)
    }
    const { payload } = await buildActionView(tab, settings, viewMode, {
      changed,
      signals: [],
      derive: () => ({ changed, signals: [] }),
    })
    return {
      ...payload,
      op: 'scroll',
      scroll,
      moved,
      wheel: wheelUsed,
      requestedPixels: pixels,
      container: scrollInfo.container,
    }
  }
  const shot = await snapshot('normal', settings)
  return {
    ...shot,
    op: 'scroll',
    scroll,
    moved,
    wheel: wheelUsed,
    requestedPixels: pixels,
    container: scrollInfo.container,
  }
}

const SCROLL_FIND_MAX_TEXT_CHARS = 200
const SCROLL_FIND_MAX_NODES = 20_000
const SCROLL_FIND_TIMEOUT_MS = 12_000
/** Probe codes that mean "no match, container restored" rather than a failure. */
const SCROLL_TEXT_MISS_CODES = new Set(['FIND_NOT_FOUND', 'FIND_OCCURRENCE_NOT_FOUND'])

function scrollFindText(value) {
  const text = typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : ''
  if (text.length < 1 || text.length > SCROLL_FIND_MAX_TEXT_CHARS) {
    throw new BrowserError('BAD_SCROLL_TEXT', `scroll text must be a string of 1 to ${SCROLL_FIND_MAX_TEXT_CHARS} characters`)
  }
  return text
}

/**
 * Scroll to the first rendered match for `text` inside the largest visible
 * scrollable container (or the one under at_x/at_y), stepping through rows a
 * virtualized list has not mounted yet. A miss restores the original position
 * and reports it; it never claims the text is absent from the whole page.
 */
async function scrollToText(settings, rawText, atX, atY, viewArg) {
  const query = scrollFindText(rawText)
  const viewMode = parseViewArg({ view: viewArg }, 'full')
  const windowId = await getWindowId()
  const tab = await getActiveTab(windowId)
  assertCapturable(tab)
  const canvasApp = canvasEditorForUrl(tab.url)
  if (canvasApp) {
    throw new BrowserError('SCROLL_TEXT_CANVAS_UNSUPPORTED', `${canvasApp} draws its content on a canvas, so scrolling to rendered text cannot be verified there. Use its semantic tools or browser_screenshot, or scroll with a direction instead.`)
  }
  const metrics = await runInTab(tab.id, pageMetrics, [])
  let atCssX = null
  let atCssY = null
  const lastView = lastViewByTab.get(tab.id)
  if (Number.isFinite(Number(atX)) && Number.isFinite(Number(atY)) && lastView?.image?.width) {
    const scale = lastView.viewport.width / lastView.image.width
    atCssX = Math.max(0, Math.min(metrics.viewport.width - 1, Math.round(Number(atX) * scale)))
    atCssY = Math.max(0, Math.min(metrics.viewport.height - 1, Math.round(Number(atY) * scale)))
  }
  let scanned
  try {
    scanned = await runInFrame(tab.id, 0, findScrollScanProbe, [{
      query,
      occurrence: 'first',
      reveal: true,
      maxMatches: 1,
      maxNodes: SCROLL_FIND_MAX_NODES,
      ...(atCssX === null || atCssY === null ? {} : { at: { x: atCssX, y: atCssY } }),
    }], SCROLL_FIND_TIMEOUT_MS)
  } finally {
    const mustInvalidate = scanned === undefined || scanned?.ok === true || scanned?.restored !== true
    if (mustInvalidate) imageBasesByTab.delete(tab.id)
  }
  if (!scanned?.ok && !SCROLL_TEXT_MISS_CODES.has(scanned?.code)) {
    const position = scanned?.restored === true ? 'was restored to its original position' : 'was left in an unverified position'
    throw new BrowserError(scanned?.code ?? 'SCROLL_TEXT_FAILED', `${scanned?.message ?? 'Scrolling to text failed'} The container ${position}.`)
  }
  const afterTab = await getActiveTab(windowId)
  if (afterTab.id !== tab.id || afterTab.url !== tab.url) {
    throw new BrowserError('SCROLL_TEXT_STALE_TAB', 'The active tab changed while scanning for text; inspect the current tab before taking further action')
  }
  const after = await runInTab(tab.id, pageMetrics, [])
  const moved = { dx: Math.round(after.scroll.x - metrics.scroll.x), dy: Math.round(after.scroll.y - metrics.scroll.y) }
  lastScrollByTab.set(tab.id, { at: Date.now(), url: after.url, scroll: after.scroll })
  const found = scanned?.ok === true
  const selected = found ? scanned.matches?.[scanned.selectedIndex] : undefined
  const scrollFind = {
    query,
    found,
    container: scanned?.scrollContainer ?? after.scroll.container ?? 'document',
    steps: Math.max(0, Number(scanned?.scrollSteps) || 0),
    restored: scanned?.restored === true,
    ...(scanned?.hasCanvas === true ? { canvasInContainer: true } : {}),
    ...(found
      ? { inViewport: scanned.inViewport === true, snippet: String(selected?.snippet ?? '').slice(0, 200) }
      : { code: String(scanned?.code ?? 'FIND_NOT_FOUND') }),
  }
  if (viewMode === 'compact' || viewMode === 'none') {
    const changed = Math.abs(moved.dx) >= 1 || Math.abs(moved.dy) >= 1
    if (changed) {
      const stored = lastViewByTab.get(tab.id)
      if (stored?.image) delete stored.image
      imageBasesByTab.delete(tab.id)
    }
    const { payload } = await buildActionView(tab, settings, viewMode, {
      changed,
      signals: [],
      derive: () => ({ changed, signals: [] }),
    })
    return { ...payload, op: 'scroll', scroll: after.scroll, moved, scrollFind }
  }
  const shot = await snapshot('normal', settings)
  return { ...shot, op: 'scroll', scroll: after.scroll, moved, scrollFind }
}

/**
 * Resolve requested view mode on canvas-editor URLs.
 *
 * Default (`auto`), `none`, unlabelled canvas typing, surface coordinate ops,
 * and main-toolbar clicks always stay `'full'`. An explicit `view: "compact"`
 * is honored ONLY for DOM-verified labelled fields (`op === 'type'` with
 * `labelled && domVerified`) or active overlay/subframe targets (`op === 'click'`
 * with `target.popup === true` or `target.frameId !== 0`, without navigation).
 * `storeCompactView` and `invalidateCanvasImageBases` still drop any stored
 * canvas coordinate basis so later `click_at`/`drag` calls fail closed until a
 * fresh full view is taken.
 * @param {chrome.tabs.Tab | undefined} tab
 * @param {'auto'|'full'|'compact'|'none'} requested
 * @param {{op?: string, labelled?: boolean, domVerified?: boolean, target?: Record<string, any>, navigated?: boolean}} [context]
 * @returns {'auto'|'full'|'compact'|'none'}
 */
export function resolveCanvasActionView(tab, requested, context = {}) {
  if (!canvasEditorForUrl(tab?.url)) return requested
  if (requested !== 'compact' && requested !== 'none') return 'full'
  if (context.op === 'type' && context.labelled === true && context.domVerified === true) {
    return requested
  }
  if (context.op === 'click' && context.navigated !== true) {
    const target = context.target
    if (target?.popup === true || (Number(target?.frameId) || 0) !== 0) {
      // A popup/dropdown trigger (aria-haspopup or combobox) opens new menu
      // options whose labels are hidden by view:"none"; keep at least compact.
      if (requested === 'none' && target?.hasPopup === true) return 'compact'
      return requested
    }
  }
  return 'full'
}

/** @param {chrome.tabs.Tab | undefined} tab @param {'auto'|'full'|'compact'|'none'} requested */
function actionViewForTab(tab, requested) {
  return resolveCanvasActionView(tab, requested)
}

/** Invalidate future coordinates as soon as canvas input may change the page. */
function invalidateCanvasImageBases(tabId) {
  imageBasesByTab.delete(tabId)
}

const DIALOG_BATCH_EDIT_KEYS = new Set([
  'backspace',
  'delete',
  'enter',
  'tab',
  'home',
  'end',
  'arrowleft',
  'arrowright',
  'arrowup',
  'arrowdown',
])

function isSafeDialogBatchKey(rawArgs) {
  // A held or repeated key can outlive the dialog it was typed into, so the
  // dialog-anchored canvas batch keeps press-and-release keys only.
  if (rawArgs?.action !== undefined && rawArgs.action !== 'press') return false
  if (rawArgs?.hold_ms !== undefined || rawArgs?.repeat !== undefined) return false
  const rawKey = typeof rawArgs?.key === 'string' ? rawArgs.key.trim() : ''
  if (!rawKey) return false
  const explicitMods = Array.isArray(rawArgs?.modifiers)
    ? rawArgs.modifiers.map(m => String(m ?? '').trim().toLowerCase()).filter(Boolean)
    : []
  const parts = rawKey.split('+').map(part => part.trim()).filter(Boolean)
  const key = (parts.pop() ?? '').toLowerCase()
  const mods = [...new Set([...explicitMods, ...parts.map(m => m.toLowerCase())])].sort()
  if (mods.length === 0) return DIALOG_BATCH_EDIT_KEYS.has(key)
  if (mods.length === 1 && mods[0] === 'shift' && (key === 'tab' || key === 'home' || key === 'end' || key.startsWith('arrow'))) return true
  if (mods.length === 1 && (mods[0] === 'ctrl' || mods[0] === 'control' || mods[0] === 'meta' || mods[0] === 'cmd') && key === 'a') return true
  return false
}

/**
 * Reject dependent action sequences on canvas editors before their first side effect,
 * except when `stopOnError !== false` and the batch stays inside an open dialog/bubble
 * or dialog subframe: anchored by at least one labelled dialog control (`click`/`type`/
 * `select_option`, excluding menu cascades), optionally followed by safe dialog-field
 * editing keys (`ctrl+a`, `Backspace`, `Delete`, `Tab`, `Enter`, arrows) or `type`
 * into the just-focused dialog field, and `wait_for`.
 * @param {string} url
 * @param {Array<{op?: unknown, args?: Record<string, any>}>} actions
 * @param {(label: number) => Record<string, any> | undefined} [resolveTarget]
 * @param {{stopOnError?: boolean}} [options]
 */
export function canvasBatchError(url, actions, resolveTarget = undefined, options = {}) {
  const editor = canvasEditorForUrl(url)
  if (!editor || !Array.isArray(actions) || actions.length <= 1) return undefined
  if (actions.every(action => action?.op === 'wait_for')) return undefined
  if (options.stopOnError !== false && typeof resolveTarget === 'function') {
    let dialogAnchored = false
    let valid = true
    for (const action of actions) {
      const op = action?.op
      if (op === 'wait_for') continue
      const rawArgs = action?.args && typeof action.args === 'object' ? action.args : action
      if (op === 'click' || op === 'select_option' || (op === 'type' && rawArgs?.label !== undefined)) {
        const label = Number(rawArgs?.label)
        if (!Number.isSafeInteger(label) || label <= 0) { valid = false; break }
        const target = resolveTarget(label)
        if (!target) { valid = false; break }
        if (target.role === 'menuitem' || target.role === 'menuitemcheckbox' || target.role === 'menuitemradio') { valid = false; break }
        if (!(target.dialog === true || target.popup === true || (Number(target.frameId) || 0) !== 0)) { valid = false; break }
        dialogAnchored = true
        continue
      }
      if (op === 'type' && rawArgs?.label === undefined && dialogAnchored) {
        continue
      }
      if (op === 'press_key' && dialogAnchored && isSafeDialogBatchKey(rawArgs)) {
        continue
      }
      valid = false
      break
    }
    if (valid && dialogAnchored) return undefined
  }
  return {
    code: 'CANVAS_BATCH_UNSUPPORTED',
    message: `${editor} requires one browser action and a full fresh view at a time (except controls inside an open dialog/bubble). Do not batch document, menu, selection, or formatting actions; continue with the next single action instead.`,
  }
}

/** @param {string} url @param {number} pointCount */
export function canvasBurstError(url, pointCount) {
  const editor = canvasEditorForUrl(url)
  if (!editor || pointCount <= 1) return undefined
  return {
    code: 'CANVAS_BURST_UNSUPPORTED',
    message: `${editor} coordinate actions are limited to one point followed by a full fresh view. Use a labelled control when possible; otherwise click one point and re-read the page.`,
  }
}

/** @param {string} url */
export function canvasSelectionError(url) {
  if (canvasEditorForUrl(url) !== 'Google Docs') return undefined
  return {
    code: 'DOCS_CANVAS_SELECT_UNSUPPORTED',
    message: 'Google Docs drag selection is disabled because it can move text instead of selecting. Use browser_docs_replace, browser_docs_format, or an exact Find selection instead.',
  }
}


export function parseReadTextQuery(args) {
  if (args.query === undefined) {
    if (args.any !== undefined) throw new BrowserError('BAD_READ_TEXT', 'any requires query')
    return {}
  }
  const query = typeof args.query === 'string' ? args.query.replace(/\s+/gu, ' ').trim() : ''
  if (!query || query.length > 200) throw new BrowserError('BAD_READ_TEXT', 'query must contain 1 to 200 characters')
  if (args.any !== undefined && typeof args.any !== 'boolean') throw new BrowserError('BAD_READ_TEXT', 'any must be a boolean')
  return { query, any: args.any === true }
}

/**
 * Read rendered page text without a screenshot. Runs inside the tab, so it must
 * not reference module state.
 * @param {'page'|'viewport'} scope
 * @param {number} offset
 * @param {number} maxChars
 * @param {Array<{name: string, pattern: string}>} [canvasEditors] known canvas editors, passed in for serialization
 * @param {string|null} [query]
 * @param {boolean} [any]
 */
export function readPageText(scope, offset, maxChars, canvasEditors, query, any = false) {
  const start = Math.max(0, Math.floor(Number(offset) || 0))
  const limit = Math.max(500, Math.min(30_000, Math.floor(Number(maxChars) || 12_000)))
  const root = document.scrollingElement || document.documentElement
  const rootMaxY = Math.max(0, (root?.scrollHeight || 0) - (root?.clientHeight || 0))
  const rootMaxX = Math.max(0, (root?.scrollWidth || 0) - (root?.clientWidth || 0))
  const vw = window.innerWidth
  const vh = window.innerHeight
  const viewport = { width: vw, height: vh, dpr: window.devicePixelRatio || 1 }
  let scrollTarget = root
  if (rootMaxY <= 1 && rootMaxX <= 1 && vw > 0 && vh > 0) {
    const minArea = vw * vh * 0.2
    const minW = vw * 0.3
    const minH = vh * 0.3
    const seen = new Set()
    let best = null
    const consider = el => {
      for (let node = el; node && node !== document.documentElement && node !== root; node = node.parentElement) {
        if (seen.has(node)) break
        seen.add(node)
        if (node.nodeType !== undefined && node.nodeType !== 1) continue
        const ch = Number(node.clientHeight) || 0
        const cw = Number(node.clientWidth) || 0
        if (ch < 20 || cw < 20) continue
        const mY = Math.max(0, (Number(node.scrollHeight) || 0) - ch)
        const mX = Math.max(0, (Number(node.scrollWidth) || 0) - cw)
        if (mY <= 2 && mX <= 2) continue
        const style = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null
        if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue
        const canY = mY > 2 && (style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay')
        const canX = mX > 2 && (style.overflowX === 'auto' || style.overflowX === 'scroll' || style.overflowX === 'overlay')
        if (!canY && !canX) continue
        const rect = typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null
        if (!rect) continue
        const w = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0))
        const h = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0))
        if (w < minW || h < minH) continue
        const area = w * h
        if (area < minArea) continue
        if (!best || area > best.area || (area === best.area && mY > best.maxY)) {
          best = { el: node, area, maxY: mY }
        }
      }
    }
    const points = [
      [vw * 0.5, vh * 0.5],
      [vw * 0.5, vh * 0.25],
      [vw * 0.5, vh * 0.75],
      [vw * 0.25, vh * 0.5],
      [vw * 0.75, vh * 0.5],
      [vw * 0.5, vh * 0.65],
      [vw * 0.35, vh * 0.7],
      [vw * 0.65, vh * 0.35],
    ]
    for (const [px, py] of points) {
      if (typeof document.elementsFromPoint === 'function') {
        for (const hit of document.elementsFromPoint(px, py)) consider(hit)
      } else if (typeof document.elementFromPoint === 'function') {
        const hit = document.elementFromPoint(px, py)
        if (hit) consider(hit)
      }
    }
    if (best) scrollTarget = best.el
  }
  const describeScrollTarget = el => {
    if (!el || el === root) return 'document'
    const tag = el.tagName ? el.tagName.toLowerCase() : 'element'
    const id = el.id ? `#${String(el.id).replace(/[^A-Za-z0-9_-]/gu, '').slice(0, 40)}` : ''
    let cls = ''
    if (!id && typeof el.className === 'string') {
      const first = el.className.trim().split(/\s+/u).find(token => /^[A-Za-z_-][A-Za-z0-9_-]*$/u.test(token))
      if (first) cls = `.${first.slice(0, 40)}`
    }
    const role = el.getAttribute?.('role')
    return `${tag}${id || cls}${role ? `[role=${role}]` : ''}`
  }
  const scrollX = scrollTarget?.scrollLeft || 0
  const scrollY = scrollTarget?.scrollTop || 0
  const maxY = Math.max(0, (scrollTarget?.scrollHeight || 0) - (scrollTarget?.clientHeight || 0))
  const maxX = Math.max(0, (scrollTarget?.scrollWidth || 0) - (scrollTarget?.clientWidth || 0))
  const scroll = {
    x: scrollX,
    y: scrollY,
    maxX,
    maxY,
    container: describeScrollTarget(scrollTarget),
    pageHeight: scrollTarget?.scrollHeight || 0,
    pageWidth: scrollTarget?.scrollWidth || 0,
    atTop: scrollY <= 1,
    atBottom: scrollY >= maxY - 1,
  }

  const normalize = (value) => String(value || '')
    .replace(/\u00a0/gu, ' ')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()

  let full = ''
  const readWarnings = new Set()
  let deepText = false
  if (scope === 'viewport') {
    const blockTags = new Set([
      'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT', 'FIELDSET',
      'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
      'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE',
      'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
    ])
    const skipTags = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'IFRAME', 'OBJECT', 'VIDEO', 'AUDIO'])
    const styleCache = new WeakMap()
    const rectCache = new WeakMap()
    const visible = (element) => {
      if (styleCache.has(element)) return styleCache.get(element)
      const style = getComputedStyle(element)
      const rect = element.getBoundingClientRect()
      const ok = style.display !== 'none'
        && style.visibility !== 'hidden'
        && Number(style.opacity) !== 0
        && rect.bottom > 0
        && rect.top < window.innerHeight
        && rect.right > 0
        && rect.left < window.innerWidth
      styleCache.set(element, ok)
      rectCache.set(element, rect)
      return ok
    }
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT
        const parent = node.parentElement
        if (!parent || skipTags.has(parent.tagName) || !visible(parent)) return NodeFilter.FILTER_REJECT
        return NodeFilter.FILTER_ACCEPT
      },
    })
    const parts = []
    let lastParent = null
    while (walker.nextNode()) {
      const node = walker.currentNode
      const parent = node.parentElement
      if (parent !== lastParent && blockTags.has(parent?.tagName)) parts.push('\n')
      parts.push(node.nodeValue)
      lastParent = parent
    }
    full = parts.join(' ')
  } else {
    const pageRoot = document.body || document.documentElement
    const maxNodes = 20_000
    const maxChars = 1_000_000
    const walker = document.createTreeWalker(pageRoot, 1)
    let candidate = pageRoot
    let scanned = 0
    while (candidate && scanned < maxNodes) {
      scanned += 1
      if (candidate.shadowRoot || candidate.tagName === 'IFRAME' || String(candidate.id ?? '').startsWith('accessibility_dom')) {
        deepText = true
        break
      }
      candidate = walker.nextNode()
    }
    if (candidate && !deepText) {
      readWarnings.add('scan-limit')
      deepText = true
    }
    if (!deepText) {
      full = (document.body && document.body.innerText)
        || (document.documentElement && document.documentElement.innerText)
        || ''
    } else {
      const parts = []
      const seen = new WeakSet()
      const skippedTags = new Set(['HEAD', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'OBJECT', 'VIDEO', 'AUDIO'])
      let visited = 0
      let chars = 0
      const append = text => {
        const remaining = maxChars - chars
        if (text.length > remaining) readWarnings.add('text-limit')
        const part = text.slice(0, remaining)
        parts.push(part)
        chars += part.length
      }
      const walk = (node, depth = 0, textStyle = null) => {
        if (!node || seen.has(node)) return
        if (visited >= maxNodes || chars >= maxChars) {
          readWarnings.add(chars >= maxChars ? 'text-limit' : 'scan-limit')
          return
        }
        seen.add(node)
        visited += 1
        if (depth > 64) {
          readWarnings.add('scan-limit')
          return
        }
        if (node.nodeType === 3) {
          if (textStyle?.visibility === 'hidden' || textStyle?.visibility === 'collapse') return
          const text = String(node.nodeValue ?? '')
          append(/^(pre|pre-wrap|break-spaces)$/u.test(textStyle?.whiteSpace ?? '')
            ? text
            : textStyle?.whiteSpace === 'pre-line' ? text.replace(/[ \t\r\f]+/gu, ' ') : text.replace(/\s+/gu, ' '))
          return
        }
        if (node.nodeType !== 1 && node.nodeType !== 11) return
        if (node.nodeType === 11) {
          for (const child of node.childNodes) {
            walk(child, depth + 1, textStyle)
            if (visited >= maxNodes || chars >= maxChars) {
              readWarnings.add(chars >= maxChars ? 'text-limit' : 'scan-limit')
              break
            }
          }
          return
        }
        if (String(node.id ?? '').startsWith('accessibility_dom')) return
        if (skippedTags.has(node.tagName)) return
        const win = node.ownerDocument?.defaultView
        if (!win) {
          readWarnings.add('detached-document')
          return
        }
        const style = win.getComputedStyle(node)
        if (style.display === 'none' || Number(style.opacity) === 0 || style.contentVisibility === 'hidden') return
        const block = /^(block|flow-root|flex|grid|list-item|table(?!-cell))/u.test(style.display)
        if (block || node.tagName === 'BR') append('\n')
        if (node.tagName === 'IFRAME') {
          if (style.visibility === 'hidden' || style.visibility === 'collapse') return
          const rect = node.getBoundingClientRect()
          if (rect.width <= 0 || rect.height <= 0) return
          let frame
          try {
            frame = node.contentDocument
          } catch (error) {
            if (error?.name !== 'SecurityError') throw error
          }
          if (!frame?.body) {
            readWarnings.add('inaccessible-frame')
          } else {
            const canvasFrame = (Array.isArray(canvasEditors) ? canvasEditors : []).some(editor => {
              try { return new RegExp(editor.pattern, 'u').test(frame.URL) } catch { return false }
            })
            const area = Math.max(1, (frame.defaultView?.innerWidth ?? 0) * (frame.defaultView?.innerHeight ?? 0))
            const canvasSurface = [...frame.querySelectorAll('canvas')].some(canvas => {
              const box = canvas.getBoundingClientRect()
              return box.width >= 320 && box.height >= 200 && box.width * box.height >= area * 0.25
                && canvas.closest('[contenteditable="false"],[role="application"],[role="textbox"],[role="document"]')
            })
            if (canvasFrame || canvasSurface) {
              readWarnings.add('canvas-frame')
            } else {
              append('\n')
              walk(frame.documentElement, depth + 1)
              append('\n')
            }
          }
        } else if (node.shadowRoot) {
          walk(node.shadowRoot, depth + 1, style)
        } else {
          const assigned = node.tagName === 'SLOT' ? node.assignedNodes({ flatten: true }) : []
          for (const child of assigned.length ? assigned : node.childNodes) {
            walk(child, depth + 1, style)
            if (visited >= maxNodes || chars >= maxChars) {
              readWarnings.add(chars >= maxChars ? 'text-limit' : 'scan-limit')
              break
            }
          }
        }
        if (style.display === 'table-cell') append('\t')
        if (block) append('\n')
      }
      walk(document.documentElement)
      full = parts.join('')
    }
  }

  full = normalize(full)
  const sourceChars = full.length

  // Canvas editors paint their content into a canvas, so the DOM text is not a
  // copy of the screen: for Google Docs it is browser chrome plus duplicated
  // accessibility text, and it does not say which document tab is active. The
  // 2026-10-23 run used it as the document's content and to "verify" tab names,
  // which corrupted a multi-tab doc. Detection runs in the page so the honest
  // answer costs no extra round trip.
  const detectCanvasApp = () => {
    for (const editor of Array.isArray(canvasEditors) ? canvasEditors : []) {
      try {
        if (new RegExp(editor.pattern, 'u').test(location.href)) return editor.name
      } catch {
        // Ignore a malformed pattern; the generic heuristic still runs.
      }
    }
    // Generic heuristic: a canvas that dominates the viewport inside an
    // explicitly non-editable (contenteditable="false") or application-role
    // shell is an app painting its own editor, not a decorative image.
    const viewportArea = Math.max(1, window.innerWidth * window.innerHeight)
    for (const candidate of document.querySelectorAll('canvas')) {
      const box = candidate.getBoundingClientRect()
      if (box.width < 320 || box.height < 200) continue
      if (box.width * box.height < viewportArea * 0.25) continue
      const shell = candidate.closest('[contenteditable="false"],[role="application"],[role="textbox"],[role="document"]')
      if (!shell) continue
      return String(document.title || '').trim().slice(0, 60) || 'this app'
    }
    return undefined
  }
  const canvasApp = detectCanvasApp()
  if (canvasApp !== undefined) {
    return {
      // No misleading `text` and no pagination for a canvas app: the provider
      // renders the note instead, and offers the raw DOM text only as a hint.
      text: '',
      totalChars: 0,
      offset: start,
      maxChars: limit,
      truncated: false,
      nextOffset: null,
      textUnreliable: true,
      canvasApp,
      note: `This page renders its content to canvas (${canvasApp}), so DOM text is not a reliable copy of what is on screen: it can duplicate, omit, or lag the visible content. Use browser_screenshot (with its labels) to see the page and browser_click_at for targets with no label; for Google Docs the document tabs are page UI — use the tab sidebar labels to switch and confirm the active tab.`,
      domText: sourceChars >= 400 ? full.slice(0, 2_000) : undefined,
      viewport,
      scroll,
      title: document.title,
      url: location.href,
    }
  }
  let matchCount = 0
  if (typeof query === 'string') {
    const terms = query.toLowerCase().split(/\s+/u)
    const lines = full.split('\n')
    const included = new Set()
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].toLowerCase()
      const matches = any ? terms.some(term => line.includes(term)) : terms.every(term => line.includes(term))
      if (!matches) continue
      matchCount += 1
      for (let j = Math.max(0, i - 1); j <= Math.min(lines.length - 1, i + 1); j += 1) included.add(j)
    }
    full = [...included].map(i => lines[i]).join('\n')
  }
  const totalChars = full.length
  const text = full.slice(start, start + limit)
  const truncated = start + text.length < totalChars
  return {
    text,
    totalChars,
    offset: start,
    maxChars: limit,
    truncated,
    nextOffset: truncated ? start + text.length : null,
    ...(typeof query === 'string' ? { query, any, matchCount } : {}),
    ...(deepText ? { deepText: true } : {}),
    ...(readWarnings.size ? { readIncomplete: true, readWarnings: [...readWarnings] } : {}),
    viewport,
    scroll,
    title: document.title,
    url: location.href,
  }
}

/**
 * Read text from the active tab. This is intentionally much cheaper than a
 * screenshot; the model uses it for text-heavy pages.
 * @param {import('./protocol.js').Settings} settings
 * @param {'page'|'viewport'} scope
 * @param {number} offset
 * @param {number} maxChars
 */
async function readText(settings, scope, offset, maxChars, queryArgs = {}) {
  const started = performance.now()
  const windowId = await getWindowId()
  const tab = await getActiveTab(windowId)
  assertCapturable(tab)
  const result = await runInTab(tab.id, readPageText, [scope, offset, maxChars, CANVAS_EDITOR_PATTERNS, queryArgs.query ?? null, queryArgs.any === true])
  return {
    op: 'read_text',
    tab: {
      id: tab.id,
      title: result.title || tab.title || '',
      url: result.url || tab.url || '',
      windowId,
      status: tab.status ?? 'unknown',
    },
    scope,
    viewport: result.viewport,
    scroll: result.scroll,
    text: result.text,
    totalChars: result.totalChars,
    offset: result.offset,
    maxChars: result.maxChars,
    truncated: result.truncated,
    nextOffset: result.nextOffset,
    ...(typeof result.query === 'string' ? { query: result.query, any: result.any, matchCount: result.matchCount } : {}),
    ...(result.deepText === true ? { deepText: true } : {}),
    ...(result.readIncomplete === true ? { readIncomplete: true, readWarnings: result.readWarnings } : {}),
    ...(result.textUnreliable === true
      ? {
          textUnreliable: true,
          canvasApp: result.canvasApp,
          note: result.note,
          ...(typeof result.domText === 'string' ? { domText: result.domText } : {}),
        }
      : {}),
    totalMs: Math.round(performance.now() - started),
  }
}

export function shouldCaptureAutoView(metrics, labelCount) {
  const { width, height } = metrics?.viewport ?? {}
  if (!(width > 0 && height > 0) || labelCount > 8) return false
  return (metrics.surfaces ?? []).some(surface => {
    if (surface.kind !== 'canvas') return false
    const visibleWidth = Math.max(0, Math.min(width, surface.x + surface.w) - Math.max(0, surface.x))
    const visibleHeight = Math.max(0, Math.min(height, surface.y + surface.h) - Math.max(0, surface.y))
    return visibleWidth * visibleHeight >= width * height * 0.5
  })
}

async function autoView(settings) {
  const started = performance.now()
  const windowId = await getWindowId()
  const tab = await getActiveTab(windowId)
  assertCapturable(tab)
  const workspaceTabs = chrome.tabs.query({ windowId }).then(tabs => {
    let docsDocumentTabOpen = false
    let sheetsSpreadsheetTabOpen = false
    let slidesPresentationTabOpen = false
    for (const candidate of tabs) {
      const editor = canvasEditorForUrl(candidate.url)
      if (editor === 'Google Docs') docsDocumentTabOpen = true
      else if (editor === 'Google Sheets') sheetsSpreadsheetTabOpen = true
      else if (editor === 'Google Slides') slidesPresentationTabOpen = true
    }
    return { docsDocumentTabOpen, sheetsSpreadsheetTabOpen, slidesPresentationTabOpen }
  }).catch(() => ({ docsDocumentTabOpen: false, sheetsSpreadsheetTabOpen: false, slidesPresentationTabOpen: false }))
  const text = await runInTab(tab.id, readPageText, ['page', 0, 6_000, CANVAS_EDITOR_PATTERNS])
  if (text.textUnreliable === true) {
    const [shot, openTabs] = await Promise.all([snapshot('normal', settings), workspaceTabs])
    return { ...shot, ...openTabs }
  }
  const labelled = await labelAllFrames(tab.id, LABEL_LIMIT)
  await clearAllFrames(tab.id)
  const metrics = labelled.metrics
  const current = await getActiveTab(windowId)
  if (current.id !== tab.id || current.url !== tab.url) {
    throw new BrowserError('STALE_TAB', 'The active tab changed during auto view; retry the view before acting')
  }
  const openTabs = await workspaceTabs
  if (shouldCaptureAutoView(metrics, labelled.labels.length)) {
    const shot = await snapshot('normal', settings)
    return { ...shot, ...openTabs }
  }
  return {
    op: 'auto_view',
    ...openTabs,
    view: 'compact',
    screenshotSkipped: true,
    capture: { status: 'skipped', reason: 'DOM_FIRST_AUTO_VIEW' },
    labels: labelled.labels,
    surfaces: metrics.surfaces,
    tab: tabSummary(tab, metrics),
    viewport: metrics.viewport,
    scroll: metrics.scroll,
    labelCount: labelled.labels.length,
    text: text.text,
    totalChars: text.totalChars,
    offset: text.offset,
    maxChars: text.maxChars,
    truncated: text.truncated,
    nextOffset: text.nextOffset,
    totalMs: Math.round(performance.now() - started),
  }
}

/**
 * Score tab title/URL matches for query-based switching. Pure helper so the
 * matching behavior is testable without Chrome. `candidates` lists the best
 * matches (up to five) so an ambiguous query can name them in its error.
 * @param {Array<Record<string, any>>} tabs
 * @param {string} query
 */
export function matchTabQuery(tabs, query) {
  const needle = String(query ?? '').trim().toLowerCase()
  if (needle.length === 0) return undefined
  const scored = []
  for (const tab of tabs) {
    if (!tab || tab.id === undefined) continue
    const title = String(tab.title ?? '').toLowerCase()
    const url = String(tab.url ?? '').toLowerCase()
    let score = 0
    if (title === needle || url === needle) score = 100
    else if (title.startsWith(needle) || url.startsWith(needle)) score = 80
    else if (title.includes(needle) || url.includes(needle)) score = 60
    if (score === 0) continue
    if (tab.discarded) score -= 5
    if (tab.active) score -= 1
    scored.push({ tab, score })
  }
  scored.sort((a, b) => b.score - a.score || (Number(a.tab.index) || 0) - (Number(b.tab.index) || 0))
  const best = scored[0]
  return best === undefined
    ? undefined
    : {
        tab: best.tab,
        score: best.score,
        matchCount: scored.length,
        candidates: scored.slice(0, 5).map(entry => entry.tab),
      }
}

/**
 * True when a query matched several tabs and none of them was an exact
 * title/URL match. Such a query must not silently pick the best-scoring tab.
 * @param {{matchCount?: number, score?: number} | undefined} match
 */
export function isAmbiguousTabMatch(match) {
  return Boolean(match) && Number(match.matchCount) > 1 && Number(match.score) < 100
}

/**
 * `id "title" url` lines for an AMBIGUOUS_TAB message.
 * @param {Array<Record<string, any>>} tabs
 * @param {number} [limit]
 */
export function formatTabCandidates(tabs, limit = 5) {
  return (Array.isArray(tabs) ? tabs : [])
    .slice(0, Math.max(0, Number(limit) || 0))
    .map(tab => `${tab.id} ${JSON.stringify(String(tab.title ?? ''))} ${String(tab.url ?? '')}`)
    .join('; ')
}

const PLACE_SOURCES = ['shortcuts', 'bookmarks', 'history', 'recently_closed']
const DEFAULT_PLACES_LIMIT = 8

/**
 * @param {Record<string, any>} args
 * @returns {{query: string, sources: string[], limit: number}}
 */
export function parsePlacesArgs(args = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new BrowserError('BAD_PLACES', 'places arguments must be an object')
  }
  if (Object.keys(args).some(key => !['query', 'sources', 'limit'].includes(key))) {
    throw new BrowserError('BAD_PLACES', 'places accepts only query, sources, and limit')
  }
  if (args.query !== undefined && typeof args.query !== 'string') {
    throw new BrowserError('BAD_PLACES', 'query must be a string of at most 200 characters')
  }
  const query = (args.query ?? '').trim()
  if (query.length > 200) throw new BrowserError('BAD_PLACES', 'query must be at most 200 characters')
  const sources = args.sources === undefined ? [...PLACE_SOURCES] : args.sources
  if (!Array.isArray(sources) || sources.length === 0 || sources.length > PLACE_SOURCES.length
    || sources.some(source => !PLACE_SOURCES.includes(source)) || new Set(sources).size !== sources.length) {
    throw new BrowserError('BAD_PLACES', 'sources must be a non-empty unique subset of shortcuts, bookmarks, history, and recently_closed')
  }
  const limit = args.limit === undefined ? DEFAULT_PLACES_LIMIT : args.limit
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) {
    throw new BrowserError('BAD_PLACES', 'limit must be an integer from 1 to 20')
  }
  return { query, sources: [...sources], limit }
}

/** @param {unknown} value */
function httpPlaceUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Whether an HTTP(S) URL is a search-engine results page rather than a direct destination.
 * @param {unknown} value
 */
export function isSearchEngineResultUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return false
  try {
    const parsed = new URL(value)
    const host = parsed.hostname.toLowerCase()
    const path = parsed.pathname.toLowerCase()
    const hasQ = parsed.searchParams.has('q')
    if (/^(?:www\.)?google\.[a-z.]+$/u.test(host) && path === '/search' && hasQ) return true
    if (/^(?:www\.)?bing\.com$/u.test(host) && path === '/search' && hasQ) return true
    if (/^(?:www\.|html\.|lite\.)?duckduckgo\.com$/u.test(host) && hasQ) return true
    if (host === 'search.yahoo.com' && (path.startsWith('/search') || parsed.searchParams.has('p'))) return true
    if (host === 'search.brave.com' && (path === '/search' || hasQ)) return true
    if (host === 'kagi.com' && path === '/search' && hasQ) return true
    if (/^(?:www\.)?ecosia\.org$/u.test(host) && path === '/search' && hasQ) return true
    if (/^(?:www\.)?startpage\.com$/u.test(host) && (path === '/sp/search' || path === '/do/search')) return true
    if (/^(?:www\.)?yandex\.[a-z.]+$/u.test(host) && path === '/search' && parsed.searchParams.has('text')) return true
    if (/^(?:www\.)?baidu\.com$/u.test(host) && path === '/s' && parsed.searchParams.has('wd')) return true
    return false
  } catch {
    return false
  }
}

/** @param {Array<Record<string, any>>} nodes @param {Array<Record<string, any>>} [output] */
function flattenBookmarks(nodes, output = []) {
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (typeof node?.url === 'string') output.push(node)
    if (Array.isArray(node?.children)) flattenBookmarks(node.children, output)
  }
  return output
}

/** @param {'shortcuts'|'bookmarks'|'history'|'recently_closed'} source @param {Record<string, any>} item */
function normalizePlace(source, item) {
  const url = httpPlaceUrl(item?.url)
  if (url === undefined) return undefined
  const place = { source, title: String(item.title ?? '').slice(0, 300), url }
  if (source === 'history') {
    if (Number.isFinite(item.visitCount)) place.visitCount = Math.max(0, Math.floor(item.visitCount))
    if (Number.isFinite(item.typedCount)) place.typedCount = Math.max(0, Math.floor(item.typedCount))
    if (Number.isFinite(item.lastVisitTime)) place.lastVisitTime = item.lastVisitTime
  }
  if (source === 'bookmarks' && Number.isFinite(item.dateAdded)) place.dateAdded = item.dateAdded
  if (source === 'recently_closed' && Number.isFinite(item.lastClosedTime)) place.lastClosedTime = item.lastClosedTime
  return place
}

/**
 * Read one bounded set of personal destinations without touching any tab.
 * @param {Record<string, any>} args
 * @param {Record<string, any>} [api]
 */
export async function searchPlaces(args = {}, api = chrome) {
  const request = parsePlacesArgs(args)
  const explicitSources = Array.isArray(args?.sources)
  const groups = await Promise.all(request.sources.map(async source => {
    let items
    try {
      if (source === 'shortcuts') {
        const needle = request.query.toLowerCase()
        const shortcuts = await api.topSites.get()
        items = (Array.isArray(shortcuts) ? shortcuts : []).filter(item => !needle
          || String(item?.title ?? '').toLowerCase().includes(needle)
          || String(item?.url ?? '').toLowerCase().includes(needle))
      } else if (source === 'bookmarks') {
        items = request.query
          ? await api.bookmarks.search(request.query)
          : flattenBookmarks(await api.bookmarks.getTree())
      } else if (source === 'recently_closed') {
        if (!api?.sessions || typeof api.sessions.getRecentlyClosed !== 'function') {
          if (explicitSources && args.sources.includes('recently_closed')) {
            throw new Error('sessions API is unavailable')
          }
          items = []
        } else {
          const needle = request.query.toLowerCase()
          const sessions = await api.sessions.getRecentlyClosed({ maxResults: 25 })
          const expanded = []
          for (const session of Array.isArray(sessions) ? sessions : []) {
            const lastClosedTime = Number.isFinite(session?.lastModified) ? session.lastModified * 1000 : undefined
            if (session?.tab) expanded.push({ ...session.tab, lastClosedTime })
            if (Array.isArray(session?.window?.tabs)) {
              for (const tabItem of session.window.tabs) expanded.push({ ...tabItem, lastClosedTime })
            }
          }
          items = expanded.filter(item => !needle
            || String(item?.title ?? '').toLowerCase().includes(needle)
            || String(item?.url ?? '').toLowerCase().includes(needle))
        }
      } else {
        const maxResults = Math.min(100, Math.max(request.limit * 4, 20))
        items = await api.history.search({ text: request.query, maxResults, startTime: 0 })
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new BrowserError('PLACES_UNAVAILABLE', `Could not read ${source}: ${message}`)
    }
    const normalized = (Array.isArray(items) ? items : [])
      .map(item => normalizePlace(source, item))
      .filter(Boolean)
    if (source === 'history') {
      const direct = []
      const search = []
      for (const place of normalized) {
        if (isSearchEngineResultUrl(place.url)) search.push(place)
        else direct.push(place)
      }
      return [...direct, ...search].slice(0, request.limit)
    }
    return normalized.slice(0, request.limit)
  }))
  const places = groups.flat()
  return {
    op: 'places.search',
    query: request.query,
    sources: request.sources,
    limit: request.limit,
    places,
    counts: Object.fromEntries(request.sources.map((source, index) => [source, groups[index].length])),
  }
}

/**
 * @param {number} windowId
 */
async function listTabs(windowId) {
  const tabs = await chrome.tabs.query({ windowId })
  tabs.sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
  return {
    op: 'tabs.list',
    windowId,
    tabs: tabs.map(tab => ({
      id: tab.id,
      index: tab.index,
      title: (tab.title ?? '').slice(0, 300),
      url: (tab.url ?? '').slice(0, 500),
      active: tab.active === true,
      pinned: tab.pinned === true,
      audible: tab.audible === true,
      status: tab.status ?? 'unknown',
      discarded: tab.discarded === true,
    })),
  }
}

/**
 * Activate by id or by a case-insensitive title/URL substring query.
 * @param {import('./protocol.js').Settings} settings
 * @param {number|undefined} tabId
 * @param {string|undefined} query
 */
async function activateTab(settings, tabId, query) {
  const windowId = await getWindowId()
  let target
  let requestedQuery
  let matchCount
  let matchScore
  const hasId = tabId !== undefined && tabId !== null && tabId !== ''
  if (hasId) {
    const id = Number(tabId)
    if (!Number.isSafeInteger(id) || id <= 0) throw new BrowserError('BAD_TAB_ID', 'tab_id must be a positive integer')
    try {
      target = await chrome.tabs.get(id)
    } catch {
      const list = await listTabs(windowId)
      throw new BrowserError('TAB_NOT_FOUND', `Tab ${id} does not exist. Current tabs: ${list.tabs.map(tab => `${tab.id} ${JSON.stringify(tab.title)}`).join('; ')}`)
    }
  } else {
    const text = typeof query === 'string' ? query.trim() : ''
    if (text.length === 0) throw new BrowserError('BAD_TAB_QUERY', 'Provide tab_id or a non-empty query')
    const list = await listTabs(windowId)
    const match = matchTabQuery(list.tabs, text)
    if (match === undefined) {
      throw new BrowserError('TAB_NOT_FOUND', `No tab title or URL matched ${JSON.stringify(text)}. Current tabs: ${list.tabs.map(tab => `${tab.id} ${JSON.stringify(tab.title)}`).join('; ')}`)
    }
    // Several tabs can share a query prefix (e.g. "Cool Document" also matched a
    // Gmail tab). Refuse to guess: the caller must pick a candidate or use
    // tab_id, otherwise the agent acts on the wrong page.
    if (isAmbiguousTabMatch(match)) {
      throw new BrowserError(
        'AMBIGUOUS_TAB',
        `Query ${JSON.stringify(text)} matched ${match.matchCount} tabs and none exactly. Candidates: ${formatTabCandidates(match.candidates)}. Pass tab_id or a more specific query.`,
      )
    }
    requestedQuery = text
    matchCount = match.matchCount
    matchScore = match.score
    try {
      target = await chrome.tabs.get(Number(match.tab.id))
    } catch {
      throw new BrowserError('TAB_NOT_FOUND', `Matched tab ${match.tab.id} disappeared before activation`)
    }
  }
  const id = target.id
  if (target.windowId !== windowId) {
    throw new BrowserError('OTHER_WINDOW', `Tab ${id} is in another window; Phase 1 only switches tabs in this window.`)
  }
  await chrome.tabs.update(id, { active: true })
  // Wait for the activation event instead of a fixed sleep: side-panel timers
  // are throttled when the extension page is not visible.
  await new Promise(resolve => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      chrome.tabs.onActivated.removeListener(listener)
      clearTimeout(timer)
      resolve()
    }
    const listener = info => {
      if (info.tabId === id && info.windowId === windowId) finish()
    }
    const timer = setTimeout(finish, 400)
    chrome.tabs.onActivated.addListener(listener)
  })
  // A transient download tab can steal the activation for a moment (2026-12-02:
  // browser_switch_tab failed with ACTIVATE_FAILED when a second download tab
  // opened). Settle briefly before declaring failure.
  let active = await getActiveTab(windowId)
  for (let attempt = 0; active.id !== id && attempt < 3; attempt += 1) {
    await chrome.tabs.update(id, { active: true }).catch(() => {})
    await sleep(120)
    active = await getActiveTab(windowId)
  }
  if (active.id !== id) throw new BrowserError('ACTIVATE_FAILED', `Chrome did not activate tab ${id}`)
  if (target.discarded) await waitForTabComplete(id, windowId, 2_000)
  await prepareDebuggerRunTab(id).catch(() => {})
  const queryFacts = requestedQuery === undefined ? {} : { requestedQuery, matchCount, matchScore }
  if (isProtectedUrl(active.url)) {
    // The switch worked; only the capture is impossible. Returning the tab facts
    // beats failing the whole call with PROTECTED_PAGE (transient about:blank
    // download tabs, PDF and extension viewers).
    return {
      op: 'tabs.activate',
      requestedTabId: id,
      tab: { id: active.id, title: active.title ?? '', url: active.url ?? '', status: active.status },
      view: 'none',
      protectedPage: true,
      note: 'The tab is active, but Chrome blocks screenshots and scripts on it (about:blank, a PDF or extension viewer, or a browser page), so no view was captured. Inspect it with browser_tabs, or navigate it to a normal website.',
      ...queryFacts,
    }
  }
  const shot = await snapshot('normal', settings)
  return {
    ...shot,
    op: 'tabs.activate',
    requestedTabId: id,
    ...queryFacts,
  }
}

/**
 * Clamp an optional model-requested settle delay for a click burst.
 * @param {unknown} value
 * @returns {number|undefined}
 */
function parseSettleMs(value) {
  if (value === undefined || value === null) return undefined
  const ms = Number(value)
  if (!Number.isFinite(ms)) return undefined
  return Math.max(0, Math.min(400, Math.round(ms)))
}

/**
 * Validate an optional `view_id` argument naming the view whose screenshot the
 * coordinates were measured on. The provider validates too, but the executor
 * must not trust the wire.
 * @param {unknown} value
 * @returns {number|undefined}
 */
function parseViewId(value) {
  if (value === undefined || value === null) return undefined
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new BrowserError('BAD_VIEW', 'view_id must be a positive integer view id from a previous view')
  }
  return id
}

export function imageInvalidationMessage(invalidation) {
  if (!invalidation) return 'Take a screenshot first so image coordinates can be mapped to the page.'
  const view = Number.isSafeInteger(Number(invalidation.viewId)) && Number(invalidation.viewId) > 0
    ? `View #${Number(invalidation.viewId)}`
    : 'The previous view'
  let reason = 'the page changed after your last action'
  if (invalidation.reason === 'layout') {
    const moved = Number(invalidation.movedCount) || 0
    const px = Math.max(Math.abs(Number(invalidation.maxDx) || 0), Math.abs(Number(invalidation.maxDy) || 0))
    reason = moved > 0
      ? `layout changed after your last action (${moved} control(s) moved up to ${px}px)`
      : 'controls were added, removed, or renamed after your last action'
  } else if (invalidation.reason === 'scroll') reason = 'the page scrolled after your last action'
  else if (invalidation.reason === 'resize') reason = 'the viewport was resized after your last action'
  return `${view} went stale: ${reason}. Take a fresh view and measure the coordinates again.`
}

function recordImageInvalidation(tab, reason, layout) {
  const stored = lastViewByTab.get(tab.id)
  imageInvalidationByTab.set(tab.id, {
    url: tab.url ?? stored?.tab?.url ?? '',
    viewId: stored?.viewId,
    reason,
    ...(layout ? {
      movedCount: layout.movedCount,
      maxDx: layout.maxDx,
      maxDy: layout.maxDy,
    } : {}),
  })
}

/**
 * Keep the most recent captures of a tab as coordinate bases, newest first.
 * @param {number} tabId
 * @param {{viewId: number}} basis
 */
function recordImageBasis(tabId, basis) {
  imageInvalidationByTab.delete(tabId)
  // Retain only earlier captures from the same coordinate context so SPA task
  // switches or scrolled views do not leave older scales to cause false AMBIGUOUS_VIEW.
  const history = (imageBasesByTab.get(tabId) ?? []).filter(item => sameCoordinateContext(basis, item))
  history.unshift(basis)
  if (history.length > MAX_IMAGE_BASES) history.length = MAX_IMAGE_BASES
  imageBasesByTab.set(tabId, history)
}


/**
 * Validate click_at arguments into a single burst request. A burst is either
 * one legacy `x`/`y` pair or a `points` array of 1..20 pairs, never both.
 * @param {Record<string, any>} args
 * @returns {{points: Array<{x: number, y: number}>, space: 'image'|'css', view: 'fresh'|'none', settleMs: number|undefined, viewId: number|undefined}}
 */
export function parseClickAtArgs(args) {
  const hasPoints = args.points !== undefined
  const hasCoordinates = args.x !== undefined || args.y !== undefined
  if (hasPoints && hasCoordinates) {
    throw new BrowserError('BAD_POINTS', 'Provide either x/y or points for click_at, not both.')
  }
  if (!hasPoints && !hasCoordinates) {
    throw new BrowserError('BAD_POINTS', 'click_at requires x/y or a points array.')
  }
  const space = args.space === 'css' ? 'css' : 'image'
  const rawView = parseViewArg(args, 'full')
  const view = rawView === 'auto' ? 'full' : rawView
  const settleMs = parseSettleMs(args.settle_ms)
  const viewId = parseViewId(args.view_id)
  if (hasPoints) {
    if (!Array.isArray(args.points) || args.points.length === 0 || args.points.length > CLICK_AT_MAX_POINTS) {
      throw new BrowserError('BAD_POINTS', `points must be an array of 1 to ${CLICK_AT_MAX_POINTS} {x, y} coordinate objects.`)
    }
    const points = args.points.map((point, index) => {
      const x = Number(point?.x)
      const y = Number(point?.y)
      if (typeof point !== 'object' || point === null || !Number.isFinite(x) || !Number.isFinite(y)) {
        throw new BrowserError('BAD_POINTS', `points[${index}] must have finite x and y.`)
      }
      return { x, y }
    })
    return { points, space, view, settleMs, viewId }
  }
  const x = Number(args.x)
  const y = Number(args.y)
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new BrowserError('BAD_POINT', 'x and y must be finite numbers from the current view')
  }
  return { points: [{ x, y }], space, view, settleMs, viewId }
}

/**
 * Map burst points into viewport CSS coordinates. Off-screen points are marked
 * and reported with their raw (unclamped) coordinates; only on-screen points
 * are clamped for dispatch. Pure so the off-screen rule is testable.
 * @param {Array<{x: number, y: number}>} points
 * @param {'image'|'css'} space
 * @param {{width: number, height: number}} viewport
 * @param {number} [imageScale]
 * @returns {Array<{space: 'image'|'css', x: number, y: number, cssX: number, cssY: number, offScreen: boolean}>}
 */
export function mapClickPoints(points, space, viewport, imageScale = 1) {
  const width = Number(viewport?.width) || 0
  const height = Number(viewport?.height) || 0
  const scale = space === 'image' ? (Number.isFinite(Number(imageScale)) ? Number(imageScale) : 1) : 1
  return points.map(point => {
    const rawX = space === 'css' ? Number(point.x) : Number(point.x) * scale
    const rawY = space === 'css' ? Number(point.y) : Number(point.y) * scale
    // A 2px tolerance keeps edge-of-viewport targets clickable; beyond that the
    // point cannot be aimed at the live page, so it must never be dispatched.
    const offScreen = !Number.isFinite(rawX) || !Number.isFinite(rawY)
      || rawX < -2 || rawX > width + 2 || rawY < -2 || rawY > height + 2
    return {
      space,
      x: point.x,
      y: point.y,
      cssX: offScreen ? rawX : Math.max(0, Math.min(width - 1, rawX)),
      cssY: offScreen ? rawY : Math.max(0, Math.min(height - 1, rawY)),
      offScreen,
    }
  })
}

/**
 * Compare the scroll position stored with a view against the current one. A
 * drift larger than the threshold means the stored image's coordinates are
 * stale. Returns undefined when the view scroll is unknown or still accurate.
 * @param {{y?: number} | undefined} storedScroll
 * @param {{y?: number} | undefined} currentScroll
 * @param {number} [threshold]
 */
export function staleScrollInfo(storedScroll, currentScroll, threshold = STALE_SCROLL_THRESHOLD_PX) {
  if (!storedScroll || !currentScroll) return undefined
  if (typeof storedScroll.container === 'string' && storedScroll.container.length > 0
    && typeof currentScroll.container === 'string' && currentScroll.container.length > 0
    && storedScroll.container !== currentScroll.container) {
    return undefined
  }
  const fromY = Math.round(Number(storedScroll.y) || 0)
  const toY = Math.round(Number(currentScroll.y) || 0)
  const dy = toY - fromY
  return Math.abs(dy) > Math.max(0, Number(threshold) || 0) ? { fromY, toY, dy } : undefined
}

function actionBeforeView(tab) {
  const stored = lastViewByTab.get(tab.id)
  if (!stored) return { tab: { id: tab.id, title: tab.title ?? '', url: tab.url ?? '' } }
  return {
    ...stored,
    tab: { ...stored.tab },
    ...(Array.isArray(stored.labels) ? { labels: stored.labels.map(label => ({ ...label })) } : {}),
  }
}

function actionDialogScope(tab) {
  return { kind: 'native-dialog', id: tab.id, target: 'not-applicable', detail: 'active-tab-and-accessible-frames' }
}

async function readActionDialogSnapshot(tab) {
  const pending = dialogManager.pending(tab.id)
  if (pending) return { scope: actionDialogScope(tab), open: true }
  try {
    const frames = await listFrames(tab.id)
    const probes = await runInAllFrames(tab.id, expectDialogProbe, [], 2_000)
    if (probes.length !== frames.length || probes.some(frame => !Number.isSafeInteger(frame.result?.visible))) {
      return { scope: { ...actionDialogScope(tab), target: 'unknown' }, open: null, limits: ['dialog-frames-incomplete'] }
    }
    return { scope: actionDialogScope(tab), open: probes.some(frame => frame.result.visible > 0) }
  } catch (error) {
    if (dialogManager.pending(tab.id)) return { scope: actionDialogScope(tab), open: true }
    return {
      scope: { ...actionDialogScope(tab), target: 'unknown' },
      open: null,
      limits: [typeof error?.code === 'string' ? error.code : 'dialog-unreadable'],
    }
  }
}

async function readActionExportSnapshot(tab, expected, limits = []) {
  try {
    const exported = await docsFetchExport(tab.url, 'txt')
    return docsExportTextSnapshot(exported.body, expected, tab.url, limits)
  } catch (error) {
    return docsExportTextSnapshot(undefined, expected, tab.url, [...limits, typeof error?.code === 'string' ? error.code : 'DOCS_EXPORT_FAILED'])
  }
}

async function readActionToolbarSnapshot(tab, expected) {
  try {
    const probe = await runInTab(tab.id, docsPageProbe, ['format', Object.keys(expected)], 4_000)
    return docsToolbarSnapshot(probe, expected, tab.url)
  } catch (error) {
    return docsToolbarSnapshot(undefined, expected, tab.url)
  }
}

async function startActionExpect(op, args, tab, settings, options = {}) {
  const expectation = parseOperationExpect(op, args.expect, tab.url, {
    batch: batchDepth > 0,
    path: options.path ?? 'expect',
  })
  const context = { beforeView: actionBeforeView(tab), expectEvidence: {} }
  if (expectation?.dialog !== undefined) {
    context.expectEvidence.dialog = { before: await readActionDialogSnapshot(tab) }
  }
  if (expectation?.export_contains !== undefined) {
    const before = await readActionExportSnapshot(tab, expectation.export_contains)
    if (typeof before.contains !== 'boolean') {
      throw new BrowserError('EXPECT_BASELINE_UNAVAILABLE', 'The complete scoped Docs export baseline is unavailable; no input was dispatched.')
    }
    context.expectEvidence.export_contains = { before }
  }
  if (expectation?.toolbar_style !== undefined) {
    context.expectEvidence.toolbar_style = { before: unknownToolbarBaseline(tab.url) }
  }
  if (expectation?.pixel_changed === true) {
    let before = lastViewByTab.get(tab.id)
    const pinnedCanvasBasis = op === 'click_at' && canvasEditorForUrl(tab.url)
    if (!pinnedCanvasBasis || !before?.image?.data || (before.tab?.url ?? '') !== (tab.url ?? '')) {
      before = await snapshot('normal', settings)
    }
    context.pixelBefore = before
    context.beforeView = actionBeforeView(tab)
  }
  return { expectation, context }
}


async function finishActionExpect(session, tab, result, options = {}) {
  const { expectation, context } = session
  if (!expectation) {
    context.newText = result.newText
    return context
  }
  if (expectation.dialog !== undefined) {
    context.expectEvidence.dialog.after = await readActionDialogSnapshot(tab)
  }
  if (expectation.export_contains !== undefined) {
    const before = context.expectEvidence.export_contains.before
    let after = await readActionExportSnapshot(tab, expectation.export_contains)
    if (before.contains === false && after.contains === false) {
      await pauseInTab(tab.id, 250)
      after = await readActionExportSnapshot(tab, expectation.export_contains, ['reobserved-once'])
    }
    context.expectEvidence.export_contains.after = after
  }
  if (expectation.toolbar_style !== undefined) {
    context.expectEvidence.toolbar_style.after = await readActionToolbarSnapshot(tab, expectation.toolbar_style)
  }
  // A click's page-scoped text_landed captures its baseline in the click path
  // (before the press); read the matching after-scope here. Field-scoped
  // text_landed (type/press_key) captures its own after inline, so only the
  // page scope is handled generically.
  if (expectation.text_landed !== undefined && context.expectEvidence.text_landed?.before?.scope?.kind === 'page') {
    context.expectEvidence.text_landed.after = await readActionPageText(tab, expectation.text_landed, context.pageTextFrameId ?? 0)
  }
  if (expectation.pixel_changed === true) {
    const before = context.pixelBefore
    const after = options.pixelAfter ?? result
    const beforeScope = actionPixelScope(before)
    const afterScope = actionPixelScope(after)
    const beforeCaptured = Boolean(before?.image?.data) && beforeScope.target === 'not-applicable'
    const afterCaptured = Boolean(after?.image?.data) && afterScope.target === 'not-applicable'
    let changed = options.pixelChanged
    const limits = []
    if (changed === undefined && beforeCaptured && afterCaptured) {
      try {
        const viewport = after.viewport ?? before.viewport ?? { width: 1, height: 1 }
        changed = (await diffRegion(before, after, viewport.width / 2, viewport.height / 2, Math.max(viewport.width, viewport.height))).changed
      } catch {
        changed = null
        limits.push('pixel-diff-failed')
      }
    }
    context.expectEvidence.pixel_changed = {
      before: { scope: beforeScope, captured: beforeCaptured },
      after: { scope: afterScope, captured: afterCaptured },
      changed: typeof changed === 'boolean' ? changed : null,
      limits,
    }
  }
  context.newText = result.newText
  return context
}

async function readActionLabelledText(tab, target, label, expected) {
  try {
    const probe = await runInFrame(tab.id, target.frameId, expectLabelledTextProbe, [target.localId, expected], 2_000)
    return labelledTextSnapshot(probe, label, target.frameId)
  } catch {
    return labelledTextSnapshot(undefined, label, target.frameId)
  }
}

async function readActionFocusedText(tab, expected) {
  try {
    const frames = await runInAllFrames(tab.id, expectFocusedTextProbe, [expected], 2_000)
    return focusedTextSnapshot(frames)
  } catch {
    return { scope: { kind: 'field', target: 'unknown' }, complete: null, limits: ['focused-target-unavailable'] }
  }
}

async function readActionPageText(tab, expected, frameId = 0) {
  try {
    const probe = await runInFrame(tab.id, frameId, expectPageTextProbe, [expected], 2_000)
    return pageTextSnapshot(probe, frameId)
  } catch {
    return pageTextSnapshot(undefined, frameId)
  }
}

function clickEvidencePage(phase, points) {
  const describe = element => {
    if (!(element instanceof Element)) return null
    const tag = element.tagName.toLowerCase()
    const type = String(element.getAttribute('type') ?? '').toLowerCase()
    const explicitRole = element.getAttribute('role') ?? ''
    const role = explicitRole || (tag === 'textarea' ? 'textbox'
      : tag === 'input' ? (type === 'search' ? 'searchbox' : 'textbox')
        : tag === 'button' ? 'button' : tag === 'a' ? 'link' : '')
    const editable = element.isContentEditable === true || tag === 'textarea'
      || (tag === 'input' && !['button', 'checkbox', 'color', 'file', 'image', 'radio', 'range', 'reset', 'submit'].includes(type))
      || role === 'textbox' || role === 'searchbox'
    const namedBy = element.getAttribute('aria-labelledby')
    const name = (namedBy
      ? namedBy.split(/\s+/u).map(id => document.getElementById(id)?.textContent ?? '').join(' ')
      : element.getAttribute('aria-label')
        || element.getAttribute('title')
        || element.getAttribute('alt')
        || element.getAttribute('data-placeholder')
        || element.getAttribute('placeholder')
        || (tag === 'body' ? '' : element.innerText || element.textContent || ''))
      .replace(/\s+/gu, ' ').trim().slice(0, 60)
    let label
    let node = element
    for (let depth = 0; node && depth < 8; depth += 1) {
      const id = globalThis.__crazyagent?.idsByElement?.get(node)
      if (Number.isSafeInteger(id)) { label = id; break }
      node = node.parentElement ?? node.getRootNode()?.host ?? null
    }
    return {
      tag,
      ...(role ? { role } : {}),
      ...(name ? { name } : {}),
      editable,
      surface: tag === 'canvas' || tag === 'iframe' || tag === 'video',
      ...(label === undefined ? {} : { label }),
    }
  }
  if (phase === 'focus') return describe(document.activeElement)
  return points.map(point => describe(document.elementFromPoint(Number(point.x), Number(point.y))))
}

/**
 * Click points in the current view on canvas/video/iframe or unlabelled targets.
 * Ordinary pages allow 20-point bursts and skipped captures. Known document
 * editors allow one point plus a full fresh view, and every coordinate basis is
 * validated before input. Off-screen ordinary points are skipped; canvas-editor
 * off-screen points are rejected. Pixel diffs report visual response, not proof
 * of a particular document edit.
 * @param {import('./protocol.js').Settings} settings
 * @param {Record<string, any>} args
 */
async function clickAt(settings, args) {
  const started = performance.now()
  const windowId = await getWindowId()
  const tab = await getActiveTab(windowId)
  assertCapturable(tab)
  const request = parseClickAtArgs(args)
  assertNotRefusedRetry(tab, 'click_at', args)
  const canvasEditor = canvasEditorForUrl(tab.url)
  const burstError = canvasBurstError(tab.url ?? '', request.points.length)
  if (burstError) throw new BrowserError(burstError.code, burstError.message)
  request.view = actionViewForTab(tab, request.view)
  const expectSession = await startActionExpect('click_at', args, tab, settings)
  if (expectSession.expectation?.pixel_changed === true) request.view = 'full'
  const before = expectSession.context.pixelBefore ?? lastViewByTab.get(tab.id)
  const history = (imageBasesByTab.get(tab.id) ?? []).filter(basis => basis.url === (tab.url ?? ''))
  const resolved = canvasEditor
    ? resolveCanvasImageBasis(request.viewId, history)
    : request.space === 'image'
      ? resolveImageBasis({ space: request.space, viewId: request.viewId, points: request.points }, history)
      : {}
  if (resolved.error) {
    const invalidation = resolved.error.code === 'NO_VIEW' ? imageInvalidationByTab.get(tab.id) : undefined
    throw new BrowserError(resolved.error.code, invalidation?.url === (tab.url ?? '')
      ? imageInvalidationMessage(invalidation)
      : resolved.error.message)
  }
  const basis = resolved.basis
  const liveMetrics = canvasEditor ? await runInTab(tab.id, pageMetrics, []) : undefined
  if (canvasEditor) {
    if (!before?.image?.data || Number(before.viewId) !== Number(basis?.viewId)) {
      throw new BrowserError('NO_VIEW', 'Take a full fresh view before using coordinates in this canvas editor.')
    }
    const basisError = canvasBasisError(basis, liveMetrics, scrollFor(tab, liveMetrics))
    if (basisError) throw new BrowserError(basisError.code, basisError.message)
  }
  const viewport = liveMetrics?.viewport ?? before?.viewport ?? await runInTab(tab.id, pageMetrics, [])
  if (!canvasEditor && request.space === 'image' && (!before?.image?.data || !basis)) {
    const invalidation = imageInvalidationByTab.get(tab.id)
    throw new BrowserError('NO_VIEW', imageInvalidationMessage(invalidation?.url === (tab.url ?? '') ? invalidation : undefined))
  }
  const imageScale = request.space === 'image' ? basis.viewport.width / basis.imageWidth : 1
  const mismatch = request.space === 'image'
    ? findCoordinateBasisMismatch(request.points, basis, history)
    : { stale: [], ambiguous: [] }
  if (request.viewId !== undefined) mismatch.ambiguous = []
  const stalePoint = mismatch.stale[0]
  if (stalePoint) {
    const current = basisSummary(basis)
    throw new BrowserError(
      'STALE_VIEW',
      `These image coordinates look like they came from view #${stalePoint.from.viewId} (${stalePoint.from.imageWidth}x${stalePoint.from.imageHeight} image), but the current coordinate basis is view #${current.viewId} (${current.imageWidth}x${current.imageHeight}). Take a fresh view and measure the point again.`,
    )
  }
  if (mismatch.ambiguous.length > 0) {
    const other = mismatch.ambiguous[0].alternatives[0]
    throw new BrowserError(
      'AMBIGUOUS_VIEW',
      `These image coordinates also fit view #${other.viewId} at a different scale. Take a fresh view, measure the point again, and pass its view_id; no click was dispatched.`,
    )
  }
  const targets = mapClickPoints(request.points, request.space, viewport, imageScale)
  const onScreen = targets.filter(target => target.offScreen !== true)
  const offScreenCount = targets.length - onScreen.length
  const hits = onScreen.length > 0
    ? await runInTab(tab.id, clickEvidencePage, ['hits', onScreen.map(target => ({ x: target.cssX, y: target.cssY }))], 4_000).catch(() => [])
    : []
  const hitByTarget = new Map(onScreen.map((target, index) => [target, Array.isArray(hits) ? hits[index] : null]))
  if (canvasEditor && offScreenCount > 0) {
    throw new BrowserError('OFF_SCREEN', 'A canvas coordinate is outside the current viewport. Take a full fresh view and measure it again; no click was dispatched.')
  }

  let trusted = true
  if (onScreen.length > 0) {
    try {
      // One attach for the whole burst: the debugger handshake is not paid per point.
      await withDebugger(tab.id, async () => {
        for (const target of onScreen) await trustedClick(tab.id, target.cssX, target.cssY, { glideMs: onScreen.length > 1 ? 100 : undefined })
      })
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'DEBUGGER_BUSY') throw error
      trusted = false
      const dispatched = await runInTab(tab.id, syntheticClickBurst, [onScreen.map(target => ({ x: target.cssX, y: target.cssY }))], 4_000)
      if (!Array.isArray(dispatched) || !dispatched.some(Boolean)) {
        throw new BrowserError('CLICK_POINT_EMPTY', 'There is no element at that point.')
      }
    } finally {
      if (canvasEditor) invalidateCanvasImageBases(tab.id)
    }
  }
  const focus = onScreen.length > 0
    ? await runInTab(tab.id, clickEvidencePage, ['focus'], 4_000).catch(() => null)
    : null

  const noCapture = request.view === 'none' || request.view === 'compact' || batchDepth > 0
  const unclickedDiff = { changed: null, percent: null, mean: null }
  let shot
  let diffs = targets.map(target => target.offScreen === true ? { ...unclickedDiff } : { changed: false, percent: 0, mean: 0 })
  if (!noCapture) {
    await settleAfterInput(tab.id, request.settleMs)
    const overlayOptions = { afterCoordAction: true }
    shot = await snapshot('normal', settings, false, 0, undefined, overlayOptions)
    diffs = await Promise.all(targets.map(target => target.offScreen === true
      ? { ...unclickedDiff }
      : diffRegion(before, shot, target.cssX, target.cssY, 120)))
    // A canvas frame can occasionally miss the first capture; retry once
    // before reporting no change. Never more than two captures per burst, and
    // never when there was nothing to click.
    if (onScreen.length > 0 && diffs.every(diff => !diff.changed) && before?.image?.data) {
      await pauseInTab(tab.id, 120)
      shot = await snapshot('normal', settings, false, 0, undefined, overlayOptions)
      diffs = await Promise.all(targets.map(target => target.offScreen === true
        ? { ...unclickedDiff }
        : diffRegion(before, shot, target.cssX, target.cssY, 120)))
    }
    const missedMarkers = targets
      .filter((target, index) => target.offScreen !== true && diffs[index]?.changed === false)
      .slice(-5)
      .map(target => ({ kind: 'click', cssX: target.cssX, cssY: target.cssY }))
    if (missedMarkers.length > 0 && shot) {
      await annotateMissedClickImage(tab.id, shot, missedMarkers, Number(settings.quality) || 72)
    }
  }
  const noPixelDiff = request.view === 'none' || request.view === 'compact' || batchDepth > 0
  const points = targets.map((target, index) => ({
    space: target.space,
    x: target.x,
    y: target.y,
    cssX: Math.round(target.cssX),
    cssY: Math.round(target.cssY),
    offScreen: target.offScreen === true,
    changed: noPixelDiff ? null : diffs[index].changed,
    pixelsChanged: noPixelDiff ? null : diffs[index].percent,
    pixelMean: noPixelDiff ? null : diffs[index].mean,
    ...(hitByTarget.get(target) ? { hit: hitByTarget.get(target) } : {}),
  }))
  if (batchDepth > 0) {
    // Inner click_at: no capture at all. A fingerprint comparison still gives a
    // cheap changed signal and catches a layout shift for the batch item.
    const stored = lastViewByTab.get(tab.id)
    const metrics = await runInTab(tab.id, pageMetrics, [])
    const derived = deriveFingerprintOutcome(stored, metrics)
    const shift = deriveLayoutShiftOutcome(stored, metrics)
    const staleScroll = staleScrollInfo(before?.scroll, metrics?.scroll)
    const inner = {
      points,
      ...(focus ? { focus } : {}),
      trusted,
      offScreenCount,
      attempted: onScreen.length > 0,
      mutationPossible: onScreen.length > 0,
      changed: derived.changed,
      ...(basis ? { basis: basisSummary(basis) } : {}),
      ...(staleScroll ? { staleScroll } : {}),
      ...shift,
      clickMs: Math.round(performance.now() - started),
    }
    inner._actionEvidence = await finishActionExpect(expectSession, tab, inner)
    if (expectSession.expectation) inner.expect = expectSession.expectation
    return inner
  }
  let payload
  let mode
  if (request.view === 'none' || request.view === 'compact') {
    const view = await buildActionView(tab, settings, request.view, {
      derive: ({ stored, metrics }) => deriveFingerprintOutcome(stored, metrics),
    })
    payload = view.payload
    mode = view.mode
  } else {
    payload = shot
    mode = 'full'
  }
  // Report scroll drift even for view:"none": the model must know that the
  // image its coordinates came from no longer matches the live page.
  const staleScroll = staleScrollInfo(before?.scroll, payload?.scroll)
  const result = {
    ...payload,
    op: 'click_at',
    points,
    ...(focus ? { focus } : {}),
    trusted,
    offScreenCount,
    attempted: onScreen.length > 0,
    mutationPossible: onScreen.length > 0,
    changedCount: points.filter(point => point.changed === true).length,
    ...(basis ? { basis: basisSummary(basis) } : {}),
    // Points that are plausible on two different image scales: the click still
    // uses the current basis, but the result names the other basis it also fits
    // so a mismatched scale is visible instead of silent.
    ...(mismatch.ambiguous.length > 0
      ? {
          basisAmbiguousWith: mismatch.ambiguous.flatMap(item => item.alternatives.map(other => ({
            pointIndex: item.index,
            ...other,
          }))),
        }
      : {}),
    ...(staleScroll ? { staleScroll } : {}),
    clickMs: Math.round(performance.now() - started),
  }
  if (mode !== 'full') {
    result.view = mode
    result.screenshotSkipped = true
  }
  if (points.length === 1) {
    // Legacy single-point shape: existing consumers read point/changed directly.
    result.point = {
      space: points[0].space,
      x: points[0].x,
      y: points[0].y,
      cssX: points[0].cssX,
      cssY: points[0].cssY,
      offScreen: points[0].offScreen,
      ...(points[0].hit ? { hit: points[0].hit } : {}),
    }
    result.changed = points[0].changed
    result.pixelsChanged = points[0].pixelsChanged
    result.pixelMean = points[0].pixelMean
    result.signals = points[0].changed === true
      ? ['pixels-changed']
      : (Array.isArray(payload?.signals) ? payload.signals : [])
  }
  const clickedPoints = points.filter(point => point.offScreen !== true)
  const pixelChanged = clickedPoints.some(point => point.changed === true)
    ? true
    : clickedPoints.length > 0 && clickedPoints.every(point => point.changed === false) ? false : null
  result._actionEvidence = await finishActionExpect(expectSession, tab, result, { pixelAfter: shot ?? payload, pixelChanged })
  if (expectSession.expectation) result.expect = expectSession.expectation
  return result
}

/**
 * Click a labelled element and return the resulting view.
 * @param {import('./protocol.js').Settings} settings
 * @param {Record<string, any>} args
 */
async function click(settings, args) {
  const label = Number(args.label)
  if (!Number.isSafeInteger(label) || label <= 0) {
    throw new BrowserError('BAD_LABEL', 'label must be a positive integer shown on the current view')
  }
  let waitEnabledMs = 0
  if (args.wait_enabled_ms !== undefined) {
    const parsedWait = Number(args.wait_enabled_ms)
    if (!Number.isSafeInteger(parsedWait) || parsedWait < 0 || parsedWait > 3_000) {
      throw new BrowserError('BAD_ARGUMENT', 'wait_enabled_ms must be an integer from 0 to 3000')
    }
    waitEnabledMs = parsedWait
  }
  let repeat = 1
  if (args.repeat !== undefined) {
    const parsedRepeat = Number(args.repeat)
    if (!Number.isSafeInteger(parsedRepeat) || parsedRepeat < 1 || parsedRepeat > 20) {
      throw new BrowserError('BAD_ARGUMENT', 'repeat must be an integer from 1 to 20')
    }
    repeat = parsedRepeat
  }
  const requestedViewArg = parseViewArg(args, 'auto')
  let viewMode = requestedViewArg
  const started = performance.now()
  const windowId = await getWindowId()
  const tab = await getActiveTab(windowId)
  assertCapturable(tab)
  const canvasEditor = canvasEditorForUrl(tab.url)
  if (repeat > 1 && canvasEditor) {
    throw new BrowserError(
      'CANVAS_REPEAT_UNSUPPORTED',
      `${canvasEditor} does not support browser_click repeat > 1; click once or use a dedicated Docs tool.`,
    )
  }
  const beforeUrl = tab.url ?? ''
  const __afterLookup = performance.now()
  const target = resolveLabelTarget(tab, label)
  if (!target) throw await decorateStaleLabelError(tab, missingLabelError(tab, label))
  viewMode = resolveCanvasActionView(tab, requestedViewArg, { op: 'click', target })
  const expectSession = await startActionExpect('click', args, tab, settings)
  if (expectSession.expectation?.pixel_changed === true) viewMode = 'full'
  if (expectSession.expectation?.text_landed !== undefined) {
    // Page-scoped absent-to-present baseline, read BEFORE the press in the
    // clicked frame; finishActionExpect reads the matching after-scope post-settle.
    expectSession.context.pageTextFrameId = target.frameId
    expectSession.context.expectEvidence.text_landed = { before: await readActionPageText(tab, expectSession.expectation.text_landed, target.frameId) }
  }
  // Whether a press actually reached the page. A stale-label refusal before any
  // press may be retried once by signature; one after a press must never be
  // replayed, because the first press may already have acted.
  let pressDispatched = false
  const clickOnce = async (labelTarget, perClickWaitEnabledMs = waitEnabledMs) => {
    const guardArgs = confirmGuardActive ? [CONFIRM_GUARD_PATTERN] : []
    const handleClickError = async (error, fallbackLabelText) => {
      const message = error instanceof Error ? error.message : String(error)
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
      const current = await chrome.tabs.get(tab.id).catch(() => undefined)
      const navigated = current !== undefined && (current.url ?? '') !== beforeUrl
      if (navigated || /frame.*(removed|gone)|cannot access contents|no frame|tab was closed/i.test(message)) {
        return { ok: true, clicked: fallbackLabelText ?? { label, tag: '', role: '', text: '' }, changed: true, signals: ['navigation'], navigated: true }
      }
      if (code === 'SCRIPT_TIMEOUT') {
        throw new BrowserError('CLICK_TIMEOUT', 'The click did not complete. Take a fresh view before trying again.')
      }
      throw error
    }
    let prepared
    pressDispatched = false
    let needSyntheticFallback = false
    try {
      const trustedResult = await withDebugger(tab.id, async () => {
        prepared = await runInFrame(
          tab.id,
          labelTarget.frameId,
          clickLabelled,
          [labelTarget.localId, confirmGuardActive ? CONFIRM_GUARD_PATTERN : null, { phase: 'prepare', ...(perClickWaitEnabledMs > 0 ? { waitEnabledMs: perClickWaitEnabledMs } : {}) }],
          1_200 + perClickWaitEnabledMs,
        )
        if (!prepared || typeof prepared !== 'object' || prepared.ok === false || prepared.prepared !== true) {
          return prepared
        }
        let topX = prepared.point?.x
        let topY = prepared.point?.y
        if (!Number.isFinite(topX) || !Number.isFinite(topY)) {
          needSyntheticFallback = true
          return null
        }
        if (labelTarget.frameId !== 0) {
          const frames = await listRoleClickFrames(tab.id).catch(() => [])
          const frame = frames.find(item => item.frameId === labelTarget.frameId)
          if (!Number.isFinite(frame?.viewportX) || !Number.isFinite(frame?.viewportY)) {
            needSyntheticFallback = true
            return null
          }
          topX += frame.viewportX
          topY += frame.viewportY
        }
        pressDispatched = true
        await trustedClick(tab.id, topX, topY)
        if (prepared.navigationProne) {
          return {
            ok: true,
            clicked: prepared.clicked,
            changed: true,
            signals: ['navigation-possible'],
            mutations: 0,
            pendingNavigation: true,
            scroll: prepared.scroll,
            scrolledIntoView: prepared.scrolledIntoView,
          }
        }
        return await runInFrame(
          tab.id,
          labelTarget.frameId,
          clickLabelled,
          [labelTarget.localId, null, { phase: 'finish', obsToken: prepared.obsToken }],
          1_200,
        )
      })
      if (!needSyntheticFallback) return trustedResult
    } catch (error) {
      if (prepared?.obsToken && !pressDispatched) {
        await runInFrame(tab.id, labelTarget.frameId, clickLabelled, [labelTarget.localId, null, { phase: 'abort', obsToken: prepared.obsToken }], 400).catch(() => {})
      }
      if (error?.code === 'DIALOG_PENDING') throw error
      if (!pressDispatched && (error?.code === 'DEBUGGER_BUSY' || error?.code === 'DEBUGGER_FAILED')) {
        needSyntheticFallback = true
      } else {
        return await handleClickError(error, prepared?.clicked)
      }
    } finally {
      if (canvasEditor) invalidateCanvasImageBases(tab.id)
    }
    if (prepared?.obsToken && !pressDispatched) {
      await runInFrame(tab.id, labelTarget.frameId, clickLabelled, [labelTarget.localId, null, { phase: 'abort', obsToken: prepared.obsToken }], 400).catch(() => {})
    }
    pressDispatched = true
    await glideToLabel(tab, labelTarget, { press: true })
    try {
      return await runInFrame(
        tab.id,
        labelTarget.frameId,
        clickLabelled,
        [labelTarget.localId, confirmGuardActive ? CONFIRM_GUARD_PATTERN : null, ...(perClickWaitEnabledMs > 0 ? [{ waitEnabledMs: perClickWaitEnabledMs }] : [])],
        1_200 + perClickWaitEnabledMs,
      )
    } catch (error) {
      return await handleClickError(error)
    } finally {
      if (canvasEditor) invalidateCanvasImageBases(tab.id)
    }
  }
  // Layout baseline for this click: a layout shift caused by an older action
  // (for example a previous hover that left the page reflowed) must not be
  // reported as this click changing the page. The stored view is still compared
  // separately for the stale-coordinate warning.
  const layoutBaseline = await runInTab(tab.id, pageMetrics, []).catch(() => undefined)
  let activeTarget = target
  let result = await clickOnce(activeTarget, waitEnabledMs)
  let reResolved
  // A re-render (virtualized rows in Gmail/Calendar, SPA route swaps) detaches
  // the labelled element and hands the replacement a new id. When nothing was
  // pressed yet, the recorded signature may be resolved once against a fresh
  // label pass on the same page; a weak or ambiguous signature keeps the
  // original refusal, and a press that already happened is never replayed.
  if (result && typeof result === 'object' && result.ok === false && !pressDispatched && isRecoverableLabelCode(result.code)) {
    const recovered = await recoverStaleLabel(tab, activeTarget, beforeUrl)
    if (recovered.recovered) {
      if (recovered.recovered.label !== label) {
        reResolved = { from: label, to: recovered.recovered.label, ...recovered.recovered.signature }
      }
      if (expectSession.expectation?.text_landed !== undefined) {
        expectSession.context.pageTextFrameId = recovered.recovered.frameId
      }
      activeTarget = recovered.recovered
      result = await clickOnce(activeTarget, waitEnabledMs)
    }
  }
  // A frame destroyed mid-injection (for example a drag batch reflowing the DOM
  // around the target) can yield a null script result rather than a thrown
  // error; runInFrame only rejects undefined. Fail closed with a recoverable
  // click error instead of dereferencing null below (reading 'scroll').
  if (!result || typeof result !== 'object') {
    throw await decorateStaleLabelError(tab, new BrowserError('CLICK_FAILED', 'The click produced no result; the target frame may have changed mid-click. Take a fresh view before trying again.'))
  }
  if (result?.ok === false) {
    const code = typeof result.code === 'string' ? result.code : 'CLICK_FAILED'
    const error = new BrowserError(code, typeof result.message === 'string' ? result.message : 'Click failed')
    if (result.clicked) error.clicked = result.clicked
    throw await decorateStaleLabelError(tab, error, result.clicked?.text)
  }
  let clicksCompleted = 1
  let repeatStoppedReason
  if (repeat > 1) {
    const mergedSignals = new Set(Array.isArray(result.signals) ? result.signals : [])
    let anyChanged = result.changed === true
    let anyScrolledIntoView = result.scrolledIntoView === true
    let anyScroll = result.scroll
    let lastResult = result
    for (let step = 2; step <= repeat; step += 1) {
      assertCommandActive(settings.signal)
      if (dialogManager.pending(tab.id)) {
        repeatStoppedReason = 'dialog-pending'
        break
      }
      if (lastResult.pendingNavigation === true || lastResult.navigated === true) {
        repeatStoppedReason = 'navigation'
        break
      }
      const tabNow = await chrome.tabs.get(tab.id).catch(() => undefined)
      if (!tabNow || tabNow.status === 'loading' || isRepeatNavigationUrlChange(beforeUrl, tabNow.url ?? '')) {
        repeatStoppedReason = 'navigation'
        break
      }
      await pauseInTab(tab.id, 30)
      assertCommandActive(settings.signal)
      let next
      try {
        next = await clickOnce(activeTarget, 0)
      } catch (error) {
        if (error?.code === 'DIALOG_PENDING' || error?.code === 'COMMAND_ABORTED') throw error
        repeatStoppedReason = typeof error?.code === 'string' ? error.code : 'CLICK_FAILED'
        break
      }
      if (!next || typeof next !== 'object' || next.ok === false) {
        repeatStoppedReason = typeof next?.code === 'string' ? next.code : 'CLICK_FAILED'
        break
      }
      clicksCompleted += 1
      lastResult = next
      if (next.changed === true) anyChanged = true
      if (next.scrolledIntoView === true) anyScrolledIntoView = true
      if (next.scroll && Number.isFinite(Number(next.scroll.dy)) && Number(next.scroll.dy) !== 0) {
        anyScroll = next.scroll
      }
      if (Array.isArray(next.signals)) {
        for (const signal of next.signals) mergedSignals.add(signal)
      }
    }
    result = {
      ...lastResult,
      changed: anyChanged || lastResult.changed === true,
      scrolledIntoView: anyScrolledIntoView || lastResult.scrolledIntoView === true,
      ...(anyScroll !== undefined ? { scroll: anyScroll } : {}),
      signals: [...mergedSignals],
    }
  }
  // A click that had to scroll invalidates the stored screenshot: image-space
  // coordinates from the old frame no longer map. Delete only the image (not the
  // labels), reusing the compact-scroll rule, so image-space click_at fails
  // NO_VIEW instead of clicking a stale screenshot.
  const clickScroll = result.scroll && Number.isFinite(Number(result.scroll.dy))
    ? {
        fromY: Math.round(Number(result.scroll.fromY) || 0),
        toY: Math.round(Number(result.scroll.toY) || 0),
        dy: Math.round(Number(result.scroll.dy) || 0),
      }
    : undefined
  const scrolledIntoView = result.scrolledIntoView === true
  if (clickScroll && clickScroll.dy !== 0) {
    const storedView = lastViewByTab.get(tab.id)
    if (storedView) delete storedView.image
  }
  const __afterClick = performance.now()
  let current
  try {
    current = await chrome.tabs.get(tab.id)
  } catch {
    current = undefined
  }
  const __afterTabGet = performance.now()
  let lateModal
  if (current?.status === 'loading' || (current?.url ?? '') !== beforeUrl) {
    await waitForTabComplete(tab.id, windowId, 2_500)
  } else if (result.modalIframeOpened === true) {
    await runInTab(tab.id, waitForPaint, [750], 1_600).catch(() => {})
  } else if (canvasEditor && result.pendingNavigation !== true) {
    // No overlay was visible at the click result. Docs mounts its Share dialog
    // iframe a few hundred ms later, after which the model would otherwise be
    // shown a view without it and click again. Poll the DOM (no input) for it.
    lateModal = await runInTab(tab.id, waitForPaint, [750, LATE_MODAL_POLL_MS], LATE_MODAL_POLL_MS + 2_000).catch(() => undefined)
  }
  const __afterWait = performance.now()
  let currentAfter = await chrome.tabs.get(tab.id).catch(() => current)
  let navigated = (currentAfter?.url ?? '') !== beforeUrl
  const isTabLoading = t => t?.status === 'loading'
    || (typeof t?.pendingUrl === 'string' && t.pendingUrl.length > 0 && t.pendingUrl !== beforeUrl)
  if (!navigated && isTabLoading(currentAfter)) {
    // Slow-TTFB servers (>2.5s before response headers) keep tab.url on the old
    // page while Chrome is actively navigating. Give one bounded extra window
    // before capturing so working clicks are not reported as NO VISIBLE CHANGE.
    await waitForTabComplete(tab.id, windowId, 2_500)
    currentAfter = await chrome.tabs.get(tab.id).catch(() => currentAfter)
    navigated = (currentAfter?.url ?? '') !== beforeUrl
  }
  const navigationPending = !navigated && isTabLoading(currentAfter)
  const pendingUrl = navigationPending && typeof currentAfter?.pendingUrl === 'string' && currentAfter.pendingUrl.length > 0
    ? currentAfter.pendingUrl
    : undefined
  const pendingNavigation = result.pendingNavigation === true
  const baseChanged = navigationPending ? null : (pendingNavigation ? navigated : result.changed === true)
  const canvasUnmeasured = layoutBaseline?.surfaces?.some(surface => surface.kind === 'canvas') === true
  const signals = Array.isArray(result.signals) ? result.signals : []
  if (batchDepth > 0) {
    const inner = {
      changed: baseChanged === false && canvasUnmeasured ? null : baseChanged,
      signals,
      clicked: result.clicked,
      navigated,
      ...(navigationPending ? { navigationPending: true, ...(pendingUrl ? { pendingUrl } : {}) } : {}),
      scrolledIntoView,
      ...(clickScroll ? { scroll: clickScroll } : {}),
      ...(reResolved ? { reResolved } : {}),
      ...(repeat > 1 ? { clicksCompleted, repeatRequested: repeat, ...(repeatStoppedReason ? { repeatStoppedReason } : {}) } : {}),
      ...(Array.isArray(result.newText) ? { newText: result.newText } : {}),
    }
    inner._actionEvidence = await finishActionExpect(expectSession, tab, inner)
    if (expectSession.expectation) inner.expect = expectSession.expectation
    return inner
  }
  let activeTab = await getActiveTab(windowId).catch(() => tab)
  const openedNewTab = activeTab?.id !== undefined && activeTab.id !== tab.id
  if (openedNewTab && (activeTab.status === 'loading' || isProtectedUrl(activeTab.url))) {
    activeTab = await waitForNewTabTransition(activeTab, windowId, 2_500)
  }
  const clickNavigated = navigated || openedNewTab
  if (expectSession.expectation?.pixel_changed !== true) {
    viewMode = resolveCanvasActionView(activeTab, requestedViewArg, { op: 'click', target, navigated: clickNavigated })
  }
  const storedBefore = lastViewByTab.get(activeTab.id)
  const __beforeView = performance.now()
  const { payload, mode } = await buildActionView(activeTab, settings, viewMode, { changed: openedNewTab ? true : baseChanged, signals, layoutBaseline })
  const viewMs = Math.round(performance.now() - __beforeView)
  const initialChanged = navigationPending && !openedNewTab
    ? null
    : mode === 'full' && pendingNavigation
      ? clickNavigated || (payload.tab?.title ?? '') !== (tab.title ?? '')
      : (payload.changed ?? (openedNewTab ? true : baseChanged))
  const initialSignals = mode === 'full'
    ? signals
    : (Array.isArray(payload.signals) ? payload.signals : [])
  const afterView = lastViewByTab.get(activeTab.id)
  const afterLabels = Array.isArray(payload.labels) ? payload.labels : afterView?.labels
  const fullActionShift = mode === 'full' && layoutBaseline !== undefined && afterView !== undefined
    ? deriveLayoutShiftOutcome(layoutBaseline, afterView)
    : undefined
  const reconciled = reconcileClickViewChange({
    changed: initialChanged,
    signals: initialSignals,
    pendingNavigation,
    navigated: clickNavigated,
    beforeLabels: storedBefore?.labels,
    afterLabels,
    labelsDelta: payload.labelsDelta,
    layoutChanged: fullActionShift?.layoutChanged === true,
  })
  const stillNavigationPending = navigationPending && !clickNavigated
  const changed = stillNavigationPending
    ? null
    : (reconciled.changed === false && canvasUnmeasured ? null : reconciled.changed)
  // Keep the page-scroll metadata from the view and add the click's own scroll
  // delta, so the provider can report fromY/toY/dy without losing y/maxY/atTop.
  const resultScroll = clickScroll
    ? { ...(payload?.scroll && typeof payload.scroll === 'object' ? payload.scroll : {}), ...clickScroll }
    : undefined
  const reportedSignals = reconciled.signals
  const finalResult = {
    ...payload,
    op: 'click',
    clicked: result.clicked,
    changed,
    signals: reportedSignals,
    navigated: clickNavigated,
    ...(stillNavigationPending ? { navigationPending: true, ...(pendingUrl ? { pendingUrl } : {}) } : {}),
    ...(resultScroll ? { scroll: resultScroll } : {}),
    scrolledIntoView,
    ...(reResolved ? { reResolved } : {}),
    ...(repeat > 1 ? { clicksCompleted, repeatRequested: repeat, ...(repeatStoppedReason ? { repeatStoppedReason } : {}) } : {}),
    clickMs: Math.round(performance.now() - started),
    clickTimings: {
      ...result.timings,
      lookupMs: Math.round(__afterLookup - started),
      runTabMs: Math.round(__afterClick - __afterLookup),
      sleepMs: Math.round(__afterTabGet - __afterClick),
      waitMs: Math.round(__afterWait - __afterTabGet),
      ...(lateModal?.lateModal ? { lateModal: lateModal.lateModal, lateModalWaitMs: lateModal.waitedMs } : {}),
      snapshotMs: viewMs,
      tabStatus: current?.status,
    },
    ...(Array.isArray(result.newText) ? { newText: result.newText } : {}),
  }
  finalResult._actionEvidence = await finishActionExpect(expectSession, activeTab, finalResult, { pixelAfter: payload })
  if (expectSession.expectation) finalResult.expect = expectSession.expectation
  return finalResult
}

/**
 * Hover a labelled element and return the resulting view.
 * @param {import('./protocol.js').Settings} settings
 * @param {Record<string, any>} args
 */
async function hover(settings, args) {
  const label = Number(args.label)
  if (!Number.isSafeInteger(label) || label <= 0) {
    throw new BrowserError('BAD_LABEL', 'label must be a positive integer shown on the current view')
  }
  const viewMode = parseViewArg(args, 'auto')
  const windowId = await getWindowId()
  const tab = await getActiveTab(windowId)
  assertCapturable(tab)
  const pageUrl = tab.url ?? ''
  const target = resolveLabelTarget(tab, label)
  if (!target) throw await decorateStaleLabelError(tab, missingLabelError(tab, label))
  let staleRecovery
  let effectiveTarget = target
  const runHoverProbe = async (labelTarget, dispatch) => {
    const probeArgs = dispatch ? [labelTarget.localId] : [labelTarget.localId, { dispatch: false }]
    let result = await runInFrame(tab.id, labelTarget.frameId, hoverLabelled, probeArgs, 3_000)
    // Recover a re-rendered target once by its recorded signature; a failed
    // recovery keeps the original stale-label error.
    if (!staleRecovery && result?.ok === false && isRecoverableLabelCode(result.code)) {
      staleRecovery = await recoverStaleLabel(tab, labelTarget, pageUrl)
      if (staleRecovery.recovered) {
        effectiveTarget = staleRecovery.recovered
        const retried = await runInFrame(
          tab.id,
          staleRecovery.recovered.frameId,
          hoverLabelled,
          dispatch ? [staleRecovery.recovered.localId] : [staleRecovery.recovered.localId, { dispatch: false }],
          3_000,
        ).catch(() => undefined)
        if (retried?.ok === true) result = retried
      }
    }
    return result
  }

  let hovered
  let dispatchedTrusted = false
  let needSyntheticFallback = false
  try {
    await withDebugger(tab.id, async () => {
      hovered = await runHoverProbe(effectiveTarget, false)
      if (!hovered || typeof hovered !== 'object' || hovered.ok === false || hovered.prepared !== true || !hovered.point) {
        return
      }
      let topX = hovered.point.x
      let topY = hovered.point.y
      if (effectiveTarget.frameId !== 0) {
        const frames = await listRoleClickFrames(tab.id).catch(() => [])
        const frame = frames.find(item => item.frameId === effectiveTarget.frameId)
        if (!Number.isFinite(frame?.viewportX) || !Number.isFinite(frame?.viewportY)) {
          needSyntheticFallback = true
          return
        }
        topX += frame.viewportX
        topY += frame.viewportY
      }
      void agentCursor.moveTo(tab.id, topX, topY, { maxMs: 140 })
      await chrome.debugger.sendCommand({ tabId: tab.id }, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved', x: topX, y: topY, button: 'none', clickCount: 0, modifiers: heldModifierMask(tab.id),
      })
      dispatchedTrusted = true
      await pauseInTab(tab.id, 220)
    })
  } catch (error) {
    if (error?.code === 'DIALOG_PENDING' || dispatchedTrusted) throw error
    if (error?.code !== 'DEBUGGER_BUSY' && error?.code !== 'DEBUGGER_FAILED') throw error
    needSyntheticFallback = true
  }
  if (needSyntheticFallback) {
    await glideToLabel(tab, effectiveTarget)
    hovered = await runHoverProbe(effectiveTarget, true)
  }
  if (!hovered || typeof hovered !== 'object') {
    throw await decorateStaleLabelError(tab, new BrowserError('HOVER_FAILED', 'Hover produced no result; the target frame may have changed mid-hover. Take a fresh view before trying again.'))
  }
  if (hovered.ok === false) throw new BrowserError(hovered.code ?? 'HOVER_FAILED', hovered.message ?? 'Could not hover')
  if (hovered.scroll && Number.isFinite(Number(hovered.scroll.dy)) && Math.round(Number(hovered.scroll.dy)) !== 0) {
    const storedView = lastViewByTab.get(tab.id)
    if (storedView) delete storedView.image
  }
  const reResolved = staleRecovery?.recovered && staleRecovery.recovered.label !== label
    ? { from: label, to: staleRecovery.recovered.label, ...staleRecovery.recovered.signature }
    : undefined
  await pauseInTab(tab.id, 80)
  if (batchDepth > 0) {
    const stored = lastViewByTab.get(tab.id)
    const metrics = await runInTab(tab.id, pageMetrics, [])
    const derived = deriveFingerprintOutcome(stored, metrics)
    return {
      changed: derived.changed,
      signals: derived.signals,
      hovered: hovered.hovered,
      ...(reResolved ? { reResolved } : {}),
      ...deriveLayoutShiftOutcome(stored, metrics),
    }
  }
  const activeTab = await getActiveTab(windowId).catch(() => tab)
  let view = await buildActionView(activeTab, settings, viewMode, {
    derive: ({ stored, metrics, delta }) => delta
      ? deriveLabelDeltaOutcome(delta)
      : deriveFingerprintOutcome(stored, metrics),
  })
  if (viewMode === 'auto' && view.mode === 'compact' && view.payload.labelsDelta?.addedCount > 0) {
    view = await buildActionView(activeTab, settings, 'full')
  }
  return { ...view.payload, op: 'hover', hovered: hovered.hovered, ...(reResolved ? { reResolved } : {}) }
}

/**
 * Choose an option on a labelled select and return the resulting view.
 * @param {import('./protocol.js').Settings} settings
 * @param {Record<string, any>} args
 */
async function selectOptionOp(settings, args) {
  const label = Number(args.label)
  if (!Number.isSafeInteger(label) || label <= 0) {
    throw new BrowserError('BAD_LABEL', 'label must be a positive integer shown on the current view')
  }
  const viewMode = parseViewArg(args, 'auto')
  const windowId = await getWindowId()
  const tab = await getActiveTab(windowId)
  assertCapturable(tab)
  const target = resolveLabelTarget(tab, label)
  if (!target) throw await decorateStaleLabelError(tab, missingLabelError(tab, label))
  const picked = await runInFrame(tab.id, target.frameId, selectOption, [target.localId, String(args.option ?? '')], 3_000)
  if (!picked || typeof picked !== 'object') {
    throw await decorateStaleLabelError(tab, new BrowserError('SELECT_FAILED', 'Selecting the option produced no result; the target frame may have changed. Take a fresh view before trying again.'))
  }
  if (picked.ok === false) throw new BrowserError(picked.code ?? 'SELECT_FAILED', picked.message ?? 'Could not select the option')
  await pauseInTab(tab.id, 90)
  const changed = String(picked.previousValue ?? '') !== String(picked.selected?.value ?? '')
  const signals = changed ? ['value-changed'] : []
  if (batchDepth > 0) {
    return { changed, signals, selected: picked.selected, selectedIndex: picked.selectedIndex }
  }
  const activeTab = await getActiveTab(windowId).catch(() => tab)
  const { payload } = await buildActionView(activeTab, settings, viewMode, {
    changed,
    signals,
    derive: () => ({ changed, signals }),
  })
  return { ...payload, op: 'select_option', selected: picked.selected, selectedIndex: picked.selectedIndex }
}

export { labelPage as labelElements, clickLabelled as clickElementByLabel, hoverLabelled }

/** @param {unknown} error */
function isDebuggerBusy(error) {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'DEBUGGER_BUSY')
}

/**
 * Validate type arguments.
 * @param {Record<string, any>} args
 * @returns {{text: string, mode: 'replace'|'append', label: number|undefined, submit: boolean}}
 */
function parseTypeArgs(args) {
  if (typeof args.text !== 'string' || args.text.length > 20_000) {
    throw new BrowserError('BAD_TEXT', 'text must be a string of at most 20000 characters')
  }
  let mode = 'replace'
  if (args.mode !== undefined) {
    if (args.mode !== 'replace' && args.mode !== 'append') {
      throw new BrowserError('BAD_MODE', "mode must be 'replace' or 'append'")
    }
    mode = args.mode
  }
  let label
  if (args.label !== undefined && args.label !== null) {
    const value = Number(args.label)
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new BrowserError('BAD_LABEL', 'label must be a positive integer from the current view')
    }
    label = value
  }
  if (args.submit === true && confirmGuardActive) {
    throw new BrowserError('CONFIRMATION_REQUIRED', 'submit:true would submit the form, and the user\'s "ask before submitting, sending, paying, or deleting" setting is on. Nothing was typed. Type without submit, then call agent_request_confirmation and end your turn.')
  }
  return { text: args.text, mode, label, submit: args.submit === true }
}

const KEY_SPEC_A = { key: 'a', code: 'KeyA', keyCode: 65 }

/**
 * Normalize text read from a contenteditable host by stripping zero-width
 * scaffolding (e.g. Slate's \uFEFF / \u200B), normalizing CRLF/CR to LF, and
 * treating bare empty-editor newlines or an inline Slate placeholder as empty.
 * Pure helper; exported for unit tests.
 * @param {unknown} raw
 * @param {string} [placeholderText]
 */
export function normalizeEditableText(raw, placeholderText = '') {
  const cleaned = String(raw ?? '').replace(/[\u200B\u200C\u200D\uFEFF]/gu, '').replace(/\r\n?/gu, '\n')
  if (/^\n+$/u.test(cleaned)) return ''
  const ph = String(placeholderText ?? '').replace(/[\u200B\u200C\u200D\uFEFF]/gu, '').trim()
  if (ph.length > 0 && cleaned.trim() === ph) return ''
  return cleaned
}

/**
 * Split text into line segments for trusted CDP typing so line breaks are
 * dispatched as Shift+Enter rather than raw \n inside Input.insertText (which
 * rich-text frameworks like Slate/Lexical/ProseMirror swallow or mis-handle)
 * or bare Enter (which submits chat composers). Pure helper; exported for tests.
 * @param {string} text
 * @returns {string[]}
 */
export function splitTextForTrustedInput(text) {
  const str = String(text ?? '')
  if (str.length === 0) return []
  return str.replace(/\r\n?/gu, '\n').split('\n')
}

/**
 * True when running on macOS, so select-all and move-to-end shortcuts use Meta
 * alongside Blink's editing commands instead of Ctrl.
 * @param {string} [platform]
 */
export function isMacPlatform(platform) {
  const value = typeof platform === 'string'
    ? platform
    : (typeof navigator === 'object' ? (navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '') : '')
  return /mac/iu.test(value)
}

/** Dispatch trusted Select All (Ctrl+A / Cmd+A with Blink selectAll command). */
async function dispatchTrustedSelectAll(tabId) {
  const mask = isMacPlatform() ? MODIFIER_BITS.meta : MODIFIER_BITS.ctrl
  await dispatchTrustedKey(tabId, KEY_SPEC_A, mask, ['selectAll'])
}

/** Dispatch trusted Move to End of Document (Ctrl+End / Cmd+ArrowDown). */
async function dispatchTrustedMoveToEnd(tabId) {
  if (isMacPlatform()) {
    await dispatchTrustedKey(tabId, KEY_SPECS.ArrowDown, MODIFIER_BITS.meta, ['moveToEndOfDocument'])
  } else {
    await dispatchTrustedKey(tabId, KEY_SPECS.End, MODIFIER_BITS.ctrl, ['moveToEndOfDocument'])
  }
}

/**
 * Dispatch text through CDP inside an active withDebugger session. When
 * multilineKey is 'shift-enter' (default for real DOM editors), newlines are
 * sent as trusted Shift+Enter between per-line Input.insertText calls so rich
 * editors (Slate, Lexical, ProseMirror, Draft.js, Quill) insert line breaks
 * cleanly without triggering Enter-to-send.
 * @param {number} tabId
 * @param {string} text
 * @param {{multilineKey?: 'shift-enter'|'raw', onInput?: () => void}} [options]
 */
async function dispatchTrustedText(tabId, text, { multilineKey = 'shift-enter', onInput } = {}) {
  if (typeof text !== 'string' || text.length === 0) return
  const signal = activeCommandSignal
  let inputStarted = false
  const noteInput = () => {
    inputStarted = true
    onInput?.()
  }
  const insert = async value => {
    assertCommandActive(signal)
    noteInput()
    await chrome.debugger.sendCommand({ tabId }, 'Input.insertText', { text: value })
    assertCommandActive(signal)
  }
  try {
    if (multilineKey === 'shift-enter' && /[\r\n]/u.test(text)) {
      const lines = splitTextForTrustedInput(text)
      for (let index = 0; index < lines.length; index += 1) {
        if (index > 0) {
          await dispatchTrustedKey(tabId, KEY_SPECS.Enter, MODIFIER_BITS.shift, undefined, { onInput: noteInput })
          assertCommandActive(signal)
        }
        if (lines[index].length > 0) await insert(lines[index])
      }
      return
    }
    await insert(text)
  } catch (error) {
    // A rejected CDP call or a later cancelled line cannot prove text missed.
    if (inputStarted) error.mutationPossible = true
    throw error
  }
}

/** Trusted plain-field input with one real final validation key or bounded per-character keys. */
async function dispatchTrustedPlainText(tabId, text, { singleLine = false, autocomplete = false, replaceSelection = false, moveToEnd = false, onInput } = {}) {
  if (singleLine && /[\r\n]/u.test(text)) {
    throw new BrowserError('BAD_TEXT', 'A single-line input cannot hold a newline. No input was dispatched; use a textarea or remove the line break.')
  }
  if (!singleLine) {
    await dispatchTrustedText(tabId, text, { multilineKey: 'shift-enter', onInput })
    return { keyEvents: false, perCharacter: false }
  }
  const plan = planPlainTextInput(text, { autocomplete })
  if (replaceSelection) await dispatchTrustedSelectAll(tabId)
  else if (moveToEnd && text.length > 0) await dispatchTrustedKey(tabId, KEY_SPECS.End, 0, undefined, { onInput })
  if (text.length === 0) {
    if (replaceSelection) await dispatchTrustedKey(tabId, KEY_SPECS.Backspace, 0, undefined, { onInput })
    return { keyEvents: false, perCharacter: false }
  }
  if (plan.bulk) await dispatchTrustedText(tabId, plan.bulk, { multilineKey: 'raw', onInput })
  for (const char of plan.characters) {
    const found = keyCharEntry(char)
    const text = plan.finalValidationOnly === true ? '' : char
    const spec = found
      ? { key: found.entry.key, code: found.entry.code, keyCode: found.entry.keyCode, text }
      : { key: char, code: '', keyCode: 0, text }
    const mask = found?.entry.needsShift === true ? MODIFIER_BITS.shift : 0
    await dispatchTrustedKey(tabId, spec, mask, undefined, { onInput })
  }
  return {
    keyEvents: plan.characters.length > 0,
    perCharacter: autocomplete && text.length > 0 && text.length <= 80,
    atomicInsert: plan.finalValidationOnly === true,
  }
}

/**
 * Universal trusted typing pipeline for contenteditable hosts (Slate/Discord,
 * Lexical/WhatsApp/Reddit, ProseMirror/ChatGPT/Claude/Notion, Draft.js/X,
 * Quill/Slack, plain contenteditable): trusted click/focus, framework-safe
 * select-all+Backspace or move-to-end, and per-line Input.insertText +
 * Shift+Enter inside one debugger session.
 * @param {number} tabId
 * @param {{frameId: number, localId: number}} target
 * @param {{text: string, mode: 'replace'|'append'}} request
 * @param {{point?: {x: number, y: number}|null, hasContent?: boolean, fallbackResolve?: boolean}} prep
 */
async function dispatchTrustedContentEditableInput(tabId, target, request, prep) {
  let topX = prep?.point?.x
  let topY = prep?.point?.y
  if (Number.isFinite(topX) && Number.isFinite(topY) && target.frameId !== 0) {
    const frames = await listRoleClickFrames(tabId).catch(() => [])
    const frame = frames.find(item => item.frameId === target.frameId)
    if (Number.isFinite(frame?.viewportX) && Number.isFinite(frame?.viewportY)) {
      topX += frame.viewportX
      topY += frame.viewportY
    } else {
      topX = undefined
      topY = undefined
    }
  }
  await withDebugger(tabId, async () => {
    if (Number.isFinite(topX) && Number.isFinite(topY)) {
      await trustedClick(tabId, topX, topY)
    }
    let focusState
    try {
      focusState = await runInFrame(tabId, target.frameId, ensureEditableFocus, [target.localId, prep?.fallbackResolve === true], 3_000)
    } catch {
      focusState = undefined
    }
    if (!focusState?.ok) {
      throw new BrowserError(
        focusState?.code ?? 'TYPE_FAILED',
        focusState?.message ?? 'The rich-text editor could not be focused for typing. Take a fresh view and try again.',
      )
    }
    if (focusState.focused !== true) {
      throw new BrowserError('TYPE_FAILED', 'Could not focus this rich-text editor for trusted input; nothing was typed. Click the field directly or dismiss any covering dialog first.')
    }
    const hasContent = focusState.hasContent === true
    if (request.mode === 'replace') {
      if (hasContent) {
        await dispatchTrustedSelectAll(tabId)
        await runInFrame(tabId, target.frameId, waitEditableFrame, [], 500).catch(() => {})
        await dispatchTrustedKey(tabId, KEY_SPECS.Backspace, 0)
        await runInFrame(tabId, target.frameId, waitEditableFrame, [], 500).catch(() => {})
      }
    } else if (request.mode === 'append' && hasContent) {
      await dispatchTrustedMoveToEnd(tabId)
      await runInFrame(tabId, target.frameId, waitEditableFrame, [], 500).catch(() => {})
    }
    if (request.text.length > 0) {
      await dispatchTrustedText(tabId, request.text, { multilineKey: 'shift-enter' })
    }
  })
  await settleAfterInput(tabId, undefined)
}

/**
 * Trusted typing for a labelled field: always used for contenteditable hosts
 * (where document.execCommand bypasses beforeinput and desynchronizes Slate,
 * Lexical, ProseMirror, Draft.js, etc.), for plain single-line inputs, and as
 * fallback when a textarea rejects the native value setter.
 * @param {number} tabId
 * @param {{frameId: number, localId: number}} target
 * @param {{text: string, mode: 'replace'|'append'}} request
 * @param {Record<string, any>} domResult
 */
async function trustedTypeIntoLabel(tabId, target, request, domResult) {
  if (domResult.contentEditable === true) {
    await dispatchTrustedContentEditableInput(tabId, target, request, {
      point: domResult.point,
      hasContent: domResult.hasContent,
      fallbackResolve: false,
    })
    let read
    try {
      read = await runInFrame(tabId, target.frameId, readLabelledField, [target.localId], 3_000)
    } catch {
      read = undefined
    }
    return {
      method: 'trusted',
      domVerified: read?.ok === true,
      isPassword: false,
      beforeChars: domResult.beforeChars ?? 0,
      beforePreview: domResult.beforePreview ?? '',
      afterChars: read?.chars ?? domResult.afterChars ?? 0,
      valuePreview: read?.preview ?? domResult.valuePreview ?? '',
    }
  }
  let prepared
  try {
    prepared = await runInFrame(tabId, target.frameId, prepareLabelledTyping, [target.localId, request.mode], 3_000)
  } catch (error) {
    if (error?.code === 'COMMAND_ABORTED') throw error
    prepared = undefined
  }
  if (!prepared?.ok) {
    throw new BrowserError(prepared?.code ?? 'TYPE_FAILED', prepared?.message ?? 'The field could not be prepared for trusted typing; nothing was typed.')
  }
  if (prepared.focused === false) {
    throw new BrowserError('TYPE_FAILED', 'The field did not retain focus for trusted typing; nothing was typed. Take a fresh view and dismiss any covering dialog.')
  }
  const expectedInputText = prepared.singleLine === true ? request.text : request.text.replace(/\r\n?/gu, '\n')
  const expected = prepared.isPassword
    ? { chars: request.mode === 'append' ? prepared.beforeChars + request.text.length : request.text.length }
    : { value: (request.mode === 'append' ? prepared.beforeValue ?? '' : '') + expectedInputText, chars: (request.mode === 'append' ? prepared.beforeChars : 0) + expectedInputText.length }
  let inputStarted = false
  const onInput = () => { inputStarted = true }
  let dispatch
  try {
    await withDebugger(tabId, async () => {
      dispatch = await dispatchTrustedPlainText(tabId, request.text, {
        singleLine: prepared.singleLine === true,
        autocomplete: prepared.autocomplete === true,
        replaceSelection: request.mode === 'replace' && prepared.singleLine === true,
        moveToEnd: request.mode === 'append' && prepared.singleLine === true,
        onInput,
      })
    })
  } catch (error) {
    if (inputStarted) error.mutationPossible = true
    // Only a clean attachment failure can use the native value fallback. A
    // possibly delivered key, a failed release, or cancellation is never replayed.
    if (error?.code !== 'DEBUGGER_FAILED' || error.mutationPossible === true || error.dispatch !== undefined) throw error
    if (prepared.singleLine === true) {
      const fallback = await runInFrame(tabId, target.frameId, setLabelledPlainValue, [target.localId, request.text, request.mode], 3_000)
      if (fallback?.ok === false) throw new BrowserError(fallback.code ?? 'TYPE_FAILED', fallback.message ?? 'The native value fallback failed.')
      if (fallback?.verified !== true) throw typeVerificationError(fallback?.valuePreview)
      return { method: 'dom', keyEvents: false, ...fallback }
    }
    if (domResult.verified !== true) throw typeVerificationError(domResult.valuePreview)
    return { method: 'dom', keyEvents: false, ...domResult }
  }
  await settleAfterInput(tabId, undefined)
  const readback = () => runInFrame(tabId, target.frameId, readLabelledField, [target.localId, expected], 3_000)
  let read = await readback().catch(() => undefined)
  if (!read?.ok) {
    const error = new BrowserError('VERIFY_FAILED', 'The field could not be read after trusted typing. The input may have landed, but it is unverified; Enter was not pressed.')
    error.mutationPossible = true
    throw error
  }
  let atomicRecovered = false
  if (read.matchesExpected === false && request.mode === 'replace' && prepared.singleLine === true) {
    await withDebugger(tabId, async () => {
      await dispatchTrustedSelectAll(tabId)
      await dispatchTrustedText(tabId, request.text, { multilineKey: 'raw', onInput })
    })
    atomicRecovered = true
    await settleAfterInput(tabId, undefined)
    read = await readback().catch(() => undefined)
  }
  if (read?.matchesExpected !== true) throw typeVerificationError(read?.preview)
  return {
    method: 'trusted',
    keyEvents: dispatch?.keyEvents === true,
    perCharacter: dispatch?.perCharacter === true,
    atomicInsert: dispatch?.atomicInsert === true,
    atomicRecovered,
    domVerified: true,
    isPassword: prepared.isPassword === true,
    beforeChars: prepared.beforeChars ?? 0,
    beforePreview: prepared.beforePreview ?? '',
    afterChars: read.chars,
    valuePreview: read.preview,
  }
}

/**
 * Error message when unlabelled append or empty-text clearing is requested on
 * a known canvas editor URL. Explicitly states that Google Docs canvas
 * Input.insertText inserts at the caret and does NOT replace an active
 * selection, so callers know to press Delete/Backspace first if replacing one.
 * Pure helper; exported for unit tests.
 * @param {string} canvasEditor
 */
export function canvasTypeUnsupportedMessage(canvasEditor) {
  if (canvasEditor === 'Google Docs') {
    return 'Google Docs unlabelled typing inserts at the caret and does NOT replace an active canvas selection (press Delete or Backspace first if replacing a selection, e.g. in Suggesting mode or manual canvas edits). Append and empty-text clearing are not verifiable here; use a labelled field or browser_docs_replace instead.'
  }
  return `${canvasEditor} unlabelled typing inserts at the caret (it may not replace an active canvas selection; press Delete or Backspace first if replacing a selection). Append and empty-text clearing are not verifiable here; use a labelled field, or select the intended range and use Backspace/Delete in a separate action.`
}

/** Longest text sent as per-character key events in confirmed Docs equation mode. */
export const EQUATION_KEYS_MAX_CHARS = 500

/**
 * The equation toolbar stays visible outside equations. The recorded Docs UI
 * enables all five symbol controls in equation mode and disables them in normal
 * text. Require that contextual signal AND focus on Docs' input proxy. Missing,
 * mixed, duplicate or unmeasurable controls fail closed to ordinary insertText.
 * Self-contained page function; exported for unit tests.
 * @returns {{active: boolean, found: string[]}}
 */
export function equationToolbarActivePage() {
  const wanted = ['greek letters', 'miscellaneous operations', 'relations', 'math operations', 'arrows']
  const found = new Set()
  try {
    if (!document.activeElement?.matches?.('iframe.docs-texteventtarget-iframe')) return { active: false, found: [] }
    for (const el of document.querySelectorAll('[aria-label],[data-tooltip],[title]')) {
      const raw = el.getAttribute('aria-label') ?? el.getAttribute('data-tooltip') ?? el.getAttribute('title') ?? ''
      const name = String(raw).replace(/\s*\([^)]*\)\s*$/u, '').trim().toLowerCase()
      if (!wanted.includes(name)) continue
      const rect = el.getBoundingClientRect?.()
      if (!rect || rect.width < 4 || rect.height < 4) continue
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null
      if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) continue
      const ariaDisabled = el.getAttribute('aria-disabled')
      const disabled = el.disabled === true || ariaDisabled === 'true' || el.matches(':disabled')
      const knownEnabled = ariaDisabled === 'false' || (ariaDisabled === null && el.disabled === false)
      if (disabled || !knownEnabled || found.has(name)) return { active: false, found: [...found] }
      found.add(name)
    }
  } catch {
    return { active: false, found: [] }
  }
  return { active: found.size === wanted.length, found: [...found] }
}

/**
 * Plan per-character key events for confirmed Docs equation input.
 * Printable ASCII uses its physical key (shifted symbols
 * such as ^ carry the Shift modifier); other printable characters are sent as
 * key events that carry their text; line breaks are Enter and tabs are Tab.
 * Throws before any input is sent for text that is too long or has other
 * control characters. Pure; exported for unit tests.
 * @param {string} text
 * @returns {Array<{spec: {key: string, code: string, keyCode: number, text?: string}, mask: number}>}
 */
export function planEquationKeys(text) {
  const chars = Array.from(String(text ?? ''))
  if (chars.length > EQUATION_KEYS_MAX_CHARS) {
    throw new BrowserError('EQUATION_TYPE_TOO_LONG', `In equation mode text is sent one key at a time; ${chars.length} characters is over the ${EQUATION_KEYS_MAX_CHARS}-character limit. Type it in shorter pieces.`)
  }
  const steps = []
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index]
    if (char === '\r' || char === '\n') {
      if (char === '\r' && chars[index + 1] === '\n') index += 1
      steps.push({ spec: KEY_SPECS.Enter, mask: 0 })
      continue
    }
    if (char === '\t') {
      steps.push({ spec: KEY_SPECS.Tab, mask: 0 })
      continue
    }
    if (/[\u0000-\u001f\u007f]/u.test(char)) {
      throw new BrowserError('EQUATION_TYPE_UNSUPPORTED_CHAR', `Control character U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')} cannot be typed in equation mode.`)
    }
    const found = keyCharEntry(char)
    steps.push(found
      ? {
          spec: { key: found.entry.key, code: found.entry.code, keyCode: found.entry.keyCode, text: char },
          mask: found.entry.needsShift === true ? MODIFIER_BITS.shift : 0,
        }
      : { spec: { key: char, code: '', keyCode: 0, text: char }, mask: 0 })
  }
  return steps
}

/** True only with enabled equation controls and Docs input focus; probe failure means "no". */
async function equationToolbarActive(tabId) {
  try {
    const result = await runInTab(tabId, equationToolbarActivePage, [], 1_500)
    return result?.active === true
  } catch {
    return false
  }
}

/**
 * Label-less trusted typing: Input.insertText goes to whatever already has
 * focus. On a canvas-editor URL, first check whether focus is actually on a
 * real visible DOM input/textarea/contenteditable (such as Docs' Alt+/ menu
 * search combobox, Ctrl+K link input, Find bar, or Rename field); if so, run
 * the normal DOM-measurable verification path and report actual valuePreview
 * and changed. Only take the unverified canvas path when focus is on the canvas
 * / hidden event-target iframe (e.g. .docs-texteventtarget-iframe). That path
 * sends one Input.insertText string, except with confirmed Google Docs equation
 * input context: Docs applies equation shortcuts (such as ^ for a
 * superscript) only to real key events, so the text is sent one key at a time.
 * @param {number} tabId
 * @param {{text: string}} request
 * @param {string|undefined} canvasEditor
 */
async function trustedTypeIntoFocus(tabId, request, canvasEditor) {
  let probeFrames
  let before
  try {
    probeFrames = await runInAllFrames(tabId, contentProbePage, ['start', Boolean(canvasEditor)], 2_500)
    before = summarizeContentProbe(probeFrames)
  } catch {
    probeFrames = undefined
    before = undefined
  }
  if (canvasEditor && !isRealDomEditableFocus(before?.focus)) {
    const anyObserving = Array.isArray(probeFrames) && probeFrames.some(frame => frame?.result?.observing === true)
    if (anyObserving) await runInAllFrames(tabId, contentProbePage, ['end'], 1_000).catch(() => {})
    let equationKeys = false
    await withDebugger(tabId, async () => {
      equationKeys = canvasEditor === 'Google Docs' && await equationToolbarActive(tabId)
      const keyPlan = equationKeys ? planEquationKeys(request.text) : undefined
      if (!keyPlan) {
        await chrome.debugger.sendCommand({ tabId }, 'Input.insertText', { text: request.text })
        return
      }
      for (const step of keyPlan) await dispatchTrustedKey(tabId, step.spec, step.mask)
    })
    await settleAfterInput(tabId, undefined)
    return {
      method: 'trusted',
      beforeChars: 0,
      beforePreview: '',
      afterChars: 0,
      valuePreview: undefined,
      verdict: {
        changed: null,
        charsAdded: null,
        measured: 'none',
        canvasEditor: true,
        canvasEditorName: canvasEditor,
        ...(equationKeys ? { equationKeys: true } : {}),
        fieldChanged: null,
        pageChanged: null,
        targetKind: 'canvas',
      },
    }
  }
  const singleLine = before?.focus?.singleLine === true
  let dispatch
  try {
    await withDebugger(tabId, async () => {
      dispatch = await dispatchTrustedPlainText(tabId, request.text, {
        singleLine,
        autocomplete: before?.focus?.autocomplete === true,
      })
    })
  } catch (error) {
    // Never leave a MutationObserver running in every frame of the page.
    if (before) await runInAllFrames(tabId, contentProbePage, ['end'], 1_000).catch(() => {})
    throw error
  }
  await settleAfterInput(tabId, undefined)
  let after
  try {
    after = summarizeContentProbe(await runInAllFrames(tabId, contentProbePage, ['end', false, { text: request.text }], 2_500))
  } catch {
    after = undefined
  }
  let atomicRecovered = false
  const recoveryValue = after?.recoveryValue
  if (singleLine && after?.focus?.matchesExpected === false && typeof recoveryValue === 'string'
    && after.focus.measurable === true && after.focus.identity === before.focus.identity
    && after.focus.tag === before.focus.tag && String(after.focus.type ?? '') === String(before.focus.type ?? '')) {
    await withDebugger(tabId, async () => {
      await dispatchTrustedSelectAll(tabId)
      await dispatchTrustedText(tabId, recoveryValue, { multilineKey: 'raw' })
    })
    atomicRecovered = true
    await settleAfterInput(tabId, undefined)
    after = summarizeContentProbe(await runInAllFrames(tabId, contentProbePage, ['verify', false, {
      value: recoveryValue,
      chars: after.expectedChars,
    }], 2_500))
  }
  if (singleLine && after?.focus?.matchesExpected !== true) throw typeVerificationError(after?.focus?.preview)
  const verdict = deriveTypeVerdict(before, after)
  if (canvasEditor && verdict.canvasEditor === true) {
    verdict.canvasEditorName = canvasEditor
  }
  const measurable = verdict.measured === 'field'
  return {
    method: 'trusted',
    keyEvents: dispatch?.keyEvents === true,
    perCharacter: dispatch?.perCharacter === true,
    atomicInsert: dispatch?.atomicInsert === true,
    atomicRecovered,
    isPassword: before?.focus?.isPassword === true || after?.focus?.isPassword === true,
    beforeChars: measurable ? Number(before?.focus?.chars) || 0 : 0,
    beforePreview: measurable ? String(before?.focus?.preview ?? '') : '',
    afterChars: measurable ? Number(after?.focus?.chars) || 0 : 0,
    // A canvas-like editor has no readable value to quote; "value now" must not
    // be printed from the page text of the previous view.
    valuePreview: measurable ? String(after?.focus?.preview ?? '') : undefined,
    verdict,
  }
}

/**
 * Press Enter through the debugger, falling back to synthetic key events.
 * @param {number} tabId
 */
async function pressEnter(tabId) {
  const spec = KEY_SPECS.Enter
  let inputStarted = false
  try {
    await withDebugger(tabId, () => dispatchTrustedKey(tabId, spec, 0, undefined, {
      onInput: () => { inputStarted = true },
    }))
    return true
  } catch (error) {
    if (inputStarted) error.mutationPossible = true
    // Never replay a possibly delivered submit or synthesize around held keys.
    if (error?.code !== 'DEBUGGER_FAILED' || error.mutationPossible === true || error.dispatch !== undefined || heldKeysByTab.has(tabId)) throw error
    await runInTab(tabId, syntheticKeyPage, [spec.key, spec.code, spec.keyCode, 0], 2_000)
    return false
  }
}

/**
 * Window a form submit gets to start navigating before the view is captured.
 * Most submits either navigate within a few hundred milliseconds or never
 * navigate at all (chat composers, AJAX forms), so this is a short poll, not a
 * wait for a navigation that may never come.
 */
const SUBMIT_NAVIGATION_START_MS = 500
/** Bounded wait for a submit-started navigation to finish loading. */
const SUBMIT_NAVIGATION_LOAD_MS = 5_000

/**
 * Give a submitted form a bounded chance to start and finish navigating.
 *
 * `browser_type(..., submit:true)` presses Enter and used to return immediately,
 * so the view was captured while the page was still unloading and the model saw
 * a page it could not act on. This polls briefly for the navigation to begin,
 * then waits a bounded time for it to load. It never claims a navigation that
 * did not happen: a submit that stays on the page returns `navigated:false`, and
 * one that is still loading after the ceiling returns `navigationPending:true`
 * so the caller reports an unverified outcome instead of a stale view.
 * @param {chrome.tabs.Tab} tab
 * @param {number} windowId
 * @param {string} beforeUrl URL the tab had before Enter was pressed
 * @returns {Promise<{navigated: boolean, navigationPending: boolean, waitedMs: number}>}
 */
async function settleAfterSubmit(tab, windowId, beforeUrl) {
  const started = performance.now()
  const startedNavigating = current => current !== undefined && (
    (current.url ?? '') !== beforeUrl
    || current.status === 'loading'
    || (typeof current.pendingUrl === 'string' && current.pendingUrl.length > 0 && current.pendingUrl !== beforeUrl)
  )
  let current = await chrome.tabs.get(tab.id).catch(() => undefined)
  const startDeadline = started + SUBMIT_NAVIGATION_START_MS
  while (!startedNavigating(current) && performance.now() < startDeadline) {
    await sleep(60)
    current = await chrome.tabs.get(tab.id).catch(() => current)
  }
  if (!startedNavigating(current)) {
    return { navigated: false, navigationPending: false, waitedMs: Math.round(performance.now() - started) }
  }
  await waitForTabComplete(tab.id, windowId, SUBMIT_NAVIGATION_LOAD_MS).catch(() => {})
  const after = await chrome.tabs.get(tab.id).catch(() => current)
  const navigated = (after?.url ?? '') !== beforeUrl
  const navigationPending = !navigated && (
    after?.status === 'loading'
    || (typeof after?.pendingUrl === 'string' && after.pendingUrl.length > 0 && after.pendingUrl !== beforeUrl)
  )
  return { navigated, navigationPending, waitedMs: Math.round(performance.now() - started) }
}

/**
 * Type into a field. Plain inputs use trusted key-event typing with exact
 * readback; native pickers use normalized values. Label-less path types into
 * the focused element. Returns a fresh view plus what was typed.
 * @param {import('./protocol.js').Settings} settings
 * @param {Record<string, any>} args
 */
async function typeText(settings, args) {
  const windowId = await getWindowId()
  const tab = await getActiveTab(windowId)
  assertCapturable(tab)
  const request = parseTypeArgs(args)
  const canvasEditor = canvasEditorForUrl(tab.url)
  if (canvasEditor && request.label === undefined && (request.mode === 'append' || request.text.length === 0)) {
    throw new BrowserError('CANVAS_TYPE_UNSUPPORTED', canvasTypeUnsupportedMessage(canvasEditor))
  }
  const expectSession = await startActionExpect('type', args, tab, settings)
  let textTarget
  let effectiveLabel = request.label
  let reResolved
  let outcome
  try {
    if (request.label !== undefined) {
      textTarget = resolveLabelTarget(tab, request.label)
      if (!textTarget) throw await decorateStaleLabelError(tab, missingLabelError(tab, request.label))
      if (expectSession.expectation?.text_landed !== undefined) {
        const before = await readActionLabelledText(tab, textTarget, effectiveLabel, expectSession.expectation.text_landed)
        expectSession.context.expectEvidence.text_landed = { before }
      }
      let domResult
      try {
        domResult = await runInFrame(tab.id, textTarget.frameId, typeLabelled, [textTarget.localId, request.text, request.mode], 5_000)
        // A re-render detaches the element and hands the replacement a new id.
        // typeLabelled refuses before it mutates anything, so the recorded
        // signature may be resolved once against a fresh label pass; an
        // ambiguous or weak signature keeps the original refusal.
        if (domResult && typeof domResult === 'object' && domResult.ok === false && isRecoverableLabelCode(domResult.code)) {
          const recovered = await recoverStaleLabel(tab, textTarget, tab.url ?? '')
          if (recovered.recovered) {
            textTarget = recovered.recovered
            effectiveLabel = recovered.recovered.label
            if (recovered.recovered.label !== request.label) {
              reResolved = { from: request.label, to: recovered.recovered.label, ...recovered.recovered.signature }
            }
            if (expectSession.expectation?.text_landed !== undefined) {
              // The before-evidence was read off the detached element; re-read it
              // on the recovered one so both sides share one scope.
              expectSession.context.expectEvidence.text_landed = {
                before: await readActionLabelledText(tab, textTarget, effectiveLabel, expectSession.expectation.text_landed),
              }
            }
            domResult = await runInFrame(tab.id, textTarget.frameId, typeLabelled, [textTarget.localId, request.text, request.mode], 5_000)
          }
        }
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
        if (code === 'SCRIPT_TIMEOUT') throw new BrowserError('TYPE_TIMEOUT', 'Typing into this field did not complete. Take a fresh view and try again.')
        throw error
      }
      if (!domResult || typeof domResult !== 'object') {
        throw await decorateStaleLabelError(tab, new BrowserError('TYPE_FAILED', 'Typing into this field produced no result; the target frame may have changed. Take a fresh view before trying again.'))
      }
      if (domResult.ok === false) {
        if (domResult.code === 'NOT_EDITABLE') {
          outcome = await trustedTypeIntoFallbackTarget(tab.id, textTarget, request)
        } else {
          const error = new BrowserError(domResult.code ?? 'TYPE_FAILED', domResult.message ?? 'Could not type into this field.')
          throw await decorateStaleLabelError(tab, error, domResult.valuePreview)
        }
      } else if (domResult.nativePicker === true) {
        const normalized = nativeInputValueFor(domResult.type, request.text)
        if (normalized === null) {
          const format = { date: 'YYYY-MM-DD', time: 'HH:MM', month: 'YYYY-MM', 'datetime-local': 'YYYY-MM-DDTHH:MM' }[domResult.type]
          throw new BrowserError('INVALID_NATIVE_VALUE', `The ${domResult.type} input cannot use ${JSON.stringify(request.text)}. Use ${format} or a recognizable date/time; the field was not changed.`)
        }
        const nativeResult = await runInFrame(tab.id, textTarget.frameId, setLabelledNativeValue, [textTarget.localId, normalized], 3_000)
        if (nativeResult?.ok !== true) {
          const error = new BrowserError(nativeResult?.code ?? 'INPUT_VALUE_REJECTED', nativeResult?.message ?? 'The native input rejected the normalized value.')
          if (nativeResult?.code === 'INPUT_VALUE_REJECTED') error.mutationPossible = true
          throw error
        }
        outcome = { method: 'dom', normalized: normalized !== request.text, ...nativeResult }
      } else {
        outcome = domResult.verified
          ? { method: 'dom', ...domResult }
          : await trustedTypeIntoLabel(tab.id, textTarget, request, domResult)
      }
    } else {
      if (expectSession.expectation?.text_landed !== undefined) {
        const before = await readActionFocusedText(tab, expectSession.expectation.text_landed)
        expectSession.context.expectEvidence.text_landed = { before }
      }
      outcome = await trustedTypeIntoFocus(tab.id, request, canvasEditor)
    }
  } catch (error) {
    if (canvasEditor) invalidateCanvasImageBases(tab.id)
    throw error
  }
  if (canvasEditor) invalidateCanvasImageBases(tab.id)
  if (expectSession.expectation?.text_landed !== undefined) {
    const after = request.label !== undefined
      ? await readActionLabelledText(tab, textTarget, effectiveLabel, expectSession.expectation.text_landed)
      : await readActionFocusedText(tab, expectSession.expectation.text_landed)
    expectSession.context.expectEvidence.text_landed.after = after
  }
  let submitted = false
  let submitNavigation
  if (request.submit) {
    const beforeSubmitUrl = tab.url ?? ''
    await pressEnter(tab.id)
    submitted = true
    submitNavigation = await settleAfterSubmit(tab, windowId, beforeSubmitUrl)
    if (submitNavigation.navigated || submitNavigation.navigationPending) {
      // The page the stored image and its coordinate basis belong to is gone or
      // going; keep the labels (the registry checks the URL) but drop the image.
      const stored = lastViewByTab.get(tab.id)
      if (stored) delete stored.image
      imageBasesByTab.delete(tab.id)
    }
  }
  const beforeChars = outcome.beforeChars ?? 0
  const afterChars = outcome.afterChars ?? 0
  const beforePreview = outcome.beforePreview ?? ''
  const valuePreview = outcome.valuePreview
  const verdict = outcome.verdict
  const submitNavigated = submitNavigation?.navigated === true
  const submitPending = submitNavigation?.navigationPending === true
  const measuredChanged = verdict === undefined
    ? afterChars !== beforeChars || valuePreview !== beforePreview
    : verdict.changed
  // A submit that navigated changed the page whatever the field readback says,
  // and one that is still loading cannot be judged at all.
  const changed = submitNavigated ? true : submitPending ? null : measuredChanged
  const signals = submitNavigated ? ['navigation'] : (changed === true ? ['text-changed'] : [])
  const typed = {
    ...(request.label === undefined ? {} : { label: request.label }),
    chars: request.text.length,
    mode: request.mode,
    submitted,
    method: outcome.method,
    ...(outcome.keyEvents === undefined ? {} : { keyEvents: outcome.keyEvents }),
    ...(outcome.perCharacter === true ? { perCharacter: true } : {}),
    ...(outcome.atomicInsert === true ? { atomicInsert: true } : {}),
    ...(outcome.atomicRecovered === true ? { atomicRecovered: true } : {}),
    ...(outcome.normalized === true ? { normalized: true } : {}),
    beforeChars,
    afterChars,
    charsAdded: verdict === undefined ? afterChars - beforeChars : verdict.charsAdded,
    ...(submitNavigation === undefined ? {} : { submitWaitedMs: submitNavigation.waitedMs }),
    ...(verdict === undefined
      ? { valuePreview: valuePreview ?? '' }
      : {
          measured: verdict.measured,
          canvasEditor: verdict.canvasEditor,
          ...(verdict.canvasEditorName ? { canvasEditorName: verdict.canvasEditorName } : {}),
          ...(verdict.equationKeys === true ? { equationKeys: true } : {}),
          pageChanged: verdict.pageChanged,
          ...(verdict.canvasEditor ? { dispatched: true, verified: false } : { verified: changed === true }),
          ...(verdict.focusEditable === false ? { focusEditable: false, targetKind: verdict.targetKind } : {}),
          ...(valuePreview === undefined ? {} : { valuePreview }),
        }),
  }
  if (batchDepth > 0) {
    const inner = { changed, signals, typed, ...(reResolved ? { reResolved } : {}) }
    if (submitNavigated) inner.navigated = true
    if (submitPending) inner.navigationPending = true
    inner._actionEvidence = await finishActionExpect(expectSession, tab, inner)
    if (expectSession.expectation) inner.expect = expectSession.expectation
    return inner
  }
  const activeTab = await getActiveTab(windowId).catch(() => tab)
  const domVerified = request.label !== undefined && (outcome.method === 'dom' || outcome.domVerified === true || outcome.verdict?.measured === 'field')
  const requestedView = resolveCanvasActionView(activeTab, parseViewArg(args, 'auto'), {
    op: 'type',
    labelled: request.label !== undefined,
    domVerified,
  })
  const viewMode = expectSession.expectation?.pixel_changed === true ? 'full' : requestedView
  const { payload } = await buildActionView(activeTab, settings, viewMode, { changed, signals })
  const finalResult = {
    ...payload,
    op: 'type',
    typed,
    changed,
    signals,
    ...(submitNavigated ? { navigated: true } : {}),
    ...(submitPending ? { navigationPending: true } : {}),
    ...(reResolved ? { reResolved } : {}),
  }
  finalResult._actionEvidence = await finishActionExpect(expectSession, activeTab, finalResult, { pixelAfter: payload })
  if (expectSession.expectation) finalResult.expect = expectSession.expectation
  return finalResult
}

/**
 * Normalize a key argument to its printable character entry. Physical code
 * names KeyA / Digit1 are accepted as well.
 * @param {string} raw
 */
function keyCharEntry(raw) {
  let char = raw
  const codeLetter = /^Key([a-zA-Z])$/u.exec(raw)
  if (codeLetter) char = codeLetter[1].toLowerCase()
  const codeDigit = /^Digit([0-9])$/u.exec(raw)
  if (codeDigit) char = codeDigit[1]
  const entry = KEY_CHAR_TABLE[char]
  return entry ? { char, entry } : undefined
}

/**
 * Resolve a bare modifier name (`shift`, `ctrl`, `alt`, `meta`) to its own key
 * data. A modifier carries no text and is the only key that may stay held
 * across calls.
 * @param {string} raw
 * @returns {{key: string, code: string, keyCode: number, bit: number} | undefined}
 */
function modifierKeySpec(raw) {
  return MODIFIER_KEY_SPECS[String(raw ?? '').trim().toLowerCase()]
}

/** @param {number} mask @returns {string[]} modifier names present in a CDP mask */
function modifierNames(mask) {
  const names = []
  if ((mask & MODIFIER_BITS.alt) !== 0) names.push('alt')
  if ((mask & MODIFIER_BITS.ctrl) !== 0) names.push('ctrl')
  if ((mask & MODIFIER_BITS.meta) !== 0) names.push('meta')
  if ((mask & MODIFIER_BITS.shift) !== 0) names.push('shift')
  return names
}

/**
 * The tab/window closers, refused again on the EFFECTIVE mask. The tool layer
 * refuses chords before any bridge traffic, but a modifier held by an earlier
 * action:"down" is not part of the chord the model wrote, so a held ctrl
 * followed by a plain `w` has to be refused here too.
 * @param {number} mask
 * @param {string} key
 * @returns {string | undefined} the refusal reason
 */
function refusedChordReason(mask, key) {
  const ctrlOrMeta = (mask & (MODIFIER_BITS.ctrl | MODIFIER_BITS.meta)) !== 0
  const closesUserTab = ctrlOrMeta && (/^[wW]$/u.test(key) || /^key[wW]$/iu.test(key))
  const closesTabWithF4 = ctrlOrMeta && /^f4$/iu.test(key)
  const closesWindowWithF4 = (mask & MODIFIER_BITS.alt) !== 0 && /^f4$/iu.test(key)
  if (closesUserTab) return "ctrl/cmd+W closes the user's tab or window and must never be pressed. Do not close tabs; use browser_tabs to inspect them, and ask the user to close one."
  if (closesTabWithF4) return 'ctrl/cmd+F4 closes the tab and must never be pressed. Do not close tabs; ask the user to close one.'
  if (closesWindowWithF4) return 'alt+F4 closes the browser window and must never be pressed. Do not close windows; ask the user to close one.'
  return undefined
}

/**
 * @param {unknown} value
 * @param {number} maximum
 * @param {string} name
 * @returns {number} 0 when absent
 */
function boundedKeyInt(value, maximum, name) {
  if (value === undefined) return 0
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw new BrowserError('BAD_KEY', `${name} must be an integer from 0 to ${maximum}`)
  }
  return value
}

/**
 * Resolve a press_key key name into DOM + CDP keyboard data.
 * @param {string} raw
 * @param {number} mask
 * @returns {{key: string, code: string, keyCode: number, text?: string}}
 */
function resolveKeySpec(raw, mask) {
  const modifier = modifierKeySpec(raw)
  if (modifier) return { key: modifier.key, code: modifier.code, keyCode: modifier.keyCode }
  const named = Object.keys(KEY_SPECS).find(name => name.toLowerCase() === raw.toLowerCase())
  if (named) {
    const base = KEY_SPECS[named]
    const shiftedNamed = (mask & MODIFIER_BITS.shift) !== 0
    if (shiftedNamed && base.shifted) {
      return { key: base.shifted, code: base.code, keyCode: base.keyCode, text: base.shifted }
    }
    return base
  }
  const found = keyCharEntry(raw)
  if (!found) throw new BrowserError('BAD_KEY', `Unsupported key ${JSON.stringify(raw)}`)
  const { char, entry } = found
  const shifted = (mask & MODIFIER_BITS.shift) !== 0
  const plain = (mask & (MODIFIER_BITS.ctrl | MODIFIER_BITS.alt | MODIFIER_BITS.meta)) === 0
  const key = entry.needsShift === true
    ? entry.key
    : (shifted && entry.shifted ? entry.shifted : char)
  return { key, code: entry.code, keyCode: entry.keyCode, ...(plain ? { text: key } : {}) }
}

/**
 * Split an optional composite key string like "shift+Tab",
 * "ctrl+Shift+ArrowLeft", or "meta+Enter" into modifiers and one key token.
 * The later `modifiers` array path keeps working unchanged and is merged in.
 * @param {string} raw
 * @returns {{key: string, modifiers: string[]}}
 */
function splitCompositeKey(raw) {
  if (raw === '+' || !raw.includes('+')) return { key: raw, modifiers: [] }
  const parts = raw.split('+').map(part => part.trim())
  if (parts.length < 2 || parts.some(part => part.length === 0)) {
    throw new BrowserError('BAD_KEY', `Could not parse ${JSON.stringify(raw)}; use a form like shift+Tab or ctrl+Shift+ArrowLeft`)
  }
  const key = parts[parts.length - 1]
  const modifiers = []
  for (const token of parts.slice(0, -1)) {
    const value = token.toLowerCase()
    if (!(value in MODIFIER_BITS)) {
      throw new BrowserError('BAD_KEY', `Unsupported modifier ${JSON.stringify(token)} in ${JSON.stringify(raw)}; use ctrl, alt, shift, meta`)
    }
    if (!modifiers.includes(value)) modifiers.push(value)
  }
  if (key.toLowerCase() in MODIFIER_BITS) {
    throw new BrowserError('BAD_KEY', `${JSON.stringify(raw)} ends with a modifier; put the key last (e.g. shift+Tab)`)
  }
  return { key, modifiers }
}

/**
 * Validate press_key arguments into a dispatchable key request. Accepts a
 * composite key string (`"shift+Tab"`), the legacy `modifiers` array, or both.
 * @param {Record<string, any>} args
 */
export function parsePressKeyArgs(args) {
  const unknown = unknownArgumentMessage('press_key', args, PRESS_KEY_ARGS)
  if (unknown) throw new BrowserError('BAD_KEY', unknown)
  if (typeof args.key !== 'string' || args.key.length === 0) {
    throw new BrowserError('BAD_KEY', 'key must be a named key, a single printable ASCII character, or a KeyA/Digit1 code name')
  }
  const composite = splitCompositeKey(args.key)
  const key = KEY_ALIASES[composite.key.toLowerCase()] ?? composite.key
  const modifiers = [...composite.modifiers]
  if (args.modifiers !== undefined) {
    if (!Array.isArray(args.modifiers)) throw new BrowserError('BAD_KEY', 'modifiers must be an array')
    for (const item of args.modifiers) {
      const value = String(item).toLowerCase()
      if (!(value in MODIFIER_BITS)) throw new BrowserError('BAD_KEY', `Unsupported modifier ${JSON.stringify(item)}; use ctrl, alt, shift, meta`)
      if (!modifiers.includes(value)) modifiers.push(value)
    }
  }
  let mask = 0
  for (const item of modifiers) mask |= MODIFIER_BITS[item]
  // Shifted characters (A, ?, !) and shifted named keys (Colon) imply shift for
  // dispatch; the echoed modifiers stay exactly as the caller supplied them.
  const namedSpec = Object.keys(KEY_SPECS).find(name => name.toLowerCase() === key.toLowerCase())
  if (namedSpec && KEY_SPECS[namedSpec].shift === true && (mask & MODIFIER_BITS.shift) === 0) {
    mask |= MODIFIER_BITS.shift
  }
  if (keyCharEntry(key)?.entry.needsShift === true && (mask & MODIFIER_BITS.shift) === 0) {
    mask |= MODIFIER_BITS.shift
  }
  const action = args.action === undefined ? 'press' : args.action
  if (typeof action !== 'string' || !KEY_ACTIONS.has(action)) {
    throw new BrowserError('BAD_KEY', 'action must be "press", "down", or "up"')
  }
  const modifierKey = modifierKeySpec(key)
  if (action === 'down') {
    if (!modifierKey) {
      throw new BrowserError('BAD_KEY', 'action "down" holds one modifier key: use key "shift", "ctrl", "alt", or "meta". To hold any other key, use hold_ms inside a single call.')
    }
    if (modifiers.length > 0) {
      throw new BrowserError('BAD_KEY', 'action "down" takes one bare modifier key without extra modifiers')
    }
  }
  if (action !== 'press' && (args.hold_ms !== undefined || args.repeat !== undefined)) {
    throw new BrowserError('BAD_KEY', `hold_ms and repeat are not valid with action "${action}"; a held key stays down until you release it with action:"up"`)
  }
  const holdMs = boundedKeyInt(args.hold_ms, KEY_HOLD_MAX_MS, 'hold_ms')
  const repeat = boundedKeyInt(args.repeat, KEY_REPEAT_MAX, 'repeat')
  // A modifier key reports its own bit so later trusted input on this tab sees it.
  if (modifierKey) mask |= modifierKey.bit
  return {
    key: modifierKey ? modifierKey.key : key,
    modifiers,
    mask,
    spec: resolveKeySpec(key, mask),
    action,
    holdMs,
    repeat,
    modifierBit: modifierKey?.bit ?? 0,
  }
}

/**
 * Dispatch one trusted key through the debugger. Key-down uses text when the
 * key produces one (Enter submits forms, Space inserts), and rawKeyDown
 * otherwise (Tab still moves focus). Optional Blink editing commands (e.g.
 * ['selectAll'], ['moveToEndOfDocument']) apply only if keydown is not
 * defaultPrevented by the page.
 *
 * `holdMs` keeps the key down for a bounded window, `repeat` sends that many
 * extra auto-repeat keyDown events inside it, and `action:"down"` leaves the
 * key held for later calls until `action:"up"` releases it. Anything that can
 * outlive this call is tracked, and a keyDown that was delivered is ALWAYS
 * followed by a keyUp attempt unless the caller deliberately asked to hold.
 * @param {number} tabId
 * @param {{key: string, code: string, keyCode: number, text?: string}} spec
 * @param {number} mask
 * @param {string[]} [commands]
 * @param {{action?: 'press'|'down'|'up', holdMs?: number, repeat?: number, modifierBit?: number, url?: string, onInput?: () => void}} [timing]
 * @returns {Promise<{heldMs: number, repeats: number, held: boolean, released: boolean}>}
 */
async function dispatchTrustedKey(tabId, spec, mask, commands, timing = {}) {
  const action = timing.action ?? 'press'
  const holdMs = timing.holdMs ?? 0
  const repeat = timing.repeat ?? 0
  const ownBit = timing.modifierBit ?? modifierKeySpec(spec.key)?.bit ?? 0
  const signal = activeCommandSignal
  const send = params => {
    assertCommandActive(signal)
    timing.onInput?.()
    return chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', params)
  }
  const releaseFailure = names => {
    const failure = new BrowserError('KEY_UP_FAILED', `The release could not be delivered; ${names.join(', ')} may still be held in the page. Release each with browser_press_key action:"up" before typing anything else.`)
    failure.mutationPossible = true
    return failure
  }
  if (action === 'up') {
    assertCommandActive(signal)
    timing.onInput?.()
    if (!await sendHeldKeyUp(tabId, spec.key)) throw releaseFailure([spec.key])
    return { heldMs: 0, repeats: 0, held: false, released: true }
  }
  // Never turn a press of a previously held key into an accidental release.
  if (heldKeysByTab.get(tabId)?.has(spec.key)) {
    throw new BrowserError('KEY_ALREADY_HELD', `${spec.key} is already held on this tab. Release it with action:"up" before pressing it again.`)
  }
  const refusal = refusedChordReason(mask | heldModifierMask(tabId), spec.key)
  if (refusal) throw new BrowserError('KEY_REFUSED', refusal)
  const keyParams = key => ({
    key: key.key,
    code: key.code,
    windowsVirtualKeyCode: key.keyCode,
    nativeVirtualKeyCode: key.keyCode,
    modifiers: heldModifierMask(tabId),
  })
  const wait = async ms => {
    assertCommandActive(signal)
    let timer
    let onAbort
    try {
      await new Promise(resolve => {
        timer = setTimeout(resolve, ms)
        onAbort = resolve
        signal?.addEventListener('abort', onAbort, { once: true })
      })
      assertCommandActive(signal)
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }
  const owned = []
  const press = async (key, bit, extras = {}) => {
    assertCommandActive(signal)
    // A rejected CDP call may have delivered input. Track before sending, even
    // without hold_ms, so every possibly delivered down gets a release attempt.
    trackHeldKey(tabId, key, bit, timing.url)
    owned.push(key.key)
    await send({ type: 'rawKeyDown', ...keyParams(key), ...extras })
    assertCommandActive(signal)
  }
  let startedAt = performance.now()
  let repeats = 0
  let downError
  const unreleased = []
  try {
    // The mask alone does not produce modifier keydown events. Acquire only
    // missing modifiers, excluding the main key when it is itself a modifier.
    for (const name of modifierNames(mask & ~ownBit & ~heldModifierMask(tabId))) {
      const modifier = modifierKeySpec(name)
      await press(modifier, modifier.bit)
    }
    const cmd = Array.isArray(commands) && commands.length > 0 ? { commands } : {}
    const extras = typeof spec.text === 'string'
      ? { type: 'keyDown', text: spec.text, unmodifiedText: spec.text, ...cmd }
      : cmd
    startedAt = performance.now()
    await press(spec, ownBit, extras)
    if (action !== 'down') {
      const windowMs = holdMs > 0 ? holdMs : repeat * KEY_REPEAT_INTERVAL_MS
      if (repeat > 0) {
        const gap = windowMs / (repeat + 1)
        for (let index = 1; index <= repeat; index += 1) {
          await wait(gap)
          await send({ type: 'rawKeyDown', ...keyParams(spec), ...extras, autoRepeat: true })
          assertCommandActive(signal)
          repeats += 1
        }
      }
      const remaining = windowMs - (performance.now() - startedAt)
      if (remaining > 0) await wait(remaining)
    }
  } catch (error) {
    if (owned.length > 0) error.mutationPossible = true
    downError = error
  } finally {
    // Cleanup ignores cancellation. Reverse order releases the main key first;
    // modifiers owned by an earlier action:"down" are deliberately untouched.
    if (action !== 'down' || downError) {
      for (const name of owned.reverse()) {
        if (!await sendHeldKeyUp(tabId, name)) unreleased.push(name)
      }
    }
  }
  if (unreleased.length > 0) {
    // Preserve cancellation so a batch cannot continue after failed cleanup.
    if (downError?.code === 'COMMAND_ABORTED') {
      downError.mutationPossible = true
      downError.message += ` ${releaseFailure(unreleased).message}`
      throw downError
    }
    throw releaseFailure(unreleased)
  }
  if (downError) throw downError
  return {
    heldMs: Math.round(performance.now() - startedAt),
    repeats,
    held: action === 'down',
    released: action !== 'down',
  }
}

/**
 * Press one key with optional modifiers, then return the resulting view.
 * @param {import('./protocol.js').Settings} settings
 * @param {Record<string, any>} args
 */
async function pressKey(settings, args) {
  const windowId = await getWindowId()
  const tab = await getActiveTab(windowId)
  assertCapturable(tab)
  const request = parsePressKeyArgs(args)
  // A held key belongs to the document that received its keydown; a navigation
  // means that state is gone, so stale entries are dropped before any input.
  await releaseStaleHeldKeys(tab)
  const heldBefore = heldKeyNames(tab.id)
  // A modifier held by an earlier action:"down" is not part of the chord the
  // model wrote, so the closers are refused again on the effective mask.
  const effectiveMask = request.mask | heldModifierMask(tab.id)
  const refusal = refusedChordReason(effectiveMask, request.spec.key)
  if (refusal) {
    throw new BrowserError('KEY_REFUSED', `refuses ${[...modifierNames(effectiveMask), request.spec.key].join('+')}: ${refusal}`)
  }
  if (request.action === 'down') {
    if (heldBefore.includes(request.spec.key)) {
      throw new BrowserError('KEY_ALREADY_HELD', `${request.spec.key} is already held on this tab. Release it with action:"up" before holding it again.`)
    }
    if (heldBefore.length >= KEY_HOLD_MAX_HELD) {
      throw new BrowserError('KEY_HOLD_LIMIT', `At most ${KEY_HOLD_MAX_HELD} keys can stay held on one tab (held: ${heldBefore.join(', ')}). Release one with action:"up" first.`)
    }
  }
  if (request.action === 'up' && !heldBefore.includes(request.spec.key)) {
    throw new BrowserError('KEY_NOT_HELD', `${request.spec.key} is not held on this tab, so there is nothing to release.`)
  }
  const canvasEditor = canvasEditorForUrl(tab.url)
  let viewMode = actionViewForTab(tab, parseViewArg(args, 'auto'))
  const expectSession = await startActionExpect('press_key', args, tab, settings)
  if (expectSession.expectation?.text_landed !== undefined) {
    const beforeText = await readActionFocusedText(tab, expectSession.expectation.text_landed)
    expectSession.context.expectEvidence.text_landed = { before: beforeText }
  }
  const before = expectSession.context.pixelBefore ?? lastViewByTab.get(tab.id)
  const holds = request.action !== 'press' || request.holdMs > 0 || request.repeat > 0
  const pressed = {
    key: request.key,
    modifiers: request.modifiers,
    trusted: true,
    action: request.action,
    holdMs: request.holdMs,
    repeat: request.repeat,
  }
  let inputStarted = false
  try {
    const outcome = await withDebugger(tab.id, () => dispatchTrustedKey(tab.id, request.spec, request.mask, undefined, {
      action: request.action,
      holdMs: request.holdMs,
      repeat: request.repeat,
      modifierBit: request.modifierBit,
      url: tab.url,
      onInput: () => { inputStarted = true },
    }))
    pressed.heldMs = outcome.heldMs
    pressed.repeats = outcome.repeats
    pressed.held = outcome.held
    pressed.released = outcome.released
  } catch (error) {
    if (inputStarted) error.mutationPossible = true
    // Only an attachment failure before input can fall back. Dispatch or
    // post-input errors must never replay an already/possibly delivered chord.
    // Holds and existing held modifiers need trusted input even before dispatch.
    if (holds || heldBefore.length > 0 || inputStarted || error?.code !== 'DEBUGGER_FAILED') throw error
    pressed.trusted = false
    await runInTab(tab.id, syntheticKeyPage, [request.spec.key, request.spec.code, request.spec.keyCode, request.mask], 2_000)
  } finally {
    if (canvasEditor) invalidateCanvasImageBases(tab.id)
  }
  pressed.heldKeys = heldKeyNames(tab.id)
  await settleAfterInput(tab.id, undefined)
  if (expectSession.expectation?.text_landed !== undefined) {
    expectSession.context.expectEvidence.text_landed.after = await readActionFocusedText(tab, expectSession.expectation.text_landed)
  }
  if (batchDepth > 0) {
    const metrics = await runInTab(tab.id, pageMetrics, [])
    const derived = deriveFingerprintOutcome(before, metrics)
    const inner = { changed: derived.changed, signals: derived.signals, pressed }
    inner._actionEvidence = await finishActionExpect(expectSession, tab, inner)
    if (expectSession.expectation) inner.expect = expectSession.expectation
    return inner
  }
  const activeTab = await getActiveTab(windowId).catch(() => tab)
  const { payload, mode } = await buildActionView(activeTab, settings, viewMode, {
    derive: ({ stored, metrics }) => deriveFingerprintOutcome(stored, metrics),
  })
  if (mode === 'full') {
    // Full views still verify the key press with a full-view pixel diff.
    const viewport = payload.viewport ?? { width: 1, height: 1 }
    const diff = await diffRegion(before, payload, viewport.width / 2, viewport.height / 2, Math.max(viewport.width, viewport.height))
    const finalResult = { ...payload, op: 'press_key', pressed, changed: diff.changed, signals: diff.changed ? ['pixels-changed'] : [] }
    finalResult._actionEvidence = await finishActionExpect(expectSession, activeTab, finalResult, { pixelAfter: payload, pixelChanged: diff.changed })
    if (expectSession.expectation) finalResult.expect = expectSession.expectation
    return finalResult
  }
  const finalResult = { ...payload, op: 'press_key', pressed }
  let pixelAfter = payload
  let pixelChanged
  if (expectSession.expectation?.pixel_changed === true) {
    // A requested pixel check measures on its own captures, so `view:"none"` and
    // `"compact"` stay text-only instead of being silently upgraded to a full view.
    pixelAfter = await capturePixelComparisonView(activeTab, settings)
    const viewport = pixelAfter.viewport ?? payload.viewport ?? { width: 1, height: 1 }
    const diff = await diffRegion(before, pixelAfter, viewport.width / 2, viewport.height / 2, Math.max(viewport.width, viewport.height))
    pixelChanged = diff.changed
    finalResult.changed = diff.changed
    finalResult.signals = diff.changed ? ['pixels-changed'] : []
  }
  finalResult._actionEvidence = await finishActionExpect(expectSession, activeTab, finalResult, { pixelAfter, pixelChanged })
  if (expectSession.expectation) finalResult.expect = expectSession.expectation
  return finalResult
}

/**
 * Validate navigate arguments.
 * @param {Record<string, any>} args
 * @returns {{url: string, newTab: boolean} | {history: 'back'|'forward'|'reload'}}
 */
function parseNavigateArgs(args) {
  const hasUrl = args.url !== undefined
  const hasHistory = args.history !== undefined
  if (hasUrl && hasHistory) throw new BrowserError('BAD_NAVIGATE', 'Provide either url or history for navigate, not both.')
  if (!hasUrl && !hasHistory) throw new BrowserError('BAD_NAVIGATE', 'navigate requires a url or a history action')
  if (args.new_tab !== undefined && typeof args.new_tab !== 'boolean') throw new BrowserError('BAD_NAVIGATE', 'new_tab must be a boolean')
  if (hasHistory) {
    if (args.new_tab === true) throw new BrowserError('BAD_NAVIGATE', 'new_tab:true is only valid with a url')
    const action = args.history
    if (action !== 'back' && action !== 'forward' && action !== 'reload') {
      throw new BrowserError('BAD_NAVIGATE', "history must be 'back', 'forward', or 'reload'")
    }
    return { history: action }
  }
  if (typeof args.url !== 'string' || args.url.trim().length === 0) throw new BrowserError('BAD_URL', 'url must be a non-empty http(s) URL')
  let parsed
  try {
    parsed = new URL(args.url)
  } catch {
    throw new BrowserError('BAD_URL', 'url must be an absolute http(s) URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BrowserError('BAD_URL', 'Only http and https URLs can be navigated to')
  }
  return { url: parsed.href, newTab: args.new_tab === true }
}

/**
 * Wait until a navigation has visibly started, so waitForTabComplete cannot
 * resolve against the old, already-complete document.
 * @param {number} tabId
 * @param {string|undefined} expectedUrl
 * @param {string} fromUrl
 * @param {boolean} isReload
 * @param {number} timeoutMs
 */
async function waitForNavigationStart(tabId, expectedUrl, fromUrl, isReload, timeoutMs) {
  const started = performance.now()
  while (performance.now() - started < timeoutMs) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined)
    if (!tab) return
    if (tab.status === 'loading') return
    if (typeof tab.pendingUrl === 'string' && tab.pendingUrl.length > 0) return
    if (expectedUrl !== undefined && tab.url === expectedUrl) return
    if (!isReload && tab.url !== fromUrl) return
    // Reload and same-URL history entries may complete before they are observed.
    if (performance.now() - started > 300 && tab.status === 'complete') return
    await sleep(25)
  }
}

/**
 * Navigate the active tab (or a new tab) and return a fresh view. The load wait
 * has a 15s budget; a timed-out load still returns a snapshot with timedOut.
 * @param {import('./protocol.js').Settings} settings
 * @param {Record<string, any>} args
 */
async function navigate(settings, args) {
  const request = parseNavigateArgs(args)
  const windowId = await getWindowId()
  const active = await getActiveTab(windowId)
  const fromUrl = active.url ?? ''
  let tabId = active.id
  let newTab = false
  let history
  // A tab showing a browser page (the new-tab page, settings, extensions)
  // refuses trusted input, and in Edge a tab navigated in place away from its
  // new-tab page keeps refusing it. Open the destination in a new tab, which
  // trusted input can attach to; the browser page stays as it was.
  const fromBrowserPage = request.url !== undefined && !request.newTab && isBrowserPageUrl(fromUrl)
  if (request.url !== undefined && (request.newTab || fromBrowserPage)) {
    let created
    try {
      created = await chrome.tabs.create({ url: request.url, active: true })
    } catch (error) {
      throw new BrowserError('BAD_NAVIGATE', `Chrome could not open a new tab: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (created?.id === undefined) throw new BrowserError('BAD_NAVIGATE', 'Chrome did not create the requested tab')
    tabId = created.id
    newTab = true
  }
  if (request.url === undefined) history = request.history
  const waitStarted = performance.now()
  const protectedOrigin = !newTab && isProtectedUrl(fromUrl)
  const performNavigation = async () => {
    if (!protectedOrigin && !newTab) dialogManager.expectBeforeUnload(tabId)
    try {
      if (!newTab && request.url !== undefined) {
        try {
          await chrome.tabs.update(tabId, { url: request.url })
        } catch (error) {
          throw new BrowserError('BAD_NAVIGATE', `Chrome could not navigate this tab: ${error instanceof Error ? error.message : String(error)}`)
        }
      } else if (!newTab) {
        try {
          if (history === 'back') await chrome.tabs.goBack(tabId)
          else if (history === 'forward') await chrome.tabs.goForward(tabId)
          else await chrome.tabs.reload(tabId)
        } catch (error) {
          throw new BrowserError('BAD_NAVIGATE', `Chrome could not ${history} in this tab: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      await dialogManager.racePending(tabId, waitForNavigationStart(tabId, request.url, fromUrl, history === 'reload', 1_500))
      const remaining = Math.max(1, 15_000 - (performance.now() - waitStarted))
      await waitForTabComplete(tabId, windowId, remaining)
    } finally {
      if (!protectedOrigin && !newTab) dialogManager.clearBeforeUnloadIntent(tabId)
    }
  }
  if (protectedOrigin) await performNavigation()
  else await withDebugger(tabId, performNavigation)
  const waitMs = Math.round(performance.now() - waitStarted)
  const current = await chrome.tabs.get(tabId).catch(() => undefined)
  const timedOut = (current?.status ?? 'complete') !== 'complete'
  const navigated = {
    ...(request.url === undefined ? {} : { requestedUrl: request.url }),
    fromUrl,
    toUrl: current?.url ?? '',
    tabId,
    newTab,
    ...(fromBrowserPage ? { newTabReason: 'browser-page' } : {}),
    ...(history === undefined ? {} : { history }),
    status: current?.status ?? 'unknown',
    timedOut,
    waitMs,
  }
  if (batchDepth > 0) return { navigated }
  await prepareDebuggerRunTab(tabId).catch(() => {})
  let shot
  try {
    shot = await snapshot('normal', settings)
  } catch (error) {
    throw classifyNavigateSnapshotError(error, navigated)
  }
  return { ...shot, op: 'navigate', navigated }
}

/**
 * Turn Chrome's generic frame-0 error-page scripting failure after navigation
 * into a clear NAVIGATION_FAILED error instead of "Could not label the page".
 * @param {unknown} error
 * @param {{requestedUrl?: string, toUrl?: string}} [navigated]
 */
export function classifyNavigateSnapshotError(error, navigated = {}) {
  const message = error instanceof Error ? error.message : String(error ?? '')
  const code = error && typeof error === 'object' ? /** @type {any} */ (error).code : undefined
  const isErrorPage = (code === 'LABEL_FAILED' || code === 'SCRIPT_FAILED')
    && (/Frame with ID 0 is showing error page/iu.test(message)
      || /^chrome-error:\/\//iu.test(String(navigated?.toUrl ?? '')))
  if (!isErrorPage) return error
  const target = navigated?.requestedUrl || navigated?.toUrl || 'the requested URL'
  return new BrowserError(
    'NAVIGATION_FAILED',
    `The page failed to load for ${target} (Chrome error page — DNS, TLS, network, or nonexistent domain). Check the URL spelling or search instead of retrying URL variants.`,
  )
}

const WAIT_CONDITION_FIELDS = ['text', 'gone', 'url', 'idle', 'ms', 'timeout_ms', 'reason']

function parseWaitView(args) {
  const view = args?.view
  if (view === undefined) return undefined
  if (!['auto', 'full', 'compact', 'none'].includes(view)) {
    throw new BrowserError('BAD_VIEW', 'view must be auto, full, compact, or none')
  }
  return view
}

/**
 * Validate wait conditions for standalone wait_for or one batch guard.
 * @param {Record<string, any>} args
 * @param {boolean} allowView
 * @returns {{conditions: {text?: string, gone?: boolean, url?: string, idle?: boolean, ms?: number}, timeoutMs: number}}
 */
function parseWaitConditions(args, allowView) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new BrowserError('BAD_WAIT', 'wait conditions must be an object')
  }
  const allowed = new Set(allowView ? [...WAIT_CONDITION_FIELDS, 'view'] : WAIT_CONDITION_FIELDS)
  const unknown = Object.keys(args).find(key => !allowed.has(key))
  if (unknown) throw new BrowserError('BAD_WAIT', `unknown wait argument ${JSON.stringify(unknown)}`)
  const conditions = {}
  if (args.text !== undefined) {
    if (typeof args.text !== 'string') {
      throw new BrowserError('BAD_WAIT', 'text must be a string')
    }
    if (args.text.length > 0) conditions.text = args.text
  }
  if (args.gone !== undefined) {
    if (typeof args.gone !== 'boolean') throw new BrowserError('BAD_WAIT', 'gone must be a boolean')
    if (args.gone) {
      if (!conditions.text?.trim()) throw new BrowserError('BAD_WAIT', 'gone:true requires non-empty text')
      conditions.gone = true
    }
  }
  if (args.url !== undefined) {
    if (typeof args.url !== 'string' || args.url.length === 0) {
      throw new BrowserError('BAD_WAIT', 'url must be a non-empty string')
    }
    conditions.url = args.url
  }
  if (args.idle !== undefined) {
    if (typeof args.idle !== 'boolean') throw new BrowserError('BAD_WAIT', 'idle must be a boolean')
    if (args.idle) conditions.idle = true
  }
  if (args.ms !== undefined) {
    if (!Number.isSafeInteger(args.ms) || args.ms < 0 || args.ms > 30_000) {
      throw new BrowserError('BAD_WAIT', 'ms must be a safe integer from 0 to 30000')
    }
    conditions.ms = args.ms
  }
  if (Object.keys(conditions).length === 0) {
    throw new BrowserError('BAD_WAIT', 'wait_for needs at least one of text, url, idle, or ms')
  }
  let timeoutMs = Math.max(10_000, conditions.ms ?? 0)
  if (args.timeout_ms !== undefined) {
    const value = Number(args.timeout_ms)
    if (!Number.isInteger(value) || value < 1_000 || value > 30_000) {
      throw new BrowserError('BAD_TIMEOUT', 'timeout_ms must be an integer from 1000 to 30000')
    }
    if (value < (conditions.ms ?? 0)) {
      throw new BrowserError('BAD_WAIT', 'timeout_ms must be greater than or equal to ms')
    }
    timeoutMs = value
  }
  let reason
  if (args.reason !== undefined) {
    if (typeof args.reason !== 'string' || !args.reason.trim() || args.reason.trim().length > 200) {
      throw new BrowserError('BAD_WAIT', 'reason must be a non-empty string up to 200 characters')
    }
    reason = args.reason.trim()
  }
  if ((conditions.ms ?? 0) > 5_000 && !reason) {
    throw new BrowserError('BAD_WAIT', 'fixed waits longer than 5000ms require a non-empty reason')
  }
  return { conditions, timeoutMs, ...(reason ? { reason } : {}) }
}

/**
 * Validate wait_for arguments.
 * @param {Record<string, any>} args
 * @returns {{conditions: {text?: string, gone?: boolean, url?: string, idle?: boolean, ms?: number}, timeoutMs: number}}
 */
export function parseWaitForArgs(args) {
  parseWaitView(args)
  return parseWaitConditions(args, true)
}

function parseBatchGuardArgs(args, index, phase) {
  try {
    return parseWaitConditions(args, false)
  } catch (error) {
    if (error instanceof Error) error.message = `action ${index + 1} ${phase}: ${error.message}`
    throw error
  }
}

const MAX_NAV_RECOVERIES = 5
/** Quiet window an idle wait must observe before the page counts as settled. */
const IDLE_QUIET_MS = 1_000
/** Slice slack so one page observation can cover a whole quiet window. */
const IDLE_SLICE_MARGIN_MS = 250

export async function waitForTabConditions(tab, request, started = performance.now()) {
  const { conditions, timeoutMs } = request
  if (tab?.id === undefined) throw new BrowserError('NO_TAB', 'There is no active tab')
  const pageConditions = {
    text: conditions.text ?? null,
    url: conditions.url ?? null,
    idle: conditions.idle === true,
    ...(conditions.idle === true ? { idleMs: IDLE_QUIET_MS } : {}),
  }
  const fromUrl = tab.url ?? ''
  let currentUrl = fromUrl
  let navigated = false
  let recoveries = 0
  let found = false
  let goneState
  let notObserved = false
  // A pure fixed sleep needs no page script and no capture, so it must still
  // work on the tabs assertCapturable refuses (about:blank download tabs, PDF
  // and extension viewers). Navigation during the sleep is still reported so
  // the caller can upgrade its view.
  if (pageConditions.text === null && pageConditions.url === null && pageConditions.idle !== true) {
    if (conditions.ms > 0) await pauseInTab(tab.id, conditions.ms)
    const after = await chrome.tabs.get(tab.id).catch(() => undefined)
    const toUrl = after?.url ?? fromUrl
    const moved = after !== undefined && (toUrl !== fromUrl || after.status === 'loading')
    return {
      conditions,
      found: true,
      timedOut: false,
      elapsedMs: Math.round(performance.now() - started),
      ...(moved ? { navigatedDuringWait: { from: fromUrl, to: toUrl } } : {}),
    }
  }
  assertCapturable(tab)
  if (conditions.ms > 0) await pauseInTab(tab.id, conditions.ms)
  for (;;) {
    const remaining = timeoutMs - Math.round(performance.now() - started)
    if (remaining <= 0) break
    // An idle wait has to observe one continuous quiet window, so its slice is
    // sized for that window instead of the 500ms text/url poll; a shorter slice
    // could never prove it because each slice starts a fresh observation.
    const sliceMs = Math.min(pageConditions.idle === true ? IDLE_QUIET_MS + IDLE_SLICE_MARGIN_MS : 500, remaining)
    let polled
    try {
      polled = await runInTab(tab.id, waitForConditionsPage, [
        { ...pageConditions, ...(conditions.gone ? { gone: true, ...(goneState ? { goneState } : {}) } : {}) }, sliceMs,
      ], sliceMs + 2_000)
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : ''
      const current = await chrome.tabs.get(tab.id).catch(() => undefined)
      const changed = current !== undefined && (current.url !== currentUrl || current.status === 'loading')
      if (recoveries >= MAX_NAV_RECOVERIES || !changed || !['SCRIPT_EMPTY', 'SCRIPT_FAILED', 'SCRIPT_TIMEOUT'].includes(code)) throw error
      recoveries += 1
      navigated = true
      goneState = undefined
      currentUrl = current.url ?? currentUrl
      const remainingLoad = timeoutMs - Math.round(performance.now() - started)
      if (remainingLoad <= 0) break
      await waitForTabComplete(tab.id, current.windowId ?? tab.windowId ?? await getWindowId(), remainingLoad)
      currentUrl = (await chrome.tabs.get(tab.id).catch(() => current))?.url ?? currentUrl
      continue
    }
    found = polled?.found === true
    if (conditions.gone) {
      goneState = polled?.goneState
      notObserved = polled?.status === 'not-observed'
    }
    const current = await chrome.tabs.get(tab.id).catch(() => undefined)
    const urlChanged = current !== undefined && current.url !== currentUrl
    const loading = current?.status === 'loading'
    if (urlChanged || loading) {
      navigated = true
      currentUrl = current.url ?? currentUrl
      if (conditions.gone) {
        found = false
        notObserved = false
        goneState = undefined
      }
    }
    if (found || notObserved) break
    if ((urlChanged || loading) && recoveries < MAX_NAV_RECOVERIES) {
      recoveries += 1
      const remainingLoad = timeoutMs - Math.round(performance.now() - started)
      if (remainingLoad <= 0) break
      await waitForTabComplete(tab.id, current.windowId ?? tab.windowId ?? await getWindowId(), remainingLoad)
      currentUrl = (await chrome.tabs.get(tab.id).catch(() => current))?.url ?? currentUrl
    }
  }
  const elapsedMs = Math.round(performance.now() - started)
  return {
    conditions,
    found,
    timedOut: !found && !notObserved,
    elapsedMs,
    ...(conditions.gone ? {
      status: found ? 'gone' : goneState?.observed ? 'timed-out' : 'not-observed',
      textObserved: goneState?.observed === true,
    } : {}),
    ...(navigated ? { navigatedDuringWait: { from: fromUrl, to: currentUrl } } : {}),
  }
}

function batchGuardError(phase, waited, cause) {
  if (cause?.code === 'DIALOG_PENDING') {
    cause.batchGuard = { phase, waited }
    return cause
  }
  const code = phase === 'before' ? 'BATCH_PRECONDITION_FAILED' : 'BATCH_POSTCONDITION_FAILED'
  const detail = cause
    ? `failed: ${cause instanceof Error ? cause.message : String(cause)}`
    : waited?.status === 'not-observed'
      ? `unsatisfied: target never observed; ${phase === 'before' ? 'the action was not dispatched' : 'dispatch occurred; blind retry is unsafe'}`
    : phase === 'before'
      ? 'timed out; the action was not dispatched'
      : 'timed out after dispatch; blind retry is unsafe'
  const error = new BrowserError(code, `Batch ${phase} condition ${detail}`)
  error.batchGuard = { phase, waited }
  return error
}

async function waitForBatchGuard(request, phase) {
  const started = performance.now()
  let waited
  try {
    const tab = await getActiveTab(await getWindowId())
    waited = await waitForTabConditions(tab, request, started)
  } catch (error) {
    throw batchGuardError(phase, waited, error)
  }
  if (!waited.found) throw batchGuardError(phase, waited)
  return waited
}

/**
 * Wait for page conditions (text/url/idle), then return the requested view.
 * @param {import('./protocol.js').Settings} settings
 * @param {Record<string, any>} args
 */
async function waitFor(settings, args) {
  const started = performance.now()
  const request = parseWaitForArgs(args)
  const requestedView = parseWaitView(args)
  const windowId = await getWindowId()
  const tab = await getActiveTab(windowId)
  const waited = await waitForTabConditions(tab, request, started)
  if (batchDepth > 0) return { waited }
  const activeTab = await getActiveTab(windowId).catch(() => tab)
  const resolvedView = requestedView ?? (waited.navigatedDuringWait ? 'full' : 'compact')
  const { payload } = await buildActionView(activeTab, settings, actionViewForTab(activeTab, resolvedView))
  return { ...payload, op: 'wait_for', waited }
}

function dragDriver(tabId) {
  return {
    getActiveTab: async () => getActiveTab(await getWindowId()),
    assertCapturable: async tab => assertCapturable(tab),
    resolveLabelTarget,
    runInFrame,
    withDebugger,
    moveCursor: (id, x, y, options) => agentCursor.moveTo(id, x, y, options),
    sendCommand: (tabId, method, params) => chrome.debugger.sendCommand({ tabId }, method, withHeldModifiers(tabId, method, params)),
    onDragIntercepted: (tabId, listener) => {
      const event = (source, method, params) => {
        if (source.tabId === tabId && method === 'Input.dragIntercepted') listener(params.data)
      }
      chrome.debugger.onEvent.addListener(event)
      return () => chrome.debugger.onEvent.removeListener(event)
    },
    sleep: ms => pauseInTab(tabId, ms),
  }
}

async function dragCoordinates(tab, args) {
  const { view: _view, space: rawSpace, view_id: rawViewId, ...rest } = args
  const parsed = parseDragArgs(rest)
  const hasPoints = parsed.source.x !== undefined || parsed.destination.x !== undefined
  const space = rawSpace ?? 'image'
  if (space !== 'image' && space !== 'css') throw new BrowserError('BAD_DRAG', 'space must be image or css')
  const viewId = parseViewId(rawViewId)
  if (!hasPoints && (rawSpace !== undefined || viewId !== undefined)) {
    throw new BrowserError('BAD_DRAG', 'space and view_id are valid only with x/y or to_x/to_y coordinates; dx/dy are always CSS pixels')
  }
  if (space === 'css' && viewId !== undefined) throw new BrowserError('BAD_VIEW', 'view_id is valid only with image coordinates')
  if (!hasPoints) return { args: rest }

  const before = lastViewByTab.get(tab.id)
  if (!before) throw new BrowserError('NO_VIEW', 'Take a current view before using coordinates for browser_drag, including space:"css".')
  const history = (imageBasesByTab.get(tab.id) ?? []).filter(basis => basis.url === (tab.url ?? ''))
  const points = [
    ...parsed.source.x === undefined ? [] : [{ x: parsed.source.x, y: parsed.source.y }],
    ...parsed.destination.x === undefined ? [] : [{ x: parsed.destination.x, y: parsed.destination.y }],
  ]
  const resolved = space === 'image' ? resolveImageBasis({ space, viewId, points }, history) : {}
  if (resolved.error) throw new BrowserError(resolved.error.code, resolved.error.message)
  const basis = resolved.basis
  if (space === 'image' && (!before.image?.data || !basis)) {
    throw new BrowserError('NO_VIEW', 'Take a full fresh view before using image coordinates for browser_drag.')
  }
  const liveMetrics = await runInTab(tab.id, pageMetrics, [])
  const coordinateBasis = space === 'image' ? basis : {
    url: before.tab?.url ?? tab.url,
    viewport: before.viewport,
    scroll: before.scroll,
    fingerprint: before.fingerprint,
  }
  const timeOrigin = space === 'image' ? basis.timeOrigin : before.timeOrigin
  if (!Number.isFinite(timeOrigin) || timeOrigin !== liveMetrics.timeOrigin) {
    throw new BrowserError('STALE_VIEW', 'The document changed since the browser_drag view was captured. Take a fresh view; no drag or hover was dispatched.')
  }
  const basisError = canvasBasisError(coordinateBasis, liveMetrics, scrollFor(tab, liveMetrics))
  if (basisError) throw new BrowserError(basisError.code, basisError.message.replace(/canvas view|canvas editor/gu, 'browser_drag view'))
  if (space === 'image') {
    const mismatch = findCoordinateBasisMismatch(points, basis, history)
    if (viewId !== undefined) mismatch.ambiguous = []
    if (mismatch.stale.length > 0) {
      const current = basisSummary(basis)
      const stale = mismatch.stale[0].from
      throw new BrowserError('STALE_VIEW', `These drag coordinates fit view #${stale.viewId}, not the selected view #${current.viewId}. Take a fresh view and measure both points again; no drag was dispatched.`)
    }
    if (mismatch.ambiguous.length > 0) {
      throw new BrowserError('AMBIGUOUS_VIEW', 'These drag coordinates fit more than one image scale. Take a fresh view and pass its view_id; no drag was dispatched.')
    }
  }
  const viewport = basis?.viewport ?? liveMetrics.viewport
  const scale = space === 'image' ? basis.viewport.width / basis.imageWidth : 1
  const mapped = mapClickPoints(points, space, viewport, scale)
  if (mapped.some(point => point.offScreen)) {
    throw new BrowserError('DRAG_OFF_SCREEN', 'A drag endpoint is clipped or outside the current viewport. Take a fresh view; no drag was dispatched.')
  }
  let index = 0
  if (parsed.source.x !== undefined) {
    rest.x = mapped[index].cssX
    rest.y = mapped[index].cssY
    index += 1
  }
  if (parsed.destination.x !== undefined) {
    rest.to_x = mapped[index].cssX
    rest.to_y = mapped[index].cssY
  }
  return { args: rest, basis, hasPoints: true }
}

/** Injected: the opaque surface tag under a viewport point, or null. */
function surfaceAtPoint(x, y) {
  const tag = document.elementFromPoint(x, y)?.tagName?.toLowerCase()
  return ['iframe', 'frame', 'canvas', 'video', 'object', 'embed'].includes(tag) ? tag : null
}

/**
 * Diagnostic pixel comparison for a drag over an iframe/canvas/video surface.
 * It never decides the drag outcome; it only tells the model whether the region
 * looks different from the last full view of the same viewport and scroll.
 */
async function dragSurfacePixels(before, after, dragResult) {
  const from = dragResult?.from
  const to = dragResult?.to
  if (!before?.image?.data || !after?.image?.data || !from || !to) return { measured: false, reason: 'no-previous-image' }
  const sameScope = before.viewport?.width === after.viewport?.width && before.viewport?.height === after.viewport?.height
    && Math.round(before.scroll?.x ?? 0) === Math.round(after.scroll?.x ?? 0)
    && Math.round(before.scroll?.y ?? 0) === Math.round(after.scroll?.y ?? 0)
  if (!sameScope) return { measured: false, reason: 'viewport-or-scroll-differs' }
  try {
    const radius = Math.max(120, Math.hypot(to.x - from.x, to.y - from.y) / 2 + 60)
    const diff = await diffRegion(before, after, (from.x + to.x) / 2, (from.y + to.y) / 2, radius)
    return { measured: true, changed: diff.changed, percent: diff.percent, comparedWithViewId: before.viewId }
  } catch {
    return { measured: false, reason: 'comparison-failed' }
  }
}

async function drag(settings, args) {
  const windowId = await getWindowId()
  const tab = await getActiveTab(windowId)
  assertCapturable(tab)
  const docsError = docsDragError(tab.url)
  if (docsError) throw new BrowserError(docsError.code, docsError.message)
  assertNotRefusedRetry(tab, 'drag', args)
  const mapped = await dragCoordinates(tab, args)
  const viewBefore = lastViewByTab.get(tab.id)
  const imageBefore = viewBefore?.image?.data
    ? { viewId: viewBefore.viewId, image: viewBefore.image, viewport: viewBefore.viewport, scroll: viewBefore.scroll }
    : undefined
  let result
  try {
    result = await executeTrustedDrag(mapped.args, dragDriver(tab.id))
  } catch (error) {
    if (batchDepth > 0) throw error
    if (error?.code === 'DRAG_NO_EFFECT') {
      result = {
        op: 'drag',
        attempted: true,
        ok: false,
        changed: false,
        signals: [],
        mutationPossible: true,
        error: { code: error.code, message: error.message },
        drag: {
          status: 'unchanged',
          distancePx: error.distancePx,
          dispatch: error.dispatch,
          outcome: error.outcome,
          sourceOutcome: error.sourceOutcome,
          destinationOutcome: error.destinationOutcome,
          ...(error.source ? { source: error.source } : {}),
          ...(error.destination ? { destination: error.destination } : {}),
        },
      }
    } else if (error?.code === 'DRAG_STALE_TARGET' && error?.mutationPossible === true) {
      result = {
        op: 'drag',
        attempted: true,
        ok: false,
        changed: null,
        signals: [],
        mutationPossible: true,
        error: { code: error.code, message: error.message },
        drag: {
          status: 'unknown',
          dispatch: error.dispatch,
        },
      }
    } else {
      throw error
    }
  }
  const activeTab = await getActiveTab(windowId).catch(() => undefined)
  if (!activeTab || activeTab.id !== tab.id || (activeTab.url ?? '') !== (tab.url ?? '')) {
    const error = new BrowserError('DRAG_STALE_TAB', 'The active tab changed after the drag; its outcome is unverified and no other-tab success view was captured. Inspect the original tab before any retry.')
    error.mutationPossible = true
    throw error
  }
  if (batchDepth > 0) {
    return {
      op: 'drag',
      ...result,
      ...(mapped.basis ? { basis: basisSummary(mapped.basis) } : {}),
    }
  }
  // A surface drag or post-dispatch DRAG_STALE_TARGET gives the model a full view to read.
  const surface = result.drag?.surface
  const viewMode = surface || result.error?.code === 'DRAG_STALE_TARGET'
    ? 'full'
    : actionViewForTab(activeTab, parseViewArg(args, 'full'))
  const { payload } = await buildActionView(activeTab, settings, viewMode, {
    changed: result.changed,
    signals: result.signals,
    snapshotOptions: mapped.hasPoints ? { afterCoordAction: true } : undefined,
    derive: () => ({ changed: result.changed, signals: result.signals }),
  })
  if (surface) result.drag.pixels = await dragSurfacePixels(imageBefore, payload, result.drag)
  return {
    ...payload,
    ...result,
    ...(mapped.basis ? { basis: basisSummary(mapped.basis) } : {}),
  }
}

/**
 * Validate one side of a select drag.
 * @param {unknown} value
 * @param {string} name
 */
function parseSelectPoint(value, name) {
  const x = Number(value?.x)
  const y = Number(value?.y)
  if (typeof value !== 'object' || value === null || Array.isArray(value) || !Number.isFinite(x) || !Number.isFinite(y)) {
    throw new BrowserError('BAD_SELECTION', `${name} must be an object with finite x and y`)
  }
  return { x, y }
}

/**
 * Validate select arguments.
 * @param {Record<string, any>} args
 */
function parseSelectArgs(args) {
  const from = parseSelectPoint(args.from, 'from')
  const to = parseSelectPoint(args.to, 'to')
  const space = args.space === 'css' ? 'css' : 'image'
  const view = parseViewArg(args, 'auto')
  const viewId = parseViewId(args.view_id)
  return { from, to, space, view, viewId }
}

async function settleDragSelection(tabId, previous) {
  const deadline = Date.now() + 100
  let signature = previous
  do {
    await pauseInTab(tabId, 10)
    signature = JSON.stringify(await runInTab(tabId, readSelection, [], 2_000))
    if (signature !== previous) break
  } while (Date.now() < deadline)
  return signature
}

/**
 * Trusted drag from one CSS point to another through the debugger.
 * @param {number} tabId
 * @param {number} fromX
 * @param {number} fromY
 * @param {number} toX
 * @param {number} toY
 * @param {boolean} [awaitSelection]
 */
async function trustedDrag(tabId, fromX, fromY, toX, toY, awaitSelection = false) {
  void agentCursor.moveTo(tabId, fromX, fromY, { press: true, maxMs: 140 })
  void agentCursor.moveTo(tabId, toX, toY, { maxMs: 300 })
  const modifiers = heldModifierMask(tabId)
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
    type: 'mouseMoved', x: fromX, y: fromY, button: 'none', clickCount: 0, modifiers,
  })
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
    type: 'mousePressed', x: fromX, y: fromY, button: 'left', buttons: 1, clickCount: 1, modifiers,
  })
  let selectionSignature = awaitSelection
    ? JSON.stringify(await runInTab(tabId, readSelection, [], 2_000))
    : undefined
  const steps = 4
  for (let step = 1; step <= steps; step += 1) {
    const progress = step / steps
    await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: fromX + (toX - fromX) * progress,
      y: fromY + (toY - fromY) * progress,
      button: 'left',
      buttons: 1,
      clickCount: 1,
      modifiers,
    })
    if (awaitSelection) selectionSignature = await settleDragSelection(tabId, selectionSignature)
  }
  await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: toX, y: toY, button: 'left', buttons: 0, clickCount: 1, modifiers,
  })
}

/**
 * Trusted drag selection between two points, then report the selected text.
 * @param {import('./protocol.js').Settings} settings
 * @param {Record<string, any>} args
 */
async function selectRange(settings, args) {
  const request = parseSelectArgs(args)
  const windowId = await getWindowId()
  const tab = await getActiveTab(windowId)
  assertCapturable(tab)
  assertNotRefusedRetry(tab, 'select', args)
  const canvasEditor = canvasEditorForUrl(tab.url)
  const selectionError = canvasSelectionError(tab.url ?? '')
  if (selectionError) throw new BrowserError(selectionError.code, selectionError.message)
  request.view = actionViewForTab(tab, request.view)
  const before = lastViewByTab.get(tab.id)
  const history = (imageBasesByTab.get(tab.id) ?? []).filter(basis => basis.url === (tab.url ?? ''))
  const resolved = canvasEditor
    ? resolveCanvasImageBasis(request.viewId, history)
    : request.space === 'image'
      ? resolveImageBasis({ space: request.space, viewId: request.viewId, points: [request.from, request.to] }, history)
      : {}
  if (resolved.error) throw new BrowserError(resolved.error.code, resolved.error.message)
  const basis = resolved.basis
  const liveMetrics = canvasEditor ? await runInTab(tab.id, pageMetrics, []) : undefined
  if (canvasEditor) {
    if (!before?.image?.data || Number(before.viewId) !== Number(basis?.viewId)) {
      throw new BrowserError('NO_VIEW', 'Take a full fresh view before using coordinates in this canvas editor.')
    }
    const basisError = canvasBasisError(basis, liveMetrics, scrollFor(tab, liveMetrics))
    if (basisError) throw new BrowserError(basisError.code, basisError.message)
  }
  const viewport = liveMetrics?.viewport ?? before?.viewport ?? await runInTab(tab.id, pageMetrics, [])
  if (!canvasEditor && request.space === 'image' && (!before?.image?.data || !basis)) {
    throw new BrowserError('NO_VIEW', 'Take a screenshot first so image coordinates can be mapped to the page.')
  }
  const mismatch = request.space === 'image'
    ? findCoordinateBasisMismatch([request.from, request.to], basis, history)
    : { stale: [], ambiguous: [] }
  if (request.viewId !== undefined) mismatch.ambiguous = []
  if (mismatch.stale.length > 0) {
    const current = basisSummary(basis)
    const stale = mismatch.stale[0].from
    throw new BrowserError(
      'STALE_VIEW',
      `These image coordinates look like they came from view #${stale.viewId} (${stale.imageWidth}x${stale.imageHeight} image), but the current coordinate basis is view #${current.viewId} (${current.imageWidth}x${current.imageHeight}). Take a fresh view and measure the points again.`,
    )
  }
  if (mismatch.ambiguous.length > 0) {
    throw new BrowserError('AMBIGUOUS_VIEW', 'These selection coordinates fit more than one image scale. Take a fresh view and pass its view_id; no drag was dispatched.')
  }
  const scale = request.space === 'image' ? basis.viewport.width / basis.imageWidth : 1
  const mapped = mapClickPoints([request.from, request.to], request.space, viewport, scale)
  if (mapped.some(point => point.offScreen)) {
    throw new BrowserError('OFF_SCREEN_SELECTION', 'A selection endpoint is outside the current viewport. Take a fresh view and measure both endpoints again; no drag was dispatched.')
  }
  const fromCss = { x: mapped[0].cssX, y: mapped[0].cssY }
  const toCss = { x: mapped[1].cssX, y: mapped[1].cssY }
  try {
    await withDebugger(tab.id, () => trustedDrag(tab.id, fromCss.x, fromCss.y, toCss.x, toCss.y, !canvasEditor))
  } catch (error) {
    if (isDebuggerBusy(error)) throw error
    try {
      await runInTab(tab.id, syntheticDrag, [fromCss.x, fromCss.y, toCss.x, toCss.y], 2_000)
    } catch {
      // The result below reports the selection as unknown or collapsed.
    }
  } finally {
    if (canvasEditor) invalidateCanvasImageBases(tab.id)
  }
  let selection
  if (!canvasEditor) {
    try {
      selection = await runInTab(tab.id, readSelection, [], 2_000)
    } catch (error) {
      throw new BrowserError('SELECT_FAILED', `Could not read the selection: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const text = typeof selection?.text === 'string' ? selection.text : ''
  const chars = canvasEditor
    ? null
    : Number.isFinite(Number(selection?.chars)) ? Number(selection.chars) : text.length
  const selected = {
    chars,
    textPreview: canvasEditor ? '' : text.slice(0, 200),
    collapsed: canvasEditor ? null : selection?.collapsed !== false,
    verified: canvasEditor ? false : Number(chars) > 0,
    ...(canvasEditor ? { dispatched: true } : {}),
    from: { space: request.space, x: request.from.x, y: request.from.y, cssX: Math.round(fromCss.x), cssY: Math.round(fromCss.y) },
    to: { space: request.space, x: request.to.x, y: request.to.y, cssX: Math.round(toCss.x), cssY: Math.round(toCss.y) },
  }
  // A collapsed page selection says nothing when the drag started on an
  // iframe/canvas/video: any selection lives inside that surface.
  let selectSurface = null
  if (!canvasEditor && !(Number(chars) > 0)) {
    selectSurface = await runInTab(tab.id, surfaceAtPoint, [fromCss.x, fromCss.y], 2_000).catch(() => null)
    if (selectSurface) {
      selected.collapsed = null
      selected.verified = false
      selected.dispatched = true
      selected.surface = selectSurface
      request.view = 'full'
    }
  }
  const changed = canvasEditor || selectSurface ? null : Number(chars) > 0
  const signals = changed === true ? ['selection-changed'] : []
  const basisFields = basis ? { basis: basisSummary(basis) } : {}
  if (batchDepth > 0) return { changed, signals, selected, ...basisFields }
  const activeTab = await getActiveTab(windowId).catch(() => tab)
  const { payload } = await buildActionView(activeTab, settings, actionViewForTab(activeTab, request.view), { changed, signals })
  return { ...payload, op: 'select', selected, changed, signals, ...basisFields }
}

/**
 * Type into a non-editable labelled surface by focusing the nearest editable
 * target and using trusted Input.insertText.
 * @param {number} tabId
 * @param {{frameId: number, localId: number}} target
 * @param {{text: string, mode: 'replace'|'append'}} request
 */
async function trustedTypeIntoFallbackTarget(tabId, target, request) {
  let focused
  try {
    focused = await runInFrame(tabId, target.frameId, focusTypingTarget, [target.localId, request.mode], 3_000)
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
    if (code === 'SCRIPT_TIMEOUT') {
      throw new BrowserError('TYPE_TIMEOUT', 'Focusing the typing target did not complete. Take a fresh view and try again.')
    }
    throw error
  }
  if (!focused || typeof focused !== 'object') {
    throw new BrowserError('TYPE_FAILED', 'Focusing the typing target produced no result; the target frame may have changed. Take a fresh view before trying again.')
  }
  if (focused.ok === false) {
    throw new BrowserError(focused.code ?? 'NOT_EDITABLE', focused.message ?? 'This element does not accept text.')
  }
  if (focused.contentEditable === true) {
    await dispatchTrustedContentEditableInput(tabId, target, request, {
      point: focused.point,
      hasContent: focused.hasContent,
      fallbackResolve: true,
    })
  } else {
    if (focused.focused === false) {
      throw new BrowserError('TYPE_FAILED', 'The editable target did not retain focus; nothing was typed.')
    }
    const expectedInputText = focused.singleLine === true ? request.text : request.text.replace(/\r\n?/gu, '\n')
    const expected = focused.isPassword
      ? { chars: request.mode === 'append' ? focused.beforeChars + request.text.length : request.text.length }
      : { value: (request.mode === 'append' ? focused.beforeValue ?? '' : '') + expectedInputText, chars: (request.mode === 'append' ? focused.beforeChars : 0) + expectedInputText.length }
    let inputStarted = false
    const onInput = () => { inputStarted = true }
    let dispatch
    try {
      await withDebugger(tabId, async () => {
        dispatch = await dispatchTrustedPlainText(tabId, request.text, {
          singleLine: focused.singleLine === true,
          autocomplete: focused.autocomplete === true,
          replaceSelection: request.mode === 'replace' && focused.singleLine === true,
          moveToEnd: request.mode === 'append' && focused.singleLine === true,
          onInput,
        })
      })
    } catch (error) {
      if (inputStarted) error.mutationPossible = true
      if (!focused.activeEditable && error?.code === 'DEBUGGER_FAILED') {
        throw new BrowserError('NOT_EDITABLE', 'This element does not accept text and trusted input is unavailable.')
      }
      throw error
    }
    await settleAfterInput(tabId, undefined)
    const expectedTag = `${focused.tag}${focused.type ? `:${focused.type}` : ''}`
    const readback = () => runInFrame(tabId, target.frameId, readFocusedField, [expected], 2_000)
    let after = await readback().catch(() => undefined)
    let atomicRecovered = false
    if (after?.matchesExpected === false && after.tag === expectedTag && request.mode === 'replace' && focused.singleLine === true) {
      await withDebugger(tabId, async () => {
        await dispatchTrustedSelectAll(tabId)
        await dispatchTrustedText(tabId, request.text, { multilineKey: 'raw', onInput })
      })
      atomicRecovered = true
      await settleAfterInput(tabId, undefined)
      after = await readback().catch(() => undefined)
    }
    if (after?.matchesExpected !== true || after.tag !== expectedTag) throw typeVerificationError(after?.preview)
    return {
      method: 'trusted-focus',
      keyEvents: dispatch?.keyEvents === true,
      perCharacter: dispatch?.perCharacter === true,
      atomicInsert: dispatch?.atomicInsert === true,
      atomicRecovered,
      domVerified: true,
      isPassword: focused.isPassword === true || after.isPassword === true,
      beforeChars: focused.beforeChars ?? 0,
      beforePreview: focused.beforePreview ?? '',
      afterChars: after.chars,
      valuePreview: after.preview,
    }
  }
  let after
  try {
    after = await runInFrame(tabId, target.frameId, readFocusedField, [], 2_000)
  } catch {
    after = undefined
  }
  const beforeChars = focused.beforeChars ?? 0
  const afterChars = after?.chars ?? 0
  if (afterChars === beforeChars && focused.activeEditable !== true) {
    throw new BrowserError('NOT_EDITABLE', 'This element does not accept text.')
  }
  return {
    method: 'trusted-focus',
    domVerified: after !== undefined,
    isPassword: focused.isPassword === true || after?.isPassword === true,
    beforeChars,
    beforePreview: focused.beforePreview ?? '',
    afterChars,
    valuePreview: after?.preview ?? '',
  }
}

/* ------------------------------------------------------------------ */
/* Clipboard: internal ("virtual") and system clipboard                 */
/* ------------------------------------------------------------------ */

/** Stable error for denied system-clipboard access, with an alternative. */
function clipboardDeniedError(actionLabel, error) {
  const detail = error instanceof Error ? `${error.name || 'Error'}: ${error.message}` : String(error)
  return new BrowserError(
    'CLIPBOARD_DENIED',
    `The system clipboard is unavailable for ${actionLabel} (${detail}). Keep the side panel focused and allow clipboard access for this extension in chrome://extensions, or use the virtual clipboard with target:"virtual".`,
  )
}

/** @param {string} text */
async function writeSystemClipboard(text) {
  try {
    if (typeof navigator?.clipboard?.writeText !== 'function') throw new Error('navigator.clipboard.writeText is unavailable')
    await navigator.clipboard.writeText(text)
  } catch (error) {
    throw clipboardDeniedError('writing', error)
  }
}

/**
 * Read text from the computer clipboard. Empty and non-text clipboards fail with
 * CLIPBOARD_EMPTY so an empty result is never mistaken for content.
 * @returns {Promise<string>}
 */
async function readSystemClipboard() {
  let raw
  try {
    if (typeof navigator?.clipboard?.readText !== 'function') throw new Error('navigator.clipboard.readText is unavailable')
    raw = await navigator.clipboard.readText()
  } catch (error) {
    throw clipboardDeniedError('reading', error)
  }
  const text = typeof raw === 'string' ? raw : String(raw ?? '')
  if (text.trim().length === 0) {
    throw new BrowserError('CLIPBOARD_EMPTY', 'The system clipboard is empty or holds no text. Copy something first, or use the virtual clipboard with target:"virtual".')
  }
  return text
}

/** chrome.storage.session is the virtual clipboard's only backing store. */
function requireClipboardSession() {
  const session = chrome.storage?.session
  if (!session || typeof session.get !== 'function' || typeof session.set !== 'function') {
    throw new BrowserError('CLIPBOARD_UNAVAILABLE', 'chrome.storage.session is unavailable in this extension context. Reload the extension so the virtual clipboard can be stored.')
  }
  return session
}

/** @returns {Promise<Record<string, any>|undefined>} */
async function readVirtualClipboard() {
  const session = requireClipboardSession()
  const stored = await session.get(CLIPBOARD_STORAGE_KEY)
  return normalizeClipboardEntry(stored?.[CLIPBOARD_STORAGE_KEY])
}

/** @param {Record<string, any>} entry */
async function writeVirtualClipboard(entry) {
  const session = requireClipboardSession()
  await session.set({ [CLIPBOARD_STORAGE_KEY]: entry })
}

async function clearVirtualClipboard() {
  const session = requireClipboardSession()
  if (typeof session.remove !== 'function') {
    await session.set({ [CLIPBOARD_STORAGE_KEY]: undefined })
    return
  }
  await session.remove(CLIPBOARD_STORAGE_KEY)
}

/**
 * Shared metadata on every clipboard result. Clipboard text can be large, so
 * only char counts and a short preview ever appear here.
 * @param {'virtual'|'system'} target
 * @param {{chars?: number|null, preview?: string, source?: string, label?: number, truncated?: boolean, originalChars?: number, cleared?: boolean, rich?: boolean}} [extra]
 */
function clipboardMeta(target, extra = {}) {
  const rawChars = extra.chars
  const chars = rawChars === null || rawChars === undefined
    ? null
    : Number.isFinite(Number(rawChars)) ? Math.max(0, Math.floor(Number(rawChars))) : null
  return {
    target,
    system: target === 'system',
    chars,
    ...(extra.kind === 'image' ? { kind: 'image' } : {}),
    ...(typeof extra.preview === 'string' && extra.preview.length > 0 ? { preview: extra.preview } : {}),
    ...(typeof extra.source === 'string' && extra.source.length > 0 ? { source: extra.source } : {}),
    ...(typeof extra.filename === 'string' && extra.filename.length > 0 ? { filename: extra.filename } : {}),
    ...(extra.label === undefined ? {} : { label: extra.label }),
    ...(extra.truncated === true ? { truncated: true } : {}),
    ...(Number.isFinite(Number(extra.originalChars)) ? { originalChars: Math.floor(Number(extra.originalChars)) } : {}),
    ...(extra.cleared === true ? { cleared: true } : {}),
    ...(extra.rich === true ? { rich: true } : {}),
    ...(extra.mimeType === 'image/png' ? {
      mimeType: 'image/png',
      width: Math.max(1, Math.floor(Number(extra.width) || 1)),
      height: Math.max(1, Math.floor(Number(extra.height) || 1)),
      bytes: Math.max(1, Math.floor(Number(extra.bytes) || 1)),
    } : {}),
  }
}

/**
 * Validate clipboard arguments before any page, storage, or clipboard access.
 * @param {Record<string, any>} args
 * @returns {{action: string, target: 'virtual'|'system', source: 'selection'|'label', label: number|undefined, text: string|undefined, mode: 'replace'|'append', submit: boolean, rich: boolean, view: 'auto'|'full'|'compact'|'none'}}
 */
export function parseClipboardArgs(args = {}) {
  const raw = args ?? {}
  const action = raw.action
  if (typeof action !== 'string' || !CLIPBOARD_ACTIONS.includes(action)) {
    throw new BrowserError('BAD_CLIPBOARD_ACTION', `action must be one of ${CLIPBOARD_ACTIONS.join(', ')}`)
  }
  let target = 'virtual'
  if (raw.target !== undefined && raw.target !== null) {
    if (typeof raw.target !== 'string' || !CLIPBOARD_TARGETS.includes(raw.target.toLowerCase())) {
      throw new BrowserError('BAD_CLIPBOARD_TARGET', "target must be 'virtual' or 'system'")
    }
    target = raw.target.toLowerCase()
  }
  if (action === 'clear' && target !== 'virtual') {
    throw new BrowserError('BAD_CLIPBOARD_TARGET', 'clear empties the virtual clipboard only; omit target or use target:"virtual"')
  }
  let label
  if (raw.label !== undefined && raw.label !== null) {
    const value = Number(raw.label)
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new BrowserError('BAD_LABEL', 'label must be a positive integer from the current view')
    }
    label = value
  }
  let filename
  if (raw.filename !== undefined && raw.filename !== null) {
    if (typeof raw.filename !== 'string' || raw.filename.trim().length === 0 || raw.filename.length > 1024) {
      throw new BrowserError('BAD_FILENAME', 'filename must be a non-empty relative path inside Downloads')
    }
    filename = raw.filename.trim()
  }
  let source = 'selection'
  if (action === 'copy') {
    const explicitSource = raw.source
    if (explicitSource !== undefined && explicitSource !== null) {
      if (typeof explicitSource !== 'string' || !CLIPBOARD_SOURCES.includes(explicitSource)) {
        throw new BrowserError('BAD_CLIPBOARD_SOURCE', "source must be 'selection', 'label', 'image', or 'download'")
      }
      source = explicitSource
    } else if (filename !== undefined) {
      source = 'download'
    } else if (label !== undefined) {
      source = 'label'
    }
    if (source === 'label' && label === undefined) {
      throw new BrowserError('BAD_LABEL', 'copy with source:"label" requires a label from the current view')
    }
    if (source === 'selection' && label !== undefined) {
      throw new BrowserError('BAD_LABEL', 'label is only valid with copy source:"label" or source:"image"')
    }
    if (source === 'download' && filename === undefined) {
      throw new BrowserError('BAD_FILENAME', 'copy with source:"download" requires filename')
    }
    if (source === 'download' && label !== undefined) {
      throw new BrowserError('BAD_LABEL', 'label is not valid with copy source:"download"')
    }
    if (source !== 'download' && filename !== undefined) {
      throw new BrowserError('BAD_FILENAME', 'filename is only valid with copy source:"download"')
    }
    if ((source === 'image' || source === 'download') && target !== 'virtual') {
      throw new BrowserError('BAD_CLIPBOARD_TARGET', `copy with source:${JSON.stringify(source)} stores a PNG in the virtual clipboard only; omit target or use target:"virtual"`)
    }
  } else {
    if (raw.source !== undefined && raw.source !== null) {
      throw new BrowserError('BAD_CLIPBOARD_SOURCE', 'source is only valid for action "copy"')
    }
    if (filename !== undefined) {
      throw new BrowserError('BAD_FILENAME', 'filename is only valid for action "copy" with source:"download"')
    }
  }
  let text
  if (action === 'write') {
    if (typeof raw.text !== 'string') {
      throw new BrowserError('BAD_TEXT', 'write requires a string text')
    }
    if (raw.text.length === 0) {
      throw new BrowserError('BAD_TEXT', 'text must not be empty; use action "clear" to empty the clipboard')
    }
    text = raw.text
  } else if (raw.text !== undefined && typeof raw.text !== 'string') {
    throw new BrowserError('BAD_TEXT', 'text must be a string')
  }
  let mode = 'replace'
  if (raw.mode !== undefined && raw.mode !== null) {
    if (raw.mode !== 'replace' && raw.mode !== 'append') {
      throw new BrowserError('BAD_MODE', "mode must be 'replace' or 'append'")
    }
    mode = raw.mode
  }
  let rich = true
  if (raw.rich !== undefined && raw.rich !== null) {
    if (typeof raw.rich !== 'boolean') throw new BrowserError('BAD_RICH', 'rich must be true or false')
    rich = raw.rich
  }
  return {
    action,
    target,
    source,
    label,
    filename,
    data: typeof raw.data === 'string' ? raw.data : undefined,
    mimeType: typeof raw.mimeType === 'string' ? raw.mimeType : undefined,
    text,
    mode,
    submit: raw.submit === true,
    rich,
    osStage: raw.osStage === true,
    forceSynthetic: raw.forceSynthetic === true,
    view: parseViewArg(raw, action === 'paste' ? 'auto' : 'none'),
  }
}

/**
 * action copy: read the current page selection or one labelled element, then
 * store it in the chosen clipboard. Never clicks or edits the page.
 * @param {ReturnType<typeof parseClipboardArgs>} request
 */
async function clipboardCopy(request) {
  const started = performance.now()
  if (request.source === 'download') {
    if (typeof request.data !== 'string' || request.data.length === 0 || typeof request.mimeType !== 'string') {
      throw new BrowserError('BAD_CLIPBOARD_IMAGE', 'Downloads image copy requires verified image bytes from the companion')
    }
    const binary = atob(request.data)
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    const image = await clipboardImageFromBlob(new Blob([bytes], { type: request.mimeType }))
    await writeVirtualClipboard(makeImageClipboardEntry({
      image,
      source: 'download',
      filename: request.filename,
      tabId: null,
      url: '',
      at: Date.now(),
    }))
    return {
      op: 'clipboard',
      action: 'copy',
      clipboard: clipboardMeta('virtual', {
        kind: 'image',
        chars: 0,
        source: 'download',
        filename: request.filename,
        ...image,
      }),
      totalMs: Math.round(performance.now() - started),
    }
  }
  const windowId = await getWindowId()
  const tab = await getActiveTab(windowId)
  assertCapturable(tab)
  if (request.source === 'image') {
    let extracted
    if (request.label !== undefined) {
      const target = resolveLabelTarget(tab, request.label)
      if (!target) throw missingLabelError(tab, request.label)
      extracted = await runInFrame(tab.id, target.frameId, extractImageForClipboard, [target.localId], 3_000)
    } else {
      extracted = await runInTab(tab.id, extractImageForClipboard, [0], 3_000)
    }
    if (!extracted || typeof extracted !== 'object') {
      throw new BrowserError('COPY_FAILED', 'Inspecting the image produced no result; take a fresh view and retry.')
    }
    if (extracted.ok === false) {
      throw new BrowserError(
        typeof extracted.code === 'string' ? extracted.code : 'COPY_FAILED',
        typeof extracted.message === 'string' ? extracted.message : 'Could not locate an image to copy.',
      )
    }
    const src = String(extracted.src ?? '').trim()
    if (!/^(?:https?:\/\/|data:image\/)/iu.test(src)) {
      throw new BrowserError('BAD_IMAGE_URL', 'Only http(s) and data:image/ sources can be copied to the clipboard')
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15_000)
    let blob
    try {
      const response = await fetch(src, { credentials: 'include', signal: controller.signal })
      if (!response.ok) throw new BrowserError('IMAGE_FETCH_FAILED', `Could not fetch the image (HTTP ${response.status})`)
      blob = await response.blob()
    } catch (error) {
      if (error instanceof BrowserError) throw error
      throw new BrowserError('IMAGE_FETCH_FAILED', `Could not fetch the image: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      clearTimeout(timer)
    }
    const image = await clipboardImageFromBlob(blob)
    await writeVirtualClipboard(makeImageClipboardEntry({
      image,
      source: 'image',
      tabId: tab.id,
      url: typeof tab.url === 'string' ? tab.url : '',
      at: Date.now(),
    }))
    return {
      op: 'clipboard',
      action: 'copy',
      clipboard: clipboardMeta('virtual', {
        kind: 'image',
        chars: 0,
        source: 'image',
        ...(request.label === undefined ? {} : { label: request.label }),
        ...image,
      }),
      totalMs: Math.round(performance.now() - started),
    }
  }
  let text = ''
  let totalChars = 0
  if (request.source === 'label') {
    const target = resolveLabelTarget(tab, request.label)
    if (!target) throw missingLabelError(tab, request.label)
    let read
    try {
      read = await runInFrame(tab.id, target.frameId, readLabelClipboardText, [target.localId], 3_000)
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
      if (code === 'SCRIPT_TIMEOUT') {
        throw new BrowserError('COPY_TIMEOUT', 'Reading this label did not complete. Take a fresh view and try again.')
      }
      throw error
    }
    if (!read || typeof read !== 'object') {
      throw new BrowserError('COPY_FAILED', `Reading label ${request.label} produced no result; the target frame may have changed. Take a fresh view before trying again.`)
    }
    if (read.ok === false) {
      throw new BrowserError(
        typeof read.code === 'string' ? read.code : 'COPY_FAILED',
        typeof read.message === 'string' ? read.message : `Could not read label ${request.label}.`,
      )
    }
    text = typeof read?.text === 'string' ? read.text : ''
    totalChars = Number.isFinite(Number(read?.totalChars)) ? Number(read.totalChars) : text.length
  } else {
    let selection
    try {
      selection = await runInTab(tab.id, readSelectionForClipboard, [100_000], 2_000)
    } catch (error) {
      throw new BrowserError('COPY_FAILED', `Could not read the page selection: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (selection?.collapsed === true || typeof selection?.text !== 'string' || selection.text.length === 0) {
      throw new BrowserError('CLIPBOARD_EMPTY', 'Nothing is selected on the page. Select text first with browser_select, or copy a labelled element with source:"label".')
    }
    text = selection.text
    totalChars = Number.isFinite(Number(selection.totalChars)) ? Number(selection.totalChars) : text.length
  }
  if (text.length === 0) {
    throw new BrowserError('CLIPBOARD_EMPTY', request.source === 'label' ? `Label ${request.label} has no text to copy.` : 'Nothing is selected on the page.')
  }
  const fitted = fitClipboardText(text)
  const originalChars = Math.max(totalChars, fitted.originalChars)
  const truncated = fitted.truncated || originalChars > fitted.chars
  if (request.target === 'system') {
    await writeSystemClipboard(fitted.text)
  } else {
    await writeVirtualClipboard(makeClipboardEntry({
      text: fitted.text,
      source: request.source,
      tabId: tab.id,
      url: typeof tab.url === 'string' ? tab.url : '',
      at: Date.now(),
    }))
  }
  return {
    op: 'clipboard',
    action: 'copy',
    clipboard: clipboardMeta(request.target, {
      chars: fitted.chars,
      preview: clipboardPreview(fitted.text),
      source: request.source,
      ...(request.label === undefined ? {} : { label: request.label }),
      ...(truncated ? { truncated: true, originalChars } : {}),
    }),
    totalMs: Math.round(performance.now() - started),
  }
}

/**
 * action read: return virtual text or a captured image. The system clipboard is
 * read only for an explicit target:"system" read. Returned text is capped at
 * 20k chars and the full length is reported separately.
 * @param {ReturnType<typeof parseClipboardArgs>} request
 */
async function clipboardRead(request) {
  const started = performance.now()
  if (request.target === 'system') {
    const raw = await readSystemClipboard()
    const clipped = clipClipboardText(raw, CLIPBOARD_READ_MAX_CHARS)
    return {
      op: 'clipboard',
      action: 'read',
      clipboard: clipboardMeta('system', { chars: raw.length, preview: clipboardPreview(clipped.text) }),
      text: clipped.text,
      totalChars: raw.length,
      offset: clipped.offset,
      truncated: clipped.truncated,
      totalMs: Math.round(performance.now() - started),
    }
  }
  const entry = await readVirtualClipboard()
  if (!entry || entry.kind !== 'image' && entry.text.length === 0) {
    throw new BrowserError('CLIPBOARD_EMPTY', 'The virtual clipboard is empty. Copy text or take a screenshot with to_clipboard:true first, or use target:"system".')
  }
  if (entry.kind === 'image') {
    return {
      op: 'clipboard',
      action: 'read',
      clipboard: {
        ...clipboardMeta('virtual', { kind: 'image', chars: 0, source: entry.source, ...entry.image }),
        ...(entry.tabId === null ? {} : { tabId: entry.tabId }),
        ...(entry.url.length === 0 ? {} : { url: entry.url }),
        ...(entry.at > 0 ? { at: entry.at } : {}),
      },
      image: entry.image,
      totalMs: Math.round(performance.now() - started),
    }
  }
  const clipped = clipClipboardText(entry.text, CLIPBOARD_READ_MAX_CHARS)
  return {
    op: 'clipboard',
    action: 'read',
    clipboard: {
      ...clipboardMeta('virtual', {
        chars: entry.chars,
        preview: clipboardPreview(clipped.text),
        source: entry.source,
      }),
      ...(entry.tabId === null ? {} : { tabId: entry.tabId }),
      ...(entry.url.length === 0 ? {} : { url: entry.url }),
      ...(entry.at > 0 ? { at: entry.at } : {}),
    },
    text: clipped.text,
    totalChars: entry.chars,
    offset: clipped.offset,
    truncated: clipped.truncated,
    totalMs: Math.round(performance.now() - started),
  }
}

/**
 * action write: store caller-supplied text (capped at 100k chars with a clear
 * marker) in the chosen clipboard.
 * @param {ReturnType<typeof parseClipboardArgs>} request
 */
async function clipboardWrite(request) {
  const started = performance.now()
  const fitted = fitClipboardText(request.text)
  if (request.target === 'system') {
    await writeSystemClipboard(fitted.text)
  } else {
    await writeVirtualClipboard(makeClipboardEntry({
      text: fitted.text,
      source: 'write',
      tabId: null,
      url: '',
      at: Date.now(),
    }))
  }
  return {
    op: 'clipboard',
    action: 'write',
    clipboard: clipboardMeta(request.target, {
      chars: fitted.chars,
      preview: clipboardPreview(fitted.text),
      source: 'write',
      ...(fitted.truncated ? { truncated: true, originalChars: fitted.originalChars } : {}),
    }),
    totalMs: Math.round(performance.now() - started),
  }
}

/** action clear: empty the virtual clipboard (the only clipboard it applies to). */
async function clipboardClear() {
  const started = performance.now()
  await clearVirtualClipboard()
  return {
    op: 'clipboard',
    action: 'clear',
    clipboard: clipboardMeta('virtual', { chars: 0, cleared: true }),
    totalMs: Math.round(performance.now() - started),
  }
}

export function imagePasteDeliveryResult({ pasteHandled, mutationObserved, dropDispatched, dropHandled, target }) {
  const handledBy = pasteHandled ? 'paste' : mutationObserved ? 'page-mutation' : dropHandled ? 'drop' : undefined
  return {
    ok: true,
    handled: handledBy !== undefined,
    pasteHandled,
    dropHandled,
    dropDispatched,
    ...(handledBy ? { handledBy } : {}),
    events: dropDispatched ? ['paste', 'drop'] : ['paste'],
    target,
  }
}

async function pasteImageDataTransfer(label, data) {
  const state = globalThis.__crazyagent
  const target = label > 0 ? state?.byId?.get(label) : document.activeElement
  if (!target || !target.isConnected) return { ok: false, code: 'NOT_EDITABLE', message: 'The image paste target is not connected to the page' }
  const binary = atob(data)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  const transfer = new DataTransfer()
  transfer.items.add(new File([bytes], 'crazyagent-capture.png', { type: 'image/png' }))
  const tag = target.tagName.toLowerCase()
  const role = target.getAttribute('role') ?? ''
  const targetInfo = {
    tag,
    editable: target.isContentEditable === true || tag === 'input' || tag === 'textarea' || role === 'textbox' || role === 'searchbox',
    body: tag === 'body',
  }
  let mutationObserved = false
  const observationRoot = tag === 'body' ? target : target.parentElement ?? target
  const observer = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node.nodeType === Node.ELEMENT_NODE
          && (node.tagName === 'IMG' || node.querySelector?.('img'))) mutationObserved = true
      }
    }
  })
  let pasteHandled = false
  let dropDispatched = false
  let dropHandled = false
  try {
    observer.observe(observationRoot, { childList: true, subtree: true })
    const paste = new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true, composed: true })
    target.dispatchEvent(paste)
    pasteHandled = paste.defaultPrevented
    if (!pasteHandled) {
      const started = performance.now()
      while (!mutationObserved && performance.now() - started < 400) {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
    if (!pasteHandled && !mutationObserved) {
      const drop = new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true, composed: true })
      dropDispatched = true
      target.dispatchEvent(drop)
      dropHandled = drop.defaultPrevented
    }
  } finally {
    observer.disconnect()
  }
  return { pasteHandled, mutationObserved, dropDispatched, dropHandled, target: targetInfo }
}

async function syntheticImagePaste(settings, request, entry, tab) {
  const delivered = await runInTab(tab.id, pasteImageDataTransfer, [request.label ?? 0, entry.image.data], 3_000)
  if (delivered?.ok === false) throw new BrowserError(delivered.code ?? 'PASTE_FAILED', delivered.message ?? 'The image paste target is unavailable')
  if (!delivered || typeof delivered !== 'object') throw new BrowserError('PASTE_FAILED', 'The page did not return image paste evidence')
  const synthetic = imagePasteDeliveryResult(delivered)
  const activeTab = await getActiveTab(await getWindowId()).catch(() => tab)
  const { payload } = await buildActionView(activeTab, settings, actionViewForTab(activeTab, request.view), {
    changed: synthetic.handled ? true : null,
    signals: synthetic.handled ? ['synthetic-paste-handled'] : [],
  })
  return { ...payload, synthetic }
}

/**
 * action paste: insert clipboard content into the page. Virtual text (and system
 * with rich:false) uses the existing typeText path. Rich system content uses one
 * trusted Ctrl+V. Virtual images first preserve the OS clipboard in memory, then
 * stage the PNG, dispatch Ctrl+V, and restore the prior formats.
 * @param {import('./protocol.js').Settings} settings
 * @param {ReturnType<typeof parseClipboardArgs>} request
 */
async function clipboardPaste(settings, request) {
  const started = performance.now()
  const dispatchRichPaste = async () => {
    if (request.label !== undefined) {
      const focused = await click(settings, { label: request.label, view: 'none' })
      if (focused?.navigated === true) {
        throw new BrowserError('PASTE_NAVIGATED', `Label ${request.label} navigated the page instead of focusing a field; take a fresh view and paste into the loaded page.`)
      }
    }
    return pressKey(settings, { key: 'v', modifiers: ['ctrl'], view: request.view })
  }
  if (request.target === 'system' && request.rich) {
    const keyed = await dispatchRichPaste()
    const trusted = keyed?.pressed?.trusted === true
    return {
      ...keyed,
      op: 'clipboard',
      action: 'paste',
      clipboard: clipboardMeta('system', { chars: null, rich: true }),
      pasted: {
        chars: null,
        mode: 'keys',
        ...(request.label === undefined ? {} : { label: request.label }),
        via: 'keys',
        trusted,
        rich: true,
        note: trusted
          ? 'rich content (text, images) was pasted by the page via trusted Ctrl+V'
          : 'the trusted Ctrl+V dispatch failed, so a synthetic paste cannot land; focus the page and retry',
      },
      totalMs: Math.round(performance.now() - started),
    }
  }
  const virtualEntry = request.target === 'virtual' ? await readVirtualClipboard() : undefined
  if (virtualEntry?.kind === 'image') {
    if (!request.rich) throw new BrowserError('CLIPBOARD_NO_TEXT', 'The virtual clipboard holds an image, not text. Paste with rich:true (the default).')
    if (request.submit) throw new BrowserError('BAD_SUBMIT', 'submit is supported only for text pastes; an image paste already inserts at the current selection.')
    const windowId = await getWindowId()
    const tab = await getActiveTab(windowId)
    let preserved
    let restoreError
    let keyed
    let pasteError
    if (request.forceSynthetic === true) {
      keyed = await syntheticImagePaste(settings, request, virtualEntry, tab)
    } else {
      try {
        try {
          preserved = await preserveSystemClipboard()
        } catch (error) {
          restoreError = error
        }
        await writeImageToSystemClipboard(virtualEntry.image)
        keyed = await dispatchRichPaste()
      } catch (error) {
        pasteError = error
      }
      if (preserved !== undefined) {
        try {
          await restoreSystemClipboard(preserved)
        } catch (error) {
          restoreError = error
        }
      }
      if (pasteError?.code === 'CLIPBOARD_DENIED' && request.osStage === true) {
        return {
          op: 'clipboard',
          action: 'paste',
          osStageNeeded: true,
          clipboard: clipboardMeta('virtual', {
            kind: 'image',
            chars: 0,
            rich: true,
            source: virtualEntry.source,
            ...(virtualEntry.filename ? { filename: virtualEntry.filename } : {}),
            ...virtualEntry.image,
          }),
          image: virtualEntry.image,
          totalMs: Math.round(performance.now() - started),
        }
      }
      if (pasteError?.code === 'CLIPBOARD_DENIED') {
        try {
          keyed = await syntheticImagePaste(settings, request, virtualEntry, tab)
          pasteError = undefined
        } catch (error) {
          pasteError.message += ` Synthetic paste also failed: ${error instanceof Error ? error.message : String(error)}`
        }
      }
    }
    if (pasteError) {
      if (restoreError) pasteError.message += ` The previous system clipboard could not be restored: ${restoreError.message}`
      throw pasteError
    }
    const synthetic = keyed?.synthetic
    const trusted = synthetic ? false : keyed?.pressed?.trusted === true
    return {
      ...keyed,
      op: 'clipboard',
      action: 'paste',
      clipboard: clipboardMeta('virtual', { kind: 'image', chars: 0, rich: true, source: virtualEntry.source, ...virtualEntry.image }),
      pasted: {
        chars: null,
        mode: synthetic ? 'synthetic' : 'keys',
        ...(request.label === undefined ? {} : { label: request.label }),
        via: synthetic ? 'synthetic' : 'keys',
        trusted,
        rich: true,
        width: virtualEntry.image.width,
        height: virtualEntry.image.height,
        systemPreserved: preserved !== undefined,
        systemRestored: preserved !== undefined && restoreError === undefined,
        systemStaged: synthetic === undefined,
        ...(synthetic ? {
          handled: synthetic.handled,
          pasteHandled: synthetic.pasteHandled,
          dropHandled: synthetic.dropHandled,
          dropDispatched: synthetic.dropDispatched,
          handledBy: synthetic.handledBy,
          target: synthetic.target,
        } : {}),
        ...(restoreError ? { systemRestoreError: restoreError.message } : {}),
        note: synthetic
          ? synthetic.handled
            ? 'a page handler consumed the synthetic image event; inspect the page to verify the attachment'
            : 'no page handler consumed the synthetic image event; the app may require a real OS clipboard paste'
          : trusted
            ? 'the agent image was pasted by the page via one trusted Ctrl+V; do not repeat it blindly'
            : 'the trusted Ctrl+V dispatch failed, so the image probably did not paste',
      },
      totalMs: Math.round(performance.now() - started),
    }
  }
  let text = ''
  let totalChars = 0
  let source = 'unknown'
  if (request.target === 'system') {
    text = await readSystemClipboard()
    totalChars = text.length
    source = 'system'
  } else {
    const entry = virtualEntry
    if (!entry || entry.text.length === 0) {
      throw new BrowserError('CLIPBOARD_EMPTY', 'The virtual clipboard is empty. Copy text first (action "copy" or "write"), or take a screenshot with to_clipboard:true.')
    }
    text = entry.text
    totalChars = entry.chars
    source = entry.source
  }
  const clipped = clipClipboardText(text, CLIPBOARD_TYPE_MAX_CHARS)
  const truncated = clipped.truncated
  const typed = await typeText(settings, {
    text: clipped.text,
    ...(request.label === undefined ? {} : { label: request.label }),
    mode: request.mode,
    submit: request.submit,
    view: request.view,
  })
  const pastedChars = Number.isFinite(Number(typed?.typed?.chars)) ? Number(typed.typed.chars) : clipped.chars
  // A canvas editor (Sheets/Slides/Docs) reports `verified:false`: the text was
  // dispatched, but nothing proves it landed, and on Sheets it silently no-ops.
  // The result must not read as a completed paste (2026-12-02: ok:true with an
  // exact-duplicate image while no cell changed).
  const unverified = typed?.typed?.verified === false
  return {
    ...typed,
    op: 'clipboard',
    action: 'paste',
    clipboard: clipboardMeta(request.target, {
      chars: totalChars,
      preview: clipboardPreview(clipped.text),
      source,
      ...(truncated ? { truncated: true, originalChars: totalChars } : {}),
    }),
    pasted: {
      chars: pastedChars,
      mode: request.mode,
      ...(request.label === undefined ? {} : { label: request.label }),
      via: request.target === 'system' ? 'system' : 'virtual',
      submitted: typed?.typed?.submitted === true,
      ...(truncated ? { truncated: true, totalChars } : {}),
      ...(unverified ? { unverified: true } : {}),
    },
    ...(unverified ? {
      unverified: true,
      note: 'The text was dispatched into a canvas editor and no readback proves it landed. Inspect the page before reporting the paste as done; on Google Sheets a text paste into cells needs a real clipboard paste.',
    } : {}),
    totalMs: Math.round(performance.now() - started),
  }
}

/**
 * Dispatch one validated clipboard call.
 * @param {import('./protocol.js').Settings} settings
 * @param {Record<string, any>} args
 */
async function clipboardOp(settings, args) {
  const request = parseClipboardArgs(args)
  switch (request.action) {
    case 'copy': return clipboardCopy(request)
    case 'read': return clipboardRead(request)
    case 'write': return clipboardWrite(request)
    case 'paste': return clipboardPaste(settings, request)
    case 'clear': return clipboardClear()
    default: throw new BrowserError('BAD_CLIPBOARD_ACTION', `Unsupported clipboard action: ${String(request.action)}`)
  }
}

const DOCS_DEADLINE_MS = 55_000
const DOCS_FORMAT_DEADLINE_MS = 120_000
const DOCS_PARAGRAPH_STYLES = ['Normal text', 'Title', 'Subtitle', 'Heading 1', 'Heading 2', 'Heading 3', 'Heading 4', 'Heading 5', 'Heading 6']
const DOCS_FORMAT_ATTRIBUTES = ['paragraph_style', 'font_size', 'bold', 'italic', 'underline', 'font']
const docsTabLocks = new Map()

/** @param {unknown} value */
export function parseDocsMatchCounter(value) {
  const text = String(value ?? '').replace(/\s+/gu, ' ').trim()
  const matches = [...text.matchAll(/(?:^|\D)(\d+)\s+of\s+(\d+)(?!\d)/giu)]
  if (matches.length !== 1) return undefined
  const current = Number(matches[0][1])
  const total = Number(matches[0][2])
  if (!Number.isSafeInteger(current) || !Number.isSafeInteger(total)) return undefined
  return { current, total, text: `${current} of ${total}` }
}


function docsFailure(stage, code, message) {
  const error = new BrowserError(code.startsWith('DOCS_') ? code : `DOCS_${code}`, `[${stage}] ${message}`)
  error.stage = stage
  return error
}


/**
 * Self-contained Docs probes. All targets are resolved by role and accessible
 * name; coordinates exist only long enough for the next trusted click.
 */
export function docsPageProbe(command, args = {}) {
  const normalize = value => String(value ?? '').replace(/\s+/gu, ' ').trim()
  const gridMetrics = (gridRect, cellRect, selectedRows, selectedColumns, rows, columns) => {
    const cellWidth = cellRect.width / selectedColumns
    const cellHeight = cellRect.height / selectedRows
    const maxColumns = Math.floor((gridRect.width + 0.5) / cellWidth)
    const maxRows = Math.floor((gridRect.height + 0.5) / cellHeight)
    const within = rows <= maxRows && columns <= maxColumns
    return {
      maxRows,
      maxColumns,
      within,
      point: within ? {
        x: Math.round(gridRect.left + (columns - 0.5) * cellWidth),
        y: Math.round(gridRect.top + (rows - 0.5) * cellHeight),
      } : undefined,
    }
  }
  const fontName = value => normalize(value).replace(/\s+(?:▸|›|»|▶|►)$/u, '')
  const visible = element => {
    if (!(element instanceof Element) || !element.isConnected) return false
    if (element.closest('[aria-hidden="true"],[inert]')) return false
    const style = getComputedStyle(element)
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
  const hitVisible = element => {
    if (!(element instanceof Element) || !element.isConnected || element.closest('[aria-hidden="true"],[inert]')) return false
    const rect = element.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return false
    const x = rect.left + rect.width / 2
    const y = rect.top + rect.height / 2
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false
    const hit = document.elementFromPoint(x, y)
    return hit === element || element.contains(hit)
  }
  const role = element => {
    const explicit = element.getAttribute('role')
    if (explicit) return explicit
    if (element.matches('input,textarea')) return 'textbox'
    if (element.matches('button')) return 'button'
    return ''
  }
  const name = element => {
    const labelledBy = element.getAttribute('aria-labelledby')
    if (labelledBy) return normalize(labelledBy.split(/\s+/u).map(id => document.getElementById(id)?.textContent ?? '').join(' '))
    return normalize(element.getAttribute('aria-label') || element.innerText || element.textContent || element.getAttribute('title'))
  }
  const nodes = (wanted, root = document, includeHidden = false) => {
    const selector = wanted === 'textbox'
      ? '[role="textbox"],input,textarea'
      : wanted === 'button' ? '[role="button"],button' : `[role="${wanted}"]`
    return [...root.querySelectorAll(selector)].filter(element => role(element) === wanted && (includeHidden || visible(element)))
  }
  const exact = (wanted, wantedName, root = document, includeHidden = false) => nodes(wanted, root, includeHidden).filter(element => name(element) === wantedName)
  const disabled = element => element.disabled === true || element.getAttribute('aria-disabled') === 'true' || element.matches(':disabled')
  const selected = element => element.getAttribute('aria-checked') === 'true'
    || element.getAttribute('aria-selected') === 'true'
    || Boolean(element.querySelector('input[type="checkbox"]:checked,[role="checkbox"][aria-checked="true"]'))
  const point = element => {
    const rect = element.getBoundingClientRect()
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
  }
  const failure = (code, message) => ({ ok: false, code, message })
  const one = (elements, description) => {
    if (elements.length !== 1) return { error: failure(elements.length > 1 ? 'AMBIGUOUS_CONTROL' : 'CONTROL_NOT_FOUND', `${description}: expected one exact control, found ${elements.length}`) }
    return { element: elements[0] }
  }
  const findBoxes = () => exact('textbox', 'Find in document')
  const counterText = box => {
    let container = box.parentElement
    for (let depth = 0; container && depth < 8; depth += 1, container = container.parentElement) {
      const text = normalize(container.textContent)
      if (/\d+\s+of\s+\d+/iu.test(text)) return text
    }
    return ''
  }
  const readFind = () => {
    const boxes = findBoxes()
    if (boxes.length === 0) return { ok: true, open: false }
    if (boxes.length !== 1) return failure('AMBIGUOUS_FIND', `Expected one Find in document textbox, found ${boxes.length}`)
    const box = boxes[0]
    const raw = counterText(box)
    const matches = [...raw.matchAll(/(?:^|\D)(\d+)\s+of\s+(\d+)(?!\d)/giu)]
    const match = matches.length === 1 ? matches[0] : undefined
    return {
      ok: true,
      open: true,
      enabled: !disabled(box),
      focused: document.activeElement === box,
      value: String(box.value ?? ''),
      counterText: raw,
      match: match ? { current: Number(match[1]), total: Number(match[2]), text: `${Number(match[1])} of ${Number(match[2])}` } : undefined,
    }
  }
  const replaceControls = () => {
    const replacements = exact('textbox', 'Replace with', document, true)
    if (replacements.length !== 1) return { error: failure('AMBIGUOUS_REPLACE', `Expected one Replace with textbox, found ${replacements.length}`) }
    const replacement = replacements[0]
    let container = replacement.parentElement
    for (let depth = 0; container && depth < 10; depth += 1, container = container.parentElement) {
      const replace = exact('button', 'Replace', container, true)
      const replaceAll = exact('button', 'Replace all', container, true)
      const close = exact('button', 'Close', container, true)
      if (replace.length === 1 && replaceAll.length === 1 && close.length === 1) {
        return { replacement, replace: replace[0], close: close[0] }
      }
    }
    return { error: failure('REPLACE_CONTROLS', 'The scoped Replace, Replace all, and Close controls are missing or ambiguous') }
  }
  const readReplace = () => {
    const finds = exact('textbox', 'Find', document, true)
    const replacements = exact('textbox', 'Replace with', document, true)
    if (finds.length === 0 && replacements.length === 0) return { ok: true, open: false }
    if (finds.length !== 1 || replacements.length !== 1) {
      return failure('AMBIGUOUS_REPLACE', `Expected one Find and one Replace with textbox, found ${finds.length} and ${replacements.length}`)
    }
    const find = finds[0]
    const controls = replaceControls()
    if (controls.error) return controls.error
    const { replacement, replace, close } = controls
    const raw = counterText(find)
    const matches = [...raw.matchAll(/(?:^|\D)(\d+)\s+of\s+(\d+)(?!\d)/giu)]
    const match = matches.length === 1 ? matches[0] : undefined
    return {
      ok: true,
      open: finds.some(hitVisible) || replacements.some(hitVisible),
      findEnabled: !disabled(find),
      replacementEnabled: !disabled(replacement),
      findValue: String(find.value ?? ''),
      replacementValue: String(replacement.value ?? ''),
      counterText: raw,
      match: match ? { current: Number(match[1]), total: Number(match[2]), text: `${Number(match[1])} of ${Number(match[2])}` } : undefined,
      replace: disabled(replace) ? undefined : point(replace),
      close: disabled(close) ? undefined : point(close),
    }
  }
  const menuItemMatch = (element, wantedName) => {
    const raw = name(element)
    if (raw === wantedName) return true
    const stripped = raw
      .replace(/\s+(?:Ctrl|Cmd|⌘|Alt|Option|Shift)\+[^\s]+$/iu, '')
      .replace(/\s+(?:Updated|New|Premium|Beta)$/iu, '')
      .trim()
    return stripped === wantedName
  }
  const menuControl = wantedName => {
    const all = nodes('menuitem').filter(element => menuItemMatch(element, wantedName))
    const items = all.filter(hitVisible)
    if (items.length === 0) {
      if (all.length === 1 && typeof all[0].scrollIntoView === 'function') {
        all[0].scrollIntoView({ block: 'nearest', inline: 'nearest' })
        let scrolled = all.filter(hitVisible)
        if (scrolled.length === 0) {
          all[0].scrollIntoView({ block: 'center', inline: 'nearest' })
          scrolled = all.filter(hitVisible)
        }
        if (scrolled.length === 1) {
          return { ok: true, present: true, point: disabled(scrolled[0]) ? undefined : point(scrolled[0]), disabled: disabled(scrolled[0]) }
        }
      }
      return { ok: true, present: false }
    }
    if (items.length !== 1) return failure('AMBIGUOUS_CONTROL', `Expected one ${wantedName} menu item, found ${items.length}`)
    return { ok: true, present: true, point: disabled(items[0]) ? undefined : point(items[0]), disabled: disabled(items[0]) }
  }
  const renameState = () => {
    const renames = exact('textbox', 'Rename')
    if (renames.length === 0) return { ok: true, present: false }
    if (renames.length !== 1) return failure('RENAME_CONTROLS', `Expected one Rename textbox, found ${renames.length}`)
    const input = renames[0]
    return {
      ok: true,
      present: true,
      enabled: !disabled(input),
      value: String(input.value ?? ''),
      focused: document.activeElement === input,
      point: point(input),
      title: document.title,
    }
  }
  const pageSetupState = () => {
    const papers = exact('combobox', 'Paper size').filter(hitVisible)
    if (papers.length === 0) return { ok: true, open: false }
    if (papers.length !== 1) return failure('AMBIGUOUS_DIALOG', `Expected one Paper size control, found ${papers.length}`)
    const paper = papers[0]
    const margins = {}
    for (const side of ['Top', 'Bottom', 'Left', 'Right']) {
      const boxes = exact('textbox', side).filter(hitVisible)
      if (boxes.length !== 1) return failure('AMBIGUOUS_DIALOG', `Expected one ${side} margin textbox, found ${boxes.length}`)
      const box = boxes[0]
      margins[side] = {
        value: String(box.value ?? '').trim(),
        focused: document.activeElement === box,
        point: disabled(box) ? undefined : point(box),
      }
    }
    const orientation = wanted => {
      const labels = [...document.querySelectorAll('label,[role="radio"]')]
        .filter(element => normalize(element.innerText || element.textContent || element.getAttribute('aria-label')) === wanted)
        .filter(hitVisible)
      if (labels.length !== 1) return { error: failure('AMBIGUOUS_CONTROL', `Expected one ${wanted} orientation control, found ${labels.length}`) }
      const element = labels[0]
      const linked = element.htmlFor ? document.getElementById(element.htmlFor) : undefined
      const input = element.matches('input[type="radio"]') ? element : element.querySelector('input[type="radio"]') ?? linked
      const selected = element.getAttribute('aria-checked') === 'true' || input?.checked === true
      return { ok: true, selected, point: disabled(element) ? undefined : point(element) }
    }
    const portrait = orientation('Portrait')
    if (portrait.error) return portrait.error
    const landscape = orientation('Landscape')
    if (landscape.error) return landscape.error
    const ok = one(exact('button', 'OK').filter(hitVisible), 'Page setup OK')
    if (ok.error) return ok.error
    return {
      ok: true,
      open: true,
      paperSize: normalize(paper.querySelector('input')?.value ?? paper.innerText ?? paper.textContent),
      paperPoint: disabled(paper) ? undefined : point(paper),
      portrait: portrait.selected,
      portraitPoint: portrait.point,
      landscape: landscape.selected,
      landscapePoint: landscape.point,
      margins,
      okPoint: disabled(ok.element) ? undefined : point(ok.element),
    }
  }
  const pagePaperMenu = () => {
    const rows = [...nodes('option'), ...nodes('menuitem')].filter(hitVisible)
      .filter(element => /^Letter(?:\s*\(|\s*$)/u.test(name(element)))
    if (rows.length !== 1) return failure('AMBIGUOUS_CONTROL', `Expected one Letter paper-size row, found ${rows.length}`)
    return { ok: true, point: point(rows[0]) }
  }
  const mainToolbar = () => one([...exact('toolbar', 'Main'), ...exact('toolbar', 'Main toolbar')], 'Main toolbar')
  const paragraphStyles = ['Normal text', 'Title', 'Subtitle', 'Heading 1', 'Heading 2', 'Heading 3', 'Heading 4', 'Heading 5', 'Heading 6']
  const isParagraphStyleOption = element => {
    const controlName = name(element)
    return /^Styles list\./u.test(controlName) || paragraphStyles.includes(fontName(controlName))
  }
  const fontControl = () => {
    const toolbar = mainToolbar()
    if (toolbar.error) return toolbar
    const options = nodes('option', toolbar.element)
    const controls = [...nodes('button', toolbar.element), ...nodes('combobox', toolbar.element), ...options]
      .filter(element => /^Font list(?:\.\s+.+?\s+selected\.)?$/u.test(name(element)))
    if (controls.length > 0) return one(controls, 'Main toolbar Font list')
    const styleIndexes = options.reduce((matches, element, index) => {
      if (isParagraphStyleOption(element)) matches.push(index)
      return matches
    }, [])
    if (styleIndexes.length > 1) return { error: failure('AMBIGUOUS_CONTROL', `Main toolbar Styles list: expected one exact control, found ${styleIndexes.length}`) }
    const next = styleIndexes.length === 1 ? options[styleIndexes[0] + 1] : undefined
    const candidate = next && !/^Font size list\./u.test(name(next)) ? [next] : []
    return one(candidate, 'Main toolbar Font list')
  }
  const toolbarState = () => {
    const control = fontControl()
    if (control.error) return control.error
    const controlName = name(control.element)
    const match = /^Font list\.\s+(.+?)\s+selected\.$/u.exec(controlName)
    return { ok: true, controlName, font: match ? fontName(match[1]) : fontName(controlName) }
  }
  const paragraphStyleControl = () => {
    const toolbar = mainToolbar()
    if (toolbar.error) return toolbar
    const controls = nodes('option', toolbar.element).filter(isParagraphStyleOption)
    return one(controls, 'Main toolbar Styles list')
  }
  const paragraphStyleState = () => {
    const control = paragraphStyleControl()
    if (control.error) return control.error
    const controlName = name(control.element)
    const match = /^Styles list\.\s+(.+?)\s+selected\.$/u.exec(controlName)
    const plainName = fontName(controlName)
    return {
      ok: true,
      paragraphStyle: match ? fontName(match[1]) : paragraphStyles.includes(plainName) ? plainName : undefined,
      paragraphStylePoint: disabled(control.element) ? undefined : point(control.element),
    }
  }
  const paragraphStyleMenu = wanted => {
    const rows = nodes('menuitemradio').filter(element => fontName(name(element)) === wanted)
    if (rows.length > 1) return failure('AMBIGUOUS_CONTROL', `Expected one ${wanted} paragraph-style row, found ${rows.length}`)
    const row = rows[0]
    if (row && disabled(row)) return failure('CONTROL_DISABLED', `${wanted} paragraph style is disabled`)
    return { ok: true, open: Boolean(row), point: row ? point(row) : undefined }
  }
  const fontSizeState = () => {
    const toolbar = mainToolbar()
    if (toolbar.error) return toolbar
    const control = one(exact('textbox', 'Font size', toolbar.element), 'Main toolbar Font size')
    if (control.error) return control.error
    const options = nodes('option', toolbar.element).filter(element => /^Font size list\./u.test(name(element)))
    if (options.length > 1) return failure('AMBIGUOUS_CONTROL', `Expected at most one Font size list option, found ${options.length}`)
    const match = options.length === 1 ? /^Font size list\.\s+(\d+(?:\.\d+)?)\s+selected\.$/u.exec(name(options[0])) : undefined
    const value = String(control.element.value ?? '').trim()
    const focused = document.activeElement === control.element
    const fieldPoint = point(control.element)
    let focusDiagnostic
    if (!focused && args.fontSizeClick) {
      const { x, y } = args.fontSizeClick
      const hit = document.elementFromPoint(x, y)
      const identity = element => element === control.element ? 'font-size field' : element?.localName?.slice(0, 40) ?? 'none'
      focusDiagnostic = { active: identity(document.activeElement), hitAtClick: identity(hit), click: { x, y }, field: fieldPoint }
    }
    return {
      ok: true,
      fontSize: match ? Number(match[1]) : /^\d+(?:\.\d+)?$/u.test(value) ? Number(value) : undefined,
      fontSizeValue: value,
      fontSizeFocused: focused,
      fontSizePoint: disabled(control.element) ? undefined : fieldPoint,
      ...focusDiagnostic ? { focusDiagnostic } : {},
    }
  }
  const toggleState = attribute => {
    const toolbar = mainToolbar()
    if (toolbar.error) return toolbar
    const names = {
      bold: ['Bold', 'Bold (Ctrl+B)'],
      italic: ['Italic', 'Italic (Ctrl+I)'],
      underline: ['Underline', 'Underline (Ctrl+U)'],
      numbered: ['Numbered list', 'Numbered list (Ctrl+Shift+7)'],
      bulleted: ['Bulleted list', 'Bulleted list (Ctrl+Shift+8)'],
      checklist: ['Checklist', 'Checklist (Ctrl+Shift+9)'],
    }
    const localControls = nodes('button', toolbar.element, true).filter(element => names[attribute].includes(name(element)))
    const controls = localControls.length === 0
      ? nodes('button', document).filter(hitVisible).filter(element => names[attribute].includes(name(element)))
      : localControls
    if (controls.length === 0) {
      // Below about 1300 CSS px Docs moves the list buttons into an overflow
      // that its More button opens. Docs marks that button aria-disabled even
      // though clicking it opens the overflow (seen live 2026-11-19 at 1162 px),
      // so only a natively disabled control is refused here. A More that
      // reveals nothing just leaves the caller's wait to time out.
      const more = one(exact('button', 'More', toolbar.element).filter(hitVisible), 'Main toolbar More')
      if (!more.error && more.element.disabled !== true && !more.element.matches(':disabled')) {
        return { ok: true, pressed: undefined, revealPoint: point(more.element) }
      }
    }
    const control = one(controls, `Main toolbar ${attribute}`)
    if (control.error) return control.error
    if (disabled(control.element)) return failure('CONTROL_DISABLED', `${attribute} is disabled`)
    const pressed = control.element.getAttribute('aria-pressed')
    if (pressed !== 'true' && pressed !== 'false') return failure('FORMAT_STATE_UNKNOWN', `${attribute} does not expose an exact aria-pressed state`)
    return { ok: true, pressed: pressed === 'true' }
  }
  const formatState = attributes => {
    if (!Array.isArray(attributes) || attributes.length === 0 || new Set(attributes).size !== attributes.length) {
      return failure('BAD_PROBE', 'format requires a non-empty list of distinct attributes')
    }
    const result = { ok: true }
    for (const attribute of attributes) {
      if (attribute === 'font') {
        const state = toolbarState()
        if (!state.ok) return state
        result.font = state.font
      } else if (attribute === 'paragraph_style') {
        const state = paragraphStyleState()
        if (!state.ok) return state
        Object.assign(result, state)
      } else if (attribute === 'font_size') {
        const state = fontSizeState()
        if (!state.ok) return state
        Object.assign(result, state)
      } else if (['bold', 'italic', 'underline', 'numbered', 'bulleted', 'checklist'].includes(attribute)) {
        const state = toggleState(attribute)
        if (!state.ok) return state
        result[attribute] = state.pressed
        if (state.revealPoint) result.revealPoint = state.revealPoint
      } else {
        return failure('BAD_PROBE', `Unknown format attribute ${String(attribute)}`)
      }
    }
    return result
  }
  const menuState = wanted => {
    const exactRows = nodes('menuitemcheckbox').filter(element => fontName(name(element)) === wanted)
    let matches = exactRows.filter(hitVisible)
    // The font list scrolls inside the menu (div.docs-fontmenu-fonts, about
    // 300 px on a docked viewport), so a font outside the recent five can sit
    // below its fold: Roboto Mono did, and the lookup fell through to More
    // fonts. Scroll one unique exact row into view and re-measure; never
    // choose between duplicates, and never return a point the hit test cannot see.
    if (matches.length === 0 && exactRows.length === 1 && typeof exactRows[0].scrollIntoView === 'function') {
      exactRows[0].scrollIntoView({ block: 'nearest', inline: 'nearest' })
      matches = exactRows.filter(hitVisible)
    }
    const menus = new Set(matches.map(element => element.closest('[role="menu"]')))
    if (menus.size > 1 || matches.length > 1 && matches.some(element => element.closest('[role="menu"]') === null)) {
      return failure('DUPLICATE_FONT', `Font menu contains ${matches.length} conflicting exact ${wanted} rows`)
    }
    if (matches.some(disabled)) return failure('FONT_DISABLED', `Font ${wanted} has a disabled exact row`)
    const checked = matches.filter(selected)
    const exactRow = checked[0] ?? matches[0]
    const more = exact('menuitem', 'More fonts').filter(hitVisible)
    if (more.length > 1) return failure('AMBIGUOUS_CONTROL', 'More fonts is ambiguous')
    return {
      ok: true,
      found: Boolean(exactRow),
      checked: checked.length > 0,
      point: exactRow ? point(exactRow) : undefined,
      moreFonts: more.length === 1 && !disabled(more[0]) ? point(more[0]) : undefined,
    }
  }
  const dialogParts = () => {
    const searches = exact('textbox', 'Search')
    const lists = exact('listbox', 'List of fonts')
    if (searches.length > 1 || lists.length > 1) return { error: failure('AMBIGUOUS_DIALOG', 'The Fonts dialog controls are ambiguous') }
    const search = searches[0]
    const list = lists[0]
    const anchor = list || search
    const dialog = anchor?.closest('[role="dialog"]') || (anchor ? anchor.parentElement : undefined)
    return { search, list, dialog: dialog || document }
  }
  const dialogState = wanted => {
    const parts = dialogParts()
    if (parts.error) return parts.error
    if (!parts.search && !parts.list) return { ok: true, open: false }
    const root = parts.dialog
    const noFonts = [...root.querySelectorAll('*')].some(element => visible(element) && normalize(element.innerText) === 'No fonts found.')
    const options = parts.list ? nodes('option', parts.list, true) : []
    const visibleOptions = options.filter(visible)
    const matches = options.filter(element => fontName(element.innerText) === wanted)
    if (matches.length > 1) return failure('DUPLICATE_FONT', `Fonts list contains ${matches.length} exact ${wanted} rows`)
    const row = matches[0]
    if (row && !visible(row)) return failure('FONT_HIDDEN', `Font ${wanted} has a hidden exact row`)
    if (row && disabled(row)) return failure('FONT_DISABLED', `Font ${wanted} is disabled`)
    const done = one(exact('button', 'Done', root), 'Done')
    const cancel = one(exact('button', 'Cancel', root), 'Cancel')
    if (done.error || cancel.error) return failure('DIALOG_CONTROLS', 'Done or Cancel is missing or ambiguous')
    const removals = exact('button', `Remove ${wanted}`, document).filter(hitVisible)
    if (removals.length > 1) return failure('AMBIGUOUS_CONTROL', `Remove ${wanted} is ambiguous`)
    const added = removals.length === 1
    // The list keeps its previous rows for a moment after the search changes:
    // live, the unfiltered 50-font list (Merriweather at y=854 on a 686 px
    // viewport) held still for 150 ms before the filtered rows arrived, long
    // enough to pass as settled, so the add click landed off screen. Only rows
    // Docs has filtered for this query count (every row contains it, or "No
    // fonts found."), and only a row the hit test can see gets a click point.
    const query = wanted.toLowerCase()
    const applied = noFonts || visibleOptions.length > 0
      && visibleOptions.every(element => fontName(element.innerText).toLowerCase().includes(query))
    let reachable = row ? hitVisible(row) : false
    if (row && applied && !reachable && typeof row.scrollIntoView === 'function') {
      row.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      reachable = hitVisible(row)
    }
    return {
      ok: true,
      open: true,
      searchEnabled: parts.search ? !disabled(parts.search) : false,
      searchValue: parts.search ? String(parts.search.value ?? '') : undefined,
      noFonts,
      applied,
      signature: visibleOptions.map(element => `${fontName(element.innerText)}:${selected(element)}`).join('|') + `:empty=${noFonts}:added=${added}`,
      found: Boolean(row),
      reachable,
      checked: row ? selected(row) : false,
      added,
      point: row && reachable ? point(row) : undefined,
      done: !disabled(done.element) ? point(done.element) : undefined,
      cancel: !disabled(cancel.element) ? point(cancel.element) : undefined,
    }
  }
  const setText = (wantedRole, wantedName, value, includeHidden = false) => {
    const found = one(exact(wantedRole, wantedName, document, includeHidden), wantedName)
    if (found.error) return found.error
    const element = found.element
    if (disabled(element)) return failure('CONTROL_DISABLED', `${wantedName} is disabled`)
    const prototype = element.matches('textarea') ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set
    if (setter) setter.call(element, value)
    else element.value = value
    element.dispatchEvent(new Event('input', { bubbles: true }))
    element.dispatchEvent(new Event('change', { bubbles: true }))
    return { ok: true, value: String(element.value ?? ''), readback: String(element.value ?? '') === value }
  }

  const documentContent = () => {
    const boxes = exact('textbox', 'Document content', document, true)
    if (boxes.length !== 1) return failure('DOC_CONTENT_AMBIGUOUS', `Expected one Document content editor, found ${boxes.length}`)
    return { ok: true, present: true, focused: document.activeElement === boxes[0] }
  }
  const focusDocument = () => {
    const boxes = exact('textbox', 'Document content', document, true)
    if (boxes.length !== 1) return failure('DOC_CONTENT_AMBIGUOUS', `Expected one Document content editor, found ${boxes.length}`)
    boxes[0].focus({ preventScroll: true })
    return { ok: true, focused: document.activeElement === boxes[0] }
  }
  const pasteHtml = (html, text) => {
    const boxes = exact('textbox', 'Document content', document, true)
    if (boxes.length === 0) {
      for (const frame of document.querySelectorAll('iframe')) {
        try {
          const doc = frame.contentDocument
          if (doc) boxes.push(...exact('textbox', 'Document content', doc, true))
        } catch {}
      }
    }
    if (boxes.length !== 1) return { ...failure('DOC_CONTENT_AMBIGUOUS', `Expected one Document content editor, found ${boxes.length}`), mutationPossible: false }
    const box = boxes[0]
    box.focus({ preventScroll: true })
    const win = box.ownerDocument?.defaultView ?? window
    if (typeof win?.DataTransfer !== 'function' || typeof win?.ClipboardEvent !== 'function') {
      return { ok: true, handled: false, reason: 'clipboard-event-unavailable', mutationPossible: false }
    }
    const transfer = new win.DataTransfer()
    transfer.setData('text/html', String(html ?? ''))
    transfer.setData('text/plain', String(text ?? ''))
    const event = new win.ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer })
    box.dispatchEvent(event)
    return { ok: true, handled: event.defaultPrevented === true, mutationPossible: true }
  }
  // The editor's contenteditable mirror carries the real document selection.
  // Find keeps the PREVIOUS match selected while its bar is open and moves the
  // selection to the current match only when the bar closes, asynchronously.
  // Reading this mirror is the positive proof that the match is selected; the
  // toolbar's pressed state alone can still describe the previous selection.
  const documentSelection = () => {
    const boxes = exact('textbox', 'Document content', document, true)
    if (boxes.length === 0) return { ok: true, present: false }
    if (boxes.length !== 1) return failure('DOC_CONTENT_AMBIGUOUS', `Expected one Document content editor, found ${boxes.length}`)
    const selection = typeof getSelection === 'function' ? getSelection() : null
    const collapsed = !selection || selection.isCollapsed
    return { ok: true, present: true, collapsed, text: collapsed ? '' : String(selection.toString()).slice(0, 2_000) }
  }

  const menuSearchParts = () => {
    const controls = [...new Set([
      ...nodes('combobox'),
      ...nodes('textbox'),
    ])].filter(element => visible(element) && /^(?:Menus|Search the menus)(?:\s*\([^)]+\))?$/iu.test(name(element)))
    if (controls.length === 0) return { ok: true, present: false }
    if (controls.length !== 1) return failure('AMBIGUOUS_CONTROL', `Expected one Docs menu-search control, found ${controls.length}`)
    const control = controls[0]
    const input = control.matches('input,textarea') ? control : control.querySelector('input,textarea')
    if (!input) return failure('CONTROL_NOT_FOUND', 'The Docs menu-search control has no editable input')
    return { ok: true, present: true, input }
  }
  const menuSearchState = () => {
    const parts = menuSearchParts()
    if (parts.error || !parts.present) return parts
    return {
      ok: true,
      present: true,
      enabled: !disabled(parts.input),
      focused: document.activeElement === parts.input,
      value: String(parts.input.value ?? ''),
    }
  }
  const setMenuSearch = value => {
    const parts = menuSearchParts()
    if (parts.error) return parts.error
    if (!parts.present) return failure('CONTROL_NOT_FOUND', 'Docs menu search is unavailable')
    if (disabled(parts.input)) return failure('CONTROL_DISABLED', 'Docs menu search is disabled')
    const prototype = parts.input.matches('textarea') ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set
    if (setter) setter.call(parts.input, value)
    else parts.input.value = value
    parts.input.dispatchEvent(new Event('input', { bubbles: true }))
    parts.input.dispatchEvent(new Event('change', { bubbles: true }))
    return { ok: true, value: String(parts.input.value ?? ''), readback: String(parts.input.value ?? '') === value }
  }
  const tableMenuItem = wantedName => {
    const all = [...new Set([...nodes('menuitem'), ...nodes('option')])].filter(element => menuItemMatch(element, wantedName))
    const items = all.filter(hitVisible)
    if (items.length === 0) {
      // A long submenu (Format > Table) scrolls on a short viewport, and the
      // exact command can sit below the fold. Scroll one unique exact match
      // into view and re-measure; never choose between duplicates, and never
      // return a point the hit test cannot see.
      if (all.length === 1 && typeof all[0].scrollIntoView === 'function') {
        all[0].scrollIntoView({ block: 'nearest', inline: 'nearest' })
        const scrolled = all.filter(hitVisible)
        if (scrolled.length === 1) {
          return { ok: true, present: true, disabled: disabled(scrolled[0]), point: disabled(scrolled[0]) ? undefined : point(scrolled[0]) }
        }
      }
      return { ok: true, present: false }
    }
    if (items.length !== 1) return failure('AMBIGUOUS_CONTROL', `Expected one ${wantedName} menu item, found ${items.length}`)
    return { ok: true, present: true, disabled: disabled(items[0]), point: disabled(items[0]) ? undefined : point(items[0]) }
  }

  const colorControl = attribute => {
    if (!['color', 'highlight'].includes(attribute)) return failure('BAD_PROBE', `Unknown color attribute ${String(attribute)}`)
    const toolbar = mainToolbar()
    if (toolbar.error) return toolbar
    const wantedName = attribute === 'color' ? 'Text color' : 'Highlight color'
    const control = one(exact('button', wantedName, toolbar.element).filter(hitVisible), `Main toolbar ${wantedName}`)
    return control.error || { ok: true, point: point(control.element) }
  }
  const colorMenuState = (attribute, value) => {
    if (!['color', 'highlight'].includes(attribute)) return failure('BAD_PROBE', `Unknown color attribute ${String(attribute)}`)
    const custom = [...new Set([
      ...exact('button', 'Add a custom color'),
      ...exact('button', 'Add custom color'),
    ])].filter(hitVisible)
    const none = attribute === 'highlight' ? exact('button', 'None').filter(hitVisible) : []
    const swatches = nodes('button').filter(hitVisible).filter(element => {
      const label = name(element)
      return !/^(?:Cell background color|Table border)\b/iu.test(label) && /#[0-9a-f]{6}\b/iu.test(label)
    })
    const wanted = typeof value === 'string' && /^#[0-9a-f]{6}$/iu.test(value) ? value.toLowerCase() : undefined
    const presets = wanted ? swatches.filter(element => name(element).toLowerCase().includes(wanted)) : []
    if (custom.length > 1 || none.length > 1 || presets.length > 1) return failure('AMBIGUOUS_CONTROL', `${attribute} menu controls are ambiguous`)
    return {
      ok: true,
      open: custom.length > 0 || none.length > 0 || swatches.length > 0,
      customPoint: custom.length === 1 ? point(custom[0]) : undefined,
      nonePoint: none.length === 1 ? point(none[0]) : undefined,
      presetPoint: presets.length === 1 ? point(presets[0]) : undefined,
    }
  }
  const colorDialogState = () => {
    const boxes = exact('textbox', 'Hex color', document, true).filter(hitVisible)
    if (boxes.length > 1) return failure('AMBIGUOUS_DIALOG', 'Expected one visible Hex color textbox')
    if (boxes.length === 1) {
      const box = boxes[0]
      const dialog = box.closest('[role="dialog"]') ?? document
      const confirmations = exact('button', 'OK', dialog).filter(hitVisible)
      if (confirmations.length !== 1) return failure('AMBIGUOUS_DIALOG', `Expected one visible custom-color OK button, found ${confirmations.length}`)
      // The picker's own parsed colour, from its R/G/B fields. The hex box can
      // hold typed text the picker has not parsed yet, and OK commits this.
      const channels = ['R', 'G', 'B'].map(label => {
        const inputs = Array.from(dialog.querySelectorAll('input')).filter(input => input.getAttribute('aria-label') === label)
        const text = inputs.length === 1 ? String(inputs[0].value ?? '').trim() : ''
        return /^\d{1,3}$/u.test(text) && Number(text) <= 255 ? Number(text) : undefined
      })
      const parsed = channels.every(channel => channel !== undefined)
        ? `#${channels.map(channel => channel.toString(16).padStart(2, '0')).join('')}`
        : undefined
      return {
        ok: true,
        open: true,
        enabled: !disabled(box),
        focused: document.activeElement === box,
        value: String(box.value ?? ''),
        ...(parsed === undefined ? {} : { parsed }),
        point: disabled(box) ? undefined : point(box),
        okPoint: disabled(confirmations[0]) ? undefined : point(confirmations[0]),
      }
    }
    const gm3HexPattern = /^\s*(?:Hex\s*)+$/iu
    const gm3Boxes = nodes('textbox').filter(hitVisible).filter(element => gm3HexPattern.test(name(element)))
    if (gm3Boxes.length === 0) return { ok: true, open: false }
    if (gm3Boxes.length !== 1) return failure('AMBIGUOUS_DIALOG', `Expected one visible custom-color Hex textbox, found ${gm3Boxes.length}`)
    const gm3Box = gm3Boxes[0]
    let container
    let node = gm3Box.parentElement
    while (node && node !== document.body && node !== document.documentElement) {
      const hasHue = [...node.querySelectorAll('input[aria-label="Hue"]')].some(el => {
        if (!el.isConnected || el.closest('[aria-hidden="true"],[inert]')) return false
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      })
      if (hasHue && exact('button', 'Save', node).filter(hitVisible).length > 0) {
        container = node
        break
      }
      node = node.parentElement
    }
    if (!container) return { ok: true, open: false }
    const confirmations = exact('button', 'Save', container).filter(hitVisible)
    if (confirmations.length !== 1) return failure('AMBIGUOUS_DIALOG', `Expected one visible custom-color Save button, found ${confirmations.length}`)
    const containerInputs = nodes('textbox', container).filter(visible)
    const channels = ['R', 'G', 'B'].map(label => {
      const pattern = new RegExp(`^\\s*(?:${label}\\s*)+$`, 'iu')
      const inputs = containerInputs.filter(input => input.getAttribute('aria-label') === label || pattern.test(name(input)))
      const text = inputs.length === 1 ? String(inputs[0].value ?? '').trim() : ''
      return /^\d{1,3}$/u.test(text) && Number(text) <= 255 ? Number(text) : undefined
    })
    const parsed = channels.every(channel => channel !== undefined)
      ? `#${channels.map(channel => channel.toString(16).padStart(2, '0')).join('')}`
      : undefined
    return {
      ok: true,
      open: true,
      enabled: !disabled(gm3Box),
      focused: document.activeElement === gm3Box,
      value: String(gm3Box.value ?? ''),
      ...(parsed === undefined ? {} : { parsed }),
      point: disabled(gm3Box) ? undefined : point(gm3Box),
      okPoint: disabled(confirmations[0]) ? undefined : point(confirmations[0]),
    }
  }

  const tableCreateGridState = (rows, columns) => {
    const pickers = [...document.querySelectorAll('.goog-dimension-picker')].filter(element => {
      if (!element.isConnected) return false
      const rect = element.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0
    })
    if (pickers.length === 0) return { ok: true, open: false }
    if (pickers.length !== 1) return failure('AMBIGUOUS_CONTROL', `Expected one table dimension picker, found ${pickers.length}`)
    const picker = pickers[0]
    const grid = picker.querySelector('.goog-dimension-picker-unhighlighted')
    const highlighted = picker.querySelector('.goog-dimension-picker-highlighted')
    const status = normalize(picker.querySelector('.goog-dimension-picker-status')?.textContent).replace(/[\u200e\u200f\u202a-\u202e]/gu, '')
    const match = /^(\d+)\s*x\s*(\d+)$/u.exec(status)
    const gridRect = grid?.getBoundingClientRect()
    const cellRect = highlighted?.getBoundingClientRect()
    if (!match || !gridRect || !cellRect || cellRect.width <= 0 || cellRect.height <= 0) {
      return failure('TABLE_GRID_STATE_UNKNOWN', 'The table dimension picker does not expose exact geometry and dimensions')
    }
    const selectedColumns = Number(match[1])
    const selectedRows = Number(match[2])
    if (selectedRows < 1 || selectedColumns < 1) return failure('TABLE_GRID_STATE_UNKNOWN', `The table dimension picker reported ${status}`)
    return {
      ok: true,
      open: true,
      rows: selectedRows,
      columns: selectedColumns,
      ...gridMetrics(gridRect, cellRect, selectedRows, selectedColumns, rows, columns),
    }
  }

  const tableCellBackgroundState = () => {
    const close = exact('button', 'Close side sheet').filter(hitVisible)
    const cell = exact('button', 'Cell').filter(hitVisible)
    const allColor = exact('button', 'Color')
    const allBackground = nodes('button').filter(element => name(element).startsWith('Cell background color'))
    const revealSingleRendered = candidates => {
      const matches = candidates.filter(hitVisible)
      if (matches.length > 0) return matches
      const rendered = candidates.filter(element => {
        const box = element.getBoundingClientRect()
        return box.width > 0 && box.height > 0 && !disabled(element)
      })
      if (rendered.length === 1 && typeof rendered[0].scrollIntoView === 'function') {
        rendered[0].scrollIntoView({ block: 'center', inline: 'nearest' })
        return rendered.filter(hitVisible)
      }
      return matches
    }
    // Live Docs Table options (2026-11-19): six accordion sections (Quick
    // layouts..Color) push the expanded Color region below the side sheet's
    // scrollable fold at docked/headless heights (~639–770 px). Scroll one
    // unique rendered Cell background color control into view when Color is
    // open, and never collapse an already-expanded Color section.
    const visibleColor = allColor.filter(hitVisible)
    const renderedColor = visibleColor.length > 0 ? visibleColor : allColor.filter(element => {
      const box = element.getBoundingClientRect()
      return box.width > 0 && box.height > 0
    })
    const colorExpanded = renderedColor.length === 1 ? renderedColor[0].getAttribute('aria-expanded') === 'true' : undefined
    const background = colorExpanded === false ? allBackground.filter(hitVisible) : revealSingleRendered(allBackground)
    const color = background.length > 0 ? allColor.filter(hitVisible) : revealSingleRendered(allColor)
    if ([cell, color, background, close].some(items => items.length > 1)) return failure('AMBIGUOUS_CONTROL', 'Table cell-background controls are ambiguous')
    return {
      ok: true,
      open: close.length === 1,
      cellPoint: cell.length === 1 ? point(cell[0]) : undefined,
      colorPoint: color.length === 1 ? point(color[0]) : undefined,
      colorExpanded,
      backgroundPoint: background.length === 1 ? point(background[0]) : undefined,
      closePoint: close.length === 1 ? point(close[0]) : undefined,
    }
  }

  const linkDialogState = () => {
    const bubbleSelectors = '.docs-link-insertlinkbubble,.docs-linkbubble,.docs-link-insertlinkbubble-container,[role="dialog"]'
    const candidates = [...document.querySelectorAll(`${bubbleSelectors} input,input.docs-link-urlinput-url,input[aria-label*="link" i],input[placeholder*="link" i]`)]
      .filter((element, index, list) => list.indexOf(element) === index && visible(element) && !['hidden', 'checkbox', 'radio'].includes(element.type))
      // The bubble selectors above also match the bubble container itself (the
      // ` input` suffix only applies to the last comma part), so keep real text
      // entry fields only: a container must never be typed into as the URL field.
      .filter(element => /^(?:INPUT|TEXTAREA)$/u.test(String(element.tagName ?? '')))
      .filter(element => {
        const label = normalize(`${element.getAttribute('aria-label') || ''} ${element.getAttribute('placeholder') || ''} ${element.className || ''}`)
        return /(?:paste|search|insert|url|link)/iu.test(label) && !/find in document|rename|search the menus/iu.test(label)
      })
    if (candidates.length === 0) return { ok: true, open: false }
    // Editing an existing link shows a second "Text"/"Anchor text" input beside
    // the URL field. Its docs-link-* class used to satisfy the URL filter, so a
    // correct two-input bubble reported AMBIGUOUS_DIALOG and an anchor-text-only
    // bubble could be typed into as if it held the URL.
    const isAnchorTextField = element => {
      const names = [element.getAttribute('aria-label'), element.getAttribute('placeholder')]
        .map(value => normalize(value || ''))
      return names.some(value => /^(?:text|anchor text|anchor|displayed text|link text)$/iu.test(value))
        || /docs-link-textinput/iu.test(String(element.className || ''))
    }
    const isExplicitUrlField = element => /^link$/iu.test(normalize(element.getAttribute('aria-label') || ''))
      || /docs-link-urlinput-url/iu.test(String(element.className || ''))
    const explicit = candidates.filter(isExplicitUrlField)
    if (explicit.length > 1) return failure('AMBIGUOUS_DIALOG', `Expected one Insert Link URL input, found ${explicit.length} explicit URL fields`)
    const inputs = explicit.length === 1
      ? explicit
      : candidates.filter(element => !isAnchorTextField(element) && !isExplicitUrlField(element))
    if (inputs.length === 0) return { ok: true, open: false }
    if (inputs.length > 1) return failure('AMBIGUOUS_DIALOG', `Expected one Insert Link input, found ${inputs.length}`)
    const input = inputs[0]
    let container = input.closest('.docs-link-insertlinkbubble,.docs-linkbubble,[role="dialog"],.docs-bubble')
    if (!container) {
      let node = input.parentElement
      for (let depth = 0; node && depth < 8; depth += 1, node = node.parentElement) {
        if (exact('button', 'Apply', node).length > 0) {
          container = node
          break
        }
      }
    }
    const applies = container ? exact('button', 'Apply', container).filter(hitVisible) : []
    if (applies.length > 1) return failure('AMBIGUOUS_DIALOG', `Expected one visible Apply button in Insert Link dialog, found ${applies.length}`)
    const applyBtn = applies[0]
    return {
      ok: true,
      open: true,
      enabled: !disabled(input),
      focused: document.activeElement === input,
      value: String(input.value ?? ''),
      point: disabled(input) ? undefined : point(input),
      applyPoint: applyBtn && !disabled(applyBtn) ? point(applyBtn) : undefined,
      applyDisabled: applyBtn ? disabled(applyBtn) : undefined,
    }
  }

  const saveStatusState = () => {
    const buttons = nodes('button').filter(element => /^Document status:/iu.test(name(element)))
    let label = ''
    if (buttons.length === 1) {
      label = name(buttons[0])
    } else if (buttons.length > 1) {
      return { ok: true, available: false }
    } else {
      const captions = [...document.querySelectorAll('.docs-save-indicator-caption,#docs-save-indicator-caption')].filter(visible)
      if (captions.length !== 1) return { ok: true, available: false }
      label = normalize(captions[0].innerText || captions[0].textContent || captions[0].getAttribute('aria-label'))
    }
    if (!label) return { ok: true, available: false }
    const saving = /\b(?:saving|unsaved|offline|reconnecting)\b/iu.test(label)
    const saved = !saving && /\bsaved\b/iu.test(label)
    return { ok: true, available: true, label, saved, saving }
  }

  switch (command) {
    case 'find': return readFind()
    case 'setFind': return setText('textbox', 'Find in document', args.value)
    case 'replace': return readReplace()
    case 'rename': return renameState()
    case 'fileMenu': return menuControl('File')
    case 'pageSetupMenuItem': return menuControl('Page setup')
    case 'pageSetup': return pageSetupState()
    case 'pagePaperMenu': return pagePaperMenu()
    case 'setPageMargin': {
      if (!['Top', 'Bottom', 'Left', 'Right'].includes(args.side)) return failure('BAD_PROBE', 'Unknown page margin')
      return setText('textbox', args.side, args.value)
    }
    case 'editMenu': return menuControl('Edit')
    case 'insertMenu': return menuControl('Insert')
    case 'formatMenu': return menuControl('Format')
    case 'tableMenu': return menuControl('Table ►')
    case 'replaceMenuItem': return menuControl('Find and replace')
    case 'setReplaceFind': return setText('textbox', 'Find', args.value, true)
    case 'setReplaceWith': return setText('textbox', 'Replace with', args.value, true)
    case 'toolbar': return toolbarState()
    case 'fontControl': {
      const control = fontControl()
      return control.error || { ok: true, point: point(control.element), disabled: disabled(control.element) }
    }
    case 'fontMenu': return menuState(args.font)
    case 'fontDialog': return dialogState(args.font)
    case 'colorControl': return colorControl(args.attribute)
    case 'colorMenu': return colorMenuState(args.attribute, args.value)
    case 'colorDialog': return colorDialogState()
    case 'documentContent': return documentContent()
    case 'documentSelection': return documentSelection()
    case 'focusDocument': return focusDocument()
    case 'pasteHtml': return pasteHtml(args.html, args.text)
    case 'setSearch': return setText('textbox', 'Search', args.value)
    case 'menuSearch': return menuSearchState()
    case 'setMenuSearch': return setMenuSearch(args.value)
    case 'tableMenuItem': return tableMenuItem(args.name)
    case 'tableCreateGrid': return tableCreateGridState(args.rows, args.columns)
    case 'tableCellBackground': return tableCellBackgroundState()
    case 'format': return formatState(args.attributes)
    case 'formatStyleMenu': return paragraphStyleMenu(args.style)
    case 'linkDialog': return linkDialogState()
    case 'saveStatus': return saveStatusState()
    default: return failure('BAD_PROBE', `Unknown Docs probe ${command}`)
  }
}

function docsDriver(io) {
  const source = io.driver ?? io
  return {
    getWindowId: source.getWindowId ?? getWindowId,
    getActiveTab: source.getActiveTab ?? getActiveTab,
    getTab: source.getTab ?? (tabId => chrome.tabs.get(tabId)),
    fetchExport: source.fetchExport ?? docsFetchExport,
    runInTab: source.runInTab ?? runInTab,
    withDebugger: source.withDebugger ?? withDebugger,
    dispatchTrustedKey: source.dispatchTrustedKey ?? dispatchTrustedKey,
    insertTrustedText: source.insertTrustedText ?? ((tabId, text) => chrome.debugger.sendCommand({ tabId }, 'Input.insertText', { text })),
    trustedClick: source.trustedClick ?? docsTrustedClick,
    trustedHover: source.trustedHover ?? docsTrustedHover,
    preserveClipboard: source.preserveClipboard ?? (() => preserveSystemClipboard()),
    writeClipboardHtml: source.writeClipboardHtml ?? ((html, text) => writeHtmlToSystemClipboard(html, text)),
    restoreClipboard: source.restoreClipboard ?? (snapshot => restoreSystemClipboard(snapshot)),
    snapshot: source.snapshot ?? (settings => snapshot('normal', settings)),
    sleep: source.sleep ?? sleep,
    now: source.now ?? (() => Date.now()),
  }
}

function docsCheckDeadline(context, stage) {
  assertCommandActive(context.settings?.signal)
  if (context.driver.now() >= context.deadline) throw docsFailure(stage, 'DOCS_DEADLINE', `The Docs operation exceeded ${(context.deadlineMs ?? DOCS_DEADLINE_MS) / 1000}s`)
}

function docsDriverError(stage, code, error) {
  if (error?.code === 'COMMAND_ABORTED') return error
  if (error instanceof BrowserError && error.code.startsWith('DOCS_')) return error
  return docsFailure(stage, code, error instanceof Error ? error.message : String(error))
}

async function docsCurrent(context, stage) {
  docsCheckDeadline(context, stage)
  let current
  try {
    current = await context.driver.getTab(context.tab.id)
  } catch (error) {
    throw docsDriverError(stage, 'DOCS_TAB_CHECK_FAILED', error)
  }
  if (!current || current.id !== context.tab.id || !docsSameDocumentUrl(context.initialUrl, current.url)) {
    const initialDocId = docsDocumentId(context.initialUrl)
    const currentDocId = current ? docsDocumentId(current.url) : undefined
    if (current && current.id === context.tab.id && initialDocId && initialDocId === currentDocId) {
      const tabParam = raw => {
        try { return new URL(raw).searchParams.get('tab') ?? 'default' } catch { return 'unknown' }
      }
      throw docsFailure(
        stage,
        'DOCS_STALE_TAB',
        `The active Google Docs document tab changed from ${tabParam(context.initialUrl)} to ${tabParam(current.url)}; switch to the target document tab first before editing, and inspect the document before retrying`,
      )
    }
    throw docsFailure(stage, 'DOCS_STALE_TAB', 'The tab or document URL changed; no further mutation was attempted')
  }
  docsCheckDeadline(context, stage)
  return current
}

async function docsDispatchProbe(context, stage, command, dispatch) {
  const mayPaste = context.action === 'table' && command === 'pasteHtml'
  if (mayPaste) {
    await docsCurrent(context, stage)
    context.tableMutationDispatches += 1
  }
  const result = await dispatch()
  // Only a response proving that no paste event was sent can clear this
  // dispatch. An unhandled event or a lost response is not that proof.
  if (mayPaste && result?.mutationPossible === false) context.tableMutationDispatches -= 1
  return result
}

async function docsProbe(context, stage, command, args = {}) {
  docsCheckDeadline(context, stage)
  let result
  try {
    result = await docsDispatchProbe(context, stage, command, () => context.driver.runInTab(context.tab.id, docsPageProbe, [command, args], 4_000))
  } catch (error) {
    throw docsDriverError(stage, 'DOCS_PROBE_FAILED', error)
  }
  if (!result?.ok) throw docsFailure(stage, result?.code ?? 'DOCS_PROBE_FAILED', result?.message ?? 'The Docs page probe returned no result')
  docsCheckDeadline(context, stage)
  return result
}

async function docsExport(context, stage, format, options = {}) {
  await docsCurrent(context, stage)
  try {
    const fetchOptions = options.allowCache || options.cacheSource
      ? {
        ...(options.allowCache ? { allowCache: options.allowCache } : {}),
        ...(options.cacheSource ? { cacheSource: options.cacheSource } : {}),
      }
      : undefined
    const result = fetchOptions
      ? await context.driver.fetchExport(context.initialUrl, format, fetchOptions)
      : await context.driver.fetchExport(context.initialUrl, format)
    await docsCurrent(context, stage)
    if (context) {
      const stats = context.exportStats ??= { calls: 0, cacheHits: 0, rateLimitRetries: 0, rateLimitWaitMs: 0 }
      stats.calls += 1
      if (result && typeof result === 'object') {
        if (result.fromCache === true) stats.cacheHits += 1
        if (Number.isFinite(Number(result.rateLimitRetries))) stats.rateLimitRetries += Number(result.rateLimitRetries)
        if (Number.isFinite(Number(result.rateLimitWaitMs))) stats.rateLimitWaitMs += Number(result.rateLimitWaitMs)
      }
    }
    const body = typeof result === 'string' ? result : result.body
    if (format === 'html' && typeof body === 'string') {
      context.firstHtmlExport ??= body
      context.lastHtmlExport = body
      context.htmlExportCount = (context.htmlExportCount ?? 0) + 1
    }
    return body
  } catch (error) {
    throw docsDriverError(stage, error?.code ?? 'DOCS_EXPORT_FAILED', error)
  }
}

const DOCS_VERIFY_INITIAL_SETTLE_MS = 350
const DOCS_VERIFY_SAVE_GRACE_MS = 250
const DOCS_VERIFY_SAVE_POLL_MS = 150
const DOCS_VERIFY_SAVE_MAX_WAIT_MS = 4_500
const DOCS_VERIFY_POST_SAVE_SETTLE_MS = 150
// Docs keeps its status on "Saving…" for ~2.4 s after every edit (median over
// 435 logged operations, tight spread: a Docs timer, not the network), which
// made every semantic write/format/table call pause that long before its one
// verification export. When the status still says saving at this point, one
// early export is tried; only an exact verification pass ends the wait early.
const DOCS_VERIFY_EARLY_EXPORT_MS = 600
const DOCS_VERIFY_EARLY_PROPAGATE = new Set(['DOCS_DEADLINE', 'DOCS_STALE_TAB', 'DOCS_EXPORT_PERMISSION', 'DOCS_EXPORT_RATE_LIMIT'])

function recordDocsStage(context, stage, durationMs) {
  if (!context || typeof stage !== 'string' || !Number.isFinite(durationMs) || durationMs < 0) return
  if (!context.stageTimings) context.stageTimings = {}
  context.stageTimings[stage] = (context.stageTimings[stage] ?? 0) + Math.round(durationMs)
}

async function timeDocsStage(context, stage, fn) {
  const now = () => (context?.driver?.now ? context.driver.now() : performance.now())
  const started = now()
  try {
    return await fn()
  } finally {
    recordDocsStage(context, stage, Math.max(0, now() - started))
  }
}

/**
 * Wait for Docs to report the edit saved before the verification export.
 * `early`, when given, is called at most once while the status still says
 * saving; it exports, verifies, and returns true only for an exact pass (it
 * keeps that result itself). Any miss — mismatch or a non-fatal export error —
 * falls through to the unchanged save wait, so the caller's normal loop decides
 * every failure exactly as before. Returns true when `early` was accepted.
 */
async function docsVerifyInitialSettle(context, verificationEnd, early = undefined) {
  const now = () => context.driver.now()
  const settleStarted = now()
  const boundedSleep = async ms => {
    const remaining = verificationEnd - now()
    const wait = Math.min(ms, Math.max(0, remaining - 1_000))
    if (wait > 0) await context.driver.sleep(wait)
    return wait
  }
  const probeSaveStatus = async () => {
    try {
      return await docsProbe(context, 'verify-save-status', 'saveStatus')
    } catch (error) {
      if (error?.code === 'DOCS_DEADLINE' || error?.code === 'DOCS_STALE_TAB') throw error
      return undefined
    }
  }
  const saving = state => state?.available === true && state.saved !== true
  try {
    const initial = await boundedSleep(DOCS_VERIFY_SAVE_GRACE_MS)
    const first = await probeSaveStatus()
    if (first?.available !== true) {
      await boundedSleep(Math.max(0, DOCS_VERIFY_INITIAL_SETTLE_MS - initial))
      return false
    }
    const waitEnd = Math.min(verificationEnd - 1_500, now() + DOCS_VERIFY_SAVE_MAX_WAIT_MS)
    let status = first
    let waitedForSave = false
    if (typeof early === 'function' && saving(status)) {
      const lead = Math.max(0, settleStarted + DOCS_VERIFY_EARLY_EXPORT_MS - now())
      if (lead > 0) waitedForSave = (await boundedSleep(lead)) > 0 || waitedForSave
      if (waitedForSave) status = await probeSaveStatus()
      if (saving(status)) {
        let accepted = false
        try {
          accepted = await early() === true
        } catch (error) {
          if (DOCS_VERIFY_EARLY_PROPAGATE.has(error?.code)) throw error
        }
        recordDocsStage(context, accepted ? 'earlyExportHits' : 'earlyExportMisses', 1)
        if (accepted) return true
      }
    }
    while (saving(status) && now() < waitEnd) {
      const wait = Math.min(DOCS_VERIFY_SAVE_POLL_MS, Math.max(0, waitEnd - now()))
      if (wait <= 0) break
      waitedForSave = true
      await context.driver.sleep(wait)
      status = await probeSaveStatus()
    }
    if (waitedForSave) await boundedSleep(DOCS_VERIFY_POST_SAVE_SETTLE_MS)
    return false
  } finally {
    recordDocsStage(context, 'saveSettleMs', Math.max(0, now() - settleStarted))
  }
}

async function docsDispatchInput(context, stage, changesDocument, dispatch) {
  await docsCurrent(context, stage)
  try {
    await context.driver.withDebugger(context.tab.id, () => {
      if (context.action === 'table' && changesDocument) {
        docsCheckDeadline(context, stage)
        context.tableMutationDispatches += 1
      }
      return dispatch(context.tab.id)
    })
  } catch (error) {
    throw docsDriverError(stage, 'DOCS_INPUT_FAILED', error)
  }
  docsCheckDeadline(context, stage)
}

async function docsKey(context, stage, spec, mask = 0, changesDocument = false) {
  return docsDispatchInput(context, stage, changesDocument, id => context.driver.dispatchTrustedKey(id, spec, mask))
}

async function docsInsertText(context, stage, text, changesDocument = false) {
  return docsDispatchInput(context, stage, changesDocument, id => context.driver.insertTrustedText(id, text))
}

async function docsNativeText(context, stage, command, value) {
  await docsCurrent(context, stage)
  const result = await docsProbe(context, stage, command, { value })
  if (!result.readback) throw docsFailure(stage, 'DOCS_QUERY_MISMATCH', `The ${command} field did not retain the exact value`)
  docsCheckDeadline(context, stage)
}

async function docsNativeMenuCommand(context, label) {
  const format = await docsProbe(context, 'table-format-menu', 'formatMenu')
  if (!format.present || format.disabled) throw docsFailure('table-format-menu', 'DOCS_CONTROL_NOT_FOUND', 'The exact Format menu is unavailable')
  await docsClick(context, 'table-format-menu', format.point)
  const table = await docsWait(context, 'table-submenu-open', 'tableMenu', {}, state => state.present && !state.disabled && state.point)
  await docsHover(context, 'table-submenu-open', table.point)
  const item = await docsWait(context, 'table-native-menu-item', 'tableMenuItem', { name: label }, state => state.present && !state.disabled && state.point)
  await docsClick(context, 'table-native-menu-command', item.point, label !== 'Table options')
}

async function docsMenuCommand(context, label) {
  try {
    let item
    let seenDisabled = false
    try {
      await docsKey(context, 'table-menu-open', KEY_SPECS.Slash, MODIFIER_BITS.alt)
      await docsWait(context, 'table-menu-open', 'menuSearch', {}, state => state.present && state.enabled && state.focused, 1_200)
      await docsNativeText(context, 'table-menu-query', 'setMenuSearch', label)
      await docsWait(context, 'table-menu-query', 'menuSearch', {}, state => state.focused && state.value === label, 1_200)
      item = await docsWait(context, 'table-menu-item', 'tableMenuItem', { name: label }, state => {
        if (state.present && state.disabled) seenDisabled = true
        return state.present && !state.disabled && state.point
      }, 1_200)
    } catch (error) {
      if (error?.code !== 'DOCS_WAIT_TIMEOUT' || seenDisabled) throw error
      try { await docsKey(context, 'table-menu-dismiss', KEY_SPECS.Escape) } catch {}
      await docsNativeMenuCommand(context, label)
      return
    }
    await docsClick(context, 'table-menu-command', item.point, label !== 'Table options')
  } catch (error) {
    try { await docsKey(context, 'table-menu-dismiss', KEY_SPECS.Escape) } catch {}
    throw error
  }
}

async function docsClick(context, stage, target, changesDocument = false) {
  if (!target || !Number.isFinite(target.x) || !Number.isFinite(target.y)) {
    throw docsFailure(stage, 'DOCS_CONTROL_UNAVAILABLE', 'The exact Docs control is missing or disabled')
  }
  return docsDispatchInput(context, stage, changesDocument, id => context.driver.trustedClick(id, target.x, target.y))
}

async function docsHover(context, stage, target) {
  if (!target || !Number.isFinite(target.x) || !Number.isFinite(target.y)) {
    throw docsFailure(stage, 'DOCS_CONTROL_UNAVAILABLE', 'The exact Docs control is missing or disabled')
  }
  await docsCurrent(context, stage)
  try {
    await context.driver.withDebugger(context.tab.id, () => context.driver.trustedHover(context.tab.id, target.x, target.y))
  } catch (error) {
    throw docsDriverError(stage, 'DOCS_INPUT_FAILED', error)
  }
  docsCheckDeadline(context, stage)
}

async function docsWait(context, stage, command, args, predicate, timeoutMs = 3_000, options = {}) {
  const end = Math.min(context.deadline, context.driver.now() + timeoutMs)
  let latest
  while (context.driver.now() < end) {
    if (options.checkTab === true) await docsCurrent(context, stage)
    latest = await docsProbe(context, stage, command, args)
    if (predicate(latest)) return latest
    await context.driver.sleep(60)
  }
  const observed = latest?.focusDiagnostic ? ` (focus: ${JSON.stringify(latest.focusDiagnostic)})`
    : latest ? ` (open=${latest.open}, match=${latest.match?.text ?? 'unknown'})` : ''
  throw docsFailure(stage, 'DOCS_WAIT_TIMEOUT', `Docs did not reach the required ${stage} state${observed}`)
}

async function docsCloseFind(context, stage, awaitDocumentFocus = false) {
  await docsKey(context, stage, KEY_SPECS.Escape)
  await docsWait(context, stage, 'find', {}, state => !state.open)
  if (awaitDocumentFocus) {
    await docsFocusDocument(context, `${stage}-document-focus`)
    await context.driver.sleep(80)
  }
}


// Docs recounts Find matches asynchronously, so a counter read right after a
// query change can still describe the PREVIOUS query. docsCounterSettled
// returns a stateful predicate over successive counter readings: it accepts a
// reading once it has held for DOCS_COUNTER_SETTLE_MS, but a reading identical
// to the previous query's counter only after DOCS_COUNTER_STALE_HOLD_MS,
// because until Docs recounts it cannot be told apart from the stale value. An
// absent counter (undefined) never settles; a genuine zero-match query still
// settles at 0 of 0 and fails closed where uniqueness is required.
const DOCS_COUNTER_SETTLE_MS = 80
const DOCS_COUNTER_STALE_HOLD_MS = 1_200

function docsCounterSettled(previous, { holdZero = false } = {}) {
  let reading
  let since = 0
  return (current, now) => {
    if (current === undefined || current !== reading) {
      reading = current
      since = now
      return false
    }
    const needStaleHold = (previous !== undefined && current === previous)
      || (holdZero && current === '0 of 0')
    return now - since >= (needStaleHold ? DOCS_COUNTER_STALE_HOLD_MS : DOCS_COUNTER_SETTLE_MS)
  }
}

async function docsFindQuery(context, stage, text, { holdPrevious = false, holdZero = true } = {}) {
  // With holdPrevious, a reading equal to the counter shown before the query
  // changed must outlast Docs' recount (docsCounterSettled). Replacement
  // verification needs that: its expected count can equal the retained query's.
  // With holdZero (default true), a transient "0 of 0" while Docs recounts a
  // newly written query across a multi-tab doc must also outlast the recount
  // window instead of failing after 80ms; non-zero matches still settle in 80ms.
  const before = holdPrevious ? await docsProbe(context, stage, 'find', {}) : undefined
  const previous = before?.open && before.value !== text ? before.match?.text : undefined
  await docsNativeText(context, stage, 'setFind', text)
  // The find bar opens retaining the PREVIOUS query, and after a mutation that
  // deleted that query its counter can briefly read "0 of 0" while the value
  // field already shows the new text. Accepting the first match-defined reading
  // then resolves an occurrence against a stale total (measured: a navigation
  // anchor failed "occurrence 1 unavailable in 0 matches" right after a cell
  // write deleted the previous query). Wait until the counter is stable across
  // two consecutive reads before trusting it; a genuine zero-match query still
  // settles at 0 of 0 and fails closed in occurrence resolution.
  const settled = docsCounterSettled(previous, { holdZero })
  const end = Math.min(context.deadline, context.driver.now() + 3_000)
  let latest
  while (context.driver.now() < end) {
    latest = await docsProbe(context, stage, 'find', {})
    if (settled(docsFindReady(latest, text) ? latest.match.text : undefined, context.driver.now())) return latest
    await context.driver.sleep(60)
  }
  throw docsFailure(stage, 'DOCS_WAIT_TIMEOUT', `Find did not settle on a stable counter for ${JSON.stringify(text.slice(0, 80))} (last ${latest?.match?.text ?? 'unknown'})`)
}

async function docsOpenFind(context, text, options = {}) {
  const before = await docsProbe(context, 'open-find-check', 'find', {}).catch(() => undefined)
  if (before?.open && before.enabled && before.focused === true) {
    return docsFindQuery(context, 'find-query', text, options)
  }
  if (!before?.open) {
    // If Find and replace (Ctrl+H) was left open, close it cleanly first so
    // Ctrl+F opens a fresh Quick Find bar instead of colliding with the modal.
    const replaceOpen = await docsProbe(context, 'open-find-replace-check', 'replace', {}).catch(() => undefined)
    if (replaceOpen?.open === true) {
      await docsCloseReplace(context).catch(() => {})
    }
    // When focus sits in a comment card, side sheet, or toolbar control, Ctrl+F
    // can fail to open Docs' Find bar; focus the document editor first.
    try {
      await docsFocusDocument(context, 'open-find-focus')
    } catch {}
  }
  await docsKey(context, 'open-find', { key: 'f', code: 'KeyF', keyCode: 70 }, MODIFIER_BITS.ctrl)
  try {
    await docsWait(context, 'open-find', 'find', {}, state => state.open && state.enabled && state.focused === true, 2_500)
  } catch (error) {
    if (error?.code !== 'DOCS_WAIT_TIMEOUT') throw error
    const current = await docsProbe(context, 'open-find-retry-check', 'find', {}).catch(() => undefined)
    if (current?.open) {
      await docsWait(context, 'open-find', 'find', {}, state => state.open && state.enabled && state.focused === true, 2_500)
    } else {
      try {
        await docsFocusDocument(context, 'open-find-refocus')
      } catch {
        throw error
      }
      await docsKey(context, 'open-find', { key: 'f', code: 'KeyF', keyCode: 70 }, MODIFIER_BITS.ctrl)
      await docsWait(context, 'open-find', 'find', {}, state => state.open && state.enabled && state.focused === true, 2_500)
    }
  }
  return docsFindQuery(context, 'find-query', text, options)
}

async function docsVerifyFont(context, font, fontAdded) {
  const end = Math.min(context.deadline, context.driver.now() + 4_000)
  let toolbar
  while (context.driver.now() < end) {
    toolbar = await docsProbe(context, 'verify-toolbar', 'toolbar')
    if (toolbar.font === font) {
      return { status: 'applied', matchCount: 1, fontAdded, verifiedBy: 'toolbar' }
    }
    const menu = await docsProbe(context, 'verify-toolbar', 'fontMenu', { font })
    if (menu.found && menu.checked) {
      return { status: 'applied', matchCount: 1, fontAdded, verifiedBy: 'current-font-option' }
    }
    await context.driver.sleep(80)
  }
  throw docsFailure('verify-toolbar', 'DOCS_TOOLBAR_MISMATCH', `Main toolbar reports ${JSON.stringify(toolbar?.font ?? toolbar?.controlName ?? 'unknown')} instead of ${JSON.stringify(font)}`)
}

async function docsFinish(context, details) {
  const rateLimit = context?.exportStats?.rateLimitRetries > 0
    ? { exportRateLimit: { retries: context.exportStats.rateLimitRetries, waitMs: context.exportStats.rateLimitWaitMs } }
    : {}
  const stageTimings = context?.stageTimings && Object.keys(context.stageTimings).length > 0
    ? { stageTimings: { ...context.stageTimings } }
    : {}
  const skipVerifiedView = (details.status === 'completed' && (details.verifiedBy === 'export' || details.verifiedBy === 'page-setup-dialog'))
    || (details.status === 'renamed' && details.verifiedBy === 'document-title')
  if (skipVerifiedView) {
    if (context?.tab?.id !== undefined) {
      invalidateCanvasImageBases(context.tab.id)
      const stored = lastViewByTab.get(context.tab.id)
      if (stored) delete stored.image
    }
    const current = await docsCurrent(context, 'final-summary')
    const skipReason = details.verifiedBy === 'export'
      ? 'DOCS_EXPORT_VERIFIED'
      : details.verifiedBy === 'page-setup-dialog'
        ? 'DOCS_PAGE_SETUP_VERIFIED'
        : 'DOCS_RENAME_VERIFIED'
    // Normalized structure excludes volatile export markup from progress evidence.
    const observed = details.verifiedBy === 'export' && context.htmlExportCount >= 2
      ? JSON.stringify(parseDocStructure(context.firstHtmlExport)) === JSON.stringify(parseDocStructure(context.lastHtmlExport)) ? 'unchanged' : 'changed'
      : undefined
    return {
      op: 'docs',
      ...observed === undefined ? {} : { observed },
      view: 'none',
      screenshotSkipped: true,
      capture: { status: 'skipped', reason: skipReason },
      tab: tabSummary(current),
      docs: { action: context.action ?? 'set_font', ...details, ...rateLimit, ...stageTimings },
    }
  }
  docsCheckDeadline(context, 'final-snapshot')
  let shot
  try {
    shot = await context.driver.snapshot(context.settings, context.tab)
  } catch (error) {
    throw docsDriverError('final-snapshot', 'DOCS_SNAPSHOT_FAILED', error)
  }
  return { ...shot, op: 'docs', docs: { action: context.action ?? 'set_font', ...details, ...rateLimit, ...stageTimings } }
}

async function docsRemoveMatchedText(context, text) {
  await docsKey(context, 'remove-text', KEY_SPECS.Delete)
  const found = await docsOpenFind(context, text)
  if (found.match.total !== 0) throw docsFailure('verify-removal', 'DOCS_TEXT_STILL_PRESENT', `Expected zero matches after deletion, found ${found.match.text}`)
  await docsCloseFind(context, 'verify-removal')
  return { status: 'removed_text', matchCount: 0, fontAdded: false, verifiedBy: 'find-counter', removedText: true }
}

async function docsMissingFont(context, text, removeIfMissing) {
  const dialog = await docsProbe(context, 'missing-font', 'fontDialog', { font: context.font })
  if (!dialog.noFonts) throw docsFailure('missing-font', 'DOCS_FONT_RESULTS_UNKNOWN', 'The exact font is absent but the scoped no-results message is not visible')
  await docsClick(context, 'missing-font-cancel', dialog.cancel)
  await docsWait(context, 'missing-font-cancel', 'fontDialog', { font: context.font }, state => !state.open)
  if (removeIfMissing) return docsRemoveMatchedText(context, text)
  return { status: 'font_missing', matchCount: 1, fontAdded: false, verifiedBy: 'find-counter' }
}

async function docsAddAndApply(context, text) {
  const font = context.font
  await docsNativeText(context, 'font-search', 'setSearch', font)
  const end = Math.min(context.deadline, context.driver.now() + 8_000)
  let stableSignature
  let stableSince = 0
  while (context.driver.now() < end) {
    const state = await docsProbe(context, 'font-results', 'fontDialog', { font })
    if (state.searchValue !== font) throw docsFailure('font-search', 'DOCS_QUERY_MISMATCH', 'The Fonts search field changed from the exact requested query')
    const now = context.driver.now()
    if (state.signature !== stableSignature) {
      stableSignature = state.signature
      stableSince = now
    } else if (now - stableSince >= 100 && state.applied) {
      // A row Docs already marks as added needs no click; otherwise only a
      // reachable row of the filtered results is clicked (see dialogState).
      if (state.found && (state.checked || state.added || state.point)) {
        if (!state.checked && !state.added) {
          await docsClick(context, 'font-add', state.point)
          await docsWait(context, 'font-add', 'fontDialog', { font }, next => next.checked || next.added)
        }
        const ready = await docsWait(context, 'font-done', 'fontDialog', { font }, next => next.done)
        await docsClick(context, 'font-done', ready.done)
        await docsWait(context, 'font-done', 'fontDialog', { font }, next => !next.open)
        const control = await docsProbe(context, 'reopen-font-menu', 'fontControl')
        await docsClick(context, 'reopen-font-menu', control.point)
        const menu = await docsWait(context, 'reopen-font-menu', 'fontMenu', { font }, next => next.found)
        await docsClick(context, 'apply-added-font', menu.point, true)
        return docsVerifyFont(context, font, true)
      }
      if (state.noFonts) return docsMissingFont(context, text, context.removeIfMissing)
    }
    await context.driver.sleep(80)
  }
  throw docsFailure('font-results', 'DOCS_FONT_RESULTS_UNKNOWN', 'Font search results did not settle on a reachable exact row or a scoped no-results message for this query')
}

function docsResolveOccurrence(occurrence, total, stage = 'find-match') {
  if (occurrence === undefined) {
    if (total !== 1) throw docsFailure(stage, 'DOCS_MATCH_NOT_UNIQUE', `Expected normalized 1 of 1, found ${total} matches`)
    return 1
  }
  const resolved = occurrence === 'first' ? 1 : occurrence === 'last' ? total : occurrence
  if (!Number.isSafeInteger(total) || total < 1 || resolved > total) {
    throw docsFailure(stage, 'DOCS_MATCH_OUT_OF_RANGE', `Requested occurrence ${JSON.stringify(occurrence)} is unavailable in ${total} matches`)
  }
  return resolved
}


// Native Find walks the document body before the page header and footer, while
// the export (and the outline the model reads) lists the header first. An
// explicit ordinal therefore cannot be mapped to the right copy when the text
// repeats across regions: refuse before Find opens or anything is selected.
// `regionBlocks` is the { regions: true } parse of the same export; callers
// that hold no export pass nothing and keep the previous behaviour.
function docsRefuseRegionAmbiguousOccurrence(stage, code, text, occurrence, regionBlocks, untouched) {
  if (occurrence === undefined || !regionBlocks) return
  const paragraphs = comparableParagraphs(regionBlocks)
  const matches = []
  for (const [paragraphIndex, block] of paragraphs.entries()) {
    for (const _position of docsLiteralPositions(block.text, text)) matches.push({ paragraphIndex })
  }
  const regions = docsCountMatchRegions(matches, match => paragraphs[match.paragraphIndex]?.region)
  if (Object.keys(regions).length > 1) {
    const error = docsFailure(
      stage,
      code,
      `${JSON.stringify(text)} occurs in more than one document region (${docsDescribeRegions(regions)}); native Find orders matches differently from the export, so occurrence ${JSON.stringify(occurrence)} cannot be mapped to the right copy. ${untouched} Use text that exists in only one region, or select the copy manually.`,
    )
    error.occurrence = occurrence
    error.matchCount = matches.length
    error.regions = regions
    // Nothing was dispatched: the final-check stop hook must not demand a
    // read for a document that is exactly as the last read or mutation left it.
    error.mutationPossible = false
    throw error
  }
}

// Region-tagged twins of parsed baselines, keyed by the baseline array.
// Verification compares baseline blocks with the final export block for
// block, so those stay untagged; only anchor selection reads the twin.
const DOCS_REGION_BASELINES = new WeakMap()

function parseDocsBaseline(html) {
  const baseline = parseDocStructure(html)
  DOCS_REGION_BASELINES.set(baseline, parseDocStructure(html, { regions: true }))
  return baseline
}

function docsParagraphPlan(blocks, text, occurrence, nativeCount) {
  for (const block of blocks) {
    if (block.kind !== 'table') continue
    const tableText = block.rows.flatMap(row => row.map(cell => cell.text)).join('\n')
    if (docsLiteralPositions(tableText, text).length > 0) {
      throw docsFailure('select-paragraph-map', 'DOCS_PARAGRAPH_UNMAPPABLE', 'The anchor occurs in a table, which cannot be mapped to one exported paragraph')
    }
  }
  const exported = []
  for (const [blockIndex, block] of blocks.entries()) {
    if (block.kind === 'para') exported.push({ block, blockIndex })
  }
  let offset = 0
  const paragraphs = exported.map(({ block, blockIndex }, index) => {
    const folded = block.text.toLowerCase()
    const paragraph = { text: block.text, start: offset, end: offset + folded.length, index: index + 1, blockIndex }
    offset += folded.length + 1
    return paragraph
  })
  const source = exported.map(({ block }) => block.text).join('\n')
  const anchors = docsLiteralPositions(source, text)
  if (nativeCount !== anchors.length) {
    throw docsFailure('select-paragraph-map', 'DOCS_EXPORT_COUNT_MISMATCH', `Native Find reported ${nativeCount} anchor matches but export contained ${anchors.length}`)
  }
  const anchorOccurrence = docsResolveOccurrence(occurrence, anchors.length, 'select-paragraph-map')
  const anchorStart = anchors[anchorOccurrence - 1]
  const anchorEnd = anchorStart + text.toLowerCase().length
  const paragraph = paragraphs.find(item => anchorStart >= item.start && anchorEnd <= item.end)
  if (!paragraph) {
    throw docsFailure('select-paragraph-map', 'DOCS_PARAGRAPH_UNMAPPABLE', 'The requested anchor does not map to exactly one exported paragraph')
  }
  if (paragraph.text.length > 1000 || /[\r\n]/u.test(paragraph.text)) {
    throw docsFailure('select-paragraph-map', 'DOCS_PARAGRAPH_UNMAPPABLE', 'The containing paragraph has an internal newline or exceeds the 1000-character Find query limit')
  }
  const matches = docsLiteralPositions(source, paragraph.text)
  const paragraphOccurrence = matches.findIndex(index => index === paragraph.start) + 1
  if (paragraphOccurrence === 0) {
    throw docsFailure('select-paragraph-map', 'DOCS_PARAGRAPH_UNMAPPABLE', 'The exported paragraph occurrence could not be reconstructed')
  }
  return {
    text: paragraph.text,
    occurrence: paragraphOccurrence,
    matchCount: matches.length,
    paragraphIndex: paragraph.index,
    blockIndex: paragraph.blockIndex,
  }
}

async function docsNavigateFind(context, text, found, target) {
  const total = found.match.total
  if (!Number.isSafeInteger(found.match.current) || found.match.current < 1 || found.match.current > total) {
    throw docsFailure('find-match', 'DOCS_COUNTER_MISMATCH', `The initial Find counter is inconsistent: ${found.match.text}`)
  }
  const forward = (target - found.match.current + total) % total
  const backward = (found.match.current - target + total) % total
  const backwards = backward < forward
  const steps = backwards ? backward : forward
  let current = found.match.current
  for (let index = 0; index < steps; index += 1) {
    await docsKey(context, 'find-navigate', KEY_SPECS.Enter, backwards ? MODIFIER_BITS.shift : 0)
    current = backwards ? (current - 2 + total) % total + 1 : current % total + 1
    found = await docsWait(context, 'find-navigate', 'find', {}, state => (
      docsFindReady(state, text) && state.match.current === current && state.match.total === total
    ))
  }
  return found
}

/**
 * Wait until the editor's selection mirror holds exactly the Find match.
 * Closing Find restores the match selection asynchronously, and a colour
 * dialog closing just before can restore the PREVIOUS cell's selection over
 * it; a fixed settling delay cannot prove which selection won. The wait is
 * bounded and fails closed — no toolbar read or toggle may run on an
 * unproven selection.
 */
export function docsSelectionMatches(observed, expected) {
  if (typeof observed !== 'string' || typeof expected !== 'string') return false
  if (observed === expected) return true
  const normObserved = observed.replace(/\u00a0/gu, ' ')
  const normExpected = expected.replace(/\u00a0/gu, ' ')
  if (normObserved === normExpected) return true
  if (/[\r\n]/u.test(normExpected)) return false
  if (!/[\r\n]/u.test(normObserved)) return false
  // Google Docs mirrors visual soft line-wraps inside narrow cells as
  // internal line breaks ("Read \nnext", "self-\nseeds") and consecutive spaces
  // as NBSP + space ("\u00a0 "). Only normalize internal single breaks; reject
  // leading, trailing, or empty-line breaks.
  if (/^[\r\n]|[\r\n]$|\r?\n\r?\n/u.test(normObserved)) return false
  if (normObserved.replace(/\r?\n/gu, '') === normExpected) return true
  if (normObserved.replace(/[ \t]*\r?\n[ \t]*/gu, ' ') === normExpected) return true
  return false
}

function docsProbeCandidate(context, stage, frameId) {
  return frameId === 0
    ? command => docsProbe(context, stage, command)
    : command => docsFrameProbe(context, frameId, stage, command)
}

async function docsWaitDocumentSelection(context, stage, text, timeoutMs = 3_000) {
  let probe
  const cachedFrameId = Number.isInteger(context.docContentFrameId) ? context.docContentFrameId : null
  if (cachedFrameId !== null) {
    const candidate = docsProbeCandidate(context, stage, cachedFrameId)
    try {
      const state = await candidate('documentSelection')
      if (state.present) probe = candidate
    } catch {}
    if (!probe) context.docContentFrameId = undefined
  }
  if (!probe) {
    const frames = await listFrames(context.tab.id).catch(() => [{ frameId: 0 }])
    for (const frame of frames) {
      if (frame.frameId === cachedFrameId) continue
      const candidate = docsProbeCandidate(context, stage, frame.frameId)
      try {
        const state = await candidate('documentSelection')
        if (state.present) {
          context.docContentFrameId = frame.frameId
          probe = candidate
          break
        }
      } catch {}
    }
  }
  if (!probe) throw docsFailure(stage, 'DOCS_FOCUS_FAILED', 'Document content editor was not found in any frame for the selection proof')
  const end = Math.min(context.deadline, context.driver.now() + timeoutMs)
  let latest
  while (context.driver.now() < end) {
    latest = await probe('documentSelection')
    if (latest.present && latest.collapsed === false && docsSelectionMatches(latest.text, text)) return latest
    await context.driver.sleep(60)
  }
  throw docsFailure(stage, 'DOCS_SELECTION_NOT_RESTORED', `The document selection did not become the exact Find match ${JSON.stringify(text.slice(0, 80))}; observed ${JSON.stringify(latest?.text ?? null)} collapsed=${latest?.collapsed ?? 'unknown'}; no formatting was applied to an unproven selection`)
}

async function docsSelectFoundOccurrence(context, text, occurrence, found) {
  if (occurrence === undefined && (found.match.total !== 1 || found.match.current !== 1)) {
    throw docsFailure('find-match', 'DOCS_MATCH_NOT_UNIQUE', `Expected normalized 1 of 1, found ${found.match.text}`)
  }
  const target = docsResolveOccurrence(occurrence, found.match.total)
  found = await docsNavigateFind(context, text, found, target)
  await docsCloseFind(context, 'close-find', true)
  if (context.requireSelectionProof === true) {
    try {
      await docsWaitDocumentSelection(context, 'selection-proof', text)
    } catch (error) {
      if (error?.code !== 'DOCS_SELECTION_NOT_RESTORED') throw error
      // One scoped re-selection: Find navigation mutates nothing, and no
      // formatting ran on the unproven selection. A second failure is final.
      const refound = await docsOpenFind(context, text)
      found = await docsNavigateFind(context, text, refound, target)
      await docsCloseFind(context, 'close-find-retry', true)
      await docsWaitDocumentSelection(context, 'selection-proof-retry', text)
    }
  }
  return {
    text,
    occurrence: target,
    current: found.match.current,
    matchCount: found.match.total,
    verifiedBy: 'find-counter',
    findFocused: found.focused === true,
  }
}

async function docsSelectOccurrence(context, text, occurrence, options = {}) {
  const found = await docsOpenFind(context, text, options)
  return docsSelectFoundOccurrence(context, text, occurrence, found)
}

async function docsSelectUnique(context, text) {
  return docsSelectOccurrence(context, text, undefined)
}

async function docsSelectParagraph(context, text, occurrence, baselineBlocks = undefined, regionBlocks = undefined) {
  let blocks = baselineBlocks
  if (!blocks) {
    const html = await docsExport(context, 'select-paragraph-export', 'html', { allowCache: 'any', cacheSource: 'read' })
    blocks = parseDocStructure(html)
    regionBlocks = parseDocStructure(html, { regions: true })
  }
  docsRefuseRegionAmbiguousOccurrence(
    'select-paragraph-map',
    'DOCS_PARAGRAPH_REGION_AMBIGUOUS',
    text,
    occurrence,
    regionBlocks,
    'Nothing was selected or changed.',
  )
  const anchor = await docsOpenFind(context, text)
  const plan = docsParagraphPlan(blocks, text, occurrence, anchor.match.total)
  const found = await docsFindQuery(context, 'select-paragraph-query', plan.text)
  if (found.match.total !== plan.matchCount) {
    throw docsFailure('select-paragraph-query', 'DOCS_EXPORT_COUNT_MISMATCH', `Native Find reported ${found.match.total} paragraph matches but export contained ${plan.matchCount}`)
  }
  const selected = await docsSelectFoundOccurrence(context, plan.text, plan.occurrence, found)
  return { ...selected, anchorText: text, paragraphIndex: plan.paragraphIndex, blockIndex: plan.blockIndex }
}

async function docsSelectTextFlow(context, args) {
  const scope = args.scope ?? 'text'
  if (scope !== 'paragraph' && args.occurrence !== undefined) {
    // Text scope resolves the ordinal in native Find order; a cached export
    // read proves the copies share one region before Find moves anything.
    const html = await docsExport(context, 'select-text-export', 'html', { allowCache: 'any', cacheSource: 'read' })
    docsRefuseRegionAmbiguousOccurrence(
      'select-text',
      'DOCS_SELECT_REGION_AMBIGUOUS',
      args.text,
      args.occurrence,
      parseDocStructure(html, { regions: true }),
      'Nothing was selected or changed.',
    )
  }
  const selected = scope === 'paragraph'
    ? await docsSelectParagraph(context, args.text, args.occurrence)
    : await docsSelectOccurrence(context, args.text, args.occurrence)
  const { blockIndex: _blockIndex, ...publicSelected } = selected
  return { op: 'docs', docs: { action: 'select_text', status: 'selected', scope, ...publicSelected } }
}

async function docsSelectTextLocked(settings, args, tab, driver) {
  const context = {
    settings,
    tab,
    driver,
    action: 'select_text',
    initialUrl: tab.url,
    deadline: driver.now() + DOCS_DEADLINE_MS,
    deadlineMs: DOCS_DEADLINE_MS,
  }
  let timer
  try {
    return await Promise.race([
      docsSelectTextFlow(context, args),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(docsFailure('deadline', 'DOCS_DEADLINE', `The Docs selection operation exceeded ${DOCS_DEADLINE_MS / 1000}s`)), DOCS_DEADLINE_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export async function docsSelectText(settings, args, io = {}) {
  if (args?.action !== 'select_text') throw docsFailure('validate', 'BAD_DOCS_ACTION', 'docs action must be select_text')
  if (typeof args.text !== 'string' || args.text.trim().length === 0 || args.text.length > 1000) {
    throw docsFailure('validate', 'BAD_DOCS_TEXT', 'text must be a non-empty string of at most 1000 characters')
  }
  const allowed = new Set(['action', 'text', 'occurrence', 'scope'])
  if (Object.keys(args).some(key => !allowed.has(key))) throw docsFailure('validate', 'BAD_DOCS_SELECT', 'unknown Docs selection argument')
  if (args.scope !== undefined && !['text', 'paragraph'].includes(args.scope)) {
    throw docsFailure('validate', 'BAD_DOCS_SCOPE', 'scope must be text or paragraph')
  }
  if (args.scope === 'paragraph' && /[\r\n]/u.test(args.text)) {
    throw docsFailure('validate', 'BAD_DOCS_TEXT', 'paragraph anchor text must not contain an internal newline')
  }
  if (args.occurrence !== undefined && args.occurrence !== 'first' && args.occurrence !== 'last'
    && (!Number.isInteger(args.occurrence) || args.occurrence < 1)) {
    throw docsFailure('validate', 'BAD_DOCS_OCCURRENCE', 'occurrence must be first, last, or a positive 1-based integer')
  }
  const driver = docsDriver(io)
  let tab
  try {
    const windowId = await driver.getWindowId()
    tab = await driver.getActiveTab(windowId)
  } catch (error) {
    throw docsDriverError('validate-tab', 'DOCS_TAB_CHECK_FAILED', error)
  }
  if (tab?.id === undefined || !docsUrl(tab.url)) {
    throw docsFailure('validate-tab', 'DOCS_URL_UNSUPPORTED', 'The active tab must be an https://docs.google.com/document URL')
  }
  const previous = docsTabLocks.get(tab.id) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(() => docsSelectTextLocked(settings, args, tab, driver))
  const gate = run.catch(() => {})
  docsTabLocks.set(tab.id, gate)
  try {
    return await run
  } finally {
    if (docsTabLocks.get(tab.id) === gate) docsTabLocks.delete(tab.id)
  }
}

async function docsApplyFont(context, text) {
  const toolbar = await docsProbe(context, 'read-toolbar', 'toolbar')
  if (toolbar.font === context.font) {
    return { status: 'already_applied', matchCount: 1, fontAdded: false, verifiedBy: 'toolbar' }
  }
  const control = await docsProbe(context, 'open-font-menu', 'fontControl')
  await docsClick(context, 'open-font-menu', control.point)
  const menu = await docsWait(context, 'open-font-menu', 'fontMenu', { font: context.font }, next => next.found || next.moreFonts)
  if (menu.found) {
    await docsClick(context, 'apply-font', menu.point, true)
    return docsVerifyFont(context, context.font, false)
  }
  if (!menu.moreFonts) throw docsFailure('open-font-menu', 'DOCS_FONT_MISSING', `Font ${context.font} is absent and More fonts is unavailable`)
  await docsClick(context, 'more-fonts', menu.moreFonts)
  await docsWait(context, 'more-fonts', 'fontDialog', { font: context.font }, state => state.open && state.searchEnabled)
  try {
    return await docsAddAndApply(context, text)
  } catch (error) {
    // Close the Fonts dialog without saving. Left open, it covers the toolbar
    // and every following Docs action fails on missing toolbar controls.
    let closed = false
    try {
      const dialog = await docsProbe(context, 'font-error-cleanup', 'fontDialog', { font: context.font })
      if (!dialog.open) closed = true
      else if (dialog.cancel) {
        await docsClick(context, 'font-error-cleanup', dialog.cancel)
        await docsWait(context, 'font-error-cleanup', 'fontDialog', { font: context.font }, state => !state.open)
        closed = true
      }
    } catch {}
    if (!closed) {
      try {
        await docsKey(context, 'font-error-escape', KEY_SPECS.Escape)
        await docsWait(context, 'font-error-escape', 'fontDialog', { font: context.font }, state => !state.open)
        closed = true
      } catch {}
    }
    if (!closed && error instanceof Error) {
      error.message += '; the Fonts dialog may still be open: press Escape and take a fresh view before any other Docs action'
    }
    throw error
  }
}

async function docsSetFontFlow(context, text) {
  invalidateDocsExportCache(context.initialUrl)
  await docsSelectUnique(context, text)
  const result = await docsApplyFont(context, text)
  return docsFinish(context, result)
}

async function docsSetFontLocked(settings, args, tab, driver) {
  const context = {
    settings,
    tab,
    driver,
    initialUrl: tab.url,
    font: args.font.trim(),
    removeIfMissing: args.remove_if_missing === true,
    deadline: driver.now() + DOCS_DEADLINE_MS,
  }
  let timer
  try {
    return await Promise.race([
      docsSetFontFlow(context, args.text),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(docsFailure('deadline', 'DOCS_DEADLINE', `The Docs operation exceeded ${DOCS_DEADLINE_MS / 1000}s`)), DOCS_DEADLINE_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Apply a font to one uniquely matched Docs selection without model-facing
 * intermediate views. The optional io object is a low-level fake driver seam.
 */
export async function docsSetFont(settings, args, io = {}) {
  if (args?.action !== 'set_font') throw docsFailure('validate', 'BAD_DOCS_ACTION', 'docs action must be set_font')
  if (typeof args.text !== 'string' || args.text.trim().length === 0 || args.text.length > 1000) {
    throw docsFailure('validate', 'BAD_DOCS_TEXT', 'text must be a non-empty string of at most 1000 characters')
  }
  if (typeof args.font !== 'string' || args.font.trim().length === 0 || args.font.length > 100) {
    throw docsFailure('validate', 'BAD_DOCS_FONT', 'font must be a non-empty string of at most 100 characters')
  }
  if (args.remove_if_missing !== undefined && typeof args.remove_if_missing !== 'boolean') {
    throw docsFailure('validate', 'BAD_DOCS_REMOVE', 'remove_if_missing must be a boolean')
  }
  const driver = docsDriver(io)
  let tab
  try {
    const windowId = await driver.getWindowId()
    tab = await driver.getActiveTab(windowId)
  } catch (error) {
    throw docsDriverError('validate-tab', 'DOCS_TAB_CHECK_FAILED', error)
  }
  if (tab?.id === undefined || !docsUrl(tab.url)) {
    throw docsFailure('validate-tab', 'DOCS_URL_UNSUPPORTED', 'The active tab must be an https://docs.google.com/document URL')
  }
  const previous = docsTabLocks.get(tab.id) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(() => docsSetFontLocked(settings, args, tab, driver))
  const gate = run.catch(() => {})
  docsTabLocks.set(tab.id, gate)
  try {
    return await run
  } finally {
    if (docsTabLocks.get(tab.id) === gate) docsTabLocks.delete(tab.id)
  }
}

function docsFormatValue(args, attribute) {
  return attribute === 'font' ? args.font.trim() : args[attribute]
}

function docsFormatObservation(state, attribute) {
  if (attribute === 'paragraph_style') return state.paragraphStyle
  if (attribute === 'font_size') return state.fontSize
  return state[attribute]
}

function docsFormatObservations(state, attributes) {
  return Object.fromEntries(attributes.map(attribute => [attribute, docsFormatObservation(state, attribute)]))
}

function docsFormatResult(attribute, value, status, verifiedBy = 'toolbar') {
  return { attribute, value, status, verifiedBy }
}

/**
 * Open Docs' toolbar overflow (its More button) to read controls that a narrow
 * window moved there. The click takes keyboard focus off the document, so the
 * caller must give it back (docsRefocusAfterReveal) before any further typing
 * or shortcut, or that input lands in the toolbar.
 */
async function docsRevealOverflow(context, stage, point) {
  await docsClick(context, stage, point)
  context.overflowRevealed = true
}

async function docsRefocusAfterReveal(context, stage) {
  if (context.overflowRevealed !== true) return
  context.overflowRevealed = false
  await docsFocusDocument(context, `${stage}-refocus`)
}

async function docsWaitFormat(context, stage, attributes, wanted, timeoutMs = 4_000) {
  const end = Math.min(context.deadline, context.driver.now() + timeoutMs)
  let latest
  while (context.driver.now() < end) {
    latest = await docsProbe(context, stage, 'format', { attributes })
    if (attributes.every(attribute => docsFormatObservation(latest, attribute) === wanted[attribute])) {
      await docsRefocusAfterReveal(context, stage)
      return latest
    }
    if (latest.revealPoint) {
      await docsRevealOverflow(context, `${stage}-reveal`, latest.revealPoint)
      continue
    }
    await context.driver.sleep(80)
  }
  await docsRefocusAfterReveal(context, stage).catch(() => {})
  throw docsFailure(stage, 'DOCS_FORMAT_MISMATCH', `Expected ${JSON.stringify(wanted)}, observed ${JSON.stringify(latest ? docsFormatObservations(latest, attributes) : {})}`)
}

async function docsApplyParagraphStyle(context, value) {
  const control = await docsProbe(context, 'format-style-open', 'format', { attributes: ['paragraph_style'] })
  await docsClick(context, 'format-style-open', control.paragraphStylePoint)
  const menu = await docsWait(context, 'format-style-menu', 'formatStyleMenu', { style: value }, state => state.open && state.point)
  await docsClick(context, 'format-style-apply', menu.point, true)
  await docsWaitFormat(context, 'format-style-verify', ['paragraph_style'], { paragraph_style: value })
  return docsFormatResult('paragraph_style', value, 'applied')
}

async function docsApplyFontSize(context, value) {
  const control = await docsProbe(context, 'format-size-focus', 'format', { attributes: ['font_size'] })
  await docsClick(context, 'format-size-focus', control.fontSizePoint)
  await docsWait(context, 'format-size-focus', 'format', { attributes: ['font_size'], fontSizeClick: control.fontSizePoint }, state => state.fontSizeFocused)
  await docsKey(context, 'format-size-select', { key: 'a', code: 'KeyA', keyCode: 65 }, MODIFIER_BITS.ctrl)
  const wanted = String(value)
  await docsInsertText(context, 'format-size-input', wanted, true)
  await docsWait(context, 'format-size-input', 'format', { attributes: ['font_size'] }, state => state.fontSizeFocused && state.fontSizeValue === wanted)
  await docsKey(context, 'format-size-commit', KEY_SPECS.Enter)
  await docsWaitFormat(context, 'format-size-verify', ['font_size'], { font_size: value })
  return docsFormatResult('font_size', value, 'applied')
}

async function docsApplyToggle(context, attribute, value, baselineExport = false) {
  const specs = {
    bold: { key: 'b', code: 'KeyB', keyCode: 66 },
    italic: { key: 'i', code: 'KeyI', keyCode: 73 },
    underline: { key: 'u', code: 'KeyU', keyCode: 85 },
  }
  await docsKey(context, `format-${attribute}`, specs[attribute], MODIFIER_BITS.ctrl, true)
  if (!baselineExport) await docsWaitFormat(context, `format-${attribute}-verify`, [attribute], { [attribute]: value })
  return docsFormatResult(attribute, value, 'applied', baselineExport ? 'baseline-export' : 'toolbar-pressed')
}

function docsFormatError(error, attribute, results) {
  if (error instanceof Error) {
    error.failedAttribute = attribute
    error.priorResults = results.map(result => ({ ...result }))
    const verified = results.map(result => `${result.attribute}=${JSON.stringify(result.value)} (${result.status})`).join(', ') || 'none'
    error.message += `; formatting stopped at ${attribute}; attributes verified before the failure: ${verified}; ${attribute} is unverified; do not retry the whole format blindly`
  }
  return error
}

async function docsApplyFormatStates(context, wanted, text) {
  const attributes = DOCS_FORMAT_ATTRIBUTES.filter(attribute => wanted[attribute] !== undefined)
  const evidence = context.toggleEvidence ?? {}
  let initial
  let initialError
  try {
    initial = await docsProbe(context, 'read-format', 'format', { attributes })
  } catch (error) {
    initialError = error
  }
  const results = []
  const exportFallback = new Set()
  let fontAdded = false
  for (const [index, attribute] of attributes.entries()) {
    const value = wanted[attribute]
    try {
      let current
      let baselineExport = false
      try {
        if (index === 0 && initialError) throw initialError
        current = index === 0 ? initial : await docsProbe(context, 'read-format', 'format', { attributes: [attribute] })
        if (current.revealPoint) {
          await docsRevealOverflow(context, 'read-format-reveal', current.revealPoint)
          current = await docsWait(context, 'read-format-reveal', 'format', { attributes: [attribute] }, state => (
            !state.revealPoint && docsFormatObservation(state, attribute) !== undefined
          ))
          await docsRefocusAfterReveal(context, 'read-format-reveal')
        }
      } catch (error) {
        if (error?.code !== 'DOCS_CONTROL_NOT_FOUND' || !['bold', 'italic', 'underline'].includes(attribute) || typeof evidence[attribute] !== 'boolean') throw error
        baselineExport = true
        exportFallback.add(attribute)
      }
      const observed = baselineExport ? evidence[attribute] : docsFormatObservation(current, attribute)
      if (observed === value) {
        results.push(docsFormatResult(attribute, value, 'already_applied', baselineExport ? 'baseline-export' : 'toolbar'))
        continue
      }
      if (attribute === 'paragraph_style') results.push(await docsApplyParagraphStyle(context, value))
      else if (attribute === 'font_size') results.push(await docsApplyFontSize(context, value))
      else if (attribute === 'font') {
        context.font = value
        const applied = await docsApplyFont(context, text)
        fontAdded = applied.fontAdded
        context.fontAdded = context.fontAdded === true || fontAdded
        if (applied.status === 'font_missing') {
          results.push(docsFormatResult('font', value, 'font_missing', 'font-dialog'))
          return { results, fontAdded, fontMissing: true }
        }
        results.push(docsFormatResult('font', value, applied.status, applied.verifiedBy))
      } else results.push(await docsApplyToggle(context, attribute, value, baselineExport))
    } catch (error) {
      throw docsFormatError(error, attribute, results)
    }
  }
  const toolbarAttributes = attributes.filter(attribute => !exportFallback.has(attribute))
  if (toolbarAttributes.length > 0) {
    try {
      await docsWaitFormat(context, 'format-final-verify', toolbarAttributes, wanted)
    } catch (error) {
      throw docsFormatError(error, 'final verification', results)
    }
  }
  return { results, fontAdded, fontMissing: false }
}

async function docsFormatFlow(context, args) {
  invalidateDocsExportCache(context.initialUrl)
  const attributes = DOCS_FORMAT_ATTRIBUTES.filter(attribute => args[attribute] !== undefined)
  const wanted = Object.fromEntries(attributes.map(attribute => [attribute, docsFormatValue(args, attribute)]))
  await docsSelectUnique(context, args.text)
  const { results, fontAdded, fontMissing } = await docsApplyFormatStates(context, wanted, args.text)
  const appliedCount = results.filter(result => result.status === 'applied').length
  const alreadyAppliedCount = results.filter(result => result.status === 'already_applied').length
  if (fontMissing) {
    return docsFinish(context, {
      status: appliedCount > 0 ? 'partial' : 'font_missing',
      matchCount: 1,
      attributeCount: attributes.length,
      appliedCount,
      alreadyAppliedCount,
      fontAdded,
      verifiedBy: 'toolbar',
      results,
      failure: { attribute: 'font', code: 'DOCS_FONT_MISSING', message: `Font ${JSON.stringify(wanted.font)} is unavailable; no text was deleted` },
    })
  }
  return docsFinish(context, {
    status: appliedCount > 0 ? 'completed' : 'already_applied',
    matchCount: 1,
    attributeCount: attributes.length,
    appliedCount,
    alreadyAppliedCount,
    fontAdded,
    verifiedBy: 'toolbar',
    results,
  })
}

async function docsFormatLocked(settings, args, tab, driver) {
  const context = {
    settings,
    tab,
    driver,
    action: 'format',
    initialUrl: tab.url,
    font: typeof args.font === 'string' ? args.font.trim() : undefined,
    removeIfMissing: false,
    deadline: driver.now() + DOCS_FORMAT_DEADLINE_MS,
    deadlineMs: DOCS_FORMAT_DEADLINE_MS,
  }
  let timer
  try {
    return await Promise.race([
      docsFormatFlow(context, args),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(docsFailure('deadline', 'DOCS_DEADLINE', `The Docs format operation exceeded ${DOCS_FORMAT_DEADLINE_MS / 1000}s`)), DOCS_FORMAT_DEADLINE_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export async function docsFormat(settings, args, io = {}) {
  if (args?.action !== 'format') throw docsFailure('validate', 'BAD_DOCS_ACTION', 'docs action must be format')
  if (typeof args.text !== 'string' || args.text.trim().length === 0 || args.text.length > 1000) {
    throw docsFailure('validate', 'BAD_DOCS_TEXT', 'text must be a non-empty string of at most 1000 characters')
  }
  const allowed = new Set(['action', 'text', ...DOCS_FORMAT_ATTRIBUTES])
  if (Object.keys(args).some(key => !allowed.has(key))) throw docsFailure('validate', 'BAD_DOCS_FORMAT', 'unknown Docs format argument')
  const attributes = DOCS_FORMAT_ATTRIBUTES.filter(attribute => args[attribute] !== undefined)
  if (attributes.length === 0) throw docsFailure('validate', 'BAD_DOCS_FORMAT', 'provide at least one Docs format attribute')
  if (args.font !== undefined && (typeof args.font !== 'string' || args.font.trim().length === 0 || args.font.length > 100)) {
    throw docsFailure('validate', 'BAD_DOCS_FONT', 'font must be a non-empty string of at most 100 characters')
  }
  if (args.font_size !== undefined && (!Number.isInteger(args.font_size) || args.font_size < 1 || args.font_size > 400)) {
    throw docsFailure('validate', 'BAD_DOCS_FONT_SIZE', 'font_size must be an integer from 1 to 400')
  }
  if (args.paragraph_style !== undefined && !DOCS_PARAGRAPH_STYLES.includes(args.paragraph_style)) {
    throw docsFailure('validate', 'BAD_DOCS_PARAGRAPH_STYLE', `paragraph_style must be one of: ${DOCS_PARAGRAPH_STYLES.join(', ')}`)
  }
  for (const attribute of ['bold', 'italic', 'underline']) {
    if (args[attribute] !== undefined && typeof args[attribute] !== 'boolean') throw docsFailure('validate', 'BAD_DOCS_FORMAT', `${attribute} must be a boolean`)
  }
  const driver = docsDriver(io)
  let tab
  try {
    const windowId = await driver.getWindowId()
    tab = await driver.getActiveTab(windowId)
  } catch (error) {
    throw docsDriverError('validate-tab', 'DOCS_TAB_CHECK_FAILED', error)
  }
  if (tab?.id === undefined || !docsUrl(tab.url)) {
    throw docsFailure('validate-tab', 'DOCS_URL_UNSUPPORTED', 'The active tab must be an https://docs.google.com/document URL')
  }
  const previous = docsTabLocks.get(tab.id) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(() => docsFormatLocked(settings, args, tab, driver))
  const gate = run.catch(() => {})
  docsTabLocks.set(tab.id, gate)
  try {
    return await run
  } finally {
    if (docsTabLocks.get(tab.id) === gate) docsTabLocks.delete(tab.id)
  }
}

const DOCS_FORMAT_MANY_DEADLINE_MS = 600_000
const DOCS_FORMAT_MANY_ATTRIBUTES = [...DOCS_FORMAT_ATTRIBUTES, 'color', 'highlight', 'strikethrough', 'superscript', 'subscript', 'align', 'link']
const DOCS_EXTENDED_TOGGLE_KEYS = {
  strikethrough: { spec: { key: '5', code: 'Digit5', keyCode: 53 }, mask: MODIFIER_BITS.alt | MODIFIER_BITS.shift },
  superscript: { spec: { key: '.', code: 'Period', keyCode: 190 }, mask: MODIFIER_BITS.ctrl },
  subscript: { spec: { key: ',', code: 'Comma', keyCode: 188 }, mask: MODIFIER_BITS.ctrl },
}
const DOCS_ALIGN_KEYS = {
  left: { key: 'l', code: 'KeyL', keyCode: 76 },
  center: { key: 'e', code: 'KeyE', keyCode: 69 },
  right: { key: 'r', code: 'KeyR', keyCode: 82 },
  justify: { key: 'j', code: 'KeyJ', keyCode: 74 },
}

async function docsApplyLink(context, url, baselineLink) {
  // Baseline and request meet in the comparable form (internal links export
  // without their `#bookmark=` / `#heading=` prefix), so an already-applied
  // internal link is recognised instead of reopened.
  const normalizedUrl = canonicalDocsLink(url)
  if (baselineLink?.uniform === true && baselineLink.value === normalizedUrl) {
    return docsFormatResult('link', url, 'already_applied', 'baseline-export')
  }
  let opened = false
  try {
    await docsKey(context, 'format-link-open', { key: 'k', code: 'KeyK', keyCode: 75 }, MODIFIER_BITS.ctrl)
    const dialog = await docsWait(context, 'format-link-open', 'linkDialog', {}, state => state.open && state.enabled && state.point, 4_000)
    opened = true
    if (!dialog.focused) {
      await docsClick(context, 'format-link-focus', dialog.point)
      await docsWait(context, 'format-link-focus', 'linkDialog', {}, state => state.open && state.focused, 3_000)
    }
    if (dialog.value) {
      await docsKey(context, 'format-link-select', { key: 'a', code: 'KeyA', keyCode: 65 }, MODIFIER_BITS.ctrl)
      await docsKey(context, 'format-link-clear', KEY_SPECS.Backspace)
    }
    await docsInsertText(context, 'format-link-input', url, false)
    const ready = await docsWait(
      context,
      'format-link-ready',
      'linkDialog',
      {},
      state => state.open && state.value === url && state.applyPoint,
      4_000,
    )
    invalidateDocsExportCache(context.initialUrl)
    await docsClick(context, 'format-link-apply', ready.applyPoint, true)
    await docsWait(context, 'format-link-close', 'linkDialog', {}, state => !state.open, 4_000)
    return docsFormatResult('link', url, 'applied', 'link-dialog')
  } catch (error) {
    if (opened) {
      try { await docsKey(context, 'format-link-dismiss', KEY_SPECS.Escape) } catch {}
    }
    throw error
  }
}

async function docsApplyBaselineToggle(context, attribute, value, state) {
  if (state?.uniform === true && state.value === value) {
    return docsFormatResult(attribute, value, 'already_applied', 'baseline-export')
  }
  const { spec, mask } = DOCS_EXTENDED_TOGGLE_KEYS[attribute]
  invalidateDocsExportCache(context.initialUrl)
  await docsKey(context, `format-${attribute}`, spec, mask, true)
  if (state?.uniform === false && state.first === value) {
    await docsKey(context, `format-${attribute}-align`, spec, mask, true)
  }
  return docsFormatResult(attribute, value, 'applied', 'export')
}

async function docsApplyAlign(context, value, baselineAlign) {
  if (baselineAlign === value) {
    return docsFormatResult('align', value, 'already_applied', 'baseline-export')
  }
  invalidateDocsExportCache(context.initialUrl)
  await docsKey(context, `format-align-${value}`, DOCS_ALIGN_KEYS[value], MODIFIER_BITS.ctrl | MODIFIER_BITS.shift, true)
  return docsFormatResult('align', value, 'applied', 'export')
}
const DOCS_FORMAT_MANY_INFRASTRUCTURE_ERRORS = new Set([
  'DOCS_STALE_TAB',
  'DOCS_DEADLINE',
  'DOCS_TAB_CHECK_FAILED',
  'DOCS_PROBE_FAILED',
  'DOCS_INPUT_FAILED',
  'DOCS_EXPORT_FAILED',
  'DOCS_EXPORT_PERMISSION',
  'DOCS_SNAPSHOT_FAILED',
])

function docsFormatManyAttributes(edit) {
  return DOCS_FORMAT_MANY_ATTRIBUTES.filter(attribute => edit[attribute] !== undefined)
}

function docsFormatManyAttributeResults(edit, results, failedAttribute) {
  return docsFormatManyAttributes(edit).map(attribute => {
    const existing = results.find(result => result.attribute === attribute)
    if (existing) return { ...existing }
    return {
      attribute,
      value: edit[attribute],
      status: attribute === failedAttribute ? 'failed' : 'unattempted',
    }
  })
}

function docsFormatManyEditStatus(results, failed = false) {
  const applied = results.some(result => result.status === 'applied')
  if (failed) return applied ? 'partial' : 'failed'
  return applied ? 'completed' : 'already_applied'
}

function docsFormatManyFailure(index, edit, error, attribute) {
  return {
    index,
    text: edit.text,
    code: error?.code ?? 'DOCS_FORMAT_FAILED',
    ...error?.stage ? { stage: error.stage } : {},
    ...attribute ? { attribute } : {},
    message: error?.message ?? String(error),
    ...error?.priorResults ? { priorResults: error.priorResults.map(result => ({ ...result })) } : {},
    ...error?.expected !== undefined ? { expected: error.expected } : {},
    ...error?.actual !== undefined ? { actual: error.actual } : {},
  }
}

async function docsFormatManyFlow(context, edits, options = {}) {
  // Multi-edit cadence only: each edit must prove the Find match became the
  // document selection before any toolbar read, because the previous edit's
  // colour dialog can restore the previous cell's selection over this edit's.
  // Single-edit format/select flows keep their existing behaviour.
  context.requireSelectionProof = true
  let plans = []
  let attemptedCount = 0
  let mutationPossible = false
  let fontAdded = false
  let failure
  const results = edits.map((edit, index) => ({
    index,
    occurrence: undefined,
    status: 'unattempted',
    results: docsFormatManyAttributeResults(edit, []),
  }))
  try {
    const baselineHtml = options.baselineHtml ?? await timeDocsStage(context, 'baselineExportMs', () => docsExport(context, 'format-many-baseline', 'html', { allowCache: 'any', cacheSource: 'read' }))
    const baseline = parseDocStructure(baselineHtml)
    const baselineInherited = parseInheritedTextMarks(baselineHtml)
    // Verification compares `baseline` block for block with the final export,
    // so it stays untagged; the planner gets a second, region-tagged parse of
    // the same HTML to refuse ordinals that span the page header/footer and body.
    plans = planDocsFormatEdits(baseline, edits, { maxEdits: options.maxEdits, regionBlocks: parseDocStructure(baselineHtml, { regions: true }) })
    for (const [index, plan] of plans.entries()) results[index].occurrence = plan.occurrence

    await timeDocsStage(context, 'mutateMs', async () => {
      for (const [index, edit] of edits.entries()) {
        attemptedCount = index + 1
        context.attemptedCount = attemptedCount
        const editResult = results[index]
        const plan = plans[index]
        const mutationStart = context.tableMutationDispatches
        let attributeResults = []
        let editFailure
        let failedAttribute
        try {
          const handled = typeof options.selectEdit === 'function' ? await options.selectEdit(index, edit, plan) : false
          if (!handled) {
            const selected = await docsSelectOccurrence(context, edit.text, edit.occurrence)
            if (selected.occurrence !== plan.occurrence || selected.matchCount !== plan.matchCount) {
              const error = docsFailure(
                'format-many-select',
                'DOCS_FORMAT_SELECTION_MISMATCH',
                `Native Find selected occurrence ${selected.occurrence} of ${selected.matchCount}; the baseline plan requires occurrence ${plan.occurrence} of ${plan.matchCount}`,
              )
              error.expected = { occurrence: plan.occurrence, matchCount: plan.matchCount }
              error.actual = { occurrence: selected.occurrence, matchCount: selected.matchCount }
              throw error
            }
          }
          const baselineState = docsFormatBaselineState(baseline, plan)
          const hasNonLinkAttrs = DOCS_FORMAT_ATTRIBUTES.some(attribute => edit[attribute] !== undefined)
            || ['color', 'highlight', 'strikethrough', 'superscript', 'subscript', 'align'].some(attribute => edit[attribute] !== undefined)
          if (edit.link !== undefined) {
            let linkRes
            try {
              linkRes = await docsApplyLink(context, edit.link, baselineState.link)
            } catch (error) {
              throw docsFormatError(error, 'link', attributeResults)
            }
            attributeResults.push(linkRes)
            // Applying a link in Docs can collapse selection onto the link chip;
            // re-select the target if other formatting attributes follow on the same edit.
            if (linkRes.status === 'applied' && hasNonLinkAttrs) {
              const reselected = await docsSelectOccurrence(context, edit.text, edit.occurrence)
              if (reselected.occurrence !== plan.occurrence || reselected.matchCount !== plan.matchCount) {
                throw docsFormatError(
                  docsFailure(
                    'format-many-reselect',
                    'DOCS_FORMAT_SELECTION_MISMATCH',
                    `Native Find re-selected occurrence ${reselected.occurrence} of ${reselected.matchCount}; expected ${plan.occurrence} of ${plan.matchCount}`,
                  ),
                  'reselect',
                  attributeResults,
                )
              }
            }
          }
          const wanted = Object.fromEntries(DOCS_FORMAT_ATTRIBUTES
            .filter(attribute => edit[attribute] !== undefined)
            .map(attribute => [attribute, docsFormatValue(edit, attribute)]))
          if (Object.keys(wanted).length > 0) {
            invalidateDocsExportCache(context.initialUrl)
            context.toggleEvidence = docsFormatToggleEvidence(baseline, plan)
            let applied
            try {
              applied = await docsApplyFormatStates(context, wanted, edit.text)
            } finally {
              delete context.toggleEvidence
            }
            attributeResults.push(...applied.results)
            fontAdded = fontAdded || applied.fontAdded
            if (applied.fontMissing) {
              failedAttribute = 'font'
              editFailure = {
                index,
                text: edit.text,
                code: 'DOCS_FONT_MISSING',
                attribute: 'font',
                message: `Font ${JSON.stringify(wanted.font)} is unavailable; no text was deleted`,
                priorResults: attributeResults.map(result => ({ ...result })),
              }
            }
          }
          if (!editFailure) {
            if (edit.strikethrough !== undefined) {
              try {
                attributeResults.push(await docsApplyBaselineToggle(context, 'strikethrough', edit.strikethrough, baselineState.strikethrough))
              } catch (error) {
                throw docsFormatError(error, 'strikethrough', attributeResults)
              }
            }
            if (edit.superscript === true) {
              try {
                attributeResults.push(await docsApplyBaselineToggle(context, 'superscript', true, baselineState.superscript))
              } catch (error) {
                throw docsFormatError(error, 'superscript', attributeResults)
              }
              if (edit.subscript === false) {
                const alreadyOff = baselineState.subscript?.uniform === true && baselineState.subscript.value === false
                attributeResults.push(docsFormatResult('subscript', false, alreadyOff ? 'already_applied' : 'applied', alreadyOff ? 'baseline-export' : 'export'))
              }
            } else if (edit.subscript === true) {
              try {
                attributeResults.push(await docsApplyBaselineToggle(context, 'subscript', true, baselineState.subscript))
              } catch (error) {
                throw docsFormatError(error, 'subscript', attributeResults)
              }
              if (edit.superscript === false) {
                const alreadyOff = baselineState.superscript?.uniform === true && baselineState.superscript.value === false
                attributeResults.push(docsFormatResult('superscript', false, alreadyOff ? 'already_applied' : 'applied', alreadyOff ? 'baseline-export' : 'export'))
              }
            } else {
              for (const attribute of ['superscript', 'subscript']) {
                if (edit[attribute] === undefined) continue
                try {
                  attributeResults.push(await docsApplyBaselineToggle(context, attribute, edit[attribute], baselineState[attribute]))
                } catch (error) {
                  throw docsFormatError(error, attribute, attributeResults)
                }
              }
            }
            if (edit.align !== undefined) {
              try {
                attributeResults.push(await docsApplyAlign(context, edit.align, baselineState.align))
              } catch (error) {
                throw docsFormatError(error, 'align', attributeResults)
              }
            }
            for (const attribute of ['color', 'highlight']) {
              if (edit[attribute] === undefined) continue
              invalidateDocsExportCache(context.initialUrl)
              let verifiedBy
              try {
                verifiedBy = await docsApplyWriteColor(context, attribute, edit[attribute], { prefix: 'format', cache: false })
              } catch (error) {
                throw docsFormatError(error, attribute, attributeResults)
              }
              attributeResults.push(docsFormatResult(attribute, edit[attribute], 'applied', verifiedBy))
            }
          }
        } catch (error) {
          fontAdded = fontAdded || context.fontAdded === true
          failedAttribute = error?.failedAttribute
          if (failedAttribute) {
            attributeResults = error.priorResults ?? attributeResults
            if (context.action !== 'table') {
              mutationPossible = true
              context.mutationPossible = true
            }
          }
          if (DOCS_FORMAT_MANY_INFRASTRUCTURE_ERRORS.has(error?.code)) throw error
          editFailure = docsFormatManyFailure(index, edit, error, failedAttribute)
        }
        mutationPossible = mutationPossible || attributeResults.some(result => result.status === 'applied')
          || (context.action === 'table' && context.tableMutationDispatches > mutationStart)
        context.mutationPossible = mutationPossible
        editResult.results = docsFormatManyAttributeResults(edit, attributeResults, failedAttribute)
        editResult.status = docsFormatManyEditStatus(editResult.results, Boolean(editFailure))
        if (editFailure) {
          failure = {
            ...editFailure,
            ...context.action === 'table' ? { mutationPossible: context.tableMutationDispatches > mutationStart } : {},
          }
          break
        }
      }
    })

    let verification
    let verifiedHtml
    if (mutationPossible) {
      await timeDocsStage(context, 'verifyExportMs', async () => {
        const verificationEnd = Math.min(context.deadline, context.driver.now() + 8_000)
        const verifyHtml = actualHtml => verifyDocsFormatEdits(baseline, parseDocStructure(actualHtml), plans, edits, attemptedCount, {
          baseline: baselineInherited,
          final: parseInheritedTextMarks(actualHtml),
        }, { maxEdits: options.maxEdits })
        // A failed edit keeps today's single post-save export, so an early
        // read never stands in for the export that reports the failure.
        const accepted = await docsVerifyInitialSettle(context, verificationEnd, failure ? undefined : async () => {
          const actualHtml = await docsExport(context, 'format-many-verify-early', 'html')
          const result = verifyHtml(actualHtml)
          if (!result.ok) return false
          verifiedHtml = actualHtml
          verification = result
          return true
        })
        let retryDelay = 500
        while (!accepted) {
          const actualHtml = await docsExport(context, 'format-many-verify', 'html')
          verifiedHtml = actualHtml
          verification = verifyHtml(actualHtml)
          if (verification.ok || failure || verification.failure?.code !== 'DOCS_FORMAT_VERIFY_FAILED'
            || context.driver.now() + retryDelay > verificationEnd) break
          await context.driver.sleep(retryDelay)
          retryDelay = Math.min(2_000, retryDelay * 2)
        }
      })
    }

    let finalFailure = failure
    if (verification && !verification.ok && (!finalFailure || verification.failure?.collateral)) {
      finalFailure = {
        ...verification.failure,
        ...finalFailure ? { priorFailure: finalFailure } : {},
      }
    }
    let verifiedCount = 0
    let alreadyAppliedCount = 0
    for (const [index, editResult] of results.entries()) {
      const successful = editResult.status === 'completed' || editResult.status === 'already_applied'
      const evidence = mutationPossible
        ? verification?.results[index]?.status
        : successful ? 'verified' : 'unverified'
      if (successful && evidence === 'verified') {
        verifiedCount += 1
        if (editResult.status === 'already_applied') alreadyAppliedCount += 1
        if (mutationPossible) {
          editResult.results = editResult.results.map(result => ({ ...result, verifiedBy: 'export' }))
        }
      } else if (successful && index < attemptedCount) {
        editResult.status = 'partial'
      }
    }
    const allVerified = attemptedCount === edits.length && (!mutationPossible || verification?.ok === true)
    const hasApplied = results.some(editResult => editResult.results.some(result => result.status === 'applied'))
    const status = !finalFailure && allVerified
      ? mutationPossible ? 'completed' : 'already_applied'
      : verifiedCount > 0 || hasApplied ? 'partial' : 'failed'
    const baselineEvidence = results.some(editResult => editResult.results.some(result => result.verifiedBy === 'baseline-export'))
    if (mutationPossible && verification?.ok === true && !finalFailure && typeof verifiedHtml === 'string') {
      seedDocsExportCache(context.initialUrl, 'html', verifiedHtml, 'verify', context.driver.now())
    }
    const details = {
      status,
      editCount: edits.length,
      attemptedCount,
      verifiedCount,
      remainingCount: edits.length - attemptedCount,
      appliedCount: verifiedCount,
      alreadyAppliedCount,
      fontAdded,
      verifiedBy: mutationPossible ? 'export' : baselineEvidence ? 'baseline-export' : 'toolbar',
      results,
      ...finalFailure ? { failure: finalFailure } : {},
    }
    if (options.skipFinish === true) return { docs: details, verifiedHtml }
    return await docsFinish(context, details)
  } catch (error) {
    if (error instanceof Error && !error.formatMany) {
      if (context.action === 'table') mutationPossible = context.tableMutationDispatches > 0
      error.formatMany = {
        action: 'format_many',
        editCount: edits.length,
        attemptedCount,
        mutationPossible,
        results: results.map(editResult => ({
          ...editResult,
          results: editResult.results.map(result => ({ ...result })),
        })),
      }
      error.message += `; format_many attempted ${attemptedCount}/${edits.length} edit(s); ${mutationPossible
        ? 'formatting may have changed an earlier prefix and final export verification is incomplete; use browser_docs_read before any retry'
        : context.action === 'table' ? 'no document mutation was sent' : 'no formatting mutation was confirmed before this failure'}`
    }
    // Travel with the same evidence the message states: a planner refusal or
    // any other failure before a dispatch reports `mutationPossible:false`, so
    // the final-check stop hook does not demand a read of an unchanged document.
    if (error instanceof Error) error.mutationPossible = mutationPossible
    throw error
  }
}

const DOCS_FORMAT_MANY_UNSETTLED_GRACE_MS = 250

async function docsFormatManyLocked(settings, args, tab, driver, deadline) {
  const remaining = deadline - driver.now()
  if (remaining <= 0) {
    throw docsFailure('deadline', 'DOCS_DEADLINE', `The Docs batch format operation exceeded ${DOCS_FORMAT_MANY_DEADLINE_MS / 1000}s before acquiring the tab lock; no export, Find, or mutation was attempted`)
  }
  const context = {
    settings,
    tab,
    driver,
    action: 'format_many',
    initialUrl: tab.url,
    removeIfMissing: false,
    deadline,
    deadlineMs: DOCS_FORMAT_MANY_DEADLINE_MS,
    attemptedCount: 0,
    mutationPossible: false,
  }
  const deadlineSignal = Symbol('format-many-deadline')
  const graceSignal = Symbol('format-many-unsettled')
  let deadlineTimer
  let graceTimer
  try {
    const settled = docsFormatManyFlow(context, args.edits).then(
      value => ({ status: 'fulfilled', value }),
      error => ({ status: 'rejected', error }),
    )
    const timeout = new Promise(resolve => {
      deadlineTimer = setTimeout(() => resolve(deadlineSignal), remaining)
    })
    let outcome = await Promise.race([settled, timeout])
    if (outcome === deadlineSignal) {
      const grace = new Promise(resolve => {
        graceTimer = setTimeout(() => resolve(graceSignal), DOCS_FORMAT_MANY_UNSETTLED_GRACE_MS)
      })
      outcome = await Promise.race([settled, grace])
      if (outcome === graceSignal) {
        const error = docsFailure(
          'deadline',
          'DOCS_UNSETTLED',
          `The Docs batch format operation exceeded ${DOCS_FORMAT_MANY_DEADLINE_MS / 1000}s and did not settle within ${DOCS_FORMAT_MANY_UNSETTLED_GRACE_MS}ms; an in-flight mutation may still be running; do not retry or issue further mutations; inspect the document with browser_docs_read after the tab is stable`,
        )
        error.unsettled = true
        error.doNotRetry = true
        error.retryable = false
        error.flowSettled = settled
        error.formatMany = {
          action: 'format_many',
          editCount: args.edits.length,
          attemptedCount: context.attemptedCount,
          mutationPossible: context.mutationPossible,
          unsettled: true,
          doNotRetry: true,
        }
        throw error
      }
    }
    if (outcome.status === 'rejected') throw outcome.error
    return outcome.value
  } finally {
    clearTimeout(deadlineTimer)
    clearTimeout(graceTimer)
  }
}

export async function docsFormatMany(settings, args, io = {}) {
  if (args?.action !== 'format_many') throw docsFailure('validate', 'BAD_DOCS_ACTION', 'docs action must be format_many')
  if (Object.keys(args).some(key => !['action', 'edits'].includes(key))) throw docsFailure('validate', 'BAD_DOCS_EDITS', 'unknown Docs batch format argument')
  const edits = validateDocsFormatEdits(args.edits)
  const normalizedArgs = { action: 'format_many', edits }
  const driver = docsDriver(io)
  const deadline = driver.now() + DOCS_FORMAT_MANY_DEADLINE_MS
  let tab
  try {
    const windowId = await driver.getWindowId()
    tab = await driver.getActiveTab(windowId)
  } catch (error) {
    throw docsDriverError('validate-tab', 'DOCS_TAB_CHECK_FAILED', error)
  }
  if (tab?.id === undefined || !docsUrl(tab.url)) {
    throw docsFailure('validate-tab', 'DOCS_URL_UNSUPPORTED', 'The active tab must be an https://docs.google.com/document URL')
  }
  const previous = docsTabLocks.get(tab.id) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(() => docsFormatManyLocked(settings, normalizedArgs, tab, driver, deadline))
  const gate = run.catch(async error => {
    if (error?.code === 'DOCS_UNSETTLED' && error.flowSettled) await error.flowSettled
  })
  docsTabLocks.set(tab.id, gate)
  let unsettled = false
  try {
    return await run
  } catch (error) {
    if (error?.code === 'DOCS_UNSETTLED') {
      unsettled = true
      gate.then(() => {
        if (docsTabLocks.get(tab.id) === gate) docsTabLocks.delete(tab.id)
      })
    }
    throw error
  } finally {
    if (!unsettled && docsTabLocks.get(tab.id) === gate) docsTabLocks.delete(tab.id)
  }
}

const DOCS_READ_DEADLINE_MS = 45_000
const DATA_IMAGE_MARKER = 'data:image/'
const BASE64_MARKER = ';base64,'

function isBase64OrSpaceCode(code) {
  return (code >= 65 && code <= 90) // A-Z
    || (code >= 97 && code <= 122) // a-z
    || (code >= 48 && code <= 57) // 0-9
    || code === 43 || code === 47 || code === 61 // + / =
    || code === 32 || code === 9 || code === 10 || code === 13 || code === 12 // whitespace
}

function isMimeSubtypeCode(code) {
  return (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || (code >= 48 && code <= 57)
    || code === 46 || code === 43 || code === 45 // . + -
}

/**
 * Linear-time, O(1)-stack replacement of inline `data:image/...;base64,...`
 * payloads in HTML exports (avoids V8 regex recursion overflow on multi-MB
 * embedded images).
 * @param {unknown} html
 * @returns {{html: string, omittedCount: number, omittedChars: number}}
 */
export function stripHtmlImageDataUris(html) {
  const src = String(html ?? '')
  let omittedCount = 0
  let omittedChars = 0
  let pos = 0
  let cursor = 0
  /** @type {string[]} */
  const chunks = []
  while (pos < src.length) {
    const idx = src.indexOf(DATA_IMAGE_MARKER, pos)
    if (idx === -1) break
    if (idx === 0) { pos = idx + DATA_IMAGE_MARKER.length; continue }
    const open = src[idx - 1]
    if (open !== '"' && open !== "'" && open !== '(') {
      pos = idx + DATA_IMAGE_MARKER.length
      continue
    }
    const expectedClose = open === '(' ? ')' : open
    let subEnd = idx + DATA_IMAGE_MARKER.length
    while (subEnd < src.length && isMimeSubtypeCode(src.charCodeAt(subEnd))) subEnd += 1
    if (subEnd === idx + DATA_IMAGE_MARKER.length || !src.startsWith(BASE64_MARKER, subEnd)) {
      pos = idx + DATA_IMAGE_MARKER.length
      continue
    }
    const payloadStart = subEnd + BASE64_MARKER.length
    const closeIdx = src.indexOf(expectedClose, payloadStart)
    if (closeIdx === -1) {
      pos = payloadStart
      continue
    }
    const payloadLen = closeIdx - payloadStart
    if (payloadLen < 64) {
      pos = closeIdx + 1
      continue
    }
    let validBase64 = true
    for (let i = payloadStart; i < closeIdx; i += 1) {
      if (!isBase64OrSpaceCode(src.charCodeAt(i))) {
        validBase64 = false
        break
      }
    }
    if (!validBase64) {
      pos = payloadStart
      continue
    }
    chunks.push(src.slice(cursor, payloadStart), `[omitted ${payloadLen} chars]`)
    omittedCount += 1
    omittedChars += payloadLen
    cursor = closeIdx
    pos = closeIdx + 1
  }
  if (omittedCount === 0) return { html: src, omittedCount: 0, omittedChars: 0 }
  chunks.push(src.slice(cursor))
  return { html: chunks.join(''), omittedCount, omittedChars }
}

async function docsReadFlow(context, args) {
  const format = args.format ?? 'outline'
  const maxChars = args.max_chars ?? 16_000
  const offset = args.offset ?? 0
  const exported = await docsExport(context, 'read-export', format === 'text' ? 'txt' : 'html', { allowCache: 'read', cacheSource: 'read' })
  const htmlSummary = format === 'html' ? stripHtmlImageDataUris(exported) : undefined
  const notes = []
  let blocks
  if (format === 'outline') {
    blocks = parseDocStructure(exported)
    // Docs flattens native checklists to bullets in HTML; only the Markdown
    // export states checked state, so read it (best effort) when lists exist.
    if (/<ul[\s>]/iu.test(exported)) {
      try {
        const markdown = await docsExport(context, 'read-export-md', 'md', { allowCache: 'read', cacheSource: 'read' })
        const applied = applyMarkdownChecklist(blocks, markdown)
        notes.push(applied.items === 0
          ? 'this document has lists and the Markdown export shows no checkbox items, so list items stay plain bullets'
          : `checklist state read from the Markdown export: ${applied.matched} of ${applied.items} checkbox item(s) matched this document's list items and are marked ☑/☐ below`)
      } catch (error) {
        notes.push(`lists are present but the Markdown export could not be read (${error?.code ?? 'DOCS_EXPORT_FAILED'}), so checklist state is unknown — do not treat bullets as checklists`)
      }
    }
    const images = parseDocImages(exported)
    if (images.length > 0) {
      notes.push(`images: ${images.slice(0, 10).map((image, index) => {
        const size = image.width !== undefined && image.height !== undefined ? `${image.width}×${image.height}px` : 'size not stated'
        const label = image.alt ? ` alt ${JSON.stringify(image.alt.slice(0, 60))}` : ''
        return `${index + 1}: ${size}${label}${image.inlineData ? ' (embedded data)' : ''}`
      }).join('; ')}${images.length > 10 ? `; … ${images.length - 10} more` : ''}`)
    }
    const geometry = parseDocPageGeometry(exported)
    if (geometry) {
      notes.push(`page geometry stated by the export: ${[
        geometry.pageSize ? `page size ${geometry.pageSize}` : undefined,
        geometry.maxWidth ? `body max-width ${geometry.maxWidth}` : undefined,
        geometry.padding ? `body padding ${geometry.padding}` : undefined,
      ].filter(Boolean).join(', ')}`)
    }
    const widths = parseDocTableWidths(exported)
    const stated = widths.map((table, index) => ({ index: index + 1, width: table.width })).filter(table => table.width !== undefined)
    if (stated.length > 0) {
      notes.push(`table widths stated by the export: ${stated.slice(0, 10).map(table => `table ${table.index} ${table.width}`).join('; ')}`)
    }
    const bookmarks = parseDocBookmarks(exported)
    if (bookmarks.length > 0) notes.push(`bookmark/heading anchors: ${bookmarks.slice(0, 10).join(', ')}${bookmarks.length > 10 ? `, … ${bookmarks.length - 10} more` : ''}`)
  }
  const full = format === 'outline'
    ? formatOutline(blocks)
    : format === 'html'
      ? htmlSummary.html
      : exported
  const end = Math.min(offset + maxChars, full.length)
  const truncated = end < full.length
  const page = offset >= full.length ? '' : full.slice(offset, end)
  const content = truncated ? `${page}\n… [truncated ${full.length - end} characters]` : page
  return {
    op: 'docs',
    tab: {
      id: context.tab.id,
      title: context.tab.title ?? '',
      url: context.tab.url ?? '',
    },
    docs: {
      action: 'read',
      status: 'completed',
      format,
      chars: full.length,
      returned: content.length,
      offset,
      nextOffset: truncated ? end : null,
      truncated,
      ...(htmlSummary && htmlSummary.omittedCount > 0 ? {
        omittedImageDataCount: htmlSummary.omittedCount,
        omittedImageDataChars: htmlSummary.omittedChars,
      } : {}),
      content,
      ...(notes.length > 0 ? { notes } : {}),
      verifiedBy: 'export',
    },
  }
}

async function docsReadLocked(settings, args, tab, driver) {
  const context = {
    settings,
    tab,
    driver,
    action: 'read',
    initialUrl: tab.url,
    deadline: driver.now() + DOCS_READ_DEADLINE_MS,
    deadlineMs: DOCS_READ_DEADLINE_MS,
  }
  let timer
  try {
    return await Promise.race([
      docsReadFlow(context, args),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(docsFailure('deadline', 'DOCS_DEADLINE', `The Docs read operation exceeded ${DOCS_READ_DEADLINE_MS / 1000}s`)), DOCS_READ_DEADLINE_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export async function docsRead(settings, args, io = {}) {
  if (args?.action !== 'read') throw docsFailure('validate', 'BAD_DOCS_ACTION', 'docs action must be read')
  const unknownRead = unknownArgumentMessage('docs read', args, ['action', 'format', 'max_chars', 'offset'])
  if (unknownRead) throw docsFailure('validate', 'BAD_DOCS_READ_ARGUMENT', unknownRead)
  if (!['outline', 'text', 'html'].includes(args.format ?? 'outline')) throw docsFailure('validate', 'BAD_DOCS_READ_FORMAT', 'format must be outline, text, or html')
  if (args.max_chars !== undefined && (!Number.isInteger(args.max_chars) || args.max_chars < 100 || args.max_chars > 100_000)) {
    throw docsFailure('validate', 'BAD_DOCS_READ_CHARS', 'max_chars must be an integer from 100 to 100000')
  }
  if (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 0)) {
    throw docsFailure('validate', 'BAD_DOCS_READ_OFFSET', 'offset must be a non-negative safe integer')
  }
  const driver = docsDriver(io)
  let tab
  try {
    const windowId = await driver.getWindowId()
    tab = await driver.getActiveTab(windowId)
  } catch (error) {
    throw docsDriverError('validate-tab', 'DOCS_TAB_CHECK_FAILED', error)
  }
  if (tab?.id === undefined || !docsUrl(tab.url)) {
    throw docsFailure('validate-tab', 'DOCS_URL_UNSUPPORTED', 'The active tab must be an https://docs.google.com/document URL')
  }
  const previous = docsTabLocks.get(tab.id) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(() => docsReadLocked(settings, args, tab, driver))
  const gate = run.catch(() => {})
  docsTabLocks.set(tab.id, gate)
  try {
    return await run
  } finally {
    if (docsTabLocks.get(tab.id) === gate) docsTabLocks.delete(tab.id)
  }
}

const DOCS_WRITE_DEADLINE_MS = 300_000
const DOCS_WRITE_MAX_BLOCKS = 50
const DOCS_WRITE_MAX_CHARS = 20_000
const DOCS_WRITE_FORMAT_FIELDS = ['paragraph_style', 'font_size', 'font', 'bold', 'italic', 'underline', 'color', 'highlight']
const DOCS_WRITE_INLINE_FIELDS = ['font_size', 'font', 'bold', 'italic', 'underline', 'color', 'highlight']

function docsWriteValidateColor(value, allowNone, path) {
  if (!(allowNone && value === 'none') && (typeof value !== 'string' || !/^#[0-9a-f]{6}$/iu.test(value))) {
    throw docsFailure('validate', 'BAD_DOCS_COLOR', `${path} must be ${allowNone ? '"none" or ' : ''}a six-digit hex color`)
  }
}

function docsWriteValidateBlocks(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0 || blocks.length > DOCS_WRITE_MAX_BLOCKS) {
    throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `blocks must be an array of 1 to ${DOCS_WRITE_MAX_BLOCKS} blocks`)
  }
  const validateFormat = (entry, path, allowParagraph = true) => {
    if (entry.font !== undefined && (typeof entry.font !== 'string' || entry.font.trim().length === 0 || entry.font.length > 100)) {
      throw docsFailure('validate', 'BAD_DOCS_FONT', `${path}.font must be a non-empty string of at most 100 characters`)
    }
    if (entry.font_size !== undefined && (!Number.isInteger(entry.font_size) || entry.font_size < 1 || entry.font_size > 400)) {
      throw docsFailure('validate', 'BAD_DOCS_FONT_SIZE', `${path}.font_size must be an integer from 1 to 400`)
    }
    for (const attribute of ['bold', 'italic', 'underline']) {
      if (entry[attribute] !== undefined && typeof entry[attribute] !== 'boolean') throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `${path}.${attribute} must be a boolean`)
    }
    if (allowParagraph && entry.paragraph_style !== undefined && !DOCS_PARAGRAPH_STYLES.includes(entry.paragraph_style)) {
      throw docsFailure('validate', 'BAD_DOCS_PARAGRAPH_STYLE', `${path}.paragraph_style is unsupported`)
    }
    if (entry.color !== undefined) docsWriteValidateColor(entry.color, false, `${path}.color`)
    if (entry.highlight !== undefined) docsWriteValidateColor(entry.highlight, true, `${path}.highlight`)
  }
  const normalize = entry => ({
    ...entry,
    ...entry.font ? { font: entry.font.trim() } : {},
    ...entry.color ? { color: entry.color.toLowerCase() } : {},
    ...entry.highlight && entry.highlight !== 'none' ? { highlight: entry.highlight.toLowerCase() } : {},
  })
  const normalized = []
  let totalChars = 0
  for (const [index, block] of blocks.entries()) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `blocks[${index}] must be an object`)
    const allowed = new Set(['text', 'runs', 'items', 'list', 'blank', 'page_break', 'horizontal_line', ...DOCS_WRITE_FORMAT_FIELDS])
    const unknownBlock = unknownArgumentMessage(`blocks[${index}]`, block, allowed)
    if (unknownBlock) throw docsFailure('validate', 'BAD_DOCS_BLOCKS', unknownBlock)
    if (block.blank !== undefined && block.blank !== true) throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `blocks[${index}].blank must be true when present`)
    if (block.page_break !== undefined && block.page_break !== true) throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `blocks[${index}].page_break must be true when present`)
    if (block.horizontal_line !== undefined && block.horizontal_line !== true) throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `blocks[${index}].horizontal_line must be true when present`)
    const kinds = [block.text !== undefined, block.runs !== undefined, block.items !== undefined, block.blank === true, block.page_break === true, block.horizontal_line === true].filter(Boolean).length
    if (kinds !== 1) throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `blocks[${index}] must contain exactly one of text, runs, items, blank:true, page_break:true, or horizontal_line:true; put paragraph defaults and runs in the same block, not a formatting-only block`)
    if (block.blank === true || block.page_break === true || block.horizontal_line === true) {
      const kind = block.blank === true ? 'blank' : block.page_break === true ? 'page_break' : 'horizontal_line'
      if (Object.keys(block).some(key => key !== kind)) throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `blocks[${index}] ${kind} cannot have text, list, or formatting attributes`)
      normalized.push(block)
      continue
    }
    validateFormat(block, `blocks[${index}]`)
    if (block.text !== undefined) {
      if (typeof block.text !== 'string' || block.text.trim().length === 0 || /[\r\n]/u.test(block.text)) {
        throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `blocks[${index}].text must be one non-empty single-line paragraph`)
      }
      if (block.list !== undefined) throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `blocks[${index}] paragraph text cannot have a list type`)
      totalChars += block.text.length
    } else if (block.runs !== undefined) {
      if (block.list !== undefined) throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `blocks[${index}] inline runs cannot have a list type`)
      if (!Array.isArray(block.runs) || block.runs.length === 0 || block.runs.length > 100) {
        throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `blocks[${index}].runs must contain 1 to 100 runs`)
      }
      for (const [runIndex, run] of block.runs.entries()) {
        const path = `blocks[${index}].runs[${runIndex}]`
        if (!run || typeof run !== 'object' || Array.isArray(run)) throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `${path} must be an object`)
        const runAllowed = new Set(['text', ...DOCS_WRITE_INLINE_FIELDS])
        const unknownRun = unknownArgumentMessage(path, run, runAllowed)
        if (unknownRun) throw docsFailure('validate', 'BAD_DOCS_BLOCKS', unknownRun)
        if (typeof run.text !== 'string' || run.text.length === 0 || /[\r\n]/u.test(run.text)) {
          throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `${path}.text must be one non-empty single-line string`)
        }
        validateFormat(run, path, false)
        totalChars += run.text.length
      }
      if (block.runs.map(run => run.text).join('').trim().length === 0) {
        throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `blocks[${index}].runs must contain non-whitespace text; use {"blank":true} for an empty paragraph`)
      }
    } else {
      if (!['numbered', 'bulleted', 'checklist'].includes(block.list)) throw docsFailure('validate', 'BAD_DOCS_LIST', `blocks[${index}].list must be numbered, bulleted, or checklist`)
      if (block.paragraph_style !== undefined) throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `blocks[${index}] list groups cannot set paragraph_style`)
      if (!Array.isArray(block.items) || block.items.length === 0 || block.items.length > 100) {
        throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `blocks[${index}].items must contain 1 to 100 items`)
      }
      for (const [itemIndex, item] of block.items.entries()) {
        const path = `blocks[${index}].items[${itemIndex}]`
        const structured = block.list === 'checklist' && item && typeof item === 'object' && !Array.isArray(item)
        if (structured && (Object.keys(item).some(key => !['text', 'checked'].includes(key)) || (item.checked !== undefined && typeof item.checked !== 'boolean'))) {
          throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `${path} accepts only text and an optional boolean checked state`)
        }
        const text = structured ? item.text : item
        if (typeof text !== 'string' || text.trim().length === 0 || text.length > 1000 || /[\r\n]/u.test(text)) {
          throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `${path} must be one non-empty single-line string of at most 1000 characters${block.list === 'checklist' ? ' or a {text,checked} object' : ''}`)
        }
        totalChars += text.length
      }
      totalChars += block.items.length - 1
    }
    normalized.push({
      ...normalize(block),
      ...block.list === 'checklist' ? {
        items: block.items.map(item => typeof item === 'string' ? { text: item, checked: false } : { text: item.text, checked: item.checked ?? false }),
      } : {},
      ...block.runs ? { runs: block.runs.map(normalize) } : {},
    })
  }
  if (totalChars > DOCS_WRITE_MAX_CHARS) throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `blocks contain more than ${DOCS_WRITE_MAX_CHARS} characters`)
  return normalized
}

/**
 * Type a hex colour into the focused, selected Hex box of the custom-colour
 * dialog and wait until the picker has taken it. The picker parses the box on
 * key events, not on inserted text: without a real key it keeps its previous
 * colour (red by default) while the box shows the typed value, and OK would
 * commit that old colour. A caret key makes it parse; the R/G/B fields prove it.
 */
async function docsEnterCustomColor(context, prefix, value) {
  const wanted = value.toLowerCase()
  await docsInsertText(context, `${prefix}-input`, value)
  await docsWait(context, `${prefix}-input`, 'colorDialog', {}, state => state.focused && String(state.value ?? '').toLowerCase() === wanted)
  await docsKey(context, `${prefix}-parse`, { ...KEY_SPECS.End })
  return docsWait(context, `${prefix}-parse`, 'colorDialog', {}, state =>
    state.focused && String(state.value ?? '').toLowerCase() === wanted && (state.parsed === undefined || state.parsed === wanted))
}

async function docsApplyWriteColor(context, attribute, value, options = {}) {
  const prefix = options.prefix ?? 'write'
  const cache = options.cache !== false
  const control = await docsProbe(context, `${prefix}-${attribute}-open`, 'colorControl', { attribute })
  await docsClick(context, `${prefix}-${attribute}-open`, control.point)
  if (attribute === 'highlight' && value === 'none') {
    const menu = await docsWait(context, `${prefix}-highlight-none`, 'colorMenu', { attribute }, state => state.nonePoint)
    await docsClick(context, `${prefix}-highlight-none`, menu.nonePoint, true)
    await docsWait(context, `${prefix}-highlight-none-close`, 'colorMenu', { attribute }, state => !state.open)
    if (cache) context.writeColors[attribute] = value
    return 'color-menu'
  }
  const menu = await docsWait(context, `${prefix}-${attribute}-menu`, 'colorMenu', { attribute, value }, state => state.presetPoint || state.customPoint)
  let customPoint = menu.customPoint
  if (menu.presetPoint) {
    const stable = await docsWaitPaletteStable(context, `${prefix}-${attribute}-preset`, attribute, value)
    if (stable.presetPoint) {
      await docsClick(context, `${prefix}-${attribute}-preset`, stable.presetPoint, true)
      await docsWait(context, `${prefix}-${attribute}-preset-close`, 'colorMenu', { attribute }, state => !state.open)
      if (cache) context.writeColors[attribute] = value
      return 'color-menu'
    }
    customPoint = stable.customPoint
  }
  if (!customPoint) {
    throw docsFailure(`${prefix}-${attribute}-custom`, 'DOCS_TABLE_COLOR_UNAVAILABLE', `The open color palette has no exact ${value} preset or custom-color control`)
  }
  await docsClick(context, `${prefix}-${attribute}-custom`, customPoint)
  const dialog = await docsWait(context, `${prefix}-${attribute}-dialog`, 'colorDialog', {}, state => state.open && state.enabled && state.point && state.okPoint)
  await docsClick(context, `${prefix}-${attribute}-focus`, dialog.point)
  await docsWait(context, `${prefix}-${attribute}-focus`, 'colorDialog', {}, state => state.focused)
  await docsKey(context, `${prefix}-${attribute}-select`, { key: 'a', code: 'KeyA', keyCode: 65 }, MODIFIER_BITS.ctrl)
  const committed = await docsEnterCustomColor(context, `${prefix}-${attribute}`, value)
  await docsClick(context, `${prefix}-${attribute}-commit`, committed.okPoint, true)
  await docsWait(context, `${prefix}-${attribute}-close`, 'colorDialog', {}, state => !state.open)
  if (cache) context.writeColors[attribute] = value
  return 'color-dialog'
}

async function docsWriteApplyColors(context, wanted) {
  context.writeColors ??= {}
  for (const attribute of ['color', 'highlight']) {
    const value = wanted[attribute]
    if (context.writeColors[attribute] !== value) await docsApplyWriteColor(context, attribute, value)
  }
}

// Attributes a block leaves unset take its paragraph style's look: Normal text
// from the toolbar at the append position, other named styles from the
// export's rules (parseNamedStyleDefaults). Filling them from Normal text
// instead made every Title, Subtitle, and heading render as 11pt body text —
// non-bold, non-italic — while verification, expecting the same values,
// reported the write as completed.
function docsWriteBlockFormat(block, normal, styles = new Map()) {
  const paragraphStyle = block.list ? 'Normal text' : block.paragraph_style ?? 'Normal text'
  const named = paragraphStyle === 'Normal text' ? undefined : styles.get(paragraphStyle)
  return {
    paragraph_style: paragraphStyle,
    font_size: block.font_size ?? named?.fontSize ?? normal.fontSize,
    font: block.font ?? named?.font ?? normal.font,
    bold: block.bold ?? named?.bold ?? false,
    italic: block.italic ?? named?.italic ?? false,
    underline: block.underline ?? false,
    color: block.color ?? named?.color ?? '#000000',
    highlight: block.highlight ?? 'none',
  }
}

function docsWriteRunFormat(run, base) {
  const overrides = Object.fromEntries(DOCS_WRITE_INLINE_FIELDS.filter(field => run[field] !== undefined).map(field => [field, run[field]]))
  return { ...base, ...overrides, paragraph_style: base.paragraph_style }
}

function docsWriteExpectedRuns(text, format) {
  if (!text) return []
  return [{
    text,
    bold: format.bold,
    italic: format.italic,
    underline: format.underline,
    strike: false,
    ...(format.font ? { font: format.font } : {}),
    ...(format.font_size !== undefined ? { fontSize: format.font_size } : {}),
    color: format.color,
    highlight: format.highlight,
  }]
}

function docsWriteExpectedBlocks(blocks, normal, styles = new Map()) {
  const expected = []
  for (const [owner, block] of blocks.entries()) {
    const format = docsWriteBlockFormat(block, normal, styles)
    if (block.page_break === true) {
      const onEmptyParagraph = owner === 0
        || blocks[owner - 1]?.blank === true
        || blocks[owner - 1]?.page_break === true
        || blocks[owner - 1]?.horizontal_line === true
        || Boolean(blocks[owner - 1]?.list)
      expected.push({
        kind: 'pagebreak',
        owner,
        ...(onEmptyParagraph && owner < blocks.length - 1 ? { allowTrailingEmptyPara: true } : {}),
      })
      // A blank is never typed: it is the empty paragraph the caret already
      // sits on, and Ctrl+Enter for a directly following page break runs on
      // that paragraph. Live Google Docs (2026-12-01) puts the break before it
      // and continues in a new paragraph, so the blank is expected after the
      // break; an entry before it demanded a second blank.
      if (blocks[owner - 1]?.blank === true) expected.push({ kind: 'para', style: 'P', text: '', runs: [], owner: owner - 1 })
    } else if (block.horizontal_line === true) {
      // Live Google Docs emits one empty Normal <p></p> right after <hr> in
      // Drive HTML exports even when inserted after a non-empty paragraph.
      expected.push({
        kind: 'hr',
        owner,
        ...(owner < blocks.length - 1 ? { allowTrailingEmptyPara: true } : {}),
      })
    } else if (block.blank === true) {
      // A blank directly before a page break is expected after that break
      // (see the page_break branch above).
      if (blocks[owner + 1]?.page_break !== true) expected.push({ kind: 'para', style: 'P', text: '', runs: [], owner })
    } else if (block.list) {
      for (const [index, item] of block.items.entries()) {
        const text = block.list === 'checklist' ? item.text : item
        expected.push({
          kind: 'para',
          style: 'LI',
          text,
          listLevel: 0,
          ordered: block.list === 'numbered',
          ...block.list === 'numbered' ? { number: index + 1 } : {},
          ...block.list === 'checklist' ? { checklist: true, checked: item.checked === true } : {},
          runs: docsWriteExpectedRuns(text, format),
          owner,
        })
      }
    } else {
      const style = format.paragraph_style === 'Normal text' ? 'P'
        : format.paragraph_style === 'Title' ? 'TITLE'
          : format.paragraph_style === 'Subtitle' ? 'SUBTITLE' : `H${format.paragraph_style.slice(-1)}`
      const runs = block.runs
        ? block.runs.map(run => docsWriteExpectedRuns(run.text, docsWriteRunFormat(run, format))[0])
        : docsWriteExpectedRuns(block.text, format)
      const text = block.runs ? block.runs.map(run => run.text).join('') : block.text
      expected.push({ kind: 'para', style, text, runs, owner })
    }
  }
  if (blocks.at(-1)?.list || blocks.at(-1)?.page_break || blocks.at(-1)?.horizontal_line) expected.push({ kind: 'para', style: 'P', text: '', runs: [], owner: blocks.length - 1 })
  return expected
}

const DOCS_WRITE_RUN_MARK_FIELDS = ['bold', 'italic', 'underline', 'strike', 'font', 'fontSize', 'color', 'highlight']
/** Marks Google Docs applies by itself when it linkifies a bare URL. */
const DOCS_WRITE_LINK_STYLE_FIELDS = new Set(['underline', 'color'])
const DOCS_WRITE_URL_LIKE = /^(?:https?:\/\/|www\.)?[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+(?::\d+)?(?:[/?#]\S*)?$/iu

/**
 * Whether `runs` is `wanted` with Google Docs' automatic linkification applied:
 * the same full text, with URL-like runs carrying an `href` and Docs' default
 * link styling (underline + color). Every other mark must still match per
 * character, so a real formatting error is never tolerated.
 * @param {Array<Record<string, any>>} runs
 * @param {Array<Record<string, any>>} wanted
 * @returns {boolean}
 */
function docsWriteAutoLinkSplit(runs, wanted) {
  const flatten = list => {
    const chars = []
    for (const run of list) for (const char of run.text) chars.push({ char, run })
    return chars
  }
  const actualChars = flatten(runs)
  const wantedChars = flatten(wanted)
  if (actualChars.length !== wantedChars.length) return false
  const isAutoLink = run => typeof run.href === 'string' && run.href.length > 0
    && DOCS_WRITE_URL_LIKE.test(run.text.trim())
  for (const [index, entry] of actualChars.entries()) {
    const expected = wantedChars[index]
    if (entry.char !== expected.char) return false
    // Docs overrode these two marks on the link itself, so they are dropped on
    // both sides for exactly those characters.
    const link = isAutoLink(entry.run)
    for (const field of DOCS_WRITE_RUN_MARK_FIELDS) {
      if (link && DOCS_WRITE_LINK_STYLE_FIELDS.has(field)) continue
      if (entry.run[field] !== expected.run[field]) return false
    }
  }
  return true
}

function docsWriteComparableRuns(runs) {
  const merged = []
  for (const run of runs) {
    const current = { ...run, highlight: run.highlight ?? 'none' }
    const previous = merged.at(-1)
    if (previous && DOCS_WRITE_RUN_MARK_FIELDS.every(field => previous[field] === current[field])) previous.text += current.text
    else merged.push(current)
  }
  return merged
}

/**
 * The first way an appended block differs from the requested one, or
 * undefined when it matches. Failures name the run and attribute so a retry
 * can target only what is wrong.
 */
export function docsWriteBlockDifference(actual, expected, flattenedChecklist = false, inherited = undefined) {
  if (actual === undefined) return 'the block is missing'
  const flattened = flattenedChecklist && expected.checklist === true && actual?.checklist === undefined
  for (const field of ['kind', 'style', 'text', 'listLevel', 'ordered', 'number', ...flattened ? [] : ['checklist', 'checked']]) {
    if (actual?.[field] !== expected[field]) return `${field}: expected ${JSON.stringify(expected[field])}, found ${JSON.stringify(actual?.[field])}`
  }
  if (flattened && actual?.checked !== undefined) return `checked: expected no checked state on a flattened checklist, found ${JSON.stringify(actual.checked)}`
  if (expected.kind !== 'para') return undefined
  const expectedRuns = flattened
    ? expected.runs.map(run => ({ ...run, strike: expected.checked === true }))
    : expected.runs
  const wanted = docsWriteComparableRuns(expectedRuns ?? [])
  // A span that keeps its named style's font, size, or color carries none of
  // them in the export; it inherits them from the element rule (p{}, li{}, h1{}).
  const runs = docsWriteComparableRuns((actual?.runs ?? []).map(run => {
    if (inherited === undefined) return run
    const filled = { ...run }
    for (const field of ['font', 'fontSize', 'color']) {
      if (filled[field] === undefined && inherited[field] !== undefined) filled[field] = inherited[field]
    }
    return filled
  }))
  const texts = list => list.map(run => JSON.stringify(run.text)).join(' + ').slice(0, 300)
  if (runs.length !== wanted.length) {
    // Docs linkifies a bare URL inside plain text, splitting one expected run
    // into the surrounding text plus a link run. Accept exactly that split
    // (2026-12-02: a 14-block write was reported 9/14 verified because
    // "montreal.ca/en/places/mount-royal-park" became its own link run).
    if (docsWriteAutoLinkSplit(runs, wanted)) return undefined
    return `formatted runs: expected ${wanted.length}${wanted.length ? ` (${texts(wanted)})` : ''}, found ${runs.length}${runs.length ? ` (${texts(runs)})` : ''}`
  }
  for (const [index, format] of wanted.entries()) {
    if (runs[index].text !== format.text) return `run ${index + 1} text: expected ${JSON.stringify(format.text)}, found ${JSON.stringify(runs[index].text)}`
    const field = DOCS_WRITE_RUN_MARK_FIELDS.find(mark => runs[index][mark] !== format[mark])
    if (field) return `run ${index + 1} ${JSON.stringify(format.text)} ${field}: expected ${JSON.stringify(format[field])}, found ${JSON.stringify(runs[index][field])}`
  }
  return undefined
}

const DOCS_BLOCK_ELEMENTS = { P: 'p', TITLE: 'p', SUBTITLE: 'p', LI: 'li', H1: 'h1', H2: 'h2', H3: 'h3', H4: 'h4', H5: 'h5', H6: 'h6' }

function docsComparablePrefixRuns(runs, inherited) {
  const normalized = []
  for (const run of runs ?? []) {
    if (!run || !run.text) continue
    const next = {
      text: run.text,
      bold: run.bold === true,
      italic: run.italic === true,
      underline: run.underline === true,
      strike: run.strike === true,
      ...(run.superscript === true ? { superscript: true } : {}),
      ...(run.subscript === true ? { subscript: true } : {}),
      ...(run.font !== undefined ? { font: run.font } : inherited?.font !== undefined ? { font: inherited.font } : {}),
      ...(run.fontSize !== undefined ? { fontSize: run.fontSize } : inherited?.fontSize !== undefined ? { fontSize: inherited.fontSize } : {}),
      ...(run.color !== undefined ? { color: run.color } : inherited?.color !== undefined ? { color: inherited.color } : {}),
      ...(run.highlight !== undefined ? { highlight: run.highlight } : {}),
      ...(run.href !== undefined ? { href: run.href } : {}),
    }
    const prev = normalized.at(-1)
    if (prev
      && prev.bold === next.bold && prev.italic === next.italic
      && prev.underline === next.underline && prev.strike === next.strike
      && prev.superscript === next.superscript && prev.subscript === next.subscript
      && prev.font === next.font && prev.fontSize === next.fontSize
      && prev.color === next.color && prev.highlight === next.highlight
      && prev.href === next.href) {
      prev.text += next.text
    } else {
      normalized.push(next)
    }
  }
  return normalized
}

function docsComparablePrefixBlock(block, inheritedMarks) {
  if (!block || typeof block !== 'object') return block
  if (block.kind === 'para') {
    const inherited = inheritedMarks?.get?.(DOCS_BLOCK_ELEMENTS[block.style])
    return {
      kind: 'para',
      style: block.style,
      text: block.text,
      runs: docsComparablePrefixRuns(block.runs, inherited),
      ...(block.listLevel !== undefined ? { listLevel: block.listLevel } : {}),
      ...(block.ordered !== undefined ? { ordered: block.ordered } : {}),
      ...(block.number !== undefined ? { number: block.number } : {}),
      ...(block.checklist !== undefined ? { checklist: block.checklist } : {}),
      ...(block.checked !== undefined ? { checked: block.checked } : {}),
      ...(block.align !== undefined ? { align: block.align } : {}),
    }
  }
  if (block.kind === 'table') {
    return {
      kind: 'table',
      rows: (block.rows ?? []).map(row => row.map(cell => ({
        text: cell.text,
        rowspan: cell.rowspan,
        colspan: cell.colspan,
        ...(cell.background !== undefined ? { background: cell.background } : {}),
        paragraphs: (cell.paragraphs ?? []).map(para => docsComparablePrefixBlock(para, inheritedMarks)),
      }))),
    }
  }
  return { kind: block.kind }
}

/**
 * Compare a preserved document prefix across two Docs HTML exports using
 * rendered runs normalized against each export's element rules (`p{}`, `li{}`,
 * `h1{}`…`h6{}`). Ignores pure CSS-class compaction (explicit span vs inherited
 * element rule or `marked`-only syntax drift) while still failing closed on
 * any text, structure, list, table, or rendered formatting collateral change.
 */
export function docsPrefixDifference(prefix, actual, baselineInherited, actualInherited) {
  if (!Array.isArray(actual) || actual.length < prefix.length) {
    return `prefix truncated (expected ${prefix.length} block(s), found ${actual?.length ?? 0})`
  }
  for (let index = 0; index < prefix.length; index += 1) {
    const expectedBlock = docsComparablePrefixBlock(prefix[index], baselineInherited)
    const actualBlock = docsComparablePrefixBlock(actual[index], actualInherited)
    if (JSON.stringify(expectedBlock) !== JSON.stringify(actualBlock)) {
      const label = prefix[index]?.kind === 'para'
        ? `${prefix[index].style} ${JSON.stringify(String(prefix[index].text ?? '').slice(0, 40))}`
        : String(prefix[index]?.kind ?? 'block')
      const field = expectedBlock?.kind !== actualBlock?.kind ? 'kind'
        : expectedBlock?.style !== actualBlock?.style ? 'style'
          : expectedBlock?.text !== actualBlock?.text ? 'text'
            : JSON.stringify(expectedBlock?.runs) !== JSON.stringify(actualBlock?.runs) ? 'formatting'
              : 'structure'
      return `block ${index + 1} (${label}) ${field} changed`
    }
  }
  return undefined
}

function normalizeDocsSmartTypography(text) {
  return String(text ?? '')
    .replace(/[\u201C\u201D]/gu, '"')
    .replace(/[\u2018\u2019]/gu, "'")
    .replace(/\u2014/gu, '--')
    .replace(/\u2013/gu, '-')
    .replace(/\u2026/gu, '...')
}

function docsWriteVerify(prefix, expected, actual, blockCount, flattenedChecklistOwners = new Set(), inheritedMarks = new Map(), baselineInherited = new Map(), suffix = []) {
  const prefixDiff = docsPrefixDifference(prefix, actual, baselineInherited, inheritedMarks)
  if (prefixDiff !== undefined) {
    return { ok: false, code: 'DOCS_WRITE_COLLATERAL', index: -1, verifiedCount: 0, message: `Content before the append position changed unexpectedly (${prefixDiff})` }
  }
  if (suffix.length > 0) {
    if (actual.length < prefix.length + suffix.length) {
      return { ok: false, code: 'DOCS_WRITE_COLLATERAL', index: blockCount, verifiedCount: 0, message: `Content after the insertion position was truncated (expected ${suffix.length} trailing block(s))` }
    }
    const suffixDiff = docsPrefixDifference(suffix, actual.slice(actual.length - suffix.length), baselineInherited, inheritedMarks)
    if (suffixDiff !== undefined) {
      return { ok: false, code: 'DOCS_WRITE_COLLATERAL', index: blockCount, verifiedCount: 0, message: `Content after the insertion position changed unexpectedly (${suffixDiff})` }
    }
  }
  const appended = suffix.length > 0 ? actual.slice(prefix.length, actual.length - suffix.length) : actual.slice(prefix.length)
  for (const [index, block] of appended.entries()) {
    if (block.kind === 'para' && block.style === 'LI' && !block.text.trim()) {
      const owner = expected[index]?.owner ?? blockCount
      return { ok: false, code: 'DOCS_WRITE_EMPTY_LIST_ITEM', index: owner, verifiedCount: owner, message: `An empty list item remains at appended block ${index}` }
    }
  }
  let aIdx = 0
  for (let eIdx = 0; eIdx < expected.length; eIdx += 1) {
    const block = expected[eIdx]
    // After a list block the writer exits the list onto a new empty Normal
    // paragraph, and live Google Docs then inserts a horizontal line after
    // that paragraph instead of into it, so the rule arrives as
    // [empty P, <hr>, empty P]. Consume at most one such leading empty P, and
    // only when the appended blocks outnumber the expected ones.
    if (block.kind === 'hr' && block.allowTrailingEmptyPara === true
      && expected[eIdx - 1]?.style === 'LI'
      && appended.length - aIdx > expected.length - eIdx
      && appended[aIdx]?.kind === 'para' && appended[aIdx].style === 'P'
      && appended[aIdx].text === '' && (appended[aIdx].runs?.length ?? 0) === 0) {
      aIdx += 1
    }
    const actualBlock = appended[aIdx]
    const difference = docsWriteBlockDifference(
      actualBlock,
      block,
      flattenedChecklistOwners.has(block.owner),
      inheritedMarks.get(DOCS_BLOCK_ELEMENTS[actualBlock?.style]),
    )
    if (difference !== undefined) {
      const permanentSmartTypography = appended.length >= expected.length
        && block.kind === 'para'
        && actualBlock?.kind === 'para'
        && actualBlock.style === block.style
        && actualBlock.text !== block.text
        && normalizeDocsSmartTypography(actualBlock.text) === normalizeDocsSmartTypography(block.text)
      return {
        ok: false,
        code: 'DOCS_WRITE_VERIFY_FAILED',
        index: block.owner,
        verifiedCount: block.owner,
        message: `Appended content diverged at user block ${block.owner}: ${difference}`,
        expected: { style: block.style, text: block.text },
        actual: actualBlock ? { style: actualBlock.style, text: actualBlock.text } : undefined,
        ...(permanentSmartTypography ? { retryable: false } : {}),
      }
    }
    aIdx += 1
    // When Ctrl+Enter runs on an empty paragraph, Google Docs may emit one
    // extra empty Normal <p></p> right after the <hr> page break. Consume at
    // most one such empty P only when more appended blocks remain than expected.
    if ((block.kind === 'pagebreak' || block.kind === 'hr') && block.allowTrailingEmptyPara === true) {
      const nextActual = appended[aIdx]
      const remainingActual = appended.length - aIdx
      const remainingExpected = expected.length - (eIdx + 1)
      if (remainingActual > remainingExpected
        && nextActual?.kind === 'para'
        && nextActual.style === 'P'
        && nextActual.text === ''
        && (nextActual.runs?.length ?? 0) === 0) {
        aIdx += 1
      }
    }
  }
  if (aIdx !== appended.length) {
    return { ok: false, code: 'DOCS_WRITE_COLLATERAL', index: blockCount, verifiedCount: blockCount, message: 'Unexpected extra content followed the appended blocks' }
  }
  return { ok: true, verifiedCount: blockCount }
}

async function docsFrameProbe(context, frameId, stage, command, args = {}) {
  await docsCurrent(context, stage)
  try {
    const result = await docsDispatchProbe(context, stage, command, () => runInFrame(context.tab.id, frameId, docsPageProbe, [command, args]))
    await docsCurrent(context, stage)
    if (!result?.ok) throw docsFailure(stage, result?.code ?? 'DOCS_PROBE_FAILED', result?.message ?? 'The Docs frame probe returned no result')
    return result
  } catch (error) {
    await docsCurrent(context, stage)
    throw error
  }
}

async function docsFocusFrame(context, stage, frameId) {
  const probe = docsProbeCandidate(context, stage, frameId)
  try {
    const current = await probe('documentContent')
    if (!current.present) return false
    if (!current.focused) {
      const focused = await probe('focusDocument')
      if (!focused.focused) return false
    }
    const verified = await probe('documentContent')
    if (!verified.focused) return false
    context.docContentFrameId = frameId
    return true
  } catch {
    return false
  }
}

async function docsFocusDocument(context, stage = 'write-focus-document') {
  const cachedFrameId = Number.isInteger(context.docContentFrameId) ? context.docContentFrameId : null
  if (cachedFrameId !== null) {
    if (await docsFocusFrame(context, stage, cachedFrameId)) return
    context.docContentFrameId = undefined
  }
  const frames = await listFrames(context.tab.id).catch(() => [{ frameId: 0 }])
  for (const frame of frames) {
    if (frame.frameId === cachedFrameId) continue
    if (await docsFocusFrame(context, stage, frame.frameId)) return
  }
  throw docsFailure(stage, 'DOCS_FOCUS_FAILED', `Document content editor was not found or could not be focused in ${frames.length} frame(s)`)
}

function docsWritePositionMatches(baseline, positioned, reused, prefixLength = baseline.length, suffixLength = 0) {
  if (suffixLength > 0) {
    if (positioned.length !== baseline.length + 1) return false
    const inserted = positioned[prefixLength]
    if (inserted?.kind !== 'para' || inserted.style === 'LI' || inserted.text.trim()) return false
    const prefixOk = baseline.slice(0, prefixLength).every((block, index) => JSON.stringify(block) === JSON.stringify(positioned[index]))
    const suffixOk = baseline.slice(prefixLength).every((block, index) => JSON.stringify(block) === JSON.stringify(positioned[prefixLength + 1 + index]))
    return prefixOk && suffixOk
  }
  if (reused) {
    if (positioned.length !== baseline.length) return false
    const last = positioned.at(-1)
    if (last?.kind !== 'para' || last.style === 'LI' || last.text.trim()) return false
    return baseline.slice(0, -1).every((block, index) => JSON.stringify(block) === JSON.stringify(positioned[index]))
  }
  if (baseline.length === 0) return positioned.length === 0
  if (positioned.length !== baseline.length + 1) return false
  const last = positioned.at(-1)
  if (last?.kind !== 'para' || last.text.trim()) return false
  return baseline.every((block, index) => JSON.stringify(block) === JSON.stringify(positioned[index]))
}

function docsWritePrefixMatches(baseline, current, count) {
  return current.length >= count && baseline.slice(0, count).every((block, index) => JSON.stringify(block) === JSON.stringify(current[index]))
}

function docsWriteListStartMatches(baseline, current, list, flattenedChecklist = false, suffixLength = 0) {
  const baseWork = suffixLength > 0 ? baseline.slice(0, baseline.length - suffixLength) : baseline
  const currWork = suffixLength > 0 ? current.slice(0, current.length - suffixLength) : current
  if (suffixLength > 0) {
    if (current.length < suffixLength) return false
    const baseSuffix = baseline.slice(baseline.length - suffixLength)
    const currSuffix = current.slice(current.length - suffixLength)
    if (!baseSuffix.every((block, index) => JSON.stringify(block) === JSON.stringify(currSuffix[index]))) return false
  }
  const prefixLength = Math.max(0, baseWork.length - 1)
  if (currWork.length !== prefixLength + 1 || !docsWritePrefixMatches(baseWork, currWork, prefixLength)) return false
  const previous = baseWork.at(-1)
  if (previous && (previous.kind !== 'para' || previous.style === 'LI' || previous.text.trim())) return false
  const last = currWork.at(-1)
  return last?.kind === 'para' && last.style === 'LI' && !last.text.trim() && last.listLevel === 0
    && last.ordered === (list === 'numbered')
    && (list !== 'numbered' || last.number === 1)
    && (list === 'checklist'
      ? flattenedChecklist ? last.checklist === undefined && last.checked === undefined : last.checklist === true && last.checked === false
      : last.checklist !== true)
}

function docsWriteListCompletionMatches(baseline, current, block, flattenedChecklist = false, suffixLength = 0) {
  const baseWork = suffixLength > 0 ? baseline.slice(0, baseline.length - suffixLength) : baseline
  const currWork = suffixLength > 0 ? current.slice(0, current.length - suffixLength) : current
  if (suffixLength > 0) {
    if (current.length < suffixLength) return false
    const baseSuffix = baseline.slice(baseline.length - suffixLength)
    const currSuffix = current.slice(current.length - suffixLength)
    if (!baseSuffix.every((block, index) => JSON.stringify(block) === JSON.stringify(currSuffix[index]))) return false
  }
  const prefixLength = Math.max(0, baseWork.length - 1)
  if (currWork.length !== prefixLength + block.items.length + 1 || !docsWritePrefixMatches(baseWork, currWork, prefixLength)) return false
  const itemsMatch = block.items.every((entry, index) => {
    const item = currWork[prefixLength + index]
    const text = typeof entry === 'string' ? entry : entry.text
    const checked = typeof entry === 'object' && entry.checked === true
    const checklistMatches = flattenedChecklist
      ? item?.checklist === undefined && item?.checked === undefined && Array.isArray(item?.runs) && item.runs.length > 0 && item.runs.every(run => run.strike === checked)
      : item?.checklist === true && item.checked === checked
    return item?.kind === 'para' && item.style === 'LI' && item.text === text && item.listLevel === 0
      && item.ordered === (block.list === 'numbered')
      && (block.list !== 'numbered' || item.number === index + 1)
      && (block.list === 'checklist' ? checklistMatches : item.checklist !== true)
  })
  const last = currWork.at(-1)
  return itemsMatch && last?.kind === 'para' && last.style === 'P' && !last.text.trim()
}

async function docsWriteWaitStructure(context, stage, matches, message) {
  const end = Math.min(context.deadline, context.driver.now() + 4_000)
  let retryDelay = 100
  while (true) {
    const current = parseDocStructure(await docsExport(context, stage, 'html'))
    if (matches(current)) return current
    if (context.driver.now() + retryDelay > end) break
    await context.driver.sleep(retryDelay)
    retryDelay = Math.min(1_000, retryDelay * 2)
  }
  throw docsFailure(stage, 'DOCS_FORMAT_MISMATCH', message)
}

const DOCS_LIST_ATTRIBUTES = ['numbered', 'bulleted', 'checklist']
const DOCS_LIST_EXITED = { numbered: false, bulleted: false, checklist: false }

function docsListWantedState(list) {
  return {
    numbered: list === 'numbered',
    bulleted: list === 'bulleted',
    checklist: list === 'checklist',
  }
}

async function docsWriteInsertHorizontalLine(context) {
  let menuOpened = false
  try {
    const insert = await docsProbe(context, 'write-hr-insert-menu', 'insertMenu')
    if (!insert.present || insert.disabled || !insert.point) {
      throw docsFailure('write-hr-insert-menu', 'DOCS_CONTROL_NOT_FOUND', 'The exact Insert menu is unavailable')
    }
    await docsClick(context, 'write-hr-insert-menu', insert.point)
    menuOpened = true
    const item = await docsWait(
      context,
      'write-hr-menu-item',
      'tableMenuItem',
      { name: 'Horizontal line' },
      state => state.present && !state.disabled && state.point,
      4_000,
    )
    await docsClick(context, 'write-hr-commit', item.point, true)
    menuOpened = false
  } catch (error) {
    if (menuOpened) {
      try { await docsKey(context, 'write-hr-dismiss', KEY_SPECS.Escape) } catch {}
    }
    throw error
  }
}

async function docsWriteAnchoredStart(context, baseline, args) {
  const mode = args.after_text !== undefined ? 'after' : 'before'
  const anchorText = mode === 'after' ? args.after_text : args.before_text
  const prevRequireProof = context.requireSelectionProof
  context.requireSelectionProof = true
  let selected
  try {
    selected = await docsSelectParagraph(context, anchorText, args.occurrence, baseline, DOCS_REGION_BASELINES.get(baseline))
  } catch (error) {
    try { await docsCloseFind(context, 'write-anchor-close-find') } catch {}
    throw error
  } finally {
    context.requireSelectionProof = prevRequireProof
  }
  const blockIndex = selected.blockIndex
  const anchorBlock = baseline[blockIndex]
  const isList = anchorBlock?.kind === 'para' && anchorBlock.style === 'LI'
  if (mode === 'after') {
    await docsKey(context, 'write-anchor-collapse', KEY_SPECS.ArrowRight)
    invalidateDocsExportCache(context.initialUrl)
    await docsKey(context, 'write-anchor-newline', KEY_SPECS.Enter, 0, true)
    if (isList) {
      await docsKey(context, 'write-anchor-list-exit', KEY_SPECS.Enter, 0, true)
    }
    return {
      prefix: baseline.slice(0, blockIndex + 1),
      suffix: baseline.slice(blockIndex + 1),
      reused: false,
      mutated: true,
      anchorBlock,
      anchorMode: 'after',
    }
  }
  await docsKey(context, 'write-anchor-collapse', KEY_SPECS.ArrowLeft)
  invalidateDocsExportCache(context.initialUrl)
  await docsKey(context, 'write-anchor-newline', KEY_SPECS.Enter, 0, true)
  await docsKey(context, 'write-anchor-move-up', KEY_SPECS.ArrowUp)
  if (isList) {
    await docsKey(context, 'write-anchor-list-exit', KEY_SPECS.Enter, 0, true)
  }
  return {
    prefix: baseline.slice(0, blockIndex),
    suffix: baseline.slice(blockIndex),
    reused: false,
    mutated: true,
    anchorBlock,
    anchorMode: 'before',
  }
}

async function docsWriteStart(context, baseline, args = {}) {
  if (args?.after_text !== undefined || args?.before_text !== undefined) {
    return docsWriteAnchoredStart(context, baseline, args)
  }
  const last = baseline.at(-1)
  let reused = false
  let mutated = false
  await docsKey(context, 'write-document-end', { ...KEY_SPECS.End }, MODIFIER_BITS.ctrl)
  if (last?.kind === 'para' && last.style === 'LI') {
    if (last.text.trim()) {
      await docsKey(context, 'write-list-exit', KEY_SPECS.Enter, 0, true)
      await docsKey(context, 'write-list-exit', KEY_SPECS.Enter, 0, true)
    } else {
      await docsKey(context, 'write-list-exit', KEY_SPECS.Enter, 0, true)
      reused = true
    }
    mutated = true
  } else if (last?.kind === 'para' && !last.text.trim()) reused = true
  else if (last) {
    await docsKey(context, 'write-next-paragraph', KEY_SPECS.Enter, 0, true)
    mutated = true
  }
  return { prefix: reused ? baseline.slice(0, -1) : baseline, suffix: [], reused, mutated }
}

async function docsWriteFlow(context, args) {
  context.attemptedCount = 0
  const liveChecklistOwners = new Set()
  const isAnchored = args.after_text !== undefined || args.before_text !== undefined
  try {
    // The anchored path verifies a FRESH post-mutation export against this
    // baseline, so a baseline served from the read cache is pinned to the moment
    // right after a document-tab switch — the least settled moment in the whole
    // sequence — while the position export is taken seconds later. Any drift at
    // all between them makes the position loop's fail-closed comparison refuse
    // on its first read (`DOCS_WRITE_POSITION`) even though the insertion was
    // clean; the identical retry succeeded only because the failed attempt had
    // already invalidated that cache. Take one fresh export for anchored writes.
    // `cacheSource:'read'` still seeds the cache, and DOCS_STALE_TAB, count
    // equality, selection proof, region guards, and the fail-closed loop are
    // unchanged — a genuinely misplaced insertion still refuses.
    const baselineHtml = await timeDocsStage(context, 'baselineExportMs', () => docsExport(
      context,
      'write-baseline',
      'html',
      isAnchored ? { cacheSource: 'read' } : { allowCache: 'any', cacheSource: 'read' },
    ))
    const baseline = parseDocsBaseline(baselineHtml)
    const styles = parseNamedStyleDefaults(baselineHtml)
    // Applying a named style recolors the caret to that style's text color (a
    // Subtitle typed in its gray while this cache still said black), so after
    // a style change the cache restarts from the style's color. Export
    // verification still catches a caret color Docs did not reset.
    const restartColorAfterStyle = (results, paragraphStyle) => {
      if (results.some(result => result.attribute === 'paragraph_style' && result.status === 'applied')) {
        context.writeColors.color = styles.get(paragraphStyle)?.color ?? '#000000'
      }
    }
    const { prefix, suffix } = await timeDocsStage(context, 'positionMs', async () => {
      await docsFocusDocument(context)
      const startedPos = await docsWriteStart(context, baseline, args)
      invalidateDocsExportCache(context.initialUrl)
      const refBlock = startedPos.anchorBlock ?? baseline.at(-1)
      const refRun = startedPos.anchorBlock
        ? (startedPos.anchorMode === 'before' ? startedPos.anchorBlock.runs?.[0] : startedPos.anchorBlock.runs?.at(-1))
        : baseline.findLast(block => block.runs?.length)?.runs.at(-1)
      context.writeColors = {
        color: refRun?.color ?? '#000000',
        highlight: refRun?.highlight ?? 'none',
      }
      if (startedPos.mutated && startedPos.anchorMode !== 'before' && refBlock?.kind === 'para' && !['P', 'LI'].includes(refBlock.style)) {
        // Pressing Enter at the end of a Title, Subtitle, or Heading resets the
        // new paragraph's style and caret color to Normal text in Google Docs.
        context.writeColors.color = styles.get('Normal text')?.color ?? '#000000'
      }
      if (startedPos.mutated) {
        // Google Docs flushes Ctrl+End + Enter asynchronously to Drive's export
        // endpoint. Settle briefly and poll while the export still equals the
        // unchanged baseline, but fail closed immediately on any unexpected diff.
        const baselineJson = JSON.stringify(baseline)
        const positionEnd = Math.min(context.deadline, context.driver.now() + 6_500)
        await docsVerifyInitialSettle(context, positionEnd)
        let retryDelay = 400
        let positionedOk = false
        while (true) {
          const positioned = parseDocStructure(await docsExport(context, 'write-position', 'html'))
          if (docsWritePositionMatches(baseline, positioned, startedPos.reused, startedPos.prefix.length, startedPos.suffix.length)) {
            positionedOk = true
            break
          }
          if (JSON.stringify(positioned) !== baselineJson) break
          if (context.driver.now() + retryDelay > positionEnd) break
          await context.driver.sleep(retryDelay)
          retryDelay = Math.min(2_000, retryDelay * 2)
        }
        if (!positionedOk) {
          throw docsFailure(
            'write-position',
            'DOCS_WRITE_POSITION',
            isAnchored
              ? 'The anchored insertion paragraph was not established cleanly before formatting; no blocks were typed'
              : 'Document end was not established before formatting; no blocks were typed',
          )
        }
      }
      return startedPos
    })
    const { normal, expected } = await timeDocsStage(context, 'mutateMs', async () => {
      const normalStyle = await docsApplyFormatStates(context, { paragraph_style: 'Normal text' }, '')
      restartColorAfterStyle(normalStyle.results, 'Normal text')
      const normalProbe = await docsProbe(context, 'write-normal-defaults', 'format', { attributes: DOCS_FORMAT_ATTRIBUTES })
      const expectedBlocks = docsWriteExpectedBlocks(args.blocks, normalProbe, styles)
      const apply = async (wanted, index, runIndex) => {
        const { results, fontMissing } = await docsApplyFormatStates(context, wanted, '')
        if (fontMissing) throw docsFailure('write-font', 'DOCS_FONT_MISSING', `Font ${JSON.stringify(wanted.font)} is unavailable; block ${index}${runIndex === undefined ? '' : ` run ${runIndex}`} was not typed`)
        restartColorAfterStyle(results, wanted.paragraph_style)
        await docsWriteApplyColors(context, wanted)
      }
      for (const [index, block] of args.blocks.entries()) {
        assertCommandActive(context.settings?.signal)
        context.attemptedCount = index + 1
        const wanted = docsWriteBlockFormat(block, normalProbe, styles)
        if (block.page_break === true) {
          await docsKey(context, 'write-page-break', KEY_SPECS.Enter, MODIFIER_BITS.ctrl)
          continue
        }
        if (block.horizontal_line === true) {
          await docsWriteInsertHorizontalLine(context)
          continue
        }
        if (block.list) {
          await apply(wanted, index)
          // Verify list start and exit via live toolbar aria-pressed controls to
          // avoid 3 intermediate HTML exports per list block (which trigger
          // Google's 429 export rate limit); final write-verify still proves
          // server persistence end to end. Fall back to export-based checks only
          // for numbered/bulleted lists when the toolbar controls are missing;
          // checklists always require live semantic control evidence.
          let useToolbarListChecks = true
          try {
            await docsWaitFormat(context, 'write-list-precheck', DOCS_LIST_ATTRIBUTES, DOCS_LIST_EXITED)
          } catch (error) {
            if (block.list === 'checklist' || error?.code !== 'DOCS_CONTROL_NOT_FOUND') throw error
            useToolbarListChecks = false
          }
          const beforeList = useToolbarListChecks
            ? undefined
            : parseDocStructure(await docsExport(context, 'write-list-start-baseline', 'html'))
          const key = { numbered: '7', bulleted: '8', checklist: '9' }[block.list]
          await docsKey(context, 'write-list-start', {
            key,
            code: `Digit${key}`,
            keyCode: Number(key) + 48,
          }, MODIFIER_BITS.ctrl | MODIFIER_BITS.shift)
          let started
          if (useToolbarListChecks) {
            await docsWaitFormat(
              context,
              block.list === 'checklist' ? 'write-checklist-start-verify' : 'write-list-start-verify',
              DOCS_LIST_ATTRIBUTES,
              docsListWantedState(block.list),
            )
          } else {
            started = await docsWriteWaitStructure(
              context,
              'write-list-start-verify',
              current => docsWriteListStartMatches(beforeList, current, block.list, false, suffix.length),
              `The exported document did not contain one new empty ${block.list} item at the append position`,
            )
          }
          if (block.list === 'checklist') {
            for (const [itemIndex, item] of block.items.entries()) {
              await docsInsertText(context, 'write-checklist-item', item.text)
              if (item.checked) await docsKey(context, 'write-checklist-checked', KEY_SPECS.Enter, MODIFIER_BITS.ctrl | MODIFIER_BITS.alt)
              if (itemIndex < block.items.length - 1) await docsKey(context, 'write-checklist-next', KEY_SPECS.Enter)
            }
            await docsWaitFormat(context, 'write-checklist-finish-verify', DOCS_LIST_ATTRIBUTES, docsListWantedState('checklist'))
            liveChecklistOwners.add(index)
          } else {
            await docsInsertText(context, 'write-list-items', block.items.join('\n'))
          }
          await docsKey(context, 'write-list-exit', KEY_SPECS.Enter)
          await docsKey(context, 'write-list-exit', KEY_SPECS.Enter)
          if (useToolbarListChecks) {
            await docsWaitFormat(context, 'write-list-exit-verify', DOCS_LIST_ATTRIBUTES, DOCS_LIST_EXITED)
          } else {
            await docsWriteWaitStructure(
              context,
              'write-list-exit-verify',
              current => docsWriteListCompletionMatches(started, current, block, false, suffix.length),
              'The exported document did not contain the exact requested list items followed by one empty Normal paragraph',
            )
          }
        } else {
          if (block.runs) {
            for (const [runIndex, run] of block.runs.entries()) {
              await apply(docsWriteRunFormat(run, wanted), index, runIndex)
              await docsInsertText(context, 'write-inline-run', run.text)
            }
          } else {
            await apply(wanted, index)
            if (!block.blank) await docsInsertText(context, 'write-paragraph', block.text)
          }
          if (index < args.blocks.length - 1 && args.blocks[index + 1].page_break !== true && args.blocks[index + 1].horizontal_line !== true) {
            await docsKey(context, 'write-next-paragraph', KEY_SPECS.Enter)
            if (wanted.paragraph_style !== 'Normal text') {
              // Enter exits Title, Subtitle, and headings back to Normal text
              // automatically, resetting the caret color even when the next
              // block sees Normal text as already_applied.
              context.writeColors.color = styles.get('Normal text')?.color ?? '#000000'
            }
          }
        }
      }
      return { normal: normalProbe, expected: expectedBlocks }
    })
    const baselineInherited = parseInheritedTextMarks(baselineHtml)
    let actual
    let verification
    let verifiedHtml
    await timeDocsStage(context, 'verifyExportMs', async () => {
      const verificationEnd = Math.min(context.deadline, context.driver.now() + 8_000)
      const verifyHtml = (html, blocks) => docsWriteVerify(prefix, expected, blocks, args.blocks.length, liveChecklistOwners, parseInheritedTextMarks(html), baselineInherited, suffix)
      const accepted = await docsVerifyInitialSettle(context, verificationEnd, async () => {
        const html = await docsExport(context, 'write-verify-early', 'html')
        const blocks = parseDocStructure(html)
        const result = verifyHtml(html, blocks)
        if (!result.ok) return false
        verifiedHtml = html
        actual = blocks
        verification = result
        return true
      })
      let retryDelay = 500
      while (!accepted) {
        const html = await docsExport(context, 'write-verify', 'html')
        verifiedHtml = html
        actual = parseDocStructure(html)
        verification = verifyHtml(html, actual)
        if (verification.ok || verification.code !== 'DOCS_WRITE_VERIFY_FAILED' || verification.retryable === false || context.driver.now() + retryDelay > verificationEnd) break
        await context.driver.sleep(retryDelay)
        retryDelay = Math.min(2_000, retryDelay * 2)
      }
    })
    const outline = formatOutline(suffix.length > 0 ? actual.slice(prefix.length, actual.length - suffix.length) : actual.slice(prefix.length))
    if (!verification.ok) {
      return await docsFinish(context, {
        status: verification.verifiedCount > 0 ? 'partial' : 'failed',
        blockCount: args.blocks.length,
        attemptedCount: context.attemptedCount,
        verifiedCount: verification.verifiedCount,
        verifiedBy: 'export',
        results: args.blocks.map((_, index) => ({
          index,
          status: index < verification.verifiedCount ? 'verified' : index === verification.index ? 'failed' : 'unverified',
        })),
        failure: {
          index: verification.index,
          code: verification.code,
          message: verification.message,
          ...verification.expected ? { expected: verification.expected } : {},
          ...verification.actual ? { actual: verification.actual } : {},
        },
        outline,
      })
    }
    if (typeof verifiedHtml === 'string') {
      seedDocsExportCache(context.initialUrl, 'html', verifiedHtml, 'verify', context.driver.now())
    }
    return await docsFinish(context, {
      status: 'completed',
      blockCount: args.blocks.length,
      attemptedCount: context.attemptedCount,
      verifiedCount: verification.verifiedCount,
      verifiedBy: 'export',
      results: args.blocks.map((_, index) => ({ index, status: 'verified' })),
      outline,
    })
  } catch (error) {
    if (error instanceof Error) error.message += `; ${context.attemptedCount} block(s) were attempted; export verification is incomplete; use browser_docs_read before any retry`
    throw error
  }
}

async function docsWriteLocked(settings, args, tab, driver) {
  const context = {
    settings,
    tab,
    driver,
    action: 'write',
    initialUrl: tab.url,
    deadline: driver.now() + DOCS_WRITE_DEADLINE_MS,
    deadlineMs: DOCS_WRITE_DEADLINE_MS,
  }
  let timer
  try {
    return await Promise.race([
      docsWriteFlow(context, args),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(docsFailure('deadline', 'DOCS_DEADLINE', `The Docs write operation exceeded ${DOCS_WRITE_DEADLINE_MS / 1000}s`)), DOCS_WRITE_DEADLINE_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export async function docsWrite(settings, args, io = {}) {
  if (args?.action !== 'write') throw docsFailure('validate', 'BAD_DOCS_ACTION', 'docs action must be write')
  if (Object.keys(args).some(key => !['action', 'blocks', 'after_text', 'before_text', 'occurrence'].includes(key))) throw docsFailure('validate', 'BAD_DOCS_BLOCKS', 'unknown Docs write argument')
  if (args.after_text !== undefined && args.before_text !== undefined) {
    throw docsFailure('validate', 'BAD_DOCS_BLOCKS', 'Docs write cannot specify both after_text and before_text')
  }
  for (const field of ['after_text', 'before_text']) {
    if (args[field] !== undefined && (typeof args[field] !== 'string' || args[field].trim().length === 0 || args[field].length > 1_000 || /[\r\n]/u.test(args[field]))) {
      throw docsFailure('validate', 'BAD_DOCS_BLOCKS', `Docs write ${field} must be a non-empty single-line string of at most 1000 characters`)
    }
  }
  if (args.occurrence !== undefined) {
    if (args.after_text === undefined && args.before_text === undefined) {
      throw docsFailure('validate', 'BAD_DOCS_BLOCKS', 'Docs write occurrence requires after_text or before_text')
    }
    if (args.occurrence !== 'first' && args.occurrence !== 'last' && (!Number.isInteger(args.occurrence) || args.occurrence < 1)) {
      throw docsFailure('validate', 'BAD_DOCS_BLOCKS', 'Docs write occurrence must be "first", "last", or a positive integer')
    }
  }
  const blocks = docsWriteValidateBlocks(args.blocks)
  const normalizedArgs = { ...args, blocks }
  const driver = docsDriver(io)
  let tab
  try {
    const windowId = await driver.getWindowId()
    tab = await driver.getActiveTab(windowId)
  } catch (error) {
    throw docsDriverError('validate-tab', 'DOCS_TAB_CHECK_FAILED', error)
  }
  if (tab?.id === undefined || !docsUrl(tab.url)) {
    throw docsFailure('validate-tab', 'DOCS_URL_UNSUPPORTED', 'The active tab must be an https://docs.google.com/document URL')
  }
  const previous = docsTabLocks.get(tab.id) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(() => docsWriteLocked(settings, normalizedArgs, tab, driver))
  const gate = run.catch(() => {})
  docsTabLocks.set(tab.id, gate)
  try {
    return await run
  } finally {
    if (docsTabLocks.get(tab.id) === gate) docsTabLocks.delete(tab.id)
  }
}

const DOCS_TABLE_DEADLINE_MS = 600_000

function docsTableResult(context, details, tables) {
  return docsFinish(context, { action: 'table', ...details }).then(result => ({
    ...result,
    ...tables ? { tables } : {},
  }))
}

async function docsTableReadFlow(context, args) {
  const blocks = parseDocStructure(await timeDocsStage(context, 'readExportMs', () => docsExport(context, 'table-read', 'html', { allowCache: 'read', cacheSource: 'read' })))
  const available = args.table === undefined ? docsTables(blocks) : [selectDocsTable(blocks, args.table)]
  const tables = available.slice(0, 10).map(publicDocsTable)
  return docsTableResult(context, {
    tableAction: 'read',
    status: 'completed',
    count: tables.length,
    totalCount: available.length,
    truncated: available.length > tables.length || tables.some(table => table.truncated),
    verifiedBy: 'export',
  }, tables)
}

function docsTableStyleMismatch(actualRuns, style) {
  for (const run of actualRuns) {
    if (style.bold !== undefined && run.bold !== style.bold) return `bold=${JSON.stringify(run.bold)} instead of ${JSON.stringify(style.bold)}`
    if (style.italic !== undefined && run.italic !== style.italic) return `italic=${JSON.stringify(run.italic)} instead of ${JSON.stringify(style.italic)}`
    if (style.underline !== undefined && run.underline !== style.underline) return `underline=${JSON.stringify(run.underline)} instead of ${JSON.stringify(style.underline)}`
    if (style.font !== undefined && run.font !== style.font) return `font=${JSON.stringify(run.font)} instead of ${JSON.stringify(style.font)}`
    if (style.font_size !== undefined && run.fontSize !== style.font_size) return `font_size=${JSON.stringify(run.fontSize)} instead of ${JSON.stringify(style.font_size)}`
    if (style.color !== undefined && run.color !== style.color) return `color=${JSON.stringify(run.color)} instead of ${JSON.stringify(style.color)}`
    if (style.highlight !== undefined && (run.highlight ?? 'none') !== style.highlight) return `highlight=${JSON.stringify(run.highlight ?? 'none')} instead of ${JSON.stringify(style.highlight)}`
  }
  return undefined
}

export function docsTableCreateVerification(prefix, tableCount, actual, args, baselineInherited, actualInherited, suffix = []) {
  const prefixDiff = docsPrefixDifference(prefix, actual, baselineInherited, actualInherited)
  if (prefixDiff !== undefined) {
    return { ok: false, code: 'DOCS_TABLE_COLLATERAL', message: `The preserved document prefix changed during table creation (${prefixDiff})` }
  }
  if (suffix.length > 0) {
    if (actual.length < prefix.length + suffix.length) {
      return { ok: false, code: 'DOCS_TABLE_COLLATERAL', message: `The preserved document suffix was truncated during table creation (expected ${suffix.length} trailing block(s))` }
    }
    const suffixDiff = docsPrefixDifference(suffix, actual.slice(actual.length - suffix.length), baselineInherited, actualInherited)
    if (suffixDiff !== undefined) {
      return { ok: false, code: 'DOCS_TABLE_COLLATERAL', message: `The preserved document suffix changed during table creation (${suffixDiff})` }
    }
  }
  if (docsTables(actual).length !== tableCount + 1) {
    return { ok: false, code: 'DOCS_TABLE_VERIFY_FAILED', message: `Expected one new table, found ${docsTables(actual).length - tableCount}` }
  }
  const middle = suffix.length > 0 ? actual.slice(prefix.length, actual.length - suffix.length) : actual.slice(prefix.length)
  const leading = middle[0]
  const tableOffset = leading?.kind === 'para' && !leading.text.trim() ? 1 : 0
  const table = middle[tableOffset]
  if (table?.kind !== 'table') {
    return {
      ok: false,
      code: 'DOCS_TABLE_VERIFY_FAILED',
      message: suffix.length > 0 ? 'The newly inserted block at the anchor position is not a table' : 'The new document-end block is not a table',
    }
  }
  const trailing = middle.slice(tableOffset + 1)
  if (trailing.length > 1 || trailing.some(block => block?.kind !== 'para' || block.text.trim())) {
    return { ok: false, code: 'DOCS_TABLE_COLLATERAL', message: 'Unexpected content followed the new table' }
  }
  const spec = resolveDocsTableCreateSpec(args)
  if (table.rows.length !== spec.rows.length) return { ok: false, code: 'DOCS_TABLE_VERIFY_FAILED', message: `Expected ${spec.rows.length} rows, found ${table.rows.length}` }
  for (const [rowIndex, expectedRow] of spec.rows.entries()) {
    const row = table.rows[rowIndex]
    if (!row || row.length !== expectedRow.length) {
      return { ok: false, code: 'DOCS_TABLE_VERIFY_FAILED', message: `Expected ${expectedRow.length} cells in row ${rowIndex + 1}, found ${row?.length ?? 0}` }
    }
    for (const [columnIndex, wanted] of expectedRow.entries()) {
      const cell = row[columnIndex]
      if (cell.text !== wanted.text || cell.rowspan !== wanted.rowspan || cell.colspan !== wanted.colspan) {
        return { ok: false, code: 'DOCS_TABLE_VERIFY_FAILED', message: `New cell row ${wanted.row}, column ${wanted.column} did not match the requested value and shape`, actual: cell.text }
      }
      if ((spec.hasBackgroundStyle || wanted.style.cell_background !== undefined)
        && (cell.background ?? 'none') !== (wanted.style.cell_background ?? 'none')) {
        return {
          ok: false,
          code: 'DOCS_TABLE_VERIFY_FAILED',
          message: `New cell row ${wanted.row}, column ${wanted.column} background was ${JSON.stringify(cell.background ?? 'none')} instead of ${JSON.stringify(wanted.style.cell_background ?? 'none')}`,
          actual: cell.background ?? 'none',
        }
      }
      const hasTextStyle = ['font', 'font_size', 'bold', 'italic', 'underline', 'color', 'highlight']
        .some(attribute => wanted.style[attribute] !== undefined)
      if (wanted.text && hasTextStyle) {
        const para = cell.paragraphs?.[0]
        const runs = cell.paragraphs?.length === 1
          ? docsComparablePrefixRuns(para.runs, actualInherited?.get?.(DOCS_BLOCK_ELEMENTS[para.style]))
          : []
        if (runs.length === 0) {
          return { ok: false, code: 'DOCS_TABLE_VERIFY_FAILED', message: `New cell row ${wanted.row}, column ${wanted.column} has no verifiable text run` }
        }
        const styleMismatch = docsTableStyleMismatch(runs, wanted.style)
        if (styleMismatch) {
          return { ok: false, code: 'DOCS_TABLE_VERIFY_FAILED', message: `New cell row ${wanted.row}, column ${wanted.column} style mismatch: ${styleMismatch}` }
        }
      }
    }
  }
  return { ok: true, table }
}

async function docsTableCreateGridOpen(context, args) {
  const insert = await docsProbe(context, 'table-create-insert-menu', 'insertMenu')
  if (!insert.present || insert.disabled) throw docsFailure('table-create-insert-menu', 'DOCS_CONTROL_NOT_FOUND', 'The exact Insert menu is unavailable')
  await docsClick(context, 'table-create-insert-menu', insert.point)
  const table = await docsWait(context, 'table-create-table-menu', 'tableMenu', {}, state => state.present && !state.disabled && state.point)
  await docsClick(context, 'table-create-table-menu', table.point)
  return docsWait(context, 'table-create-grid-open', 'tableCreateGrid', args, state => state.open)
}

async function docsTableCreateGridDismiss(context) {
  await docsKey(context, 'table-create-grid-dismiss', KEY_SPECS.Escape)
  await docsKey(context, 'table-create-grid-dismiss', KEY_SPECS.Escape)
}

async function docsTableCreateNative(context, args, grid) {
  if (!grid.within) throw docsFailure('table-create-grid', 'DOCS_TABLE_CREATE_UNSUPPORTED', `The visible native grid changed and no longer covers ${args.rows} rows by ${args.columns} columns`)
  await docsHover(context, 'table-create-grid-select', grid.point)
  const selected = await docsWait(context, 'table-create-grid-select', 'tableCreateGrid', args, state => (
    state.open && state.rows === args.rows && state.columns === args.columns && state.point
  ))
  context.attemptedCount = 1
  await docsClick(context, 'table-create-grid-commit', selected.point, true)
  await docsWait(context, 'table-create-grid-close', 'tableCreateGrid', args, state => !state.open)
  const values = args.values ?? Array.from({ length: args.rows }, () => Array(args.columns).fill(''))
  for (const [rowIndex, row] of values.entries()) {
    for (const [columnIndex, value] of row.entries()) {
      if (value) await docsInsertText(context, 'table-create-cell', value)
      if (rowIndex < args.rows - 1 || columnIndex < args.columns - 1) await docsKey(context, 'table-create-next-cell', KEY_SPECS.Tab)
    }
  }
}

async function docsTableCreateClipboard(context, args, baseline, knownPosition) {
  let preserved
  try {
    preserved = await context.driver.preserveClipboard()
  } catch (error) {
    throw docsDriverError('table-create-preserve', error?.code ?? 'DOCS_CLIPBOARD_FAILED', error)
  }
  let pasteError
  let restoreError
  let position = knownPosition
  try {
    await docsFocusDocument(context)
    if (!position) position = await docsWriteStart(context, baseline, args)
    const content = docsTableCreateHtml(args)
    try {
      await context.driver.writeClipboardHtml(content.html, content.text)
    } catch (error) {
      throw docsDriverError('table-create-stage', error?.code ?? 'DOCS_CLIPBOARD_FAILED', error)
    }
    context.attemptedCount = 1
    await docsKey(context, 'table-create-paste', { key: 'v', code: 'KeyV', keyCode: 86 }, MODIFIER_BITS.ctrl, true)
  } catch (error) {
    pasteError = error
  }
  try {
    await context.driver.restoreClipboard(preserved)
  } catch (error) {
    restoreError = error
  }
  if (pasteError) {
    if (restoreError && pasteError instanceof Error) pasteError.message += `; clipboard restoration also failed: ${restoreError.message}`
    throw pasteError
  }
  return { prefix: position.prefix, suffix: position.suffix ?? [], restoreError }
}

async function docsTableCreateInPagePaste(context, args, baseline, knownPosition) {
  await docsFocusDocument(context)
  const position = knownPosition ?? await docsWriteStart(context, baseline, args)
  const content = docsTableCreateHtml(args)
  const frames = await listFrames(context.tab.id).catch(() => [{ frameId: 0 }])
  for (const frame of frames) {
    try {
      const pasted = frame.frameId === 0
        ? await docsProbe(context, 'table-create-paste', 'pasteHtml', { html: content.html, text: content.text })
        : await docsFrameProbe(context, frame.frameId, 'table-create-paste', 'pasteHtml', { html: content.html, text: content.text })
      if (pasted?.handled === true) {
        context.attemptedCount = 1
        return { handled: true, prefix: position.prefix, suffix: position.suffix ?? [] }
      }
    } catch (error) {
      if (!['DOCS_PROBE_FAILED', 'BAD_PROBE', 'DOC_CONTENT_AMBIGUOUS'].includes(error?.code)) throw error
    }
  }
  return { handled: false, prefix: position.prefix, suffix: position.suffix ?? [] }
}

async function docsTableCreateOsStaged(context, baseline, args) {
  await docsFocusDocument(context)
  const position = await docsWriteStart(context, baseline, args)
  context.attemptedCount = 1
  await docsKey(context, 'table-create-paste', { key: 'v', code: 'KeyV', keyCode: 86 }, MODIFIER_BITS.ctrl, true)
  return { prefix: position.prefix, suffix: position.suffix ?? [] }
}

async function docsTableCreateFlow(context, args) {
  context.attemptedCount = 0
  const spec = resolveDocsTableCreateSpec(args)
  const hasCustomLayout = Boolean(args.merges?.length || args.styles?.length)
  // Google Docs' initial Insert > Table dimension picker is bounded (~11x11).
  // Larger tables always fall back to HTML paste anyway, so skip the menu/grid
  // round-trip completely when rows or columns exceed 11.
  const prefersHtmlPaste = hasCustomLayout || args.rows > 11 || args.columns > 11
  if (args.osStage === true && prefersHtmlPaste) {
    const content = docsTableCreateHtml(args)
    return {
      op: 'docs',
      osTableStageNeeded: true,
      tableHtml: content.html,
      tableText: content.text,
    }
  }
  const baselineHtml = await timeDocsStage(context, 'baselineExportMs', () => docsExport(context, 'table-create-baseline', 'html', { allowCache: 'any', cacheSource: 'read' }))
  const baseline = parseDocsBaseline(baselineHtml)
  const baselineInherited = parseInheritedTextMarks(baselineHtml)
  let native = false
  let directPaste = false
  let prefix
  let suffix = []
  let restoreError
  const isPreMutationGridOpenFailure = error => context.attemptedCount === 0
    && (error?.code === 'DOCS_WAIT_TIMEOUT' || error?.code === 'DOCS_CONTROL_NOT_FOUND')
  if (args.osStaged === true) {
    await timeDocsStage(context, 'mutateMs', async () => {
      invalidateDocsExportCache(context.initialUrl)
      const staged = await docsTableCreateOsStaged(context, baseline, args)
      prefix = staged.prefix
      suffix = staged.suffix
    })
  } else if (prefersHtmlPaste) {
    await timeDocsStage(context, 'mutateMs', async () => {
      invalidateDocsExportCache(context.initialUrl)
      const direct = await docsTableCreateInPagePaste(context, args, baseline)
      prefix = direct.prefix
      suffix = direct.suffix
      if (direct.handled) {
        directPaste = true
      } else {
        const copied = await docsTableCreateClipboard(context, args, baseline, { prefix, suffix })
        restoreError = copied.restoreError
      }
    })
  } else if (args.osStage === true) {
    let grid
    try {
      grid = await docsTableCreateGridOpen(context, args)
      native = grid.within
      await docsTableCreateGridDismiss(context)
    } catch (error) {
      if (!isPreMutationGridOpenFailure(error)) throw error
      try { await docsTableCreateGridDismiss(context) } catch {}
      native = false
    }
    if (!native) {
      const content = docsTableCreateHtml(args)
      return {
        op: 'docs',
        osTableStageNeeded: true,
        tableHtml: content.html,
        tableText: content.text,
      }
    }
    await timeDocsStage(context, 'mutateMs', async () => {
      invalidateDocsExportCache(context.initialUrl)
      await docsFocusDocument(context)
      const position = await docsWriteStart(context, baseline, args)
      prefix = position.prefix
      suffix = position.suffix ?? []
      const reopened = await docsTableCreateGridOpen(context, args)
      await docsTableCreateNative(context, args, reopened)
    })
  } else {
    await timeDocsStage(context, 'mutateMs', async () => {
      invalidateDocsExportCache(context.initialUrl)
      await docsFocusDocument(context)
      const position = await docsWriteStart(context, baseline, args)
      prefix = position.prefix
      suffix = position.suffix ?? []
      let grid
      try {
        grid = await docsTableCreateGridOpen(context, args)
        native = grid.within
      } catch (error) {
        if (!isPreMutationGridOpenFailure(error)) throw error
        native = false
      }
      if (native) {
        await docsTableCreateNative(context, args, grid)
      } else {
        try { await docsTableCreateGridDismiss(context) } catch {}
        const direct = await docsTableCreateInPagePaste(context, args, baseline, { prefix, suffix })
        if (direct.handled) {
          directPaste = true
        } else {
          const copied = await docsTableCreateClipboard(context, args, baseline, { prefix, suffix })
          restoreError = copied.restoreError
        }
      }
    })
  }
  let actual
  let verification
  let verifiedHtml
  await timeDocsStage(context, 'verifyExportMs', async () => {
    const verificationEnd = Math.min(context.deadline, context.driver.now() + 15_000)
    const verifyHtml = (actualHtml, blocks) => docsTableCreateVerification(prefix, docsTables(baseline).length, blocks, args, baselineInherited, parseInheritedTextMarks(actualHtml), suffix)
    const accepted = await docsVerifyInitialSettle(context, verificationEnd, async () => {
      const actualHtml = await docsExport(context, 'table-create-verify-early', 'html')
      const blocks = parseDocStructure(actualHtml)
      const result = verifyHtml(actualHtml, blocks)
      if (!result.ok) return false
      verifiedHtml = actualHtml
      actual = blocks
      verification = result
      return true
    })
    let retryDelay = 500
    while (!accepted) {
      const actualHtml = await docsExport(context, 'table-create-verify', 'html')
      verifiedHtml = actualHtml
      actual = parseDocStructure(actualHtml)
      verification = verifyHtml(actualHtml, actual)
      if (verification.ok || verification.code === 'DOCS_TABLE_COLLATERAL' || context.driver.now() + retryDelay > verificationEnd) break
      await context.driver.sleep(retryDelay)
      retryDelay = Math.min(2_000, retryDelay * 2)
    }
  })
  if (verification?.ok && typeof verifiedHtml === 'string') {
    seedDocsExportCache(context.initialUrl, 'html', verifiedHtml, 'verify', context.driver.now())
  }
  context.createVerification = verification
  const middle = suffix.length > 0 ? actual.slice(prefix.length, actual.length - suffix.length) : actual.slice(prefix.length)
  const leading = middle[0]
  const tableOffset = leading?.kind === 'para' && !leading.text.trim() ? 1 : 0
  context.createTable = verification.ok ? verification.table : middle[tableOffset]?.kind === 'table' ? middle[tableOffset] : undefined
  const details = {
    tableAction: 'create',
    status: verification?.ok ? 'completed' : 'failed',
    attemptedCount: context.attemptedCount,
    verifiedCount: verification?.ok ? spec.cellCount : 0,
    cellCount: spec.cellCount,
    verifiedBy: 'export',
    ...native || args.osStaged === true || directPaste ? {} : { clipboardRestored: restoreError === undefined },
    ...directPaste ? { directPaste: true } : {},
    ...args.osStaged === true ? { osClipboard: true } : {},
    ...restoreError ? { clipboardRestoreError: restoreError.message } : {},
    ...verification?.ok ? { tableIndex: verification.table.index } : { failure: { code: verification?.code ?? 'DOCS_TABLE_VERIFY_FAILED', message: verification?.message ?? 'Table creation could not be verified', ...verification?.actual !== undefined ? { actual: verification.actual } : {} } },
  }
  return docsTableResult(context, details, context.createTable?.kind === 'table' ? [publicDocsTable(context.createTable)] : undefined)
}

async function docsTableSelectAnchor(context, candidates) {
  const unique = []
  const seenText = new Set()
  for (const candidate of candidates) {
    const key = candidate?.text?.toLowerCase()
    if (!key || seenText.has(key)) continue
    seenText.add(key)
    unique.push(candidate)
    if (unique.length >= 6) break
  }
  if (unique.length === 0) {
    throw docsFailure('table-select', 'DOCS_TABLE_UNANCHORED', 'No table anchor candidate is available')
  }
  if (docsTabId(context.initialUrl)) {
    await docsFocusDocument(context, 'table-anchor-home')
    await docsKey(context, 'table-anchor-home', KEY_SPECS.Home, MODIFIER_BITS.ctrl)
  }
  await docsKey(context, 'open-find', { key: 'f', code: 'KeyF', keyCode: 70 }, MODIFIER_BITS.ctrl)
  await docsWait(context, 'open-find', 'find', {}, state => state.open && state.enabled && state.focused === true, 5_000)
  for (const [index, candidate] of unique.entries()) {
    let found = await docsFindQuery(context, 'find-query', candidate.text, { holdPrevious: index > 0 })
    if (found.match?.total !== candidate.matchCount && index === unique.length - 1) {
      await context.driver.sleep(250)
      found = await docsFindQuery(context, 'find-query', candidate.text, { holdPrevious: true })
    }
    if (found.match?.total !== candidate.matchCount) {
      if (index < unique.length - 1) continue
      try { await docsCloseFind(context, 'table-select-close') } catch {}
      throw docsFailure(
        'table-select',
        'DOCS_TABLE_SELECTION_MISMATCH',
        `Native Find selected occurrence ${found.match?.current ?? 0} of ${found.match?.total ?? 0}; the table plan requires occurrence ${candidate.occurrence} of ${candidate.matchCount}`,
      )
    }
    const selected = await docsSelectFoundOccurrence(context, candidate.text, candidate.occurrence, found)
    if (selected.occurrence !== candidate.occurrence || selected.matchCount !== candidate.matchCount) {
      throw docsFailure(
        'table-select',
        'DOCS_TABLE_SELECTION_MISMATCH',
        `Native Find selected occurrence ${selected.occurrence} of ${selected.matchCount}; the table plan requires occurrence ${candidate.occurrence} of ${candidate.matchCount}`,
      )
    }
    return { candidate, selected }
  }
}

async function docsTableSelectPlan(context, plan) {
  return (await docsTableSelectAnchor(context, [plan])).selected
}

async function docsTableVerifiedExport(context, stage, verify) {
  const verificationEnd = Math.min(context.deadline, context.driver.now() + 12_000)
  let early
  const accepted = await docsVerifyInitialSettle(context, verificationEnd, async () => {
    const html = await docsExport(context, `${stage}-early`, 'html')
    const blocks = parseDocStructure(html)
    const verification = verify(blocks)
    if (!verification.ok) return false
    early = { html, blocks, verification }
    return true
  })
  if (accepted) return early
  let retryDelay = 500
  while (true) {
    const html = await docsExport(context, stage, 'html')
    const blocks = parseDocStructure(html)
    const verification = verify(blocks)
    if (verification.ok || verification.code === 'DOCS_TABLE_COLLATERAL' || context.driver.now() + retryDelay > verificationEnd) {
      return { html, blocks, verification }
    }
    await context.driver.sleep(retryDelay)
    retryDelay = Math.min(2_000, retryDelay * 2)
  }
}

const DOCS_TABLE_ABORT_VERIFICATION_CODES = new Set(['DOCS_DEADLINE', 'DOCS_STALE_TAB', 'DOCS_EXPORT_RATE_LIMIT', 'DOCS_EXPORT_PERMISSION'])

async function docsStepTableCells(context, steps, stagePrefix) {
  const backwards = steps < 0
  for (let step = 0; step < Math.abs(steps); step += 1) {
    await docsKey(context, `${stagePrefix}-tab`, KEY_SPECS.Tab, backwards ? MODIFIER_BITS.shift : 0)
  }
}

async function docsTableWriteFlow(context, args) {
  // Multi-edit cadence: the collapse/navigate keys after each selection must
  // run on the proven cell, not on a selection still being restored.
  context.requireSelectionProof = true
  const baseline = parseDocStructure(await timeDocsStage(context, 'baselineExportMs', () => docsExport(context, 'table-write-baseline', 'html', { allowCache: 'any', cacheSource: 'read' })))
  const initialTable = selectDocsTable(baseline, args.table)
  let predicted = structuredClone(baseline)
  let latest = baseline
  planDocsTableWrite(initialTable, args.edits)
  const results = args.edits.map((edit, index) => ({
    index,
    row: edit.row,
    column: edit.column,
    value: edit.value,
    status: 'unattempted',
    attempted: false,
    mutationPossible: false,
  }))
  const appliedEdits = []
  let failure
  let attemptedCount = 0
  const tabSteppable = !docsTableHasVerticalMerge(initialTable)
  const orderByKey = tabSteppable
    ? new Map(docsTableCellOrder(initialTable).map(item => [`${item.row}:${item.column}`, item.index]))
    : undefined
  let caretCellIndex
  await timeDocsStage(context, 'mutateMs', async () => {
    for (const [index, edit] of args.edits.entries()) {
      attemptedCount = index + 1
      context.attemptedCount = attemptedCount
      const result = results[index]
      const mutationStart = context.tableMutationDispatches
      try {
        const table = selectDocsTable(predicted, args.table)
        const planned = planDocsTableWrite(table, [edit])[0]
        if (planned.before === edit.value) {
          Object.assign(result, { status: 'already_applied', before: planned.before, after: planned.before, verifiedBy: 'export' })
          continue
        }
        const targetIndex = orderByKey?.get(`${edit.row}:${edit.column}`)
        if (tabSteppable && caretCellIndex !== undefined && targetIndex !== undefined && targetIndex !== caretCellIndex) {
          const steps = targetIndex - caretCellIndex
          await docsStepTableCells(context, steps, 'table-cell-navigate')
          let selectedByTab = true
          if (planned.before) {
            try {
              await docsWaitDocumentSelection(context, 'table-write-tab-select', planned.before, 800)
            } catch (error) {
              if (error?.code !== 'DOCS_SELECTION_NOT_RESTORED') throw error
              selectedByTab = false
            }
          }
          if (!selectedByTab) {
            caretCellIndex = undefined
            await docsTableSelectPlan(context, docsTableCellPlan(predicted, table, edit.row, edit.column))
          }
        } else if (planned.before) {
          const plan = docsTableCellPlan(predicted, table, edit.row, edit.column)
          if (plan.occurrence <= 2) {
            await docsTableSelectPlan(context, plan)
          } else {
            let navCandidates
            if (tabSteppable) {
              try { navCandidates = docsTableNavigationCandidates(predicted, table, edit.row, edit.column) } catch {}
            }
            if (!navCandidates?.length) {
              await docsTableSelectPlan(context, plan)
            } else {
              const chosen = await docsTableSelectAnchor(context, navCandidates)
              if (chosen.candidate.steps !== 0) {
                let moved = false
                try {
                  await docsKey(context, 'table-cell-collapse', KEY_SPECS.ArrowRight)
                  await docsStepTableCells(context, chosen.candidate.steps, 'table-cell-navigate')
                  await docsWaitDocumentSelection(context, 'table-write-tab-select', planned.before, 800)
                  moved = true
                } catch (error) {
                  if (error?.code !== 'DOCS_SELECTION_NOT_RESTORED') throw error
                }
                if (!moved) await docsTableSelectPlan(context, plan)
              } else if (chosen.selected.text !== plan.text || chosen.selected.occurrence !== plan.occurrence) {
                await docsTableSelectPlan(context, plan)
              }
            }
          }
        } else {
          const chosen = await docsTableSelectAnchor(context, docsTableNavigationCandidates(predicted, table, edit.row, edit.column))
          await docsKey(context, 'table-cell-collapse', KEY_SPECS.ArrowRight)
          if (chosen.candidate.steps !== 0) await docsStepTableCells(context, chosen.candidate.steps, 'table-cell-navigate')
        }
        result.attempted = true
        invalidateDocsExportCache(context.initialUrl)
        if (planned.before) {
          // The proven selection covers the cell's existing text. Input.insertText
          // inserts at the caret WITHOUT replacing the document selection
          // (measured live: 'X' into a proven 'alpha' selection gave 'Xalpha'),
          // so delete the proven selection first, then insert into the empty cell.
          // Delete is a document-selection operation, like the format toggles.
          await docsKey(context, 'table-cell-clear', KEY_SPECS.Delete, 0, true)
        }
        if (edit.value) await docsInsertText(context, 'table-cell-write', edit.value, true)
        result.mutationPossible = context.tableMutationDispatches > mutationStart
        caretCellIndex = tabSteppable ? targetIndex : undefined
        const predictedCell = table.rows[edit.row - 1][edit.column - 1]
        const prevRun = predictedCell.paragraphs[0]?.runs?.[0]
        const baseRun = prevRun ? { ...prevRun } : { bold: false, italic: false, underline: false, strike: false, color: '#000000', highlight: 'none' }
        predictedCell.text = edit.value
        predictedCell.paragraphs[0] = {
          ...predictedCell.paragraphs[0],
          text: edit.value,
          marked: edit.value,
          runs: edit.value ? [{ ...baseRun, text: edit.value }] : [],
        }
        appliedEdits.push({ index, edit, before: planned.before, result })
      } catch (error) {
        caretCellIndex = undefined
        result.status = 'failed'
        result.mutationPossible = context.tableMutationDispatches > mutationStart
        result.error = { code: error?.code ?? 'DOCS_TABLE_WRITE_FAILED', message: error instanceof Error ? error.message : String(error) }
        failure = { index, ...result.error, mutationPossible: result.mutationPossible }
        break
      }
    }
  })
  if (appliedEdits.length > 0 && (!failure || !DOCS_TABLE_ABORT_VERIFICATION_CODES.has(failure.code))) {
    try {
      const { html: verifiedHtml, blocks: actual, verification } = await timeDocsStage(context, 'verifyExportMs', () => docsTableVerifiedExport(
        context,
        'table-cell-verify',
        candidate => verifyDocsTableWriteBatch(baseline, candidate, initialTable.index, appliedEdits.map(item => item.edit)),
      ))
      latest = actual
      if (verification.ok) {
        if (typeof verifiedHtml === 'string') {
          seedDocsExportCache(context.initialUrl, 'html', verifiedHtml, 'verify', context.driver.now())
        }
        for (const item of appliedEdits) {
          Object.assign(item.result, { status: 'applied', before: item.before, after: item.edit.value, verifiedBy: 'export' })
        }
      } else {
        if (!failure) {
          failure = {
            index: appliedEdits[0].index,
            code: verification.code,
            message: verification.message,
            ...(verification.actual !== undefined ? { actual: verification.actual } : {}),
            mutationPossible: true,
          }
        }
        let actualTable
        if (verification.code !== 'DOCS_TABLE_COLLATERAL') {
          try { actualTable = selectDocsTable(actual, initialTable.index) } catch {}
        }
        for (const item of appliedEdits) {
          if (actualTable?.rows[item.edit.row - 1]?.[item.edit.column - 1]?.text === item.edit.value) {
            Object.assign(item.result, { status: 'applied', before: item.before, after: item.edit.value, verifiedBy: 'export' })
          } else {
            Object.assign(item.result, { status: 'failed', error: { code: verification.code, message: verification.message } })
          }
        }
      }
    } catch (error) {
      const detail = { code: error?.code ?? 'DOCS_TABLE_VERIFY_FAILED', message: error instanceof Error ? error.message : String(error) }
      for (const item of appliedEdits) Object.assign(item.result, { status: 'failed', error: detail })
      if (!failure) failure = { index: appliedEdits[0].index, ...detail, mutationPossible: true }
    }
  }
  const appliedCount = results.filter(result => result.status === 'applied').length
  const alreadyAppliedCount = results.filter(result => result.status === 'already_applied').length
  const verifiedCount = appliedCount + alreadyAppliedCount
  const status = !failure ? 'completed' : verifiedCount > 0 ? 'partial' : 'failed'
  let tables
  try { tables = [publicDocsTable(selectDocsTable(latest, args.table))] } catch {}
  return docsTableResult(context, {
    tableAction: 'write',
    tableIndex: initialTable.index,
    status,
    editCount: args.edits.length,
    attemptedCount,
    appliedCount,
    alreadyAppliedCount,
    verifiedCount,
    remainingCount: args.edits.length - verifiedCount,
    results,
    verifiedBy: 'export',
    ...failure ? { failure } : {},
  }, tables)
}

/**
 * Wait until the cell-background palette is open with a usable exact preset or
 * custom-color control AND its geometry has stopped moving. The side-sheet
 * grid reflows as it opens, so a point probed the instant the menu reports
 * open can land on a neighbouring swatch once the grid settles (measured: a
 * #d9d9d9 request committed #d0e0e3). Two consecutive identical probes prove
 * the point is stable; a palette that never settles fails closed.
 */
async function docsWaitPaletteStable(context, stage, attribute, value, timeoutMs = 3_000) {
  const end = Math.min(context.deadline, context.driver.now() + timeoutMs)
  let latest
  let lastSignature
  let stableSince = 0
  while (context.driver.now() < end) {
    latest = await docsProbe(context, stage, 'colorMenu', { attribute, value })
    const usable = latest.open
    const signature = JSON.stringify([latest.presetPoint ?? null, latest.customPoint ?? null, latest.nonePoint ?? null])
    const now = context.driver.now()
    if (usable && signature === lastSignature) {
      if (now - stableSince >= 100) return latest
    } else {
      lastSignature = signature
      stableSince = now
    }
    await context.driver.sleep(60)
  }
  throw docsFailure(stage, 'DOCS_WAIT_TIMEOUT', `The cell-background palette did not settle on a stable exact ${value} preset or custom-color control`)
}

async function docsPositionCellBackgroundTarget(context, baseline, table, edit, cellCount, caretCellIndex) {
  if (edit.plan) {
    await docsTableSelectPlan(context, edit.plan)
    await docsKey(context, 'table-cell-background-collapse', KEY_SPECS.ArrowRight)
  } else {
    let steps = 0
    let collapsed = false
    if (caretCellIndex === undefined) {
      const chosen = await docsTableSelectAnchor(context, edit.anchors ?? [edit.anchor])
      await docsKey(context, 'table-cell-background-collapse', KEY_SPECS.ArrowRight)
      steps = edit.cellIndex - chosen.candidate.index
      if (steps !== 0) await docsStepTableCells(context, steps, 'table-cell-background')
      else collapsed = true
    } else {
      steps = edit.cellIndex - caretCellIndex
      await docsFocusDocument(context, 'table-cell-background-focus')
      if (steps !== 0) await docsStepTableCells(context, steps, 'table-cell-background')
    }
    const targetCell = table.rows[edit.row - 1]?.[edit.column - 1]
    const targetText = targetCell?.text ?? ''
    const canVerifyTabSelection = steps !== 0
      && targetText.length > 0
      && targetCell?.paragraphs?.length === 1
      && !targetText.includes('\n')
    if (canVerifyTabSelection) {
      // Pressing Tab into a non-empty cell selects its text in Google Docs.
      // Verify the landing cell before shading so dropped Tabs after side-sheet
      // focus changes never paint the wrong cell; fall back to Find on mismatch.
      let selectedByTab = true
      try {
        await docsWaitDocumentSelection(context, 'table-cell-background-tab-select', targetText, 800)
      } catch (error) {
        if (error?.code !== 'DOCS_SELECTION_NOT_RESTORED') throw error
        selectedByTab = false
      }
      if (!selectedByTab) {
        await docsTableSelectPlan(context, docsTableCellPlan(baseline, table, edit.row, edit.column))
        await docsKey(context, 'table-cell-background-collapse', KEY_SPECS.ArrowRight)
        collapsed = true
      }
    }
    if (cellCount > 1 && steps !== 0 && targetText && !collapsed) {
      await docsKey(context, 'table-cell-background-collapse', KEY_SPECS.ArrowRight)
    }
  }
  if (cellCount > 1) {
    for (let index = 0; index < cellCount; index += 1) {
      await docsKey(context, 'table-cell-background-extend', KEY_SPECS.ArrowRight, MODIFIER_BITS.shift)
    }
  }
}

async function docsEnsureCellBackgroundPanelOpen(context) {
  let state = await docsProbe(context, 'table-cell-background-panel', 'tableCellBackground')
  if (!state.open) {
    await docsMenuCommand(context, 'Table options')
    state = await docsWait(context, 'table-cell-background-panel', 'tableCellBackground', {}, current => current.open)
  }
  if (!state.backgroundPoint) {
    if (!state.colorPoint && state.colorExpanded !== true) {
      await docsClick(context, 'table-cell-background-cell', state.cellPoint)
      state = await docsWait(context, 'table-cell-background-cell', 'tableCellBackground', {}, current => current.colorPoint || current.backgroundPoint)
    }
    if (!state.backgroundPoint) {
      if (state.colorExpanded !== true) {
        await docsClick(context, 'table-cell-background-color', state.colorPoint)
      }
      state = await docsWait(context, 'table-cell-background-color', 'tableCellBackground', {}, current => current.backgroundPoint)
    }
  }
  return state
}

async function docsApplyCellBackgroundFromPanel(context, panelState, edit) {
  await docsClick(context, 'table-cell-background-open', panelState.backgroundPoint)
  const menu = await docsWaitPaletteStable(context, 'table-cell-background-menu', 'color', edit.value)
  if (menu.presetPoint) {
    await docsClick(context, 'table-cell-background-preset', menu.presetPoint, true)
    await docsWait(context, 'table-cell-background-close-menu', 'colorMenu', { attribute: 'color' }, current => !current.open)
    return
  }
  if (!menu.customPoint) {
    throw docsFailure('table-cell-background-color', 'DOCS_TABLE_COLOR_UNAVAILABLE', `The open cell-background palette has no exact ${edit.value} preset or custom-color control`)
  }
  await docsClick(context, 'table-cell-background-custom', menu.customPoint)
  const dialog = await docsWait(context, 'table-cell-background-dialog', 'colorDialog', {}, current => current.open && current.enabled && current.point && current.okPoint)
  await docsClick(context, 'table-cell-background-focus', dialog.point)
  await docsWait(context, 'table-cell-background-focus', 'colorDialog', {}, current => current.focused)
  await docsKey(context, 'table-cell-background-select', { key: 'a', code: 'KeyA', keyCode: 65 }, MODIFIER_BITS.ctrl)
  const committed = await docsEnterCustomColor(context, 'table-cell-background', edit.value)
  await docsClick(context, 'table-cell-background-commit', committed.okPoint, true)
  await docsWait(context, 'table-cell-background-close-dialog', 'colorDialog', {}, current => !current.open)
}

async function docsCloseCellBackgroundPanel(context, suppressErrors = false) {
  try {
    try {
      const dialog = await docsProbe(context, 'table-cell-background-close-dialog', 'colorDialog')
      if (dialog.open) {
        await docsKey(context, 'table-cell-background-dismiss-dialog', KEY_SPECS.Escape)
      }
    } catch {}
    try {
      const menu = await docsProbe(context, 'table-cell-background-close-menu', 'colorMenu', { attribute: 'color' })
      if (menu.open) {
        await docsKey(context, 'table-cell-background-dismiss-menu', KEY_SPECS.Escape)
      }
    } catch {}
    let state = await docsProbe(context, 'table-cell-background-close-panel', 'tableCellBackground')
    if (!state.open) return
    if (!state.closePoint) {
      state = await docsWait(context, 'table-cell-background-close-panel', 'tableCellBackground', {}, current => !current.open || current.closePoint)
    }
    if (state.open && state.closePoint) {
      await docsClick(context, 'table-cell-background-close-panel', state.closePoint)
      await docsWait(context, 'table-cell-background-closed', 'tableCellBackground', {}, current => !current.open)
    }
  } catch (error) {
    if (!suppressErrors) throw error
  }
}

async function docsTableCellBackgroundFlow(context, args, options = {}) {
  // Multi-edit cadence: "Table options" only exists while the caret is inside
  // a table cell, so the collapse key must run on the proven selection.
  context.requireSelectionProof = true
  const baseline = parseDocStructure(
    options.baselineHtml ?? await timeDocsStage(context, 'baselineExportMs', () => docsExport(context, 'table-cell-background-baseline', 'html', { allowCache: 'any', cacheSource: 'read' })),
  )
  const table = selectDocsTable(baseline, args.table)
  const { edits, targets } = docsTableCellBackgroundEdits(baseline, table, args.edits)
  const results = edits.map((edit, index) => ({ index, row: edit.row, column: edit.column, value: edit.value, status: 'unattempted' }))
  let latest = baseline
  let attemptedCount = 0
  let verifiedCount = 0
  let appliedCount = 0
  let alreadyAppliedCount = 0
  let failure
  let cursor = 0
  let caretCellIndex
  const appliedGroups = []
  await timeDocsStage(context, 'mutateMs', async () => {
    try {
      while (cursor < edits.length) {
        const edit = edits[cursor]
        const result = results[cursor]
        attemptedCount = cursor + 1
        context.attemptedCount = attemptedCount
        const before = table.rows[edit.row - 1]?.[edit.column - 1]
        if (before?.background === edit.value) {
          Object.assign(result, { status: 'already_applied', verifiedBy: 'export' })
          verifiedCount += 1
          alreadyAppliedCount += 1
          cursor += 1
          continue
        }
        const group = [{ edit, index: cursor }]
        let next = cursor + 1
        while (next < edits.length) {
          const candidate = edits[next]
          const previous = edits[next - 1]
          const candidateBefore = table.rows[candidate.row - 1]?.[candidate.column - 1]
          if (candidate.row !== edit.row || candidate.column !== previous.column + 1 || candidate.value !== edit.value || candidateBefore?.background === candidate.value) break
          group.push({ edit: candidate, index: next })
          next += 1
        }
        attemptedCount = next
        context.attemptedCount = attemptedCount
        const mutationStart = context.tableMutationDispatches
        try {
          await docsPositionCellBackgroundTarget(context, baseline, table, edit, group.length, caretCellIndex)
          const panelState = await docsEnsureCellBackgroundPanelOpen(context)
          invalidateDocsExportCache(context.initialUrl)
          await docsApplyCellBackgroundFromPanel(context, panelState, edit)
          appliedGroups.push(group)
          context.mutationPossible = true
          if (edit.cellIndex !== undefined) caretCellIndex = group.length > 1 ? undefined : edit.cellIndex
        } catch (error) {
          const detail = { code: error?.code ?? 'DOCS_TABLE_CELL_BACKGROUND_FAILED', message: error instanceof Error ? error.message : String(error) }
          const mutationPossible = context.tableMutationDispatches > mutationStart
          for (const item of group) Object.assign(results[item.index], { status: 'failed', error: detail, mutationPossible })
          failure = { index: cursor, indexes: group.map(item => item.index), row: edit.row, column: edit.column, ...detail, mutationPossible }
          break
        }
        cursor = next
      }
    } finally {
      await docsCloseCellBackgroundPanel(context, Boolean(failure))
    }
  })
  if (appliedGroups.length > 0 && (!failure || !DOCS_TABLE_ABORT_VERIFICATION_CODES.has(failure.code))) {
    const appliedItems = appliedGroups.flat()
    const appliedEdits = appliedItems.map(item => item.edit)
    try {
      const { html: verifiedHtml, blocks: actual, verification } = await timeDocsStage(context, 'verifyExportMs', () => docsTableVerifiedExport(
        context,
        'table-cell-background-verify',
        candidate => verifyDocsTableCellBackgroundBatch(baseline, candidate, table.index, appliedEdits),
      ))
      latest = actual
      if (verification.ok) {
        if (typeof verifiedHtml === 'string') {
          seedDocsExportCache(context.initialUrl, 'html', verifiedHtml, 'verify', context.driver.now())
        }
        for (const item of appliedItems) Object.assign(results[item.index], { status: 'applied', verifiedBy: 'export' })
        verifiedCount += appliedItems.length
        appliedCount += appliedItems.length
      } else {
        const firstGroup = appliedGroups[0]
        if (!failure) {
          failure = {
            index: firstGroup[0].index,
            indexes: firstGroup.map(item => item.index),
            row: firstGroup[0].edit.row,
            column: firstGroup[0].edit.column,
            code: verification.code,
            message: verification.message,
            mutationPossible: true,
          }
        }
        let actualTable
        if (verification.code !== 'DOCS_TABLE_COLLATERAL') {
          try { actualTable = selectDocsTable(actual, table.index) } catch {}
        }
        for (const item of appliedItems) {
          if (actualTable?.rows[item.edit.row - 1]?.[item.edit.column - 1]?.background === item.edit.value) {
            Object.assign(results[item.index], { status: 'applied', verifiedBy: 'export' })
            verifiedCount += 1
            appliedCount += 1
          } else {
            Object.assign(results[item.index], { status: 'failed', error: { code: verification.code, message: verification.message } })
          }
        }
      }
    } catch (error) {
      const firstGroup = appliedGroups[0]
      const detail = { code: error?.code ?? 'DOCS_TABLE_VERIFY_FAILED', message: error instanceof Error ? error.message : String(error) }
      for (const item of appliedItems) Object.assign(results[item.index], { status: 'failed', error: detail })
      if (!failure) {
        failure = { index: firstGroup[0].index, indexes: firstGroup.map(item => item.index), row: firstGroup[0].edit.row, column: firstGroup[0].edit.column, ...detail, mutationPossible: true }
      }
    }
  }
  const status = !failure ? 'completed' : verifiedCount > 0 ? 'partial' : 'failed'
  let tables
  try { tables = [publicDocsTable(selectDocsTable(latest, args.table))] } catch {}
  const details = {
    tableAction: 'format',
    tableIndex: table.index,
    targets,
    status,
    editCount: edits.length,
    attemptedCount,
    verifiedCount,
    appliedCount,
    alreadyAppliedCount,
    remainingCount: edits.length - verifiedCount,
    results,
    verifiedBy: 'export',
    ...failure ? { failure } : {},
  }
  if (options.skipFinish === true) return { docs: details, tables }
  return docsTableResult(context, details, tables)
}

async function docsTableFormatFlow(context, args) {
  const { textEdits, backgroundEdits } = splitDocsTableFormatEdits(args.edits)
  if (textEdits.length === 0) {
    return timeDocsStage(context, 'cellBackgroundMs', () => docsTableCellBackgroundFlow(context, { ...args, edits: backgroundEdits }))
  }
  const baselineHtml = await timeDocsStage(context, 'baselineExportMs', () => docsExport(context, 'table-format-baseline', 'html', { allowCache: 'any', cacheSource: 'read' }))
  const baseline = parseDocStructure(baselineHtml)
  const table = selectDocsTable(baseline, args.table)
  const { edits, targets } = docsTableFormatEdits(baseline, table, textEdits)
  // Fail-closed pre-validation of cell_background edits before any text mutation runs.
  const plannedBg = backgroundEdits.length > 0 ? docsTableCellBackgroundEdits(baseline, table, backgroundEdits) : undefined
  const tabSteppable = !docsTableHasVerticalMerge(table) && targets.every(target => {
    const cell = table.rows[target.row - 1]?.[target.column - 1]
    return cell?.paragraphs.length === 1 && !cell.paragraphs[0].text.includes('\n')
  })
  let selectEdit
  if (tabSteppable) {
    let anchorCandidates
    try { anchorCandidates = docsTableAnchorCandidates(baseline, table) } catch {}
    if (anchorCandidates?.length) {
      const orderByKey = new Map(docsTableCellOrder(table).map(item => [`${item.row}:${item.column}`, item.index]))
      let caretCellIndex
      selectEdit = async (index, edit) => {
        const target = targets[index]
        const targetIndex = target ? orderByKey.get(`${target.row}:${target.column}`) : undefined
        if (targetIndex === undefined) {
          caretCellIndex = undefined
          return false
        }
        try {
          if (caretCellIndex === undefined) {
            const chosen = await docsTableSelectAnchor(context, anchorCandidates)
            caretCellIndex = chosen.candidate.index
          } else {
            await docsFocusDocument(context, 'table-format-focus')
          }
          const steps = targetIndex - caretCellIndex
          if (steps !== 0) await docsStepTableCells(context, steps, 'table-format')
          await docsWaitDocumentSelection(context, 'table-format-tab-select', edit.text, 800)
          caretCellIndex = targetIndex
          return true
        } catch (error) {
          caretCellIndex = undefined
          if (error?.code === 'DOCS_SELECTION_NOT_RESTORED' || error?.code === 'DOCS_TABLE_SELECTION_MISMATCH') {
            return false
          }
          throw error
        }
      }
    }
  }
  if (!plannedBg) {
    const result = await timeDocsStage(context, 'textFormatMs', () => docsFormatManyFlow(context, edits, { baselineHtml, selectEdit, maxEdits: 200 }))
    Object.assign(result.docs, { tableAction: 'format', tableIndex: table.index, targets })
    return result
  }
  const textPass = await timeDocsStage(context, 'textFormatMs', () => docsFormatManyFlow(context, edits, { baselineHtml, selectEdit, maxEdits: 200, skipFinish: true }))
  const textDocs = textPass.docs
  const textResults = textDocs.results.map(item => ({ ...item, phase: 'text' }))
  if ((textDocs.status !== 'completed' && textDocs.status !== 'already_applied') || textDocs.failure) {
    const bgUnattempted = plannedBg.edits.map((edit, index) => ({
      index,
      row: edit.row,
      column: edit.column,
      value: edit.value,
      phase: 'cell_background',
      status: 'unattempted',
    }))
    const totalEdits = textDocs.editCount + plannedBg.edits.length
    let tables
    try {
      const latestBlocks = textPass.verifiedHtml ? parseDocStructure(textPass.verifiedHtml) : baseline
      tables = [publicDocsTable(selectDocsTable(latestBlocks, args.table))]
    } catch {}
    return docsTableResult(context, {
      tableAction: 'format',
      tableIndex: table.index,
      targets: [...targets, ...plannedBg.targets],
      status: textDocs.status,
      editCount: totalEdits,
      attemptedCount: textDocs.attemptedCount,
      verifiedCount: textDocs.verifiedCount,
      appliedCount: textDocs.appliedCount,
      alreadyAppliedCount: textDocs.alreadyAppliedCount,
      remainingCount: totalEdits - textDocs.verifiedCount,
      fontAdded: textDocs.fontAdded,
      results: [...textResults, ...bgUnattempted],
      verifiedBy: textDocs.verifiedBy,
      ...textDocs.failure ? { failure: textDocs.failure } : {},
    }, tables)
  }
  const bgPass = await timeDocsStage(
    context,
    'cellBackgroundMs',
    () => docsTableCellBackgroundFlow(context, { ...args, edits: backgroundEdits }, {
      skipFinish: true,
      baselineHtml: textPass.verifiedHtml ?? baselineHtml,
    }),
  )
  const bgDocs = bgPass.docs
  const totalEdits = textDocs.editCount + bgDocs.editCount
  const verifiedCount = textDocs.verifiedCount + bgDocs.verifiedCount
  const status = !bgDocs.failure ? 'completed' : verifiedCount > 0 ? 'partial' : 'failed'
  return docsTableResult(context, {
    tableAction: 'format',
    tableIndex: table.index,
    targets: [...targets, ...(bgDocs.targets ?? [])],
    status,
    editCount: totalEdits,
    attemptedCount: textDocs.attemptedCount + bgDocs.attemptedCount,
    verifiedCount,
    appliedCount: textDocs.appliedCount + bgDocs.appliedCount,
    alreadyAppliedCount: textDocs.alreadyAppliedCount + bgDocs.alreadyAppliedCount,
    remainingCount: totalEdits - verifiedCount,
    fontAdded: textDocs.fontAdded,
    results: [...textResults, ...bgDocs.results.map(item => ({ ...item, phase: 'cell_background' }))],
    verifiedBy: bgDocs.verifiedBy === 'export' || textDocs.verifiedBy === 'export' ? 'export' : textDocs.verifiedBy,
    ...bgDocs.failure ? { failure: bgDocs.failure } : {},
  }, bgPass.tables)
}

function docsTableCommand(request) {
  if (request.action === 'insert_rows') return request.position === 'before' ? 'Insert row above' : 'Insert row below'
  if (request.action === 'insert_columns') return request.position === 'before' ? 'Insert column left' : 'Insert column right'
  if (request.action === 'delete_rows') return 'Delete row'
  if (request.action === 'delete_columns') return 'Delete column'
  if (request.action === 'merge') return 'Merge cells'
  if (request.action === 'unmerge') return 'Unmerge cells'
  return 'Delete table'
}

function applyPredictedStructureOperation(predicted, tableSelector, operation) {
  const table = selectDocsTable(predicted, tableSelector)
  const emptyPredictedCell = () => ({
    text: '',
    paragraphs: [{ kind: 'para', style: 'P', text: '', marked: '', runs: [] }],
    rowspan: 1,
    colspan: 1,
    background: 'none',
  })
  if (operation.action === 'insert_rows') {
    const columns = table.rows[0].length
    const at = operation.position === 'before' ? operation.row - 1 : operation.row
    table.rows.splice(at, 0, Array.from({ length: columns }, emptyPredictedCell))
  } else if (operation.action === 'insert_columns') {
    const at = operation.position === 'before' ? operation.column - 1 : operation.column
    for (const row of table.rows) row.splice(at, 0, emptyPredictedCell())
  } else if (operation.action === 'delete_rows') {
    table.rows.splice(operation.rows[0] - 1, 1)
  } else if (operation.action === 'delete_columns') {
    const at = operation.columns[0] - 1
    for (const row of table.rows) row.splice(at, 1)
  } else if (operation.action === 'delete_table') {
    const idx = predicted.indexOf(table)
    if (idx >= 0) predicted.splice(idx, 1)
  }
}

function buildPartialStructureVerifySpec(request, executedCount) {
  if (request.action === 'insert_rows' || request.action === 'insert_columns') return { ...request, count: executedCount }
  if (request.action === 'delete_rows') return { action: 'delete_rows', rows: request.rows.slice(0, executedCount) }
  if (request.action === 'delete_columns') return { action: 'delete_columns', columns: request.columns.slice(0, executedCount) }
  return request
}

async function docsTableStructureFlow(context, args) {
  // Structural commands are positional: "Insert row below"/"Delete row"/merge
  // act on the caret's row/column. The anchor selection must be proven before
  // the collapse/extend keys and the menu command, or a still-restoring
  // selection from the previous step edits the wrong row (measured: an
  // insert-after-row-3 landed below row 1 and shifted the body).
  context.requireSelectionProof = true
  const baseline = parseDocStructure(await docsExport(context, 'table-structure-baseline', 'html', { allowCache: 'any', cacheSource: 'read' }))
  const initialTable = selectDocsTable(baseline, args.table)
  let predicted = structuredClone(baseline)
  let latest = baseline
  const request = docsTableStructureRequest(initialTable, args)
  const operations = []
  if (args.action === 'insert_rows' || args.action === 'insert_columns') {
    const key = args.action === 'insert_rows' ? 'row' : 'column'
    let reference = request[key]
    for (let index = 0; index < request.count; index += 1) {
      operations.push({ action: args.action, position: request.position, count: 1, [key]: reference })
      if (request.position === 'before') reference += 1
    }
  } else if (args.action === 'delete_rows') {
    for (const row of request.rows) operations.push({ action: args.action, rows: [row] })
  } else if (args.action === 'delete_columns') {
    for (const column of request.columns) operations.push({ action: args.action, columns: [column] })
  } else if (args.action === 'merge' || args.action === 'unmerge') {
    operations.push({ action: args.action, row: request.row, column: request.column, count: request.count })
  } else operations.push({ action: 'delete_table' })

  let executedUiCount = 0
  let completedCount = 0
  let failure
  for (const [index, operation] of operations.entries()) {
    context.attemptedCount = index + 1
    const mutationStart = context.tableMutationDispatches
    try {
      const table = selectDocsTable(predicted, args.table)
      const merging = operation.action === 'merge' || operation.action === 'unmerge'
      const kind = operation.action === 'insert_rows' || operation.action === 'delete_rows' ? 'row'
        : operation.action === 'insert_columns' || operation.action === 'delete_columns' ? 'column' : 'table'
      const targetIndex = operation.row ?? operation.column ?? operation.rows?.[0] ?? operation.columns?.[0]
      if (merging) {
        await docsTableSelectPlan(context, docsTableCellPlan(predicted, table, operation.row, operation.column))
      } else {
        await docsTableSelectAnchor(context, docsTableAnchorCandidates(predicted, table, kind, targetIndex))
      }
      if (operation.action === 'merge') {
        // Collapse the proven cell-text selection to the cell end FIRST, then
        // extend across the boundary. Shift+Right on a text selection traverses
        // characters, not cells (measured live: two presses left "Merge cells"
        // disabled; collapse + two presses selects exactly two cells and enables
        // it). The collapse makes the extension independent of the cell text length.
        await docsKey(context, 'table-merge-collapse', KEY_SPECS.ArrowRight)
        await docsKey(context, 'table-merge-extend', KEY_SPECS.ArrowRight, MODIFIER_BITS.shift)
        await docsKey(context, 'table-merge-extend', KEY_SPECS.ArrowRight, MODIFIER_BITS.shift)
      } else {
        await docsKey(context, 'table-structure-collapse', KEY_SPECS.ArrowRight)
      }
      invalidateDocsExportCache(context.initialUrl)
      await docsMenuCommand(context, docsTableCommand({ ...request, ...operation }))
      executedUiCount += 1
      applyPredictedStructureOperation(predicted, args.table, operation)
    } catch (error) {
      failure = { index, code: error?.code ?? 'DOCS_TABLE_STRUCTURE_FAILED', message: error instanceof Error ? error.message : String(error), mutationPossible: context.tableMutationDispatches > mutationStart }
      break
    }
  }
  if (executedUiCount > 0 && (!failure || !DOCS_TABLE_ABORT_VERIFICATION_CODES.has(failure.code))) {
    const verifySpec = executedUiCount === operations.length ? request : buildPartialStructureVerifySpec(request, executedUiCount)
    try {
      const { html: verifiedHtml, blocks: actual, verification } = await docsTableVerifiedExport(context, 'table-structure-verify', candidate => {
        if (request.action === 'delete_table') return verifyDocsTableDelete(baseline, candidate, initialTable.index)
        if (request.action === 'merge') return verifyDocsTableMerge(baseline, candidate, initialTable.index, verifySpec)
        if (request.action === 'unmerge') return verifyDocsTableUnmerge(baseline, candidate, initialTable.index, verifySpec)
        return verifyDocsTableStructure(baseline, candidate, initialTable.index, verifySpec)
      })
      latest = actual
      if (verification.ok) {
        if (typeof verifiedHtml === 'string') {
          seedDocsExportCache(context.initialUrl, 'html', verifiedHtml, 'verify', context.driver.now())
        }
        completedCount = executedUiCount
      } else if (!failure) {
        failure = { index: Math.max(0, executedUiCount - 1), code: verification.code, message: verification.message, mutationPossible: true }
      }
    } catch (error) {
      if (!failure) {
        failure = { index: Math.max(0, executedUiCount - 1), code: error?.code ?? 'DOCS_TABLE_VERIFY_FAILED', message: error instanceof Error ? error.message : String(error), mutationPossible: true }
      }
    }
  }
  const status = !failure ? 'completed' : completedCount > 0 ? 'partial' : 'failed'
  let tables
  try { tables = [publicDocsTable(selectDocsTable(latest, args.table))] } catch { tables = [] }
  return docsTableResult(context, {
    tableAction: args.action,
    status,
    operationCount: operations.length,
    attemptedCount: context.attemptedCount ?? 0,
    completedCount,
    remainingCount: operations.length - completedCount,
    verifiedBy: 'export',
    ...failure ? { failure } : {},
  }, tables)
}

async function docsTableFlow(context, args) {
  if (args.action === 'read') return docsTableReadFlow(context, args)
  if (args.action === 'create') return docsTableCreateFlow(context, args)
  if (args.action === 'write') return docsTableWriteFlow(context, args)
  if (args.action === 'format') return docsTableFormatFlow(context, args)
  return docsTableStructureFlow(context, args)
}

async function docsTableLocked(settings, args, tab, driver) {
  const context = {
    settings,
    tab,
    driver,
    action: 'table',
    initialUrl: tab.url,
    deadline: driver.now() + DOCS_TABLE_DEADLINE_MS,
    deadlineMs: DOCS_TABLE_DEADLINE_MS,
    tableMutationDispatches: 0,
    attemptedCount: 0,
    mutationPossible: false,
  }
  let timer
  try {
    return await Promise.race([
      docsTableFlow(context, args),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(docsFailure('deadline', 'DOCS_DEADLINE', `The Docs table operation exceeded ${DOCS_TABLE_DEADLINE_MS / 1000}s`)), DOCS_TABLE_DEADLINE_MS)
      }),
    ])
  } catch (error) {
    if (args.action !== 'read' && error instanceof Error) {
      error.mutationPossible = context.tableMutationDispatches > 0
      const suffix = error.mutationPossible
        ? 'Docs table mutation state may be partial; inspect the document and do not retry the whole operation blindly'
        : 'no document mutation was sent'
      if (error.mutationPossible || !/no document mutation was sent/iu.test(error.message)) {
        const cleaned = error.message.replace(/\.\s*$/u, '')
        error.message = `${cleaned}; ${suffix}`
      }
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

export async function docsTable(settings, args, io = {}) {
  const isCreate = args?.action === 'create' || (args?.action === 'table' && args?.tableAction === 'create')
  const { osStage, osStaged, ...publicArgs } = isCreate && args && typeof args === 'object' && !Array.isArray(args)
    ? args
    : { osStage: undefined, osStaged: undefined, ...(args && typeof args === 'object' && !Array.isArray(args) ? args : {}) }
  const normalizedArgs = parseDocsTableArgs(isCreate ? publicArgs : args)
  const flowArgs = isCreate ? { ...normalizedArgs, osStage: osStage === true, osStaged: osStaged === true } : normalizedArgs
  const driver = docsDriver(io)
  let tab
  try {
    const windowId = await driver.getWindowId()
    tab = await driver.getActiveTab(windowId)
  } catch (error) {
    throw docsDriverError('validate-tab', 'DOCS_TAB_CHECK_FAILED', error)
  }
  if (tab?.id === undefined || !docsUrl(tab.url)) {
    throw docsFailure('validate-tab', 'DOCS_URL_UNSUPPORTED', 'The active tab must be an https://docs.google.com/document URL')
  }
  const previous = docsTabLocks.get(tab.id) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(() => docsTableLocked(settings, flowArgs, tab, driver))
  const gate = run.catch(() => {})
  docsTabLocks.set(tab.id, gate)
  try {
    return await run
  } finally {
    if (docsTabLocks.get(tab.id) === gate) docsTabLocks.delete(tab.id)
  }
}

function docsTextOccurrences(haystack, needle) {
  const source = String(haystack).toLowerCase()
  const wanted = String(needle).toLowerCase()
  return wanted ? source.split(wanted).length - 1 : 0
}

const DOCS_REPLACE_WAIT_MS = 8_000

// Set the Find and replace query and return the first counter Docs has
// recounted for it. Right after a query change the counter can still show the
// PREVIOUS query's result: a replacement baseline read then took "1 of 1" for
// text that did not exist yet, so landed replacements failed verification
// ("Expected 2 replacement matches, found 1 of 1"), and a uniqueness read could
// let a duplicated target through to Replace. See docsCounterSettled.
async function docsSettledReplaceQuery(context, stage, query, { checkTab = false } = {}) {
  const before = await docsProbe(context, stage, 'replace')
  const previous = before.open && before.findValue !== query ? before.match?.text : undefined
  await docsNativeText(context, stage, 'setReplaceFind', query)
  const settled = docsCounterSettled(previous)
  const end = Math.min(context.deadline, context.driver.now() + DOCS_REPLACE_WAIT_MS)
  let latest
  while (context.driver.now() < end) {
    if (checkTab) await docsCurrent(context, stage)
    latest = await docsProbe(context, stage, 'replace')
    if (settled(latest.open && latest.findValue === query ? latest.match?.text : undefined, context.driver.now())) return latest
    await context.driver.sleep(60)
  }
  throw docsFailure(stage, 'DOCS_WAIT_TIMEOUT', `Find and replace did not settle on a recounted counter for ${JSON.stringify(query.slice(0, 80))} (last ${latest?.match?.text ?? 'unknown'})`)
}

async function docsApplyReplacement(context, text, replacement, { keepDialogOpen = false } = {}) {
  const found = await docsSettledReplaceQuery(context, 'replace-query', text)
  if (found.match.total !== 1 || found.match.current !== 1) {
    throw docsFailure('replace-match', 'DOCS_MATCH_NOT_UNIQUE', `Expected normalized 1 of 1, found ${found.match.text}`)
  }
  let replacementBaseline = 0
  if (replacement) {
    const baseline = await docsSettledReplaceQuery(context, 'replacement-baseline', replacement)
    replacementBaseline = baseline.match.total
    const restored = await docsSettledReplaceQuery(context, 'replace-query-restore', text)
    if (restored.match.total !== 1 || restored.match.current !== 1) {
      throw docsFailure('replace-query-restore', 'DOCS_MATCH_NOT_UNIQUE', `Expected normalized 1 of 1 after restoring the query, found ${restored.match.text}`)
    }
  }
  await docsNativeText(context, 'replacement-value', 'setReplaceWith', replacement)
  const ready = await docsWait(context, 'replace-input', 'replace', {}, state => (
    state.findValue === text && state.replacementValue === replacement && state.match?.total === 1 && state.replace
  ), DOCS_REPLACE_WAIT_MS)
  await docsClick(context, 'replace-text', ready.replace)
  const expectedOldMatches = docsTextOccurrences(replacement, text)
  const expectedNewMatches = replacementBaseline - docsTextOccurrences(text, replacement) + 1
  if (replacement && expectedNewMatches < 0) {
    throw docsFailure('verify-replacement', 'DOCS_COUNTER_MISMATCH', 'The replacement counter baseline became inconsistent')
  }
  const verified = await docsWait(context, 'verify-replacement', 'replace', {}, state => (
    (state.findValue === text && state.match?.total === expectedOldMatches)
      || (replacement && state.findValue === replacement && state.match?.total === expectedNewMatches)
  ), DOCS_REPLACE_WAIT_MS, { checkTab: true })
  if (!replacement) return { matchCount: 0 }
  const verifyQuery = async (query, expectedCount, kindLabel) => {
    if (keepDialogOpen) {
      const checked = await docsSettledReplaceQuery(context, 'verify-replacement', query, { checkTab: true })
      if (checked.match.total !== expectedCount) {
        throw docsFailure('verify-replacement', 'DOCS_VERIFY_FAILED', `Expected ${expectedCount} ${kindLabel} matches, found ${checked.match.text}`)
      }
      return checked.match.total
    }
    await docsCloseReplace(context)
    const checked = await docsOpenFind(context, query, { holdPrevious: true })
    if (checked.match.total !== expectedCount) {
      throw docsFailure('verify-replacement', 'DOCS_VERIFY_FAILED', `Expected ${expectedCount} ${kindLabel} matches, found ${checked.match.text}`)
    }
    await docsCloseFind(context, 'verify-replacement')
    return checked.match.total
  }
  if (verified.findValue === replacement) {
    if (expectedNewMatches !== replacementBaseline) return { matchCount: verified.match.total }
    await verifyQuery(text, expectedOldMatches, 'old-text')
    return { matchCount: expectedNewMatches }
  }
  return { matchCount: await verifyQuery(replacement, expectedNewMatches, 'replacement') }
}

async function docsOpenReplace(context) {
  const existing = await docsProbe(context, 'open-replace', 'replace')
  if (existing.open) return
  await docsKey(context, 'open-replace', { key: 'h', code: 'KeyH', keyCode: 72 }, MODIFIER_BITS.ctrl)
  try {
    await docsWait(context, 'open-replace', 'replace', {}, state => state.open && state.findEnabled && state.replacementEnabled, DOCS_REPLACE_WAIT_MS)
    return
  } catch (error) {
    if (error?.code !== 'DOCS_WAIT_TIMEOUT') throw error
    const edit = await docsProbe(context, 'open-replace-menu', 'editMenu')
    if (!edit.present || edit.disabled) throw error
    await docsClick(context, 'open-replace-menu', edit.point)
    const item = await docsWait(context, 'open-replace-menu', 'replaceMenuItem', {}, state => state.point && !state.disabled, DOCS_REPLACE_WAIT_MS)
    await docsClick(context, 'open-replace-menu', item.point)
    await docsWait(context, 'open-replace', 'replace', {}, state => state.open && state.findEnabled && state.replacementEnabled, DOCS_REPLACE_WAIT_MS)
  }
}

const DOCS_CLOSE_WAIT_MS = 30_000

async function docsCloseReplace(context) {
  const state = await docsProbe(context, 'close-replace', 'replace')
  if (!state.open) return
  if (state.close) await docsClick(context, 'close-replace', state.close)
  else await docsKey(context, 'close-replace', KEY_SPECS.Escape)
  await docsWait(context, 'close-replace', 'replace', {}, next => !next.open, DOCS_CLOSE_WAIT_MS)
}

async function docsReplaceTextFlow(context, text, replacement) {
  invalidateDocsExportCache(context.initialUrl)
  try {
    await docsOpenReplace(context)
    const applied = await docsApplyReplacement(context, text, replacement)
    await docsCloseReplace(context)
    return docsFinish(context, {
      status: replacement ? 'replaced_text' : 'removed_text',
      matchCount: applied.matchCount,
      verifiedBy: 'find-counter',
      ...replacement ? {} : { removedText: text },
    })
  } catch (error) {
    try { await docsCloseReplace(context) } catch {}
    throw error
  }
}

async function docsReplaceTextLocked(settings, args, tab, driver) {
  const context = {
    settings,
    tab,
    driver,
    action: 'replace_text',
    initialUrl: tab.url,
    deadline: driver.now() + DOCS_DEADLINE_MS,
  }
  let timer
  try {
    return await Promise.race([
      docsReplaceTextFlow(context, args.text, args.replacement),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(docsFailure('deadline', 'DOCS_DEADLINE', `The Docs operation exceeded ${DOCS_DEADLINE_MS / 1000}s`)), DOCS_DEADLINE_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export async function docsReplaceText(settings, args, io = {}) {
  if (args?.action !== 'replace_text') throw docsFailure('validate', 'BAD_DOCS_ACTION', 'docs action must be replace_text')
  if (typeof args.text !== 'string' || args.text.trim().length === 0 || args.text.length > 1000) {
    throw docsFailure('validate', 'BAD_DOCS_TEXT', 'text must be a non-empty string of at most 1000 characters')
  }
  if (typeof args.replacement !== 'string' || args.replacement.length > 1000) {
    throw docsFailure('validate', 'BAD_DOCS_REPLACEMENT', 'replacement must be a string of at most 1000 characters')
  }
  if (args.replacement === args.text) throw docsFailure('validate', 'BAD_DOCS_REPLACEMENT', 'replacement must differ from text')
  const driver = docsDriver(io)
  let tab
  try {
    const windowId = await driver.getWindowId()
    tab = await driver.getActiveTab(windowId)
  } catch (error) {
    throw docsDriverError('validate-tab', 'DOCS_TAB_CHECK_FAILED', error)
  }
  if (tab?.id === undefined || !docsUrl(tab.url)) {
    throw docsFailure('validate-tab', 'DOCS_URL_UNSUPPORTED', 'The active tab must be an https://docs.google.com/document URL')
  }
  const previous = docsTabLocks.get(tab.id) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(() => docsReplaceTextLocked(settings, args, tab, driver))
  const gate = run.catch(() => {})
  docsTabLocks.set(tab.id, gate)
  try {
    return await run
  } finally {
    if (docsTabLocks.get(tab.id) === gate) docsTabLocks.delete(tab.id)
  }
}

const DOCS_REPLACE_MANY_MAX_EDITS = 200
const DOCS_REPLACE_MANY_DEADLINE_MS = 600_000

async function docsReplaceManyFlow(context, edits) {
  invalidateDocsExportCache(context.initialUrl)
  const results = []
  let appliedCount = 0
  try {
    await docsOpenReplace(context)
    let failure
    for (const [index, edit] of edits.entries()) {
      let applied
      try {
        applied = await docsApplyReplacement(context, edit.text, edit.replacement, { keepDialogOpen: true })
      } catch (error) {
        if (error?.code !== 'DOCS_MATCH_NOT_UNIQUE') throw error
        failure = {
          index,
          text: edit.text,
          code: error.code,
          stage: error.stage,
          message: error.message,
        }
        results.push({ index, status: 'failed', code: error.code })
        break
      }
      appliedCount += 1
      results.push({
        index,
        status: edit.replacement ? 'replaced_text' : 'removed_text',
        matchCount: applied.matchCount,
      })
    }
    await docsCloseReplace(context)
    const status = failure ? appliedCount > 0 ? 'partial' : 'failed' : 'completed'
    return await docsFinish(context, {
      status,
      editCount: edits.length,
      appliedCount,
      remainingCount: edits.length - results.length,
      verifiedBy: 'find-counter',
      results,
      ...failure ? { failure } : {},
    })
  } catch (error) {
    try { await docsCloseReplace(context) } catch {}
    if (appliedCount > 0 && error instanceof Error) {
      error.message += `; ${appliedCount} earlier edit${appliedCount === 1 ? ' was' : 's were'} applied before this failure`
    }
    throw error
  }
}

async function docsReplaceManyLocked(settings, args, tab, driver) {
  const context = {
    settings,
    tab,
    driver,
    action: 'replace_many',
    initialUrl: tab.url,
    deadline: driver.now() + DOCS_REPLACE_MANY_DEADLINE_MS,
  }
  let timer
  try {
    return await Promise.race([
      docsReplaceManyFlow(context, args.edits),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(docsFailure('deadline', 'DOCS_DEADLINE', `The Docs batch operation exceeded ${DOCS_REPLACE_MANY_DEADLINE_MS / 1000}s`)), DOCS_REPLACE_MANY_DEADLINE_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export async function docsReplaceMany(settings, args, io = {}) {
  if (args?.action !== 'replace_many') throw docsFailure('validate', 'BAD_DOCS_ACTION', 'docs action must be replace_many')
  if (!Array.isArray(args.edits) || args.edits.length === 0 || args.edits.length > DOCS_REPLACE_MANY_MAX_EDITS) {
    throw docsFailure('validate', 'BAD_DOCS_EDITS', `edits must be an array of 1 to ${DOCS_REPLACE_MANY_MAX_EDITS} replacement objects`)
  }
  for (const [index, edit] of args.edits.entries()) {
    if (!edit || typeof edit !== 'object' || Array.isArray(edit)) {
      throw docsFailure('validate', 'BAD_DOCS_EDITS', `edits[${index}] must be an object`)
    }
    if (typeof edit.text !== 'string' || edit.text.trim().length === 0 || edit.text.length > 1000) {
      throw docsFailure('validate', 'BAD_DOCS_TEXT', `edits[${index}].text must be a non-empty string of at most 1000 characters`)
    }
    if (typeof edit.replacement !== 'string' || edit.replacement.length > 1000) {
      throw docsFailure('validate', 'BAD_DOCS_REPLACEMENT', `edits[${index}].replacement must be a string of at most 1000 characters`)
    }
    if (edit.replacement === edit.text) throw docsFailure('validate', 'BAD_DOCS_REPLACEMENT', `edits[${index}] replacement must differ from text`)
  }
  const driver = docsDriver(io)
  let tab
  try {
    const windowId = await driver.getWindowId()
    tab = await driver.getActiveTab(windowId)
  } catch (error) {
    throw docsDriverError('validate-tab', 'DOCS_TAB_CHECK_FAILED', error)
  }
  if (tab?.id === undefined || !docsUrl(tab.url)) {
    throw docsFailure('validate-tab', 'DOCS_URL_UNSUPPORTED', 'The active tab must be an https://docs.google.com/document URL')
  }
  const previous = docsTabLocks.get(tab.id) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(() => docsReplaceManyLocked(settings, args, tab, driver))
  const gate = run.catch(() => {})
  docsTabLocks.set(tab.id, gate)
  try {
    return await run
  } finally {
    if (docsTabLocks.get(tab.id) === gate) docsTabLocks.delete(tab.id)
  }
}

function workspaceDriverBase(io, { defaultFetchExport, defaultInvalidateCache, defaultSeedCache, overrides = {} } = {}) {
  const base = docsDriver(io)
  return {
    ...base,
    fetchExport: overrides.fetchExport ?? ((io.driver ?? io).fetchExport ?? defaultFetchExport),
    invalidateExportCache: overrides.invalidateExportCache ?? ((io.driver ?? io).invalidateExportCache ?? defaultInvalidateCache),
    seedExportCache: overrides.seedExportCache ?? ((io.driver ?? io).seedExportCache ?? defaultSeedCache),
    invalidateCaches: overrides.invalidateCaches ?? (url => {
      invalidateDocsExportCache(url)
      invalidateSheetsExportCache(url)
    }),
    invalidateCanvasImageBases,
    tabSummary,
    assertCommandActive,
    isMac: (io.driver ?? io).isMac ?? (() => isMacPlatform()),
    makeError: (stage, code, message, mutationPossible = false) => {
      const error = new BrowserError(code, `[${stage}] ${message}`)
      error.stage = stage
      error.mutationPossible = mutationPossible
      return error
    },
    ...overrides,
  }
}

function googleDriver(io = {}, overrides = {}) {
  return workspaceDriverBase(io, { overrides })
}

function sheetsDriver(io = {}, overrides = {}) {
  return workspaceDriverBase(io, {
    defaultFetchExport: sheetsFetchExport,
    defaultInvalidateCache: invalidateSheetsExportCache,
    defaultSeedCache: seedSheetsExportCache,
    overrides,
  })
}

export async function docsRename(settings, args, io = {}) {
  return runGoogleRename(settings, args, googleDriver(io, {
    errorPrefix: 'DOCS',
    resultOp: 'docs',
    allowedApps: ['docs'],
    tabLocks: docsTabLocks,
    deadlineMs: DOCS_DEADLINE_MS,
  }))
}

export async function googleRename(settings, args, io = {}) {
  return runGoogleRename(normalizeSettings(settings), args, googleDriver(io))
}

export async function sheetsEditCell(settings, args, io = {}) {
  return runSheetsEditCell(normalizeSettings(settings), args, sheetsDriver(io))
}

export async function sheetsRead(settings, args, io = {}) {
  return runSheetsRead(normalizeSettings(settings), args, sheetsDriver(io))
}

export async function sheetsWriteRange(settings, args, io = {}) {
  return runSheetsWriteRange(normalizeSettings(settings), args, sheetsDriver(io))
}

export async function sheetsFormat(settings, args, io = {}) {
  return runSheetsFormat(normalizeSettings(settings), args, sheetsDriver(io))
}

export async function sheetsStructure(settings, args, io = {}) {
  return runSheetsStructure(normalizeSettings(settings), args, sheetsDriver(io))
}

export async function sheetsFindReplace(settings, args, io = {}) {
  return runSheetsFindReplace(normalizeSettings(settings), args, sheetsDriver(io))
}

function docsPageSetupMatches(state, args) {
  if (!state.open) return false
  if (args.paper_size !== undefined && !state.paperSize.includes(args.paper_size)) return false
  if (args.orientation !== undefined && state[args.orientation] !== true) return false
  for (const side of ['Top', 'Bottom', 'Left', 'Right']) {
    const wanted = args.margins?.[side]
    if (wanted !== undefined && Number(state.margins[side]?.value) !== wanted) return false
  }
  return true
}

const DOCS_PAGE_SETUP_WAIT_MS = 6_000
const DOCS_PAGE_SETUP_DIALOG_WAIT_MS = 2_000

async function docsOpenPageSetupViaMenuSearch(context) {
  try {
    await docsKey(context, 'page-setup-menu-search', KEY_SPECS.Slash, MODIFIER_BITS.alt)
    await docsWait(context, 'page-setup-menu-search', 'menuSearch', {}, current => current.present && current.enabled && current.focused, 1_200)
    await docsNativeText(context, 'page-setup-menu-query', 'setMenuSearch', 'Page setup')
    await docsWait(context, 'page-setup-menu-query', 'menuSearch', {}, current => current.focused && current.value === 'Page setup', 1_200)
    const item = await docsWait(context, 'page-setup-menu-item', 'tableMenuItem', { name: 'Page setup' }, current => current.present && !current.disabled && current.point, 1_500)
    await docsClick(context, 'page-setup-menu-open', item.point)
    return await docsWait(context, 'page-setup-dialog', 'pageSetup', {}, current => current.open, 3_000)
  } catch {
    try { await docsKey(context, 'page-setup-menu-dismiss', KEY_SPECS.Escape) } catch {}
    return undefined
  }
}

async function docsPageSetupFlow(context, args) {
  invalidateDocsExportCache(context.initialUrl)
  let state = await docsProbe(context, 'page-setup-resume', 'pageSetup')
  if (!state.open) {
    try {
      const file = await docsWait(context, 'page-setup-file', 'fileMenu', {}, current => current.present && !current.disabled && current.point, DOCS_PAGE_SETUP_WAIT_MS)
      await docsClick(context, 'page-setup-file', file.point)
      const item = await docsWait(context, 'page-setup-open', 'pageSetupMenuItem', {}, current => current.present && !current.disabled && current.point, DOCS_PAGE_SETUP_WAIT_MS)
      await docsClick(context, 'page-setup-open', item.point)
      try {
        state = await docsWait(context, 'page-setup-dialog', 'pageSetup', {}, current => current.open, DOCS_PAGE_SETUP_DIALOG_WAIT_MS)
      } catch (dialogError) {
        if (dialogError?.code === 'DOCS_WAIT_TIMEOUT') {
          try {
            const latest = await docsProbe(context, 'page-setup-cleanup-check', 'pageSetup')
            if (!latest.open) await docsKey(context, 'page-setup-dismiss', KEY_SPECS.Escape)
          } catch {}
          const fallbackState = await docsOpenPageSetupViaMenuSearch(context)
          if (fallbackState?.open === true) {
            state = fallbackState
          } else {
            throw dialogError
          }
        } else {
          throw dialogError
        }
      }
    } catch (error) {
      if (error && typeof error === 'object' && error.mutationPossible === undefined) {
        error.mutationPossible = false
      }
      try {
        const latest = await docsProbe(context, 'page-setup-cleanup-check', 'pageSetup')
        if (!latest.open) await docsKey(context, 'page-setup-dismiss', KEY_SPECS.Escape)
      } catch {}
      throw error
    }
  }
  if (args.paper_size !== undefined && !state.paperSize.includes(args.paper_size)) {
    await docsClick(context, 'page-setup-paper-open', state.paperPoint)
    const row = await docsWait(context, 'page-setup-paper', 'pagePaperMenu', {}, current => current.point)
    await docsClick(context, 'page-setup-paper', row.point)
    state = await docsWait(context, 'page-setup-paper-verify', 'pageSetup', {}, current => current.open && current.paperSize.includes(args.paper_size))
  }
  if (args.orientation !== undefined && state[args.orientation] !== true) {
    const point = args.orientation === 'portrait' ? state.portraitPoint : state.landscapePoint
    await docsClick(context, 'page-setup-orientation', point)
    state = await docsWait(context, 'page-setup-orientation-verify', 'pageSetup', {}, current => current.open && current[args.orientation] === true)
  }
  for (const side of ['Top', 'Bottom', 'Left', 'Right']) {
    const wanted = args.margins?.[side]
    if (wanted === undefined || Number(state.margins[side].value) === wanted) continue
    const changed = await docsProbe(context, 'page-setup-margin', 'setPageMargin', { side, value: String(wanted) })
    if (!changed.readback) throw docsFailure('page-setup-margin', 'DOCS_QUERY_MISMATCH', `${side} margin did not retain ${wanted}`)
    state = await docsWait(context, 'page-setup-margin-verify', 'pageSetup', {}, current => current.open && Number(current.margins[side]?.value) === wanted)
  }
  state = await docsWait(context, 'page-setup-verify', 'pageSetup', {}, current => docsPageSetupMatches(current, args))
  await docsClick(context, 'page-setup-ok', state.okPoint)
  try {
    await docsWait(context, 'page-setup-close', 'pageSetup', {}, current => !current.open)
  } catch (error) {
    if (error?.code !== 'DOCS_WAIT_TIMEOUT') throw error
    const latest = await docsProbe(context, 'page-setup-close-recheck', 'pageSetup')
    if (latest.open) {
      await docsClick(context, 'page-setup-ok-retry', latest.okPoint)
      await docsWait(context, 'page-setup-close', 'pageSetup', {}, current => !current.open)
    }
  }
  return docsFinish(context, {
    status: 'completed',
    ...args.paper_size !== undefined ? { paperSize: args.paper_size } : {},
    ...args.orientation !== undefined ? { orientation: args.orientation } : {},
    ...args.margins !== undefined ? { margins: args.margins } : {},
    verifiedBy: 'page-setup-dialog',
  })
}

async function docsPageSetupLocked(settings, args, tab, driver) {
  const context = {
    settings,
    tab,
    driver,
    action: 'page_setup',
    initialUrl: tab.url,
    deadline: driver.now() + DOCS_DEADLINE_MS,
  }
  let timer
  try {
    return await Promise.race([
      docsPageSetupFlow(context, args),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(docsFailure('deadline', 'DOCS_DEADLINE', `The Docs operation exceeded ${DOCS_DEADLINE_MS / 1000}s`)), DOCS_DEADLINE_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export async function docsPageSetup(settings, args, io = {}) {
  if (args?.action !== 'page_setup') throw docsFailure('validate', 'BAD_DOCS_ACTION', 'docs action must be page_setup')
  const allowed = new Set(['action', 'paper_size', 'orientation', 'margins'])
  if (Object.keys(args).some(key => !allowed.has(key))) throw docsFailure('validate', 'BAD_DOCS_PAGE_SETUP', 'unknown Docs page setup argument')
  if (args.paper_size === undefined && args.orientation === undefined && args.margins === undefined) {
    throw docsFailure('validate', 'BAD_DOCS_PAGE_SETUP', 'page setup requires paper_size, orientation, or margins')
  }
  if (args.paper_size !== undefined && args.paper_size !== 'Letter') throw docsFailure('validate', 'BAD_DOCS_PAGE_SETUP', 'paper_size must be Letter')
  if (args.orientation !== undefined && !['portrait', 'landscape'].includes(args.orientation)) {
    throw docsFailure('validate', 'BAD_DOCS_PAGE_SETUP', 'orientation must be portrait or landscape')
  }
  if (args.margins !== undefined) {
    if (!args.margins || typeof args.margins !== 'object' || Array.isArray(args.margins) || Object.keys(args.margins).length === 0
      || Object.keys(args.margins).some(key => !['Top', 'Bottom', 'Left', 'Right'].includes(key))) {
      throw docsFailure('validate', 'BAD_DOCS_PAGE_SETUP', 'margins must name at least one of Top, Bottom, Left, Right')
    }
    for (const value of Object.values(args.margins)) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 10) {
        throw docsFailure('validate', 'BAD_DOCS_PAGE_SETUP', 'margin values must be numbers from 0 to 10 inches')
      }
    }
  }
  const driver = docsDriver(io)
  let tab
  try {
    const windowId = await driver.getWindowId()
    tab = await driver.getActiveTab(windowId)
  } catch (error) {
    throw docsDriverError('validate-tab', 'DOCS_TAB_CHECK_FAILED', error)
  }
  if (tab?.id === undefined || !docsUrl(tab.url)) {
    throw docsFailure('validate-tab', 'DOCS_URL_UNSUPPORTED', 'The active tab must be an https://docs.google.com/document URL')
  }
  const previous = docsTabLocks.get(tab.id) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(() => docsPageSetupLocked(settings, args, tab, driver))
  const gate = run.catch(() => {})
  docsTabLocks.set(tab.id, gate)
  try {
    return await run
  } finally {
    if (docsTabLocks.get(tab.id) === gate) docsTabLocks.delete(tab.id)
  }
}

const BATCH_OPS = new Set(['click', 'click_at', 'drag', 'hover', 'select_option', 'type', 'press_key', 'scroll', 'wait_for', 'navigate', 'select'])
const BATCH_ACTION_FIELDS = [
  'changed', 'signals', 'clicked', 'drag', 'hovered', 'selected', 'selectedIndex',
  'typed', 'pressed', 'points', 'trusted', 'changedCount', 'offScreenCount', 'clickMs',
  'scroll', 'moved', 'wheel', 'requestedPixels', 'container', 'waited', 'navigated',
  'staleScroll', 'scrolledIntoView', 'reResolved', 'newText',
  'clicksCompleted', 'repeatRequested', 'repeatStoppedReason',
]
const BATCH_ARG_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u
/** Guard phases and the expectation are accepted on every batch action. */
const BATCH_GUARD_ARG_KEYS = ['before', 'after', 'expect']

/**
 * Argument keys one batch op accepts, so an unlisted key is refused before any
 * action runs instead of being silently dropped by the op. press_key and
 * wait_for reuse the lists their own parsers enforce; drag mirrors drag.js
 * `DRAG_KEYS` plus the coordinate keys `dragCoordinates` consumes before that
 * parser runs. `expect` stays listed everywhere because `parseOperationExpect`
 * already refuses it pre-dispatch for the ops that cannot measure it.
 * @param {string} op
 * @returns {string[]}
 */
export function batchOpArgKeys(op) {
  const own = {
    click: ['label', 'wait_enabled_ms', 'repeat', 'view'],
    click_at: ['x', 'y', 'points', 'space', 'view_id', 'settle_ms', 'view'],
    drag: [
      'label', 'ref', 'x', 'y', 'to_label', 'to_ref', 'to_x', 'to_y', 'dx', 'dy',
      'to_position', 'hold', 'hold_ms', 'settle_ms', 'space', 'view_id', 'view',
    ],
    hover: ['label', 'view'],
    select_option: ['label', 'option', 'view'],
    type: ['text', 'label', 'mode', 'submit', 'view'],
    press_key: PRESS_KEY_ARGS,
    scroll: ['direction', 'pages', 'amount_px', 'at_x', 'at_y', 'view'],
    wait_for: [...WAIT_CONDITION_FIELDS, 'view'],
    navigate: ['url', 'history', 'new_tab'],
    select: ['from', 'to', 'space', 'view_id', 'view'],
  }
  return [...new Set([...(own[op] ?? []), ...BATCH_GUARD_ARG_KEYS])]
}

function validateBatchArgKeys(value, index) {
  if (Array.isArray(value)) {
    for (const item of value) validateBatchArgKeys(item, index)
    return
  }
  if (!value || typeof value !== 'object') return
  for (const [key, nested] of Object.entries(value)) {
    if (!BATCH_ARG_KEY_PATTERN.test(key)) {
      throw new BrowserError('BAD_BATCH', `action ${index + 1} args contains malformed key ${JSON.stringify(key)}; no actions ran`)
    }
    validateBatchArgKeys(nested, index)
  }
}

export function batchLabelPreflightProbe(localIds) {
  const state = globalThis.__crazyagent
  return localIds.map(localId => {
    const element = state?.byId?.get(localId)
    return {
      localId,
      status: !element ? 'unknown' : element.isConnected !== true ? 'detached' : 'attached',
    }
  })
}

function batchPreflightFailure(reference, status, cause) {
  const detail = cause
    ? `could not be checked (${cause instanceof Error ? cause.message : String(cause)})`
    : status === 'invalid' ? 'is not a positive integer label' : `is ${status}`
  const error = new BrowserError(
    'BATCH_PRECONDITION_FAILED',
    `Batch action ${reference.index} ${reference.op} ${reference.key} ${JSON.stringify(reference.value)} ${detail}; no actions ran. Use a current label, or put a before wait guard on a step whose control appears dynamically.`,
  )
  error.attempted = false
  error.mutationPossible = false
  return error
}

function batchActionLabelReferences(action) {
  const references = []
  for (const key of ['label', 'ref', 'to_label', 'to_ref']) {
    if (!Object.hasOwn(action.args, key)) continue
    const raw = action.args[key]
    const value = (key === 'ref' || key === 'to_ref') && typeof raw === 'string' && /^e?[1-9]\d*$/u.test(raw)
      ? Number(raw.startsWith('e') ? raw.slice(1) : raw)
      : raw
    references.push({ key, value: raw, label: value })
  }
  return references
}

function assertDynamicBatchLabelBindings(tab, action, references, previousTargets, waited, currentLabels) {
  const wanted = String(action.before?.conditions?.text ?? '').replace(/\s+/gu, ' ').trim().toLowerCase()
  const candidates = wanted
    ? currentLabels.filter(label => String(label.text ?? '').replace(/\s+/gu, ' ').trim().toLowerCase().includes(wanted))
    : []
  for (const reference of references) {
    if (previousTargets.has(reference)) continue
    if (resolveLabelTarget(tab, reference.label) === undefined) continue
    if (candidates.length === 1 && candidates[0].id === reference.label) continue
    throw batchGuardError('before', waited, new BrowserError(
      'UNKNOWN_LABEL',
      `Dynamic ${reference.key} ${JSON.stringify(reference.value)} did not resolve to one current label uniquely identified by before.text ${JSON.stringify(action.before?.conditions?.text ?? '')}; found ${candidates.length} matching current label(s). No input was dispatched for this step.`,
    ))
  }
}

async function assertBatchLabelsCurrent(tab, preparedActions, signal) {
  const references = []
  const dynamicReferences = []
  for (const [position, action] of preparedActions.entries()) {
    if (action.before !== undefined) {
      action.dynamicLabelReferences = batchActionLabelReferences(action)
      action.dynamicLabelKnown = new Set()
      for (const reference of action.dynamicLabelReferences) {
        const target = resolveLabelTarget(tab, reference.label)
        if (target && Number.isSafeInteger(target.frameId) && Number.isSafeInteger(target.localId)) {
          dynamicReferences.push({ reference, target, known: action.dynamicLabelKnown })
        }
      }
      continue
    }
    references.push(...batchActionLabelReferences(action).map(reference => ({ ...reference, index: position + 1, op: action.op })))
  }
  const dynamicFrames = new Map()
  for (const item of dynamicReferences) {
    const entries = dynamicFrames.get(item.target.frameId) ?? []
    entries.push(item)
    dynamicFrames.set(item.target.frameId, entries)
  }
  for (const [frameId, entries] of dynamicFrames) {
    let results
    try {
      results = await runInFrame(tab.id, frameId, batchLabelPreflightProbe, [[...new Set(entries.map(item => item.target.localId))]], 2_000)
    } catch {
      continue
    }
    const statuses = new Map((Array.isArray(results) ? results : []).map(result => [result.localId, result.status]))
    for (const item of entries) {
      if (statuses.get(item.target.localId) === 'attached') item.known.add(item.reference)
    }
  }
  if (references.length === 0) return
  const targets = new Map()
  for (const reference of references) {
    assertCommandActive(signal)
    if (!Number.isSafeInteger(reference.label) || reference.label <= 0) throw batchPreflightFailure(reference, 'invalid')
    const target = resolveLabelTarget(tab, reference.label)
    if (!target) throw batchPreflightFailure(reference, 'unknown')
    reference.target = target
    targets.set(reference.label, target)
  }
  const frames = new Map()
  for (const target of targets.values()) {
    if (!Number.isSafeInteger(target.frameId) || !Number.isSafeInteger(target.localId)) {
      const reference = references.find(item => item.target === target)
      throw batchPreflightFailure(reference, 'unknown')
    }
    const ids = frames.get(target.frameId) ?? []
    ids.push(target.localId)
    frames.set(target.frameId, ids)
  }
  const checked = new Map()
  for (const [frameId, localIds] of frames) {
    assertCommandActive(signal)
    let results
    try {
      results = await runInFrame(tab.id, frameId, batchLabelPreflightProbe, [[...new Set(localIds)]], 2_000)
    } catch (error) {
      const reference = references.find(item => item.target.frameId === frameId)
      throw batchPreflightFailure(reference, 'unavailable', error)
    }
    for (const result of Array.isArray(results) ? results : []) checked.set(`${frameId}:${result.localId}`, result.status)
  }
  for (const reference of references) {
    const status = checked.get(`${reference.target.frameId}:${reference.target.localId}`)
    if (status !== 'attached') throw batchPreflightFailure(reference, status ?? 'unknown')
  }
}

/**
 * Run several already-validated actions in order with ONE final view.
 * Inner actions run at batchDepth > 0 and therefore skip their own view.
 * @param {import('./protocol.js').Settings} settings
 * @param {Record<string, any>} args
 */
async function batch(settings, args) {
  const started = performance.now()
  const rawActions = args?.actions
  if (!Array.isArray(rawActions) || rawActions.length === 0 || rawActions.length > 20) {
    throw new BrowserError('BAD_BATCH', 'actions must be an array of 1 to 20 action objects')
  }
  const initialTab = await getActiveTab(await getWindowId())
  const batchBeforeView = actionBeforeView(initialTab)
  const preparedActions = []
  for (const [index, action] of rawActions.entries()) {
    if (!action || typeof action !== 'object' || Array.isArray(action)) {
      throw new BrowserError('BAD_BATCH', `action ${index + 1} must be an object`)
    }
    const op = action.op
    if (typeof op !== 'string' || !BATCH_OPS.has(op)) {
      throw new BrowserError('BAD_BATCH', `action ${index + 1} has unsupported op ${JSON.stringify(op)}; allowed: ${[...BATCH_OPS].join(', ')}`)
    }
    if (action.args !== undefined && (typeof action.args !== 'object' || action.args === null || Array.isArray(action.args))) {
      throw new BrowserError('BAD_BATCH', `action ${index + 1} args must be an object`)
    }
    validateBatchArgKeys(action.args ?? {}, index)
    const unknown = unknownArgumentMessage(`action ${index + 1} ${op}`, action.args ?? {}, batchOpArgKeys(op))
    if (unknown) throw new BrowserError('BAD_BATCH', `${unknown}; no actions ran`)
    const prepared = { op, args: { ...(action.args ?? {}) } }
    for (const phase of ['before', 'after']) {
      if (prepared.args[phase] === undefined) continue
      prepared[phase] = parseBatchGuardArgs(prepared.args[phase], index, phase)
      delete prepared.args[phase]
    }
    const expectation = parseOperationExpect(op, prepared.args.expect, initialTab.url, { batch: true, path: `actions[${index}].expect` })
    if (expectation !== undefined) {
      prepared.args.expect = expectation
      prepared.expect = expectation
    }
    preparedActions.push(prepared)
  }
  assertBatchExpectSequence(preparedActions)
  const stopOnError = args.stop_on_error !== false
  const canvasError = canvasBatchError(
    initialTab.url ?? '',
    preparedActions,
    label => resolveLabelTarget(initialTab, label),
    { stopOnError },
  )
  if (canvasError) throw new BrowserError(canvasError.code, canvasError.message)
  await assertBatchLabelsCurrent(initialTab, preparedActions, settings.signal)
  const requestedView = actionViewForTab(initialTab, parseViewArg(args, 'full'))
  /** @type {Array<Record<string, any>>} */
  const actions = []
  let ok = true
  let failedIndex
  let stoppedEarly = false
  const actionsStarted = performance.now()
  batchDepth += 1
  try {
    for (const [index, action] of preparedActions.entries()) {
      assertCommandActive(settings.signal)
      const guarded = action.before !== undefined || action.after !== undefined
      const item = {
        index: index + 1,
        op: action.op,
        ok: false,
        ...(guarded ? { attempted: false, mutationPossible: false } : {}),
        ...(action.expect ? { expect: action.expect } : {}),
      }
      let inner
      let inputRan = false
      try {
        if (action.before) {
          item.before = await waitForBatchGuard(action.before, 'before')
          if (['label', 'ref', 'to_label', 'to_ref'].some(key => Object.hasOwn(action.args, key))) {
            const currentTab = await getActiveTab(await getWindowId())
            const references = action.dynamicLabelReferences ?? batchActionLabelReferences(action)
            const previousTargets = action.dynamicLabelKnown ?? new Set(references.filter(reference => resolveLabelTarget(currentTab, reference.label) !== undefined))
            const labelled = await labelAllFrames(currentTab.id, LABEL_LIMIT)
            assertDynamicBatchLabelBindings(currentTab, action, references, previousTargets, item.before, labelled.labels)
          }
        }
        assertCommandActive(settings.signal)
        inner = await executeOperationUnchecked(action.op, action.args, settings)
        inputRan = true
        if (guarded) {
          item.attempted = true
          item.mutationPossible = true
        }
        for (const field of BATCH_ACTION_FIELDS) {
          if (inner && inner[field] !== undefined) item[field] = inner[field]
        }
        if (inner?._actionEvidence) item._actionEvidence = inner._actionEvidence
        if (inner?.expect) item.expect = inner.expect
        if (action.after) item.after = await waitForBatchGuard(action.after, 'after')
        item.ok = true
        Object.assign(item, finalizeActionEvidence(item, item.expect))
        actions.push(item)
      } catch (error) {
        if (error?.code === 'COMMAND_ABORTED') throw error
        const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'BATCH_ACTION_FAILED'
        const message = error instanceof Error ? error.message : String(error)
        const guard = error?.batchGuard
        if (guard?.waited) item[guard.phase] = guard.waited
        // A pre-input refusal (STALE_VIEW, AMBIGUOUS_VIEW, NO_VIEW,
        // UNKNOWN_LABEL, DETACHED, ...) proves no input was dispatched, so it
        // must not claim an attempt. An inner op that returned before a later
        // guard failed did run its input.
        const dispatched = inputRan || error?.mutationPossible === true || error?.dispatch !== undefined || code === 'DRAG_NO_EFFECT'
        item.attempted = dispatched
        item.mutationPossible = dispatched
        if (code === 'DRAG_NO_EFFECT' && (error?.source || error?.destination)) {
          item.drag = {
            status: 'unchanged',
            ...(error.source ? { source: error.source } : {}),
            ...(error.destination ? { destination: error.destination } : {}),
          }
        }
        item.error = { code, message }
        if (inner?._actionEvidence) item._actionEvidence = inner._actionEvidence
        Object.assign(item, finalizeActionEvidence(item, item.expect))
        actions.push(item)
        ok = false
        failedIndex = index + 1
        if (stopOnError || guard || code === 'DIALOG_PENDING') {
          stoppedEarly = true
          break
        }
      }
    }
  } finally {
    batchDepth -= 1
  }
  const finalListOrders = new Map()
  for (const [index, item] of actions.entries()) {
    const order = item.drag?.listOrder
    if (order?.containerId !== undefined) finalListOrders.set(`${order.frameId ?? 0}:${String(order.containerId)}`, index)
  }
  for (const [index, item] of actions.entries()) {
    const order = item.drag?.listOrder
    if (order?.containerId === undefined) continue
    if (finalListOrders.get(`${order.frameId ?? 0}:${String(order.containerId)}`) !== index) delete item.drag.listOrder
  }
  // A stopped batch must not capture another view or re-attach the debugger.
  assertCommandActive(settings.signal)
  const elapsedMs = Math.round(performance.now() - actionsStarted)
  const windowId = await getWindowId()
  const tab = await getActiveTab(windowId)
  // One bounded settle so the single final view does not photograph a navigation
  // the last action started or a CSS exit animation that is still fading. A
  // batch whose every action was refused before input has nothing to settle.
  const settle = actions.some(item => item.attempted !== false)
    ? await settleBeforeBatchView(tab, windowId)
    : { settled: false, waitedMs: 0, reason: 'no-input-dispatched' }
  assertCommandActive(settings.signal)
  await prepareDebuggerRunTab(tab.id).catch(() => {})
  const viewStarted = performance.now()
  const built = await buildBatchView(tab, settings, actionViewForTab(tab, requestedView))
  const viewMs = Math.round(performance.now() - viewStarted)
  const viewPayload = { ...built.payload }
  // The frozen batch payload flattens the view on the root but drops the
  // snapshot's own op/totalMs.
  delete viewPayload.op
  delete viewPayload.totalMs
  return {
    op: 'batch',
    view: built.mode,
    totalMs: Math.round(performance.now() - started),
    batch: {
      total: rawActions.length,
      executed: actions.length,
      succeeded: actions.filter(item => item.ok === true).length,
      ok,
      stoppedEarly,
      ...(failedIndex === undefined ? {} : { failedIndex }),
      elapsedMs,
      settle,
      viewMs,
    },
    actions,
    ...viewPayload,
    _actionEvidence: {
      beforeView: batchBeforeView,
      newText: actions.flatMap(item => Array.isArray(item.newText) ? item.newText : []),
    },
  }
}

/**
 * Clamp an optional model-requested page-side delay for a snapshot.
 * @param {unknown} value
 * @returns {number}
 */
function normalizeDelayMs(value) {
  const ms = Number(value)
  if (!Number.isFinite(ms)) return 0
  return Math.max(0, Math.min(5_000, Math.round(ms)))
}

export function parseDialogArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new BrowserError('BAD_DIALOG', 'dialog arguments must be an object')
  const unknownDialog = unknownArgumentMessage('dialog', args, ['action', 'prompt_text'])
  if (unknownDialog) throw new BrowserError('BAD_DIALOG', unknownDialog)
  if (args.action !== 'accept' && args.action !== 'dismiss') throw new BrowserError('BAD_DIALOG', "action must be 'accept' or 'dismiss'")
  if (args.prompt_text !== undefined && (args.action !== 'accept' || typeof args.prompt_text !== 'string' || args.prompt_text.length > 20_000)) {
    throw new BrowserError('BAD_DIALOG', 'prompt_text is optional text of at most 20000 characters and is valid only when accepting a prompt')
  }
  return { action: args.action, promptText: args.prompt_text }
}

async function resolveDialog(args) {
  const request = parseDialogArgs(args)
  const windowId = await getWindowId()
  const tab = await getActiveTab(windowId)
  const pending = dialogManager.pending(tab.id)
  if (!pending) throw new BrowserError('NO_DIALOG', 'There is no pending JavaScript dialog in the active tab')
  if (request.promptText !== undefined && pending.type !== 'prompt') {
    throw new BrowserError('BAD_DIALOG', 'prompt_text is valid only when the pending dialog is a prompt')
  }
  const resolved = await withDebugger(tab.id, () => dialogManager.resolve(tab.id, request.action, request.promptText))
  const current = await chrome.tabs.get(tab.id).catch(() => tab)
  return {
    op: 'dialog',
    view: 'none',
    screenshotSkipped: true,
    tab: tabSummary(current),
    dialog: resolved,
    capture: { status: 'skipped', reason: 'DIALOG_RESOLVED' },
  }
}

function assertDownloadApi() {
  if (!chrome.downloads?.search) {
    throw new BrowserError('DOWNLOAD_UNAVAILABLE', 'Chrome downloads access is unavailable. Reload the extension and allow the downloads permission.')
  }
}

async function waitForDownload(id, request) {
  const deadline = request.deadline ?? Date.now() + request.timeoutMs
  for (;;) {
    let item
    try {
      const items = await chrome.downloads.search({ id })
      item = items?.[0]
    } catch (error) {
      throw new BrowserError('DOWNLOAD_STATUS_FAILED', `Chrome could not inspect download ${id}: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!item) throw new BrowserError('DOWNLOAD_NOT_FOUND', `Chrome lost track of download ${id}; inspect the browser's download history before retrying.`)
    if (item.state === 'complete') {
      if (!pathInsideRoot(request.root, item.filename)) {
        throw new BrowserError('DOWNLOAD_OUTSIDE_FOLDER', `The browser saved the file outside the configured Downloads folder: ${item.filename}`)
      }
      const size = Number(item.fileSize)
      if (!Number.isSafeInteger(size) || size < 0) throw new BrowserError('DOWNLOAD_SIZE_UNKNOWN', `Chrome completed ${item.filename} but did not report a valid file size.`)
      return { path: item.filename, size, mime: item.mime ?? '', finalUrl: item.finalUrl ?? item.url ?? request.url }
    }
    if (item.state === 'interrupted') {
      throw new BrowserError('DOWNLOAD_INTERRUPTED', `Chrome interrupted the download${item.error ? ` (${item.error})` : ''}; no completed file was reported.`)
    }
    if (Date.now() >= deadline) {
      await chrome.downloads.cancel?.(id).catch(() => {})
      throw new BrowserError('DOWNLOAD_TIMEOUT', `The download did not complete within ${request.timeoutMs}ms and was cancelled; inspect Downloads before retrying.`)
    }
    await sleep(100)
  }
}

async function downloadToFolder(request) {
  assertDownloadApi()
  if (typeof chrome.downloads.download !== 'function') throw new BrowserError('DOWNLOAD_UNAVAILABLE', 'Chrome cannot start direct downloads in this extension context.')
  let id
  try {
    id = await chrome.downloads.download({
      url: request.url,
      saveAs: false,
      conflictAction: 'uniquify',
      ...(request.filename === undefined ? {} : { filename: request.filename }),
    })
  } catch (error) {
    throw new BrowserError('DOWNLOAD_START_FAILED', `Chrome could not start the download: ${error instanceof Error ? error.message : String(error)}`)
  }
  return waitForDownload(id, request)
}

async function downloadByClick(settings, label, request) {
  assertDownloadApi()
  if (!chrome.downloads.onCreated?.addListener) throw new BrowserError('DOWNLOAD_UNAVAILABLE', 'Chrome cannot observe downloads started by page controls.')
  const deadline = Date.now() + request.timeoutMs
  let created
  let multiple = false
  let notify
  const detected = new Promise(resolve => { notify = resolve })
  const listener = item => {
    if (created === undefined) {
      created = item
      notify(item)
    } else if (created.id !== item.id) {
      multiple = true
    }
  }
  chrome.downloads.onCreated.addListener(listener)
  try {
    const clickOutcome = click(settings, { label, view: 'none' }).then(
      value => ({ value }),
      error => ({ error }),
    )
    await Promise.race([clickOutcome, detected])
    const clicked = await clickOutcome
    if (created === undefined && Date.now() < deadline) {
      await Promise.race([detected, sleep(Math.max(0, deadline - Date.now()))])
    }
    if (created === undefined) {
      if (clicked.error) throw clicked.error
      throw new BrowserError('DOWNLOAD_NOT_STARTED', `No new Chrome download was reported within ${request.timeoutMs}ms. Use browser_downloads to inspect actual downloaded files before retrying.`)
    }
    if (multiple) throw new BrowserError('DOWNLOAD_AMBIGUOUS', 'The download control started multiple downloads; no single file was selected. Inspect browser_downloads and choose an exact filename.')
    const downloaded = await waitForDownload(created.id, { ...request, deadline })
    if (multiple) throw new BrowserError('DOWNLOAD_AMBIGUOUS', 'The download control started multiple downloads; no single file was selected. Inspect browser_downloads and choose an exact filename.')
    return downloaded
  } finally {
    chrome.downloads.onCreated.removeListener(listener)
  }
}

async function setFileInputByToken(tabId, token, path) {
  await withDebugger(tabId, async () => {
    let assignmentSent = false
    try {
      await chrome.debugger.sendCommand({ tabId }, 'DOM.enable')
      const document = await chrome.debugger.sendCommand({ tabId }, 'DOM.getDocument', { depth: -1, pierce: true })
      const matches = []
      const visit = node => {
        const attributes = Array.isArray(node?.attributes) ? node.attributes : []
        for (let index = 0; index + 1 < attributes.length; index += 2) {
          if (attributes[index] === 'data-crazyagent-upload' && attributes[index + 1] === token) matches.push(node)
        }
        for (const child of node?.children ?? []) visit(child)
        for (const shadow of node?.shadowRoots ?? []) visit(shadow)
        if (node?.contentDocument) visit(node.contentDocument)
        if (node?.templateContent) visit(node.templateContent)
      }
      visit(document.root)
      if (matches.length !== 1) throw new BrowserError('UPLOAD_STALE', `Expected one marked file input, found ${matches.length}; no file was assigned.`)
      const nodeId = matches[0].nodeId
      if (!Number.isSafeInteger(nodeId) || nodeId <= 0) throw new BrowserError('UPLOAD_STALE', 'Chrome did not return a usable file-input node; no file was assigned.')
      assignmentSent = true
      await chrome.debugger.sendCommand({ tabId }, 'DOM.setFileInputFiles', { files: [path], nodeId })
    } catch (error) {
      const failure = error instanceof BrowserError
        ? error
        : new BrowserError('UPLOAD_CDP_FAILED', `Chrome could not assign the file input: ${error instanceof Error ? error.message : String(error)}`)
      if (!assignmentSent) failure.mutationPossible = false
      throw failure
    }
  })
}

function filesDriver(settings) {
  return {
    getActiveTab: async () => getActiveTab(await getWindowId()),
    assertCapturable: async tab => assertCapturable(tab),
    runInAllFrames,
    runInFrame,
    resolveLabelTarget,
    tabSummary,
    download: downloadToFolder,
    downloadClick: ({ label, ...request }) => downloadByClick(settings, label, request),
    setFileInput: setFileInputByToken,
    actionView: async (tab, view, outcome) => buildActionView(tab, settings, actionViewForTab(tab, view), outcome),
  }
}

function tableDriver() {
  return {
    getActiveTab: async () => getActiveTab(await getWindowId()),
    assertCapturable: async tab => assertCapturable(tab),
    runInAllFrames,
    runInFrame,
    tabSummary,
    settle: async tabId => settleAfterInput(tabId, 40),
    editCell: async (tabId, prepared, text) => {
      await withDebugger(tabId, async () => {
        let attempted = false
        try {
          if (prepared.editMode === 'enter') {
            attempted = true
            await dispatchTrustedKey(tabId, KEY_SPECS.Enter, 0)
          }
          const selectAll = parsePressKeyArgs({ key: 'a', modifiers: ['ctrl'] })
          attempted = true
          await dispatchTrustedKey(tabId, selectAll.spec, selectAll.mask)
          if (text.length === 0) await dispatchTrustedKey(tabId, KEY_SPECS.Backspace, 0)
          else await chrome.debugger.sendCommand({ tabId }, 'Input.insertText', { text })
          await dispatchTrustedKey(tabId, KEY_SPECS.Tab, 0)
        } catch (error) {
          if (attempted) {
            throw new BrowserError('TABLE_UNSETTLED', `Table input may be partially applied; do not retry blindly. Read the table before further edits. ${error instanceof Error ? error.message : String(error)}`)
          }
          throw error
        }
      })
    },
  }
}

function findDriver(settings) {
  return {
    getActiveTab: async () => getActiveTab(await getWindowId()),
    assertCapturable: async tab => assertCapturable(tab),
    runInAllFrames,
    runInFrame,
    tabSummary,
    canvasEditorForUrl,
    invalidateCoordinates: async tabId => { imageBasesByTab.delete(tabId) },
    snapshot: () => snapshot('normal', settings),
  }
}

const INVALIDATE_DOCS_EXPORT_OPS = new Set([
  'auto_view',
  'click',
  'click_role',
  'click_at',
  'drag',
  'type',
  'press_key',
  'batch',
  'navigate',
  'select_option',
])

/**
 * Execute one bridge command.
 * @param {string} op
 * @param {Record<string, any>} args
 * @param {import('./protocol.js').Settings} normalized
 * @param {Record<string, any>} [io]
 */
async function executeOperationUnchecked(op, args, normalized, io = {}) {
  assertCommandActive(normalized.signal)
  if (INVALIDATE_DOCS_EXPORT_OPS.has(op) || (op === 'clipboard' && args?.action === 'paste')) {
    invalidateDocsExportCache()
    invalidateSheetsExportCache()
  }
  if (op === 'snapshot') {
    const request = parseScreenshotArgs(args)
    return snapshot(request.detail, normalized, false, request.delayMs, request)
  }
  if (op === 'auto_view') {
    return autoView(normalized)
  }
  if (op === 'scroll') {
    if (args?.text !== undefined) return scrollToText(normalized, args.text, args.at_x, args.at_y, args.view)
    return scroll(normalized, args.direction, args.pages, args.amount_px, args.at_x, args.at_y, args.view)
  }
  if (op === 'dialog') {
    return resolveDialog(args)
  }
  if (op === 'tabs.list') {
    return listTabs(await getWindowId())
  }
  if (op === 'places.search') {
    return searchPlaces(args)
  }
  if (op === 'tabs.activate') {
    return activateTab(normalized, args.tab_id, args.query)
  }
  if (op === 'click') {
    return click(normalized, args)
  }
  if (op === 'click_role') {
    const finalName = Array.isArray(args?.path) ? args.path.at(-1)?.name : undefined
    if (confirmGuardActive && typeof finalName === 'string' && confirmGuardMatches(finalName)) {
      throw new BrowserError('CONFIRMATION_REQUIRED', `${JSON.stringify(finalName.slice(0, 120))} looks like an irreversible action, and the user's "ask before submitting, sending, paying, or deleting" setting is on. No click was dispatched. Call agent_request_confirmation for this action and end your turn; it can be clicked only in a turn that starts with the user's approval.`)
    }
    return clickRole(normalized, args, { driver: roleClickDriver() })
  }
  if (op === 'click_at') {
    return clickAt(normalized, args)
  }
  if (op === 'drag') {
    return drag(normalized, args)
  }
  if (op === 'select') {
    return selectRange(normalized, args)
  }
  if (op === 'batch') {
    return batch(normalized, args)
  }
  if (op === 'table') {
    return executeTable(args, tableDriver())
  }
  if (op === 'find') {
    return executeFind(args, findDriver(normalized))
  }
  if (op === 'download') {
    return executeDownload(args, filesDriver(normalized))
  }
  if (op === 'upload') {
    return executeUpload(args, filesDriver(normalized))
  }
  if (op === 'docs') {
    if (args.action === 'replace_text') return docsReplaceText(normalized, args)
    if (args.action === 'replace_many') return docsReplaceMany(normalized, args)
    if (args.action === 'rename') return docsRename(normalized, args)
    if (args.action === 'format') return docsFormat(normalized, args)
    if (args.action === 'format_many') return docsFormatMany(normalized, args)
    if (args.action === 'select_text') return docsSelectText(normalized, args)
    if (args.action === 'read') return docsRead(normalized, args)
    if (args.action === 'write') return docsWrite(normalized, args)
    if (args.action === 'table') return docsTable(normalized, args, io)
    if (args.action === 'page_setup') return docsPageSetup(normalized, args)
    return docsSetFont(normalized, args)
  }
  if (op === 'google') {
    if (args.action === 'rename') return runGoogleRename(normalized, args, googleDriver(io))
    throw new BrowserError('BAD_OP', `Unknown Google Workspace action: ${String(args?.action)}`)
  }
  if (op === 'sheets') {
    if (args.action === 'read') return runSheetsRead(normalized, args, sheetsDriver(io))
    if (args.action === 'edit_cell') return runSheetsEditCell(normalized, args, sheetsDriver(io))
    if (args.action === 'write_range') return runSheetsWriteRange(normalized, args, sheetsDriver(io))
    if (args.action === 'format') return runSheetsFormat(normalized, args, sheetsDriver(io))
    if (args.action === 'structure') return runSheetsStructure(normalized, args, sheetsDriver(io))
    if (args.action === 'find_replace') return runSheetsFindReplace(normalized, args, sheetsDriver(io))
    throw new BrowserError('BAD_OP', `Unknown Sheets action: ${String(args?.action)}`)
  }
  if (op === 'type') {
    return typeText(normalized, args)
  }
  if (op === 'press_key') {
    return pressKey(normalized, args)
  }
  if (op === 'navigate') {
    return navigate(normalized, args)
  }
  if (op === 'wait_for') {
    return waitFor(normalized, args)
  }
  if (op === 'select_option') {
    return selectOptionOp(normalized, args)
  }
  if (op === 'hover') {
    return hover(normalized, args)
  }
  if (op === 'labels.clear') {
    const windowId = await getWindowId()
    const tab = await getActiveTab(windowId)
    if (tab?.id === undefined || isProtectedUrl(tab.url)) return { op: 'labels.clear', cleared: false }
    await clearAllFrames(tab.id)
    return { op: 'labels.clear', cleared: true }
  }
  if (op === 'read_text') {
    const scope = args.scope === 'viewport' ? 'viewport' : 'page'
    const offset = Number.isFinite(Number(args.offset)) ? Math.max(0, Math.floor(Number(args.offset))) : 0
    const maxChars = Number.isFinite(Number(args.max_chars)) ? Math.floor(Number(args.max_chars)) : 12_000
    return readText(normalized, scope, offset, maxChars, parseReadTextQuery(args))
  }
  if (op === 'clipboard') {
    return clipboardOp(normalized, args)
  }
  throw new BrowserError('BAD_OP', `Unknown browser operation: ${String(op)}`)
}

export async function executeOperation(op, args, normalized, io = {}) {
  const result = await executeOperationUnchecked(op, args, normalized, io)
  if (op === 'batch') return finalizeBatchEvidence(result)
  if (supportsActionEvidence(op)) return finalizeActionEvidence(result, result.expect ?? args?.expect)
  return result
}

function refreshActionEvidence(op, result) {
  if (op === 'batch') return finalizeBatchEvidence(result)
  if (supportsActionEvidence(op)) return finalizeActionEvidence(result, result?.expect)
  return result
}

function addDialogReports(result, reports) {
  if (!result || typeof result !== 'object') return result
  const dialogs = [...reports]
  if (result.dialog && !dialogs.some(dialog => dialog.id === result.dialog.id)) dialogs.push(result.dialog)
  if (dialogs.length === 0) return result
  return {
    ...result,
    dialogs,
    dialog: result.dialog?.status === 'pending' ? result.dialog : (result.dialog ?? dialogs.at(-1)),
  }
}

async function finishDialogResult(op, result, cursor) {
  await dialogManager.waitForAutomatic()
  const reports = dialogManager.takeReports(cursor)
  const tab = await getActiveTab(await getWindowId()).catch(() => undefined)
  const pending = tab ? dialogManager.pending(tab.id) : undefined
  if (pending) return addDialogReports({ ...result, ...pendingDialogResult(op, tab, pending) }, reports)
  return addDialogReports(result, reports)
}

/** @type {Map<number, {signature: string, viewId: number, code: string}>} coordinates refused with an attached view */
const refusedCoordinatesByTab = new Map()

/** Coordinate arguments of one call, without the view options that do not move the target. */
function coordinateSignature(op, args) {
  const { view: _view, view_id: _viewId, expect: _expect, ...rest } = args ?? {}
  return JSON.stringify([op, Object.keys(rest).sort().map(key => [key, rest[key]])])
}

/**
 * Refuse a blind repeat of coordinates that were just refused. They stay
 * refused until the model either names the attached view (image coordinates
 * with its view_id) or a newer view exists; different coordinates mean the
 * model measured again, exactly as after its own screenshot.
 * @param {chrome.tabs.Tab} tab
 * @param {'click_at'|'select'|'drag'} op
 * @param {Record<string, any>} args
 */
function assertNotRefusedRetry(tab, op, args) {
  const entry = refusedCoordinatesByTab.get(tab.id)
  if (!entry) return
  const latest = lastViewByTab.get(tab.id)
  if (Number(latest?.viewId) !== entry.viewId || coordinateSignature(op, args) !== entry.signature) {
    refusedCoordinatesByTab.delete(tab.id)
    return
  }
  if (args?.space !== 'css' && Number(args?.view_id) === entry.viewId) {
    refusedCoordinatesByTab.delete(tab.id)
    return
  }
  const error = new BrowserError(entry.code, `These are the same coordinates that were just refused (${entry.code}); they were measured on an older view. Measure the target again on view #${entry.viewId}${args?.space === 'css' ? ' or take a fresh view' : ` and pass view_id:${entry.viewId}`}; no input was dispatched.`)
  error.mutationPossible = false
  error.refusedRetry = true
  throw error
}

const COORDINATE_OPS = new Set(['click_at', 'select', 'drag'])
const COORDINATE_REFUSALS = new Set(['STALE_VIEW', 'AMBIGUOUS_VIEW', 'NO_VIEW'])

/**
 * A coordinate guard refused before any input. The guard itself is unchanged;
 * this only saves the model the separate screenshot call it always needs next,
 * by attaching a fresh full view to the refusal. Batches keep throwing: a
 * refused step must stop the batch.
 */
async function coordinateRefusalWithView(op, args, error, settings) {
  if (!COORDINATE_OPS.has(op) || !COORDINATE_REFUSALS.has(error?.code) || error?.mutationPossible === true) return undefined
  if (batchDepth > 0 || error?.refusedRetry === true) return undefined
  let shot
  try {
    shot = await snapshot('normal', settings, false, 0, undefined, { afterCoordAction: true })
  } catch {
    return undefined
  }
  if (!shot?.image?.data || !Number.isFinite(Number(shot.viewId)) || !Number.isFinite(Number(shot.tab?.id))) return undefined
  // The attached view becomes the tab's coordinate basis. Earlier views are now
  // invalid, so prune older different-scale bases before returning it.
  const existingBases = imageBasesByTab.get(shot.tab.id) ?? []
  const freshBases = existingBases.filter(item => Number(item.viewId) === Number(shot.viewId))
  if (freshBases.length > 0) imageBasesByTab.set(shot.tab.id, freshBases)
  // The refused numbers
  // were measured on an older view, so they must not ride in on the new one.
  refusedCoordinatesByTab.set(shot.tab.id, { signature: coordinateSignature(op, args), viewId: Number(shot.viewId), code: error.code })
  return {
    ...shot,
    op,
    attempted: false,
    ok: false,
    changed: false,
    signals: [],
    mutationPossible: false,
    refused: { code: error.code, message: error.message },
  }
}

/**
 * Accessible names the confirmation backstop refuses to click in an unapproved
 * turn. Kept short and reviewed: verbs that submit, send, pay, or delete.
 */
export const CONFIRM_GUARD_PATTERN = '(?:^|[^\\p{L}])(?:submit|send|pay|buy|purchase|checkout|check out|place (?:your |my )?order|order now|delete|erase|publish|post|turn in|hand in|unsubscribe|transfer|donate)(?:$|[^\\p{L}])'

/** @param {string} name */
export function confirmGuardMatches(name) {
  return new RegExp(CONFIRM_GUARD_PATTERN, 'iu').test(String(name))
}

// True only while one command from a guarded turn runs. Mutating commands run
// one at a time in model order, so a module flag cannot leak across commands.
let confirmGuardActive = false

/**
 * @param {string} op
 * @param {Record<string, any>} args
 * @param {import('./protocol.js').Settings} settings
 * @param {{signal?: AbortSignal}} [options] aborts steps of an evicted/cancelled command
 */
export async function execute(op, args = {}, settings, options = {}) {
  // The companion stamps commands of a turn that has the confirmation setting
  // on and no approval. It is transport metadata, never a tool argument.
  if (args && typeof args === 'object' && Object.hasOwn(args, 'confirm_guard')) {
    const { confirm_guard: guard, ...rest } = args
    confirmGuardActive = guard === true
    try {
      return await execute(op, rest, settings, options)
    } finally {
      confirmGuardActive = false
    }
  }
  const normalized = normalizeSettings(settings)
  const signal = options.signal ?? normalized.signal
  if (signal) normalized.signal = signal
  const previousSignal = activeCommandSignal
  activeCommandSignal = signal ?? previousSignal
  try {
    assertCommandActive(signal)
    if (normalized.paused) throw new BrowserError('PAUSED', 'Browser access is paused in the side panel.')
    await prepareDebuggerCommand().catch(() => {})
    assertCommandActive(signal)
    await agentCursor.follow()
    const cursor = dialogManager.cursor()
    try {
      const result = await executeOperation(op, args, normalized)
      return refreshActionEvidence(op, await finishDialogResult(op, result, cursor))
    } catch (error) {
      if (error?.code === 'COMMAND_ABORTED') throw error
      if (error?.name === 'ActionExpectError' || ['BAD_EXPECT', 'EXPECT_UNSUPPORTED', 'EXPECT_BASELINE_UNAVAILABLE'].includes(error?.code)) throw error
      const refusal = await coordinateRefusalWithView(op, args, error, normalized)
      if (refusal) return refusal
      if (op === 'dialog' && error?.code !== 'DIALOG_PENDING') throw error
      let pending = error?.dialog
      if (!pending) {
        const active = await getActiveTab(await getWindowId()).catch(() => undefined)
        pending = active ? dialogManager.pending(active.id) : undefined
      }
      if (!pending) throw error
      const reports = dialogManager.takeReports(cursor)
      const tab = await chrome.tabs.get(pending.tabId).catch(() => undefined)
      const pendingResult = addDialogReports(pendingDialogResult(op, tab, pending), reports)
      if (supportsActionEvidence(op) && args.expect !== undefined && pendingResult.expect === undefined) pendingResult.expect = args.expect
      return refreshActionEvidence(op, pendingResult)
    } finally {
      // A navigation replaced the page; bring the cursor back without waiting for it.
      void agentCursor.follow()
    }
  } finally {
    activeCommandSignal = previousSignal
  }
}

/** @param {import('./protocol.js').Settings} [settings] */
export async function testCapture(settings) {
  return snapshot('normal', normalizeSettings(settings))
}

/**
 * @param {import('./protocol.js').Settings | undefined} settings
 * @returns {string}
 */
export function imageDataUrl(image) {
  if (!image?.data || !image?.mimeType) return ''
  return `data:${image.mimeType};base64,${image.data}`
}