export function sitePacksForUrl(value) {
  if (typeof value !== 'string') return []
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.hostname !== 'docs.google.com') return []
    if (/^\/document\/(?:u\/\d+\/)?d\//u.test(url.pathname)) return ['google_workspace', 'docs']
    if (/^\/spreadsheets\/(?:u\/\d+\/)?d\//u.test(url.pathname)) return ['google_workspace', 'sheets']
    if (/^\/presentation\/(?:u\/\d+\/)?d\//u.test(url.pathname)) return ['google_workspace', 'slides']
    return []
  } catch {
    return []
  }
}

export function createSitePackRuntime({ ctx, logEvent = () => {} }) {
  const definitions = new Map()
  const armedBySession = new Map()
  const unregistersByPack = new Map()
  let currentSessionId
  let pendingPacks = new Set()
  let disposed = false

  const packsFromTurnContext = frame => {
    const packs = new Set()
    if (frame?.docsMode === true) {
      packs.add('google_workspace')
      packs.add('docs')
    }
    if (frame?.sheetsMode === true) {
      packs.add('google_workspace')
      packs.add('sheets')
    }
    if (frame?.slidesMode === true) {
      packs.add('google_workspace')
      packs.add('slides')
    }
    if (Array.isArray(frame?.sitePacks)) {
      for (const pack of frame.sitePacks) {
        if (typeof pack === 'string' && pack.length > 0) packs.add(pack)
      }
    }
    return packs
  }

  const disarmPack = (pack, reason) => {
    const list = unregistersByPack.get(pack)
    if (!list || list.length === 0) {
      unregistersByPack.delete(pack)
      return
    }
    for (const unregister of list.splice(0)) {
      try {
        unregister()
      } catch {
        // Disposal continues so one pack cannot block the rest of cleanup.
      }
    }
    unregistersByPack.delete(pack)
    logEvent('site.pack.disarmed', { pack, reason }, 'info')
  }

  const disarmAll = reason => {
    for (const pack of [...unregistersByPack.keys()]) disarmPack(pack, reason)
  }

  const armPack = (pack, sessionId, reason) => {
    if (disposed) return false
    if (sessionId !== undefined) {
      let set = armedBySession.get(sessionId)
      if (!set) {
        set = new Set()
        armedBySession.set(sessionId, set)
      }
      set.add(pack)
    }
    if (!unregistersByPack.has(pack)) {
      const list = []
      for (const definition of definitions.get(pack) ?? []) {
        list.push(ctx.tools.register(definition))
      }
      unregistersByPack.set(pack, list)
      logEvent('site.pack.armed', { pack, reason, tools: list.length }, 'info')
    }
    if (sessionId !== undefined) currentSessionId = sessionId
    return true
  }

  return {
    register(pack, definition) {
      const list = definitions.get(pack) ?? []
      list.push(definition)
      definitions.set(pack, list)
      const active = unregistersByPack.get(pack)
      if (active) active.push(ctx.tools.register(definition))
    },

    setTurnContext(frame) {
      pendingPacks = packsFromTurnContext(frame)
      for (const pack of pendingPacks) armPack(pack, currentSessionId, 'turn-context')
      if (currentSessionId === undefined) {
        for (const pack of [...unregistersByPack.keys()]) {
          if (!pendingPacks.has(pack)) disarmPack(pack, 'turn-context')
        }
      }
    },

    claim(agent) {
      const value = agent?.session?.id
      if (value === undefined || value === null) return
      const sessionId = String(value)
      if (currentSessionId !== sessionId) {
        disarmAll('session-switch')
        currentSessionId = sessionId
        armedBySession.clear()
      }
      for (const pack of pendingPacks) armPack(pack, sessionId, 'turn')
      const pinned = armedBySession.get(sessionId)
      if (pinned) {
        for (const pack of pinned) {
          if (!pendingPacks.has(pack)) armPack(pack, sessionId, 'pinned')
        }
      }
    },

    observeBridgeResult(sessionId, command, error, value) {
      if (disposed || error || sessionId === undefined || sessionId === null) return
      const key = String(sessionId)
      const found = new Set(sitePacksForUrl(value?.tab?.url))
      if (value?.docsDocumentTabOpen === true) {
        found.add('google_workspace')
        found.add('docs')
      }
      if (value?.sheetsSpreadsheetTabOpen === true) {
        found.add('google_workspace')
        found.add('sheets')
      }
      if (value?.slidesPresentationTabOpen === true) {
        found.add('google_workspace')
        found.add('slides')
      }
      if (command?.op === 'tabs.list' && Array.isArray(value?.tabs)) {
        for (const tab of value.tabs) {
          for (const pack of sitePacksForUrl(tab?.url)) found.add(pack)
        }
      }
      if (found.size === 0) return
      let pinned = armedBySession.get(key)
      if (!pinned) {
        pinned = new Set()
        armedBySession.set(key, pinned)
      }
      for (const pack of found) {
        pinned.add(pack)
        if (currentSessionId === undefined || currentSessionId === key) armPack(pack, key, 'browser-result')
      }
    },

    resetSession(sessionId) {
      const key = sessionId === undefined || sessionId === null ? undefined : String(sessionId)
      if (key === undefined) return
      const rearmPacks = [...(armedBySession.get(key) ?? [])]
      armedBySession.delete(key)
      if (currentSessionId !== key) return
      if (rearmPacks.length === 0) {
        logEvent('site.pack.reset', { pack: 'none', rearm: false }, 'info')
        disarmAll('reset')
        return
      }
      for (const pack of rearmPacks) logEvent('site.pack.reset', { pack, rearm: true }, 'info')
      disarmAll('reset')
      for (const pack of rearmPacks) armPack(pack, key, 'compaction')
    },

    dispose() {
      disposed = true
      armedBySession.clear()
      disarmAll('dispose')
    },
  }
}
