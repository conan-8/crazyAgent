import test from 'node:test'
import assert from 'node:assert/strict'
import {
  clickRole,
  normalizeRoleClickName,
  parseRoleClickArgs,
  roleClickFrameOwnershipProbe,
  roleClickProbe,
  roleClickTransition,
  roleClickViewportStabilityProbe,
} from '../../sidepanel/role-click.js'

const URL = 'https://example.test/start'
const OTHER_URL = 'https://example.test/next'
const blankState = () => ({ checked: null, selected: null, expanded: null, pressed: null, current: null })
const control = (id, role, name, extra = {}) => ({
  id,
  role,
  name,
  x: 20,
  y: 30,
  coordinateSpace: 'top',
  disabled: false,
  covered: false,
  hidden: false,
  editor: false,
  state: blankState(),
  ...extra,
})

function fakeRoleClick(options = {}) {
  const state = {
    now: 1_000,
    tab: { id: 7, url: URL, title: 'Start' },
    activeTab: undefined,
    frames: options.frames ?? [{ frameId: 0 }],
    nodes: options.nodes ?? { 0: [] },
    surfaces: options.surfaces ?? 0,
    pending: [],
    viewportSamples: 0,
  }
  const events = []
  const clicks = []
  const snapshots = []
  const invalidations = []
  let driverAccess = 0
  let activeTabs = 0
  const addPending = fake => {
    const ready = state.pending.filter(item => state.now >= item.at)
    state.pending = state.pending.filter(item => state.now < item.at)
    for (const item of ready) {
      if (item.url) {
        state.tab = { ...state.tab, url: item.url, status: item.status }
        continue
      }
      state.nodes[item.frameId].push(item.node)
      if (item.surface) state.surfaces += 1
    }
  }
  const matches = (frameId, step) => (state.nodes[frameId] ?? [])
    .filter(node => !node.hidden && node.role === step.role && normalizeRoleClickName(node.name) === step.name)
    .map(node => ({
      role: node.role,
      name: normalizeRoleClickName(node.name),
      identity: node.id,
      x: node.x,
      y: node.y,
      coordinateSpace: node.coordinateSpace,
      disabled: node.disabled,
      covered: node.covered,
      editor: node.editor,
      ...(node.submenuTrigger ? { submenuTrigger: true } : {}),
      state: { ...node.state },
    }))
  const fake = {
    state,
    events,
    clicks,
    snapshots,
    invalidations,
    activeTabs: () => activeTabs,
    schedule(frameId, node, delayMs, surface = false) {
      state.pending.push({ frameId, node, at: state.now + delayMs, surface })
    },
    scheduleNavigation(url, delayMs, status = 'complete') {
      state.pending.push({ url, status, at: state.now + delayMs })
    },
  }
  fake.io = {
    now: () => state.now,
    sleep: async ms => {
      state.now += ms
      addPending(fake)
    },
    getWindowId: async () => {
      driverAccess += 1
      activeTabs += 1
      return 1
    },
    getActiveTab: async () => ({ ...(state.activeTab ?? state.tab) }),
    getTab: async () => ({ ...state.tab }),
    assertCapturable: tab => {
      if (tab.id !== 7) throw new Error('wrong tab')
    },
    listFrames: async () => state.frames.map(frame => ({
      ...frame,
      ...(frame.frameId !== 0 ? { ownershipToken: frame.ownershipToken ?? 'test-token' } : {}),
    })),
    runInFrame: async (_tabId, frameId, func, [request]) => {
      if (func === roleClickViewportStabilityProbe) {
        state.viewportSamples += 1
        events.push(`viewport:${frameId}`)
        const configured = options.viewportStable
        const stable = typeof configured === 'function'
          ? configured(fake, state.viewportSamples) === true
          : Array.isArray(configured)
            ? configured[Math.min(state.viewportSamples - 1, configured.length - 1)] === true
            : true
        const sample = { width: 800, height: 600, clientWidth: 800, clientHeight: 600 }
        return { first: { ...sample }, second: { ...sample }, stable }
      }
      if (func === roleClickFrameOwnershipProbe) {
        events.push(`ownership:${frameId}:${request.targetFrameId}`)
        if (options.ownershipError === frameId) throw new Error(`owner frame ${frameId} unavailable`)
        const overridden = await options.onOwnership?.(fake, frameId, request)
        const covered = (state.nodes[request.targetFrameId] ?? []).some(node => node.ancestorCovered)
        return { ok: true, owned: overridden ?? !covered }
      }
      events.push(`probe:${frameId}:${request.role}:${request.name}`)
      if (options.probeError === frameId) throw new Error(`frame ${frameId} unavailable`)
      options.onProbe?.(fake, frameId, request)
      addPending(fake)
      return {
        ok: true,
        url: frameId === 0 ? state.tab.url : URL,
        matches: matches(frameId, request),
        nextMatches: request.next ? matches(frameId, request.next) : [],
        surfaceCount: state.surfaces,
      }
    },
    withDebugger: async (_tabId, fn) => {
      events.push('attach')
      options.onDebuggerAttach?.(fake)
      try {
        return await fn()
      } finally {
        events.push('detach')
      }
    },
    trustedClick: async (_tabId, x, y, hooks) => {
      events.push(`move:${x}:${y}`)
      await options.onMouseMove?.(fake)
      await options.beforeRevalidate?.(fake)
      if (await hooks.beforePress() === false) throw new Error('stale fake target')
      let found
      for (const frame of state.frames) {
        for (const node of state.nodes[frame.frameId] ?? []) {
          if (node.hidden) continue
          const nodeX = node.x + (node.coordinateSpace === 'frame' ? frame.viewportX : 0)
          const nodeY = node.y + (node.coordinateSpace === 'frame' ? frame.viewportY : 0)
          if (nodeX === x && nodeY === y) found = node
        }
      }
      hooks.onPress()
      events.push(`press:${x}:${y}`)
      if (options.neverSettle) await new Promise(() => {})
      if (!found) throw new Error(`no fake target at ${x},${y}`)
      await options.beforeRelease?.(fake)
      events.push(`release:${x}:${y}`)
      clicks.push({ id: found.id, x, y })
      found.onClick?.(fake, found)
      options.onClick?.(fake, found)
    },
    invalidateTab: tabId => { invalidations.push(tabId) },
    snapshot: async (_settings, tab) => {
      events.push('snapshot')
      snapshots.push(tab)
      if (options.snapshotError) throw new Error('snapshot unavailable')
      return { view: 'full', image: { data: 'fresh' }, tab: { ...tab } }
    },
  }
  return fake
}

const run = (fake, path) => clickRole({ showHitboxes: true }, { path }, { driver: fake.io })

test('role-click validation is complete before any driver or tab access', async () => {
  const fake = fakeRoleClick()
  const rejected = [
    undefined,
    {},
    { path: [] },
    { path: [{ role: 'button', name: 'A' }], surprise: true },
    { path: [{ role: 'button', name: 'A', surprise: true }] },
    { path: [{ role: 'Button', name: 'A' }] },
    { path: [{ role: 'textbox', name: 'A' }] },
    { path: [{ role: 'button', name: ' \n ' }] },
    { path: [{ role: 'button' }] },
    { path: [{ name: 'A' }] },
    { path: Array.from({ length: 5 }, () => ({ role: 'button', name: 'A' })) },
  ]
  for (const args of rejected) await assert.rejects(clickRole({}, args, fake.io))
  assert.equal(fake.activeTabs(), 0)
  assert.equal(fake.events.length, 0)
  assert.equal(fake.snapshots.length, 0)
})

