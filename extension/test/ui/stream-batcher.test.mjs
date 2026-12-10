import test from 'node:test'
import assert from 'node:assert/strict'
import { createStreamBatcher } from '../../sidepanel/stream-batcher.js'

test('streamBatcher coalesces a 50-delta burst into a single flush', () => {
  const scheduled = []
  const flushed = []
  const batcher = createStreamBatcher({
    schedule: fn => {
      const id = scheduled.length + 1
      scheduled.push({ id, fn, cancelled: false })
      return id
    },
    cancelSchedule: id => {
      const entry = scheduled.find(item => item.id === id)
      if (entry) entry.cancelled = true
    },
    onFlush: (kind, text) => flushed.push({ kind, text }),
  })

  for (let i = 0; i < 50; i += 1) batcher.push('text', `${i},`)
  assert.equal(scheduled.length, 1)
  assert.equal(batcher.hasPending(), true)
  assert.equal(flushed.length, 0)

  scheduled[0].fn()
  assert.equal(batcher.hasPending(), false)
  assert.deepEqual(flushed, [{ kind: 'text', text: Array.from({ length: 50 }, (_, i) => `${i},`).join('') }])
})

test('streamBatcher flushes previous kind before switching reasoning <-> text and on flush()', () => {
  const scheduled = []
  const flushed = []
  const batcher = createStreamBatcher({
    schedule: fn => {
      const entry = { fn, cancelled: false }
      scheduled.push(entry)
      return entry
    },
    cancelSchedule: entry => { entry.cancelled = true },
    onFlush: (kind, text) => flushed.push({ kind, text }),
  })

  batcher.push('reasoning', 'step ')
  batcher.push('reasoning', 'one')
  batcher.push('text', 'final ')
  assert.deepEqual(flushed, [{ kind: 'reasoning', text: 'step one' }])
  assert.equal(scheduled[0].cancelled, true)

  batcher.push('reasoning', 'more')
  assert.deepEqual(flushed, [
    { kind: 'reasoning', text: 'step one' },
    { kind: 'text', text: 'final ' },
  ])
  assert.equal(batcher.flush(), true)
  assert.equal(batcher.flush(), false)
  assert.deepEqual(flushed, [
    { kind: 'reasoning', text: 'step one' },
    { kind: 'text', text: 'final ' },
    { kind: 'reasoning', text: 'more' },
  ])
})

test('streamBatcher auto-flushes at maxChunkChars and discard() drops pending chunks', () => {
  const scheduled = []
  const flushed = []
  const batcher = createStreamBatcher({
    maxChunkChars: 10,
    schedule: fn => {
      const entry = { fn, cancelled: false }
      scheduled.push(entry)
      return entry
    },
    cancelSchedule: entry => { entry.cancelled = true },
    onFlush: (kind, text) => flushed.push({ kind, text }),
  })

  batcher.push('text', '12345')
  batcher.push('text', '67890')
  assert.deepEqual(flushed, [{ kind: 'text', text: '1234567890' }])
  assert.equal(batcher.hasPending(), false)
  assert.equal(scheduled[0].cancelled, true)

  batcher.push('text', 'drop me')
  assert.equal(batcher.hasPending(), true)
  batcher.discard()
  assert.equal(batcher.hasPending(), false)
  assert.equal(scheduled[1].cancelled, true)
  assert.equal(flushed.length, 1)
})

test('streamBatcher handles synchronous schedule callbacks without losing deltas or recursing infinitely', () => {
  const flushed = []
  let cancelled = 0
  const batcher = createStreamBatcher({
    schedule: fn => {
      fn()
      return 99
    },
    cancelSchedule: () => { cancelled += 1 },
    onFlush: (kind, text) => flushed.push({ kind, text }),
  })

  batcher.push('reasoning', 'sync ')
  batcher.push('text', 'reply')
  assert.equal(batcher.hasPending(), false)
  assert.equal(cancelled, 0)
  assert.deepEqual(flushed, [
    { kind: 'reasoning', text: 'sync ' },
    { kind: 'text', text: 'reply' },
  ])
})
