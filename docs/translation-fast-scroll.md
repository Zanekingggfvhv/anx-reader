# Full-text translation after fast scrolling

Translation stays lazy: paragraphs are observed with `IntersectionObserver` (`rootMargin: 240px`) and are not pre-translated for the whole book.

## Why paragraphs were skipped or slow

In vertical scrolling (`flow: scrolled`), each chapter is an iframe whose document can be thousands of pixels tall. `getBoundingClientRect()` is relative to that iframe, and the iframe `innerHeight` can equal the full chapter height. Treating every paragraph as visible floods the queue, slows translation, and leaves some on-screen paragraphs untranslated. Relocate-only rescans also miss a settle that happens between relocate events.

## Recovery

1. Visibility projects the element rect through `frameElement` (and any nested frames) and intersects it with the top-level `window.innerWidth` / `window.innerHeight`. Documents without a `frameElement` keep using the same top-level viewport.
2. After `relocate`, after a section loads, and after the outer scroller (`#container` or `.scroller`) settles for about 90ms, the reader schedules `refreshVisibleTranslations()`.
3. The scan only considers currently visible elements, in top-to-bottom reading order. Off-screen queued items outside a small buffer are dropped without being marked translated, so scrolling back still translates them.
4. Completed translations are reused from the in-memory element map. Repeating the same source text hits the Dart `translation_cache.db` cache.
5. Failed or cancelled requests leave the element unmarked and are retried while still visible.
6. At most eight translation requests run at once so a visible page can finish quickly.

## Manual check

1. Open a book, switch to vertical scrolling, enable bilingual or translation-only mode, and wait for the current screen to translate.
2. Fling through several screens, then stop. Every paragraph still on screen should be in the target language.
3. Scroll back to an earlier screen. Cached paragraphs should reappear immediately; previously skipped paragraphs should translate.
4. Confirm a normal-speed scroll still translates without waiting for a full-book pass.
