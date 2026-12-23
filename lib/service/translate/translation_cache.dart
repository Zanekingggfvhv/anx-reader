import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:anx_reader/utils/get_path/databases_path.dart';
import 'package:anx_reader/utils/log/common.dart';
import 'package:anx_reader/utils/platform_utils.dart';
import 'package:crypto/crypto.dart';
import 'package:path/path.dart' as p;
import 'package:sqflite/sqflite.dart' as sqflite;
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

/// Default lifetime of a cached translation.
const Duration defaultTranslationCacheTtl = Duration(days: 90);

/// Default maximum number of cached translation rows.
const int defaultTranslationCacheMaxEntries = 8000;

/// Default maximum on-disk payload size for cached translations.
const int defaultTranslationCacheMaxBytes = 32 * 1024 * 1024;

const String translationCacheDbFileName = 'translation_cache.db';
const String translationCacheTable = 'tb_translation_cache';

/// Builds a stable SHA-256 cache key from every parameter that can change
/// translation output. API keys and other secrets must never be included.
class TranslationCacheKey {
  static String build({
    required String text,
    required String from,
    required String to,
    required String service,
    Map<String, String> extraParams = const {},
  }) {
    final sortedParams = Map<String, String>.fromEntries(
      extraParams.entries.toList()..sort((a, b) => a.key.compareTo(b.key)),
    );
    final payload = jsonEncode({
      'v': 1,
      'text': text.trim(),
      'from': from,
      'to': to,
      'service': service,
      'params': sortedParams,
    });
    return sha256.convert(utf8.encode(payload)).toString();
  }
}

/// Returns true only for completed, usable translation text.
bool isSuccessfulTranslationResult(String? result) {
  if (result == null) return false;
  final value = result.trim();
  if (value.isEmpty || value == '...') return false;

  final lower = value.toLowerCase();
  const failurePrefixes = [
    'error:',
    'translation error:',
    'translation failed',
    'invalid deepl api key',
    'please set google api key',
    'please set microsoft api key',
    'ai service not configured',
    'please configure the ai service',
  ];
  for (final prefix in failurePrefixes) {
    if (lower.startsWith(prefix)) return false;
  }
  return true;
}

class TranslationCacheEntry {
  const TranslationCacheEntry({
    required this.cacheKey,
    required this.translatedText,
    required this.sourceLang,
    required this.targetLang,
    required this.service,
    required this.paramsFingerprint,
    required this.createdAt,
    required this.lastAccessedAt,
    required this.byteSize,
  });

  final String cacheKey;
  final String translatedText;
  final String sourceLang;
  final String targetLang;
  final String service;
  final String paramsFingerprint;
  final int createdAt;
  final int lastAccessedAt;
  final int byteSize;
}

/// Persistent local translation cache backed by a dedicated SQLite database.
///
/// The database lives next to the app library database but is a separate file,
/// so it survives process death / app restarts without being part of WebDAV
/// book/note sync.
class TranslationCache {
  TranslationCache({
    this.maxEntries = defaultTranslationCacheMaxEntries,
    this.maxBytes = defaultTranslationCacheMaxBytes,
    this.ttl = defaultTranslationCacheTtl,
    DatabaseFactory? databaseFactory,
    Future<String> Function()? pathResolver,
    DateTime Function()? clock,
  })  : _databaseFactory = databaseFactory,
        _pathResolver = pathResolver,
        _clock = clock ?? DateTime.now;

  static TranslationCache instance = TranslationCache();

  final int maxEntries;
  final int maxBytes;
  final Duration ttl;
  final DatabaseFactory? _databaseFactory;
  final Future<String> Function()? _pathResolver;
  final DateTime Function() _clock;

  Database? _db;
  Future<Database>? _opening;
  final Map<String, Future<String>> _inflight = {};

  static void resetInstanceForTest([TranslationCache? cache]) {
    instance = cache ?? TranslationCache();
  }

