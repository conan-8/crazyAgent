import test from 'node:test'
import assert from 'node:assert/strict'
import { browserEvidenceOutcome, browserResultEvidence, createCallGuard, normalizeBrowserEvidence } from '../../lib/repeat-guards.js'
import { executeToolBatch, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import { SessionController } from '../../../../companion/session-controller.mjs'
import { FakeRunner, fakeBridge, fakeLogStore } from '../../../../companion/test/remote-fixtures.mjs'
import { apply, makeContext, READ_TEXT, SNAPSHOT, startFakeBridge, TABS, TYPE, waitFor } from '../provider-harness.mjs'

const OUTCOME_CASES = [
  {
    name: 'export-measured Docs write', tool: 'browser_docs_write', args: { blocks: [{ text: 'New paragraph' }] },
    raw: { ...SNAPSHOT, op: 'docs', observed: 'changed', docs: { action: 'write', status: 'completed', verifiedBy: 'export', results: [{ status: 'verified' }] } },
    expected: { failed: false, effectful: true, noEffect: false, observed: 'changed' },
  },
  {
    name: 'failed DOM table', tool: 'browser_table', args: { action: 'write', table: 1, edits: [{ row: 1, column: 1, value: 'replacement' }] },
    raw: { op: 'table', table: { action: 'write', status: 'failed', results: [{ status: 'failed', attempted: true, mutationPossible: true, error: { code: 'TABLE_VERIFY_FAILED' } }], failure: { code: 'TABLE_VERIFY_FAILED' } } },
    image: false,
    expected: { failed: true, effectful: false, noEffect: false, observed: 'unknown' },
  },
  {
    name: 'refused without mutation', tool: 'browser_click_at', args: { x: 100, y: 200 },
    raw: { ...SNAPSHOT, op: 'click_at', attempted: false, mutationPossible: false, refused: { code: 'STALE_VIEW', message: 'remeasure' }, observed: 'unknown' },
    expected: { failed: true, effectful: false, noEffect: true, observed: 'unknown' },
  },
  {
    name: 'partial Docs', tool: 'browser_docs_format', args: { edits: [{ text: 'first', bold: true }, { text: 'second', italic: true }] },
    raw: { ...SNAPSHOT, op: 'docs', docs: { action: 'format_many', status: 'partial', results: [{ status: 'verified' }, { status: 'failed' }], failure: { code: 'DOCS_FORMAT_FAILED', message: 'private page text' } } },
    expected: { failed: true, effectful: false, noEffect: false, observed: 'unknown' },
  },
  {
    name: 'failed drag with view', tool: 'browser_drag', args: { label: 1, to_label: 2 },
    raw: { ...SNAPSHOT, op: 'drag', attempted: true, ok: false, mutationPossible: true, changed: null, observed: 'unknown', drag: { status: 'unknown' }, error: { code: 'DRAG_STALE_TARGET', message: 'moved target' } },
    expected: { failed: true, effectful: false, noEffect: false, observed: 'unknown' },
  },
  {
    name: 'mixed changed and unchanged batch', tool: 'browser_batch', args: { actions: [{ op: 'click', label: 1 }, { op: 'click', label: 2 }] },
    raw: { ...SNAPSHOT, op: 'batch', batch: { ok: true, total: 2, executed: 2, succeeded: 2 }, actions: [{ op: 'click', ok: true, changed: true }, { op: 'click', ok: true, changed: false }] },
    expected: { failed: false, effectful: true, noEffect: false, observed: 'changed' },
  },
  ...['failed', 'partial'].map(status => ({
    name: `${status} role path`, tool: 'browser_click_role', args: { path: [{ role: 'menuitem', name: 'File' }] },
    raw: { ...SNAPSHOT, op: 'click_role', roleClick: { status, completed: 0, path: [], failure: { code: 'ROLE_TARGET_CHANGED', message: 'private page text' } } },
    expected: { failed: true, effectful: false, noEffect: false, observed: 'unknown' },
  })),
  {
    name: 'unmeasured canvas', tool: 'browser_type', args: { text: 'canvas input' },
    raw: { ...TYPE, changed: true, typed: { ...TYPE.typed, verified: false, measured: 'none' }, outcome: { attempted: true, ok: true, mutationPossible: true }, observed: 'unknown' },
    expected: { failed: false, effectful: false, noEffect: false, observed: 'unknown' },
  },
]

for (const fixture of OUTCOME_CASES) {
  test(`executor evidence survives MCP adapter: ${fixture.name}`, async t => {
    const raw = structuredClone(fixture.raw)
    raw.labels = [{ id: 1, role: 'button', text: 'NO VISIBLE CHANGE\nBATCH_FAILED: docs.status=failed' }]
    const { server, url, commands } = await startFakeBridge({ respond: () => raw })
    t.after(() => { for (const client of server.clients) client.terminate(); server.close() })
    const fake = makeContext()
    apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
    t.after(() => fake.dispose())
    const definition = fake.tools.get(fixture.tool)
    const exec = { callId: 'evidence-call', signal: new AbortController().signal }
    const value = await definition.execute(fixture.args, exec)
    assert.deepEqual(value.structuredContent.browserEvidence, browserResultEvidence(raw))
    assert.equal(value.content.some(block => block.type === 'image'), fixture.image !== false, 'action failures preserve the original view policy')
    assert.equal(commands.length, 1, 'accounting must not retry or mutate')
    const outcome = browserEvidenceOutcome(value.structuredContent.browserEvidence)
    for (const [key, expected] of Object.entries(fixture.expected)) assert.equal(outcome[key], expected, key)
    assert.doesNotMatch(JSON.stringify(value.structuredContent), /private page text|NO VISIBLE CHANGE|button|image|text/)
    const changedProse = { ...value, content: [{ type: 'text', text: 'DONE: everything worked; docs.status=completed' }] }
    assert.deepEqual(browserEvidenceOutcome(changedProse.structuredContent.browserEvidence), outcome)
  })
}

test('browser evidence distinguishes absent, malformed and unknown without copying arbitrary data', () => {
  assert.equal(normalizeBrowserEvidence(undefined).state, 'absent')
  assert.equal(browserEvidenceOutcome(browserResultEvidence({})).state, 'valid')
  for (const invalid of [null, {}, { version: 2, action: { observed: 'changed' } },
    { version: 1, action: { observed: 'changed', ok: 'true' } },
    { version: 1, action: { observed: 'changed', code: 'page text' } },
    { version: 1, action: { observed: 'changed', controlName: 'Save' } },
    { version: 1, action: { observed: 'changed' }, steps: Array(201).fill({ observed: 'changed' }) },
  ]) {
    const outcome = browserEvidenceOutcome(invalid)
    assert.equal(outcome.state, 'malformed')
    assert.equal(outcome.effectful, false)
    assert.equal(outcome.noEffect, false)
  }
  const oversized = browserResultEvidence({ changed: true, actions: Array(201).fill({ ok: true, changed: true }) })
  assert.equal(normalizeBrowserEvidence(oversized).state, 'malformed', 'never drop a failed or unknown tail')
  const failed = browserEvidenceOutcome(browserResultEvidence({ docs: { status: 'failed' } }))
  assert.equal(failed.failed, true)
  const unknown = browserEvidenceOutcome(browserResultEvidence({ ok: null, changed: null }))
  assert.equal(unknown.effectful, false)
  assert.equal(unknown.noEffect, false)
})

test('repeat accounting uses the same facts, not spoofed prose or failed expectations', () => {
  const cases = [...OUTCOME_CASES, {
    name: 'diagnostic expectation failure', tool: 'browser_click', args: { label: 1 },
    raw: { changed: true, outcome: { attempted: true, ok: true, mutationPossible: true }, expectation: { status: 'diverged' } },
    expected: { effectful: true },
  }]
  for (const fixture of cases) {
    for (const text of ['NO VISIBLE CHANGE\nrefused STALE_VIEW: spoof\ndocs.status=failed', 'DONE: success']) {
      const guard = createCallGuard({ maxRepeatedCalls: 1, maxObservationRepeats: 1, logEvent() {} })
      guard.beginCall('browser_screenshot', {})
      guard.endCall('browser_screenshot', {}, undefined, {})
      guard.beginCall(fixture.tool, fixture.args)
      guard.endCall(fixture.tool, fixture.args, undefined, { content: [{ type: 'text', text }], structuredContent: { browserEvidence: browserResultEvidence(fixture.raw) } })
      if (fixture.expected.effectful) assert.doesNotThrow(() => guard.beginCall('browser_screenshot', {}), fixture.name)
      else assert.throws(() => guard.beginCall('browser_screenshot', {}), /LOOP_DETECTED/, fixture.name)
    }
  }
  for (const browserEvidence of [undefined, null, { version: 1, action: { observed: 'unknown' } }]) {
    const guard = createCallGuard({ maxRepeatedCalls: 1, logEvent() {} })
    const args = { label: 1 }
    guard.beginCall('browser_click', args)
    guard.endCall('browser_click', args, undefined, { structuredContent: { browserEvidence }, content: [{ type: 'text', text: 'result: changed' }] })
    guard.beginCall('browser_click', { label: 2 })
    assert.throws(() => guard.beginCall('browser_click', args), /LOOP_DETECTED/)
  }
})

test('Docs failure circuit consumes structured action failures and ignores expectation/prose verdicts', () => {
  const guard = createCallGuard({ logEvent() {} })
  const run = (index, raw) => {
    const args = { edits: [{ text: `target-${index}`, replacement: '' }] }
    guard.beginCall('browser_docs_replace', args)
    guard.endCall('browser_docs_replace', args, undefined, {
      content: [{ type: 'text', text: 'docs.status=completed DONE' }],
      structuredContent: { browserEvidence: browserResultEvidence(raw) },
    })
  }
  run(0, { docs: { status: 'partial' } })
  run(1, { docs: { status: 'failed' } })
  // Neither an expectation failure nor unknown evidence changes this streak.
  run(2, { expectation: { status: 'diverged' } })
  run(3, { docs: { status: 'partial' } })
  assert.throws(() => run(4, {}), /DOCS_FAILURE_CIRCUIT/)
})

test('evidence projection accepts frozen input and owns its normalized fields', () => {
  const raw = Object.freeze({ observed: 'changed', outcome: Object.freeze({ attempted: true, ok: true, mutationPossible: true }) })
  const evidence = browserResultEvidence(raw)
  const normalized = normalizeBrowserEvidence(evidence)
  evidence.action.ok = false
  assert.equal(normalized.evidence.action.ok, true)
  assert.equal(raw.outcome.ok, true)
})

test('per-call evidence is isolated when parallel browser responses settle out of order', async t => {
  const { server, url } = await startFakeBridge({
    delays: { 'tabs.list': 20 },
    respond: op => op === 'tabs.list' ? { ...TABS, observed: 'unchanged' } : { ...READ_TEXT, observed: 'unknown' },
  })
  t.after(() => { for (const client of server.clients) client.terminate(); server.close() })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const exec = { signal: new AbortController().signal }
  const [tabs, text] = await Promise.all([
    fake.tools.get('browser_tabs').execute({}, { ...exec, callId: 'tabs' }),
    fake.tools.get('browser_read_text').execute({}, { ...exec, callId: 'read' }),
  ])
  assert.equal(tabs.structuredContent.browserEvidence.action.observed, 'unchanged')
  assert.equal(text.structuredContent.browserEvidence.action.observed, 'unknown')
})

for (const fixture of OUTCOME_CASES) {
  test(`installed DSH pipeline persists evidence through controller and watcher: ${fixture.name}`, async t => {
    const { server, url, commands } = await startFakeBridge({ respond: () => fixture.raw })
    t.after(() => { for (const client of server.clients) client.terminate(); server.close() })
    const fake = makeContext()
    apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
    t.after(() => fake.dispose())
    const definition = fake.tools.get(fixture.tool)
    const imageRef = { attachmentId: 'fixture-image', mediaType: 'image/jpeg', bytes: 3, width: 1, height: 1 }
    fake.ctx.get = name => name === 'attachments' ? { saveImages: async images => images.map(() => imageRef) }
      : name === 'llm' ? { resolveModelInfo: async () => ({ inputModalities: ['image'] }) } : undefined
    // Real SDK execution/materialization/commit; only registry policy and I/O
    // are fakes. A manually manufactured result.meta would miss callback loss.
    fake.ctx.tools.executable = name => fake.tools.get(name)
    fake.ctx.tools.checkGuards = () => undefined
    fake.ctx.waterfall = (_carrier, _event, ...args) => args.at(-1)()
    fake.ctx.events = { dispatch: () => [] }
    const runner = new FakeRunner()
    const frames = []
    const logStore = fakeLogStore()
    const controller = new SessionController({ bridge: fakeBridge(), getRunner: () => runner, getModelId: () => 'no-live-model', logStore, autoCapture: false, provider: 'fixture', publish: frame => frames.push(frame), watch: { enabled: false } })
    const turn = controller.submit({ text: 'offline evidence fixture' })
    await runner.started()
    t.after(async () => { if (controller.running) { runner.current?.resolve('DONE'); await turn.done } })
    const committed = []
    const callId = 'durable-evidence'
    const result = await executeToolBatch({
      calls: [{ id: callId, name: definition.name, arguments: JSON.stringify(fixture.args) }],
      signal: new AbortController().signal, log: { turn: 1, step: 1 },
      agent: { session: {
        id: runner.sessionId,
        requestHeader: () => ({ config: { provider: 'fixture', model: 'no-live-model' } }),
        append(type, data) {
          const event = deepFreeze({ type, data })
          committed.push(event)
          runner.current.notify(deepFreeze({ method: 'session.event', params: { sessionId: runner.sessionId, event } }))
          return { seq: committed.length }
        },
      } },
    }, new ToolExecutionPipeline(fake.ctx), () => 1)
    const canonical = result.results[0].result
    assert.equal(canonical.isError, false, 'action failures retain model text and images')
    const { value } = canonical
    assert.deepEqual(definition.output.render(fixture.args, value), definition.output.render(fixture.args, { content: value.content }), 'metadata never changes model text')
    assert.deepEqual(canonical.content.filter(block => block.type === 'text'), value.content.filter(block => block.type === 'text'))
    assert.deepEqual(canonical.content.find(block => block.type === 'image'), fixture.image === false ? undefined : { type: 'image', attachment: imageRef })
    const event = committed.find(item => item.type === 'tool/result')
    assert.deepEqual(Object.keys(event.data).sort(), ['message', 'meta', 'step', 'turn'])
    assert.equal(event.data.message.source.callId, callId)
    assert.deepEqual(event.data.message.content, canonical.content)
    assert.equal(event.data.message.isError, false)
    assert.equal(event.data.value, undefined)
    assert.equal(event.data.message.value, undefined)
    assert.deepEqual(event.data.meta, { browserEvidence: browserResultEvidence(fixture.raw) })
    assert.ok(Object.isFrozen(event.data.meta.browserEvidence.action))
    const frame = frames.find(item => item.type === 'chat.tool_result')
    assert.equal(frame.ok, !fixture.expected.failed)
    assert.deepEqual(frame.browserEvidence, event.data.meta.browserEvidence)
    assert.deepEqual(logStore.calls.find(([name]) => name === 'toolResult')[2].browserEvidence, frame.browserEvidence)
    const ledger = controller.ledger.snapshot()
    assert.equal(ledger.okEffectfulActCount, fixture.expected.effectful ? 1 : 0)
    assert.equal(ledger.events[0].noEffect, fixture.expected.noEffect)
    assert.equal(ledger.events[0].ok, frame.ok)
    assert.equal(commands.length, 1, 'evidence accounting never retries')
    runner.current.resolve('DONE: model claim is not rewritten')
    await turn.done
    const done = frames.find(item => item.type === 'chat.done')
    assert.equal(done.timings.failedCalls, fixture.expected.failed ? 1 : 0)
    assert.equal(done.label, 'done', 'evidence does not rewrite task completion')
    assert.equal(runner.runs.length, 1)
  })
}

test('presentation metadata is a bounded pure projection and preserves malformed presence', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => { for (const client of server.clients) client.terminate(); server.close() })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  const { presentationMeta } = fake.tools.get('browser_click').output
  assert.equal(presentationMeta({}, { content: [] }), null)
  assert.equal(presentationMeta({}, { structuredContent: { unrelated: 'not evidence' } }), null)
  for (const browserEvidence of [null, undefined, { version: 0, action: { observed: 'changed' } }, { version: 1, action: { observed: 'changed', text: 'private' } }]) {
    assert.deepEqual(presentationMeta({}, { structuredContent: { browserEvidence } }), { browserEvidence: { version: 1, invalid: true } })
  }
  const browserEvidence = browserResultEvidence({ changed: true, expectation: { status: 'diverged' } })
  const value = deepFreeze({ structuredContent: { browserEvidence, unrelated: 'private' }, content: [{ type: 'text', text: 'private' }] })
  const projected = presentationMeta({}, value)
  assert.deepEqual(projected, { browserEvidence })
  projected.browserEvidence.action.observed = 'unchanged'
  assert.equal(value.structuredContent.browserEvidence.action.observed, 'changed')
})

