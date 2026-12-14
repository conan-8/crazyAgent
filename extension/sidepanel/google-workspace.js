const GOOGLE_TAB_LOCKS = new Map()
const GOOGLE_DEADLINE_MS = 30_000
const GOOGLE_WAIT_MS = 3_000
const GOOGLE_KEY_A = { key: 'a', code: 'KeyA', keyCode: 65 }
const GOOGLE_KEY_ENTER = { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }

const APP_MAP = Object.freeze({
  document: Object.freeze({ app: 'docs', label: 'Google Docs' }),
  spreadsheets: Object.freeze({ app: 'sheets', label: 'Google Sheets' }),
  presentation: Object.freeze({ app: 'slides', label: 'Google Slides' }),
})

const VERIFY_INITIAL_SETTLE_MS = 350
const VERIFY_SAVE_GRACE_MS = 250
const VERIFY_SAVE_POLL_MS = 150
const VERIFY_SAVE_MAX_WAIT_MS = 4_500
const VERIFY_POST_SAVE_SETTLE_MS = 150
const VERIFY_EARLY_EXPORT_MS = 600

/**
 * Identify whether a URL is an authenticated Google Docs, Sheets, or Slides editor.
 * @param {unknown} value
 * @returns {{ app: 'docs'|'sheets'|'slides', label: string, id: string, url: string } | undefined}
 */
export function googleWorkspaceApp(value) {
  if (typeof value !== 'string') return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.hostname !== 'docs.google.com') return undefined
    const match = /^\/(document|spreadsheets|presentation)\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]+)(?:\/|$)/u.exec(url.pathname)
    if (!match) return undefined
    const info = APP_MAP[match[1]]
    if (!info) return undefined
    return { app: info.app, label: info.label, id: match[2], url: url.href }
  } catch {
    return undefined
  }
}

/** Whether two URLs refer to the same Google Docs/Sheets/Slides file ID on docs.google.com. */
export function googleSameFileUrl(before, after) {
  const left = googleWorkspaceApp(before)
  const right = googleWorkspaceApp(after)
  return Boolean(left && right && left.app === right.app && left.id === right.id)
}

/**
 * Standalone page probe for shared Google Workspace chrome (`rename`, `saveStatus`,
 * and blocking modal `dialog`). Serialized into `chrome.scripting.executeScript`, so
 * it must remain completely self-contained with zero outer closures.
 */
export function googleWorkspacePageProbe(command, args = {}) {
  const normalize = value => String(value ?? '').replace(/\s+/gu, ' ').trim()
  const visible = element => {
    if (!(element instanceof Element) || !element.isConnected) return false
    if (element.closest('[aria-hidden="true"],[inert]')) return false
    const style = getComputedStyle(element)
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false
    const rect = element.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0
  }
  const hitVisible = element => {
    if (!visible(element)) return false
    const rect = element.getBoundingClientRect()
    const x = rect.left + rect.width / 2
    const y = rect.top + rect.height / 2
    if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) return false
    const hit = document.elementFromPoint(x, y)
    return hit === element || element.contains(hit)
  }
  const disabled = element => element.disabled === true || element.getAttribute('aria-disabled') === 'true' || element.matches(':disabled')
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
  const point = element => {
    const rect = element.getBoundingClientRect()
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
  }
  const failure = (code, message) => ({ ok: false, code, message })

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

  const saveStatusState = () => {
    const buttons = nodes('button').filter(element => /^(?:Document|Spreadsheet|Presentation) status:/iu.test(name(element)))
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

  const dialogState = () => {
    const modals = [...document.querySelectorAll('[role="alertdialog"],[role="dialog"][aria-modal="true"],.modal-dialog')]
      .filter(element => visible(element) && !element.closest('[role="complementary"]'))
    if (modals.length === 0) return { ok: true, open: false }
    const dialog = modals.at(-1)
    const titleEl = dialog.querySelector('[role="heading"],.modal-dialog-title,.modal-dialog-title-text,h1,h2,h3')
    const title = titleEl ? normalize(titleEl.textContent) : ''
    const message = normalize(dialog.innerText || dialog.textContent)
    const buttons = nodes('button', dialog).filter(el => !disabled(el) && hitVisible(el))
    const dismiss = buttons.find(el => /^(?:ok|close|got it|dismiss|cancel)$/iu.test(name(el))) ?? buttons[0]
    return {
      ok: true,
      open: true,
      title,
      message,
      dismissPoint: dismiss ? point(dismiss) : undefined,
    }
  }

  switch (command) {
    case 'rename': return renameState()
    case 'saveStatus': return saveStatusState()
    case 'dialog': return dialogState()
    default: return failure('BAD_PROBE', `Unknown Google Workspace probe ${String(command ?? args?.command ?? '')}`)
  }
}

