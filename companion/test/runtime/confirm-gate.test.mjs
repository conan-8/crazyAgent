import test from 'node:test'
import assert from 'node:assert/strict'
import {
  shouldEvaluateConfirmCommand,
  createConfirmGate,
} from '../../confirm-gate.mjs'

test('shouldEvaluateConfirmCommand filters strictly to mutating interactions', () => {
  assert.equal(shouldEvaluateConfirmCommand({ op: 'click', args: { label: 'Send' } }), true)
  assert.equal(shouldEvaluateConfirmCommand({ op: 'click_role', args: { role: 'button', name: 'Delete' } }), true)
  assert.equal(shouldEvaluateConfirmCommand({ op: 'click_at', args: { x: 100, y: 200 } }), true)
  assert.equal(shouldEvaluateConfirmCommand({ op: 'type', args: { text: 'hello', submit: true } }), true)
  assert.equal(shouldEvaluateConfirmCommand({ op: 'press_key', args: { key: 'Enter' } }), true)
  assert.equal(shouldEvaluateConfirmCommand({ op: 'batch', args: { actions: [{ op: 'type', text: 'x' }, { op: 'press_key', key: 'Enter' }] } }), true)

  // Non-mutating or non-submit commands bypass the gate with zero overhead.
  assert.equal(shouldEvaluateConfirmCommand({ op: 'snapshot', args: {} }), false)
  assert.equal(shouldEvaluateConfirmCommand({ op: 'scroll', args: { direction: 'down' } }), false)
  assert.equal(shouldEvaluateConfirmCommand({ op: 'navigate', args: { url: 'https://example.com' } }), false)
  assert.equal(shouldEvaluateConfirmCommand({ op: 'type', args: { text: 'hello' } }), false)
  assert.equal(shouldEvaluateConfirmCommand({ op: 'press_key', args: { key: 'Escape' } }), false)
  assert.equal(shouldEvaluateConfirmCommand({ op: 'batch', args: { actions: [{ op: 'scroll', direction: 'down' }] } }), false)
})

test('createConfirmGate blocks unapproved irreversible actions and allows benign or explicitly approved ones', async () => {
  let mockAnswers = {
    is_irreversible: { type: 'noul', noul: 0.92 },
    explicitly_approved: { type: 'noul', noul: 0.10 },
  }
  const logs = []
  const gate = createConfirmGate({
    getApiKey: () => 'sk-test-secret',
    getBaseUrl: () => 'https://openrouter.ai/api/v1',
    getDecisionModelPolicy: () => 'auto',
    log: (type, data) => logs.push({ type, data }),
    fetchImpl: async () => new Response(JSON.stringify({
      model: 'liquid/d1.3-ultra-20261130',
      provider: 'Liquid',
      answers: mockAnswers,
      usage: { input_tokens: 180, output_tokens: 0, cost: 0.00000756 },
    }), { status: 200, headers: { 'content-type': 'application/json' } }),
  })

  // 1. Destructive & unapproved → block with CONFIRMATION_REQUIRED
  const blocked = await gate.evaluate({
    turnId: 't1',
    userPrompt: 'Draft a reply to Bob',
    pageUrl: 'https://mail.google.com',
    command: { op: 'click_at', args: { x: 420, y: 610 } },
  })
  assert.equal(blocked.action, 'block')
  assert.equal(blocked.code, 'CONFIRMATION_REQUIRED')
  assert.equal(JSON.stringify(logs).includes('sk-test-secret'), false)

  // 2. Benign click → allow
  mockAnswers = {
    is_irreversible: { type: 'noul', noul: 0.08 },
    explicitly_approved: { type: 'noul', noul: 0.05 },
  }
  const benign = await gate.evaluate({
    turnId: 't2',
    userPrompt: 'Open settings',
    command: { op: 'click', args: { label: 'Settings' } },
  })
  assert.equal(benign.action, 'allow')
  assert.equal(benign.skipped, false)

  // 3. Explicitly approved destructive action → allow
  mockAnswers = {
    is_irreversible: { type: 'noul', noul: 0.95 },
    explicitly_approved: { type: 'noul', noul: 0.92 },
  }
  const approved = await gate.evaluate({
    turnId: 't3',
    userPrompt: 'Yes, click Send now',
    command: { op: 'click', args: { label: 'Send' } },
  })
  assert.equal(approved.action, 'allow')
})

test('createConfirmGate fails open to executor regex backstop on off, non-OpenRouter, or timeout', async () => {
  let fetches = 0
  const offGate = createConfirmGate({
    getApiKey: () => 'sk-test',
    getBaseUrl: () => 'https://openrouter.ai/api/v1',
    getDecisionModelPolicy: () => 'off',
    fetchImpl: async () => { fetches += 1; throw new Error('should not fetch') },
  })
  const rOff = await offGate.evaluate({ command: { op: 'click', args: { label: 'Delete' } } })
  assert.equal(rOff.action, 'allow')
  assert.equal(rOff.reason, 'disabled')
  assert.equal(fetches, 0)

  const errGate = createConfirmGate({
    getApiKey: () => 'sk-test',
    getBaseUrl: () => 'https://openrouter.ai/api/v1',
    getDecisionModelPolicy: () => 'auto',
    fetchImpl: async () => new Response('boom', { status: 500 }),
  })
  const rErr = await errGate.evaluate({ command: { op: 'click', args: { label: 'Delete' } } })
  assert.equal(rErr.action, 'allow')
  assert.equal(rErr.status, 'http-error')
})
