// Translation modes
export const TranslationMode = {
  OFF: 'off',
  TRANSLATION_ONLY: 'translation-only', 
  ORIGINAL_ONLY: 'original-only',
  BILINGUAL: 'bilingual'
}

// Make TranslationMode globally available for debugging
if (typeof window !== 'undefined') {
  window.TranslationMode = TranslationMode
}

const MAX_CONCURRENT_TRANSLATIONS = 8
const VISIBLE_REFRESH_DELAY_MS = 90
const OBSERVER_ROOT_MARGIN = '240px'
const QUEUE_VISIBLE_MARGIN = 280
const TRANSLATE_TIMEOUT_MS = 20000
const LOADING_PLACEHOLDER = '...'
const FAILURE_PREFIXES = [
  'error:',
  'translation error:',
  'translation failed',
  'invalid deepl api key',
  'please set google api key',
  'please set microsoft api key',
  'ai service not configured',
  'please configure the ai service',
]

const isSuccessfulTranslation = (text) => {
  if (text == null) return false
  const value = String(text).trim()
  if (!value || value === '...') return false
  const lower = value.toLowerCase()
  return !FAILURE_PREFIXES.some(prefix => lower.startsWith(prefix))
}

// Translation function that calls Flutter's translation service.
// Successful results are served from the Dart translation_cache.db on repeats.
const translate = async (text) => {
  const handler = window.flutter_inappwebview?.callHandler
  if (typeof handler !== 'function') {
    throw new Error('Translation bridge unavailable')
  }
  let timeoutId
  try {
    const result = await Promise.race([
      handler.call(window.flutter_inappwebview, 'translateText', text),
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(new Error('Translation timed out'))
        }, TRANSLATE_TIMEOUT_MS)
      }),
    ])
    if (!isSuccessfulTranslation(result)) {
      throw new Error(result || `Translation failed: ${text}`)
    }
    return result
  } finally {
    if (timeoutId != null) clearTimeout(timeoutId)
  }
}

export class Translator {
  #translationMode = TranslationMode.OFF
  observedElements = new Set()
  #translatedElements = new WeakMap()
  #inFlight = new WeakMap()
  #observer = null
  #queue = []
  #queued = new WeakSet()
  #completions = new WeakMap()
  #activeCount = 0
  #refreshTimer = null
  #scrollContainer = null
  #scrollHandler = null
  
  constructor() {
    this.#initializeObserver()
  }

