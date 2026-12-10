import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MANUAL_MODEL_MAX,
  PROVIDER_MAX,
  PROVIDER_PRESETS,
  PROVIDER_PRESET_OTHER,
  addManualModel,
  addProvider,
  defaultProviderPreset,
  findProviderByBaseUrl,
  maskApiKey,
  normalizeProviderApiKey,
  normalizeProviderBaseUrl,
  normalizeProviders,
  providerDisplayName,
  providerLabel,
  removeManualModel,
  removeProvider,
  resolveProviderBaseUrl,
} from '../../sidepanel/providers.js'

test('providers normalize base URLs and reject unusable ones', () => {
  assert.equal(normalizeProviderBaseUrl(' https://openrouter.ai/api/v1/ '), 'https://openrouter.ai/api/v1')
  assert.equal(normalizeProviderBaseUrl('http://localhost:1234/v1//'), 'http://localhost:1234/v1')
  assert.equal(normalizeProviderBaseUrl(''), null)
  assert.equal(normalizeProviderBaseUrl('openrouter.ai/api/v1'), null)
  assert.equal(normalizeProviderBaseUrl('ftp://example.com'), null)
  assert.equal(normalizeProviderBaseUrl('https://exa mple.com/v1'), null)
  assert.equal(normalizeProviderBaseUrl('https://example.com/\nv1'), null)
  assert.equal(normalizeProviderBaseUrl(`https://example.com/${'a'.repeat(400)}`), null)
  assert.equal(normalizeProviderBaseUrl(42), null)
})

test('providers normalize API keys and reject unusable ones', () => {
  assert.equal(normalizeProviderApiKey('  sk-or-v1-abc  '), 'sk-or-v1-abc')
  assert.equal(normalizeProviderApiKey(''), null)
  assert.equal(normalizeProviderApiKey('   '), null)
  assert.equal(normalizeProviderApiKey('sk-or v1'), null)
  assert.equal(normalizeProviderApiKey('sk-or\nv1'), null)
  assert.equal(normalizeProviderApiKey('k'.repeat(501)), null)
  assert.equal(normalizeProviderApiKey(null), null)
})

test('providers label and display name from explicit name, well-known host, or base URL', () => {
  assert.equal(providerLabel({ baseUrl: 'https://openrouter.ai/api/v1' }), 'openrouter.ai/api/v1')
  assert.equal(providerLabel({ baseUrl: 'http://localhost:1234/v1' }), 'localhost:1234/v1')
  assert.equal(providerLabel({ baseUrl: 'https://api.example.com' }), 'api.example.com')
  assert.equal(providerDisplayName({ name: 'My Gateway', baseUrl: 'https://openrouter.ai/api/v1' }), 'My Gateway')
  assert.equal(providerDisplayName({ name: '', baseUrl: 'https://openrouter.ai/api/v1' }), 'OpenRouter')
  assert.equal(providerDisplayName({ baseUrl: 'https://api.openai.com/v1' }), 'OpenAI')
  assert.equal(providerDisplayName({ baseUrl: 'https://api.anthropic.com/v1' }), 'Anthropic')
  assert.equal(providerDisplayName({ baseUrl: 'http://localhost:1234/v1' }), 'localhost:1234')
  assert.equal(maskApiKey('sk-or-v1-1234567890abcd'), '••••abcd')
  assert.equal(maskApiKey('short'), '••••')
  assert.equal(maskApiKey(''), 'no key')
  assert.equal(maskApiKey(undefined), 'no key')
})

test('providers normalize a stored list defensively including legacy entries', () => {
  assert.deepEqual(normalizeProviders(null), [])
  assert.deepEqual(normalizeProviders('nope'), [])
  const list = normalizeProviders([
    { id: 'p1', baseUrl: 'https://a.example/v1/', apiKey: 'key-a' },
    { id: 'p1', baseUrl: 'https://b.example/v1', apiKey: 'key-b' },
    { id: 'p2', baseUrl: 'https://a.example/v1', apiKey: 'duplicate-url' },
    { id: '', baseUrl: 'https://c.example/v1', apiKey: 'key-c' },
    { id: 'p3', baseUrl: 'not-a-url', apiKey: 'key-d' },
    { id: 'p4', baseUrl: 'https://d.example/v1', apiKey: '' },
    null,
  ])
  assert.deepEqual(list, [{
    id: 'p1',
    name: '',
    baseUrl: 'https://a.example/v1',
    apiKey: 'key-a',
    manualModels: [],
  }])
})

test('providers add, replace by base URL preserving manual models, and cap the list', () => {
  const first = addProvider([], { name: 'Gateway One', baseUrl: 'https://a.example/v1/', apiKey: ' key-a ' }, 'p1')
  assert.equal(first.ok, true)
  assert.equal(first.replaced, false)
  assert.deepEqual(first.provider, {
    id: 'p1',
    name: 'Gateway One',
    baseUrl: 'https://a.example/v1',
    apiKey: 'key-a',
    manualModels: [],
  })

  const withManual = addManualModel(first.providers, 'p1', { id: 'custom/m1', name: 'Custom M1' })
  assert.equal(withManual.ok, true)

  const replaced = addProvider(withManual.providers, { baseUrl: 'https://a.example/v1', apiKey: 'key-a2' }, 'p2')
  assert.equal(replaced.ok, true)
  assert.equal(replaced.replaced, true)
  assert.deepEqual(replaced.providers, [{
    id: 'p1',
    name: 'Gateway One',
    baseUrl: 'https://a.example/v1',
    apiKey: 'key-a2',
    manualModels: [{ id: 'custom/m1', name: 'Custom M1' }],
  }])

  const bad = addProvider(first.providers, { baseUrl: 'nope', apiKey: 'key' }, 'p3')
  assert.equal(bad.ok, false)
  assert.match(bad.error, /Base URL/)
  const noKey = addProvider(first.providers, { baseUrl: 'https://b.example/v1', apiKey: '  ' }, 'p3')
  assert.equal(noKey.ok, false)
  assert.match(noKey.error, /API key/)
  const noId = addProvider(first.providers, { baseUrl: 'https://b.example/v1', apiKey: 'key' }, '')
  assert.equal(noId.ok, false)

  const full = Array.from({ length: PROVIDER_MAX }, (_, index) => ({
    id: `p${index}`,
    name: '',
    baseUrl: `https://host${index}.example/v1`,
    apiKey: `key-${index}`,
    manualModels: [],
  }))
  const overflow = addProvider(full, { baseUrl: 'https://extra.example/v1', apiKey: 'key' }, 'px')
  assert.equal(overflow.ok, false)
  assert.match(overflow.error, /maximum/)
})

