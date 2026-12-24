import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:anx_reader/utils/get_path/databases_path.dart';
import 'package:anx_reader/utils/log/common.dart';
import 'package:anx_reader/utils/platform_utils.dart';
import 'package:crypto/crypto.dart';
import 'package:path/path.dart';
import 'package:sqflite/sqflite.dart' as sqflite;
import 'package:sqflite_common_ffi/sqflite_ffi.dart';

/// Local persistent cache for translation results.
///
/// Stored in [dbFileName] next to the app database directory, never inside
/// the synced `app_database.db`. All public operations fail open: errors are
/// logged and treated as a cache miss / no-op so translation never breaks.
class TranslationCache {
  TranslationCache({
    Future<String> Function()? resolveDbPath,
    DatabaseFactory? databaseFactory,
    this.maxEntries = defaultMaxEntries,
  })  : _resolveDbPath = resolveDbPath,
        _databaseFactory = databaseFactory;

  static const String dbFileName = 'translation_cache.db';
  static const int dbVersion = 1;
  static const int defaultMaxEntries = 10000;
  static const String tableName = 'translation_cache';

  static TranslationCache instance = TranslationCache();

  final Future<String> Function()? _resolveDbPath;
  final DatabaseFactory? _databaseFactory;
  final int maxEntries;

  Database? _db;
  Future<Database?>? _initFuture;
  Future<void> _writeChain = Future<void>.value();
  int _storeCount = 0;

  /// SHA-256 of provider, source language, target language, and trimmed text.
  static String buildCacheKey({
    required String provider,
    required String sourceLang,
    required String targetLang,
    required String text,
  }) {
    final normalized = [
      provider.trim(),
      sourceLang.trim(),
      targetLang.trim(),
      text.trim(),
    ].join('\u0000');
    return sha256.convert(utf8.encode(normalized)).toString();
  }

  /// Only persist successful, non-placeholder translation text.
  static bool isCacheableResult(String? value) {
    if (value == null) return false;
    final text = value.trim();
    if (text.isEmpty || text == '...') return false;

    final lower = text.toLowerCase();
    const prefixes = <String>[
      'error:',
      'translation error:',
      'translation failed',
      'translate error',
      '翻译错误',
      '翻譯錯誤',
      '翻譯有誤',
    ];
    for (final prefix in prefixes) {
      if (lower.startsWith(prefix)) return false;
    }

    if (lower.contains('please set') && lower.contains('api')) return false;
    if (lower.contains('invalid') && lower.contains('api key')) return false;
    if (lower.contains('api key') &&
        (lower.contains('missing') || lower.contains('not set'))) {
      return false;
    }
    return true;
  }

  Future<String?> lookup({
    required String provider,
    required String sourceLang,
    required String targetLang,
    required String text,
  }) async {
    try {
      final db = await _ensureDb();
      if (db == null) return null;

      final cacheKey = buildCacheKey(
        provider: provider,
        sourceLang: sourceLang,
        targetLang: targetLang,
        text: text,
      );
      final rows = await db.query(
        tableName,
        columns: ['translated_text'],
        where: 'cache_key = ?',
        whereArgs: [cacheKey],
        limit: 1,
      );
      if (rows.isEmpty) return null;

      final translated = rows.first['translated_text'] as String?;
      if (!isCacheableResult(translated)) return null;

      unawaited(_touch(cacheKey));
      return translated;
    } catch (e, stackTrace) {
      _warn('Translation cache lookup failed', e, stackTrace);
      return null;
    }
  }

  Future<void> store({
    required String provider,
    required String sourceLang,
    required String targetLang,
    required String text,
    required String translatedText,
  }) async {
    if (!isCacheableResult(translatedText)) return;

    try {
      await _enqueueWrite(() async {
        final db = await _ensureDb();
        if (db == null) return;

        final now = DateTime.now().millisecondsSinceEpoch;
        final cacheKey = buildCacheKey(
          provider: provider,
          sourceLang: sourceLang,
          targetLang: targetLang,
          text: text,
        );
        await db.insert(
          tableName,
          {
            'cache_key': cacheKey,
            'provider': provider.trim(),
            'source_lang': sourceLang.trim(),
            'target_lang': targetLang.trim(),
            'source_text': text.trim(),
            'translated_text': translatedText,
            'created_at': now,
            'last_accessed_at': now,
          },
          conflictAlgorithm: ConflictAlgorithm.replace,
        );

        _storeCount++;
        if (_storeCount % 32 == 0) {
          unawaited(_cleanupIfNeeded());
        }
      });
    } catch (e, stackTrace) {
      _warn('Translation cache store failed', e, stackTrace);
    }
  }

