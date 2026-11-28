# Metis development preview

This branch starts at Zotero 10.0.2, commit `d9e553b60cf0a06aac3029e7117c5666b6cc1e6a`. The original desktop client remains at the repository root. Its Git tree pins the translators, reader, editor, styles and locales. The upstream test corpus includes `test/tests/data/book_and_child_note.ris`, `journalArticle.js`, `apa.csl`, annotated PDF samples and RTF scan documents. The Metis service lives in this directory.

## Run the single-library service

Use Node 22 or later and a dedicated database. The database account needs permission to create tables in that database. Startup applies versioned migrations.

```sh
cd metis
npm install
export DATABASE_URL='mysql://metis:password@127.0.0.1:3306/metis'
export METIS_LIBRARY_ID="$(node -p 'crypto.randomUUID()')"
export METIS_TOKEN="$(node -p 'crypto.randomBytes(32).toString("hex")')"
npm start
```

Keep the library ID and token for subsequent launches. PostgreSQL accepts a connection URL beginning with `postgresql://`. The service listens on loopback port 8091 by default. The token grants read and write access to the configured library.

## Import a library

Make a consistent profile backup with Zotero closed. Assign the source profile a UUID and reuse it across imports, including after moving the backup to another machine. List source libraries using `SELECT libraryID, type FROM libraries` on the copy.

```sh
python3 importers/zotero.py /path/to/copy/zotero.sqlite \
  --origin "$SOURCE_PROFILE_UUID" --library 1 --destination "$METIS_LIBRARY_ID" --dry-run
```

Remove `--dry-run` to submit records. The importer prints skipped item keys and reasons. It currently imports common bibliographic record types, preserving original field values, creator roles/order and scoped Zotero keys. Notes and attachment rows appear in the skip report. Unmodified retries reuse the same item and request IDs. A changed source record that collides with an existing record produces a conflict for review.

## HTTP contract

Prefix all routes with `/v1/libraries/{METIS_LIBRARY_ID}`. Send a bearer token. JSON requests use `Content-Type: application/json`.

| Method and path | Request and response |
| --- | --- |
| PUT /items/{uuid} | Send an Idempotency-Key UUID, baseRevision and data with CSL type and title. Use revision zero to create. Returns id, revision and change cursor. Conflicts return HTTP 409. |
| GET /items/{uuid} | Returns id, revision and complete item data. |
| GET /changes?after=0 | Returns up to 100 change receipts in cursor order. Use the last cursor for the next page and GET the current item for its contents. |
| POST /citations/export | Send version 1, style, styleVersion, locale, localeVersion and clusters. Each cluster has an occurrence id and ordered references to item IDs. Returns a portable ASCII marker with bibliographic snapshots. |
| POST /citations/decode | Send a marker. Returns its validated manifest without fetching source items. |

## Run tests

`npm test` exercises the codec and starts real HTTP servers against the configured test database. Use a dedicated disposable database. CI runs the same contract on MySQL 8.4 and PostgreSQL 17. The standalone codec suite runs with `node --test citations/manifest.test.mjs` and requires no service. The codec is an early exchange format. Word and Google Docs round trips require separate host verification.