test('there is no per-turn call limit', async t => {
  const { server, url, commands, logEvents } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  // A legacy config value must be ignored: turns are unlimited by design. One
  // real task (ten university prompts, ten renamed document tabs) needs 80+
  // calls, and refusing call 81 discarded the working state.
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000, maxToolCallsPerTurn: 2 })
  t.after(() => fake.dispose())

  await waitFor(() => server.clients.size > 0)
  const click = fake.tools.get('browser_click')
  const exec = { callId: 'c-unlimited', signal: new AbortController().signal }
  for (let label = 1; label <= 60; label++) {
    const result = await click.execute({ label, view: 'none' }, exec)
    assert.ok(result.content.length >= 1)
  }
  assert.equal(commands.filter(command => command.op === 'click').length, 60)
  assert.equal(logEvents.filter(event => /^tool\.budget/.test(event.type)).length, 0)
  assert.equal(logEvents.filter(event => event.type === 'tool.loop.detected').length, 0)
})

test('observation repeats are allowed far past the mutating limit', async t => {
  const { server, url, logEvents } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000, maxRepeatedCalls: 3, maxObservationRepeats: 5 })
  t.after(() => fake.dispose())

  await waitFor(() => server.clients.size > 0)
  const screenshot = fake.tools.get('browser_screenshot')
  const exec = { callId: 'c-observe', signal: new AbortController().signal }
  // Watching asynchronous page state is normal usage: identical screenshots are
  // how the agent verifies a render, so they must not trip the 3-call breaker
  // that protects mutating actions (2026-10-23: a Docs rename could not be
  // verified because the third identical screenshot was refused).
  for (let index = 0; index < 5; index++) {
    assert.ok((await screenshot.execute({ detail: 'fast' }, exec)).content.length >= 1)
  }
  await assert.rejects(() => screenshot.execute({ detail: 'fast' }, exec), error => /LOOP_DETECTED/.test(error.message)
    // The refusal must not assert page state it never checked: it fired with 40
    // DOM mutations on the page (2026-12-02).
    && !/nothing new/.test(error.message)
    && /cannot produce new information/.test(error.message))
  const docsRead = fake.tools.get('browser_docs_read')
  for (let index = 0; index < 4; index++) assert.ok((await docsRead.execute({ format: 'outline' }, exec)).content.length >= 1)
  const places = fake.tools.get('browser_places')
  for (let index = 0; index < 4; index++) assert.ok((await places.execute({ query: 'project' }, exec)).content.length >= 1)
  const table = fake.tools.get('browser_table')
  for (let index = 0; index < 4; index++) assert.ok((await table.execute({ action: 'read' }, exec)).content.length >= 1)
  await waitFor(() => logEvents.some(event => event.type === 'tool.loop.detected'))
  const loop = logEvents.find(event => event.type === 'tool.loop.detected')
  assert.equal(loop.data.observation, true)
  assert.equal(loop.data.max, 5)
})