  #initializeObserver() {
    // Keep a single parent-document observer so intersection is measured
    // against the top-level viewport, including chapter iframes in scrolled flow.
    // A modest rootMargin avoids flooding the queue during fast vertical flicks.
    this.#observer = new IntersectionObserver(
      (entries) => {
        entries.forEach(entry => {
          if (entry.isIntersecting &&
              this.#isElementVisible(entry.target, QUEUE_VISIBLE_MARGIN)) {
            this.#enqueueElement(entry.target, false)
          }
        })
      },
      {
        rootMargin: OBSERVER_ROOT_MARGIN,
        threshold: 0
      }
    )
  }

  async setTranslationMode(mode) {
    if (!Object.values(TranslationMode).includes(mode)) {
      console.warn(`Invalid translation mode: ${mode}`)
      return
    }
    
    const oldMode = this.#translationMode
    this.#translationMode = mode
    
    if (oldMode !== mode) {
      if (mode === TranslationMode.OFF) {
        this.#clearRefreshTimer()
        const abandoned = this.#queue.splice(0)
        abandoned.forEach(element => {
          this.#queued.delete(element)
          this.#finishElement(element)
        })
        this.#updateTranslationDisplay()
      } else if (oldMode === TranslationMode.OFF) {
        await this.#forceTranslateVisibleElements()
      } else {
        this.#updateTranslationDisplay()
      }
    }

    if (window.reader && window.reader.annotationsByValue) {
      const existingAnnotations = Array.from(window.reader.annotationsByValue.values())
      if (existingAnnotations.length > 0) {
        window.renderAnnotations(existingAnnotations)
      }
    }
  }

  getTranslationMode() {
    return this.#translationMode
  }

  observeDocument(doc) {
    if (!doc) {
      console.warn('No document provided to observeDocument')
      return
    }
        
    const textElements = this.#walkTextNodes(doc.body || doc.documentElement)
    
    textElements.forEach(element => {
      if (!this.observedElements.has(element)) {
        this.#observer.observe(element)
        this.observedElements.add(element)
      }
    })

    if (this.#translationMode !== TranslationMode.OFF) {
      this.scheduleVisibleRefresh()
    }
  }

  bindScrollContainer(container) {
    if (this.#scrollContainer && this.#scrollHandler) {
      this.#scrollContainer.removeEventListener('scroll', this.#scrollHandler)
    }
    this.#scrollContainer = container || null
    this.#scrollHandler = null
    if (!this.#scrollContainer) return
    this.#scrollHandler = () => this.scheduleVisibleRefresh()
    this.#scrollContainer.addEventListener('scroll', this.#scrollHandler, { passive: true })
  }

  // Called after page turns, section loads, or scroll settle so missed
  // observer callbacks cannot leave visible paragraphs in the original language.
  scheduleVisibleRefresh() {
    if (this.#translationMode === TranslationMode.OFF) return
    this.#clearRefreshTimer()
    this.#refreshTimer = setTimeout(() => {
      this.#refreshTimer = null
      this.#forceTranslateVisibleElements().catch(error =>
        console.warn('Visible translation refresh failed:', error)
      )
    }, VISIBLE_REFRESH_DELAY_MS)
  }

  async refreshVisibleTranslations() {
    this.#clearRefreshTimer()
    await this.#forceTranslateVisibleElements()
  }

  clearTranslations() {
    this.#clearRefreshTimer()
    this.#queue = []
    this.observedElements.forEach(element => {
      const translationElements = element.querySelectorAll('.translated-text')
      translationElements.forEach(trans => trans.remove())
      
      this.#restoreOriginalText(element)
    })
    
    this.#observer.disconnect()
    this.observedElements.clear()
    this.#translatedElements = new WeakMap()
    this.#inFlight = new WeakMap()
    this.#queued = new WeakSet()
    this.#completions = new WeakMap()
    
    this.#initializeObserver()
  }

  #clearRefreshTimer() {
    if (this.#refreshTimer != null) {
      clearTimeout(this.#refreshTimer)
      this.#refreshTimer = null
    }
  }

  #walkTextNodes(root, rejectTags = ['pre', 'code', 'math', 'style', 'script']) {
    const elements = []
    
    const walk = (node, depth = 0) => {
      if (depth > 15) return
      
      const children = Array.from(node.children || [])
      for (const child of children) {
        if (rejectTags.includes(child.tagName.toLowerCase())) {
          continue
        }
        
        if (child.classList.contains('translated-text')) {
          continue
        }
        
        const hasDirectText = Array.from(child.childNodes).some(node => {
          if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) {
            return true
          }
          if (node.nodeType === Node.ELEMENT_NODE && node.tagName === 'SPAN') {
            return true
          }
          return false
        })
        
        if (child.children.length === 0 && child.textContent?.trim()) {
          elements.push(child)
        } else if (hasDirectText) {
          elements.push(child)
        } else if (child.children.length > 0) {
          walk(child, depth + 1)
        }
      }
    }
    
    walk(root)
    return elements
  }

  #projectRectToTopWindow(element) {
    const rect = element.getBoundingClientRect?.()
    if (!rect) return null
    let top = rect.top
    let left = rect.left
    let bottom = rect.bottom
    let right = rect.right
    let win = element.ownerDocument?.defaultView
    const seen = new Set()
    while (win?.frameElement && !seen.has(win)) {
      seen.add(win)
      const frameRect = win.frameElement.getBoundingClientRect?.()
      if (!frameRect) break
      top += frameRect.top
      left += frameRect.left
      bottom += frameRect.top
      right += frameRect.left
      win = win.frameElement.ownerDocument?.defaultView
    }
    return {
      top,
      left,
      bottom,
      right,
      width: rect.width,
      height: rect.height,
    }
  }

  #isElementVisible(element, margin = 0) {
    if (!element?.isConnected && element?.ownerDocument) {
      // Detached nodes from a recycled iframe should not be treated as visible.
      if (!element.ownerDocument.contains?.(element)) return false
    }
    const rect = this.#projectRectToTopWindow(element)
    if (!rect) return false
    if (rect.width === 0 && rect.height === 0) return false
    const width = window.innerWidth || 0
    const height = window.innerHeight || 0
    return rect.bottom > -margin &&
      rect.top < height + margin &&
      rect.right > -margin &&
      rect.left < width + margin
  }

  #enqueueElement(element, highPriority) {
    if (this.#translationMode === TranslationMode.OFF) return
    if (!element || this.#translatedElements.has(element)) return
    if (this.#inFlight.has(element) || this.#queued.has(element)) return
    this.#queued.add(element)
    let resolve
    const completion = new Promise(r => { resolve = r })
    this.#completions.set(element, { completion, resolve })
    if (highPriority) this.#queue.unshift(element)
    else this.#queue.push(element)
    this.#pumpQueue()
  }

  #enqueueVisibleInReadingOrder(elements) {
    const fresh = []
    for (const element of elements) {
      if (this.#translationMode === TranslationMode.OFF) break
      if (!element || this.#translatedElements.has(element)) continue
      if (this.#inFlight.has(element) || this.#queued.has(element)) continue
      this.#queued.add(element)
      let resolve
      const completion = new Promise(r => { resolve = r })
      this.#completions.set(element, { completion, resolve })
      fresh.push(element)
    }
    if (fresh.length) this.#queue = [...fresh, ...this.#queue]
    this.#pumpQueue()
  }

  #finishElement(element) {
    const pending = this.#completions.get(element)
    pending?.resolve()
    this.#completions.delete(element)
  }

  #pruneOffscreenQueue(margin = QUEUE_VISIBLE_MARGIN) {
    if (!this.#queue.length) return
    const kept = []
    for (const element of this.#queue) {
      if (this.#isElementVisible(element, margin)) {
        kept.push(element)
        continue
      }
      this.#queued.delete(element)
      this.#finishElement(element)
    }
    this.#queue = kept
  }

  #pumpQueue() {
    this.#pruneOffscreenQueue()
    while (this.#activeCount < MAX_CONCURRENT_TRANSLATIONS && this.#queue.length) {
      const element = this.#queue.shift()
      this.#queued.delete(element)
      if (!element || this.#translatedElements.has(element) || this.#inFlight.has(element)) {
        this.#finishElement(element)
        continue
      }
      if (!this.#isElementVisible(element, QUEUE_VISIBLE_MARGIN)) {
        this.#finishElement(element)
        continue
      }
      this.#activeCount++
      const task = this.#translateElement(element).catch(error => {
        console.warn('Translation failed:', error)
      }).finally(() => {
        this.#activeCount--
        this.#inFlight.delete(element)
        this.#finishElement(element)
        this.#pumpQueue()
      })
      this.#inFlight.set(element, task)
    }
  }

  #sourceText(element) {
    const stored = this.#translatedElements.get(element)?.originalText
    if (stored) return stored
    const parts = []
    const walk = (node) => {
      if (!node) return
      if (node.nodeType === Node.TEXT_NODE) {
        parts.push(node.__originalContent ?? node.textContent ?? '')
        return
      }
      if (node.nodeType === Node.ELEMENT_NODE) {
        if (node.classList?.contains('translated-text')) return
        Array.from(node.childNodes || []).forEach(walk)
      }
    }
    Array.from(element?.childNodes || []).forEach(walk)
    const text = parts.join('').trim()
    return text || element?.innerText?.trim() || ''
  }

  #showLoadingPlaceholder(element) {
    this.#removeTranslationNodes(element)
    const wrapper = document.createElement('span')
    wrapper.className = 'translated-text translated-text-loading'
    wrapper.setAttribute('data-translation-mark', '1')
    wrapper.style.display = 'block'
    wrapper.style.marginTop = '0.2em'
    wrapper.style.opacity = '0.65'
    wrapper.textContent = LOADING_PLACEHOLDER
    element.appendChild(wrapper)
  }

  #removeTranslationNodes(element) {
    element?.querySelectorAll?.('.translated-text')?.forEach(node => node.remove())
  }

  async #translateElement(element, { force = false, showPlaceholder = false } = {}) {
    if (this.#translationMode === TranslationMode.OFF) return false
    if (!force && this.#translatedElements.has(element)) return true
    
    const text = this.#sourceText(element)
    if (!text) return false
    if (showPlaceholder) this.#showLoadingPlaceholder(element)
    
    try {
      const translatedText = await translate(text)
      if (this.#translationMode === TranslationMode.OFF) {
        this.#removeTranslationNodes(element)
        return false
      }
      if (!isSuccessfulTranslation(translatedText)) {
        this.#removeTranslationNodes(element)
        return false
      }
      
      this.#translatedElements.set(element, {
        originalText: text,
        translatedText: translatedText
      })
      
      this.#applyTranslation(element, translatedText)
      return true
    } catch (error) {
      console.warn('Translation failed:', error)
      if (showPlaceholder) this.#removeTranslationNodes(element)
      throw error
    }
  }

  #applyTranslation(element, translatedText) {
    this.#removeTranslationNodes(element)
    
    const wrapper = document.createElement('span')
    wrapper.className = 'translated-text'
    wrapper.setAttribute('data-translation-mark', '1')
    wrapper.style.display = 'block'
    wrapper.style.marginTop = '0.2em'
    wrapper.textContent = translatedText
    
    this.#updateElementDisplay(element, wrapper)
    
    element.appendChild(wrapper)
  }

  #updateElementDisplay(element, translationWrapper) {
    const data = this.#translatedElements.get(element)
    if (!data) return
    
    switch (this.#translationMode) {
      case TranslationMode.TRANSLATION_ONLY:
        this.#hideOriginalText(element)
        translationWrapper.style.display = 'block'
        break
        
      case TranslationMode.ORIGINAL_ONLY:
        this.#restoreOriginalText(element)
        translationWrapper.style.display = 'none'
        break
        
      case TranslationMode.BILINGUAL:
        this.#restoreOriginalText(element)
        translationWrapper.style.display = 'block'
        break
        
      case TranslationMode.OFF:
      default:
        this.#restoreOriginalText(element)
        translationWrapper.style.display = 'none'
        break
    }
  }

  #hideOriginalText(element) {
    if (!element.hasAttribute('data-original-visibility')) {
      element.setAttribute('data-original-visibility', 'hidden')
      
      Array.from(element.childNodes).forEach(node => {
        if (node.nodeType === Node.ELEMENT_NODE) {
          const el = node
          if (!el.classList || !el.classList.contains('translated-text')) {
            if (!el.hasAttribute('data-original-display')) {
              el.setAttribute('data-original-display', el.style.display || 'initial')
              el.style.display = 'none'
            }
          }
        } else if (node.nodeType === Node.TEXT_NODE) {
          if (!node.__originalContent) {
            node.__originalContent = node.textContent
            node.textContent = ''
          }
        }
      })
    }
    
    element.classList.add('translation-source-hidden')
  }

  #restoreOriginalText(element) {
    if (element.hasAttribute('data-original-visibility')) {
      Array.from(element.childNodes).forEach(node => {
        if (node.nodeType === Node.ELEMENT_NODE) {
          const el = node
          if (!el.classList || !el.classList.contains('translated-text')) {
            if (el.hasAttribute('data-original-display')) {
              const originalDisplay = el.getAttribute('data-original-display')
              el.style.display = originalDisplay === 'initial' ? '' : originalDisplay
              el.removeAttribute('data-original-display')
            }
          }
        } else if (node.nodeType === Node.TEXT_NODE) {
          if (node.__originalContent !== undefined) {
            node.textContent = node.__originalContent
            delete node.__originalContent
          }
        }
      })
      
      element.removeAttribute('data-original-visibility')
    }
    
    element.classList.remove('translation-source-hidden')
  }

  #visibleObservedElements(margin = 0) {
    const visible = []
    this.observedElements.forEach(element => {
      if (this.#isElementVisible(element, margin)) visible.push(element)
    })
    visible.sort((a, b) => {
      const topA = this.#projectRectToTopWindow(a)?.top ?? 0
      const topB = this.#projectRectToTopWindow(b)?.top ?? 0
      return topA - topB
    })
    return visible
  }

  async #forceTranslateVisibleElements() {
    if (this.#translationMode === TranslationMode.OFF) return

    this.#pruneOffscreenQueue()

    const pending = []
    const visible = this.#visibleObservedElements()
    visible.forEach(element => {
      if (this.#translatedElements.has(element)) {
        const translationWrapper = element.querySelector('.translated-text')
        if (translationWrapper) {
          this.#updateElementDisplay(element, translationWrapper)
        }
      }
    })
    this.#enqueueVisibleInReadingOrder(
      visible.filter(element => !this.#translatedElements.has(element))
    )
    visible.forEach(element => {
      const completion = this.#completions.get(element)?.completion
      if (completion) pending.push(completion)
    })
    
    if (pending.length > 0) {
      await Promise.allSettled(pending)
    }

    // A failed in-flight request leaves the element unmarked. Retry once
    // more for anything still visible and unfinished after this pass.
    this.#pruneOffscreenQueue()
    const retryVisible = this.#visibleObservedElements()
      .filter(element => !this.#translatedElements.has(element))
    this.#enqueueVisibleInReadingOrder(retryVisible)
    const retry = []
    retryVisible.forEach(element => {
      const completion = this.#completions.get(element)?.completion
      if (completion) retry.push(completion)
    })
    if (retry.length > 0) {
      await Promise.allSettled(retry)
    }
  }

  #updateTranslationDisplay() {
    this.observedElements.forEach(element => {
      const translationWrapper = element.querySelector('.translated-text')
      if (translationWrapper) {
        this.#updateElementDisplay(element, translationWrapper)
      }
    })
  }

  #hasRenderedTranslation(element) {
    const nodes = element?.querySelectorAll?.('.translated-text') ?? []
    return Array.from(nodes).some(node => {
      if (node.classList?.contains('translated-text-loading')) return false
      const text = node.textContent?.trim() ?? ''
      return Boolean(text) && isSuccessfulTranslation(text)
    })
  }

  #ensureObserved(element) {
    if (!element || this.observedElements.has(element)) return
    this.#observer.observe(element)
    this.observedElements.add(element)
  }

  #closestTranslatableBlock(node) {
    let element = node?.nodeType === 1 ? node : node?.parentElement
    const blocks = new Set(['p', 'div', 'li', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
    while (element) {
      if (this.observedElements.has(element)) return element
      if (blocks.has(element.tagName?.toLowerCase?.())) return element
      element = element.parentElement
    }
    return null
  }

  #documentBlocks(doc) {
    if (!doc) return []
    const blocks = []
    const tags = new Set(['p', 'div', 'li', 'blockquote', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
    const walk = (node) => {
      for (const child of node?.children || []) {
        if (this.observedElements.has(child) || tags.has(child.tagName?.toLowerCase?.())) {
          blocks.push(child)
        }
        walk(child)
      }
    }
    walk(doc.body || doc.documentElement)
    this.observedElements.forEach(element => {
      if (element.ownerDocument === doc && !blocks.includes(element)) blocks.push(element)
    })
    return blocks
  }

  #findBlockBySelectedText(selectedText, getContents) {
    const needle = String(selectedText ?? '').trim()
    if (!needle) return null
    const matches = []
    for (const item of getContents?.() ?? []) {
      for (const block of this.#documentBlocks(item?.doc)) {
        const text = (block.innerText || block.textContent || '').trim()
        if (text.includes(needle)) matches.push(block)
      }
    }
    matches.sort((a, b) => {
      const left = (a.innerText || a.textContent || '').trim().length
      const right = (b.innerText || b.textContent || '').trim().length
      return left - right
    })
    return matches[0] ?? null
  }

  #resolveSelectedParagraph({ cfi, resolveCfi, getContents, selectedText } = {}) {
    let node = null
    if (cfi && typeof resolveCfi === 'function') {
      try {
        const resolved = resolveCfi(cfi)
        const contents = getContents?.() ?? []
        const match = contents.find(item => item.index === resolved?.index) ?? contents[0]
        const range = resolved?.anchor?.(match?.doc)
        node = range?.startContainer ?? range?.commonAncestorContainer ?? null
      } catch (error) {
        console.warn('Could not resolve selection CFI for missed translation:', error)
      }
    }
    let block = this.#closestTranslatableBlock(node)
    if (!block) {
      for (const item of getContents?.() ?? []) {
        const selection = item?.doc?.getSelection?.()
        if (selection && !selection.isCollapsed && selection.rangeCount) {
          block = this.#closestTranslatableBlock(selection.getRangeAt(0).startContainer)
          if (block) break
        }
      }
    }
    return block || this.#findBlockBySelectedText(selectedText, getContents)
  }

  #chapterElements(selected, getContents) {
    const docs = []
    if (selected?.ownerDocument) docs.push(selected.ownerDocument)
    for (const item of getContents?.() ?? []) {
      if (item?.doc && !docs.includes(item.doc)) docs.push(item.doc)
    }
    const elements = []
    for (const doc of docs) {
      for (const element of this.#walkTextNodes(doc.body || doc.documentElement)) {
        if (!elements.includes(element)) elements.push(element)
      }
    }
    if (selected && !elements.includes(selected)) elements.push(selected)
    return elements
  }

  #nearbyUntranslated(selected, getContents) {
    const ordered = this.#chapterElements(selected, getContents)
    const index = Math.max(0, ordered.indexOf(selected))
    const start = Math.max(0, index - 5)
    const end = Math.min(ordered.length, index + 11)
    return ordered.slice(start, end)
      .filter(element => element !== selected && !this.#hasRenderedTranslation(element))
  }

  async #runManualTranslations(elements) {
    const result = { total: elements.length, translated: 0, failed: 0, error: null }
    let next = 0
    const workers = Array.from(
      { length: Math.min(MAX_CONCURRENT_TRANSLATIONS, elements.length) },
      async () => {
        while (next < elements.length) {
          const element = elements[next++]
          this.#ensureObserved(element)
          this.#translatedElements.delete(element)
          try {
            const ok = await this.#translateElement(element, { force: true, showPlaceholder: true })
            if (ok) result.translated++
            else {
              result.failed++
              result.error ??= 'Translation failed'
            }
          } catch (error) {
            result.failed++
            result.error ??= error?.message || String(error)
          }
        }
      },
    )
    if (workers.length) await Promise.all(workers)
    return result
  }

  // Manual retry from the selection menu. This path never uses the lazy queue,
  // so offscreen pruning cannot drop the long-pressed paragraph.
  async retryMissedTranslations(options = {}) {
    if (this.#translationMode === TranslationMode.OFF) {
      return { total: 0, translated: 0, failed: 0, error: 'Translation is off' }
    }

    const selected = this.#resolveSelectedParagraph(options)
    if (selected) {
      this.#ensureObserved(selected)
      this.#removeTranslationNodes(selected)
      this.#translatedElements.delete(selected)
    }

    let nearby = this.#visibleObservedElements(200)
      .filter(element => element !== selected && !this.#hasRenderedTranslation(element))
    if (!nearby.length && this.observedElements.size > 0 && selected) {
      nearby = this.#nearbyUntranslated(selected, options.getContents)
    }

    const ordered = [
      ...(selected ? [selected] : []),
      ...nearby,
    ]
    if (!ordered.length) {
      return { total: 0, translated: 0, failed: 0, error: null }
    }
    return this.#runManualTranslations(ordered)
  }

  destroy() {
    this.bindScrollContainer(null)
    this.clearTranslations()
    this.#observer = null
  }
}
