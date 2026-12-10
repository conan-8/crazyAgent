export function sitePacksForUrl(value) {
  if (typeof value !== 'string') return []
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname === 'docs.google.com'
      && /^\/document\/(?:u\/\d+\/)?d\//u.test(url.pathname) ? ['docs'] : []
  } catch {
    return []
  }
}

export function createSitePackRuntime({ ctx, logEvent = () => {} }) {
  const definitions = new Map()
  const docsBySession = new Map()
  let unregisters = []
  let currentSessionId
  let pendingDocs = false
  let disposed = false

  const disarm = reason => {
    if (unregisters.length === 0) return
    for (const unregister of unregisters.splice(0)) {
      try {
        unregister()
      } catch {
        // Disposal continues so one pack cannot block the rest of cleanup.
      }
    }
    logEvent('site.pack.disarmed', { pack: 'docs', reason }, 'info')
  }

  const arm = (sessionId, reason) => {
    if (disposed) return false
    if (sessionId !== undefined) docsBySession.set(sessionId, true)
    if (unregisters.length === 0) {
      for (const definition of definitions.get('docs') ?? []) {
        unregisters.push(ctx.tools.register(definition))
      }
      logEvent('site.pack.armed', { pack: 'docs', reason, tools: unregisters.length }, 'info')
    }
    if (sessionId !== undefined) currentSessionId = sessionId
    return true
  }

  return {
    register(pack, definition) {
      const list = definitions.get(pack) ?? []
      list.push(definition)
      definitions.set(pack, list)
      if (pack === 'docs' && unregisters.length > 0) unregisters.push(ctx.tools.register(definition))
    },

    setTurnContext(frame) {
      pendingDocs = frame?.docsMode === true
      if (pendingDocs) arm(currentSessionId, 'turn-context')
      else if (currentSessionId === undefined) disarm('turn-context')
    },

    claim(agent) {
      const value = agent?.session?.id
      if (value === undefined || value === null) return
      const sessionId = String(value)
      if (currentSessionId !== sessionId) {
        disarm('session-switch')
        currentSessionId = sessionId
        docsBySession.clear()
      }
      if (pendingDocs) arm(sessionId, 'turn')
      else if (docsBySession.get(sessionId) === true) arm(sessionId, 'pinned')
    },

    observeBridgeResult(sessionId, command, error, value) {
      if (disposed || error || sessionId === undefined || sessionId === null) return
      const key = String(sessionId)
      const docsActive = sitePacksForUrl(value?.tab?.url).includes('docs') || value?.docsDocumentTabOpen === true
      const docsOpen = command?.op === 'tabs.list' && Array.isArray(value?.tabs)
        && value.tabs.some(tab => sitePacksForUrl(tab?.url).includes('docs'))
      if (!docsActive && !docsOpen) return
      docsBySession.set(key, true)
      if (currentSessionId === undefined || currentSessionId === key) arm(key, 'browser-result')
    },

    resetSession(sessionId) {
      const key = sessionId === undefined || sessionId === null ? undefined : String(sessionId)
      if (key === undefined) return
      const rearm = docsBySession.get(key) === true
      docsBySession.delete(key)
      if (currentSessionId !== key) return
      logEvent('site.pack.reset', { pack: 'docs', rearm }, 'info')
      disarm('reset')
      if (rearm) arm(key, 'compaction')
    },

    dispose() {
      disposed = true
      docsBySession.clear()
      disarm('dispose')
    },
  }
}
