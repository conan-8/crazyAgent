import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BUSY_MESSAGE, NOT_READY_MESSAGE, STOPPING_MESSAGE, SessionController, confirmationPromptBlock, isLeakedToolCallText, normalizeConfirmRequest, parseReportedLabel, uiRejectionFrame } from '../../session-controller.mjs'
import { FakeRunner, fakeBridge, fakeLogStore } from '../remote-fixtures.mjs'
import { assess, resultCode } from '../../watch-ledger.mjs'
import { pushTypeForTurn } from '../../remote-push.mjs'
import { DiaryStore } from '../../diary.mjs'
import { createDiarySuggester } from '../../diary-suggester.mjs'
import { browserResultEvidence } from '../../../packages/dsh-browser-extension/lib/repeat-guards.js'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'

function setup(options = {}) {
  const runner = options.runner === null ? undefined : (options.runner ?? new FakeRunner())
  const bridge = fakeBridge()
  const frames = []
  const observed = []
  const logStore = fakeLogStore()
  const controller = new SessionController({
    bridge,
    getRunner: () => runner,
    isDisabled: () => options.disabled === true,
    logStore,
    autoCapture: options.autoCapture ?? false,
    provider: 'openrouter',
    getModelId: () => 'model-x',
    getConfirmIrreversible: () => options.confirmIrreversible === true,
    publish: frame => frames.push(frame),
    observers: [{ turnStarted: info => observed.push(['start', info]), turnEnded: info => observed.push(['end', info]) }],
    clock: options.clock,
    watch: options.watch,
  })
  return { controller, runner, bridge, frames, observed, logStore }
}

function suspendClock() {
  let mono = 0
  let wall = 1_700_000_000_000
  const timers = new Set()
  const created = []
  return {
    timers,
    created,
    tick(ms, wallMs = ms) {
      mono += ms
      wall += wallMs
      for (const timer of [...timers]) {
        if (timer.at > mono) continue
        timers.delete(timer)
        timer.fn()
      }
    },
    options: {
      now: () => mono,
      wallNow: () => wall,
      setTimer(fn, ms) {
        const timer = { fn, ms, at: mono + ms, unrefs: 0, unref() { this.unrefs += 1 } }
        timers.add(timer)
        created.push(timer)
        return timer
      },
      clearTimer: timer => timers.delete(timer),
    },
  }
}

function suspendSetup(options = {}) {
  const clock = suspendClock()
  return { ...setup({ ...options, clock: clock.options, watch: { enabled: false } }), clock }
}

// Actual provider activity shapes: start has turn/step/attemptId, end does not.
// The bridge, not the provider, stamps the companion turnId on both.
function modelStart(controller, turn, step = 1) {
  controller.noteActivity(deepFreeze({ kind: 'model-start', turnId: turn.turnId, turn: 19, step, attemptId: `session-1:${step}` }))
}

function modelEnd(controller, turn) {
  controller.noteActivity(deepFreeze({ kind: 'model-end', turnId: turn.turnId, outcome: { kind: 'committed' } }))
}

test('submit reserves the single turn slot synchronously', async () => {
  const { controller, runner, frames, observed, bridge } = setup()
  const first = controller.submit({ text: ' hi ', origin: 'remote', clientMessageId: 'client-0001' })
  const second = controller.submit({ text: 'again', origin: 'ui' })
  assert.equal(first.ok, true)
  assert.deepEqual(second, { ok: false, code: 'TURN_BUSY', message: BUSY_MESSAGE, retryable: true })
  assert.equal(runner.runs.length, 1)
  assert.equal(observed[0][0], 'start')
  assert.equal(observed[0][1].text, 'hi')
  assert.equal(observed[0][1].origin, 'remote')
  assert.equal(observed[0][1].clientMessageId, 'client-0001')
  assert.deepEqual(bridge.turnPrompts[0], { id: first.turnId, prompt: 'hi' }, 'classification receives the raw prompt, not the wrapped turn text')

  runner.assistant('answer')
  runner.current.resolve('final')
  await first.done
  assert.equal(controller.running, false)
  assert.deepEqual(bridge.turnPrompts.at(-1), { id: undefined, prompt: null }, 'turn context clears with the turn')
  const ended = observed.at(-1)
  assert.equal(ended[0], 'end')
  assert.equal(ended[1].turnId, first.turnId)
  assert.equal(ended[1].outcome, 'done')
  assert.equal(ended[1].sessionId, 'session-1')
  assert.equal(ended[1].label, null)
  assert.equal(ended[1].timings.failedCalls, 0)
  const types = frames.map(frame => frame.type)
  assert.ok(types.includes('chat.assistant'))
  assert.ok(types.includes('chat.done'))
  assert.equal(frames.find(frame => frame.type === 'chat.done').text, 'final')
})

test('the running turn is exposed for a client that connects mid-turn, and cleared at the end', async () => {
  const { controller, runner } = setup()
  assert.equal(controller.runningTurn(), null)
  const turn = controller.submit({ text: ' make the doc ', origin: 'remote' })
  assert.deepEqual(controller.runningTurn(), { running: true, turnId: turn.turnId, origin: 'remote', text: 'make the doc', imageCount: 0, marathon: false })
  runner.current.resolve('DONE')
  await turn.done
  assert.equal(controller.runningTurn(), null)
})

test('empty prompts, bad attachments, and an unready runtime are rejected without a turn', () => {
  assert.equal(setup().controller.submit({ text: '   ' }).code, 'EMPTY_PROMPT')
  const bad = setup().controller.submit({ text: 'x', images: [{ mimeType: 'text/plain', data: 'AAAA' }] })
  assert.equal(bad.code, 'INVALID_ATTACHMENT')
  assert.deepEqual(setup({ runner: null }).controller.submit({ text: 'x' }), { ok: false, code: 'RUNTIME_NOT_READY', message: NOT_READY_MESSAGE, retryable: true })
  assert.equal(setup({ disabled: true }).controller.submit({ text: 'x' }).code, 'RUNTIME_NOT_READY')
})

test('stop interrupts once, preserves the session ID, reports stopping then stopped, and frees the slot', async () => {
  const { controller, runner, frames, observed } = setup()
  const turn = controller.submit({ text: 'work' })
  assert.deepEqual(frames[0], { v: 1, type: 'chat.session', sessionId: 'session-1' })
  const interrupt = runner.interrupt.bind(runner)
  runner.interrupt = async () => {
    const result = await interrupt()
    runner.resumeSessionId = result.sessionId
    runner.sessionId = undefined
    return result
  }
  const stop = controller.stop()
  assert.equal(stop.state, 'stopping')
  assert.equal(controller.submit({ text: 'during stop' }).message, STOPPING_MESSAGE)
  assert.equal(controller.stop().state, 'already-stopping')
  await stop.done
  await turn.done
  assert.equal(runner.interrupts, 1)
  const types = frames.map(frame => frame.type)
  assert.ok(types.indexOf('chat.stopping') < types.indexOf('chat.stopped'))
  const stopped = frames.find(frame => frame.type === 'chat.stopped')
  assert.equal(stopped.reason, 'user')
  assert.equal(stopped.sessionId, 'session-1')
  assert.equal(observed.at(-1)[1].outcome, 'stopped')
  assert.equal(observed.at(-1)[1].sessionId, 'session-1')
  assert.equal(controller.running, false)
  assert.equal(controller.stop().state, 'idle')
})

test('a run error publishes chat.error and ends the turn as error', async () => {
  const { controller, runner, frames, observed } = setup()
  const turn = controller.submit({ text: 'work' })
  runner.current.reject(new Error('model failed'))
  await turn.done
  assert.equal(frames.find(frame => frame.type === 'chat.error').message, 'model failed')
  const ended = observed.at(-1)[1]
  assert.equal(ended.turnId, turn.turnId)
  assert.equal(ended.outcome, 'error')
  assert.equal(ended.error, 'model failed')
  assert.equal(ended.label, null)
  assert.equal(ended.timings.failedCalls, 0)
})

test('stop during auto-capture ends the turn without starting the model', async () => {
  const { controller, runner, bridge } = setup({ autoCapture: true })
  let release
  bridge.requestUi = () => new Promise(resolve => { release = resolve })
  const turn = controller.submit({ text: 'work' })
  controller.stop()
  release({})
  await turn.done
  assert.equal(runner.runs.length, 0)
})

test('suspend watchdog interrupts once after a prior mutation, holds the slot, and never rearms guards or reruns', async () => {
  const { controller, runner, bridge, frames, observed, logStore, clock } = suspendSetup({ confirmIrreversible: true })
  const turn = controller.submit({ text: 'edit once', planMode: true })
  modelStart(controller, turn)
  modelEnd(controller, turn)
  runner.toolCall('mutation', 'browser_type', '{"text":"once"}')
  const evidence = browserResultEvidence({ observed: 'changed', ok: true, mutationPossible: true })
  runner.event('tool/result', deepFreeze({
    meta: { browserEvidence: evidence },
    message: { source: { callId: 'mutation' }, content: [{ type: 'text', text: 'typed' }], isError: false },
  }))
  controller.noteActivity({ kind: 'plan', turnId: turn.turnId, revision: 1, items: [{ content: 'Inspect edit', status: 'in_progress' }] })
  modelStart(controller, turn, 2)
  const optionsBefore = structuredClone({ options: bridge.turnOptions, guards: bridge.turnGuards, seeds: bridge.turnSeeds, plan: controller.planTurnSnapshot })
  let releaseInterrupt
  runner.interrupt = () => {
    runner.interrupts += 1
    runner.current.reject(new Error('transport closed'))
    return new Promise(resolve => { releaseInterrupt = () => resolve({ interrupted: true, sessionId: runner.sessionId }) })
  }
  const callback = [...clock.timers][0].fn
  const sleepMs = 23 * 60 * 60 * 1000
  clock.tick(5_000, sleepMs + 5_000)
  assert.equal(runner.interrupts, 1, 'the controller, not the disabled watcher, cancels the request')
  assert.equal(clock.timers.size, 0)
  callback()
  modelStart(controller, turn, 3)
  assert.equal(clock.timers.size, 0, 'the cancellation latch cannot rearm')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(controller.running, true, 'run rejection alone does not release the runner slot')
  assert.equal(controller.submit({ text: 'must wait' }).code, 'TURN_BUSY')
  assert.equal((await controller.newChat()).code, 'TURN_BUSY')
  assert.deepEqual({ options: bridge.turnOptions, guards: bridge.turnGuards, seeds: bridge.turnSeeds, plan: controller.planTurnSnapshot }, optionsBefore)
  releaseInterrupt()
  await turn.done
  assert.equal(runner.interrupts, 1)
  assert.equal(runner.runs.length, 1)
  assert.equal(frames.filter(frame => frame.type === 'chat.tool_call').length, 1)
  assert.deepEqual(frames.find(frame => frame.type === 'chat.tool_result').browserEvidence, evidence)
  assert.equal(bridge.requests.length, 0, 'no browser recovery or re-mutation')
  assert.equal(bridge.turnOptions.filter(entry => entry.id === turn.turnId).length, 1)
  assert.equal(logStore.calls.some(call => call[0] === 'record' && call[2] === 'turn.retry'), false)
  const error = frames.find(frame => frame.type === 'chat.error')
  assert.equal(error.code, 'MODEL_REQUEST_SUSPENDED')
  assert.equal(error.reason, 'system-suspend')
  assert.match(error.message, /not rerun.*Earlier actions may have changed the page/u)
  assert.equal(error.timings.totalMs, 5_000)
  assert.equal(error.timings.wallElapsedMs, sleepMs + 5_000)
  assert.equal(error.timings.toolCalls, 1)
  const logged = logStore.calls.find(call => call[0] === 'turnEnd')[2]
  assert.equal(logged.ok, false)
  assert.equal(logged.reason, 'system-suspend')
  assert.equal(observed.at(-1)[1].outcome, 'error')
  assert.deepEqual(observed.at(-1)[1].timings, logged.timings)
  assert.equal(frames.some(frame => frame.type === 'chat.done' || frame.type === 'chat.stopped'), false)
  assert.equal(controller.runtimeTurn, undefined)
  assert.equal(controller.running, false)
  assert.equal(bridge.currentTurnId, undefined)
  assert.equal(clock.timers.size, 0)
  assert.ok(clock.created.every(timer => timer.ms === 5_000 && timer.unrefs === 1))
  controller.dispose()
})

test('suspend latch defeats a resolving run, including an otherwise retryable frozen runtime ending', async t => {
  for (const code of [null, 'MALFORMED_RESPONSE', 'TRANSPORT']) {
    await t.test(String(code), async () => {
      const { controller, runner, frames, clock } = suspendSetup()
      const turn = controller.submit({ text: 'work' })
      modelStart(controller, turn)
      runner.interrupt = async () => {
        runner.interrupts += 1
        runner.event('turn/end', deepFreeze({ turn: 19, reason: code ? { kind: 'error', error: { code } } : { kind: 'completed' } }))
        runner.current.resolve('DONE: not an accepted outcome')
        return { interrupted: true }
      }
      clock.tick(5_000, 65_000)
      await turn.done
      assert.equal(runner.runs.length, 1)
      assert.equal(runner.interrupts, 1)
      assert.equal(frames.find(frame => frame.type === 'chat.error').code, 'MODEL_REQUEST_SUSPENDED')
      assert.equal(frames.some(frame => frame.type === 'chat.done'), false)
      assert.equal(clock.timers.size, 0)
      controller.dispose()
    })
  }
})

test('suspend watchdog is not a turn or request timeout: equal clock jumps and sub-threshold drift do not trip', async () => {
  const { controller, runner, frames, clock } = suspendSetup()
  const turn = controller.submit({ text: 'work' })
  assert.equal(clock.timers.size, 0, 'no timer until an actual model-start')
  modelStart(controller, turn)
  clock.tick(23 * 60 * 60 * 1000)
  clock.tick(5_000, 64_999)
  clock.tick(5_000)
  assert.equal(runner.interrupts, 0)
  assert.equal(clock.timers.size, 1)
  assert.ok(clock.created.every(timer => timer.unrefs === 1))
  modelEnd(controller, turn)
  assert.equal(clock.timers.size, 0, 'actual model-end needs no attemptId or runtime turn number')
  runner.current.resolve('done')
  await turn.done
  const timings = frames.find(frame => frame.type === 'chat.done').timings
  assert.equal(timings.totalMs, 23 * 60 * 60 * 1000 + 10_000)
  assert.equal(timings.wallElapsedMs, timings.totalMs + 59_999)
  controller.dispose()
})

test('suspend watchdog never interrupts tools, even with a missing model-end or a delayed model-start', async t => {
  for (const sendEnd of [true, false]) {
    await t.test(`model-end received: ${sendEnd}`, async () => {
      const { controller, runner, clock } = suspendSetup()
      const turn = controller.submit({ text: 'work' })
      modelStart(controller, turn)
      const staleTick = [...clock.timers][0].fn
      if (sendEnd) modelEnd(controller, turn)
      runner.toolCall('pending')
      assert.equal(clock.timers.size, 0)
      modelStart(controller, turn, 2)
      clock.tick(5_000, 23 * 60 * 60 * 1000)
      staleTick()
      assert.equal(clock.timers.size, 0)
      assert.equal(runner.interrupts, 0)
      runner.toolResult({ callId: 'pending' })
      modelStart(controller, turn, 3)
      clock.tick(5_000)
      assert.equal(runner.interrupts, 0, 'a new request does not inherit the tool-phase gap')
      modelEnd(controller, turn)
      runner.current.resolve('done')
      await turn.done
      assert.equal(clock.timers.size, 0)
      controller.dispose()
    })
  }
})

