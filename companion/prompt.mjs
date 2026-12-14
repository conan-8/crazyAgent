/**
 * Build the SDK prompt blocks for one user turn.
 *
 * The current view is captured before the model request so the model starts
 * with the page already in context. The image rides as a user content block
 * after the user's own text and attachments, preceded by AUTO_CAPTURE_NOTE so
 * it is not mistaken for an attachment;
 * DSH admits it to durable attachment storage before the prompt is accepted.
 */

import { DOCS_MODE_GUIDANCE, GOOGLE_WORKSPACE_GUIDANCE, SHEETS_MODE_GUIDANCE } from '../packages/dsh-browser-extension/lib/guidance.js'
import { PLAN_LIMITS } from '../packages/dsh-browser-extension/lib/plan.js'
import { formatViewLabels } from '../packages/dsh-browser-extension/lib/view-labels.js'

const MAX_PROMPT_IMAGES = 4
const MAX_PROMPT_IMAGE_BYTES = 5_000_000
const MAX_PROMPT_TOTAL_IMAGE_BYTES = 12_000_000
const PROMPT_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

/**
 * M2: the marathon guidance block (renamed from PLAN_MODE_GUIDANCE). Sent on
 * every turn armed by the companion-owned marathon switch (or the legacy
 * planMode alias). Per-turn text outside the 17,100-character core+Docs
 * ceiling, with its own test ceiling of 1,500 characters for this fixed part;
 * a carried plan appends at most PLAN_LIMITS.openSummaryItems item lines.
 */
export const MARATHON_MODE_GUIDANCE = `<marathon_mode>
Marathon mode is on: this chat plans and executes multi-step work with browser_plan, available on every turn while the switch stays on.
Before browser work, create a concise 2-7 item checklist with expected_revision:0 and exactly one in_progress item — unless a carried plan is listed below, then continue from its revision. Include an independent final-state verification item. Do not substitute narration or a prose to-do list for the tool, and do not stop after planning: execute the plan.
After real work, replace the COMPLETE list with the latest returned revision. Update the plan immediately whenever an item's status changes, before starting the next item; never save all status updates for the final response. Keep one item in_progress while pending work remains. Report completed only after the item's own evidence supports it; completion is still a model report, not independent verification. Preserve open items unless acknowledge_open_removal:true and a specific reason honestly record a scope change.
If genuinely blocked after real attempts, mark the affected item blocked with the reason. If user input is needed, call browser_plan with the unchanged complete list and user_input_needed:true, then ask the user. Finish only when every item is completed or blocked, or report remaining work honestly after the bounded harness nudges.
</marathon_mode>`

/**
 * B10: sent only on a non-marathon turn in a chat whose history already holds
 * Marathon browser_plan calls, because the switch was turned off mid-session.
 * Clears mandatory planning and carried-revision expectations without falsely
 * claiming browser_plan is removed (it remains standing for long/complex turns).
 * Conditional per-turn text outside the 17,100-character core+Docs ceiling,
 * with its own 400-character ceiling.
 */
export const MARATHON_OFF_NOTE = `<marathon_off>
Marathon mode is off for this chat: any carried marathon plan has been cleared. Do not force a checklist for simple turns; use browser_plan only if this turn is a long/complex multi-step task, starting fresh with expected_revision:0.
</marathon_off>`

const PLAN_ITEM_STATUSES = new Set(['pending', 'in_progress', 'completed', 'blocked'])

/**
 * Validate a carried-plan seed for prompt rendering (the provider validates
 * strictly via seedPlanState; an invalid seed here simply renders no list).
 * @param {unknown} seed
 * @returns {{revision: number, items: Array<{content: string, status: string}>} | null}
 */
