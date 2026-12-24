import 'dart:io';

import 'package:anx_reader/enums/lang_list.dart';
import 'package:anx_reader/service/config/config_item.dart';
import 'package:anx_reader/service/translate/index.dart';
import 'package:anx_reader/service/translate/translation_cache.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:path/path.dart' as p;
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Directory tempDir;
  late String dbPath;

  setUpAll(() {
    sqfliteFfiInit();
    databaseFactory = databaseFactoryFfi;
  });

  setUp(() async {
    tempDir = await Directory.systemTemp.createTemp('translation_cache_test_');
    dbPath = p.join(tempDir.path, TranslationCache.dbFileName);
    TranslationCache.resetInstanceForTest(
      TranslationCache(
        resolveDbPath: () async => dbPath,
        databaseFactory: databaseFactoryFfi,
      ),
    );
  });

  tearDown(() async {
    await TranslationCache.instance.close();
    TranslationCache.resetInstanceForTest();
    if (await tempDir.exists()) {
      await tempDir.delete(recursive: true);
    }
  });

  test('cache miss then store then hit after simulated restart', () async {
    const provider = 'deepl';
    const from = 'en';
    const to = 'zh-CN';
    const source = '  Hello world  ';
    const translated = '你好，世界';

    expect(
      await TranslationCache.instance.lookup(
        provider: provider,
        sourceLang: from,
        targetLang: to,
        text: source,
      ),
      isNull,
    );

    await TranslationCache.instance.store(
      provider: provider,
      sourceLang: from,
      targetLang: to,
      text: source,
      translatedText: translated,
    );

    expect(
      await TranslationCache.instance.lookup(
        provider: provider,
        sourceLang: from,
        targetLang: to,
        text: 'Hello world',
      ),
      translated,
    );

    await TranslationCache.instance.close();
    TranslationCache.resetInstanceForTest(
      TranslationCache(
        resolveDbPath: () async => dbPath,
        databaseFactory: databaseFactoryFfi,
      ),
    );

    expect(
      await TranslationCache.instance.lookup(
        provider: provider,
        sourceLang: from,
        targetLang: to,
        text: source,
      ),
      translated,
    );
  });

  test('provider and language pairs are isolated', () async {
    await TranslationCache.instance.store(
      provider: 'deepl',
      sourceLang: 'en',
      targetLang: 'zh-CN',
      text: 'Hello',
      translatedText: '你好',
    );

    expect(
      await TranslationCache.instance.lookup(
        provider: 'googleApi',
        sourceLang: 'en',
        targetLang: 'zh-CN',
        text: 'Hello',
      ),
      isNull,
    );
    expect(
      await TranslationCache.instance.lookup(
        provider: 'deepl',
        sourceLang: 'en',
        targetLang: 'ja',
        text: 'Hello',
      ),
      isNull,
    );
    expect(
      await TranslationCache.instance.lookup(
        provider: 'deepl',
        sourceLang: 'ja',
        targetLang: 'zh-CN',
        text: 'Hello',
      ),
      isNull,
    );
    expect(
      await TranslationCache.instance.lookup(
        provider: 'deepl',
        sourceLang: 'en',
        targetLang: 'zh-CN',
        text: 'Hello',
      ),
      '你好',
    );
  });

  test('never caches empty, placeholder, or error results', () async {
    const provider = 'microsoftApi';
    const from = 'en';
    const to = 'zh-CN';

    final rejected = <String>[
      '',
      '   ',
      '...',
      'Error: boom',
      'Translation error: timeout',
      'Translation failed after 3 attempts: x',
      'Translate Errornetwork',
      'Please set Google API Key in settings',
      'Invalid DeepL API key',
    ];

    for (var i = 0; i < rejected.length; i++) {
      final source = 'source-$i';
      await TranslationCache.instance.store(
        provider: provider,
        sourceLang: from,
        targetLang: to,
        text: source,
        translatedText: rejected[i],
      );
      expect(
        await TranslationCache.instance.lookup(
          provider: provider,
          sourceLang: from,
          targetLang: to,
          text: source,
        ),
        isNull,
        reason: 'should not cache "${rejected[i]}"',
      );
      expect(TranslationCache.isCacheableResult(rejected[i]), isFalse);
    }

    expect(TranslationCache.isCacheableResult('你好'), isTrue);
  });

  test('fail-open when SQLite cannot be opened', () async {
    await TranslationCache.instance.close();
    TranslationCache.resetInstanceForTest(
      TranslationCache(
        resolveDbPath: () async => tempDir.path, // directory, not a db file
        databaseFactory: databaseFactoryFfi,
      ),
    );

    expect(
      await TranslationCache.instance.lookup(
        provider: 'deepl',
        sourceLang: 'en',
        targetLang: 'zh-CN',
        text: 'Hello',
      ),
      isNull,
    );

    await TranslationCache.instance.store(
      provider: 'deepl',
      sourceLang: 'en',
      targetLang: 'zh-CN',
      text: 'Hello',
      translatedText: '你好',
    );
  });

  test('concurrent lookups share one initializer and stay consistent',
      () async {
    await TranslationCache.instance.store(
      provider: 'googleApi',
      sourceLang: 'en',
      targetLang: 'zh-CN',
      text: 'Concurrent',
      translatedText: '并发',
    );
    await TranslationCache.instance.close();
    TranslationCache.resetInstanceForTest(
      TranslationCache(
        resolveDbPath: () async => dbPath,
        databaseFactory: databaseFactoryFfi,
      ),
    );

    final results = await Future.wait(
      List.generate(
        24,
        (_) => TranslationCache.instance.lookup(
          provider: 'googleApi',
          sourceLang: 'en',
          targetLang: 'zh-CN',
          text: 'Concurrent',
        ),
      ),
    );

    expect(results, everyElement('并发'));
  });

  test('translateTextOnly reads through cache and skips a second provider call',
      () async {
    final provider = _FakeTranslateProvider();

    final first = await provider.translateTextOnly(
      'Hello',
      LangListEnum.english,
      LangListEnum.simplifiedChinese,
    );
    final second = await provider.translateTextOnly(
      'Hello',
      LangListEnum.english,
      LangListEnum.simplifiedChinese,
    );

    expect(first, '你好');
    expect(second, '你好');
    expect(provider.streamCalls, 1);
  });

  test('translateTextOnly does not cache provider error placeholders',
      () async {
    final provider = _FakeTranslateProvider(result: '...');

    await expectLater(
      provider.translateTextOnly(
        'Hello',
        LangListEnum.english,
        LangListEnum.simplifiedChinese,
      ),
      throwsException,
    );

    expect(
      await TranslationCache.instance.lookup(
        provider: TranslateService.deepl.name,
        sourceLang: LangListEnum.english.code,
        targetLang: LangListEnum.simplifiedChinese.code,
        text: 'Hello',
      ),
      isNull,
    );
  });
}

class _FakeTranslateProvider extends TranslateServiceProvider {
  _FakeTranslateProvider({this.result = '你好'});

  final String result;
  int streamCalls = 0;

  @override
  TranslateService get service => TranslateService.deepl;

  @override
  String getLabel(BuildContext context) => 'fake';

  @override
  Widget translate(
    String text,
    LangListEnum from,
    LangListEnum to, {
    String? contextText,
  }) {
    return const SizedBox.shrink();
  }

  @override
  Stream<String> translateStream(
    String text,
    LangListEnum from,
    LangListEnum to, {
    String? contextText,
    bool isFullText = false,
  }) async* {
    streamCalls++;
    yield result;
  }

  @override
  List<ConfigItem> getConfigItems(BuildContext context) => [];
}