test('suspend watchdog ignores malformed, old-turn, completed-run, and switched-session activity and callbacks', async () => {
  const { controller, runner, clock } = suspendSetup()
  const first = controller.submit({ text: 'first' })
  for (const fields of [{}, { turn: 19, step: 1 }, { turn: 19, step: '1', attemptId: 'x' }, { turn: -1, step: 1, attemptId: 'x' }, { turn: 19, step: 1, attemptId: 'x', sessionId: 'old-session' }]) {
    controller.noteActivity({ kind: 'model-start', turnId: first.turnId, ...fields })
  }
  assert.equal(clock.timers.size, 0)
  modelStart(controller, first)
  const staleTick = [...clock.timers][0].fn
  runner.event('turn/end', deepFreeze({ turn: 19, reason: { kind: 'completed' } }))
  modelStart(controller, first, 2)
  assert.equal(clock.timers.size, 0, 'no rearm after turn/end while run still settles')
  runner.current.resolve('done')
  await first.done
  modelStart(controller, first)
  clock.tick(5_000, 100_000)
  staleTick()
  assert.equal(runner.interrupts, 0)
  await controller.resumeChat('saved-session')
  const second = controller.submit({ text: 'second' })
  modelStart(controller, first)
  assert.equal(clock.timers.size, 0)
  modelStart(controller, second)
  modelEnd(controller, first)
  staleTick()
  assert.equal(clock.timers.size, 1, 'an old end cannot disarm the current request')
  clock.tick(5_000)
  assert.equal(runner.interrupts, 0)
  runner.current.resolve('done')
  await second.done
  assert.equal(clock.timers.size, 0, 'settled run clears a missing model-end')
  await controller.newChat()
  modelStart(controller, second)
  staleTick()
  assert.equal(clock.timers.size, 0)
  controller.dispose()
})

test('request timers clear at an ordinary retry boundary and rearm only on its new model-start', async () => {
  const { controller, runner, frames, clock } = suspendSetup()
  const turn = controller.submit({ text: 'work' })
  modelStart(controller, turn)
  const staleTick = [...clock.timers][0].fn
  runner.event('turn/end', deepFreeze({ turn: 19, reason: { kind: 'error', error: { code: 'TRANSPORT' } } }))
  runner.current.resolve('')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(runner.runs.length, 2, 'ordinary pre-action retry is unchanged')
  assert.equal(clock.timers.size, 0)
  clock.tick(5_000, 100_000)
  staleTick()
  assert.equal(runner.interrupts, 0)
  modelStart(controller, turn, 2)
  clock.tick(5_000, 65_000)
  await turn.done
  assert.equal(runner.runs.length, 2, 'suspend never adds another rerun')
  assert.equal(runner.interrupts, 1)
  assert.equal(frames.find(frame => frame.type === 'chat.error').code, 'MODEL_REQUEST_SUSPENDED')
  assert.equal(clock.timers.size, 0)
  controller.dispose()
})

test('a request timer cannot interrupt a runner whose session identity changed', async () => {
  const { controller, runner, clock } = suspendSetup()
  const turn = controller.submit({ text: 'work' })
  modelStart(controller, turn)
  runner.sessionId = 'different-session'
  clock.tick(5_000, 100_000)
  assert.equal(runner.interrupts, 0)
  assert.equal(clock.timers.size, 0)
  runner.current.resolve('done')
  await turn.done
  controller.dispose()
})

test('Stop and shutdown win suspend races without a second interrupt', async t => {
  for (const reason of ['user', 'shutdown']) {
    for (const watchdogFirst of [false, true]) {
      await t.test(`${reason}, watchdog first: ${watchdogFirst}`, async () => {
        const { controller, runner, frames, clock } = suspendSetup()
        const turn = controller.submit({ text: 'work' })
        modelStart(controller, turn)
        const staleTick = [...clock.timers][0].fn
        let release
        runner.interrupt = () => {
          runner.interrupts += 1
          return new Promise(resolve => { release = resolve })
        }
        if (watchdogFirst) clock.tick(5_000, 65_000)
        let stop
        if (reason === 'user') stop = controller.stop()
        else controller.dispose('SIGTERM')
        if (!watchdogFirst) clock.tick(5_000, 65_000)
        staleTick()
        modelStart(controller, turn, 2)
        assert.equal(clock.timers.size, 0)
        assert.equal(runner.interrupts, reason === 'user' || watchdogFirst ? 1 : 0)
        runner.current.reject(new Error('transport closed'))
        release?.({ interrupted: true })
        await stop?.done
        await turn.done
        assert.equal(frames.find(frame => frame.type === 'chat.stopped').reason, reason)
        assert.equal(frames.some(frame => frame.type === 'chat.error'), false)
        assert.equal(runner.runs.length, 1)
        assert.equal(controller.runtimeTurn, undefined)
        assert.equal(controller.running, false)
        assert.equal(clock.timers.size, 0)
        controller.dispose()
      })
    }
  }
})

test('all terminal paths expose wall elapsed separately and clear request timers', async t => {
  for (const outcome of ['done', 'error', 'user', 'shutdown']) {
    await t.test(outcome, async () => {
      const { controller, runner, frames, observed, logStore, clock } = suspendSetup()
      const turn = controller.submit({ text: 'work' })
      modelStart(controller, turn)
      // Move wall time but do not deliver the timer: termination itself wins.
      clock.tick(1, 23 * 60 * 60 * 1000)
      if (outcome === 'done') runner.current.resolve('done')
      else if (outcome === 'user') controller.stop()
      else {
        if (outcome === 'shutdown') controller.dispose('SIGTERM')
        runner.current.reject(new Error('failed'))
      }
      await turn.done
      const terminal = frames.find(frame => ['chat.done', 'chat.error', 'chat.stopped'].includes(frame.type))
      assert.equal(terminal.timings.totalMs, 1)
      assert.equal(terminal.timings.wallElapsedMs, 23 * 60 * 60 * 1000)
      assert.deepEqual(observed.at(-1)[1].timings, terminal.timings)
      assert.deepEqual(logStore.calls.find(call => call[0] === 'turnEnd')[2].timings, terminal.timings)
      assert.equal(clock.timers.size, 0)
      assert.equal(controller.runtimeTurn, undefined)
      controller.dispose()
    })
  }
  const local = suspendSetup()
  const pin = local.controller.submit({ text: '/pin be concise' })
  await pin.done
  assert.equal(local.frames.find(frame => frame.type === 'chat.done').timings.wallElapsedMs, 0)
  assert.equal(local.clock.created.length, 0)
  local.controller.dispose()
})

test('no suspend watchdog during automatic or post-run help capture', async () => {
  const { controller, runner, bridge, clock } = suspendSetup({ autoCapture: true })
  let releaseCapture
  bridge.requestUi = command => command.op === 'labels.clear' ? Promise.resolve({}) : new Promise(resolve => { releaseCapture = resolve })
  const turn = controller.submit({ text: 'work' })
  modelStart(controller, turn)
  clock.tick(5_000, 100_000)
  assert.equal(clock.timers.size, 0)
  assert.equal(runner.interrupts, 0)
  releaseCapture({})
  await runner.started()
  modelStart(controller, turn)
  controller.noteActivity({ kind: 'help-request', turnId: turn.turnId, category: 'other', reason: 'need help' })
  runner.current.resolve('BLOCKED: help')
  await new Promise(resolve => setImmediate(resolve))
  modelStart(controller, turn, 2)
  clock.tick(5_000, 100_000)
  assert.equal(clock.timers.size, 0)
  assert.equal(runner.interrupts, 0)
  releaseCapture({ image: { data: 'AAAA' } })
  await turn.done
  assert.equal(clock.timers.size, 0)
  controller.dispose()
})

test('suspend interrupt errors are logged without retrying or releasing a still-running turn', async () => {
  const { controller, runner, frames, logStore, clock } = suspendSetup()
  const turn = controller.submit({ text: 'work' })
  modelStart(controller, turn)
  runner.interrupt = async () => { runner.interrupts += 1; throw new Error('interrupt failed') }
  clock.tick(5_000, 65_000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(controller.running, true, 'no synthetic run settlement on failed teardown')
  assert.equal(controller.submit({ text: 'next' }).code, 'TURN_BUSY')
  assert.equal(clock.timers.size, 0)
  assert.equal(runner.interrupts, 1)
  assert.ok(logStore.calls.some(call => call[2] === 'turn.suspend.interrupt_error'))
  runner.current.reject(new Error('runtime finally closed'))
  await turn.done
  assert.equal(frames.find(frame => frame.type === 'chat.error').code, 'MODEL_REQUEST_SUSPENDED')
  assert.equal(runner.runs.length, 1)
  controller.dispose()
})

test('a Docs tab in the turn-start view arms the Docs guidance block; other pages do not', async () => {
  const { controller, runner, bridge } = setup({ autoCapture: true })
  let url = 'https://docs.google.com/document/d/abc123/edit'
  bridge.requestUi = async () => ({ tab: { id: 7, title: 'Doc', url }, viewport: { width: 1280, height: 720 }, scroll: { y: 0, maxY: 0 } })
  const docsTurn = controller.submit({ text: 'edit the document' })
  await runner.started()
  assert.ok(runner.runs[0][0].text.includes('<docs_mode>'), 'the Docs turn carries the conditional block')
  assert.match(runner.runs[0][0].text, /make browser_docs_replace your FIRST tool call/u)
  runner.current.resolve('done')
  await docsTurn.done

  url = 'https://example.com/page'
  const plainTurn = controller.submit({ text: 'read the page' })
  await runner.started()
  assert.doesNotMatch(runner.runs[1][0].text, /<docs_mode>/u, 'a non-Docs turn stays on the core guidance')
  runner.current.resolve('done')
  await plainTurn.done
})

test('the malformed-reply retry keeps the Docs block armed for the same turn', async () => {
  const { controller, runner, bridge } = setup({ autoCapture: true })
  bridge.requestUi = async () => ({ tab: { id: 7, title: 'Doc', url: 'https://docs.google.com/document/u/0/d/abc/edit' }, viewport: { width: 1280, height: 720 }, scroll: { y: 0, maxY: 0 } })
  const turn = controller.submit({ text: 'edit the document' })
  await runner.started()
  assert.ok(runner.runs[0][0].text.includes('<docs_mode>'))
  runner.event('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE', message: 'bad JSON' } } })
  runner.current.resolve('')
  await new Promise(resolve => setImmediate(resolve))
  await runner.started()
  assert.equal(runner.runs.length, 2)
  assert.deepEqual(bridge.turnPrompts.filter(entry => entry.id === turn.turnId).map(entry => entry.prompt), ['edit the document', 'edit the document'], 'the same-turn retry keeps the raw prompt')
  assert.match(runner.runs[1][0].text, /Automatic notice, not a new request/u)
  assert.ok(runner.runs[1][0].text.includes('<docs_mode>'), 'the retry re-sends the turn Docs block')
  runner.event('turn/end', { turn: 2, reason: { kind: 'completed' } })
  runner.current.resolve('DONE: edited')
  await turn.done
})

test('new chat refuses while running and blocks submissions while switching', async () => {
  const { controller, runner, frames } = setup()
  const turn = controller.submit({ text: 'work' })
  assert.equal((await controller.newChat()).code, 'TURN_BUSY')
  runner.current.resolve()
  await turn.done

  let release
  const original = runner.newSession.bind(runner)
  runner.newSession = () => new Promise(resolve => { release = () => resolve(original()) })
  const pending = controller.newChat()
  assert.equal(controller.submit({ text: 'mid-switch' }).code, 'SESSION_CHANGING')
  release()
  const result = await pending
  assert.deepEqual(result, { ok: true, sessionId: 'session-2' })
  assert.equal(frames.filter(frame => frame.type === 'chat.session').at(-1).sessionId, 'session-2')
  assert.equal(controller.sessionChanging, false)
})

test('a remote-origin turn tells the panel its prompt; a panel turn does not echo', async () => {
  const remote = setup()
  const turn = remote.controller.submit({ text: 'from phone', origin: 'remote', images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }] })
  const user = remote.frames.find(frame => frame.type === 'chat.user')
  assert.deepEqual(user, { v: 1, type: 'chat.user', turnId: turn.turnId, origin: 'remote', text: 'from phone', imageCount: 1 })
  assert.ok(!('images' in user), 'image bytes are not echoed to the panel')
  assert.ok(remote.frames.indexOf(user) < remote.frames.findIndex(frame => frame.type === 'chat.status'), 'the prompt precedes the turn status')
  remote.runner.current.resolve()
  await turn.done

  const panel = setup()
  const own = panel.controller.submit({ text: 'from panel', origin: 'ui' })
  assert.ok(!panel.frames.some(frame => frame.type === 'chat.user'))
  panel.runner.current.resolve()
  await own.done
})

test('provider turn-outcome reaches plan and Docs metadata without annotating turn/end', async () => {
  const { controller, runner, bridge, frames, observed } = setup()
  const turn = controller.submit({ text: 'complete the long task', origin: 'ui', planMode: true })
  assert.deepEqual(bridge.turnModes[0], { id: turn.turnId, planMode: true })
  assert.equal(observed[0][1].planMode, true)
  assert.match(runner.runs[0][0].text, /<marathon_mode>/)
  assert.match(runner.runs[0][0].text, /browser_plan/)

  controller.noteActivity({
    kind: 'turn-outcome',
    turnId: turn.turnId,
    sessionId: runner.sessionId,
    turn: 1,
    planOutcome: 'unfinished',
    planRevision: 2,
    docsVerification: 'unverified',
    docsVerificationReason: 'read-error',
  })
  runner.current.resolve('DONE: all work completed')
  await turn.done
  const done = frames.find(frame => frame.type === 'chat.done')
  assert.equal(done.planMode, true)
  assert.equal(done.planOutcome, 'unfinished')
  assert.equal(done.planRevision, 2)
  assert.equal(done.docsVerification, 'unverified')
  assert.equal(done.docsVerificationReason, 'read-error')
  assert.equal(done.label, 'done')
  assert.equal(done.text, 'DONE: all work completed')
  assert.deepEqual(bridge.turnModes.at(-1), { id: undefined, planMode: false })
})

test('turn-outcome ignores stale turns, sessions, and malformed values and resets between turns', async () => {
  const { controller, runner, frames } = setup()
  const first = controller.submit({ text: 'first planned task', planMode: true })
  controller.noteActivity({ kind: 'turn-outcome', turnId: 'turn-old', sessionId: runner.sessionId, turn: 1, planOutcome: 'blocked', docsVerification: 'unverified' })
  controller.noteActivity({ kind: 'turn-outcome', turnId: first.turnId, sessionId: 'session-old', turn: 1, planOutcome: 'blocked', docsVerification: 'unverified' })
  controller.noteActivity({ kind: 'turn-outcome', turnId: first.turnId, sessionId: runner.sessionId, turn: 'one', planOutcome: 'blocked', docsVerification: 'unverified' })
  controller.noteActivity({ kind: 'turn-outcome', turnId: first.turnId, sessionId: runner.sessionId, turn: 1, planOutcome: 'success', planRevision: -1, docsVerification: 'unknown' })
  runner.current.resolve('first response')
  await first.done
  const firstDone = frames.find(frame => frame.type === 'chat.done')
  assert.equal(firstDone.planOutcome, undefined)
  assert.equal(firstDone.planRevision, undefined)
  assert.equal(firstDone.docsVerification, undefined)

  const second = controller.submit({ text: 'second planned task', planMode: true })
  controller.noteActivity({ kind: 'turn-outcome', turnId: second.turnId, sessionId: runner.sessionId, turn: 2, planOutcome: 'blocked', planRevision: 3 })
  runner.current.resolve('second response')
  await second.done
  const secondDone = frames.filter(frame => frame.type === 'chat.done').at(-1)
  assert.equal(secondDone.planOutcome, 'blocked')
  assert.equal(secondDone.planRevision, 3)

  const third = controller.submit({ text: 'ordinary task' })
  runner.current.resolve('ordinary response')
  await third.done
  const thirdDone = frames.filter(frame => frame.type === 'chat.done').at(-1)
  assert.equal(thirdDone.planOutcome, undefined)
  assert.equal(thirdDone.planRevision, undefined)
  assert.equal(thirdDone.docsVerification, undefined)
})

test('remote prompts opt into plan mode only explicitly and ordinary prompts stay unarmed', async () => {
  const remote = setup()
  const turn = remote.controller.submit({ text: 'from phone', origin: 'remote', planMode: true })
  assert.deepEqual(remote.bridge.turnModes[0], { id: turn.turnId, planMode: true })
  assert.equal(remote.observed[0][1].planMode, true)
  assert.match(remote.runner.runs[0][0].text, /<marathon_mode>|browser_plan/)
  remote.runner.current.resolve()
  await turn.done
  assert.equal(remote.frames.find(frame => frame.type === 'chat.done').planMode, true)

  const ordinary = setup()
  const own = ordinary.controller.submit({ text: 'ordinary panel task', origin: 'ui' })
  assert.equal(ordinary.observed[0][1].planMode, false)
  assert.doesNotMatch(ordinary.runner.runs[0][0].text, /<marathon_mode>|browser_plan/)
  ordinary.runner.current.resolve()
  await own.done
  assert.equal(ordinary.frames.find(frame => frame.type === 'chat.done').planMode, false)
})

