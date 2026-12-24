import assert from 'node:assert/strict'
import test from 'node:test'

class FakeClassList {
  constructor() {
    this.values = new Set()
  }
  contains(name) { return this.values.has(name) }
  add(name) { this.values.add(name) }
  remove(name) { this.values.delete(name) }
}

class FakeElement {
  constructor(tagName, text, rect) {
    this.tagName = tagName.toUpperCase()
    this.nodeType = 1
    this.children = []
    this.childNodes = []
    this.attributes = new Map()
    this.style = { display: '' }
    this.classList = new FakeClassList()
    this.ownerDocument = null
    this.parent = null
    this.isConnected = true
    this.rect = rect
    this.#source = text
    if (text) {
      this.childNodes = [{ nodeType: 3, textContent: text }]
    }
  }
  #source = ''
  set className(value) {
    this._className = value
    this.classList = new FakeClassList()
    String(value).split(/\s+/).filter(Boolean).forEach(name => this.classList.add(name))
  }
  get className() { return this._className ?? '' }
  get innerText() {
    const translation = this.querySelector('.translated-text')
    const source = this.childNodes
      .filter(node => node.nodeType === 3)
      .map(node => node.textContent)
      .join('')
    return `${source}${translation?.textContent ?? ''}`.trim() || this.#source
  }
  get textContent() { return this.#source }
  set textContent(value) {
    this.#source = String(value ?? '')
    this.childNodes = [{ nodeType: 3, textContent: this.#source }]
  }
  getBoundingClientRect() { return this.rect }
  hasAttribute(name) { return this.attributes.has(name) }
  getAttribute(name) { return this.attributes.get(name) ?? null }
  setAttribute(name, value) { this.attributes.set(name, String(value)) }
  removeAttribute(name) { this.attributes.delete(name) }
  appendChild(child) {
    child.parent = this
    child.ownerDocument = this.ownerDocument
    this.children.push(child)
    this.childNodes.push(child)
    return child
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null
  }
  querySelectorAll(selector) {
    const className = selector.startsWith('.') ? selector.slice(1) : selector
    const found = []
    const walk = node => {
      for (const child of node.children ?? []) {
        if (child.classList?.contains(className)) found.push(child)
        walk(child)
      }
    }
    walk(this)
    return found
  }
  remove() {
    if (!this.parent) return
    this.parent.children = this.parent.children.filter(child => child !== this)
    this.parent.childNodes = this.parent.childNodes.filter(child => child !== this)
  }
}

function rect(top, height = 40) {
  return { top, bottom: top + height, left: 0, right: 360, width: 360, height }
}

function paragraph(text, top = 20) {
  return new FakeElement('p', text, rect(top))
}

function installDom(handler) {
  globalThis.Node = { TEXT_NODE: 3, ELEMENT_NODE: 1 }
  globalThis.window = globalThis
  globalThis.innerWidth = 400
  globalThis.innerHeight = 800
  globalThis.document = {
    createElement(tagName) {
      return new FakeElement(tagName, '', rect(0, 0))
    },
  }
  globalThis.IntersectionObserver = class {
    constructor(callback) {
      this.callback = callback
      this.targets = new Set()
    }
    observe(target) { this.targets.add(target) }
    disconnect() { this.targets.clear() }
  }
  const bridge = {
    calls: [],
    async callHandler(_name, text) {
      this.calls.push(text)
      return handler(text, this.calls.length)
    },
  }
  globalThis.flutter_inappwebview = bridge
  return bridge
}

function makeDocument(paragraphs) {
  const body = new FakeElement('body', '', rect(0, 800))
  const doc = {
    body,
    documentElement: body,
    defaultView: globalThis.window,
    contains: node => paragraphs.includes(node) || node === body,
    createElement(tagName) {
      return new FakeElement(tagName, '', rect(0, 0))
    },
  }
  body.ownerDocument = doc
  body.contains = doc.contains
  for (const item of paragraphs) {
    item.ownerDocument = doc
    body.appendChild(item)
  }
  return doc
}

async function loadTranslator() {
  return import(`../src/translator.js?test=${Date.now()}-${Math.random()}`)
}

test('fast scroll settle translates visible paragraphs the observer missed', async () => {
  const visible = paragraph('Visible paragraph')
  const hidden = paragraph('Hidden paragraph', 2400)
  const bridge = installDom(async text => `ZH:${text}`)
  const { Translator, TranslationMode } = await loadTranslator()
  const translator = new Translator()
  translator.observeDocument(makeDocument([visible, hidden]))
  await translator.setTranslationMode(TranslationMode.BILINGUAL)
  // Observer callbacks are intentionally not fired, matching a missed fast scroll.
  await translator.refreshVisibleTranslations()

  assert.equal(visible.querySelector('.translated-text')?.textContent, 'ZH:Visible paragraph')
  assert.equal(hidden.querySelector('.translated-text'), null)
  assert.deepEqual(bridge.calls, ['Visible paragraph'])
})

test('viewport reentry reuses a completed translation without a second request', async () => {
  const visible = paragraph('Repeat paragraph')
  const bridge = installDom(async text => `ZH:${text}`)
  const { Translator, TranslationMode } = await loadTranslator()
  const translator = new Translator()
  translator.observeDocument(makeDocument([visible]))
  await translator.setTranslationMode(TranslationMode.BILINGUAL)
  assert.equal(bridge.calls.length, 1)

  visible.rect = rect(2400)
  await translator.refreshVisibleTranslations()
  visible.rect = rect(20)
  await translator.refreshVisibleTranslations()

  assert.equal(bridge.calls.length, 1)
  assert.equal(visible.querySelector('.translated-text')?.textContent, 'ZH:Repeat paragraph')
})

test('failed translations stay unmarked and retry after scroll settle', async () => {
  const visible = paragraph('Retry paragraph')
  let attempts = 0
  installDom(async text => {
    attempts += 1
    if (attempts <= 2) return 'Translation error: temporary'
    return `ZH:${text}`
  })
  const { Translator, TranslationMode } = await loadTranslator()
  const translator = new Translator()
  translator.observeDocument(makeDocument([visible]))
  await translator.setTranslationMode(TranslationMode.BILINGUAL)
  assert.equal(visible.querySelector('.translated-text'), null)

  await translator.refreshVisibleTranslations()
  assert.equal(visible.querySelector('.translated-text')?.textContent, 'ZH:Retry paragraph')
  assert.ok(attempts >= 2)
})

test('repeated source text reuses the bridge cache contract', async () => {
  const cache = new Map()
  const bridge = installDom(async text => {
    if (cache.has(text)) return cache.get(text)
    const translated = `ZH:${text}`
    cache.set(text, translated)
    return translated
  })
  const { Translator, TranslationMode } = await loadTranslator()
  const first = paragraph('Cached paragraph')
  const translator = new Translator()
  translator.observeDocument(makeDocument([first]))
  await translator.setTranslationMode(TranslationMode.BILINGUAL)
  assert.equal(cache.get('Cached paragraph'), 'ZH:Cached paragraph')

  translator.clearTranslations()
  const restored = paragraph('Cached paragraph')
  const again = new Translator()
  again.observeDocument(makeDocument([restored]))
  await again.setTranslationMode(TranslationMode.BILINGUAL)
  assert.equal(restored.querySelector('.translated-text')?.textContent, 'ZH:Cached paragraph')
  assert.equal(cache.size, 1)
  assert.equal(bridge.calls.length, 2)
})
