"""Import bibliographic records from a consistent Zotero SQLite profile copy."""
from collections import defaultdict, deque
import argparse
import hashlib
import json
import os
import re
from pathlib import Path
import sqlite3
import sys
import unicodedata
import uuid
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, HTTPRedirectHandler, build_opener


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


def source_collections(db, library_id):
    rows = list(db.execute("""
        SELECT c.collectionID,c.key,c.collectionName,c.parentCollectionID
        FROM collections c WHERE c.libraryID=? AND NOT EXISTS (
            SELECT 1 FROM deletedCollections d WHERE d.collectionID=c.collectionID)
        ORDER BY c.collectionID
    """, (library_id,)))
    children = defaultdict(list)
    for row in rows:
        children[row[3]].append(row)
    queue = deque(children[None])
    exported = set()
    while queue:
        row = queue.popleft()
        exported.add(row[0])
        yield row, None
        queue.extend(children[row[0]])
    for row in rows:
        if row[0] not in exported:
            yield row, "missing or cyclic collection parent"


def item_tags(db, item_id):
    return [{"label": label, "type": tag_type} for label, tag_type in db.execute("""
        SELECT t.name,i.type FROM itemTags i JOIN tags t USING (tagID)
        WHERE i.itemID=? ORDER BY t.name,i.type
    """, (item_id,))]


def portable_tags(raw):
    clean = {}
    for tag in raw:
        label = unicodedata.normalize("NFC", tag["label"].strip())
        if label and len(label.encode("utf-16-le")) <= 300 and not any(
            unicodedata.category(char) == "Cc" for char in label
        ):
            clean.setdefault(unicodedata.normalize("NFC", label.lower()), label)
    return list(clean.values())[:200]


def records(db, library_id, origin):
    items = db.execute("""
        SELECT i.itemID, i.key, t.typeName FROM items i JOIN itemTypesCombined t USING (itemTypeID)
        WHERE i.libraryID = ? AND NOT EXISTS (SELECT 1 FROM deletedItems d WHERE d.itemID = i.itemID)
        ORDER BY i.itemID
    """, (library_id,))
    for item_id, key, kind in items:
        if kind == "attachment" and db.execute(
            "SELECT 1 FROM itemAttachments WHERE itemID=? AND parentItemID IS NOT NULL", (item_id,)
        ).fetchone():
            # Managed children travel with their bibliographic parent.
            continue
        if kind not in TYPES:
            yield key, None, "unsupported item type " + kind, []
            continue
        fields = dict(db.execute("""
            SELECT f.fieldName, v.value FROM itemData d JOIN fieldsCombined f USING (fieldID)
            JOIN itemDataValues v USING (valueID) WHERE d.itemID = ? ORDER BY f.fieldName
        """, (item_id,)))
        if not fields.get("title"):
            yield key, None, "missing title", []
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
        raw_tags = item_tags(db, item_id)
        if raw_tags:
            data["zotero"]["tags"] = raw_tags
            data["tags"] = portable_tags(raw_tags)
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
        attachments = list(db.execute("""
            SELECT i.key, a.linkMode, a.path, a.contentType FROM itemAttachments a
            JOIN items i ON i.itemID = a.itemID
            WHERE a.parentItemID = ? AND i.libraryID = ?
              AND NOT EXISTS (SELECT 1 FROM deletedItems d WHERE d.itemID = i.itemID)
            ORDER BY i.key
        """, (item_id, library_id)))
        data["attachments"] = [{"key": k, "mode": mode, "path": path, "contentType": mime}
                               for k, mode, path, mime in attachments]
        membership = [row[0] for row in db.execute("""
            SELECT c.collectionID FROM collectionItems ci JOIN collections c USING (collectionID)
            WHERE ci.itemID=? AND c.libraryID=? AND NOT EXISTS (
                SELECT 1 FROM deletedCollections d WHERE d.collectionID=c.collectionID)
            ORDER BY ci.collectionID
        """, (item_id, library_id))]
        yield key, data, None, membership


def transfer_attachments(data, args, opener, token):
    storage = args.profile.resolve().parent / "storage"
    for entry in data["attachments"]:
        path = entry.pop("path") or ""
        key = entry["key"]
        if entry["mode"] not in (0, 1) or not path.startswith("storage:"):
            entry["status"] = "requires relink"
            yield key, entry["status"]
            continue
        name = path[len("storage:"):]
        if not re.fullmatch(r"[A-Za-z0-9]{8}", key) or not name or name in (".", "..") or "/" in name or chr(92) in name:
            entry["status"] = "invalid storage location"
            yield key, entry["status"]
            continue
        directory = storage / key
        file = directory / name
        if storage.is_symlink() or directory.is_symlink() or file.is_symlink() or not file.is_file():
            entry["status"] = "missing managed file"
            yield key, entry["status"]
            continue
        entry["name"] = name
        with file.open("rb") as source:
            digest = hashlib.sha256()
            for chunk in iter(lambda: source.read(1024 * 1024), b""):
                digest.update(chunk)
            entry["size"] = source.tell()
            entry["sha256"] = digest.hexdigest()
            if not args.dry_run:
                source.seek(0)
                url = f"{args.api.rstrip('/')}/v1/libraries/{args.destination}/blobs/{entry['sha256']}"
                req = Request(url, data=source, method="PUT", headers={
                    "Authorization": "Bearer " + token, "Content-Type": "application/octet-stream",
                    "Content-Length": str(entry["size"])})
                with opener.open(req, timeout=120) as response:
                    if json.load(response)["digest"] != entry["sha256"]:
                        raise ValueError("Unexpected attachment digest")