test('role-click parsing normalizes whitespace without changing case', () => {
  assert.equal(normalizeRoleClickName('  Open \n the\tMenu '), 'Open the Menu')
  assert.deepEqual(parseRoleClickArgs({ path: [{ role: 'button', name: '  Open \n Menu ' }] }), [
    { role: 'button', name: 'Open Menu' },
  ])
})

test('role-click requires an exact case-sensitive accessible name', async () => {
  const fake = fakeRoleClick({ nodes: { 0: [control('file', 'button', 'File')] } })
  await assert.rejects(run(fake, [{ role: 'button', name: 'file' }]), error => {
    assert.match(error.code, /ROLE_CLICK_(?:NOT_FOUND|STEP_TIMEOUT)/)
    return true
  })
  assert.equal(fake.clicks.length, 0)
  assert.equal(fake.snapshots.length, 0)
})

test('role-click resolves every path step afresh and returns one full snapshot', async () => {
  const file = control('file', 'button', '  File\n Menu ', {
    onClick(fake, node) {
      node.state.expanded = 'true'
      fake.state.surfaces += 1
      fake.state.nodes[0].push(control('export', 'menuitem', 'Export', {
        x: 40,
        onClick(innerFake, item) {
          innerFake.state.nodes[0] = innerFake.state.nodes[0].filter(candidate => candidate !== item)
          innerFake.state.surfaces -= 1
        },
      }))
    },
  })
  const fake = fakeRoleClick({ nodes: { 0: [file] } })
  const result = await run(fake, [
    { role: 'button', name: ' File   Menu ' },
    { role: 'menuitem', name: 'Export' },
  ])
  assert.equal(result.op, 'click_role')
  assert.equal(result.view, 'full')
  assert.deepEqual(result.roleClick, {
    status: 'completed',
    completed: 2,
    path: [{ role: 'button', name: 'File Menu' }, { role: 'menuitem', name: 'Export' }],
  })
  assert.deepEqual(fake.clicks.map(click => click.id), ['file', 'export'])
  assert.deepEqual(fake.invalidations, [7, 7])
  assert.equal(fake.snapshots.length, 1)
  assert.ok(fake.events.filter(event => event.includes(':button:File Menu')).length >= 2)
})

test('visible duplicates remain ambiguous even when one is disabled', async () => {
  const fake = fakeRoleClick({ nodes: { 0: [
    control('one', 'button', 'Save', { disabled: true }),
    control('two', 'button', 'Save', { x: 80 }),
  ] } })
  await assert.rejects(run(fake, [{ role: 'button', name: 'Save' }]), error => {
    assert.equal(error.code, 'ROLE_CLICK_AMBIGUOUS')
    assert.equal(error.matchCount, 2)
    return true
  })
  assert.equal(fake.clicks.length, 0)
  assert.equal(fake.snapshots.length, 0)
})

test('a single disabled target is never clicked', async () => {
  const fake = fakeRoleClick({ nodes: { 0: [control('save', 'button', 'Save', { disabled: true })] } })
  await assert.rejects(run(fake, [{ role: 'button', name: 'Save' }]), error => error.code === 'ROLE_CLICK_DISABLED')
  assert.equal(fake.clicks.length, 0)
})

test('hidden duplicates do not make a visible exact target ambiguous', async () => {
  const visible = control('visible', 'button', 'Save', {
    onClick(_fake, node) { node.state.pressed = 'true' },
  })
  const fake = fakeRoleClick({ nodes: { 0: [visible, control('hidden', 'button', 'Save', { hidden: true })] } })
  const result = await run(fake, [{ role: 'button', name: 'Save' }])
  assert.equal(result.roleClick.status, 'completed')
  assert.deepEqual(fake.clicks.map(click => click.id), ['visible'])
})

test('a covered target is refused instead of clicking the covering element', async () => {
  const fake = fakeRoleClick({ nodes: { 0: [control('save', 'button', 'Save', { covered: true })] } })
  await assert.rejects(run(fake, [{ role: 'button', name: 'Save' }]), error => error.code === 'ROLE_CLICK_COVERED')
  assert.equal(fake.clicks.length, 0)
  assert.equal(fake.snapshots.length, 0)
})

test('delayed menu contents are re-probed within the step budget', async () => {
  const file = control('file', 'button', 'File', {
    onClick(fake, node) {
      node.state.expanded = 'true'
      fake.schedule(0, control('export', 'menuitem', 'Export', {
        x: 40,
        onClick(innerFake, item) {
          innerFake.state.nodes[0] = innerFake.state.nodes[0].filter(candidate => candidate !== item)
        },
      }), 120, true)
    },
  })
  const fake = fakeRoleClick({ nodes: { 0: [file] } })
  const result = await run(fake, [{ role: 'button', name: 'File' }, { role: 'menuitem', name: 'Export' }])
  assert.equal(result.roleClick.status, 'completed')
  assert.ok(fake.state.now >= 1_120)
  assert.ok(fake.events.filter(event => event.endsWith(':menuitem:Export')).length >= 3)
  assert.deepEqual(fake.clicks.map(click => click.id), ['file', 'export'])
  assert.equal(fake.snapshots.length, 1)
})

test('partial results name only the verified applied prefix', async () => {
  const file = control('file', 'button', 'File', {
    onClick(fake, node) {
      fake.state.nodes[0] = fake.state.nodes[0].filter(candidate => candidate !== node)
    },
  })
  const fake = fakeRoleClick({ nodes: { 0: [file] } })
  const result = await run(fake, [{ role: 'button', name: 'File' }, { role: 'menuitem', name: 'Missing' }])
  assert.equal(result.roleClick.status, 'partial')
  assert.equal(result.roleClick.completed, 1)
  assert.deepEqual(result.roleClick.path, [{ role: 'button', name: 'File' }])
  assert.equal(result.roleClick.failure.index, 1)
  assert.equal(result.roleClick.failure.name, 'Missing')
  assert.equal(result.roleClick.failure.dispatchAttempted, undefined)
  assert.deepEqual(fake.clicks.map(click => click.id), ['file'])
  assert.deepEqual(fake.invalidations, [7])
  assert.equal(fake.snapshots.length, 1)
})

test('intermediate navigation stops the path and is reported', async () => {
  const open = control('open', 'link', 'Open', {
    onClick(fake) { fake.state.tab = { ...fake.state.tab, url: OTHER_URL } },
  })
  const fake = fakeRoleClick({ nodes: { 0: [open] } })
  const result = await run(fake, [{ role: 'link', name: 'Open' }, { role: 'button', name: 'Next' }])
  assert.equal(result.roleClick.status, 'partial')
  assert.equal(result.roleClick.completed, 0)
  assert.equal(result.roleClick.failure.code, 'ROLE_CLICK_INTERMEDIATE_NAVIGATION')
  assert.equal(result.navigated, true)
  assert.equal(fake.clicks.length, 1)
  assert.equal(fake.snapshots.length, 1)
})

test('stale navigation discovered during resolution prevents the first click', async () => {
  let changed = false
  const fake = fakeRoleClick({
    nodes: { 0: [control('save', 'button', 'Save')] },
    onProbe(innerFake) {
      if (changed) return
      changed = true
      innerFake.state.tab = { ...innerFake.state.tab, url: OTHER_URL }
    },
  })
  await assert.rejects(run(fake, [{ role: 'button', name: 'Save' }]), error => {
    assert.equal(error.code, 'ROLE_CLICK_STALE_NAVIGATION')
    assert.equal(error.navigated, true)
    return true
  })
  assert.equal(fake.clicks.length, 0)
})

