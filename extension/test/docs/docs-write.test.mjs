import test from 'node:test'
import assert from 'node:assert/strict'
import { docsWrite, docsWriteBlockDifference } from '../../sidepanel/browser.js'
import { parseDocStructure } from '../../sidepanel/docs-structure.js'

const URL = 'https://docs.google.com/document/d/abc/edit'
const NORMAL = { font: 'Arial', fontSize: 11, bold: false, italic: false, underline: false, strike: false, color: '#000000', highlight: 'none' }
const para = (text, style = 'P', format = {}) => ({ kind: 'para', style, text, format: { ...NORMAL, ...format } })
const item = (text, ordered, number, format = {}, extra = {}) => ({ kind: 'para', style: 'LI', text, ordered, number, listLevel: 0, format: { ...NORMAL, ...format }, ...extra })
const escapeHtml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const styleAttr = format => [
  `font-weight:${format.bold ? 700 : 400}`,
  `font-style:${format.italic ? 'italic' : 'normal'}`,
  format.underline ? 'text-decoration:underline' : format.strike ? 'text-decoration:line-through' : 'text-decoration:none',
  format.font ? `font-family:'${format.font}'` : '',
  format.fontSize ? `font-size:${format.fontSize}pt` : '',
  `color:${format.color ?? '#000000'}`,
  `background-color:${format.highlight && format.highlight !== 'none' ? format.highlight : 'transparent'}`,
].filter(Boolean).join(';')
const spans = block => (block.runsData ?? [{ text: block.text, format: block.format }])
  .map(run => `<span style="${styleAttr(run.format)}">${escapeHtml(run.text)}</span>`).join('')

// A user's custom named styles, copied from a live export (2026-11-19). With
// options.namedStyles the fake applies them the way Docs does: choosing a style
// resets the caret to its look, and an exported span omits every value its
// style already supplies (a default heading span has no font-weight or size).
const NAMED_STYLES = {
  P: { css: 'p{margin:0;color:#000000;font-size:11pt;font-family:"Arial"}', format: { font: 'Arial', fontSize: 11, bold: false, italic: false, color: '#000000' } },
  H1: { css: 'h1{padding-top:12pt;color:#000000;font-weight:700;font-size:24pt;padding-bottom:12pt;font-family:"Arial"}', format: { font: 'Arial', fontSize: 24, bold: true, italic: false, color: '#000000' } },
  TITLE: { css: '.title{padding-top:24pt;color:#000000;font-weight:700;font-size:36pt;padding-bottom:6pt;font-family:"Arial"}', format: { font: 'Arial', fontSize: 36, bold: true, italic: false, color: '#000000' } },
  SUBTITLE: { css: '.subtitle{padding-top:18pt;color:#666666;font-size:24pt;padding-bottom:4pt;font-family:"Georgia";font-style:italic}', format: { font: 'Georgia', fontSize: 24, bold: false, italic: true, color: '#666666' } },
}
const namedSpanStyle = (format, defaults) => [
  format.bold !== defaults.bold ? `font-weight:${format.bold ? 700 : 400}` : '',
  format.italic !== defaults.italic ? `font-style:${format.italic ? 'italic' : 'normal'}` : '',
  format.underline ? 'text-decoration:underline' : format.strike ? 'text-decoration:line-through' : '',
  format.font && format.font !== defaults.font ? `font-family:'${format.font}'` : '',
  format.fontSize && format.fontSize !== defaults.fontSize ? `font-size:${format.fontSize}pt` : '',
  (format.color ?? '#000000') !== defaults.color ? `color:${format.color}` : '',
  format.highlight && format.highlight !== 'none' ? `background-color:${format.highlight}` : '',
].filter(Boolean).join(';')
const namedSpans = (block, defaults) => (block.runsData ?? [{ text: block.text, format: block.format }])
  .map(run => `<span style="${namedSpanStyle(run.format, defaults)}">${escapeHtml(run.text)}</span>`).join('')

function exportHtml(blocks, options = {}) {
  const body = []
  for (let index = 0; index < blocks.length;) {
    const block = blocks[index]
    if (block.kind === 'pagebreak') {
      body.push('<hr style="page-break-before:always">')
      index += 1
      continue
    }
    if (block.kind === 'hr') {
      body.push('<hr>')
      index += 1
      continue
    }
    if (block.style !== 'LI') {
      const tag = block.style === 'P' || block.style === 'TITLE' || block.style === 'SUBTITLE' ? 'p' : block.style.toLowerCase()
      const className = block.style === 'TITLE' ? ' class="title"' : block.style === 'SUBTITLE' ? ' class="subtitle"' : ''
      const named = options.namedStyles ? NAMED_STYLES[block.style] : undefined
      body.push(named
        ? `<${tag}${className}>${namedSpans(block, named.format)}</${tag}>`
        : `<${tag}${className} style="${styleAttr(block.format)}">${spans(block)}</${tag}>`)
      index += 1
      continue
    }
    const ordered = block.ordered
    const checklist = block.checklist === true
    const start = block.number ?? 1
    const items = []
    while (index < blocks.length && blocks[index].style === 'LI' && blocks[index].ordered === ordered && (blocks[index].checklist === true) === checklist) {
      const current = blocks[index]
      const flattened = checklist && options.flattenChecklistExport === true
      const checkbox = checklist && !flattened ? `<input type="checkbox"${current.checked ? ' checked="checked"' : ''}>` : ''
      const checkedStyle = flattened && current.checked && options.flattenCheckedStyleMissing !== true ? 'text-decoration:line-through' : ''
      items.push(`<li style="${styleAttr(current.format)}${checkedStyle ? `;${checkedStyle}` : ''}">${checkbox}${spans(current)}</li>`)
      index += 1
    }
    body.push(`<${ordered ? 'ol' : 'ul'}${ordered && start !== 1 ? ` start="${start}"` : ''}>${items.join('')}</${ordered ? 'ol' : 'ul'}>`)
  }
  if (options.namedStyles) {
    const styles = options.namedStyleOverrides ? { ...NAMED_STYLES, ...options.namedStyleOverrides } : NAMED_STYLES
    const rules = Object.values(styles).map(style => style.css).join('')
    return `<html><head><style type="text/css">${rules}</style></head><body class="doc-content">${body.join('')}</body></html>`
  }
  return `<html><body style="font-family:Arial;font-size:11pt">${body.join('')}</body></html>`
}

