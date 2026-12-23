import 'dart:core';

import 'dart:convert';

import 'package:anx_reader/config/shared_preference_provider.dart';
import 'package:anx_reader/enums/ai_prompts.dart';
import 'package:anx_reader/enums/lang_list.dart';
import 'package:anx_reader/l10n/generated/L10n.dart';
import 'package:anx_reader/service/config/config_item.dart';
import 'package:anx_reader/service/translate/ai.dart';
import 'package:anx_reader/service/translate/deepl.dart';
import 'package:anx_reader/service/translate/google_api.dart';
import 'package:anx_reader/service/translate/microsoft_api.dart';
import 'package:anx_reader/service/translate/translation_cache.dart';
import 'package:anx_reader/service/translate/web_view.dart';
import 'package:anx_reader/utils/env_var.dart';
import 'package:anx_reader/utils/log/common.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

enum TranslateService {
  bingWeb,
  googleWeb,
  microsoftApi,
  googleApi,
  deepl,
  ai;

  TranslateServiceProvider get provider {
    switch (this) {
      case TranslateService.bingWeb:
        return BingWebTranslateProvider();
      case TranslateService.googleWeb:
        return GoogleWebTranslateProvider();
      case TranslateService.microsoftApi:
        return MicrosoftApiTranslateProvider();
      case TranslateService.googleApi:
        return GoogleApiTranslateProvider();
      case TranslateService.deepl:
        return DeepLTranslateProvider();
      case TranslateService.ai:
        return AiTranslateProvider();
    }
  }

  /// Get the display label from the provider.
  String getLabel(BuildContext context) => provider.getLabel(context);

  /// Check if the service is a WebView provider.
  bool get isWebView => provider is WebViewTranslateProvider;

  static List<TranslateService> get activeValues => values
      .where((e) => e != TranslateService.ai || EnvVar.enableAIFeature)
      .toList();
}

TranslateService getTranslateService(String name) {
  if (name == 'microsoft') {
    return TranslateService.microsoftApi;
  }

  try {
    return TranslateService.values.firstWhere((e) => e.name == name);
  } catch (e) {
    return TranslateService.bingWeb;
  }
}

/// Base class for all translation service providers.
/// Subclasses must implement [service], [label], [translate], and [translateStream].
abstract class TranslateServiceProvider {
  /// The service enum value this provider corresponds to.
  TranslateService get service;

  /// The display label for this service.
  String getLabel(BuildContext context);

  /// Override this method if the service uses a different code format.
  /// Default implementation returns [lang.code].
  String mapLanguageCode(LangListEnum lang) => lang.code;

  /// Get the configuration items for this service.
  List<ConfigItem> getConfigItems(BuildContext context) {
    return [];
  }

  /// Returns the widget for displaying the translation result.
  Widget translate(
    String text,
    LangListEnum from,
    LangListEnum to, {
    String? contextText,
  });

  /// Returns a stream of translation results.
  Stream<String> translateStream(
    String text,
    LangListEnum from,
    LangListEnum to, {
    String? contextText,
    bool isFullText = false,
  });

  /// Translate text only (no widget), with retry logic.
  /// Successful results are persisted in the local translation cache.
  Future<String> translateTextOnly(
    String text,
    LangListEnum from,
    LangListEnum to, {
    String? contextText,
    bool isFullText = false,
  }) async {
    if (this is WebViewTranslateProvider) {
      return _translateTextOnlyUncached(
        text,
        from,
        to,
        contextText: contextText,
        isFullText: isFullText,
      );
    }

    final extraParams = translationCacheExtraParams(
      service: service,
      isFullText: isFullText,
      contextText: contextText,
    );
    final cacheKey = TranslationCacheKey.build(
      text: text,
      from: from.code,
      to: to.code,
      service: service.name,
      extraParams: extraParams,
    );

    return translateWithCache(
      cacheKey: cacheKey,
      sourceLang: from.code,
      targetLang: to.code,
      service: service.name,
      paramsFingerprint: translationCacheParamsFingerprint(extraParams),
      fetch: () => _translateTextOnlyUncached(
        text,
        from,
        to,
        contextText: contextText,
        isFullText: isFullText,
      ),
    );
  }