  Future<String> _resolvePath() async {
    if (_pathResolver != null) {
      return _pathResolver();
    }
    final databasesPath = await getAnxDataBasesPath();
    final dir = Directory(databasesPath);
    if (!await dir.exists()) {
      await dir.create(recursive: true);
    }
    return p.join(databasesPath, translationCacheDbFileName);
  }

  Future<Database> _openDatabase() async {
    if (_db != null && _db!.isOpen) return _db!;
    if (_opening != null) return _opening!;

    final opening = Completer<Database>();
    _opening = opening.future;
    try {
      final path = await _resolvePath();
      final factory = _databaseFactory ?? _defaultFactory();
      final db = await factory.openDatabase(
        path,
        options: OpenDatabaseOptions(
          version: 1,
          onCreate: (db, version) async {
            await db.execute('''
CREATE TABLE $translationCacheTable (
  cache_key TEXT PRIMARY KEY,
  translated_text TEXT NOT NULL,
  source_lang TEXT NOT NULL,
  target_lang TEXT NOT NULL,
  service TEXT NOT NULL,
  params_fingerprint TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_accessed_at INTEGER NOT NULL,
  byte_size INTEGER NOT NULL
)
''');
            await db.execute(
              'CREATE INDEX idx_translation_cache_lru ON $translationCacheTable(last_accessed_at)',
            );
            await db.execute(
              'CREATE INDEX idx_translation_cache_created ON $translationCacheTable(created_at)',
            );
          },
        ),
      );
      _db = db;
      opening.complete(db);
      return db;
    } catch (e, stack) {
      opening.completeError(e, stack);
      rethrow;
    } finally {
      _opening = null;
    }
  }

  DatabaseFactory _defaultFactory() {
    switch (AnxPlatform.type) {
      case AnxPlatformEnum.macos:
      case AnxPlatformEnum.android:
      case AnxPlatformEnum.ohos:
        return sqflite.databaseFactory;
      case AnxPlatformEnum.ios:
      case AnxPlatformEnum.windows:
      case AnxPlatformEnum.linux:
        sqfliteFfiInit();
        return databaseFactoryFfi;
    }
  }

  int _nowMs() => _clock().millisecondsSinceEpoch;

  bool _isExpired(int createdAt) {
    if (ttl <= Duration.zero) return false;
    return _nowMs() - createdAt > ttl.inMilliseconds;
  }

  Future<String?> get(String cacheKey) async {
    try {
      final db = await _openDatabase();
      final rows = await db.query(
        translationCacheTable,
        where: 'cache_key = ?',
        whereArgs: [cacheKey],
        limit: 1,
      );
      if (rows.isEmpty) return null;

      final createdAt = rows.first['created_at'] as int? ?? 0;
      if (_isExpired(createdAt)) {
        await db.delete(
          translationCacheTable,
          where: 'cache_key = ?',
          whereArgs: [cacheKey],
        );
        return null;
      }

      final translated = rows.first['translated_text'] as String? ?? '';
      if (!isSuccessfulTranslationResult(translated)) {
        await db.delete(
          translationCacheTable,
          where: 'cache_key = ?',
          whereArgs: [cacheKey],
        );
        return null;
      }

      await db.update(
        translationCacheTable,
        {'last_accessed_at': _nowMs()},
        where: 'cache_key = ?',
        whereArgs: [cacheKey],
      );
      return translated;
    } catch (e) {
      AnxLog.warning('Translation cache read failed: $e');
      return null;
    }
  }

  Future<void> put({
    required String cacheKey,
    required String translatedText,
    required String sourceLang,
    required String targetLang,
    required String service,
    required String paramsFingerprint,
  }) async {
    if (!isSuccessfulTranslationResult(translatedText)) return;

    try {
      final db = await _openDatabase();
      final now = _nowMs();
      final bytes = utf8.encode(translatedText).length;
      await db.insert(
        translationCacheTable,
        {
          'cache_key': cacheKey,
          'translated_text': translatedText,
          'source_lang': sourceLang,
          'target_lang': targetLang,
          'service': service,
          'params_fingerprint': paramsFingerprint,
          'created_at': now,
          'last_accessed_at': now,
          'byte_size': bytes,
        },
        conflictAlgorithm: ConflictAlgorithm.replace,
      );
      await _evictIfNeeded(db);
    } catch (e) {
      AnxLog.warning('Translation cache write failed: $e');
    }
  }