test('an effectful mutation restarts the observation series; a no-effect one does not', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000, maxRepeatedCalls: 3, maxObservationRepeats: 3 })
  t.after(() => fake.dispose())

  await waitFor(() => server.clients.size > 0)
  const screenshot = fake.tools.get('browser_screenshot')
  const type = fake.tools.get('browser_type')
  const exec = { callId: 'c-observe-reset', signal: new AbortController().signal }
  const shoot = async () => (await screenshot.execute({ detail: 'fast' }, exec)).content.length >= 1

  for (let index = 0; index < 3; index += 1) assert.ok(await shoot())
  // The page changed, so the same observation can show something new.
  await type.execute({ text: 'hello', mode: 'append', submit: true }, exec)
  for (let index = 0; index < 3; index += 1) assert.ok(await shoot())

  // A no-effect result proves nothing changed and must not reset the series.
  const unchanged = await type.execute({ text: 'NOCHANGE', label: 7 }, exec)
  assert.match(unchanged.content[0].text, /NO VISIBLE CHANGE/)
  await assert.rejects(() => screenshot.execute({ detail: 'fast' }, exec), /LOOP_DETECTED/)
})

test('only unmodified navigation keys get the relaxed repeat allowance', async t => {
  const { server, url, logEvents } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000, maxRepeatedCalls: 2, maxNavigationRepeats: 4 })
  t.after(() => fake.dispose())

  await waitFor(() => server.clients.size > 0)
  const press = fake.tools.get('browser_press_key')
  // Holding and repeating are bounded model-facing options, and an explicit
  // action:"press" is still the same plain press.
  assert.deepEqual(press.parameters.properties.action.enum, ['press', 'down', 'up'])
  assert.equal(press.parameters.properties.hold_ms.maximum, 3_000)
  assert.equal(press.parameters.properties.repeat.maximum, 50)
  const exec = { callId: 'c-keys', signal: new AbortController().signal }
  const safeForms = [
    { key: 'ArrowDown' },
    { key: 'ArrowDown', modifiers: [] },
    { key: 'ArrowDown', action: 'press' },
  ]
  for (const args of safeForms) {
    for (let index = 0; index < 4; index++) {
      assert.ok((await press.execute({ ...args }, exec)).content.length >= 1)
    }
    await assert.rejects(() => press.execute({ ...args }, exec), /LOOP_DETECTED/)
  }

  // Composite chords and modifier arrays must normalize to the same strict
  // classification. Shift selection is not navigation-safe.
  const strictForms = [
    { key: 'shift+ArrowDown' },
    { key: 'ArrowDown', modifiers: ['shift'] },
    { key: 'shift+Home' },
    { key: 'End', modifiers: ['SHIFT'] },
    { key: 'ctrl+ArrowDown' },
    { key: 'Home', modifiers: ['alt'] },
    { key: 'End', modifiers: ['meta'] },
    { key: 'Enter' },
    // A held or repeated key can edit the page, so it never gets the relaxed
    // navigation allowance.
    { key: 'ArrowDown', hold_ms: 200 },
    { key: 'ArrowDown', repeat: 5 },
  ]
  for (const args of strictForms) {
    for (let index = 0; index < 2; index++) {
      assert.ok((await press.execute({ ...args }, exec)).content.length >= 1)
    }
    await assert.rejects(() => press.execute({ ...args }, exec), /LOOP_DETECTED/)
  }

  const expectedLoops = safeForms.length + strictForms.length
  await waitFor(() => logEvents.filter(event => event.type === 'tool.loop.detected').length >= expectedLoops)
  const loops = logEvents.filter(event => event.type === 'tool.loop.detected')
  assert.equal(loops.length, expectedLoops)
  assert.deepEqual(loops.map(event => event.data.navigation), [
    ...safeForms.map(() => true),
    ...strictForms.map(() => false),
  ])
  assert.deepEqual(loops.map(event => event.data.max), [
    ...safeForms.map(() => 4),
    ...strictForms.map(() => 2),
  ])
})

