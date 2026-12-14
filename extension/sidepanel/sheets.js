import { googleVerifyInitialSettle } from './google-workspace.js'
import {
  SHEETS_FORMULA_ERRORS,
  csvCellAt,
  diffCsvGrids,
  indexToColLetters,
  parseA1Cell,
  parseA1Range,
  parseCsvGrid,
  parseSheetsTarget,
  parseXlsxSheet,
  sheetsGid,
  sheetsSameSpreadsheet,
  sheetsSameTab,
  sheetsUrl,
  sheetsValueMatches,
} from './sheets-ops.js'

const SHEETS_TAB_LOCKS = new Map()
export const SHEETS_DEADLINE_MS = 60_000
export const SHEETS_WAIT_MS = 3_000
export const SHEETS_VERIFY_WINDOW_MS = 10_000
export const SHEETS_VERIFY_MAX_EXPORTS = 6
export const SHEETS_MODIFIER_ALT = 1
export const SHEETS_MODIFIER_CTRL = 2
export const SHEETS_MODIFIER_META = 4
export const SHEETS_MODIFIER_SHIFT = 8

export const SHEETS_KEYS = Object.freeze({
  A: Object.freeze({ key: 'a', code: 'KeyA', keyCode: 65 }),
  H: Object.freeze({ key: 'h', code: 'KeyH', keyCode: 72 }),
  V: Object.freeze({ key: 'v', code: 'KeyV', keyCode: 86 }),
  Backspace: Object.freeze({ key: 'Backspace', code: 'Backspace', keyCode: 8 }),
  Delete: Object.freeze({ key: 'Delete', code: 'Delete', keyCode: 46 }),
  Enter: Object.freeze({ key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }),
  Escape: Object.freeze({ key: 'Escape', code: 'Escape', keyCode: 27 }),
  Slash: Object.freeze({ key: '/', code: 'Slash', keyCode: 191 }),
})

export const SHEETS_VERIFY_EARLY_PROPAGATE = new Set([
  'COMMAND_ABORTED',
  'SHEETS_DEADLINE',
  'SHEETS_STALE_TAB',
  'SHEETS_EXPORT_PERMISSION',
  'SHEETS_EXPORT_RATE_LIMIT',
  'SHEETS_COLLATERAL_CHANGE',
])

/**
 * Self-contained DOM probe for Google Sheets. Serialized into
 * `chrome.scripting.executeScript`, so it must not reference outer bindings.
 */