test('one frame probe failure rejects an otherwise unique target in another frame', async () => {
  const fake = fakeRoleClick({
    frames: [{ frameId: 0 }, { frameId: 2, viewportX: 100, viewportY: 50 }],
    nodes: { 0: [control('save', 'button', 'Save')], 2: [] },
    probeError: 2,
  })
  await assert.rejects(run(fake, [{ role: 'button', name: 'Save' }]), error => {
    assert.equal(error.code, 'ROLE_CLICK_FRAME_PROBE')
    assert.equal(error.frameId, 2)
    return true
  })
  assert.equal(fake.clicks.length, 0)
  assert.equal(fake.snapshots.length, 0)
})

test('editor and document-content targets are refused before dispatch', async () => {
  const fake = fakeRoleClick({ nodes: { 0: [control('edit', 'button', 'Edit', { editor: true })] } })
  await assert.rejects(run(fake, [{ role: 'button', name: 'Edit' }]), error => error.code === 'ROLE_CLICK_EDITOR')
  assert.equal(fake.clicks.length, 0)
  assert.equal(fake.invalidations.length, 0)
})

test('final navigation is allowed and reported', async () => {
  const open = control('open', 'link', 'Open', {
    onClick(fake) { fake.state.tab = { ...fake.state.tab, url: OTHER_URL } },
  })
  const fake = fakeRoleClick({ nodes: { 0: [open] } })
  const result = await run(fake, [{ role: 'link', name: 'Open' }])
  assert.equal(result.roleClick.status, 'completed')
  assert.equal(result.roleClick.completed, 1)
  assert.equal(result.navigated, true)
  assert.equal(result.tab.url, OTHER_URL)
  assert.equal(fake.snapshots.length, 1)
})

test('final input failure remains partial even when navigation is observed', async () => {
  const open = control('open', 'link', 'Open', {
    onClick(fake) {
      fake.state.tab = { ...fake.state.tab, url: OTHER_URL }
      throw new Error('mouse release failed')
    },
  })
  const fake = fakeRoleClick({ nodes: { 0: [open] } })
  const result = await run(fake, [{ role: 'link', name: 'Open' }])
  assert.equal(result.roleClick.status, 'partial')
  assert.equal(result.roleClick.completed, 0)
  assert.deepEqual(result.roleClick.path, [])
  assert.equal(result.roleClick.failure.code, 'ROLE_CLICK_INPUT')
  assert.equal(result.roleClick.failure.dispatchAttempted, true)
  assert.equal(result.navigated, true)
  assert.equal(fake.clicks.length, 1)
  assert.equal(fake.snapshots.length, 1)
})

test('child-frame clicks require and apply a top-viewport coordinate offset', async () => {
  const open = control('open', 'button', 'Open', {
    coordinateSpace: 'frame',
    onClick(_fake, node) { node.state.pressed = 'true' },
  })
  const fake = fakeRoleClick({
    frames: [{ frameId: 0 }, { frameId: 2, viewportX: 100, viewportY: 50 }],
    nodes: { 0: [], 2: [open] },
  })
  const result = await run(fake, [{ role: 'button', name: 'Open' }])
  assert.equal(result.roleClick.status, 'completed')
  assert.deepEqual(fake.clicks, [{ id: 'open', x: 120, y: 80 }])
})

test('child-frame targets fail closed without verified coordinates', async () => {
  const fake = fakeRoleClick({
    frames: [{ frameId: 0 }, { frameId: 2 }],
    nodes: { 0: [], 2: [control('open', 'button', 'Open', { coordinateSpace: 'frame' })] },
  })
  await assert.rejects(run(fake, [{ role: 'button', name: 'Open' }]), error => error.code === 'ROLE_CLICK_FRAME_COORDINATES')
  assert.equal(fake.clicks.length, 0)
})

test('final trusted dispatch succeeds without an app transition or a 3s wait', async () => {
  const fake = fakeRoleClick({ nodes: { 0: [control('save', 'button', 'Save')] } })
  const result = await run(fake, [{ role: 'button', name: 'Save' }])
  assert.equal(result.roleClick.status, 'completed')
  assert.equal(result.roleClick.completed, 1)
  assert.deepEqual(result.roleClick.path, [{ role: 'button', name: 'Save' }])
  assert.equal(fake.state.now, 1_100)
  assert.equal(fake.events.filter(event => event === 'probe:0:button:Save').length, 2)
  assert.equal(fake.clicks.length, 1)
  assert.deepEqual(fake.invalidations, [7])
  assert.equal(fake.snapshots.length, 1)
})

test('an intermediate step still requires observable progression', async () => {
  const fake = fakeRoleClick({ nodes: { 0: [
    control('save', 'button', 'Save'),
    control('next', 'button', 'Next', { x: 100 }),
  ] } })
  const result = await run(fake, [
    { role: 'button', name: 'Save' },
    { role: 'button', name: 'Next' },
  ])
  assert.equal(result.roleClick.status, 'partial')
  assert.equal(result.roleClick.completed, 0)
  assert.deepEqual(result.roleClick.path, [])
  assert.match(result.roleClick.failure.code, /ROLE_CLICK_(?:UNVERIFIED|STEP_TIMEOUT)/)
  assert.equal(result.roleClick.failure.dispatchAttempted, true)
  assert.ok(fake.state.now >= 4_000)
  assert.deepEqual(fake.clicks.map(click => click.id), ['save'])
  assert.equal(fake.snapshots.length, 1)
})

test('transition verification uses target state and newly available next controls', () => {
  const candidate = {
    frameId: 0,
    identity: 'file',
    disabled: false,
    covered: false,
    state: blankState(),
  }
  const before = { candidate, matches: [candidate], nextMatches: [], surfaceCount: 0 }
  assert.equal(roleClickTransition(before, { matches: [candidate], nextMatches: [], surfaceCount: 0 }), false)
  assert.equal(roleClickTransition(before, {
    matches: [{ ...candidate, state: { ...blankState(), expanded: 'true' } }],
    nextMatches: [],
    surfaceCount: 0,
  }), true)
  assert.equal(roleClickTransition(before, { matches: [candidate], nextMatches: [{}], surfaceCount: 0 }), true)
  assert.equal(roleClickTransition(before, { matches: [], nextMatches: [], surfaceCount: 0 }), true)
})

test('hover revalidation refuses identity, exact role/name, position, and hit changes without pressing', async () => {
  const cases = [
    ['identity', node => { node.id = 'replacement' }, 'ROLE_CLICK_STALE_TARGET'],
    ['name', node => { node.name = 'Other' }, 'ROLE_CLICK_STALE_TARGET'],
    ['role', node => { node.role = 'link' }, 'ROLE_CLICK_STALE_TARGET'],
    ['position', node => { node.x += 1 }, 'ROLE_CLICK_STALE_TARGET'],
    ['hit ownership', node => { node.covered = true }, 'ROLE_CLICK_COVERED'],
  ]
  for (const [label, mutate, code] of cases) {
    const node = control('save', 'button', 'Save')
    const fake = fakeRoleClick({
      nodes: { 0: [node] },
      onMouseMove() { mutate(node) },
    })
    await assert.rejects(run(fake, [{ role: 'button', name: 'Save' }]), error => {
      assert.equal(error.code, code, label)
      return true
    })
    assert.equal(fake.events.some(event => event.startsWith('press:')), false, label)
    assert.equal(fake.clicks.length, 0, label)
    assert.equal(fake.snapshots.length, 0, label)
  }
})

