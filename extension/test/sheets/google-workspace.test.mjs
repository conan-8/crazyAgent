import test from 'node:test'
import assert from 'node:assert/strict'
import {
  googleRename,
  googleSameFileUrl,
  googleVerifyInitialSettle,
  googleWorkspaceApp,
} from '../../sidepanel/google-workspace.js'

const DOCS_URL = 'https://docs.google.com/document/d/doc_1/edit?tab=t.0'
const SHEETS_URL = 'https://docs.google.com/spreadsheets/d/sheet_1/edit#gid=0'
const SLIDES_URL = 'https://docs.google.com/presentation/d/slide_1/edit#slide=id.p'

function fakeWorkspaceDriver({ url = SHEETS_URL, initialTitle = 'Untitled spreadsheet - Google Sheets', ...options } = {}) {
  const info = googleWorkspaceApp(url)
  const suffix = info ? ` - ${info.label}` : ''
  const state = {
    url,
    title: initialTitle,
    value: 'Untitled',
    focused: false,
    present: options.present ?? true,
    enabled: options.enabled ?? true,
    saveStatus: options.saveStatus ?? { ok: true, available: true, label: 'Spreadsheet status: Saved to Drive', saved: true, saving: false },
  }
  const events = []
  let now = 1_000
  let getTabCalls = 0
  const tab = { id: 42, url, title: initialTitle }

  return {
    state,
    events,
    driver: {
      now: () => now,
      sleep: async ms => {
        now += ms
        if (options.saveBecomesSavedAt !== undefined && now >= options.saveBecomesSavedAt) {
          state.saveStatus = { ok: true, available: true, label: 'Spreadsheet status: Saved to Drive', saved: true, saving: false }
        }
      },
      assertCommandActive: () => {},
      getWindowId: async () => 1,
      getActiveTab: async () => ({ ...tab, url: state.url, title: state.title }),
      getTab: async () => {
        getTabCalls += 1
        if (options.staleAfterCalls === getTabCalls) {
          return { ...tab, url: 'https://example.com/other' }
        }
        return { ...tab, url: state.url, title: state.title }
      },
      withDebugger: async (_tabId, fn) => fn(),
      trustedClick: async (_tabId, x, y) => {
        events.push(`click:${x},${y}`)
        if (options.focusFails !== true) state.focused = true
      },
      dispatchTrustedKey: async (_tabId, spec, mask) => {
        events.push(`key:${spec.key}:${mask}`)
        if (spec.key === 'a' && (mask === 2 || mask === 4)) {
          state.selectedAll = true
        } else if (spec.key === 'Enter' && options.commitFails !== true) {
          state.focused = false
          state.title = options.bareTitle ? state.value : `${state.value}${suffix}`
        }
      },
      insertTrustedText: async (_tabId, text) => {
        events.push(`insert:${text}`)
        if (state.selectedAll) state.value = text
        else state.value += text
      },
      runInTab: async (_tabId, _fn, [command]) => {
        events.push(`probe:${command}`)
        if (options.probeError) return { ok: false, code: options.probeError.code, message: options.probeError.message }
        if (command === 'rename') {
          return {
            ok: true,
            present: state.present,
            enabled: state.enabled,
            value: state.value,
            focused: state.focused,
            point: { x: 140, y: 24 },
            title: state.title,
          }
        }
        if (command === 'saveStatus') return state.saveStatus
        if (command === 'dialog') return { ok: true, open: false }
        return { ok: false, code: 'BAD_PROBE', message: command }
      },
      invalidateCaches: target => events.push(`invalidate:${target}`),
      invalidateCanvasImageBases: tabId => events.push(`invalidateCanvas:${tabId}`),
      isMac: () => options.mac === true,
      ...(options.extra ?? {}),
    },
  }
}