export function sheetsPageProbe(command, args = {}) {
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
  const disabled = element => element.disabled === true
    || element.getAttribute('aria-disabled') === 'true'
    || (typeof element.matches === 'function' && element.matches(':disabled'))
    || element.closest('[aria-disabled="true"]') !== null
  const role = element => {
    const explicit = element.getAttribute('role')
    if (explicit) return explicit
    if (element.matches('input,textarea')) return 'textbox'
    if (element.matches('button')) return 'button'
    return ''
  }
  const accessibleName = element => {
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
  const point = element => {
    const rect = element.getBoundingClientRect()
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
  }
  const failure = (code, message) => ({ ok: false, code, message })

  const extractEditableText = element => {
    if (!element) return ''
    if (typeof element.value === 'string' && !element.isContentEditable && element.getAttribute('contenteditable') !== 'true') {
      return element.value.replace(/\r\n?/gu, '\n')
    }
    const children = [...(element.childNodes ?? [])]
    if (children.length === 0) {
      return String(element.textContent ?? element.innerText ?? '').replace(/\u200b/gu, '').replace(/\r\n?/gu, '\n')
    }
    const isBlock = node => node?.nodeType === 1 && /^(?:DIV|P|LI)$/u.test(node.tagName ?? '')
    const walk = (node, insideBlock) => {
      if (node.nodeType === 3) return String(node.nodeValue ?? '').replace(/\u200b/gu, '').replace(/\r\n?/gu, '\n')
      if (node.nodeType !== 1) return ''
      if (node.tagName === 'BR') return '\n'
      const kids = [...(node.childNodes ?? [])]
      let out = ''
      for (let i = 0; i < kids.length; i += 1) {
        const child = kids[i]
        const block = isBlock(child)
        if (block && out.length > 0 && !out.endsWith('\n')) out += '\n'
        let chunk = walk(child, insideBlock || block)
        if (block) {
          // A lone trailing <br> inside an empty block represents one blank line,
          // while a trailing <br> at the end of non-empty block text is a caret anchor.
          if (chunk.endsWith('\n') && chunk !== '\n' && child.lastChild?.nodeName === 'BR') {
            chunk = chunk.slice(0, -1)
          }
          if (i < kids.length - 1 && !chunk.endsWith('\n')) chunk += '\n'
        }
        out += chunk
      }
      return out
    }
    let text = walk(element, false)
    // A single <br> inside an otherwise empty contenteditable root is a placeholder, not a newline.
    if (text === '\n' && String(element.textContent ?? '').replace(/\u200b/gu, '') === '') return ''
    if (text.endsWith('\n') && element.lastChild?.nodeName === 'BR' && !children.some(isBlock)) {
      text = text.slice(0, -1)
    }
    return text
  }

  const nameBoxState = () => {
    const primary = document.querySelector('#t-name-box')
    let box = primary && visible(primary) ? primary : undefined
    if (!box) {
      const fallbacks = [...document.querySelectorAll('input.waffle-name-box')].filter(visible)
      if (fallbacks.length > 1) return failure('SHEETS_NAME_BOX_AMBIGUOUS', `Expected one Name Box, found ${fallbacks.length}`)
      box = fallbacks[0]
    }
    if (!box) return { ok: true, present: false }
    return {
      ok: true,
      present: true,
      hitVisible: hitVisible(box),
      enabled: !disabled(box),
      focused: document.activeElement === box,
      value: String(box.value ?? ''),
      point: point(box),
    }
  }

  const formulaBarState = () => {
    const primary = [...document.querySelectorAll('#t-formula-bar-input .cell-input')].filter(visible)
    let candidates = primary
    if (candidates.length === 0) {
      candidates = [...document.querySelectorAll('#t-formula-bar-input-container [role="textbox"],#t-formula-bar-input-container [role="combobox"],#formula-bar [role="textbox"],#formula-bar [role="combobox"]')].filter(visible)
    }
    if (candidates.length === 0) return { ok: true, present: false }
    if (candidates.length > 1) return failure('SHEETS_FORMULA_BAR_AMBIGUOUS', `Expected one Formula Bar input, found ${candidates.length}`)
    const input = candidates[0]
    const readOnly = disabled(input) || input.getAttribute('contenteditable') === 'false'
    const acOpen = [...document.querySelectorAll('.waffle-ac-renderer,[role="listbox"].waffle-ac-list')].some(visible)
    return {
      ok: true,
      present: true,
      hitVisible: hitVisible(input),
      enabled: !readOnly,
      focused: document.activeElement === input || input.contains(document.activeElement),
      text: extractEditableText(input),
      autocompleteOpen: acOpen,
      point: point(input),
    }
  }

  const inlineEditorActive = () => {
    const inputs = [...document.querySelectorAll('.cell-input')].filter(el => {
      if (el.closest('#t-formula-bar-input,#t-formula-bar-input-container,#formula-bar')) return false
      if (!visible(el)) return false
      return document.activeElement === el || el.contains(document.activeElement)
    })
    return inputs.length > 0
  }

  const dialogState = () => {
    const modals = [...document.querySelectorAll('[role="alertdialog"],[role="dialog"][aria-modal="true"],.modal-dialog')]
      .filter(el => visible(el) && !el.closest('[role="complementary"]'))
    if (modals.length === 0) return { ok: true, open: false }
    const dialog = modals.at(-1)
    const titleEl = dialog.querySelector('[role="heading"],.modal-dialog-title,.modal-dialog-title-text,h1,h2,h3')
    const title = titleEl ? normalize(titleEl.textContent) : ''
    const message = normalize(dialog.innerText || dialog.textContent)
    const buttons = nodes('button', dialog).filter(el => !disabled(el) && hitVisible(el))
    const dismiss = buttons.find(el => /^(?:ok|close|got it|dismiss|cancel)$/iu.test(accessibleName(el))) ?? buttons[0]
    const confirm = buttons.find(el => /^(?:ok|delete|confirm|yes|apply)$/iu.test(accessibleName(el)))
    return {
      ok: true,
      open: true,
      title,
      message,
      dismissPoint: dismiss ? point(dismiss) : undefined,
      confirmPoint: confirm ? point(confirm) : undefined,
    }
  }

  const sheetTabsState = () => {
    const rawTabs = [...document.querySelectorAll('.docs-sheet-tab')].filter(visible)
    const sheetTabs = rawTabs.map(el => {
      const nameEl = el.querySelector('.docs-sheet-tab-name')
      const tabName = String(nameEl ? (nameEl.textContent ?? '') : accessibleName(el)).trim()
      const active = el.classList.contains('docs-sheet-active-tab') || el.getAttribute('aria-selected') === 'true'
      return {
        name: tabName,
        active,
        hitVisible: hitVisible(el),
        point: point(el),
      }
    }).filter(tab => tab.name.length > 0)
    const activeTab = sheetTabs.find(tab => tab.active)
    const allBtn = nodes('button').find(el => accessibleName(el) === 'All Sheets' && hitVisible(el))
    return {
      ok: true,
      activeSheet: activeTab?.name,
      sheetTabs,
      allSheetsPoint: allBtn ? point(allBtn) : undefined,
    }
  }

  const allSheetsMenuState = () => {
    const menus = [...document.querySelectorAll('.goog-menu,[role="menu"]')].filter(visible)
    if (menus.length === 0) return { ok: true, open: false, items: [] }
    const menu = menus.at(-1)
    const itemEls = [...menu.querySelectorAll('[role="menuitem"],[role="menuitemcheckbox"]')].filter(visible)
    const items = itemEls.map(el => {
      const raw = String(el.textContent ?? el.innerText ?? el.getAttribute('aria-label') ?? '').trim()
      return {
        name: raw,
        disabled: disabled(el),
        hitVisible: hitVisible(el),
        point: point(el),
      }
    }).filter(item => item.name.length > 0)
    return { ok: true, open: true, items }
  }

  const saveStatusState = () => {
    const buttons = nodes('button').filter(element => /^(?:Document|Spreadsheet|Presentation) status:/iu.test(accessibleName(element)))
    let label = ''
    if (buttons.length === 1) {
      label = accessibleName(buttons[0])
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

  const readOnlyBadge = () => [...document.querySelectorAll('button,[role="button"],.docs-titlebar-badge')].some(el => (
    visible(el) && /^(?:view only|comment only|request edit access)$/iu.test(accessibleName(el))
  ))

  const stripShortcut = value => normalize(value).replace(/\s*\((?:ctrl|alt|meta|cmd|shift|⌘|⌥|⌃)[^)]*\)$/iu, '').trim()
  const labelMatches = (raw, wanted) => {
    const a = normalize(raw).toLowerCase()
    const b = normalize(wanted).toLowerCase()
    if (!a || !b) return false
    return a === b || stripShortcut(a).toLowerCase() === b
  }
  const selected = el => el.getAttribute('aria-pressed') === 'true'
    || el.getAttribute('aria-checked') === 'true'
    || el.getAttribute('aria-selected') === 'true'
    || el.classList.contains('goog-toolbar-button-checked')
    || el.classList.contains('goog-option-selected')
  const rgbToHex = css => {
    const s = String(css ?? '').trim().toLowerCase()
    if (/^#[0-9a-f]{6}$/u.test(s)) return s
    const m = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*([0-9.]+))?\s*\)$/u.exec(s)
    if (!m) return undefined
    if (m[4] !== undefined && Number(m[4]) === 0) return 'none'
    return `#${[m[1], m[2], m[3]].map(v => Math.max(0, Math.min(255, Number(v))).toString(16).padStart(2, '0')).join('')}`
  }
  const setInputVal = (el, val) => {
    const proto = el.matches('textarea') ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
    if (setter) setter.call(el, val)
    else el.value = val
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
  }
  const findToolbarControl = names => {
    const roots = [document.querySelector('#docs-toolbar'), document.querySelector('[role="toolbar"]'), document].filter(Boolean)
    for (const root of roots) {
      const candidates = [...root.querySelectorAll('[role="button"],button,[role="combobox"],[role="textbox"],input')].filter(visible)
      const matches = candidates.filter(el => names.some(n => labelMatches(accessibleName(el), n)))
      if (matches.length === 0) continue
      const hv = matches.filter(hitVisible)
      const el = hv[0] ?? matches[0]
      const inputEl = el.matches('input') ? el : el.querySelector('input')
      return {
        present: true,
        enabled: !disabled(el),
        pressed: el.hasAttribute('aria-pressed') || el.classList.contains('goog-toolbar-button-checked') ? selected(el) : undefined,
        value: inputEl ? String(inputEl.value ?? '') : accessibleName(el),
        focused: inputEl ? document.activeElement === inputEl : document.activeElement === el,
        hitVisible: hitVisible(el),
        point: point(el),
        ...(inputEl ? { inputPoint: hitVisible(inputEl) ? point(inputEl) : point(el) } : {}),
      }
    }
    return { present: false }
  }
  const formatToolbarState = () => ({
    ok: true,
    controls: {
      bold: findToolbarControl(['Bold']),
      italic: findToolbarControl(['Italic']),
      strikethrough: findToolbarControl(['Strikethrough']),
      underline: findToolbarControl(['Underline']),
      font: findToolbarControl(['Font']),
      fontSize: findToolbarControl(['Font size']),
      color: findToolbarControl(['Text color']),
      fill: findToolbarControl(['Fill color']),
      borders: findToolbarControl(['Borders']),
      merge: findToolbarControl(['Merge cells', 'Unmerge', 'Select merge type']),
      align: findToolbarControl(['Horizontal align']),
      valign: findToolbarControl(['Vertical align']),
      wrap: findToolbarControl(['Text wrapping']),
      moreFormats: findToolbarControl(['More formats']),
      more: findToolbarControl(['More']),
    },
  })
  const colorMenuState = (attribute, value) => {
    const containers = [...document.querySelectorAll('.docs-material-colorpalette-body,.goog-palette,[role="menu"],.docs-material-popover')].filter(visible)
    const roots = containers.length > 0 ? containers : [document]
    const hv = []
    for (const r of roots) {
      for (const el of r.querySelectorAll('[role="gridcell"],[role="button"],button,[role="menuitem"],td,[data-color]')) {
        if (hitVisible(el) && !hv.includes(el)) hv.push(el)
      }
    }
    const reset = hv.filter(el => /^(?:reset|none|transparent)$/iu.test(stripShortcut(accessibleName(el))))
    const custom = hv.filter(el => /^add (?:a )?custom color$/iu.test(stripShortcut(accessibleName(el))))
    const wanted = typeof value === 'string' && /^#[0-9a-f]{6}$/iu.test(value) ? value.toLowerCase() : undefined
    const swatches = hv.filter(el => {
      const lbl = accessibleName(el).toLowerCase()
      const dc = rgbToHex(el.getAttribute('data-color'))
      const bg = containers.length > 0 ? rgbToHex(getComputedStyle(el).backgroundColor) : undefined
      return /#[0-9a-f]{6}\b/u.test(lbl) || (dc && dc !== 'none') || (bg && bg !== 'none')
    })
    const presets = wanted
      ? swatches.filter(el => {
        const lbl = accessibleName(el).toLowerCase()
        const dc = rgbToHex(el.getAttribute('data-color'))
        const bg = containers.length > 0 ? rgbToHex(getComputedStyle(el).backgroundColor) : undefined
        return lbl.includes(wanted) || dc === wanted || bg === wanted
      })
      : []
    const open = containers.length > 0 || reset.length > 0 || custom.length > 0 || swatches.length > 0
    return {
      ok: true,
      open,
      resetPoint: reset[0] ? point(reset[0]) : undefined,
      customPoint: custom[0] ? point(custom[0]) : undefined,
      presetPoint: presets[0] ? point(presets[0]) : undefined,
    }
  }
  const colorDialogState = () => {
    const boxes = nodes('textbox', document, true).filter(el => labelMatches(accessibleName(el), 'Hex color') && hitVisible(el))
    if (boxes.length === 1) {
      const box = boxes[0]
      const dialog = box.closest('[role="dialog"]') ?? document
      const okBtns = nodes('button', dialog).filter(el => labelMatches(accessibleName(el), 'OK') && hitVisible(el))
      const channels = ['R', 'G', 'B'].map(lbl => {
        const inp = [...dialog.querySelectorAll('input')].find(el => el.getAttribute('aria-label') === lbl)
        const txt = inp ? String(inp.value ?? '').trim() : ''
        return /^\d{1,3}$/u.test(txt) && Number(txt) <= 255 ? Number(txt) : undefined
      })
      const parsed = channels.every(v => v !== undefined) ? `#${channels.map(v => v.toString(16).padStart(2, '0')).join('')}` : undefined
      return {
        ok: true,
        open: true,
        enabled: !disabled(box),
        focused: document.activeElement === box,
        value: String(box.value ?? ''),
        ...(parsed !== undefined ? { parsed } : {}),
        point: disabled(box) ? undefined : point(box),
        okPoint: okBtns[0] && !disabled(okBtns[0]) ? point(okBtns[0]) : undefined,
      }
    }
    const gm3Boxes = nodes('textbox').filter(hitVisible).filter(el => /^\s*(?:Hex\s*)+$/iu.test(accessibleName(el)))
    if (gm3Boxes.length !== 1) return { ok: true, open: false }
    const gm3Box = gm3Boxes[0]
    let container = gm3Box.parentElement
    while (container && container !== document.body) {
      const hasSave = nodes('button', container).some(el => labelMatches(accessibleName(el), 'Save') && hitVisible(el))
      if (hasSave) break
      container = container.parentElement
    }
    if (!container) return { ok: true, open: false }
    const saves = nodes('button', container).filter(el => labelMatches(accessibleName(el), 'Save') && hitVisible(el))
    const inputs = nodes('textbox', container).filter(visible)
    const channels = ['R', 'G', 'B'].map(lbl => {
      const re = new RegExp(`^\\s*(?:${lbl}\\s*)+$`, 'iu')
      const inp = inputs.find(el => el.getAttribute('aria-label') === lbl || re.test(accessibleName(el)))
      const txt = inp ? String(inp.value ?? '').trim() : ''
      return /^\d{1,3}$/u.test(txt) && Number(txt) <= 255 ? Number(txt) : undefined
    })
    const parsed = channels.every(v => v !== undefined) ? `#${channels.map(v => v.toString(16).padStart(2, '0')).join('')}` : undefined
    return {
      ok: true,
      open: true,
      enabled: !disabled(gm3Box),
      focused: document.activeElement === gm3Box,
      value: String(gm3Box.value ?? ''),
      ...(parsed !== undefined ? { parsed } : {}),
      point: disabled(gm3Box) ? undefined : point(gm3Box),
      okPoint: saves[0] && !disabled(saves[0]) ? point(saves[0]) : undefined,
    }
  }
  const fontMenuState = wanted => {
    const cleanFont = raw => stripShortcut(raw).replace(/\s*,\s*(?:Normal|Light|Medium|SemiBold|Bold|ExtraBold).*$/iu, '').trim()
    const rows = [...document.querySelectorAll('[role="menuitemcheckbox"],[role="menuitem"],[role="option"]')].filter(visible)
    const open = rows.length > 0 && (document.querySelector('[role="menu"],.goog-menu') !== null)
    const exactRows = rows.filter(el => cleanFont(accessibleName(el)).toLowerCase() === String(wanted ?? '').trim().toLowerCase())
    let matches = exactRows.filter(hitVisible)
    if (matches.length === 0 && exactRows.length === 1 && typeof exactRows[0].scrollIntoView === 'function') {
      exactRows[0].scrollIntoView({ block: 'nearest', inline: 'nearest' })
      matches = exactRows.filter(hitVisible)
    }
    const row = matches.find(selected) ?? matches[0]
    const more = rows.find(el => labelMatches(accessibleName(el), 'More fonts') && hitVisible(el))
    return {
      ok: true,
      open,
      found: Boolean(row),
      checked: row ? selected(row) : false,
      disabled: row ? disabled(row) : false,
      point: row ? point(row) : undefined,
      moreFonts: more && !disabled(more) ? point(more) : undefined,
    }
  }
  const fontDialogState = wanted => {
    const search = nodes('textbox', document, true).find(el => visible(el) && labelMatches(accessibleName(el), 'Search'))
    const list = document.querySelector('[role="listbox"][aria-label*="font" i]')
    if (!search && !list) return { ok: true, open: false }
    const dialog = (list || search).closest('[role="dialog"]') ?? document
    const options = list ? nodes('option', list, true) : []
    const row = options.find(el => stripShortcut(accessibleName(el)).toLowerCase() === String(wanted ?? '').trim().toLowerCase())
    if (row && !hitVisible(row) && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    const done = nodes('button', dialog).find(el => labelMatches(accessibleName(el), 'Done') && hitVisible(el))
    const noFonts = [...dialog.querySelectorAll('*')].some(el => visible(el) && normalize(el.innerText) === 'No fonts found.')
    return {
      ok: true,
      open: true,
      searchValue: search ? String(search.value ?? '') : '',
      searchPoint: search && hitVisible(search) ? point(search) : undefined,
      searchFocused: search ? document.activeElement === search : false,
      noFonts,
      found: Boolean(row),
      checked: row ? selected(row) : false,
      reachable: row ? hitVisible(row) : false,
      point: row && hitVisible(row) ? point(row) : undefined,
      donePoint: done && !disabled(done) ? point(done) : undefined,
    }
  }
  const menuSearchParts = () => {
    const controls = [...new Set([...nodes('combobox'), ...nodes('textbox')])].filter(el => visible(el) && /^(?:Menus|Search the menus)(?:\s*\([^)]+\))?$/iu.test(accessibleName(el)))
    const control = controls[0]
    if (!control) return { ok: true, present: false }
    const input = control.matches('input,textarea') ? control : control.querySelector('input,textarea')
    return input ? { ok: true, present: true, input } : { ok: true, present: false }
  }
  const menuSearchState = () => {
    const parts = menuSearchParts()
    if (!parts.present) return { ok: true, present: false }
    return {
      ok: true,
      present: true,
      enabled: !disabled(parts.input),
      focused: document.activeElement === parts.input,
      value: String(parts.input.value ?? ''),
      point: hitVisible(parts.input) ? point(parts.input) : undefined,
    }
  }
  const setMenuSearchState = val => {
    const parts = menuSearchParts()
    if (!parts.present) return failure('SHEETS_CONTROL_UNAVAILABLE', 'Menu search is unavailable')
    if (disabled(parts.input)) return failure('SHEETS_CONTROL_DISABLED', 'Menu search is disabled')
    setInputVal(parts.input, String(val ?? ''))
    return { ok: true, value: String(parts.input.value ?? ''), readback: String(parts.input.value ?? '') === String(val ?? '') }
  }
  const menuItemState = (wantedName, contains = false) => {
    const all = [...document.querySelectorAll('[role="menuitem"],[role="menuitemcheckbox"],[role="option"]')].filter(visible)
    const wanted = normalize(wantedName).toLowerCase()
    const matched = all.filter(el => {
      const txt = stripShortcut(accessibleName(el)).toLowerCase()
      return contains ? txt.includes(wanted) : (labelMatches(accessibleName(el), wantedName) || txt === wanted)
    })
    let items = matched.filter(hitVisible)
    if (items.length === 0 && matched.length === 1 && typeof matched[0].scrollIntoView === 'function') {
      matched[0].scrollIntoView({ block: 'nearest', inline: 'nearest' })
      items = matched.filter(hitVisible)
    }
    if (items.length === 0) return { ok: true, present: false }
    return {
      ok: true,
      present: true,
      disabled: disabled(items[0]),
      matchedName: accessibleName(items[0]),
      point: disabled(items[0]) ? undefined : point(items[0]),
    }
  }
  const dropdownMenuState = names => {
    const roots = [...document.querySelectorAll('[role="menu"],[role="listbox"],.goog-menu,.docs-material-popover')].filter(visible)
    if (roots.length === 0) return { ok: true, open: false }
    const candidates = roots.flatMap(r => [...r.querySelectorAll('[role="menuitem"],[role="menuitemcheckbox"],[role="option"],[role="button"],button')]).filter(hitVisible)
    for (const wanted of names ?? []) {
      const hit = candidates.find(el => labelMatches(accessibleName(el), wanted))
      if (hit) {
        return {
          ok: true,
          open: true,
          matchedName: accessibleName(hit),
          disabled: disabled(hit),
          point: disabled(hit) ? undefined : point(hit),
        }
      }
    }
    return { ok: true, open: true, matchedName: undefined }
  }
  const numberFormatDialogState = () => {
    const modals = [...document.querySelectorAll('[role="dialog"],.modal-dialog')].filter(visible)
    const dialog = modals.find(el => /custom number format/iu.test(accessibleName(el) + ' ' + normalize(el.innerText)))
    if (!dialog) return { ok: true, open: false }
    const inp = [...dialog.querySelectorAll('input,[role="textbox"]')].find(el => visible(el) && !disabled(el))
    const apply = nodes('button', dialog).find(el => labelMatches(accessibleName(el), 'Apply') && hitVisible(el))
    return {
      ok: true,
      open: true,
      inputPoint: inp && hitVisible(inp) ? point(inp) : undefined,
      focused: inp ? document.activeElement === inp : false,
      value: inp ? String(inp.value ?? '') : '',
      applyPoint: apply && !disabled(apply) ? point(apply) : undefined,
    }
  }
  const addSheetButtonState = () => {
    const btn = [...document.querySelectorAll('.docs-sheet-add-button,button,[role="button"]')].find(el => visible(el) && (el.classList.contains('docs-sheet-add-button') || labelMatches(accessibleName(el), 'Add sheet')))
    if (!btn) return { ok: true, present: false }
    return {
      ok: true,
      present: true,
      enabled: !disabled(btn),
      hitVisible: hitVisible(btn),
      point: point(btn),
    }
  }
  const sheetTabDropdownState = sheetName => {
    const tabs = [...document.querySelectorAll('.docs-sheet-tab')].filter(visible)
    const tab = tabs.find(el => {
      const nameEl = el.querySelector('.docs-sheet-tab-name')
      const txt = String(nameEl ? (nameEl.textContent ?? '') : accessibleName(el)).trim()
      return txt === String(sheetName ?? '').trim()
    })
    if (!tab) return { ok: true, present: false }
    const drop = tab.querySelector('.docs-sheet-tab-dropdown,.docs-sheet-tab-menu-button,[aria-haspopup="menu"]')
    const active = tab.classList.contains('docs-sheet-active-tab') || tab.getAttribute('aria-selected') === 'true'
    return {
      ok: true,
      present: true,
      active,
      hitVisible: hitVisible(tab),
      point: point(tab),
      dropdownPoint: drop && visible(drop) ? point(drop) : point(tab),
    }
  }
  const sheetTabRenameInputState = () => {
    const el = [...document.querySelectorAll('.docs-sheet-tab input,.docs-sheet-tab-name[contenteditable="true"],input.docs-sheet-rename-input')].find(visible)
    if (!el) return { ok: true, open: false }
    return {
      ok: true,
      open: true,
      focused: document.activeElement === el || el.contains(document.activeElement),
      value: typeof el.value === 'string' ? el.value : extractEditableText(el),
      point: hitVisible(el) ? point(el) : undefined,
    }
  }
  const resizeDialogState = () => {
    const modals = [...document.querySelectorAll('[role="dialog"],.modal-dialog')].filter(visible)
    const dialog = modals.find(el => /resize\s+(?:row|column|rows|columns)/iu.test(normalize(el.innerText)))
    if (!dialog) return { ok: true, open: false }
    const specify = [...dialog.querySelectorAll('[role="radio"],input[type="radio"]')].find(el => /specify/iu.test(accessibleName(el) + ' ' + normalize(el.closest('label')?.textContent ?? '')))
    const inp = [...dialog.querySelectorAll('input:not([type="radio"]):not([type="checkbox"]),[role="spinbutton"],[role="textbox"]')].find(visible)
    const okBtn = nodes('button', dialog).find(el => /^(?:ok|apply)$/iu.test(accessibleName(el)) && hitVisible(el))
    return {
      ok: true,
      open: true,
      specifyChecked: specify ? (specify.checked === true || specify.getAttribute('aria-checked') === 'true') : true,
      specifyPoint: specify && hitVisible(specify.closest('label') ?? specify) ? point(specify.closest('label') ?? specify) : undefined,
      inputPoint: inp && hitVisible(inp) ? point(inp) : undefined,
      focused: inp ? document.activeElement === inp : false,
      value: inp ? String(inp.value ?? '') : '',
      okPoint: okBtn && !disabled(okBtn) ? point(okBtn) : undefined,
    }
  }
  const findReplaceDialogState = () => {
    const modals = [...document.querySelectorAll('[role="dialog"],.modal-dialog')].filter(visible)
    const dialog = modals.find(el => /find and replace/iu.test(normalize(el.innerText)))
    if (!dialog) return { ok: true, open: false }
    const textboxes = [...dialog.querySelectorAll('input[type="text"],input:not([type]),[role="textbox"]')].filter(visible)
    const findEl = textboxes.find(el => /^find$/iu.test(accessibleName(el))) ?? textboxes[0]
    const replaceEl = textboxes.find(el => /^replace with$/iu.test(accessibleName(el))) ?? textboxes[1]
    const rangeEl = textboxes.find(el => /specific range|range/iu.test(accessibleName(el)))
    const checkbox = lbl => {
      const box = [...dialog.querySelectorAll('[role="checkbox"],input[type="checkbox"]')].find(el => {
        const host = el.closest('label') ?? el.parentElement
        return visible(el) && new RegExp(lbl, 'iu').test(`${accessibleName(el)} ${normalize(host?.textContent ?? '')}`)
      })
      if (!box) return { present: false }
      const checked = box.checked === true || box.getAttribute('aria-checked') === 'true'
      return { present: true, checked, point: hitVisible(box) ? point(box) : undefined }
    }
    const btn = lbl => {
      const b = nodes('button', dialog).find(el => labelMatches(accessibleName(el), lbl) && hitVisible(el))
      return b ? { present: true, enabled: !disabled(b), point: point(b) } : { present: false }
    }
    const scopeEl = [...dialog.querySelectorAll('[role="listbox"],[role="combobox"],select')].find(visible)
    const counterEl = dialog.querySelector('.waffle-find-replace-count,[data-find-counter]')
    const rawCounter = normalize(counterEl ? counterEl.textContent : dialog.innerText)
    const cntMatch = /(\d+)\s+of\s+(\d+)/iu.exec(rawCounter)
    return {
      ok: true,
      open: true,
      findInput: findEl ? { present: true, focused: document.activeElement === findEl, value: String(findEl.value ?? ''), point: hitVisible(findEl) ? point(findEl) : undefined } : { present: false },
      replaceInput: replaceEl ? { present: true, focused: document.activeElement === replaceEl, value: String(replaceEl.value ?? ''), point: hitVisible(replaceEl) ? point(replaceEl) : undefined } : { present: false },
      rangeInput: rangeEl ? { present: true, focused: document.activeElement === rangeEl, value: String(rangeEl.value ?? ''), point: hitVisible(rangeEl) ? point(rangeEl) : undefined } : { present: false },
      scopeDropdown: scopeEl ? { present: true, value: accessibleName(scopeEl) || String(scopeEl.value ?? ''), point: hitVisible(scopeEl) ? point(scopeEl) : undefined } : { present: false },
      matchCase: checkbox('match case'),
      entireCell: checkbox('entire cell'),
      searchFormulas: checkbox('within formulas|search within formulas'),
      searchRegExp: checkbox('regular expressions'),
      findBtn: btn('Find'),
      replaceBtn: btn('Replace'),
      replaceAllBtn: btn('Replace all'),
      doneBtn: btn('Done'),
      counter: cntMatch ? { current: Number(cntMatch[1]), total: Number(cntMatch[2]), raw: cntMatch[0] } : (/0\s+of\s+0|no matches/iu.test(rawCounter) ? { current: 0, total: 0, raw: rawCounter } : { current: undefined, total: undefined, raw: '' }),
    }
  }

  switch (command) {
    case 'nameBox': return nameBoxState()
    case 'formulaBar': return formulaBarState()
    case 'sheetTabs': return sheetTabsState()
    case 'allSheetsMenu': return allSheetsMenuState()
    case 'saveStatus': return saveStatusState()
    case 'dialog': return dialogState()
    case 'formatToolbar': return formatToolbarState()
    case 'colorMenu': return colorMenuState(args.attribute, args.value)
    case 'colorDialog': return colorDialogState()
    case 'fontMenu': return fontMenuState(args.value)
    case 'fontDialog': return fontDialogState(args.value)
    case 'menuSearch': return menuSearchState()
    case 'setMenuSearch': return setMenuSearchState(args.value)
    case 'menuItem': return menuItemState(args.name, args.contains === true)
    case 'dropdownMenu': return dropdownMenuState(args.names)
    case 'numberFormatDialog': return numberFormatDialogState()
    case 'addSheetButton': return addSheetButtonState()
    case 'sheetTabDropdown': return sheetTabDropdownState(args.sheet)
    case 'sheetTabRenameInput': return sheetTabRenameInputState()
    case 'resizeDialog': return resizeDialogState()
    case 'findReplaceDialog': return findReplaceDialogState()
    case 'state': {
      const nameBox = nameBoxState()
      if (!nameBox.ok) return nameBox
      const formulaBar = formulaBarState()
      if (!formulaBar.ok) return formulaBar
      const dialog = dialogState()
      const tabs = sheetTabsState()
      const readOnly = readOnlyBadge() || (formulaBar.present && !formulaBar.enabled)
      return {
        ok: true,
        readOnly,
        dialog,
        nameBox,
        formulaBar,
        inlineEditorActive: inlineEditorActive(),
        ...tabs,
        title: document.title,
      }
    }
    default: return failure('BAD_PROBE', `Unknown Sheets probe ${String(command ?? args?.command ?? '')}`)
  }
}

export function makeSheetsError(stage, code, message, mutationPossible = false) {
  const error = new Error(`[${stage}] ${message}`)
  error.code = code
  error.stage = stage
  error.mutationPossible = mutationPossible
  return error
}

export function wrapDriverError(makeError, stage, code, error, mutationPossible = false) {
  if (error?.code === 'COMMAND_ABORTED') return error
  if (error && typeof error.code === 'string' && error.code.startsWith('SHEETS_')) {
    if (typeof error.mutationPossible !== 'boolean') error.mutationPossible = Boolean(mutationPossible)
    return error
  }
  return makeError(stage, code, error instanceof Error ? error.message : String(error), mutationPossible)
}

export function defaultIsMac() {
  const value = typeof navigator === 'object' ? (navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || '') : ''
  return /mac/iu.test(value)
}

export function recordStage(context, stage, durationMs) {
  if (!context || typeof stage !== 'string' || !Number.isFinite(durationMs) || durationMs < 0) return
  context.stageTimings ??= {}
  context.stageTimings[stage] = (context.stageTimings[stage] ?? 0) + Math.round(durationMs)
}

export function checkDeadline(context, stage) {
  context.driver.assertCommandActive?.(context.settings?.signal)
  if (context.driver.now() >= context.deadline) {
    throw context.makeError(stage, 'SHEETS_DEADLINE', `The Sheets operation exceeded ${context.deadlineMs / 1000}s`, context.mutationPossible)
  }
}

export async function checkCurrentTab(context, stage, { allowGidChange = false } = {}) {
  checkDeadline(context, stage)
  let current
  try {
    current = await context.driver.getTab(context.tab.id)
  } catch (error) {
    throw wrapDriverError(context.makeError, stage, 'SHEETS_TAB_CHECK_FAILED', error, context.mutationPossible)
  }
  const ok = allowGidChange
    ? sheetsSameSpreadsheet(context.initialUrl, current?.url)
    : sheetsSameTab(context.initialUrl, current?.url)
  if (!current || current.id !== context.tab.id || !ok) {
    throw context.makeError(stage, 'SHEETS_STALE_TAB', 'The active spreadsheet tab or sheet changed; no further mutation was attempted', context.mutationPossible)
  }
  checkDeadline(context, stage)
  return current
}

export async function probeSheets(context, stage, command, args = {}) {
  checkDeadline(context, stage)
  let result
  try {
    result = await context.driver.runInTab(context.tab.id, context.probeFn, [command, args], 4_000)
  } catch (error) {
    throw wrapDriverError(context.makeError, stage, 'SHEETS_PROBE_FAILED', error, context.mutationPossible)
  }
  if (!result?.ok) {
    throw context.makeError(stage, result?.code ?? 'SHEETS_PROBE_FAILED', result?.message ?? 'The Sheets page probe returned no result', context.mutationPossible)
  }
  checkDeadline(context, stage)
  return result
}

export async function waitSheets(context, stage, command, args, predicate, timeoutMs = SHEETS_WAIT_MS) {
  const end = Math.min(context.deadline, context.driver.now() + timeoutMs)
  let latest
  while (context.driver.now() < end) {
    latest = await probeSheets(context, stage, command, args)
    if (predicate(latest)) return latest
    await context.driver.sleep(60)
  }
  throw context.makeError(stage, 'SHEETS_WAIT_TIMEOUT', `Sheets did not reach the required ${stage} state`, context.mutationPossible)
}

export async function dispatchInput(context, stage, mutates, fn, options = {}) {
  await checkCurrentTab(context, stage, options)
  try {
    await context.driver.withDebugger(context.tab.id, () => {
      if (mutates) context.mutationPossible = true
      return fn(context.tab.id)
    })
  } catch (error) {
    throw wrapDriverError(context.makeError, stage, 'SHEETS_INPUT_FAILED', error, context.mutationPossible)
  }
  checkDeadline(context, stage)
}

export async function fetchSheetsExport(context, stage, format, options = {}) {
  await checkCurrentTab(context, stage, options)
  try {
    const fetchOpts = {
      ...(options.allowCache ? { allowCache: options.allowCache } : {}),
      ...(options.cacheSource ? { cacheSource: options.cacheSource } : {}),
      ...(options.gid !== undefined ? { gid: options.gid } : context.gid !== undefined ? { gid: context.gid } : {}),
    }
    const res = await context.driver.fetchExport(context.initialUrl, format, fetchOpts)
    await checkCurrentTab(context, stage, options)
    context.exportStats ??= { calls: 0, cacheHits: 0, rateLimitRetries: 0, rateLimitWaitMs: 0 }
    context.exportStats.calls += 1
    if (res?.fromCache === true) context.exportStats.cacheHits += 1
    if (Number.isFinite(Number(res?.rateLimitRetries))) context.exportStats.rateLimitRetries += Number(res.rateLimitRetries)
    if (Number.isFinite(Number(res?.rateLimitWaitMs))) context.exportStats.rateLimitWaitMs += Number(res.rateLimitWaitMs)
    return res
  } catch (error) {
    throw wrapDriverError(context.makeError, stage, error?.code ?? 'SHEETS_EXPORT_FAILED', error, context.mutationPossible)
  }
}

export async function dismissOpenModal(context, stage, dialog) {
  if (!dialog?.open) return
  if (dialog.dismissPoint) {
    await dispatchInput(context, stage, false, id => context.driver.trustedClick(id, dialog.dismissPoint.x, dialog.dismissPoint.y)).catch(() => {})
  } else {
    await dispatchInput(context, stage, false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Escape, 0)).catch(() => {})
  }
}