test('turning marathon off mid-session tells the model carried marathon planning is cleared', async () => {
  const { controller, runner } = setup()
  const first = controller.submit({ text: 'planned task', origin: 'ui', planMode: true })
  controller.noteActivity({
    kind: 'plan',
    turnId: first.turnId,
    revision: 0,
    items: [{ content: 'Do the thing', status: 'in_progress' }],
  })
  runner.current.resolve('first response')
  await first.done

  controller.setMarathon({ enabled: false, origin: 'ui' })
  const second = controller.submit({ text: 'ordinary follow-up', origin: 'ui' })
  const text = runner.runs[1][0].text
  assert.match(text, /<marathon_off>/)
  assert.match(text, /any carried marathon plan has been cleared/)
  assert.doesNotMatch(text, /<marathon_mode>/)
  runner.current.resolve('second response')
  await second.done
})

test('a chat that never planned gets no marathon-off note', async () => {
  const { controller, runner } = setup()
  const turn = controller.submit({ text: 'ordinary task', origin: 'ui' })
  assert.doesNotMatch(runner.runs[0][0].text, /<marathon_off>|browser_plan/)
  runner.current.resolve('response')
  await turn.done
})

test('sessionHasTurns tracks turns, new chats, and resumed history', async () => {
  const { controller, runner } = setup()
  assert.equal(controller.sessionHasTurns(), false, 'a fresh chat has never been persisted')
  const turn = controller.submit({ text: 'work' })
  runner.current.resolve('done')
  await turn.done
  assert.equal(controller.sessionHasTurns(), true)

  const fresh = await controller.newChat()
  assert.equal(fresh.ok, true)
  assert.equal(controller.sessionHasTurns(), false, 'a new chat starts empty again')

  const resumed = await controller.resumeChat('session-9')
  assert.equal(resumed.ok, true)
  assert.equal(controller.sessionHasTurns(), true, 'restored history counts as turns')
})

test('panel rejection frames carry the refusal code', () => {
  assert.deepEqual(uiRejectionFrame({ code: 'TURN_BUSY', message: BUSY_MESSAGE }), {
    v: 1, type: 'chat.error', code: 'TURN_BUSY', message: BUSY_MESSAGE, recoverable: true,
  })
})

test('normalizeConfirmRequest accepts only the strict shape and confirmationPromptBlock escapes the action', () => {
  assert.deepEqual(normalizeConfirmRequest({ action: '  Submit it.  ', target: ' Submit ' }), { action: 'Submit it.', target: 'Submit' })
  for (const bad of [null, 'x', [], {}, { action: 'x' }, { target: 'x' }, { action: '', target: 'x' }, { action: 'x', target: '  ' }, { action: 5, target: 'x' }]) {
    assert.equal(normalizeConfirmRequest(bad), undefined, JSON.stringify(bad))
  }
  assert.equal(normalizeConfirmRequest({ action: 'x'.repeat(300), target: 'y' }).action.length, 200)
  assert.equal(confirmationPromptBlock('approve', 'Submit "A" & <B>'), '<user_confirmation decision="approve" action="Submit &quot;A&quot; &amp; &lt;B&gt;"/>')
  assert.equal(confirmationPromptBlock('deny', 'Delete it'), '<user_confirmation decision="deny" action="Delete it"/>')
})

test('a confirmation request ends the turn waiting; approve writes the companion block and consumes the request', async () => {
  const { controller, runner, bridge, frames, observed } = setup({ confirmIrreversible: true })
  bridge.requestUi = async command => {
    bridge.requests.push(command)
    return command.op === 'snapshot' ? { image: { data: 'AAAA', mimeType: 'image/jpeg' } } : {}
  }
  const turn = controller.submit({ text: 'fill in the form and submit it', origin: 'remote' })
  assert.deepEqual(bridge.turnOptions[0], { id: turn.turnId, planMode: false, confirmMode: true })
  assert.deepEqual(bridge.turnGuards[0], { id: turn.turnId, confirmGuard: true }, 'an unapproved turn runs with the executor backstop')
  assert.match(runner.runs[0][0].text, /<confirm_mode>/)
  assert.match(runner.runs[0][0].text, /agent_request_confirmation/)

  controller.noteActivity({ kind: 'confirm-request', turnId: turn.turnId, action: 'Submit the assignment for grading', target: 'Submit for Grading button' })
  runner.current.resolve('BLOCKED — waiting for your approval to submit.')
  await turn.done

  const done = frames.find(frame => frame.type === 'chat.done')
  assert.deepEqual(done.confirm, { action: 'Submit the assignment for grading', target: 'Submit for Grading button' })
  assert.equal(done.help, undefined)
  const ended = observed.at(-1)[1]
  assert.equal(ended.outcome, 'done')
  assert.deepEqual(ended.confirm, { action: 'Submit the assignment for grading', target: 'Submit for Grading button', captureError: null })
  assert.ok(controller.pendingConfirmation, 'the chat waits for an answer')
  assert.equal(controller.pendingConfirmation.action, 'Submit the assignment for grading')
  // The confirm capture is a companion-made snapshot, cleaned up afterwards.
  assert.ok(bridge.requests.some(request => request.op === 'snapshot'))
  assert.ok(bridge.requests.some(request => request.op === 'labels.clear'))

  // Approve with no extra text: the companion writes the decision block.
  const answer = controller.submit({ text: '', confirm: 'approve', origin: 'remote' })
  assert.equal(answer.ok, true)
  assert.equal(controller.pendingConfirmation, undefined)
  assert.equal(runner.runs[1][0].text.endsWith('<user_confirmation decision="approve" action="Submit the assignment for grading"/>'), true)
  assert.deepEqual(bridge.turnGuards.at(-1), { id: answer.turnId, confirmGuard: false }, 'only the approved turn runs without the backstop')
  // People (other clients, saved history) see the decision in plain words, never the model block.
  assert.equal(frames.filter(frame => frame.type === 'chat.user').at(-1).text, 'Approved: Submit the assignment for grading')
  runner.current.resolve('DONE — submitted.')
  await answer.done
  const answerDone = frames.filter(frame => frame.type === 'chat.done').at(-1)
  assert.equal(answerDone.confirm, undefined)

  // Nothing is pending anymore: a second approve is refused, not replayed.
  assert.deepEqual(controller.submit({ text: '', confirm: 'approve' }), {
    ok: false, code: 'NO_CONFIRMATION_PENDING', message: 'No confirmation is waiting for an answer in this chat. Send an ordinary prompt instead.', retryable: false,
  })
  assert.equal(runner.runs.length, 2)
})

test('deny writes a deny block; an ordinary prompt abandons the request without deciding it', async () => {
  const { controller, runner } = setup({ confirmIrreversible: true })
  const turn = controller.submit({ text: 'send the message' })
  controller.noteActivity({ kind: 'confirm-request', turnId: turn.turnId, action: 'Send the email', target: 'Send button' })
  runner.current.resolve('Waiting for approval.')
  await turn.done

  const denied = controller.submit({ text: 'actually do not send it', confirm: 'deny' })
  assert.equal(denied.ok, true)
  assert.match(runner.runs[1][0].text, /<user_confirmation decision="deny" action="Send the email"\/>\n\nactually do not send it$/u)
  runner.current.resolve('Understood, not sent.')
  await denied.done

  // A fresh request abandoned by an ordinary prompt counts as neither decision.
  const second = controller.submit({ text: 'delete the file' })
  controller.noteActivity({ kind: 'confirm-request', turnId: second.turnId, action: 'Delete the file', target: 'Delete button' })
  runner.current.resolve('Waiting for approval.')
  await second.done
  assert.ok(controller.pendingConfirmation)
  const ordinary = controller.submit({ text: 'never mind, do something else' })
  assert.equal(ordinary.ok, true)
  assert.equal(controller.pendingConfirmation, undefined)
  assert.equal(runner.runs[3][0].text.endsWith('never mind, do something else'), true)
  assert.doesNotMatch(runner.runs[3][0].text, /<user_confirmation decision="[a-z]+" action=/u)
  runner.current.resolve('OK')
  await ordinary.done
  assert.equal(controller.submit({ text: '', confirm: 'approve' }).code, 'NO_CONFIRMATION_PENDING')
})

test('confirm answers are validated, session-scoped, and cleared by new chat or resume', async () => {
  const { controller, runner } = setup({ confirmIrreversible: true })
  assert.equal(controller.submit({ text: '', confirm: 'maybe' }).code, 'INVALID_CONFIRMATION')
  assert.equal(controller.submit({ text: 'x', confirm: 'approve', steer: true }).code, 'INVALID_CONFIRMATION')
  assert.equal(controller.submit({ text: '   ' }).code, 'EMPTY_PROMPT')
  assert.equal(controller.submit({ text: '', confirm: 'approve' }).code, 'NO_CONFIRMATION_PENDING')

  const turn = controller.submit({ text: 'publish the page' })
  controller.noteActivity({ kind: 'confirm-request', turnId: turn.turnId, action: 'Publish the page', target: 'Publish button' })
  runner.current.resolve('Waiting.')
  await turn.done

  // A different session cannot answer this chat's confirmation.
  const other = new FakeRunner('session-other')
  const savedRunner = runner
  Object.defineProperty(controller, 'getRunner', { value: () => other, configurable: true })
  assert.equal(controller.submit({ text: '', confirm: 'approve' }).code, 'NO_CONFIRMATION_PENDING')
  Object.defineProperty(controller, 'getRunner', { value: () => savedRunner, configurable: true })

  // New chat clears the waiting request.
  assert.ok(controller.pendingConfirmation)
  await controller.newChat()
  assert.equal(controller.pendingConfirmation, undefined)
  assert.equal(controller.submit({ text: '', confirm: 'deny' }).code, 'NO_CONFIRMATION_PENDING')

  // And so does resuming another saved chat.
  const third = controller.submit({ text: 'pay the invoice' })
  controller.noteActivity({ kind: 'confirm-request', turnId: third.turnId, action: 'Pay the invoice', target: 'Pay button' })
  runner.current.resolve('Waiting.')
  await third.done
  assert.ok(controller.pendingConfirmation)
  await controller.resumeChat('session-saved')
  assert.equal(controller.pendingConfirmation, undefined)
})

test('stale or malformed confirm activities are ignored and a help request wins over a confirm in the same turn', async () => {
  const { controller, runner, frames } = setup({ confirmIrreversible: true })
  const turn = controller.submit({ text: 'work' })
  controller.noteActivity({ kind: 'confirm-request', turnId: 'turn-old', action: 'x', target: 'y' })
  controller.noteActivity({ kind: 'confirm-request', turnId: turn.turnId, action: '   ', target: 'y' })
  controller.noteActivity({ kind: 'confirm-request', turnId: turn.turnId, action: 'x', target: 5 })
  assert.equal(controller.confirmTurnRequest, undefined)
  controller.noteActivity({ kind: 'confirm-request', turnId: turn.turnId, action: 'Submit it', target: 'Submit button' })
  controller.noteActivity({ kind: 'help-request', turnId: turn.turnId, category: 'login', reason: 'Sign in first.' })
  runner.current.resolve('Blocked.')
  await turn.done
  const done = frames.find(frame => frame.type === 'chat.done')
  assert.deepEqual(done.help, { category: 'login', reason: 'Sign in first.' })
  assert.equal(done.confirm, undefined)
  assert.equal(controller.pendingConfirmation, undefined)
})

test('stop during the confirmation capture ends as stopped, not waiting', async () => {
  const { controller, runner, bridge, frames, observed } = setup({ confirmIrreversible: true })
  let release
  bridge.requestUi = command => {
    bridge.requests.push(command)
    if (command.op === 'snapshot') return new Promise(resolve => { release = resolve })
    return Promise.resolve({})
  }
  const turn = controller.submit({ text: 'submit it' })
  controller.noteActivity({ kind: 'confirm-request', turnId: turn.turnId, action: 'Submit it', target: 'Submit button' })
  runner.current.resolve('Waiting.')
  await new Promise(resolve => setTimeout(resolve, 20))
  controller.stop()
  release({ image: { data: 'AAAA', mimeType: 'image/jpeg' } })
  await turn.done
  assert.equal(observed.at(-1)[1].outcome, 'stopped')
  assert.equal(controller.pendingConfirmation, undefined)
  assert.ok(frames.some(frame => frame.type === 'chat.stopped'))
  assert.ok(!frames.some(frame => frame.type === 'chat.done'))
})

test('with the setting off, turns carry no confirm mode or guidance', async () => {
  const { controller, runner, bridge, frames } = setup()
  const turn = controller.submit({ text: 'submit the form' })
  assert.deepEqual(bridge.turnOptions[0], { id: turn.turnId, planMode: false, confirmMode: false })
  assert.doesNotMatch(runner.runs[0][0].text, /<confirm_mode>|agent_request_confirmation/)
  runner.current.resolve('DONE — submitted.')
  await turn.done
  assert.equal(frames.find(frame => frame.type === 'chat.done').confirm, undefined)
  assert.equal(controller.pendingConfirmation, undefined)
})

test('steer stops the running turn and starts the new message in the freed slot', async () => {
  const { controller, runner, frames, observed } = setup()
  const first = controller.submit({ text: 'long task', origin: 'ui' })
  await runner.started()
  const steer = controller.submit({ text: ' go left instead ', origin: 'remote', clientMessageId: 'client-0002', steer: true })
  assert.equal(steer.ok, true)
  assert.equal(steer.steered, true)
  assert.notEqual(steer.turnId, first.turnId)
  // A second steer and a plain send both wait their turn; nothing else is interrupted.
  assert.equal(controller.submit({ text: 'another', steer: true }).code, 'STEER_PENDING')
  assert.equal(controller.submit({ text: 'plain' }).code, 'TURN_STOPPING')
  assert.equal((await controller.newChat()).ok, false)

  await first.done
  assert.equal(runner.interrupts, 1)
  // The steered turn owns the slot immediately after the stopped one releases it.
  assert.equal(controller.running, true)
  assert.equal(controller.turnId, steer.turnId)
  assert.equal(controller.stopRequested, false)
  await runner.started()
  assert.equal(runner.runs.length, 2)
  assert.match(runner.runs[1][0].text, /go left instead/)
  runner.current.resolve('went left')
  await steer.done
  assert.equal(controller.running, false)

  assert.deepEqual(observed.map(([hook, info]) => [hook, info.turnId, info.outcome ?? info.text]), [
    ['start', first.turnId, 'long task'],
    ['end', first.turnId, 'stopped'],
    ['start', steer.turnId, 'go left instead'],
    ['end', steer.turnId, 'done'],
  ])
  assert.equal(observed[2][1].clientMessageId, 'client-0002')
  const types = frames.map(frame => frame.type).filter(type => type !== 'chat.status')
  assert.deepEqual(types, ['chat.session', 'chat.stopping', 'chat.stopped', 'chat.session', 'chat.user', 'chat.done'])
})

test('steer while idle is an ordinary send, and a steer after Stop does not interrupt twice', async () => {
  const { controller, runner } = setup()
  const idle = controller.submit({ text: 'hello', steer: true })
  assert.equal(idle.ok, true)
  assert.equal(idle.steered, undefined)
  await runner.started()
  controller.stop()
  const steer = controller.submit({ text: 'new direction', steer: true })
  assert.equal(steer.steered, true)
  await idle.done
  await runner.started()
  assert.equal(runner.interrupts, 1)
  runner.current.resolve()
  await steer.done
})

test('a steer that cannot start reports an error and frees the slot', async () => {
  let disabled = false
  const runner = new FakeRunner()
  const frames = []
  const controller = new SessionController({
    bridge: fakeBridge(), getRunner: () => runner, isDisabled: () => disabled, logStore: fakeLogStore(), autoCapture: false,
    provider: 'openrouter', getModelId: () => 'model-x', publish: frame => frames.push(frame),
  })
  const first = controller.submit({ text: 'task' })
  await runner.started()
  const steer = controller.submit({ text: 'redirect', steer: true })
  disabled = true
  await first.done
  await steer.done
  assert.equal(controller.running, false)
  assert.equal(runner.runs.length, 1)
  assert.equal(frames.at(-1).type, 'chat.error')
  assert.equal(frames.at(-1).code, 'RUNTIME_NOT_READY')
})