function fakeWrite(options = {}) {
  const state = {
    blocks: structuredClone(options.blocks ?? [para('Sentinel')]),
    paragraphStyle: 'Normal text',
    font: 'Arial',
    fontSize: 11,
    fontSizeValue: '11',
    fontSizeFocused: false,
    documentFocused: false,
    bold: false,
    italic: false,
    underline: false,
    color: '#000000',
    highlight: 'none',
    colorTarget: 'color',
    colorMenuOpen: false,
    highlightMenuOpen: false,
    colorDialogOpen: false,
    hexFocused: false,
    hexValue: '',
    // Like the real picker: the colour OK commits. It follows the hex box only
    // on a key event, never on inserted text, and starts at the default red.
    pickerValue: '#ff0000',
    numbered: false,
    bulleted: false,
    checklist: false,
    listMode: undefined,
    controlsRevealed: false,
    styleMenuOpen: false,
    dialogOpen: false,
    searchValue: '',
    requestedStyle: undefined,
    requestedFont: undefined,
  }
  const initialLast = state.blocks.at(-1)
  if (initialLast?.format) {
    state.color = initialLast.format.color ?? state.color
    state.highlight = initialLast.format.highlight ?? state.highlight
  }
  if (initialLast?.style === 'LI') {
    state.listMode = initialLast.ordered ? 'numbered' : initialLast.checklist ? 'checklist' : 'bulleted'
    state.numbered = initialLast.ordered
    state.bulleted = !initialLast.ordered && !initialLast.checklist
    state.checklist = initialLast.checklist === true
  }
  const events = []
  const exports = []
  let snapshots = 0
  let now = 1000
  let tabChecks = 0
  const tab = { id: 7, url: URL }
  const currentFormat = () => ({
    font: state.font,
    fontSize: state.fontSize,
    bold: state.bold,
    italic: state.italic,
    underline: state.underline,
    strike: false,
    color: state.color,
    highlight: state.highlight,
  })
  const io = {
    now: () => now,
    sleep: async ms => { now += ms },
    getWindowId: async () => 1,
    getActiveTab: async () => ({ ...tab }),
    getTab: async () => {
      tabChecks += 1
      return options.staleAfter === tabChecks ? { ...tab, url: 'https://example.com/stale' } : { ...tab }
    },
    withDebugger: async (_tabId, fn) => fn(),
    fetchExport: async () => {
      exports.push(state.blocks.map(block => `${block.style}:${block.text}`))
      if (options.exportError) throw options.exportError
      if (options.mutatePrefixOnVerify && exports.length > 2) state.blocks[0].text = 'Changed sentinel'
      const stalePosition = options.stalePositionReads && exports.length > 1 && exports.length - 1 <= options.stalePositionReads
      const stale = options.staleVerifyReads && exports.length > 2 && exports.length - 2 <= options.staleVerifyReads
      const positioned = options.whitespaceOnlyTrailingRunOnPosition && exports.length === 2
        ? state.blocks.map((block, index) => index === state.blocks.length - 1 && block.kind === 'para' && !block.text.trim()
          ? { ...block, text: ' ', runsData: [{ text: ' ', format: block.format ?? NORMAL }] }
          : block)
        : state.blocks
      const transformed = typeof options.transformVerifyBlocks === 'function' && !stalePosition && !stale && exports.length > 1
        ? options.transformVerifyBlocks(positioned, exports.length, state)
        : positioned
      return { body: exportHtml(stalePosition || stale ? (options.blocks ?? [para('Sentinel')]) : transformed, options) }
    },
    dispatchTrustedKey: async (_tabId, spec, mask) => {
      events.push(`key:${spec.key}:${mask}`)
      if (options.mutatePrefix && spec.key === 'End') state.blocks[0].text = 'Changed sentinel'
      if (spec.key === 'End' && mask === 2) return
      if (spec.key === 'End' && state.hexFocused) {
        if (options.pickerNeverParses !== true) state.pickerValue = state.hexValue
        return
      }
      if (state.hexFocused && spec.key.toLowerCase() === 'a' && mask === 2) return
      if (spec.key === 'Enter' && state.hexFocused) {
        state[state.colorTarget] = state.hexValue
        state.hexFocused = false
        state.colorDialogOpen = false
        return
      }
      if (state.fontSizeFocused && spec.key.toLowerCase() === 'a' && mask === 2) return
      if (spec.key === 'Enter' && state.fontSizeFocused) {
        state.fontSize = Number(state.fontSizeValue)
        state.fontSizeFocused = false
        return
      }
      const toggle = { b: 'bold', i: 'italic', u: 'underline' }[spec.key.toLowerCase()]
      if (mask === 2 && toggle) {
        state[toggle] = !state[toggle]
        return
      }
      if (spec.key === 'Enter' && mask === 2) {
        state.blocks.push({ kind: 'pagebreak' })
        state.blocks.push(para('', state.paragraphStyle === 'Normal text' ? 'P' : state.paragraphStyle === 'Title' ? 'TITLE' : state.paragraphStyle === 'Subtitle' ? 'SUBTITLE' : `H${state.paragraphStyle.slice(-1)}`, currentFormat()))
        return
      }
      if (['7', '8', '9'].includes(spec.key) && mask === 10) {
        const kind = { 7: 'numbered', 8: 'bulleted', 9: 'checklist' }[spec.key]
        if (options[`${kind}StartFails`] !== true) {
          state.listMode = kind
          state.numbered = kind === 'numbered'
          state.bulleted = kind === 'bulleted'
          state.checklist = kind === 'checklist'
          const emptyItem = () => item('', kind === 'numbered', kind === 'numbered' ? 1 : undefined, currentFormat(), kind === 'checklist' ? { checklist: true, checked: false } : {})
          const last = state.blocks.at(-1)
          if (last?.style === 'P' && !last.text) state.blocks[state.blocks.length - 1] = emptyItem()
          else if (!last) state.blocks.push(emptyItem())
        }
        return
      }
      if (spec.key === 'Enter' && mask === 3 && state.listMode === 'checklist') {
        const last = state.blocks.at(-1)
        if (last?.style === 'LI') last.checked = !last.checked
        return
      }
      if (options.enterFails && spec.key === 'Enter') return
      if (options.listExitFails && state.listMode && spec.key === 'Enter' && !state.blocks.at(-1)?.text) return
      if (spec.key === 'Enter') {
        const last = state.blocks.at(-1)
        if (state.listMode && last?.style === 'LI' && !last.text) {
          state.blocks[state.blocks.length - 1] = para('', 'P', currentFormat())
          state.listMode = undefined
          state.numbered = false
          state.bulleted = false
          state.checklist = false
        } else if (state.listMode) {
          const number = state.listMode === 'numbered' ? (last?.number ?? 0) + 1 : undefined
          state.blocks.push(item('', state.listMode === 'numbered', number, currentFormat(), state.listMode === 'checklist' ? { checklist: true, checked: false } : {}))
        } else {
          if (options.enterResetsHeading && state.paragraphStyle !== 'Normal text') {
            state.paragraphStyle = 'Normal text'
            Object.assign(state, NAMED_STYLES.P.format)
            state.fontSizeValue = String(state.fontSize)
          }
          state.blocks.push(para('', state.paragraphStyle === 'Normal text' ? 'P' : state.paragraphStyle === 'Title' ? 'TITLE' : state.paragraphStyle === 'Subtitle' ? 'SUBTITLE' : `H${state.paragraphStyle.slice(-1)}`, currentFormat()))
        }
      }
    },
    insertTrustedText: async (_tabId, text) => {
      if (state.hexFocused) {
        state.hexValue = text
        events.push(`hex:${text}`)
        return
      }
      if (state.fontSizeFocused) {
        state.fontSizeValue = text
        events.push(`size:${text}`)
        return
      }
      events.push(`insert:${text}`)
      if (options.dropText) return
      if (state.listMode) {
        const items = text.split('\n')
        const last = state.blocks.at(-1)
        if (last?.style === 'P' && !last.text) state.blocks.pop()
        else if (last?.style === 'LI' && !last.text) state.blocks.pop()
        for (const value of items) {
          const number = state.listMode === 'numbered' ? state.blocks.filter(block => block.style === 'LI' && block.ordered).length + 1 : undefined
          state.blocks.push(item(value, state.listMode === 'numbered', number, currentFormat(), state.listMode === 'checklist' ? { checklist: true, checked: false } : {}))
        }
        return
      }
      const format = currentFormat()
      if (options.wrongInlineFont === text) format.font = '__wrong__'
      const last = state.blocks.at(-1)
      if (last?.style === 'P' && !last.text) {
        last.text = text
        last.style = state.paragraphStyle === 'Normal text' ? 'P' : state.paragraphStyle === 'Title' ? 'TITLE' : state.paragraphStyle === 'Subtitle' ? 'SUBTITLE' : `H${state.paragraphStyle.slice(-1)}`
        last.format = format
        last.runsData = [{ text, format }]
      } else if (last) {
        last.runsData ??= [{ text: last.text, format: last.format }]
        last.text += text
        last.format = format
        last.runsData.push({ text, format })
      }
    },
    trustedClick: async (_tabId, x) => {
      events.push(`click:${x}`)
      if (x === 100) state.styleMenuOpen = true
      else if (x === 101) {
        state.paragraphStyle = state.requestedStyle
        if (options.namedStyles) {
          const key = state.paragraphStyle === 'Normal text' ? 'P' : state.paragraphStyle === 'Title' ? 'TITLE' : state.paragraphStyle === 'Subtitle' ? 'SUBTITLE' : `H${state.paragraphStyle.slice(-1)}`
          Object.assign(state, NAMED_STYLES[key].format)
          state.fontSizeValue = String(state.fontSize)
        }
        const last = state.blocks.at(-1)
        if (last?.style !== 'LI' && !last?.text) {
          last.style = state.paragraphStyle === 'Normal text' ? 'P' : state.paragraphStyle === 'Title' ? 'TITLE' : state.paragraphStyle === 'Subtitle' ? 'SUBTITLE' : `H${state.paragraphStyle.slice(-1)}`
        }
        state.styleMenuOpen = false
      } else if (x === 102) state.fontSizeFocused = options.sizeFocusFails !== true
      else if (x === 1) state.menuOpen = true
      else if (x === 2) state.font = state.requestedFont
      else if (x === 3) state.dialogOpen = true
      else if (x === 6) state.dialogOpen = false
      else if (x === 10) state.colorMenuOpen = true
      else if (x === 11) state.highlightMenuOpen = true
      else if (x === 12) {
        state.colorDialogOpen = true
        state.colorMenuOpen = false
        state.highlightMenuOpen = false
      } else if (x === 13) {
        state.highlight = 'none'
        state.highlightMenuOpen = false
      } else if (x === 14) state.hexFocused = true
      else if (x === 16) {
        state[state.colorTarget] = state.pickerValue
        state.hexFocused = false
        state.colorDialogOpen = false
      } else if (x === 15) {
        state.controlsRevealed = true
        state.documentFocused = false
      }
    },
    runInTab: async (_tabId, _func, [command, args]) => {
      events.push(`probe:${command}`)
      if (command === 'format') {
        if (options.listProbeFails && args.attributes.some(attribute => ['numbered', 'bulleted', 'checklist'].includes(attribute))) {
          return { ok: false, code: 'CONTROL_NOT_FOUND', message: 'Main toolbar list control is unavailable' }
        }
        if (options.listControlsHidden && !state.controlsRevealed && args.attributes.some(attribute => ['numbered', 'bulleted', 'checklist'].includes(attribute))) {
          return { ok: true, revealPoint: { x: 15, y: 20 } }
        }
        const textControlsHidden = options.textControlsHidden && !state.controlsRevealed && args.attributes.some(attribute => ['bold', 'italic', 'underline'].includes(attribute))
        const result = { ok: true }
        for (const attribute of args.attributes) {
          if (attribute === 'paragraph_style') Object.assign(result, { paragraphStyle: state.paragraphStyle, paragraphStylePoint: { x: 100, y: 20 } })
          else if (attribute === 'font_size') Object.assign(result, {
            fontSize: state.fontSize,
            fontSizeValue: state.fontSizeValue,
            fontSizeFocused: state.fontSizeFocused,
            fontSizePoint: { x: 102, y: 20 },
          })
          else if (attribute === 'font') result.font = state.font
          else result[attribute] = state[attribute]
        }
        if (textControlsHidden) {
          for (const attribute of args.attributes) {
            if (['bold', 'italic', 'underline'].includes(attribute)) result[attribute] = undefined
          }
          result.revealPoint = { x: 15, y: 20 }
        }
        return result
      }
      if (command === 'formatStyleMenu') {
        state.requestedStyle = args.style
        return { ok: true, open: state.styleMenuOpen, point: state.styleMenuOpen ? { x: 101, y: 20 } : undefined }
      }
      if (command === 'toolbar') return { ok: true, font: state.font, controlName: `Font list. ${state.font} selected.` }
      if (command === 'fontControl') return { ok: true, point: { x: 1, y: 20 } }
      if (command === 'fontMenu') {
        state.requestedFont = args.font
        const found = (options.installed ?? ['Arial', 'Roboto', 'Playfair Display']).includes(args.font)
        return { ok: true, found, checked: found && state.font === args.font, point: found ? { x: 2, y: 20 } : undefined, moreFonts: { x: 3, y: 20 } }
      }
      if (command === 'setSearch') {
        state.searchValue = args.value
        return { ok: true, readback: true, value: state.searchValue }
      }
      if (command === 'fontDialog') {
        const found = (options.allFonts ?? options.installed ?? ['Arial', 'Roboto', 'Playfair Display']).includes(args.font)
        return {
          ok: true,
          open: state.dialogOpen,
          searchEnabled: true,
          searchValue: state.searchValue,
          noFonts: state.searchValue === args.font && !found,
          applied: state.searchValue === args.font,
          signature: `${state.searchValue}:${found}`,
          found,
          reachable: found,
          checked: false,
          point: found ? { x: 4, y: 20 } : undefined,
          done: { x: 5, y: 20 },
          cancel: { x: 6, y: 20 },
        }
      }
      if (command === 'colorControl') {
        state.colorTarget = args.attribute
        return { ok: true, point: { x: args.attribute === 'color' ? 10 : 11, y: 20 } }
      }
      if (command === 'colorMenu') {
        const open = args.attribute === 'color' ? state.colorMenuOpen : state.highlightMenuOpen
        return {
          ok: true,
          open,
          customPoint: open ? { x: 12, y: 20 } : undefined,
          nonePoint: args.attribute === 'highlight' && open ? { x: 13, y: 20 } : undefined,
        }
      }
      if (command === 'colorDialog') {
        return {
          ok: true,
          open: state.colorDialogOpen,
          enabled: true,
          focused: state.hexFocused,
          value: state.hexValue,
          parsed: state.pickerValue,
          point: { x: 14, y: 20 },
          okPoint: state.colorDialogOpen ? { x: 16, y: 20 } : undefined,
        }
      }
      if (command === 'documentContent') return { ok: true, present: true, focused: state.documentFocused }
      if (command === 'focusDocument') {
        state.documentFocused = true
        return { ok: true, focused: state.documentFocused }
      }
      if (command === 'saveStatus' && typeof options.saveStatus === 'function') {
        return options.saveStatus(exports.length, state)
      }
      throw new Error(`unexpected probe ${command}`)
    },
    snapshot: async () => {
      snapshots += 1
      return { op: 'snapshot', view: 'full' }
    },
  }
  return { io, state, events, exports, snapshots: () => snapshots }
}

const runWrite = (fake, blocks) => docsWrite({}, { action: 'write', blocks }, fake.io)

test('Docs write measures export change instead of inferring it from completed status', async () => {
  const changed = await runWrite(fakeWrite(), [{ text: 'New paragraph' }])
  assert.equal(changed.docs.status, 'completed')
  assert.equal(changed.observed, 'changed')
  const unchanged = await runWrite(fakeWrite({ blocks: [para('')] }), [{ blank: true }])
  assert.equal(unchanged.docs.status, 'completed')
  assert.equal(unchanged.observed, 'unchanged')
})

