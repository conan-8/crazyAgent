import {
  indexToColLetters,
  normalizeSheetsColor,
  parseA1Range,
  parseSheetsTarget,
  parseXlsxSheet,
} from './sheets-ops.js'
import {
  checkCurrentTab,
  checkDeadline,
  classifyDialogError,
  dismissOpenModal,
  dispatchInput,
  fetchSheetsExport,
  makeSheetsError,
  navigateToTarget,
  probeSheets,
  recordStage,
  runSheetsMenuCommand,
  runSheetsTabAction,
  settleAndVerifyExport,
  SHEETS_KEYS,
  SHEETS_MODIFIER_CTRL,
  SHEETS_MODIFIER_META,
  sheetsFinish,
  switchSheetTab,
  waitSheets,
} from './sheets.js'

const SHEETS_FORMAT_DEADLINE_MS = 180_000

const BORDER_STYLE_MAP = Object.freeze({
  solid: 'thin',
  solid_medium: 'medium',
  solid_thick: 'thick',
  dashed: 'dashed',
  dotted: 'dotted',
  double: 'double',
  none: 'none',
})

const NUMBER_FORMAT_PRESETS = new Set([
  'automatic',
  'plain_text',
  'number',
  'percent',
  'currency',
  'date',
])

const NUMBER_FORMAT_LABELS = Object.freeze({
  automatic: ['Automatic'],
  plain_text: ['Plain text'],
  number: ['Number'],
  percent: ['Percent'],
  currency: ['Currency'],
  date: ['Date'],
})

function expandTargetRefs(xlsx, parsed, limit = 250) {
  if (!parsed) return []
  if (parsed.kind === 'cell') return [parsed.canonical]
  if (parsed.kind === 'range') {
    const rows = parsed.endRow - parsed.startRow + 1
    const cols = parsed.endCol - parsed.startCol + 1
    if (rows * cols <= limit) {
      const refs = []
      for (let r = parsed.startRow; r <= parsed.endRow; r += 1) {
        for (let c = parsed.startCol; c <= parsed.endCol; c += 1) {
          refs.push(`${indexToColLetters(c)}${r}`)
        }
      }
      return refs
    }
    const found = []
    for (const ref of xlsx?.cells?.keys?.() ?? []) {
      const p = parseSheetsTarget(ref)
      if (p?.kind === 'cell' && p.startCol >= parsed.startCol && p.startCol <= parsed.endCol && p.startRow >= parsed.startRow && p.startRow <= parsed.endRow) {
        found.push(ref)
      }
    }
    const corners = [
      `${indexToColLetters(parsed.startCol)}${parsed.startRow}`,
      `${indexToColLetters(parsed.endCol)}${parsed.startRow}`,
      `${indexToColLetters(parsed.startCol)}${parsed.endRow}`,
      `${indexToColLetters(parsed.endCol)}${parsed.endRow}`,
    ]
    return [...new Set([...found, ...corners])]
  }
  if (parsed.kind === 'row_range') {
    const found = []
    for (const ref of xlsx?.cells?.keys?.() ?? []) {
      const p = parseSheetsTarget(ref)
      if (p?.kind === 'cell' && p.startRow >= parsed.startRow && p.startRow <= parsed.endRow) found.push(ref)
    }
    if (found.length === 0) return [`A${parsed.startRow}`]
    return found
  }
  const found = []
  for (const ref of xlsx?.cells?.keys?.() ?? []) {
    const p = parseSheetsTarget(ref)
    if (p?.kind === 'cell' && p.startCol >= parsed.startCol && p.startCol <= parsed.endCol) found.push(ref)
  }
  if (found.length === 0) return [`${indexToColLetters(parsed.startCol)}1`]
  return found
}

function numberFormatMatches(requested, style, { baselineCheck = false } = {}) {
  const numFmt = String(style?.numFmt ?? '')
  const numFmtId = style?.numFmtId
  if (requested === 'automatic') {
    if (baselineCheck && !style) return true
    return numFmt === '' || numFmt === 'General' || numFmtId === 0
  }
  if (requested === 'plain_text') {
    return numFmt === '@' || numFmtId === 49
  }
  if (requested === 'percent') {
    return numFmt.includes('%') || numFmtId === 9 || numFmtId === 10
  }
  if (requested === 'currency') {
    return /[$€£¥]/u.test(numFmt) || numFmtId === 44
  }
  if (requested === 'date') {
    return !/[$€£¥%]/u.test(numFmt) && (/[ymd]/iu.test(numFmt) || numFmtId === 14 || numFmtId === 15 || numFmtId === 22)
  }
  if (requested === 'number') {
    return (numFmt.includes('0.00') || numFmt.includes('#,##0') || numFmtId === 1 || numFmtId === 2) && !numFmt.includes('%') && !/[$€£¥]/u.test(numFmt)
  }
  const clean = s => String(s ?? '').replace(/\\([$€£¥])/gu, '$1').trim()
  return clean(numFmt) === clean(requested)
}

function expectedMergeRanges(parsed, mergeMode) {
  if (!parsed || parsed.kind === 'row_range' || parsed.kind === 'col_range') return null
  if (mergeMode === 'unmerge') return []
  const startL = indexToColLetters(parsed.startCol)
  const endL = indexToColLetters(parsed.endCol)
  if (mergeMode === 'merge_all') {
    if (parsed.startCol === parsed.endCol && parsed.startRow === parsed.endRow) return []
    return [`${startL}${parsed.startRow}:${endL}${parsed.endRow}`]
  }
  if (mergeMode === 'merge_horizontal') {
    if (parsed.endCol <= parsed.startCol) return []
    const out = []
    for (let r = parsed.startRow; r <= parsed.endRow; r += 1) {
      out.push(`${startL}${r}:${endL}${r}`)
    }
    return out
  }
  if (mergeMode === 'merge_vertical') {
    if (parsed.endRow <= parsed.startRow) return []
    const out = []
    for (let c = parsed.startCol; c <= parsed.endCol; c += 1) {
      const l = indexToColLetters(c)
      out.push(`${l}${parsed.startRow}:${l}${parsed.endRow}`)
    }
    return out
  }
  return null
}

