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
  const result = await handler.call(window.flutter_inappwebview, 'translateText', text)
  if (!isSuccessfulTranslation(result)) {
    throw new Error(result || `Translation failed: ${text}`)
  }
  return result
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
      const task = this.#translateElement(element).finally(() => {
        this.#activeCount--
        this.#inFlight.delete(element)
        this.#finishElement(element)
        this.#pumpQueue()
      })
      this.#inFlight.set(element, task)
    }
  }

  async #translateElement(element) {
    if (this.#translationMode === TranslationMode.OFF) return
    if (this.#translatedElements.has(element)) return
    
    const text = element.innerText?.trim()
    if (!text) return
    
    try {
      const translatedText = await translate(text)
      if (this.#translationMode === TranslationMode.OFF) return
      if (!isSuccessfulTranslation(translatedText)) return
      
      this.#translatedElements.set(element, {
        originalText: text,
        translatedText: translatedText
      })
      
      this.#applyTranslation(element, translatedText)
    } catch (error) {
      console.warn('Translation failed:', error)
    }
  }

  #applyTranslation(element, translatedText) {
    const existingTranslation = element.querySelector('.translated-text')
    if (existingTranslation) {
      existingTranslation.remove()
    }
    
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
    return Boolean(element?.querySelector?.('.translated-text'))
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

  #resolveSelectedParagraph({ cfi, resolveCfi, getContents } = {}) {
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
    if (!node) {
      for (const item of getContents?.() ?? []) {
        const selection = item?.doc?.getSelection?.()
        if (selection && !selection.isCollapsed && selection.rangeCount) {
          node = selection.getRangeAt(0).startContainer
          break
        }
      }
    }
    return this.#closestTranslatableBlock(node)
  }

  #prepareForcedRetry(element) {
    if (!element || this.#hasRenderedTranslation(element)) return false
    // Stale in-memory state without a rendered translation must not block retry.
    this.#translatedElements.delete(element)
    return true
  }

  // Manual retry from the selection menu: force the long-pressed paragraph
  // first, then sweep visible paragraphs that still have no rendered translation.
  async retryMissedTranslations(options = {}) {
    if (this.#translationMode === TranslationMode.OFF) return

    const selected = this.#resolveSelectedParagraph(options)
    if (selected) this.#ensureObserved(selected)

    const pending = []
    const visibleMissed = this.#visibleObservedElements(200)
      .filter(element => element !== selected && this.#prepareForcedRetry(element))
    const selectedNeedsRetry = selected && this.#prepareForcedRetry(selected)
    const ordered = [
      ...(selectedNeedsRetry ? [selected] : []),
      ...visibleMissed,
    ]
    this.#enqueueVisibleInReadingOrder(ordered)
    ordered.forEach(element => {
      const completion = this.#completions.get(element)?.completion
      if (completion) pending.push(completion)
    })
    if (pending.length > 0) await Promise.allSettled(pending)
  }

  destroy() {
    this.bindScrollContainer(null)
    this.clearTranslations()
    this.#observer = null
  }
}