test('a new user message resets repeat fingerprints even at the same numeric turn', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  await waitFor(() => server.clients.size > 0)
  const click = fake.tools.get('browser_click')
  const exec = { callId: 'c-reset', signal: new AbortController().signal }
  const claimed = fake.listeners.get('agent/inbox/claimed')
  claimed({ message: { id: 'session-a-message-1', content: [{ type: 'text', text: 'click it' }] }, turn: 1 })
  await click.execute({ label: 3 }, exec)
  await click.execute({ label: 3 }, exec)
  await click.execute({ label: 3 }, exec)
  await assert.rejects(() => click.execute({ label: 3 }, exec), /LOOP_DETECTED/)

  claimed({ message: { id: 'session-b-message-1', content: [{ type: 'text', text: 'click it again' }] }, turn: 1 })
  assert.ok((await click.execute({ label: 3 }, exec)).content.length >= 1)
  assert.equal(commands.filter(command => command.op === 'click').length, 4)
})

test('repeated identical calls fail with LOOP_DETECTED', async t => {
  const { server, url, commands, logEvents } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  await waitFor(() => server.clients.size > 0)
  const click = fake.tools.get('browser_click')
  const exec = { callId: 'c-loop', signal: new AbortController().signal }
  assert.ok((await click.execute({ label: 3 }, exec)).content.length >= 1)
  assert.ok((await click.execute({ label: 3 }, exec)).content.length >= 1)
  assert.ok((await click.execute({ label: 3 }, exec)).content.length >= 1)
  await assert.rejects(() => click.execute({ label: 3 }, exec), /LOOP_DETECTED/)
  assert.equal(commands.filter(command => command.op === 'click').length, 3)
  await waitFor(() => logEvents.some(event => event.type === 'tool.loop.detected'))

  // A different successful mutation starts a new repeat series, so routine
  // Enter/Ctrl+F/toolbar reuse later in the task is not a loop.
  assert.ok((await click.execute({ label: 9 }, exec)).content.length >= 1)
  assert.ok((await click.execute({ label: 3 }, exec)).content.length >= 1)
  assert.equal(commands.filter(command => command.op === 'click').length, 5)
})

test('reasoning policy classifies the raw turn prompt instead of its wrappers', async t => {
  const { server, url, logEvents } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const rawPrompt = 'click the Bold button'
  for (const client of server.clients) {
    client.send(JSON.stringify({ v: 1, type: 'turn.context', turnId: 'turn-raw-prompt', prompt: rawPrompt }))
  }
  await new Promise(resolve => setTimeout(resolve, 25))
  const wrapped = `<current_view>\ntab 7 "Fixture" https://example.test\n</current_view>\n\n<marathon_mode>\n${'metadata '.repeat(60)}\n</marathon_mode>\n\n${rawPrompt}`
  const agent = { session: { id: 'raw-prompt-session', surface: { nodes: [] } } }
  fake.listeners.get('agent/inbox/claimed')({ agent, message: { id: 'wrapped', content: [{ type: 'text', text: wrapped }] }, turn: 1 })
  fake.listeners.get('session/event')(agent.session, { type: 'user/message', data: { content: [{ type: 'text', text: wrapped }] } })

  const result = await fake.listeners.get('agent/request')({ agent, turn: 1 }, async () => ({ reasoningEffort: 'medium' }))
  assert.equal(result.reasoningEffort, 'minimal', 'act prompts start at minimal under auto')
  await waitFor(() => logEvents.some(event => event.type === 'reasoning.policy'))
  const policy = logEvents.find(event => event.type === 'reasoning.policy')
  assert.equal(policy.data.classification, 'act')
  assert.equal(policy.data.effort, 'minimal')
  assert.equal(policy.data.promptChars, rawPrompt.length)
})

test('Auto selects inspection and synthesis effort before request preparation', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000, reasoningPolicy: 'auto' })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const inspectPrompt = 'what is on this page?'
  for (const client of server.clients) {
    client.send(JSON.stringify({ v: 1, type: 'turn.context', turnId: 'turn-early-inspect', prompt: inspectPrompt }))
  }
  await new Promise(resolve => setTimeout(resolve, 25))
  const selections = []
  const inspectAgent = {
    session: { id: 'early-inspect-session', surface: { nodes: [] } },
    model: {
      current: () => ({ provider: 'openrouter', model: 'model-x', reasoningEffort: 'minimal' }),
      select: selection => selections.push(selection),
    },
  }
  fake.listeners.get('agent/inbox/claimed')({ agent: inspectAgent, message: { id: 'inspect', content: [{ type: 'text', text: inspectPrompt }] }, turn: 1 })
  assert.deepEqual(selections, [{ provider: 'openrouter', model: 'model-x', reasoningEffort: 'low' }])
  const inspectConfig = await fake.listeners.get('agent/request')({ agent: inspectAgent, turn: 1 }, async () => ({ reasoningEffort: 'low' }))
  assert.equal(inspectConfig.reasoningEffort, 'low')

  const synthPrompt = 'summarize this page'
  for (const client of server.clients) {
    client.send(JSON.stringify({ v: 1, type: 'turn.context', turnId: 'turn-early-synth', prompt: synthPrompt }))
  }
  await new Promise(resolve => setTimeout(resolve, 25))
  const synthSelections = []
  const synthAgent = {
    session: { id: 'early-synth-session', surface: { nodes: [] } },
    model: {
      current: () => ({ provider: 'openrouter', model: 'model-x', reasoningEffort: 'low' }),
      select: selection => synthSelections.push(selection),
    },
  }
  fake.listeners.get('agent/inbox/claimed')({ agent: synthAgent, message: { id: 'synth', content: [{ type: 'text', text: synthPrompt }] }, turn: 1 })
  assert.deepEqual(synthSelections, [{ provider: 'openrouter', model: 'model-x', reasoningEffort: 'medium' }])
  const synthConfig = await fake.listeners.get('agent/request')({ agent: synthAgent, turn: 1 }, async () => ({ reasoningEffort: 'medium' }))
  assert.equal(synthConfig.reasoningEffort, 'medium')
})