function rangesOverlap(a, b) {
  return !(a.end.col < b.start.col || b.end.col < a.start.col || a.end.row < b.start.row || b.end.row < a.start.row)
}

function borderSideMatches(sideObj, expectedStyle, expectedColor) {
  const actualStyle = sideObj?.style ?? 'none'
  if (expectedStyle !== undefined) {
    if (expectedStyle === 'none') {
      if (actualStyle !== 'none') return false
    } else if (actualStyle !== expectedStyle) {
      return false
    }
  } else if (actualStyle === 'none') {
    return false
  }
  if (expectedColor && expectedStyle !== 'none') {
    if (normalizeSheetsColor(sideObj?.color) !== expectedColor) return false
  }
  return true
}

function verifyBorders(xlsx, parsed, borders) {
  const expectedStyle = borders.style !== undefined ? BORDER_STYLE_MAP[borders.style] : undefined
  const expectedColor = borders.color !== undefined ? normalizeSheetsColor(borders.color) : undefined
  const sides = Array.isArray(borders.sides) && borders.sides.length > 0 ? borders.sides : ['all']
  const sideSet = new Set(sides)
  if (sideSet.has('all')) {
    sideSet.add('outer')
    sideSet.add('inner')
  }
  const refs = expandTargetRefs(xlsx, parsed)
  if (refs.length === 0) return false
  const topRow = parsed.startRow
  const bottomRow = parsed.endRow
  const leftCol = parsed.startCol
  const rightCol = parsed.endCol
  const checkEdge = (styleObj, edgeName, r, c) => {
    const b = styleObj?.borders
    if (!borderSideMatches(b?.[edgeName], expectedStyle, expectedColor)) {
      return `${indexToColLetters(c)}${r}.${edgeName}`
    }
    return null
  }
  for (const ref of refs) {
    const cellTarget = parseSheetsTarget(ref)
    if (!cellTarget) continue
    const r = cellTarget.startRow
    const c = cellTarget.startCol
    const style = xlsx?.cells?.get(ref)?.style
    if (sideSet.has('top') || sideSet.has('outer')) {
      if (r === topRow && checkEdge(style, 'top', r, c)) return false
    }
    if (sideSet.has('bottom') || sideSet.has('outer')) {
      if (r === bottomRow && checkEdge(style, 'bottom', r, c)) return false
    }
    if (sideSet.has('left') || sideSet.has('outer')) {
      if (c === leftCol && checkEdge(style, 'left', r, c)) return false
    }
    if (sideSet.has('right') || sideSet.has('outer')) {
      if (c === rightCol && checkEdge(style, 'right', r, c)) return false
    }
    if (sideSet.has('inner')) {
      if (topRow !== undefined && r > topRow && checkEdge(style, 'top', r, c)) return false
      if (bottomRow !== undefined && r < bottomRow && checkEdge(style, 'bottom', r, c)) return false
      if (leftCol !== undefined && c > leftCol && checkEdge(style, 'left', r, c)) return false
      if (rightCol !== undefined && c < rightCol && checkEdge(style, 'right', r, c)) return false
    }
  }
  return true
}

/**
 * Independently verify formatting edits and collateral data integrity between
 * two parsed XLSX snapshots (`beforeXlsx`, `afterXlsx`).
 */