test('providers find by base URL and remove by id', () => {
  const providers = [
    { id: 'p1', name: '', baseUrl: 'https://a.example/v1', apiKey: 'key-a', manualModels: [] },
    { id: 'p2', name: '', baseUrl: 'https://b.example/v1', apiKey: 'key-b', manualModels: [] },
  ]
  assert.equal(findProviderByBaseUrl(providers, 'https://b.example/v1/')?.id, 'p2')
  assert.equal(findProviderByBaseUrl(providers, 'https://c.example/v1'), undefined)
  assert.equal(findProviderByBaseUrl(providers, 'nope'), undefined)
  assert.deepEqual(removeProvider(providers, 'p1'), [providers[1]])
  assert.deepEqual(removeProvider(providers, 'missing'), providers)
  assert.deepEqual(removeProvider(null, 'p1'), [])
})

test('manual models validate, upsert display names, cap per provider, and remove cleanly', () => {
  const base = [{ id: 'p1', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-1234', manualModels: [] }]
  assert.equal(addManualModel(base, 'missing', { id: 'gpt-4o' }).ok, false)
  assert.equal(addManualModel(base, 'p1', { id: 'bad id' }).ok, false)

  const added = addManualModel(base, 'p1', { id: 'gpt-4o', name: 'GPT-4o' })
  assert.equal(added.ok, true)
  assert.equal(added.replaced, false)
  assert.deepEqual(added.providers[0].manualModels, [{ id: 'gpt-4o', name: 'GPT-4o' }])

  const updated = addManualModel(added.providers, 'p1', { id: 'gpt-4o', name: 'GPT 4o Custom' })
  assert.equal(updated.ok, true)
  assert.equal(updated.replaced, true)
  assert.deepEqual(updated.providers[0].manualModels, [{ id: 'gpt-4o', name: 'GPT 4o Custom' }])

  const fallbackName = addManualModel(updated.providers, 'p1', { id: 'o3-mini', name: '' })
  assert.equal(fallbackName.ok, true)
  assert.deepEqual(fallbackName.model, { id: 'o3-mini', name: 'o3-mini' })

  const removed = removeManualModel(fallbackName.providers, 'p1', 'gpt-4o')
  assert.deepEqual(removed[0].manualModels, [{ id: 'o3-mini', name: 'o3-mini' }])

  const capped = [{
    ...base[0],
    manualModels: Array.from({ length: MANUAL_MODEL_MAX }, (_, idx) => ({ id: `m-${idx}`, name: `M ${idx}` })),
  }]
  const over = addManualModel(capped, 'p1', { id: 'm-extra', name: 'Extra' })
  assert.equal(over.ok, false)
  assert.match(over.error, /maximum/)
})

test('provider presets, default selection, and custom fallback behave cleanly', () => {
  assert.ok(PROVIDER_PRESETS.length >= 3)
  assert.ok(PROVIDER_PRESETS.some(item => item.id === 'openrouter' && item.baseUrl === 'https://openrouter.ai/api/v1'))
  assert.ok(PROVIDER_PRESETS.some(item => item.id === 'deepseek' && item.baseUrl === 'https://api.deepseek.com/v1'))
  for (const preset of PROVIDER_PRESETS) {
    assert.equal(normalizeProviderBaseUrl(preset.baseUrl), preset.baseUrl)
    assert.ok(providerDisplayName({ baseUrl: preset.baseUrl }).length > 0)
  }

  assert.equal(defaultProviderPreset([]), PROVIDER_PRESETS[0].baseUrl)
  assert.equal(
    defaultProviderPreset([{ id: 'p1', name: '', baseUrl: PROVIDER_PRESETS[0].baseUrl, apiKey: 'sk-1', manualModels: [] }]),
    PROVIDER_PRESETS[1].baseUrl,
  )
  const allPresetsConfigured = PROVIDER_PRESETS.map((preset, idx) => ({
    id: `p${idx}`,
    name: '',
    baseUrl: preset.baseUrl,
    apiKey: `sk-${idx}`,
    manualModels: [],
  }))
  assert.equal(defaultProviderPreset(allPresetsConfigured), PROVIDER_PRESET_OTHER)

  assert.equal(
    resolveProviderBaseUrl('https://openrouter.ai/api/v1', 'https://ignored.example/v1'),
    'https://openrouter.ai/api/v1',
  )
  assert.equal(
    resolveProviderBaseUrl(PROVIDER_PRESET_OTHER, 'https://custom.example/v1'),
    'https://custom.example/v1',
  )
  assert.equal(resolveProviderBaseUrl(PROVIDER_PRESET_OTHER, null), '')
  assert.equal(resolveProviderBaseUrl(undefined, 'https://custom.example/v1'), '')
})