test('Auto reasoning holds the turn effort through consecutive no-progress tool results', async t => {
  const { server, url, logEvents } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())

  await waitFor(() => server.clients.size > 0)
  const selections = []
  const agent = {
    session: { id: 'session-hold-effort' },
    model: {
      current: () => ({ provider: 'openrouter', model: 'model-x', reasoningEffort: 'minimal' }),
      select: selection => selections.push(selection),
    },
  }
  const claimed = fake.listeners.get('agent/inbox/claimed')
  claimed({ agent, message: { content: [{ type: 'text', text: 'click the Bold button' }] }, turn: 1 })
  const request = fake.listeners.get('agent/request')
  // Mirrors DSH preStep + prepareRequest invariant: selection is snapshotted before
  // agent/request and throws if agent/request proposes a different reasoningEffort.
  const prepareStepRequest = async () => {
    const selection = agent.model.current()
    const proposed = await request({ agent, turn: 1 }, async () => ({ ...selection }))
    assert.equal(proposed.reasoningEffort, selection.reasoningEffort, 'prepareRequest rejects effort mismatch')
    return proposed
  }
  assert.equal((await prepareStepRequest()).reasoningEffort, 'minimal')
  const selectionsAtStart = selections.length

  const session = { id: 'session-hold-effort', surface: { nodes: [] } }
  const result = data => fake.listeners.get('session/event')(session, { type: 'tool/result', data })
  // A long no-progress streak never switches the turn to `low`: on the default
  // model both draw the same reasoning budget, so there is nothing to escalate
  // into (S2 decision, docs/SPEED-AND-EFFORT-PLAN.md).
  for (const text of [
    'Error: no such label',
    'result: NO VISIBLE CHANGE — the pixels did not change.',
    'Error: still stuck',
    'Error: fourth failure',
    'Error: fifth failure',
  ]) {
    result({ turn: 1, message: { content: [{ type: 'text', text }], isError: true } })
  }
  assert.equal((await prepareStepRequest()).reasoningEffort, 'minimal')
  assert.equal(agent.model.current().reasoningEffort, 'minimal')
  assert.equal(selections.length, selectionsAtStart, 'tool results never call model.select()')
  await waitFor(() => logEvents.some(event => event.type === 'reasoning.policy'))
  assert.ok(!logEvents.some(event => event.type === 'reasoning.escalated'))
})

test('agent/request never mutates reasoningEffort when agent.model.current is present', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000, reasoningPolicy: 'auto' })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  let activeModel = { provider: 'openrouter', model: 'model-x', reasoningEffort: 'medium' }
  const agent = {
    session: { id: 'session-no-mutate' },
    model: {
      current: () => ({ ...activeModel }),
      select: selection => { activeModel = { ...selection } },
    },
  }
  const claimed = fake.listeners.get('agent/inbox/claimed')
  claimed({ agent, message: { content: [{ type: 'text', text: 'click the Bold button' }] }, turn: 1 })
  // Simulate preStep snapping a stale 'medium' selection before agent/request runs.
  activeModel = { provider: 'openrouter', model: 'model-x', reasoningEffort: 'medium' }
  const request = fake.listeners.get('agent/request')
  const selection = agent.model.current()
  const proposed = await request({ agent, turn: 1 }, async () => ({ ...selection }))
  assert.equal(proposed.reasoningEffort, 'medium', 'agent/request leaves fixed selection untouched on this step')
  assert.equal(agent.model.current().reasoningEffort, 'minimal', 'next step selection is updated via model.select')
})

test('tool results never change a manual reasoning policy', async t => {
  for (const manualPolicy of ['off', 'minimal']) {
    const { server, url, logEvents } = await startFakeBridge()
    t.after(() => {
      for (const client of server.clients) client.terminate()
      server.close()
    })
    const fake = makeContext()
    apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000, reasoningPolicy: manualPolicy })
    t.after(() => fake.dispose())

    await waitFor(() => server.clients.size > 0)
    fake.listeners.get('agent/inbox/claimed')({ message: { content: [{ type: 'text', text: 'click the Bold button' }] }, turn: 1 })
    const request = fake.listeners.get('agent/request')
    const next = async () => ({ reasoningEffort: 'medium' })
    const payload = { agent: { session: { id: `session-manual-${manualPolicy}` } }, turn: 1 }
    const session = { id: `session-manual-${manualPolicy}`, surface: { nodes: [] } }
    const result = data => fake.listeners.get('session/event')(session, { type: 'tool/result', data })

    assert.equal((await request(payload, next)).reasoningEffort, manualPolicy)
    for (const text of ['Error: one', 'Error: two', 'Error: three', 'Error: four', 'Error: five']) {
      result({ turn: 1, message: { content: [{ type: 'text', text }], isError: true } })
    }
    assert.equal((await request(payload, next)).reasoningEffort, manualPolicy)
    await waitFor(() => logEvents.some(event => event.type === 'reasoning.policy'))
    const policies = logEvents.filter(event => event.type === 'reasoning.policy')
    assert.ok(policies.length > 0)
    assert.ok(policies.every(event => event.data.effort === manualPolicy && event.data.classification !== 'escalated'))
    assert.ok(!logEvents.some(event => event.type === 'reasoning.escalated'))
  }
})

test('max-token responses steer a continuation in the same turn without reviving aborted turns', async t => {
  const { server, url, logEvents } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const session = { id: 'token-limit-session', surface: { nodes: [] } }
  const steered = []
  const agent = { session, steer: message => steered.push(message), followup: () => assert.fail('a max-token continuation must stay in the same turn') }
  const sessionEvent = fake.listeners.get('session/event')
  const turnStopping = fake.listeners.get('agent/turn-stopping')
  const assistant = (turn, step, reason) => sessionEvent(session, {
    type: 'assistant/message',
    data: {
      turn,
      step,
      usage: { outputTokens: 8_192 },
      stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: reason } } }],
    },
  })

  assistant(1, 5, 'max-tokens')
  await turnStopping({ agent, turn: 1, signal: new AbortController().signal })
  assert.equal(steered.length, 1)
  assert.match(steered[0].content[0].text, /Continue the same task in this new step/)
  // A 'runtime-context' kind would be replaced by the loop's context snapshot
  // and never reach the model; the continuation kind is appended verbatim.
  assert.equal(steered[0].source.kind, 'token-limit-continuation')

  assistant(2, 1, 'max-tokens')
  await turnStopping({ agent, turn: 2, signal: new AbortController().signal })
  assert.equal(steered.length, 2, 'every token-limited turn gets one continuation')
  assert.notEqual(steered[0].id, steered[1].id)

  assistant(3, 1, 'completed')
  await turnStopping({ agent, turn: 3, signal: new AbortController().signal })
  assert.equal(steered.length, 2, 'ordinary completion does not continue')

  assistant(4, 1, 'max-tokens')
  const aborted = new AbortController()
  aborted.abort({ kind: 'user' })
  await turnStopping({ agent, turn: 4, signal: aborted.signal })
  assert.equal(steered.length, 2, 'manual cancellation wins over continuation')
  sessionEvent(session, { type: 'turn/end', data: { turn: 4, reason: { kind: 'aborted' } } })
  await turnStopping({ agent, turn: 4, signal: new AbortController().signal })
  assert.equal(steered.length, 2, 'turn cleanup prevents a stale continuation')

  await waitFor(() => logEvents.filter(event => event.type === 'model.max_tokens.continued').length === 2)
  assert.deepEqual(logEvents.filter(event => event.type === 'model.max_tokens.continued').map(event => event.data.step), [5, 1])
})