export function verifySheetsFormatEdits(beforeXlsx, afterXlsx, edits, { baselineCheck = false } = {}) {
  const mismatches = []
  const expectedMergedInteriors = new Set()

  for (const edit of edits) {
    const parsed = parseSheetsTarget(edit.range)
    if (!parsed) {
      mismatches.push(`${edit.range}: invalid target`)
      continue
    }
    const refs = expandTargetRefs(afterXlsx, parsed)
    if (edit.merge !== undefined) {
      const mergeSet = new Set(afterXlsx?.merges ?? [])
      const expected = expectedMergeRanges(parsed, edit.merge)
      if (!expected) {
        mismatches.push(`${edit.range}: merge requires a bounded cell range`)
      } else if (edit.merge === 'unmerge') {
        const box = {
          start: { col: parsed.startCol, row: parsed.startRow },
          end: { col: parsed.endCol, row: parsed.endRow },
        }
        const overlapping = (afterXlsx?.merges ?? []).filter(ref => {
          const r = parseA1Range(ref)
          return r && rangesOverlap(r, box)
        })
        if (overlapping.length > 0) mismatches.push(`${edit.range}: still merged (${overlapping.join(', ')})`)
      } else {
        for (const mRef of expected) {
          if (!mergeSet.has(mRef)) mismatches.push(`${edit.range}: missing merge ${mRef}`)
          const mr = parseA1Range(mRef)
          if (mr) {
            for (let r = mr.start.row; r <= mr.end.row; r += 1) {
              for (let c = mr.start.col; c <= mr.end.col; c += 1) {
                const cellRef = `${indexToColLetters(c)}${r}`
                if (cellRef !== mr.start.cell) expectedMergedInteriors.add(cellRef)
              }
            }
          }
        }
      }
    }

    if (edit.borders !== undefined) {
      if (!verifyBorders(afterXlsx, parsed, edit.borders)) {
        mismatches.push(`${edit.range}: borders did not match requested ${edit.borders.style ?? 'border'}`)
      }
    }

    for (const ref of refs) {
      const style = afterXlsx?.cells?.get(ref)?.style
      if (edit.bold !== undefined && Boolean(style?.bold) !== edit.bold) {
        mismatches.push(`${ref}: bold=${Boolean(style?.bold)} expected ${edit.bold}`)
        break
      }
      if (edit.italic !== undefined && Boolean(style?.italic) !== edit.italic) {
        mismatches.push(`${ref}: italic=${Boolean(style?.italic)} expected ${edit.italic}`)
        break
      }
      if (edit.strikethrough !== undefined && Boolean(style?.strikethrough) !== edit.strikethrough) {
        mismatches.push(`${ref}: strikethrough=${Boolean(style?.strikethrough)} expected ${edit.strikethrough}`)
        break
      }
      if (edit.underline !== undefined && Boolean(style?.underline) !== edit.underline) {
        mismatches.push(`${ref}: underline=${Boolean(style?.underline)} expected ${edit.underline}`)
        break
      }
      if (edit.font !== undefined && String(style?.font ?? '').trim().toLowerCase() !== edit.font.trim().toLowerCase()) {
        mismatches.push(`${ref}: font=${JSON.stringify(style?.font ?? '')} expected ${JSON.stringify(edit.font)}`)
        break
      }
      if (edit.font_size !== undefined && Number(style?.fontSize) !== edit.font_size) {
        mismatches.push(`${ref}: font_size=${style?.fontSize ?? 'none'} expected ${edit.font_size}`)
        break
      }
      if (edit.color !== undefined && normalizeSheetsColor(style?.color) !== normalizeSheetsColor(edit.color)) {
        mismatches.push(`${ref}: color=${style?.color ?? 'none'} expected ${edit.color}`)
        break
      }
      if (edit.fill !== undefined) {
        const expectedFill = normalizeSheetsColor(edit.fill)
        const actualFill = style?.fill && style.fill !== 'none' ? normalizeSheetsColor(style.fill) : 'none'
        if (actualFill !== expectedFill) {
          mismatches.push(`${ref}: fill=${actualFill} expected ${expectedFill}`)
          break
        }
      }
      if (edit.align !== undefined && String(style?.align ?? '').toLowerCase() !== edit.align) {
        mismatches.push(`${ref}: align=${style?.align ?? 'none'} expected ${edit.align}`)
        break
      }
      if (edit.valign !== undefined) {
        const rawV = String(style?.valign ?? '').toLowerCase()
        const normV = rawV === 'center' ? 'middle' : rawV
        if (normV !== edit.valign) {
          mismatches.push(`${ref}: valign=${rawV || 'none'} expected ${edit.valign}`)
          break
        }
      }
      if (edit.wrap !== undefined) {
        if (edit.wrap === 'wrap') {
          if (style?.wrap !== true) {
            mismatches.push(`${ref}: wrap=${Boolean(style?.wrap)} expected wrap`)
            break
          }
        } else if (baselineCheck || style?.wrap === true) {
          // XLSX represents overflow and clip identically (wrapText omitted); never skip UI application on baseline check.
          if (baselineCheck || style?.wrap === true) {
            mismatches.push(`${ref}: wrap state requires application for ${edit.wrap}`)
            break
          }
        }
      }
      if (edit.number_format !== undefined && !numberFormatMatches(edit.number_format, style, { baselineCheck })) {
        mismatches.push(`${ref}: number_format=${JSON.stringify(style?.numFmt ?? '')} expected ${JSON.stringify(edit.number_format)}`)
        break
      }
    }
  }

  const collateralChanges = []
  if (beforeXlsx && afterXlsx && beforeXlsx !== afterXlsx) {
    const allRefs = new Set([...beforeXlsx.cells.keys(), ...afterXlsx.cells.keys()])
    for (const ref of allRefs) {
      if (expectedMergedInteriors.has(ref)) continue
      const b = beforeXlsx.cells.get(ref)
      const a = afterXlsx.cells.get(ref)
      const bVal = b?.value ?? ''
      const aVal = a?.value ?? ''
      const bFormula = b?.formula ?? ''
      const aFormula = a?.formula ?? ''
      if (bVal !== aVal || bFormula !== aFormula) {
        collateralChanges.push(`${ref} (${JSON.stringify(bFormula || bVal)} -> ${JSON.stringify(aFormula || aVal)})`)
      }
    }
  }

  return {
    ok: mismatches.length === 0 && collateralChanges.length === 0,
    mismatches,
    collateralChanges,
  }
}

async function openToolbarDropdown(context, stage, control, expectedNames) {
  if (!control?.present || !control.enabled || !control.point) {
    throw context.makeError(stage, 'SHEETS_CONTROL_UNAVAILABLE', `Toolbar control for ${expectedNames.join('/')} is unavailable`, context.mutationPossible)
  }
  await dispatchInput(context, `${stage}-open`, false, id => context.driver.trustedClick(id, control.point.x, control.point.y))
  const menu = await waitSheets(context, `${stage}-menu`, 'dropdownMenu', { names: expectedNames }, state => state.open === true)
  if (!menu.matchedName || menu.disabled || !menu.point) {
    await dispatchInput(context, `${stage}-esc`, false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Escape, 0)).catch(() => {})
    throw context.makeError(`${stage}-menu`, menu.disabled ? 'SHEETS_CONTROL_DISABLED' : 'SHEETS_CONTROL_UNAVAILABLE', `Menu option ${expectedNames[0]} is unavailable`, context.mutationPossible)
  }
  await dispatchInput(context, `${stage}-pick`, true, id => context.driver.trustedClick(id, menu.point.x, menu.point.y))
}