/**
 * Shared Drive save-status settle with a 600ms one-shot early-export check.
 * Used by both Google Docs and Google Sheets verification flows.
 */
export async function googleVerifyInitialSettle(context, verificationEnd, {
  probeSaveStatus,
  recordStage = () => {},
  early = undefined,
  propagateCodes = new Set(),
} = {}) {
  const now = () => context.driver.now()
  const settleStarted = now()
  const boundedSleep = async ms => {
    const remaining = verificationEnd - now()
    const wait = Math.min(ms, Math.max(0, remaining - 1_000))
    if (wait > 0) await context.driver.sleep(wait)
    return wait
  }
  const saving = state => state?.available === true && state.saved !== true
  try {
    const initial = await boundedSleep(VERIFY_SAVE_GRACE_MS)
    const first = await probeSaveStatus()
    if (first?.available !== true) {
      await boundedSleep(Math.max(0, VERIFY_INITIAL_SETTLE_MS - initial))
      return false
    }
    const waitEnd = Math.min(verificationEnd - 1_500, now() + VERIFY_SAVE_MAX_WAIT_MS)
    let status = first
    let waitedForSave = false
    if (typeof early === 'function' && saving(status)) {
      const lead = Math.max(0, settleStarted + VERIFY_EARLY_EXPORT_MS - now())
      if (lead > 0) waitedForSave = (await boundedSleep(lead)) > 0 || waitedForSave
      if (waitedForSave) status = await probeSaveStatus()
      if (saving(status)) {
        let accepted = false
        try {
          accepted = await early() === true
        } catch (error) {
          if (propagateCodes.has(error?.code)) throw error
        }
        recordStage(accepted ? 'earlyExportHits' : 'earlyExportMisses', 1)
        if (accepted) return true
      }
    }
    while (saving(status) && now() < waitEnd) {
      const wait = Math.min(VERIFY_SAVE_POLL_MS, Math.max(0, waitEnd - now()))
      if (wait <= 0) break
      waitedForSave = true
      await context.driver.sleep(wait)
      status = await probeSaveStatus()
    }
    if (waitedForSave) await boundedSleep(VERIFY_POST_SAVE_SETTLE_MS)
    return false
  } finally {
    recordStage('saveSettleMs', Math.max(0, now() - settleStarted))
  }
}

function defaultMakeError(stage, code, message, mutationPossible = false) {
  const error = new Error(`[${stage}] ${message}`)
  error.code = code
  error.stage = stage
  error.mutationPossible = mutationPossible
  return error
}

function wrapDriverError(makeError, prefix, stage, code, error, mutationPossible = false) {
  if (error?.code === 'COMMAND_ABORTED') return error
  if (error && typeof error.code === 'string' && error.code.startsWith(`${prefix}_`)) {
    if (typeof error.mutationPossible !== 'boolean') error.mutationPossible = Boolean(mutationPossible)
    return error
  }
  return makeError(stage, code, error instanceof Error ? error.message : String(error), mutationPossible)
}