  Future<String> _translateTextOnlyUncached(
    String text,
    LangListEnum from,
    LangListEnum to, {
    String? contextText,
    bool isFullText = false,
  }) async {
    const int maxRetries = 2;

    for (int attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        String? lastResult;
        await for (String result in translateStream(
          text,
          from,
          to,
          contextText: contextText,
          isFullText: isFullText,
        )) {
          lastResult = result;
        }

        if (lastResult != null &&
            lastResult.trim().isNotEmpty &&
            lastResult != '...') {
          return lastResult;
        }

        throw Exception(
            'Translation returned no valid result: ${lastResult ?? 'No result'}');
      } catch (e) {
        if (attempt < maxRetries) {
          AnxLog.warning(
              'Translation attempt ${attempt + 1} failed with exception: $e. Retrying...');
          await Future.delayed(Duration(milliseconds: 100 * (attempt + 1)));
          continue;
        } else {
          throw Exception(
              'Translation failed after ${maxRetries + 1} attempts: $e');
        }
      }
    }

    throw Exception('Translation failed after all retry attempts');
  }

  /// Stream translations, serving a cache hit without calling the provider API.
  Stream<String> translateStreamWithCache(
    String text,
    LangListEnum from,
    LangListEnum to, {
    String? contextText,
    bool isFullText = false,
  }) async* {
    if (this is WebViewTranslateProvider) {
      yield* translateStream(
        text,
        from,
        to,
        contextText: contextText,
        isFullText: isFullText,
      );
      return;
    }

    final extraParams = translationCacheExtraParams(
      service: service,
      isFullText: isFullText,
      contextText: contextText,
    );
    final cacheKey = TranslationCacheKey.build(
      text: text,
      from: from.code,
      to: to.code,
      service: service.name,
      extraParams: extraParams,
    );
    final cached = await TranslationCache.instance.get(cacheKey);
    if (cached != null) {
      yield cached;
      return;
    }

    String? lastResult;
    var failed = false;
    try {
      await for (final result in translateStream(
        text,
        from,
        to,
        contextText: contextText,
        isFullText: isFullText,
      )) {
        lastResult = result;
        yield result;
      }
    } catch (e) {
      failed = true;
      rethrow;
    }

    if (!failed && isSuccessfulTranslationResult(lastResult)) {
      await TranslationCache.instance.put(
        cacheKey: cacheKey,
        translatedText: lastResult!,
        sourceLang: from.code,
        targetLang: to.code,
        service: service.name,
        paramsFingerprint: translationCacheParamsFingerprint(extraParams),
      );
    }
  }

  /// Returns the current configuration.
  Map<String, dynamic> getConfig() => {};

  /// Saves the configuration.
  void saveConfig(Map<String, dynamic> config) {}

  /// Helper to convert a stream to a widget with copy button.
  Widget convertStreamToWidget(Stream<String> stream) {
    return StreamBuilder<String>(
      stream: stream,
      builder: (context, snapshot) {
        Widget content() {
          if (snapshot.connectionState == ConnectionState.waiting) {
            return const Text('...');
          } else if (snapshot.hasError) {
            return Text('Error: ${snapshot.error}');
          } else if (snapshot.hasData) {
            return Text(snapshot.data!);
          } else {
            return const Text('');
          }
        }

        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: [
            content(),
            Row(
              mainAxisAlignment: MainAxisAlignment.end,
              children: [
                TextButton(
                    onPressed: () =>
                        Clipboard.setData(ClipboardData(text: snapshot.data!)),
                    child: Text(L10n.of(context).commonCopy))
              ],
            )
          ],
        );
      },
    );
  }
}