async function applyToggleAttribute(context, toolbar, attr, desired, menuLabel) {
  const ctrl = toolbar.controls[attr]
  if (ctrl?.present && ctrl.enabled && ctrl.hitVisible && ctrl.point) {
    if (ctrl.pressed === desired) return
    await dispatchInput(context, `fmt-${attr}`, true, id => context.driver.trustedClick(id, ctrl.point.x, ctrl.point.y))
    return
  }
  if (toolbar.controls.more?.present && toolbar.controls.more.enabled && toolbar.controls.more.point) {
    await dispatchInput(context, `fmt-${attr}-more`, false, id => context.driver.trustedClick(id, toolbar.controls.more.point.x, toolbar.controls.more.point.y))
    const refreshed = await probeSheets(context, `fmt-${attr}-reprobe`, 'formatToolbar')
    const revealed = refreshed.controls?.[attr]
    if (revealed?.present && revealed.enabled && revealed.point) {
      if (revealed.pressed === desired) {
        await dispatchInput(context, `fmt-${attr}-esc`, false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Escape, 0)).catch(() => {})
        return
      }
      await dispatchInput(context, `fmt-${attr}`, true, id => context.driver.trustedClick(id, revealed.point.x, revealed.point.y))
      return
    }
  }
  await runSheetsMenuCommand(context, `fmt-${attr}-menu`, menuLabel, [menuLabel], { contains: true })
}

async function applyColorAttribute(context, toolbar, attr, rawHex) {
  const wanted = normalizeSheetsColor(rawHex)
  const ctrl = toolbar.controls[attr]
  if (!ctrl?.present || !ctrl.enabled || !ctrl.point) {
    throw context.makeError(`fmt-${attr}`, 'SHEETS_CONTROL_UNAVAILABLE', `${attr === 'color' ? 'Text color' : 'Fill color'} button is unavailable`, context.mutationPossible)
  }
  await dispatchInput(context, `fmt-${attr}-open`, false, id => context.driver.trustedClick(id, ctrl.point.x, ctrl.point.y))
  const menu = await waitSheets(context, `fmt-${attr}-palette`, 'colorMenu', { attribute: attr, value: wanted }, state => state.open === true)
  if (wanted === 'none') {
    if (!menu.resetPoint) {
      await dispatchInput(context, `fmt-${attr}-esc`, false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Escape, 0)).catch(() => {})
      throw context.makeError(`fmt-${attr}-reset`, 'SHEETS_CONTROL_UNAVAILABLE', 'Reset option not available in Fill color menu', context.mutationPossible)
    }
    await dispatchInput(context, `fmt-${attr}-reset`, true, id => context.driver.trustedClick(id, menu.resetPoint.x, menu.resetPoint.y))
    return
  }
  if (menu.presetPoint) {
    await dispatchInput(context, `fmt-${attr}-preset`, true, id => context.driver.trustedClick(id, menu.presetPoint.x, menu.presetPoint.y))
    return
  }
  if (!menu.customPoint) {
    await dispatchInput(context, `fmt-${attr}-esc`, false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Escape, 0)).catch(() => {})
    throw context.makeError(`fmt-${attr}-custom`, 'SHEETS_CONTROL_UNAVAILABLE', `Color ${wanted} not in palette and custom color button unavailable`, context.mutationPossible)
  }
  await dispatchInput(context, `fmt-${attr}-custom-open`, false, id => context.driver.trustedClick(id, menu.customPoint.x, menu.customPoint.y))
  const dialog = await waitSheets(context, `fmt-${attr}-dialog`, 'colorDialog', {}, state => state.open === true)
  if (!dialog.enabled || !dialog.point || !dialog.okPoint) {
    throw context.makeError(`fmt-${attr}-dialog`, 'SHEETS_CONTROL_UNAVAILABLE', 'Custom color dialog inputs unavailable', context.mutationPossible)
  }
  await dispatchInput(context, `fmt-${attr}-focus`, false, id => context.driver.trustedClick(id, dialog.point.x, dialog.point.y))
  await waitSheets(context, `fmt-${attr}-focus`, 'colorDialog', {}, state => state.focused === true)
  const mod = context.isMac ? SHEETS_MODIFIER_META : SHEETS_MODIFIER_CTRL
  await dispatchInput(context, `fmt-${attr}-select`, false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.A, mod, ['selectAll']))
  await dispatchInput(context, `fmt-${attr}-type`, false, id => context.driver.insertTrustedText(id, wanted))
  await waitSheets(context, `fmt-${attr}-readback`, 'colorDialog', {}, state => {
    const val = normalizeSheetsColor(state.parsed ?? state.value)
    return val === wanted || state.value.trim().toLowerCase() === wanted.slice(1)
  })
  await dispatchInput(context, `fmt-${attr}-apply`, true, id => context.driver.trustedClick(id, dialog.okPoint.x, dialog.okPoint.y))
  await waitSheets(context, `fmt-${attr}-close`, 'colorDialog', {}, state => !state.open)
}