test('target resolution runs inside the debugger lease after the attach viewport settles', async () => {
  const node = control('save', 'button', 'Save')
  let attachments = 0
  const fake = fakeRoleClick({
    nodes: { 0: [node] },
    onDebuggerAttach() {
      attachments += 1
      // Chrome's debugging infobar shrinks the page viewport on attach; the
      // control reflows up by 22 CSS px. Resolving after the lease sees y=8.
      if (attachments === 1) node.y -= 22
    },
    // First sample is taken while the resize is still settling, then stable.
    viewportStable: (_fake, index) => index > 1,
  })
  const result = await run(fake, [{ role: 'button', name: 'Save' }])
  assert.equal(result.roleClick.status, 'completed', JSON.stringify(result.roleClick))
  assert.deepEqual(fake.clicks, [{ id: 'save', x: 20, y: 8 }])
  const attachIndex = fake.events.indexOf('attach')
  const firstProbe = fake.events.findIndex(event => event.startsWith('probe:'))
  assert.ok(attachIndex >= 0, 'the debugger lease was entered')
  assert.ok(firstProbe > attachIndex, 'target resolution happened after the attach, inside the lease')
  assert.ok(fake.events.includes('viewport:0'), 'the viewport stability probe ran in the top frame')
  assert.equal(fake.events.filter(event => event === 'probe:0:button:Save').length >= 2, true)
})

test('an attach that changes the viewport does not produce a false stale target', async () => {
  // Regression guard for the measured 768 -> 721 infobar resize: the old flow
  // resolved before the lease, so the post-hover revalidation compared the
  // pre-attach geometry with the post-attach geometry and refused.
  const node = control('save', 'button', 'Save')
  const fake = fakeRoleClick({
    nodes: { 0: [node] },
    onDebuggerAttach() { node.y -= 47 },
    viewportStable: () => true,
  })
  const result = await run(fake, [{ role: 'button', name: 'Save' }])
  assert.equal(result.roleClick.status, 'completed')
  assert.equal(fake.events.some(event => event.startsWith('press:')), true)
  assert.deepEqual(fake.clicks, [{ id: 'save', x: 20, y: -17 }])
})

test('a genuine post-hover reflow still refuses the press', async () => {
  const node = control('save', 'button', 'Save')
  const fake = fakeRoleClick({
    nodes: { 0: [node] },
    onDebuggerAttach() { node.y -= 22 },
    viewportStable: () => true,
    onMouseMove() { node.y -= 22 },
  })
  await assert.rejects(run(fake, [{ role: 'button', name: 'Save' }]), error => {
    assert.equal(error.code, 'ROLE_CLICK_STALE_TARGET')
    return true
  })
  assert.equal(fake.events.some(event => event.startsWith('press:')), false)
  assert.equal(fake.clicks.length, 0)
  assert.equal(fake.snapshots.length, 0)
})

test('a viewport that never settles is bounded and still resolves inside the lease', async () => {
  const fake = fakeRoleClick({
    nodes: { 0: [control('save', 'button', 'Save')] },
    viewportStable: () => false,
  })
  const result = await run(fake, [{ role: 'button', name: 'Save' }])
  assert.equal(result.roleClick.status, 'completed')
  assert.equal(fake.clicks.length, 1)
  assert.ok(fake.state.now >= 1_500, `the stability wait is bounded but observed (now=${fake.state.now})`)
  assert.ok(fake.state.now < 2_500, `the stability wait must not consume the step budget (now=${fake.state.now})`)
})

test('ancestor and top ownership is required initially and after hover', async () => {
  for (const hover of [false, true]) {
    const node = control('open', 'button', 'Open', {
      coordinateSpace: 'frame',
      ancestorCovered: !hover,
    })
    const fake = fakeRoleClick({
      frames: [{ frameId: 0 }, { frameId: 2, viewportX: 100, viewportY: 50 }],
      nodes: { 0: [], 2: [node] },
      onMouseMove() { if (hover) node.ancestorCovered = true },
    })
    await assert.rejects(run(fake, [{ role: 'button', name: 'Open' }]), error => error.code === 'ROLE_CLICK_COVERED')
    assert.ok(fake.events.some(event => event === 'ownership:0:2'))
    assert.equal(fake.events.some(event => event.startsWith('press:')), false)
    assert.equal(fake.clicks.length, 0)
  }
})

test('a delayed before-press callback observes cancellation and no click lands after return', async () => {
  const fake = fakeRoleClick({
    nodes: { 0: [control('save', 'button', 'Save')] },
    beforeRevalidate: innerFake => innerFake.io.sleep(4_000),
  })
  await assert.rejects(run(fake, [{ role: 'button', name: 'Save' }]), error => {
    assert.equal(error.code, 'ROLE_CLICK_STEP_TIMEOUT')
    assert.notEqual(error.dispatchAttempted, true)
    return true
  })
  assert.equal(fake.events.some(event => event.startsWith('press:')), false)
  assert.equal(fake.clicks.length, 0)
  assert.equal(fake.snapshots.length, 0)
  await fake.io.sleep(100)
  assert.equal(fake.clicks.length, 0)
})

test('an in-flight release settles before timeout evidence and snapshot are returned', async () => {
  const fake = fakeRoleClick({
    nodes: { 0: [control('save', 'button', 'Save')] },
    beforeRelease: innerFake => innerFake.io.sleep(3_500),
  })
  const result = await run(fake, [{ role: 'button', name: 'Save' }])
  assert.equal(result.roleClick.status, 'partial')
  assert.equal(result.roleClick.completed, 0)
  assert.equal(result.roleClick.failure.code, 'ROLE_CLICK_STEP_TIMEOUT')
  assert.equal(result.roleClick.failure.dispatchAttempted, true)
  assert.equal(fake.clicks.length, 1)
  assert.ok(fake.events.indexOf('release:20:30') < fake.events.indexOf('snapshot'))
})

test('input that cannot settle returns explicit unsettled mutation evidence', { timeout: 5_000 }, async () => {
  const fake = fakeRoleClick({
    nodes: { 0: [control('save', 'button', 'Save')] },
    neverSettle: true,
  })
  await assert.rejects(run(fake, [{ role: 'button', name: 'Save' }]), error => {
    assert.equal(error.code, 'ROLE_CLICK_UNSETTLED')
    assert.equal(error.unsettled, true)
    assert.equal(error.dispatchAttempted, true)
    return true
  })
  assert.equal(fake.events.some(event => event.startsWith('press:')), true)
  assert.equal(fake.events.some(event => event.startsWith('release:')), false)
  assert.equal(fake.snapshots.length, 0)
})

test('snapshot failure preserves completed dispatch evidence and an unavailable view', async () => {
  const fake = fakeRoleClick({
    nodes: { 0: [control('save', 'button', 'Save')] },
    snapshotError: true,
  })
  const result = await run(fake, [{ role: 'button', name: 'Save' }])
  assert.equal(result.op, 'click_role')
  assert.equal(result.view, 'unavailable')
  assert.equal(result.viewUnavailable.code, 'ROLE_CLICK_SNAPSHOT')
  assert.match(result.viewUnavailable.message, /snapshot unavailable/)
  assert.deepEqual(result.roleClick, {
    status: 'completed',
    completed: 1,
    path: [{ role: 'button', name: 'Save' }],
  })
  assert.equal(fake.clicks.length, 1)
})

test('final delayed navigation settles before the snapshot without requiring an app outcome', async () => {
  const open = control('open', 'link', 'Open', {
    onClick(fake) {
      fake.scheduleNavigation(OTHER_URL, 75, 'loading')
      fake.scheduleNavigation(OTHER_URL, 150, 'complete')
    },
  })
  const fake = fakeRoleClick({ nodes: { 0: [open] } })
  const result = await run(fake, [{ role: 'link', name: 'Open' }])
  assert.equal(result.roleClick.status, 'completed')
  assert.equal(result.navigated, true)
  assert.equal(result.tab.url, OTHER_URL)
  assert.equal(fake.snapshots[0].url, OTHER_URL)
  assert.equal(fake.state.now, 1_150)
})

