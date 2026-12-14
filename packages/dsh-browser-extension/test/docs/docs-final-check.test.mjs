import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import { apply } from '../../lib/index.js'

function makeContext() {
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

function docsResult(action, status, verifiedBy, extra = {}) {
  return { op: 'docs', docs: { action, status, verifiedBy, ...extra } }
}

function readResult(args = {}, extra = {}) {
  const content = extra.content ?? 'Draft'
  return docsResult('read', 'completed', 'export', {
    format: args.format ?? 'outline',
    chars: content.length,
    returned: content.length,
    offset: args.offset ?? 0,
    nextOffset: null,
    truncated: false,
    content,
    ...extra,
  })
}

const DOCS_URL = 'https://docs.google.com/document/d/fixture/edit'

function genericResult(op, extra = {}) {
  return {
    op,
    tab: { id: 7, title: 'Fixture Docs', url: DOCS_URL },
    labels: [],
    ...extra,
  }
}

function defaultResult(command) {
  if (command.op === 'tabs.list') return { op: 'tabs.list', tabs: [] }
  if (command.op === 'docs' && command.args?.action === 'read') return readResult(command.args)
  throw new Error(`No fake result for ${command.op}/${command.args?.action ?? ''}`)
}

async function setup(t, respond = () => undefined, options = {}) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await new Promise((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  const port = server.address().port
  const commands = []
  const logEvents = []
  const activities = []
  server.on('connection', ws => {
    ws.on('message', data => {
      const message = JSON.parse(data.toString())
      if (message.type === 'hello') {
        ws.send(JSON.stringify({ v: 1, type: 'hello.ok', version: 1 }))
        return
      }
      if (message.type === 'log.event') {
        logEvents.push(message.event)
        return
      }
      if (message.type === 'activity') {
        activities.push(message.activity)
        return
      }
      if (message.type !== 'browser.command') return
      const command = message.command
      commands.push(command)
      let response
      try {
        response = respond(command) ?? defaultResult(command)
      } catch (error) {
        response = { failure: { message: error instanceof Error ? error.message : String(error) } }
      }
      const payload = response?.failure
        ? {
            v: 1,
            type: 'browser.result',
            id: message.id,
            ok: false,
            error: {
              message: response.failure.message,
              ...response.failure.code === undefined ? {} : { code: response.failure.code },
              // The real extension forwards the executor's statement the same way.
              ...typeof response.failure.mutationPossible === 'boolean' ? { mutationPossible: response.failure.mutationPossible } : {},
            },
          }
        : { v: 1, type: 'browser.result', id: message.id, ok: true, result: response }
      if (ws.readyState === 1) ws.send(JSON.stringify(payload))
    })
  })

  const fake = makeContext()
  apply(fake.ctx, {
    bridgeUrl: `ws://127.0.0.1:${port}/bridge`,
    bridgeToken: 'test',
    docsMode: true,
    requestTimeoutMs: 500,
    ...(options.downloadsDir === undefined ? {} : { downloadsDir: options.downloadsDir }),
  })
  const session = { id: 'session-1', surface: { nodes: [] }, append: () => {} }
  const steered = []
  const fixture = { fake, session, steered, commands, logEvents, activities }
  t.after(async () => {
    fake.dispose()
    for (const client of server.clients) client.terminate()
    await new Promise(resolve => server.close(resolve))
  })
  return fixture
}

async function runTool(fixture, { tool, args, turn = 1, callId }) {
  let result
  let error
  try {
    result = await fixture.fake.tools.get(tool).execute(args, {
      callId,
      agent: { session: fixture.session },
      signal: new AbortController().signal,
    })
  } catch (caught) {
    error = caught
  }
  fixture.fake.listeners.get('session/event')(fixture.session, {
    type: 'tool/result',
    data: {
      turn,
      message: {
        toolCallId: callId,
        content: result?.content ?? [{ type: 'text', text: error?.message ?? 'tool failed' }],
        ...error === undefined ? {} : { isError: true },
      },
      ...error === undefined ? {} : { error: { message: error.message } },
    },
  })
  return { result, error }
}

async function stop(fixture, { turn = 1, session = fixture.session, aborted = false } = {}) {
  const controller = new AbortController()
  if (aborted) controller.abort()
  const agent = {
    session,
    steer: message => fixture.steered.push(message),
  }
  await fixture.fake.listeners.get('agent/turn-stopping')({
    agent,
    turn,
    signal: controller.signal,
  })
}

/**
 * End the turn with an event frozen the way DSH commits it, and return the
 * `turn-outcome` activity the provider sends to the companion for it.
 */
async function finish(fixture, { turn = 1, session = fixture.session } = {}) {
  const before = fixture.activities.length
  const event = Object.freeze({ type: 'turn/end', data: Object.freeze({ turn, reason: Object.freeze({ kind: 'completed' }) }) })
  fixture.fake.listeners.get('session/event')(session, event)
  await waitFor(() => fixture.activities.slice(before).some(activity => activity.kind === 'turn-outcome' && activity.turn === turn))
  return fixture.activities.slice(before).find(activity => activity.kind === 'turn-outcome' && activity.turn === turn)
}

async function waitFor(predicate, timeoutMs = 1_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('timed out waiting for condition')
}

function finalLogs(fixture) {
  return fixture.logEvents.filter(event => event.type === 'docs.final.check')
}

async function dirtyReplace(fixture, turn = 1, callId = `replace-${turn}`) {
  const { error } = await runTool(fixture, {
    tool: 'browser_docs_replace',
    args: { edits: [{ text: 'yea', replacement: '' }] },
    turn,
    callId,
  })
  assert.equal(error, undefined)
}

test('dirty Docs mutation steers one final read and reconciliation', async t => {
  const fixture = await setup(t, command => {
    if (command.op === 'docs' && command.args?.action === 'replace_text') {
      return docsResult('replace_text', 'removed_text', 'find-counter', { matchCount: 0, removedText: 'yea' })
    }
  })

  await dirtyReplace(fixture)
  await stop(fixture)

  assert.equal(fixture.steered.length, 1)
  const message = fixture.steered[0]
  assert.equal(message.role, 'user')
  // 'agent-notice', never 'runtime-context': the DSH loop replaces a claimed
  // runtime-context message with its context snapshot, so the nudge text
  // would never reach the model.
  assert.equal(message.source.kind, 'agent-notice')
  const text = message.content[0].text
  assert.match(text, /browser_docs_read exactly once/)
  assert.match(text, /format:"html"/)
  assert.match(text, /offset:0/)
  assert.match(text, /max_chars:100000/)
  assert.match(text, /original user request still governs/)
  assert.match(text, /Continue any unfinished requested work/)
  assert.match(text, /leave the affected changes unverified rather than retrying/)
  assert.match(text, /further generic UI\/key\/menu edits after this read.*call browser_docs_read once more/i)
  assert.match(text, /include the requested deliverables/)
  assert.doesNotMatch(text, /\bstop\b/i)
  await waitFor(() => finalLogs(fixture).length === 1)
  assert.equal(finalLogs(fixture)[0].data.outcome, 'nudged')
  assert.equal(finalLogs(fixture)[0].data.reason, 'mutation-not-completed')
})

test('a pending Docs read is not forced once no Docs document tab remains', async t => {
  const fixture = await setup(t, command => {
    if (command.op === 'docs' && command.args?.action === 'replace_text') {
      return docsResult('replace_text', 'removed_text', 'find-counter', { matchCount: 0, removedText: 'yea' })
    }
    if (command.op === 'tabs.list') {
      return { op: 'tabs.list', tabs: [{ id: 9, title: 'Trash', url: 'https://drive.google.com/drive/trash', active: true }] }
    }
    return undefined
  })

  await dirtyReplace(fixture)
  await runTool(fixture, { tool: 'browser_tabs', args: {}, callId: 'tabs-after-trash' })
  await stop(fixture)

  assert.equal(fixture.steered.length, 0, 'no forced read when the document is gone')
  await waitFor(() => finalLogs(fixture).length === 1)
  assert.equal(finalLogs(fixture)[0].data.outcome, 'skipped-no-docs-tab')
  const ended = await finish(fixture)
  assert.equal(ended.docsVerification, 'unverified', 'the turn stays honestly unverified')
  assert.equal(ended.docsVerificationReason, 'no-docs-tab')
})

test('a Docs document tab still open keeps the final read nudge', async t => {
  const fixture = await setup(t, command => {
    if (command.op === 'docs' && command.args?.action === 'replace_text') {
      return docsResult('replace_text', 'removed_text', 'find-counter', { matchCount: 0, removedText: 'yea' })
    }
    if (command.op === 'tabs.list') {
      return { op: 'tabs.list', tabs: [{ id: 7, title: 'Fixture Docs', url: DOCS_URL, active: true }] }
    }
    return undefined
  })

  await dirtyReplace(fixture)
  await runTool(fixture, { tool: 'browser_tabs', args: {}, callId: 'tabs-still-open' })
  await stop(fixture)

  assert.equal(fixture.steered.length, 1)
  await waitFor(() => finalLogs(fixture).length === 1)
  assert.equal(finalLogs(fixture)[0].data.outcome, 'nudged')
})

test('completed export-verified mutation does not request a redundant read', async t => {
  const fixture = await setup(t, command => {
    if (command.op === 'docs' && command.args?.action === 'write') {
      return docsResult('write', 'completed', 'export', {
        blockCount: 1,
        attemptedCount: 1,
        verifiedCount: 1,
        outline: 'Draft',
      })
    }
  })

  const { error } = await runTool(fixture, {
    tool: 'browser_docs_write',
    args: { blocks: [{ text: 'Draft' }] },
    callId: 'write-export',
  })
  assert.equal(error, undefined)
  await stop(fixture)

  assert.equal(fixture.steered.length, 0)
  await waitFor(() => finalLogs(fixture).length === 1)
  assert.equal(finalLogs(fixture)[0].data.outcome, 'satisfied')
  assert.equal(finalLogs(fixture)[0].data.reason, 'mutation-export')
  const ended = await finish(fixture)
  assert.equal(ended.docsVerification, 'verified')
  assert.equal(ended.docsVerificationReason, 'mutation-export')
})

test('only completed export-verified view:none Docs results suppress images', async t => {
  const fixture = await setup(t, command => {
    if (command.op !== 'docs' || command.args?.action !== 'write') return undefined
    const text = command.args.blocks[0].text
    const status = text === 'partial' ? 'partial' : text === 'failed' ? 'failed' : 'completed'
    const verifiedBy = text === 'toolbar' ? 'toolbar' : 'export'
    return {
      ...docsResult('write', status, verifiedBy, {
        blockCount: 1,
        attemptedCount: 1,
        verifiedCount: status === 'completed' ? 1 : 0,
      }),
      view: 'none',
      image: { data: text, mimeType: 'image/jpeg' },
    }
  })

  for (const text of ['done', 'partial', 'failed', 'toolbar']) {
    const { result, error } = await runTool(fixture, {
      tool: 'browser_docs_write',
      args: { blocks: [{ text }] },
      callId: `write-image-${text}`,
    })
    assert.equal(error, undefined)
    const images = result.content.filter(block => block.type === 'image')
    assert.equal(images.length, text === 'done' ? 0 : 1, text)
    if (text === 'done') assert.match(result.content[0].text, /view: skipped.*verified by document export/)
  }
})

test('a subsequent full offset-zero Docs read clears dirty evidence', async t => {
  const fixture = await setup(t, command => {
    if (command.op === 'docs' && command.args?.action === 'replace_text') {
      return docsResult('replace_text', 'removed_text', 'find-counter')
    }
  })

  await dirtyReplace(fixture)
  const { error } = await runTool(fixture, {
    tool: 'browser_docs_read',
    args: { offset: 0, max_chars: 100000 },
    callId: 'read-full',
  })
  assert.equal(error, undefined)
  await stop(fixture)

  assert.equal(fixture.steered.length, 0)
  await waitFor(() => finalLogs(fixture).length === 1)
  assert.equal(finalLogs(fixture)[0].data.outcome, 'satisfied')
  assert.equal(finalLogs(fixture)[0].data.reason, 'full-read')
})

test('a Docs read cannot submit agent-reported UI evidence', async t => {
  const fixture = await setup(t)
  const { error } = await runTool(fixture, {
    tool: 'browser_docs_read',
    args: { format: 'html', ui_confirmations: [] },
    callId: 'read-with-claims',
  })
  assert.match(error.message, /unknown argument "ui_confirmations"/)
  assert.equal(fixture.commands.length, 0)
})

test('partial mutations and truncated or nonzero-offset reads stay dirty', async t => {
  const fixture = await setup(t, command => {
    if (command.op !== 'docs') return undefined
    if (command.args?.action === 'write') {
      return docsResult('write', 'partial', 'export', {
        blockCount: 1,
        attemptedCount: 1,
        verifiedCount: 0,
      })
    }
    if (command.args?.action === 'read' && command.args.offset === 0) {
      return readResult(command.args, { truncated: true, nextOffset: 5 })
    }
    if (command.args?.action === 'read') return readResult(command.args)
  })

  const write = await runTool(fixture, {
    tool: 'browser_docs_write',
    args: { blocks: [{ text: 'Draft' }] },
    callId: 'write-partial',
  })
  assert.equal(write.error, undefined)
  await runTool(fixture, {
    tool: 'browser_docs_read',
    args: { offset: 0, max_chars: 100 },
    callId: 'read-truncated',
  })
  await runTool(fixture, {
    tool: 'browser_docs_read',
    args: { offset: 5, max_chars: 100 },
    callId: 'read-offset',
  })
  await stop(fixture)

  assert.equal(fixture.steered.length, 1)
  await waitFor(() => finalLogs(fixture).length === 1)
  assert.equal(finalLogs(fixture)[0].data.outcome, 'nudged')
  assert.equal(finalLogs(fixture)[0].data.lastRead, 'read-offset')
})

test('a failed final read allows stopping after the single nudge', async t => {
  const fixture = await setup(t, command => {
    if (command.op === 'docs' && command.args?.action === 'replace_text') {
      return docsResult('replace_text', 'removed_text', 'find-counter')
    }
    if (command.op === 'docs' && command.args?.action === 'read') {
      return { failure: { code: 'DOCS_EXPORT_FAILED', message: 'export failed' } }
    }
  })

  await dirtyReplace(fixture)
  await stop(fixture)
  assert.equal(fixture.steered.length, 1)
  const read = await runTool(fixture, {
    tool: 'browser_docs_read',
    args: { offset: 0 },
    callId: 'read-failed',
  })
  assert.match(read.error.message, /export failed/)
  await stop(fixture)

  assert.equal(fixture.steered.length, 1)
  assert.equal(fixture.commands.filter(command => command.args?.action === 'read').length, 1)
  await waitFor(() => finalLogs(fixture).length === 2)
  assert.equal(finalLogs(fixture)[1].data.outcome, 'allowed-unverified')
  assert.equal(finalLogs(fixture)[1].data.reason, 'read-error')
  const ended = await finish(fixture)
  assert.equal(ended.docsVerification, 'unverified')
  assert.equal(ended.docsVerificationReason, 'read-error')
})

// Live 2026-12-01: an ordinal that spans the page header and the body is
// refused before anything is selected, yet the errored `format_many` still
// made the stop hook demand another full read and a second final answer.
test('a refused Docs mutation that the executor says could not have changed the document does not demand a read', async t => {
  const refusal = { code: 'DOCS_PARAGRAPH_REGION_AMBIGUOUS', message: 'occurrence 2 cannot be mapped to the right copy. Nothing was selected or changed.' }
  const clean = await setup(t, command => {
    if (command.op === 'docs' && command.args?.action === 'write') {
      return { failure: { ...refusal, mutationPossible: false } }
    }
  })
  await runTool(clean, { tool: 'browser_docs_read', args: { offset: 0 }, callId: 'read-full' })
  const refused = await runTool(clean, {
    tool: 'browser_docs_write',
    args: { after_text: 'Title', occurrence: 2, blocks: [{ text: 'Never typed' }] },
    callId: 'write-refused',
  })
  assert.match(refused.error.message, /cannot be mapped to the right copy/u)
  await stop(clean)
  // No mutation ever happened, so the turn is not gated at all.
  assert.equal(clean.steered.length, 0)
  assert.equal(finalLogs(clean).length, 0)

  // Without that statement the same failure stays conservative: read again.
  const unproven = await setup(t, command => {
    if (command.op === 'docs' && command.args?.action === 'write') return { failure: refusal }
  })
  await runTool(unproven, { tool: 'browser_docs_read', args: { offset: 0 }, callId: 'read-full' })
  await runTool(unproven, { tool: 'browser_docs_write', args: { blocks: [{ text: 'X' }] }, callId: 'write-failed' })
  await stop(unproven)
  assert.equal(unproven.steered.length, 1)
  await waitFor(() => finalLogs(unproven).length === 1)
  assert.equal(finalLogs(unproven)[0].data.outcome, 'nudged')
  assert.equal(finalLogs(unproven)[0].data.reason, 'mutation-error')

  // A refusal never clears an earlier mutation that still needs its read.
  const dirty = await setup(t, command => {
    if (command.op === 'docs' && command.args?.action === 'replace_text') {
      return docsResult('replace_text', 'removed_text', 'find-counter')
    }
    if (command.op === 'docs' && command.args?.action === 'write') {
      return { failure: { ...refusal, mutationPossible: false } }
    }
  })
  await dirtyReplace(dirty)
  await runTool(dirty, { tool: 'browser_docs_write', args: { blocks: [{ text: 'X' }] }, callId: 'write-refused-dirty' })
  await stop(dirty)
  assert.equal(dirty.steered.length, 1)
  await waitFor(() => finalLogs(dirty).length === 1)
  assert.equal(finalLogs(dirty)[0].data.outcome, 'nudged')
  assert.equal(finalLogs(dirty)[0].data.lastMutation, 'replace_text')
})

test('non-Docs, selection, and read-only turns are not gated', async t => {
  const fixture = await setup(t, command => {
    if (command.op === 'docs' && command.args?.action === 'select_text') {
      return docsResult('select_text', 'selected', 'find-counter', {
        matchCount: 1,
        selectedText: 'Heading',
        findFocused: true,
      })
    }
  })

  await runTool(fixture, { tool: 'browser_tabs', args: {}, turn: 1, callId: 'tabs-only' })
  await stop(fixture, { turn: 1 })
  await runTool(fixture, {
    tool: 'browser_docs_select_text',
    args: { text: 'Heading' },
    turn: 2,
    callId: 'select-only',
  })
  await runTool(fixture, {
    tool: 'browser_docs_read',
    args: { offset: 0 },
    turn: 2,
    callId: 'read-only',
  })
  await stop(fixture, { turn: 2 })

  assert.equal(fixture.steered.length, 0)
  assert.equal(finalLogs(fixture).length, 0)
})

test('aborted dirty turns are not gated', async t => {
  const fixture = await setup(t, command => {
    if (command.op === 'docs' && command.args?.action === 'replace_text') {
      return docsResult('replace_text', 'removed_text', 'find-counter')
    }
  })

  await dirtyReplace(fixture)
  await stop(fixture, { aborted: true })

  assert.equal(fixture.steered.length, 0)
  await waitFor(() => finalLogs(fixture).length === 1)
  assert.equal(finalLogs(fixture)[0].data.outcome, 'aborted')
})

test('a later dirty mutation makes earlier full-read evidence stale', async t => {
  const fixture = await setup(t, command => {
    if (command.op === 'docs' && command.args?.action === 'replace_text') {
      return docsResult('replace_text', 'removed_text', 'find-counter')
    }
  })

  await dirtyReplace(fixture, 1, 'replace-before-read')
  await runTool(fixture, {
    tool: 'browser_docs_read',
    args: { offset: 0 },
    callId: 'read-before-later-mutation',
  })
  await dirtyReplace(fixture, 1, 'replace-after-read')
  await stop(fixture)

  assert.equal(fixture.steered.length, 1)
  await waitFor(() => finalLogs(fixture).length === 1)
  assert.equal(finalLogs(fixture)[0].data.outcome, 'nudged')
})

test('final-check state is isolated by session and user-message turn', async t => {
  const fixture = await setup(t, command => {
    if (command.op === 'docs' && command.args?.action === 'replace_text') {
      return docsResult('replace_text', 'removed_text', 'find-counter')
    }
  })

  await dirtyReplace(fixture, 1, 'replace-original-turn')
  await stop(fixture, { turn: 2 })
  await stop(fixture, { turn: 1, session: { id: 'session-2' } })
  assert.equal(fixture.steered.length, 0)
  await stop(fixture, { turn: 1 })

  assert.equal(fixture.steered.length, 1)
})

test('generic Docs type and editing keys require final evidence', async t => {
  const fixture = await setup(t, command => {
    if (command.op === 'type') {
      return genericResult('type', {
        changed: null,
        signals: [],
        typed: { chars: 5, mode: 'replace', submitted: false, method: 'trusted', afterChars: 5, valuePreview: 'Draft' },
      })
    }
    if (command.op === 'press_key') {
      return genericResult('press_key', {
        changed: command.args.key === 'Backspace' ? null : command.args.key === 'b',
        pressed: { key: command.args.key, modifiers: command.args.modifiers ?? [], trusted: true },
      })
    }
  })

  await runTool(fixture, {
    tool: 'browser_type', args: { text: 'Draft' }, turn: 1, callId: 'generic-type',
  })
  await stop(fixture, { turn: 1 })
  assert.equal(fixture.steered.length, 1)
  await runTool(fixture, {
    tool: 'browser_press_key', args: { key: 'Backspace' }, turn: 2, callId: 'generic-backspace',
  })
  await stop(fixture, { turn: 2 })
  assert.equal(fixture.steered.length, 2)
  await runTool(fixture, {
    tool: 'browser_press_key', args: { key: 'ctrl+b' }, turn: 3, callId: 'generic-bold',
  })
  await stop(fixture, { turn: 3 })
  assert.equal(fixture.steered.length, 3)

  await waitFor(() => finalLogs(fixture).length === 3)
  assert.deepEqual(finalLogs(fixture).map(event => event.data.lastMutation), [
    'generic:type', 'generic:press_key', 'generic:press_key',
  ])
})

test('changed generic Docs clicks, batches, and clipboard pastes require final evidence', async t => {
  const fixture = await setup(t, command => {
    if (command.op === 'click') {
      return genericResult('click', { changed: true, clicked: { label: command.args.label, role: 'button' } })
    }
    if (command.op === 'click_at') {
      return genericResult('click_at', {
        changed: true,
        changedCount: 1,
        trusted: true,
        points: [{ x: 100, y: 200, changed: true, pixelsChanged: 4 }],
      })
    }
    if (command.op === 'click_role') {
      return genericResult('click_role', {
        changed: true,
        roleClick: { status: 'completed', completed: 1, path: command.args.path },
      })
    }
    if (command.op === 'batch') {
      return genericResult('batch', {
        batch: { total: 1, executed: 1, succeeded: 1, ok: true, stoppedEarly: false },
        actions: [{ index: 1, op: 'type', ok: true, changed: null, typed: { chars: 5, valuePreview: 'Draft' } }],
      })
    }
    if (command.op === 'clipboard') {
      return genericResult('clipboard', {
        action: 'paste',
        changed: null,
        clipboard: { target: 'virtual', system: false, chars: 5 },
        pasted: { chars: 5, mode: 'replace', submitted: false, via: 'system' },
        typed: { valuePreview: 'Draft' },
      })
    }
  })
  const cases = [
    { tool: 'browser_click', args: { label: 3 }, callId: 'generic-click' },
    { tool: 'browser_click_at', args: { x: 100, y: 200, space: 'css' }, callId: 'generic-click-at' },
    { tool: 'browser_click_role', args: { path: [{ role: 'button', name: 'Bold' }] }, callId: 'generic-click-role' },
    { tool: 'browser_batch', args: { actions: [{ op: 'type', text: 'Draft' }] }, callId: 'generic-batch' },
    { tool: 'browser_clipboard', args: { action: 'paste' }, callId: 'generic-paste' },
  ]

  for (const [index, entry] of cases.entries()) {
    const { error } = await runTool(fixture, { ...entry, turn: index + 1 })
    assert.equal(error, undefined)
    await stop(fixture, { turn: index + 1 })
    assert.equal(fixture.steered.length, index + 1)
  }

  await waitFor(() => finalLogs(fixture).length === cases.length)
  assert.deepEqual(finalLogs(fixture).map(event => event.data.lastMutation), [
    'generic:click', 'generic:click_at', 'generic:click_role', 'generic:batch', 'generic:clipboard_paste',
  ])
})

test('read-only Docs operations and read-only keys do not trigger final evidence', async t => {
  const fixture = await setup(t, command => genericResult(command.op, {
    changed: true,
    signals: ['dom-mutations:1'],
    viewport: { width: 1280, height: 720, dpr: 1 },
    scroll: { x: 0, y: 100, maxY: 500, container: 'document', atTop: false, atBottom: false },
    moved: { dx: 0, dy: 100 },
    waited: { conditions: { ms: 0 }, found: true, timedOut: false, elapsedMs: 0 },
    navigated: {
      requestedUrl: DOCS_URL, fromUrl: DOCS_URL, toUrl: DOCS_URL,
      status: 'complete', timedOut: false, waitMs: 1,
    },
    pressed: { key: command.args?.key, modifiers: command.args?.modifiers ?? [], trusted: true },
    batch: { total: 2, executed: 2, succeeded: 2, ok: true, stoppedEarly: false },
    actions: [
      { index: 1, op: 'scroll', ok: true, changed: true },
      { index: 2, op: 'wait_for', ok: true, changed: true },
    ],
  }))
  const operations = [
    { tool: 'browser_screenshot', args: {}, callId: 'docs-screenshot' },
    { tool: 'browser_scroll', args: { direction: 'down' }, callId: 'docs-scroll' },
    { tool: 'browser_wait_for', args: { ms: 0 }, callId: 'docs-wait' },
    { tool: 'browser_switch_tab', args: { tab_id: 7 }, callId: 'docs-tab-switch' },
    { tool: 'browser_navigate', args: { history: 'reload' }, callId: 'docs-navigation' },
    { tool: 'browser_press_key', args: { key: 'ArrowDown' }, callId: 'docs-arrow' },
    { tool: 'browser_press_key', args: { key: 'ctrl+c' }, callId: 'docs-copy' },
    {
      tool: 'browser_batch',
      args: { actions: [{ op: 'scroll', direction: 'down' }, { op: 'wait_for', ms: 0 }] },
      callId: 'docs-read-only-batch',
    },
  ]

  for (const operation of operations) {
    const { error } = await runTool(fixture, operation)
    assert.equal(error, undefined)
  }
  await stop(fixture)

  assert.equal(fixture.steered.length, 0)
  assert.equal(finalLogs(fixture).length, 0)
})

test('explicit no-ops and non-Docs or URL-less generic results do not trigger final evidence', async t => {
  const fixture = await setup(t, command => {
    const ordinary = command.args?.text === 'ordinary' || command.args?.label === 99
    const urlLess = command.args?.text === 'url-less'
    const result = genericResult(command.op, {
      changed: ordinary || urlLess,
      signals: [],
      clicked: { label: command.args?.label, role: 'button' },
      changedCount: 0,
      points: [{ x: 100, y: 200, changed: false, pixelsChanged: 0 }],
      typed: { chars: 5, mode: 'replace', submitted: false, method: 'dom', afterChars: 5, valuePreview: 'Draft' },
      action: command.args?.action,
      clipboard: { target: 'virtual', system: false, chars: 5 },
      pasted: { chars: 5, mode: 'replace', submitted: false, via: 'system' },
    })
    if (ordinary) result.tab = { id: 8, title: 'Ordinary', url: 'https://example.test/editor' }
    if (urlLess) result.tab = { id: 9, title: 'URL unavailable' }
    return result
  })
  const operations = [
    { tool: 'browser_click', args: { label: 3 }, callId: 'docs-click-noop' },
    { tool: 'browser_click_at', args: { x: 100, y: 200, space: 'css' }, callId: 'docs-click-at-noop' },
    { tool: 'browser_type', args: { text: 'Draft' }, callId: 'docs-type-noop' },
    { tool: 'browser_clipboard', args: { action: 'paste' }, callId: 'docs-paste-noop' },
    { tool: 'browser_type', args: { text: 'ordinary' }, callId: 'ordinary-type' },
    { tool: 'browser_click', args: { label: 99 }, callId: 'ordinary-click' },
    { tool: 'browser_type', args: { text: 'url-less' }, callId: 'url-less-type' },
  ]

  for (const operation of operations) {
    const { error } = await runTool(fixture, operation)
    assert.equal(error, undefined)
  }
  await stop(fixture)

  assert.equal(fixture.steered.length, 0)
  assert.equal(finalLogs(fixture).length, 0)
})

test('an attached Docs upload demands final export evidence like other mutations', async t => {
  const root = await mkdtemp(join(tmpdir(), 'crazyagent-docs-upload-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'image.png'), 'image')
  const fixture = await setup(t, command => {
    if (command.op === 'upload') {
      return {
        op: 'upload',
        view: 'none',
        screenshotSkipped: true,
        tab: { id: 7, title: 'Fixture Docs', url: DOCS_URL },
        upload: { status: 'attached', filename: 'image.png', size: 5, mime: 'image/png', input: { index: 1, name: 'Upload' } },
      }
    }
  }, { downloadsDir: root })

  const { error } = await runTool(fixture, { tool: 'browser_upload', args: { filename: 'image.png' }, turn: 1, callId: 'docs-upload' })
  assert.equal(error, undefined)
  await stop(fixture, { turn: 1 })

  assert.equal(fixture.steered.length, 1, 'an attached Docs upload must demand one final docs read')
  assert.match(fixture.steered[0].content[0].text, /browser_docs_read exactly once/)
  await waitFor(() => finalLogs(fixture).length === 1)
  assert.equal(finalLogs(fixture)[0].data.outcome, 'nudged')
  assert.equal(finalLogs(fixture)[0].data.lastMutation, 'generic:upload')
  assert.equal(finalLogs(fixture)[0].data.reason, 'generic-docs-unverified')
})

test('no-docs-tab is not shadowed by an earlier read-error, and agent_request_help skips the final read nudge', async t => {
  // 1. Prior failed read followed by tabs.list showing no Docs tab reports no-docs-tab.
  const noTab = await setup(t, command => {
    if (command.op === 'docs' && command.args?.action === 'replace_text') {
      return docsResult('replace_text', 'removed_text', 'find-counter')
    }
    if (command.op === 'docs' && command.args?.action === 'read') {
      return { failure: { code: 'DOCS_EXPORT_FAILED', message: 'export failed' } }
    }
    if (command.op === 'tabs.list') {
      return { op: 'tabs.list', tabs: [{ id: 1, title: 'Google Drive', url: 'https://drive.google.com/drive/my-drive', active: true }] }
    }
  })
  await dirtyReplace(noTab)
  await runTool(noTab, { tool: 'browser_docs_read', args: { offset: 0 }, callId: 'read-err-first' })
  await runTool(noTab, { tool: 'browser_tabs', args: {}, callId: 'tabs-no-docs' })
  await stop(noTab)
  assert.equal(noTab.steered.length, 0)
  const endedNoTab = await finish(noTab)
  assert.equal(endedNoTab.docsVerification, 'unverified')
  assert.equal(endedNoTab.docsVerificationReason, 'no-docs-tab')

  // 2. Calling agent_request_help in a dirty Docs turn skips the final-read nudge cleanly.
  const helpTurn = await setup(t, command => {
    if (command.op === 'docs' && command.args?.action === 'replace_text') {
      return docsResult('replace_text', 'removed_text', 'find-counter')
    }
  })
  await dirtyReplace(helpTurn)
  const helpRes = await runTool(helpTurn, {
    tool: 'agent_request_help',
    args: { category: 'ambiguous', reason: 'Which tab should I update?' },
    callId: 'help-dirty-docs',
  })
  assert.equal(helpRes.error, undefined)
  await stop(helpTurn)
  assert.equal(helpTurn.steered.length, 0, 'must not nudge browser_docs_read after agent_request_help')
  await waitFor(() => finalLogs(helpTurn).some(entry => entry.data?.outcome === 'skipped-awaiting-user'))
  const endedHelp = await finish(helpTurn)
  assert.equal(endedHelp.docsVerification, 'unverified')
  assert.equal(endedHelp.docsVerificationReason, 'awaiting-user')
})

test('completed browser_google_rename on Docs is verified without nudging, Sheets rename is ignored by Docs check, and Docs tab-switch treeitem clicks are not mutations', async t => {
  // 1. Completed browser_google_rename on a Docs URL (status:"renamed", verifiedBy:"document-title") counts as verified.
  const renameTurn = await setup(t, command => {
    if (command.op === 'google' && command.args?.action === 'rename') {
      return {
        op: 'google',
        view: 'none',
        screenshotSkipped: true,
        capture: { status: 'skipped', reason: 'GOOGLE_RENAME_VERIFIED' },
        tab: { id: 7, title: 'US Applications RD - Google Docs', url: DOCS_URL },
        google: { action: 'rename', app: 'docs', status: 'renamed', verifiedBy: 'document-title', title: 'US Applications RD' },
      }
    }
  })
  const renamed = await runTool(renameTurn, { tool: 'browser_google_rename', args: { title: 'US Applications RD' }, callId: 'rename-1' })
  assert.equal(renamed.error, undefined)
  await stop(renameTurn)
  assert.equal(renameTurn.steered.length, 0, 'verified rename must not trigger final-read nudge')
  const endedRename = await finish(renameTurn)
  assert.equal(endedRename.docsVerification, 'verified')
  assert.equal(endedRename.docsVerificationReason, 'document-title')

  // 2. Completed browser_google_rename on a Sheets URL does not trigger Docs final verification.
  const sheetsRenameTurn = await setup(t, command => {
    if (command.op === 'google' && command.args?.action === 'rename') {
      return {
        op: 'google',
        view: 'none',
        screenshotSkipped: true,
        capture: { status: 'skipped', reason: 'GOOGLE_RENAME_VERIFIED' },
        tab: { id: 8, title: 'Budget - Google Sheets', url: 'https://docs.google.com/spreadsheets/d/s1/edit#gid=0' },
        google: { action: 'rename', app: 'sheets', status: 'renamed', verifiedBy: 'document-title', title: 'Budget' },
      }
    }
  })
  const sheetsRenamed = await runTool(sheetsRenameTurn, { tool: 'browser_google_rename', args: { title: 'Budget' }, callId: 'rename-sheets-1' })
  assert.equal(sheetsRenamed.error, undefined)
  await stop(sheetsRenameTurn)
  assert.equal(sheetsRenameTurn.steered.length, 0)
  assert.equal(finalLogs(sheetsRenameTurn).length, 0)
  const endedSheetsRename = await finish(sheetsRenameTurn)
  assert.equal(endedSheetsRename.docsVerification, undefined)

  // 3. Clicking a Docs left-sidebar document tab (role:"treeitem") does not flag a generic mutation.
  const tabSwitchTurn = await setup(t, command => {
    if (command.op === 'click') {
      return genericResult('click', {
        changed: true,
        navigated: true,
        signals: ['url-change', 'dom-mutations:1200'],
        clicked: { label: 56, role: 'treeitem', tag: 'div', text: 'Dartmouth College' },
      })
    }
  })
  await runTool(tabSwitchTurn, { tool: 'browser_click', args: { label: 56 }, callId: 'docs-tab-switch' })
  await stop(tabSwitchTurn)
  assert.equal(tabSwitchTurn.steered.length, 0, 'Docs treeitem tab-switch click must not trigger final-read nudge')
  assert.equal(finalLogs(tabSwitchTurn).length, 0)
})