async function applyFontAttribute(context, toolbar, fontName) {
  const ctrl = toolbar.controls.font
  if (!ctrl?.present || !ctrl.enabled || !ctrl.point) {
    throw context.makeError('fmt-font', 'SHEETS_CONTROL_UNAVAILABLE', 'Font dropdown is unavailable', context.mutationPossible)
  }
  await dispatchInput(context, 'fmt-font-open', false, id => context.driver.trustedClick(id, ctrl.point.x, ctrl.point.y))
  const menu = await waitSheets(context, 'fmt-font-menu', 'fontMenu', { value: fontName }, state => state.open === true)
  if (menu.found) {
    if (menu.disabled || !menu.point) {
      await dispatchInput(context, 'fmt-font-esc', false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Escape, 0)).catch(() => {})
      throw context.makeError('fmt-font', 'SHEETS_FONT_MISSING', `Font "${fontName}" is disabled in Sheets font menu`, context.mutationPossible)
    }
    await dispatchInput(context, 'fmt-font-pick', true, id => context.driver.trustedClick(id, menu.point.x, menu.point.y))
    return
  }
  if (!menu.moreFonts) {
    await dispatchInput(context, 'fmt-font-esc', false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Escape, 0)).catch(() => {})
    throw context.makeError('fmt-font', 'SHEETS_FONT_MISSING', `Font "${fontName}" is not installed in this spreadsheet and More fonts is unavailable`, context.mutationPossible)
  }
  await dispatchInput(context, 'fmt-more-fonts', false, id => context.driver.trustedClick(id, menu.moreFonts.x, menu.moreFonts.y))
  const dlg = await waitSheets(context, 'fmt-font-dlg', 'fontDialog', { value: fontName }, state => state.open === true)
  if (dlg.searchPoint) {
    await dispatchInput(context, 'fmt-font-search-focus', false, id => context.driver.trustedClick(id, dlg.searchPoint.x, dlg.searchPoint.y))
    const mod = context.isMac ? SHEETS_MODIFIER_META : SHEETS_MODIFIER_CTRL
    await dispatchInput(context, 'fmt-font-search-sel', false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.A, mod, ['selectAll']))
    await dispatchInput(context, 'fmt-font-search-type', false, id => context.driver.insertTrustedText(id, fontName))
  }
  const end = Math.min(context.deadline, context.driver.now() + 2_500)
  let resolved = dlg
  while (context.driver.now() < end) {
    resolved = await probeSheets(context, 'fmt-font-dlg-poll', 'fontDialog', { value: fontName })
    if (resolved.noFonts || (resolved.found && resolved.point)) break
    await context.driver.sleep(60)
  }
  if (resolved.noFonts || !resolved.found || !resolved.point || !resolved.donePoint) {
    await dispatchInput(context, 'fmt-font-dlg-esc', false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Escape, 0)).catch(() => {})
    throw context.makeError('fmt-font', 'SHEETS_FONT_MISSING', `Font "${fontName}" was not found in More fonts`, context.mutationPossible)
  }
  if (!resolved.checked) {
    await dispatchInput(context, 'fmt-font-dlg-pick', true, id => context.driver.trustedClick(id, resolved.point.x, resolved.point.y))
  }
  await dispatchInput(context, 'fmt-font-dlg-done', true, id => context.driver.trustedClick(id, resolved.donePoint.x, resolved.donePoint.y))
  await waitSheets(context, 'fmt-font-dlg-close', 'fontDialog', { value: fontName }, state => !state.open)
}

async function applyFontSizeAttribute(context, toolbar, fontSize) {
  const ctrl = toolbar.controls.fontSize
  const pt = ctrl?.inputPoint ?? ctrl?.point
  if (!ctrl?.present || !ctrl.enabled || !pt) {
    throw context.makeError('fmt-font-size', 'SHEETS_CONTROL_UNAVAILABLE', 'Font size control is unavailable', context.mutationPossible)
  }
  await dispatchInput(context, 'fmt-size-focus', false, id => context.driver.trustedClick(id, pt.x, pt.y))
  await waitSheets(context, 'fmt-size-focus', 'formatToolbar', {}, state => state.controls?.fontSize?.focused === true)
  const mod = context.isMac ? SHEETS_MODIFIER_META : SHEETS_MODIFIER_CTRL
  await dispatchInput(context, 'fmt-size-sel', false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.A, mod, ['selectAll']))
  await dispatchInput(context, 'fmt-size-type', true, id => context.driver.insertTrustedText(id, String(fontSize)))
  await dispatchInput(context, 'fmt-size-commit', true, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Enter, 0))
  await context.driver.sleep(60)
}

async function applyBordersAttribute(context, toolbar, borders) {
  const ctrl = toolbar.controls.borders
  if (!ctrl?.present || !ctrl.enabled || !ctrl.point) {
    throw context.makeError('fmt-borders', 'SHEETS_CONTROL_UNAVAILABLE', 'Borders toolbar button is unavailable', context.mutationPossible)
  }
  await dispatchInput(context, 'fmt-borders-open', false, id => context.driver.trustedClick(id, ctrl.point.x, ctrl.point.y))
  await waitSheets(context, 'fmt-borders-open', 'dropdownMenu', { names: ['All borders', 'Outer borders', 'Clear borders'] }, state => state.open === true)

  if (borders.style && borders.style !== 'none') {
    const styleNames = {
      solid: ['Border style', 'Solid border', 'Thin border'],
      solid_medium: ['Medium border'],
      solid_thick: ['Thick border'],
      dashed: ['Dashed border'],
      dotted: ['Dotted border'],
      double: ['Double border'],
    }[borders.style]
    const styleBtn = await probeSheets(context, 'fmt-borders-style-btn', 'dropdownMenu', { names: ['Border style'] })
    if (styleBtn.point) {
      await dispatchInput(context, 'fmt-borders-style-menu', false, id => context.driver.trustedClick(id, styleBtn.point.x, styleBtn.point.y))
      const opt = await waitSheets(context, 'fmt-borders-style-opt', 'dropdownMenu', { names: styleNames }, state => Boolean(state.matchedName))
      if (opt.point) await dispatchInput(context, 'fmt-borders-style-pick', false, id => context.driver.trustedClick(id, opt.point.x, opt.point.y))
    } else if (styleNames) {
      const direct = await probeSheets(context, 'fmt-borders-style-direct', 'dropdownMenu', { names: styleNames })
      if (direct.point) await dispatchInput(context, 'fmt-borders-style-pick', false, id => context.driver.trustedClick(id, direct.point.x, direct.point.y))
    }
  }
  if (borders.color && borders.style !== 'none') {
    const colorBtn = await probeSheets(context, 'fmt-borders-color-btn', 'dropdownMenu', { names: ['Border color'] })
    if (colorBtn.point) {
      await dispatchInput(context, 'fmt-borders-color-menu', false, id => context.driver.trustedClick(id, colorBtn.point.x, colorBtn.point.y))
      const wanted = normalizeSheetsColor(borders.color)
      const cMenu = await waitSheets(context, 'fmt-borders-color-pal', 'colorMenu', { attribute: 'fill', value: wanted }, state => state.open === true)
      if (cMenu.presetPoint) {
        await dispatchInput(context, 'fmt-borders-color-pick', false, id => context.driver.trustedClick(id, cMenu.presetPoint.x, cMenu.presetPoint.y))
      }
    }
  }

  const sides = borders.style === 'none'
    ? ['clear']
    : (Array.isArray(borders.sides) && borders.sides.length > 0 ? borders.sides : ['all'])
  const labelMap = {
    clear: ['Clear borders'],
    all: ['All borders'],
    outer: ['Outer borders'],
    inner: ['Inner borders'],
    top: ['Top border'],
    bottom: ['Bottom border'],
    left: ['Left border'],
    right: ['Right border'],
  }
  for (const side of sides) {
    const names = labelMap[side]
    if (!names) continue
    const pick = await probeSheets(context, `fmt-borders-${side}`, 'dropdownMenu', { names })
    if (!pick.point) {
      throw context.makeError(`fmt-borders-${side}`, 'SHEETS_CONTROL_UNAVAILABLE', `Border option ${names[0]} is unavailable`, context.mutationPossible)
    }
    await dispatchInput(context, `fmt-borders-${side}`, true, id => context.driver.trustedClick(id, pick.point.x, pick.point.y))
  }
  await dispatchInput(context, 'fmt-borders-close', false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Escape, 0)).catch(() => {})
}

