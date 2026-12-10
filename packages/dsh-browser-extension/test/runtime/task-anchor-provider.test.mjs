import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, makeContext, startFakeBridge, waitFor } from '../provider-harness.mjs'

test('provider appends the task anchor to the newest tool result only, on every 20th call', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const claimed = fake.listeners.get('agent/inbox/claimed')
  assert.equal(typeof claimed, 'function')
  claimed({
    agent: { session: { id: 's1' } },
    message: { id: 'm1', content: [{ type: 'text', text: 'Rename every tab and stop' }] },
    turn: 1,
  })

  const tool = fake.tools.get('browser_screenshot')
  const anchored = []
  let anchorText = ''
  for (let call = 1; call <= 20; call += 1) {
    const value = await tool.execute({ detail: 'fast' }, {
      callId: `anchor-${call}`,
      signal: new AbortController().signal,
      agent: { session: { id: 's1' } },
    })
    const last = value.content.at(-1)
    if (last?.type === 'text' && typeof last.text === 'string' && last.text.startsWith('task anchor')) {
      anchored.push(call)
      anchorText = last.text
    }
  }
  assert.deepEqual(anchored, [20], 'only the 20th result may carry the anchor')
  assert.match(anchorText, /task anchor \(tool call 20 of this turn\): the user asked — Rename every tab and stop\./u)
})

test('an internal continuation notice never re-anchors or restarts the count', async t => {
  const { server, url } = await startFakeBridge()
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const fake = makeContext()
  apply(fake.ctx, { bridgeUrl: url, bridgeToken: 'test', requestTimeoutMs: 2_000 })
  t.after(() => fake.dispose())
  await waitFor(() => server.clients.size > 0)

  const claimed = fake.listeners.get('agent/inbox/claimed')
  const agent = { session: { id: 's1' } }
  claimed({ agent, message: { id: 'm1', content: [{ type: 'text', text: 'Original request' }] }, turn: 1 })

  const tool = fake.tools.get('browser_screenshot')
  const exec = call => ({ callId: `notice-${call}`, signal: new AbortController().signal, agent })
  for (let call = 1; call <= 19; call += 1) await tool.execute({ detail: 'fast' }, exec(call))

  claimed({
    agent,
    message: { id: 'n1', source: { kind: 'token-limit-continuation' }, content: [{ type: 'text', text: 'Continue.' }] },
    turn: 1,
  })

  const value = await tool.execute({ detail: 'fast' }, exec(20))
  const last = value.content.at(-1)
  assert.equal(last?.type, 'text')
  assert.match(last.text, /the user asked — Original request\./u)
})
