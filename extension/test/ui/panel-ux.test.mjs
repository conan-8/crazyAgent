import test from 'node:test'
import assert from 'node:assert/strict'
import { PROMPT_HISTORY_LIMIT, createPromptHistory, errorHelp } from '../../sidepanel/panel-ux.js'

test('prompt history recalls older prompts and restores the unsent draft', () => {
  const history = createPromptHistory()
  assert.equal(history.previous('draft'), undefined, 'nothing sent yet')

  history.push('first prompt')
  history.push('second prompt')
  history.push('second prompt')
  assert.deepEqual(history.entries, ['first prompt', 'second prompt'], 'consecutive duplicates are stored once')

  assert.equal(history.previous('unsent draft'), 'second prompt')
  assert.equal(history.previous(), 'first prompt')
  assert.equal(history.previous(), 'first prompt', 'the oldest entry repeats')
  assert.equal(history.next(), 'second prompt')
  assert.equal(history.next(), 'unsent draft', 'past the newest entry the draft comes back')
  assert.equal(history.next(), undefined, 'there is nothing newer than the draft')
})

test('prompt history is bounded, ignores blank sends, and restarts after a send', () => {
  const history = createPromptHistory(3)
  for (const text of ['a', 'b', 'c', 'd']) history.push(text)
  assert.equal(history.size, 3)
  assert.deepEqual(history.entries, ['b', 'c', 'd'])
  history.push('   ')
  assert.equal(history.size, 3, 'a blank send records nothing')

  assert.equal(history.previous(''), 'd')
  history.push('e')
  assert.equal(history.previous(''), 'e', 'a new send restarts the recall cursor')
  assert.equal(createPromptHistory().size, 0)
  assert.equal(PROMPT_HISTORY_LIMIT, 50)
})

test('error help maps known provider failures to existing panel actions', () => {
  const key = errorHelp('Request failed with status 401: invalid api key')
  assert.equal(key.id, 'key')
  assert.deepEqual(key.actions, [{ id: 'settings', label: 'Update key' }])

  const credits = errorHelp({ status: 402, message: 'insufficient credits' })
  assert.equal(credits.id, 'credits')
  assert.deepEqual(credits.actions.map(action => action.id), ['settings', 'model'])

  const model = errorHelp('404 model_not_found: no such model')
  assert.equal(model.id, 'model')
  assert.deepEqual(model.actions, [{ id: 'model', label: 'Change model' }])

  const rate = errorHelp('429 Too Many Requests')
  assert.equal(rate.id, 'rate-limit')
  assert.deepEqual(rate.actions, [{ id: 'model', label: 'Change model' }])
})

test('error help stays silent for unrelated text and empty input', () => {
  assert.equal(errorHelp('SCRIPT_TIMEOUT: the page script did not finish'), undefined)
  assert.equal(errorHelp(''), undefined)
  assert.equal(errorHelp(undefined), undefined)
  assert.equal(errorHelp({}), undefined)
})