  Future<void> close() async {
    try {
      await _writeChain;
      final db = _db;
      _db = null;
      _initFuture = null;
      if (db != null && db.isOpen) {
        await db.close();
      }
    } catch (e, stackTrace) {
      _warn('Translation cache close failed', e, stackTrace);
    }
  }

  /// Test helper: replace the process-wide instance.
  static void resetInstanceForTest([TranslationCache? cache]) {
    instance = cache ?? TranslationCache();
  }

  Future<Database?> _ensureDb() {
    final existing = _db;
    if (existing != null && existing.isOpen) {
      return Future<Database?>.value(existing);
    }
    return _initFuture ??= _openDb();
  }

  Future<Database?> _openDb() async {
    try {
      final path = await _resolvePath();
      final parent = Directory(dirname(path));
      if (!await parent.exists()) {
        await parent.create(recursive: true);
      }

      final factory = _databaseFactory ?? _defaultFactory();
      final db = await factory.openDatabase(
        path,
        options: OpenDatabaseOptions(
          version: dbVersion,
          onCreate: (db, version) async {
            await db.execute('''
CREATE TABLE $tableName (
  cache_key TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  source_lang TEXT NOT NULL,
  target_lang TEXT NOT NULL,
  source_text TEXT NOT NULL,
  translated_text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_accessed_at INTEGER NOT NULL
)
''');
            await db.execute(
              'CREATE INDEX idx_translation_cache_last_accessed '
              'ON $tableName(last_accessed_at)',
            );
          },
        ),
      );
      _db = db;
      return db;
    } catch (e, stackTrace) {
      _initFuture = null;
      _warn('Translation cache initialization failed', e, stackTrace);
      return null;
    }
  }

  Future<String> _resolvePath() async {
    if (_resolveDbPath != null) {
      return _resolveDbPath();
    }
    final dir = await getAnxDataBasesPath();
    return join(dir, dbFileName);
  }

  DatabaseFactory _defaultFactory() {
    try {
      switch (AnxPlatform.type) {
        case AnxPlatformEnum.android:
        case AnxPlatformEnum.ohos:
        case AnxPlatformEnum.macos:
          return sqflite.databaseFactory;
        case AnxPlatformEnum.ios:
        case AnxPlatformEnum.windows:
          sqfliteFfiInit();
          return databaseFactoryFfi;
      }
    } catch (_) {
      // Unit tests and unsupported hosts use FFI with an injected path.
      sqfliteFfiInit();
      return databaseFactoryFfi;
    }
  }

  Future<void> _touch(String cacheKey) async {
    try {
      await _enqueueWrite(() async {
        final db = _db;
        if (db == null || !db.isOpen) return;
        await db.update(
          tableName,
          {'last_accessed_at': DateTime.now().millisecondsSinceEpoch},
          where: 'cache_key = ?',
          whereArgs: [cacheKey],
        );
      });
    } catch (e, stackTrace) {
      _warn('Translation cache last_accessed_at update failed', e, stackTrace);
    }
  }

  Future<void> _cleanupIfNeeded() async {
    try {
      await _enqueueWrite(() async {
        final db = _db;
        if (db == null || !db.isOpen) return;
        final count = sqflite.Sqflite.firstIntValue(
              await db.rawQuery('SELECT COUNT(*) FROM $tableName'),
            ) ??
            0;
        if (count <= maxEntries) return;
        final overflow = count - maxEntries;
        await db.rawDelete(
          '''
DELETE FROM $tableName WHERE cache_key IN (
  SELECT cache_key FROM $tableName
  ORDER BY last_accessed_at ASC
  LIMIT ?
)
''',
          [overflow],
        );
      });
    } catch (e, stackTrace) {
      _warn('Translation cache cleanup failed', e, stackTrace);
    }
  }

  Future<T> _enqueueWrite<T>(Future<T> Function() action) {
    final completer = Completer<T>();
    _writeChain = _writeChain.catchError((_) {}).then((_) async {
      try {
        completer.complete(await action());
      } catch (e, stackTrace) {
        completer.completeError(e, stackTrace);
      }
    });
    return completer.future;
  }

  void _warn(String message, Object error, StackTrace stackTrace) {
    try {
      AnxLog.warning('$message: $error', error, stackTrace);
    } catch (_) {
      // Logging must never break translation.
    }
  }
}