test('Docs write composes formatted paragraphs, blank space, and adjacent lists with export verification', async () => {
  const fake = fakeWrite()
  const result = await runWrite(fake, [
    { text: 'Release heading', paragraph_style: 'Title', font: 'Playfair Display', font_size: 28, bold: true },
    { blank: true },
    { items: ['first', 'second', 'third'], list: 'numbered', font: 'Roboto' },
    { items: ['alpha', 'beta'], list: 'bulleted' },
    { text: 'Closing', italic: true },
  ])
  assert.equal(result.docs.status, 'completed')
  assert.equal(result.docs.blockCount, 5)
  assert.equal(result.docs.verifiedCount, 5)
  assert.equal(result.docs.attemptedCount, 5)
  assert.equal(result.docs.verifiedBy, 'export')
  assert.equal(result.op, 'docs')
  assert.equal(result.view, 'none')
  assert.equal(result.screenshotSkipped, true)
  assert.deepEqual(result.capture, { status: 'skipped', reason: 'DOCS_EXPORT_VERIFIED' })
  assert.equal(result.tab.id, 7)
  assert.equal(result.tab.url, URL)
  assert.equal(result.image, undefined)
  assert.match(result.docs.outline, /TITLE: \*\*Release heading\*\*/)
  assert.match(result.docs.outline, /1\. first/)
  assert.match(result.docs.outline, /• alpha/)
  assert.equal(fake.state.blocks[0].text, 'Sentinel')
  assert.equal(fake.state.blocks[1].style, 'TITLE')
  assert.equal(fake.state.blocks[1].format.font, 'Playfair Display')
  assert.equal(fake.state.blocks[2].text, '')
  assert.deepEqual(fake.state.blocks.slice(3, 6).map(block => [block.text, block.number]), [['first', 1], ['second', 2], ['third', 3]])
  assert.deepEqual(fake.state.blocks.slice(6, 8).map(block => [block.text, block.ordered]), [['alpha', false], ['beta', false]])
  assert.equal(fake.state.blocks.some(block => block.style === 'LI' && !block.text), false)
  assert.equal(fake.state.blocks.at(-1).format.font, 'Arial')
  assert.equal(fake.state.blocks.at(-1).format.italic, true)
  const numbered = fake.events.indexOf('key:7:10')
  const numberedItems = fake.events.indexOf('insert:first\nsecond\nthird')
  const bulleted = fake.events.indexOf('key:8:10')
  const bulletedItems = fake.events.indexOf('insert:alpha\nbeta')
  assert.ok(numbered >= 0 && numbered < numberedItems && numberedItems < bulleted && bulleted < bulletedItems)
  assert.equal(fake.exports.length, 3)
  assert.equal(fake.snapshots(), 0)
  assert.equal(fake.events.some(event => event.startsWith('hex:')), false)
})

test('an aborted command stops a Docs write between blocks', async () => {
  const fake = fakeWrite()
  const controller = new AbortController()
  const insert = fake.io.insertTrustedText
  let inserted = 0
  fake.io.insertTrustedText = async (tabId, text) => {
    await insert(tabId, text)
    inserted += 1
    if (inserted === 1) controller.abort()
  }
  await assert.rejects(
    docsWrite({ signal: controller.signal }, { action: 'write', blocks: [{ text: 'First block' }, { text: 'Second block' }] }, fake.io),
    error => error.code === 'COMMAND_ABORTED',
  )
  assert.equal(inserted, 1)
  assert.equal(fake.state.blocks.some(block => block.text === 'Second block'), false)
  assert.equal(fake.events.some(event => event.includes('Second block')), false)
})

test('Docs write leaves unset Title, Subtitle, and heading attributes to the named style', async () => {
  // Field log 2026-11-19: unset attributes were filled from Normal text, so every
  // heading and the subtitle were typed at 11pt (non-bold, non-italic) and the
  // export check, expecting those same values, reported the write completed.
  const fake = fakeWrite({ namedStyles: true })
  const result = await runWrite(fake, [
    { text: 'Feature Test Document', paragraph_style: 'Title', font: 'Playfair Display' },
    { text: 'November 19, 2026', paragraph_style: 'Subtitle' },
    { text: 'Intro paragraph.' },
    { text: 'Section One', paragraph_style: 'Heading 1' },
    { text: 'Body after the heading.' },
  ])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(result.docs.verifiedCount, 5)
  const [, title, subtitle, intro, heading, body] = fake.state.blocks
  assert.deepEqual([title.style, title.format.font, title.format.fontSize, title.format.bold], ['TITLE', 'Playfair Display', 36, true])
  assert.deepEqual(
    [subtitle.style, subtitle.format.font, subtitle.format.fontSize, subtitle.format.italic, subtitle.format.color],
    ['SUBTITLE', 'Georgia', 24, true, '#666666'],
  )
  assert.deepEqual([heading.style, heading.format.fontSize, heading.format.bold], ['H1', 24, true])
  for (const block of [intro, body]) {
    assert.deepEqual([block.style, block.format.fontSize, block.format.bold, block.format.italic, block.format.color], ['P', 11, false, false, '#000000'])
  }
  // Each style supplied its own look: no size was typed and no color dialog opened.
  assert.equal(fake.events.some(event => event.startsWith('size:')), false)
  assert.equal(fake.events.some(event => event.startsWith('hex:')), false)
})

test('Docs write verifies Title and Subtitle runs that inherit font or color from p{}', async () => {
  // .title / .subtitle may omit font-family or color, inheriting from p{};
  // parseNamedStyleDefaults merges p{} under .title/.subtitle, so write
  // verification must apply the same p{} fallback to TITLE and SUBTITLE blocks.
  const fake = fakeWrite({
    namedStyles: true,
    namedStyleOverrides: {
      TITLE: { css: '.title{font-weight:700;font-size:36pt}', format: NAMED_STYLES.TITLE.format },
      SUBTITLE: { css: '.subtitle{font-size:24pt;font-style:italic}', format: { ...NAMED_STYLES.P.format, fontSize: 24, italic: true } },
    },
  })
  const result = await runWrite(fake, [
    { text: 'Inherited title', paragraph_style: 'Title' },
    { text: 'Inherited subtitle', paragraph_style: 'Subtitle' },
  ])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(result.docs.verifiedCount, 2)
})

test('Docs write resets cached caret color when Enter exits a Subtitle or Heading to Normal text', async () => {
  // Real Google Docs switches from Subtitle/Heading back to Normal text (and
  // resets the caret color) on Enter, so the next block sees Normal text as
  // already_applied. A Normal paragraph asking for the Subtitle's color must
  // still apply it instead of hitting a stale cache.
  const fake = fakeWrite({ namedStyles: true, enterResetsHeading: true })
  const result = await runWrite(fake, [
    { text: 'Muted subtitle', paragraph_style: 'Subtitle' },
    { text: 'Explicit gray body', color: '#666666' },
  ])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(fake.state.blocks[1].format.color, '#666666')
  assert.equal(fake.state.blocks[2].format.color, '#666666')
  assert.ok(fake.events.includes('hex:#666666'), 'color dialog must run after Enter reset caret color to Normal text')

  // Same after docsWriteStart presses Enter on a baseline ending in a Subtitle.
  const chained = fakeWrite({
    blocks: [para('Existing subtitle', 'SUBTITLE', { color: '#666666', font: 'Georgia', fontSize: 24, italic: true })],
    namedStyles: true,
    enterResetsHeading: true,
  })
  chained.state.paragraphStyle = 'Subtitle'
  const chainedResult = await runWrite(chained, [{ text: 'Gray follow-up', color: '#666666' }])
  assert.equal(chainedResult.docs.status, 'completed', JSON.stringify(chainedResult.docs))
  assert.equal(chained.state.blocks[1].format.color, '#666666')
  assert.ok(chained.events.includes('hex:#666666'))
})

test('Docs write still applies explicit attributes over a named style', async () => {
  const fake = fakeWrite({ namedStyles: true })
  const result = await runWrite(fake, [
    { text: 'Quiet heading', paragraph_style: 'Heading 1', bold: false, font_size: 18 },
    { text: 'Plain subtitle', paragraph_style: 'Subtitle', italic: false, color: '#000000' },
  ])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  const [, heading, subtitle] = fake.state.blocks
  assert.deepEqual([heading.style, heading.format.fontSize, heading.format.bold], ['H1', 18, false])
  assert.deepEqual([subtitle.style, subtitle.format.font, subtitle.format.italic, subtitle.format.color], ['SUBTITLE', 'Georgia', false, '#000000'])
})

test('Docs write verifies lists by export when toolbar controls are unavailable', async () => {
  const fake = fakeWrite({ listProbeFails: true })
  const result = await runWrite(fake, [{ items: ['first', 'second'], list: 'numbered' }])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.ok(fake.events.indexOf('key:7:10') < fake.events.indexOf('insert:first\nsecond'))
  assert.deepEqual(fake.state.blocks.slice(1, 3).map(block => [block.text, block.number]), [['first', 1], ['second', 2]])
  assert.equal(fake.exports.length, 6)
})

test('Docs write inserts a page break and verifies checked checklist items', async () => {
  const fake = fakeWrite()
  const result = await runWrite(fake, [
    { text: 'Intro' },
    { page_break: true },
    { text: 'Section One', paragraph_style: 'Heading 1' },
    { items: [{ text: 'Completed task', checked: true }, 'Pending task'], list: 'checklist' },
    { text: 'After' },
  ])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(result.docs.blockCount, 5)
  assert.equal(result.docs.verifiedCount, 5)
  assert.deepEqual(fake.state.blocks.map(block => [block.kind, block.style, block.text]), [
    ['para', 'P', 'Sentinel'],
    ['para', 'P', 'Intro'],
    ['pagebreak', undefined, undefined],
    ['para', 'H1', 'Section One'],
    ['para', 'LI', 'Completed task'],
    ['para', 'LI', 'Pending task'],
    ['para', 'P', 'After'],
  ])
  assert.equal(fake.state.blocks[4].checklist, true)
  assert.equal(fake.state.blocks[4].checked, true)
  assert.equal(fake.state.blocks[5].checklist, true)
  assert.equal(fake.state.blocks[5].checked, false)
  assert.match(result.docs.outline, /═══ page break ═══/)
  assert.match(result.docs.outline, /☑ Completed task/)
  assert.match(result.docs.outline, /☐ Pending task/)
  assert.ok(fake.events.indexOf('key:Enter:2') < fake.events.indexOf('key:9:10'))
  assert.ok(fake.events.indexOf('insert:Completed task') < fake.events.indexOf('key:Enter:3'))
  assert.ok(fake.events.indexOf('key:Enter:3') < fake.events.indexOf('insert:Pending task'))
  assert.equal(fake.events.filter(event => event === 'insert:Completed task').length, 1)
  assert.equal(fake.exports.length, 3)
  assert.equal(fake.snapshots(), 0)
})

test('Docs write accepts flattened checklist export only with live semantic evidence', async () => {
  const fake = fakeWrite({ flattenChecklistExport: true })
  const result = await runWrite(fake, [{ items: [
    { text: 'Completed task', checked: true },
    { text: 'Pending task', checked: false },
  ], list: 'checklist' }])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(fake.exports.length, 3)
  assert.deepEqual(fake.state.blocks.slice(1, 3).map(block => [block.checklist, block.checked]), [[true, true], [true, false]])
  const exported = parseDocStructure(exportHtml(fake.state.blocks, { flattenChecklistExport: true }))
  assert.equal(exported[1].checklist, undefined)
  assert.equal(exported[1].runs[0].strike, true)
  assert.equal(exported[2].runs[0].strike, false)
})

