import test from 'node:test'
import assert from 'node:assert/strict'
import {
  docsFontName,
  docsFormat,
  docsFormatMany,
  docsPageProbe,
  docsRename,
  docsReplaceMany,
  docsReplaceText,
  docsSameDocumentUrl,
  docsSelectionMatches,
  docsSelectText,
  docsSetFont,
  docsToolbarFont,
  parseDocsMatchCounter,
} from '../../sidepanel/browser.js'

const DOCS_URL = 'https://docs.google.com/document/d/abc/edit'

function fakeDocs(options = {}) {
  const state = {
    toolbar: options.toolbar ?? 'Arial',
    installed: new Set(options.installed ?? ['Arial', 'Syne']),
    allFonts: new Set(options.allFonts ?? options.installed ?? ['Arial', 'Syne']),
    matches: options.matches ?? 1,
    documentFocused: options.documentFocused ?? true,
    findOpen: false,
    findValue: '',
    dialogOpen: false,
    searchValue: '',
    checked: false,
    added: false,
    removed: false,
  }
  const events = []
  let snapshots = 0
  let currentChecks = 0
  let menuProbes = 0
  let doneProbes = 0
  let now = 1_000
  const tab = { id: 7, url: DOCS_URL }
  const actions = ['fontControl', 'applyFont', 'moreFonts', 'addFont', 'done', 'cancel']
  const point = action => ({ x: actions.indexOf(action) + 1, y: 20 })
  const find = () => ({
    ok: true,
    open: state.findOpen,
    enabled: true,
    focused: state.findOpen,
    value: state.findValue,
    match: {
      current: state.removed || state.matches === 0 ? 0 : 1,
      total: state.removed ? 0 : state.matches,
      text: state.removed ? '0 of 0' : `${state.matches === 0 ? 0 : 1} of ${state.matches}`,
    },
  })
  const io = {
    now: () => now,
    sleep: async ms => { now += ms },
    getWindowId: async () => 1,
    getActiveTab: async () => ({ ...tab }),
    getTab: async () => {
      currentChecks += 1
      if (options.hashAfter === currentChecks) return { ...tab, url: `${DOCS_URL}#heading=h.test` }
      return options.staleAfter === currentChecks ? { ...tab, url: 'https://example.com/stale' } : { ...tab }
    },
    withDebugger: async (_tabId, fn) => fn(),
    dispatchTrustedKey: async (_tabId, spec, mask) => {
      events.push(`key:${spec.key}:${mask}`)
      if (spec.key.toLowerCase() === 'f' && mask === 2) {
        state.findOpen = true
        state.findValue = ''
      } else if (spec.key === 'Escape') {
        state.findOpen = false
        if (options.escapeClosesDialog !== false) state.dialogOpen = false
      } else if (spec.key === 'Delete') {
        state.removed = true
      }
    },
    trustedClick: async (_tabId, x) => {
      const action = actions[x - 1]
      events.push(`click:${action}`)
      if (action === 'fontControl') state.menuOpen = true
      if (action === 'applyFont' && !options.toolbarMismatch) state.toolbar = options.requestedFont
      if (action === 'moreFonts') state.dialogOpen = true
      if (action === 'addFont' && options.addFontFails !== true) {
        state.checked = options.checkedStateMissing !== true
        state.added = true
      }
      if (action === 'done') {
        state.installed.add(options.requestedFont)
        state.dialogOpen = false
      }
      if (action === 'cancel' && options.cancelIgnored !== true) state.dialogOpen = false
    },
    runInTab: async (_tabId, _func, [command, args]) => {
      events.push(`probe:${command}`)
      switch (command) {
        case 'find': return find()
        case 'setFind':
          state.findValue = args.value
          events.push(`setFind:${args.value}`)
          return { ok: true, readback: state.findValue === args.value, value: state.findValue }
        case 'documentContent': return { ok: true, present: true, focused: true }
        case 'toolbar': return { ok: true, font: state.toolbar, controlName: `Font list. ${state.toolbar} selected.` }
        case 'fontControl': return { ok: true, point: point('fontControl') }
        case 'fontMenu': {
          if (options.menuDelay && menuProbes++ < options.menuDelay) return { ok: true, found: false, moreFonts: undefined }
          if (options.duplicateFont && state.installed.has(args.font)) {
            return { ok: false, code: 'DUPLICATE_FONT', message: 'duplicate exact font rows' }
          }
          const found = state.installed.has(args.font)
          return {
            ok: true,
            found,
            checked: found && state.toolbar === args.font,
            point: found ? point('applyFont') : undefined,
            moreFonts: point('moreFonts'),
          }
        }
        case 'setSearch':
          state.searchValue = args.value
          state.staleUntil = now + (options.staleListMs ?? 0)
          events.push(`setSearch:${args.value}`)
          return { ok: true, readback: state.searchValue === args.value, value: state.searchValue }
        case 'fontDialog': {
          if (!state.dialogOpen) return { ok: true, open: false }
          // Like the live dialog, the unfiltered list can linger after the search
          // changes: it holds the font too, but off screen, and nothing marks it stale.
          if (options.staleListMs !== undefined && now < state.staleUntil) {
            return {
              ok: true, open: true, searchEnabled: true, searchValue: state.searchValue, noFonts: false,
              applied: false, signature: 'unfiltered-list', found: true, reachable: false, checked: false, added: false,
              point: { x: 466, y: 854 }, done: point('done'), cancel: point('cancel'),
            }
          }
          const found = state.allFonts.has(args.font)
          return {
            ok: true,
            open: true,
            searchEnabled: true,
            searchValue: state.searchValue,
            noFonts: state.searchValue === args.font && !found,
            applied: options.searchNeverApplies !== true && state.searchValue === args.font,
            signature: `${state.searchValue}:${found}:${state.checked}:${state.added}`,
            found,
            reachable: found,
            checked: found && state.checked,
            added: found && state.added,
            point: found ? point('addFont') : undefined,
            done: doneProbes++ < (options.doneDelay ?? 0) ? undefined : point('done'),
            cancel: point('cancel'),
          }
        }
        default: throw new Error(`unexpected probe ${command}`)
      }
    },
    snapshot: async () => {
      snapshots += 1
      return { op: 'snapshot', view: 'full', fakeSnapshot: snapshots }
    },
  }
  return { io, state, events, snapshots: () => snapshots }
}

async function runDocs(fake, overrides = {}) {
  return docsSetFont({}, {
    action: 'set_font',
    text: 'needle',
    font: 'Syne',
    ...overrides,
  }, fake.io)
}

test('Docs match counters normalize only one unambiguous counter', () => {
  assert.deepEqual(parseDocsMatchCounter('Find in document\n  1   of  1'), { current: 1, total: 1, text: '1 of 1' })
  assert.deepEqual(parseDocsMatchCounter('0 of 0'), { current: 0, total: 0, text: '0 of 0' })
  assert.equal(parseDocsMatchCounter('2 of 8').total, 8)
  assert.equal(parseDocsMatchCounter('no counter'), undefined)
  assert.equal(parseDocsMatchCounter('1 of 1 and 2 of 2'), undefined)
})

test('Docs accessible font names strip only a trailing submenu marker', () => {
  assert.equal(docsFontName('  Syne   ▸ '), 'Syne')
  assert.equal(docsFontName('Playfair Display ►'), 'Playfair Display')
  assert.equal(docsFontName('Syne Mono'), 'Syne Mono')
  assert.notEqual(docsFontName('Syne'), docsFontName('Syne Mono'))
  assert.equal(docsToolbarFont('Font list. Syne selected.'), 'Syne')
  assert.equal(docsToolbarFont('Font list. Syne Mono selected.'), 'Syne Mono')
  assert.equal(docsToolbarFont('Outfit'), 'Outfit')
  assert.equal(docsToolbarFont('Font list. Syne'), undefined)
})

test('Docs same-document heading hashes are allowed, but real URL changes are not', () => {
  assert.equal(docsSameDocumentUrl(DOCS_URL, `${DOCS_URL}#heading=h.test`), true)
  assert.equal(docsSameDocumentUrl(DOCS_URL, `${DOCS_URL}?tab=t.1`), false)
  assert.equal(docsSameDocumentUrl(DOCS_URL, 'https://example.com/stale'), false)
})

test('Docs page probe serializes without external Find and Replace helpers', () => {
  const source = docsPageProbe.toString()
  assert.doesNotMatch(source, /findReplaceRoot|docsFindReplaceRoot/)
  const revived = new Function(`return (${source})`)()
  assert.deepEqual(revived('invalid'), { ok: false, code: 'BAD_PROBE', message: 'Unknown Docs probe invalid' })
})

test('Docs replace probe scopes role buttons to the structural dialog', () => {
  class FakeElement {
    constructor(tagName, { label, roleName, text = '', x = 0 } = {}, children = []) {
      this.tagName = tagName.toUpperCase()
      this.attributes = { ...label === undefined ? {} : { 'aria-label': label }, ...roleName === undefined ? {} : { role: roleName } }
      this.innerText = text
      this.textContent = text
      this.x = x
      this.children = children
      this.parentElement = undefined
      this.isConnected = true
      this.disabled = false
      this.value = ''
      for (const child of children) child.parentElement = this
    }
    matches(selector) {
      return selector.split(',').some(part => {
        const wanted = part.trim()
        const roleMatch = /^\[role="([^"]+)"\]$/u.exec(wanted)
        if (roleMatch) return this.attributes.role === roleMatch[1]
        if (wanted === 'input' || wanted === 'textarea' || wanted === 'button') return this.tagName === wanted.toUpperCase()
        if (wanted === '[inert]') return 'inert' in this.attributes
        if (wanted === '[aria-hidden="true"]') return this.attributes['aria-hidden'] === 'true'
        if (wanted === ':disabled') return this.disabled
        return false
      })
    }
    querySelectorAll(selector) {
      return this.children.flatMap(child => [
        ...child.matches(selector) ? [child] : [],
        ...child.querySelectorAll(selector),
      ])
    }
    closest(selector) {
      let current = this
      while (current) {
        if (current.matches(selector)) return current
        current = current.parentElement
      }
      return null
    }
    getAttribute(name) { return this.attributes[name] ?? null }
    getBoundingClientRect() { return { left: this.x, top: 0, width: 10, height: 10 } }
    contains(other) {
      let current = other
      while (current) {
        if (current === this) return true
        current = current.parentElement
      }
      return false
    }
    click() { this.clickCount = (this.clickCount ?? 0) + 1 }
  }
  const make = (tag, options, children) => new FakeElement(tag, options, children)
  const find = make('input', { label: 'Find' })
  const replacement = make('input', { label: 'Replace with' })
  const replace = make('div', { label: 'Replace', roleName: 'button', x: 30 })
  const dialog = make('div', { text: 'Find Replace with Replace Replace all Close 1 of 1' }, [
    find,
    replacement,
    replace,
    make('div', { label: 'Replace all', roleName: 'button', x: 50 }),
    make('div', { label: 'Close', roleName: 'button', x: 70 }),
  ])
  const root = make('div', {}, [dialog, make('button', { label: 'Replace', x: 100 })])
  const keys = ['Element', 'document', 'getComputedStyle', 'innerWidth', 'innerHeight']
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  let hitElement = find
  Object.assign(globalThis, {
    Element: FakeElement,
    innerWidth: 1790,
    innerHeight: 925,
    document: {
      querySelectorAll: selector => root.querySelectorAll(selector),
      getElementById: () => undefined,
      elementFromPoint: () => hitElement,
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  })
  try {
    const result = docsPageProbe('replace')
    assert.equal(result.ok, true)
    assert.equal(result.open, true)
    assert.deepEqual(result.replace, { x: 35, y: 5 })
    assert.deepEqual(result.match, { current: 1, total: 1, text: '1 of 1' })
    globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'hidden', opacity: '1' })
    hitElement = root
    dialog.innerText = ''
    const cssHidden = docsPageProbe('replace')
    assert.equal(cssHidden.ok, true)
    assert.equal(cssHidden.open, false)
    assert.equal(cssHidden.findEnabled, true)
    assert.equal(cssHidden.replacementEnabled, true)
    assert.deepEqual(cssHidden.replace, { x: 35, y: 5 })
    assert.deepEqual(cssHidden.match, { current: 1, total: 1, text: '1 of 1' })
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
})

test('Docs find probe reads the open find bar, its counter, and closed/hidden states', () => {
  // Q8: a stray edit inside readFind once broke every live Docs find while all
  // unit tests stayed green because nothing exercised probe('find') with the
  // bar open. This covers the open-bar readback the selection flow waits on.
  class FakeElement {
    constructor(tagName, { label, roleName, text = '', x = 0 } = {}, children = []) {
      this.tagName = tagName.toUpperCase()
      this.attributes = { ...label === undefined ? {} : { 'aria-label': label }, ...roleName === undefined ? {} : { role: roleName } }
      this.innerText = text
      this.textContent = text
      this.x = x
      this.children = children
      this.parentElement = undefined
      this.isConnected = true
      this.disabled = false
      this.value = ''
      for (const child of children) child.parentElement = this
    }
    matches(selector) {
      return selector.split(',').some(part => {
        const wanted = part.trim()
        const roleMatch = /^\[role="([^"]+)"\]$/u.exec(wanted)
        if (roleMatch) return this.attributes.role === roleMatch[1]
        if (wanted === 'input' || wanted === 'textarea' || wanted === 'button') return this.tagName === wanted.toUpperCase()
        if (wanted === '[inert]') return 'inert' in this.attributes
        if (wanted === '[aria-hidden="true"]') return this.attributes['aria-hidden'] === 'true'
        if (wanted === ':disabled') return this.disabled
        return false
      })
    }
    querySelectorAll(selector) {
      return this.children.flatMap(child => [
        ...child.matches(selector) ? [child] : [],
        ...child.querySelectorAll(selector),
      ])
    }
    closest(selector) {
      let current = this
      while (current) {
        if (current.matches(selector)) return current
        current = current.parentElement
      }
      return null
    }
    getAttribute(name) { return this.attributes[name] ?? null }
    getBoundingClientRect() { return { left: this.x, top: 0, width: 10, height: 10 } }
    contains(other) {
      let current = other
      while (current) {
        if (current === this) return true
        current = current.parentElement
      }
      return false
    }
  }
  const make = (tag, options, children) => new FakeElement(tag, options, children)
  const keys = ['Element', 'document', 'getComputedStyle', 'innerWidth', 'innerHeight']
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const install = (root, activeElement) => {
    Object.assign(globalThis, {
      Element: FakeElement,
      innerWidth: 1790,
      innerHeight: 925,
      document: {
        querySelectorAll: selector => root.querySelectorAll(selector),
        getElementById: () => undefined,
        elementFromPoint: () => root,
        activeElement,
      },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    })
  }
  try {
    const box = make('input', { label: 'Find in document' })
    box.value = 'needle'
    const bar = make('div', { text: 'Find in document 1 of 3' }, [box])
    const root = make('div', {}, [bar])
    install(root, box)
    assert.deepEqual(docsPageProbe('find'), {
      ok: true,
      open: true,
      enabled: true,
      focused: true,
      value: 'needle',
      counterText: 'Find in document 1 of 3',
      match: { current: 1, total: 3, text: '1 of 3' },
    })

    // Focus and enabled are read independently of the open state.
    install(root, root)
    assert.equal(docsPageProbe('find').focused, false)
    box.disabled = true
    const disabled = docsPageProbe('find')
    assert.equal(disabled.open, true)
    assert.equal(disabled.enabled, false)
    box.disabled = false

    // No counter yet: open but no match, so the flow keeps waiting.
    bar.textContent = 'Find in document'
    const noCounter = docsPageProbe('find')
    assert.equal(noCounter.open, true)
    assert.equal(noCounter.counterText, '')
    assert.equal(noCounter.match, undefined)

    // Two counters in scope are ambiguous and must not resolve to a match.
    bar.textContent = 'Find in document 1 of 3 and 2 of 3'
    assert.equal(docsPageProbe('find').match, undefined)
    bar.textContent = 'Find in document 2 of 3'
    assert.deepEqual(docsPageProbe('find').match, { current: 2, total: 3, text: '2 of 3' })

    // A CSS-hidden or aria-hidden bar is closed for the flow's purposes.
    globalThis.getComputedStyle = () => ({ display: 'none', visibility: 'visible', opacity: '1' })
    assert.deepEqual(docsPageProbe('find'), { ok: true, open: false })
    globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' })
    bar.attributes['aria-hidden'] = 'true'
    assert.deepEqual(docsPageProbe('find'), { ok: true, open: false })
    delete bar.attributes['aria-hidden']

    // No bar at all.
    install(make('div', {}, []), root)
    assert.deepEqual(docsPageProbe('find'), { ok: true, open: false })

    // Two exact bars fail closed instead of picking one.
    const box2 = make('input', { label: 'Find in document' })
    install(make('div', {}, [make('div', { text: '1 of 1' }, [box]), make('div', { text: '1 of 1' }, [box2])]), box)
    const ambiguous = docsPageProbe('find')
    assert.equal(ambiguous.ok, false)
    assert.equal(ambiguous.code, 'AMBIGUOUS_FIND')
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
})