// ============================================================================
// Helper functions (use service.provider instead of TranslateFactory)
// ============================================================================

Widget translateText(String text,
    {TranslateService? service, String? contextText}) {
  service ??= Prefs().translateService;
  final from = Prefs().translateFrom;
  final to = Prefs().translateTo;

  return service.provider.translate(
    text,
    from,
    to,
    contextText: contextText,
  );
}

List<ConfigItem> getTranslateServiceConfigItems(
    BuildContext context, TranslateService service) {
  return service.provider.getConfigItems(context);
}

Map<String, dynamic> getTranslateServiceConfig(TranslateService service) {
  return service.provider.getConfig();
}

void saveTranslateServiceConfig(
    TranslateService service, Map<String, dynamic> config) {
  return service.provider.saveConfig(config);
}

Future<String> translateTextOnly(String text,
    {TranslateService? service, String? contextText}) async {
  service ??= Prefs().translateService;
  final from = Prefs().translateFrom;
  final to = Prefs().translateTo;

  return await service.provider.translateTextOnly(
    text,
    from,
    to,
    contextText: contextText,
  );
}

/// Collects provider/model/prompt parameters that affect translation output.
/// Secrets such as API keys are never included.
Map<String, String> translationCacheExtraParams({
  required TranslateService service,
  required bool isFullText,
  String? contextText,
}) {
  final params = <String, String>{
    'isFullText': isFullText ? '1' : '0',
    'contextText': (contextText ?? '').trim(),
  };

  if (service == TranslateService.ai) {
    params['prompt'] = Prefs().getAiPrompt(
      isFullText ? AiPrompts.fullTextTranslate : AiPrompts.translate,
    );
    params['model'] = aiTranslationModelFingerprint();
  } else if (service == TranslateService.deepl) {
    final config = service.provider.getConfig();
    params['apiUrl'] = config['api_url']?.toString() ?? '';
  }

  return params;
}

String translationCacheKeyFor({
  required String text,
  required LangListEnum from,
  required LangListEnum to,
  required TranslateService service,
  required bool isFullText,
  String? contextText,
}) {
  return TranslationCacheKey.build(
    text: text,
    from: from.code,
    to: to.code,
    service: service.name,
    extraParams: translationCacheExtraParams(
      service: service,
      isFullText: isFullText,
      contextText: contextText,
    ),
  );
}

String aiTranslationModelFingerprint() {
  try {
    final rawProviders = Prefs().getAiProviders();
    if (rawProviders.isNotEmpty) {
      final selectedId = Prefs().selectedAiService;
      Map<String, dynamic>? selected;
      Map<String, dynamic>? firstEnabled;
      for (final item in rawProviders) {
        if (item is! Map) continue;
        final map = item.map((key, value) => MapEntry(key.toString(), value));
        if (map['id']?.toString() == selectedId) {
          selected = map;
          break;
        }
        if (firstEnabled == null && map['enabled'] != false) {
          firstEnabled = map;
        }
      }
      selected ??= firstEnabled;
      if (selected != null) {
        return [
          selected['id'] ?? '',
          selected['model'] ?? '',
          selected['protocol'] ?? '',
          selected['reasoningEffort'] ?? '',
          selected['url'] ?? '',
        ].join('|');
      }
    }
  } catch (_) {
    // Fall through to the legacy AI config fingerprint.
  }

  final identifier = Prefs().selectedAiService;
  final config = Prefs().getAiConfig(identifier);
  return [
    identifier,
    config['model'] ?? '',
    config['url'] ?? '',
  ].join('|');
}

String translationCacheParamsFingerprint(Map<String, String> extraParams) {
  return jsonEncode(
    Map<String, String>.fromEntries(
      extraParams.entries.toList()..sort((a, b) => a.key.compareTo(b.key)),
    ),
  );
}