test('Docs write rejects flattened checklist export without checked-state evidence', async () => {
  const fake = fakeWrite({ flattenChecklistExport: true, flattenCheckedStyleMissing: true })
  const result = await runWrite(fake, [{ items: [{ text: 'Completed task', checked: true }], list: 'checklist' }])
  assert.equal(result.docs.status, 'failed')
  assert.equal(result.docs.verifiedCount, 0)
  assert.equal(result.docs.failure.code, 'DOCS_WRITE_VERIFY_FAILED')
  assert.match(result.docs.failure.message, /strike: expected true, found false/)
})

test('Docs write never infers a checklist from bullets when semantic controls are unavailable', async () => {
  const fake = fakeWrite({ flattenChecklistExport: true, listProbeFails: true })
  await assert.rejects(runWrite(fake, [{ items: [{ text: 'Task', checked: false }], list: 'checklist' }]), error => error.code === 'DOCS_CONTROL_NOT_FOUND')
  assert.equal(fake.events.some(event => event.startsWith('insert:')), false)
  assert.equal(fake.events.includes('key:9:10'), false)
})

test('Docs write verifies narrow-viewport lists via overflow reveal without per-list exports', async () => {
  const fake = fakeWrite({ blocks: [para('')], listControlsHidden: true, flattenChecklistExport: true })
  const result = await runWrite(fake, [
    { items: ['one', 'two'], list: 'numbered' },
    { items: ['alpha', 'beta'], list: 'bulleted' },
    { items: [{ text: 'Done', checked: true }, { text: 'Todo', checked: false }], list: 'checklist' },
  ])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(result.docs.verifiedCount, 3)
  // Fresh blank doc skips no-op write-position and all 3 lists verify via toolbar:
  // only write-baseline + write-verify run (2 exports total instead of 12).
  assert.equal(fake.exports.length, 2)
  assert.equal(fake.snapshots(), 0)
  const reveal = fake.events.indexOf('click:15')
  const refocus = fake.events.indexOf('probe:focusDocument', reveal)
  const listStart = fake.events.indexOf('key:7:10')
  assert.ok(reveal >= 0 && refocus > reveal && refocus < listStart, JSON.stringify(fake.events))
})

test('Docs write fails closed before the next block if a list does not exit cleanly', async () => {
  const fake = fakeWrite({ listExitFails: true })
  await assert.rejects(runWrite(fake, [
    { items: ['one', 'two'], list: 'numbered' },
    { text: 'After list' },
  ]), error => error.code === 'DOCS_FORMAT_MISMATCH' && error.stage === 'write-list-exit-verify')
  assert.equal(fake.events.includes('insert:After list'), false)
  assert.equal(fake.exports.length, 2)
})

test('Docs write reveals hidden text controls before reading or toggling them', async () => {
  const fake = fakeWrite({ textControlsHidden: true })
  const result = await runWrite(fake, [{ text: 'Marked', bold: true }])
  assert.equal(result.docs.status, 'completed', JSON.stringify({ docs: result.docs, blocks: fake.state.blocks, parsed: parseDocStructure(exportHtml(fake.state.blocks)) }))
  const reveal = fake.events.indexOf('click:15')
  const toggle = fake.events.indexOf('key:b:2')
  assert.ok(reveal >= 0 && reveal < toggle, JSON.stringify(fake.events))
  assert.equal(fake.state.bold, true)
})

test('Docs write resets non-default baseline colors only when needed', async () => {
  const fake = fakeWrite({ blocks: [para('Sentinel', 'P', { color: '#ff0000', highlight: '#ffff00' })] })
  const result = await runWrite(fake, [{ text: 'After' }])
  assert.equal(result.docs.status, 'completed')
  assert.ok(fake.events.indexOf('hex:#000000') < fake.events.indexOf('insert:After'))
  assert.ok(fake.events.indexOf('click:13') < fake.events.indexOf('insert:After'))
  assert.equal(fake.state.blocks[1].format.color, '#000000')
  assert.equal(fake.state.blocks[1].format.highlight, 'none')
})

test('Docs write commits a custom colour only after the picker has parsed the typed hex', async () => {
  // The fake picker commits its own parsed colour, so this passes only when
  // the flow sends the key that makes the picker read the hex box.
  const applied = fakeWrite()
  const result = await runWrite(applied, [{ text: 'Marked', highlight: '#ffff00' }])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.ok(applied.events.includes('key:End:0'), 'a caret key follows the typed hex')
  assert.equal(applied.state.highlight, '#ffff00')

  // A picker that never parses: stop before OK instead of committing red.
  const stuck = fakeWrite({ pickerNeverParses: true })
  const refused = await runWrite(stuck, [{ text: 'Marked', highlight: '#ffff00' }]).then(value => value, error => error)
  assert.notEqual(refused?.docs?.status, 'completed')
  assert.equal(stuck.state.colorDialogOpen, true, 'OK was never clicked')
  assert.notEqual(stuck.state.highlight, '#ff0000')
})

test('Docs write styles mixed inline runs before insertion and verifies exact run boundaries', async () => {
  const fake = fakeWrite({ installed: ['Arial', 'Roboto', 'Playfair Display', 'Merriweather'] })
  const result = await runWrite(fake, [{
    runs: [
      { text: 'Welcome ', font: 'Roboto', font_size: 11, bold: true, color: '#0000FF' },
      { text: 'quick ', font: 'Roboto', font_size: 11, bold: false, highlight: '#FFFF00' },
      { text: 'tour', font: 'Merriweather', font_size: 11, italic: true, color: '#000000', highlight: 'none' },
    ],
  }])
  assert.equal(result.docs.status, 'completed', JSON.stringify({ failure: result.docs.failure, runs: parseDocStructure(exportHtml(fake.state.blocks))[1].runs }))
  assert.equal(result.docs.verifiedCount, 1)
  const paragraph = fake.state.blocks[1]
  assert.equal(paragraph.text, 'Welcome quick tour')
  assert.deepEqual(paragraph.runsData.map(run => ({
    text: run.text,
    font: run.format.font,
    bold: run.format.bold,
    italic: run.format.italic,
    color: run.format.color,
    highlight: run.format.highlight,
  })), [
    { text: 'Welcome ', font: 'Roboto', bold: true, italic: false, color: '#0000ff', highlight: 'none' },
    { text: 'quick ', font: 'Roboto', bold: false, italic: false, color: '#000000', highlight: '#ffff00' },
    { text: 'tour', font: 'Merriweather', bold: false, italic: true, color: '#000000', highlight: 'none' },
  ])
  assert.ok(fake.events.indexOf('hex:#0000FF') < fake.events.indexOf('insert:Welcome '))
  assert.ok(fake.events.indexOf('hex:#FFFF00') < fake.events.indexOf('insert:quick '))
  assert.ok(fake.events.lastIndexOf('hex:#000000') < fake.events.indexOf('insert:tour'))
  assert.equal(fake.events.filter(event => event === 'key:b:2').length, 2)
  assert.equal(fake.events.filter(event => event === 'click:2').length, 2)
  assert.equal(fake.events.some(event => event === 'probe:find' || event === 'probe:setFind'), false)
  assert.equal(fake.exports.length, 3)
  assert.equal(fake.snapshots(), 0)
})

test('Docs write rejects a wrong exported inline run instead of claiming success', async () => {
  const fake = fakeWrite({ wrongInlineFont: 'tour', installed: ['Arial', 'Merriweather'] })
  const result = await runWrite(fake, [{ runs: [{ text: 'tour', font: 'Merriweather' }] }])
  assert.equal(result.docs.status, 'failed')
  assert.equal(result.docs.failure.code, 'DOCS_WRITE_VERIFY_FAILED')
  assert.equal(fake.events.filter(event => event === 'insert:tour').length, 1)
  assert.equal(fake.exports.length, 8)
  assert.equal(fake.snapshots(), 1)
})

test('Docs write reuses a fresh document empty paragraph without a stray leading blank', async () => {
  const fake = fakeWrite({ blocks: [para('')] })
  const result = await runWrite(fake, [{ text: 'First' }, { text: 'Second' }])
  assert.equal(result.docs.status, 'completed')
  assert.equal(fake.exports.length, 2)
  assert.deepEqual(fake.state.blocks.map(block => block.text), ['First', 'Second'])
  const first = fake.events.indexOf('insert:First')
  const second = fake.events.indexOf('insert:Second')
  assert.equal(fake.events.slice(first, second).filter(event => event === 'key:Enter:0').length, 1)
})

test('Docs write allows whitespace-only normalization in the reused trailing paragraph', async () => {
  const fake = fakeWrite({ blocks: [item('', false, undefined)], whitespaceOnlyTrailingRunOnPosition: true })
  const result = await runWrite(fake, [{ text: 'First' }])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(fake.exports.length, 3)
  assert.deepEqual(fake.state.blocks.map(block => [block.style, block.text]), [['P', 'First']])
})

test('Docs write exits a preexisting list before appending and preserves it', async () => {
  const fake = fakeWrite({ blocks: [item('existing', true, 1)] })
  const result = await runWrite(fake, [{ text: 'After list' }])
  assert.equal(result.docs.status, 'completed')
  assert.equal(fake.state.blocks[0].text, 'existing')
  assert.equal(fake.state.blocks[0].ordered, true)
  assert.equal(fake.state.blocks[1].text, 'After list')
  assert.ok(fake.events.indexOf('key:Enter:0') < fake.events.indexOf('insert:After list'))
  assert.equal(fake.state.blocks.some(block => block.style === 'LI' && !block.text), false)
})

test('Docs write reuses a trailing empty list item after exiting the list', async () => {
  const fake = fakeWrite({ blocks: [item('', false, undefined)] })
  const result = await runWrite(fake, [{ text: 'After list' }])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.deepEqual(fake.state.blocks.map(block => [block.style, block.text]), [['P', 'After list']])
  assert.ok(fake.events.indexOf('key:Enter:0') < fake.events.indexOf('insert:After list'))
})

test('Docs write validates every block before any tab or export access', async () => {
  const fake = fakeWrite()
  const rejected = [
    [], null, [{ text: 'x', items: ['y'], list: 'bulleted' }], [{ text: 'two\nlines' }],
    [{ items: [], list: 'numbered' }], [{ items: [' '], list: 'numbered' }],
    [{ items: ['x'], list: 'numbered', paragraph_style: 'Title' }],
    [{ blank: true, bold: true }], [{ text: 'x', font_size: 0 }],
    [{ runs: [] }], [{ runs: [{ text: 'x', paragraph_style: 'Title' }] }],
    [{ runs: [{ text: 'x', color: 'blue' }] }], [{ runs: [{ text: 'x', highlight: '#fff' }] }],
    [{ runs: [{ text: 'x\ny' }] }], [{ runs: [{ text: 'x' }], items: ['y'], list: 'bulleted' }],
    [{ page_break: true, text: 'x' }], [{ page_break: false }], [{ blank: true, page_break: true }],
    [{ items: [{ text: 'x', checked: 'yes' }], list: 'checklist' }],
    [{ items: [{ text: 'x', checked: true }], list: 'numbered' }],
    [{ text: 'x'.repeat(20_001) }],
  ]
  for (const blocks of rejected) await assert.rejects(runWrite(fake, blocks))
  assert.equal(fake.events.length, 0)
  assert.equal(fake.exports.length, 0)
  assert.equal(fake.snapshots(), 0)
})

