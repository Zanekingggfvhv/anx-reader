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
      this.childNodes = [{ nodeType: 3, textContent: text, parentElement: this }]
    }
  }
  #source = ''
  set className(value) {
    this._className = value
    this.classList = new FakeClassList()
    String(value).split(/\s+/).filter(Boolean).forEach(name => this.classList.add(name))
  }
  get className() { return this._className ?? '' }
  get parentElement() { return this.parent }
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
    this.childNodes = [{ nodeType: 3, textContent: this.#source, parentElement: this }]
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
      globalThis.__lastObserver = this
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

function makeDocument(paragraphs, defaultView = globalThis.window) {
  const body = new FakeElement('body', '', rect(0, 800))
  const doc = {
    body,
    documentElement: body,
    defaultView,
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

function makeIframeDocument(paragraphs, { frameTop = 0, iframeHeight = 4000 } = {}) {
  const frame = {
    ownerDocument: { defaultView: globalThis.window },
    getBoundingClientRect() {
      return {
        top: frameTop,
        bottom: frameTop + 800,
        left: 0,
        right: 400,
        width: 400,
        height: 800,
      }
    },
  }
  const view = {
    innerWidth: 400,
    innerHeight: iframeHeight,
    frameElement: frame,
  }
  return makeDocument(paragraphs, view)
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function fakeScroller() {
  const listeners = new Map()
  return {
    addEventListener(type, handler) { listeners.set(type, handler) },
    removeEventListener(type) { listeners.delete(type) },
    scroll() { listeners.get('scroll')?.() },
  }
}

function selectionContents(doc, node) {
  doc.getSelection = () => ({
    isCollapsed: false,
    rangeCount: 1,
    getRangeAt: () => ({ startContainer: node }),
  })
  return [{ index: 0, doc }]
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

test('scrolled iframe visibility uses the top-level viewport, not iframe height', async () => {
  const onScreen = paragraph('On screen paragraph', 40)
  const belowFold = paragraph('Below fold paragraph', 2000)
  const bridge = installDom(async text => `ZH:${text}`)
  const { Translator, TranslationMode } = await loadTranslator()
  const translator = new Translator()
  translator.observeDocument(makeIframeDocument([onScreen, belowFold], {
    frameTop: 0,
    iframeHeight: 4000,
  }))
  await translator.setTranslationMode(TranslationMode.BILINGUAL)
  await translator.refreshVisibleTranslations()

  assert.equal(onScreen.querySelector('.translated-text')?.textContent, 'ZH:On screen paragraph')
  assert.equal(belowFold.querySelector('.translated-text'), null)
  assert.deepEqual(bridge.calls, ['On screen paragraph'])
})

test('iframe offset can hide a locally on-screen paragraph', async () => {
  const local = paragraph('Offset paragraph', 20)
  installDom(async text => `ZH:${text}`)
  const { Translator, TranslationMode } = await loadTranslator()
  const translator = new Translator()
  translator.observeDocument(makeIframeDocument([local], { frameTop: 900, iframeHeight: 4000 }))
  await translator.setTranslationMode(TranslationMode.BILINGUAL)
  await translator.refreshVisibleTranslations()
  assert.equal(local.querySelector('.translated-text'), null)
})

test('fast scroll prunes off-screen queued items and translates them on reentry', async () => {
  const items = Array.from({ length: 10 }, (_, index) =>
    paragraph(`Queued ${index}`, 20 + index * 50))
  let release
  const gate = new Promise(resolve => { release = resolve })
  const started = []
  installDom(async text => {
    started.push(text)
    await gate
    return `ZH:${text}`
  })
  const { Translator, TranslationMode } = await loadTranslator()
  const translator = new Translator()
  translator.observeDocument(makeDocument(items))
  const enabling = translator.setTranslationMode(TranslationMode.BILINGUAL)
  while (started.length < 8) await delay(5)
  items[8].rect = rect(2400)
  items[9].rect = rect(2500)
  release()
  await enabling

  assert.equal(items[0].querySelector('.translated-text')?.textContent, 'ZH:Queued 0')
  assert.equal(items[7].querySelector('.translated-text')?.textContent, 'ZH:Queued 7')
  assert.equal(items[8].querySelector('.translated-text'), null)
  assert.equal(items[9].querySelector('.translated-text'), null)

  items[8].rect = rect(20)
  items[9].rect = rect(80)
  await translator.refreshVisibleTranslations()
  assert.equal(items[8].querySelector('.translated-text')?.textContent, 'ZH:Queued 8')
  assert.equal(items[9].querySelector('.translated-text')?.textContent, 'ZH:Queued 9')
})

test('scroll settle rescans and translates every currently visible paragraph', async () => {
  const first = paragraph('First visible', 20)
  const second = paragraph('Second visible', 2400)
  const bridge = installDom(async text => `ZH:${text}`)
  const { Translator, TranslationMode } = await loadTranslator()
  const translator = new Translator()
  const scroller = fakeScroller()
  translator.bindScrollContainer(scroller)
  translator.observeDocument(makeDocument([first, second]))
  await translator.setTranslationMode(TranslationMode.BILINGUAL)
  assert.equal(first.querySelector('.translated-text')?.textContent, 'ZH:First visible')
  assert.equal(second.querySelector('.translated-text'), null)

  second.rect = rect(80)
  scroller.scroll()
  await delay(150)
  assert.equal(second.querySelector('.translated-text')?.textContent, 'ZH:Second visible')
  assert.deepEqual(bridge.calls, ['First visible', 'Second visible'])
})

test('reentering a previously scrolled-past paragraph translates it', async () => {
  const current = paragraph('Current paragraph', 20)
  const skipped = paragraph('Skipped paragraph', 2400)
  installDom(async text => `ZH:${text}`)
  const { Translator, TranslationMode } = await loadTranslator()
  const translator = new Translator()
  const scroller = fakeScroller()
  translator.bindScrollContainer(scroller)
  translator.observeDocument(makeIframeDocument([current, skipped], {
    frameTop: 0,
    iframeHeight: 4000,
  }))
  await translator.setTranslationMode(TranslationMode.BILINGUAL)
  assert.equal(skipped.querySelector('.translated-text'), null)

  current.rect = rect(-900)
  skipped.rect = rect(40)
  scroller.scroll()
  await delay(150)
  assert.equal(skipped.querySelector('.translated-text')?.textContent, 'ZH:Skipped paragraph')
})

test('manual retry translates the selected paragraph first and skips rendered translations', async () => {
  const selected = paragraph('Selected missed', 40)
  const already = paragraph('Already translated', 90)
  const visibleMissed = paragraph('Visible missed', 140)
  const hidden = paragraph('Hidden missed', 2400)
  let release
  let gating = false
  const gate = new Promise(resolve => { release = resolve })
  const started = []
  const bridge = installDom(async text => {
    started.push(text)
    if (gating) await gate
    return `ZH:${text}`
  })
  const { Translator, TranslationMode } = await loadTranslator()
  const translator = new Translator()
  const doc = makeDocument([selected, already, visibleMissed, hidden])
  translator.observeDocument(doc)
  await translator.setTranslationMode(TranslationMode.BILINGUAL)
  selected.querySelector('.translated-text').remove()
  visibleMissed.querySelector('.translated-text').remove()
  started.length = 0
  bridge.calls.length = 0
  gating = true

  const retry = translator.retryMissedTranslations({
    getContents: () => selectionContents(doc, selected.childNodes[0]),
  })
  while (started.length < 1) await delay(5)
  assert.equal(started[0], 'Selected missed')
  release()
  await retry

  assert.equal(selected.querySelector('.translated-text')?.textContent, 'ZH:Selected missed')
  assert.equal(visibleMissed.querySelector('.translated-text')?.textContent, 'ZH:Visible missed')
  assert.equal(already.querySelector('.translated-text')?.textContent, 'ZH:Already translated')
  assert.equal(hidden.querySelector('.translated-text'), null)
  assert.deepEqual(bridge.calls, ['Selected missed', 'Visible missed'])
})

test('manual retry observes an untracked selected block and uses the selection CFI', async () => {
  const observed = paragraph('Observed paragraph', 20)
  const unusual = new FakeElement('p', 'Unusual missed paragraph', rect(80))
  const bridge = installDom(async text => `ZH:${text}`)
  const { Translator, TranslationMode } = await loadTranslator()
  const translator = new Translator()
  const doc = makeDocument([observed])
  translator.observeDocument(doc)
  unusual.ownerDocument = doc
  doc.body.appendChild(unusual)
  await translator.setTranslationMode(TranslationMode.BILINGUAL)
  assert.equal(unusual.querySelector('.translated-text'), null)

  await translator.retryMissedTranslations({
    cfi: 'epubcfi(/6/2!/4/2)',
    resolveCfi: () => ({
      index: 0,
      anchor: () => ({ startContainer: unusual.childNodes[0] }),
    }),
    getContents: () => [{ index: 0, doc }],
  })

  assert.equal(unusual.querySelector('.translated-text')?.textContent, 'ZH:Unusual missed paragraph')
  assert.equal(bridge.calls.includes('Unusual missed paragraph'), true)
})

test('manual retry translates the selected paragraph even when it is not visible', async () => {
  const selected = paragraph('Offscreen selected', 2400)
  const visibleMissed = paragraph('Visible missed nearby', 40)
  const bridge = installDom(async text => `ZH:${text}`)
  const { Translator, TranslationMode } = await loadTranslator()
  const translator = new Translator()
  const doc = makeDocument([visibleMissed, selected])
  translator.observeDocument(doc)
  await translator.setTranslationMode(TranslationMode.BILINGUAL)
  visibleMissed.querySelector('.translated-text').remove()
  bridge.calls.length = 0

  const result = await translator.retryMissedTranslations({
    getContents: () => selectionContents(doc, selected.childNodes[0]),
  })

  assert.equal(selected.querySelector('.translated-text')?.textContent, 'ZH:Offscreen selected')
  assert.equal(visibleMissed.querySelector('.translated-text')?.textContent, 'ZH:Visible missed nearby')
  assert.equal(bridge.calls.includes('Offscreen selected'), true)
  assert.equal(result.translated, 2)
  assert.equal(result.failed, 0)
})

test('manual retry finds the long-pressed paragraph from selected text', async () => {
  const selected = paragraph('Long pressed paragraph', 40)
  const other = paragraph('Other paragraph', 90)
  const bridge = installDom(async text => `ZH:${text}`)
  const { Translator, TranslationMode } = await loadTranslator()
  const translator = new Translator()
  const doc = makeDocument([selected, other])
  translator.observeDocument(doc)
  await translator.setTranslationMode(TranslationMode.BILINGUAL)
  selected.querySelector('.translated-text').remove()
  other.querySelector('.translated-text').remove()
  bridge.calls.length = 0

  const result = await translator.retryMissedTranslations({
    selectedText: 'Long pressed paragraph',
    getContents: () => [{ index: 0, doc }],
  })

  assert.equal(selected.querySelector('.translated-text')?.textContent, 'ZH:Long pressed paragraph')
  assert.equal(other.querySelector('.translated-text')?.textContent, 'ZH:Other paragraph')
  assert.equal(result.translated, 2)
})

test('manual retry falls back to nearby siblings when no paragraph is visible', async () => {
  const before = paragraph('Sibling before', 20)
  const selected = paragraph('Sibling selected', 70)
  const after = paragraph('Sibling after', 120)
  const far = paragraph('Far sibling', 180)
  for (const item of [before, selected, after, far]) {
    item.rect = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }
  }
  const bridge = installDom(async text => `ZH:${text}`)
  const { Translator, TranslationMode } = await loadTranslator()
  const translator = new Translator()
  const doc = makeDocument([before, selected, after, far])
  translator.observeDocument(doc)
  await translator.setTranslationMode(TranslationMode.BILINGUAL)
  assert.equal(selected.querySelector('.translated-text'), null)
  bridge.calls.length = 0

  const result = await translator.retryMissedTranslations({
    selectedText: 'Sibling selected',
    getContents: () => [{ index: 0, doc }],
  })

  assert.equal(before.querySelector('.translated-text')?.textContent, 'ZH:Sibling before')
  assert.equal(selected.querySelector('.translated-text')?.textContent, 'ZH:Sibling selected')
  assert.equal(after.querySelector('.translated-text')?.textContent, 'ZH:Sibling after')
  assert.equal(far.querySelector('.translated-text')?.textContent, 'ZH:Far sibling')
  assert.equal(result.translated, 4)
})

test('manual retry shows a loading placeholder and replaces it on success', async () => {
  const selected = paragraph('Placeholder success', 40)
  let release
  let gating = false
  const gate = new Promise(resolve => { release = resolve })
  installDom(async text => {
    if (gating) await gate
    return `ZH:${text}`
  })
  const { Translator, TranslationMode } = await loadTranslator()
  const translator = new Translator()
  const doc = makeDocument([selected])
  translator.observeDocument(doc)
  await translator.setTranslationMode(TranslationMode.BILINGUAL)
  selected.querySelector('.translated-text')?.remove()
  gating = true

  const retry = translator.retryMissedTranslations({
    selectedText: 'Placeholder success',
    getContents: () => [{ index: 0, doc }],
  })
  let loading = null
  for (let i = 0; i < 40 && !loading; i++) {
    loading = selected.querySelector('.translated-text-loading')
    if (!loading) await delay(5)
  }
  assert.equal(loading?.textContent, '...')
  release()
  const result = await retry
  assert.equal(selected.querySelector('.translated-text-loading'), null)
  assert.equal(selected.querySelector('.translated-text')?.textContent, 'ZH:Placeholder success')
  assert.equal(result.translated, 1)
})

test('manual retry removes the loading placeholder when translation fails', async () => {
  const selected = paragraph('Placeholder failure', 40)
  installDom(async () => 'Translation error: temporary')
  const { Translator, TranslationMode } = await loadTranslator()
  const translator = new Translator()
  const doc = makeDocument([selected])
  translator.observeDocument(doc)
  await translator.setTranslationMode(TranslationMode.BILINGUAL)
  assert.equal(selected.querySelector('.translated-text'), null)

  const result = await translator.retryMissedTranslations({
    selectedText: 'Placeholder failure',
    getContents: () => [{ index: 0, doc }],
  })

  assert.equal(selected.querySelector('.translated-text'), null)
  assert.equal(selected.querySelector('.translated-text-loading'), null)
  assert.equal(result.failed, 1)
  assert.match(result.error, /Translation error/)
})
