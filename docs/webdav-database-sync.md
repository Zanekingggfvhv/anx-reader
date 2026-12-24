# WebDAV database sync decision flow

This note describes how Anx Reader publishes `anx/databaseN.db` and how Issue #225 overwrite protection is preserved when a server does not return a strong ETag.

## Revision tokens

1. Read remote props with `PROPFIND` (`getetag`, `getlastmodified`, `getcontentlength`).
2. A **strong revision** is an RFC 7232 strong ETag: a quoted tag such as `"abc"`. Weak tags (`W/"abc"`), empty tags, and missing `getetag` are not strong revisions.
3. If the strong ETag is missing, the client hashes the remote database bytes with SHA-256 and treats that digest as a weak revision.

## Planning

1. Compare local DB mtime (including WAL) with remote `Last-Modified`.
2. If the timestamps differ by less than 5 seconds **and** the weak-revision hash still matches the last successful sync hash, skip database transfer.
3. If direction is bidirectional and either the remote timestamp or the weak-revision hash changed since the last successful sync, ask the user to upload or download.
4. Never upload an empty local library over a remote database.

## Upload / replace

1. Stage the local snapshot in a private collection. Do not `PUT` or `DELETE` the live database path.
2. Verify destination `MOVE` conditions and locking on disposable probe files.
3. Lock the parent collection, then re-read the live database:
   - Strong ETag path: ETag, size, and mtime must still match the planned remote file.
   - Weak revision path: size, mtime, ETag (if any), **and** SHA-256 must still match the hash captured at the start of the upload.
4. If the remote copy changed, abort and keep the remote database. Retry after a fresh sync; do not overwrite.
5. Publish with a lock-token `MOVE`. Confirm the published size.

## Missing strong ETag

Older clients aborted with `WebDAV did not provide a strong database revision`. The current client:

- continues with the content-hash fallback;
- still refuses to replace a remote database whose bytes changed after planning or while the lock was held;
- records the remote hash after a successful sync so a later weak-revision sync can detect divergence even if `Last-Modified` is stale.

If the remote hash cannot be read, sync stops and keeps the remote database.