test('persistent final loading remains bounded and does not change dispatch completion', async () => {
  const open = control('open', 'link', 'Open', {
    onClick(fake) { fake.scheduleNavigation(OTHER_URL, 0, 'loading') },
  })
  const fake = fakeRoleClick({ nodes: { 0: [open] } })
  const result = await run(fake, [{ role: 'link', name: 'Open' }])
  assert.equal(result.roleClick.status, 'completed')
  assert.equal(result.roleClick.completed, 1)
  assert.equal(result.navigated, true)
  assert.equal(result.tab.url, OTHER_URL)
  assert.equal(result.tab.status, 'loading')
  assert.equal(fake.state.now, 3_100)
})

test('roleClickProbe matches Docs submenu items with trailing arrow glyphs and allows buttons inside Docs popups', t => {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    Node: globalThis.Node,
    getComputedStyle: globalThis.getComputedStyle,
    __crazyagentRoleClickIdentities: globalThis.__crazyagentRoleClickIdentities,
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
  })
  globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 }
  globalThis.location = { href: 'https://docs.google.com/document/d/abc/edit' }
  globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible', contentVisibility: 'visible', opacity: '1' })
  const win = { innerWidth: 1200, innerHeight: 800 }
  win.top = win
  globalThis.window = win

  const makeEl = ({ tag = 'div', role = '', text = '', classes = [], parent = null, rect = { left: 20, top: 20, width: 100, height: 30 } }) => {
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      isConnected: true,
      hidden: false,
      inert: false,
      disabled: false,
      isContentEditable: false,
      parentElement: parent,
      children: [],
      childNodes: text ? [{ nodeType: 3, textContent: text }] : [],
      getAttribute: name => (name === 'role' && role ? role : null),
      hasAttribute: () => false,
      getBoundingClientRect: () => ({ ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height }),
      getRootNode: () => globalThis.document,
      matches: sel => sel.split(',').some(part => {
        const s = part.trim()
        if (s.startsWith('.')) return classes.includes(s.slice(1))
        return s === tag
      }),
    }
    if (parent) parent.children.push(el)
    return el
  }

  const editor = makeEl({ tag: 'div', classes: ['kix-appview-editor'] })
  const bubble = makeEl({ tag: 'div', classes: ['docs-bubble'], parent: editor })
  const applyBtn = makeEl({ tag: 'button', text: 'Apply', parent: bubble, rect: { left: 50, top: 50, width: 60, height: 24 } })
  const rawEditorBtn = makeEl({ tag: 'button', text: 'DirectEditorBtn', parent: editor, rect: { left: 200, top: 50, width: 80, height: 24 } })
  const submenu = makeEl({ tag: 'div', role: 'menuitem', text: 'Version history ►', rect: { left: 20, top: 120, width: 160, height: 24 } })
  const buttonWithArrow = makeEl({ tag: 'button', text: 'Next ►', rect: { left: 20, top: 160, width: 80, height: 24 } })

  const all = [editor, bubble, applyBtn, rawEditorBtn, submenu, buttonWithArrow]
  globalThis.document = {
    designMode: 'off',
    querySelectorAll: () => all,
    elementFromPoint: (x, y) => all.findLast(el => {
      const r = el.getBoundingClientRect()
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
    }) ?? null,
  }

  const submenuRes = roleClickProbe({ role: 'menuitem', name: 'Version history' })
  assert.equal(submenuRes.ok, true)
  assert.equal(submenuRes.matches.length, 1)
  assert.equal(submenuRes.matches[0].name, 'Version history')

  const arrowBtnRes = roleClickProbe({ role: 'button', name: 'Next' })
  assert.equal(arrowBtnRes.matches.length, 0)

  const applyRes = roleClickProbe({ role: 'button', name: 'Apply' })
  assert.equal(applyRes.matches.length, 1)
  assert.equal(applyRes.matches[0].editor, false)

  const rawRes = roleClickProbe({ role: 'button', name: 'DirectEditorBtn' })
  assert.equal(rawRes.matches.length, 1)
  assert.equal(rawRes.matches[0].editor, true)
})

test('roleClickProbe separates sibling flex/non-inline menuitem spans without splitting inline word formatting', t => {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    Node: globalThis.Node,
    getComputedStyle: globalThis.getComputedStyle,
    __crazyagentRoleClickIdentities: globalThis.__crazyagentRoleClickIdentities,
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
  })
  globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 }
  globalThis.location = { href: 'https://docs.google.com/document/d/abc/edit' }
  const win = { innerWidth: 1200, innerHeight: 800 }
  win.top = win
  globalThis.window = win
  const displays = new WeakMap()
  globalThis.getComputedStyle = el => ({
    display: displays.get(el) ?? 'block',
    visibility: 'visible',
    contentVisibility: 'visible',
    opacity: '1',
  })

  const makeEl = ({ tag = 'div', role = '', display = 'block', childNodes = [], parent = null, rect = { left: 20, top: 20, width: 160, height: 28 } }) => {
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      isConnected: true,
      hidden: false,
      inert: false,
      disabled: false,
      isContentEditable: false,
      parentElement: parent,
      childNodes,
      get children() { return this.childNodes.filter(c => c.nodeType === 1) },
      getAttribute: name => (name === 'role' && role ? role : null),
      hasAttribute: () => false,
      getBoundingClientRect: () => ({ ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height }),
      getRootNode: () => globalThis.document,
      matches: sel => sel.split(',').some(part => part.trim() === tag),
    }
    displays.set(el, display)
    return el
  }
  const textNode = text => ({ nodeType: 3, textContent: text })

  const labelSpan = makeEl({ tag: 'span', display: 'inline-block', childNodes: [textNode('Page elements')] })
  const badgeSpan = makeEl({ tag: 'span', display: 'inline-block', childNodes: [textNode('Updated')] })
  const arrowSpan = makeEl({ tag: 'span', display: 'inline-block', childNodes: [textNode('►')] })
  const menuitem = makeEl({
    tag: 'div',
    role: 'menuitem',
    display: 'flex',
    childNodes: [labelSpan, badgeSpan, arrowSpan],
    rect: { left: 20, top: 40, width: 180, height: 28 },
  })
  labelSpan.parentElement = menuitem
  badgeSpan.parentElement = menuitem
  arrowSpan.parentElement = menuitem

  const boldChar = makeEl({ tag: 'b', display: 'inline', childNodes: [textNode('B')] })
  const wordBtn = makeEl({
    tag: 'button',
    display: 'inline-block',
    childNodes: [boldChar, textNode('old')],
    rect: { left: 20, top: 100, width: 80, height: 28 },
  })
  boldChar.parentElement = wordBtn

  const all = [menuitem, labelSpan, badgeSpan, arrowSpan, wordBtn, boldChar]
  globalThis.document = {
    designMode: 'off',
    querySelectorAll: () => all,
    elementFromPoint: (x, y) => [menuitem, wordBtn].find(el => {
      const r = el.getBoundingClientRect()
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
    }) ?? null,
  }

  const pageElRes = roleClickProbe({ role: 'menuitem', name: 'Page elements Updated' })
  assert.equal(pageElRes.ok, true)
  assert.equal(pageElRes.matches.length, 1)
  assert.equal(pageElRes.matches[0].name, 'Page elements Updated')

  const boldRes = roleClickProbe({ role: 'button', name: 'Bold' })
  assert.equal(boldRes.ok, true)
  assert.equal(boldRes.matches.length, 1)
  assert.equal(boldRes.matches[0].name, 'Bold')
})