export function normalizePlanSeed(seed) {
  if (seed === null || typeof seed !== 'object' || Array.isArray(seed)) return null
  if (!Number.isSafeInteger(seed.revision) || seed.revision < 0) return null
  if (!Array.isArray(seed.items) || seed.items.length === 0 || seed.items.length > PLAN_LIMITS.maxItems) return null
  const items = []
  for (const item of seed.items) {
    if (item === null || typeof item !== 'object' || typeof item.content !== 'string' || item.content.trim().length === 0) return null
    if (typeof item.status !== 'string' || !PLAN_ITEM_STATUSES.has(item.status)) return null
    // V8 (§3.9): accept and keep the optional blocked-item reason through the
    // carry chain (single line ≤240 chars, blocked only); fail closed otherwise.
    const next = { content: item.content, status: item.status }
    if (item.reason !== undefined) {
      if (item.status !== 'blocked' || typeof item.reason !== 'string' || item.reason.trim().length === 0 || item.reason.length > PLAN_LIMITS.maxReasonChars || /[\u0000-\u001f\u007f]/u.test(item.reason)) return null
      next.reason = item.reason.trim()
    }
    items.push(next)
  }
  return { revision: seed.revision, items }
}

/**
 * The carried-plan text appended inside <marathon_mode> when a seed exists.
 * Only open items are listed, capped at PLAN_LIMITS.openSummaryItems lines.
 *
 * M2 tuning (task-10): the continuation header stresses fidelity — completed
 * work is final and must not be repeated, resume from the first open item, and
 * verify current page state before re-acting when unsure. General wording, no
 * task-specific knowledge; a long continuation must not redo accepted work.
 * @param {{revision: number, items: Array<{content: string, status: string}>}} seed
 */
export function formatCarriedPlan(seed) {
  const open = seed.items.filter(item => item.status === 'pending' || item.status === 'in_progress')
  const listed = open.slice(0, PLAN_LIMITS.openSummaryItems)
  const lines = [
    `Carried plan, revision ${seed.revision} (${open.length} open). If this message continues that work, use expected_revision:${seed.revision}. Completed items are final: never repeat their actions or re-submit anything already accepted. Resume from the first open item below. When unsure what is already done, read the current page state before acting rather than redoing work.`,
    'If it is a different task, replace the plan with acknowledge_open_removal:true and a reason.',
    ...listed.map(item => `- [${item.status}] ${item.content}`),
  ]
  if (open.length > listed.length) lines.push(`…and ${open.length - listed.length} more open item(s) not listed.`)
  return lines.join('\n')
}

/** The full marathon block for one turn: fixed guidance plus any carried plan. */
export function marathonModeBlock(seed) {
  const normalized = normalizePlanSeed(seed)
  if (normalized === null) return MARATHON_MODE_GUIDANCE
  return MARATHON_MODE_GUIDANCE.replace('</marathon_mode>', `${formatCarriedPlan(normalized)}\n</marathon_mode>`)
}

/**
 * B9a: sent only on turns where the companion's opt-in `confirmIrreversible`
 * setting is on. It deliberately overrides the persona's "pick a default
 * instead of asking" rule for irreversible actions. Not part of the standing
 * guidance, so the 17,100-character ceiling is unaffected; it has its own size
 * test (at most 600 characters).
 */
export const CONFIRM_MODE_GUIDANCE = `<confirm_mode>
The user enabled "Ask before submitting, sending, paying, or deleting"; this overrides picking a default instead of asking. Before an action that submits for grading or review, sends a message, pays or places an order, deletes, or publishes: call agent_request_confirmation with action and target, then end your turn. Never perform it in the same turn. Drafts, navigation, and filling fields need none. An action still needs confirmation unless the latest turn carries <user_confirmation decision="approve"> for the same action; after deny, do not perform it.
</confirm_mode>`

/**
 * D2: the Docs guidance block is conditional. A turn whose turn-start view is
 * a Google Docs document gets it appended to the first prompt; other turns
 * stay on the smaller core guidance. A mid-turn switch to Docs is covered by
 * the provider's fail-safe (the first Docs tool result carries the rules).
 * Sheets/Slides are not Docs documents; their generic canvas rules stay in
 * the core block.
 * @param {unknown} url
 */
export function isDocsDocumentUrl(url) {
  if (typeof url !== 'string') return false
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && parsed.hostname === 'docs.google.com'
      && /^\/document\/(?:u\/\d+\/)?d\//u.test(parsed.pathname)
  } catch {
    return false
  }
}

export function isSheetsSpreadsheetUrl(url) {
  if (typeof url !== 'string') return false
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && parsed.hostname === 'docs.google.com'
      && /^\/spreadsheets\/(?:u\/\d+\/)?d\//u.test(parsed.pathname)
  } catch {
    return false
  }
}

