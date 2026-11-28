# Metis development preview

This branch starts at Zotero 10.0.2, commit `d9e553b60cf0a06aac3029e7117c5666b6cc1e6a`. The original desktop client remains at the repository root. Its Git tree pins the translators, reader, editor, styles and locales. The upstream test corpus includes `test/tests/data/book_and_child_note.ris`, `journalArticle.js`, `apa.csl`, annotated PDF samples and RTF scan documents. The Metis service lives in this directory.

## Run the single-library service

Use Node 22 or later and a dedicated database. The database account needs permission to create tables in that database. Startup applies versioned migrations.

```sh
cd metis
git submodule update --init ../styles ../chrome/content/zotero/locale/csl
npm install
export DATABASE_URL='mysql://metis:password@127.0.0.1:3306/metis'
export METIS_LIBRARY_ID="$(node -p 'crypto.randomUUID()')"
export METIS_TOKEN="$(node -p 'crypto.randomBytes(32).toString("hex")')"
npm start
```

Open http://127.0.0.1:8091 in a browser and enter the library ID and token. Use the library to search titles, edit references, download managed files and generate an APA citation.

Keep the library ID and token for subsequent launches. PostgreSQL accepts a connection URL beginning with `postgresql://`. The service listens on loopback port 8091 by default. The token grants read and write access to the configured library.

## Import a library

Make a consistent profile backup with Zotero closed. Assign the source profile a UUID and reuse it across imports, including after moving the backup to another machine. List source libraries using `SELECT libraryID, type FROM libraries` on the copy.

```sh
python3 importers/zotero.py /path/to/copy/zotero.sqlite \
  --origin "$SOURCE_PROFILE_UUID" --library 1 --destination "$METIS_LIBRARY_ID" --dry-run
```

Remove `--dry-run` to submit records. The importer prints skipped item keys and reasons. It currently imports common bibliographic record types, preserving original field values, creator roles/order and scoped Zotero keys. Managed child attachments are streamed into the library blob store and verified by SHA-256. Put the copied storage directory beside zotero.sqlite. Missing files, linked files that need relinking, and unsupported item types appear in the report. METIS_BLOB_ROOT configures the managed storage directory. Unmodified retries reuse the same item and request IDs. A changed source record that collides with an existing record produces a conflict for review.

## HTTP contract

Prefix all routes with `/v1/libraries/{METIS_LIBRARY_ID}`. Send a bearer token. JSON requests use `Content-Type: application/json`.

| Method and path | Request and response |
| --- | --- |
| GET /items | Page through titles with q and an optional after cursor. Returns items and next. |
| PUT /items/{uuid} | Send an Idempotency-Key UUID, baseRevision and data with CSL type and title. Use revision zero to create. Returns id, revision and change cursor. Conflicts return HTTP 409. |
| GET /items/{uuid} | Returns id, revision and complete item data. |
| GET /changes?after=0 | Returns up to 100 change receipts in cursor order. Use the last cursor for the next page and GET the current item for its contents. |
| POST /citations/export | Send version 1, style, styleVersion, locale, localeVersion and clusters. Each cluster has an occurrence id and ordered references to item IDs. Returns a portable ASCII marker with bibliographic snapshots. |
| GET /citations/styles | Discover the installed CSL styles, locales and bundle revisions. |
| POST /citations/render | Send a transfer marker with installed bundle revisions and receive ordered citation strings and bibliography entries. |
| PUT or GET /blobs/{sha256} | Upload or download immutable attachment bytes in this library. |
| POST /citations/decode | Send a marker. Returns its validated manifest without fetching source items. |

## Live notes

Connect to `/v1/libraries/{library}/notes/{noteUUID}` over WebSocket. Send a JSON frame with type `auth` and the bearer credential in `token`. Apply received `snapshot` frames using Y.applyUpdate on their base64-decoded snapshot field. Send base64 Yjs updates in frames with type `update` and an `update` field. Keep unacknowledged updates locally and send one at a time. After reconnect, combine the authoritative snapshot with local edits. The server acknowledges after durable storage and distributes changes to connected clients across service instances.

## Run tests

`npm test` exercises the codec and starts real HTTP servers against the configured test database. Use a dedicated disposable database. CI runs the same contract on MySQL 8.4 and PostgreSQL 17. The standalone codec suite runs with `node --test citations/manifest.test.mjs` and requires no service. Use npm run test:browser with Chromium installed via Playwright to exercise the UI. The codec is an early exchange format. Word and Google Docs round trips require separate host verification.
