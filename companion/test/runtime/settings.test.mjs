import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_SETTINGS, normalizeDecisionModelPolicy, readSettings, writeSettings } from '../../settings.mjs'

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'crazyagent-settings-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('missing, malformed, or foreign settings files fall back to defaults', t => {
  const dir = tempDir(t)
  const path = join(dir, 'settings.json')
  assert.deepEqual(readSettings(path), { confirmIrreversible: false, watchAutoSteer: true, diaryAutoSuggest: true, decisionModel: 'auto' })
  writeFileSync(path, 'not json')
  assert.deepEqual(readSettings(path), DEFAULT_SETTINGS)
  writeFileSync(path, '[]')
  assert.deepEqual(readSettings(path), DEFAULT_SETTINGS)
  writeFileSync(path, JSON.stringify({ confirmIrreversible: 'yes', other: true }))
  assert.deepEqual(readSettings(path), { confirmIrreversible: false, watchAutoSteer: true, diaryAutoSuggest: true, decisionModel: 'auto' })
  writeFileSync(path, JSON.stringify({ confirmIrreversible: true, watchAutoSteer: false, diaryAutoSuggest: false, decisionModel: 'off' }))
  assert.deepEqual(readSettings(path), { confirmIrreversible: true, watchAutoSteer: false, diaryAutoSuggest: false, decisionModel: 'off' })
})

test('writeSettings persists only the normalized settings, atomically and owner-only', t => {
  const dir = tempDir(t)
  const path = join(dir, 'settings.json')
  assert.deepEqual(writeSettings(path, { confirmIrreversible: true, watchAutoSteer: false, diaryAutoSuggest: false, decisionModel: 'liquid/d1.3-ultra' }), { confirmIrreversible: true, watchAutoSteer: false, diaryAutoSuggest: false, decisionModel: 'liquid/d1.3-ultra' })
  assert.deepEqual(readSettings(path), { confirmIrreversible: true, watchAutoSteer: false, diaryAutoSuggest: false, decisionModel: 'liquid/d1.3-ultra' })
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { confirmIrreversible: true, watchAutoSteer: false, diaryAutoSuggest: false, decisionModel: 'liquid/d1.3-ultra' })
  assert.equal(readFileSync(path, 'utf8').includes('other'), false)
  // A non-boolean never turns confirmIrreversible on; omitted watchAutoSteer/diaryAutoSuggest stay true and decisionModel stays auto.
  writeSettings(path, { confirmIrreversible: 'true', decisionModel: 'bad model with spaces' })
  assert.deepEqual(readSettings(path), { confirmIrreversible: false, watchAutoSteer: true, diaryAutoSuggest: true, decisionModel: 'auto' })
  writeSettings(path, undefined)
  assert.deepEqual(readSettings(path), { confirmIrreversible: false, watchAutoSteer: true, diaryAutoSuggest: true, decisionModel: 'auto' })
  assert.equal(normalizeDecisionModelPolicy('OFF'), 'off')
  assert.equal(normalizeDecisionModelPolicy('liquid/d1.3-ultra'), 'liquid/d1.3-ultra')
  const mode = process.platform === 'win32' ? null : statSync(path).mode & 0o777
  if (mode !== null) assert.equal(mode, 0o600)
})