export function classifyDialogError(dialog) {
  const combined = `${dialog?.title ?? ''} ${dialog?.message ?? ''}`
  if (/protected|permission|only edit|shouldn't be changed accidentally|contact(?:ing)? the owner/iu.test(combined)) {
    return { code: 'SHEETS_PROTECTED_CELL', message: `Protected cell or range rejected the edit: ${dialog.message || dialog.title}` }
  }
  if (/validation|invalid|violates/iu.test(combined)) {
    return { code: 'SHEETS_VALIDATION_REJECTED', message: `Data validation rejected the cell value: ${dialog.message || dialog.title}` }
  }
  return { code: 'SHEETS_EDIT_REJECTED', message: `Sheets rejected the edit with dialog: ${dialog.message || dialog.title || 'modal dialog'}` }
}

export async function switchSheetTab(context, initialState, targetSheet) {
  const matches = (initialState.sheetTabs ?? []).filter(tab => tab.name === targetSheet)
  if (matches.length > 1) {
    throw context.makeError('sheet-switch', 'SHEETS_TAB_AMBIGUOUS', `Found multiple sheet tabs named ${JSON.stringify(targetSheet)}`, false)
  }
  if (matches.length === 1 && matches[0].hitVisible && matches[0].point) {
    await dispatchInput(context, 'sheet-switch-click', false, id => context.driver.trustedClick(id, matches[0].point.x, matches[0].point.y), { allowGidChange: true })
  } else if (initialState.allSheetsPoint) {
    await dispatchInput(context, 'sheet-switch-menu', false, id => context.driver.trustedClick(id, initialState.allSheetsPoint.x, initialState.allSheetsPoint.y), { allowGidChange: true })
    const menu = await waitSheets(context, 'sheet-switch-menu', 'allSheetsMenu', {}, state => state.open && state.items.length > 0)
    const menuMatches = menu.items.filter(item => item.name === targetSheet)
    if (menuMatches.length !== 1 || menuMatches[0].disabled || !menuMatches[0].point) {
      await dispatchInput(context, 'sheet-switch-dismiss', false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Escape, 0), { allowGidChange: true }).catch(() => {})
      if (menuMatches.length > 1) {
        throw context.makeError('sheet-switch', 'SHEETS_TAB_AMBIGUOUS', `Found multiple sheet tabs named ${JSON.stringify(targetSheet)}`, false)
      }
      const available = menu.items.map(item => JSON.stringify(item.name)).join(', ')
      throw context.makeError('sheet-switch', 'SHEETS_TAB_NOT_FOUND', `Sheet tab ${JSON.stringify(targetSheet)} not found (available: ${available || 'none'})`, false)
    }
    await dispatchInput(context, 'sheet-switch-click', false, id => context.driver.trustedClick(id, menuMatches[0].point.x, menuMatches[0].point.y), { allowGidChange: true })
  } else {
    const available = (initialState.sheetTabs ?? []).map(tab => JSON.stringify(tab.name)).join(', ')
    throw context.makeError('sheet-switch', 'SHEETS_TAB_NOT_FOUND', `Sheet tab ${JSON.stringify(targetSheet)} not found (available: ${available || 'none'})`, false)
  }

  const end = Math.min(context.deadline, context.driver.now() + 4_000)
  while (context.driver.now() < end) {
    const tabs = await probeSheets(context, 'sheet-switch-settle', 'sheetTabs')
    const current = await checkCurrentTab(context, 'sheet-switch-settle', { allowGidChange: true })
    const newGid = sheetsGid(current.url)
    if (tabs.activeSheet === targetSheet && (newGid !== context.gid || newGid !== undefined || tabs.sheetTabs.length <= 1)) {
      context.initialUrl = current.url
      context.gid = newGid
      return targetSheet
    }
    await context.driver.sleep(60)
  }
  throw context.makeError('sheet-switch-settle', 'SHEETS_WAIT_TIMEOUT', `Timed out waiting for sheet ${JSON.stringify(targetSheet)} to become active`, false)
}

