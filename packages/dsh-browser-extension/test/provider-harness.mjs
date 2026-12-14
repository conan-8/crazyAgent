import { WebSocketServer } from 'ws'
import { apply as applyProvider } from '../lib/index.js'

export function apply(ctx, config = {}) {
  return applyProvider(ctx, { docsMode: true, ...config })
}

export const IMAGE = { data: 'AAAA', mimeType: 'image/jpeg', width: 1, height: 1, bytes: 3 }
export const SCROLL = {
  op: 'scroll',
  tab: { id: 7, title: 'Fixture', url: 'https://example.test/fixture' },
  viewport: { width: 1280, height: 720, dpr: 1 },
  scroll: { x: 0, y: 612, maxY: 2400, container: 'document', atTop: false, atBottom: false },
  moved: { dx: 0, dy: 612 },
  image: IMAGE,
}
export const SNAPSHOT = {
  op: 'snapshot',
  tab: { id: 7, title: 'Fixture', url: 'https://example.test/fixture' },
  viewport: { width: 1280, height: 720, dpr: 1 },
  scroll: { x: 0, y: 0, maxY: 2400, container: 'document', atTop: true, atBottom: false },
  labels: [
    { id: 3, tag: 'button', role: 'button', text: 'Sign in', disabled: false, x: 10, y: 20, w: 80, h: 32 },
    { id: 9, tag: 'a', role: 'link', text: 'Forgot password?', disabled: false, x: 10, y: 60, w: 120, h: 24 },
  ],
  labelCount: 2,
  surfaces: [{ kind: 'canvas', x: 20, y: 100, w: 800, h: 420 }],
  image: IMAGE,
}
export const CLICK = {
  op: 'click',
  tab: { id: 7, title: 'Fixture', url: 'https://example.test/fixture' },
  viewport: { width: 1280, height: 720, dpr: 1 },
  scroll: { x: 0, y: 0, maxY: 2400, container: 'document', atTop: true, atBottom: false },
  clicked: { label: 3, tag: 'button', role: 'button', text: 'Sign in' },
  changed: true,
  signals: ['dom-mutations:2'],
  navigated: false,
  clickMs: 210,
  labels: [
    { id: 3, tag: 'button', role: 'button', text: 'Sign in', disabled: false, x: 10, y: 20, w: 80, h: 32 },
    { id: 9, tag: 'a', role: 'link', text: 'Forgot password?', disabled: false, x: 10, y: 60, w: 120, h: 24 },
  ],
  labelCount: 2,
  image: IMAGE,
}
export const CLICK_AT = {
  op: 'click_at',
  tab: { id: 7, title: 'Fixture', url: 'https://example.test/fixture' },
  viewport: { width: 1280, height: 720, dpr: 1 },
  scroll: { x: 0, y: 0, maxY: 0, container: 'document', atTop: true, atBottom: true },
  point: { space: 'image', x: 100, y: 200, cssX: 80, cssY: 160 },
  points: [{ space: 'image', x: 100, y: 200, cssX: 80, cssY: 160, changed: true, pixelsChanged: 1.4, pixelMean: 3 }],
  trusted: true,
  changed: true,
  changedCount: 1,
  pixelsChanged: 1.4,
  clickMs: 210,
  labels: [],
  surfaces: [{ kind: 'canvas', x: 20, y: 100, w: 800, h: 420 }],
  image: IMAGE,
}
export const CLICK_AT_MULTI = {
  op: 'click_at',
  tab: { id: 7, title: 'Fixture', url: 'https://example.test/fixture' },
  viewport: { width: 1280, height: 720, dpr: 1 },
  scroll: { x: 0, y: 0, maxY: 0, container: 'document', atTop: true, atBottom: true },
  points: [
    { space: 'image', x: 100, y: 200, cssX: 80, cssY: 160, changed: true, pixelsChanged: 1.4, pixelMean: 3 },
    { space: 'image', x: 300, y: 400, cssX: 240, cssY: 320, changed: false, pixelsChanged: 0, pixelMean: 0 },
    { space: 'image', x: 500, y: 500, cssX: 400, cssY: 400, changed: true, pixelsChanged: 0.5, pixelMean: 2 },
  ],
  trusted: true,
  changedCount: 2,
  clickMs: 210,
  labels: [],
  surfaces: [{ kind: 'canvas', x: 20, y: 100, w: 800, h: 420 }],
  image: IMAGE,
}
export const CLICK_AT_NONE = {
  op: 'click_at',
  tab: { id: 7, title: 'Fixture', url: 'https://example.test/fixture' },
  viewport: { width: 1280, height: 720, dpr: 1 },
  scroll: { x: 0, y: 0, maxY: 0, container: 'document', atTop: true, atBottom: true },
  view: 'none',
  screenshotSkipped: true,
  points: [
    { space: 'image', x: 100, y: 200, cssX: 80, cssY: 160, changed: null, pixelsChanged: null, pixelMean: null },
    { space: 'image', x: 300, y: 400, cssX: 240, cssY: 320, changed: null, pixelsChanged: null, pixelMean: null },
  ],
  trusted: true,
  changed: null,
  changedCount: null,
  pixelsChanged: null,
  clickMs: 180,
}
export const CLICK_AT_OFFSCREEN = {
  op: 'click_at',
  tab: CLICK_AT.tab,
  viewport: CLICK_AT.viewport,
  scroll: CLICK_AT.scroll,
  points: [
    { space: 'image', x: 100, y: 200, cssX: 80, cssY: 160, changed: true, pixelsChanged: 1.4 },
    { space: 'image', x: 300, y: 400, cssX: 240, cssY: 320, changed: true, pixelsChanged: 0.7 },
    { space: 'image', x: 900, y: 700, cssX: 720, cssY: 560, changed: null, pixelsChanged: null, offScreen: true },
  ],
  offScreenCount: 1,
  staleScroll: { fromY: 100, toY: 160, dy: 60 },
  changedCount: 2,
  trusted: true,
  clickMs: 210,
  labels: [],
  surfaces: [],
  image: IMAGE,
}
export const CLICK_AT_OFFSCREEN_SINGLE = {
  op: 'click_at',
  tab: CLICK_AT.tab,
  viewport: CLICK_AT.viewport,
  scroll: CLICK_AT.scroll,
  point: { space: 'image', x: 900, y: 700, cssX: 720, cssY: 560, changed: null, offScreen: true },
  points: [{ space: 'image', x: 900, y: 700, cssX: 720, cssY: 560, changed: null, offScreen: true }],
  offScreenCount: 1,
  changed: null,
  trusted: true,
  clickMs: 180,
  labels: [],
  surfaces: [],
  image: IMAGE,
}
export const CLICK_SCROLLED = {
  ...CLICK,
  scrolledIntoView: true,
  scroll: { ...CLICK.scroll, y: 120, dy: 120, atTop: false },
}
export const CLICK_SCROLLED_SMALL = {
  ...CLICK,
  scrolledIntoView: true,
  scroll: { ...CLICK.scroll, dy: 3 },
}
export const SELECT = {
  op: 'select_option',
  tab: { id: 7, title: 'Fixture', url: 'https://example.test/fixture' },
  viewport: { width: 1280, height: 720, dpr: 1 },
  scroll: { x: 0, y: 0, maxY: 0, container: 'document', atTop: true, atBottom: true },
  selected: { value: 'ca', text: 'Canada' },
  selectedIndex: 1,
  labels: [],
  image: IMAGE,
}
export const HOVER = {
  op: 'hover',
  tab: { id: 7, title: 'Fixture', url: 'https://example.test/fixture' },
  viewport: { width: 1280, height: 720, dpr: 1 },
  scroll: { x: 0, y: 0, maxY: 0, container: 'document', atTop: true, atBottom: true },
  hovered: { label: 5, tag: 'button', role: 'button', text: 'Menu' },
  labels: [{ id: 6, tag: 'button', role: 'button', text: 'Menu item', disabled: false, x: 10, y: 40, w: 90, h: 30 }],
  image: IMAGE,
}
export const READ_TEXT = {
  op: 'read_text',
  tab: { id: 7, title: 'Fixture', url: 'https://example.test/fixture' },
  scope: 'page',
  viewport: { width: 1280, height: 720, dpr: 1 },
  scroll: { x: 0, y: 0, maxY: 2400, container: 'document', atTop: true, atBottom: false },
  text: 'ALPHA-MARKER\nBETA-MARKER',
  totalChars: 24,
  offset: 0,
  maxChars: 12000,
  truncated: true,
  nextOffset: 24,
  totalMs: 7,
}
export const FIND = {
  op: 'find',
  view: 'none',
  screenshotSkipped: true,
  tab: { id: 7, title: 'Fixture', url: 'https://example.test/fixture' },
  find: { query: 'silver key', matchCount: 2, countExact: true, returnedCount: 2, truncated: false, revealed: false },
  matches: [
    { occurrence: 1, snippet: 'The silver key is nearby', source: 'text', tag: 'p', role: '', inViewport: false },
    { occurrence: 2, snippet: 'Silver key', source: 'accessible-name', tag: 'button', role: 'button', inViewport: true, label: 6 },
  ],
}
export const FIND_REVEAL = {
  ...SNAPSHOT,
  op: 'find',
  find: { ...FIND.find, returnedCount: 1, occurrence: 2, revealed: true },
  matches: [FIND.matches[1]],
  reveal: { inViewport: true, moved: true },
}
export const TABS = {
  op: 'tabs.list',
  tabs: [
    { id: 7, title: 'Fixture', url: 'https://example.test/fixture', active: true, pinned: false, status: 'complete' },
    { id: 8, title: 'Second Tab', url: 'https://example.test/two', active: false, pinned: false, status: 'complete' },
  ],
}
export const PLACES = {
  op: 'places.search',
  query: 'project',
  sources: ['shortcuts', 'bookmarks', 'history'],
  limit: 2,
  places: [
    { source: 'shortcuts', title: 'Project board', url: 'https://example.test/board' },
    { source: 'bookmarks', title: 'Saved project', url: 'https://example.test/saved', dateAdded: 1700000000000 },
    { source: 'history', title: 'Recent project', url: 'https://example.test/recent', visitCount: 12, lastVisitTime: 1700000001000 },
  ],
  counts: { shortcuts: 1, bookmarks: 1, history: 1 },
}
export const TYPE = {
  op: 'type',
  tab: { id: 7, title: 'Fixture', url: 'https://example.test/fixture' },
  viewport: { width: 1280, height: 720, dpr: 1 },
  scroll: { x: 0, y: 0, maxY: 0, container: 'document', atTop: true, atBottom: true },
  typed: {
    label: 7,
    chars: 12,
    mode: 'replace',
    submitted: false,
    method: 'dom',
    beforeChars: 0,
    afterChars: 12,
    valuePreview: 'jane@example.com',
  },
  changed: true,
  signals: ['dom-mutations:2'],
  labels: [{ id: 7, tag: 'input', role: 'textbox', text: 'Email', disabled: false, x: 10, y: 20, w: 200, h: 32 }],
  labelCount: 1,
  image: IMAGE,
}
export const TYPE_FOCUSED = {
  ...TYPE,
  typed: {
    chars: 5,
    mode: 'append',
    submitted: true,
    method: 'trusted',
    beforeChars: 0,
    afterChars: 5,
    valuePreview: 'hello',
  },
  labels: [],
  labelCount: 0,
}
export const TYPE_TRUSTED_FOCUS = {
  ...TYPE_FOCUSED,
  typed: {
    ...TYPE_FOCUSED.typed,
    submitted: false,
    method: 'trusted-focus',
  },
}
export const TYPE_PASSWORD = {
  ...TYPE,
  typed: {
    label: 8,
    chars: 12,
    mode: 'replace',
    submitted: false,
    method: 'trusted',
    beforeChars: 0,
    afterChars: 12,
    valuePreview: '[password 12 chars]',
  },
  labels: [{ id: 8, tag: 'input', role: 'textbox', text: 'Password', disabled: false, x: 10, y: 60, w: 200, h: 32 }],
}
export const TYPE_UNCHANGED = {
  ...TYPE,
  typed: {
    label: 7,
    chars: 3,
    mode: 'replace',
    submitted: false,
    method: 'dom',
    beforeChars: 0,
    afterChars: 0,
    valuePreview: '',
  },
  changed: false,
  signals: [],
}
export const CLIPBOARD_COPY = {
  op: 'clipboard',
  action: 'copy',
  clipboard: {
    target: 'virtual',
    system: false,
    chars: 1_234,
    preview: 'Selected article opening sentence about the fixture page…',
    source: 'selection',
  },
  totalMs: 12,
}
export const CLIPBOARD_COPY_LABEL = {
  op: 'clipboard',
  action: 'copy',
  clipboard: {
    target: 'virtual',
    system: false,
    chars: 24,
    preview: 'Forgot password?',
    source: 'label',
    label: 9,
  },
  totalMs: 9,
}
export const CLIPBOARD_READ = {
  op: 'clipboard',
  action: 'read',
  clipboard: {
    target: 'virtual',
    system: false,
    chars: 1_234,
    preview: 'Selected article opening sentence about the fixture page…',
    source: 'selection',
    tabId: 7,
    url: 'https://example.test/fixture',
    at: 1_700_000_000_000,
  },
  text: 'ALPHA-MARKER\nBETA-MARKER',
  totalChars: 1_234,
  offset: 0,
  truncated: true,
  totalMs: 4,
}
export const CLIPBOARD_READ_SYSTEM = {
  op: 'clipboard',
  action: 'read',
  clipboard: {
    target: 'system',
    system: true,
    chars: 24,
    preview: 'CLIPBOARD-SYSTEM-MARKER',
  },
  text: 'CLIPBOARD-SYSTEM-MARKER',
  totalChars: 24,
  offset: 0,
  truncated: false,
  totalMs: 5,
}
export const CLIPBOARD_WRITE = {
  op: 'clipboard',
  action: 'write',
  clipboard: {
    target: 'virtual',
    system: false,
    chars: 11,
    preview: 'hello world',
    source: 'write',
  },
  totalMs: 3,
}
export const CLIPBOARD_CLEAR = {
  op: 'clipboard',
  action: 'clear',
  clipboard: {
    target: 'virtual',
    system: false,
    chars: 0,
    cleared: true,
  },
  totalMs: 2,
}
export const CLIPBOARD_PASTE = {
  op: 'clipboard',
  action: 'paste',
  tab: TYPE.tab,
  viewport: TYPE.viewport,
  scroll: TYPE.scroll,
  clipboard: {
    target: 'virtual',
    system: false,
    chars: 16,
    preview: 'jane@example.com',
    source: 'selection',
  },
  pasted: { chars: 16, mode: 'replace', label: 7, via: 'virtual', submitted: false },
  typed: {
    label: 7,
    chars: 16,
    mode: 'replace',
    submitted: false,
    method: 'dom',
    beforeChars: 0,
    afterChars: 16,
    valuePreview: 'jane@example.com',
  },
  changed: true,
  signals: ['dom-mutations:1'],
  labels: TYPE.labels,
  labelCount: 1,
  image: IMAGE,
}
export const CLIPBOARD_PASTE_COMPACT = {
  ...CLIPBOARD_PASTE,
  view: 'compact',
  screenshotSkipped: true,
  labels: [],
  labelCount: 0,
  labelsDelta: { count: 0, unchanged: 0, addedCount: 0, removedCount: 0, added: [] },
  image: undefined,
}
export const CLIPBOARD_PASTE_KEYS = {
  op: 'clipboard',
  action: 'paste',
  tab: TYPE.tab,
  viewport: TYPE.viewport,
  scroll: TYPE.scroll,
  clipboard: { target: 'system', system: true, chars: null, rich: true },
  pasted: { chars: null, mode: 'keys', label: 7, via: 'keys', trusted: true, rich: true },
  pressed: { key: 'v', modifiers: ['ctrl'], trusted: true },
  changed: true,
  signals: ['fingerprint-changed'],
  labels: [],
  labelCount: 0,
  image: IMAGE,
}
export const CLIPBOARD_PASTE_SYSTEM_TEXT = {
  ...CLIPBOARD_PASTE,
  clipboard: {
    target: 'system',
    system: true,
    chars: 24,
    preview: 'CLIPBOARD-SYSTEM-MARKER',
    source: 'system',
  },
  pasted: { chars: 24, mode: 'append', label: 7, via: 'system', submitted: false },
  typed: { ...CLIPBOARD_PASTE.typed, chars: 24, mode: 'append', afterChars: 24, valuePreview: 'CLIPBOARD-SYSTEM-MARKER' },
}
export const PRESS_KEY = {
  op: 'press_key',
  tab: { id: 7, title: 'Fixture', url: 'https://example.test/fixture' },
  viewport: { width: 1280, height: 720, dpr: 1 },
  scroll: { x: 0, y: 0, maxY: 0, container: 'document', atTop: true, atBottom: true },
  pressed: { key: 'KeyA', modifiers: ['ctrl'], trusted: true },
  changed: true,
  signals: ['dom-mutations:1'],
  labels: [],
  image: IMAGE,
}
export const PRESS_KEY_SYNTHETIC = {
  ...PRESS_KEY,
  pressed: { key: 'Enter', modifiers: [], trusted: false },
  changed: false,
  signals: [],
}
export const NAVIGATE = {
  op: 'navigate',
  tab: { id: 7, title: 'Fixture', url: 'https://example.test/fixture' },
  viewport: { width: 1280, height: 720, dpr: 1 },
  scroll: { x: 0, y: 0, maxY: 0, container: 'document', atTop: true, atBottom: true },
  navigated: {
    requestedUrl: 'https://example.test/docs',
    fromUrl: 'https://example.test/start',
    toUrl: 'https://example.test/docs',
    tabId: 7,
    newTab: false,
    status: 'complete',
    timedOut: false,
    waitMs: 812,
  },
  changed: true,
  signals: ['navigated'],
  labels: [],
  image: IMAGE,
}
export const NAVIGATE_NEW_TAB = {
  ...NAVIGATE,
  tab: { id: 8, title: 'Fixture Docs', url: 'https://example.test/docs' },
  navigated: { ...NAVIGATE.navigated, newTab: true, tabId: 8 },
}
export const NAVIGATE_FROM_BROWSER_PAGE = {
  ...NAVIGATE,
  tab: { id: 9, title: 'Fixture Docs', url: 'https://example.test/docs' },
  navigated: { ...NAVIGATE.navigated, fromUrl: 'edge://newtab/', newTab: true, newTabReason: 'browser-page', tabId: 9 },
}
export const NAVIGATE_HISTORY = {
  ...NAVIGATE,
  navigated: {
    fromUrl: 'https://example.test/b',
    toUrl: 'https://example.test/a',
    tabId: 7,
    newTab: false,
    history: 'back',
    status: 'complete',
    timedOut: false,
    waitMs: 120,
  },
}
export const NAVIGATE_TIMEOUT = {
  ...NAVIGATE,
  navigated: {
    requestedUrl: 'https://example.test/slow',
    fromUrl: 'https://example.test/docs',
    toUrl: 'https://example.test/slow',
    tabId: 7,
    newTab: false,
    status: 'loading',
    timedOut: true,
    waitMs: 10000,
  },
  changed: false,
  signals: [],
}
export const WAIT_FOR = {
  op: 'wait_for',
  tab: { id: 7, title: 'Fixture', url: 'https://example.test/fixture' },
  viewport: { width: 1280, height: 720, dpr: 1 },
  scroll: { x: 0, y: 0, maxY: 0, container: 'document', atTop: true, atBottom: true },
  waited: { conditions: { text: 'READY' }, found: true, timedOut: false, elapsedMs: 812 },
  changed: true,
  labels: [],
  image: IMAGE,
}
export const WAIT_FOR_TIMEOUT = {
  ...WAIT_FOR,
  waited: { conditions: { text: 'NEVER' }, found: false, timedOut: true, elapsedMs: 10000 },
  changed: false,
  signals: [],
}
export const DOCS_SET_FONT = {
  op: 'docs',
  tab: { id: 7, title: 'Fixture Docs', url: 'https://docs.example.test/document' },
  viewport: { width: 1280, height: 720, dpr: 1 },
  scroll: { x: 0, y: 0, maxY: 0, container: 'document', atTop: true, atBottom: true },
  docs: {
    action: 'set_font',
    status: 'applied',
    matchCount: 1,
    fontAdded: true,
    verifiedBy: 'toolbar',
  },
  labels: [],
  image: IMAGE,
}
export const SELECT_RANGE = {
  op: 'select',
  tab: CLICK.tab,
  viewport: CLICK.viewport,
  scroll: CLICK.scroll,
  selected: {
    from: { x: 100, y: 100, cssX: 80, cssY: 80 },
    to: { x: 500, y: 200, cssX: 400, cssY: 160 },
    chars: 128,
    textPreview: 'Bold heading text and more content',
  },
  changed: true,
  signals: ['selection'],
  labels: [],
  image: IMAGE,
}
export const SELECT_COLLAPSED = {
  op: 'select',
  tab: CLICK.tab,
  viewport: CLICK.viewport,
  scroll: CLICK.scroll,
  selected: { collapsed: true, chars: 0, from: { x: 10, y: 10 }, to: { x: 10, y: 10 } },
  changed: false,
  signals: [],
  labels: [],
  image: IMAGE,
}
export const SELECT_COMPACT = {
  op: 'select',
  view: 'compact',
  tab: CLICK.tab,
  viewport: CLICK.viewport,
  scroll: CLICK.scroll,
  selected: { from: { x: 100, y: 100 }, to: { x: 500, y: 200 }, chars: 128, textPreview: 'Bold heading text' },
  changed: true,
  signals: ['selection'],
  labelsDelta: { count: 42, unchanged: 42, addedCount: 0, removedCount: 0, added: [] },
  labelCount: 42,
  screenshotSkipped: true,
}
export const SELECT_NONE = {
  op: 'select',
  view: 'none',
  tab: CLICK.tab,
  viewport: CLICK.viewport,
  scroll: CLICK.scroll,
  selected: { from: { x: 100, y: 100 }, to: { x: 500, y: 200 }, chars: 128, textPreview: 'Bold heading text' },
  changed: true,
  signals: ['selection'],
  labelCount: 42,
  screenshotSkipped: true,
}
export const CLICK_COMPACT = {
  op: 'click',
  view: 'compact',
  tab: CLICK.tab,
  viewport: CLICK.viewport,
  scroll: CLICK.scroll,
  clicked: CLICK.clicked,
  changed: true,
  signals: ['dom-mutations:2'],
  labelsDelta: { count: 41, unchanged: 39, addedCount: 1, removedCount: 1, added: [{ id: 57, role: 'button', text: 'Bold', disabled: false }] },
  labelCount: 41,
  screenshotSkipped: true,
}
export const CLICK_NONE = {
  op: 'click',
  view: 'none',
  tab: CLICK.tab,
  viewport: CLICK.viewport,
  scroll: CLICK.scroll,
  clicked: CLICK.clicked,
  changed: true,
  signals: ['dom-mutations:2'],
  labelCount: 2,
  screenshotSkipped: true,
}
export const TYPE_COMPACT = {
  op: 'type',
  view: 'compact',
  tab: TYPE.tab,
  viewport: TYPE.viewport,
  scroll: TYPE.scroll,
  typed: TYPE.typed,
  changed: true,
  signals: ['dom-mutations:2'],
  labelsDelta: { count: 42, unchanged: 42, addedCount: 0, removedCount: 0, added: [] },
  labelCount: 42,
  screenshotSkipped: true,
}
export const CLICK_AT_COMPACT = {
  op: 'click_at',
  view: 'compact',
  tab: CLICK_AT.tab,
  viewport: CLICK_AT.viewport,
  scroll: CLICK_AT.scroll,
  points: CLICK_AT_MULTI.points.slice(0, 2).map(point => ({ ...point, changed: null, pixelsChanged: null, pixelMean: null })),
  trusted: true,
  changedCount: null,
  clickMs: 180,
  labelsDelta: { count: 42, unchanged: 41, addedCount: 1, removedCount: 1, added: [{ id: 57, role: 'button', text: 'Bold', disabled: false }] },
  labelCount: 42,
  screenshotSkipped: true,
}
export const BATCH_OK = {
  op: 'batch',
  view: 'full',
  totalMs: 1290,
  batch: { total: 3, executed: 3, succeeded: 3, ok: true, stoppedEarly: false, elapsedMs: 1240, viewMs: 50 },
  actions: [
    { index: 1, op: 'click', ok: true, changed: true, signals: ['dom-mutations:1'], clicked: CLICK.clicked },
    { index: 2, op: 'type', ok: true, changed: true, signals: ['dom-mutations:1'], typed: { ...TYPE.typed, chars: 5, afterChars: 5, valuePreview: 'hello' } },
    { index: 3, op: 'press_key', ok: true, changed: true, signals: ['dom-mutations:1'], pressed: { key: 'Enter', modifiers: [], trusted: true } },
  ],
  labels: CLICK.labels,
  labelCount: 2,
  labelMs: 5,
  surfaces: [{ kind: 'canvas', x: 20, y: 100, w: 800, h: 420 }],
  tab: CLICK.tab,
  viewport: CLICK.viewport,
  scroll: CLICK.scroll,
  captureMs: 40,
  encodeMs: 20,
  image: IMAGE,
}
export const BATCH_STOPPED = {
  op: 'batch',
  view: 'compact',
  totalMs: 900,
  batch: { total: 6, executed: 3, succeeded: 2, ok: false, stoppedEarly: true, failedIndex: 3, elapsedMs: 850, viewMs: 10 },
  actions: [
    { index: 1, op: 'click', ok: true, changed: true },
    { index: 2, op: 'type', ok: true, changed: true, typed: { label: 10, chars: 5, mode: 'replace', submitted: false, method: 'dom', beforeChars: 0, afterChars: 5, valuePreview: 'Jane' } },
    { index: 3, op: 'type', ok: false, error: { code: 'UNKNOWN_LABEL', message: 'Label 99 is not in the current view.' } },
  ],
  tab: CLICK.tab,
  viewport: CLICK.viewport,
  scroll: CLICK.scroll,
  labelCount: 39,
  labelMs: 4,
  labelsDelta: { count: 39, unchanged: 39, addedCount: 0, removedCount: 0, added: [] },
  screenshotSkipped: true,
}
export const BATCH_STOP_OFF = {
  op: 'batch',
  view: 'none',
  totalMs: 430,
  batch: { total: 4, executed: 4, succeeded: 3, ok: false, stoppedEarly: false, elapsedMs: 400, viewMs: 0 },
  actions: [
    { index: 1, op: 'click', ok: true, changed: true },
    { index: 2, op: 'click', ok: false, error: { code: 'DETACHED', message: 'Label 9 no longer exists.' } },
    { index: 3, op: 'click', ok: true, changed: false },
    { index: 4, op: 'navigate', ok: true, changed: true, signals: ['navigated'], navigated: { fromUrl: 'https://example.test/fixture', toUrl: 'https://example.test/docs', status: 'complete', timedOut: false, waitMs: 200 } },
  ],
  tab: CLICK.tab,
  viewport: CLICK.viewport,
  scroll: CLICK.scroll,
  screenshotSkipped: true,
}
export const BATCH_SINGLE = {
  op: 'batch',
  view: 'none',
  totalMs: 650,
  batch: { total: 1, executed: 1, succeeded: 1, ok: true, stoppedEarly: false, elapsedMs: 640, viewMs: 0 },
  actions: [{ index: 1, op: 'click', ok: true, changed: true }],
  tab: CLICK.tab,
  viewport: CLICK.viewport,
  scroll: CLICK.scroll,
  screenshotSkipped: true,
}
export const BATCH_CLICK_AT = {
  op: 'batch',
  view: 'none',
  totalMs: 500,
  batch: { total: 2, executed: 2, succeeded: 2, ok: true, stoppedEarly: false, elapsedMs: 480, viewMs: 0 },
  actions: [
    { index: 1, op: 'click_at', ok: true, changed: null, points: [{ x: 1, y: 2 }, { x: 3, y: 4 }], trusted: true },
    { index: 2, op: 'wait_for', ok: true, changed: true, waited: { conditions: { text: 'READY' }, found: true, timedOut: false, elapsedMs: 200 } },
  ],
  tab: CLICK.tab,
  viewport: CLICK.viewport,
  scroll: CLICK.scroll,
  screenshotSkipped: true,
}
export const BATCH_SELECT = {
  op: 'batch',
  view: 'compact',
  totalMs: 620,
  batch: { total: 3, executed: 3, succeeded: 3, ok: true, stoppedEarly: false, elapsedMs: 580, viewMs: 20 },
  actions: [
    { index: 1, op: 'select', ok: true, changed: true, signals: ['selection'], selected: { from: { x: 100, y: 100 }, to: { x: 500, y: 200 }, chars: 128, textPreview: 'Bold heading text' } },
    { index: 2, op: 'select', ok: true, changed: false, selected: { collapsed: true, chars: 0 } },
    { index: 3, op: 'press_key', ok: true, changed: true, pressed: { key: 'KeyB', modifiers: ['ctrl'], trusted: true } },
  ],
  tab: CLICK.tab,
  viewport: CLICK.viewport,
  scroll: CLICK.scroll,
  labelCount: 41,
  labelMs: 3,
  labelsDelta: { count: 41, unchanged: 41, addedCount: 0, removedCount: 0, added: [] },
  screenshotSkipped: true,
}

