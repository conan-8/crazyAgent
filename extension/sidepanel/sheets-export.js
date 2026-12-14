import { createGoogleExportClient, googleExportRetryDelayMs } from './google-export.js'
import { sheetsGid, sheetsSpreadsheetId } from './sheets-ops.js'

export { sheetsSpreadsheetId, sheetsGid }

export function sheetsExportUrl(value, format = 'csv', io = {}) {
  const id = sheetsSpreadsheetId(value)
  if (!id || !['csv', 'xlsx'].includes(format)) return undefined
  if (format === 'xlsx') {
    return `https://docs.google.com/spreadsheets/d/${id}/export?format=xlsx`
  }
  const gid = io.gid !== undefined && /^\d+$/u.test(String(io.gid)) ? String(io.gid) : sheetsGid(value)
  return `https://docs.google.com/spreadsheets/d/${id}/export?format=csv${gid !== undefined ? `&gid=${encodeURIComponent(gid)}` : ''}`
}

export const sheetsExportRetryDelayMs = googleExportRetryDelayMs

const sheetsExportClient = createGoogleExportClient({
  urlFor: (tabUrl, format = 'csv', io = {}) => sheetsExportUrl(tabUrl, format, io),
  idFor: sheetsSpreadsheetId,
  errorPrefix: 'SHEETS',
  appName: 'Sheets',
  unsupportedMessage: 'A supported https://docs.google.com/spreadsheets/d/ URL is required',
  mutationSubject: 'spreadsheet',
})

export function invalidateSheetsExportCache(tabUrl) {
  sheetsExportClient.invalidate(tabUrl)
}

export function seedSheetsExportCache(tabUrl, format = 'csv', payload, source = 'verify', nowMs = Date.now(), io = {}) {
  return sheetsExportClient.seed(tabUrl, format, payload, source, nowMs, io)
}

export async function sheetsFetchExport(tabUrl, format = 'csv', io = {}) {
  const responseType = format === 'xlsx' ? 'arrayBuffer' : 'text'
  return sheetsExportClient.fetchExport(tabUrl, format, { ...io, responseType })
}
