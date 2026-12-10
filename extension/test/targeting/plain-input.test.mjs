import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

import * as browser from '../../sidepanel/browser.js'

test('native picker values accept human dates and times without local-timezone conversion', () => {
  assert.equal(browser.nativeInputValueFor('date', 'March 14, 2025'), '2025-03-14')
  assert.equal(browser.nativeInputValueFor('date', '14 Mar 2025'), '2025-03-14')
  assert.equal(browser.nativeInputValueFor('date', '2024-02-29'), '2024-02-29')
  assert.equal(browser.nativeInputValueFor('time', '1:30 pm'), '13:30')
  assert.equal(browser.nativeInputValueFor('time', '12:05 a.m.'), '00:05')
  assert.equal(browser.nativeInputValueFor('month', 'March 2025'), '2025-03')
  assert.equal(browser.nativeInputValueFor('datetime-local', 'March 14, 2025 1:30 pm'), '2025-03-14T13:30')
  assert.equal(browser.nativeInputValueFor('datetime-local', '2025-03-14 13:30'), '2025-03-14T13:30')
})

test('native picker values reject invalid or unrecognized input instead of clearing the field', () => {
  for (const [type, value] of [
    ['date', 'not a date'], ['date', '2025-02-29'], ['date', '2025-13-01'],
    ['time', '25:00'], ['time', '13:30 pm'], ['month', '2025-13'],
    ['datetime-local', 'March 14, 2025'],
  ]) assert.equal(browser.nativeInputValueFor(type, value), null, `${type}: ${value}`)
  assert.equal(browser.nativeInputValueFor('date', ''), '')
  assert.equal(browser.nativeInputValueFor('text', 'March 14, 2025'), 'March 14, 2025')
})

test('plain-input plans use final-key validation except for bounded autocomplete streaming', () => {
  assert.deepEqual(browser.planPlainTextInput('https://example.com/image.png'), {
    bulk: 'https://example.com/image.png', characters: ['g'], finalValidationOnly: true,
  })
  assert.deepEqual(browser.planPlainTextInput('A'), { bulk: 'A', characters: ['A'], finalValidationOnly: true })
  assert.deepEqual(browser.planPlainTextInput('x😀'), { bulk: 'x😀', characters: ['😀'], finalValidationOnly: true })
  assert.deepEqual(browser.planPlainTextInput('city', { autocomplete: true }), {
    bulk: '', characters: ['c', 'i', 't', 'y'],
  })
  assert.equal(browser.planPlainTextInput('x'.repeat(80), { autocomplete: true }).characters.length, 80)
  assert.deepEqual(browser.planPlainTextInput('x'.repeat(81), { autocomplete: true }), {
    bulk: 'x'.repeat(81), characters: ['x'], finalValidationOnly: true,
  })
  assert.deepEqual(browser.planPlainTextInput(''), { bulk: '', characters: [] })
})

test('label-less password readback uses selection offsets without exposing the old or new password', () => {
  const field = {
    tagName: 'INPUT', type: 'password', value: 'old', isContentEditable: false,
    selectionStart: 0, selectionEnd: 3, parentElement: null,
    getAttribute: () => null, hasAttribute: () => false,
    getBoundingClientRect: () => ({ left: 10, top: 10, right: 310, bottom: 40, width: 300, height: 30 }),
  }
  const context = {
    document: {
      activeElement: field, title: 'Password fixture', documentElement: {},
      body: { innerText: '' }, hasFocus: () => true,
    },
    window: { frameElement: null },
    location: { href: 'https://example.test/login' },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    MutationObserver: class { observe() {} disconnect() {} },
    performance: { now: () => 100 },
  }
  const probe = (phase, expected) => runInNewContext(`(${browser.contentProbePage.toString()})(${JSON.stringify(phase)}, false, ${JSON.stringify(expected)})`, context)
  const before = probe('start')
  assert.equal(before.focus.preview, '[password 3 chars]')
  assert.equal(before.focus.value, undefined)
  field.value = 'hunter3'
  const after = probe('end', { text: 'hunter3' })
  assert.equal(after.focus.matchesExpected, true)
  assert.equal(after.focus.preview, '[password 7 chars]')
  assert.equal(after.focus.value, undefined)
  assert.equal(after.recoveryValue, undefined)
})
