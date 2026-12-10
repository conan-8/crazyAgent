import test from 'node:test'
import assert from 'node:assert/strict'
import { docsPageProbe } from '../../sidepanel/browser.js'

class FakeElement {
  constructor(tagName, { label, placeholder, className = '', roleName, text = '', x = 0, value = '' } = {}, children = []) {
    this.tagName = tagName.toUpperCase()
    this.className = className
    this.attributes = {
      ...label === undefined ? {} : { 'aria-label': label },
      ...placeholder === undefined ? {} : { placeholder },
      ...roleName === undefined ? {} : { role: roleName },
    }
    this.innerText = text
    this.textContent = text
    this.x = x
    this.children = children
    this.parentElement = undefined
    this.isConnected = true
    this.disabled = false
    this.value = value
    this.type = tagName.toUpperCase() === 'INPUT' ? 'text' : undefined
    for (const child of children) child.parentElement = this
  }

  matchesPart(part) {
    let wanted = part.trim()
    if (wanted.length === 0) return false
    const tagPrefix = /^([a-z]+)(?=[.[])/u.exec(wanted)
    if (tagPrefix) {
      if (this.tagName !== tagPrefix[1].toUpperCase()) return false
      wanted = wanted.slice(tagPrefix[1].length)
      if (wanted.length === 0) return true
    }
    if (wanted === ':disabled') return this.disabled === true
    const attrContains = /^\[([a-z-]+)\*="([^"]+)"\s*i?\]$/u.exec(wanted)
    if (attrContains) {
      const value = this.attributes[attrContains[1]] ?? (attrContains[1] === 'class' ? this.className : null)
      return typeof value === 'string' && value.toLowerCase().includes(attrContains[2].toLowerCase())
    }
    const attrEquals = /^\[([a-z-]+)(?:="([^"]*)")?\]$/u.exec(wanted)
    if (attrEquals) return attrEquals[2] === undefined ? attrEquals[1] in this.attributes : this.attributes[attrEquals[1]] === attrEquals[2]
    const classed = /^\.([A-Za-z0-9_-]+)$/u.exec(wanted)
    if (classed) return String(this.className).split(/\s+/u).includes(classed[1])
    return this.tagName === wanted.toUpperCase()
  }

  matches(selector) {
    return selector.split(',').some(part => this.matchesPart(part))
  }

  descendants() {
    return this.children.flatMap(child => [child, ...child.descendants()])
  }

  querySelectorAll(selector) {
    return this.descendants().filter(element => element.matches(selector))
  }

  closest(selector) {
    let current = this
    while (current) {
      if (current.matches(selector)) return current
      current = current.parentElement
    }
    return null
  }

  getAttribute(name) { return this.attributes[name] ?? null }
  getBoundingClientRect() { return { left: this.x, top: 0, width: 20, height: 10 } }
  contains(other) {
    let current = other
    while (current) {
      if (current === this) return true
      current = current.parentElement
    }
    return false
  }
}

function withLinkBubble(t, children) {
  const make = (tag, options, kids) => new FakeElement(tag, options, kids)
  const bubble = make('div', { className: 'docs-link-insertlinkbubble', roleName: 'dialog' }, children(make))
  const root = make('div', {}, [bubble])
  const keys = ['Element', 'document', 'getComputedStyle', 'innerWidth', 'innerHeight']
  const previous = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.assign(globalThis, {
    Element: FakeElement,
    innerWidth: 1280,
    innerHeight: 720,
    document: {
      querySelectorAll: selector => root.querySelectorAll(selector),
      getElementById: () => undefined,
      elementFromPoint: (x, y) => root.descendants().find(element => {
        const rect = element.getBoundingClientRect()
        return x >= rect.left && x < rect.left + rect.width && y >= rect.top && y < rect.top + rect.height
      }) ?? root,
      activeElement: null,
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  })
  t.after(() => {
    for (const [key, descriptor] of previous) {
      if (descriptor === undefined) delete globalThis[key]
      else Object.defineProperty(globalThis, key, descriptor)
    }
  })
}

test('an existing-link bubble with Text and Link inputs resolves to the URL field', t => {
  withLinkBubble(t, make => [
    make('input', { label: 'Text', className: 'docs-link-textinput', value: 'click here' }),
    make('input', { label: 'Link', className: 'docs-link-urlinput-url', value: 'https://example.test/old' }),
    make('button', { text: 'Apply', x: 100 }),
  ])

  const state = docsPageProbe('linkDialog')
  assert.equal(state.ok, true)
  assert.equal(state.open, true)
  assert.equal(state.value, 'https://example.test/old')
  assert.deepEqual(state.point, { x: 10, y: 5 })
  assert.deepEqual(state.applyPoint, { x: 110, y: 5 })
})

test('an anchor-text-only bubble is never treated as the URL field', t => {
  withLinkBubble(t, make => [
    make('input', { label: 'Anchor text', className: 'docs-link-textinput', value: 'click here' }),
    make('button', { text: 'Apply', x: 100 }),
  ])

  assert.deepEqual(docsPageProbe('linkDialog'), { ok: true, open: false })
})

test('an explicit Link field wins over another link-ish input', t => {
  withLinkBubble(t, make => [
    make('input', { placeholder: 'Paste a link', value: '' }),
    make('input', { label: 'Link', value: 'https://example.test/target' }),
    make('button', { text: 'Apply', x: 100 }),
  ])

  const state = docsPageProbe('linkDialog')
  assert.equal(state.open, true)
  assert.equal(state.value, 'https://example.test/target')
})

test('two generic link inputs and two explicit URL fields both fail closed', t => {
  withLinkBubble(t, make => [
    make('input', { placeholder: 'Paste a link' }),
    make('input', { placeholder: 'Search for a link' }),
  ])
  assert.equal(docsPageProbe('linkDialog').code, 'AMBIGUOUS_DIALOG')

  withLinkBubble(t, make => [
    make('input', { label: 'Link', className: 'docs-link-urlinput-url' }),
    make('input', { label: 'Link', className: 'docs-link-urlinput-url' }),
  ])
  const ambiguous = docsPageProbe('linkDialog')
  assert.equal(ambiguous.code, 'AMBIGUOUS_DIALOG')
  assert.match(ambiguous.message, /explicit URL fields/u)
})

test('a plain new-link bubble still resolves to its single URL input', t => {
  withLinkBubble(t, make => [
    make('input', { placeholder: 'Paste a link', value: '' }),
    make('button', { text: 'Apply', x: 100 }),
  ])

  const state = docsPageProbe('linkDialog')
  assert.equal(state.ok, true)
  assert.equal(state.open, true)
  assert.equal(state.enabled, true)
  assert.equal(state.value, '')
})
