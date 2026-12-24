import 'dart:io';

import 'package:anx_reader/config/shared_preference_provider.dart';
import 'package:anx_reader/service/sync/webdav_client.dart';
import 'package:dio/dio.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  const path = 'anx/database7.db';
  const live = '/dav/$path';
  const parent = '/dav/anx';
  const sentinel = '$parent/keep.txt';
  const previous = [1, 2, 3];
  const next = [4, 5, 6, 7];
  late WebdavClient client;
  late File snapshot;
  late Map<String, List<int>> files;
  late Set<String> dirs;
  late List<String> requests;
  late String failure;

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    await Prefs().initPrefs();
    files = {
      live: previous,
      sentinel: [99],
    };
    dirs = {parent};
    requests = [];
    failure = '';
    final dir = await Directory.systemTemp.createTemp('anx-snapshot-');
    addTearDown(() => dir.delete(recursive: true));
    snapshot = await File('${dir.path}/test.db').writeAsBytes(next);
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));
    final base = 'http://127.0.0.1:${server.port}/dav';
    client = WebdavClient(url: '$base/', username: '', password: '');
    server.listen((request) async {
      final key = request.uri.path.replaceFirst(RegExp(r'/+$'), '');
      final response = request.response;
      requests.add('${request.method} $key');
      final body = await request.fold<List<int>>(
        [],
        (bytes, chunk) => bytes..addAll(chunk),
      );
      switch (request.method) {
        case 'OPTIONS':
          response.statusCode = 200;
        case 'PUT':
          files[key] = body;
          response.statusCode = 201;
        case 'GET':
          final bytes = files[key];
          response.statusCode = bytes == null ? 404 : 200;
          if (bytes != null) response.add(bytes);
        case 'PROPFIND':
          if (failure == 'forbidden' ||
              (!files.containsKey(key) && !dirs.contains(key))) {
            response.statusCode = failure == 'forbidden' ? 403 : 404;
            break;
          }
          response.statusCode = 207;
          response.headers.contentType = ContentType('application', 'xml');
          response.write(
            '<D:multistatus xmlns:D="DAV:">'
            '<D:response><D:href>$key${dirs.contains(key) ? '/' : ''}'
            '</D:href><D:propstat><D:prop>'
            '<D:resourcetype>${dirs.contains(key) ? '<D:collection/>' : ''}</D:resourcetype>'
            '<D:getcontentlength>${files[key]?.length ?? 0}</D:getcontentlength>'
            '<D:getlastmodified>Sat, 12 Dec 2026 01:00:00 GMT</D:getlastmodified>'
            '<D:getetag>"v1"</D:getetag>'
            '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>'
            '</D:multistatus>',
          );
        case 'MKCOL':
          response.statusCode = dirs.add(key) ? 201 : 405;
        case 'DELETE':
          files.remove(key);
          dirs.remove(key);
          response.statusCode = 204;
        default:
          response.statusCode = 405;
      }
      await response.close();
    });
  });

  tearDown(() {
    expect(files[sentinel], [99]);
  });

  test('replaces an existing database with DELETE then PUT', () async {
    await client.uploadFile(snapshot.path, path);
    expect(files[live], next);
    expect(files[sentinel], [99]);
    expect(requests, contains('DELETE $live'));
    expect(requests, contains('PUT $live'));
    expect(
      requests.where((item) => item.contains('database-upload-')),
      isEmpty,
    );
    expect(requests.where((item) => item.startsWith('MOVE')), isEmpty);
    expect(requests.where((item) => item.startsWith('LOCK')), isEmpty);
    expect(requests.where((item) => item.startsWith('UNLOCK')), isEmpty);
  });

  test('uploads the first database snapshot with PUT', () async {
    files.remove(live);
    await client.uploadFile(snapshot.path, path);
    expect(files[live], next);
    expect(requests, contains('PUT $live'));
    expect(files[sentinel], [99]);
  });

  test('only 404 is interpreted as missing', () async {
    files.remove(live);
    expect(await client.readProps(path), isNull);
    failure = 'forbidden';
    await expectLater(
      client.readProps(path),
      throwsA(
        isA<DioException>().having(
          (e) => e.response?.statusCode,
          'status',
          403,
        ),
      ),
    );
  });
}