test('Docs font menu filters unusable duplicates and rejects conflicting active menus', () => {
  class FakeElement {
    constructor(tagName, { label = '', roleName, x = 0, y = 0, covered = false, checked = false, isDisabled = false, hidden = false, revealTo } = {}) {
      this.revealTo = revealTo
      this.scrolled = false
      this.tagName = tagName.toUpperCase()
      this.attributes = {
        'aria-label': label,
        ...roleName === undefined ? {} : { role: roleName },
        'aria-checked': String(checked),
        'aria-pressed': String(checked),
      }
      this.innerText = label
      this.textContent = label
      this.rect = { left: x, top: y, width: 100, height: 20 }
      this.covered = covered
      this.hidden = hidden
      this.disabled = isDisabled
      this.isConnected = true
      this.children = []
      this.parentElement = undefined
    }
    matches(selector) {
      return selector.split(',').some(part => {
        const wanted = part.trim()
        const roleMatch = /^\[role="([^"]+)"\]$/u.exec(wanted)
        if (roleMatch) return this.attributes.role === roleMatch[1]
        if (wanted === 'input' || wanted === 'textarea' || wanted === 'button' || wanted === 'label') return this.tagName === wanted.toUpperCase()
        if (wanted === ':disabled') return this.disabled
        if (wanted === '[inert]') return false
        if (wanted === '[aria-hidden="true"]') return false
        return false
      })
    }
    querySelectorAll(selector) {
      return this.children.flatMap(child => [
        ...child.matches(selector) ? [child] : [],
        ...child.querySelectorAll(selector),
      ])
    }
    querySelector() { return null }
    closest(selector) {
      let current = this
      while (current) {
        if (current.matches(selector)) return current
        current = current.parentElement
      }
      return null
    }
    getAttribute(name) { return this.attributes[name] ?? null }
    getBoundingClientRect() { return this.rect }
    scrollIntoView() {
      this.scrolled = true
      if (this.revealTo !== undefined) this.rect = { ...this.rect, top: this.revealTo }
    }
    contains(other) {
      let current = other
      while (current) {
        if (current === this) return true
        current = current.parentElement
      }
      return false
    }
  }
  const make = (tag, options) => new FakeElement(tag, options)
  const root = make('div')
  const rows = []
  const build = groups => {
    root.children = []
    rows.length = 0
    for (const group of groups) {
      const menu = make('div', { roleName: 'menu' })
      menu.parentElement = root
      root.children.push(menu)
      for (const options of group) {
        const row = make('div', { roleName: 'menuitemcheckbox', ...options })
        row.parentElement = menu
        menu.children.push(row)
        rows.push(row)
      }
    }
  }
  const keys = ['Element', 'document', 'getComputedStyle', 'innerWidth', 'innerHeight']
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.assign(globalThis, {
    Element: FakeElement,
    innerWidth: 1000,
    innerHeight: 1000,
    document: {
      querySelectorAll: selector => root.querySelectorAll(selector),
      getElementById: id => document[id],
      elementFromPoint: (x, y) => rows.find(row => !row.covered && row.rect.left + 50 === x && row.rect.top + 10 === y) ?? root,
    },
    getComputedStyle: element => element.hidden
      ? { display: 'none', visibility: 'hidden', opacity: '0' }
      : { display: 'block', visibility: 'visible', opacity: '1' },
  })
  try {
    build([[{ label: 'Arial', covered: true }, { label: 'Arial', y: 30 }]])
    const covered = docsPageProbe('fontMenu', { font: 'Arial' })
    assert.equal(covered.ok, true)
    assert.deepEqual(covered.point, { x: 50, y: 40 })

    build([[{ label: 'Arial' }, { label: 'Arial', y: 30, checked: true }]])
    const equivalent = docsPageProbe('fontMenu', { font: 'Arial' })
    assert.equal(equivalent.ok, true)
    assert.equal(equivalent.checked, true)
    assert.deepEqual(equivalent.point, { x: 50, y: 40 })

    build([[{ label: 'Arial' }], [{ label: 'Arial', y: 30 }]])
    assert.equal(docsPageProbe('fontMenu', { font: 'Arial' }).code, 'DUPLICATE_FONT')

    build([[{ label: 'Arial' }, { label: 'Arial', y: 30, isDisabled: true }]])
    assert.equal(docsPageProbe('fontMenu', { font: 'Arial' }).code, 'FONT_DISABLED')

    // The font list scrolls inside the menu: a font outside the recent five can
    // sit below the fold (live: Roboto Mono). One unique exact row is revealed.
    build([[{ label: 'More fonts' }, { label: 'Roboto Mono ►', y: 1200, revealTo: 600 }]])
    rows[0].attributes.role = 'menuitem'
    const revealed = docsPageProbe('fontMenu', { font: 'Roboto Mono' })
    assert.equal(revealed.found, true)
    assert.deepEqual(revealed.point, { x: 50, y: 610 })
    assert.equal(rows[1].scrolled, true)
    assert.deepEqual(revealed.moreFonts, { x: 50, y: 10 })

    build([[{ label: 'Roboto Mono', y: 1200, revealTo: 600 }, { label: 'Roboto Mono', y: 1300, revealTo: 600 }]])
    const duplicates = docsPageProbe('fontMenu', { font: 'Roboto Mono' })
    assert.equal(duplicates.found, false, 'never chooses between two hidden exact rows')
    assert.equal(rows.some(row => row.scrolled), false)

    // More fonts: rows count only once Docs has filtered them for the query,
    // and only a row the hit test can see gets a click point.
    const fontsDialog = (query, specs) => {
      root.children = []
      rows.length = 0
      const dialog = make('div', { roleName: 'dialog' })
      const search = make('input', { label: 'Search' })
      search.value = query
      const listbox = make('div', { label: 'List of fonts', roleName: 'listbox' })
      const options = specs.map(spec => make('div', { roleName: 'option', ...spec }))
      const done = make('button', { label: 'Done', x: 300 })
      const cancel = make('button', { label: 'Cancel', x: 200 })
      for (const option of options) option.parentElement = listbox
      listbox.children = options
      for (const child of [search, listbox, done, cancel]) child.parentElement = dialog
      dialog.children = [search, listbox, done, cancel]
      dialog.parentElement = root
      root.children = [dialog]
      rows.push(...options, done, cancel)
      return options
    }
    let options = fontsDialog('Merriweather', [{ label: 'Roboto', y: 100 }, { label: 'Merriweather', y: 1200, revealTo: 130 }])
    const stale = docsPageProbe('fontDialog', { font: 'Merriweather' })
    assert.equal(stale.ok, true)
    assert.equal(stale.applied, false, 'the unfiltered list still shows Roboto')
    assert.equal(stale.found, true)
    assert.equal(stale.reachable, false)
    assert.equal(stale.point, undefined, 'an off-screen row never gets a click point')
    assert.equal(options[1].scrolled, false, 'the stale list is not scrolled')

    fontsDialog('Merriweather', [{ label: 'Merriweather', y: 100 }, { label: 'Merriweather Sans', y: 130 }])
    const filtered = docsPageProbe('fontDialog', { font: 'Merriweather' })
    assert.equal(filtered.applied, true)
    assert.equal(filtered.reachable, true)
    assert.deepEqual(filtered.point, { x: 50, y: 110 })
    assert.equal(filtered.checked, false)

    options = fontsDialog('Merriweather', [{ label: 'Merriweather Sans', y: 100 }, { label: 'Merriweather', y: 1200, revealTo: 130 }])
    const below = docsPageProbe('fontDialog', { font: 'Merriweather' })
    assert.equal(below.applied, true)
    assert.equal(options[1].scrolled, true)
    assert.deepEqual(below.point, { x: 50, y: 140 })

    fontsDialog('Raleway', [{ label: 'Raleway', y: 100, checked: true }])
    const listed = docsPageProbe('fontDialog', { font: 'Raleway' })
    assert.equal(listed.applied, true)
    assert.equal(listed.checked, true, 'a font already in My fonts needs no click')

    root.children = []
    rows.length = 0
    const toolbar = make('div', { label: 'Main', roleName: 'toolbar' })
    const numbered = make('div', { label: 'Numbered list (Ctrl+Shift+7)', roleName: 'button', hidden: true, checked: true })
    toolbar.parentElement = root
    numbered.parentElement = toolbar
    toolbar.children = [numbered]
    root.children = [toolbar]
    rows.push(numbered)
    assert.deepEqual(docsPageProbe('format', { attributes: ['numbered'] }), { ok: true, numbered: true })

    const size = make('input', { label: 'Font size', x: 100 })
    toolbar.children.push(size)
    rows.push(size)
    document.activeElement = { localName: 'iframe' }
    const clicked = { x: 50, y: 10 }
    numbered.localName = 'div'
    assert.deepEqual(docsPageProbe('format', { attributes: ['font_size'], fontSizeClick: clicked }).focusDiagnostic, {
      active: 'iframe', hitAtClick: 'div', click: clicked, field: { x: 150, y: 10 },
    })
    document.activeElement = null

    const staleHex = make('input', { label: 'Hex color', hidden: true })
    const activeHex = make('input', { label: 'Hex color' })
    const colorOk = make('div', { label: 'OK', roleName: 'button', x: 20 })
    activeHex.value = '#0000ff'
    root.children = [staleHex, activeHex, colorOk]
    rows.length = 0
    rows.push(activeHex, colorOk)
    assert.deepEqual(docsPageProbe('colorDialog'), {
      ok: true, open: true, enabled: true, focused: false, value: '#0000ff', point: { x: 50, y: 10 }, okPoint: { x: 70, y: 10 },
    })
    // The picker's parsed colour comes from its R/G/B fields, not the hex box.
    const channelInputs = [['R', '255'], ['G', '0'], ['B', '0']].map(([label, value], index) => {
      const input = make('input', { label, x: 100 + index * 20 })
      input.value = value
      return input
    })
    root.children.push(...channelInputs)
    rows.push(...channelInputs)
    assert.equal(docsPageProbe('colorDialog').parsed, '#ff0000', 'typed #0000ff is not parsed yet')
    channelInputs[0].value = '0'
    channelInputs[2].value = '255'
    assert.equal(docsPageProbe('colorDialog').parsed, '#0000ff')
    channelInputs[1].value = ''
    assert.equal(docsPageProbe('colorDialog').parsed, undefined)
    root.children = [staleHex, activeHex, colorOk]
    rows.length = 0
    rows.push(activeHex, colorOk)
    const secondVisibleHex = make('input', { label: 'Hex color', y: 30 })
    root.children.push(secondVisibleHex)
    rows.push(secondVisibleHex)
    assert.equal(docsPageProbe('colorDialog').code, 'AMBIGUOUS_DIALOG')

    const backgroundControl = make('button', { label: 'Cell background color Transparent' })
    const greyPreset = make('button', { label: 'Pale grey #d9d9d9', x: 20 })
    const whitePreset = make('button', { label: 'Dull white #efefef', x: 40 })
    root.children = [backgroundControl, greyPreset, whitePreset]
    rows.length = 0
    rows.push(backgroundControl, greyPreset, whitePreset)
    assert.deepEqual(docsPageProbe('colorMenu', { attribute: 'color', value: '#D9D9D9' }), {
      ok: true, open: true, customPoint: undefined, nonePoint: undefined, presetPoint: { x: 70, y: 10 },
    })
    const unavailable = docsPageProbe('colorMenu', { attribute: 'color', value: '#d9e2f3' })
    assert.equal(unavailable.open, true)
    assert.equal(unavailable.presetPoint, undefined)
    const duplicateGrey = make('button', { label: 'Current color Pale grey #d9d9d9', x: 60 })
    root.children.push(duplicateGrey)
    rows.push(duplicateGrey)
    assert.equal(docsPageProbe('colorMenu', { attribute: 'color', value: '#d9d9d9' }).code, 'AMBIGUOUS_CONTROL')

    const more = make('div', { label: 'More', roleName: 'button' })
    toolbar.children = [more]
    root.children = [toolbar]
    rows.length = 0
    rows.push(more)
    assert.deepEqual(docsPageProbe('format', { attributes: ['numbered'] }), {
      ok: true, numbered: undefined, revealPoint: { x: 50, y: 10 },
    })
    const overflowNumbered = make('div', { label: 'Numbered list (Ctrl+Shift+7)', roleName: 'button', checked: true, y: 30 })
    root.children = [toolbar, overflowNumbered]
    rows.push(overflowNumbered)
    assert.deepEqual(docsPageProbe('format', { attributes: ['numbered'] }), { ok: true, numbered: true })

    const portraitRadio = make('input', { roleName: 'radio' })
    portraitRadio.checked = true
    const landscapeRadio = make('input', { roleName: 'radio' })
    landscapeRadio.checked = false
    document['portrait-radio'] = portraitRadio
    document['landscape-radio'] = landscapeRadio
    const portraitLabel = make('label', { label: 'Portrait', y: 10 })
    portraitLabel.htmlFor = 'portrait-radio'
    const landscapeLabel = make('label', { label: 'Landscape', y: 20 })
    landscapeLabel.htmlFor = 'landscape-radio'
    const paper = make('div', { label: 'Paper size', roleName: 'combobox', y: 30 })
    const margins = ['Top', 'Bottom', 'Left', 'Right'].map((label, index) => make('input', { label, y: 40 + index * 10 }))
    const ok = make('div', { label: 'OK', roleName: 'button', y: 80 })
    const setupControls = [paper, portraitLabel, landscapeLabel, ...margins, ok]
    root.children = setupControls
    rows.length = 0
    rows.push(...setupControls)
    const setup = docsPageProbe('pageSetup')
    assert.equal(setup.open, true)
    assert.equal(setup.portrait, true)
    assert.equal(setup.landscape, false)
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
})

test('Docs direct font success applies once and returns exactly one final snapshot', async () => {
  const fake = fakeDocs({ requestedFont: 'Syne' })
  const result = await runDocs(fake)
  assert.equal(result.op, 'docs')
  assert.deepEqual(result.docs, {
    action: 'set_font', status: 'applied', matchCount: 1, fontAdded: false, verifiedBy: 'toolbar',
  })
  assert.equal(fake.state.toolbar, 'Syne')
  assert.equal(fake.snapshots(), 1)
  assert.equal(fake.events.filter(event => event === 'click:applyFont').length, 1)
})

test('Docs heading hash changes do not abort a same-document font operation', async () => {
  const fake = fakeDocs({ hashAfter: 2, requestedFont: 'Syne' })
  const result = await runDocs(fake)
  assert.equal(result.docs.status, 'applied')
  assert.equal(fake.snapshots(), 1)
})

test('Docs adds a font, clicks Done, reopens the ordinary menu, then applies', async () => {
  const fake = fakeDocs({ installed: ['Arial'], allFonts: ['Arial', 'Syne'], requestedFont: 'Syne' })
  const result = await runDocs(fake)
  assert.equal(result.docs.status, 'applied')
  assert.equal(result.docs.fontAdded, true)
  assert.deepEqual(fake.events.filter(event => event.startsWith('click:')), [
    'click:fontControl', 'click:moreFonts', 'click:addFont', 'click:done', 'click:fontControl', 'click:applyFont',
  ])
  assert.equal(fake.snapshots(), 1)
})

test('Docs accepts exact added-font evidence when the result row has no checked state', async () => {
  const fake = fakeDocs({ installed: ['Arial'], allFonts: ['Arial', 'Syne'], requestedFont: 'Syne', checkedStateMissing: true })
  const result = await runDocs(fake)
  assert.equal(result.docs.status, 'applied')
  assert.equal(result.docs.fontAdded, true)
  assert.equal(fake.events.filter(event => event === 'click:addFont').length, 1)
  assert.equal(fake.events.filter(event => event === 'click:done').length, 1)
})

test('Docs closes the Fonts dialog after an addition failure', async () => {
  const fake = fakeDocs({ installed: ['Arial'], allFonts: ['Arial', 'Syne'], requestedFont: 'Syne', addFontFails: true })
  await assert.rejects(runDocs(fake), error => error.code === 'DOCS_WAIT_TIMEOUT' && error.stage === 'font-add')
  assert.equal(fake.state.dialogOpen, false)
  assert.equal(fake.events.filter(event => event.startsWith('click:')).at(-1), 'click:cancel')
  assert.equal(fake.events.includes('click:done'), false)
  assert.equal(fake.snapshots(), 0)
})

test('Docs presses Escape when Cancel leaves the Fonts dialog open after a failure', async () => {
  const fake = fakeDocs({ installed: ['Arial'], allFonts: ['Arial', 'Syne'], requestedFont: 'Syne', addFontFails: true, cancelIgnored: true })
  await assert.rejects(runDocs(fake), error => error.code === 'DOCS_WAIT_TIMEOUT' && error.stage === 'font-add' && !/may still be open/.test(error.message))
  assert.equal(fake.state.dialogOpen, false)
  assert.ok(fake.events.includes('click:cancel'))
  assert.ok(fake.events.includes('key:Escape:0'))
})

test('Docs says when the Fonts dialog could not be closed after a failure', async () => {
  const fake = fakeDocs({ installed: ['Arial'], allFonts: ['Arial', 'Syne'], requestedFont: 'Syne', addFontFails: true, cancelIgnored: true, escapeClosesDialog: false })
  await assert.rejects(runDocs(fake), error => error.stage === 'font-add' && /the Fonts dialog may still be open: press Escape/.test(error.message))
  assert.equal(fake.state.dialogOpen, true)
})

test('Docs waits for an asynchronously rendered ordinary font menu', async () => {
  const fake = fakeDocs({ menuDelay: 2, requestedFont: 'Syne' })
  const result = await runDocs(fake)
  assert.equal(result.docs.status, 'applied')
  assert.equal(fake.events.filter(event => event === 'click:applyFont').length, 1)
})

test('Docs font add waits for the filtered results instead of clicking the lingering list', async () => {
  // Field log 2026-11-19 (Merriweather twice, Roboto Mono, Roboto): the unfiltered
  // list lingered after the search changed and held still long enough to pass as
  // settled; the add click landed off screen and the step failed with
  // "[font-add] Docs did not reach the required font-add state (open=true, match=unknown)".
  const fake = fakeDocs({ staleListMs: 400, installed: [], allFonts: ['Syne'], requestedFont: 'Syne' })
  const result = await runDocs(fake)
  assert.equal(result.docs.status, 'applied')
  assert.equal(result.docs.fontAdded, true)
  assert.equal(fake.events.filter(event => event === 'click:addFont').length, 1)
  assert.equal(fake.events.some(event => event === 'click:undefined'), false, 'no click at the lingering row')
})

test('Docs font add fails closed without a click when results never filter for the query', async () => {
  const fake = fakeDocs({ searchNeverApplies: true, installed: [], allFonts: ['Syne'], requestedFont: 'Syne' })
  await assert.rejects(runDocs(fake), error => error.code === 'DOCS_FONT_RESULTS_UNKNOWN' && error.stage === 'font-results')
  assert.equal(fake.events.some(event => event.startsWith('click:addFont')), false)
  assert.equal(fake.state.dialogOpen, false, 'the Fonts dialog is closed after the failure')
})

test('Docs waits for an asynchronously enabled More fonts Done button', async () => {
  const fake = fakeDocs({ installed: ['Arial'], allFonts: ['Arial', 'Syne'], doneDelay: 2, requestedFont: 'Syne' })
  const result = await runDocs(fake)
  assert.equal(result.docs.status, 'applied')
  assert.equal(result.docs.fontAdded, true)
  assert.equal(fake.events.includes('click:done'), true)
})

test('Docs already-correct toolbar is a no-op after find verification', async () => {
  const fake = fakeDocs({ toolbar: 'Syne', requestedFont: 'Syne' })
  const result = await runDocs(fake)
  assert.equal(result.docs.status, 'already_applied')
  assert.equal(result.docs.fontAdded, false)
  assert.equal(fake.events.some(event => event.startsWith('click:')), false)
  assert.equal(fake.snapshots(), 1)
})

test('Docs rejects zero and duplicate text matches without claiming success', async () => {
  for (const matches of [0, 2]) {
    const fake = fakeDocs({ matches, requestedFont: 'Syne' })
    await assert.rejects(runDocs(fake), error => error.code === 'DOCS_MATCH_NOT_UNIQUE' && error.stage === 'find-match')
    assert.equal(fake.snapshots(), 0)
  }
})

test('Docs exact matching never confuses Syne with Syne Mono', async () => {
  const fake = fakeDocs({ installed: ['Arial', 'Syne Mono'], allFonts: ['Arial', 'Syne Mono'], requestedFont: 'Syne' })
  const result = await runDocs(fake)
  assert.equal(result.docs.status, 'font_missing')
  assert.equal(fake.state.toolbar, 'Arial')
  assert.equal(fake.events.includes('click:applyFont'), false)
})

test('Docs duplicate exact font rows fail closed', async () => {
  const fake = fakeDocs({ duplicateFont: true, requestedFont: 'Syne' })
  await assert.rejects(runDocs(fake), error => error.code === 'DOCS_DUPLICATE_FONT')
  assert.equal(fake.events.includes('click:applyFont'), false)
  assert.equal(fake.snapshots(), 0)
})

test('Docs missing font cancels the dialog and returns font_missing', async () => {
  const fake = fakeDocs({ installed: ['Arial'], allFonts: ['Arial'], requestedFont: 'Syne' })
  const result = await runDocs(fake)
  assert.equal(result.docs.status, 'font_missing')
  assert.equal(result.docs.matchCount, 1)
  assert.equal(fake.state.dialogOpen, false)
  assert.equal(fake.events.includes('click:cancel'), true)
  assert.equal(fake.snapshots(), 1)
})

test('Docs remove_if_missing deletes once and verifies zero matches', async () => {
  const fake = fakeDocs({ installed: ['Arial'], allFonts: ['Arial'], requestedFont: 'Syne' })
  const result = await runDocs(fake, { remove_if_missing: true })
  assert.deepEqual(result.docs, {
    action: 'set_font', status: 'removed_text', matchCount: 0, fontAdded: false,
    verifiedBy: 'find-counter', removedText: true,
  })
  assert.equal(fake.events.filter(event => event === 'key:Delete:0').length, 1)
  assert.equal(fake.snapshots(), 1)
})

test('Docs toolbar mismatch fails instead of claiming the font applied', async () => {
  const fake = fakeDocs({ toolbarMismatch: true, requestedFont: 'Syne' })
  await assert.rejects(runDocs(fake), error => error.code === 'DOCS_TOOLBAR_MISMATCH' && error.stage === 'verify-toolbar')
  assert.equal(fake.snapshots(), 0)
})

test('Docs stale tab check stops before the next mutation', async () => {
  const fake = fakeDocs({ staleAfter: 2, requestedFont: 'Syne' })
  await assert.rejects(runDocs(fake), error => error.code === 'DOCS_STALE_TAB' && error.stage === 'find-query')
  assert.equal(fake.events.includes('setFind:needle'), false)
  assert.equal(fake.snapshots(), 0)
})

function fakeReplaceDocs(options = {}) {
  const state = {
    document: options.document ?? 'Benchmarks: yea\nThis paragraph must remain exactly unchanged.',
    open: false,
    documentFocused: options.documentFocused ?? true,
    findOpen: false,
    findValue: '',
    replacementValue: '',
    replaceClicks: 0,
    title: 'Untitled document - Google Docs',
    renameValue: '',
    renameFocused: false,
  }
  const events = []
  let snapshots = 0
  let currentChecks = 0
  let now = 1_000
  const tab = { id: 7, url: DOCS_URL }
  const occurrences = value => {
    if (!value) return 0
    return state.document.toLowerCase().split(String(value).toLowerCase()).length - 1
  }
  const counterFor = value => {
    const total = occurrences(value)
    return { current: total ? 1 : 0, total, text: `${total ? 1 : 0} of ${total}` }
  }
  // Real Docs recounts asynchronously: for counterLagMs after a query change
  // the counter still shows the previous query's result (none for an empty one).
  const shownCounter = () => (
    options.counterLagMs !== undefined && now < state.counterStaleUntil ? state.staleCounter : counterFor(state.findValue)
  )
  const changeQuery = value => {
    if (options.counterLagMs !== undefined) {
      state.staleCounter = state.findValue ? counterFor(state.findValue) : undefined
      state.counterStaleUntil = now + options.counterLagMs
    }
    state.findValue = value
  }
  const replaceState = () => {
    if (options.missingControls) return { ok: false, code: 'REPLACE_CONTROLS', message: 'Replace or Close is missing or ambiguous' }
    if (!state.open) return { ok: true, open: false }
    return {
      ok: true,
      open: true,
      findEnabled: true,
      replacementEnabled: true,
      findValue: state.findValue,
      replacementValue: state.replacementValue,
      match: shownCounter(),
      replace: { x: 1, y: 20 },
      close: { x: 2, y: 20 },
    }
  }
  const io = {
    now: () => now,
    sleep: async ms => { now += ms },
    getWindowId: async () => 1,
    getActiveTab: async () => ({ ...tab }),
    getTab: async () => {
      currentChecks += 1
      return options.staleAfter === currentChecks ? { ...tab, url: 'https://example.com/stale' } : { ...tab }
    },
    withDebugger: async (_tabId, fn) => fn(),
    dispatchTrustedKey: async (_tabId, spec, mask) => {
      events.push(`key:${spec.key}:${mask}`)
      if (spec.key.toLowerCase() === 'f' && mask === 2) {
        state.findOpen = true
        state.findValue = ''
      } else if (spec.key.toLowerCase() === 'h' && mask === 2 && !options.shortcutFails) {
        state.open = true
        state.findValue = options.retainedQuery ?? ''
        state.replacementValue = ''
      } else if (spec.key === 'Escape') {
        state.open = false
        state.findOpen = false
      } else if (spec.key === 'Enter') {
        if (!options.commitFails) state.title = `${state.renameValue} - Google Docs`
        state.renameFocused = false
      }
    },
    trustedClick: async (_tabId, x) => {
      events.push(`click:${x === 1 ? 'Replace' : x === 3 ? 'Rename' : x === 4 ? 'Edit' : x === 5 ? 'Find and replace' : 'Close'}`)
      if (x === 3) {
        state.renameFocused = !options.focusFails
        return
      }
      if (x === 4) return
      if (x === 5) {
        state.open = true
        return
      }
      if (x === 1) {
        state.replaceClicks += 1
        if (!options.mutationFails) state.document = state.document.replace(state.findValue, state.replacementValue)
        if (options.findAfterReplace) state.findValue = state.replacementValue
      } else {
        state.open = false
      }
    },
    insertTrustedText: async (_tabId, text) => {
      state.renameValue = text
      state.renameFocused = !options.focusFails
      events.push(`insert:${text}`)
    },
    runInTab: async (_tabId, _func, [command, args]) => {
      events.push(`probe:${command}`)
      if (command === 'rename') {
        return {
          ok: true,
          present: true,
          enabled: true,
          value: state.renameValue,
          focused: state.renameFocused,
          point: { x: 3, y: 20 },
          title: state.title,
        }
      }
      if (command === 'editMenu') return { ok: true, present: true, point: { x: 4, y: 20 }, disabled: false }
      if (command === 'replaceMenuItem') return { ok: true, present: true, point: { x: 5, y: 20 }, disabled: false }
      if (command === 'find') {
        return {
          ok: true,
          open: state.findOpen,
          enabled: true,
          focused: state.findOpen,
          value: state.findValue,
          match: shownCounter(),
        }
      }
      if (command === 'setFind') {
        changeQuery(args.value)
        events.push(`setFind:${args.value}`)
        return { ok: true, readback: true, value: state.findValue }
      }
      if (command === 'replace') return replaceState()
      if (command === 'setReplaceFind') {
        changeQuery(args.value)
        events.push(`setReplaceFind:${args.value}`)
        return { ok: true, readback: !options.findReadbackFails, value: state.findValue }
      }
      if (command === 'setReplaceWith') {
        state.replacementValue = args.value
        events.push(`setReplaceWith:${args.value}`)
        return { ok: true, readback: !options.replacementReadbackFails, value: state.replacementValue }
      }
      throw new Error(`unexpected probe ${command}`)
    },
    snapshot: async () => {
      snapshots += 1
      return { op: 'snapshot', view: 'full', fakeSnapshot: snapshots }
    },
  }
  return { io, state, events, snapshots: () => snapshots }
}

async function runReplaceDocs(fake, overrides = {}) {
  return docsReplaceText({}, {
    action: 'replace_text',
    text: 'yea',
    replacement: '',
    ...overrides,
  }, fake.io)
}