test('Docs write waits for export convergence without retyping or a final snapshot', async () => {
  const fake = fakeWrite({ staleVerifyReads: 2 })
  const result = await runWrite(fake, [{ text: 'Converged' }])
  assert.equal(result.docs.status, 'completed')
  assert.equal(result.docs.verifiedCount, 1)
  assert.equal(fake.exports.length, 5)
  assert.equal(fake.events.filter(event => event === 'insert:Converged').length, 1)
  assert.equal(fake.snapshots(), 0)
})

test('Docs write bounds verification reads and never retries missing input', async () => {
  const fake = fakeWrite({ dropText: true })
  const result = await runWrite(fake, [{ text: 'Must land once' }])
  assert.equal(result.docs.status, 'failed')
  assert.equal(result.docs.verifiedCount, 0)
  assert.equal(result.docs.failure.code, 'DOCS_WRITE_VERIFY_FAILED')
  assert.equal(fake.events.filter(event => event === 'insert:Must land once').length, 1)
  assert.equal(fake.exports.length, 8)
  assert.equal(fake.snapshots(), 1)
})

test('Docs write stops before formatting when document end is not established', async () => {
  const mutated = fakeWrite({ mutatePrefix: true })
  await assert.rejects(runWrite(mutated, [{ text: 'New content' }]), error => error.code === 'DOCS_WRITE_POSITION')
  assert.equal(mutated.events.some(event => event.startsWith('insert:')), false)
  assert.equal(mutated.exports.length, 2, 'unexpected prefix divergence fails closed immediately without polling')
  assert.equal(mutated.snapshots(), 0)

  const stuck = fakeWrite({ enterFails: true })
  await assert.rejects(runWrite(stuck, [{ text: 'New content' }]), error => error.code === 'DOCS_WRITE_POSITION')
  assert.equal(stuck.events.some(event => event.startsWith('insert:')), false)
  assert.ok(stuck.exports.length >= 2 && stuck.exports.length <= 6, `bounded write-position retries (got ${stuck.exports.length})`)
  assert.equal(stuck.snapshots(), 0)
})

test('Docs write polls write-position until Drive flushes the trailing Enter', async () => {
  const fake = fakeWrite({ stalePositionReads: 2 })
  const result = await runWrite(fake, [{ text: 'Appended after Drive lag' }])
  assert.equal(result.docs.status, 'completed')
  assert.equal(result.docs.verifiedCount, 1)
  // 1 baseline + 2 stale write-position + 1 converged write-position + 1 final verify = 5 exports.
  assert.equal(fake.exports.length, 5)
  assert.equal(fake.snapshots(), 0)
})

test('Docs write rejects collateral changes during final verification', async () => {
  const fake = fakeWrite({ mutatePrefixOnVerify: true })
  const result = await runWrite(fake, [{ text: 'New content' }])
  assert.equal(result.docs.status, 'failed')
  assert.equal(result.docs.failure.index, -1)
  assert.equal(result.docs.failure.code, 'DOCS_WRITE_COLLATERAL')
  assert.equal(fake.exports.length, 3)
  assert.equal(fake.snapshots(), 1)
})

test('Docs write prefix verification rejects link removal and destination changes', async () => {
  for (const mutatedHref of [undefined, 'https://changed.test']) {
    const fake = fakeWrite()
    const fetchExport = fake.io.fetchExport
    fake.io.fetchExport = async () => {
      const exported = await fetchExport()
      const href = fake.exports.length > 2 ? mutatedHref : 'https://sentinel.test'
      return {
        ...exported,
        body: exported.body.replace(/<span[^>]*>Sentinel<\/span>/u, span => href ? `<a href="${href}">${span}</a>` : span),
      }
    }
    const result = await runWrite(fake, [{ text: 'New content' }])
    assert.equal(result.docs.status, 'failed', JSON.stringify(result.docs))
    assert.equal(result.docs.failure.index, -1)
    assert.equal(result.docs.failure.code, 'DOCS_WRITE_COLLATERAL')
  }
})

test('Docs write never inserts items when list mode does not become active', async () => {
  const fake = fakeWrite({ numberedStartFails: true })
  await assert.rejects(runWrite(fake, [{ items: ['one', 'two'], list: 'numbered' }]), error => (
    error.code === 'DOCS_FORMAT_MISMATCH' && error.stage === 'write-list-start-verify' && error.message.includes('use browser_docs_read')
  ))
  assert.equal(fake.events.some(event => event.startsWith('insert:')), false)
  assert.equal(fake.snapshots(), 0)
})

test('Docs write stops before typing a block with an unavailable font', async () => {
  const fake = fakeWrite({ installed: ['Arial'], allFonts: ['Arial'] })
  await assert.rejects(runWrite(fake, [{ text: 'Do not type', font: 'Missing Sans' }]), error => error.code === 'DOCS_FONT_MISSING')
  assert.equal(fake.events.some(event => event.startsWith('insert:')), false)
  assert.equal(fake.state.blocks[0].text, 'Sentinel')
  assert.equal(fake.snapshots(), 0)
})

test('Docs write refuses to mutate when the baseline export is unavailable', async () => {
  const error = new Error('forbidden')
  error.code = 'DOCS_EXPORT_PERMISSION'
  const fake = fakeWrite({ exportError: error })
  await assert.rejects(runWrite(fake, [{ text: 'Not typed' }]), error => error.code === 'DOCS_EXPORT_PERMISSION')
  assert.equal(fake.events.some(event => event.startsWith('key:') || event.startsWith('insert:')), false)
  assert.equal(fake.snapshots(), 0)
})

test('write verification fills a span\'s missing font, size, or color from the element rule and names the first real difference', () => {
  const run = (text, font, extra = {}) => ({ text, bold: false, italic: false, underline: false, strike: false, ...(font ? { font } : {}), ...extra })
  const expected = {
    kind: 'para', style: 'P', text: 'Under and italic end.', owner: 0,
    runs: [
      run('Under', 'Arial', { underline: true, fontSize: 11, color: '#000000' }),
      run(' and italic', 'Arial', { italic: true, fontSize: 11, color: '#000000' }),
      run(' end.', 'Arial', { fontSize: 11, color: '#000000' }),
    ],
  }
  // Live Docs export (2026-11-19): .c2{text-decoration:underline} and
  // .c8{font-style:italic} spans carry no font, size, or color; p{} does.
  const actual = {
    kind: 'para', style: 'P', text: 'Under and italic end.',
    runs: [run('Under', undefined, { underline: true }), run(' and italic', undefined, { italic: true }), run(' end.', 'Arial', { fontSize: 11, color: '#000000' })],
  }
  const p = { font: 'Arial', fontSize: 11, color: '#000000' }
  assert.equal(docsWriteBlockDifference(actual, expected, false, p), undefined)
  // Without the element rule the unsized spans still differ, and the difference is named.
  assert.equal(docsWriteBlockDifference(actual, expected), 'run 1 "Under" font: expected "Arial", found undefined')
  // An explicit wrong value is never overwritten by the inherited one.
  const wrongFont = { ...actual, runs: [run('Under', 'Georgia', { underline: true }), ...actual.runs.slice(1)] }
  assert.equal(docsWriteBlockDifference(wrongFont, expected, false, p), 'run 1 "Under" font: expected "Arial", found "Georgia"')
  const merged = { ...actual, runs: [run('Under and italic end.', 'Arial', { fontSize: 11, color: '#000000' })] }
  assert.equal(docsWriteBlockDifference(merged, expected, false, p), 'formatted runs: expected 3 ("Under" + " and italic" + " end."), found 1 ("Under and italic end.")')
  assert.equal(docsWriteBlockDifference(undefined, expected), 'the block is missing')
  assert.equal(docsWriteBlockDifference({ ...actual, style: 'H1' }, expected, false, p), 'style: expected "P", found "H1"')
})

test('Docs auto-linkifying a bare URL does not fail write verification', () => {
  const plain = (text, extra = {}) => ({ text, bold: false, italic: false, underline: false, strike: false, ...extra })
  const text = 'Mount Royal Park — Details: montreal.ca/en/places/mount-royal-park'
  const expected = { kind: 'para', style: 'P', text, owner: 0, runs: [plain(text)] }
  const linkRun = plain('montreal.ca/en/places/mount-royal-park', {
    underline: true,
    color: '#1155cc',
    href: 'https://montreal.ca/en/places/mount-royal-park',
  })
  const linkified = {
    kind: 'para', style: 'P', text,
    runs: [plain('Mount Royal Park — Details: '), linkRun],
  }
  assert.equal(docsWriteBlockDifference(linkified, expected), undefined)

  // A split that is not an auto-link still fails.
  const boldSplit = { ...linkified, runs: [plain('Mount Royal Park — Details: '), plain('montreal.ca/en/places/mount-royal-park', { bold: true })] }
  assert.match(docsWriteBlockDifference(boldSplit, expected), /formatted runs: expected 1/)

  // An auto-link whose other marks differ still fails.
  const wrongMarks = { ...linkified, runs: [plain('Mount Royal Park — Details: ', { italic: true }), linkRun] }
  assert.match(docsWriteBlockDifference(wrongMarks, expected), /formatted runs: expected 1/)

  // Different text is never tolerated, link or not.
  const otherText = {
    ...linkified,
    runs: [plain('Mount Royal Park — Details: '), plain('montreal.ca/en/other', { underline: true, color: '#1155cc', href: 'https://montreal.ca/en/other' })],
  }
  assert.match(docsWriteBlockDifference(otherText, expected), /formatted runs: expected 1/)
})

test('Docs write allows at most one trailing empty Normal paragraph after page_break on an empty paragraph', async () => {
  const injectAfterPageBreak = extraBlocks => blocks => blocks.flatMap(b => (
    b.kind === 'pagebreak' ? [b, ...extraBlocks] : [b]
  ))

  // 1. Blank doc -> blocks[0] page_break -> H1 succeeds BOTH without and with 1 Docs-emitted empty P("").
  const noExtra = fakeWrite({ blocks: [], namedStyles: true })
  const resNoExtra = await runWrite(noExtra, [
    { page_break: true },
    { text: 'Section 1', paragraph_style: 'Heading 1' },
  ])
  assert.equal(resNoExtra.docs.status, 'completed')

  const oneExtra = fakeWrite({ blocks: [], namedStyles: true, transformVerifyBlocks: injectAfterPageBreak([para('', 'P')]) })
  const resOneExtra = await runWrite(oneExtra, [
    { page_break: true },
    { text: 'Section 1', paragraph_style: 'Heading 1' },
  ])
  assert.equal(resOneExtra.docs.status, 'completed')
  assert.equal(resOneExtra.docs.verifiedCount, 2)

  // 2. Two empty Ps after page_break or a non-empty P still fail closed.
  const twoExtra = fakeWrite({ blocks: [], namedStyles: true, transformVerifyBlocks: injectAfterPageBreak([para('', 'P'), para('', 'P')]) })
  const resTwoExtra = await runWrite(twoExtra, [
    { page_break: true },
    { text: 'Section 1', paragraph_style: 'Heading 1' },
  ])
  assert.notEqual(resTwoExtra.docs.status, 'completed')
  assert.equal(resTwoExtra.docs.failure.code, 'DOCS_WRITE_VERIFY_FAILED')

  const nonEmptyExtra = fakeWrite({ blocks: [], namedStyles: true, transformVerifyBlocks: injectAfterPageBreak([para('stray', 'P')]) })
  const resNonEmpty = await runWrite(nonEmptyExtra, [
    { page_break: true },
    { text: 'Section 1', paragraph_style: 'Heading 1' },
  ])
  assert.notEqual(resNonEmpty.docs.status, 'completed')

  // 3. page_break directly after a non-empty block does NOT allow an extra empty P.
  const afterNonEmpty = fakeWrite({ blocks: [], namedStyles: true, transformVerifyBlocks: injectAfterPageBreak([para('', 'P')]) })
  const resAfterNonEmpty = await runWrite(afterNonEmpty, [
    { text: 'Intro' },
    { page_break: true },
    { text: 'Section 2', paragraph_style: 'Heading 1' },
  ])
  assert.notEqual(resAfterNonEmpty.docs.status, 'completed')
})

