import 'dart:io';

import 'package:anx_reader/config/shared_preference_provider.dart';
import 'package:anx_reader/enums/lang_list.dart';
import 'package:anx_reader/service/translate/index.dart';
import 'package:anx_reader/service/translate/translation_cache.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'package:shared_preferences/shared_preferences.dart';
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  sqfliteFfiInit();

  late Directory tempDir;
  late TranslationCache cache;
  late DateTime now;

  TranslationCache openCache({
    int maxEntries = defaultTranslationCacheMaxEntries,
    int maxBytes = defaultTranslationCacheMaxBytes,
    Duration ttl = defaultTranslationCacheTtl,
  }) {
    return TranslationCache(
      maxEntries: maxEntries,
      maxBytes: maxBytes,
      ttl: ttl,
      databaseFactory: databaseFactoryFfiNoIsolate,
      pathResolver: () async =>
          p.join(tempDir.path, translationCacheDbFileName),
      clock: () => now,
    );
  }

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    await Prefs().initPrefs();
    tempDir = await Directory.systemTemp.createTemp('anx-translation-cache-');
    now = DateTime.utc(2026, 1, 1);
    cache = openCache();
    TranslationCache.resetInstanceForTest(cache);
  });

  tearDown(() async {
    await cache.close();
    TranslationCache.resetInstanceForTest();
    if (await tempDir.exists()) {
      await tempDir.delete(recursive: true);
    }
  });

  test('cache key changes when text, language, service, or params change', () {
    final base = TranslationCacheKey.build(
      text: 'Hello world',
      from: 'en',
      to: 'zh-CN',
      service: 'deepl',
      extraParams: const {'isFullText': '1'},
    );

    expect(
      TranslationCacheKey.build(
        text: 'Hello world!',
        from: 'en',
        to: 'zh-CN',
        service: 'deepl',
        extraParams: const {'isFullText': '1'},
      ),
      isNot(base),
    );
    expect(
      TranslationCacheKey.build(
        text: 'Hello world',
        from: 'auto',
        to: 'zh-CN',
        service: 'deepl',
        extraParams: const {'isFullText': '1'},
      ),
      isNot(base),
    );
    expect(
      TranslationCacheKey.build(
        text: 'Hello world',
        from: 'en',
        to: 'ja',
        service: 'deepl',
        extraParams: const {'isFullText': '1'},
      ),
      isNot(base),
    );
    expect(
      TranslationCacheKey.build(
        text: 'Hello world',
        from: 'en',
        to: 'zh-CN',
        service: 'googleApi',
        extraParams: const {'isFullText': '1'},
      ),
      isNot(base),
    );
    expect(
      TranslationCacheKey.build(
        text: 'Hello world',
        from: 'en',
        to: 'zh-CN',
        service: 'deepl',
        extraParams: const {'isFullText': '0'},
      ),
      isNot(base),
    );
    expect(
      TranslationCacheKey.build(
        text: '  Hello world  ',
        from: 'en',
        to: 'zh-CN',
        service: 'deepl',
        extraParams: const {'isFullText': '1'},
      ),
      base,
    );
  });

  test('service helper includes model/prompt params and never API keys', () {
    Prefs().saveTranslateServiceConfig(TranslateService.deepl, {
      'api_key': 'secret-deepl-key',
      'api_url': 'https://api-free.deepl.com/v2/translate',
    });
    Prefs().selectedAiService = 'openai';
    Prefs().saveAiConfig('openai', {
      'api_key': 'secret-ai-key',
      'model': 'gpt-test',
      'url': 'https://api.openai.com/v1',
    });

    final deeplParams = translationCacheExtraParams(
      service: TranslateService.deepl,
      isFullText: true,
    );
    expect(deeplParams['apiUrl'], 'https://api-free.deepl.com/v2/translate');
    expect(deeplParams.values.join(), isNot(contains('secret-deepl-key')));

    final aiParams = translationCacheExtraParams(
      service: TranslateService.ai,
      isFullText: false,
      contextText: 'surrounding sentence',
    );
    expect(aiParams['model'], contains('gpt-test'));
    expect(aiParams['prompt'], isNotEmpty);
    expect(aiParams['contextText'], 'surrounding sentence');
    expect(aiParams.values.join(), isNot(contains('secret-ai-key')));

    final keyA = translationCacheKeyFor(
      text: 'Hello',
      from: LangListEnum.english,
      to: LangListEnum.simplifiedChinese,
      service: TranslateService.ai,
      isFullText: false,
    );
    Prefs().saveAiConfig('openai', {
      'api_key': 'secret-ai-key',
      'model': 'gpt-other',
      'url': 'https://api.openai.com/v1',
    });
    final keyB = translationCacheKeyFor(
      text: 'Hello',
      from: LangListEnum.english,
      to: LangListEnum.simplifiedChinese,
      service: TranslateService.ai,
      isFullText: false,
    );
    expect(keyA, isNot(keyB));
  });

  test('successful translations persist across cache re-initialization',
      () async {
    const key = 'persist-key';
    await cache.put(
      cacheKey: key,
      translatedText: '你好',
      sourceLang: 'en',
      targetLang: 'zh-CN',
      service: 'deepl',
      paramsFingerprint: '{}',
    );
    expect(await cache.get(key), '你好');

    await cache.close();
    cache = openCache();
    TranslationCache.resetInstanceForTest(cache);

    expect(await cache.get(key), '你好');
  });

  test('cache hit skips the translation API and cache miss calls it once',
      () async {
    var apiCalls = 0;
    Future<String> fetch() async {
      apiCalls += 1;
      return 'Bonjour';
    }

    const key = 'hit-miss-key';
    final first = await translateWithCache(
      cacheKey: key,
      sourceLang: 'en',
      targetLang: 'fr',
      service: 'googleApi',
      paramsFingerprint: '{}',
      fetch: fetch,
      cache: cache,
    );
    expect(first, 'Bonjour');
    expect(apiCalls, 1);
    expect(await cache.get(key), 'Bonjour');

    final second = await translateWithCache(
      cacheKey: key,
      sourceLang: 'en',
      targetLang: 'fr',
      service: 'googleApi',
      paramsFingerprint: '{}',
      fetch: fetch,
      cache: cache,
    );
    expect(second, 'Bonjour');
    expect(apiCalls, 1);
  });

  test('failed, empty, and placeholder results are never cached', () async {
    var apiCalls = 0;
    Future<String> failFetch() async {
      apiCalls += 1;
      return 'Error: upstream failed';
    }

    const key = 'failure-key';
    final failed = await translateWithCache(
      cacheKey: key,
      sourceLang: 'en',
      targetLang: 'zh-CN',
      service: 'ai',
      paramsFingerprint: '{}',
      fetch: failFetch,
      cache: cache,
    );
    expect(failed, 'Error: upstream failed');
    expect(await cache.get(key), isNull);

    await cache.put(
      cacheKey: 'empty',
      translatedText: '   ',
      sourceLang: 'en',
      targetLang: 'zh-CN',
      service: 'ai',
      paramsFingerprint: '{}',
    );
    await cache.put(
      cacheKey: 'placeholder',
      translatedText: '...',
      sourceLang: 'en',
      targetLang: 'zh-CN',
      service: 'ai',
      paramsFingerprint: '{}',
    );
    expect(await cache.get('empty'), isNull);
    expect(await cache.get('placeholder'), isNull);
    expect(apiCalls, 1);
  });

  test('expired entries miss and are removed', () async {
    cache = openCache(ttl: const Duration(days: 1));
    TranslationCache.resetInstanceForTest(cache);

    await cache.put(
      cacheKey: 'ttl-key',
      translatedText: 'cached',
      sourceLang: 'en',
      targetLang: 'zh-CN',
      service: 'deepl',
      paramsFingerprint: '{}',
    );
    expect(await cache.get('ttl-key'), 'cached');

    now = now.add(const Duration(days: 2));
    expect(await cache.get('ttl-key'), isNull);
  });

  test('LRU eviction keeps the cache within the entry limit', () async {
    cache = openCache(maxEntries: 2, maxBytes: 1024 * 1024);
    TranslationCache.resetInstanceForTest(cache);

    await cache.put(
      cacheKey: 'a',
      translatedText: 'A',
      sourceLang: 'en',
      targetLang: 'zh-CN',
      service: 'deepl',
      paramsFingerprint: '{}',
    );
    now = now.add(const Duration(seconds: 1));
    await cache.put(
      cacheKey: 'b',
      translatedText: 'B',
      sourceLang: 'en',
      targetLang: 'zh-CN',
      service: 'deepl',
      paramsFingerprint: '{}',
    );
    now = now.add(const Duration(seconds: 1));
    expect(await cache.get('a'), 'A');
    now = now.add(const Duration(seconds: 1));
    await cache.put(
      cacheKey: 'c',
      translatedText: 'C',
      sourceLang: 'en',
      targetLang: 'zh-CN',
      service: 'deepl',
      paramsFingerprint: '{}',
    );

    expect(await cache.entryCount, 2);
    expect(await cache.get('a'), 'A');
    expect(await cache.get('b'), isNull);
    expect(await cache.get('c'), 'C');
  });

  test('clear removes every cached translation', () async {
    await cache.put(
      cacheKey: 'clear-key',
      translatedText: 'cached',
      sourceLang: 'en',
      targetLang: 'zh-CN',
      service: 'deepl',
      paramsFingerprint: '{}',
    );
    await cache.clear();
    expect(await cache.get('clear-key'), isNull);
    expect(await cache.entryCount, 0);
  });
}