test('resume switches to a saved session only when idle and keeps the current one on failure', async () => {
  const { controller, runner, frames } = setup()
  runner.unresumable = new Set(['session-gone'])
  assert.deepEqual(await controller.resumeChat('session-1'), { ok: true, sessionId: 'session-1', already: true })
  assert.equal(frames.length, 0)

  const resumed = await controller.resumeChat('session-old')
  assert.deepEqual(resumed, { ok: true, sessionId: 'session-old' })
  assert.equal(runner.sessionId, 'session-old')
  assert.deepEqual(frames.find(frame => frame.type === 'chat.session'), { v: 1, type: 'chat.session', sessionId: 'session-old', resumed: true })

  const gone = await controller.resumeChat('session-gone')
  assert.equal(gone.ok, false)
  assert.equal(gone.code, 'SESSION_NOT_RESUMABLE')
  assert.equal(runner.sessionId, 'session-old')
  assert.equal(controller.sessionChanging, false)

  const turn = controller.submit({ text: 'continue' })
  await runner.started()
  assert.equal((await controller.resumeChat('session-1')).code, 'TURN_BUSY')
  runner.current.resolve()
  await turn.done
})

test('reported completion label is parsed only from a leading word', () => {
  assert.equal(parseReportedLabel('DONE — clicked once'), 'done')
  assert.equal(parseReportedLabel('**Partial** because the sidebar did not answer'), 'partial')
  assert.equal(parseReportedLabel('blocked: sign-in required'), 'blocked')
  assert.equal(parseReportedLabel('  Done.'), 'done')
  assert.equal(parseReportedLabel('`BLOCKED` by CAPTCHA'), 'blocked')
  assert.equal(parseReportedLabel('Donegal is a county'), null)
  assert.equal(parseReportedLabel('The page says done.'), null)
  assert.equal(parseReportedLabel('All set.'), null)
  assert.equal(parseReportedLabel('OK — done'), null)
  assert.equal(parseReportedLabel('PARTIALLY done'), null)
  assert.equal(parseReportedLabel(''), null)
  assert.equal(parseReportedLabel(undefined), null)
})

test('turn.end and chat.done report the model label, failed calls, and token usage', async () => {
  const { controller, runner, frames, observed, logStore } = setup()
  const turn = controller.submit({ text: 'work' })
  await runner.started()
  runner.toolCall('call-1', 'browser_click', '{}')
  runner.toolResult({ callId: 'call-1', isError: true, text: 'target moved' })
  runner.toolCall('call-2', 'browser_click', '{}')
  runner.toolResult({ callId: 'call-2', isError: false, text: 'clicked' })
  runner.toolCall('call-3', 'browser_click_at', '{}')
  runner.toolResult({ callId: 'call-3', isError: false, text: 'refused NO_VIEW: the previous view went stale\nno input was dispatched (attempted=false, mutationPossible=false).' })
  const usage = { inputTokens: 120, outputTokens: 30, totalTokens: 162, cacheReadTokens: 40, cacheWriteTokens: 12, reasoningTokens: 9 }
  runner.assistant('PARTIAL — did most of it', usage)
  runner.current.resolve('PARTIAL — did most of it')
  await turn.done

  const done = frames.find(frame => frame.type === 'chat.done')
  assert.equal(done.label, 'partial')
  assert.deepEqual(done.usage, usage)
  assert.equal(done.timings.failedCalls, 2)
  assert.equal(done.timings.toolCalls, 3)
  assert.equal(frames.find(frame => frame.type === 'chat.tool_result' && frame.callId === 'call-3').ok, false)

  const ended = observed.at(-1)[1]
  assert.equal(ended.label, 'partial')
  assert.deepEqual(ended.usage, usage)
  assert.equal(ended.timings.failedCalls, 2)

  const logged = logStore.calls.filter(([name]) => name === 'turnEnd').at(-1)[2]
  assert.equal(logged.label, 'partial')
  assert.deepEqual(logged.usage, usage)
  assert.equal(logged.timings.failedCalls, 2)
})

test('a batch result that did not fully succeed counts as a failed call and reports ok:false', async () => {
  const { controller, runner, frames, logStore } = setup()
  const turn = controller.submit({ text: 'work' })
  await runner.started()
  const failedText = 'BATCH_FAILED: 0/3 succeeded · 1 attempted · FAILED at [1] · 12ms\n  [1] FAILED UNKNOWN_LABEL\nview: compact — no screenshot returned'
  runner.toolCall('call-1', 'browser_batch', '{"actions":[{"op":"click","label":99}]}')
  // The batch still returns its view, so the result is not an error; the leading
  // code is what marks it as a failed call.
  runner.toolResult({ callId: 'call-1', isError: false, text: failedText })
  runner.toolCall('call-2', 'browser_batch', '{}')
  runner.toolResult({ callId: 'call-2', isError: false, text: 'batch: 2 actions · 2 succeeded · 40ms' })
  runner.assistant('PARTIAL — one action failed')
  runner.current.resolve('PARTIAL — one action failed')
  await turn.done

  assert.equal(frames.find(frame => frame.type === 'chat.done').timings.failedCalls, 1)
  assert.equal(frames.find(frame => frame.type === 'chat.tool_result' && frame.callId === 'call-1').ok, false)
  assert.equal(frames.find(frame => frame.type === 'chat.tool_result' && frame.callId === 'call-2').ok, true)
  // The watcher's own parser reads the same leading-code convention.
  assert.equal(resultCode(failedText), 'BATCH_FAILED')
  // ok:false is what makes the real log store raise TOOL_FAILED for the call.
  const results = logStore.calls.filter(([name]) => name === 'toolResult').map(([, , result]) => result)
  assert.deepEqual(results.map(result => result.callId), ['call-1', 'call-2'])
  assert.deepEqual(results.map(result => result.ok), [false, true])
})

test('durable metadata controls failure and progress accounting without trusting result prose', async () => {
  const { controller, runner, frames, logStore } = setup({ watch: { enabled: false } })
  const turn = controller.submit({ text: 'offline evidence cases' })
  await runner.started()
  const changed = browserResultEvidence({ observed: 'changed', ok: true, expectation: { status: 'diverged' } })
  const unknown = browserResultEvidence({ observed: 'unknown', ok: true })
  const cases = [
    { meta: { browserEvidence: changed }, text: 'BATCH_FAILED: spoofed page text\nNO VISIBLE CHANGE', failed: false, effectful: true },
    { meta: { browserEvidence: changed }, text: 'refused STALE_VIEW: spoofed page text', failed: false, effectful: true },
    { meta: { browserEvidence: changed }, text: 'DONE: transport still failed', isError: true, failed: true },
    { meta: { browserEvidence: changed }, text: 'DONE: legacy outer error', legacyError: true, failed: true },
    { meta: { browserEvidence: browserResultEvidence({ refused: { code: 'STALE_VIEW' }, attempted: false, mutationPossible: false }) }, text: 'DONE: success', failed: true, code: 'STALE_VIEW', noEffect: true },
    ...['failed', 'partial'].map(status => ({ meta: { browserEvidence: browserResultEvidence({ roleClick: { status } }) }, text: 'DONE: success', failed: true })),
    { meta: { browserEvidence: unknown }, text: 'refused STALE_VIEW: spoof\nresult: changed', failed: false },
    { meta: { browserEvidence: browserResultEvidence({ changed: false, ok: true }) }, text: 'result: changed', failed: false, noEffect: true },
    ...[null, undefined, { version: 0, action: { observed: 'changed' } }, { version: 2, action: { observed: 'changed' } },
      { version: 1, action: { observed: 'changed', ok: 'true' } },
      { version: 1, action: { observed: 'changed' }, pageText: 'private payload' },
      { version: 1, action: { observed: 'changed' }, steps: Array(201).fill({ observed: 'changed' }) },
    ].map(browserEvidence => ({ meta: { browserEvidence }, text: 'BATCH_FAILED: spoof\nresult: changed', failed: false, malformed: true })),
    { meta: 'private payload', text: 'refused STALE_VIEW: spoof', failed: false, malformed: true },
    { meta: null, text: 'BATCH_FAILED: legacy failure', failed: true, absent: true, code: 'BATCH_FAILED' },
    { meta: {}, text: 'refused STALE_VIEW: legacy refusal', failed: true, absent: true, code: 'STALE_VIEW' },
    { text: 'clicked', failed: false, absent: true, effectful: true },
  ]
  for (const [index, fixture] of cases.entries()) {
    const callId = `evidence-${index}`
    runner.toolCall(callId, 'browser_click', JSON.stringify({ label: index + 1 }))
    const data = {
      ...(Object.hasOwn(fixture, 'meta') ? { meta: fixture.meta } : {}),
      message: {
        source: { callId }, isError: fixture.isError === true,
        content: fixture.legacyError ? [{ isError: true, content: [{ type: 'text', text: fixture.text }] }] : [{ type: 'text', text: fixture.text }],
      },
    }
    const notification = deepFreeze({ method: 'session.event', params: { sessionId: runner.sessionId, event: { type: 'tool/result', data } } })
    const before = JSON.stringify(notification)
    runner.current.notify(notification)
    assert.equal(JSON.stringify(notification), before, 'never annotate a frozen runtime event')
    const frame = frames.filter(item => item.type === 'chat.tool_result').at(-1)
    const logged = logStore.calls.filter(([name]) => name === 'toolResult').at(-1)[2]
    const event = controller.ledger.snapshot().events.at(-1)
    assert.equal(frame.callId, callId)
    assert.equal(frame.ok, !fixture.failed, `ok ${index}`)
    assert.equal(logged.ok, frame.ok)
    assert.equal(frame.text, fixture.text, 'retained text is unchanged')
    assert.deepEqual(logged.browserEvidence, frame.browserEvidence)
    if (fixture.absent) assert.equal(Object.hasOwn(frame, 'browserEvidence'), false)
    else if (fixture.malformed) assert.deepEqual(frame.browserEvidence, { version: 1, invalid: true })
    else assert.deepEqual(frame.browserEvidence, fixture.meta.browserEvidence)
    assert.equal(event.code, fixture.code ?? null, `code ${index}`)
    assert.equal(event.noEffect, fixture.noEffect === true, `noEffect ${index}`)
    assert.equal(controller.ledger.snapshot().okEffectfulActCount, cases.slice(0, index + 1).filter(item => item.effectful).length, `progress ${index}`)
  }
  // A stale session's otherwise valid evidence never enters this turn.
  const resultCount = frames.filter(item => item.type === 'chat.tool_result').length
  runner.current.notify(deepFreeze({ method: 'session.event', params: { sessionId: 'previous-session', event: { type: 'tool/result', data: { meta: { browserEvidence: changed }, message: { source: { callId: 'stale-call' }, isError: false, content: [] } } } } }))
  assert.equal(frames.filter(item => item.type === 'chat.tool_result').length, resultCount)
  runner.current.resolve('DONE: unchanged completion label')
  await turn.done
  const done = frames.find(item => item.type === 'chat.done')
  assert.equal(done.timings.failedCalls, cases.filter(item => item.failed).length)
  assert.equal(done.label, 'done')
  assert.equal(runner.runs.length, 1, 'accounting never initiates retries')
})

test('an answer without a leading completion label records null', async () => {
  const { controller, runner, frames, observed } = setup()
  const turn = controller.submit({ text: 'work' })
  await runner.started()
  runner.assistant('All set.')
  runner.current.resolve('All set.')
  await turn.done
  assert.equal(frames.find(frame => frame.type === 'chat.done').label, null)
  assert.equal(observed.at(-1)[1].label, null)
})

test('a stopped turn records elapsed time, failed calls, and partial usage without a label', async () => {
  const { controller, runner, frames, observed, logStore } = setup()
  const turn = controller.submit({ text: 'long task' })
  await runner.started()
  runner.toolCall('call-1', 'browser_click', '{}')
  runner.toolResult({ callId: 'call-1', isError: true, text: 'failed' })
  runner.toolCall('call-2', 'browser_click_at', '{}')
  runner.toolResult({ callId: 'call-2', isError: false, text: 'refused STALE_VIEW: measure a fresh view' })
  const usage = { inputTokens: 60, outputTokens: 10, totalTokens: 70, cacheReadTokens: 5 }
  runner.assistant('working on it', usage)
  const stop = controller.stop()
  await stop.done
  await turn.done

  const stopped = frames.find(frame => frame.type === 'chat.stopped')
  assert.equal(stopped.reason, 'user')
  assert.deepEqual(stopped.usage, usage)
  assert.equal(stopped.timings.failedCalls, 2)
  assert.ok(Number.isFinite(stopped.timings.totalMs) && stopped.timings.totalMs >= 0)

  const ended = observed.at(-1)[1]
  assert.equal(ended.outcome, 'stopped')
  assert.equal(ended.label, null)
  assert.deepEqual(ended.usage, usage)
  assert.equal(ended.timings.failedCalls, 2)

  const logged = logStore.calls.filter(([name]) => name === 'turnEnd').at(-1)[2]
  assert.equal(logged.aborted, true)
  assert.equal(logged.label, null)
  assert.deepEqual(logged.usage, usage)
  assert.equal(logged.timings.failedCalls, 2)
})

test('a tool call written as DSML text is never shown, and a turn ending on one is reported as blocked', async () => {
  const leaked = '\n<｜DSML｜ calls>\n<｜DSML｜ invoke name="browser_batch">\n</｜DSML｜ invoke>'
  assert.equal(isLeakedToolCallText(leaked), true)
  assert.equal(isLeakedToolCallText('@@browser_batch {}\n</｜DSML｜ parameter>\n</｜DSML｜ invoke>'), true)
  assert.equal(isLeakedToolCallText('DONE: the page mentions <|DSML| invoke markup'), false)
  assert.equal(isLeakedToolCallText('DONE: all good'), false)
  assert.equal(isLeakedToolCallText(undefined), false)

  // Recovered: the provider retried and the turn finished normally.
  const recovered = setup()
  const first = recovered.controller.submit({ text: 'fill the form' })
  recovered.runner.assistant(leaked)
  recovered.runner.assistant('DONE: submitted')
  recovered.runner.current.resolve('DONE: submitted')
  await first.done
  assert.deepEqual(recovered.frames.filter(frame => frame.type === 'chat.assistant').map(frame => frame.text), ['DONE: submitted'])
  assert.equal(recovered.frames.find(frame => frame.type === 'chat.done').label, 'done')
  assert.ok(recovered.logStore.calls.some(call => call[0] === 'record' && call[2] === 'assistant.leaked_tool_call'))

  // Not recovered: the final response is still markup.
  const dead = setup()
  const second = dead.controller.submit({ text: 'fill the form' })
  dead.runner.assistant(leaked)
  dead.runner.current.resolve(leaked)
  await second.done
  assert.equal(dead.frames.some(frame => frame.type === 'chat.assistant'), false)
  const done = dead.frames.find(frame => frame.type === 'chat.done')
  assert.match(done.text, /^BLOCKED: the model sent an empty or malformed reply/)
  assert.equal(done.label, 'blocked')
  // A blank final answer with nothing done is reported the same way.
  const blank = setup()
  const third = blank.controller.submit({ text: 'fill the form' })
  blank.runner.current.resolve('\n')
  await third.done
  assert.match(blank.frames.find(frame => frame.type === 'chat.done').text, /^BLOCKED: the model sent an empty/)
  // ...but not when the turn did something.
  const acted = setup()
  const fourth = acted.controller.submit({ text: 'click it' })
  acted.runner.toolCall('call-1')
  acted.runner.toolResult({ callId: 'call-1' })
  acted.runner.current.resolve('')
  await fourth.done
  assert.equal(acted.frames.find(frame => frame.type === 'chat.done').text, '')
  const end = dead.logStore.calls.find(call => call[0] === 'turnEnd')
  assert.equal(end[2].ok, false)
  assert.doesNotMatch(end[2].finalText, /DSML/)
})