test('Docs write gates initial verify settle on live saveStatus and degrades cleanly when unavailable', async () => {
  let savePolls = 0
  const gated = fakeWrite({
    blocks: [para('')],
    saveStatus: () => {
      savePolls += 1
      if (savePolls <= 2) return { ok: true, available: true, label: 'Document status: Saving...', saving: true, saved: false }
      return { ok: true, available: true, label: 'Document status: Saved to Drive.', saving: false, saved: true }
    },
  })
  const startMs = gated.io.now()
  const gatedRes = await runWrite(gated, [{ text: 'Saved after Saving indicator' }])
  assert.equal(gatedRes.docs.status, 'completed')
  // The export is already exact while Docs still says Saving, so the early
  // export at 600 ms ends the wait instead of polling the indicator to Saved.
  assert.equal(savePolls, 2)
  assert.equal(gated.exports.length, 2)
  assert.equal(gated.io.now() - startMs, 600)
  assert.equal(gatedRes.docs.stageTimings.earlyExportHits, 1)

  const unavailable = fakeWrite({
    blocks: [para('')],
    saveStatus: () => ({ ok: true, available: false }),
  })
  const startUnavail = unavailable.io.now()
  const unavailRes = await runWrite(unavailable, [{ text: 'Degraded 350ms settle' }])
  assert.equal(unavailRes.docs.status, 'completed')
  assert.equal(unavailable.exports.length, 2)
  assert.equal(unavailable.io.now() - startUnavail, 350)
})

test('Docs write falls back to the unchanged save wait when the early export is stale', async () => {
  let savePolls = 0
  const stale = fakeWrite({
    blocks: [para('')],
    saveStatus: () => {
      savePolls += 1
      if (savePolls <= 4) return { ok: true, available: true, label: 'Document status: Saving...', saving: true, saved: false }
      return { ok: true, available: true, label: 'Document status: Saved to Drive.', saving: false, saved: true }
    },
    // Export #2 is the early read: Drive has not caught up, so it still shows
    // the empty document. A stale early read must never become the result.
    transformVerifyBlocks: (blocks, exportNum) => exportNum === 2 ? [para('')] : blocks,
  })
  const startMs = stale.io.now()
  const result = await runWrite(stale, [{ text: 'Landed after the early read' }])
  assert.equal(result.docs.status, 'completed')
  assert.equal(result.docs.verifiedCount, 1)
  assert.equal(stale.exports.length, 3, 'baseline + stale early export + post-save export')
  assert.equal(result.docs.stageTimings.earlyExportMisses, 1)
  assert.equal(result.docs.stageTimings.earlyExportHits, undefined)
  assert.equal(savePolls, 5, 'the miss resumes polling the indicator until Saved')
  assert.ok(stale.io.now() - startMs >= 600 + 150 + 150)
})

test('Docs write tolerates slow saveStatus plus delayed write-position convergence within 6500ms', async () => {
  let savePolls = 0
  const slow = fakeWrite({
    stalePositionReads: 2,
    saveStatus: () => {
      savePolls += 1
      // ~2.25s saving indicator (15 * 150ms), previously leaving <1.5s before 4000ms expiry.
      if (savePolls <= 15) return { ok: true, available: true, label: 'Document status: Saving...', saving: true, saved: false }
      return { ok: true, available: true, label: 'Document status: Saved to Drive.', saving: false, saved: true }
    },
  })
  const result = await runWrite(slow, [{ text: 'Landed after slow Drive sync' }])
  assert.equal(result.docs.status, 'completed')
  assert.equal(result.docs.verifiedCount, 1)
  assert.ok(savePolls >= 16)
})

test('Docs write skips post-save settle sleep when saveStatus already reads saved on first probe', async () => {
  let savePolls = 0
  const alreadySaved = fakeWrite({
    blocks: [para('')],
    saveStatus: () => {
      savePolls += 1
      return { ok: true, available: true, label: 'Document status: Saved to Drive.', saving: false, saved: true }
    },
  })
  const startMs = alreadySaved.io.now()
  const res = await runWrite(alreadySaved, [{ text: 'Already saved' }])
  assert.equal(res.docs.status, 'completed')
  assert.equal(savePolls, 1)
  assert.equal(alreadySaved.io.now() - startMs, 250)
})

test('Docs write reports smart-punctuation mismatch as DOCS_WRITE_VERIFY_FAILED without retrying export verification', async () => {
  const curly = fakeWrite({
    blocks: [para('')],
    saveStatus: () => ({ ok: true, available: true, label: 'Document status: Saved to Drive.', saving: false, saved: true }),
    transformVerifyBlocks: blocks => blocks.map(block => (
      block.text === 'Reference command: git commit -m "daily reading"'
        ? { ...block, text: 'Reference command: git commit -m "daily reading\u201D', runsData: [{ text: 'Reference command: git commit -m "daily reading\u201D', format: block.format }] }
        : block
    )),
  })
  const startMs = curly.io.now()
  const result = await runWrite(curly, [
    { text: 'Section Three', paragraph_style: 'Heading 1' },
    { text: 'Intro paragraph' },
    { text: 'Reference command: git commit -m "daily reading"' },
    { text: 'Trailing paragraph' },
  ])
  assert.equal(result.docs.status, 'partial')
  assert.equal(result.docs.verifiedCount, 2)
  assert.equal(result.docs.failure.code, 'DOCS_WRITE_VERIFY_FAILED')
  assert.equal(result.docs.failure.index, 2)
  assert.equal('retryable' in result.docs.failure, false)
  assert.equal(curly.exports.length, 2, '1 baseline + 1 verify export without retry sleeps')
  assert.equal(curly.io.now() - startMs, 250)

  // Non-smart-punctuation mismatch still retries within the verification window
  const typo = fakeWrite({
    blocks: [para('')],
    saveStatus: () => ({ ok: true, available: true, label: 'Document status: Saved to Drive.', saving: false, saved: true }),
    transformVerifyBlocks: blocks => blocks.map(block => (
      block.text === 'Reference command: git commit -m "daily reading"'
        ? { ...block, text: 'Reference command: git commit -m "daily readin"', runsData: [{ text: 'Reference command: git commit -m "daily readin"', format: block.format }] }
        : block
    )),
  })
  const typoStartMs = typo.io.now()
  const typoResult = await runWrite(typo, [
    { text: 'Section Three', paragraph_style: 'Heading 1' },
    { text: 'Intro paragraph' },
    { text: 'Reference command: git commit -m "daily reading"' },
    { text: 'Trailing paragraph' },
  ])
  assert.equal(typoResult.docs.status, 'partial')
  assert.equal(typoResult.docs.failure.code, 'DOCS_WRITE_VERIFY_FAILED')
  assert.ok(typo.exports.length > 2, 'ordinary text divergence keeps retrying')
  assert.ok(typo.io.now() - typoStartMs > 250)
})

test('Docs write allows single-line whitespace inline runs between styled runs while rejecting all-whitespace runs', async () => {
  const spaced = fakeWrite()
  const result = await runWrite(spaced, [
    { runs: [{ text: 'quick', bold: true }, { text: ' ' }, { text: 'brown', italic: true }] },
  ])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(result.docs.verifiedCount, 1)
  assert.equal(spaced.state.blocks[1].text, 'quick brown')

  const blankOnly = fakeWrite()
  await assert.rejects(
    () => runWrite(blankOnly, [{ runs: [{ text: ' ' }, { text: '  ' }] }]),
    error => error.code === 'DOCS_BAD_DOCS_BLOCKS' && /runs must contain non-whitespace text/.test(error.message),
  )
})