async function applyNumberFormatAttribute(context, toolbar, numberFormat) {
  if (NUMBER_FORMAT_PRESETS.has(numberFormat)) {
    const labels = NUMBER_FORMAT_LABELS[numberFormat]
    if (toolbar.controls.moreFormats?.present && toolbar.controls.moreFormats.enabled && toolbar.controls.moreFormats.point) {
      await openToolbarDropdown(context, 'fmt-numfmt', toolbar.controls.moreFormats, labels)
    } else {
      await runSheetsMenuCommand(context, 'fmt-numfmt-menu', labels[0], labels, { contains: true })
    }
    return
  }
  if (toolbar.controls.moreFormats?.present && toolbar.controls.moreFormats.enabled && toolbar.controls.moreFormats.point) {
    await openToolbarDropdown(context, 'fmt-custom-numfmt', toolbar.controls.moreFormats, ['Custom number format', 'Custom number formats'])
  } else {
    await runSheetsMenuCommand(context, 'fmt-custom-numfmt-menu', 'Custom number format', ['Custom number format', 'Custom number formats'], { contains: true })
  }
  const dlg = await waitSheets(context, 'fmt-custom-numfmt-dlg', 'numberFormatDialog', {}, state => state.open === true)
  if (!dlg.inputPoint || !dlg.applyPoint) {
    throw context.makeError('fmt-custom-numfmt-dlg', 'SHEETS_CONTROL_UNAVAILABLE', 'Custom number format dialog controls are unavailable', context.mutationPossible)
  }
  await dispatchInput(context, 'fmt-custom-numfmt-focus', false, id => context.driver.trustedClick(id, dlg.inputPoint.x, dlg.inputPoint.y))
  const mod = context.isMac ? SHEETS_MODIFIER_META : SHEETS_MODIFIER_CTRL
  await dispatchInput(context, 'fmt-custom-numfmt-sel', false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.A, mod, ['selectAll']))
  await dispatchInput(context, 'fmt-custom-numfmt-type', true, id => context.driver.insertTrustedText(id, numberFormat))
  await dispatchInput(context, 'fmt-custom-numfmt-apply', true, id => context.driver.trustedClick(id, dlg.applyPoint.x, dlg.applyPoint.y))
  await waitSheets(context, 'fmt-custom-numfmt-close', 'numberFormatDialog', {}, state => !state.open)
}

async function applyMergeAttribute(context, toolbar, mergeMode) {
  const labels = {
    merge_all: ['Merge all'],
    merge_horizontal: ['Merge horizontally'],
    merge_vertical: ['Merge vertically'],
    unmerge: ['Unmerge'],
  }[mergeMode]
  const mergeBtn = toolbar.controls.merge
  if (mergeBtn?.present && mergeBtn.enabled && mergeBtn.point) {
    await dispatchInput(context, 'fmt-merge-open', false, id => context.driver.trustedClick(id, mergeBtn.point.x, mergeBtn.point.y))
    const menu = await probeSheets(context, 'fmt-merge-drop', 'dropdownMenu', { names: labels })
    if (menu.open && menu.point && !menu.disabled) {
      await dispatchInput(context, 'fmt-merge-pick', true, id => context.driver.trustedClick(id, menu.point.x, menu.point.y))
      return
    }
    if (menu.open) {
      await dispatchInput(context, 'fmt-merge-esc', false, id => context.driver.dispatchTrustedKey(id, SHEETS_KEYS.Escape, 0)).catch(() => {})
    } else if (mergeMode === 'merge_all' || mergeMode === 'unmerge') {
      // Single-click toggle button without submenu: clicking already toggled merge.
      context.mutationPossible = true
      return
    }
  }
  await runSheetsMenuCommand(context, 'fmt-merge-menu', labels[0], labels, { contains: true })
}