test('Docs replace_text deletes one unique match with one Replace click and one final view', async () => {
  const fake = fakeReplaceDocs()
  const result = await runReplaceDocs(fake)
  assert.equal(result.op, 'docs')
  assert.deepEqual(result.docs, {
    action: 'replace_text', status: 'removed_text', matchCount: 0,
    verifiedBy: 'find-counter', removedText: 'yea',
  })
  assert.equal(fake.state.document, 'Benchmarks: \nThis paragraph must remain exactly unchanged.')
  assert.equal(fake.state.replaceClicks, 1)
  assert.equal(fake.state.open, false)
  assert.equal(fake.snapshots(), 1)
})

test('Docs replace_text opens the native menu when Ctrl+H cannot open the dialog', async () => {
  const fake = fakeReplaceDocs({ shortcutFails: true })
  const result = await runReplaceDocs(fake)
  assert.equal(result.docs.status, 'removed_text')
  assert.equal(fake.events.filter(event => event === 'click:Edit').length, 1)
  assert.equal(fake.events.filter(event => event === 'click:Find and replace').length, 1)
  assert.equal(fake.state.replaceClicks, 1)
  assert.equal(fake.snapshots(), 1)
})

test('Docs replace_text replaces a whole title and verifies old and new counters', async () => {
  const fake = fakeReplaceDocs({ document: 'The Quiet Art of Noticing Things\nKeep this.' })
  const result = await runReplaceDocs(fake, {
    text: 'The Quiet Art of Noticing Things',
    replacement: 'he uiet rt of oticing hings',
  })
  assert.equal(result.docs.status, 'replaced_text')
  assert.equal(result.docs.matchCount, 1)
  assert.equal(result.docs.verifiedBy, 'find-counter')
  assert.equal(fake.state.document, 'he uiet rt of oticing hings\nKeep this.')
  assert.equal(fake.state.replaceClicks, 1)
  assert.equal(fake.snapshots(), 1)
})

test('Docs replace_text verifies a duplicate replacement after Docs changes the query', async () => {
  const fake = fakeReplaceDocs({
    document: 'Benchmarks:\nThis Benchmarks turn vague progress into numbers.',
    findAfterReplace: true,
  })
  const result = await runReplaceDocs(fake, { text: 'This Benchmarks', replacement: 'Benchmarks' })
  assert.equal(result.docs.status, 'replaced_text')
  assert.equal(result.docs.matchCount, 2)
  assert.equal(fake.state.document, 'Benchmarks:\nBenchmarks turn vague progress into numbers.')
  assert.equal(fake.state.replaceClicks, 1)
  assert.deepEqual(fake.events.filter(event => event.startsWith('setReplaceFind:')), [
    'setReplaceFind:This Benchmarks',
    'setReplaceFind:Benchmarks',
    'setReplaceFind:This Benchmarks',
  ])
  assert.equal(fake.events.filter(event => event === 'key:h:2').length, 1)
  assert.equal(fake.events.filter(event => event === 'key:f:2').length, 1)
})

test('Docs replace_text waits cleanly when state.match is temporarily absent after Replace switches the query', async () => {
  const fake = fakeReplaceDocs({
    document: 'Benchmarks:\nThis Benchmarks turn vague progress into numbers.',
    findAfterReplace: true,
  })
  let droppedOnce = false
  const runInTab = fake.io.runInTab
  fake.io.runInTab = async (tabId, func, payload) => {
    const result = await runInTab(tabId, func, payload)
    if (payload[0] === 'replace' && fake.state.replaceClicks === 1 && !droppedOnce) {
      droppedOnce = true
      return { ...result, match: undefined }
    }
    return result
  }
  const result = await runReplaceDocs(fake, { text: 'This Benchmarks', replacement: 'Benchmarks' })
  assert.equal(result.docs.status, 'replaced_text')
  assert.equal(result.docs.matchCount, 2)
  assert.equal(droppedOnce, true)
})

test('Docs replace_text rechecks the old text when the replacement counter cannot prove mutation', async () => {
  const fake = fakeReplaceDocs({ document: 'Benchmarks:\nThis Benchmarks turn vague progress into numbers.', mutationFails: true, findAfterReplace: true })
  await assert.rejects(
    runReplaceDocs(fake, { text: 'This Benchmarks', replacement: 'Benchmarks' }),
    error => error.code === 'DOCS_VERIFY_FAILED' && error.stage === 'verify-replacement',
  )
  assert.equal(fake.state.document, 'Benchmarks:\nThis Benchmarks turn vague progress into numbers.')
  assert.equal(fake.state.replaceClicks, 1)
  assert.equal(fake.snapshots(), 0)
})

test('Docs replace_text verifies an old string contained in its replacement', async () => {
  const fake = fakeReplaceDocs({ document: 'cat' })
  const result = await runReplaceDocs(fake, { text: 'cat', replacement: 'catcat' })
  assert.equal(result.docs.status, 'replaced_text')
  assert.equal(fake.state.document, 'catcat')
  assert.equal(fake.state.replaceClicks, 1)
})

test('Docs replace_text takes the replacement baseline only after the counter recounts', async () => {
  // Field log 2026-11-19: the baseline read the previous query's "1 of 1" for a
  // replacement that did not exist yet, so a landed replacement was reported as
  // "[verify-replacement] Expected 2 replacement matches, found 1 of 1".
  const text = 'Welcome to this feature test document.'
  const replacement = 'Welcome to this feature test document. This sentence is set in Merriweather.'
  const fake = fakeReplaceDocs({ document: text, counterLagMs: 300 })
  const result = await runReplaceDocs(fake, { text, replacement })
  assert.equal(result.docs.status, 'replaced_text')
  assert.equal(result.docs.matchCount, 1)
  assert.equal(fake.state.document, replacement)
  assert.equal(fake.state.replaceClicks, 1)
  assert.equal(fake.snapshots(), 1)
})

test('Docs replace_text verifies an edited suffix after a lagging counter', async () => {
  const fake = fakeReplaceDocs({ document: 'It is almost always telling the truth.Curiosity is the game.', counterLagMs: 300 })
  const result = await runReplaceDocs(fake, { text: 'truth.Curiosity', replacement: 'truth. Curiosity' })
  assert.equal(result.docs.status, 'replaced_text')
  assert.equal(fake.state.document, 'It is almost always telling the truth. Curiosity is the game.')
  assert.equal(fake.state.replaceClicks, 1)
})

test('Docs replace_text never treats a retained query counter as uniqueness proof', async () => {
  // The dialog reopens with its previous query; until Docs recounts, its "1 of 1"
  // must not let a duplicated target through to an arbitrary-occurrence Replace.
  const document = 'yea and yea and keep'
  const fake = fakeReplaceDocs({ document, counterLagMs: 300, retainedQuery: 'keep' })
  await assert.rejects(runReplaceDocs(fake), error => (
    error.code === 'DOCS_MATCH_NOT_UNIQUE' && error.stage === 'replace-match' && error.message.includes('1 of 2')
  ))
  assert.equal(fake.state.document, document)
  assert.equal(fake.state.replaceClicks, 0)
  assert.equal(fake.snapshots(), 0)
})

test('Docs replace_text rejects missing and duplicate matches before mutation', async () => {
  for (const document of ['no target here', 'yea and yea']) {
    const fake = fakeReplaceDocs({ document })
    await assert.rejects(runReplaceDocs(fake), error => error.code === 'DOCS_MATCH_NOT_UNIQUE' && error.stage === 'replace-match')
    assert.equal(fake.state.document, document)
    assert.equal(fake.state.replaceClicks, 0)
    assert.equal(fake.snapshots(), 0)
  }
})

test('Docs replace_text rejects a no-op and invalid replacement before using the tab', async () => {
  const fake = fakeReplaceDocs()
  await assert.rejects(runReplaceDocs(fake, { text: 'same', replacement: 'same' }), error => error.code === 'DOCS_BAD_DOCS_REPLACEMENT')
  await assert.rejects(runReplaceDocs(fake, { replacement: 4 }), error => error.code === 'DOCS_BAD_DOCS_REPLACEMENT')
  assert.equal(fake.events.length, 0)
  assert.equal(fake.snapshots(), 0)
})

test('Docs replace_text does not claim success when Replace does not mutate', async () => {
  const fake = fakeReplaceDocs({ mutationFails: true })
  await assert.rejects(runReplaceDocs(fake), error => (
    error.code === 'DOCS_WAIT_TIMEOUT' && error.stage === 'verify-replacement'
      && error.message.includes('open=true') && error.message.includes('match=1 of 1')
  ))
  assert.equal(fake.state.replaceClicks, 1)
  assert.equal(fake.snapshots(), 0)
})

test('Docs replace_text stops on a stale tab before filling the query', async () => {
  const fake = fakeReplaceDocs({ staleAfter: 2 })
  await assert.rejects(runReplaceDocs(fake), error => error.code === 'DOCS_STALE_TAB' && error.stage === 'replace-query')
  assert.equal(fake.events.some(event => event.startsWith('setReplaceFind:')), false)
  assert.equal(fake.state.replaceClicks, 0)
  assert.equal(fake.snapshots(), 0)
})

test('Docs replace_text reports Google Docs document-tab switches immediately during verify-replacement and closes dialog on error', async () => {
  const fake = fakeReplaceDocs({ mutationFails: true })
  const initial = `${DOCS_URL}?tab=t.proposal`
  fake.io.getActiveTab = async () => ({ id: 9, url: initial })
  let tabUrl = initial
  fake.io.getTab = async () => ({ id: 9, url: tabUrl })
  const origClick = fake.io.trustedClick
  fake.io.trustedClick = async (tabId, x, y) => {
    await origClick(tabId, x, y)
    // Simulate Google Docs cross-tab Find jumping to the Ideas tab on Replace click.
    if (fake.state.replaceClicks === 1) tabUrl = `${DOCS_URL}?tab=t.ideas`
  }
  await assert.rejects(runReplaceDocs(fake), error => (
    error.code === 'DOCS_STALE_TAB'
      && error.stage === 'verify-replacement'
      && /document tab changed from t\.proposal to t\.ideas/u.test(error.message)
  ))

  // On a same-tab failure (verify-replacement timeout), Find & Replace is closed instead of left open.
  const sameTab = fakeReplaceDocs({ mutationFails: true })
  await assert.rejects(runReplaceDocs(sameTab), error => error.code === 'DOCS_WAIT_TIMEOUT')
  assert.equal(sameTab.state.open, false, 'Find & Replace must be dismissed on error')
})

async function runReplaceManyDocs(fake, edits) {
  return docsReplaceMany({}, { action: 'replace_many', edits }, fake.io)
}

test('Docs replace_many applies ordered edits with one dialog session and one final view', async () => {
  const fake = fakeReplaceDocs({ document: 'alpha beta gamma delta' })
  const result = await runReplaceManyDocs(fake, [
    { text: 'alpha', replacement: 'one' },
    { text: 'beta ', replacement: '' },
    { text: 'gamma', replacement: 'three' },
  ])
  assert.equal(fake.state.document, 'one three delta')
  assert.equal(result.docs.action, 'replace_many')
  assert.equal(result.docs.status, 'completed')
  assert.equal(result.docs.editCount, 3)
  assert.equal(result.docs.appliedCount, 3)
  assert.equal(result.docs.remainingCount, 0)
  assert.equal(result.docs.verifiedBy, 'find-counter')
  assert.equal(fake.state.replaceClicks, 3)
  assert.ok(fake.events.filter(event => event === 'key:h:2').length >= 1)
  assert.ok(fake.events.filter(event => event === 'click:Close').length >= 1)
  assert.equal(fake.state.open, false)
  assert.equal(fake.state.findOpen, false)
  assert.equal(fake.snapshots(), 1)
})

test('Docs replace_many keeps a single Replace dialog and never opens Ctrl+F even when verification switches queries', async () => {
  const fake = fakeReplaceDocs({
    document: 'Benchmarks:\nThis Benchmarks and alpha',
    findAfterReplace: true,
  })
  const result = await runReplaceManyDocs(fake, [
    { text: 'This Benchmarks', replacement: 'Benchmarks' },
    { text: 'alpha', replacement: 'beta' },
  ])
  assert.equal(fake.state.document, 'Benchmarks:\nBenchmarks and beta')
  assert.equal(result.docs.status, 'completed')
  assert.equal(result.docs.appliedCount, 2)
  assert.equal(result.docs.results[0].matchCount, 2)
  assert.equal(result.docs.results[1].matchCount, 1)
  assert.equal(fake.events.filter(event => event === 'key:h:2').length, 1)
  assert.equal(fake.events.filter(event => event === 'key:f:2').length, 0)
  assert.equal(fake.events.filter(event => event === 'click:Close').length, 1)
})

test('Docs replace_many stops on ambiguity and reports partial completion precisely', async () => {
  const fake = fakeReplaceDocs({ document: 'alpha yea yea omega' })
  const result = await runReplaceManyDocs(fake, [
    { text: 'alpha', replacement: 'ONE' },
    { text: 'yea', replacement: '' },
    { text: 'omega', replacement: 'O' },
  ])
  assert.equal(fake.state.document, 'ONE yea yea omega')
  assert.equal(result.docs.status, 'partial')
  assert.equal(result.docs.appliedCount, 1)
  assert.equal(result.docs.remainingCount, 1)
  assert.equal(result.docs.failure.index, 1)
  assert.equal(result.docs.failure.code, 'DOCS_MATCH_NOT_UNIQUE')
  assert.deepEqual(result.docs.results, [
    { index: 0, status: 'replaced_text', matchCount: 1 },
    { index: 1, status: 'failed', code: 'DOCS_MATCH_NOT_UNIQUE' },
  ])
  assert.equal(fake.state.replaceClicks, 1)
  assert.equal(fake.state.open, false)
  assert.equal(fake.snapshots(), 1)
})

test('Docs replace_many reports a first-edit failure without mutation', async () => {
  const fake = fakeReplaceDocs({ document: 'alpha omega' })
  const result = await runReplaceManyDocs(fake, [
    { text: 'missing', replacement: '' },
    { text: 'omega', replacement: 'O' },
  ])
  assert.equal(fake.state.document, 'alpha omega')
  assert.equal(result.docs.status, 'failed')
  assert.equal(result.docs.appliedCount, 0)
  assert.equal(result.docs.remainingCount, 1)
  assert.equal(result.docs.failure.index, 0)
  assert.equal(fake.state.replaceClicks, 0)
  assert.equal(fake.snapshots(), 1)
})

test('Docs replace_many validates every edit before using the tab', async () => {
  const fake = fakeReplaceDocs()
  await assert.rejects(runReplaceManyDocs(fake, []), error => error.code === 'DOCS_BAD_DOCS_EDITS')
  await assert.rejects(runReplaceManyDocs(fake, [{ text: 'same', replacement: 'same' }]), error => error.code === 'DOCS_BAD_DOCS_REPLACEMENT')
  await assert.rejects(runReplaceManyDocs(fake, [{ text: 'valid', replacement: '' }, null]), error => error.code === 'DOCS_BAD_DOCS_EDITS')
  assert.equal(fake.events.length, 0)
  assert.equal(fake.snapshots(), 0)
})

async function runRenameDocs(fake, title = 'Release notes') {
  return docsRename({}, { action: 'rename', title }, fake.io)
}

test('Docs rename verifies title focus before Enter and the committed title afterward', async () => {
  const fake = fakeReplaceDocs()
  const result = await runRenameDocs(fake)
  assert.deepEqual(result.docs, {
    action: 'rename',
    status: 'renamed',
    verifiedBy: 'document-title',
    title: 'Release notes',
  })
  assert.equal(fake.state.title, 'Release notes - Google Docs')
  assert.equal(fake.events.filter(event => event === 'key:Enter:0').length, 1)
  assert.equal(fake.snapshots(), 0)
  assert.equal(result.view, 'none')
  assert.equal(result.screenshotSkipped, true)
  assert.deepEqual(result.capture, { status: 'skipped', reason: 'DOCS_RENAME_VERIFIED' })
})

test('Docs rename refuses to press Enter when title focus is unverified', async () => {
  const fake = fakeReplaceDocs({ focusFails: true })
  await assert.rejects(runRenameDocs(fake), error => error.code === 'DOCS_WAIT_TIMEOUT' && error.stage === 'rename-focus')
  assert.equal(fake.events.includes('key:Enter:0'), false)
  assert.equal(fake.state.title, 'Untitled document - Google Docs')
  assert.equal(fake.snapshots(), 0)
})

test('Docs rename does not claim success when the title does not commit', async () => {
  const fake = fakeReplaceDocs({ commitFails: true })
  await assert.rejects(runRenameDocs(fake), error => error.code === 'DOCS_WAIT_TIMEOUT' && error.stage === 'rename-commit')
  assert.equal(fake.state.title, 'Untitled document - Google Docs')
  assert.equal(fake.snapshots(), 0)
})

test('Docs rename validates the title before using the tab', async () => {
  const fake = fakeReplaceDocs()
  await assert.rejects(runRenameDocs(fake, '   '), error => error.code === 'DOCS_BAD_DOCS_TITLE')
  await assert.rejects(runRenameDocs(fake, 'x'.repeat(201)), error => error.code === 'DOCS_BAD_DOCS_TITLE')
  assert.equal(fake.events.length, 0)
  assert.equal(fake.snapshots(), 0)
})

function fakeFormatDocs(options = {}) {
  const fake = fakeDocs(options)
  const { state, events } = fake
  Object.assign(state, {
    paragraphStyle: options.paragraphStyle ?? 'Normal text',
    fontSize: options.fontSize ?? 11,
    fontSizeValue: String(options.fontSize ?? 11),
    fontSizeFocused: false,
    bold: options.bold ?? false,
    italic: options.italic ?? false,
    underline: options.underline ?? false,
    styleMenuOpen: false,
    requestedStyle: undefined,
  })
  const dispatchTrustedKey = fake.io.dispatchTrustedKey
  fake.io.dispatchTrustedKey = async (tabId, spec, mask) => {
    const toggle = { b: 'bold', i: 'italic', u: 'underline' }[spec.key.toLowerCase()]
    if (mask === 2 && toggle) {
      events.push(`key:${spec.key}:${mask}`)
      if (options[`${toggle}Mismatch`] !== true) state[toggle] = !state[toggle]
      return
    }
    if (mask === 2 && spec.key.toLowerCase() === 'a' && state.fontSizeFocused) {
      events.push(`key:${spec.key}:${mask}`)
      return
    }
    if (spec.key === 'Enter' && state.fontSizeFocused) {
      events.push(`key:${spec.key}:${mask}`)
      if (options.sizeCommitFails !== true) state.fontSize = Number(state.fontSizeValue)
      state.fontSizeFocused = false
      return
    }
    return dispatchTrustedKey(tabId, spec, mask)
  }
  const trustedClick = fake.io.trustedClick
  fake.io.trustedClick = async (tabId, x, y) => {
    if (x === 100) {
      events.push('click:styleControl')
      state.styleMenuOpen = true
      return
    }
    if (x === 101) {
      events.push('click:styleApply')
      if (options.styleMismatch !== true) state.paragraphStyle = state.requestedStyle
      if (options.styleResetsBold === true) state.bold = false
      state.styleMenuOpen = false
      return
    }
    if (x === 102) {
      events.push('click:fontSize')
      state.fontSizeFocused = options.sizeFocusFails !== true
      return
    }
    return trustedClick(tabId, x, y)
  }
  fake.io.insertTrustedText = async (_tabId, text) => {
    if (!state.fontSizeFocused) return
    events.push(`insert:${text}`)
    state.fontSizeValue = text
  }
  const runInTab = fake.io.runInTab
  fake.io.runInTab = async (tabId, func, [command, args]) => {
    if (command === 'format') {
      events.push('probe:format')
      const result = { ok: true }
      for (const attribute of args.attributes) {
        if (options.unknownState === attribute) return { ok: false, code: 'DOCS_FORMAT_STATE_UNKNOWN', message: `${attribute} state is unavailable` }
        if (attribute === 'paragraph_style') Object.assign(result, {
          paragraphStyle: state.paragraphStyle,
          paragraphStylePoint: { x: 100, y: 20 },
        })
        else if (attribute === 'font_size') Object.assign(result, {
          fontSize: state.fontSize,
          fontSizeValue: state.fontSizeValue,
          fontSizeFocused: state.fontSizeFocused,
          fontSizePoint: { x: 102, y: 20 },
          ...args.fontSizeClick && !state.fontSizeFocused ? { focusDiagnostic: { active: 'iframe', hitAtClick: 'div' } } : {},
        })
        else if (attribute === 'font') result.font = state.toolbar
        else result[attribute] = state[attribute]
      }
      return result
    }
    if (command === 'formatStyleMenu') {
      events.push('probe:formatStyleMenu')
      state.requestedStyle = args.style
      return { ok: true, open: state.styleMenuOpen, point: state.styleMenuOpen ? { x: 101, y: 20 } : undefined }
    }
    return runInTab(tabId, func, [command, args])
  }
  return fake
}

async function runFormatDocs(fake, overrides = {}) {
  return docsFormat({}, { action: 'format', text: 'needle', bold: true, ...overrides }, fake.io)
}

test('Docs format combines six attributes in order with one Find and one final view', async () => {
  const fake = fakeFormatDocs({ italic: true, requestedFont: 'Syne' })
  const result = await runFormatDocs(fake, {
    paragraph_style: 'Title',
    font_size: 28,
    bold: true,
    italic: false,
    underline: true,
    font: 'Syne',
  })
  assert.equal(result.docs.action, 'format')
  assert.equal(result.docs.status, 'completed')
  assert.equal(result.docs.attributeCount, 6)
  assert.equal(result.docs.appliedCount, 6)
  assert.equal(result.docs.alreadyAppliedCount, 0)
  assert.equal(result.docs.results.length, 6)
  assert.equal(fake.state.paragraphStyle, 'Title')
  assert.equal(fake.state.fontSize, 28)
  assert.equal(fake.state.bold, true)
  assert.equal(fake.state.italic, false)
  assert.equal(fake.state.underline, true)
  assert.equal(fake.state.toolbar, 'Syne')
  const order = ['click:styleApply', 'insert:28', 'key:b:2', 'key:i:2', 'key:u:2', 'click:applyFont']
  const indices = order.map(event => fake.events.indexOf(event))
  assert.ok(indices.every(index => index >= 0))
  assert.deepEqual(indices, [...indices].sort((left, right) => left - right))
  assert.equal(fake.events.filter(event => event === 'key:f:2').length, 1)
  assert.equal(fake.snapshots(), 1)
})

