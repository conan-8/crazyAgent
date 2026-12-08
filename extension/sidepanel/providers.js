/**
 * Custom provider list for the side panel.
 *
 * A provider is an OpenAI-compatible gateway: a base URL, its API key, an
 * optional display name, and optional manually entered models. The list lives
 * in `chrome.storage.local` (this browser profile only) and is never logged or
 * forwarded to the companion in bulk — selecting a model configures the active
 * provider via `llm.configure`.
 */

export const PROVIDERS_KEY = 'crazyagent.providers'
export const PROVIDER_MAX = 12
export const PROVIDER_NAME_MAX_CHARS = 60
export const PROVIDER_BASE_URL_MAX_CHARS = 300
export const PROVIDER_API_KEY_MAX_CHARS = 500
export const MANUAL_MODEL_MAX = 50
export const MANUAL_MODEL_ID_MAX_CHARS = 200
export const MANUAL_MODEL_NAME_MAX_CHARS = 120
export const PROVIDER_PRESET_OTHER = 'other'

/** @type {ReadonlyArray<{id: string, label: string, baseUrl: string}>} */
export const PROVIDER_PRESETS = Object.freeze([
  Object.freeze({ id: 'openrouter', label: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1' }),
  Object.freeze({ id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1' }),
  Object.freeze({ id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1' }),
  Object.freeze({ id: 'google', label: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai' }),
])

const CONTROL_CHARS = /[\s\u0000-\u001f\u007f]/u
const CONTROL_CHARS_ONLY = /[\u0000-\u001f\u007f]/gu

const KNOWN_PROVIDER_NAMES = Object.freeze({
  'openrouter.ai': 'OpenRouter',
  'api.openai.com': 'OpenAI',
  'api.anthropic.com': 'Anthropic',
  'api.deepseek.com': 'DeepSeek',
  'generativelanguage.googleapis.com': 'Google',
  'api.groq.com': 'Groq',
  'api.x.ai': 'xAI',
  'api.mistral.ai': 'Mistral',
  'api.together.xyz': 'Together',
  'api.fireworks.ai': 'Fireworks',
  'api.moonshot.ai': 'Moonshot',
  'api.moonshot.cn': 'Moonshot',
})

/**
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeProviderName(value) {
  if (typeof value !== 'string') return ''
  return value.replace(CONTROL_CHARS_ONLY, ' ').replace(/\s+/gu, ' ').trim().slice(0, PROVIDER_NAME_MAX_CHARS)
}

/**
 * @param {unknown} value
 * @returns {string | null} the normalized base URL, or null when unusable
 */
export function normalizeProviderBaseUrl(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > PROVIDER_BASE_URL_MAX_CHARS) return null
  if (CONTROL_CHARS.test(trimmed)) return null
  if (!/^https?:\/\/[^/]+/u.test(trimmed)) return null
  const normalized = trimmed.replace(/\/+$/u, '')
  try {
    // Rejects hosts the URL parser cannot read; keeps the original text so the
    // user's casing and path stay exactly as typed.
    new URL(normalized)
  } catch {
    return null
  }
  return normalized
}

/**
 * @param {unknown} value
 * @returns {string | null} the trimmed key, or null when unusable
 */
export function normalizeProviderApiKey(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > PROVIDER_API_KEY_MAX_CHARS) return null
  if (CONTROL_CHARS.test(trimmed)) return null
  return trimmed
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
export function normalizeManualModelId(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > MANUAL_MODEL_ID_MAX_CHARS) return null
  if (CONTROL_CHARS.test(trimmed)) return null
  return trimmed
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeManualModelName(value) {
  if (typeof value !== 'string') return ''
  return value.replace(CONTROL_CHARS_ONLY, ' ').replace(/\s+/gu, ' ').trim().slice(0, MANUAL_MODEL_NAME_MAX_CHARS)
}

/**
 * @param {unknown} value
 * @returns {Array<{id: string, name: string}>}
 */
export function normalizeManualModels(value) {
  if (!Array.isArray(value)) return []
  /** @type {Array<{id: string, name: string}>} */
  const out = []
  const seen = new Set()
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const id = normalizeManualModelId(item.id)
    if (id === null || seen.has(id)) continue
    seen.add(id)
    const name = normalizeManualModelName(item.name) || id
    out.push({ id, name })
    if (out.length >= MANUAL_MODEL_MAX) break
  }
  return out
}

/**
 * A short, key-free label derived from the base URL.
 * @param {{baseUrl: string}} provider
 * @returns {string}
 */
export function providerLabel(provider) {
  const baseUrl = typeof provider?.baseUrl === 'string' ? provider.baseUrl : ''
  try {
    const url = new URL(baseUrl)
    const path = url.pathname.replace(/\/+$/u, '')
    return `${url.host}${path}`
  } catch {
    return baseUrl
  }
}

/**
 * Friendly provider name shown in the model selector and provider cards.
 * @param {{name?: string, baseUrl: string}} provider
 * @returns {string}
 */
export function providerDisplayName(provider) {
  const explicit = normalizeProviderName(provider?.name)
  if (explicit.length > 0) return explicit
  const baseUrl = typeof provider?.baseUrl === 'string' ? provider.baseUrl : ''
  try {
    const url = new URL(baseUrl)
    const known = KNOWN_PROVIDER_NAMES[url.hostname.toLowerCase()]
    if (known) return known
    return url.host || providerLabel(provider)
  } catch {
    return providerLabel(provider)
  }
}

/**
 * Never render a whole key: only a fixed-width tail, and only when the key is
 * long enough that the tail is not most of it.
 * @param {unknown} apiKey
 * @returns {string}
 */
export function maskApiKey(apiKey) {
  if (typeof apiKey !== 'string' || apiKey.length === 0) return 'no key'
  if (apiKey.length <= 8) return '••••'
  return `••••${apiKey.slice(-4)}`
}

/**
 * @typedef {{id: string, name: string, baseUrl: string, apiKey: string, manualModels: Array<{id: string, name: string}>}} ProviderEntry
 */

/**
 * @param {unknown} value
 * @returns {ProviderEntry[]}
 */
export function normalizeProviders(value) {
  if (!Array.isArray(value)) return []
  /** @type {ProviderEntry[]} */
  const out = []
  const seenIds = new Set()
  const seenUrls = new Set()
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const id = typeof item.id === 'string' && item.id.trim().length > 0 ? item.id.trim() : ''
    const baseUrl = normalizeProviderBaseUrl(item.baseUrl)
    const apiKey = normalizeProviderApiKey(item.apiKey)
    if (id.length === 0 || baseUrl === null || apiKey === null) continue
    if (seenIds.has(id) || seenUrls.has(baseUrl)) continue
    seenIds.add(id)
    seenUrls.add(baseUrl)
    out.push({
      id,
      name: normalizeProviderName(item.name),
      baseUrl,
      apiKey,
      manualModels: normalizeManualModels(item.manualModels),
    })
    if (out.length >= PROVIDER_MAX) break
  }
  return out
}

/**
 * @param {ProviderEntry[]} providers
 * @param {unknown} baseUrl
 * @returns {ProviderEntry | undefined}
 */
export function findProviderByBaseUrl(providers, baseUrl) {
  const normalized = normalizeProviderBaseUrl(baseUrl)
  if (normalized === null || !Array.isArray(providers)) return undefined
  return providers.find(provider => provider.baseUrl === normalized)
}

/**
 * Pick the first preset URL not yet in `providers`, or `other` once all presets
 * are already configured.
 * @param {ProviderEntry[]} providers
 * @returns {string}
 */
export function defaultProviderPreset(providers) {
  for (const preset of PROVIDER_PRESETS) {
    if (!findProviderByBaseUrl(providers, preset.baseUrl)) return preset.baseUrl
  }
  return PROVIDER_PRESET_OTHER
}

/**
 * Resolve the submitted base URL from either the preset select or custom input.
 * @param {unknown} presetValue
 * @param {unknown} customBaseUrl
 * @returns {string}
 */
export function resolveProviderBaseUrl(presetValue, customBaseUrl) {
  if (presetValue === PROVIDER_PRESET_OTHER) {
    return typeof customBaseUrl === 'string' ? customBaseUrl : ''
  }
  return typeof presetValue === 'string' ? presetValue : ''
}

/**
 * Add a provider, or replace the key (and optional name) of the one that
 * already uses this base URL.
 * @param {ProviderEntry[]} providers
 * @param {{baseUrl: unknown, apiKey: unknown, name?: unknown}} input
 * @param {string} id
 * @returns {{ok: true, providers: ProviderEntry[], provider: ProviderEntry, replaced: boolean} | {ok: false, error: string}}
 */
export function addProvider(providers, input, id) {
  const list = Array.isArray(providers) ? providers : []
  const baseUrl = normalizeProviderBaseUrl(input?.baseUrl)
  if (baseUrl === null) {
    return { ok: false, error: 'Base URL must start with http:// or https:// and contain no spaces' }
  }
  const apiKey = normalizeProviderApiKey(input?.apiKey)
  if (apiKey === null) {
    return { ok: false, error: 'Enter an API key (no spaces or line breaks)' }
  }
  const name = normalizeProviderName(input?.name)
  const existing = list.find(provider => provider.baseUrl === baseUrl)
  if (existing) {
    const provider = {
      ...existing,
      name: name || existing.name || '',
      apiKey,
      manualModels: normalizeManualModels(existing.manualModels),
    }
    return {
      ok: true,
      providers: list.map(item => (item.id === existing.id ? provider : item)),
      provider,
      replaced: true,
    }
  }
  if (list.length >= PROVIDER_MAX) {
    return { ok: false, error: `Remove a provider before adding another (maximum ${PROVIDER_MAX})` }
  }
  const providerId = typeof id === 'string' && id.trim().length > 0 ? id.trim() : ''
  if (providerId.length === 0) return { ok: false, error: 'Could not create the provider' }
  if (list.some(provider => provider.id === providerId)) {
    return { ok: false, error: 'Could not create the provider' }
  }
  const provider = { id: providerId, name, baseUrl, apiKey, manualModels: [] }
  return { ok: true, providers: [...list, provider], provider, replaced: false }
}

/**
 * @param {ProviderEntry[]} providers
 * @param {unknown} id
 * @returns {ProviderEntry[]}
 */
export function removeProvider(providers, id) {
  if (!Array.isArray(providers) || typeof id !== 'string') return Array.isArray(providers) ? providers : []
  return providers.filter(provider => provider.id !== id)
}

/**
 * Add or update a manually configured model under a saved provider.
 * @param {ProviderEntry[]} providers
 * @param {unknown} providerId
 * @param {{id: unknown, name?: unknown}} input
 * @returns {{ok: true, providers: ProviderEntry[], model: {id: string, name: string}, replaced: boolean} | {ok: false, error: string}}
 */
export function addManualModel(providers, providerId, input) {
  const list = Array.isArray(providers) ? providers : []
  const target = typeof providerId === 'string' ? list.find(provider => provider.id === providerId) : undefined
  if (!target) return { ok: false, error: 'Provider not found' }
  const id = normalizeManualModelId(input?.id)
  if (id === null) {
    return { ok: false, error: 'Enter a model name / ID with no spaces' }
  }
  const name = normalizeManualModelName(input?.name) || id
  const current = normalizeManualModels(target.manualModels)
  const existing = current.find(model => model.id === id)
  if (existing) {
    const model = { id, name }
    const nextModels = current.map(item => (item.id === id ? model : item))
    return {
      ok: true,
      providers: list.map(provider => (provider.id === target.id ? { ...provider, manualModels: nextModels } : provider)),
      model,
      replaced: true,
    }
  }
  if (current.length >= MANUAL_MODEL_MAX) {
    return { ok: false, error: `Remove a manual model before adding another (maximum ${MANUAL_MODEL_MAX})` }
  }
  const model = { id, name }
  const nextModels = [...current, model]
  return {
    ok: true,
    providers: list.map(provider => (provider.id === target.id ? { ...provider, manualModels: nextModels } : provider)),
    model,
    replaced: false,
  }
}

/**
 * @param {ProviderEntry[]} providers
 * @param {unknown} providerId
 * @param {unknown} modelId
 * @returns {ProviderEntry[]}
 */
export function removeManualModel(providers, providerId, modelId) {
  if (!Array.isArray(providers) || typeof providerId !== 'string' || typeof modelId !== 'string') {
    return Array.isArray(providers) ? providers : []
  }
  return providers.map(provider => {
    if (provider.id !== providerId) return provider
    const current = normalizeManualModels(provider.manualModels)
    const nextModels = current.filter(model => model.id !== modelId)
    if (nextModels.length === current.length) return provider
    return { ...provider, manualModels: nextModels }
  })
}