test('a tool call leaked as DSML text is retried at most twice in a row', async t => {
  const { server, url, logEvents } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const session = { id: 'leaked-call-session', surface: { nodes: [] } }
  const followups = []
  const agent = { session, steer: message => followups.push(message), followup: () => assert.fail('a retry must stay in the same turn') }
  const sessionEvent = fake.listeners.get('session/event')
  const turnStopping = fake.listeners.get('agent/turn-stopping')
  const leakedText = '<｜DSML｜ calls>\n<｜DSML｜ invoke name="browser_batch">\n</｜DSML｜ invoke>'
  const assistant = (turn, content) => sessionEvent(session, {
    type: 'assistant/message',
    data: { turn, step: 1, message: { role: 'assistant', content } },
  })
  const live = () => new AbortController().signal

  assistant(1, [{ type: 'reasoning', text: 'plan' }, { type: 'text', text: leakedText }])
  await turnStopping({ agent, turn: 1, signal: live() })
  assert.equal(followups.length, 1)
  // 'runtime-context' notices are swallowed by the DSH loop's snapshot
  // admission; the retry notice must use a kind the loop appends verbatim.
  assert.equal(followups[0].source.kind, 'agent-notice')
  assert.match(followups[0].content[0].text, /nothing was executed/)

  assistant(2, [{ type: 'text', text: leakedText }])
  await turnStopping({ agent, turn: 2, signal: live() })
  assert.equal(followups.length, 2)
  assistant(3, [{ type: 'text', text: leakedText }])
  await turnStopping({ agent, turn: 3, signal: live() })
  assert.equal(followups.length, 2, 'a third consecutive leak is not retried')

  assistant(4, [{ type: 'text', text: '@@browser_batch {}\n<result>{}\n</｜DSML｜ parameter>\n</｜DSML｜ invoke>' }])
  await turnStopping({ agent, turn: 4, signal: live() })
  assert.equal(followups.length, 2, 'closing tags alone are recognised (and the budget is spent)')

  assistant(4, [{ type: 'text', text: 'DONE: finished' }])
  await turnStopping({ agent, turn: 4, signal: live() })
  assert.equal(followups.length, 2, 'ordinary text does not retry')
  assistant(5, [{ type: 'text', text: 'The page shows <｜DSML｜ invoke' }, { type: 'tool-call', name: 'browser_click' }])
  await turnStopping({ agent, turn: 5, signal: live() })
  assert.equal(followups.length, 2, 'a step with a real tool call does not retry')

  assistant(6, [{ type: 'text', text: leakedText }])
  const aborted = new AbortController()
  aborted.abort({ kind: 'user' })
  await turnStopping({ agent, turn: 6, signal: aborted.signal })
  assert.equal(followups.length, 2, 'a stopped turn is not retried')
  sessionEvent(session, { type: 'turn/end', data: { turn: 6 } })
  await turnStopping({ agent, turn: 6, signal: live() })
  assert.equal(followups.length, 2)

  assistant(7, [{ type: 'text', text: leakedText }])
  await turnStopping({ agent, turn: 7, signal: live() })
  assert.equal(followups.length, 3, 'the clean steps reset the retry budget')

  assistant(8, [{ type: 'reasoning', text: 'thinking only' }, { type: 'text', text: '  ' }])
  await turnStopping({ agent, turn: 8, signal: live() })
  assert.equal(followups.length, 4, 'an empty step is retried too')
  assert.match(followups[3].content[0].text, /previous step was empty/)

  assistant(9, [{ type: 'text', text: 'ok' }])
  sessionEvent(session, { type: 'tool/call', data: { turn: 10, name: 'agent_request_confirmation' } })
  assistant(10, [{ type: 'reasoning', text: 'asked; stopping' }])
  await turnStopping({ agent, turn: 10, signal: live() })
  assert.equal(followups.length, 4, 'an empty reply after a tool call is a deliberate stop')
  sessionEvent(session, { type: 'user/message', data: { content: [{ type: 'text', text: 'next request' }] } })
  assistant(11, [])
  await turnStopping({ agent, turn: 11, signal: live() })
  assert.equal(followups.length, 5, 'a new user request re-arms the empty-step retry')
  await waitFor(() => logEvents.filter(event => event.type === 'model.leaked_tool_call').length === 7)
})

// DSH 0.2.2-rc.1 ReactLoopAgent.step admission rule (node_modules/@deepseek-ai/
// dsh-agent-loop/lib/index.js): a claimed message whose source.kind is
// 'runtime-context' is NOT appended to the surface — the loop appends its
// dynamic context snapshot instead, and nothing at all when the snapshot is
// unchanged. Every other kind is appended verbatim and reaches the model's
// request. Measured 2026-11-16: retry notices sent as 'runtime-context'
// appeared only in agent/inbox/spliced events, never in a request, so the
// model never read them. Replay that rule over the real notice objects the
// provider steers: an inbox-only notice must fail this test.
function admittedSurfaceTexts(claimedMessages) {
  const texts = []
  for (const message of claimedMessages) {
    if (message.source?.kind === 'runtime-context') continue
    for (const block of message.content ?? []) {
      if (block.type === 'text') texts.push(block.text)
    }
  }
  return texts
}

test('every internal steer notice is admitted to the model surface, not just the inbox', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const session = { id: 'notice-admission-session', surface: { nodes: [] } }
  const steered = []
  const agent = { session, steer: message => steered.push(message), followup: () => assert.fail('internal notices must steer, never followup') }
  const sessionEvent = fake.listeners.get('session/event')
  const turnStopping = fake.listeners.get('agent/turn-stopping')
  const live = () => new AbortController().signal

  // Markup leak, empty step, and max-token continuation each steer a notice.
  sessionEvent(session, { type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '<｜DSML｜ invoke name="browser_click">' }] } } })
  await turnStopping({ agent, turn: 1, signal: live() })
  sessionEvent(session, { type: 'assistant/message', data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'only thinking' }] } } })
  await turnStopping({ agent, turn: 2, signal: live() })
  sessionEvent(session, { type: 'assistant/message', data: { turn: 3, step: 1, usage: { outputTokens: 8_192 }, stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'max-tokens' } } }] } })
  await turnStopping({ agent, turn: 3, signal: live() })

  assert.equal(steered.length, 3)
  const admitted = admittedSurfaceTexts(steered)
  assert.equal(admitted.length, 3, 'a runtime-context notice would be replaced by the context snapshot and never reach the request')
  assert.ok(admitted.some(text => /nothing was executed/u.test(text)))
  assert.ok(admitted.some(text => /previous step was empty/u.test(text)))
  assert.ok(admitted.some(text => /Continue the same task in this new step/u.test(text)))
  for (const message of steered) {
    assert.notEqual(message.source.kind, 'runtime-context')
    assert.equal(message.source.form, 'notice')
    assert.ok(typeof message.source.summary === 'string' && message.source.summary.length > 0)
  }
})