async function applySingleFormatEdit(context, edit) {
  await navigateToTarget(context, edit.range, 'fmt-nav')
  const toolbarNow = stage => probeSheets(context, stage, 'formatToolbar')

  if (edit.bold !== undefined) await applyToggleAttribute(context, await toolbarNow('fmt-tb-bold'), 'bold', edit.bold, 'Bold')
  if (edit.italic !== undefined) await applyToggleAttribute(context, await toolbarNow('fmt-tb-italic'), 'italic', edit.italic, 'Italic')
  if (edit.strikethrough !== undefined) await applyToggleAttribute(context, await toolbarNow('fmt-tb-strike'), 'strikethrough', edit.strikethrough, 'Strikethrough')
  if (edit.underline !== undefined) await applyToggleAttribute(context, await toolbarNow('fmt-tb-underline'), 'underline', edit.underline, 'Underline')
  if (edit.font !== undefined) await applyFontAttribute(context, await toolbarNow('fmt-tb-font'), edit.font)
  if (edit.font_size !== undefined) await applyFontSizeAttribute(context, await toolbarNow('fmt-tb-size'), edit.font_size)
  if (edit.color !== undefined) await applyColorAttribute(context, await toolbarNow('fmt-tb-color'), 'color', edit.color)
  if (edit.fill !== undefined) await applyColorAttribute(context, await toolbarNow('fmt-tb-fill'), 'fill', edit.fill)
  if (edit.align !== undefined) {
    const map = { left: ['Left'], center: ['Center'], right: ['Right'] }
    const tb = await toolbarNow('fmt-tb-align')
    if (tb.controls.align?.present && tb.controls.align.enabled) {
      await openToolbarDropdown(context, 'fmt-align', tb.controls.align, map[edit.align])
    } else {
      await runSheetsMenuCommand(context, 'fmt-align-menu', `Align ${map[edit.align][0]}`, map[edit.align], { contains: true })
    }
  }
  if (edit.valign !== undefined) {
    const map = { top: ['Top'], middle: ['Middle'], bottom: ['Bottom'] }
    const tb = await toolbarNow('fmt-tb-valign')
    if (tb.controls.valign?.present && tb.controls.valign.enabled) {
      await openToolbarDropdown(context, 'fmt-valign', tb.controls.valign, map[edit.valign])
    } else {
      await runSheetsMenuCommand(context, 'fmt-valign-menu', `Vertical align ${map[edit.valign][0]}`, map[edit.valign], { contains: true })
    }
  }
  if (edit.wrap !== undefined) {
    const map = { overflow: ['Overflow'], wrap: ['Wrap'], clip: ['Clip'] }
    const tb = await toolbarNow('fmt-tb-wrap')
    if (tb.controls.wrap?.present && tb.controls.wrap.enabled) {
      await openToolbarDropdown(context, 'fmt-wrap', tb.controls.wrap, map[edit.wrap])
    } else {
      await runSheetsMenuCommand(context, 'fmt-wrap-menu', `Wrapping ${map[edit.wrap][0]}`, map[edit.wrap], { contains: true })
    }
  }
  if (edit.number_format !== undefined) {
    await applyNumberFormatAttribute(context, await toolbarNow('fmt-tb-numfmt'), edit.number_format)
  }
  if (edit.borders !== undefined) {
    await applyBordersAttribute(context, await toolbarNow('fmt-tb-borders'), edit.borders)
  }
  if (edit.merge !== undefined) {
    await applyMergeAttribute(context, await toolbarNow('fmt-tb-merge'), edit.merge)
  }
}

/**
 * Guarded semantic formatting for Google Sheets (`format`).
 * Formats 1–50 cell/range/row/column edits via Name Box selection + toolbar /
 * color picker / Alt+/ menu search, and verifies every style and merge change
 * plus data integrity via XLSX `xl/styles.xml` and `<mergeCells>`.
 */
