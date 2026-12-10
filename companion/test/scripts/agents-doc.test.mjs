import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const AGENTS_PATH = join(ROOT, 'AGENTS.md')
const INVARIANTS_DIR = join(ROOT, 'docs', 'invariants')
const AGENTS_MAX_BYTES = 12_000

test('AGENTS.md stays under the 12 KB ceiling to avoid harness truncation', () => {
  const bytes = Buffer.byteLength(readFileSync(AGENTS_PATH, 'utf8'), 'utf8')
  assert.ok(
    bytes <= AGENTS_MAX_BYTES,
    `AGENTS.md is ${bytes} bytes (limit ${AGENTS_MAX_BYTES}); move subsystem details into docs/invariants/*.md or docs/STATUS.md instead of appending to AGENTS.md`,
  )
})

test('AGENTS.md keeps Repository safety near the top', () => {
  const text = readFileSync(AGENTS_PATH, 'utf8')
  const heading = '## Repository safety'
  const idx = text.indexOf(heading)
  assert.ok(idx >= 0, `AGENTS.md must include "${heading}"`)
  const offsetBytes = Buffer.byteLength(text.slice(0, idx), 'utf8')
  assert.ok(
    offsetBytes <= 1_000,
    `"${heading}" starts at byte ${offsetBytes}; keep it near the top of AGENTS.md`,
  )
})

test('AGENTS.md links resolve and every docs/invariants/*.md file is indexed', () => {
  const text = readFileSync(AGENTS_PATH, 'utf8')
  const links = [...text.matchAll(/\]\(([^)#\s]+)(?:#[^)]+)?\)/g)].map((m) => m[1])
  const referencedInvariants = new Set()

  for (const target of links) {
    if (/^[a-z]+:/i.test(target)) continue
    const abs = resolve(ROOT, target)
    assert.ok(existsSync(abs), `AGENTS.md references missing file: ${target}`)
    assert.ok(statSync(abs).size > 0, `AGENTS.md references empty file: ${target}`)
    if (target.startsWith('docs/invariants/')) {
      referencedInvariants.add(target.slice('docs/invariants/'.length))
    }
  }

  const actualInvariants = readdirSync(INVARIANTS_DIR)
    .filter((name) => name.endsWith('.md'))
    .sort()
  assert.ok(actualInvariants.length > 0, 'docs/invariants/ must contain invariant docs')
  for (const name of actualInvariants) {
    assert.ok(
      referencedInvariants.has(name),
      `docs/invariants/${name} is not indexed in AGENTS.md`,
    )
  }
})