test('googleWorkspaceApp identifies Docs, Sheets, and Slides URLs and rejects unsupported URLs', () => {
  assert.deepEqual(googleWorkspaceApp(DOCS_URL), { app: 'docs', label: 'Google Docs', id: 'doc_1', url: DOCS_URL })
  assert.deepEqual(googleWorkspaceApp('https://docs.google.com/spreadsheets/u/2/d/sheet-X9/edit?gid=5#gid=5'), {
    app: 'sheets',
    label: 'Google Sheets',
    id: 'sheet-X9',
    url: 'https://docs.google.com/spreadsheets/u/2/d/sheet-X9/edit?gid=5#gid=5',
  })
  assert.deepEqual(googleWorkspaceApp(SLIDES_URL), { app: 'slides', label: 'Google Slides', id: 'slide_1', url: SLIDES_URL })
  assert.equal(googleWorkspaceApp('http://docs.google.com/spreadsheets/d/sheet_1/edit'), undefined)
  assert.equal(googleWorkspaceApp('https://drive.google.com/file/d/abc/view'), undefined)
  assert.equal(googleWorkspaceApp('https://docs.google.com/forms/d/form_1/edit'), undefined)
  assert.equal(googleWorkspaceApp('not-a-url'), undefined)
  assert.equal(googleWorkspaceApp(null), undefined)
})

test('googleSameFileUrl matches same app and file ID across fragments and queries', () => {
  assert.equal(googleSameFileUrl(
    'https://docs.google.com/spreadsheets/d/s1/edit?gid=0#gid=0',
    'https://docs.google.com/spreadsheets/d/s1/edit#gid=999',
  ), true)
  assert.equal(googleSameFileUrl(
    'https://docs.google.com/spreadsheets/d/s1/edit',
    'https://docs.google.com/document/d/s1/edit',
  ), false)
  assert.equal(googleSameFileUrl(
    'https://docs.google.com/spreadsheets/d/s1/edit',
    'https://docs.google.com/spreadsheets/d/s2/edit',
  ), false)
})

test('googleRename renames Docs, Sheets, and Slides via shared workflow', async () => {
  for (const [url, expectedApp, expectedSuffix] of [
    [DOCS_URL, 'docs', 'Google Docs'],
    [SHEETS_URL, 'sheets', 'Google Sheets'],
    [SLIDES_URL, 'slides', 'Google Slides'],
  ]) {
    const fake = fakeWorkspaceDriver({ url })
    const result = await googleRename({}, { action: 'rename', title: ' Q4 Summary ' }, fake.driver)
    assert.equal(result.op, 'google')
    assert.equal(result.view, 'none')
    assert.equal(result.screenshotSkipped, true)
    assert.equal(result.capture.reason, 'GOOGLE_RENAME_VERIFIED')
    assert.deepEqual(result.google, {
      action: 'rename',
      app: expectedApp,
      status: 'renamed',
      verifiedBy: 'document-title',
      title: 'Q4 Summary',
    })
    assert.equal(fake.state.title, `Q4 Summary - ${expectedSuffix}`)
    assert.ok(fake.events.includes(`invalidate:${url}`))
    assert.ok(fake.events.includes('invalidateCanvas:42'))
  }
})

test('googleRename supports bare document.title match and Mac Cmd+A modifier', async () => {
  const fake = fakeWorkspaceDriver({ url: SLIDES_URL, bareTitle: true, mac: true })
  const result = await googleRename({}, { action: 'rename', title: 'Deck Final' }, fake.driver)
  assert.equal(result.google.app, 'slides')
  assert.equal(fake.state.title, 'Deck Final')
  assert.ok(fake.events.includes('key:a:4'))
})

test('googleRename preserves DOCS compatibility wrapper options when configured', async () => {
  const docsFake = fakeWorkspaceDriver({
    url: DOCS_URL,
    extra: { errorPrefix: 'DOCS', resultOp: 'docs', allowedApps: ['docs'] },
  })
  const docsRes = await googleRename({}, { action: 'rename', title: 'Legacy Wrap' }, docsFake.driver)
  assert.equal(docsRes.op, 'docs')
  assert.equal(docsRes.capture.reason, 'DOCS_RENAME_VERIFIED')
  assert.deepEqual(docsRes.docs, {
    action: 'rename',
    status: 'renamed',
    verifiedBy: 'document-title',
    title: 'Legacy Wrap',
  })

  const wrongAppFake = fakeWorkspaceDriver({
    url: SHEETS_URL,
    extra: { errorPrefix: 'DOCS', resultOp: 'docs', allowedApps: ['docs'] },
  })
  await assert.rejects(
    googleRename({}, { action: 'rename', title: 'Nope' }, wrongAppFake.driver),
    error => error.code === 'DOCS_URL_UNSUPPORTED' && error.mutationPossible === false,
  )
})