function defaultIsMac() {
  const value = typeof navigator === 'object' ? (navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '') : ''
  return /mac/iu.test(value)
}

/**
 * Rename a Google Docs, Google Sheets, or Google Slides file using the shared
 * Rename input box, verifying focus before Enter and document.title afterward.
 */
export async function googleRename(settings, args, driver) {
  const errorPrefix = typeof driver?.errorPrefix === 'string' && driver.errorPrefix.length > 0 ? driver.errorPrefix : 'GOOGLE'
  const resultOp = driver?.resultOp === 'docs' ? 'docs' : 'google'
  const allowedApps = Array.isArray(driver?.allowedApps) ? new Set(driver.allowedApps) : null
  const deadlineMs = Number.isFinite(driver?.deadlineMs) ? driver.deadlineMs : GOOGLE_DEADLINE_MS
  const probeFn = driver?.probe ?? googleWorkspacePageProbe
  const makeError = driver?.makeError ?? defaultMakeError

  if (args?.action !== 'rename') {
    throw makeError('validate', errorPrefix === 'DOCS' ? 'DOCS_BAD_DOCS_ACTION' : `${errorPrefix}_BAD_ACTION`, `${resultOp} action must be rename`, false)
  }
  if (typeof args.title !== 'string' || args.title.trim().length === 0 || args.title.length > 200) {
    throw makeError('validate', errorPrefix === 'DOCS' ? 'DOCS_BAD_DOCS_TITLE' : `${errorPrefix}_BAD_TITLE`, 'title must be a non-empty string of at most 200 characters', false)
  }
  const title = args.title.trim()

  let tab
  try {
    const windowId = await driver.getWindowId()
    tab = await driver.getActiveTab(windowId)
  } catch (error) {
    throw wrapDriverError(makeError, errorPrefix, 'validate-tab', `${errorPrefix}_TAB_CHECK_FAILED`, error, false)
  }
  const appInfo = googleWorkspaceApp(tab?.url)
  if (tab?.id === undefined || !appInfo || (allowedApps && !allowedApps.has(appInfo.app))) {
    const expectedMsg = allowedApps?.has('docs') && allowedApps.size === 1
      ? 'The active tab must be an https://docs.google.com/document URL'
      : 'The active tab must be an https://docs.google.com Google Docs, Sheets, or Slides URL'
    throw makeError('validate-tab', `${errorPrefix}_URL_UNSUPPORTED`, expectedMsg, false)
  }

  const runLocked = async () => {
    const context = {
      settings,
      tab,
      driver,
      action: 'rename',
      initialUrl: tab.url,
      deadline: driver.now() + deadlineMs,
      mutationPossible: false,
    }

    const checkDeadline = stage => {
      driver.assertCommandActive?.(context.settings?.signal)
      if (driver.now() >= context.deadline) {
        throw makeError(stage, `${errorPrefix}_DEADLINE`, `The rename operation exceeded ${deadlineMs / 1000}s`, context.mutationPossible)
      }
    }

    const checkCurrentTab = async stage => {
      checkDeadline(stage)
      let current
      try {
        current = await driver.getTab(context.tab.id)
      } catch (error) {
        throw wrapDriverError(makeError, errorPrefix, stage, `${errorPrefix}_TAB_CHECK_FAILED`, error, context.mutationPossible)
      }
      if (!current || current.id !== context.tab.id || !googleSameFileUrl(context.initialUrl, current.url)) {
        throw makeError(stage, `${errorPrefix}_STALE_TAB`, 'The tab or file URL changed during rename; no further mutation was attempted', context.mutationPossible)
      }
      checkDeadline(stage)
      return current
    }

    const probeRename = async stage => {
      checkDeadline(stage)
      let result
      try {
        result = await driver.runInTab(context.tab.id, probeFn, ['rename', {}], 4_000)
      } catch (error) {
        throw wrapDriverError(makeError, errorPrefix, stage, `${errorPrefix}_PROBE_FAILED`, error, context.mutationPossible)
      }
      if (!result?.ok) {
        throw makeError(stage, result?.code ?? `${errorPrefix}_PROBE_FAILED`, result?.message ?? 'The page probe returned no result', context.mutationPossible)
      }
      checkDeadline(stage)
      return result
    }

    const waitRename = async (stage, predicate, timeoutMs = GOOGLE_WAIT_MS) => {
      const end = Math.min(context.deadline, driver.now() + timeoutMs)
      let latest
      while (driver.now() < end) {
        latest = await probeRename(stage)
        if (predicate(latest)) return latest
        await driver.sleep(60)
      }
      throw makeError(stage, `${errorPrefix}_WAIT_TIMEOUT`, `The page did not reach the required ${stage} state`, context.mutationPossible)
    }

    const dispatch = async (stage, fn, mutates = false) => {
      await checkCurrentTab(stage)
      try {
        await driver.withDebugger(context.tab.id, () => {
          if (mutates) context.mutationPossible = true
          return fn(context.tab.id)
        })
      } catch (error) {
        throw wrapDriverError(makeError, errorPrefix, stage, `${errorPrefix}_INPUT_FAILED`, error, context.mutationPossible)
      }
      checkDeadline(stage)
    }

    let timer
    const flow = async () => {
      driver.invalidateCaches?.(context.initialUrl)
      const control = await waitRename('rename-target', state => state.present && state.enabled && state.point)
      await dispatch('rename-focus', id => driver.trustedClick(id, control.point.x, control.point.y), false)
      await waitRename('rename-focus', state => state.focused)
      const isMac = driver.isMac ? driver.isMac() : defaultIsMac()
      const selectMask = isMac ? 4 : 2
      await dispatch('rename-select', id => driver.dispatchTrustedKey(id, GOOGLE_KEY_A, selectMask, ['selectAll']), true)
      await dispatch('rename-input', id => driver.insertTrustedText(id, title), true)
      await waitRename('rename-input', state => state.value === title && state.focused)
      await dispatch('rename-commit', id => driver.dispatchTrustedKey(id, GOOGLE_KEY_ENTER, 0), true)
      await waitRename('rename-commit', state => state.title === title || state.title === `${title} - ${appInfo.label}`)
      driver.invalidateCaches?.(context.initialUrl)
      driver.invalidateCanvasImageBases?.(context.tab.id)
      const current = await checkCurrentTab('final-summary')
      const tabOut = driver.tabSummary ? driver.tabSummary(current) : { id: current.id, title: current.title ?? '', url: current.url ?? '' }
      if (resultOp === 'docs') {
        return {
          op: 'docs',
          view: 'none',
          screenshotSkipped: true,
          capture: { status: 'skipped', reason: 'DOCS_RENAME_VERIFIED' },
          tab: tabOut,
          docs: { action: 'rename', status: 'renamed', verifiedBy: 'document-title', title },
        }
      }
      return {
        op: 'google',
        view: 'none',
        screenshotSkipped: true,
        capture: { status: 'skipped', reason: 'GOOGLE_RENAME_VERIFIED' },
        tab: tabOut,
        google: { action: 'rename', app: appInfo.app, status: 'renamed', verifiedBy: 'document-title', title },
      }
    }

    try {
      return await Promise.race([
        flow(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(makeError('deadline', `${errorPrefix}_DEADLINE`, `The rename operation exceeded ${deadlineMs / 1000}s`, context.mutationPossible)), deadlineMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  const lockMap = driver?.tabLocks ?? GOOGLE_TAB_LOCKS
  const previous = lockMap.get(tab.id) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(runLocked)
  const gate = run.catch(() => {})
  lockMap.set(tab.id, gate)
  try {
    return await run
  } finally {
    if (lockMap.get(tab.id) === gate) lockMap.delete(tab.id)
  }
}
