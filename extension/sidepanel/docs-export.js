import { createGoogleExportClient, googleExportRetryDelayMs } from './google-export.js'

export function docsDocumentId(value) {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.hostname !== 'docs.google.com') return undefined
    const match = /^\/document\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]+)(?:\/|$)/u.exec(url.pathname)
    return match?.[1]
  } catch {
    return undefined
  }
}

export function docsTabId(value) {
  if (!docsDocumentId(value)) return undefined
  try {
    const tab = new URL(value).searchParams.get('tab')
    return tab && /^t\.[a-zA-Z0-9_-]+$/u.test(tab) ? tab : undefined
  } catch {
    return undefined
  }
}

export function docsExportUrl(value, format = 'html') {
  const id = docsDocumentId(value)
  if (!id || !['html', 'txt', 'md'].includes(format)) return undefined
  const tab = docsTabId(value)
  return `https://docs.google.com/document/d/${id}/export?format=${format}${tab ? `&tab=${encodeURIComponent(tab)}` : ''}`
}

export const docsExportRetryDelayMs = googleExportRetryDelayMs

const docsExportClient = createGoogleExportClient({
  urlFor: (tabUrl, format = 'html') => docsExportUrl(tabUrl, format),
  idFor: docsDocumentId,
  errorPrefix: 'DOCS',
  appName: 'Docs',
  unsupportedMessage: 'A supported https://docs.google.com/document/d/ URL is required',
  mutationSubject: 'document',
})

export function invalidateDocsExportCache(tabUrl) {
  docsExportClient.invalidate(tabUrl)
}

export function seedDocsExportCache(tabUrl, format = 'html', body, source = 'verify', nowMs = Date.now()) {
  return docsExportClient.seed(tabUrl, format, body, source, nowMs)
}

export async function docsFetchExport(tabUrl, format = 'html', io = {}) {
  return docsExportClient.fetchExport(tabUrl, format, io)
}
