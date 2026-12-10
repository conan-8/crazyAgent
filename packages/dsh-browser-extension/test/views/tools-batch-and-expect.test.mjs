import test from 'node:test'
import assert from 'node:assert/strict'
import Ajv from 'ajv'
import { noProgressResultText } from '../../lib/repeat-guards.js'
import {
  apply, BATCH_SINGLE, CLICK, CLICK_AT, IMAGE, makeContext, PRESS_KEY,
  startFakeBridge, TYPE, waitFor,
} from '../provider-harness.mjs'

test('batch runs a sequence and returns one full view', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const actions = [
    { op: 'click', label: 3 },
    { op: 'type', text: 'hello', label: 7 },
    { op: 'press_key', key: 'Enter' },
  ]
  const value = await fake.tools.get('browser_batch').execute(
    { actions },
    { callId: 'c-batch', signal: new AbortController().signal },
  )
  const text = value.content[0].text
  assert.match(text, /batch: 3 actions · 3 succeeded · 1240ms/)
  assert.match(text, /  \[1\] click · changed/)
  assert.match(text, /  \[2\] type "hello" · 5 chars · dom · changed/)
  assert.match(text, /  \[3\] press_key Enter · changed/)
  assert.match(text, /labels \(click by number\): 2/)
  assert.equal(value.content[1].type, 'image')
  const normalized = {
    op: 'batch',
    args: {
      actions: [
        { op: 'click', args: { label: 3 } },
        { op: 'type', args: { text: 'hello', label: 7 } },
        { op: 'press_key', args: { key: 'Enter' } },
      ],
    },
  }
  assert.deepEqual(commands.at(-1), normalized)

  // A nested args object is accepted too and normalises to the same wire shape.
  const nested = await fake.tools.get('browser_batch').execute({
    actions: [
      { op: 'click', args: { label: 3 } },
      { op: 'type', args: { text: 'hello', label: 7 } },
      { op: 'press_key', args: { key: 'Enter' } },
    ],
  }, { callId: 'c-batch-nested', signal: new AbortController().signal })
  assert.match(nested.content[0].text, /batch: 3 actions · 3 succeeded · 1240ms/)
  assert.deepEqual(commands.at(-1), normalized)
})

test('batch stopped early reports the failure and stays text only', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const actions = [
    { op: 'click', label: 3 },
    { op: 'type', text: 'Jane', label: 10 },
    { op: 'type', text: 'Doe', label: 99 },
    { op: 'press_key', key: 'Tab' },
    { op: 'navigate', url: 'https://example.test/docs' },
    { op: 'wait_for', text: 'READY' },
  ]
  const value = await fake.tools.get('browser_batch').execute(
    { actions },
    { callId: 'c-batch-stop', signal: new AbortController().signal },
  )
  assert.equal(value.content.length, 1)
  const text = value.content[0].text
  // A failed batch leads with a machine-detectable code and names succeeded
  // separately from attempted, so a header cannot read as progress.
  assert.match(text, /^BATCH_FAILED: 2\/6 succeeded · 3 attempted · FAILED at \[3\] · 850ms/u)
  // Actions 1-2 already ran and are not rolled back; the model needs to know
  // that so it continues instead of replaying the whole batch.
  assert.match(text, /the first 2 action\(s\) already ran and were not rolled back/)
  assert.match(text, /continue from action \[3\]; do not re-run the whole batch/)
  assert.match(text, /  \[1\] click · changed/)
  assert.match(text, /  \[2\] type "Jane" · 5 chars · dom · changed/)
  assert.match(text, /  \[3\] FAILED UNKNOWN_LABEL — Label 99 is not in the current view\./)
  assert.match(text, /labels unchanged \(39\)/)
  assert.match(text, /view: compact — no screenshot returned/)
  assert.doesNotMatch(text, /press_key Tab/)
})

test('batch stop_on_error false continues and skips the view', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const actions = [
    { op: 'click', label: 3 },
    { op: 'click', label: 9 },
    { op: 'click', label: 3 },
    { op: 'navigate', url: 'https://example.test/docs' },
  ]
  const value = await fake.tools.get('browser_batch').execute(
    { actions, stop_on_error: false, view: 'none' },
    { callId: 'c-batch-off', signal: new AbortController().signal },
  )
  assert.equal(value.content.length, 1)
  const text = value.content[0].text
  assert.match(text, /^BATCH_FAILED: 3\/4 succeeded · 4 attempted · FAILED at \[2\] · 400ms/u)
  assert.match(text, /  \[1\] click · changed/)
  assert.match(text, /  \[2\] FAILED DETACHED — Label 9 no longer exists\./)
  assert.match(text, /  \[3\] click · no visible change/)
  assert.match(text, /  \[4\] navigate · loaded/)
  assert.match(text, /view: skipped — no screenshot returned/)
  assert.deepEqual(commands.at(-1), {
    op: 'batch',
    args: {
      actions: [
        { op: 'click', args: { label: 3 } },
        { op: 'click', args: { label: 9 } },
        { op: 'click', args: { label: 3 } },
        { op: 'navigate', args: { url: 'https://example.test/docs' } },
      ],
      stop_on_error: false,
      view: 'none',
    },
  })
})

test('batch click_at reports dispatch instead of no visible change', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const value = await fake.tools.get('browser_batch').execute(
    { actions: [{ op: 'click_at', points: [{ x: 1, y: 2 }, { x: 3, y: 4 }] }, { op: 'wait_for', text: 'READY' }] },
    { callId: 'c-batch-at', signal: new AbortController().signal },
  )
  const text = value.content[0].text
  assert.match(text, /batch: 2 actions · 2 succeeded · 480ms/)
  assert.match(text, /  \[1\] click_at 2 points · dispatched/)
  assert.match(text, /  \[2\] wait_for text "READY" · found/)
  assert.match(text, /verification: 1 action\(s\) are UNVERIFIED/)
  assert.doesNotMatch(text, /NO VISIBLE CHANGE/)
})

/** The batch-level semantic delta shape `summarizeSemanticDelta` returns. */
function batchSemanticDelta(overrides = {}) {
  return {
    status: 'complete',
    newOnScreen: [],
    changed: [],
    newText: [],
    removedCount: 0,
    counts: { before: 40, after: 40, newOnScreen: 0, changed: 0, removed: 0, newText: 0 },
    reasons: [],
    text: '',
    diagnosticOnly: true,
    ...overrides,
  }
}

/** The one line `batchContent` adds when a per-action label contradicts the delta. */
function batchDeltaNote(indices) {
  const named = indices.map(index => `[${index}]`).join(', ')
  return `note: the final post-batch view differs from the pre-batch baseline, yet action(s) ${named} reported no change in their own observation window — that is NOT evidence that nothing happened; the change may belong to that action or a later one. Treat ${named} as UNVERIFIED and inspect the returned view.`
}

