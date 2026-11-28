"""Import bibliographic records from a consistent Zotero SQLite profile copy."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys
import uuid
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen, HTTPRedirectHandler, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


TYPES = {"book": "book", "bookSection": "chapter", "journalArticle": "article-journal",
         "conferencePaper": "paper-conference", "thesis": "thesis", "report": "report",
         "webpage": "webpage", "preprint": "article", "magazineArticle": "article-magazine",
         "newspaperArticle": "article-newspaper", "dataset": "dataset"}
FIELDS = {"title": "title", "publicationTitle": "container-title", "bookTitle": "container-title",
          "publisher": "publisher", "DOI": "DOI", "ISBN": "ISBN", "ISSN": "ISSN",
          "volume": "volume", "issue": "issue", "pages": "page", "url": "URL",
          "language": "language", "edition": "edition", "place": "publisher-place"}


def records(db, library_id, origin):
    items = db.execute("""
        SELECT i.itemID, i.key, t.typeName FROM items i JOIN itemTypesCombined t USING (itemTypeID)
        WHERE i.libraryID = ? AND NOT EXISTS (SELECT 1 FROM deletedItems d WHERE d.itemID = i.itemID)
        ORDER BY i.itemID
    """, (library_id,))
    for item_id, key, kind in items:
        if kind not in TYPES:
            yield key, None, "unsupported item type " + kind
            continue
        fields = dict(db.execute("""
            SELECT f.fieldName, v.value FROM itemData d JOIN fieldsCombined f USING (fieldID)
            JOIN itemDataValues v USING (valueID) WHERE d.itemID = ? ORDER BY f.fieldName
        """, (item_id,)))
        if not fields.get("title"):
            yield key, None, "missing title"
            continue
        creators = list(db.execute("""
            SELECT t.creatorType, c.firstName, c.lastName, c.fieldMode
            FROM itemCreators x JOIN creators c USING (creatorID) JOIN creatorTypes t USING (creatorTypeID)
            WHERE x.itemID = ? ORDER BY x.orderIndex
        """, (item_id,)))
        stable_id = str(uuid.uuid5(origin, f"{library_id}/{key}"))
        data = {"id": stable_id, "type": TYPES[kind], "zotero": {
            "origin": str(origin), "library": library_id, "key": key, "type": kind,
            "fields": fields, "creators": creators}}
        for field, target in FIELDS.items():
            if fields.get(field):
                data[target] = str(fields[field])
        if fields.get("date"):
            data["issued"] = {"literal": str(fields["date"])}
        for role, first, last, single in creators:
            if role in ("author", "editor", "translator"):
                name = {"literal": last} if single else {"family": last, "given": first}
                name = {k: v for k, v in name.items() if v}
                if name:
                    data.setdefault(role, []).append(name)
        yield key, data, None


def run(args):
    parsed = urlsplit(args.api)
    if parsed.scheme != "https" and not (parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1", "::1"}):
        raise ValueError("Use HTTPS or a loopback API URL")
    token = os.environ.get("METIS_TOKEN")
    if not args.dry_run and not token:
        raise ValueError("Set METIS_TOKEN to the destination library credential")
    opener = build_opener(NoRedirect)
    db = sqlite3.connect(args.profile.resolve().as_uri() + "?mode=ro", uri=True)
    counts = {"accepted": 0, "ready": 0, "skipped": 0, "failed": 0}
    try:
        db.execute("BEGIN")
        if not db.execute("SELECT 1 FROM libraries WHERE libraryID = ?", (args.library,)).fetchone():
            raise ValueError("Source library does not exist")
        for key, data, reason in records(db, args.library, args.origin):
            if reason:
                print(json.dumps({"key": key, "skipped": reason}))
                counts["skipped"] += 1
                continue
            if args.dry_run:
                counts["ready"] += 1
                continue
            payload = json.dumps({"baseRevision": 0, "data": data}, separators=(",", ":")).encode()
            request_id = str(uuid.uuid5(uuid.UUID(data["id"]), hashlib.sha256(payload).hexdigest()))
            url = f"{args.api.rstrip('/')}/v1/libraries/{args.destination}/items/{data['id']}"
            req = Request(url, data=payload, method="PUT", headers={
                "Content-Type": "application/json", "Authorization": "Bearer " + token,
                "Idempotency-Key": request_id})
            try:
                with opener.open(req, timeout=30) as response:
                    if json.load(response)["id"] != data["id"]:
                        raise ValueError("Unexpected destination item ID")
                counts["accepted"] += 1
            except HTTPError as error:
                print(json.dumps({"key": key, "failed": error.code}))
                counts["failed"] += 1
                if error.code in (401, 403):
                    break
    finally:
        db.close()
    print(json.dumps(counts))
    return int(bool(counts["failed"]))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("profile", type=Path, help="Path to the copied zotero.sqlite database")
    parser.add_argument("--origin", required=True, type=uuid.UUID, help="Persistent UUID assigned to this source profile")
    parser.add_argument("--library", required=True, type=int, help="Numeric source library ID")
    parser.add_argument("--destination", required=True, type=uuid.UUID, help="Destination Metis library UUID")
    parser.add_argument("--api", default="http://127.0.0.1:8091")
    parser.add_argument("--dry-run", action="store_true")
    sys.exit(run(parser.parse_args()))