function fakeAnchoredWrite(initialBlocks, options = {}) {
  const base = fakeWrite({ blocks: initialBlocks, ...options })
  const state = base.state
  state.caretIndex = state.blocks.length - 1
  state.findOpen = false
  state.findQuery = ''
  state.findMatches = []
  state.findCurrent = 0
  state.selectedBlockIndex = undefined
  state.selectedText = undefined
  state.selectionCollapsed = true
  state.pendingAnchorSide = undefined

  const findMatchesFor = query => {
    if (!query) return []
    const needle = query.toLowerCase()
    const matches = []
    for (let i = 0; i < state.blocks.length; i += 1) {
      const b = state.blocks[i]
      if (b.kind !== 'para') continue
      const hay = b.text.toLowerCase()
      let pos = hay.indexOf(needle)
      while (pos >= 0) {
        matches.push({ blockIndex: i, text: b.text.slice(pos, pos + query.length) })
        pos = hay.indexOf(needle, pos + needle.length)
      }
    }
    return matches
  }

  const origRun = base.io.runInTab
  const origKey = base.io.dispatchTrustedKey
  const origInsert = base.io.insertTrustedText
  const origClick = base.io.trustedClick

  base.io.runInTab = async (tabId, func, [command, args]) => {
    if (command === 'find') {
      const total = state.findMatches.length
      return {
        ok: true,
        open: state.findOpen,
        enabled: state.findOpen,
        focused: state.findOpen,
        value: state.findQuery,
        match: {
          current: total > 0 ? state.findCurrent : 0,
          total,
          text: `${total > 0 ? state.findCurrent : 0} of ${total}`,
        },
      }
    }
    if (command === 'setFind') {
      state.findQuery = args.value
      state.findMatches = findMatchesFor(args.value)
      state.findCurrent = state.findMatches.length > 0 ? 1 : 0
      return { ok: true, readback: true, value: state.findQuery }
    }
    if (command === 'documentSelection') {
      return {
        ok: true,
        present: true,
        collapsed: state.selectionCollapsed,
        text: state.selectionCollapsed ? '' : (state.selectedText ?? ''),
      }
    }
    return origRun(tabId, func, [command, args])
  }

  base.io.dispatchTrustedKey = async (tabId, spec, mask) => {
    const key = spec.key.toLowerCase()
    if (mask === 2 && key === 'f') {
      state.findOpen = true
      return
    }
    if (state.findOpen) {
      if (key === 'enter') {
        const total = state.findMatches.length
        if (total > 0) {
          state.findCurrent = mask === 8
            ? (state.findCurrent - 2 + total) % total + 1
            : state.findCurrent % total + 1
        }
        return
      }
      if (key === 'escape') {
        state.findOpen = false
        const hit = state.findMatches[state.findCurrent - 1]
        if (hit) {
          state.selectedBlockIndex = hit.blockIndex
          state.selectedText = state.blocks[hit.blockIndex].text
          state.selectionCollapsed = false
        }
        return
      }
    }
    if (key === 'arrowright' && !state.selectionCollapsed && state.selectedBlockIndex !== undefined) {
      state.caretIndex = state.selectedBlockIndex
      state.pendingAnchorSide = 'after'
      state.selectionCollapsed = true
      state.selectedText = undefined
      return
    }
    if (key === 'arrowleft' && !state.selectionCollapsed && state.selectedBlockIndex !== undefined) {
      state.caretIndex = state.selectedBlockIndex
      state.pendingAnchorSide = 'before'
      state.selectionCollapsed = true
      state.selectedText = undefined
      return
    }
    if (key === 'arrowup' && state.caretIndex > 0) {
      state.caretIndex -= 1
      const landed = state.blocks[state.caretIndex]
      if (landed?.kind === 'para') {
        state.paragraphStyle = landed.style === 'P' || landed.style === 'LI' ? 'Normal text'
          : landed.style === 'TITLE' ? 'Title'
            : landed.style === 'SUBTITLE' ? 'Subtitle'
              : `Heading ${landed.style.slice(1)}`
      }
      return
    }
    if (key === 'enter' && mask === 0 && !state.fontSizeFocused && !state.hexFocused) {
      const cur = state.blocks[state.caretIndex]
      if (state.pendingAnchorSide === 'before') {
        state.pendingAnchorSide = undefined
        const newBlock = cur?.style === 'LI'
          ? item('', cur.ordered, undefined, { ...NORMAL })
          : para('', cur?.style && !['P', 'LI'].includes(cur.style) ? cur.style : 'P', { ...NORMAL })
        state.blocks.splice(state.caretIndex, 0, newBlock)
        // Caret stays on the shifted anchor block until ArrowUp moves it into the new empty block.
        state.caretIndex += 1
        return
      }
      if (state.pendingAnchorSide === 'after') {
        state.pendingAnchorSide = undefined
        if (cur?.style === 'LI') {
          state.blocks.splice(state.caretIndex + 1, 0, item('', cur.ordered, undefined, { ...NORMAL }))
        } else {
          state.blocks.splice(state.caretIndex + 1, 0, para('', 'P', { ...NORMAL }))
        }
        state.caretIndex += 1
        return
      }
      if (cur?.style === 'LI' && !cur.text) {
        state.blocks[state.caretIndex] = para('', 'P', { ...NORMAL })
        state.listMode = undefined
        state.numbered = false
        state.bulleted = false
        state.checklist = false
        return
      }
      state.blocks.splice(state.caretIndex + 1, 0, para('', 'P', { ...NORMAL }))
      state.caretIndex += 1
      return
    }
    return origKey(tabId, spec, mask)
  }

  base.io.insertTrustedText = async (tabId, text) => {
    if (state.hexFocused || state.fontSizeFocused) return origInsert(tabId, text)
    const cur = state.blocks[state.caretIndex]
    const format = {
      font: state.font,
      fontSize: state.fontSize,
      bold: state.bold,
      italic: state.italic,
      underline: state.underline,
      strike: false,
      color: state.color,
      highlight: state.highlight,
    }
    if (cur?.style === 'P' && !cur.text) {
      cur.text = text
      cur.style = state.paragraphStyle === 'Normal text' ? 'P' : state.paragraphStyle === 'Title' ? 'TITLE' : state.paragraphStyle === 'Subtitle' ? 'SUBTITLE' : `H${state.paragraphStyle.slice(-1)}`
      cur.format = format
      cur.runsData = [{ text, format }]
    } else if (cur) {
      cur.runsData ??= [{ text: cur.text, format: cur.format }]
      cur.text += text
      cur.format = format
      cur.runsData.push({ text, format })
    }
  }

  base.io.trustedClick = async (tabId, x, y) => {
    if (x === 101) {
      state.paragraphStyle = state.requestedStyle
      const cur = state.blocks[state.caretIndex]
      if (cur?.style !== 'LI' && !cur?.text) {
        cur.style = state.paragraphStyle === 'Normal text' ? 'P' : state.paragraphStyle === 'Title' ? 'TITLE' : state.paragraphStyle === 'Subtitle' ? 'SUBTITLE' : `H${state.paragraphStyle.slice(-1)}`
      }
      state.styleMenuOpen = false
      return
    }
    return origClick(tabId, x, y)
  }

  return base
}

test('S3a Docs write supports after_text, before_text, occurrence, and verifies preserved prefix and suffix', async () => {
  // 1) after_text inserts between H1 and trailing P without disturbing either
  const after = fakeAnchoredWrite([para('Intro', 'H1'), para('Trailing section')])
  const afterRes = await docsWrite({}, {
    action: 'write',
    after_text: 'Intro',
    blocks: [{ text: 'Inserted paragraph', bold: true }, { text: 'Second line' }],
  }, after.io)
  assert.equal(afterRes.docs.status, 'completed', JSON.stringify(afterRes.docs))
  assert.equal(afterRes.docs.verifiedCount, 2)
  assert.deepEqual(after.state.blocks.map(b => `${b.style}:${b.text}`), [
    'H1:Intro',
    'P:Inserted paragraph',
    'P:Second line',
    'P:Trailing section',
  ])
  assert.equal(afterRes.docs.outline, 'P: **Inserted paragraph**\nP: Second line')

  // 2) before_text inserts before a heading and preserves prefix + suffix
  const before = fakeAnchoredWrite([para('Opening'), para('Conclusion', 'H2')])
  const beforeRes = await docsWrite({}, {
    action: 'write',
    before_text: 'Conclusion',
    blocks: [{ text: 'Bridge paragraph' }],
  }, before.io)
  assert.equal(beforeRes.docs.status, 'completed', JSON.stringify(beforeRes.docs))
  assert.deepEqual(before.state.blocks.map(b => `${b.style}:${b.text}`), [
    'P:Opening',
    'P:Bridge paragraph',
    'H2:Conclusion',
  ])

  // 3) after_text on a list item exits the list cleanly before writing
  const afterList = fakeAnchoredWrite([item('First bullet', false, undefined), para('Closing')])
  const afterListRes = await docsWrite({}, {
    action: 'write',
    after_text: 'First bullet',
    blocks: [{ text: 'Post-list note' }],
  }, afterList.io)
  assert.equal(afterListRes.docs.status, 'completed', JSON.stringify(afterListRes.docs))
  assert.deepEqual(afterList.state.blocks.map(b => `${b.style}:${b.text}`), [
    'LI:First bullet',
    'P:Post-list note',
    'P:Closing',
  ])

  // 4) Duplicate anchor fails closed without occurrence, succeeds with explicit occurrence
  const dup = fakeAnchoredWrite([para('Repeated heading'), para('Alpha'), para('Repeated heading'), para('Beta')])
  await assert.rejects(
    () => docsWrite({}, { action: 'write', after_text: 'Repeated heading', blocks: [{ text: 'Inserted' }] }, dup.io),
    error => error.code === 'DOCS_MATCH_NOT_UNIQUE',
  )
  assert.equal(dup.state.blocks.length, 4, 'duplicate anchor refusal sends no mutation')

  const dupOk = await docsWrite({}, {
    action: 'write',
    after_text: 'Repeated heading',
    occurrence: 2,
    blocks: [{ text: 'After second' }],
  }, dup.io)
  assert.equal(dupOk.docs.status, 'completed', JSON.stringify(dupOk.docs))
  assert.deepEqual(dup.state.blocks.map(b => b.text), ['Repeated heading', 'Alpha', 'Repeated heading', 'After second', 'Beta'])

  // 5) Suffix collateral change fails verification as DOCS_WRITE_COLLATERAL
  const collateral = fakeAnchoredWrite([para('Anchor'), para('Keep intact')], {
    transformVerifyBlocks: (blocks, exportNum) => exportNum > 2
      ? blocks.map(b => b.text === 'Keep intact' ? { ...b, text: 'Corrupted', runsData: [{ text: 'Corrupted', format: b.format }] } : b)
      : blocks,
  })
  const colRes = await docsWrite({}, {
    action: 'write',
    after_text: 'Anchor',
    blocks: [{ text: 'Middle' }],
  }, collateral.io)
  assert.equal(colRes.docs.status, 'failed')
  assert.equal(colRes.docs.failure.code, 'DOCS_WRITE_COLLATERAL')
  assert.match(colRes.docs.failure.message, /Content after the insertion position changed/)

  // 5b) Suffix drift during positioning fails before any blocks are typed (DOCS_WRITE_POSITION)
  const posDrift = fakeAnchoredWrite([para('Anchor'), para('Keep intact')], {
    transformVerifyBlocks: blocks => blocks.map(b => b.text === 'Keep intact' ? { ...b, text: 'Shifted', runsData: [{ text: 'Shifted', format: b.format }] } : b),
  })
  await assert.rejects(
    () => docsWrite({}, { action: 'write', after_text: 'Anchor', blocks: [{ text: 'Never typed' }] }, posDrift.io),
    error => error.code === 'DOCS_WRITE_POSITION',
  )

  // 6) Validation rejects conflicting/orphan anchor arguments before browser access
  await assert.rejects(
    () => docsWrite({}, { action: 'write', after_text: 'A', before_text: 'B', blocks: [{ text: 'X' }] }, after.io),
    error => error.code === 'DOCS_BAD_DOCS_BLOCKS' && /both after_text and before_text/.test(error.message),
  )
  await assert.rejects(
    () => docsWrite({}, { action: 'write', occurrence: 1, blocks: [{ text: 'X' }] }, after.io),
    error => error.code === 'DOCS_BAD_DOCS_BLOCKS' && /occurrence requires after_text or before_text/.test(error.message),
  )
})

test('S3c Docs write inserts and export-verifies {horizontal_line:true} via Insert > Horizontal line', async () => {
  const fake = fakeWrite({ blocks: [para('')] })
  let insertMenuOpen = false
  const origRun = fake.io.runInTab
  const origClick = fake.io.trustedClick
  fake.io.runInTab = async (tabId, func, [command, args]) => {
    if (command === 'insertMenu') return { ok: true, present: true, disabled: false, point: { x: 80, y: 12 } }
    if (command === 'tableMenuItem' && args?.name === 'Horizontal line') {
      return { ok: true, present: insertMenuOpen, disabled: false, point: insertMenuOpen ? { x: 85, y: 90 } : undefined }
    }
    return origRun(tabId, func, [command, args])
  }
  fake.io.trustedClick = async (tabId, x, y) => {
    if (x === 80) { insertMenuOpen = true; return }
    if (x === 85 && insertMenuOpen) {
      insertMenuOpen = false
      fake.state.blocks.push({ kind: 'hr' }, para(''))
      return
    }
    return origClick(tabId, x, y)
  }

  const res = await runWrite(fake, [
    { text: 'Above the rule', paragraph_style: 'Heading 1' },
    { horizontal_line: true },
    { text: 'Below the rule' },
  ])
  assert.equal(res.docs.status, 'completed', JSON.stringify(res.docs))
  assert.equal(res.docs.verifiedCount, 3)
  assert.equal(res.docs.outline, 'H1: Above the rule\n— horizontal line —\nP: Below the rule')

  // Live Google Docs exports one empty Normal <p></p> after <hr> even when
  // inserted after a non-empty paragraph; write-verify must tolerate that
  // single empty paragraph without false DOCS_WRITE_VERIFY_FAILED.
  const liveStyle = fakeWrite({ blocks: [para('')] })
  let liveMenuOpen = false
  const liveOrigRun = liveStyle.io.runInTab
  const liveOrigClick = liveStyle.io.trustedClick
  liveStyle.io.runInTab = async (tabId, func, [command, args]) => {
    if (command === 'insertMenu') return { ok: true, present: true, disabled: false, point: { x: 80, y: 12 } }
    if (command === 'tableMenuItem' && args?.name === 'Horizontal line') {
      return { ok: true, present: liveMenuOpen, disabled: false, point: liveMenuOpen ? { x: 85, y: 90 } : undefined }
    }
    return liveOrigRun(tabId, func, [command, args])
  }
  liveStyle.io.trustedClick = async (tabId, x, y) => {
    if (x === 80) { liveMenuOpen = true; return }
    if (x === 85 && liveMenuOpen) {
      liveMenuOpen = false
      liveStyle.state.blocks.push({ kind: 'hr' }, para(''), para(''))
      return
    }
    return liveOrigClick(tabId, x, y)
  }
  const liveRes = await runWrite(liveStyle, [
    { text: 'Intro paragraph anchor.' },
    { horizontal_line: true },
    { text: 'Conclusion paragraph anchor.' },
  ])
  assert.equal(liveRes.docs.status, 'completed', JSON.stringify(liveRes.docs))
  assert.equal(liveRes.docs.verifiedCount, 3)
})