export function isSlidesPresentationUrl(url) {
  if (typeof url !== 'string') return false
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' && parsed.hostname === 'docs.google.com'
      && /^\/presentation\/(?:u\/\d+\/)?d\//u.test(parsed.pathname)
  } catch {
    return false
  }
}

export function isGoogleWorkspaceUrl(url) {
  return isDocsDocumentUrl(url) || isSheetsSpreadsheetUrl(url) || isSlidesPresentationUrl(url)
}

export function normalizeImageAttachments(value) {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error('images must be an array')
  if (value.length > MAX_PROMPT_IMAGES) throw new Error(`up to ${MAX_PROMPT_IMAGES} images are allowed`)
  let totalBytes = 0
  return value.map((image, index) => {
    if (!image || typeof image !== 'object' || Array.isArray(image)) throw new Error(`image ${index + 1} must be an object`)
    if (!PROMPT_IMAGE_TYPES.has(image.mimeType)) throw new Error(`image ${index + 1} must be PNG, JPEG, WebP, or GIF`)
    if (typeof image.data !== 'string' || image.data.length === 0 || image.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(image.data)) {
      throw new Error(`image ${index + 1} has invalid base64 data`)
    }
    const bytes = Buffer.from(image.data, 'base64')
    if (bytes.length === 0 || bytes.toString('base64') !== image.data) throw new Error(`image ${index + 1} has invalid base64 data`)
    if (bytes.length > MAX_PROMPT_IMAGE_BYTES) throw new Error(`image ${index + 1} exceeds the ${MAX_PROMPT_IMAGE_BYTES}-byte limit`)
    totalBytes += bytes.length
    if (totalBytes > MAX_PROMPT_TOTAL_IMAGE_BYTES) throw new Error(`images exceed the ${MAX_PROMPT_TOTAL_IMAGE_BYTES}-byte total limit`)
    return {
      name: typeof image.name === 'string' && image.name.length > 0 ? image.name.slice(0, 200) : `image-${index + 1}`,
      mimeType: image.mimeType,
      data: image.data,
    }
  })
}

/** @param {Record<string, any> | null | undefined} view */
export function formatViewText(view) {
  if (!view || !view.tab) return '<current_view unavailable="no snapshot was captured"/>'
  const tab = view.tab
  const viewport = view.viewport ?? {}
  const scroll = view.scroll ?? {}
  const image = view.image
  const hasImageSize = Number.isFinite(image?.width) && image.width > 0
    && Number.isFinite(image?.height) && image.height > 0
  const lines = [
    '<current_view>',
    `tab ${tab.id ?? '?'} ${JSON.stringify(tab.title ?? '')} ${tab.url ?? ''}`,
    `viewport ${viewport.width ?? '?'}x${viewport.height ?? '?'} css`
      + (hasImageSize ? `; image ${image.width}x${image.height} px` : '')
      + (hasImageSize && Number.isFinite(image.cssPerImagePixel) ? `; css/imagePx ${Number(image.cssPerImagePixel).toFixed(3)}` : ''),
    `scroll ${scroll.container ?? 'document'} y=${Math.round(Number(scroll.y) || 0)}/${Math.round(Number(scroll.maxY) || 0)}; at_top=${Boolean(scroll.atTop)} at_bottom=${Boolean(scroll.atBottom)}`,
  ]
  const surfaces = Array.isArray(view.surfaces) ? view.surfaces : []
  if (surfaces.length > 0) {
    const listed = surfaces.slice(0, 6).map(surface => `${surface?.kind ?? 'surface'} ${Math.round(Number(surface?.w) || 0)}x${Math.round(Number(surface?.h) || 0)} @${Math.round(Number(surface?.x) || 0)},${Math.round(Number(surface?.y) || 0)}`)
    lines.push(`surfaces (no DOM labels; use browser_click_at): ${listed.join(' · ')}`)
  }
  const labels = Array.isArray(view.labels) ? view.labels : []
  if (labels.length > 0) {
    lines.push(...formatViewLabels(labels))
  }
  if (typeof view.text === 'string' && view.text.length > 0) {
    lines.push(`rendered_text ${JSON.stringify(view.text)}`)
    if (view.truncated === true) lines.push(`rendered_text truncated; next_offset ${Number(view.nextOffset) || view.text.length}; use browser_read_text to paginate`)
  }
  lines.push('</current_view>')
  return lines.join('\n')
}

