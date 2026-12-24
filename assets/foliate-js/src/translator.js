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

const MAX_CONCURRENT_TRANSLATIONS = 4
const VISIBLE_REFRESH_DELAY_MS = 200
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
  
  constructor() {
    this.#initializeObserver()
  }

  #initializeObserver() {
    this.#observer = new IntersectionObserver(
      (entries) => {
        entries.forEach(entry => {
          if (entry.isIntersecting) {
            this.#enqueueElement(entry.target, false)
          }
        })
      },
      {
        rootMargin: '1280px',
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

  // Called after page turns or scroll settle so missed observer callbacks
  // cannot leave visible paragraphs in the original language.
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

  #isElementVisible(element, margin = 0) {
    if (!element?.isConnected && element?.ownerDocument) {
      // Detached nodes from a recycled iframe should not be treated as visible.
      if (!element.ownerDocument.contains?.(element)) return false
    }
    const rect = element.getBoundingClientRect?.()
    if (!rect) return false
    if (rect.width === 0 && rect.height === 0) return false
    const view = element.ownerDocument?.defaultView || window
    const width = view.innerWidth || window.innerWidth || 0
    const height = view.innerHeight || window.innerHeight || 0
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

  #finishElement(element) {
    const pending = this.#completions.get(element)
    pending?.resolve()
    this.#completions.delete(element)
  }

  #pumpQueue() {
    while (this.#activeCount < MAX_CONCURRENT_TRANSLATIONS && this.#queue.length) {
      const element = this.#queue.shift()
      this.#queued.delete(element)
      if (!element || this.#translatedElements.has(element) || this.#inFlight.has(element)) {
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

  async #forceTranslateVisibleElements() {
    if (this.#translationMode === TranslationMode.OFF) return

    const pending = []
    
    this.observedElements.forEach(element => {
      if (!this.#isElementVisible(element)) return

      if (this.#translatedElements.has(element)) {
        const translationWrapper = element.querySelector('.translated-text')
        if (translationWrapper) {
          this.#updateElementDisplay(element, translationWrapper)
        }
        return
      }

      this.#enqueueElement(element, true)
      const completion = this.#completions.get(element)?.completion
      if (completion) pending.push(completion)
    })
    
    if (pending.length > 0) {
      await Promise.allSettled(pending)
    }

    // A failed in-flight request leaves the element unmarked. Retry once
    // more for anything still visible and unfinished after this pass.
    const retry = []
    this.observedElements.forEach(element => {
      if (!this.#isElementVisible(element)) return
      if (this.#translatedElements.has(element)) return
      this.#enqueueElement(element, true)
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

  destroy() {
    this.clearTranslations()
    this.#observer = null
  }
}
