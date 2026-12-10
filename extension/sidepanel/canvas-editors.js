/** String regexes are serialized into page probes and shared with the provider. */
export const CANVAS_EDITOR_PATTERNS = [
  { name: 'Google Docs', pattern: '^https://docs\\.google\\.com/document(?:/|$|\\?)' },
  { name: 'Google Sheets', pattern: '^https://docs\\.google\\.com/spreadsheets(?:/|$|\\?)' },
  { name: 'Google Slides', pattern: '^https://docs\\.google\\.com/presentation(?:/|$|\\?)' },
]

export function canvasEditorForUrl(url, editors = CANVAS_EDITOR_PATTERNS) {
  const value = String(url ?? '')
  for (const editor of Array.isArray(editors) ? editors : []) {
    try {
      if (new RegExp(editor.pattern, 'u').test(value)) return editor.name
    } catch {
      // A malformed pattern must not break read_text.
    }
  }
  return undefined
}