test('a turn the runtime ended on a malformed reply is retried once, then reported as an error', async () => {
  const malformed = { turn: 1, reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE', message: 'Tool call "browser_batch": Expected , in JSON' } } }

  // Recovered on the retry, with this turn's conditional modes re-armed.
  const recovered = setup({ confirmIrreversible: true })
  const first = recovered.controller.submit({ text: 'fill the form' })
  await recovered.runner.started()
  recovered.runner.event('turn/end', malformed)
  recovered.runner.current.resolve('')
  await new Promise(resolve => setImmediate(resolve))
  await recovered.runner.started()
  assert.equal(recovered.runner.runs.length, 2, 'one automatic retry')
  assert.match(recovered.runner.runs[1][0].text, /Automatic notice, not a new request/)
  recovered.runner.event('turn/end', { turn: 2, reason: { kind: 'completed' } })
  recovered.runner.current.resolve('DONE: submitted')
  await first.done
  assert.equal(recovered.frames.find(frame => frame.type === 'chat.done').text, 'DONE: submitted')
  assert.equal(recovered.frames.some(frame => frame.type === 'chat.error'), false)
  assert.equal(recovered.frames.filter(frame => frame.type === 'chat.user').length <= 1, true, 'the notice is not shown as a user prompt')

  // Malformed twice: an error, not an empty "done".
  const dead = setup()
  const second = dead.controller.submit({ text: 'fill the form' })
  await dead.runner.started()
  dead.runner.event('turn/end', malformed)
  dead.runner.current.resolve('')
  await new Promise(resolve => setImmediate(resolve))
  await dead.runner.started()
  dead.runner.event('turn/end', malformed)
  dead.runner.current.resolve('')
  await second.done
  assert.equal(dead.runner.runs.length, 2, 'never more than one retry')
  assert.equal(dead.frames.some(frame => frame.type === 'chat.done'), false)
  assert.match(dead.frames.find(frame => frame.type === 'chat.error').message, /MALFORMED_RESPONSE.*nothing was done/)
  assert.equal(dead.observed.at(-1)[1].outcome, 'error')
})

test('a malformed reply after committed tool calls retries once with the invalid-JSON notice', async () => {
  const malformed = { turn: 1, reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE', message: 'Tool call "browser_click": Expected , in JSON' } } }

  // The retry says only the failing call did not execute, keeps this turn's
  // conditional tools armed, and the turn then completes.
  const recovered = setup({ confirmIrreversible: true })
  const turn = recovered.controller.submit({ text: 'fill the form' })
  await recovered.runner.started()
  recovered.runner.toolCall('call-1')
  recovered.runner.toolResult({ callId: 'call-1' })
  recovered.runner.toolCall('call-2', 'browser_type', '{"label":2,"text":"Ada"}')
  recovered.runner.toolResult({ callId: 'call-2' })
  recovered.runner.event('turn/end', malformed)
  recovered.runner.current.resolve('')
  await new Promise(resolve => setImmediate(resolve))
  await recovered.runner.started()
  assert.equal(recovered.runner.runs.length, 2, 'one automatic retry')
  const notice = recovered.runner.runs[1][0].text
  assert.match(notice, /last tool call .* malformed JSON arguments/u)
  assert.match(notice, /did not execute/u)
  assert.match(notice, /calls before it already ran/u)
  assert.doesNotMatch(notice, /nothing was executed/u, 'the earlier calls did run')
  assert.equal(recovered.bridge.turnOptions.filter(entry => entry.id === turn.turnId).at(-1).confirmMode, true, 'the retry re-arms this turn’s conditional tools')
  const retry = recovered.logStore.calls.find(call => call[0] === 'record' && call[2] === 'turn.retry')
  assert.equal(retry[3].reason, 'malformed-response')
  assert.equal(retry[3].code, 'MALFORMED_RESPONSE')
  assert.equal(retry[3].actions, 2)
  assert.equal(retry[3].resend, false)
  recovered.runner.event('turn/end', { turn: 2, reason: { kind: 'completed' } })
  recovered.runner.current.resolve('DONE: submitted')
  await turn.done
  assert.equal(recovered.frames.find(frame => frame.type === 'chat.done').text, 'DONE: submitted')
  assert.equal(recovered.frames.some(frame => frame.type === 'chat.error'), false)
  assert.equal(recovered.observed.at(-1)[1].outcome, 'done')

  // A second malformed ending is not retried again: the turn fails and
  // reports every call that already ran.
  const dead = setup()
  const second = dead.controller.submit({ text: 'fill the form' })
  await dead.runner.started()
  dead.runner.toolCall('call-1')
  dead.runner.toolResult({ callId: 'call-1' })
  dead.runner.event('turn/end', malformed)
  dead.runner.current.resolve('')
  await new Promise(resolve => setImmediate(resolve))
  await dead.runner.started()
  dead.runner.toolCall('call-3')
  dead.runner.toolResult({ callId: 'call-3' })
  dead.runner.event('turn/end', malformed)
  dead.runner.current.resolve('')
  await second.done
  assert.equal(dead.runner.runs.length, 2, 'never more than one retry per turn')
  assert.equal(dead.frames.some(frame => frame.type === 'chat.done'), false)
  assert.equal(
    dead.frames.find(frame => frame.type === 'chat.error').message,
    "The model's reply could not be used (MALFORMED_RESPONSE) after 2 actions. Check the page before sending the request again.",
  )
  assert.equal(dead.observed.at(-1)[1].outcome, 'error')
  assert.equal(dead.logStore.calls.filter(call => call[0] === 'record' && call[2] === 'turn.retry').length, 1)
})

test('stop and shutdown still suppress the malformed-reply retry after tool calls', async () => {
  const malformed = { turn: 1, reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE', message: 'bad JSON' } } }

  // A user stop that lands as the malformed run finishes: the gate must not
  // start a retry run.
  const stopped = setup()
  const first = stopped.controller.submit({ text: 'fill the form' })
  await stopped.runner.started()
  stopped.runner.toolCall('call-1')
  stopped.runner.toolResult({ callId: 'call-1' })
  stopped.runner.event('turn/end', malformed)
  stopped.runner.interrupt = async () => ({ sessionId: stopped.runner.sessionId, interrupted: false })
  stopped.controller.stop()
  stopped.runner.current.resolve('')
  await first.done
  assert.equal(stopped.runner.runs.length, 1, 'stopRequested suppresses the retry')
  assert.equal(stopped.frames.some(frame => frame.type === 'chat.error'), false)
  assert.equal(stopped.logStore.calls.some(call => call[0] === 'record' && call[2] === 'turn.retry'), false)

  // A companion shutdown likewise suppresses it and ends as stopped.
  const shuttingDown = setup()
  const second = shuttingDown.controller.submit({ text: 'fill the form' })
  await shuttingDown.runner.started()
  shuttingDown.runner.toolCall('call-1')
  shuttingDown.runner.toolResult({ callId: 'call-1' })
  shuttingDown.runner.event('turn/end', malformed)
  shuttingDown.controller.dispose('SIGTERM')
  shuttingDown.runner.current.resolve('')
  await second.done
  assert.equal(shuttingDown.runner.runs.length, 1, 'shutdown suppresses the retry')
  assert.equal(shuttingDown.frames.some(frame => frame.type === 'chat.error'), false)
  assert.equal(shuttingDown.frames.find(frame => frame.type === 'chat.stopped').reason, 'shutdown')
  assert.equal(shuttingDown.logStore.calls.some(call => call[0] === 'record' && call[2] === 'turn.retry'), false)
})

test('a request that failed in transit before any action is rerun once with a continue notice', async () => {
  const transport = { turn: 1, reason: { kind: 'error', error: { code: 'TRANSPORT', message: 'fetch failed: Bearer abcdefghijklmnop sk-or-v1-0123456789abcdef' } } }

  const recovered = setup({ confirmIrreversible: true })
  const first = recovered.controller.submit({ text: 'tell me when it is done' })
  await recovered.runner.started()
  // The prompt reached the session before the request failed.
  recovered.runner.event('user/message', { content: [{ type: 'text', text: 'tell me when it is done' }] })
  recovered.runner.event('turn/end', transport)
  recovered.runner.current.resolve('')
  await new Promise(resolve => setImmediate(resolve))
  await recovered.runner.started()
  assert.equal(recovered.runner.runs.length, 2, 'one automatic rerun')
  assert.match(recovered.runner.runs[1][0].text, /Automatic notice, not a new request: the model request .* failed before any reply/)
  const retry = recovered.logStore.calls.find(call => call[0] === 'record' && call[2] === 'turn.retry')
  assert.equal(retry[3].code, 'TRANSPORT')
  assert.equal(retry[3].resend, false)
  assert.doesNotMatch(retry[3].message, /abcdefghijklmnop|0123456789abcdef/, 'credential-shaped text is masked in the log')
  recovered.runner.event('turn/end', { turn: 2, reason: { kind: 'completed' } })
  recovered.runner.current.resolve('DONE: it finished')
  await first.done
  assert.equal(recovered.frames.find(frame => frame.type === 'chat.done').text, 'DONE: it finished')
  assert.equal(recovered.frames.some(frame => frame.type === 'chat.error'), false)

  // Failing twice ends as a request failure, not as an unusable reply.
  const dead = setup()
  const second = dead.controller.submit({ text: 'tell me when it is done' })
  await dead.runner.started()
  dead.runner.event('turn/end', transport)
  dead.runner.current.resolve('')
  await new Promise(resolve => setImmediate(resolve))
  await dead.runner.started()
  dead.runner.event('turn/end', transport)
  dead.runner.current.resolve('')
  await second.done
  assert.equal(dead.runner.runs.length, 2, 'never more than one rerun')
  assert.equal(dead.frames.find(frame => frame.type === 'chat.error').message, 'The model request failed (TRANSPORT), so nothing was done. Send the request again.')

  // After an action already ran, never rerun.
  const acted = setup()
  const third = acted.controller.submit({ text: 'tell me when it is done' })
  await acted.runner.started()
  acted.runner.toolCall('call-1')
  acted.runner.toolResult({ callId: 'call-1' })
  acted.runner.event('turn/end', transport)
  acted.runner.current.resolve('')
  await third.done
  assert.equal(acted.runner.runs.length, 1)
  assert.equal(acted.frames.find(frame => frame.type === 'chat.error').message, 'The model request failed (TRANSPORT) after 1 action. Check the page before sending the request again.')
})

test('a model-switch compaction failure before the prompt was committed resends the prompt itself once', async () => {
  const switchFailed = { turn: 1, reason: { kind: 'error', error: { code: 'MODEL_SWITCH_COMPACTION_FAILED', message: 'Cannot switch to openrouter/model-y: context compaction failed' } } }
  const { controller, runner, frames, logStore } = setup()
  const turn = controller.submit({ text: 'yo' })
  await runner.started()
  // No user/message event: the runtime failed while preparing the request.
  runner.event('turn/end', switchFailed)
  runner.current.resolve('')
  await new Promise(resolve => setImmediate(resolve))
  await runner.started()
  assert.equal(runner.runs.length, 2)
  assert.deepEqual(runner.runs[1], runner.runs[0], 'the original prompt blocks are sent again, not a notice')
  assert.equal(logStore.calls.find(call => call[0] === 'record' && call[2] === 'turn.retry')[3].resend, true)
  runner.event('turn/end', switchFailed)
  runner.current.resolve('')
  await turn.done
  assert.equal(runner.runs.length, 2)
  assert.equal(frames.find(frame => frame.type === 'chat.error').message, 'The model request failed (MODEL_SWITCH_COMPACTION_FAILED), so nothing was done. Send the request again.')
  assert.ok(logStore.calls.some(call => call[0] === 'record' && call[2] === 'turn.runtime_error' && /context compaction failed/.test(call[3].message)))
})

test('a turn interrupted by the companion shutting down ends as stopped, not as a runtime crash', async () => {
  const { controller, runner, frames, logStore, observed } = setup()
  const turn = controller.submit({ text: 'get started on the mcq' })
  await runner.started()
  controller.dispose('SIGTERM')
  runner.current.reject(new Error('dsh profile "sdk-minimal": DeepSeek Harness runtime exited\nexit code: 0'))
  await turn.done
  assert.equal(frames.some(frame => frame.type === 'chat.error'), false)
  const stopped = frames.find(frame => frame.type === 'chat.stopped')
  assert.equal(stopped.reason, 'shutdown')
  assert.match(stopped.message, /The companion shut down \(SIGTERM\) during this turn/)
  const end = logStore.calls.find(call => call[0] === 'turnEnd')
  assert.equal(end[2].aborted, true)
  assert.equal(end[2].reason, 'shutdown')
  assert.equal(observed.at(-1)[1].outcome, 'stopped')
  // Disposing with no turn running changes nothing for later turns.
  const idle = setup()
  idle.controller.dispose('SIGINT')
  assert.equal(idle.controller.shutdownSignal, undefined)
})

test('other runtime errors are not rerun', async () => {
  const { controller, runner, frames } = setup()
  const turn = controller.submit({ text: 'hi' })
  await runner.started()
  runner.event('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'QUOTA', message: 'out of credits' } } })
  runner.current.resolve('')
  await turn.done
  assert.equal(runner.runs.length, 1)
  assert.equal(frames.find(frame => frame.type === 'chat.error').message, 'The model request failed (QUOTA), so nothing was done. Send the request again.')
})

test('the executor backstop is on for denied and ordinary turns of the setting, and never when it is off', async () => {
  const on = setup({ confirmIrreversible: true })
  const asked = on.controller.submit({ text: 'submit it' })
  on.controller.noteActivity({ kind: 'confirm-request', turnId: asked.turnId, action: 'Submit', target: 'Submit button' })
  on.runner.current.resolve('waiting')
  await asked.done
  const denied = on.controller.submit({ text: '', confirm: 'deny' })
  assert.deepEqual(on.bridge.turnGuards.at(-1), { id: denied.turnId, confirmGuard: true })
  on.runner.current.resolve('DONE: not submitted')
  await denied.done

  const off = setup()
  const plain = off.controller.submit({ text: 'submit it' })
  assert.deepEqual(off.bridge.turnGuards.at(-1), { id: plain.turnId, confirmGuard: false })
  off.runner.current.resolve('done')
  await plain.done
})

/* ------------------------------------------------------------------ */
/* M1: the shared companion-owned marathon switch (§3.1)               */
/* ------------------------------------------------------------------ */

test('setMarathon toggles both directions, publishes marathon.state, and is accepted in any turn state', async () => {
  const { controller, runner, frames } = setup()
  assert.deepEqual(controller.marathonState(), { enabled: false, sessionId: null, since: null, origin: null, plan: null })

  const on = controller.setMarathon({ enabled: true, origin: 'remote' })
  assert.equal(on.ok, true)
  assert.equal(on.enabled, true)
  assert.equal(on.sessionId, 'session-1')
  const stateFrame = frames.find(frame => frame.type === 'marathon.state')
  assert.equal(stateFrame.v, 1)
  assert.equal(stateFrame.enabled, true)
  assert.equal(stateFrame.origin, 'remote')
  assert.equal(stateFrame.sessionId, 'session-1')
  assert.equal(typeof stateFrame.since, 'string')
  assert.equal(stateFrame.plan, null)
  assert.deepEqual(stateFrame.watcher, { active: false, checks: 0, lastCheckAt: null, lastVerdict: null })

  // Accepted while a turn runs: the switch flips, the running turn is untouched.
  const turn = controller.submit({ text: 'long task' })
  await runner.started()
  const midTurn = controller.setMarathon({ enabled: false, origin: 'ui' })
  assert.equal(midTurn.ok, true)
  assert.equal(controller.running, true)
  assert.deepEqual(controller.marathonState(), { enabled: false, sessionId: null, since: null, origin: null, plan: null })
  // And while stopping.
  controller.stop()
  assert.equal(controller.setMarathon({ enabled: true, origin: 'ui' }).ok, true)
  await turn.done

  // Idempotent re-set publishes nothing new.
  const count = frames.filter(frame => frame.type === 'marathon.state').length
  assert.equal(controller.setMarathon({ enabled: true, origin: 'remote' }).changed, false)
  assert.equal(frames.filter(frame => frame.type === 'marathon.state').length, count)

  // Non-boolean fails closed without a publication.
  const bad = controller.setMarathon({ enabled: 'yes' })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'INVALID_MARATHON')
  assert.equal(frames.filter(frame => frame.type === 'marathon.state').length, count)
})

test('with marathon on, every turn arms without planMode and chat.done carries both flags', async () => {
  const { controller, runner, bridge, frames, observed } = setup()
  controller.setMarathon({ enabled: true, origin: 'ui' })
  const first = controller.submit({ text: 'step one' })
  assert.deepEqual(bridge.turnModes[0], { id: first.turnId, planMode: true })
  assert.equal(observed[0][1].planMode, true)
  assert.equal(observed[0][1].marathon, true)
  assert.match(runner.runs[0][0].text, /<marathon_mode>/)
  runner.current.resolve('DONE: one')
  await first.done
  const firstDone = frames.find(frame => frame.type === 'chat.done')
  assert.equal(firstDone.planMode, true)
  assert.equal(firstDone.marathon, true)

  // Sticky: the next turn arms too, with no per-message flag anywhere.
  const second = controller.submit({ text: 'step two' })
  assert.deepEqual(bridge.turnModes.at(-1), { id: second.turnId, planMode: true })
  assert.match(runner.runs[1][0].text, /<marathon_mode>/)
  runner.current.resolve('DONE: two')
  await second.done

  // Off: ordinary turns again.
  controller.setMarathon({ enabled: false, origin: 'ui' })
  const third = controller.submit({ text: 'quick question' })
  assert.deepEqual(bridge.turnModes.at(-1), { id: third.turnId, planMode: false })
  assert.doesNotMatch(runner.runs[2][0].text, /<marathon_mode>/)
  runner.current.resolve('42')
  await third.done
  const thirdDone = frames.filter(frame => frame.type === 'chat.done').at(-1)
  assert.equal(thirdDone.planMode, false)
  assert.equal(thirdDone.marathon, false)
})

test('legacy planMode:true first turns marathon on with the sender origin, then submits', async () => {
  for (const origin of ['ui', 'remote']) {
    const { controller, runner, bridge, frames } = setup()
    const turn = controller.submit({ text: 'old client task', origin, planMode: true })
    assert.equal(turn.ok, true)
    assert.equal(controller.marathonState().enabled, true)
    assert.equal(controller.marathonState().origin, origin)
    assert.deepEqual(bridge.turnModes[0], { id: turn.turnId, planMode: true })
    assert.match(runner.runs[0][0].text, /<marathon_mode>/)
    if (origin === 'remote') {
      const user = frames.find(frame => frame.type === 'chat.user')
      assert.equal(user.marathon, true)
      const types = frames.map(frame => frame.type)
      assert.ok(types.indexOf('marathon.state') < types.indexOf('chat.user'))
    }
    runner.current.resolve('done')
    await turn.done
    const done = frames.find(frame => frame.type === 'chat.done')
    assert.equal(done.planMode, true)
    assert.equal(done.marathon, true)
    const types = frames.map(frame => frame.type)
    assert.ok(types.indexOf('marathon.state') < types.indexOf('chat.done'), 'the switch lights before the turn ends')
    // The switch stays on for the next turn (sticky, not one-shot).
    const next = controller.submit({ text: 'follow-up', origin })
    assert.deepEqual(bridge.turnModes.at(-1), { id: next.turnId, planMode: true })
    runner.current.resolve('done again')
    await next.done
  }
})

test('a legacy planMode steer arms the shared switch when the steered turn begins', async () => {
  const { controller, runner } = setup()
  const first = controller.submit({ text: 'long task', origin: 'ui' })
  await runner.started()
  const steer = controller.submit({ text: 'plan the rest', origin: 'remote', planMode: true, steer: true })
  assert.equal(steer.steered, true)
  // The running turn was unarmed and stays unarmed; the queued legacy flag
  // flips the switch when the steered turn actually begins (§3.1).
  assert.equal(controller.marathonState().enabled, false)
  await first.done
  assert.equal(controller.marathonState().enabled, true)
  assert.equal(controller.marathonState().origin, 'remote')
  await runner.started()
  assert.match(runner.runs[1][0].text, /<marathon_mode>/)
  runner.current.resolve('done')
  await steer.done
})

test('mid-turn toggles never re-arm the running turn; the next turn picks the new state up', async () => {
  const { controller, runner, bridge } = setup()
  // On while running: the running turn stays unarmed, the next one arms.
  const plain = controller.submit({ text: 'ordinary task' })
  await runner.started()
  assert.deepEqual(bridge.turnModes[0], { id: plain.turnId, planMode: false })
  controller.setMarathon({ enabled: true, origin: 'remote' })
  assert.deepEqual(bridge.turnModes.at(-1), { id: plain.turnId, planMode: false }, 'no plan.mode re-sync mid-turn')
  assert.doesNotMatch(runner.runs[0][0].text, /<marathon_mode>/)
  runner.current.resolve('done')
  await plain.done
  const armed = controller.submit({ text: 'next task' })
  assert.deepEqual(bridge.turnModes.at(-1), { id: armed.turnId, planMode: true })
  runner.current.resolve('done')
  await armed.done

  // Off while running: the running turn keeps browser_plan until it ends.
  const planned = controller.submit({ text: 'planned task' })
  await runner.started()
  assert.deepEqual(bridge.turnModes.at(-1), { id: planned.turnId, planMode: true })
  controller.setMarathon({ enabled: false, origin: 'ui' })
  assert.deepEqual(bridge.turnModes.at(-1), { id: planned.turnId, planMode: true }, 'the running turn keeps its modes')
  runner.current.resolve('done')
  await planned.done
  const after = controller.submit({ text: 'after off' })
  assert.deepEqual(bridge.turnModes.at(-1), { id: after.turnId, planMode: false })
  runner.current.resolve('done')
  await after.done
})

test('new chat and a real chat switch reset marathon to off; resume-to-same-session keeps it', async () => {
  const { controller, runner, frames } = setup()
  controller.setMarathon({ enabled: true, origin: 'ui' })
  await controller.newChat()
  assert.equal(controller.marathonState().enabled, false)
  const offFrame = frames.filter(frame => frame.type === 'marathon.state').at(-1)
  assert.equal(offFrame.enabled, false)
  assert.ok(frames.indexOf(offFrame) < frames.findIndex(frame => frame.type === 'chat.session' && frame.sessionId === 'session-2'))

  // Resume to the SAME session is not a chat switch: the state survives.
  controller.setMarathon({ enabled: true, origin: 'remote' })
  assert.deepEqual(await controller.resumeChat('session-2'), { ok: true, sessionId: 'session-2', already: true })
  assert.equal(controller.marathonState().enabled, true)

  // A real switch to another saved chat resets off.
  await controller.resumeChat('session-old')
  assert.equal(controller.marathonState().enabled, false)
  assert.equal(frames.filter(frame => frame.type === 'marathon.state').at(-1).enabled, false)

  // A failed resume keeps the current session and the switch.
  controller.setMarathon({ enabled: true, origin: 'ui' })
  runner.unresumable = new Set(['session-gone'])
  assert.equal((await controller.resumeChat('session-gone')).ok, false)
  assert.equal(controller.marathonState().enabled, true)
})

test('a fresh controller (companion restart) starts with marathon off — fail-safe', () => {
  const first = setup()
  first.controller.setMarathon({ enabled: true, origin: 'ui' })
  const restarted = setup()
  assert.equal(restarted.controller.marathonState().enabled, false)
  assert.deepEqual(restarted.controller.marathonState(), { enabled: false, sessionId: null, since: null, origin: null, plan: null })
})

/* ------------------------------------------------------------------ */
/* M2: plan carry-over (§3.2)                                          */
/* ------------------------------------------------------------------ */

const CARRIED_ITEMS = [
  { content: 'Step one', status: 'completed' },
  { content: 'Step two', status: 'in_progress' },
  { content: 'Step three', status: 'pending' },
]

test('plan activities become the carried snapshot; the next turn seeds from it', async () => {
  const { controller, runner, bridge, frames } = setup()
  controller.setMarathon({ enabled: true, origin: 'ui' })
  const first = controller.submit({ text: 'long task' })
  await runner.started()
  assert.equal(bridge.turnSeeds[0].seed, null, 'the first turn has nothing to carry')
  assert.doesNotMatch(runner.runs[0][0].text, /Carried plan/)
  controller.noteActivity({ kind: 'plan', turnId: first.turnId, revision: 1, items: CARRIED_ITEMS, awaitingUser: false })
  // Malformed plan frames are ignored, never stored.
  controller.noteActivity({ kind: 'plan', turnId: first.turnId, revision: 'one', items: CARRIED_ITEMS })
  controller.noteActivity({ kind: 'plan', turnId: first.turnId, revision: 2, items: [{ content: 'x', status: 'done' }] })
  controller.noteActivity({ kind: 'plan', turnId: 'turn-old', revision: 9, items: CARRIED_ITEMS })
  runner.current.resolve('PARTIAL — two items remain')
  await first.done

  const plan = controller.marathonState().plan
  assert.ok(plan, 'open items keep the snapshot')
  assert.equal(plan.revision, 1)
  assert.deepEqual(plan.items, CARRIED_ITEMS)
  assert.equal(plan.turnId, first.turnId)
  assert.equal(typeof plan.updatedAt, 'string')
  const stateFrame = frames.filter(frame => frame.type === 'marathon.state').at(-1)
  assert.deepEqual(stateFrame.plan, plan, 'clients see the carried plan')

  const second = controller.submit({ text: 'continue' })
  assert.deepEqual(bridge.turnSeeds.at(-1).seed, { revision: 1, items: CARRIED_ITEMS })
  assert.match(runner.runs[1][0].text, /Carried plan, revision 1 \(2 open\)/)
  assert.match(runner.runs[1][0].text, /use expected_revision:1/)
  runner.current.resolve('DONE — all steps complete')
  await second.done
  // No plan activity this turn: the carried snapshot survives untouched.
  assert.deepEqual(controller.marathonState().plan, plan)
})

test('a fully completed plan is dropped at turn end; marathon off never carries', async () => {
  const { controller, runner } = setup()
  controller.setMarathon({ enabled: true, origin: 'ui' })
  const first = controller.submit({ text: 'task' })
  await runner.started()
  controller.noteActivity({ kind: 'plan', turnId: first.turnId, revision: 2, items: [{ content: 'Only step', status: 'completed' }] })
  runner.current.resolve('DONE')
  await first.done
  assert.equal(controller.marathonState().plan, null, 'no open items → dropped')

  // With the switch off, plan activities never become a carried plan.
  controller.setMarathon({ enabled: false, origin: 'ui' })
  const second = controller.submit({ text: 'ordinary task', planMode: false })
  await runner.started()
  controller.noteActivity({ kind: 'plan', turnId: second.turnId, revision: 1, items: CARRIED_ITEMS })
  runner.current.resolve('done')
  await second.done
  assert.equal(controller.marathonState().enabled, false)
  assert.equal(controller.marathonState().plan, null)
})

test('the MALFORMED_RESPONSE rerun re-arms with the CURRENT snapshot, not the turn-start one', async () => {
  const { controller, runner, bridge } = setup()
  controller.setMarathon({ enabled: true, origin: 'ui' })
  // Carry a revision-1 plan into this turn.
  const warm = controller.submit({ text: 'warm-up' })
  await runner.started()
  controller.noteActivity({ kind: 'plan', turnId: warm.turnId, revision: 1, items: CARRIED_ITEMS })
  runner.current.resolve('PARTIAL')
  await warm.done

  const turn = controller.submit({ text: 'continue the work' })
  await runner.started()
  assert.deepEqual(bridge.turnSeeds.at(-1).seed, { revision: 1, items: CARRIED_ITEMS })
  // The turn advances the plan to revision 3 before the malformed ending.
  controller.noteActivity({ kind: 'plan', turnId: turn.turnId, revision: 3, items: [{ content: 'Step two', status: 'in_progress' }, { content: 'Step three', status: 'pending' }] })
  runner.event('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE', message: 'bad JSON' } } })
  runner.current.resolve('')
  await new Promise(resolve => setImmediate(resolve))
  await runner.started()
  assert.equal(runner.runs.length, 3)
  assert.deepEqual(bridge.turnSeeds.at(-1).seed, { revision: 3, items: [{ content: 'Step two', status: 'in_progress' }, { content: 'Step three', status: 'pending' }] }, 'the rerun seeds the latest snapshot')
  assert.match(runner.runs[2][0].text, /Carried plan, revision 3 \(2 open\)/)
  assert.match(runner.runs[2][0].text, /Automatic notice, not a new request/)
  runner.event('turn/end', { turn: 2, reason: { kind: 'completed' } })
  runner.current.resolve('DONE')
  await turn.done
  assert.equal(controller.marathonState().plan.revision, 3)
})

