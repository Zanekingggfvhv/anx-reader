import 'package:anx_reader/enums/lang_list.dart';
import 'package:anx_reader/l10n/generated/L10n.dart';
import 'package:anx_reader/service/ai/prompt_generate.dart';
import 'package:anx_reader/service/translate/index.dart';
import 'package:anx_reader/service/translate/translation_cache.dart';
import 'package:anx_reader/widgets/ai/ai_stream.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

/// Shows a cached AI translation when available, otherwise streams a new one
/// and persists the successful result.
class CachedAiTranslation extends StatefulWidget {
  const CachedAiTranslation({
    super.key,
    required this.text,
    required this.from,
    required this.to,
    required this.prompt,
    required this.isFullText,
    this.contextText,
  });

  final String text;
  final LangListEnum from;
  final LangListEnum to;
  final PromptTemplatePayload prompt;
  final bool isFullText;
  final String? contextText;

  @override
  State<CachedAiTranslation> createState() => _CachedAiTranslationState();
}

class _CachedAiTranslationState extends State<CachedAiTranslation> {
  late final String _cacheKey;
  late final String _paramsFingerprint;
  String? _cached;
  bool _lookupDone = false;

  @override
  void initState() {
    super.initState();
    final extraParams = translationCacheExtraParams(
      service: TranslateService.ai,
      isFullText: widget.isFullText,
      contextText: widget.contextText,
    );
    _cacheKey = TranslationCacheKey.build(
      text: widget.text,
      from: widget.from.code,
      to: widget.to.code,
      service: TranslateService.ai.name,
      extraParams: extraParams,
    );
    _paramsFingerprint = translationCacheParamsFingerprint(extraParams);
    _loadCache();
  }

  Future<void> _loadCache() async {
    final cached = await TranslationCache.instance.get(_cacheKey);
    if (!mounted) return;
    setState(() {
      _cached = cached;
      _lookupDone = true;
    });
  }

  Future<void> _storeResult(String result) async {
    if (!isSuccessfulTranslationResult(result)) return;
    await TranslationCache.instance.put(
      cacheKey: _cacheKey,
      translatedText: result,
      sourceLang: widget.from.code,
      targetLang: widget.to.code,
      service: TranslateService.ai.name,
      paramsFingerprint: _paramsFingerprint,
    );
  }

  @override
  Widget build(BuildContext context) {
    if (!_lookupDone) {
      return const Text('...');
    }

    final cached = _cached;
    if (cached != null) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(cached),
          Row(
            mainAxisAlignment: MainAxisAlignment.end,
            children: [
              TextButton(
                onPressed: () => Clipboard.setData(ClipboardData(text: cached)),
                child: Text(L10n.of(context).commonCopy),
              ),
            ],
          ),
        ],
      );
    }

    return AiStream(
      prompt: widget.prompt,
      regenerate: true,
      onCompleted: _storeResult,
    );
  }
}
