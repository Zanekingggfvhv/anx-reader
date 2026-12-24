# WebDAV database sync

This note describes how Anx Reader publishes `anx/databaseN.db`.

Database upload uses the original replace path from before 19 December 2026: create a local snapshot, then upload it with `uploadFile`. There is no staging collection, `MOVE Overwrite: F` probe, `LOCK`/`UNLOCK` ceremony, or strong-ETag / content-hash gate.

## Planning

1. Compare local DB mtime (including WAL) with remote `Last-Modified`.
2. If the timestamps differ by less than 5 seconds, skip database transfer.
3. If direction is bidirectional and the remote timestamp changed since the last successful sync, ask the user to upload or download.
4. Never upload an empty local library over a remote database.

## Upload / replace

1. Create a local snapshot with `VACUUM INTO`.
2. Upload the snapshot with `uploadFile(..., replace: true)`.
3. `uploadFile` deletes the existing remote database if it is present, then `PUT`s the snapshot to `anx/databaseN.db`.
4. After a successful upload, record the remote `Last-Modified` as the last sync time.

Ordinary book and cover files continue to use the same `uploadFile` path.