export async function sheetsFormat(settings, args, driver) {
  const makeError = driver?.makeError ?? makeSheetsError
  if (args?.action !== 'format') {
    throw makeError('validate', 'SHEETS_BAD_ACTION', 'sheets action must be format', false)
  }
  const edits = args?.edits
  if (!Array.isArray(edits) || edits.length === 0 || edits.length > 50) {
    throw makeError('validate', 'SHEETS_BAD_ARGUMENTS', 'edits must be a non-empty array of 1..50 format operations', false)
  }
  const requestedSheet = args.sheet === undefined ? undefined : String(args.sheet).trim()
  if (args.sheet !== undefined && (typeof args.sheet !== 'string' || requestedSheet.length === 0 || requestedSheet.length > 100)) {
    throw makeError('validate', 'SHEETS_BAD_SHEET', 'sheet must be a non-empty string of at most 100 characters', false)
  }

  return runSheetsTabAction(settings, 'format', driver, async context => {
    const startedAt = driver.now()
    const state = await probeSheets(context, 'preflight', 'state')
    if (state.readOnly) {
      throw makeError('preflight', 'SHEETS_READ_ONLY', 'This Google Sheet is view-only or comment-only; formatting is disabled', false)
    }
    if (state.dialog?.open) {
      throw makeError('preflight', 'SHEETS_DIALOG_OPEN', `A modal dialog is open (${state.dialog.message || state.dialog.title || 'untitled'}); dismiss it before formatting`, false)
    }
    if (!state.nameBox?.present || !state.formulaBar?.present) {
      throw makeError('preflight', 'SHEETS_FORMULA_BAR_HIDDEN', 'The Name Box or Formula Bar is hidden (enable View > Show > Formula bar)', false)
    }
    if (state.inlineEditorActive || state.formulaBar?.focused) {
      throw makeError('preflight', 'SHEETS_EDITOR_ACTIVE', 'A cell editor is currently active; press Enter or Escape before calling browser_sheets_format', false)
    }

    let activeSheet = state.activeSheet || (state.sheetTabs?.length === 1 ? state.sheetTabs[0].name : undefined)
    if (requestedSheet !== undefined && requestedSheet !== activeSheet) {
      activeSheet = await switchSheetTab(context, state, requestedSheet)
    }

    const baseStart = driver.now()
    const baselineRes = await fetchSheetsExport(context, 'baseline-xlsx', 'xlsx', { cacheSource: 'read' })
    const probeName = activeSheet ?? (await probeSheets(context, 'baseline-sheet-name', 'sheetTabs')).activeSheet
    const beforeXlsx = await parseXlsxSheet(baselineRes.bytes, probeName)
    if (!activeSheet && beforeXlsx.sheetNames.length === 1) activeSheet = beforeXlsx.sheetNames[0]
    recordStage(context, 'baselineExportMs', driver.now() - baseStart)

    const rangeSummary = edits.length === 1 ? edits[0].range : `${edits[0].range}..${edits.at(-1).range} (${edits.length} edits)`
    const baselineCheck = verifySheetsFormatEdits(beforeXlsx, beforeXlsx, edits, { baselineCheck: true })
    if (baselineCheck.ok) {
      recordStage(context, 'totalMs', driver.now() - startedAt)
      return sheetsFinish(context, {
        action: 'format',
        status: 'already_applied',
        verifiedBy: 'export',
        observed: 'unchanged',
        payload: {
          status: 'already_applied',
          verifiedBy: 'export',
          sheet: activeSheet,
          gid: context.gid,
          range: rangeSummary,
          formattedCount: 0,
          totalEdits: edits.length,
        },
      })
    }

    driver.invalidateExportCache?.(context.initialUrl)

    let appliedCount = 0
    const editStart = driver.now()
    for (let i = 0; i < edits.length; i += 1) {
      const edit = edits[i]
      try {
        checkDeadline(context, 'fmt-step')
        await checkCurrentTab(context, 'fmt-step')
        await applySingleFormatEdit(context, edit)
        const postDialog = await probeSheets(context, 'fmt-post-dialog', 'dialog')
        if (postDialog.open) {
          const classified = classifyDialogError(postDialog)
          await dismissOpenModal(context, 'fmt-post-dialog-dismiss', postDialog)
          const status = appliedCount > 0 ? 'partial' : 'failed'
          return sheetsFinish(context, {
            action: 'format',
            status,
            observed: appliedCount > 0 ? 'partial' : 'unchanged',
            payload: {
              status,
              verifiedBy: 'dialog',
              sheet: activeSheet,
              gid: context.gid,
              range: rangeSummary,
              formattedCount: appliedCount,
              totalEdits: edits.length,
              failedIndex: i,
              failedRange: edit.range,
              failure: {
                code: classified.code,
                stage: 'fmt-post-dialog',
                message: classified.message,
              },
            },
          })
        }
        appliedCount += 1
      } catch (error) {
        if (error?.code === 'SHEETS_STALE_TAB' || error?.code === 'COMMAND_ABORTED' || error?.code === 'SHEETS_DEADLINE') {
          throw error
        }
        if (appliedCount > 0 || error?.mutationPossible === true) {
          const status = appliedCount > 0 ? 'partial' : 'failed'
          return sheetsFinish(context, {
            action: 'format',
            status,
            observed: appliedCount > 0 ? 'partial' : 'unknown',
            payload: {
              status,
              verifiedBy: 'ui',
              sheet: activeSheet,
              gid: context.gid,
              range: rangeSummary,
              formattedCount: appliedCount,
              totalEdits: edits.length,
              failedIndex: i,
              failedRange: edit.range,
              failure: {
                code: error?.code ?? 'SHEETS_FORMAT_FAILED',
                stage: error?.stage ?? 'fmt-step',
                message: error instanceof Error ? error.message : String(error),
              },
            },
          })
        }
        throw error
      }
    }
    recordStage(context, 'editMs', driver.now() - editStart)

    let verifyResult
    try {
      verifyResult = await settleAndVerifyExport(context, async () => {
        const xlsxRes = await fetchSheetsExport(context, 'verify-xlsx', 'xlsx')
        const currentName = activeSheet ?? (await probeSheets(context, 'verify-sheet-name', 'sheetTabs')).activeSheet
        const afterXlsx = await parseXlsxSheet(xlsxRes.bytes, currentName)
        const check = verifySheetsFormatEdits(beforeXlsx, afterXlsx, edits)
        if (check.collateralChanges.length > 0) {
          throw makeError(
            'verify-collateral',
            'SHEETS_COLLATERAL_CHANGE',
            `Unexpected cell data change during formatting: ${check.collateralChanges.slice(0, 5).join(', ')}`,
            true,
          )
        }
        if (!check.ok) {
          return { ok: false, mismatches: check.mismatches }
        }
        return { ok: true, value: { afterXlsx } }
      })
    } catch (error) {
      if (error?.code === 'SHEETS_COLLATERAL_CHANGE') {
        return sheetsFinish(context, {
          action: 'format',
          status: 'failed',
          observed: 'changed',
          payload: {
            status: 'failed',
            verifiedBy: 'export',
            sheet: activeSheet,
            gid: context.gid,
            range: rangeSummary,
            formattedCount: appliedCount,
            totalEdits: edits.length,
            failure: {
              code: 'SHEETS_COLLATERAL_CHANGE',
              stage: 'verify-collateral',
              message: error.message,
            },
          },
        })
      }
      throw error
    }

    recordStage(context, 'totalMs', driver.now() - startedAt)
    if (!verifyResult.ok) {
      const mismatches = verifyResult.last?.mismatches ?? []
      return sheetsFinish(context, {
        action: 'format',
        status: 'failed',
        observed: 'unknown',
        payload: {
          status: 'failed',
          verifiedBy: 'export',
          sheet: activeSheet,
          gid: context.gid,
          range: rangeSummary,
          formattedCount: appliedCount,
          totalEdits: edits.length,
          mismatches: mismatches.slice(0, 8),
          failure: {
            code: 'SHEETS_VERIFY_FAILED',
            stage: 'verify-export',
            message: `Exported formatting did not match requested attributes: ${mismatches.slice(0, 4).join('; ')}`,
          },
        },
      })
    }

    return sheetsFinish(context, {
      action: 'format',
      status: 'completed',
      verifiedBy: 'export',
      observed: 'changed',
      payload: {
        status: 'completed',
        verifiedBy: 'export',
        sheet: activeSheet,
        gid: context.gid,
        range: rangeSummary,
        formattedCount: appliedCount,
        totalEdits: edits.length,
      },
    })
  }, { deadlineMs: SHEETS_FORMAT_DEADLINE_MS })
}