test('roleClickProbe pierces Shadow DOM slots and deduplicates Web Component host/button pairs', t => {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    Node: globalThis.Node,
    getComputedStyle: globalThis.getComputedStyle,
    __crazyagentRoleClickIdentities: globalThis.__crazyagentRoleClickIdentities,
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
  })
  globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 }
  globalThis.location = { href: 'https://m3a.vhlcentral.com/sections/1/activities/2' }
  globalThis.getComputedStyle = () => ({ display: 'inline-flex', visibility: 'visible', contentVisibility: 'visible', opacity: '1' })
  const win = { innerWidth: 1200, innerHeight: 800 }
  win.top = win
  globalThis.window = win

  const btnRect = { left: 700, top: 490, width: 140, height: 36, right: 840, bottom: 526 }
  const textNode = { nodeType: 3, textContent: 'Save Answers' }
  const slButton = {
    nodeType: 1,
    tagName: 'SL-BUTTON',
    isConnected: true,
    hidden: false,
    inert: false,
    disabled: false,
    isContentEditable: false,
    parentElement: null,
    children: [],
    childNodes: [textNode],
    getAttribute: name => (name === 'role' ? 'button' : null),
    hasAttribute: () => false,
    getBoundingClientRect: () => btnRect,
    getRootNode: () => globalThis.document,
    matches: () => false,
  }
  const btnShadow = { host: slButton }
  const innerSlot = {
    nodeType: 1,
    tagName: 'SLOT',
    isConnected: true,
    hidden: false,
    inert: false,
    parentElement: null,
    children: [],
    childNodes: [],
    assignedNodes: () => [textNode],
    assignedElements: () => [],
    getAttribute: () => null,
    hasAttribute: () => false,
    getBoundingClientRect: () => btnRect,
    getRootNode: () => btnShadow,
    matches: () => false,
  }
  const innerButton = {
    nodeType: 1,
    tagName: 'BUTTON',
    isConnected: true,
    hidden: false,
    inert: false,
    disabled: false,
    isContentEditable: false,
    parentElement: null,
    children: [innerSlot],
    childNodes: [innerSlot],
    getAttribute: () => null,
    hasAttribute: () => false,
    getBoundingClientRect: () => btnRect,
    getRootNode: () => btnShadow,
    matches: sel => sel.split(',').some(part => part.trim() === 'button'),
  }
  innerSlot.parentElement = innerButton
  btnShadow.childNodes = [innerButton]
  btnShadow.querySelectorAll = () => [innerButton, innerSlot]
  btnShadow.elementFromPoint = () => innerSlot
  slButton.shadowRoot = btnShadow

  // Dialog wraps sl-button via a <slot name="footer"> inside its shadowRoot.
  const slDialog = {
    nodeType: 1,
    tagName: 'SL-DIALOG',
    isConnected: true,
    hidden: false,
    inert: false,
    parentElement: null,
    children: [slButton],
    childNodes: [slButton],
    getAttribute: () => null,
    hasAttribute: name => name === 'open',
    getBoundingClientRect: () => ({ left: 200, top: 200, width: 800, height: 400, right: 1000, bottom: 600 }),
    getRootNode: () => globalThis.document,
    matches: () => false,
  }
  const dialogShadow = { host: slDialog }
  const footerSlot = {
    nodeType: 1,
    tagName: 'SLOT',
    isConnected: true,
    hidden: false,
    inert: false,
    parentElement: null,
    children: [],
    childNodes: [],
    assignedNodes: () => [slButton],
    assignedElements: () => [slButton],
    getAttribute: () => null,
    hasAttribute: () => false,
    getBoundingClientRect: () => btnRect,
    getRootNode: () => dialogShadow,
    matches: () => false,
  }
  const dialogPanel = {
    nodeType: 1,
    tagName: 'DIV',
    isConnected: true,
    hidden: false,
    inert: false,
    parentElement: null,
    children: [footerSlot],
    childNodes: [footerSlot],
    getAttribute: name => (name === 'role' ? 'dialog' : null),
    hasAttribute: () => false,
    getBoundingClientRect: () => ({ left: 200, top: 200, width: 800, height: 400, right: 1000, bottom: 600 }),
    getRootNode: () => dialogShadow,
    matches: () => false,
  }
  footerSlot.parentElement = dialogPanel
  slButton.assignedSlot = footerSlot
  dialogShadow.childNodes = [dialogPanel]
  dialogShadow.querySelectorAll = () => [dialogPanel, footerSlot]
  dialogShadow.elementFromPoint = () => footerSlot
  slDialog.shadowRoot = dialogShadow

  globalThis.document = {
    designMode: 'off',
    querySelectorAll: () => [slDialog, slButton],
    // Top-level hit lands on sl-dialog; deepHit must descend shadowRoot -> footerSlot -> slButton -> innerSlot.
    elementFromPoint: () => slDialog,
  }

  const res = roleClickProbe({ role: 'button', name: 'Save Answers' })
  assert.equal(res.ok, true)
  assert.equal(res.matches.length, 1, 'host + shadow button deduplicate to one match')
  assert.equal(res.matches[0].covered, false, 'piercing dialog slot finds inner shadow button uncovered')
  assert.equal(res.matches[0].name, 'Save Answers')

  // Real Chromium retargeting: when slotted light-DOM text sits directly over
  // <button><slot></slot></button>, shadowRoot.elementFromPoint returns the
  // host (<sl-button>) itself; elementsFromPoint steps into the shadow tree.
  globalThis.document.elementFromPoint = () => slButton
  slButton.getAttribute = () => null
  btnShadow.elementFromPoint = () => slButton
  btnShadow.elementsFromPoint = () => [slButton, innerSlot, innerButton]
  const retargeted = roleClickProbe({ role: 'button', name: 'Save Answers' })
  assert.equal(retargeted.ok, true)
  assert.equal(retargeted.matches.length, 1)
  assert.equal(retargeted.matches[0].covered, false, 'elementsFromPoint resolves retargeted slotted text hit inside shadow button')
})