export async function navigateToCell(context, targetCell, stagePrefix = 'nav') {
  const box = await probeSheets(context, `${stagePrefix}-probe`, 'nameBox')
  if (!box.present || !box.enabled || !box.hitVisible || !box.point) {
    throw context.makeError(`${stagePrefix}-probe`, 'SHEETS_CONTROL_UNAVAILABLE', 'The Google Sheets Name Box is unavailable or covered', context.mutationPossible)
  }
  await dispatchInput(context, `${stagePrefix}-focus`, false, id => context.driver.trustedClick(id, box.point.x, box.point.y))
  await waitSheets(context, `${stagePrefix}-focus`, 'nameBox', {}, state => state.focused === true)
  const selectMask = context.isMac ? SHEETS_MODIFIER_META : SHEETS_MODIFIER_CTRL
  await dispatchInput(context, `${stagePrefix}-select`, false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.A, selectMask, ['selectAll']))
  await dispatchInput(context, `${stagePrefix}-type`, false, id => context.driver.insertTrustedText(id, targetCell))
  await waitSheets(context, `${stagePrefix}-type`, 'nameBox', {}, state => state.focused === true && state.value.trim().toUpperCase() === targetCell)
  await dispatchInput(context, `${stagePrefix}-commit`, false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Enter, 0))

  const end = Math.min(context.deadline, context.driver.now() + SHEETS_WAIT_MS)
  let settled
  while (context.driver.now() < end) {
    const dialog = await probeSheets(context, `${stagePrefix}-dialog`, 'dialog')
    if (dialog.open) {
      await dismissOpenModal(context, `${stagePrefix}-dialog-dismiss`, dialog)
      throw context.makeError(`${stagePrefix}-bounds`, 'SHEETS_CELL_OUT_OF_BOUNDS', `Cell ${targetCell} was rejected by Sheets: ${dialog.message || dialog.title}`, context.mutationPossible)
    }
    const current = await probeSheets(context, `${stagePrefix}-settle`, 'nameBox')
    if (!current.focused) {
      settled = current
      break
    }
    await context.driver.sleep(60)
  }
  if (!settled) {
    throw context.makeError(`${stagePrefix}-settle`, 'SHEETS_WAIT_TIMEOUT', `Name Box did not commit navigation to ${targetCell}`, context.mutationPossible)
  }

  const rawValue = String(settled.value ?? '').trim().toUpperCase()
  const parsed = parseA1Range(rawValue)
  if (!parsed) {
    throw context.makeError(`${stagePrefix}-bounds`, 'SHEETS_CELL_OUT_OF_BOUNDS', `Could not navigate to ${targetCell}; Name Box settled on ${JSON.stringify(settled.value)}`, context.mutationPossible)
  }
  if (!parsed.isRange && parsed.start.cell === targetCell) {
    return { mergedRange: undefined }
  }
  if (parsed.isRange && parsed.start.cell === targetCell) {
    return { mergedRange: `${parsed.start.cell}:${parsed.end.cell}` }
  }
  if (parsed.isRange && parsed.start.cell !== targetCell) {
    throw context.makeError(
      `${stagePrefix}-merged`,
      'SHEETS_MERGED_CELL_INTERIOR',
      `Cell ${targetCell} is inside merged range ${parsed.start.cell}:${parsed.end.cell}; edit its top-left anchor ${parsed.start.cell} instead`,
      context.mutationPossible,
    )
  }
  throw context.makeError(
    `${stagePrefix}-bounds`,
    'SHEETS_CELL_OUT_OF_BOUNDS',
    `Could not navigate to ${targetCell}; Name Box settled on ${rawValue}`,
    context.mutationPossible,
  )
}