export async function startFakeBridge(options = {}) {
  const delays = options.delays ?? {}
  const docsMode = options.docsMode ?? true
  const sheetsMode = options.sheetsMode ?? false
  const slidesMode = options.slidesMode ?? false
  const respond = options.respond
  const failures = options.failures ?? {}
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  const port = server.address().port
  const activities = []
  const commands = []
  const logEvents = []
  server.on('connection', ws => {
    ws.on('message', data => {
      const message = JSON.parse(data.toString())
      if (message.type === 'hello') {
        ws.send(JSON.stringify({ v: 1, type: 'hello.ok', version: 1 }))
        if (docsMode || sheetsMode || slidesMode) {
          ws.send(JSON.stringify({
            v: 1,
            type: 'turn.context',
            turnId: null,
            prompt: '',
            ...(docsMode ? { docsMode: true } : {}),
            ...(sheetsMode ? { sheetsMode: true } : {}),
            ...(slidesMode ? { slidesMode: true } : {}),
          }))
        }
        return
      }
      if (message.type === 'activity') {
        activities.push(message.activity)
        return
      }
      if (message.type === 'log.event') {
        logEvents.push(message.event)
        return
      }
      if (message.type === 'browser.command') {
        const op = message.command?.op
        const args = message.command?.args ?? {}
        commands.push({ op, args })
        const failure = failures[op]
        if (failure !== undefined) {
          try {
            if (ws.readyState === 1) {
              ws.send(JSON.stringify({
                v: 1,
                type: 'browser.result',
                id: message.id,
                ok: false,
                error: {
                  message: failure.message,
                  ...failure.code === undefined ? {} : { code: failure.code },
                  ...typeof failure.attempted === 'boolean' ? { attempted: failure.attempted } : {},
                  ...typeof failure.mutationPossible === 'boolean' ? { mutationPossible: failure.mutationPossible } : {},
                },
              }))
            }
          } catch {
            // The fake server may be closing during test teardown.
          }
          return
        }
        const send = result => {
          const payload = JSON.stringify({ v: 1, type: 'browser.result', id: message.id, ok: true, result })
          const write = () => {
            try {
              if (ws.readyState === 1) ws.send(payload)
            } catch {
              // The fake server may be closing during test teardown.
            }
          }
          const delay = Number(delays[op]) || 0
          if (delay > 0) setTimeout(write, delay)
          else write()
        }
        const custom = respond?.(op, args)
        if (custom !== undefined) {
          send(custom)
          return
        }
        if (op === 'batch') {
          const actions = Array.isArray(args.actions) ? args.actions : []
          send(actions.some(action => action?.op === 'select') ? BATCH_SELECT
            : args.stop_on_error === false ? BATCH_STOP_OFF
              : actions.length >= 6 ? BATCH_STOPPED
                : actions.length === 3 ? BATCH_OK
                  : actions.length === 2 ? BATCH_CLICK_AT
                    : BATCH_SINGLE)
          return
        }
        if (op === 'select') {
          const from = args.from ?? {}
          const to = args.to ?? {}
          const collapsed = from.x === to.x && from.y === to.y
          send(args.view === 'none' ? SELECT_NONE
            : args.view === 'compact' ? SELECT_COMPACT
              : collapsed ? SELECT_COLLAPSED
                : SELECT_RANGE)
          return
        }
        if (op === 'click_at') {
          send(args.view === 'none' ? CLICK_AT_NONE
            : args.view === 'compact' ? CLICK_AT_COMPACT
              : Array.isArray(args.points) ? CLICK_AT_MULTI
                : CLICK_AT)
          return
        }
        if (op === 'click') {
          send(args.view === 'compact' ? CLICK_COMPACT
            : args.view === 'none' ? CLICK_NONE
              : CLICK)
          return
        }
        if (op === 'type') {
          send(args.view === 'compact' ? TYPE_COMPACT
            : args.text === 'NOCHANGE' ? TYPE_UNCHANGED
              : args.text === 'FOCUS' ? TYPE_TRUSTED_FOCUS
                : args.label === 8 ? TYPE_PASSWORD
                  : args.label === undefined ? TYPE_FOCUSED
                    : TYPE)
          return
        }
        if (op === 'press_key') {
          send(Array.isArray(args.modifiers) && args.modifiers.length > 0 ? PRESS_KEY : PRESS_KEY_SYNTHETIC)
          return
        }
        if (op === 'clipboard') {
          const target = args.target === 'system' ? 'system' : 'virtual'
          const asTarget = result => ({ ...result, clipboard: { ...result.clipboard, target, system: target === 'system' } })
          if (args.action === 'copy') {
            send(asTarget(args.source === 'label' ? CLIPBOARD_COPY_LABEL : CLIPBOARD_COPY))
            return
          }
          if (args.action === 'read') {
            send(target === 'system' ? CLIPBOARD_READ_SYSTEM : CLIPBOARD_READ)
            return
          }
          if (args.action === 'write') {
            send(asTarget(CLIPBOARD_WRITE))
            return
          }
          if (args.action === 'clear') {
            send(CLIPBOARD_CLEAR)
            return
          }
          if (args.action === 'paste') {
            if (target === 'system') {
              send(args.rich === false ? CLIPBOARD_PASTE_SYSTEM_TEXT : CLIPBOARD_PASTE_KEYS)
              return
            }
            const base = args.view === 'compact' ? CLIPBOARD_PASTE_COMPACT : CLIPBOARD_PASTE
            const mode = args.mode === 'append' ? 'append' : 'replace'
            send({
              ...base,
              pasted: { ...base.pasted, mode, ...(args.submit === true ? { submitted: true } : {}) },
              typed: { ...base.typed, mode, ...(args.submit === true ? { submitted: true } : {}) },
            })
            return
          }
        }
        if (op === 'navigate') {
          send(args.history === 'back' ? NAVIGATE_HISTORY
            : args.new_tab === true ? NAVIGATE_NEW_TAB
              : typeof args.url === 'string' && args.url.includes('from-browser-page') ? NAVIGATE_FROM_BROWSER_PAGE
              : typeof args.url === 'string' && args.url.includes('slow') ? NAVIGATE_TIMEOUT
                : NAVIGATE)
          return
        }
        if (op === 'wait_for') {
          send(args.text === 'NEVER' ? WAIT_FOR_TIMEOUT : WAIT_FOR)
          return
        }
        if (op === 'docs') {
          send(DOCS_SET_FONT)
          return
        }
        const result = op === 'scroll' ? SCROLL
          : op === 'tabs.list' ? TABS
            : op === 'places.search' ? PLACES
              : op === 'read_text' ? READ_TEXT
                : op === 'find' ? args.reveal === true ? FIND_REVEAL : FIND
              : op === 'select_option' ? SELECT
                : op === 'hover' ? HOVER
                  : SNAPSHOT
        send(result)
      }
    })
  })
  return { server, url: `ws://127.0.0.1:${port}/bridge`, activities, commands, logEvents }
}

export function makeContext() {
  const tools = new Map()
  const sections = []
  const disposers = []
  const listeners = new Map()
  let provider
  const ctx = {
    logger: { info: () => {} },
    browserUse: {
      register: name => {
        provider = name
        return () => {}
      },
    },
    tools: {
      register: definition => {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    systemPrompt: {
      getSectionOrder: () => 3000,
      section: section => {
        sections.push(section)
        return () => {}
      },
    },
    on: (event, handler) => {
      listeners.set(event, handler)
      return () => listeners.delete(event)
    },
    effect: fn => {
      const iterator = fn()
      let step = iterator.next()
      while (!step.done) {
        if (typeof step.value === 'function') disposers.push(step.value)
        step = iterator.next()
      }
      return () => {
        for (const dispose of disposers.reverse()) dispose()
      }
    },
  }
  return {
    ctx,
    tools,
    sections,
    listeners,
    getProvider: () => provider,
    dispose: () => {
      for (const dispose of disposers.reverse()) dispose()
    },
  }
}

export async function waitFor(predicate, timeoutMs = 2_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('timed out waiting for condition')
}