test('roleClickProbe matches menuitems ignoring shortcut/badge/arrow chrome and marks non-menubar submenu triggers', t => {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    Node: globalThis.Node,
    getComputedStyle: globalThis.getComputedStyle,
    __crazyagentRoleClickIdentities: globalThis.__crazyagentRoleClickIdentities,
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
  })
  globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 }
  globalThis.location = { href: 'https://docs.google.com/document/d/abc/edit' }
  const win = { innerWidth: 1200, innerHeight: 800 }
  win.top = win
  globalThis.window = win
  globalThis.getComputedStyle = () => ({ display: 'inline-block', visibility: 'visible', contentVisibility: 'visible', opacity: '1' })
  const textNode = text => ({ nodeType: 3, textContent: text })
  const makeEl = ({ tag = 'div', role = '', attrs = {}, cls = '', childNodes = [], parent = null, rect = { left: 20, top: 20, width: 180, height: 28 } }) => {
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      className: cls,
      isConnected: true,
      hidden: false,
      inert: false,
      disabled: false,
      isContentEditable: false,
      parentElement: parent,
      childNodes,
      get children() { return this.childNodes.filter(c => c.nodeType === 1) },
      getAttribute: name => (name === 'role' && role ? role : (attrs[name] ?? null)),
      hasAttribute: name => name in attrs,
      getBoundingClientRect: () => ({ ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height }),
      getRootNode: () => globalThis.document,
      matches: sel => sel.split(',').some(raw => {
        const part = raw.trim()
        if (part === tag) return true
        if (part.startsWith('.') && cls.split(/\s+/u).includes(part.slice(1))) return true
        return false
      }),
    }
    for (const child of childNodes) {
      if (child.nodeType === 1) child.parentElement = el
    }
    return el
  }

  // Top-level menubar item has aria-haspopup="true" but must NOT be marked submenuTrigger (menubar opens on click).
  const menubar = makeEl({ role: 'menubar', rect: { left: 0, top: 0, width: 800, height: 32 } })
  const insertBarItem = makeEl({
    role: 'menuitem',
    attrs: { 'aria-haspopup': 'true' },
    childNodes: [textNode('Insert')],
    parent: menubar,
    rect: { left: 40, top: 4, width: 60, height: 24 },
  })
  menubar.childNodes = [insertBarItem]

  // Open .goog-menu items: shortcut span (.goog-menuitem-accel), badge (.docs-menuitem-badge), and submenu (.goog-submenu).
  const linkLabel = makeEl({ tag: 'span', cls: 'goog-menuitem-label', childNodes: [textNode('Link')] })
  const linkAccel = makeEl({ tag: 'span', cls: 'goog-menuitem-accel', childNodes: [textNode('Ctrl+K')] })
  const linkItem = makeEl({ role: 'menuitem', childNodes: [linkLabel, linkAccel], rect: { left: 40, top: 60, width: 180, height: 28 } })

  const peLabel = makeEl({ tag: 'span', cls: 'goog-menuitem-label', childNodes: [textNode('Page elements')] })
  const peBadge = makeEl({ tag: 'span', cls: 'docs-menuitem-badge', childNodes: [textNode('Updated')] })
  const peArrow = makeEl({ tag: 'span', cls: 'goog-submenu-arrow', childNodes: [textNode('►')] })
  const peSubmenu = makeEl({
    role: 'menuitem',
    cls: 'goog-submenu',
    attrs: { 'aria-haspopup': 'true' },
    childNodes: [peLabel, peBadge, peArrow],
    rect: { left: 40, top: 100, width: 200, height: 28 },
  })

  const all = [menubar, insertBarItem, linkItem, linkLabel, linkAccel, peSubmenu, peLabel, peBadge, peArrow]
  globalThis.document = {
    designMode: 'off',
    querySelectorAll: () => all,
    elementFromPoint: (x, y) => [insertBarItem, linkItem, peSubmenu].find(el => {
      const r = el.getBoundingClientRect()
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
    }) ?? null,
  }

  const barRes = roleClickProbe({ role: 'menuitem', name: 'Insert' })
  assert.equal(barRes.matches.length, 1)
  assert.equal(barRes.matches[0].submenuTrigger, undefined)

  const linkRes = roleClickProbe({ role: 'menuitem', name: 'Link' })
  assert.equal(linkRes.matches.length, 1)
  assert.equal(linkRes.matches[0].name, 'Link')
  assert.equal(linkRes.matches[0].submenuTrigger, undefined)

  const peRes = roleClickProbe({ role: 'menuitem', name: 'Page elements' })
  assert.equal(peRes.matches.length, 1)
  assert.equal(peRes.matches[0].name, 'Page elements')
  assert.equal(peRes.matches[0].submenuTrigger, true)
})

test('clickRole opens hover-triggered submenus via trustedHover without clicking the parent, and falls back to click when hover does nothing', async () => {
  const hovers = []
  // 1) Hover-only submenu: clicking 'image-sub' would throw/dismiss, while hovering opens 'by-url' after 100ms.
  const insertBar = control('insert', 'menuitem', 'Insert', {
    x: 30,
    onClick(fake, node) {
      node.state.expanded = 'true'
      fake.state.surfaces += 1
      fake.state.nodes[0].push(control('image-sub', 'menuitem', 'Image', {
        x: 50,
        y: 70,
        submenuTrigger: true,
        onClick() {
          throw new Error('hover-only submenu item should not be clicked when hover opens it')
        },
      }))
    },
  })
  const fakeHover = fakeRoleClick({ nodes: { 0: [insertBar] } })
  fakeHover.io.trustedHover = async (_tabId, x, y) => {
    hovers.push(`${x}:${y}`)
    if (x === 50 && y === 70) {
      fakeHover.schedule(0, control('by-url', 'menuitem', 'By URL', {
        x: 220,
        y: 90,
      }), 100, true)
    }
  }
  const hoverRes = await run(fakeHover, [
    { role: 'menuitem', name: 'Insert' },
    { role: 'menuitem', name: 'Image' },
    { role: 'menuitem', name: 'By URL' },
  ])
  assert.equal(hoverRes.roleClick.status, 'completed')
  assert.equal(hoverRes.roleClick.completed, 3)
  assert.deepEqual(hovers, ['50:70'])
  assert.deepEqual(fakeHover.clicks.map(c => c.id), ['insert', 'by-url'])
  assert.equal(fakeHover.snapshots.length, 1)

  // 2) Click-only submenu trigger: hover produces no transition within 450ms -> automatically falls back to click!
  const clickSub = control('more-sub', 'menuitem', 'More options', {
    x: 60,
    y: 80,
    submenuTrigger: true,
    onClick(fake, node) {
      node.state.expanded = 'true'
      fake.state.surfaces += 1
      fake.state.nodes[0].push(control('adv-item', 'menuitem', 'Advanced', { x: 200, y: 80 }))
    },
  })
  const fakeFallback = fakeRoleClick({ nodes: { 0: [clickSub] } })
  const fallbackHovers = []
  fakeFallback.io.trustedHover = async (_tabId, x, y) => { fallbackHovers.push(`${x}:${y}`) }
  const fallbackRes = await run(fakeFallback, [
    { role: 'menuitem', name: 'More options' },
    { role: 'menuitem', name: 'Advanced' },
  ])
  assert.equal(fallbackRes.roleClick.status, 'completed')
  assert.deepEqual(fallbackHovers, ['60:80'])
  assert.deepEqual(fakeFallback.clicks.map(c => c.id), ['more-sub', 'adv-item'])
})

test('roleClickProbe strips trailing badge words without badge classes and scrolls below-fold menu items into view', t => {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    Node: globalThis.Node,
    getComputedStyle: globalThis.getComputedStyle,
    __crazyagentRoleClickIdentities: globalThis.__crazyagentRoleClickIdentities,
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
  })
  globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 }
  globalThis.location = { href: 'https://docs.google.com/document/d/abc/edit' }
  const win = { innerWidth: 1046, innerHeight: 693 }
  win.top = win
  globalThis.window = win
  globalThis.getComputedStyle = () => ({ display: 'inline-block', visibility: 'visible', contentVisibility: 'visible', opacity: '1' })
  const textNode = text => ({ nodeType: 3, textContent: text })
  const makeEl = ({ tag = 'div', role = '', cls = '', childNodes = [], parent = null, rect = { left: 40, top: 40, width: 200, height: 28 } }) => {
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      className: cls,
      isConnected: true,
      hidden: false,
      inert: false,
      disabled: false,
      isContentEditable: false,
      parentElement: parent,
      childNodes,
      get children() { return this.childNodes.filter(c => c.nodeType === 1) },
      getAttribute: name => (name === 'role' && role ? role : null),
      hasAttribute: () => false,
      rect: { ...rect },
      getBoundingClientRect() { return { ...this.rect, right: this.rect.left + this.rect.width, bottom: this.rect.top + this.rect.height } },
      getRootNode: () => globalThis.document,
      matches: sel => sel.split(',').some(raw => {
        const part = raw.trim()
        if (part === tag) return true
        if (part.startsWith('.') && cls.split(/\s+/u).includes(part.slice(1))) return true
        return false
      }),
    }
    for (const child of childNodes) if (child.nodeType === 1) child.parentElement = el
    return el
  }

  const menu = makeEl({ role: 'menu', cls: 'goog-menu', rect: { left: 20, top: 30, width: 240, height: 650 } })
  // No .docs-menuitem-badge class on the "Updated" span — matches real Google Docs Insert menu!
  const peItem = makeEl({
    role: 'menuitem',
    parent: menu,
    childNodes: [
      makeEl({ tag: 'span', childNodes: [textNode('Page elements')] }),
      makeEl({ tag: 'span', childNodes: [textNode('Updated')] }),
      makeEl({ tag: 'span', childNodes: [textNode('►')] }),
    ],
    rect: { left: 30, top: 320, width: 200, height: 28 },
  })
  // Below-fold menu item inside tall menu ("Table properties" at top=740 > innerHeight 693)
  let scrolledIntoView = 0
  const belowFoldItem = makeEl({
    role: 'menuitem',
    parent: menu,
    childNodes: [textNode('Table properties')],
    rect: { left: 30, top: 740, width: 200, height: 28 },
  })
  belowFoldItem.scrollIntoView = () => {
    scrolledIntoView += 1
    belowFoldItem.rect.top = 640
  }
  menu.childNodes = [peItem, belowFoldItem]
  const all = [menu, peItem, ...peItem.childNodes, belowFoldItem]
  globalThis.document = {
    designMode: 'off',
    querySelectorAll: () => all,
    elementFromPoint: (x, y) => [peItem, belowFoldItem].find(el => {
      const r = el.getBoundingClientRect()
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
    }) ?? null,
  }

  const peRes = roleClickProbe({ role: 'menuitem', name: 'Page elements' })
  assert.equal(peRes.ok, true)
  assert.equal(peRes.matches.length, 1)
  assert.equal(peRes.matches[0].name, 'Page elements')
  assert.equal(peRes.matches[0].submenuTrigger, true)

  const propsRes = roleClickProbe({ role: 'menuitem', name: 'Table properties' })
  assert.equal(propsRes.ok, true)
  assert.equal(scrolledIntoView, 1)
  assert.equal(propsRes.matches.length, 1)
  assert.equal(propsRes.matches[0].name, 'Table properties')
})