/**
 * Select any A1 cell, A1 range, row range (`1:1`), or column range (`A:B`)
 * via the Name Box without relaxing bounds or merged-cell protections.
 */
export async function navigateToTarget(context, target, stagePrefix = 'nav-target') {
  const parsedTarget = typeof target === 'string' ? parseSheetsTarget(target) : target
  if (!parsedTarget) {
    throw context.makeError(`${stagePrefix}-validate`, 'SHEETS_BAD_TARGET', `Invalid target ${JSON.stringify(target)}`, context.mutationPossible)
  }
  if (parsedTarget.kind === 'cell') {
    const res = await navigateToCell(context, parsedTarget.canonical, stagePrefix)
    return { ...parsedTarget, settled: res.mergedRange ?? parsedTarget.canonical, mergedRange: res.mergedRange }
  }
  const box = await probeSheets(context, `${stagePrefix}-probe`, 'nameBox')
  if (!box.present || !box.enabled || !box.hitVisible || !box.point) {
    throw context.makeError(`${stagePrefix}-probe`, 'SHEETS_CONTROL_UNAVAILABLE', 'The Google Sheets Name Box is unavailable or covered', context.mutationPossible)
  }
  await dispatchInput(context, `${stagePrefix}-focus`, false, id => context.driver.trustedClick(id, box.point.x, box.point.y))
  await waitSheets(context, `${stagePrefix}-focus`, 'nameBox', {}, state => state.focused === true)
  const selectMask = context.isMac ? SHEETS_MODIFIER_META : SHEETS_MODIFIER_CTRL
  await dispatchInput(context, `${stagePrefix}-select`, false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.A, selectMask, ['selectAll']))
  await dispatchInput(context, `${stagePrefix}-type`, false, id => context.driver.insertTrustedText(id, parsedTarget.canonical))
  await waitSheets(context, `${stagePrefix}-type`, 'nameBox', {}, state => state.focused === true && state.value.trim().toUpperCase() === parsedTarget.canonical)
  await dispatchInput(context, `${stagePrefix}-commit`, false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Enter, 0))

  const end = Math.min(context.deadline, context.driver.now() + SHEETS_WAIT_MS)
  let settled
  while (context.driver.now() < end) {
    const dialog = await probeSheets(context, `${stagePrefix}-dialog`, 'dialog')
    if (dialog.open) {
      await dismissOpenModal(context, `${stagePrefix}-dialog-dismiss`, dialog)
      throw context.makeError(`${stagePrefix}-bounds`, 'SHEETS_CELL_OUT_OF_BOUNDS', `Target ${parsedTarget.canonical} was rejected by Sheets: ${dialog.message || dialog.title}`, context.mutationPossible)
    }
    const current = await probeSheets(context, `${stagePrefix}-settle`, 'nameBox')
    if (!current.focused) {
      settled = current
      break
    }
    await context.driver.sleep(60)
  }
  if (!settled) {
    throw context.makeError(`${stagePrefix}-settle`, 'SHEETS_WAIT_TIMEOUT', `Name Box did not commit navigation to ${parsedTarget.canonical}`, context.mutationPossible)
  }
  const settledTarget = parseSheetsTarget(settled.value)
  if (!settledTarget) {
    throw context.makeError(`${stagePrefix}-bounds`, 'SHEETS_CELL_OUT_OF_BOUNDS', `Could not navigate to ${parsedTarget.canonical}; Name Box settled on ${JSON.stringify(settled.value)}`, context.mutationPossible)
  }
  return { ...parsedTarget, settled: settledTarget.canonical }
}

/**
 * Execute a Google Sheets menu command via Help/Menu Search (`Alt+/`), matching
 * one or more exact (or optional substring) menu item names.
 */
export async function runSheetsMenuCommand(context, stage, query, itemNames, { contains = false, mutates = true } = {}) {
  const candidates = Array.isArray(itemNames) ? itemNames : [itemNames]
  let bar = await probeSheets(context, `${stage}-probe`, 'menuSearch')
  if (!bar.present) {
    await dispatchInput(context, `${stage}-open`, false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Slash, SHEETS_MODIFIER_ALT))
    bar = await waitSheets(context, `${stage}-open`, 'menuSearch', {}, current => current.present === true)
  }
  if (!bar.enabled) {
    throw context.makeError(`${stage}-open`, 'SHEETS_CONTROL_UNAVAILABLE', 'Sheets menu search is disabled or unavailable', context.mutationPossible)
  }
  if (!bar.focused && bar.point) {
    await dispatchInput(context, `${stage}-focus`, false, id => context.driver.trustedClick(id, bar.point.x, bar.point.y))
  }
  await probeSheets(context, `${stage}-type`, 'setMenuSearch', { value: query })
  const end = Math.min(context.deadline, context.driver.now() + 2_000)
  let foundItem
  while (context.driver.now() < end) {
    for (const candidate of candidates) {
      const probe = await probeSheets(context, `${stage}-item`, 'menuItem', { name: candidate, contains })
      if (probe.present) {
        foundItem = probe
        break
      }
    }
    if (foundItem) break
    await context.driver.sleep(60)
  }
  if (!foundItem) {
    await dispatchInput(context, `${stage}-escape`, false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Escape, 0)).catch(() => {})
    throw context.makeError(`${stage}-item`, 'SHEETS_CONTROL_UNAVAILABLE', `Menu command ${candidates[0]} did not appear via menu search (${query})`, context.mutationPossible)
  }
  if (foundItem.disabled || !foundItem.point) {
    await dispatchInput(context, `${stage}-escape`, false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Escape, 0)).catch(() => {})
    throw context.makeError(`${stage}-item`, 'SHEETS_CONTROL_DISABLED', `Menu command ${foundItem.matchedName ?? candidates[0]} is disabled`, context.mutationPossible)
  }
  await dispatchInput(context, `${stage}-click`, mutates, id => context.driver.trustedClick(id, foundItem.point.x, foundItem.point.y))
  await context.driver.sleep(60)
  return foundItem
}

export async function sheetsFinish(context, details) {
  const action = details.action ?? context.action ?? 'edit_cell'
  const rateLimit = context?.exportStats?.rateLimitRetries > 0
    ? { exportRateLimit: { retries: context.exportStats.rateLimitRetries, waitMs: context.exportStats.rateLimitWaitMs } }
    : {}
  const stageTimings = context?.stageTimings && Object.keys(context.stageTimings).length > 0
    ? { stageTimings: { ...context.stageTimings } }
    : {}
  const skipVerifiedView = (details.status === 'completed' || details.status === 'already_applied' || details.status === 'not_found')
    && (details.verifiedBy === 'export' || (action === 'structure' && details.verifiedBy === 'sheet-tab'))
  if (skipVerifiedView) {
    context.driver.invalidateCanvasImageBases?.(context.tab.id)
    const current = await checkCurrentTab(context, 'final-summary', { allowGidChange: details.allowGidChange === true })
    const tabOut = context.driver.tabSummary ? context.driver.tabSummary(current) : { id: current.id, title: current.title ?? '', url: current.url ?? '' }
    return {
      op: 'sheets',
      ...details.observed === undefined ? {} : { observed: details.observed },
      view: 'none',
      screenshotSkipped: true,
      capture: { status: 'skipped', reason: 'SHEETS_EXPORT_VERIFIED' },
      tab: tabOut,
      sheets: {
        action,
        ...details.payload,
        ...rateLimit,
        ...stageTimings,
      },
    }
  }
  checkDeadline(context, 'final-snapshot')
  let shot
  try {
    shot = await context.driver.snapshot(context.settings, context.tab)
  } catch (error) {
    throw wrapDriverError(context.makeError, 'final-snapshot', 'SHEETS_SNAPSHOT_FAILED', error, context.mutationPossible)
  }
  return {
    ...shot,
    op: 'sheets',
    ...details.observed === undefined ? {} : { observed: details.observed },
    mutationPossible: context.mutationPossible,
    sheets: {
      action,
      ...details.payload,
      ...rateLimit,
      ...stageTimings,
    },
  }
}