test('a steered turn inherits the stopped turn’s plan snapshot', async () => {
  const { controller, runner, bridge } = setup()
  controller.setMarathon({ enabled: true, origin: 'ui' })
  const first = controller.submit({ text: 'long task' })
  await runner.started()
  controller.noteActivity({ kind: 'plan', turnId: first.turnId, revision: 3, items: CARRIED_ITEMS })
  const steer = controller.submit({ text: 'go left instead', steer: true })
  assert.equal(steer.steered, true)
  await first.done
  await runner.started()
  assert.deepEqual(bridge.turnSeeds.at(-1).seed, { revision: 3, items: CARRIED_ITEMS })
  assert.match(runner.runs[1][0].text, /Carried plan, revision 3/)
  assert.match(runner.runs[1][0].text, /go left instead/)
  runner.current.resolve('went left')
  await steer.done
})

test('a new chat drops the carried plan with the switch', async () => {
  const { controller, runner, frames } = setup()
  controller.setMarathon({ enabled: true, origin: 'ui' })
  const turn = controller.submit({ text: 'task' })
  await runner.started()
  controller.noteActivity({ kind: 'plan', turnId: turn.turnId, revision: 2, items: CARRIED_ITEMS })
  runner.current.resolve('PARTIAL')
  await turn.done
  assert.ok(controller.marathonState().plan)
  await controller.newChat()
  assert.equal(controller.marathonState().plan, null)
  assert.equal(controller.marathonState().enabled, false)
  assert.equal(frames.filter(frame => frame.type === 'marathon.state').at(-1).plan, null)
})

/* ------------------------------------------------------------------ */
/* M3: the deterministic watcher wired into the controller             */
/* ------------------------------------------------------------------ */

function watchClock() {
  let now = 0
  return {
    advance: ms => { now += ms },
    options: { now: () => now, wallNow: () => 1_700_000_000_000 + now, setTimer: () => 0, clearTimer: () => {} },
  }
}

test('a hanging tool call on a marathon turn alerts TOOL_HANG and rides the watch summary', async () => {
  const clock = watchClock()
  const { controller, runner, frames } = setup({ watch: clock.options })
  controller.setMarathon({ enabled: true, origin: 'ui' })
  const turn = controller.submit({ text: 'long task' })
  await runner.started()
  // A tool call that never returns (the provider emitted the call, no result).
  runner.event('tool/call', { callId: 'hang-1', name: 'browser_wait_for', arguments: '{}' })
  clock.advance(240_000)
  controller.watcher.tick()
  const alert = frames.find(frame => frame.type === 'chat.watch' && frame.state === 'open')
  assert.ok(alert, 'a TOOL_HANG alert was published')
  assert.equal(alert.kind, 'TOOL_HANG')
  assert.equal(alert.source, 'heuristic')
  assert.equal(controller.watchState().open.kind, 'TOOL_HANG')
  // The turn finishes; the summary is additive on chat.done and never changes ok.
  runner.toolResult({ callId: 'hang-1', text: 'waited' })
  runner.current.resolve('DONE — finished')
  await turn.done
  const done = frames.find(frame => frame.type === 'chat.done')
  assert.deepEqual(done.watch, { checks: 1, alerts: 1, usage: 0 })
  assert.equal(done.label, 'done')
  assert.equal(controller.watchState().open, null)
})

test('EXECUTOR_DOWN alerts when the panel socket drops mid-marathon-turn', async () => {
  const clock = watchClock()
  const { controller, runner, frames } = setup({ watch: clock.options })
  controller.setMarathon({ enabled: true, origin: 'ui' })
  const turn = controller.submit({ text: 'long task' })
  await runner.started()
  controller.setConnectivity({ uiConnected: false, toolsConnected: true })
  clock.advance(120_000)
  controller.watcher.tick()
  const alert = frames.find(frame => frame.type === 'chat.watch' && frame.state === 'open')
  assert.equal(alert?.kind, 'EXECUTOR_DOWN')
  controller.setConnectivity({ uiConnected: true, toolsConnected: true })
  runner.current.resolve('done')
  await turn.done
})

test('W2: a non-marathon turn also watches for hangs and closes alerts on end without ended-incomplete', async () => {
  const clock = watchClock()
  const { controller, runner, frames } = setup({ watch: clock.options })
  const turn = controller.submit({ text: 'quick task' })
  await runner.started()
  runner.event('tool/call', { callId: 'hang-1', name: 'browser_wait_for', arguments: '{}' })
  clock.advance(180_000)
  const assessment = controller.watcher.tick()
  assert.equal(assessment.level, 'hard')
  assert.equal(frames.filter(frame => frame.type === 'chat.watch' && frame.kind === 'TOOL_HANG' && frame.state === 'open').length, 1)
  runner.toolResult({ callId: 'hang-1' })
  runner.current.resolve('done')
  await turn.done
  assert.equal(frames.filter(frame => frame.type === 'chat.watch' && frame.kind === 'ended-incomplete').length, 0)
  assert.deepEqual(frames.find(frame => frame.type === 'chat.done').watch, { checks: 1, alerts: 1, usage: 0 })
  assert.equal(controller.watchState().open, null)
})