function formatTimeContext(now) {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local'
  return [
    '<current_time>',
    `local ${now.toString()}`,
    `utc ${now.toISOString()}`,
    `timezone ${timezone}`,
    'Use this snapshot for “today”, “now”, and relative date/time requests; no web lookup is needed.',
    '</current_time>',
  ].join('\n')
}

/**
 * The text block placed immediately before the automatic screenshot.
 *
 * The screenshot rides last in the user message, right after the user's
 * words, which is where an attachment would sit. In two live Docs runs on
 * 2026-12-01 the model read it as "the attached image" and spent 5–11 calls
 * trying to reach a file that does not exist, so the image is labelled where
 * it appears rather than only in the header above it.
 */
export const AUTO_CAPTURE_NOTE = '[Automatic screenshot of the current tab, taken at the start of this turn so you can see the page (the tab described in <current_view>). It is not an attachment or a file to insert, upload, download, or save.]'

/**
 * @param {Record<string, any> | null | undefined} view
 * @param {string} text
 * @param {Date} now
 * @param {Array<{mimeType: string, data: string}>} images
 * @param {{planMode?: boolean, marathonOff?: boolean, confirmMode?: boolean, googleWorkspaceMode?: boolean, docsMode?: boolean, sheetsMode?: boolean, diaryBlock?: string, sessionRulesBlock?: string, marathon?: {seed?: unknown}}} [options]
 * @returns {Array<Record<string, unknown>>}
 */
export function buildPromptBlocks(view, text, now = new Date(), images = [], options = {}) {
  const header = view?.image?.data === undefined
    ? `${formatViewText(view)}\n(No screenshot is attached for this turn. Use browser_screenshot if you need to see the page.)`
    : formatViewText(view)
  const planGuidance = options.planMode === true ? `\n\n${marathonModeBlock(options.marathon?.seed)}` : ''
  const marathonOffGuidance = options.planMode !== true && options.marathonOff === true ? `\n\n${MARATHON_OFF_NOTE}` : ''
  const confirmGuidance = options.confirmMode === true ? `\n\n${CONFIRM_MODE_GUIDANCE}` : ''
  const googleWorkspaceGuidance = options.googleWorkspaceMode === true ? `\n\n${GOOGLE_WORKSPACE_GUIDANCE}` : ''
  const docsGuidance = options.docsMode === true ? `\n\n${DOCS_MODE_GUIDANCE}` : ''
  const sheetsGuidance = options.sheetsMode === true ? `\n\n${SHEETS_MODE_GUIDANCE}` : ''
  const diaryGuidance = typeof options.diaryBlock === 'string' && options.diaryBlock.length > 0 ? `\n\n${options.diaryBlock}` : ''
  const sessionRulesGuidance = typeof options.sessionRulesBlock === 'string' && options.sessionRulesBlock.length > 0 ? `\n\n${options.sessionRulesBlock}` : ''
  /** @type {Array<Record<string, unknown>>} */
  const blocks = [{ type: 'text', text: `${header}\n\n${formatTimeContext(now)}${planGuidance}${marathonOffGuidance}${confirmGuidance}${googleWorkspaceGuidance}${docsGuidance}${sheetsGuidance}${diaryGuidance}${sessionRulesGuidance}\n\n${text}` }]
  for (const image of images) blocks.push({ type: 'image', data: image.data, mimeType: image.mimeType })
  if (typeof view?.image?.data === 'string' && view.image.data.length > 0 && typeof view.image.mimeType === 'string') {
    blocks.push({ type: 'text', text: AUTO_CAPTURE_NOTE })
    blocks.push({ type: 'image', data: view.image.data, mimeType: view.image.mimeType })
  }
  return blocks
}

/** @param {Array<Record<string, unknown>>} blocks */
export function promptStats(blocks) {
  let textBytes = 0
  let imageBytes = 0
  let images = 0
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') textBytes += Buffer.byteLength(block.text)
    if (block.type === 'image' && typeof block.data === 'string') {
      images += 1
      imageBytes += Math.floor((block.data.length * 3) / 4)
    }
  }
  return { textBytes, imageBytes, images }
}