test('a pre-press hang before onPress reports ROLE_CLICK_STEP_TIMEOUT rather than false ROLE_CLICK_UNSETTLED', { timeout: 5_000 }, async () => {
  const fake = fakeRoleClick({
    nodes: { 0: [control('insert', 'menuitem', 'Insert')] },
    onMouseMove: () => new Promise(() => {}), // hangs BEFORE onPress() ever runs
  })
  await assert.rejects(run(fake, [{ role: 'menuitem', name: 'Insert' }]), error => {
    assert.equal(error.code, 'ROLE_CLICK_STEP_TIMEOUT')
    assert.notEqual(error.dispatchAttempted, true)
    assert.notEqual(error.unsettled, true)
    return true
  })
})

test('S4b roleClickProbe matches accessible visual picker buttons/options inside open .goog-menu submenus without leaking outside menus', t => {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    Node: globalThis.Node,
    getComputedStyle: globalThis.getComputedStyle,
    __crazyagentRoleClickIdentities: globalThis.__crazyagentRoleClickIdentities,
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete globalThis[k]
      else globalThis[k] = v
    }
  })
  globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 }
  globalThis.location = { href: 'https://docs.google.com/document/d/abc/edit' }
  const win = { innerWidth: 1200, innerHeight: 800 }
  win.top = win
  globalThis.window = win
  globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible', contentVisibility: 'visible', opacity: '1' })

  const makeEl = ({ tag = 'div', attrs = {}, className = '', childNodes = [], parent = null, rect = { left: 0, top: 0, width: 100, height: 30 } }) => ({
    nodeType: 1,
    tagName: tag.toUpperCase(),
    className,
    isConnected: true,
    hidden: false,
    inert: false,
    disabled: false,
    isContentEditable: false,
    parentElement: parent,
    childNodes,
    get children() { return this.childNodes.filter(c => c.nodeType === 1) },
    getAttribute: name => (name in attrs ? attrs[name] : null),
    hasAttribute: name => name in attrs,
    getBoundingClientRect: () => ({ ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height }),
    getRootNode: () => globalThis.document,
    matches: sel => sel.split(',').some(part => {
      const p = part.trim()
      if (p === tag) return true
      if (p.startsWith('.')) return className.split(/\s+/u).includes(p.slice(1))
      return false
    }),
  })

  const submenu = makeEl({ tag: 'div', attrs: { role: 'menu' }, className: 'goog-menu', rect: { left: 200, top: 100, width: 220, height: 140 } })
  const plainCard = makeEl({ tag: 'div', attrs: { role: 'button', 'data-tooltip': 'Plain text' }, parent: submenu, rect: { left: 210, top: 110, width: 60, height: 80 } })
  const dottedCard = makeEl({ tag: 'div', attrs: { role: 'option', 'aria-label': 'Dotted ►' }, parent: submenu, rect: { left: 280, top: 110, width: 60, height: 80 } })
  const outsideBtn = makeEl({ tag: 'button', attrs: { 'aria-label': 'Outside button' }, rect: { left: 20, top: 20, width: 100, height: 30 } })
  submenu.childNodes = [plainCard, dottedCard]

  const all = [submenu, plainCard, dottedCard, outsideBtn]
  globalThis.document = {
    designMode: 'off',
    querySelectorAll: () => all,
    elementFromPoint: (x, y) => [plainCard, dottedCard, outsideBtn].find(el => {
      const r = el.getBoundingClientRect()
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
    }) ?? null,
  }

  // Visual picker button with data-tooltip inside .goog-menu matches menuitem request
  const plain = roleClickProbe({ role: 'menuitem', name: 'Plain text' })
  assert.equal(plain.ok, true)
  assert.equal(plain.matches.length, 1)
  assert.equal(plain.matches[0].name, 'Plain text')

  // Visual picker option with trailing submenu arrow inside .goog-menu matches menuitem request
  const dotted = roleClickProbe({ role: 'menuitem', name: 'Dotted' })
  assert.equal(dotted.ok, true)
  assert.equal(dotted.matches.length, 1)
  assert.equal(dotted.matches[0].name, 'Dotted')

  // Button OUTSIDE menu overlay NEVER matches a menuitem request
  const leak = roleClickProbe({ role: 'menuitem', name: 'Outside button' })
  assert.equal(leak.ok, true)
  assert.equal(leak.matches.length, 0)
})

test('roleClickProbe matches rendered text without case folding or overriding explicit names', t => {
  const keys = ['window', 'document', 'location', 'Node', 'getComputedStyle', '__crazyagentRoleClickIdentities']
  const previous = Object.fromEntries(keys.map(key => [key, globalThis[key]]))
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  })
  globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 }
  globalThis.location = { href: URL }
  const win = { innerWidth: 800, innerHeight: 600 }
  win.top = win
  globalThis.window = win
  globalThis.getComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' })
  const attributes = {}
  const button = {
    nodeType: 1, tagName: 'BUTTON', isConnected: true, parentElement: null,
    childNodes: [{ nodeType: 3, textContent: 'Start match' }], children: [],
    innerText: 'START MATCH',
    getAttribute: key => attributes[key] ?? null,
    hasAttribute: key => Object.hasOwn(attributes, key),
    getRootNode: () => globalThis.document,
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 100, height: 30 }),
    matches: () => false,
  }
  const elements = [button]
  globalThis.document = {
    designMode: 'off', querySelectorAll: () => elements,
    elementFromPoint: () => button,
  }
  const probe = name => {
    const result = roleClickProbe({ role: 'button', name })
    assert.equal(result.ok, true, result.message)
    return result.matches
  }
  assert.equal(probe('START MATCH').length, 1)
  assert.equal(probe('Start match').length, 1)
  assert.equal(probe('start match').length, 0)
  attributes['aria-label'] = 'Begin'
  assert.equal(probe('Begin').length, 1)
  assert.equal(probe('START MATCH').length, 0)
  delete attributes['aria-label']
  elements.push({ ...button })
  assert.equal(probe('START MATCH').length, 2, 'rendered names must not hide ambiguity')
})