test('S3a Docs anchored write refuses an anchor that repeats across the page header and the body even with an occurrence', async () => {
  // Live shape 2026-12-01: the page header holds the document title. Native
  // Find walks the body before the header, so an ordinal cannot name the copy.
  const fake = fakeAnchoredWrite([para('Sentinel'), para('Feature Test Document'), para('Closing')])
  const exportBody = fake.io.fetchExport
  fake.io.fetchExport = async () => {
    const result = await exportBody()
    return { body: result.body.replace(/<body([^>]*)>/u, '<body$1><div><p><span style="color:#000000">Feature Test Document</span></p></div>') }
  }
  await assert.rejects(
    () => docsWrite({}, { action: 'write', after_text: 'Feature Test Document', occurrence: 2, blocks: [{ text: 'Never typed' }] }, fake.io),
    error => error.code === 'DOCS_PARAGRAPH_REGION_AMBIGUOUS' && error.stage === 'select-paragraph-map'
      && JSON.stringify(error.regions) === '{"header":1,"body":1}' && error.mutationPossible === false
      && /Nothing was selected or changed/u.test(error.message),
  )
  assert.equal(fake.events.some(event => event.startsWith('insert:')), false)
  assert.equal(fake.state.findOpen, false)
  assert.deepEqual(fake.state.blocks.map(block => block.text), ['Sentinel', 'Feature Test Document', 'Closing'])
})

// A write whose {horizontal_line:true} block follows a list block. The fake's
// list exit lands on a new empty Normal paragraph and the rule insertion then
// appends [<hr>, empty P] after it, which is what live Google Docs exported in
// both 32-item runs on 2026-12-01. `extraLeading` adds a second empty
// paragraph before the rule, which must stay a verification failure.
async function writeRuleAfterList({ afterList = true, extraLeading = false } = {}) {
  const fake = fakeWrite({ blocks: [para('')] })
  let insertMenuOpen = false
  const origRun = fake.io.runInTab
  const origClick = fake.io.trustedClick
  fake.io.runInTab = async (tabId, func, [command, args]) => {
    if (command === 'insertMenu') return { ok: true, present: true, disabled: false, point: { x: 80, y: 12 } }
    if (command === 'tableMenuItem' && args?.name === 'Horizontal line') {
      return { ok: true, present: insertMenuOpen, disabled: false, point: insertMenuOpen ? { x: 85, y: 90 } : undefined }
    }
    return origRun(tabId, func, [command, args])
  }
  fake.io.trustedClick = async (tabId, x, y) => {
    if (x === 80) { insertMenuOpen = true; return }
    if (x === 85 && insertMenuOpen) {
      insertMenuOpen = false
      if (extraLeading) fake.state.blocks.push(para(''))
      fake.state.blocks.push({ kind: 'hr' }, para(''))
      return
    }
    return origClick(tabId, x, y)
  }
  const blocks = [
    afterList
      ? { list: 'checklist', items: [{ text: 'Draft complete', checked: true }, { text: 'Review pending' }] }
      : { text: 'Intro paragraph' },
    { horizontal_line: true },
    { text: 'Section Two', paragraph_style: 'Heading 1' },
  ]
  return { fake, res: await runWrite(fake, blocks) }
}

test('S3c Docs write verifies a horizontal line that follows a list despite the empty paragraph Docs leaves before it', async () => {
  const { fake, res } = await writeRuleAfterList()
  assert.equal(res.docs.status, 'completed', JSON.stringify(res.docs))
  assert.equal(res.docs.verifiedCount, 3)
  assert.deepEqual(fake.state.blocks.map(block => block.kind === 'para' ? `${block.style}:${block.text}` : block.kind), [
    'LI:Draft complete', 'LI:Review pending', 'P:', 'hr', 'H1:Section Two',
  ])
})

test('S3c Docs write still fails closed on a second empty paragraph before a rule, or one after a plain paragraph', async () => {
  // At most one leading empty paragraph is tolerated, and only after a list.
  const doubled = await writeRuleAfterList({ extraLeading: true })
  assert.equal(doubled.res.docs.status, 'partial')
  assert.equal(doubled.res.docs.failure.code, 'DOCS_WRITE_VERIFY_FAILED')
  assert.equal(doubled.res.docs.failure.index, 1)
  assert.match(doubled.res.docs.failure.message, /expected "hr", found "para"/u)

  const afterParagraph = await writeRuleAfterList({ afterList: false, extraLeading: true })
  assert.equal(afterParagraph.res.docs.status, 'partial')
  assert.equal(afterParagraph.res.docs.failure.code, 'DOCS_WRITE_VERIFY_FAILED')
  assert.equal(afterParagraph.res.docs.failure.index, 1)
})

test('Docs write verifies a blank directly before a page break in the order live Docs produces', async () => {
  // Live shape 2026-12-01 (run 117ba2, 3/18 verified): a blank is the empty
  // paragraph the caret sits on, Ctrl+Enter for the page break runs on it, and
  // Docs puts the break BEFORE that paragraph while continuing in a new one.
  // The export reads [previous, pagebreak, empty P, next], never [empty P, pagebreak].
  const livePageBreak = fake => {
    const origKey = fake.io.dispatchTrustedKey
    fake.io.dispatchTrustedKey = async (tabId, spec, mask) => {
      if (spec.key === 'Enter' && mask === 2) {
        const last = fake.state.blocks.at(-1)
        if (last?.style === 'P' && !last.text) {
          fake.events.push(`key:${spec.key}:${mask}`)
          fake.state.blocks.splice(fake.state.blocks.length - 1, 0, { kind: 'pagebreak' })
          fake.state.blocks.push(para('', 'P'))
          return
        }
      }
      return origKey(tabId, spec, mask)
    }
    return fake
  }
  const shape = fake => fake.state.blocks.map(block => block.kind === 'para' ? `${block.style}:${block.text}` : block.kind)

  const middle = livePageBreak(fakeWrite({ blocks: [para('')] }))
  const res = await runWrite(middle, [
    { text: 'Intro paragraph' },
    { blank: true },
    { page_break: true },
    { text: 'Section One', paragraph_style: 'Heading 1' },
  ])
  assert.equal(res.docs.status, 'completed', JSON.stringify(res.docs))
  assert.equal(res.docs.verifiedCount, 4)
  assert.deepEqual(shape(middle), ['P:Intro paragraph', 'pagebreak', 'P:', 'H1:Section One'])

  // As the final block the break keeps both its own trailing paragraph and the blank.
  const last = livePageBreak(fakeWrite({ blocks: [para('')] }))
  const lastRes = await runWrite(last, [{ text: 'Intro paragraph' }, { blank: true }, { page_break: true }])
  assert.equal(lastRes.docs.status, 'completed', JSON.stringify(lastRes.docs))
  assert.deepEqual(shape(last), ['P:Intro paragraph', 'pagebreak', 'P:', 'P:'])

  // A blank that is not followed by a page break still demands its own paragraph.
  const plain = fakeWrite({ blocks: [para('')] })
  const plainRes = await runWrite(plain, [{ text: 'Alpha' }, { blank: true }, { text: 'Beta' }])
  assert.equal(plainRes.docs.status, 'completed', JSON.stringify(plainRes.docs))
  assert.deepEqual(shape(plain), ['P:Alpha', 'P:', 'P:Beta'])
})

test('S3a anchored Docs write never takes its baseline from the read cache', async () => {
  // The anchored path verifies a FRESH post-mutation export against its
  // baseline, so a cached baseline (seeded by browser_docs_read right after a
  // document-tab switch) can disagree with the live document and make the
  // position loop refuse on its first read with DOCS_WRITE_POSITION.
  const fake = fakeAnchoredWrite([para('Anchor'), para('Keep intact')])
  const calls = []
  const fetchExport = fake.io.fetchExport
  fake.io.fetchExport = async (url, format, exportOptions) => {
    calls.push({ format, allowCache: exportOptions?.allowCache, cacheSource: exportOptions?.cacheSource })
    return fetchExport()
  }

  const result = await docsWrite({}, {
    action: 'write',
    after_text: 'Anchor',
    blocks: [{ text: 'Inserted' }],
  }, fake.io)

  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(calls.length > 0, true)
  assert.equal(calls[0].allowCache, undefined, 'the anchored baseline must be a fresh export')
  assert.equal(calls[0].cacheSource, 'read', 'it must still seed the cache')
  assert.equal(calls.some(call => call.allowCache !== undefined), false, 'no anchored write stage may read the cache')
})

test('S3a anchored Docs write ignores a stale cached baseline instead of failing DOCS_WRITE_POSITION', async () => {
  // Regression for the 2026-12-07 live failure: a cached baseline that no
  // longer matches the live document used to make the first attempt refuse
  // while an identical retry succeeded.
  const fake = fakeAnchoredWrite([para('Anchor'), para('Keep intact')])
  const fetchExport = fake.io.fetchExport
  let cachedReads = 0
  fake.io.fetchExport = async (url, format, exportOptions) => {
    const exported = await fetchExport()
    if (exportOptions?.allowCache === undefined) return exported
    cachedReads += 1
    // What browser_docs_read cached before the tab switch finished settling.
    return { ...exported, body: exported.body.replace('Keep intact', 'Keep intact (pre-settle)') }
  }

  const result = await docsWrite({}, {
    action: 'write',
    after_text: 'Anchor',
    blocks: [{ text: 'Inserted' }],
  }, fake.io)

  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(cachedReads, 0, 'a stale cached baseline must never reach the anchored path')
  assert.deepEqual(fake.state.blocks.map(block => `${block.style}:${block.text}`), [
    'P:Anchor',
    'P:Inserted',
    'P:Keep intact',
  ])
})

test('S3a unanchored Docs write still reuses a cached baseline', async () => {
  const fake = fakeWrite()
  const calls = []
  const fetchExport = fake.io.fetchExport
  fake.io.fetchExport = async (url, format, exportOptions) => {
    calls.push({ allowCache: exportOptions?.allowCache })
    return fetchExport()
  }

  const result = await runWrite(fake, [{ text: 'Appended' }])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(calls[0].allowCache, 'any', 'the unanchored append path keeps its cached baseline')
})