test('a marathon turn ending unfinished emits ended-incomplete; a clean one does not', async () => {
  const clock = watchClock()
  const { controller, runner, frames } = setup({ watch: clock.options })
  controller.setMarathon({ enabled: true, origin: 'ui' })
  const turn = controller.submit({ text: 'long task' })
  await runner.started()
  controller.noteActivity({ kind: 'turn-outcome', turn: 1, planOutcome: 'unfinished', planRevision: 2 })
  runner.current.resolve('PARTIAL — items remain')
  await turn.done
  const ended = frames.filter(frame => frame.type === 'chat.watch' && frame.kind === 'ended-incomplete')
  assert.equal(ended.length, 1)
  assert.equal(ended[0].state, 'open')

  const clean = setup({ watch: watchClock().options })
  clean.controller.setMarathon({ enabled: true, origin: 'ui' })
  const turn2 = clean.controller.submit({ text: 'task' })
  await clean.runner.started()
  clean.controller.noteActivity({ kind: 'turn-outcome', turn: 1, planOutcome: 'reported-complete', planRevision: 1 })
  clean.runner.current.resolve('DONE — all complete')
  await turn2.done
  assert.equal(clean.frames.filter(frame => frame.type === 'chat.watch' && frame.kind === 'ended-incomplete').length, 0)
})

test('watchAck dismisses the open alert through the controller', async () => {
  const clock = watchClock()
  const { controller, runner, frames } = setup({ watch: clock.options })
  controller.setMarathon({ enabled: true, origin: 'ui' })
  const turn = controller.submit({ text: 'long task' })
  await runner.started()
  runner.event('tool/call', { callId: 'hang-1', name: 'browser_wait_for', arguments: '{}' })
  clock.advance(240_000)
  controller.watcher.tick()
  const id = controller.watchState().open.id
  assert.deepEqual(controller.watchAck(id), { ok: true })
  assert.equal(controller.watchState().open, null)
  assert.ok(frames.some(frame => frame.type === 'chat.watch' && frame.state === 'dismissed'))
  assert.equal(controller.watchAck('nope').code, 'WATCH_NOT_FOUND')
  runner.toolResult({ callId: 'hang-1' })
  runner.current.resolve('done')
  await turn.done
})

test('M3 fix: live activities via noteActivity reach the ledger (plan/text/reasoning/model-start)', async () => {
  const clock = watchClock()
  const { controller, runner } = setup({ watch: clock.options })
  controller.setMarathon({ enabled: true, origin: 'ui' })
  const turn = controller.submit({ text: 'long task' })
  await runner.started()
  // These arrive through the provider onActivity path, NOT publish.
  controller.noteActivity({ kind: 'plan', turnId: turn.turnId, revision: 1, items: [{ content: 'Fill the form', status: 'in_progress' }] })
  controller.noteActivity({ kind: 'text', turnId: turn.turnId, text: 'working on it' })
  controller.noteActivity({ kind: 'reasoning', turnId: turn.turnId, text: 'thinking hard' })
  controller.noteActivity({ kind: 'model-start', turnId: turn.turnId })
  const snap = controller.ledger.snapshot()
  assert.equal(snap.plan?.revision, 1, 'the plan reached the ledger via noteActivity')
  assert.equal(snap.plan.items[0].content, 'Fill the form')
  assert.match(snap.assistantTail, /working on it/)
  assert.match(snap.reasoningTail, /thinking hard/)
  assert.notEqual(snap.lastModelDeltaAt, null, 'model-start/text/reasoning bump the model-delta timestamp')
  // A stale-turn activity is still ignored by the guard.
  controller.noteActivity({ kind: 'plan', turnId: 'turn-old', revision: 9, items: [{ content: 'x', status: 'pending' }] })
  assert.equal(controller.ledger.snapshot().plan.revision, 1)
  runner.current.resolve('done')
  await turn.done
})

test('M3 fix: PLAN_STALLED is reachable live via the activity path (plan via noteActivity)', async () => {
  const clock = watchClock()
  const { controller, runner } = setup({ watch: clock.options })
  controller.setMarathon({ enabled: true, origin: 'ui' })
  const turn = controller.submit({ text: 'long task' })
  await runner.started()
  // The plan arrives via noteActivity (the live path); without the fix the
  // ledger would have no plan and PLAN_STALLED could never fire.
  controller.noteActivity({ kind: 'plan', turnId: turn.turnId, revision: 1, items: [{ content: 'Step', status: 'in_progress' }] })
  // 25 successful mutations via the runner (publish path), distinct args.
  for (let i = 0; i < 25; i += 1) {
    runner.toolCall(`p${i}`, 'browser_click', JSON.stringify({ label: i }))
    runner.toolResult({ callId: `p${i}` })
  }
  clock.advance(1_000)
  const assessment = assess(controller.ledger.snapshot(), clock.options.now())
  assert.ok(assessment.signals.some(signal => signal.kind === 'PLAN_STALLED' && signal.level === 'suspect'),
    `PLAN_STALLED must fire via activities: ${JSON.stringify(assessment.signals)}`)
  // A plan revision (via noteActivity) resets the stall counter.
  controller.noteActivity({ kind: 'plan', turnId: turn.turnId, revision: 2, items: [{ content: 'Step', status: 'in_progress' }] })
  assert.ok(!assess(controller.ledger.snapshot(), clock.options.now()).signals.some(signal => signal.kind === 'PLAN_STALLED'))
  runner.current.resolve('done')
  await turn.done
})

test('M3 fix: turnEnded ending info drives pushTypeForTurn to watch for an unfinished marathon turn (real wiring)', async () => {
  const clock = watchClock()
  const { controller, runner, observed } = setup({ watch: clock.options })
  controller.setMarathon({ enabled: true, origin: 'ui' })
  const turn = controller.submit({ text: 'long task' })
  await runner.started()
  controller.noteActivity({ kind: 'turn-outcome', turnId: turn.turnId, turn: 1, planOutcome: 'unfinished', planRevision: 2 })
  runner.current.resolve('PARTIAL — items remain')
  await turn.done
  const endInfo = observed.find(([kind]) => kind === 'end')[1]
  assert.equal(endInfo.marathon, true)
  assert.equal(endInfo.endedIncomplete, true, 'the authoritative watcher decision is carried')
  assert.equal(endInfo.planOutcome, 'unfinished')
  assert.equal(pushTypeForTurn(endInfo), 'watch', 'the real controller→push wiring yields a watch push')
  // The chat.done watch summary keeps its {checks,alerts,usage} shape.
  assert.deepEqual(Object.keys(endInfo).filter(k => k === 'watch'), [], 'ending info has no watch blob; summary rides chat.done')
})

test('M3 fix: a clean marathon turn pushes done; a non-marathon turn pushes done', async () => {
  const clock = watchClock()
  const clean = setup({ watch: clock.options })
  clean.controller.setMarathon({ enabled: true, origin: 'ui' })
  const turn = clean.controller.submit({ text: 'task' })
  await clean.runner.started()
  clean.controller.noteActivity({ kind: 'turn-outcome', turn: 1, planOutcome: 'reported-complete', planRevision: 1 })
  clean.runner.current.resolve('DONE — all complete')
  await turn.done
  const cleanEnd = clean.observed.find(([kind]) => kind === 'end')[1]
  assert.equal(cleanEnd.endedIncomplete, false)
  assert.equal(pushTypeForTurn(cleanEnd), 'done')

  const plain = setup({ watch: watchClock().options })
  const turn2 = plain.controller.submit({ text: 'quick' })
  await plain.runner.started()
  plain.runner.current.resolve('done')
  await turn2.done
  const plainEnd = plain.observed.find(([kind]) => kind === 'end')[1]
  assert.equal(plainEnd.marathon, false)
  assert.equal(pushTypeForTurn(plainEnd), 'done')
})

/* ------------------------------------------------------------------ */
/* V1 alert lifecycle (§3.2): close frames through the controller      */
/* ------------------------------------------------------------------ */

async function startMarathonHang(setupResult, clock) {
  const { controller, runner } = setupResult
  controller.setMarathon({ enabled: true, origin: 'ui' })
  const turn = controller.submit({ text: 'long task' })
  await runner.started()
  runner.event('tool/call', { callId: 'hang-1', name: 'browser_wait_for', arguments: '{}' })
  clock.advance(240_000)
  controller.watcher.tick()
  return turn
}

test('V1: turn end closes the open mid-turn alert; no stale open notice', async () => {
  const clock = watchClock()
  const s = setup({ watch: clock.options })
  const turn = await startMarathonHang(s, clock)
  const alertId = s.controller.watchState().open.id
  s.runner.toolResult({ callId: 'hang-1' })
  s.runner.current.resolve('DONE — finished')
  await turn.done
  const closed = s.frames.find(f => f.type === 'chat.watch' && f.state === 'closed')
  assert.equal(closed.id, alertId)
  assert.equal(closed.reason, 'Turn ended.')
  assert.equal(s.controller.watchState().open, null, 'no stale alert after turn end')
})

test('V1: ended-incomplete is dismissable through the controller (ack 200)', async () => {
  const clock = watchClock()
  const s = setup({ watch: clock.options })
  const turn = await startMarathonHang(s, clock)
  s.controller.noteActivity({ kind: 'turn-outcome', turnId: turn.turnId, turn: 1, planOutcome: 'unfinished', planRevision: 2 })
  s.runner.toolResult({ callId: 'hang-1' })
  s.runner.current.resolve('PARTIAL — items remain')
  await turn.done
  const open = s.controller.watchState().open
  assert.equal(open.kind, 'ended-incomplete')
  assert.deepEqual(s.controller.watchAck(open.id), { ok: true })
  assert.equal(s.controller.watchState().open, null)
  assert.equal(s.controller.watchAck(open.id).code, 'WATCH_NOT_FOUND')
})

test('V1: #begin closes the open ended-incomplete BEFORE the new turn first frame', async () => {
  const clock = watchClock()
  const s = setup({ watch: clock.options })
  const turn = await startMarathonHang(s, clock)
  s.controller.noteActivity({ kind: 'turn-outcome', turnId: turn.turnId, turn: 1, planOutcome: 'unfinished', planRevision: 2 })
  s.runner.toolResult({ callId: 'hang-1' })
  s.runner.current.resolve('PARTIAL — items remain')
  await turn.done
  const endedId = s.controller.watchState().open.id
  assert.equal(s.controller.watchState().open.kind, 'ended-incomplete')
  // Start a new turn; the close frame must precede the new turn's first frame.
  const before = s.frames.length
  const turn2 = s.controller.submit({ text: 'continue' })
  await s.runner.started()
  const newFrames = s.frames.slice(before)
  const closedIdx = newFrames.findIndex(f => f.type === 'chat.watch' && f.state === 'closed')
  const firstTurnFrameIdx = newFrames.findIndex(f => f.type === 'chat.session' || f.type === 'chat.user' || f.type === 'chat.tool_call')
  assert.ok(closedIdx >= 0, 'a close frame was emitted at turn start')
  assert.equal(newFrames[closedIdx].id, endedId)
  assert.equal(newFrames[closedIdx].reason, 'A new turn started.')
  assert.ok(firstTurnFrameIdx === -1 || closedIdx < firstTurnFrameIdx, 'close precedes the new turn first frame')
  assert.equal(s.controller.watchState().open, null, 'amber never carries into the new turn')
  s.runner.current.resolve('done')
  await turn2.done
})

test('V1: marathon off clears the open ended-incomplete notice', async () => {
  const clock = watchClock()
  const s = setup({ watch: clock.options })
  const turn = await startMarathonHang(s, clock)
  s.controller.noteActivity({ kind: 'turn-outcome', turnId: turn.turnId, turn: 1, planOutcome: 'unfinished', planRevision: 2 })
  s.runner.toolResult({ callId: 'hang-1' })
  s.runner.current.resolve('PARTIAL — items remain')
  await turn.done
  const endedId = s.controller.watchState().open.id
  s.controller.setMarathon({ enabled: false, origin: 'ui' })
  assert.equal(s.controller.watchState().open, null)
  assert.equal(s.controller.watchAck(endedId).code, 'WATCH_NOT_FOUND')
})

test('V1: newChat clears the open ended-incomplete notice', async () => {
  const clock = watchClock()
  const s = setup({ watch: clock.options })
  const turn = await startMarathonHang(s, clock)
  s.controller.noteActivity({ kind: 'turn-outcome', turnId: turn.turnId, turn: 1, planOutcome: 'unfinished', planRevision: 2 })
  s.runner.toolResult({ callId: 'hang-1' })
  s.runner.current.resolve('PARTIAL — items remain')
  await turn.done
  assert.equal(s.controller.watchState().open.kind, 'ended-incomplete')
  await s.controller.newChat()
  assert.equal(s.controller.watchState().open, null)
})

