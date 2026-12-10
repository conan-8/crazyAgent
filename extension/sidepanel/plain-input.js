const NATIVE_PICKER_TYPES = new Set(['date', 'time', 'month', 'datetime-local'])
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']

const pad = value => String(value).padStart(2, '0')

function monthNumber(raw) {
  const value = String(raw).toLowerCase()
  const index = MONTHS.findIndex(month => month === value || month.slice(0, 3) === value || (month === 'september' && value === 'sept'))
  return index < 0 ? null : index + 1
}

function calendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null
  return `${String(year).padStart(4, '0')}-${pad(month)}-${pad(day)}`
}

function dateValue(raw) {
  const value = String(raw).trim()
  let match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value)
  if (match) return calendarDate(Number(match[1]), Number(match[2]), Number(match[3]))
  match = /^([a-z]+)\s+(\d{1,2}),?\s+(\d{4})$/iu.exec(value)
  if (match) return calendarDate(Number(match[3]), monthNumber(match[1]), Number(match[2]))
  match = /^(\d{1,2})\s+([a-z]+),?\s+(\d{4})$/iu.exec(value)
  if (match) return calendarDate(Number(match[3]), monthNumber(match[2]), Number(match[1]))
  match = /^(\d{1,2})[/.](\d{1,2})[/.](\d{4})$/u.exec(value)
  if (match) return calendarDate(Number(match[3]), Number(match[1]), Number(match[2]))
  return null
}

function monthValue(raw) {
  const value = String(raw).trim()
  let match = /^(\d{4})-(\d{2})$/u.exec(value)
  if (match) {
    const month = Number(match[2])
    return Number(match[1]) >= 1 && month >= 1 && month <= 12 ? `${match[1]}-${pad(month)}` : null
  }
  match = /^([a-z]+)\s+(\d{4})$/iu.exec(value)
  if (!match) return null
  const month = monthNumber(match[1])
  return month === null ? null : `${match[2]}-${pad(month)}`
}

function timeValue(raw) {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(?:([ap])\.?\s*m\.?)?$/iu.exec(String(raw).trim())
  if (!match) return null
  let hour = Number(match[1])
  const minute = Number(match[2])
  const second = match[3] === undefined ? null : Number(match[3])
  const meridiem = match[4]?.toLowerCase()
  if (minute > 59 || (second !== null && second > 59)) return null
  if (meridiem) {
    if (hour < 1 || hour > 12) return null
    hour = hour % 12 + (meridiem === 'p' ? 12 : 0)
  } else if (hour > 23) return null
  return `${pad(hour)}:${pad(minute)}${second === null ? '' : `:${pad(second)}`}`
}

export function nativeInputValueFor(type, raw) {
  const original = String(raw ?? '')
  if (!NATIVE_PICKER_TYPES.has(type)) return original
  const value = original.trim()
  if (value === '') return ''
  if (type === 'date') return dateValue(value)
  if (type === 'time') return timeValue(value)
  if (type === 'month') return monthValue(value)
  const match = /^(.+?)(?:T|\s+)(\d{1,2}:\d{2}(?::\d{2})?\s*(?:[ap]\.?\s*m\.?)?)$/iu.exec(value)
  if (!match) return null
  const date = dateValue(match[1])
  const time = timeValue(match[2])
  return date === null || time === null ? null : `${date}T${time}`
}

export function planPlainTextInput(raw, { autocomplete = false } = {}) {
  const text = String(raw ?? '')
  const characters = Array.from(text)
  const streaming = autocomplete && characters.length <= 80
  const keys = streaming ? characters : characters.slice(-1)
  return {
    bulk: streaming ? '' : text,
    characters: keys,
    ...!streaming && characters.length > 0 ? { finalValidationOnly: true } : {},
  }
}