def api_json(args, opener, token, path, method="GET", data=None, identity=None):
    payload = None if data is None else json.dumps(data, separators=(",", ":")).encode()
    headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json"}
    if identity is not None:
        headers["Idempotency-Key"] = str(uuid.uuid5(identity, hashlib.sha256(payload or b"").hexdigest()))
    url = f"{args.api.rstrip('/')}/v1/libraries/{args.destination}{path}"
    request = Request(url, data=payload, method=method, headers=headers)
    with opener.open(request, timeout=30) as response:
        return json.load(response)


def send_item(args, opener, token, data):
    identity = uuid.UUID(data["id"])
    path = f"/items/{identity}"
    try:
        return api_json(args, opener, token, path, "PUT", {"baseRevision": 0, "data": data}, identity)
    except HTTPError as conflict:
        if conflict.code != 409 or "tags" not in data:
            raise
        current = api_json(args, opener, token, path)
        previous = current["data"]
        old_source = previous.get("zotero")
        new_source = {key: value for key, value in data["zotero"].items() if key != "tags"}
        if previous.get("attachments") != data["attachments"]:
            raise
        if old_source == data["zotero"]:
            return current
        if old_source != new_source:
            raise
        # Extend records imported before tag support. Keep existing local
        # metadata and manual tags. Concurrent tag edits surface as conflicts.
        local_tags = previous.get("tags")
        local_tags = local_tags if isinstance(local_tags, list) else []
        merged = portable_tags([{"label": name} for name in local_tags if isinstance(name, str)] + data["zotero"]["tags"])
        body = {"baseRevision": current["revision"], "fields": {"tags": merged, "zotero": data["zotero"]}}
        return api_json(args, opener, token, path, "PATCH", body, identity)


def run(args):
    parsed = urlsplit(args.api)
    if parsed.scheme != "https" and not (parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1", "::1"}):
        raise ValueError("Use HTTPS or a loopback API URL")
    token = os.environ.get("METIS_TOKEN")
    if not args.dry_run and not token:
        raise ValueError("Set METIS_TOKEN to the destination library credential")
    opener = build_opener(NoRedirect)
    db = sqlite3.connect(args.profile.resolve().as_uri() + "?mode=ro", uri=True)
    counts = {"accepted": 0, "ready": 0, "skipped": 0, "failed": 0,
              "collections": 0, "memberships": 0, "tags": 0}
    try:
        db.execute("BEGIN")
        if not db.execute("SELECT 1 FROM libraries WHERE libraryID = ?", (args.library,)).fetchone():
            raise ValueError("Source library does not exist")
        collection_ids = {}
        for (number, key, name, parent), issue in source_collections(db, args.library):
            if issue or (parent is not None and parent not in collection_ids):
                print(json.dumps({"key": key, "skipped": issue or "parent collection was not imported"}))
                counts["skipped"] += 1
                continue
            identity = uuid.uuid5(args.origin, f"{args.library}/collection/{key}")
            try:
                if not args.dry_run:
                    api_json(args, opener, token, f"/collections/{identity}", "PUT",
                             {"baseRevision": 0, "name": name, "parent": collection_ids.get(parent)}, identity)
                collection_ids[number] = str(identity)
                counts["collections"] += 1
            except OSError as error:
                print(json.dumps({"key": key, "failed": str(error)}))
                counts["failed"] += 1
                if isinstance(error, HTTPError) and error.code in (401, 403):
                    break
        for key, data, reason, memberships in records(db, args.library, args.origin):
            if reason:
                print(json.dumps({"key": key, "skipped": reason}))
                counts["skipped"] += 1
                continue
            try:
                for attachment_key, issue in transfer_attachments(data, args, opener, token):
                    print(json.dumps({"key": attachment_key, "skipped": issue}))
                    counts["skipped"] += 1
                if args.dry_run:
                    counts["ready"] += 1
                else:
                    if send_item(args, opener, token, data)["id"] != data["id"]:
                        raise ValueError("Unexpected destination item ID")
                    counts["accepted"] += 1
                counts["tags"] += len(data.get("tags", []))
                for source in memberships:
                    target = collection_ids.get(source)
                    if not target:
                        print(json.dumps({"key": key, "skipped": "collection membership has no destination"}))
                        counts["skipped"] += 1
                        continue
                    if not args.dry_run:
                        relation = uuid.uuid5(uuid.UUID(data["id"]), "collection/" + target)
                        api_json(args, opener, token, f"/collections/{target}/items/{data['id']}", "PUT", identity=relation)
                    counts["memberships"] += 1
            except OSError as error:
                print(json.dumps({"key": key, "failed": str(error)}))
                counts["failed"] += 1
                if isinstance(error, HTTPError) and error.code in (401, 403):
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