test('Diary turn-start injection, mid-turn sync, post-run suggestion accept/dismiss, and new-turn abort/clear', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'crazyagent-sc-diary-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const diaryStore = new DiaryStore({ file: join(dir, 'diary.json') })
  diaryStore.create({ scope: 'global', title: 'Verification codes', content: 'Go to my Gmail tab instead of asking me.' })
  diaryStore.create({ scope: 'site', sites: ['kimi.ai'], title: 'Kimi login', content: 'Use alice@gmail.com.' })

  const runner = new FakeRunner()
  const uiFrames = []
  const syncedContexts = []
  const bridge = fakeBridge()
  bridge.sendToUi = frame => { uiFrames.push(frame); return true }
  bridge.syncDiaryContext = ctx => { syncedContexts.push(ctx); return true }
  bridge.requestUi = async command => {
    bridge.requests.push(command)
    return { tab: { id: 1, title: 'Kimi', url: 'https://chat.kimi.ai/' }, view: 'compact', screenshotSkipped: true }
  }

  let suggestCall = 0
  let resolveSlowSuggest = null
  const diarySuggester = createDiarySuggester({
    getApiKey: () => 'sk-test',
    getBaseUrl: () => 'https://openrouter.ai/api/v1',
    getModel: () => ({ id: 'anthropic/claude-sonnet-4.5', reasoning: false }),
    fetchImpl: async (_url, init) => {
      suggestCall += 1
      if (suggestCall === 1) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              choices: [{
                finish_reason: 'stop',
                message: {
                  content: JSON.stringify({
                    suggestions: [{
                      action: 'add',
                      replacesId: null,
                      scope: 'site',
                      sites: ['notion.so'],
                      title: 'Notion workspace',
                      content: 'Open the Personal workspace on Notion.',
                      question: 'Save Personal workspace preference for Notion?',
                    }],
                  }),
                },
              }],
            }
          },
        }
      }
      return new Promise((resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        resolveSlowSuggest = resolve
      })
    },
  })

  const frames = []
  const controller = new SessionController({
    bridge,
    getRunner: () => runner,
    logStore: fakeLogStore(),
    autoCapture: true,
    provider: 'openrouter',
    getModelId: () => 'anthropic/claude-sonnet-4.5',
    diaryStore,
    diarySuggester,
    getDiaryAutoSuggest: () => true,
    publish: frame => frames.push(frame),
  })

  // Turn 1: injects matched global + kimi.ai entries into prompt & emits UI-only diary-applied row (never RemoteHub).
  const turn1 = controller.submit({ text: 'Sign in and save my note', origin: 'ui' })
  await runner.started()
  const promptText = runner.runs[0][0].text
  assert.match(promptText, /<user_diary>/)
  assert.match(promptText, /Verification codes/)
  assert.match(promptText, /Kimi login/)
  const firstApplied = uiFrames.find(f => f.type === 'chat.activity' && f.kind === 'diary-applied')
  assert.ok(firstApplied)
  assert.equal(firstApplied.scope, 'site')
  assert.equal(firstApplied.host, 'chat.kimi.ai')
  assert.deepEqual(firstApplied.titles, ['Kimi login'])
  assert.equal(frames.some(f => f.kind === 'diary-applied'), false, 'diary-applied does not leak into RemoteHub publish stream')
  assert.equal(syncedContexts.at(-1).entries.length, 1)
  assert.equal(syncedContexts.at(-1).deliveredIds.length, 2)

  runner.toolCall('c1', 'browser_navigate', { url: 'https://notion.so/' })
  runner.toolResult({ callId: 'c1', text: 'tab 1 "Notion" https://notion.so/work' })
  runner.current.resolve('DONE — opened Personal workspace.')
  await turn1.done

  // Wait briefly for non-blocking post-run suggestion frame.
  for (let i = 0; i < 40; i += 1) {
    if (uiFrames.some(f => f.type === 'diary.suggestions' && f.suggestions.length > 0)) break
    await new Promise(r => setTimeout(r, 10))
  }
  const sugFrame = uiFrames.find(f => f.type === 'diary.suggestions' && f.suggestions.length > 0)
  assert.ok(sugFrame)
  const sugId = sugFrame.suggestions[0].id
  assert.equal(controller.diarySuggestionsState().length, 1)

  // Accept suggestion -> creates entry, syncs tools, clears pending, rejects duplicate click.
  const accepted = controller.acceptDiarySuggestion(sugId, { title: 'Notion personal workspace' })
  assert.equal(accepted.ok, true)
  assert.equal(accepted.entry.title, 'Notion personal workspace')
  assert.equal(accepted.suggestions.length, 0)
  assert.equal(controller.acceptDiarySuggestion(sugId).code, 'NOT_FOUND')
  assert.equal(syncedContexts.at(-1).entries.length, 2)

  // Turn 2 triggers slow suggestion; starting Turn 3 aborts it cleanly without emitting stale suggestions.
  const turn2 = controller.submit({ text: 'Check another page on example.com', origin: 'ui' })
  await runner.started()
  runner.current.resolve('DONE')
  await turn2.done
  await new Promise(r => setTimeout(r, 20))
  const beforeCount = uiFrames.filter(f => f.type === 'diary.suggestions').length
  const turn3 = controller.submit({ text: 'New task', origin: 'ui' })
  await runner.started()
  resolveSlowSuggest?.({ ok: true, status: 200, async json() { return { choices: [{ finish_reason: 'stop', message: { content: '{"suggestions":[]}' } }] } } })
  runner.current.resolve('DONE')
  await turn3.done
  await new Promise(r => setTimeout(r, 20))
  const afterSugs = uiFrames.filter(f => f.type === 'diary.suggestions').slice(beforeCount)
  assert.equal(afterSugs.every(f => f.suggestions.length === 0), true)

  // Dismissing a suggestion suppresses it in DiaryStore.
  controller.pendingDiarySuggestions = [{
    id: 'sug-dismiss',
    action: 'add',
    replacesId: null,
    scope: 'global',
    sites: [],
    title: 'Tone',
    content: 'Keep answers short.',
    question: 'Save tone?',
  }]
  const dismissed = controller.dismissDiarySuggestion('sug-dismiss')
  assert.equal(dismissed.ok, true)
  assert.equal(diaryStore.isSuppressed({ scope: 'global', sites: [], content: 'Keep answers short.' }), true)

  // A turn with only global diary entries injects <user_diary> for the model but emits zero diary-applied UI pills.
  const prevUiRequest = bridge.requestUi
  bridge.requestUi = async command => {
    bridge.requests.push(command)
    return { tab: { id: 2, title: 'Docs', url: 'https://example.org/' }, view: 'compact', screenshotSkipped: true }
  }
  const appliedBeforeGlobalTurn = uiFrames.filter(f => f.type === 'chat.activity' && f.kind === 'diary-applied').length
  const globalTurn = controller.submit({ text: 'Read page', origin: 'ui' })
  await runner.started()
  const globalPrompt = runner.runs.at(-1)[0].text
  assert.match(globalPrompt, /<user_diary>/)
  assert.match(globalPrompt, /Verification codes/)
  assert.equal(uiFrames.filter(f => f.type === 'chat.activity' && f.kind === 'diary-applied').length, appliedBeforeGlobalTurn)
  runner.current.resolve('DONE')
  await globalTurn.done
  bridge.requestUi = prevUiRequest
})

test('session-pinned rules inject <session_rules>, handle /pin & /unpin locally without calling DSH, and reset on newChat/resumeChat', async () => {
  const { controller, runner, bridge, frames, observed } = setup()
  const uiFrames = []
  bridge.sendToUi = frame => uiFrames.push(frame)

  // Local /pin adds a rule without invoking DSH runner and pushes session_rules.state only to UI.
  const pinRes = controller.submit({ text: '/pin do not click submit', origin: 'ui' })
  assert.equal(pinRes.ok, true)
  await pinRes.done
  assert.equal(runner.runs.length, 0, '/pin must not invoke DSH runner')
  assert.deepEqual(controller.sessionRulesState().map(r => r.text), ['do not click submit'])
  assert.equal(frames.some(f => f.type === 'session_rules.state'), false, 'session_rules.state must never be broadcast to RemoteHub')
  assert.deepEqual(uiFrames.at(-1), {
    v: 1,
    type: 'session_rules.state',
    rules: controller.sessionRulesState(),
  })
  assert.match(frames.findLast(f => f.type === 'chat.done').text, /Pinned for this chat/)
  assert.equal(observed.filter(e => e[0] === 'end').length, 1)

  // Control helper add + remote /pin list work cleanly.
  const added2 = controller.addSessionRule('only prompt kimi')
  assert.equal(added2.ok, true)
  const listRes = controller.submit({ text: '/pin', origin: 'remote', clientMessageId: 'rm-pin-list' })
  assert.equal(listRes.ok, true)
  await listRes.done
  assert.equal(runner.runs.length, 0)
  assert.equal(frames.some(f => f.type === 'chat.user' && f.text === '/pin'), true)
  assert.match(frames.findLast(f => f.type === 'chat.done').text, /1\. do not click submit\n2\. only prompt kimi/)

  // An ordinary turn carries <session_rules> immediately before the prompt.
  const turn = controller.submit({ text: 'go', origin: 'ui' })
  await runner.started()
  const injectedPrompt = runner.runs.at(-1)[0].text
  assert.match(injectedPrompt, /<session_rules>[\s\S]*1\. do not click submit\n2\. only prompt kimi[\s\S]*<\/session_rules>\n\ngo$/)
  runner.current.resolve('DONE')
  await turn.done

  // /unpin 1 removes only rule 1; newChat clears remaining rules and emits empty session_rules.state to UI.
  const unpinOne = controller.submit({ text: '/unpin 1', origin: 'ui' })
  await unpinOne.done
  assert.deepEqual(controller.sessionRulesState().map(r => r.text), ['only prompt kimi'])

  await controller.newChat()
  assert.deepEqual(controller.sessionRulesState(), [])
  assert.deepEqual(uiFrames.at(-1), { v: 1, type: 'session_rules.state', rules: [] })

  // Switching to a different saved session via resumeChat resets session rules too (but no-op resume does not).
  controller.addSessionRule('stay on target')
  await controller.resumeChat(runner.sessionId)
  assert.deepEqual(controller.sessionRulesState().map(r => r.text), ['stay on target'])
  await controller.resumeChat('session-other')
  assert.deepEqual(controller.sessionRulesState(), [])
})

test('Docs guidance is sent once per uncompacted session, skipped on committed retries and follow-ups, and re-armed on compaction/newChat/resumeChat', async () => {
  const { controller, runner, bridge } = setup({ autoCapture: true })
  bridge.requestUi = async () => ({
    tab: { id: 7, title: 'Doc', url: 'https://docs.google.com/document/d/abc123/edit' },
    viewport: { width: 1280, height: 720 },
    scroll: { y: 0, maxY: 0 },
  })

  // Turn 1 sends <docs_mode>; when user/message was committed before a zero-action error,
  // the same-turn retry notice does NOT duplicate <docs_mode>.
  const t1 = controller.submit({ text: 'write intro' })
  await runner.started()
  assert.ok(runner.runs[0][0].text.includes('<docs_mode>'))
  assert.equal(controller.ledger.state.currentPageKey, 'https://docs.google.com/document/d/abc123/edit')
  runner.event('user/message', { id: 'u1', content: [{ type: 'text', text: runner.runs[0][0].text }] })
  runner.event('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE', message: 'bad JSON' } } })
  runner.current.resolve('')
  await new Promise(resolve => setImmediate(resolve))
  await runner.started()
  assert.doesNotMatch(runner.runs[1][0].text, /<docs_mode>/u, 'committed prompt already holds <docs_mode>')
  runner.event('turn/end', { turn: 2, reason: { kind: 'completed' } })
  runner.current.resolve('DONE')
  await t1.done

  // Follow-up Turn 2 in the same session omits duplicate <docs_mode>.
  const t2 = controller.submit({ text: 'add conclusion' })
  await runner.started()
  assert.doesNotMatch(runner.runs[2][0].text, /<docs_mode>/u)
  // Simulate mid-turn compaction/summary: Turn 3 re-sends <docs_mode>.
  runner.event('compaction/summary', {})
  runner.event('turn/end', { turn: 3, reason: { kind: 'completed' } })
  runner.current.resolve('DONE')
  await t2.done

  const t3 = controller.submit({ text: 'polish headings' })
  await runner.started()
  assert.ok(runner.runs[3][0].text.includes('<docs_mode>'), 'compaction re-arms <docs_mode>')
  runner.event('turn/end', { turn: 4, reason: { kind: 'completed' } })
  runner.current.resolve('DONE')
  await t3.done

  // newChat and resumeChat also re-arm <docs_mode> for the new/resumed session.
  await controller.newChat()
  const t4 = controller.submit({ text: 'new doc task' })
  await runner.started()
  assert.ok(runner.runs[4][0].text.includes('<docs_mode>'), 'newChat re-arms <docs_mode>')
  runner.current.resolve('DONE')
  await t4.done

  await controller.resumeChat('session-other')
  const t5 = controller.submit({ text: 'resumed doc task' })
  await runner.started()
  assert.ok(runner.runs[5][0].text.includes('<docs_mode>'), 'resumeChat to another session re-arms <docs_mode>')
  runner.current.resolve('DONE')
  await t5.done
})

test('SessionController carries interrupted reasoning effort to the next turn across DSH restarts and clears on DONE or newChat', async () => {
  const { controller, runner, bridge } = setup({ autoCapture: false })
  const turnContexts = []
  const origSetTurnId = bridge.setTurnId.bind(bridge)
  bridge.setTurnId = (turnId, options = {}) => {
    if (turnId !== undefined) turnContexts.push({ turnId, effortCarry: options.effortCarry ?? null })
    return origSetTurnId(turnId, options)
  }

  // Turn 1 resolves at "low" and is stopped by the user.
  const t1 = controller.submit({ text: 'check this carefully' })
  await runner.started()
  controller.noteActivity({ kind: 'reasoning-policy', effort: 'low', classification: 'inspect', turnId: controller.turnId })
  await controller.stop()
  await t1.done

  // Turn 2 receives effortCarry:{effort:"low",reason:"aborted"} via setTurnId and ends DONE.
  const t2 = controller.submit({ text: 'rewrite each doc it will be faster' })
  await runner.started()
  assert.deepEqual(turnContexts[1].effortCarry, { effort: 'low', reason: 'aborted' })
  controller.noteActivity({ kind: 'reasoning-policy', effort: 'low', classification: 'act', turnId: controller.turnId })
  runner.current.resolve('DONE — all updated.')
  await t2.done

  // Turn 3 after DONE carries no effort floor.
  const t3 = controller.submit({ text: 'one more quick edit' })
  await runner.started()
  assert.equal(turnContexts[2].effortCarry, null)
  controller.noteActivity({ kind: 'reasoning-policy', effort: 'medium', classification: 'synthesize', turnId: controller.turnId })
  runner.current.resolve('PARTIAL — stopped half way.')
  await t3.done

  // Turn 4 after PARTIAL receives {effort:"medium",reason:"partial"}, then newChat clears it.
  assert.deepEqual(controller.effortCarry, { effort: 'medium', reason: 'partial' })
  await controller.newChat()
  assert.equal(controller.effortCarry, null)
})


test('an open background Docs tab arms Docs tools without injecting Docs guidance into a non-Docs view', async () => {
  const { controller, runner, bridge } = setup({ autoCapture: true })
  bridge.requestUi = async () => ({
    tab: { id: 7, title: 'Example', url: 'https://example.com/page' },
    docsDocumentTabOpen: true,
    viewport: { width: 1280, height: 720 },
    scroll: { y: 0, maxY: 0 },
  })
  const turn = controller.submit({ text: 'read the current page' })
  await runner.started()
  assert.deepEqual(bridge.docsModes, [true])
  assert.doesNotMatch(runner.runs[0][0].text, /<docs_mode>/u)
  runner.current.resolve('DONE')
  await turn.done
})

test('active and background Google Sheets/Slides tabs arm tools and deliver workspace/sheets guidance once per uncompacted session', async () => {
  const { controller, runner, bridge } = setup({ autoCapture: true })
  bridge.requestUi = async () => ({
    tab: { id: 8, title: 'Budget - Google Sheets', url: 'https://docs.google.com/spreadsheets/d/sheet1/edit?gid=0#gid=0' },
    sheetsSpreadsheetTabOpen: true,
    slidesPresentationTabOpen: true,
    viewport: { width: 1280, height: 720 },
    scroll: { y: 0, maxY: 0 },
  })
  const t1 = controller.submit({ text: 'Set B5 to 42' })
  await runner.started()
  assert.deepEqual(bridge.sheetsModes, [true])
  assert.deepEqual(bridge.slidesModes, [true])
  assert.match(runner.runs[0][0].text, /<google_workspace_mode>/u)
  assert.match(runner.runs[0][0].text, /<sheets_mode>/u)
  runner.current.resolve('DONE')
  await t1.done

  const t2 = controller.submit({ text: 'Set B6 to 43' })
  await runner.started()
  assert.doesNotMatch(runner.runs[1][0].text, /<google_workspace_mode>/u)
  assert.doesNotMatch(runner.runs[1][0].text, /<sheets_mode>/u)
  runner.current.resolve('DONE')
  await t2.done
})

test('normal turn using browser_plan surfaces outcome, exposes runningTurn.plan, preserves rerun seed, and never carries over or emits marathon_off', async () => {
  const { controller, runner, bridge, frames } = setup()
  const first = controller.submit({ text: 'complete a multi-step normal task', origin: 'ui' })
  await runner.started()
  const items = [
    { content: 'Gather inputs', status: 'completed' },
    { content: 'Update the page', status: 'in_progress' },
    { content: 'Verify final state', status: 'pending' },
  ]
  controller.noteActivity({
    kind: 'plan',
    turnId: first.turnId,
    revision: 1,
    items,
  })
  assert.deepEqual(controller.runningTurn(), {
    running: true,
    turnId: first.turnId,
    origin: 'ui',
    text: 'complete a multi-step normal task',
    imageCount: 0,
    marathon: false,
    plan: { revision: 1, items },
  })
  // Simulate a mid-turn MALFORMED_RESPONSE rerun after a committed call.
  runner.event('tool/call', { callId: 'c1', name: 'browser_plan', arguments: '{}' })
  runner.event('tool/result', { message: { source: { callId: 'c1' }, content: [{ type: 'text', text: 'Plan updated' }] } })
  runner.event('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE', message: 'bad json' } } })
  runner.current.resolve('')
  await runner.started()
  assert.equal(bridge.turnModes.at(-1).planMode, false)
  assert.deepEqual(bridge.turnSeeds.at(-1), { id: first.turnId, seed: { revision: 1, items } })

  controller.noteActivity({
    kind: 'turn-outcome',
    turnId: first.turnId,
    sessionId: runner.sessionId,
    turn: 2,
    planOutcome: 'unfinished',
    planRevision: 1,
  })
  runner.current.resolve('PARTIAL — two steps remain')
  await first.done

  const done = frames.find(frame => frame.type === 'chat.done')
  assert.equal(done.planMode, false)
  assert.equal(done.marathon, false)
  assert.equal(done.planOutcome, 'unfinished')
  assert.equal(done.planRevision, 1)
  assert.equal(controller.marathonState().enabled, false)
  assert.equal(controller.marathonState().plan, null)
  assert.equal(frames.some(frame => frame.type === 'marathon.state'), false)
  assert.equal(controller.planToolSeenInChat, false)

  // Subsequent normal turn receives no <marathon_off> and no carried seed.
  const second = controller.submit({ text: 'short follow-up', origin: 'ui' })
  await runner.started()
  assert.doesNotMatch(runner.runs.at(-1)[0].text, /<marathon_off>|<marathon_mode>/)
  assert.equal(bridge.turnSeeds.at(-1).seed, null)
  runner.current.resolve('DONE')
  await second.done
})