test('Docs format skips every already-correct attribute without a formatting mutation', async () => {
  const fake = fakeFormatDocs({
    paragraphStyle: 'Title', fontSize: 28, bold: true, italic: false, underline: true,
    toolbar: 'Syne', requestedFont: 'Syne',
  })
  const result = await runFormatDocs(fake, {
    paragraph_style: 'Title', font_size: 28, bold: true, italic: false, underline: true, font: 'Syne',
  })
  assert.equal(result.docs.status, 'already_applied')
  assert.equal(result.docs.appliedCount, 0)
  assert.equal(result.docs.alreadyAppliedCount, 6)
  assert.equal(fake.events.some(event => event.startsWith('click:')), false)
  assert.equal(fake.events.some(event => /^key:[biu]:2$/u.test(event)), false)
  assert.equal(fake.snapshots(), 1)
})

test('Docs format rereads desired states after paragraph style changes them', async () => {
  const fake = fakeFormatDocs({ bold: true, styleResetsBold: true })
  const result = await runFormatDocs(fake, { paragraph_style: 'Title', bold: true })
  assert.equal(result.docs.status, 'completed')
  assert.equal(result.docs.appliedCount, 2)
  assert.equal(fake.state.bold, true)
  assert.equal(fake.events.filter(event => event === 'key:b:2').length, 1)
  assert.equal(fake.snapshots(), 1)
})

test('Docs format can explicitly turn bold off', async () => {
  const fake = fakeFormatDocs({ bold: true })
  const result = await runFormatDocs(fake, { bold: false })
  assert.equal(result.docs.status, 'completed')
  assert.deepEqual(result.docs.results, [{ attribute: 'bold', value: false, status: 'applied', verifiedBy: 'toolbar-pressed' }])
  assert.equal(fake.state.bold, false)
  assert.equal(fake.events.filter(event => event === 'key:b:2').length, 1)
})

test('Docs format rejects missing and duplicate text before formatting', async () => {
  for (const matches of [0, 2]) {
    const fake = fakeFormatDocs({ matches })
    await assert.rejects(runFormatDocs(fake), error => error.code === 'DOCS_MATCH_NOT_UNIQUE' && error.stage === 'find-match')
    assert.equal(fake.events.some(event => event === 'click:styleControl' || event === 'key:b:2'), false)
    assert.equal(fake.snapshots(), 0)
  }
})

test('Docs format never commits font size without verified field focus', async () => {
  const fake = fakeFormatDocs({ sizeFocusFails: true })
  fake.io.insertTrustedText = () => assert.fail('must not send text without proven field focus')
  await assert.rejects(runFormatDocs(fake, { bold: undefined, font_size: 100 }), error => (
    error.code === 'DOCS_WAIT_TIMEOUT' && error.stage === 'format-size-focus' && error.message.includes('font_size is unverified')
    && error.message.includes('"active":"iframe","hitAtClick":"div"') && !error.message.includes('match=unknown')
  ))
  assert.equal(fake.events.filter(event => event === 'click:fontSize').length, 1)
  assert.equal(fake.events.includes('key:a:2'), false)
  assert.equal(fake.events.some(event => event.startsWith('insert:')), false)
  assert.equal(fake.events.includes('key:Enter:0'), false)
  assert.equal(fake.state.fontSize, 11)
  assert.equal(fake.snapshots(), 0)
})

test('Docs format reports verified earlier changes when a missing font stops the compound request', async () => {
  const fake = fakeFormatDocs({ installed: ['Arial'], allFonts: ['Arial'], requestedFont: 'Missing Sans' })
  const result = await runFormatDocs(fake, { bold: true, font: 'Missing Sans' })
  assert.equal(result.docs.status, 'partial')
  assert.equal(result.docs.appliedCount, 1)
  assert.equal(result.docs.failure.attribute, 'font')
  assert.equal(result.docs.failure.code, 'DOCS_FONT_MISSING')
  assert.deepEqual(result.docs.results.map(result => [result.attribute, result.status]), [['bold', 'applied'], ['font', 'font_missing']])
  assert.equal(fake.state.bold, true)
  assert.equal(fake.state.toolbar, 'Arial')
  assert.equal(fake.events.includes('key:Delete:0'), false)
  assert.equal(fake.snapshots(), 1)
})

test('Docs format stops later attributes after a verification failure and names prior changes', async () => {
  const fake = fakeFormatDocs({ underlineMismatch: true })
  await assert.rejects(
    runFormatDocs(fake, { bold: true, underline: true, italic: true, font: 'Syne' }),
    error => error.code === 'DOCS_FORMAT_MISMATCH' && error.stage === 'format-underline-verify'
      && error.failedAttribute === 'underline'
      && error.priorResults.length === 2
      && error.priorResults.every((result, index) => result.attribute === ['bold', 'italic'][index] && result.status === 'applied')
      && error.message.includes('bold=true (applied)') && error.message.includes('underline is unverified'),
  )
  assert.equal(fake.state.bold, true)
  assert.equal(fake.events.includes('click:applyFont'), false)
  assert.equal(fake.snapshots(), 0)
})

test('Docs format stops on a stale tab before changing the selection or formatting', async () => {
  const fake = fakeFormatDocs({ staleAfter: 2 })
  await assert.rejects(runFormatDocs(fake), error => error.code === 'DOCS_STALE_TAB' && error.stage === 'find-query')
  assert.equal(fake.events.some(event => event.startsWith('setFind:')), false)
  assert.equal(fake.events.includes('key:b:2'), false)
  assert.equal(fake.snapshots(), 0)
})

test('Docs format validates every argument before using the tab', async () => {
  const fake = fakeFormatDocs()
  const rejected = [
    [{ bold: undefined }, 'DOCS_BAD_DOCS_FORMAT'],
    [{ font_size: 0 }, 'DOCS_BAD_DOCS_FONT_SIZE'],
    [{ font_size: 401 }, 'DOCS_BAD_DOCS_FONT_SIZE'],
    [{ font_size: 1.5 }, 'DOCS_BAD_DOCS_FONT_SIZE'],
    [{ paragraph_style: 'Huge' }, 'DOCS_BAD_DOCS_PARAGRAPH_STYLE'],
    [{ bold: 'yes' }, 'DOCS_BAD_DOCS_FORMAT'],
    [{ font: ' ' }, 'DOCS_BAD_DOCS_FONT'],
    [{ surprise: true }, 'DOCS_BAD_DOCS_FORMAT'],
  ]
  for (const [overrides, code] of rejected) {
    await assert.rejects(runFormatDocs(fake, overrides), error => error.code === code)
  }
  assert.equal(fake.events.length, 0)
  assert.equal(fake.snapshots(), 0)
})