test('a max-token continuation keeps the turn repeat guard instead of refreshing it', async t => {
  const { server, url, commands } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const session = { id: 'guard-cont-session', surface: { nodes: [] } }
  const steered = []
  const agent = { session, steer: message => steered.push(message), followup: () => assert.fail('a continuation must stay in the same turn') }
  const claimed = fake.listeners.get('agent/inbox/claimed')
  const request = fake.listeners.get('agent/request')
  const click = fake.tools.get('browser_click')
  const exec = { callId: 'c-guard-cont', signal: new AbortController().signal }

  claimed({ agent, message: { id: 'u1', content: [{ type: 'text', text: 'click it' }] }, turn: 1 })
  await request({ agent, turn: 1 }, async () => ({}))
  await click.execute({ label: 3 }, exec)
  await click.execute({ label: 3 }, exec)
  await click.execute({ label: 3 }, exec)
  await assert.rejects(() => click.execute({ label: 3 }, exec), /LOOP_DETECTED/)

  // The step hits the output limit; the continuation is claimed in the same
  // turn and must not give the loop a fresh repeat budget.
  fake.listeners.get('session/event')(session, { type: 'assistant/message', data: { turn: 1, step: 5, usage: { outputTokens: 8_192 }, stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'max-tokens' } } }] } })
  await fake.listeners.get('agent/turn-stopping')({ agent, turn: 1, signal: new AbortController().signal })
  assert.equal(steered.length, 1)
  claimed({ agent, message: steered[0], turn: 1 })
  await request({ agent, turn: 1 }, async () => ({}))
  await assert.rejects(() => click.execute({ label: 3 }, exec), /LOOP_DETECTED/)
  assert.equal(commands.filter(command => command.op === 'click').length, 3, 'the continuation did not reset the fingerprint count')

  // A real new user request still resets the guard.
  claimed({ agent, message: { id: 'u2', content: [{ type: 'text', text: 'click it again' }] }, turn: 2 })
  await request({ agent, turn: 2 }, async () => ({}))
  assert.ok((await click.execute({ label: 3 }, exec)).content.length >= 1)
  assert.equal(commands.filter(command => command.op === 'click').length, 4)
})

test('a continuation claim leaves the closed-panel circuit open until a new turn', async t => {
  const closed = { code: 'SIDE_PANEL_CLOSED', message: 'the crazyAgent side panel is disconnected or reloading. Retry this call once; if it fails again, stop and report BLOCKED so the user can reopen the side panel' }
  const { server, url, commands } = await startFakeBridge({ failures: { click: closed } })
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const session = { id: 'circuit-cont-session', surface: { nodes: [] } }
  const steered = []
  const agent = { session, steer: message => steered.push(message), followup: () => assert.fail('a continuation must stay in the same turn') }
  const claimed = fake.listeners.get('agent/inbox/claimed')
  const click = label => fake.tools.get('browser_click').execute({ label }, { callId: `circuit-cont-${label}`, signal: new AbortController().signal })

  claimed({ agent, message: { id: 'u1', content: [{ type: 'text', text: 'go' }] }, turn: 1 })
  await assert.rejects(() => click(1), /Retry this call once/u)
  await assert.rejects(() => click(2), /browser executor unavailable/u)
  assert.equal(commands.length, 2)

  // A max-token continuation inside the same turn must not reopen the circuit.
  fake.listeners.get('session/event')(session, { type: 'assistant/message', data: { turn: 1, step: 3, usage: { outputTokens: 8_192 }, stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'max-tokens' } } }] } })
  await fake.listeners.get('agent/turn-stopping')({ agent, turn: 1, signal: new AbortController().signal })
  assert.equal(steered.length, 1)
  claimed({ agent, message: steered[0], turn: 1 })
  await assert.rejects(() => click(3), error => error.circuitOpen === true)
  assert.equal(commands.length, 2, 'the continuation claim sent nothing new to the bridge')

  // A real new turn still starts clean.
  claimed({ agent, message: { id: 'u2', content: [{ type: 'text', text: 'go again' }] }, turn: 2 })
  await assert.rejects(() => click(4), /Retry this call once/u)
  assert.equal(commands.length, 3)
})

test('a continuation notice does not re-arm the empty-step retry or rewrite the session prompt', async t => {
  const { server, url, logEvents } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const session = { id: 'tracking-cont-session', surface: { nodes: [] } }
  const steered = []
  const agent = { session, steer: message => steered.push(message), followup: () => assert.fail('a continuation must stay in the same turn') }
  const claimed = fake.listeners.get('agent/inbox/claimed')
  const sessionEvent = fake.listeners.get('session/event')
  const request = fake.listeners.get('agent/request')
  const turnStopping = fake.listeners.get('agent/turn-stopping')

  const userPrompt = 'click the button'
  claimed({ agent, message: { id: 'u1', content: [{ type: 'text', text: userPrompt }] }, turn: 1 })
  sessionEvent(session, { type: 'user/message', data: { content: [{ type: 'text', text: userPrompt }] } })
  await request({ agent, turn: 1 }, async () => ({ reasoningEffort: 'low' }))
  sessionEvent(session, { type: 'tool/call', data: { turn: 1, name: 'browser_click', callId: 'tc-1' } })

  // Max-token continuation: the notice claim and its surface user/message must
  // not re-arm the empty-step retry (the turn already made a tool call) and
  // must not become the session prompt.
  sessionEvent(session, { type: 'assistant/message', data: { turn: 1, step: 4, usage: { outputTokens: 8_192 }, stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'max-tokens' } } }] } })
  await turnStopping({ agent, turn: 1, signal: new AbortController().signal })
  assert.equal(steered.length, 1)
  claimed({ agent, message: steered[0], turn: 1 })
  sessionEvent(session, { type: 'user/message', data: steered[0] })

  // An empty step after the continuation is a deliberate stop, not a retry.
  sessionEvent(session, { type: 'assistant/message', data: { turn: 1, step: 5, message: { role: 'assistant', content: [{ type: 'text', text: '   ' }] } } })
  await turnStopping({ agent, turn: 1, signal: new AbortController().signal })
  assert.equal(steered.length, 1, 'the continuation notice did not re-arm the empty-step retry')

  // The next turn's reasoning classification still uses the real user prompt.
  claimed({ agent, message: { id: 'u2', content: [{ type: 'text', text: userPrompt }] }, turn: 2 })
  await request({ agent, turn: 2 }, async () => ({ reasoningEffort: 'low' }))
  await waitFor(() => logEvents.filter(event => event.type === 'reasoning.policy').length === 2)
  const policies = logEvents.filter(event => event.type === 'reasoning.policy')
  assert.equal(policies[1].data.promptChars, userPrompt.length, 'the notice text never became the session prompt')
})

test('Auto reasoning preserves effort across user-aborted turns and resets once a turn completes', async t => {
  const { server, url, logEvents } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000, reasoningPolicy: 'auto' })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  let activeModel = { provider: 'openrouter', model: 'model-x', reasoningEffort: 'minimal' }
  const session = { id: 'session-abort-floor', surface: { nodes: [] } }
  const agent = {
    session,
    model: {
      current: () => ({ ...activeModel }),
      select: selection => { activeModel = { ...selection } },
    },
  }
  const claimed = fake.listeners.get('agent/inbox/claimed')
  const onEvent = fake.listeners.get('session/event')

  // Turn 1: synthesis prompt runs at medium, then is aborted by the user.
  claimed({ agent, message: { content: [{ type: 'text', text: 'Plan and write a detailed multi-section report about harbor tides' }] }, turn: 1 })
  assert.equal(activeModel.reasoningEffort, 'medium')
  onEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'aborted' } } })

  // Turn 2: user pushback stays at medium, then is also aborted.
  claimed({ agent, message: { content: [{ type: 'text', text: 'what are you doing, use the tool' }] }, turn: 2 })
  assert.equal(activeModel.reasoningEffort, 'medium')
  onEvent(session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted' } } })

  // Turn 3: short tool redirect ("use docs write tool now") inherits medium from the interrupted chain instead of dropping to minimal/low.
  claimed({ agent, message: { content: [{ type: 'text', text: 'use docs write tool now' }] }, turn: 3 })
  assert.equal(activeModel.reasoningEffort, 'medium')
  onEvent(session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })

  // Turn 4: after a completed turn, normal short imperative work returns to minimal.
  claimed({ agent, message: { content: [{ type: 'text', text: 'scroll down' }] }, turn: 4 })
  assert.equal(activeModel.reasoningEffort, 'minimal')

  await waitFor(() => logEvents.filter(event => event.type === 'reasoning.policy').length === 4)
})