test('googleRename fails closed on invalid input, unsupported URL, disabled/missing control, and focus loss', async () => {
  const base = fakeWorkspaceDriver()
  await assert.rejects(
    googleRename({}, { action: 'other', title: 'X' }, base.driver),
    error => error.code === 'GOOGLE_BAD_ACTION' && error.mutationPossible === false,
  )
  await assert.rejects(
    googleRename({}, { action: 'rename', title: '   ' }, base.driver),
    error => error.code === 'GOOGLE_BAD_TITLE' && error.mutationPossible === false,
  )
  await assert.rejects(
    googleRename({}, { action: 'rename', title: 'x'.repeat(201) }, base.driver),
    error => error.code === 'GOOGLE_BAD_TITLE' && error.mutationPossible === false,
  )

  const badUrl = fakeWorkspaceDriver({ url: 'https://example.com' })
  await assert.rejects(
    googleRename({}, { action: 'rename', title: 'X' }, badUrl.driver),
    error => error.code === 'GOOGLE_URL_UNSUPPORTED' && error.mutationPossible === false,
  )

  const disabled = fakeWorkspaceDriver({ enabled: false, extra: { deadlineMs: 1_500 } })
  await assert.rejects(
    googleRename({}, { action: 'rename', title: 'X' }, disabled.driver),
    error => error.code === 'GOOGLE_WAIT_TIMEOUT' && error.mutationPossible === false,
  )

  const focusFailed = fakeWorkspaceDriver({ focusFails: true, extra: { deadlineMs: 1_500 } })
  await assert.rejects(
    googleRename({}, { action: 'rename', title: 'X' }, focusFailed.driver),
    error => error.code === 'GOOGLE_WAIT_TIMEOUT' && error.mutationPossible === false,
  )
})

test('googleRename sets mutationPossible:true on post-input commit failure or stale tab', async () => {
  const commitFails = fakeWorkspaceDriver({ commitFails: true, extra: { deadlineMs: 1_500 } })
  await assert.rejects(
    googleRename({}, { action: 'rename', title: 'Timeout Title' }, commitFails.driver),
    error => error.code === 'GOOGLE_WAIT_TIMEOUT' && error.mutationPossible === true,
  )

  const staleAfterInput = fakeWorkspaceDriver({ staleAfterCalls: 3 })
  await assert.rejects(
    googleRename({}, { action: 'rename', title: 'Stale Title' }, staleAfterInput.driver),
    error => error.code === 'GOOGLE_STALE_TAB' && error.mutationPossible === true,
  )
})

test('googleVerifyInitialSettle uses 600ms early check when still saving and propagates fatal codes', async () => {
  const fake = fakeWorkspaceDriver({
    saveStatus: { ok: true, available: true, label: 'Spreadsheet status: Saving...', saved: false, saving: true },
  })
  const stages = {}
  let earlyCalls = 0
  const accepted = await googleVerifyInitialSettle(
    { driver: fake.driver },
    fake.driver.now() + 8_000,
    {
      probeSaveStatus: async () => fake.state.saveStatus,
      recordStage: (name, value) => { stages[name] = (stages[name] ?? 0) + value },
      early: async () => { earlyCalls += 1; return true },
    },
  )
  assert.equal(accepted, true)
  assert.equal(earlyCalls, 1)
  assert.equal(stages.earlyExportHits, 1)
  assert.equal(stages.saveSettleMs, 600)

  const fakeFatal = fakeWorkspaceDriver({
    saveStatus: { ok: true, available: true, label: 'Saving...', saved: false, saving: true },
  })
  await assert.rejects(
    googleVerifyInitialSettle(
      { driver: fakeFatal.driver },
      fakeFatal.driver.now() + 8_000,
      {
        probeSaveStatus: async () => fakeFatal.state.saveStatus,
        early: async () => { const e = new Error('collateral'); e.code = 'SHEETS_COLLATERAL_CHANGE'; throw e },
        propagateCodes: new Set(['SHEETS_COLLATERAL_CHANGE']),
      },
    ),
    error => error.code === 'SHEETS_COLLATERAL_CHANGE',
  )
})