function fakeSelectDocs(options = {}) {
  const paragraphs = options.paragraphs ?? ['needle']
  const state = {
    document: options.document ?? paragraphs.join('\n'),
    documentFocused: options.documentFocused ?? true,
    findOpen: false,
    findFocused: false,
    findValue: '',
    current: 0,
  }
  const events = []
  let snapshots = 0
  let currentChecks = 0
  let now = 1_000
  const tab = { id: 7, url: DOCS_URL }
  const occurrences = value => {
    const source = state.document.toLowerCase()
    const wanted = String(value).toLowerCase()
    if (!wanted) return 0
    let count = 0
    for (let index = source.indexOf(wanted); index >= 0; index = source.indexOf(wanted, index + wanted.length)) count += 1
    return count
  }
  const total = value => options.nativeTotals?.[value] ?? occurrences(value)
  const find = () => {
    const count = total(state.findValue)
    const current = count ? state.current : 0
    return {
      ok: true,
      open: state.findOpen,
      enabled: true,
      focused: state.findOpen && state.findFocused,
      value: state.findValue,
      match: { current, total: count, text: `${current} of ${count}` },
    }
  }
  const exported = options.exportHtml ?? `<html><body>${paragraphs.map(text => `<p>${String(text)
    .replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;')}</p>`).join('')}</body></html>`
  const io = {
    now: () => now,
    sleep: async ms => { now += ms },
    getWindowId: async () => 1,
    getActiveTab: async () => ({ ...tab }),
    getTab: async () => {
      currentChecks += 1
      return options.staleAfter === currentChecks ? { ...tab, url: 'https://example.com/stale' } : { ...tab }
    },
    fetchExport: async () => {
      events.push('export:html')
      return exported
    },
    withDebugger: async (_tabId, fn) => fn(),
    dispatchTrustedKey: async (_tabId, spec, mask) => {
      events.push(`key:${spec.key}:${mask}`)
      if (spec.key.toLowerCase() === 'f' && mask === 2) {
        if (options.requireDocumentFocus && !state.documentFocused) return
        if (options.firstFindIgnored && !state.firstFindIgnoredDone) {
          state.firstFindIgnoredDone = true
          return
        }
        state.findOpen = true
        state.findFocused = !options.focusFails
        state.findValue = ''
        state.current = 0
      } else if (spec.key === 'Escape') {
        state.findOpen = false
        state.findFocused = false
      } else if (spec.key === 'Enter' && state.findOpen) {
        if (options.focusLossAfterKey) state.findFocused = false
        if (options.queryDriftAfterKey) state.findValue = 'drift'
        if (options.totalChangeAfterKey) state.document += ' needle'
        const count = total(state.findValue)
        if (!count) state.current = 0
        else if (!options.navigationStalls) {
          state.current = mask === 8 ? (state.current - 2 + count) % count + 1 : state.current % count + 1
        }
      }
    },
    runInTab: async (_tabId, _func, [command, args]) => {
      events.push(`probe:${command}`)
      if (command === 'find') return find()
      if (command === 'setFind') {
        state.findValue = args.value
        const count = total(args.value)
        state.current = count ? Math.min(options.initialCurrent ?? 1, count) : 0
        events.push(`setFind:${args.value}`)
        return { ok: true, readback: true, value: state.findValue }
      }
      if (command === 'documentContent') return { ok: true, present: true, focused: state.documentFocused }
      if (command === 'focusDocument') {
        state.documentFocused = true
        return { ok: true, focused: true }
      }
      throw new Error(`unexpected probe ${command}`)
    },
    snapshot: async () => {
      snapshots += 1
      return { op: 'snapshot', view: 'full' }
    },
  }
  return { io, state, events, snapshots: () => snapshots }
}

async function runSelectDocs(fake, overrides = {}) {
  return docsSelectText({}, { action: 'select_text', text: 'needle', ...overrides }, fake.io)
}

test('Docs select_text selects one unique match and returns only Find evidence', async () => {
  const fake = fakeSelectDocs()
  const result = await runSelectDocs(fake)
  assert.deepEqual(result, {
    op: 'docs',
    docs: {
      action: 'select_text',
      status: 'selected',
      scope: 'text',
      text: 'needle',
      occurrence: 1,
      current: 1,
      matchCount: 1,
      verifiedBy: 'find-counter',
      findFocused: true,
    },
  })
  assert.equal(fake.state.findOpen, false)
  assert.equal(fake.events.includes('export:html'), false)
  assert.equal(fake.snapshots(), 0)
})

test('Docs select_text reuses an already focused Find field without replaying its opening shortcut', async () => {
  const fake = fakeSelectDocs()
  fake.state.findOpen = true
  fake.state.findFocused = true
  fake.state.findValue = 'previous query'
  const result = await runSelectDocs(fake)
  assert.equal(result.docs.status, 'selected')
  assert.equal(fake.events.includes('key:f:2'), false)
  assert.equal(fake.events.includes('setFind:needle'), true)
  assert.equal(fake.state.findOpen, false)
})

test('Docs select_text still establishes Find focus before changing an unfocused retained query', async () => {
  const fake = fakeSelectDocs()
  fake.state.findOpen = true
  fake.state.findFocused = false
  fake.state.findValue = 'previous query'
  const result = await runSelectDocs(fake)
  assert.equal(result.docs.status, 'selected')
  assert.ok(fake.events.indexOf('key:f:2') < fake.events.indexOf('setFind:needle'))
})

test('Docs select_text resolves first, last, and nth with bounded wraparound navigation', async () => {
  const cases = [
    { initialCurrent: 3, occurrence: 'first', expected: 1, key: 'key:Enter:0' },
    { initialCurrent: 1, occurrence: 'last', expected: 3, key: 'key:Enter:8' },
    { initialCurrent: 1, occurrence: 2, expected: 2, key: 'key:Enter:0' },
  ]
  for (const item of cases) {
    const fake = fakeSelectDocs({ document: 'needle one needle two needle', initialCurrent: item.initialCurrent })
    const result = await runSelectDocs(fake, { occurrence: item.occurrence })
    assert.equal(result.docs.occurrence, item.expected)
    assert.equal(result.docs.current, item.expected)
    assert.equal(result.docs.matchCount, 3)
    const navigation = fake.events.filter(event => event === 'key:Enter:0' || event === 'key:Enter:8')
    assert.deepEqual(navigation, [item.key])
    assert.equal(fake.events.at(-1), 'probe:documentContent')
    assert.equal(fake.state.findOpen, false)
    assert.equal(fake.snapshots(), 0)
  }
})

test('Docs select_text rejects duplicates, zero matches, and out-of-range ordinals without fallback', async () => {
  const cases = [
    { document: 'needle needle', occurrence: undefined, code: 'DOCS_MATCH_NOT_UNIQUE' },
    { document: 'nothing here', occurrence: undefined, code: 'DOCS_MATCH_NOT_UNIQUE' },
    { document: 'nothing here', occurrence: 'first', code: 'DOCS_MATCH_OUT_OF_RANGE' },
    { document: 'needle one needle two needle', occurrence: 4, code: 'DOCS_MATCH_OUT_OF_RANGE' },
  ]
  for (const item of cases) {
    const fake = fakeSelectDocs({ document: item.document })
    await assert.rejects(runSelectDocs(fake, { occurrence: item.occurrence }), error => error.code === item.code)
    assert.equal(fake.events.includes('key:Escape:0'), false)
    assert.equal(fake.events.some(event => event === 'key:Enter:0' || event === 'key:Enter:8'), false)
    assert.equal(fake.state.findOpen, true)
    assert.equal(fake.snapshots(), 0)
  }
})

test('Docs select_text requires Find focus before filling the query', async () => {
  const fake = fakeSelectDocs({ focusFails: true })
  await assert.rejects(runSelectDocs(fake), error => error.code === 'DOCS_WAIT_TIMEOUT' && error.stage === 'open-find')
  assert.equal(fake.events.some(event => event.startsWith('setFind:')), false)
  assert.equal(fake.events.includes('key:Escape:0'), false)
  assert.equal(fake.snapshots(), 0)
})

test('Docs select_text refocuses Document content before Ctrl+F when focus sits in a comment card and retries once if Find stays closed', async () => {
  const unfocused = fakeSelectDocs({ documentFocused: false, requireDocumentFocus: true })
  const res1 = await runSelectDocs(unfocused)
  assert.equal(res1.docs.status, 'selected')
  assert.equal(unfocused.events.includes('probe:focusDocument'), true)
  assert.ok(unfocused.events.indexOf('probe:focusDocument') < unfocused.events.indexOf('key:f:2'))

  const delayed = fakeSelectDocs({ firstFindIgnored: true })
  const res2 = await runSelectDocs(delayed)
  assert.equal(res2.docs.status, 'selected')
  assert.equal(delayed.events.filter(event => event === 'key:f:2').length, 2)
})

test('Docs select_text stops after focus, query, current, or total drift during navigation', async () => {
  const options = [{ focusLossAfterKey: true }, { queryDriftAfterKey: true }, { navigationStalls: true }, { totalChangeAfterKey: true }]
  for (const option of options) {
    const fake = fakeSelectDocs({ document: 'needle one needle two needle', ...option })
    await assert.rejects(runSelectDocs(fake, { occurrence: 2 }), error => (
      error.code === 'DOCS_WAIT_TIMEOUT' && error.stage === 'find-navigate'
    ))
    const navigation = fake.events.filter(event => event === 'key:Enter:0' || event === 'key:Enter:8')
    assert.equal(navigation.length, 1)
    assert.equal(fake.events.includes('key:Escape:0'), false)
    assert.equal(fake.state.findOpen, true)
    assert.equal(fake.snapshots(), 0)
  }
})

test('Docs select_text maps a case-insensitive anchor to the computed full-paragraph occurrence', async () => {
  const fake = fakeSelectDocs({ paragraphs: ['Same Needle', 'other', 'same needle'] })
  const result = await runSelectDocs(fake, { text: 'NEEDLE', occurrence: 2, scope: 'paragraph' })
  assert.deepEqual(result.docs, {
    action: 'select_text',
    status: 'selected',
    scope: 'paragraph',
    text: 'same needle',
    occurrence: 2,
    current: 2,
    matchCount: 2,
    verifiedBy: 'find-counter',
    findFocused: true,
    anchorText: 'NEEDLE',
    paragraphIndex: 3,
  })
  assert.deepEqual(fake.events.filter(event => event.startsWith('setFind:')), ['setFind:NEEDLE', 'setFind:same needle'])
  assert.deepEqual(fake.events.filter(event => event === 'key:Enter:0' || event === 'key:Enter:8'), ['key:Enter:0'])
  assert.equal(fake.events.filter(event => event === 'export:html').length, 1)
  assert.equal(fake.snapshots(), 0)
})

test('Docs select_text paragraph mapping uses literal non-overlapping occurrences', async () => {
  const fake = fakeSelectDocs({ paragraphs: ['aaaa'] })
  const result = await runSelectDocs(fake, { text: 'aa', occurrence: 2, scope: 'paragraph' })
  assert.equal(result.docs.text, 'aaaa')
  assert.equal(result.docs.occurrence, 1)
  assert.equal(result.docs.anchorText, 'aa')
  assert.equal(fake.events.some(event => event === 'key:Enter:0' || event === 'key:Enter:8'), false)
  assert.equal(fake.snapshots(), 0)
})

test('Docs select_text paragraph mode fails closed for ambiguity and unmappable exports', async () => {
  const longParagraph = `${'x'.repeat(1001)} needle`
  const cases = [
    {
      options: { paragraphs: ['needle', 'needle'] }, args: { scope: 'paragraph' }, code: 'DOCS_MATCH_NOT_UNIQUE',
    },
    {
      options: { paragraphs: [], document: 'needle', exportHtml: '<table><tr><td><p>needle</p></td></tr></table>' },
      args: { scope: 'paragraph' }, code: 'DOCS_PARAGRAPH_UNMAPPABLE',
    },
    {
      options: { document: 'before\nneedle after', exportHtml: '<p>before<br>needle after</p>' },
      args: { scope: 'paragraph' }, code: 'DOCS_PARAGRAPH_UNMAPPABLE',
    },
    {
      options: { paragraphs: [longParagraph] }, args: { scope: 'paragraph' }, code: 'DOCS_PARAGRAPH_UNMAPPABLE',
    },
    {
      options: { paragraphs: ['needle'], document: 'needle needle' }, args: { scope: 'paragraph' }, code: 'DOCS_EXPORT_COUNT_MISMATCH',
    },
    {
      options: { paragraphs: ['same needle'], nativeTotals: { needle: 1, 'same needle': 2 } },
      args: { scope: 'paragraph' }, code: 'DOCS_EXPORT_COUNT_MISMATCH',
    },
  ]
  for (const item of cases) {
    const fake = fakeSelectDocs(item.options)
    await assert.rejects(runSelectDocs(fake, item.args), error => error.code === item.code)
    assert.equal(fake.events.includes('key:Escape:0'), false)
    assert.equal(fake.events.some(event => event === 'key:Enter:0' || event === 'key:Enter:8'), false)
    assert.equal(fake.state.findOpen, true)
    assert.equal(fake.snapshots(), 0)
  }
})

test('Docs select_text refuses an ordinal whose copies span the page header and the body before Find opens', async () => {
  // Live shape 2026-12-01: the page header repeats the document title. Native
  // Find walks the body before the header while the export lists the header
  // first, so no ordinal can name the copy the model read in the outline.
  const exportHtml = '<div><p>needle</p></div><p>needle</p>'
  const text = fakeSelectDocs({ paragraphs: ['needle', 'needle'], exportHtml })
  await assert.rejects(runSelectDocs(text, { occurrence: 2 }), error => (
    error.code === 'DOCS_SELECT_REGION_AMBIGUOUS' && error.stage === 'select-text'
      && JSON.stringify(error.regions) === '{"header":1,"body":1}' && error.matchCount === 2
      && error.mutationPossible === false
  ))
  assert.equal(text.events.some(event => event.startsWith('key:')), false)
  assert.equal(text.state.findOpen, false)
  assert.equal(text.snapshots(), 0)

  const paragraph = fakeSelectDocs({ paragraphs: ['needle', 'needle'], exportHtml })
  await assert.rejects(runSelectDocs(paragraph, { occurrence: 2, scope: 'paragraph' }), error => (
    error.code === 'DOCS_PARAGRAPH_REGION_AMBIGUOUS' && error.stage === 'select-paragraph-map' && error.mutationPossible === false
  ))
  assert.equal(paragraph.events.some(event => event.startsWith('key:')), false)
  assert.equal(paragraph.state.findOpen, false)

  // Copies inside one region keep resolving by ordinal, and a select without
  // an ordinal still never reads the export.
  const sameRegion = fakeSelectDocs({ paragraphs: ['needle one', 'needle two'], document: 'needle one needle two' })
  const result = await runSelectDocs(sameRegion, { occurrence: 2 })
  assert.equal(result.docs.occurrence, 2)
  assert.equal(sameRegion.events.filter(event => event === 'export:html').length, 1)
  const plain = fakeSelectDocs()
  await runSelectDocs(plain)
  assert.equal(plain.events.includes('export:html'), false)
})

test('Docs select_text stops on a stale tab before filling the query', async () => {
  const fake = fakeSelectDocs({ staleAfter: 2 })
  await assert.rejects(runSelectDocs(fake), error => error.code === 'DOCS_STALE_TAB' && error.stage === 'find-query')
  assert.equal(fake.events.some(event => event.startsWith('setFind:')), false)
  assert.equal(fake.snapshots(), 0)
})

test('Docs select_text validates every argument before using the tab', async () => {
  const fake = fakeSelectDocs()
  const rejected = [
    [{ action: 'format' }, 'DOCS_BAD_DOCS_ACTION'],
    [{ text: ' ' }, 'DOCS_BAD_DOCS_TEXT'],
    [{ text: 'x'.repeat(1001) }, 'DOCS_BAD_DOCS_TEXT'],
    [{ occurrence: 'all' }, 'DOCS_BAD_DOCS_OCCURRENCE'],
    [{ occurrence: 0 }, 'DOCS_BAD_DOCS_OCCURRENCE'],
    [{ occurrence: -1 }, 'DOCS_BAD_DOCS_OCCURRENCE'],
    [{ occurrence: 1.5 }, 'DOCS_BAD_DOCS_OCCURRENCE'],
    [{ occurrence: '1' }, 'DOCS_BAD_DOCS_OCCURRENCE'],
    [{ scope: 'all' }, 'DOCS_BAD_DOCS_SCOPE'],
    [{ scope: 'paragraph', text: 'two\nlines' }, 'DOCS_BAD_DOCS_TEXT'],
    [{ surprise: true }, 'DOCS_BAD_DOCS_SELECT'],
  ]
  for (const [overrides, code] of rejected) {
    await assert.rejects(runSelectDocs(fake, overrides), error => error.code === code)
  }
  assert.equal(fake.events.length, 0)
  assert.equal(fake.snapshots(), 0)
})

const FORMAT_MANY_NORMAL = {
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  font: 'Arial',
  fontSize: 11,
  color: '#000000',
  highlight: 'none',
}
const FORMAT_MANY_MARKS = ['bold', 'italic', 'underline', 'strike', 'font', 'fontSize', 'color', 'highlight']
const formatManyRun = (text, marks = {}) => ({ text, ...FORMAT_MANY_NORMAL, ...marks })
const formatManyPara = (text, style = 'P', marks = {}) => ({
  kind: 'para', style, text, runs: text ? [formatManyRun(text, marks)] : [],
})
const formatManyEscape = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const formatManyStyle = marks => [
  `font-weight:${marks.bold ? 700 : 400}`,
  `font-style:${marks.italic ? 'italic' : 'normal'}`,
  marks.underline ? 'text-decoration:underline' : marks.strike ? 'text-decoration:line-through' : 'text-decoration:none',
  `font-family:'${marks.font}'`,
  `font-size:${marks.fontSize}pt`,
  `color:${marks.color}`,
  `background-color:${marks.highlight === 'none' ? 'transparent' : marks.highlight}`,
].join(';')

function formatManyHtml(blocks) {
  const body = []
  for (let index = 0; index < blocks.length;) {
    const block = blocks[index]
    if (block.kind === 'pagebreak') {
      body.push('<hr style="page-break-before:always">')
      index += 1
      continue
    }
    if (block.kind === 'image') {
      body.push('<img src="image.png">')
      index += 1
      continue
    }
    if (block.kind === 'hr') {
      body.push('<hr>')
      index += 1
      continue
    }
    const spans = current => current.runs.map(run => `<span style="${formatManyStyle(run)}">${formatManyEscape(run.text).replaceAll('\n', '<br>')}</span>`).join('')
    if (block.style !== 'LI') {
      const tag = ['P', 'TITLE', 'SUBTITLE'].includes(block.style) ? 'p' : block.style.toLowerCase()
      const className = block.style === 'TITLE' ? ' class="title"' : block.style === 'SUBTITLE' ? ' class="subtitle"' : ''
      body.push(`<${tag}${className}>${spans(block)}</${tag}>`)
      index += 1
      continue
    }
    const ordered = block.ordered === true
    const checklist = block.checklist === true
    const start = block.number ?? 1
    const items = []
    while (index < blocks.length && blocks[index].style === 'LI'
      && (blocks[index].ordered === true) === ordered && (blocks[index].checklist === true) === checklist) {
      const current = blocks[index]
      const checkbox = checklist ? `<input type="checkbox"${current.checked ? ' checked="checked"' : ''}>` : ''
      items.push(`<li class="lst-test-${current.listLevel ?? 0}">${checkbox}${spans(current)}</li>`)
      index += 1
    }
    body.push(`<${ordered ? 'ol' : 'ul'}${ordered && start !== 1 ? ` start="${start}"` : ''}>${items.join('')}</${ordered ? 'ol' : 'ul'}>`)
  }
  return `<html><body>${body.join('')}</body></html>`
}

function fakeFormatManyDocs(options = {}) {
  const initialBlocks = structuredClone(options.blocks ?? [formatManyPara('alpha'), formatManyPara('sentinel')])
  const baselineHtml = formatManyHtml(initialBlocks)
  const state = {
    blocks: structuredClone(initialBlocks),
    documentFocused: options.documentFocused ?? true,
    findOpen: false,
    findFocused: false,
    findValue: '',
    current: 0,
    selection: undefined,
    selectionVisibleAt: 0,
    escapes: 0,
    staleFindPending: false,
    styleMenuOpen: false,
    requestedStyle: undefined,
    fontSizeFocused: false,
    fontSizeValue: '11',
    requestedFont: undefined,
    menuOpen: false,
    dialogOpen: false,
    searchValue: '',
    checked: false,
    colorTarget: 'color',
    colorMenuOpen: false,
    highlightMenuOpen: false,
    colorDialogOpen: false,
    hexFocused: false,
    hexValue: '',
  }
  const events = []
  const exports = []
  let snapshots = 0
  let tabAccess = 0
  let tabChecks = 0
  let collateralApplied = false
  let now = 1_000
  const tab = { id: 7, url: DOCS_URL }
  const matches = text => {
    const found = []
    const wanted = String(text).toLowerCase()
    if (!wanted) return found
    for (const [blockIndex, block] of state.blocks.entries()) {
      if (block.kind !== 'para') continue
      const source = block.text.toLowerCase()
      for (let start = source.indexOf(wanted); start >= 0; start = source.indexOf(wanted, start + wanted.length)) {
        found.push({ blockIndex, start, end: start + wanted.length })
      }
    }
    return found
  }
  const nativeTotal = () => options.nativeTotals?.[state.findValue] ?? matches(state.findValue).length
  const selectCurrent = () => {
    const currentMatches = matches(state.findValue)
    state.selection = currentMatches[state.current - 1]
  }
  const find = () => {
    // Model the transient stale counter: the first probe after a query change
    // can still show the previous query's "0 of 0" while value shows the new text.
    if (state.staleFindPending) {
      state.staleFindPending = false
      return { ok: true, open: state.findOpen, enabled: true, focused: state.findOpen && state.findFocused, value: state.findValue, match: { current: 0, total: 0, text: '0 of 0' } }
    }
    const total = nativeTotal()
    return {
      ok: true,
      open: state.findOpen,
      enabled: true,
      focused: state.findOpen && state.findFocused,
      value: state.findValue,
      match: { current: total ? state.current : 0, total, text: `${total ? state.current : 0} of ${total}` },
    }
  }
  const selectedBlock = () => state.blocks[state.selection?.blockIndex]
  const selectedMarks = () => {
    const block = selectedBlock()
    if (!block || !state.selection) return FORMAT_MANY_NORMAL
    let offset = 0
    for (const run of block.runs) {
      if (state.selection.start >= offset && state.selection.start < offset + run.text.length) return run
      offset += run.text.length
    }
    return FORMAT_MANY_NORMAL
  }
  const styleName = code => ({ P: 'Normal text', TITLE: 'Title', SUBTITLE: 'Subtitle' })[code] ?? code?.replace(/^H/u, 'Heading ')
  const styleCode = name => ({ 'Normal text': 'P', Title: 'TITLE', Subtitle: 'SUBTITLE' })[name] ?? `H${name.slice(-1)}`
  const currentAttribute = attribute => {
    if (attribute === 'paragraph_style') return styleName(selectedBlock()?.style)
    if (attribute === 'font_size') return selectedMarks().fontSize
    return selectedMarks()[attribute]
  }
  const mutateSelection = (attribute, value) => {
    const block = selectedBlock()
    if (!block || !state.selection) throw new Error(`No selection for ${attribute}`)
    const field = attribute === 'font_size' ? 'fontSize' : attribute
    const characters = []
    for (const run of block.runs) {
      for (let offset = 0; offset < run.text.length; offset += 1) {
        characters.push({ text: run.text[offset], marks: Object.fromEntries(FORMAT_MANY_MARKS.map(key => [key, run[key]])) })
      }
    }
    for (let offset = state.selection.start; offset < state.selection.end; offset += 1) characters[offset].marks[field] = value
    const runs = []
    for (const character of characters) {
      const previous = runs.at(-1)
      if (previous && FORMAT_MANY_MARKS.every(key => previous[key] === character.marks[key])) previous.text += character.text
      else runs.push({ text: character.text, ...character.marks })
    }
    block.runs = runs
    events.push(`mutate:${attribute}:${String(value)}`)
    options.onMutate?.(attribute, value, state)
  }
  const io = {
    now: () => now,
    sleep: async ms => { now += ms },
    getWindowId: async () => { tabAccess += 1; return 1 },
    getActiveTab: async () => { tabAccess += 1; return { ...tab } },
    getTab: async () => {
      tabChecks += 1
      return options.staleAfter === tabChecks ? { ...tab, url: 'https://example.com/stale' } : { ...tab }
    },
    fetchExport: async () => {
      exports.push(exports.length === 0 ? 'baseline' : 'verify')
      events.push('export:html')
      if (options.exportError) throw options.exportError
      if (options.collateralOnVerify && exports.length > 1 && !collateralApplied) {
        collateralApplied = true
        const sentinel = state.blocks.find(block => block.text === 'sentinel')
        sentinel.runs = [formatManyRun('sentinel', { bold: true })]
      }
      if (exports.length > 1 && exports.length - 1 <= (options.staleVerifyReads ?? 0)) return baselineHtml
      return formatManyHtml(state.blocks)
    },
    withDebugger: async (_tabId, fn) => fn(),
    dispatchTrustedKey: async (_tabId, spec, mask) => {
      events.push(`key:${spec.key}:${mask}`)
      const key = spec.key.toLowerCase()
      if (key === 'f' && mask === 2) {
        state.findOpen = true
        state.findFocused = true
        state.findValue = ''
        state.current = 0
        state.selection = undefined
        return
      }
      if (spec.key === 'Escape') {
        state.findOpen = false
        state.findFocused = false
        state.escapes += 1
        // Model the real async restore: the match becomes the document
        // selection only some time after the bar closes (Q1 lag).
        const lag = state.escapes === 1 ? options.selectionLagMs ?? 0 : options.selectionRetryLagMs ?? options.selectionLagMs ?? 0
        state.selectionVisibleAt = options.selectionNeverRestores ? Infinity : now + lag
        return
      }
      if (spec.key === 'Enter' && state.findOpen) {
        const total = nativeTotal()
        state.current = mask === 8 ? (state.current - 2 + total) % total + 1 : state.current % total + 1
        selectCurrent()
        return
      }
      if (spec.key === 'Enter' && state.hexFocused) {
        mutateSelection(state.colorTarget, options.staleColorOnEnter ? '#ff0000' : state.hexValue)
        state.hexFocused = false
        state.colorDialogOpen = false
        return
      }
      if (spec.key === 'Enter' && state.fontSizeFocused) {
        mutateSelection('font_size', Number(state.fontSizeValue))
        state.fontSizeFocused = false
        return
      }
      const toggle = { b: 'bold', i: 'italic', u: 'underline' }[key]
      if (mask === 2 && toggle) mutateSelection(toggle, !currentAttribute(toggle))
    },
    insertTrustedText: async (_tabId, text) => {
      if (state.hexFocused) {
        state.hexValue = text
        events.push(`hex:${text}`)
      } else if (state.fontSizeFocused) {
        state.fontSizeValue = text
        events.push(`insert:${text}`)
      }
    },
    trustedClick: async (_tabId, x) => {
      events.push(`click:${x}`)
      if (x === 1) state.menuOpen = true
      else if (x === 2) mutateSelection('font', state.requestedFont)
      else if (x === 3) state.dialogOpen = true
      else if (x === 4) state.checked = true
      else if (x === 5) state.dialogOpen = false
      else if (x === 6) state.dialogOpen = false
      else if (x === 10) state.colorMenuOpen = true
      else if (x === 11) state.highlightMenuOpen = true
      else if (x === 12) {
        state.colorDialogOpen = true
        state.colorMenuOpen = false
        state.highlightMenuOpen = false
      } else if (x === 13) {
        mutateSelection('highlight', 'none')
        state.highlightMenuOpen = false
      } else if (x === 14) state.hexFocused = true
      else if (x === 16) {
        mutateSelection(state.colorTarget, state.hexValue)
        state.hexFocused = false
        state.colorDialogOpen = false
      } else if (x === 100) state.styleMenuOpen = true
      else if (x === 101) {
        selectedBlock().style = styleCode(state.requestedStyle)
        state.styleMenuOpen = false
        events.push(`mutate:paragraph_style:${state.requestedStyle}`)
      } else if (x === 102) state.fontSizeFocused = true
    },
    runInTab: async (_tabId, _func, [command, args]) => {
      events.push(`probe:${command}`)
      if (command === 'find') return find()
      if (command === 'setFind') {
        if (options.staleFirstFindProbe) state.staleFindPending = true
        state.findValue = args.value
        const count = nativeTotal()
        state.current = count ? Math.min(options.initialCurrent ?? 1, count) : 0
        selectCurrent()
        events.push(`setFind:${args.value}`)
        return { ok: true, readback: true, value: state.findValue }
      }
      if (command === 'documentContent') return { ok: true, present: true, focused: true }
      if (command === 'documentSelection') {
        const block = state.blocks[state.selection?.blockIndex]
        const visible = Boolean(state.selection) && now >= state.selectionVisibleAt
        const rawText = visible && block ? block.text.slice(state.selection.start, state.selection.end) : ''
        const text = typeof options.transformDocumentSelection === 'function' && visible
          ? options.transformDocumentSelection(rawText)
          : rawText
        return { ok: true, present: true, collapsed: !visible, text }
      }
      if (command === 'format') {
        const result = { ok: true }
        for (const attribute of args.attributes) {
          if (attribute === 'paragraph_style') Object.assign(result, {
            paragraphStyle: currentAttribute(attribute), paragraphStylePoint: { x: 100, y: 20 },
          })
          else if (attribute === 'font_size') Object.assign(result, {
            fontSize: currentAttribute(attribute),
            fontSizeValue: state.fontSizeValue,
            fontSizeFocused: state.fontSizeFocused,
            fontSizePoint: { x: 102, y: 20 },
          })
          else result[attribute] = currentAttribute(attribute)
        }
        return result
      }
      if (command === 'formatStyleMenu') {
        state.requestedStyle = args.style
        return { ok: true, open: state.styleMenuOpen, point: state.styleMenuOpen ? { x: 101, y: 20 } : undefined }
      }
      if (command === 'toolbar') return { ok: true, font: currentAttribute('font'), controlName: `Font list. ${currentAttribute('font')} selected.` }
      if (command === 'fontControl') return { ok: true, point: { x: 1, y: 20 } }
      if (command === 'fontMenu') {
        state.requestedFont = args.font
        const found = (options.installed ?? ['Arial', 'Syne', 'Roboto']).includes(args.font)
        return {
          ok: true,
          found,
          checked: found && currentAttribute('font') === args.font,
          point: found ? { x: 2, y: 20 } : undefined,
          moreFonts: { x: 3, y: 20 },
        }
      }
      if (command === 'setSearch') {
        state.searchValue = args.value
        return { ok: true, readback: true, value: state.searchValue }
      }
      if (command === 'fontDialog') {
        const found = (options.allFonts ?? options.installed ?? ['Arial', 'Syne', 'Roboto']).includes(args.font)
        return {
          ok: true,
          open: state.dialogOpen,
          searchEnabled: true,
          searchValue: state.searchValue,
          noFonts: state.searchValue === args.font && !found,
          applied: state.searchValue === args.font,
          signature: `${state.searchValue}:${found}:${state.checked}`,
          found,
          reachable: found,
          checked: found && state.checked,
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
      if (command === 'colorDialog') return {
        ok: true,
        open: state.colorDialogOpen,
        enabled: true,
        focused: state.hexFocused,
        value: state.hexValue,
        point: { x: 14, y: 20 },
        okPoint: state.colorDialogOpen ? { x: 16, y: 20 } : undefined,
      }
      throw new Error(`unexpected probe ${command}`)
    },
    snapshot: async () => {
      snapshots += 1
      return { op: 'snapshot', view: 'full', fakeSnapshot: snapshots }
    },
  }
  return {
    io,
    state,
    events,
    exports,
    snapshots: () => snapshots,
    tabAccess: () => tabAccess,
    advanceNow: ms => { now += ms },
  }
}

const runFormatManyDocs = (fake, edits) => docsFormatMany({}, { action: 'format_many', edits }, fake.io)

test('Docs format_many applies eight attributes with one baseline, final export, and compact result', async () => {
  const fake = fakeFormatManyDocs({
    staleColorOnEnter: true,
    blocks: [
      formatManyPara('Alpha beta Alpha'),
      formatManyPara('Second range', 'P', { highlight: '#ffff00' }),
      formatManyPara('sentinel'),
    ],
  })
  const result = await runFormatManyDocs(fake, [
    {
      text: 'Alpha', occurrence: 'last', paragraph_style: 'Heading 2', font_size: 28,
      bold: true, italic: true, underline: true, font: ' Syne ', color: '#A1B2C3', highlight: '#FFFF00',
    },
    { text: 'Second range', color: '#a1b2c3', highlight: 'none' },
  ])
  assert.equal(result.docs.action, 'format_many')
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(result.observed, 'changed')
  assert.equal(result.docs.editCount, 2)
  assert.equal(result.docs.attemptedCount, 2)
  assert.equal(result.docs.verifiedCount, 2)
  assert.equal(result.docs.appliedCount, 2)
  assert.equal(result.docs.remainingCount, 0)
  assert.equal(result.docs.verifiedBy, 'export')
  assert.equal(result.op, 'docs')
  assert.equal(result.view, 'none')
  assert.equal(result.screenshotSkipped, true)
  assert.deepEqual(result.capture, { status: 'skipped', reason: 'DOCS_EXPORT_VERIFIED' })
  assert.equal(result.tab.id, 7)
  assert.equal(result.tab.url, DOCS_URL)
  assert.equal(result.fakeSnapshot, undefined)
  assert.deepEqual(result.docs.results.map(edit => [edit.occurrence, edit.status]), [[2, 'completed'], [1, 'completed']])
  assert.equal(result.docs.results[0].results.length, 8)
  assert.ok(result.docs.results.every(edit => edit.results.every(attribute => attribute.verifiedBy === 'export')))
  assert.equal(fake.state.blocks[0].style, 'H2')
  assert.equal(fake.state.blocks[0].runs[0].bold, false)
  assert.deepEqual(fake.state.blocks[0].runs.at(-1), formatManyRun('Alpha', {
    font: 'Syne', fontSize: 28, bold: true, italic: true, underline: true, color: '#a1b2c3', highlight: '#ffff00',
  }))
  assert.equal(fake.state.blocks[1].runs[0].color, '#a1b2c3')
  assert.equal(fake.state.blocks[1].runs[0].highlight, 'none')
  assert.equal(fake.state.blocks[2].runs[0].bold, false)
  assert.equal(fake.events.filter(event => event === 'hex:#a1b2c3').length, 2)
  assert.equal(fake.exports.length, 2)
  assert.equal(fake.snapshots(), 0)
})

test('Docs format_many resolves first, nth, and last ordinal targets independently', async () => {
  const fake = fakeFormatManyDocs({ blocks: [formatManyPara('target target target')] })
  const result = await runFormatManyDocs(fake, [
    { text: 'target', occurrence: 'first', bold: true },
    { text: 'target', occurrence: 2, italic: true },
    { text: 'target', occurrence: 'last', underline: true },
  ])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.deepEqual(fake.state.blocks[0].runs.map(run => [run.text, run.bold, run.italic, run.underline]), [
    ['target', true, false, false], [' ', false, false, false],
    ['target', false, true, false], [' ', false, false, false],
    ['target', false, false, true],
  ])
  assert.deepEqual(result.docs.results.map(edit => edit.occurrence), [1, 2, 3])
  assert.equal(fake.events.filter(event => event === 'key:f:2').length, 3)
  assert.equal(fake.exports.length, 2)
})

test('Docs format_many keeps an all-already-applied batch on toolbar evidence without a final export', async () => {
  const fake = fakeFormatManyDocs({ blocks: [formatManyPara('alpha', 'P', { bold: true })] })
  const result = await runFormatManyDocs(fake, [{ text: 'alpha', bold: true }])
  assert.equal(result.docs.status, 'already_applied')
  assert.equal(result.docs.verifiedCount, 1)
  assert.equal(result.docs.appliedCount, 1)
  assert.equal(result.docs.alreadyAppliedCount, 1)
  assert.equal(result.docs.verifiedBy, 'toolbar')
  assert.deepEqual(result.docs.results[0].results, [{ attribute: 'bold', value: true, status: 'already_applied', verifiedBy: 'toolbar' }])
  assert.equal(fake.exports.length, 1)
  assert.equal(fake.events.some(event => event.startsWith('mutate:')), false)
  assert.equal(fake.snapshots(), 1)
})

test('Docs format_many rejects omitted-occurrence duplicates after baseline planning but before selection or mutation', async () => {
  const fake = fakeFormatManyDocs({ blocks: [formatManyPara('same same')] })
  await assert.rejects(runFormatManyDocs(fake, [{ text: 'same', bold: true }]), error => error.code === 'DOCS_FORMAT_MATCH_NOT_UNIQUE')
  assert.equal(fake.exports.length, 1)
  assert.equal(fake.events.some(event => event.startsWith('setFind:') || event.startsWith('mutate:')), false)
  assert.equal(fake.snapshots(), 0)
})

test('Docs format_many refuses an ordinal that spans the page header and the body after the baseline export and before Find', async () => {
  // Live failure 2026-12-01: "Feature Test Document" sat in the page header
  // and in the Title paragraph; occurrence 2 reformatted the header.
  const fake = fakeFormatManyDocs({ blocks: [formatManyPara('Feature Test Document', 'TITLE'), formatManyPara('alpha')] })
  const exportHtml = fake.io.fetchExport
  fake.io.fetchExport = async () => (await exportHtml()).replace(/<body([^>]*)>/u, '<body$1><div><p><span>Feature Test Document</span></p></div>')
  const before = JSON.stringify(fake.state.blocks)
  await assert.rejects(runFormatManyDocs(fake, [{ text: 'Feature Test Document', occurrence: 2, font_size: 30 }]), error => (
    error.code === 'DOCS_FORMAT_OCCURRENCE_REGION_AMBIGUOUS' && error.index === 0
      && JSON.stringify(error.regions) === '{"header":1,"body":1}' && error.mutationPossible === false
      && /format_many attempted 0\/1 edit\(s\); no formatting mutation was confirmed/u.test(error.message)
  ))
  assert.equal(fake.exports.length, 1)
  assert.equal(fake.events.some(event => event.startsWith('setFind:') || event.startsWith('mutate:')), false)
  assert.equal(fake.snapshots(), 0)
  assert.equal(JSON.stringify(fake.state.blocks), before)
})

test('Docs format_many reports mutationPossible on failures it throws', async () => {
  // A failure during the final export, after a real edit was applied, must
  // still tell the stop hook that the document may have changed.
  const fake = fakeFormatManyDocs({ blocks: [formatManyPara('alpha'), formatManyPara('sentinel')] })
  const exportHtml = fake.io.fetchExport
  let reads = 0
  fake.io.fetchExport = async () => {
    reads += 1
    if (reads > 1) throw Object.assign(new Error('export failed after the edit'), { code: 'DOCS_EXPORT_FAILED' })
    return exportHtml()
  }
  await assert.rejects(runFormatManyDocs(fake, [{ text: 'alpha', bold: true }]), error => (
    error.mutationPossible === true && error.formatMany?.mutationPossible === true && error.formatMany?.attemptedCount === 1
  ))
  assert.equal(fake.events.filter(event => event === 'mutate:bold:true').length, 1)
})

test('Docs format_many validates every edit and normalizes before any tab access', async () => {
  const fake = fakeFormatManyDocs()
  const rejected = [
    [], null, Array.from({ length: 51 }, () => ({ text: 'x', bold: true })),
    [null], [{ text: ' ', bold: true }], [{ text: 'x'.repeat(1001), bold: true }],
    [{ text: 'x', occurrence: 0, bold: true }], [{ text: 'x', occurrence: 'all', bold: true }],
    [{ text: 'x', font_size: 0 }], [{ text: 'x', font_size: 401 }], [{ text: 'x', font_size: 1.5 }],
    [{ text: 'x', paragraph_style: 'Huge' }], [{ text: 'x', bold: 'yes' }],
    [{ text: 'x', font: ' ' }], [{ text: 'x', font: 'F'.repeat(101) }],
    [{ text: 'x', color: 'blue' }], [{ text: 'x', color: '#fff' }],
    [{ text: 'x', highlight: '#fff' }], [{ text: 'x', highlight: 'NONE' }],
    [{ text: 'x' }], [{ text: 'x', bold: true, surprise: true }],
    [{ text: 'alpha', bold: true }, { text: 'sentinel', color: 'invalid' }],
  ]
  for (const edits of rejected) await assert.rejects(runFormatManyDocs(fake, edits))
  assert.equal(fake.tabAccess(), 0)
  assert.equal(fake.exports.length, 0)
  assert.equal(fake.events.length, 0)
  assert.equal(fake.snapshots(), 0)
})

test('Docs format_many stops at a missing font and reports prior attributes and unattempted edits', async () => {
  const fake = fakeFormatManyDocs({
    installed: ['Arial'], allFonts: ['Arial'],
    blocks: [formatManyPara('alpha'), formatManyPara('omega'), formatManyPara('sentinel')],
  })
  const result = await runFormatManyDocs(fake, [
    { text: 'alpha', bold: true, font: 'Missing Sans' },
    { text: 'omega', italic: true },
    { text: 'sentinel', underline: true },
  ])
  assert.equal(result.docs.status, 'partial', JSON.stringify(result.docs))
  assert.equal(result.docs.attemptedCount, 1)
  assert.equal(result.docs.verifiedCount, 0)
  assert.equal(result.docs.appliedCount, 0)
  assert.equal(result.docs.remainingCount, 2)
  assert.equal(result.docs.failure.attribute, 'font')
  assert.equal(result.docs.failure.code, 'DOCS_FONT_MISSING')
  assert.equal(result.docs.results[0].status, 'partial')
  assert.deepEqual(result.docs.results[0].results.map(attribute => [attribute.attribute, attribute.status]), [
    ['bold', 'applied'], ['font', 'font_missing'],
  ])
  assert.deepEqual(result.docs.results.slice(1).map(edit => [edit.status, edit.results[0].status]), [
    ['unattempted', 'unattempted'], ['unattempted', 'unattempted'],
  ])
  assert.equal(fake.state.blocks[0].runs[0].bold, true)
  assert.equal(fake.state.blocks[1].runs[0].italic, false)
  assert.equal(fake.events.filter(event => event === 'key:f:2').length, 1)
  assert.equal(fake.exports.length, 2)
  assert.equal(fake.snapshots(), 1)
})

test('Docs format_many waits for export convergence without repeating mutations or a final snapshot', async () => {
  const fake = fakeFormatManyDocs({ staleVerifyReads: 2 })
  const result = await runFormatManyDocs(fake, [{ text: 'alpha', bold: true }])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(fake.exports.length, 4)
  assert.equal(fake.events.filter(event => event === 'mutate:bold:true').length, 1)
  assert.equal(fake.snapshots(), 0)
})

test('Docs format_many bounds divergent export reads and never reformats during convergence', async () => {
  const fake = fakeFormatManyDocs({ staleVerifyReads: 99 })
  const result = await runFormatManyDocs(fake, [{ text: 'alpha', bold: true }])
  assert.equal(result.docs.status, 'partial')
  assert.equal(result.docs.verifiedCount, 0)
  assert.equal(result.docs.appliedCount, 0)
  assert.equal(result.docs.failure.code, 'DOCS_FORMAT_VERIFY_FAILED')
  assert.equal(result.docs.results[0].status, 'partial')
  assert.equal(fake.exports.length, 7)
  assert.equal(fake.events.filter(event => event === 'mutate:bold:true').length, 1)
  assert.equal(fake.snapshots(), 1)
})

test('Docs format_many rejects collateral formatting on the first final export', async () => {
  const fake = fakeFormatManyDocs({ collateralOnVerify: true })
  const result = await runFormatManyDocs(fake, [{ text: 'alpha', bold: true }])
  assert.equal(result.docs.status, 'partial')
  assert.equal(result.docs.failure.index, -1)
  assert.equal(result.docs.failure.code, 'DOCS_FORMAT_COLLATERAL')
  assert.equal(result.docs.failure.attribute, 'bold')
  assert.equal(result.docs.verifiedCount, 0)
  assert.equal(result.docs.results[0].status, 'partial')
  assert.equal(fake.exports.length, 2)
  assert.equal(fake.snapshots(), 1)
})

test('Docs format_many compares native selection occurrence and count to the baseline plan', async () => {
  const fake = fakeFormatManyDocs({ nativeTotals: { alpha: 2 } })
  const result = await runFormatManyDocs(fake, [{ text: 'alpha', occurrence: 'first', bold: true }])
  assert.equal(result.docs.status, 'failed')
  assert.equal(result.docs.failure.code, 'DOCS_FORMAT_SELECTION_MISMATCH')
  assert.deepEqual(result.docs.failure.expected, { occurrence: 1, matchCount: 1 })
  assert.deepEqual(result.docs.failure.actual, { occurrence: 1, matchCount: 2 })
  assert.equal(result.docs.verifiedBy, 'toolbar')
  assert.equal(fake.events.some(event => event.startsWith('mutate:')), false)
  assert.equal(fake.exports.length, 1)
  assert.equal(fake.snapshots(), 1)
})

test('Docs format_many proves the match is the selection before any toolbar read despite a late restore', async () => {
  // Q1: the selection arrives 500ms after the find bar closes, later than the
  // old fixed settling delay. Every edit must still format its own paragraph.
  const fake = fakeFormatManyDocs({
    selectionLagMs: 500,
    blocks: [formatManyPara('alpha'), formatManyPara('beta'), formatManyPara('sentinel')],
  })
  const result = await runFormatManyDocs(fake, [
    { text: 'alpha', bold: true, highlight: '#ffff00' },
    { text: 'beta', bold: true, highlight: '#ffff00' },
  ])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(result.docs.verifiedCount, 2)
  assert.equal(result.docs.verifiedBy, 'export')
  assert.deepEqual(fake.state.blocks[0].runs, [formatManyRun('alpha', { bold: true, highlight: '#ffff00' })])
  assert.deepEqual(fake.state.blocks[1].runs, [formatManyRun('beta', { bold: true, highlight: '#ffff00' })])
  assert.deepEqual(fake.state.blocks[2].runs, [formatManyRun('sentinel')])
  // The positive selection proof precedes the first toolbar read of each edit.
  for (const text of ['alpha', 'beta']) {
    const query = fake.events.indexOf(`setFind:${text}`)
    assert.ok(query >= 0, `missing find query for ${text}`)
    const proof = fake.events.indexOf('probe:documentSelection', query)
    const toolbar = fake.events.indexOf('probe:format', query)
    assert.ok(proof >= 0 && proof < toolbar, `selection proof must precede the toolbar read for ${text}`)
  }
  assert.equal(fake.events.filter(event => event === 'key:b:2').length, 2)
})

test('Docs format_many fails closed before any toggle when the selection never becomes the match', async () => {
  const fake = fakeFormatManyDocs({
    selectionNeverRestores: true,
    blocks: [formatManyPara('alpha'), formatManyPara('beta'), formatManyPara('sentinel')],
  })
  const result = await runFormatManyDocs(fake, [
    { text: 'alpha', bold: true },
    { text: 'beta', bold: true },
  ])
  assert.equal(result.docs.status, 'failed')
  assert.equal(result.docs.failure.code, 'DOCS_SELECTION_NOT_RESTORED')
  assert.equal(result.docs.failure.index, 0)
  assert.equal(result.docs.failure.stage, 'selection-proof-retry')
  assert.equal(result.docs.attemptedCount, 1)
  assert.deepEqual(result.docs.results.map(edit => edit.status), ['failed', 'unattempted'])
  // One scoped Find re-selection happened, then the failure became final.
  assert.equal(fake.events.filter(event => event === 'setFind:alpha').length, 2)
  assert.equal(fake.events.some(event => event.startsWith('mutate:')), false)
  assert.equal(fake.events.some(event => event === 'key:b:2'), false)
  assert.equal(fake.exports.length, 1)
  assert.equal(fake.snapshots(), 1)
})

test('Docs format_many recovers a lost selection restore with exactly one scoped re-selection', async () => {
  // The first restore never lands within the proof window (a colour-dialog
  // restore overwrote it); the single re-selection succeeds and the edit lands.
  const fake = fakeFormatManyDocs({ selectionLagMs: 4_000, selectionRetryLagMs: 0 })
  const result = await runFormatManyDocs(fake, [{ text: 'alpha', bold: true }])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(result.docs.verifiedBy, 'export')
  assert.deepEqual(fake.state.blocks[0].runs, [formatManyRun('alpha', { bold: true })])
  assert.equal(fake.events.filter(event => event === 'setFind:alpha').length, 2)
  assert.equal(fake.events.filter(event => event === 'key:b:2').length, 1)
  assert.equal(fake.events.filter(event => event.startsWith('mutate:')).length, 1)
  assert.equal(fake.exports.length, 2)
})

test('docsSelectionMatches tolerates internal soft line-wraps and fails closed on extra breaks', () => {
  assert.equal(docsSelectionMatches('Read next', 'Read next'), true)
  assert.equal(docsSelectionMatches('5 Aug – 30 \nSep', '5 Aug – 30 Sep'), true)
  assert.equal(docsSelectionMatches('Read \nnext', 'Read next'), true)
  assert.equal(docsSelectionMatches('Pollinator strip; self-\nseeds freely', 'Pollinator strip; self-seeds freely'), true)
  assert.equal(
    docsSelectionMatches(
      'Forty-two plots, four shared water taps, a tool shed and a \npollinator strip along the north fence. Standard plots are 10 \n× 20 ft; raised beds are 5 × 20 ft.',
      'Forty-two plots, four shared water taps, a tool shed and a pollinator strip along the north fence. Standard plots are 10 × 20 ft; raised beds are 5 × 20 ft.',
    ),
    true,
  )
  assert.equal(docsSelectionMatches('Read\nnext', 'Read next'), true)
  assert.equal(docsSelectionMatches('DAY 1\u00a0 ·\u00a0 SOUTHERN \nHIGASHIYAMA & GION', 'DAY 1  ·  SOUTHERN HIGASHIYAMA & GION'), true)
  assert.equal(docsSelectionMatches('DAY 1\u00a0 ·\u00a0 GION', 'DAY 1  ·  GION'), true)

  assert.equal(docsSelectionMatches('\nRead next', 'Read next'), false)
  assert.equal(docsSelectionMatches('Read next\n', 'Read next'), false)
  assert.equal(docsSelectionMatches('Read\n\nnext', 'Read next'), false)
  assert.equal(docsSelectionMatches('DAY 1\u00a0 ·\u00a0 SOUTHERN \n\nHIGASHIYAMA & GION', 'DAY 1  ·  SOUTHERN HIGASHIYAMA & GION'), false)
  assert.equal(docsSelectionMatches('Read\nnext', 'Read\nnext'), true)
  assert.equal(docsSelectionMatches('Read \nnow', 'Read next'), false)
  assert.equal(docsSelectionMatches(null, 'Read next'), false)
})

test('Docs format_many accepts a wrapped cell selection mirror on the first proof without retrying', async () => {
  const fake = fakeFormatManyDocs({
    blocks: [formatManyPara('Read next'), formatManyPara('sentinel')],
    transformDocumentSelection: text => (text === 'Read next' ? 'Read \nnext' : text),
  })
  const result = await runFormatManyDocs(fake, [{ text: 'Read next', bold: true }])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(result.docs.verifiedBy, 'export')
  assert.equal(fake.events.filter(event => event === 'setFind:Read next').length, 1)
  assert.equal(fake.events.filter(event => event === 'key:b:2').length, 1)
})

test('Docs single-edit format keeps its existing path without the selection-proof probe', async () => {
  // fakeFormatDocs throws on any probe it does not model, so a completed
  // single-edit format proves documentSelection is format-many-only.
  const fake = fakeFormatDocs()
  const result = await runFormatDocs(fake)
  assert.equal(result.docs.status, 'completed')
  assert.equal(fake.events.includes('probe:documentSelection'), false)
})

test('Docs format_many waits for a stable find counter instead of a stale zero after a query change', async () => {
  // The first find probe after setting a query can still show a stale "0 of 0"
  // (the bar retains the previous query's count while the value updates).
  // Accepting it would resolve occurrence 1 against total 0
  // (DOCS_MATCH_OUT_OF_RANGE); the stability wait settles on the real counter.
  const fake = fakeFormatManyDocs({
    staleFirstFindProbe: true,
    blocks: [formatManyPara('alpha'), formatManyPara('beta'), formatManyPara('sentinel')],
  })
  const result = await runFormatManyDocs(fake, [
    { text: 'alpha', bold: true },
    { text: 'beta', bold: true },
  ])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(result.docs.verifiedCount, 2)
  assert.deepEqual(fake.state.blocks[0].runs, [formatManyRun('alpha', { bold: true })])
  assert.deepEqual(fake.state.blocks[1].runs, [formatManyRun('beta', { bold: true })])
  assert.deepEqual(fake.state.blocks[2].runs, [formatManyRun('sentinel')])
})

test('Docs format_many caches the content frameId across edits and re-scans if it becomes stale', async t => {
  const fake = fakeFormatManyDocs({
    blocks: [formatManyPara('alpha'), formatManyPara('beta'), formatManyPara('gamma'), formatManyPara('sentinel')],
  })
  const prevChrome = globalThis.chrome
  t.after(() => { globalThis.chrome = prevChrome })

  let getAllFramesCalls = 0
  let activeContentFrame = 10
  const frameProbes = []
  const baseRunInTab = fake.io.runInTab
  fake.io.runInTab = async (tabId, func, payload) => {
    if (payload[0] === 'setFind' && payload[1]?.value === 'gamma') activeContentFrame = 20
    if (payload[0] === 'documentSelection' || payload[0] === 'documentContent') {
      frameProbes.push(0)
      return { ok: true, present: false }
    }
    return baseRunInTab(tabId, func, payload)
  }
  globalThis.chrome = {
    webNavigation: {
      getAllFrames: async () => {
        getAllFramesCalls += 1
        return [{ frameId: 0 }, { frameId: 10 }, { frameId: 20 }]
      },
    },
    scripting: {
      executeScript: async ({ target, args }) => {
        const frameId = target.frameIds?.[0] ?? 0
        frameProbes.push(frameId)
        if (frameId !== activeContentFrame) return [{ result: { ok: true, present: false } }]
        return [{ result: await baseRunInTab(target.tabId, args[0], args) }]
      },
    },
  }

  const result = await runFormatManyDocs(fake, [
    { text: 'alpha', bold: true },
    { text: 'beta', bold: true },
    { text: 'gamma', bold: true },
  ])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(getAllFramesCalls, 2, 'only lists frames on initial miss and when cached frame turns stale')
  assert.equal(frameProbes.filter(id => id === 0).length, 2, 'does not probe frame 0 while cache is valid')
})

test('Docs selection probe reads the editor mirror and fails closed on ambiguity', () => {
  class FakeElement {
    constructor(tagName, { label, roleName } = {}) {
      this.tagName = tagName.toUpperCase()
      this.attributes = { ...label === undefined ? {} : { 'aria-label': label }, ...roleName === undefined ? {} : { role: roleName } }
      this.innerText = ''
      this.textContent = ''
      this.children = []
      this.parentElement = undefined
      this.isConnected = true
      this.disabled = false
    }
    matches(selector) {
      return selector.split(',').some(part => {
        const wanted = part.trim()
        const roleMatch = /^\[role="([^"]+)"\]$/u.exec(wanted)
        if (roleMatch) return this.attributes.role === roleMatch[1]
        if (wanted === 'input' || wanted === 'textarea') return this.tagName === wanted.toUpperCase()
        if (wanted === '[inert]') return 'inert' in this.attributes
        if (wanted === '[aria-hidden="true"]') return this.attributes['aria-hidden'] === 'true'
        return false
      })
    }
    querySelectorAll(selector) {
      return this.children.flatMap(child => [...child.matches(selector) ? [child] : [], ...child.querySelectorAll(selector)])
    }
    closest(selector) {
      let current = this
      while (current) {
        if (current.matches(selector)) return current
        current = current.parentElement
      }
      return null
    }
    getAttribute(name) { return this.attributes[name] ?? null }
    getBoundingClientRect() { return { left: 0, top: 0, width: 10, height: 10 } }
  }
  const keys = ['Element', 'document', 'getComputedStyle', 'getSelection']
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const install = (root, selection) => {
    Object.assign(globalThis, {
      Element: FakeElement,
      document: { querySelectorAll: selector => root.querySelectorAll(selector), getElementById: () => undefined },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      getSelection: () => selection,
    })
  }
  try {
    const editor = new FakeElement('div', { label: 'Document content', roleName: 'textbox' })
    const root = new FakeElement('div')
    root.children = [editor]
    editor.parentElement = root
    install(root, { isCollapsed: false, toString: () => 'Shenanigans' })
    assert.deepEqual(docsPageProbe('documentSelection'), { ok: true, present: true, collapsed: false, text: 'Shenanigans' })
    install(root, { isCollapsed: true, toString: () => '' })
    assert.deepEqual(docsPageProbe('documentSelection'), { ok: true, present: true, collapsed: true, text: '' })
    install(root, null)
    assert.deepEqual(docsPageProbe('documentSelection'), { ok: true, present: true, collapsed: true, text: '' })
    install(new FakeElement('div'), { isCollapsed: false, toString: () => 'x' })
    assert.deepEqual(docsPageProbe('documentSelection'), { ok: true, present: false })
    const second = new FakeElement('div', { label: 'Document content', roleName: 'textbox' })
    second.parentElement = root
    root.children = [editor, second]
    install(root, { isCollapsed: false, toString: () => 'x' })
    const ambiguous = docsPageProbe('documentSelection')
    assert.equal(ambiguous.ok, false)
    assert.equal(ambiguous.code, 'DOC_CONTENT_AMBIGUOUS')
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
})

test('Docs menu-item probe scrolls a unique below-fold command into view without guessing', () => {
  // Q1 follow-up: Format > Table is a scrollable submenu; on a short viewport
  // "Table options" sits below the fold and the hit test cannot see it. The
  // probe must scroll the unique exact match into view, and must not pick
  // between duplicates or return an uncovered point.
  class FakeElement {
    constructor(tagName, { label, roleName, top = 0, disabled = false } = {}) {
      this.tagName = tagName.toUpperCase()
      this.attributes = { 'aria-label': label, ...(roleName ? { role: roleName } : {}), ...(disabled ? { 'aria-disabled': 'true' } : {}) }
      this.innerText = label
      this.textContent = label
      this.top = top
      this.children = []
      this.parentElement = undefined
      this.isConnected = true
      this.disabled = disabled
      this.scrolls = 0
    }
    matches(selector) {
      return selector.split(',').some(part => {
        const wanted = part.trim()
        const roleMatch = /^\[role="([^"]+)"\]$/u.exec(wanted)
        if (roleMatch) return this.attributes.role === roleMatch[1]
        if (wanted === '[inert]') return 'inert' in this.attributes
        if (wanted === '[aria-hidden="true"]') return this.attributes['aria-hidden'] === 'true'
        return false
      })
    }
    querySelectorAll(selector) {
      return this.children.flatMap(child => [...child.matches(selector) ? [child] : [], ...child.querySelectorAll(selector)])
    }
    closest(selector) {
      let current = this
      while (current) {
        if (current.matches(selector)) return current
        current = current.parentElement
      }
      return null
    }
    getAttribute(name) { return this.attributes[name] ?? null }
    getBoundingClientRect() { return { left: 100, top: this.top, width: 200, height: 32 } }
    contains(other) { return other === this }
    scrollIntoView() { this.scrolls += 1; this.top = 700 }
  }
  const keys = ['Element', 'document', 'getComputedStyle', 'innerWidth', 'innerHeight']
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const install = items => {
    const root = new FakeElement('div')
    root.children = items
    for (const item of items) item.parentElement = root
    Object.assign(globalThis, {
      Element: FakeElement,
      innerWidth: 1280,
      innerHeight: 769,
      document: {
        querySelectorAll: selector => root.querySelectorAll(selector),
        getElementById: () => undefined,
        elementFromPoint: (x, y) => {
          if (x < 0 || y < 0 || x >= 1280 || y >= 769) return null
          return items.find(item => y >= item.top && y < item.top + 32 && x >= 100 && x < 300) ?? null
        },
      },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    })
  }
  try {
    // Below the fold: the probe scrolls the unique exact item and returns its new point.
    const below = new FakeElement('div', { label: 'Table options', roleName: 'menuitem', top: 799 })
    install([below])
    const scrolled = docsPageProbe('tableMenuItem', { name: 'Table options' })
    assert.equal(scrolled.ok, true)
    assert.equal(scrolled.present, true)
    assert.equal(scrolled.disabled, false)
    assert.deepEqual(scrolled.point, { x: 200, y: 716 })
    assert.equal(below.scrolls, 1)
    // A second probe is stable (already visible, no further scroll).
    const again = docsPageProbe('tableMenuItem', { name: 'Table options' })
    assert.deepEqual(again.point, { x: 200, y: 716 })
    assert.equal(below.scrolls, 1)

    // A visible exact item wins without scrolling; hidden duplicates do not ambiguity-fail.
    const visible = new FakeElement('div', { label: 'Merge cells', roleName: 'menuitem', top: 300 })
    const hiddenDup = new FakeElement('div', { label: 'Merge cells', roleName: 'menuitem', top: 900 })
    install([visible, hiddenDup])
    const merge = docsPageProbe('tableMenuItem', { name: 'Merge cells' })
    assert.equal(merge.present, true)
    assert.deepEqual(merge.point, { x: 200, y: 316 })
    assert.equal(visible.scrolls, 0)
    assert.equal(hiddenDup.scrolls, 0)

    // Two hidden exact matches: no guessing, no scroll, still not present.
    const hiddenA = new FakeElement('div', { label: 'Delete table', roleName: 'menuitem', top: 900 })
    const hiddenB = new FakeElement('div', { label: 'Delete table', roleName: 'menuitem', top: 950 })
    install([hiddenA, hiddenB])
    const duplicate = docsPageProbe('tableMenuItem', { name: 'Delete table' })
    assert.deepEqual(duplicate, { ok: true, present: false })
    assert.equal(hiddenA.scrolls, 0)
    assert.equal(hiddenB.scrolls, 0)

    // Two visible exact matches fail closed as ambiguous.
    install([new FakeElement('div', { label: 'Split cell', roleName: 'menuitem', top: 100 }), new FakeElement('div', { label: 'Split cell', roleName: 'menuitem', top: 200 })])
    const ambiguous = docsPageProbe('tableMenuItem', { name: 'Split cell' })
    assert.equal(ambiguous.ok, false)
    assert.equal(ambiguous.code, 'AMBIGUOUS_CONTROL')

    // Disabled below-fold item: scrolled into view but reported disabled without a point.
    const disabledItem = new FakeElement('div', { label: 'Table options', roleName: 'menuitem', top: 799, disabled: true })
    install([disabledItem])
    const disabledResult = docsPageProbe('tableMenuItem', { name: 'Table options' })
    assert.equal(disabledResult.present, true)
    assert.equal(disabledResult.disabled, true)
    assert.equal(disabledResult.point, undefined)

    // Absent command stays absent.
    install([])
    assert.deepEqual(docsPageProbe('tableMenuItem', { name: 'Table options' }), { ok: true, present: false })

    // menuControl (Page setup / Find and replace): scrolls below-the-fold items,
    // falls back to center scroll when a bottom toast covers nearest, and strips
    // trailing shortcut/badge text.
    const pageSetupBelow = new FakeElement('div', { label: 'Page setup', roleName: 'menuitem', top: 799 })
    install([pageSetupBelow])
    const pageSetupScrolled = docsPageProbe('pageSetupMenuItem')
    assert.deepEqual(pageSetupScrolled, { ok: true, present: true, disabled: false, point: { x: 200, y: 716 } })
    assert.equal(pageSetupBelow.scrolls, 1)

    const toastCovered = new FakeElement('div', { label: 'Page setup Updated', roleName: 'menuitem', top: 799 })
    toastCovered.scrollIntoView = opts => {
      toastCovered.scrolls += 1
      toastCovered.top = opts?.block === 'center' ? 400 : 730
    }
    const toast = new FakeElement('div', { label: 'Named in version history', roleName: 'status', top: 730 })
    install([toast, toastCovered])
    const clearedToast = docsPageProbe('pageSetupMenuItem')
    assert.deepEqual(clearedToast, { ok: true, present: true, disabled: false, point: { x: 200, y: 416 } })
    assert.equal(toastCovered.scrolls, 2)

    const replaceWithChord = new FakeElement('div', { label: 'Find and replace Ctrl+H', roleName: 'menuitem', top: 220 })
    install([replaceWithChord])
    assert.deepEqual(docsPageProbe('replaceMenuItem'), { ok: true, present: true, disabled: false, point: { x: 200, y: 236 } })

    const pageSetupOptionBadged = new FakeElement('div', { label: 'Page setup Updated', roleName: 'option', top: 240 })
    install([pageSetupOptionBadged])
    assert.deepEqual(docsPageProbe('tableMenuItem', { name: 'Page setup' }), { ok: true, present: true, disabled: false, point: { x: 200, y: 256 } })
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
})

test('Docs format_many formats an inline list target while preserving unrelated blocks', async () => {
  const list = { ...formatManyPara('List target', 'LI'), listLevel: 0, ordered: false }
  const fake = fakeFormatManyDocs({
    blocks: [{ kind: 'pagebreak' }, list, formatManyPara('before\nafter'), { kind: 'image' }, formatManyPara('')],
  })
  const result = await runFormatManyDocs(fake, [{ text: 'List target', bold: true }])
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(fake.state.blocks[1].runs[0].bold, true)
  assert.equal(fake.state.blocks[2].text, 'before\nafter')
  assert.equal(fake.state.blocks[2].runs[0].bold, false)
  assert.equal(fake.exports.length, 2)
  assert.equal(fake.snapshots(), 0)
})

test('Docs format_many preserves changed-prefix evidence when a later edit goes stale', async () => {
  const fake = fakeFormatManyDocs({ staleAfter: 7 })
  await assert.rejects(runFormatManyDocs(fake, [
    { text: 'alpha', bold: true },
    { text: 'sentinel', italic: true },
  ]), error => error.code === 'DOCS_STALE_TAB'
    && error.formatMany?.attemptedCount === 2
    && error.formatMany.mutationPossible === true
    && error.formatMany.results[0].status === 'completed'
    && error.formatMany.results[1].status === 'unattempted'
    && error.message.includes('earlier prefix'))
  assert.equal(fake.state.blocks[0].runs[0].bold, true)
  assert.equal(fake.state.blocks[1].runs[0].italic, false)
  assert.equal(fake.exports.length, 1)
  assert.equal(fake.snapshots(), 0)
})

test('Docs format_many serializes concurrent batches through the per-tab lock', async () => {
  const fake = fakeFormatManyDocs()
  const originalExport = fake.io.fetchExport
  let active = 0
  let maxActive = 0
  let calls = 0
  let releaseFirst
  let markFirstStarted
  const firstStarted = new Promise(resolve => { markFirstStarted = resolve })
  const gate = new Promise(resolve => { releaseFirst = resolve })
  fake.io.fetchExport = async (...args) => {
    calls += 1
    active += 1
    maxActive = Math.max(maxActive, active)
    if (calls === 1) {
      markFirstStarted()
      await gate
    }
    try {
      return await originalExport(...args)
    } finally {
      active -= 1
    }
  }
  const first = runFormatManyDocs(fake, [{ text: 'alpha', bold: true }])
  await firstStarted
  const second = runFormatManyDocs(fake, [{ text: 'sentinel', italic: true }])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls, 1)
  releaseFirst()
  const [left, right] = await Promise.all([first, second])
  assert.equal(left.docs.status, 'completed')
  assert.equal(right.docs.status, 'completed')
  assert.equal(maxActive, 1)
  assert.equal(calls, 4)
  assert.equal(fake.snapshots(), 0)
})

test('Docs format_many rejects an expired queued batch before export, Find, or mutation', async () => {
  const first = fakeFormatManyDocs()
  const queued = fakeFormatManyDocs()
  const originalExport = first.io.fetchExport
  let releaseFirst
  let markFirstStarted
  const firstStarted = new Promise(resolve => { markFirstStarted = resolve })
  const gate = new Promise(resolve => { releaseFirst = resolve })
  first.io.fetchExport = async (...args) => {
    markFirstStarted()
    await gate
    return originalExport(...args)
  }
  const active = runFormatManyDocs(first, [{ text: 'alpha', bold: true }])
  await firstStarted
  const waiting = runFormatManyDocs(queued, [{ text: 'sentinel', italic: true }])
  const rejected = assert.rejects(waiting, error => error.code === 'DOCS_DEADLINE'
    && error.message.includes('before acquiring the tab lock'))
  await new Promise(resolve => setImmediate(resolve))
  queued.advanceNow(600_001)
  releaseFirst()
  const result = await active
  assert.equal(result.docs.status, 'completed')
  await rejected
  assert.equal(queued.exports.length, 0)
  assert.equal(queued.events.some(event => event.startsWith('setFind:') || event.startsWith('mutate:')), false)
  assert.equal(queued.snapshots(), 0)
})

function captureFormatManyTimeouts(t) {
  const scheduled = []
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  t.after(() => {
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
  })
  globalThis.setTimeout = (callback, ms, ...args) => {
    const timer = { callback, ms, args, cleared: false, fired: false }
    scheduled.push(timer)
    return timer
  }
  globalThis.clearTimeout = timer => {
    if (timer) timer.cleared = true
  }
  return {
    fire(ms) {
      const timer = scheduled.find(candidate => candidate.ms === ms && !candidate.cleared && !candidate.fired)
      assert.ok(timer, `missing pending ${ms}ms timeout`)
      timer.fired = true
      timer.callback(...timer.args)
    },
  }
}

test('Docs format_many waits for an in-flight mutation to settle at the deadline', async t => {
  const timeouts = captureFormatManyTimeouts(t)
  const fake = fakeFormatManyDocs()
  const originalDispatch = fake.io.dispatchTrustedKey
  let releaseMutation
  let markMutationStarted
  let markMutationFinished
  const mutationStarted = new Promise(resolve => { markMutationStarted = resolve })
  const mutationFinished = new Promise(resolve => { markMutationFinished = resolve })
  const gate = new Promise(resolve => { releaseMutation = resolve })
  fake.io.dispatchTrustedKey = async (...args) => {
    if (args[1].key.toLowerCase() === 'b' && args[2] === 2) {
      markMutationStarted()
      await gate
      try {
        return await originalDispatch(...args)
      } finally {
        markMutationFinished()
      }
    }
    return originalDispatch(...args)
  }
  const pending = runFormatManyDocs(fake, [{ text: 'alpha', bold: true }])
  const rejected = assert.rejects(pending, error => error.code === 'DOCS_DEADLINE'
    && error.formatMany?.mutationPossible === true)
  await mutationStarted
  fake.advanceNow(600_000)
  timeouts.fire(600_000)
  releaseMutation()
  await mutationFinished
  await rejected
  assert.equal(fake.events.filter(event => event === 'mutate:bold:true').length, 1)
  assert.equal(fake.exports.length, 1)
  assert.equal(fake.snapshots(), 0)
})

test('Docs format_many reports DOCS_UNSETTLED and holds the lock until the in-flight flow finishes', async t => {
  const timeouts = captureFormatManyTimeouts(t)
  const fake = fakeFormatManyDocs()
  const originalDispatch = fake.io.dispatchTrustedKey
  let releaseMutation
  let markMutationStarted
  let markMutationFinished
  const mutationStarted = new Promise(resolve => { markMutationStarted = resolve })
  const mutationFinished = new Promise(resolve => { markMutationFinished = resolve })
  const gate = new Promise(resolve => { releaseMutation = resolve })
  fake.io.dispatchTrustedKey = async (...args) => {
    if (args[1].key.toLowerCase() === 'b' && args[2] === 2) {
      markMutationStarted()
      await gate
      try {
        return await originalDispatch(...args)
      } finally {
        markMutationFinished()
      }
    }
    return originalDispatch(...args)
  }
  const pending = runFormatManyDocs(fake, [{ text: 'alpha', bold: true }])
  const rejected = assert.rejects(pending, error => error.code === 'DOCS_UNSETTLED'
    && error.unsettled === true
    && error.doNotRetry === true
    && error.retryable === false
    && error.formatMany?.doNotRetry === true
    && /do not retry/u.test(error.message))
  await mutationStarted
  fake.advanceNow(600_000)
  timeouts.fire(600_000)
  await new Promise(resolve => setImmediate(resolve))
  timeouts.fire(250)
  await rejected
  assert.equal(fake.exports.length, 1)
  assert.equal(fake.snapshots(), 0)

  const queued = runFormatManyDocs(fake, [{ text: 'sentinel', italic: true }])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fake.exports.length, 1)
  releaseMutation()
  await mutationFinished
  const result = await queued
  assert.equal(result.docs.status, 'completed')
  assert.equal(fake.state.blocks[0].runs[0].bold, true)
  assert.equal(fake.state.blocks[1].runs[0].italic, true)
  assert.equal(fake.exports.length, 3)
})

test('Docs reveals overflowed list buttons through the More toggle even when Docs marks it aria-disabled', () => {
  // Live Docs at 1162 CSS px (2026-11-19): the list buttons sit in a hidden
  // overflow and #moreButton carries aria-disabled="true", yet clicking it opens
  // the overflow. Only a natively disabled More is refused.
  class FakeElement {
    constructor(tagName, { label, roleName, top = 0 } = {}) {
      this.tagName = tagName.toUpperCase()
      this.attributes = { ...(label ? { 'aria-label': label } : {}), ...(roleName ? { role: roleName } : {}) }
      this.innerText = ''
      this.textContent = ''
      this.top = top
      this.children = []
      this.parentElement = undefined
      this.isConnected = true
      this.disabled = undefined
    }
    matches(selector) {
      return selector.split(',').some(part => {
        const wanted = part.trim()
        const roleMatch = /^\[role="([^"]+)"\]$/u.exec(wanted)
        if (roleMatch) return this.attributes.role === roleMatch[1]
        if (wanted === '[inert]') return 'inert' in this.attributes
        if (wanted === '[aria-hidden="true"]') return this.attributes['aria-hidden'] === 'true'
        if (wanted === ':disabled') return this.disabled === true
        return false
      })
    }
    querySelectorAll(selector) {
      return this.children.flatMap(child => [...child.matches(selector) ? [child] : [], ...child.querySelectorAll(selector)])
    }
    closest(selector) {
      let current = this
      while (current) {
        if (current.matches(selector)) return current
        current = current.parentElement
      }
      return null
    }
    getAttribute(name) { return this.attributes[name] ?? null }
    getBoundingClientRect() { return { left: 100, top: this.top, width: 200, height: 32 } }
    contains(other) { return other === this || this.children.some(child => child.contains(other)) }
  }
  const keys = ['Element', 'document', 'getComputedStyle', 'innerWidth', 'innerHeight']
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const install = ({ moreNativeDisabled = false } = {}) => {
    const root = new FakeElement('div')
    const toolbar = new FakeElement('div', { label: 'Main', roleName: 'toolbar', top: 0 })
    const more = new FakeElement('div', { label: 'More', roleName: 'button', top: 40 })
    more.attributes['aria-disabled'] = 'true'
    if (moreNativeDisabled) more.disabled = true
    toolbar.children = [more]
    more.parentElement = toolbar
    root.children = [toolbar]
    toolbar.parentElement = root
    Object.assign(globalThis, {
      Element: FakeElement,
      innerWidth: 1162,
      innerHeight: 686,
      document: {
        querySelectorAll: selector => root.querySelectorAll(selector),
        getElementById: () => undefined,
        elementFromPoint: (_x, y) => (y >= 40 && y < 72 ? more : y < 32 ? toolbar : null),
      },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    })
  }
  try {
    install()
    const revealed = docsPageProbe('format', { attributes: ['numbered'] })
    assert.equal(revealed.ok, true)
    assert.deepEqual(revealed.revealPoint, { x: 200, y: 56 })
    install({ moreNativeDisabled: true })
    const refused = docsPageProbe('format', { attributes: ['numbered'] })
    assert.equal(refused.ok, false)
    assert.match(refused.message, /Main toolbar numbered: expected one exact control, found 0/)
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
})

test('Docs Table options probe scrolls a below-fold Cell background color button into view without collapsing Color', () => {
  // Live Docs Table options (2026-11-19 at 1154x639): six accordion sections
  // push the expanded Color region below the side sheet's scrollable fold.
  class FakeElement {
    constructor(tagName, { label, roleName, text = '', top = 0, width = 200, height = 40, expanded } = {}) {
      this.tagName = tagName.toUpperCase()
      this.attributes = {
        ...(label ? { 'aria-label': label } : {}),
        ...(roleName ? { role: roleName } : {}),
        ...(expanded !== undefined ? { 'aria-expanded': String(expanded) } : {}),
      }
      this.innerText = text
      this.textContent = text
      this.top = top
      this.width = width
      this.height = height
      this.children = []
      this.parentElement = undefined
      this.isConnected = true
      this.scrolled = 0
    }
    matches(selector) {
      return selector.split(',').some(part => {
        const wanted = part.trim()
        if (wanted === 'button') return this.tagName === 'BUTTON'
        const roleMatch = /^\[role="([^"]+)"\]$/u.exec(wanted)
        if (roleMatch) return this.attributes.role === roleMatch[1]
        if (wanted === '[inert]') return 'inert' in this.attributes
        if (wanted === '[aria-hidden="true"]') return this.attributes['aria-hidden'] === 'true'
        return false
      })
    }
    querySelectorAll(selector) {
      return this.children.flatMap(child => [...child.matches(selector) ? [child] : [], ...child.querySelectorAll(selector)])
    }
    closest(selector) {
      let current = this
      while (current) {
        if (current.matches(selector)) return current
        current = current.parentElement
      }
      return null
    }
    getAttribute(name) { return this.attributes[name] ?? null }
    getBoundingClientRect() { return { left: 840, top: this.top, width: this.width, height: this.height } }
    scrollIntoView() {
      this.scrolled += 1
      this.top = 360
    }
    contains(other) { return other === this || this.children.some(child => child.contains(other)) }
  }
  const keys = ['Element', 'document', 'getComputedStyle', 'innerWidth', 'innerHeight']
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const install = ({ colorExpanded, bgTop = 640, bgZeroBox = false } = {}) => {
    const root = new FakeElement('div')
    const close = new FakeElement('button', { label: 'Close side sheet', top: 73, width: 40, height: 40 })
    const color = new FakeElement('div', { roleName: 'button', text: 'Color', top: 441, width: 288, height: 48, expanded: colorExpanded })
    const bg = new FakeElement('button', {
      label: 'Cell background color None',
      top: bgTop,
      width: bgZeroBox ? 0 : 90,
      height: bgZeroBox ? 0 : 40,
    })
    root.children = [close, color, bg]
    for (const child of root.children) child.parentElement = root
    Object.assign(globalThis, {
      Element: FakeElement,
      innerWidth: 1154,
      innerHeight: 639,
      document: {
        querySelectorAll: selector => root.querySelectorAll(selector),
        getElementById: () => undefined,
        elementFromPoint: (_x, y) => {
          if (y >= 623) return null // clipped below side sheet scroll viewport
          return root.children.find(child => child.width > 0 && y >= child.top && y < child.top + child.height) ?? null
        },
      },
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    })
    return { bg, color }
  }
  try {
    // Expanded Color with Cell background color clipped below y=623: scrolls into view and returns point.
    const expanded = install({ colorExpanded: true, bgTop: 635 })
    const state = docsPageProbe('tableCellBackground')
    assert.equal(state.ok, true)
    assert.equal(state.open, true)
    assert.equal(state.colorExpanded, true)
    assert.equal(expanded.bg.scrolled, 1)
    assert.deepEqual(state.backgroundPoint, { x: 885, y: 380 })

    // Collapsed Color with zero-box Cell background color: does not scroll and exposes colorPoint.
    const collapsed = install({ colorExpanded: false, bgTop: 0, bgZeroBox: true })
    const closed = docsPageProbe('tableCellBackground')
    assert.equal(closed.ok, true)
    assert.equal(closed.colorExpanded, false)
    assert.equal(collapsed.bg.scrolled, 0)
    assert.equal(closed.backgroundPoint, undefined)
    assert.deepEqual(closed.colorPoint, { x: 984, y: 465 })
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
})

test('docsPageProbe recognizes Menus (Alt+/), option items, Add custom color, and GM3 color picker', () => {
  const previous = ['document', 'getComputedStyle', 'Element', 'innerWidth', 'innerHeight']
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  class FakeElement {
    constructor(opts = {}) {
      this.role = opts.role ?? ''
      this.tag = (opts.tag ?? 'div').toLowerCase()
      this.attrs = { ...(opts.attrs ?? {}) }
      this.innerText = opts.text ?? ''
      this.textContent = opts.text ?? ''
      this.value = opts.value ?? ''
      this.disabled = opts.disabled === true
      this.width = opts.width ?? 100
      this.height = opts.height ?? 24
      this.left = opts.left ?? 10
      this.top = opts.top ?? 10
      this.children = opts.children ?? []
      this.parentElement = null
      this.isConnected = true
      for (const child of this.children) child.parentElement = this
    }
    getAttribute(name) {
      if (name === 'role') return this.role || null
      return this.attrs[name] ?? null
    }
    closest(selector) {
      if (selector === '[aria-hidden="true"],[inert]') return null
      if (selector === '[role="dialog"]' && this.role === 'dialog') return this
      return this.parentElement?.closest(selector) ?? null
    }
    matches(selector) {
      return selector.split(',').some(part => part.trim() === this.tag)
    }
    contains(other) {
      let cur = other
      while (cur) {
        if (cur === this) return true
        cur = cur.parentElement
      }
      return false
    }
    querySelectorAll(selector) {
      const results = []
      const walk = node => {
        for (const child of node.children) {
          const match = selector.split(',').some(sel => {
            const s = sel.trim()
            if (s === 'input' || s === 'textarea' || s === 'button') return child.tag === s
            if (s === 'input[aria-label="Hue"]') return child.tag === 'input' && child.attrs['aria-label'] === 'Hue'
            const roleMatch = /^\[role="([^"]+)"\]$/u.exec(s)
            return roleMatch && child.role === roleMatch[1]
          })
          if (match) results.push(child)
          walk(child)
        }
      }
      walk(this)
      return results
    }
    getBoundingClientRect() {
      return { left: this.left, top: this.top, width: this.width, height: this.height, right: this.left + this.width, bottom: this.top + this.height }
    }
  }
  const labelsById = { lHex: 'HexHexHex', lR: 'RRR', lG: 'GGG', lB: 'BBB' }
  const menuInput = new FakeElement({ tag: 'input', role: 'combobox', attrs: { 'aria-label': 'Menus (Alt+/)' }, value: 'Table options' })
  const menuOption = new FakeElement({ tag: 'div', role: 'option', text: 'Table options', left: 30, top: 60 })
  const addCustomBtn = new FakeElement({ tag: 'button', attrs: { 'aria-label': 'Add custom color' }, left: 820, top: 300, width: 20, height: 20 })
  const hiddenHue = new FakeElement({ tag: 'input', attrs: { 'aria-label': 'Hue' }, width: 0, height: 0 })
  const visibleHue = new FakeElement({ tag: 'input', role: 'slider', attrs: { 'aria-label': 'Hue' }, value: '219', left: 820, top: 350 })
  const hexBox = new FakeElement({ tag: 'input', attrs: { 'aria-labelledby': 'lHex' }, value: '#b4c6e7', left: 820, top: 380 })
  const rBox = new FakeElement({ tag: 'input', attrs: { 'aria-labelledby': 'lR' }, value: '180', left: 820, top: 410 })
  const gBox = new FakeElement({ tag: 'input', attrs: { 'aria-labelledby': 'lG' }, value: '198', left: 860, top: 410 })
  const bBox = new FakeElement({ tag: 'input', attrs: { 'aria-labelledby': 'lB' }, value: '231', left: 900, top: 410 })
  const saveBtn = new FakeElement({ tag: 'button', text: 'Save', left: 900, top: 450, width: 60, height: 28 })
  const gm3Container = new FakeElement({ tag: 'div', children: [visibleHue, hexBox, rBox, gBox, bBox, saveBtn] })
  const body = new FakeElement({ tag: 'body', children: [menuInput, menuOption, addCustomBtn, hiddenHue, gm3Container] })
  const root = new FakeElement({ tag: 'html', children: [body] })
  Object.assign(globalThis, {
    Element: FakeElement,
    innerWidth: 1200,
    innerHeight: 800,
    getComputedStyle: el => ({ display: 'block', visibility: 'visible', opacity: el === visibleHue ? '0' : '1' }),
    document: {
      body,
      documentElement: root,
      activeElement: hexBox,
      getElementById: id => labelsById[id] ? { textContent: labelsById[id] } : null,
      querySelectorAll: selector => root.querySelectorAll(selector),
      elementFromPoint: (x, y) => [menuOption, addCustomBtn, hexBox, saveBtn]
        .find(el => x >= el.left && x < el.left + el.width && y >= el.top && y < el.top + el.height) ?? null,
    },
  })
  try {
    const search = docsPageProbe('menuSearch')
    assert.equal(search.present, true)
    assert.equal(search.value, 'Table options')
    const item = docsPageProbe('tableMenuItem', { name: 'Table options' })
    assert.equal(item.present, true)
    assert.deepEqual(item.point, { x: 80, y: 72 })
    const cMenu = docsPageProbe('colorMenu', { attribute: 'color', value: '#b4c6e7' })
    assert.equal(cMenu.open, true)
    assert.deepEqual(cMenu.customPoint, { x: 830, y: 310 })
    const cDlg = docsPageProbe('colorDialog')
    assert.equal(cDlg.open, true)
    assert.equal(cDlg.value, '#b4c6e7')
    assert.equal(cDlg.parsed, '#b4c6e7')
    assert.deepEqual(cDlg.okPoint, { x: 930, y: 464 })
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
})

test('docsFormatMany clicks exact preset color swatches directly without opening the custom dialog', async () => {
  const fake = fakeFormatManyDocs({
    blocks: [{
      kind: 'para',
      style: 'P',
      text: 'Title line',
      marked: 'Title line',
      runs: [{ text: 'Title line', bold: false, italic: false, underline: false, strike: false, color: '#000000', highlight: 'none' }],
    }],
  })
  const origRun = fake.io.runInTab
  const origClick = fake.io.trustedClick
  const clicked = []
  fake.io.runInTab = async (tabId, func, [command, args]) => {
    if (command === 'colorMenu') {
      const open = fake.state.colorMenuOpen
      return { ok: true, open, presetPoint: open && args.value === '#3f3f3f' ? { x: 25, y: 20 } : undefined, customPoint: open ? { x: 12, y: 20 } : undefined }
    }
    return origRun(tabId, func, [command, args])
  }
  fake.io.trustedClick = async (tabId, x, y) => {
    clicked.push(x)
    if (x === 25) {
      fake.state.blocks[0].runs[0].color = '#3f3f3f'
      fake.state.colorMenuOpen = false
      return
    }
    return origClick(tabId, x, y)
  }
  const result = await docsFormatMany({}, { action: 'format_many', edits: [{ text: 'Title line', color: '#3f3f3f' }] }, fake.io)
  assert.equal(result.docs.status, 'completed', JSON.stringify(result.docs))
  assert.equal(clicked.includes(25), true, 'clicked stabilized presetPoint')
  assert.equal(clicked.includes(12), false, 'never opened custom dialog')
})

test('docsPageProbe fontControl resolves plain Font option after plain paragraph-style option', () => {
  const previous = ['document', 'getComputedStyle', 'Element', 'innerWidth', 'innerHeight']
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  class FakeElement {
    constructor(opts = {}) {
      this.role = opts.role ?? ''
      this.tag = (opts.tag ?? 'div').toLowerCase()
      this.attrs = { ...(opts.attrs ?? {}) }
      this.innerText = opts.text ?? ''
      this.textContent = opts.text ?? ''
      this.value = opts.value ?? ''
      this.disabled = opts.disabled === true
      this.width = opts.width ?? 80
      this.height = opts.height ?? 28
      this.left = opts.left ?? 10
      this.top = opts.top ?? 71
      this.children = opts.children ?? []
      this.parentElement = null
      this.isConnected = true
      for (const child of this.children) child.parentElement = this
    }
    getAttribute(name) {
      if (name === 'role') return this.role || null
      return this.attrs[name] ?? null
    }
    closest(selector) {
      if (selector === '[aria-hidden="true"],[inert]') return null
      return this.parentElement?.closest(selector) ?? null
    }
    matches(selector) {
      return selector.split(',').some(part => part.trim() === this.tag)
    }
    contains(other) {
      let cur = other
      while (cur) {
        if (cur === this) return true
        cur = cur.parentElement
      }
      return false
    }
    querySelectorAll(selector) {
      const results = []
      const walk = node => {
        for (const child of node.children) {
          const match = selector.split(',').some(sel => {
            const s = sel.trim()
            if (s === 'input' || s === 'textarea' || s === 'button') return child.tag === s
            const roleMatch = /^\[role="([^"]+)"\]$/u.exec(s)
            return roleMatch && child.role === roleMatch[1]
          })
          if (match) results.push(child)
          walk(child)
        }
      }
      walk(this)
      return results
    }
    getBoundingClientRect() {
      return { left: this.left, top: this.top, width: this.width, height: this.height, right: this.left + this.width, bottom: this.top + this.height }
    }
  }
  const makeToolbar = optionSpecs => {
    const options = optionSpecs.map((spec, index) => new FakeElement({
      tag: 'div',
      role: 'option',
      text: spec.text,
      attrs: spec.ariaLabel ? { 'aria-label': spec.ariaLabel } : {},
      left: 311 + index * 129,
      top: 71,
    }))
    const toolbar = new FakeElement({
      tag: 'div',
      role: 'toolbar',
      attrs: { 'aria-label': 'Main' },
      children: options,
      left: 0,
      top: 64,
      width: 1100,
      height: 40,
    })
    const body = new FakeElement({ tag: 'body', children: [toolbar] })
    const root = new FakeElement({ tag: 'html', children: [body] })
    Object.assign(globalThis, {
      Element: FakeElement,
      innerWidth: 1162,
      innerHeight: 770,
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      document: {
        body,
        documentElement: root,
        activeElement: null,
        getElementById: () => null,
        querySelectorAll: selector => root.querySelectorAll(selector),
        elementFromPoint: (x, y) => options
          .find(el => x >= el.left && x < el.left + el.width && y >= el.top && y < el.top + el.height) ?? null,
      },
    })
  }
  try {
    // Plain paragraph style ("Title") + plain font ("Arial") right after applying Title on a blank doc
    makeToolbar([{ text: 'Title' }, { text: 'Arial' }])
    assert.deepEqual(docsPageProbe('toolbar'), { ok: true, controlName: 'Arial', font: 'Arial' })
    assert.deepEqual(docsPageProbe('fontControl'), { ok: true, point: { x: 480, y: 85 }, disabled: false })
    assert.deepEqual(docsPageProbe('format', { attributes: ['paragraph_style', 'font'] }), {
      ok: true,
      paragraphStyle: 'Title',
      paragraphStylePoint: { x: 351, y: 85 },
      font: 'Arial',
    })

    // Prefixed Styles list + plain font
    makeToolbar([{ ariaLabel: 'Styles list. Normal text selected.' }, { text: 'Roboto' }])
    assert.deepEqual(docsPageProbe('toolbar'), { ok: true, controlName: 'Roboto', font: 'Roboto' })

    // Explicit prefixed Font list still takes precedence
    makeToolbar([{ text: 'Subtitle' }, { ariaLabel: 'Font list. Playfair Display selected.' }])
    assert.deepEqual(docsPageProbe('toolbar'), {
      ok: true,
      controlName: 'Font list. Playfair Display selected.',
      font: 'Playfair Display',
    })

    // Fail closed if next option is Font size list or missing, or if Styles anchor is duplicated
    makeToolbar([{ text: 'Title' }, { ariaLabel: 'Font size list. 26 selected.' }])
    assert.equal(docsPageProbe('toolbar').code, 'CONTROL_NOT_FOUND')
    makeToolbar([{ text: 'Title' }])
    assert.equal(docsPageProbe('toolbar').code, 'CONTROL_NOT_FOUND')
    makeToolbar([{ text: 'Title' }, { text: 'Subtitle' }, { text: 'Arial' }])
    assert.equal(docsPageProbe('toolbar').code, 'AMBIGUOUS_CONTROL')
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
})

test('S3b docsFormatMany applies strikethrough, superscript, subscript, align, and Ctrl+K link with export verification', async () => {
  const blocks = [
    { kind: 'para', style: 'P', text: 'Strike old, visit Docs Site, H2O and x2.', align: 'left', runs: [{ text: 'Strike old, visit Docs Site, H2O and x2.', bold: false, italic: false, underline: false, strike: false, superscript: false, subscript: false, font: 'Arial', fontSize: 11, color: '#000000', highlight: 'none', href: undefined }] },
    { kind: 'para', style: 'P', text: 'Center this line', align: 'left', runs: [{ text: 'Center this line', bold: false, italic: false, underline: false, strike: false, superscript: false, subscript: false, font: 'Arial', fontSize: 11, color: '#000000', highlight: 'none', href: undefined }] },
  ]
  const renderHtml = () => {
    const pHtml = blocks.map(b => {
      const spans = b.runs.map(r => {
        const decls = [
          `font-family:'${r.font}'`,
          `font-size:${r.fontSize}pt`,
          `font-weight:${r.bold ? 700 : 400}`,
          `font-style:${r.italic ? 'italic' : 'normal'}`,
          `color:${r.color}`,
          r.highlight && r.highlight !== 'none' ? `background-color:${r.highlight}` : '',
          r.underline && r.strike ? 'text-decoration:underline line-through' : r.underline ? 'text-decoration:underline' : r.strike ? 'text-decoration:line-through' : 'text-decoration:none',
          r.superscript ? 'vertical-align:super' : r.subscript ? 'vertical-align:sub' : 'vertical-align:baseline',
        ].filter(Boolean).join(';')
        // Drive exports an internal link without its `#bookmark=` / `#heading=` prefix (live 2026-12-01).
        const inner = !r.href ? r.text
          : r.href.startsWith('#') ? `<a href="${r.href.replace(/^#(?:bookmark|heading)=/u, '#')}">${r.text}</a>`
            : `<a href="https://www.google.com/url?q=${encodeURIComponent(r.href)}&sa=D">${r.text}</a>`
        return `<span style="${decls}">${inner}</span>`
      }).join('')
      return `<p style="text-align:${b.align}">${spans}</p>`
    }).join('')
    return `<html><body>${pHtml}</body></html>`
  }
  const state = {
    findOpen: false, findQuery: '', findMatches: [], findCurrent: 0,
    selection: undefined, linkOpen: false, linkValue: '', linkFocused: false,
    now: 1000, keys: [],
  }
  const findAll = query => {
    const out = []
    const q = String(query).toLowerCase()
    if (!q) return out
    for (const [blockIndex, b] of blocks.entries()) {
      const hay = b.text.toLowerCase()
      for (let pos = hay.indexOf(q); pos >= 0; pos = hay.indexOf(q, pos + q.length)) {
        out.push({ blockIndex, start: pos, end: pos + q.length })
      }
    }
    return out
  }
  const mutateRange = fn => {
    const sel = state.selection
    const block = blocks[sel.blockIndex]
    const chars = []
    for (const run of block.runs) {
      for (let i = 0; i < run.text.length; i += 1) chars.push({ ...run, text: run.text[i] })
    }
    for (let i = sel.start; i < sel.end; i += 1) fn(chars[i], i === sel.start)
    const merged = []
    for (const ch of chars) {
      const prev = merged.at(-1)
      const same = prev && ['bold', 'italic', 'underline', 'strike', 'superscript', 'subscript', 'font', 'fontSize', 'color', 'highlight', 'href'].every(k => prev[k] === ch[k])
      if (same) prev.text += ch.text
      else merged.push({ ...ch })
    }
    block.runs = merged
  }
  const tab = { id: 9, url: DOCS_URL }
  const io = {
    now: () => state.now,
    sleep: async ms => { state.now += ms },
    getWindowId: async () => 1,
    getActiveTab: async () => ({ ...tab }),
    getTab: async () => ({ ...tab }),
    withDebugger: async (_tabId, fn) => fn(),
    fetchExport: async () => ({ body: renderHtml() }),
    snapshot: async () => ({ tab, image: 'x', labels: [] }),
    runInTab: async (_tabId, _func, [command, args]) => {
      if (command === 'documentContent') return { ok: true, present: true, focused: true }
      if (command === 'focusDocument') return { ok: true, focused: true }
      if (command === 'find') {
        const total = state.findMatches.length
        return { ok: true, open: state.findOpen, enabled: state.findOpen, focused: state.findOpen, value: state.findQuery, match: { current: total ? state.findCurrent : 0, total, text: `${total ? state.findCurrent : 0} of ${total}` } }
      }
      if (command === 'setFind') {
        state.findQuery = args.value
        state.findMatches = findAll(args.value)
        state.findCurrent = state.findMatches.length ? 1 : 0
        return { ok: true, readback: true, value: state.findQuery }
      }
      if (command === 'documentSelection') {
        if (!state.selection) return { ok: true, present: true, collapsed: true, text: '' }
        const b = blocks[state.selection.blockIndex]
        return { ok: true, present: true, collapsed: false, text: b.text.slice(state.selection.start, state.selection.end) }
      }
      if (command === 'linkDialog') {
        return {
          ok: true, open: state.linkOpen, enabled: state.linkOpen, focused: state.linkFocused,
          value: state.linkValue,
          point: state.linkOpen ? { x: 210, y: 120 } : undefined,
          applyPoint: state.linkOpen && state.linkValue.length > 0 ? { x: 310, y: 120 } : undefined,
        }
      }
      if (command === 'saveStatus') return { ok: true, available: true, label: 'Document status: Saved to Drive.', saving: false, saved: true }
      throw new Error(`unexpected probe ${command}`)
    },
    dispatchTrustedKey: async (_tabId, spec, mask) => {
      const k = spec.key.toLowerCase()
      state.keys.push(`${k}:${mask}`)
      if (k === 'f' && mask === 2) { state.findOpen = true; return }
      if (state.findOpen && k === 'enter') {
        const total = state.findMatches.length
        if (total) state.findCurrent = mask === 8 ? (state.findCurrent - 2 + total) % total + 1 : state.findCurrent % total + 1
        return
      }
      if (state.findOpen && k === 'escape') {
        state.findOpen = false
        state.selection = state.findMatches[state.findCurrent - 1]
        return
      }
      if (k === 'k' && mask === 2) { state.linkOpen = true; state.linkFocused = true; state.linkValue = ''; return }
      if (k === 'escape' && state.linkOpen) { state.linkOpen = false; return }
      if (k === '5' && mask === 9) { mutateRange(ch => { ch.strike = !ch.strike }); return }
      if (k === '.' && mask === 2) { mutateRange(ch => { ch.superscript = !ch.superscript; if (ch.superscript) ch.subscript = false }); return }
      if (k === ',' && mask === 2) { mutateRange(ch => { ch.subscript = !ch.subscript; if (ch.subscript) ch.superscript = false }); return }
      if (mask === 10 && ['l', 'e', 'r', 'j'].includes(k)) {
        const map = { l: 'left', e: 'center', r: 'right', j: 'justify' }
        blocks[state.selection.blockIndex].align = map[k]
        return
      }
    },
    insertTrustedText: async (_tabId, text) => {
      if (state.linkOpen) state.linkValue = text
    },
    trustedClick: async (_tabId, x) => {
      if (x === 310 && state.linkOpen) {
        const url = state.linkValue
        mutateRange(ch => { ch.href = url; ch.color = '#1155cc'; ch.underline = true })
        state.linkOpen = false
        state.selection = undefined
      }
    },
  }

  const res = await docsFormatMany({}, {
    action: 'format_many',
    edits: [
      { text: 'old', strikethrough: true },
      { text: 'Docs Site', link: 'https://example.com' },
      { text: '2', occurrence: 1, subscript: true },
      { text: '2', occurrence: 2, superscript: true },
      { text: 'Center this line', align: 'center' },
    ],
  }, io)
  assert.equal(res.docs.status, 'completed', JSON.stringify(res.docs))
  assert.equal(res.docs.verifiedCount, 5)
  assert.equal(blocks[1].align, 'center')
  assert.ok(blocks[0].runs.some(r => r.text === 'old' && r.strike === true))
  assert.ok(blocks[0].runs.some(r => r.text === 'Docs Site' && r.href === 'https://example.com'))
  assert.ok(blocks[0].runs.some(r => r.text === '2' && r.subscript === true))
  assert.ok(blocks[0].runs.some(r => r.text === '2' && r.superscript === true))

  // Re-running identical batch reports already_applied without pressing any formatting shortcuts
  const keysBefore = state.keys.length
  const again = await docsFormatMany({}, {
    action: 'format_many',
    edits: [
      { text: 'old', strikethrough: true },
      { text: 'Docs Site', link: 'https://example.com' },
      { text: 'Center this line', align: 'center' },
    ],
  }, io)
  assert.equal(again.docs.status, 'already_applied', JSON.stringify(again.docs))
  const newKeys = state.keys.slice(keysBefore)
  assert.equal(newKeys.some(k => k === '5:9' || k === 'k:2' || k === 'e:10'), false, 'already_applied edits send no formatting shortcuts')

  // Live 2026-12-01: a `#bookmark=` link applies through Ctrl+K and Drive exports
  // it as `#id…`; that turn reported 0/3 verified although every edit had landed.
  const internal = await docsFormatMany({}, { action: 'format_many', edits: [{ text: 'visit', link: '#bookmark=id.nbzq3bw2d9yd' }] }, io)
  assert.equal(internal.docs.status, 'completed', JSON.stringify(internal.docs))
  assert.equal(internal.docs.verifiedCount, 1)
  assert.ok(blocks[0].runs.some(r => r.text === 'visit' && r.href === '#bookmark=id.nbzq3bw2d9yd'))
  const internalKeys = state.keys.length
  const internalAgain = await docsFormatMany({}, { action: 'format_many', edits: [{ text: 'visit', link: '#bookmark=id.nbzq3bw2d9yd' }] }, io)
  assert.equal(internalAgain.docs.status, 'already_applied', JSON.stringify(internalAgain.docs))
  assert.equal(state.keys.slice(internalKeys).includes('k:2'), false, 'an exported internal link is recognised as already applied')
})

test('docsFindQuery holds transient 0-of-0 recount counters past 80ms while still failing closed on genuine 0-of-0', async () => {
  // Multi-tab Docs can report "0 of 0" for ~200-400ms while recounting after
  // setFind; accepting "0 of 0" after 80ms caused false DOCS_MATCH_NOT_UNIQUE
  // failures on text proven present by the tab export.
  const makeTransientZeroFake = zeroPolls => {
    let pollsAfterSet = 0
    const base = fakeFormatManyDocs({ blocks: [formatManyPara('How this works', 'H2')] })
    const origRun = base.io.runInTab
    base.io.runInTab = async (_tabId, fn, callArgs) => {
      const [command] = callArgs ?? []
      if (command === 'setFind') {
        pollsAfterSet = 0
        return origRun(_tabId, fn, callArgs)
      }
      if (command === 'find' && base.state.findOpen && base.state.findValue === 'How this works') {
        pollsAfterSet += 1
        if (pollsAfterSet <= zeroPolls) {
          return { ok: true, open: true, enabled: true, focused: true, value: 'How this works', match: { current: 0, total: 0, text: '0 of 0' } }
        }
      }
      return origRun(_tabId, fn, callArgs)
    }
    return base
  }

  // 4 polls (~240ms) of transient "0 of 0" before Docs reports "1 of 1" must succeed.
  const transient = makeTransientZeroFake(4)
  const ok = await docsFormatMany({}, { action: 'format_many', edits: [{ text: 'How this works', bold: true }] }, transient.io)
  assert.equal(ok.docs.status, 'completed', JSON.stringify(ok.docs))
  assert.equal(ok.docs.verifiedCount, 1)

  // Genuine persistent "0 of 0" still settles after DOCS_COUNTER_STALE_HOLD_MS and fails closed.
  const genuineZero = makeTransientZeroFake(100)
  const failed = await docsFormatMany({}, { action: 'format_many', edits: [{ text: 'How this works', bold: true }] }, genuineZero.io)
  assert.equal(failed.docs.status, 'failed')
  assert.equal(failed.docs.failure.code, 'DOCS_MATCH_NOT_UNIQUE')
  assert.match(failed.docs.failure.message, /found 0 of 0/u)
})

test('docsOpenFind closes an open Find-and-replace dialog before pressing Ctrl+F, and outline list-marker misses explain prefix omission', async () => {
  // 1. Open Find-and-replace modal is dismissed with Escape before Ctrl+F runs.
  let replaceOpen = true
  const base = fakeFormatManyDocs({ blocks: [formatManyPara('How this works', 'H2')] })
  const origRun = base.io.runInTab
  const origKey = base.io.dispatchTrustedKey
  const trace = []
  base.io.runInTab = async (_tabId, fn, callArgs) => {
    const [command] = callArgs ?? []
    if (command === 'replace') return { ok: true, open: replaceOpen, findEnabled: true, replacementEnabled: true }
    return origRun(_tabId, fn, callArgs)
  }
  base.io.dispatchTrustedKey = async (_tabId, spec, mask) => {
    trace.push(`${spec.key}:${mask}`)
    if (spec.key === 'Escape' && replaceOpen) {
      replaceOpen = false
      return
    }
    return origKey(_tabId, spec, mask)
  }
  const res = await docsFormatMany({}, { action: 'format_many', edits: [{ text: 'How this works', bold: true }] }, base.io)
  assert.equal(res.docs.status, 'completed', JSON.stringify(res.docs))
  assert.equal(replaceOpen, false)
  assert.ok(trace.indexOf('Escape:0') < trace.indexOf('f:2'), `expected Escape before Ctrl+F, got ${JSON.stringify(trace)}`)

  // 2. Query starting with an outline synthetic list marker includes an actionable hint.
  const listBase = fakeFormatManyDocs({ blocks: [formatManyPara('Why Dartmouth (100 words, required):')] })
  await assert.rejects(
    docsFormatMany({}, { action: 'format_many', edits: [{ text: '1. Why Dartmouth (100 words, required):', bold: true }] }, listBase.io),
    error => error.code === 'DOCS_FORMAT_MATCH_NOT_FOUND'
      && /outline list markers/iu.test(error.message)
      && /omit the leading marker/iu.test(error.message),
  )
})