test('batch names actions whose no visible change contradicts the post-batch semantic delta', async t => {
  const { server, url } = await startFakeBridge({
    respond: op => op === 'batch' ? {
      op: 'batch',
      view: 'none',
      screenshotSkipped: true,
      batch: { total: 3, executed: 3, succeeded: 3, ok: true, stoppedEarly: false, elapsedMs: 120 },
      actions: [
        { index: 1, op: 'click', ok: true, changed: true },
        { index: 2, op: 'click', ok: true, changed: false },
        { index: 3, op: 'type', ok: true, changed: true, typed: { chars: 5, method: 'dom', text: 'Jane' } },
      ],
      semanticDelta: batchSemanticDelta({
        changed: [{ id: 50, fields: ['disabled'], before: { id: 50, role: 'button', text: 'Cancel' }, after: { id: 50, role: 'button', text: 'Cancel', disabled: true } }],
        counts: { before: 40, after: 40, newOnScreen: 0, changed: 1, removed: 0, newText: 0 },
        text: 'Changed:\n· [50] button "Cancel" (disabled; was "Cancel")',
      }),
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const value = await fake.tools.get('browser_batch').execute(
    { actions: [{ op: 'click', label: 3 }, { op: 'click', label: 4 }, { op: 'type', label: 7, text: 'Jane' }], view: 'none' },
    { callId: 'c-batch-delta-note', signal: new AbortController().signal },
  )
  const text = value.content[0].text
  assert.match(text, /^batch: 3 actions · 3 succeeded · 120ms/u)
  // The measurement is not rewritten: only the contradiction is added.
  assert.match(text, /  \[2\] click · no visible change/)
  assert.match(text, /  \[1\] click · changed/)
  assert.ok(text.includes(batchDeltaNote([2])), 'names only the contradicted action')
  // The contradicted action joins the UNVERIFIED tally.
  assert.match(text, /verification: 1 action\(s\) are UNVERIFIED/)
  // The delta itself stays diagnostic and keeps its place after the action lines.
  assert.match(text, /semantic deltas \(diagnostic only; not application-outcome proof\):\nChanged:\n· \[50\] button "Cancel" \(disabled; was "Cancel"\)/)
  const lines = text.split('\n')
  const noteAt = lines.findIndex(line => line.startsWith('note: the final post-batch view'))
  assert.ok(noteAt > lines.findIndex(line => line.startsWith('verification:')), 'the note follows the verification line')
  assert.ok(noteAt < lines.findIndex(line => line.startsWith('  [1]')), 'the note precedes the action lines')
  // The note itself must never read as a no-progress result: the legacy
  // predicate matches the per-action label, so a batch whose only unchanged
  // entry renders another word (a drag prints "unchanged") would otherwise flip.
  assert.equal(noProgressResultText(lines[noteAt]), false, 'the note alone is not a no-progress text')
})

test('batch stays silent when the semantic delta is absent, unknown, or reports nothing', async t => {
  const deltas = [
    undefined,
    batchSemanticDelta({
      status: 'unknown',
      removedCount: null,
      counts: { before: 0, after: 0, newOnScreen: 0, changed: 0, removed: 0, newText: 0 },
      reasons: ['BEFORE_LABELS_MISSING'],
    }),
    batchSemanticDelta(),
  ]
  let call = 0
  const { server, url } = await startFakeBridge({
    respond: op => {
      if (op !== 'batch') return undefined
      const semanticDelta = deltas[call]
      call += 1
      return {
        op: 'batch',
        view: 'none',
        screenshotSkipped: true,
        batch: { total: 2, executed: 2, succeeded: 2, ok: true, stoppedEarly: false, elapsedMs: 90 },
        actions: [
          { index: 1, op: 'click', ok: true, changed: true },
          { index: 2, op: 'click', ok: true, changed: false },
        ],
        ...(semanticDelta === undefined ? {} : { semanticDelta }),
      }
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const exec = { callId: 'c-batch-delta-silent', signal: new AbortController().signal }
  for (let index = 0; index < deltas.length; index += 1) {
    const value = await fake.tools.get('browser_batch').execute(
      { actions: [{ op: 'click', label: 3 }, { op: 'click', label: 4 }], view: 'none' },
      exec,
    )
    const text = value.content[0].text
    assert.match(text, /  \[2\] click · no visible change/)
    assert.doesNotMatch(text, /final post-batch view differs/, `delta case ${index} must not name a contradiction`)
    assert.doesNotMatch(text, /UNVERIFIED/, `delta case ${index} must not inflate the unverified tally`)
  }
})

test('batch text is unchanged when no action reported no visible change', async t => {
  const { server, url } = await startFakeBridge({
    respond: op => op === 'batch' ? {
      op: 'batch',
      view: 'none',
      screenshotSkipped: true,
      batch: { total: 2, executed: 2, succeeded: 2, ok: true, stoppedEarly: false, elapsedMs: 90 },
      actions: [
        { index: 1, op: 'click', ok: true, changed: true },
        { index: 2, op: 'click', ok: true, changed: null },
      ],
      semanticDelta: batchSemanticDelta({
        changed: [{ id: 50, fields: ['disabled'], before: { id: 50, role: 'button', text: 'Cancel' }, after: { id: 50, role: 'button', text: 'Cancel', disabled: true } }],
        counts: { before: 40, after: 40, newOnScreen: 0, changed: 2, removed: 0, newText: 0 },
        text: 'Changed:\n· [50] button "Cancel" (disabled; was "Cancel")',
      }),
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const value = await fake.tools.get('browser_batch').execute(
    { actions: [{ op: 'click', label: 3 }, { op: 'click', label: 4 }], view: 'none' },
    { callId: 'c-batch-delta-noop', signal: new AbortController().signal },
  )
  // A delta that reports change with no `changed:false` action adds nothing:
  // line order, wording, and the existing unverified tally are all untouched.
  assert.deepEqual(value.content[0].text.split('\n'), [
    'batch: 2 actions · 2 succeeded · 90ms',
    'verification: 1 action(s) are UNVERIFIED — inspect the returned view before depending on their effects.',
    '  [1] click · changed',
    '  [2] click · unverified',
    'semantic deltas (diagnostic only; not application-outcome proof):',
    'Changed:',
    '· [50] button "Cancel" (disabled; was "Cancel")',
    'view: skipped — no screenshot returned',
  ])
})

test('batch contradiction covers new and removed deltas, counts each action once, and falls back to position', async t => {
  const responses = [
    {
      actions: [{ index: 1, op: 'type', ok: true, changed: false, typed: { chars: 5, method: 'dom', text: 'Jane', verified: false } }],
      semanticDelta: batchSemanticDelta({
        newOnScreen: [{ id: 57, role: 'button', text: 'Bold' }],
        counts: { before: 40, after: 41, newOnScreen: 1, changed: 0, removed: 0, newText: 0 },
        text: 'New on screen:\n· [57] button "Bold"',
      }),
    },
    {
      actions: [
        { index: 1, op: 'click', ok: true, changed: true },
        { op: 'click', ok: true, changed: false },
      ],
      semanticDelta: batchSemanticDelta({
        removedCount: 2,
        counts: { before: 42, after: 40, newOnScreen: 0, changed: 0, removed: 2, newText: 0 },
        text: '(2 elements left the screen)',
      }),
    },
  ]
  let call = 0
  const { server, url } = await startFakeBridge({
    respond: op => {
      if (op !== 'batch') return undefined
      const response = responses[call]
      call += 1
      return {
        op: 'batch',
        view: 'none',
        screenshotSkipped: true,
        batch: { total: 2, executed: 2, succeeded: 2, ok: true, stoppedEarly: false, elapsedMs: 90 },
        ...response,
      }
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const exec = { callId: 'c-batch-delta-counts', signal: new AbortController().signal }
  const typed = await fake.tools.get('browser_batch').execute(
    { actions: [{ op: 'type', label: 7, text: 'Jane' }], view: 'none' },
    exec,
  )
  // Already counted as unverified through typed.verified=false: still one.
  assert.match(typed.content[0].text, /verification: 1 action\(s\) are UNVERIFIED/)
  assert.ok(typed.content[0].text.includes(batchDeltaNote([1])), 'new-on-screen delta contradicts the unchanged type')

  const removed = await fake.tools.get('browser_batch').execute(
    { actions: [{ op: 'click', label: 3 }, { op: 'click', label: 4 }], view: 'none' },
    exec,
  )
  // An entry without an explicit index is named by its one-based position.
  assert.ok(removed.content[0].text.includes(batchDeltaNote([2])), 'removed delta contradicts the unchanged click')
  assert.match(removed.content[0].text, /verification: 1 action\(s\) are UNVERIFIED/)
})

test('batch click_at includes hit and focus diagnostics', async t => {
  const { server, url } = await startFakeBridge({
    respond: op => op === 'batch' ? {
      op: 'batch',
      view: 'none',
      screenshotSkipped: true,
      batch: { total: 1, executed: 1, succeeded: 1, elapsedMs: 5 },
      actions: [{
        index: 1,
        op: 'click_at',
        ok: true,
        attempted: true,
        mutationPossible: true,
        changed: null,
        points: [{ x: 1, y: 2, cssX: 1, cssY: 2, hit: { tag: 'img', editable: false, surface: false } }],
        focus: { tag: 'body', editable: false },
      }],
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const value = await fake.tools.get('browser_batch').execute(
    { actions: [{ op: 'click_at', x: 1, y: 2 }] },
    { callId: 'c-batch-hit', signal: new AbortController().signal },
  )
  const text = value.content[0].text
  assert.match(text, /    hit: img \(unlabelled\)/u)
  assert.match(text, /    focus after click: body \(no field focused\)/u)
})

test('batch supports op:"drag", normalizes aliases, and formats signals and failed hit diagnostics', async t => {
  const commands = []
  const { server, url } = await startFakeBridge({
    respond: (op, args) => {
      if (op !== 'batch') return undefined
      commands.push(args)
      const second = args.actions[1]
      const failed = second?.args?.to_x === 999
      return {
        op: 'batch',
        view: 'none',
        screenshotSkipped: true,
        batch: {
          total: args.actions.length,
          executed: 2,
          succeeded: failed ? 1 : 2,
          ok: !failed,
          stoppedEarly: failed,
          ...(failed ? { failedIndex: 2 } : {}),
          elapsedMs: 120,
        },
        actions: [
          {
            index: 1,
            op: 'drag',
            ok: true,
            changed: true,
            signals: ['svg-changed'],
            attempted: true,
            mutationPossible: true,
          },
          failed
            ? {
                index: 2,
                op: 'drag',
                ok: false,
                attempted: true,
                mutationPossible: true,
                error: { code: 'DRAG_NO_EFFECT', message: 'all checks unchanged' },
                drag: {
                  status: 'unchanged',
                  source: { tag: 'div', text: 'Inkwell 2.7 Hearth 3.2' },
                  destination: { tag: 'div', text: 'Inkwell 2.7' },
                },
              }
            : {
                index: 2,
                op: 'drag',
                ok: true,
                changed: true,
                signals: ['bounds-changed'],
                attempted: true,
                mutationPossible: true,
                drag: {
                  status: 'changed',
                  listOrder: {
                    containerId: 41,
                    frameId: 0,
                    items: [
                      { index: 1, label: 22, tag: 'li', text: 'Beta' },
                      { index: 2, label: 11, tag: 'li', text: 'Alpha' },
                    ],
                  },
                },
              },
        ],
      }
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const exec = { callId: 'c-batch-drag', signal: new AbortController().signal }
  const ok = await fake.tools.get('browser_batch').execute({
    view: 'none',
    actions: [
      { op: 'drag', from: { x: 100, y: 200 }, to: { x: 300, y: 400 }, view_id: 5 },
      { op: 'drag', args: { ref: 'e3', to_ref: '4', hold_ms: 300 } },
    ],
  }, exec)
  assert.deepEqual(commands[0].actions[0], { op: 'drag', args: { x: 100, y: 200, to_x: 300, to_y: 400, view_id: 5 } })
  assert.deepEqual(commands[0].actions[1], { op: 'drag', args: { label: 3, to_label: 4, hold_ms: 300 } })
  const okText = ok.content[0].text
  assert.match(okText, /  \[1\] drag · changed · signals=svg-changed/u)
  assert.match(okText, /  \[2\] drag · changed · signals=bounds-changed/u)
  assert.match(okText, /    listOrder \(visible DOM siblings\):/)
  assert.match(okText, /      1\. \[22\] li "Beta"/)

  const fail = await fake.tools.get('browser_batch').execute({
    view: 'none',
    actions: [
      { op: 'drag', x: 10, y: 20, to_x: 30, to_y: 40 },
      { op: 'drag', x: 50, y: 60, to_x: 999, to_y: 70 },
    ],
  }, exec)
  const failText = fail.content[0].text
  assert.match(failText, /^BATCH_FAILED: 1\/2 succeeded · 2 attempted · FAILED at \[2\]/u)
  assert.match(failText, /  \[2\] FAILED DRAG_NO_EFFECT/u)
  assert.match(failText, /    hit: source div "Inkwell 2\.7 Hearth 3\.2" → destination div "Inkwell 2\.7"/u)

  await assert.rejects(
    fake.tools.get('browser_batch').execute({
      actions: [{ op: 'drag', x: 10, y: 20, to_x: 30, to_y: 40, expect: { dialog: 'open' } }],
    }, exec),
    error => error.code === 'EXPECT_UNSUPPORTED',
  )
})

test('batch validation rejects bad action lists and guard conditions before the bridge', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_batch')
  const conditionSchema = definition.parameters.properties.actions.items.properties.before
  assert.equal(conditionSchema.additionalProperties, false)
  assert.equal(conditionSchema.properties.view, undefined)
  const exec = { callId: 'c-batch-bad', signal: new AbortController().signal }
  await assert.rejects(() => definition.execute({}, exec), /requires an actions array/)
  await assert.rejects(() => definition.execute({ actions: 'click' }, exec), /requires an actions array/)
  await assert.rejects(() => definition.execute({ actions: [] }, exec), /at least one action/)
  await assert.rejects(
    () => definition.execute({ actions: Array.from({ length: 21 }, () => ({ op: 'click', label: 3 })) }, exec),
    /at most 20 actions/,
  )
  await assert.rejects(() => definition.execute({ actions: ['click'] }, exec), /must be an object with an op/)
  await assert.rejects(() => definition.execute({ actions: [{}] }, exec), /requires a string op/)
  await assert.rejects(() => definition.execute({ actions: [{ op: 'eval' }] }, exec), /unsupported op "eval"/)
  for (const op of ['click_role', 'select_text', 'format_many']) {
    await assert.rejects(() => definition.execute({ actions: [{ op }] }, exec), new RegExp(`unsupported op "${op}"`))
  }
  await assert.rejects(() => definition.execute({ actions: [{ op: 'batch', actions: [] }] }, exec), /cannot nest another browser_batch/)
  await assert.rejects(() => definition.execute({ actions: [{ op: 'screenshot' }] }, exec), /does not support the "screenshot" op/)
  await assert.rejects(() => definition.execute({ actions: [{ op: 'tabs' }] }, exec), /does not support the "tabs" op/)
  await assert.rejects(
    () => definition.execute({ actions: [{ op: 'click', label: 3 }], stop_on_error: 'yes' }, exec),
    /stop_on_error must be true or false/,
  )
  await assert.rejects(
    () => definition.execute({ actions: [{ op: 'click', label: 3 }], view: 'mid' }, exec),
    /view must be one of auto, full, compact, none/,
  )
  const invalidGuards = [
    [{ before: null }, /before must be an object/],
    [{ before: {} }, /before requires at least one condition/],
    [{ before: { text: 'x', view: 'full' } }, /before does not accept a view field/],
    [{ before: { ms: 15_000, timeout_ms: 10_000 } }, /before timeout_ms must be greater than or equal to ms/],
    [{ after: { text: '' } }, /after requires at least one condition/],
    [{ after: { idle: 'yes' } }, /after idle must be true or false/],
    [{ after: { text: 'x', surprise: true } }, /after received unknown argument "surprise"\. Allowed: text, gone, url, idle, ms, timeout_ms/],
  ]
  for (const [guard, pattern] of invalidGuards) {
    await assert.rejects(() => definition.execute({ actions: [{ op: 'click', label: 3, ...guard }] }, exec), pattern)
  }
  await assert.rejects(
    () => definition.execute({ actions: [{ op: 'click', args: { label: 3, before: { text: 'x', view: 'none' } } }] }, exec),
    /before does not accept a view field/,
  )
  await assert.rejects(
    () => definition.execute({ actions: [{ op: 'click', label: 3 }, { op: 'wait_for', after: { ms: 2500 } }] }, exec),
    /browser_batch actions\[1\] requires at least one condition/u,
  )
  assert.equal(commands.length, 0)
})

test('batch rejects corrupt argument names recursively without inspecting DSML-looking string values', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const definition = fake.tools.get('browser_batch')
  const exec = { callId: 'c-batch-malformed', signal: new AbortController().signal }
  const malformedKey = 'before:{"url":"/form.html","timeout_ms":1000}}]</｜DSML｜ parameter_view_note_placeholder'
  const malformedActions = [
    { op: 'type', label: 7, text: 'x', before: { url: '/form.html', timeout_ms: 1000 }, [malformedKey]: 'x' },
    { op: 'type', label: 7, text: 'x', before: { url: '/form.html', [malformedKey]: 'x' } },
    { op: 'click_at', points: [{ x: 100, y: 200, 'bad-key': 'x' }] },
  ]
  for (const action of malformedActions) {
    await assert.rejects(
      () => definition.execute({ actions: [action] }, exec),
      /browser_batch arguments are malformed.*no actions ran/,
    )
  }
  assert.equal(commands.length, 0, 'malformed keys at any depth prevent every bridge request')

  const dsmlText = 'before:{"url":"/form.html","timeout_ms":1000}}]</｜DSML｜ parameter_view_note_placeholder'
  const validActions = [
    {
      op: 'type',
      args: {
        label: 7,
        text: dsmlText,
        submit: true,
        before: { url: '/form.html', timeout_ms: 1000 },
        after: { text: 'Submitted', idle: true },
      },
    },
    { op: 'click_at', points: [{ x: 100, y: 200 }, { x: 300, y: 400, space: 'css' }] },
  ]
  const valid = await definition.execute({ actions: validActions, view: 'none' }, exec)
  assert.match(valid.content[0].text, /batch: 2 actions/)
  assert.equal(commands.length, 1)
  assert.deepEqual(commands[0], {
    op: 'batch',
    args: {
      actions: [
        {
          op: 'type',
          args: {
            label: 7,
            text: dsmlText,
            submit: true,
            before: { url: '/form.html', timeout_ms: 1000 },
            after: { text: 'Submitted', idle: true },
          },
        },
        { op: 'click_at', args: { points: [{ x: 100, y: 200 }, { x: 300, y: 400, space: 'css' }] } },
      ],
      view: 'none',
    },
  })
})

test('batch refuses an argument the op does not accept before any bridge request', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const definition = fake.tools.get('browser_batch')
  const exec = { callId: 'c-batch-stray-arg', signal: new AbortController().signal }

  const stray = [
    [{ op: 'click', label: 2, text: 'Continue' }, /browser_batch actions\[0\] click received unknown argument "text"\. Allowed: label, wait_enabled_ms, repeat, view, before, after, expect/u],
    [{ op: 'click', args: { label: 2, text: 'Continue' } }, /browser_batch actions\[0\] click received unknown argument "text"/u],
    [{ op: 'type', label: 7, text: 'x', key: 'Enter' }, /browser_batch actions\[0\] type received unknown argument "key"/u],
    [{ op: 'hover', label: 4, option: 'Two' }, /browser_batch actions\[0\] hover received unknown argument "option"/u],
    [{ op: 'select_option', label: 4, text: 'Two' }, /browser_batch actions\[0\] select_option received unknown argument "text"/u],
    [{ op: 'select', from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, label: 4 }, /browser_batch actions\[0\] select received unknown argument "label"/u],
    [{ op: 'scroll', direction: 'down', label: 4 }, /browser_batch actions\[0\] scroll received unknown argument "label"/u],
    [{ op: 'navigate', url: 'https://example.test', view: 'none' }, /browser_batch actions\[0\] navigate received unknown argument "view"/u],
    [{ op: 'wait_for', text: 'READY', label: 3 }, /browser_batch actions\[0\] wait_for received unknown argument "label"/u],
    [{ op: 'drag', x: 1, y: 2, to_x: 3, to_y: 4, text: 'x' }, /browser_batch actions\[0\] drag received unknown argument "text"/u],
  ]
  for (const [action, pattern] of stray) {
    await assert.rejects(
      () => definition.execute({ actions: [action] }, exec),
      error => pattern.test(error.message) && /no actions ran/u.test(error.message),
      JSON.stringify(action),
    )
  }
  // A stray key on a later action stops the whole call: no action reaches the bridge.
  await assert.rejects(
    () => definition.execute({ actions: [{ op: 'click', label: 3 }, { op: 'hover', label: 4, text: 'x' }] }, exec),
    /browser_batch actions\[1\] hover received unknown argument "text"/u,
  )
  assert.equal(commands.length, 0, 'no unknown per-op argument reached the bridge')

  // Documented per-op args, aliases, and the batch guards still forward unchanged.
  const accepted = await definition.execute({
    view: 'none',
    actions: [
      { op: 'click', label: 3, wait_enabled_ms: 500, repeat: 2, before: { ms: 0 }, after: { idle: true } },
      { op: 'click_at', x: 1, y: 2, space: 'css', view_id: 4, settle_ms: 0 },
      { op: 'type', label: 7, text: 'x', mode: 'append', submit: true },
      { op: 'hover', label: 4 },
      { op: 'select_option', label: 5, option: 'Two' },
      { op: 'select', from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, space: 'css', view_id: 4 },
      { op: 'scroll', direction: 'down', pages: 1, amount_px: 40, at_x: 10, at_y: 20 },
      { op: 'navigate', url: 'https://example.test' },
      { op: 'wait_for', text: 'READY', timeout_ms: 2_000 },
      { op: 'press_key', key: 'shift+Tab', hold_ms: 0, repeat: 0 },
      { op: 'drag', from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, view_id: 5 },
    ],
  }, exec)
  assert.match(accepted.content[0].text, /^batch:/u)
  assert.equal(commands.length, 1)
  assert.deepEqual(commands[0].args.actions.map(action => action.op), [
    'click', 'click_at', 'type', 'hover', 'select_option', 'select', 'scroll', 'navigate', 'wait_for', 'press_key', 'drag',
  ])
})

test('a batch whose first action fails reports 0 succeeded instead of implying one ran', async t => {
  const { server, url } = await startFakeBridge({
    respond: op => op === 'batch' ? {
      op: 'batch',
      view: 'none',
      screenshotSkipped: true,
      batch: { total: 3, executed: 1, succeeded: 0, ok: false, stoppedEarly: true, failedIndex: 1, elapsedMs: 12 },
      actions: [{ index: 1, op: 'click', ok: false, error: { code: 'UNKNOWN_LABEL', message: 'Label 99 is not in the current view.' } }],
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const value = await fake.tools.get('browser_batch').execute({
    view: 'none',
    actions: [{ op: 'click', label: 99 }, { op: 'click', label: 3 }, { op: 'click', label: 4 }],
  }, { callId: 'c-batch-zero', signal: new AbortController().signal })
  const text = value.content[0].text
  // The leading code is what the companion and the watcher parse as a failure.
  assert.match(text, /^BATCH_FAILED: 0\/3 succeeded · 1 attempted · FAILED at \[1\] · 12ms/u)
  assert.match(text, /  \[1\] FAILED UNKNOWN_LABEL/u)
  assert.doesNotMatch(text, /already ran and were not rolled back/u)
  assert.match(text, /view: skipped — no screenshot returned/u)
})

test('batch forwards guards and honestly formats success, precondition, and postcondition outcomes', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => {
      if (op !== 'batch') return undefined
      const action = args.actions[0]
      const base = {
        ...BATCH_SINGLE,
        batch: { ...BATCH_SINGLE.batch, total: args.actions.length, stoppedEarly: true, ok: false, succeeded: 0, failedIndex: 1 },
      }
      if (action.args.before?.text === 'BLOCKED') {
        return {
          ...base,
          batch: { ...base.batch, executed: 0 },
          actions: [{
            index: 1, op: 'click', ok: false, attempted: false, mutationPossible: false,
            before: { found: false, timedOut: true, elapsedMs: 10_000 },
            error: { code: 'BATCH_PRECONDITION_FAILED', message: 'Required text did not appear.' },
          }],
        }
      }
      if (action.args.after?.text === 'MUTATED') {
        return {
          ...base,
          batch: { ...base.batch, executed: 1 },
          actions: [{
            index: 1, op: 'click', ok: false, attempted: true, mutationPossible: true, changed: true,
            before: { found: true, timedOut: false, elapsedMs: 2 },
            after: { found: false, timedOut: true, elapsedMs: 20_000 },
            error: { code: 'BATCH_POSTCONDITION_FAILED', message: 'Expected text did not appear.' },
          }],
        }
      }
      return {
        ...BATCH_SINGLE,
        actions: [{
          index: 1, op: 'click', ok: true, changed: true, attempted: true, mutationPossible: true,
          before: { found: true, timedOut: false, elapsedMs: 2 },
          after: { found: true, timedOut: false, elapsedMs: 3 },
        }],
      }
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const tool = fake.tools.get('browser_batch')
  const exec = { callId: 'c-batch-guards', signal: new AbortController().signal }

  const success = await tool.execute({
    actions: [{ op: 'click', label: 3, before: { text: 'READY', timeout_ms: 5_000 }, after: { idle: true } }],
    stop_on_error: false,
    view: 'none',
  }, exec)
  assert.deepEqual(commands.at(-1), {
    op: 'batch',
    args: {
      actions: [{ op: 'click', args: { label: 3, before: { text: 'READY', timeout_ms: 5_000 }, after: { idle: true } } }],
      stop_on_error: false,
      view: 'none',
    },
  })
  assert.match(success.content[0].text, /before=\{"found":true,"timedOut":false,"elapsedMs":2\}/)
  assert.match(success.content[0].text, /after=\{"found":true,"timedOut":false,"elapsedMs":3\}/)
  assert.match(success.content[0].text, /attempted=true · mutationPossible=true/)

  const actions = [
    { op: 'click', label: 3, before: { text: 'BLOCKED' } },
    { op: 'click', label: 9 },
  ]
  const precondition = await tool.execute({ actions, stop_on_error: false, view: 'none' }, exec)
  assert.match(precondition.content[0].text, /FAILED BATCH_PRECONDITION_FAILED/)
  assert.match(precondition.content[0].text, /action \[1\] was not dispatched/)
  assert.match(precondition.content[0].text, /attempted=false · mutationPossible=false/)
  assert.match(precondition.content[0].text, /stopped the batch even with stop_on_error:false/)
  assert.doesNotMatch(precondition.content[0].text, /\[2\] click/)

  actions[0].before = { text: 'READY' }
  actions[0].after = { text: 'MUTATED' }
  const postcondition = await tool.execute({ actions, stop_on_error: false, view: 'none' }, exec)
  assert.match(postcondition.content[0].text, /FAILED BATCH_POSTCONDITION_FAILED/)
  assert.match(postcondition.content[0].text, /action \[1\] was dispatched before its postcondition failed/)
  assert.match(postcondition.content[0].text, /mutation is possible, blind retry is unsafe/)
  assert.match(postcondition.content[0].text, /attempted=true · mutationPossible=true/)
  assert.doesNotMatch(postcondition.content[0].text, /\[2\] click/)
})

test('batch deadline includes default and declared before/after wait budgets', async t => {
  const { server, url, commands } = await startFakeBridge({ delays: { batch: 51_001 } })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 50 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  t.mock.timers.enable({ apis: ['setTimeout'] })
  let settled = false
  const pending = fake.tools.get('browser_batch').execute({
    actions: [{ op: 'click', label: 3, before: { text: 'READY' }, after: { text: 'DONE', timeout_ms: 20_000 } }],
  }, { callId: 'c-batch-wait-timeout', signal: new AbortController().signal })
  pending.then(() => { settled = true }, () => { settled = true })
  const rejection = assert.rejects(pending, /batch timed out after 51000ms/)
  for (let index = 0; index < 100 && commands.length === 0; index += 1) await new Promise(resolve => setImmediate(resolve))
  assert.equal(commands.length, 1)
  t.mock.timers.tick(50_999)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, false)
  t.mock.timers.tick(1)
  await rejection
  assert.equal(settled, true)
  t.mock.timers.reset()
})

test('batch uses a per-call timeout without changing other tools', async t => {
  const { server, url } = await startFakeBridge({ delays: { batch: 600, click: 600 } })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 250 })
  t.after(() => fake.dispose())

  await waitFor(() => server.clients.size > 0)
  const batch = await fake.tools.get('browser_batch').execute(
    { actions: [{ op: 'click', label: 3 }] },
    { callId: 'c-batch-timeout', signal: new AbortController().signal },
  )
  assert.match(batch.content[0].text, /batch: 1 actions · 1 succeeded · 640ms/)

  await assert.rejects(
    () => fake.tools.get('browser_click').execute({ label: 3 }, { callId: 'c-click-timeout', signal: new AbortController().signal }),
    /click timed out after 250ms/,
  )
})

test('per-op timeouts cover navigate, wait_for, and delayed snapshots', async t => {
  const { server, url, commands } = await startFakeBridge({ delays: { batch: 0, navigate: 600, click: 600, wait_for: 600, snapshot: 600 } })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 250 })
  t.after(() => fake.dispose())

  await waitFor(() => server.clients.size > 0)
  const exec = { callId: 'c-op-timeout', signal: new AbortController().signal }
  // A flat timeout killed slow loads mid-flight (2026-10-23: three navigate
  // attempts to a slow university site plus a wait_for that asked for 15s and
  // was cut at 10s). navigate and wait_for get their own deadlines.
  const navigated = await fake.tools.get('browser_navigate').execute({ url: 'https://example.test/admissions' }, exec)
  assert.match(navigated.content[0].text, /navigated to/)
  const waited = await fake.tools.get('browser_wait_for').execute({ text: 'Stanford', timeout_ms: 15_000 }, exec)
  assert.ok(waited.content.length >= 1)
  // With no explicit timeout, the bridge deadline expands from the fixed wait
  // itself instead of cutting a valid long wait off at the configured default.
  const fixedWait = await fake.tools.get('browser_wait_for').execute({ ms: 30_000, reason: 'slow external build' }, exec)
  assert.ok(fixedWait.content.length >= 1)
  assert.deepEqual(commands.at(-1), { op: 'wait_for', args: { ms: 30_000, reason: 'slow external build' } })
  // browser_screenshot sends the snapshot op, whose delay needs the same kind of
  // extended deadline rather than the 250ms base.
  const snapshot = await fake.tools.get('browser_screenshot').execute({ delay_ms: 5_000 }, exec)
  assert.ok(snapshot.content.length >= 1)
  assert.deepEqual(commands.at(-1), { op: 'snapshot', args: { detail: 'normal', delay_ms: 5_000 } })
  // Everything else keeps the configured deadline.
  await assert.rejects(
    () => fake.tools.get('browser_click').execute({ label: 3 }, exec),
    /click timed out after 250ms/,
  )
})

test('batch accepts select and formats range and collapsed lines', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const actions = [
    { op: 'select', from: { x: 100, y: 100 }, to: { x: 500, y: 200 } },
    { op: 'select', from: { x: 10, y: 10 }, to: { x: 10, y: 10 } },
    { op: 'press_key', key: 'KeyB', modifiers: ['ctrl'] },
  ]
  const value = await fake.tools.get('browser_batch').execute(
    { actions },
    { callId: 'c-batch-select', signal: new AbortController().signal },
  )
  assert.equal(value.content.length, 1)
  const text = value.content[0].text
  assert.match(text, /batch: 3 actions · 3 succeeded · 580ms/)
  assert.match(text, /  \[1\] select 128 chars · changed/)
  assert.match(text, /  \[2\] select · collapsed/)
  assert.match(text, /  \[3\] press_key KeyB · changed/)
  assert.match(text, /labels unchanged \(41\)/)
  assert.match(text, /view: compact — no screenshot returned/)
  assert.deepEqual(commands.at(-1), {
    op: 'batch',
    args: {
      actions: [
        { op: 'select', args: { from: { x: 100, y: 100 }, to: { x: 500, y: 200 } } },
        { op: 'select', args: { from: { x: 10, y: 10 }, to: { x: 10, y: 10 } } },
        { op: 'press_key', args: { key: 'KeyB', modifiers: ['ctrl'] } },
      ],
    },
  })
})

test('batch normalizes composite press_key chords before forwarding', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  const definition = fake.tools.get('browser_batch')
  const value = await definition.execute({
    actions: [
      { op: 'press_key', key: 'shift+Tab' },
      { op: 'press_key', args: { key: 'ctrl+Shift+ArrowLeft', modifiers: ['shift'] } },
    ],
  }, { callId: 'c-batch-chord', signal: new AbortController().signal })
  assert.match(value.content[0].text, /batch: 2 actions · 2 succeeded/)
  assert.deepEqual(commands.at(-1), {
    op: 'batch',
    args: {
      actions: [
        { op: 'press_key', args: { key: 'Tab', modifiers: ['shift'] } },
        { op: 'press_key', args: { key: 'ArrowLeft', modifiers: ['ctrl', 'shift'] } },
      ],
    },
  })

  await assert.rejects(
    () => definition.execute({ actions: [{ op: 'press_key', key: 'hyper+Tab' }] }, { callId: 'c-batch-bad-chord', signal: new AbortController().signal }),
    /actions\[0\] press_key key "hyper\+Tab" has unknown modifier/,
  )
  // The same Ctrl/Cmd+W guard covers batch normalization: no action runs, and
  // no batch command reaches the executor.
  const beforeClose = commands.length
  for (const closeAction of [{ op: 'press_key', key: 'ctrl+w' }, { op: 'press_key', args: { key: 'meta+w' } }]) {
    await assert.rejects(
      () => definition.execute({ actions: [closeAction] }, { callId: 'c-batch-close', signal: new AbortController().signal }),
      /press_key refuses .*closes the user's tab/,
    )
  }
  assert.equal(commands.length, beforeClose, 'refused batch chords must not reach the bridge')
})

test('direct expectation schemas normalize wire calls and format independent evidence', async t => {
  const dialogScope = { kind: 'native-dialog', target: 'not-applicable' }
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => {
      const base = op === 'click' ? CLICK : op === 'click_at' ? CLICK_AT : op === 'type' ? TYPE : PRESS_KEY
      return {
        ...base,
        observed: 'changed',
        outcome: { op, attempted: true, ok: true, mutationPossible: true },
        mutationPossible: true,
        expect: args.expect,
        expectEvidence: {
          dialog: {
            before: { scope: dialogScope, open: false },
            after: { scope: dialogScope, open: true },
          },
        },
      }
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const exec = { callId: 'c-expect-direct', signal: new AbortController().signal }
  const calls = [
    ['browser_click', { label: 3, expect: { dialog: 'open' } }],
    ['browser_click_at', { x: 100, y: 200, expect: { dialog: 'open' } }],
    ['browser_type', { label: 7, text: 'hello', expect: { dialog: 'open' } }],
    ['browser_press_key', { key: 'Enter', expect: { dialog: 'open' } }],
  ]
  for (const [name, args] of calls) {
    const definition = fake.tools.get(name)
    assert.equal(definition.parameters.properties.expect.additionalProperties, false)
    const result = await definition.execute(args, exec)
    assert.match(result.content[0].text, /expectation: VERIFIED · observed=changed/)
    assert.match(result.content[0].text, /dialog: VERIFIED · observed=changed/)
    assert.match(result.content[0].text, /action: attempted=true · ok=true · mutationPossible=true/)
  }
  assert.deepEqual(commands.map(command => command.args.expect), calls.map(() => ({ dialog: 'open' })))
})

test('provider evaluates pre-existing text itself and includes bounded semantic deltas', async t => {
  const scope = { kind: 'field', id: 7, target: 'unique' }
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => op === 'type' ? {
      ...TYPE,
      observed: 'changed',
      outcome: { op, attempted: true, ok: true, mutationPossible: true },
      mutationPossible: true,
      expect: args.expect,
      expectation: { status: 'verified', checks: [] },
      expectEvidence: {
        text_landed: {
          before: { scope, contains: true, complete: true },
          after: { scope, contains: true, complete: true },
        },
      },
      semanticDelta: { text: 'New text:\n· Created' },
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const result = await fake.tools.get('browser_type').execute(
    { label: 7, text: 'already', expect: { text_landed: 'already' } },
    { callId: 'c-expect-preexisting', signal: new AbortController().signal },
  )
  assert.deepEqual(commands.at(-1).args.expect, { text_landed: 'already' })
  assert.match(result.content[0].text, /expectation: UNVERIFIED · observed=changed/)
  assert.match(result.content[0].text, /reason=preexisting-text/)
  assert.match(result.content[0].text, /semantic deltas \(diagnostic only; not application-outcome proof\):\nNew text:\n· Created/)
})

test('malformed and incompatible direct expectations never reach the bridge', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const exec = { callId: 'c-expect-invalid', signal: new AbortController().signal }
  const rejected = [
    ['browser_click', { label: 3, expect: { pixel_changed: false } }, 'BAD_EXPECT'],
    ['browser_click_at', { x: 100, y: 200, expect: { export_contains: 'x' } }, 'EXPECT_UNSUPPORTED'],
    ['browser_type', { label: 7, text: 'x', expect: { surprise: true } }, 'BAD_EXPECT'],
    ['browser_press_key', { key: 'Enter', expect: { toolbar_style: { color: '#ffffff' } } }, 'BAD_EXPECT'],
  ]
  for (const [name, args, code] of rejected) {
    await assert.rejects(fake.tools.get(name).execute(args, exec), error => error.code === code)
  }
  assert.equal(commands.length, 0)
})

test('batch preserves guards and normalized flat or nested expectations', async t => {
  const scope = { kind: 'field', id: 7, target: 'unique' }
  const { server, url, commands } = await startFakeBridge({
    respond: (op, args) => op === 'batch' ? {
      ...BATCH_SINGLE,
      observed: 'changed',
      outcome: { op: 'batch', attempted: true, ok: true, mutationPossible: true },
      mutationPossible: true,
      batch: { ...BATCH_SINGLE.batch, total: 1, executed: 1, succeeded: 1, ok: true },
      actions: [{
        index: 1,
        op: 'type',
        ok: true,
        changed: true,
        attempted: true,
        mutationPossible: true,
        observed: 'changed',
        outcome: { index: 1, op: 'type', attempted: true, ok: true, mutationPossible: true },
        expect: args.actions[0].args.expect,
        expectEvidence: {
          text_landed: {
            before: { scope, contains: false, complete: true },
            after: { scope, contains: true, complete: true },
          },
        },
        before: { found: true, conditions: { ms: 0 } },
        after: { found: true, conditions: { idle: true } },
      }],
    } : undefined,
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  assert.equal(fake.tools.get('browser_batch').parameters.properties.actions.items.properties.expect.additionalProperties, false)
  const exec = { callId: 'c-expect-batch', signal: new AbortController().signal }
  const action = { op: 'type', label: 7, text: 'marker', before: { ms: 0 }, after: { idle: true }, expect: { text_landed: 'marker' } }
  const flat = await fake.tools.get('browser_batch').execute({ actions: [action], view: 'none' }, exec)
  assert.match(flat.content[0].text, /batch evidence: observed=changed · outcome=ok · mutationPossible=true/)
  assert.match(flat.content[0].text, /text_landed: VERIFIED · observed=changed · reason=appeared/)
  await fake.tools.get('browser_batch').execute({ actions: [{ op: 'type', args: { label: 7, text: 'marker', before: { ms: 0 }, after: { idle: true }, expect: { text_landed: 'marker' } } }], view: 'none' }, exec)
  const expectedWire = {
    op: 'type',
    args: { label: 7, text: 'marker', before: { ms: 0 }, after: { idle: true }, expect: { text_landed: 'marker' } },
  }
  assert.deepEqual(commands[0].args.actions, [expectedWire])
  assert.deepEqual(commands[1].args.actions, [expectedWire])
})

test('an incompatible later batch expectation prevents the entire bridge batch', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const exec = { callId: 'c-expect-batch-invalid', signal: new AbortController().signal }
  await assert.rejects(fake.tools.get('browser_batch').execute({
    actions: [
      { op: 'type', label: 7, text: 'first', expect: { text_landed: 'first' } },
      { op: 'click', label: 3, expect: { pixel_changed: true } },
    ],
  }, exec), error => error.code === 'EXPECT_UNSUPPORTED' && error.path === 'browser_batch.actions[1].expect.pixel_changed')
  await assert.rejects(fake.tools.get('browser_batch').execute({
    actions: [{ op: 'click', label: 3, expect: { pixel_changed: false } }],
  }, exec), error => error.code === 'BAD_EXPECT' || error.code === 'EXPECT_UNSUPPORTED')
  assert.equal(commands.length, 0)
})

test('Ajv enforces top-level and nested args.expect capabilities in the public batch schema', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const schema = fake.tools.get('browser_batch').parameters
  const validate = new Ajv({ allErrors: true }).compile(schema)
  const valid = [
    { actions: [{ op: 'type', args: { label: 7, text: 'marker', expect: { text_landed: 'marker' } } }] },
    { actions: [{ op: 'click_at', args: { x: 1, y: 2, expect: { dialog: 'open' } } }] },
    { actions: [{ op: 'navigate', args: { url: 'https://example.test' } }] },
    { actions: [{ op: 'press_key', key: 'Enter', args: { expect: { dialog: 'closed' } } }] },
    { actions: [{ op: 'click', label: 3, expect: { dialog: 'open' } }] },
    { actions: [{ op: 'click', label: 3, expect: { text_landed: 'marker' } }] },
  ]
  for (const input of valid) assert.equal(validate(input), true, JSON.stringify(validate.errors))
  const invalid = [
    { actions: [{ op: 'click_at', args: { x: 1, y: 2, expect: { text_landed: 'marker' } } }] },
    { actions: [{ op: 'navigate', args: { url: 'https://example.test', expect: { dialog: 'open' } } }] },
    { actions: [{ op: 'click_at', x: 1, y: 2, expect: { text_landed: 'marker' } }] },
    { actions: [{ op: 'drag', args: { x: 1, y: 2, to_x: 3, to_y: 4, expect: { dialog: 'open' } } }] },
    { actions: [{ op: 'wait_for', args: { ms: 0, expect: { dialog: 'open' } } }] },
    { actions: [{ op: 'type', args: { label: 7, text: 'x', expect: { pixel_changed: false } } }] },
    { actions: [{ op: 'type', args: { label: 7, text: 'x', expect: { toolbar_style: { color: '#aabbcc' } } } }] },
    { actions: [{ op: 'click', args: { label: 3, expect: { export_contains: 'marker' } } }] },
    { actions: [{ op: 'navigate', url: 'https://example.test', expect: { dialog: 'open' } }] },
  ]
  for (const input of invalid) assert.equal(validate(input), false, JSON.stringify(input))
})

test('S4b browser_click and browser_batch forward wait_enabled_ms and descriptions keep examples/Docs notes within budgets', async t => {
  const { server, url, commands } = await startFakeBridge({
    respond: command => {
      if (command.op === 'batch') {
        return {
          op: 'batch',
          ok: true,
          view: 'none',
          screenshotSkipped: true,
          actions: [
            { index: 1, op: 'type', ok: true, changed: true },
            { index: 2, op: 'click', ok: true, changed: true },
          ],
        }
      }
      return { op: 'click', view: 'none', screenshotSkipped: true, clicked: { label: 11, tag: 'button', text: 'INSERT IMAGE' }, changed: true }
    },
  })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const clickTool = fake.tools.get('browser_click')
  const batchTool = fake.tools.get('browser_batch')
  const exec = { callId: 'c-s4b', signal: new AbortController().signal }

  await clickTool.execute({ label: 11, wait_enabled_ms: 2500 }, exec)
  assert.deepEqual(commands.at(-1).args, { label: 11, wait_enabled_ms: 2500 })

  await batchTool.execute({
    actions: [
      { op: 'type', label: 10, text: 'https://example.com/a.png' },
      { op: 'click', label: 11, wait_enabled_ms: 3000 },
    ],
  }, exec)
  assert.equal(commands.at(-1).args.actions[1].args.wait_enabled_ms, 3000)

  const beforeReject = commands.length
  await assert.rejects(() => clickTool.execute({ label: 11, wait_enabled_ms: 3001 }, exec), /0 to 3000/)
  await assert.rejects(() => batchTool.execute({ actions: [{ op: 'click', label: 11, wait_enabled_ms: -1 }] }, exec), /0 to 3000/)
  assert.equal(commands.length, beforeReject)

  assert.match(fake.tools.get('browser_batch').description, /wait_enabled_ms/)
  assert.match(fake.tools.get('browser_drag').description, /Unsupported on Google Docs/)
  assert.match(fake.tools.get('browser_find').description, /Unsupported on Google Docs/)
  // Live 2026-12-01: the wait alone never enables a button whose dialog acts on
  // its field only after Enter, so the descriptions must not promise that it
  // does and must name submit:true instead.
  const clickDescription = fake.tools.get('browser_click').description
  assert.doesNotMatch(clickDescription, /enables asynchronously/)
  assert.match(clickDescription, /If it stays disabled.*after Enter.*browser_type submit:true/)
  assert.match(fake.tools.get('browser_type').description, /submit:true presses Enter after typing; use it when a dialog acts on the text of a field only after Enter/)
  assert.match(fake.tools.get('browser_batch').description, /stays DISABLED needs Enter in the field first/)
})