  Future<void> _evictIfNeeded(Database db) async {
    if (ttl > Duration.zero) {
      await db.delete(
        translationCacheTable,
        where: 'created_at < ?',
        whereArgs: [_nowMs() - ttl.inMilliseconds],
      );
    }

    Future<int> entryCount() async {
      final rows = await db.rawQuery(
        'SELECT COUNT(*) AS count FROM $translationCacheTable',
      );
      return (rows.first['count'] as int?) ?? 0;
    }

    Future<int> totalBytes() async {
      final rows = await db.rawQuery(
        'SELECT COALESCE(SUM(byte_size), 0) AS total FROM $translationCacheTable',
      );
      return (rows.first['total'] as int?) ?? 0;
    }

    var count = await entryCount();
    var bytes = await totalBytes();
    while ((maxEntries > 0 && count > maxEntries) ||
        (maxBytes > 0 && bytes > maxBytes)) {
      final oldest = await db.query(
        translationCacheTable,
        columns: ['cache_key', 'byte_size'],
        orderBy: 'last_accessed_at ASC, created_at ASC',
        limit: 1,
      );
      if (oldest.isEmpty) break;
      final key = oldest.first['cache_key'] as String;
      final size = oldest.first['byte_size'] as int? ?? 0;
      await db.delete(
        translationCacheTable,
        where: 'cache_key = ?',
        whereArgs: [key],
      );
      count -= 1;
      bytes -= size;
    }
  }

  Future<int> get entryCount async {
    try {
      final db = await _openDatabase();
      await _evictIfNeeded(db);
      final rows = await db.rawQuery(
        'SELECT COUNT(*) AS count FROM $translationCacheTable',
      );
      return (rows.first['count'] as int?) ?? 0;
    } catch (e) {
      AnxLog.warning('Translation cache count failed: $e');
      return 0;
    }
  }

  Future<void> clear() async {
    try {
      final db = await _openDatabase();
      await db.delete(translationCacheTable);
    } catch (e) {
      AnxLog.warning('Translation cache clear failed: $e');
    }
  }

  /// Deduplicate concurrent identical translation requests.
  Future<String> coalesce(String cacheKey, Future<String> Function() fetch) {
    final existing = _inflight[cacheKey];
    if (existing != null) return existing;
    final future = fetch();
    _inflight[cacheKey] = future;
    return future.whenComplete(() {
      _inflight.remove(cacheKey);
    });
  }

  Future<void> close() async {
    final db = _db;
    _db = null;
    _opening = null;
    _inflight.clear();
    if (db != null && db.isOpen) {
      await db.close();
    }
  }
}

/// Shared hit/miss helper used by providers and tests.
Future<String> translateWithCache({
  required String cacheKey,
  required String sourceLang,
  required String targetLang,
  required String service,
  required String paramsFingerprint,
  required Future<String> Function() fetch,
  TranslationCache? cache,
}) async {
  final store = cache ?? TranslationCache.instance;
  final cached = await store.get(cacheKey);
  if (cached != null) {
    return cached;
  }

  return store.coalesce(cacheKey, () async {
    final raced = await store.get(cacheKey);
    if (raced != null) return raced;

    final result = await fetch();
    if (isSuccessfulTranslationResult(result)) {
      await store.put(
        cacheKey: cacheKey,
        translatedText: result,
        sourceLang: sourceLang,
        targetLang: targetLang,
        service: service,
        paramsFingerprint: paramsFingerprint,
      );
    }
    return result;
  });
}