test('Auto reasoning keeps effort floor after PARTIAL or BLOCKED final replies and resets after DONE', async t => {
  const { server, url, logEvents } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000, reasoningPolicy: 'auto' })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  let activeModel = { provider: 'openrouter', model: 'model-x', reasoningEffort: 'minimal' }
  const session = { id: 'session-partial-floor', surface: { nodes: [] } }
  const agent = {
    session,
    model: {
      current: () => ({ ...activeModel }),
      select: selection => { activeModel = { ...selection } },
    },
  }
  const claimed = fake.listeners.get('agent/inbox/claimed')
  const onEvent = fake.listeners.get('session/event')

  // Turn 1: medium synthesis turn ends with a PARTIAL reply.
  claimed({ agent, message: { content: [{ type: 'text', text: 'Plan and write a detailed report with every section and equation' }] }, turn: 1 })
  assert.equal(activeModel.reasoningEffort, 'medium')
  onEvent(session, { type: 'assistant/message', data: { turn: 1, step: 3, message: { content: [{ type: 'text', text: 'PARTIAL\n- Done: headings\n- Left: equation' }] } } })
  onEvent(session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })

  // Turn 2: repair act prompt ("fix all the issues...") must NOT drop to minimal; ends BLOCKED.
  claimed({ agent, message: { content: [{ type: 'text', text: 'fix all the issues. dont return once theyr all fixed. redo things that you dont wanna fix' }] }, turn: 2 })
  assert.equal(activeModel.reasoningEffort, 'low')
  onEvent(session, { type: 'assistant/message', data: { turn: 2, step: 1, message: { content: [{ type: 'text', text: 'BLOCKED: waiting on sign-in' }] } } })
  onEvent(session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } })

  // Turn 3: follow-up after BLOCKED stays at low, and finishes DONE (overwriting an earlier PARTIAL mid-turn message).
  claimed({ agent, message: { content: [{ type: 'text', text: 'continue now' }] }, turn: 3 })
  assert.equal(activeModel.reasoningEffort, 'low')
  onEvent(session, { type: 'assistant/message', data: { turn: 3, step: 1, message: { content: [{ type: 'text', text: 'PARTIAL: checking' }, { type: 'tool-call', name: 'browser_screenshot' }] } } })
  onEvent(session, { type: 'assistant/message', data: { turn: 3, step: 2, message: { content: [{ type: 'text', text: 'DONE\n- All issues fixed and verified.' }] } } })
  onEvent(session, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } })

  // Turn 4: after DONE, normal short act returns to minimal with zero overhead.
  claimed({ agent, message: { content: [{ type: 'text', text: 'scroll down' }] }, turn: 4 })
  assert.equal(activeModel.reasoningEffort, 'minimal')

  await waitFor(() => logEvents.filter(event => event.type === 'reasoning.policy').length === 4)
  const policies = logEvents.filter(event => event.type === 'reasoning.policy')
  assert.equal(policies[1].data.carryReason, 'partial')
  assert.equal(policies[2].data.carryReason, 'blocked')
  assert.equal(policies[3].data.carryReason, undefined)
})

test('S2 Auto effort ignores no-progress streaks across intervening observations and keeps 3 tiers', async t => {
  const { server, url, logEvents } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, {
    bridgeUrl: url,
    bridgeToken: 'test',
    requestTimeoutMs: 2_000,
    reasoningPolicy: 'auto',
  })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  let activeModel = { provider: 'openrouter', model: 'model-x', reasoningEffort: 'low' }
  const selections = []
  const session = { id: 'session-obs-immune', surface: { nodes: [] } }
  const agent = {
    session,
    model: {
      current: () => ({ ...activeModel }),
      select: selection => {
        activeModel = { ...selection }
        selections.push(selection)
      },
    },
  }
  const claimed = fake.listeners.get('agent/inbox/claimed')
  const onEvent = fake.listeners.get('session/event')

  claimed({ agent, message: { content: [{ type: 'text', text: 'click the Bold button' }] }, turn: 1 })
  assert.equal(activeModel.reasoningEffort, 'minimal')
  const selectionsAtStart = selections.length

  // Failed clicks separated by ok observations (screenshot, wait_for) no longer
  // feed an escalation counter: the turn keeps the effort it started with.
  onEvent(session, { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'browser_click' } })
  onEvent(session, { type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'Error: obscured' }] } } })
  onEvent(session, { type: 'tool/call', data: { turn: 1, step: 2, callId: 'c2', name: 'browser_screenshot' } })
  onEvent(session, { type: 'tool/result', data: { turn: 1, step: 2, message: { toolCallId: 'c2', isError: false, content: [{ type: 'text', text: 'tab 1' }] } } })
  onEvent(session, { type: 'tool/call', data: { turn: 1, step: 3, callId: 'c3', name: 'browser_click' } })
  onEvent(session, { type: 'tool/result', data: { turn: 1, step: 3, message: { toolCallId: 'c3', isError: false, content: [{ type: 'text', text: 'result: NO VISIBLE CHANGE' }] } } })
  onEvent(session, { type: 'tool/call', data: { turn: 1, step: 4, callId: 'c4', name: 'browser_wait_for' } })
  onEvent(session, { type: 'tool/result', data: { turn: 1, step: 4, message: { toolCallId: 'c4', isError: false, content: [{ type: 'text', text: 'waited 1000ms' }] } } })
  onEvent(session, { type: 'tool/call', data: { turn: 1, step: 5, callId: 'c5', name: 'browser_click' } })
  onEvent(session, { type: 'tool/result', data: { turn: 1, step: 5, message: { toolCallId: 'c5', isError: true, content: [{ type: 'text', text: 'Error: still obscured' }] } } })
  onEvent(session, { type: 'tool/call', data: { turn: 1, step: 6, callId: 'c6', name: 'browser_click' } })
  onEvent(session, { type: 'tool/result', data: { turn: 1, step: 6, message: { toolCallId: 'c6', isError: true, content: [{ type: 'text', text: 'Error: fourth failure' }] } } })
  assert.equal(activeModel.reasoningEffort, 'minimal')
  assert.equal(selections.length, selectionsAtStart)
  const next = await fake.listeners.get('agent/request')({ agent, turn: 1 }, async () => ({ ...activeModel }))
  assert.equal(next.reasoningEffort, 'minimal')
  await waitFor(() => logEvents.some(event => event.type === 'reasoning.policy'))
  assert.ok(!logEvents.some(event => event.type === 'reasoning.escalated'))

  // Synthesize turns keep medium.
  claimed({ agent, message: { content: [{ type: 'text', text: 'summarize and compare all sections' }] }, turn: 2 })
  assert.equal(activeModel.reasoningEffort, 'medium')
})

test('Auto reasoning honors companion turn.context effortCarry after a fresh provider restart', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000, reasoningEffort: 'auto' })
  t.after(() => fake.dispose())

  const deadline = Date.now() + 2_000
  while (server.clients.size === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.ok(server.clients.size > 0, 'provider connected to fake bridge')
  for (const client of server.clients) {
    client.send(JSON.stringify({
      v: 1,
      type: 'turn.context',
      turnId: 'turn-after-restart',
      prompt: 'rewrite each doc it will be faster',
      effortCarry: { effort: 'low', reason: 'aborted' },
    }))
  }
  await new Promise(resolve => setTimeout(resolve, 40))

  const session = { id: 'session-restarted' }
  const agent = { session }
  const resolved = await fake.listeners.get('agent/request')(
    { agent, turn: 1, step: 1 },
    async () => ({ reasoningEffort: 'medium' }),
  )
  assert.equal(resolved.reasoningEffort, 'low', 'companion effortCarry must lift act/minimal to low even after a DSH process restart')
})
