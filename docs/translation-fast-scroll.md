# Full-text translation after fast scrolling

Translation stays lazy: paragraphs are observed with `IntersectionObserver` (`rootMargin: 1280px`) and are not pre-translated for the whole book.

## Why paragraphs were skipped

`IntersectionObserver` is the primary trigger, but rapid page turns can miss callbacks. Failed bridge calls were also treated as completed translations, and there was no viewport rescan after scrolling settled. Visible paragraphs could therefore remain in the original language.

## Recovery

1. After `relocate` (page turn, snap, or scroll settle) and after a section loads, the reader schedules `refreshVisibleTranslations()`.
2. The scan only considers currently visible elements, using the element's own window so iframe pagination is handled on both axes.
3. Completed translations are reused from the in-memory element map. Repeating the same source text hits the Dart `translation_cache.db` cache.
4. Failed or cancelled requests leave the element unmarked and are retried on the next visible refresh.
5. At most four translation requests run at once so rapid scrolling cannot flood the bridge.

## Manual check

1. Open a book, enable bilingual or translation-only mode, and wait for the current page to translate.
2. Fling through several pages, then stop. Every paragraph still on screen should be in the target language.
3. Scroll back to an earlier page. Cached paragraphs should reappear immediately.
4. Confirm a normal-speed page turn still translates without waiting for a full-book pass.
