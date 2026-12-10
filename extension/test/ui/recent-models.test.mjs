import test from 'node:test'
import assert from 'node:assert/strict'
import {
  RECENT_MODELS_LIMIT,
  baseModelId,
  normalizeRecentModels,
  pickRecentEntries,
  recordRecentModel,
  sameRecentModels,
} from '../../sidepanel/recent-models.js'

const OR = 'https://openrouter.ai/api/v1'
const DS = 'https://api.deepseek.com/v1'

test('baseModelId keeps the model id and rejects non-strings', () => {
  assert.equal(baseModelId('deepseek/deepseek-v4.1'), 'deepseek/deepseek-v4.1')
  assert.equal(baseModelId('deepseek/deepseek-v4.1:nitro'), 'deepseek/deepseek-v4.1:nitro')
  assert.equal(baseModelId(undefined), '')
})

test('recordRecentModel puts the newest first, dedupes, and caps at five', () => {
  let list = []
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) list = recordRecentModel(list, { baseUrl: OR, id })
  assert.equal(RECENT_MODELS_LIMIT, 5)
  assert.deepEqual(list.map(item => item.id), ['f', 'e', 'd', 'c', 'b'])
  list = recordRecentModel(list, { baseUrl: OR, id: 'c' })
  assert.deepEqual(list.map(item => item.id), ['c', 'f', 'e', 'd', 'b'])
})

test('distinct model ids stay distinct recent models', () => {
  let list = recordRecentModel([], { baseUrl: OR, id: 'x/model' })
  list = recordRecentModel(list, { baseUrl: OR, id: 'x/model:nitro' })
  assert.deepEqual(list, [{ baseUrl: OR, id: 'x/model:nitro' }, { baseUrl: OR, id: 'x/model' }])
})

test('the same model id on two providers stays two entries', () => {
  let list = recordRecentModel([], { baseUrl: OR, id: 'm' })
  list = recordRecentModel(list, { baseUrl: DS, id: 'm' })
  assert.deepEqual(list, [{ baseUrl: DS, id: 'm' }, { baseUrl: OR, id: 'm' }])
})

test('recordRecentModel ignores incomplete models without losing the list', () => {
  const list = recordRecentModel([], { baseUrl: OR, id: 'm' })
  assert.deepEqual(recordRecentModel(list, { baseUrl: '', id: 'n' }), list)
  assert.deepEqual(recordRecentModel(list, { baseUrl: OR }), list)
})

test('normalizeRecentModels rejects malformed storage', () => {
  assert.deepEqual(normalizeRecentModels(null), [])
  assert.deepEqual(normalizeRecentModels('nope'), [])
  assert.deepEqual(normalizeRecentModels([
    null,
    { baseUrl: OR },
    { baseUrl: OR, id: 'a:nitro' },
    { baseUrl: OR, id: 'a' },
    { baseUrl: OR, id: 'b', extra: true },
  ]), [{ baseUrl: OR, id: 'a:nitro' }, { baseUrl: OR, id: 'a' }, { baseUrl: OR, id: 'b' }])
})

test('sameRecentModels compares order and identity', () => {
  const a = [{ baseUrl: OR, id: 'a' }, { baseUrl: OR, id: 'b' }]
  assert.equal(sameRecentModels(a, [{ baseUrl: OR, id: 'a' }, { baseUrl: OR, id: 'b:nitro' }]), false)
  assert.equal(sameRecentModels(a, [...a].reverse()), false)
  assert.equal(sameRecentModels(a, a.slice(0, 1)), false)
})

test('pickRecentEntries returns available entries in recent order and skips missing ones', () => {
  const entry = (baseUrl, id) => ({ provider: { baseUrl }, model: { id }, displayName: id })
  const entries = [entry(OR, 'a'), entry(OR, 'b:nitro'), entry(DS, 'c')]
  const recent = [
    { baseUrl: DS, id: 'c' },
    { baseUrl: OR, id: 'gone' },
    { baseUrl: OR, id: 'b' },
    { baseUrl: DS, id: 'a' },
  ]
  assert.deepEqual(pickRecentEntries(entries, recent).map(item => item.model.id), ['c'])
})