/**
 * Wait for Drive save-status settle, run an early verification attempt, and poll
 * exponentially up to `SHEETS_VERIFY_WINDOW_MS` / `SHEETS_VERIFY_MAX_EXPORTS`.
 */
export async function settleAndVerifyExport(context, verifyOnce, options = {}) {
  const { driver } = context
  const windowMs = Number.isFinite(options.windowMs) ? options.windowMs : SHEETS_VERIFY_WINDOW_MS
  const maxExports = Number.isFinite(options.maxExports) ? options.maxExports : SHEETS_VERIFY_MAX_EXPORTS
  const verifyStart = driver.now()
  const verifyWindowEnd = Math.min(context.deadline, verifyStart + windowMs)
  let verifyExports = 0
  let verified = false
  let verifiedValue
  let lastCheck = { ok: false }
  let collateralFailure

  const runAttempt = async () => {
    if (verifyExports >= maxExports) return { ok: false, exhausted: true }
    verifyExports += 1
    try {
      const check = await verifyOnce(verifyExports)
      if (check?.ok) {
        verified = true
        verifiedValue = check.value
      }
      lastCheck = check ?? { ok: false }
      return lastCheck
    } catch (error) {
      if (error?.code === 'SHEETS_COLLATERAL_CHANGE') collateralFailure = error
      throw error
    }
  }

  try {
    await googleVerifyInitialSettle(context, verifyWindowEnd, {
      probeSaveStatus: async () => {
        try {
          return await probeSheets(context, 'verify-save-status', 'saveStatus')
        } catch (error) {
          if (error?.code === 'SHEETS_DEADLINE' || error?.code === 'SHEETS_STALE_TAB') throw error
          return undefined
        }
      },
      recordStage: (name, value) => recordStage(context, name, value),
      early: async () => (await runAttempt()).ok === true,
      propagateCodes: SHEETS_VERIFY_EARLY_PROPAGATE,
    })

    let delayMs = 400
    while (!verified && !lastCheck.exhausted && driver.now() < verifyWindowEnd) {
      const check = await runAttempt()
      if (check.ok || check.exhausted) break
      const wait = Math.min(delayMs, Math.max(0, verifyWindowEnd - driver.now()))
      if (wait <= 0) break
      await driver.sleep(wait)
      delayMs = Math.min(2_000, delayMs * 2)
    }
    recordStage(context, 'verifyExportMs', driver.now() - verifyStart)
    return { ok: verified, value: verifiedValue, last: lastCheck, attempts: verifyExports }
  } catch (error) {
    throw collateralFailure ?? error
  }
}

export async function runSheetsTabAction(settings, action, driver, fn, options = {}) {
  const makeError = driver?.makeError ?? makeSheetsError
  let tab
  try {
    const windowId = await driver.getWindowId()
    tab = await driver.getActiveTab(windowId)
  } catch (error) {
    throw wrapDriverError(makeError, 'validate-tab', 'SHEETS_TAB_CHECK_FAILED', error, false)
  }
  if (tab?.id === undefined || !sheetsUrl(tab.url)) {
    throw makeError('validate-tab', 'SHEETS_URL_UNSUPPORTED', 'The active tab must be an https://docs.google.com/spreadsheets/d/ URL', false)
  }
  const deadlineMs = Number.isFinite(driver?.deadlineMs)
    ? driver.deadlineMs
    : (Number.isFinite(options?.deadlineMs) ? options.deadlineMs : SHEETS_DEADLINE_MS)
  const runLocked = async () => {
    const context = {
      settings,
      action,
      tab,
      driver,
      makeError,
      probeFn: driver?.probe ?? sheetsPageProbe,
      isMac: driver?.isMac ? driver.isMac() : defaultIsMac(),
      initialUrl: tab.url,
      gid: sheetsGid(tab.url),
      deadlineMs,
      deadline: driver.now() + deadlineMs,
      mutationPossible: false,
      stageTimings: {},
    }
    let timer
    try {
      return await Promise.race([
        fn(context),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(makeError('deadline', 'SHEETS_DEADLINE', `The Sheets operation exceeded ${deadlineMs / 1000}s`, context.mutationPossible)), deadlineMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  const lockMap = driver?.tabLocks ?? SHEETS_TAB_LOCKS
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

/**
 * Commit one normalized string value into the already-selected top-left cell
 * (`value === ''` dispatches Delete in grid mode; non-empty edits via Formula Bar).
 * Returns `{ ok: true }` or `{ ok: false, observed, verifiedBy, code, stage, message, after? }`.
 */
export async function commitCellValue(context, { cell, mergedRange, beforeRaw, value }) {
  const { driver } = context
  if (value === '') {
    const preClearBox = await probeSheets(context, 'pre-clear-check', 'nameBox')
    const preClearBar = await probeSheets(context, 'pre-clear-check', 'formulaBar')
    const boxText = String(preClearBox.value ?? '').trim().toUpperCase()
    const expectedBox = mergedRange ?? cell
    if (preClearBox.focused || preClearBar.focused || (boxText !== cell && boxText !== expectedBox)) {
      throw context.makeError('pre-clear-check', 'SHEETS_SELECTION_DRIFTED', `Expected selection on ${expectedBox} in grid mode before clearing, found ${JSON.stringify(preClearBox.value)}`, context.mutationPossible)
    }
    await dispatchInput(context, 'clear-delete', true, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Delete, 0))
    await waitSheets(context, 'clear-settle', 'state', {}, current => current.dialog?.open || String(current.formulaBar?.text ?? '') === '')
  } else {
    const bar = await probeSheets(context, 'formula-focus', 'formulaBar')
    if (!bar.present || !bar.enabled || !bar.hitVisible || !bar.point) {
      throw context.makeError('formula-focus', 'SHEETS_CONTROL_UNAVAILABLE', 'The Formula Bar input is unavailable or covered', context.mutationPossible)
    }
    await dispatchInput(context, 'formula-focus', false, id => context.driver.trustedClick(id, bar.point.x, bar.point.y))
    const endFocus = Math.min(context.deadline, driver.now() + SHEETS_WAIT_MS)
    let focusedOk = false
    while (driver.now() < endFocus) {
      const check = await probeSheets(context, 'formula-focus', 'formulaBar')
      if (check.focused === true) {
        focusedOk = true
        break
      }
      await driver.sleep(60)
    }
    if (!focusedOk) {
      throw context.makeError('formula-focus', 'SHEETS_FORMULA_BAR_FOCUS_FAILED', 'Clicking the Formula Bar did not focus it; no edit was sent', context.mutationPossible)
    }

    if (beforeRaw.length > 0) {
      const confirmFocus = await probeSheets(context, 'formula-clear-guard', 'formulaBar')
      if (!confirmFocus.focused) {
        throw context.makeError('formula-clear-guard', 'SHEETS_FORMULA_BAR_FOCUS_LOST', 'Formula Bar lost focus before clearing existing text; Ctrl+A was refused to protect the sheet', context.mutationPossible)
      }
      const selectMask = context.isMac ? SHEETS_MODIFIER_META : SHEETS_MODIFIER_CTRL
      await dispatchInput(context, 'formula-select-all', true, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.A, selectMask, ['selectAll']))
      await dispatchInput(context, 'formula-backspace', true, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Backspace, 0))
      await waitSheets(context, 'formula-clear', 'formulaBar', {}, current => String(current.text ?? '') === '')
    }

    const lines = value.split('\n')
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].length > 0) {
        await dispatchInput(context, 'formula-insert', true, id => context.driver.insertTrustedText(id, lines[i]))
      }
      if (i < lines.length - 1) {
        await dispatchInput(context, 'formula-newline', true, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Enter, SHEETS_MODIFIER_ALT))
      }
    }

    const endTyped = Math.min(context.deadline, driver.now() + 2_000)
    let typedCheck
    while (driver.now() < endTyped) {
      typedCheck = await probeSheets(context, 'formula-readback', 'formulaBar')
      if (String(typedCheck.text ?? '').replace(/\r\n?/gu, '\n') === value) break
      await driver.sleep(60)
    }
    if (String(typedCheck?.text ?? '').replace(/\r\n?/gu, '\n') !== value) {
      await dispatchInput(context, 'formula-cancel', true, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Escape, 0)).catch(() => {})
      return {
        ok: false,
        observed: 'unknown',
        verifiedBy: 'formula-bar',
        after: typedCheck?.text,
        code: 'SHEETS_INPUT_MISMATCH',
        stage: 'formula-readback',
        message: `Formula Bar text did not match requested value before Enter (got ${JSON.stringify(typedCheck?.text ?? '')}); pressed Escape`,
      }
    }

    await dispatchInput(context, 'formula-commit', true, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Enter, 0))
    const endCommit = Math.min(context.deadline, driver.now() + SHEETS_WAIT_MS)
    let committed = false
    while (driver.now() < endCommit) {
      const check = await probeSheets(context, 'commit-settle', 'state')
      if (check.dialog?.open) {
        committed = true
        break
      }
      if (!check.formulaBar?.focused) {
        committed = true
        break
      }
      await driver.sleep(60)
    }
    if (!committed) {
      return {
        ok: false,
        observed: 'unknown',
        verifiedBy: 'formula-bar',
        code: 'SHEETS_COMMIT_FAILED',
        stage: 'commit-settle',
        message: 'Formula Bar remained active after Enter (formula autocomplete or validation may have intercepted Enter)',
      }
    }
  }

  const postDialog = await probeSheets(context, 'post-dialog', 'dialog')
  if (postDialog.open) {
    const classified = classifyDialogError(postDialog)
    await dismissOpenModal(context, 'post-dialog-dismiss', postDialog)
    return {
      ok: false,
      observed: 'unchanged',
      verifiedBy: 'dialog',
      code: classified.code,
      stage: 'post-dialog',
      message: classified.message,
    }
  }
  return { ok: true }
}

/**
 * Guarded single-cell edit for Google Sheets (`edit_cell`).
 * Navigates via Name Box, edits via Formula Bar (or Delete to clear), checks
 * merged/protected/validation states, waits for Drive save settle, and verifies
 * both target value/formula and untouched neighbors via Drive CSV/XLSX export.
 */
export async function sheetsEditCell(settings, args, driver) {
  const makeError = driver?.makeError ?? makeSheetsError
  if (args?.action !== 'edit_cell') {
    throw makeError('validate', 'SHEETS_BAD_ACTION', 'sheets action must be edit_cell', false)
  }
  const parsedCell = parseA1Cell(args?.cell)
  if (!parsedCell) {
    throw makeError('validate', 'SHEETS_BAD_CELL', `Invalid A1 cell address ${JSON.stringify(args?.cell)}`, false)
  }
  if (typeof args?.value !== 'string' || args.value.length > 10_000) {
    throw makeError('validate', 'SHEETS_BAD_VALUE', 'value must be a string of at most 10000 characters', false)
  }
  const cell = parsedCell.cell
  const normalizedValue = args.value.replace(/\r\n?/gu, '\n')
  const requestedSheet = args.sheet === undefined ? undefined : String(args.sheet).trim()
  if (args.sheet !== undefined && (typeof args.sheet !== 'string' || requestedSheet.length === 0 || requestedSheet.length > 100)) {
    throw makeError('validate', 'SHEETS_BAD_SHEET', 'sheet must be a non-empty string of at most 100 characters', false)
  }

  let tab
  try {
    const windowId = await driver.getWindowId()
    tab = await driver.getActiveTab(windowId)
  } catch (error) {
    throw wrapDriverError(makeError, 'validate-tab', 'SHEETS_TAB_CHECK_FAILED', error, false)
  }
  if (tab?.id === undefined || !sheetsUrl(tab.url)) {
    throw makeError('validate-tab', 'SHEETS_URL_UNSUPPORTED', 'The active tab must be an https://docs.google.com/spreadsheets/d/ URL', false)
  }

  const deadlineMs = Number.isFinite(driver?.deadlineMs) ? driver.deadlineMs : SHEETS_DEADLINE_MS
  const runLocked = async () => {
    const context = {
      settings,
      tab,
      driver,
      makeError,
      probeFn: driver?.probe ?? sheetsPageProbe,
      isMac: driver?.isMac ? driver.isMac() : defaultIsMac(),
      initialUrl: tab.url,
      gid: sheetsGid(tab.url),
      deadlineMs,
      deadline: driver.now() + deadlineMs,
      mutationPossible: false,
      stageTimings: {},
    }

    const flow = async () => {
      const startedAt = driver.now()
      const state = await probeSheets(context, 'preflight', 'state')
      if (state.readOnly) {
        throw makeError('preflight', 'SHEETS_READ_ONLY', 'This Google Sheet is view-only or comment-only; edits are disabled', false)
      }
      if (state.dialog?.open) {
        throw makeError('preflight', 'SHEETS_DIALOG_OPEN', `A modal dialog is open (${state.dialog.message || state.dialog.title || 'untitled'}); dismiss it before editing`, false)
      }
      if (!state.nameBox?.present || !state.formulaBar?.present) {
        throw makeError('preflight', 'SHEETS_FORMULA_BAR_HIDDEN', 'The Name Box or Formula Bar is hidden (enable View > Show > Formula bar)', false)
      }
      if (state.inlineEditorActive || state.formulaBar?.focused) {
        throw makeError('preflight', 'SHEETS_EDITOR_ACTIVE', 'A cell editor is currently active; press Enter to commit or Escape to cancel before calling browser_sheets_edit_cell', false)
      }

      let activeSheet = state.activeSheet || (state.sheetTabs?.length === 1 ? state.sheetTabs[0].name : undefined)
      if (requestedSheet !== undefined && requestedSheet !== activeSheet) {
        activeSheet = await switchSheetTab(context, state, requestedSheet)
      }

      const navStart = driver.now()
      const { mergedRange } = await navigateToCell(context, cell, 'nav')
      recordStage(context, 'navMs', driver.now() - navStart)

      const beforeState = await probeSheets(context, 'read-before', 'formulaBar')
      const beforeRaw = String(beforeState.text ?? '').replace(/\r\n?/gu, '\n')

      if (beforeRaw === normalizedValue) {
        const baselineRead = await fetchSheetsExport(context, 'already-applied-export', 'csv', { allowCache: 'read', cacheSource: 'read' })
        const baselineGrid = parseCsvGrid(baselineRead.body)
        const displayed = csvCellAt(baselineGrid, parsedCell.col, parsedCell.row)
        const formulaError = SHEETS_FORMULA_ERRORS.has(displayed) ? displayed : undefined
        return sheetsFinish(context, {
          status: 'already_applied',
          verifiedBy: 'export',
          observed: 'unchanged',
          payload: {
            status: 'already_applied',
            verifiedBy: 'export',
            sheet: activeSheet,
            gid: context.gid,
            cell,
            ...(mergedRange ? { mergedRange } : {}),
            before: beforeRaw,
            after: beforeRaw,
            displayed,
            ...(formulaError ? { formulaError } : {}),
            recalculated: [],
          },
        })
      }

      const baseStart = driver.now()
      const baselineRes = await fetchSheetsExport(context, 'baseline-csv', 'csv', { cacheSource: 'read' })
      const baselineGrid = parseCsvGrid(baselineRes.body)
      recordStage(context, 'baselineExportMs', driver.now() - baseStart)

      // Invalidate export cache immediately before dispatching any mutating input.
      driver.invalidateExportCache?.(context.initialUrl)

      const editStart = driver.now()
      const commitRes = await commitCellValue(context, {
        cell,
        mergedRange,
        beforeRaw,
        value: normalizedValue,
      })
      recordStage(context, 'editMs', driver.now() - editStart)
      if (!commitRes.ok) {
        return sheetsFinish(context, {
          status: 'failed',
          observed: commitRes.observed,
          payload: {
            status: 'failed',
            verifiedBy: commitRes.verifiedBy,
            sheet: activeSheet,
            gid: context.gid,
            cell,
            before: beforeRaw,
            ...(commitRes.after !== undefined ? { after: commitRes.after } : {}),
            failure: {
              code: commitRes.code,
              stage: commitRes.stage,
              message: commitRes.message,
            },
          },
        })
      }

      // Re-select target cell (since Enter moves selection down) to verify committed Formula Bar state.
      await navigateToCell(context, cell, 'verify-nav')
      const afterBar = await probeSheets(context, 'verify-formula-bar', 'formulaBar')
      const afterRaw = String(afterBar.text ?? '').replace(/\r\n?/gu, '\n')

      const verifyStart = driver.now()
      const verifyWindowEnd = Math.min(context.deadline, driver.now() + SHEETS_VERIFY_WINDOW_MS)
      let verifyExports = 0
      let verifiedOutcome = null

      const verifyOnce = async () => {
        if (verifyExports >= SHEETS_VERIFY_MAX_EXPORTS) return { ok: false, exhausted: true }
        verifyExports += 1
        const csvRes = await fetchSheetsExport(context, 'verify-csv', 'csv')
        const finalGrid = parseCsvGrid(csvRes.body)
        const diff = diffCsvGrids(baselineGrid, finalGrid, cell)
        const preliminaryOk = sheetsValueMatches({
          requested: normalizedValue,
          formulaBar: afterRaw,
          csvDisplayed: diff.targetAfter,
        })
        const needXlsx = normalizedValue.startsWith('=') || diff.otherChanges.length > 0 || !preliminaryOk
        let recalculated = []
        let xlsxCell
        if (needXlsx) {
          const xlsxRes = await fetchSheetsExport(context, 'verify-xlsx', 'xlsx')
          const probeName = activeSheet ?? (await probeSheets(context, 'verify-sheet-name', 'sheetTabs')).activeSheet
          const xlsx = await parseXlsxSheet(xlsxRes.bytes, probeName)
          if (!activeSheet && xlsx.sheetNames.length === 1) activeSheet = xlsx.sheetNames[0]
          xlsxCell = xlsx.cells.get(cell) ?? { value: '', type: 'n', hasFormulaTag: false }
          const nonFormula = []
          for (const change of diff.otherChanges) {
            const other = xlsx.cells.get(change.cell)
            if (!other?.hasFormulaTag) {
              nonFormula.push(`${change.cell} (${JSON.stringify(change.before)} -> ${JSON.stringify(change.after)})`)
            } else {
              recalculated.push({ cell: change.cell, before: change.before, after: change.after })
            }
          }
          if (nonFormula.length > 0) {
            throw makeError(
              'verify-collateral',
              'SHEETS_COLLATERAL_CHANGE',
              `Unexpected non-formula cell change detected: ${nonFormula.slice(0, 5).join(', ')}`,
              true,
            )
          }
        }
        const matched = sheetsValueMatches({
          requested: normalizedValue,
          formulaBar: afterRaw,
          csvDisplayed: diff.targetAfter,
          ...(needXlsx ? { xlsxCell } : {}),
        })
        if (!matched) return { ok: false, displayed: diff.targetAfter, diff }
        verifiedOutcome = {
          displayed: diff.targetAfter,
          recalculated,
          csvBody: csvRes.body,
          targetBefore: diff.targetBefore,
        }
        return { ok: true }
      }

      let collateralFailure
      const runEarly = async () => {
        try {
          const check = await verifyOnce()
          return check.ok === true
        } catch (error) {
          if (error?.code === 'SHEETS_COLLATERAL_CHANGE') {
            collateralFailure = error
            throw error
          }
          throw error
        }
      }

      try {
        const earlyAccepted = await googleVerifyInitialSettle(context, verifyWindowEnd, {
          probeSaveStatus: async () => {
            try {
              return await probeSheets(context, 'verify-save-status', 'saveStatus')
            } catch (error) {
              if (error?.code === 'SHEETS_DEADLINE' || error?.code === 'SHEETS_STALE_TAB') throw error
              return undefined
            }
          },
          recordStage: (name, value) => recordStage(context, name, value),
          early: runEarly,
          propagateCodes: SHEETS_VERIFY_EARLY_PROPAGATE,
        })

        let delayMs = 400
        let lastCheck = { ok: earlyAccepted }
        while (!verifiedOutcome && !lastCheck.exhausted && driver.now() < verifyWindowEnd) {
          lastCheck = await verifyOnce()
          if (lastCheck.ok || lastCheck.exhausted) break
          const wait = Math.min(delayMs, Math.max(0, verifyWindowEnd - driver.now()))
          if (wait <= 0) break
          await driver.sleep(wait)
          delayMs = Math.min(2_000, delayMs * 2)
        }
        recordStage(context, 'verifyExportMs', driver.now() - verifyStart)
        recordStage(context, 'totalMs', driver.now() - startedAt)

        if (!verifiedOutcome) {
          return sheetsFinish(context, {
            status: 'failed',
            observed: beforeRaw === afterRaw ? 'unchanged' : 'unknown',
            payload: {
              status: 'failed',
              verifiedBy: 'export',
              sheet: activeSheet,
              gid: context.gid,
              cell,
              ...(mergedRange ? { mergedRange } : {}),
              before: beforeRaw,
              after: afterRaw,
              ...(lastCheck.displayed !== undefined ? { displayed: lastCheck.displayed } : {}),
              failure: {
                code: 'SHEETS_VERIFY_FAILED',
                stage: 'verify-export',
                message: `Exported cell ${cell} did not match requested value ${JSON.stringify(normalizedValue)} (Formula Bar: ${JSON.stringify(afterRaw)}, CSV: ${JSON.stringify(lastCheck.displayed ?? '')})`,
              },
            },
          })
        }

        driver.seedExportCache?.(context.initialUrl, 'csv', verifiedOutcome.csvBody, 'verify', driver.now(), { gid: context.gid })
        const formulaError = SHEETS_FORMULA_ERRORS.has(verifiedOutcome.displayed) ? verifiedOutcome.displayed : undefined
        const observed = beforeRaw === afterRaw && verifiedOutcome.targetBefore === verifiedOutcome.displayed ? 'unchanged' : 'changed'

        return sheetsFinish(context, {
          status: 'completed',
          verifiedBy: 'export',
          observed,
          payload: {
            status: 'completed',
            verifiedBy: 'export',
            sheet: activeSheet,
            gid: context.gid,
            cell,
            ...(mergedRange ? { mergedRange } : {}),
            before: beforeRaw,
            after: afterRaw,
            displayed: verifiedOutcome.displayed,
            ...(formulaError ? { formulaError } : {}),
            recalculated: verifiedOutcome.recalculated,
          },
        })
      } catch (error) {
        const fatal = collateralFailure ?? error
        if (fatal?.code === 'SHEETS_COLLATERAL_CHANGE') {
          return sheetsFinish(context, {
            status: 'failed',
            observed: 'changed',
            payload: {
              status: 'failed',
              verifiedBy: 'export',
              sheet: activeSheet,
              gid: context.gid,
              cell,
              before: beforeRaw,
              after: afterRaw,
              failure: {
                code: 'SHEETS_COLLATERAL_CHANGE',
                stage: 'verify-collateral',
                message: fatal.message,
              },
            },
          })
        }
        throw fatal
      }
    }

    let timer
    try {
      return await Promise.race([
        flow(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(makeError('deadline', 'SHEETS_DEADLINE', `The Sheets operation exceeded ${deadlineMs / 1000}s`, context.mutationPossible)), deadlineMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  const lockMap = driver?.tabLocks ?? SHEETS_TAB_LOCKS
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

/**
 * Parallel-safe Google Sheets read (`action: 'read'`).
 * Reads workbook metadata, sheet tabs, bounded cell values/formulas, merges,
 * and freeze panes via Drive CSV/XLSX exports with zero debugger/focus side effects.
 */
export async function sheetsRead(settings, args, driver) {
  const makeError = driver?.makeError ?? makeSheetsError
  if (args?.action !== 'read') {
    throw makeError('validate', 'SHEETS_BAD_ACTION', 'sheets action must be read', false)
  }
  const include = args.include ?? 'values'
  if (!['values', 'formulas', 'both'].includes(include)) {
    throw makeError('validate', 'SHEETS_BAD_INCLUDE', 'include must be values, formulas, or both', false)
  }
  const maxRows = args.max_rows ?? 200
  const maxCols = args.max_cols ?? 26
  const rowOffset = args.row_offset ?? 0
  const colOffset = args.col_offset ?? 0
  if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > 500) {
    throw makeError('validate', 'SHEETS_BAD_RANGE', 'max_rows must be an integer from 1 to 500', false)
  }
  if (!Number.isInteger(maxCols) || maxCols < 1 || maxCols > 52) {
    throw makeError('validate', 'SHEETS_BAD_RANGE', 'max_cols must be an integer from 1 to 52', false)
  }
  if (!Number.isInteger(rowOffset) || rowOffset < 0 || !Number.isInteger(colOffset) || colOffset < 0) {
    throw makeError('validate', 'SHEETS_BAD_RANGE', 'row_offset and col_offset must be non-negative integers', false)
  }
  let targetRange
  if (args.range !== undefined) {
    const parsedRange = parseA1Range(args.range)
    if (!parsedRange) {
      throw makeError('validate', 'SHEETS_BAD_RANGE', `Invalid A1 cell or range ${JSON.stringify(args.range)}`, false)
    }
    targetRange = parsedRange
  }
  const requestedSheet = args.sheet === undefined ? undefined : String(args.sheet).trim()
  if (args.sheet !== undefined && (typeof args.sheet !== 'string' || requestedSheet.length === 0 || requestedSheet.length > 100)) {
    throw makeError('validate', 'SHEETS_BAD_SHEET', 'sheet must be a non-empty string of at most 100 characters', false)
  }

  let tab
  try {
    const windowId = await driver.getWindowId()
    tab = await driver.getActiveTab(windowId)
  } catch (error) {
    throw wrapDriverError(makeError, 'validate-tab', 'SHEETS_TAB_CHECK_FAILED', error, false)
  }
  if (tab?.id === undefined || !sheetsUrl(tab.url)) {
    throw makeError('validate-tab', 'SHEETS_URL_UNSUPPORTED', 'The active tab must be an https://docs.google.com/spreadsheets/d/ URL', false)
  }

  const deadlineMs = Number.isFinite(driver?.deadlineMs) ? driver.deadlineMs : SHEETS_DEADLINE_MS
  const context = {
    settings,
    action: 'read',
    tab,
    driver,
    makeError,
    probeFn: driver?.probe ?? sheetsPageProbe,
    isMac: driver?.isMac ? driver.isMac() : defaultIsMac(),
    initialUrl: tab.url,
    gid: sheetsGid(tab.url),
    deadlineMs,
    deadline: driver.now() + deadlineMs,
    mutationPossible: false,
    stageTimings: {},
  }

  let timer
  const flow = async () => {
    const state = await probeSheets(context, 'read-state', 'state')
    const activeSheet = state.activeSheet || (state.sheetTabs?.length === 1 ? state.sheetTabs[0].name : undefined)
    const sheetToRead = requestedSheet ?? activeSheet
    const isReadingActiveSheet = requestedSheet === undefined || (activeSheet !== undefined && requestedSheet === activeSheet)

    let csvGrid
    let xlsx
    if (include === 'values' && isReadingActiveSheet) {
      const csvRes = await fetchSheetsExport(context, 'read-csv', 'csv', { allowCache: 'any', cacheSource: 'read' })
      csvGrid = parseCsvGrid(csvRes.body)
    } else {
      if (isReadingActiveSheet && include === 'both') {
        const csvRes = await fetchSheetsExport(context, 'read-csv', 'csv', { allowCache: 'any', cacheSource: 'read' })
        csvGrid = parseCsvGrid(csvRes.body)
      }
      const xlsxRes = await fetchSheetsExport(context, 'read-xlsx', 'xlsx', { allowCache: 'any', cacheSource: 'read' })
      try {
        xlsx = await parseXlsxSheet(xlsxRes.bytes, sheetToRead)
      } catch (error) {
        if (error?.code === 'SHEETS_XLSX_SHEET_NOT_FOUND') {
          throw makeError('read-xlsx', 'SHEETS_TAB_NOT_FOUND', error.message, false)
        }
        throw wrapDriverError(makeError, 'read-xlsx', 'SHEETS_XLSX_INVALID', error, false)
      }
    }

    const csvMaxRows = csvGrid ? csvGrid.length : 0
    const csvMaxCols = csvGrid ? csvGrid.reduce((acc, r) => Math.max(acc, Array.isArray(r) ? r.length : 0), 0) : 0
    const usedRows = Math.max(csvMaxRows, xlsx?.usedRange?.maxRow ?? 0)
    const usedCols = Math.max(csvMaxCols, xlsx?.usedRange?.maxCol ?? 0)

    const startRow = targetRange ? targetRange.start.row : 1
    const endRow = targetRange ? targetRange.end.row : Math.max(1, usedRows)
    const startCol = targetRange ? targetRange.start.col : 1
    const endCol = targetRange ? targetRange.end.col : Math.max(1, usedCols)

    const totalRows = usedRows === 0 && !targetRange ? 0 : Math.max(0, endRow - startRow + 1)
    const totalCols = usedCols === 0 && !targetRange ? 0 : Math.max(0, endCol - startCol + 1)

    const sliceStartRow = startRow + rowOffset
    const sliceStartCol = startCol + colOffset
    const sliceEndRow = totalRows === 0 || sliceStartRow > endRow ? sliceStartRow - 1 : Math.min(endRow, sliceStartRow + maxRows - 1)
    const sliceEndCol = totalCols === 0 || sliceStartCol > endCol ? sliceStartCol - 1 : Math.min(endCol, sliceStartCol + maxCols - 1)

    const colHeaders = []
    for (let c = sliceStartCol; c <= sliceEndCol; c += 1) colHeaders.push(indexToColLetters(c))

    const rows = []
    const formulas = {}
    for (let r = sliceStartRow; r <= sliceEndRow; r += 1) {
      const cells = []
      for (let c = sliceStartCol; c <= sliceEndCol; c += 1) {
        const ref = `${indexToColLetters(c)}${r}`
        const xlsxCell = xlsx?.cells?.get(ref)
        const csvVal = csvGrid ? csvCellAt(csvGrid, c, r) : undefined
        const displayVal = csvVal !== undefined && !(csvVal === '' && xlsxCell?.value)
          ? csvVal
          : (xlsxCell?.value ?? '')
        if (include === 'formulas') {
          cells.push(xlsxCell?.formula ?? displayVal)
        } else {
          cells.push(displayVal)
          if (include === 'both' && xlsxCell?.formula) {
            formulas[ref] = xlsxCell.formula
          }
        }
      }
      rows.push({ row: r, cells })
    }

    const rowTruncated = sliceEndRow < endRow && sliceStartRow <= endRow
    const colTruncated = sliceEndCol < endCol && sliceStartCol <= endCol
    const truncated = rowTruncated || colTruncated
    const nextRowOffset = rowTruncated ? rowOffset + maxRows : null
    const nextColOffset = colTruncated ? colOffset + maxCols : null
    const returnedRange = sliceEndRow >= sliceStartRow && sliceEndCol >= sliceStartCol
      ? `${indexToColLetters(sliceStartCol)}${sliceStartRow}:${indexToColLetters(sliceEndCol)}${sliceEndRow}`
      : null

    const visibleTabNames = (state.sheetTabs ?? []).map(t => t.name)
    const resolvedSheets = xlsx?.sheetNames ?? visibleTabNames
    const effectiveSheetName = sheetToRead ?? (resolvedSheets.length === 1 ? resolvedSheets[0] : undefined)
    const current = await checkCurrentTab(context, 'final-summary')
    const tabOut = driver.tabSummary ? driver.tabSummary(current) : { id: current.id, title: current.title ?? '', url: current.url ?? '' }

    return {
      op: 'sheets',
      view: 'none',
      screenshotSkipped: true,
      capture: { status: 'skipped', reason: 'SHEETS_READ_EXPORT' },
      tab: tabOut,
      sheets: {
        action: 'read',
        status: 'completed',
        verifiedBy: 'export',
        include,
        sheet: effectiveSheetName,
        gid: isReadingActiveSheet ? context.gid : undefined,
        activeSheet,
        sheets: resolvedSheets,
        selectedCell: String(state.nameBox?.value ?? '').trim() || undefined,
        readOnly: Boolean(state.readOnly),
        usedRange: usedRows > 0 && usedCols > 0 ? `A1:${indexToColLetters(usedCols)}${usedRows}` : null,
        range: returnedRange,
        colHeaders,
        rows,
        ...(include === 'both' && Object.keys(formulas).length > 0 ? { formulas } : {}),
        totalRows,
        totalCols,
        rowOffset,
        colOffset,
        truncated,
        nextRowOffset,
        nextColOffset,
        ...(xlsx ? { merges: xlsx.merges, frozen: xlsx.frozen } : {}),
      },
    }
  }

  try {
    return await Promise.race([
      flow(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(makeError('deadline', 'SHEETS_DEADLINE', `The Sheets operation exceeded ${deadlineMs / 1000}s`, false)), deadlineMs)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
