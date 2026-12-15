"""Import references, standalone notes and files from a consistent Zotero profile copy."""
from collections import Counter, defaultdict, deque
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, as_completed, wait
from datetime import timezone
from email.utils import parsedate_to_datetime
from html.parser import HTMLParser
from http.client import IncompleteRead
import argparse
import hashlib
import json
import os
import re
from pathlib import Path
import sqlite3
from socket import EAI_AGAIN, gaierror
import sys
from threading import Event, Lock, local
import time
import unicodedata
import uuid
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, HTTPRedirectHandler, build_opener

from attachment_paths import linked_location, linked_roots, open_attachment, valid_parts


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


class NoteText(HTMLParser):
    blocks = {"p", "div", "li", "blockquote", "h1", "h2", "h3", "pre", "tr"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []
        self.hidden = []

    def handle_starttag(self, tag, attrs):
        if tag in {"script", "style"}:
            self.hidden.append(tag)
        if not self.hidden and tag == "br":
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if self.hidden and self.hidden[-1] == tag:
            self.hidden.pop()
        if not self.hidden and tag in self.blocks:
            self.parts.append("\n")

    def handle_data(self, text):
        if not self.hidden:
            self.parts.append(text)

    def value(self):
        return "".join(self.parts).strip()


def archive_note(key, title, html, stable_id):
    parser = NoteText()
    parser.feed(html or "")
    parser.close()
    return {"id": stable_id(key), "key": key, "title": title or "", "text": parser.value(), "html": html or ""}


def child_notes(db, library, item_id, stable_id):
    return [archive_note(*row, stable_id) for row in db.execute("""
        SELECT i.key,n.title,n.note FROM itemNotes n JOIN items i ON i.itemID=n.itemID
        JOIN itemTypesCombined t USING (itemTypeID)
        WHERE n.parentItemID=? AND i.libraryID=? AND t.typeName='note'
          AND NOT EXISTS (SELECT 1 FROM deletedItems d WHERE d.itemID=i.itemID)
        ORDER BY i.key
    """, (item_id, library))]


def attachment_annotations(db, library, attachment_id, stable_id):
    for (key, kind, author, text, comment, color, label, sort_index, position, external) in db.execute("""
        SELECT i.key,a.type,a.authorName,a.text,a.comment,a.color,a.pageLabel,a.sortIndex,a.position,a.isExternal
        FROM itemAnnotations a JOIN items i ON i.itemID=a.itemID
        WHERE a.parentItemID=? AND i.libraryID=?
          AND NOT EXISTS (SELECT 1 FROM deletedItems d WHERE d.itemID=i.itemID)
        ORDER BY a.sortIndex,i.key
    """, (attachment_id, library)):
        yield {"id": stable_id(key), "key": key, "type": kind, "author": author, "text": text,
               "comment": comment, "color": color, "pageLabel": label, "sortIndex": sort_index,
               "position": position, "external": bool(external)}


def covered_by_parent(db, library, item_id, kind):
    if kind == "attachment":
        parent = db.execute("SELECT parentItemID FROM itemAttachments WHERE itemID=?", (item_id,)).fetchone()
    elif kind == "note":
        parent = db.execute("SELECT parentItemID FROM itemNotes WHERE itemID=?", (item_id,)).fetchone()
    elif kind == "annotation":
        parent = db.execute("""
            SELECT a.parentItemID FROM itemAnnotations n JOIN itemAttachments a ON a.itemID=n.parentItemID
            JOIN items i ON i.itemID=a.itemID JOIN itemTypesCombined t USING (itemTypeID)
            WHERE n.itemID=? AND i.libraryID=? AND t.typeName='attachment'
              AND NOT EXISTS (SELECT 1 FROM deletedItems d WHERE d.itemID=a.itemID)
        """, (item_id, library)).fetchone()
        if parent == (None,):
            return True
    else:
        return False
    if not parent or parent[0] is None:
        return False
    row = db.execute("""
        SELECT t.typeName, n.itemID IS NOT NULL, EXISTS (
            SELECT 1 FROM itemData d JOIN fieldsCombined f USING (fieldID)
            JOIN itemDataValues v USING (valueID) WHERE d.itemID=i.itemID
              AND f.fieldName='title' AND v.value IS NOT NULL AND v.value<>'')
        FROM items i JOIN itemTypesCombined t USING (itemTypeID)
        LEFT JOIN itemNotes n ON n.itemID=i.itemID AND n.parentItemID IS NULL
        WHERE i.itemID=? AND i.libraryID=?
          AND NOT EXISTS (SELECT 1 FROM deletedItems x WHERE x.itemID=i.itemID)
    """, (parent[0], library)).fetchone()
    return bool(row and (row[0] in TYPES and row[2] or row[0] == "note" and row[1]))


def attachment_entry(db, library, source, stable_id):
    item_id, key, mode, path, media = source
    entry = {"key": key, "mode": mode, "path": path, "contentType": media}
    annotations = list(attachment_annotations(db, library, item_id, stable_id))
    if annotations:
        entry["annotations"] = annotations
    note = db.execute("SELECT title,note FROM itemNotes WHERE itemID=?", (item_id,)).fetchone()
    if note and (note[0] or note[1]):
        entry["note"] = archive_note(key, *note, stable_id)
    return entry


def attachment_title(path):
    if not path:
        return ""
    for prefix in ("storage:", "attachments:"):
        if path.startswith(prefix):
            path = path[len(prefix):]
            break
    name = path.replace("\\", "/").rsplit("/", 1)[-1]
    return name.strip() if valid_parts((name,)) else ""


def records(db, library_id, origin, source_scope):
    items = db.execute("""
        SELECT i.itemID, i.key, t.typeName FROM items i JOIN itemTypesCombined t USING (itemTypeID)
        WHERE i.libraryID = ? AND NOT EXISTS (SELECT 1 FROM deletedItems d WHERE d.itemID = i.itemID)
        ORDER BY i.itemID
    """, (library_id,))
    def stable_id(key):
        return str(uuid.uuid5(origin, f"{library_id}/{key}"))

    for item_id, key, kind in items:
        if covered_by_parent(db, library_id, item_id, kind):
            continue
        own_note = db.execute("""
            SELECT title,note FROM itemNotes WHERE itemID=? AND parentItemID IS NULL
        """, (item_id,)).fetchone() if kind == "note" else None
        own_file = db.execute("""
            SELECT linkMode,path,contentType FROM itemAttachments WHERE itemID=? AND parentItemID IS NULL
        """, (item_id,)).fetchone() if kind == "attachment" else None
        if kind not in TYPES and own_note is None and own_file is None:
            yield key, None, "unsupported item type " + kind, []
            continue
        fields = dict(db.execute("""
            SELECT f.fieldName, v.value FROM itemData d JOIN fieldsCombined f USING (fieldID)
            JOIN itemDataValues v USING (valueID) WHERE d.itemID = ? ORDER BY f.fieldName
        """, (item_id,)))
        title = str(fields.get("title") or "")
        notes = child_notes(db, library_id, item_id, stable_id)
        if own_note is not None:
            original = archive_note(key, *own_note, stable_id)
            notes.insert(0, original)
            first_line = next((line.strip() for line in original["text"].splitlines() if line.strip()), "")
            title = title.strip() or original["title"].strip() or first_line or f"Zotero note {key}"
        elif own_file is not None:
            title = title.strip() or attachment_title(own_file[1]) or f"Zotero attachment {key}"
        if not title:
            yield key, None, "missing title", []
            continue
        creators = [list(row) for row in db.execute("""
            SELECT t.creatorType, c.firstName, c.lastName, c.fieldMode
            FROM itemCreators x JOIN creators c USING (creatorID) JOIN creatorTypes t USING (creatorTypeID)
            WHERE x.itemID = ? ORDER BY x.orderIndex
        """, (item_id,))]
        data = {"id": stable_id(key), "type": TYPES.get(kind, "document"), "zotero": {
            "origin": str(origin), "library": library_id, "key": key, "type": kind,
            "fields": fields, "creators": creators, **source_scope}}
        if notes:
            data["zotero"]["notes"] = notes
        raw_tags = item_tags(db, item_id)
        if raw_tags:
            data["zotero"]["tags"] = raw_tags
            data["tags"] = portable_tags(raw_tags)
        for field, target in FIELDS.items():
            if fields.get(field):
                data[target] = str(fields[field])
        data["title"] = title
        if fields.get("date"):
            data["issued"] = {"literal": str(fields["date"])}
        for role, first, last, single in creators:
            if role in ("author", "editor", "translator"):
                name = {"literal": last} if single else {"family": last, "given": first}
                name = {k: v for k, v in name.items() if v}
                if name:
                    data.setdefault(role, []).append(name)
        attachments = list(db.execute("""
            SELECT i.itemID, i.key, a.linkMode, a.path, a.contentType FROM itemAttachments a
            JOIN items i ON i.itemID = a.itemID
            WHERE a.parentItemID = ? AND i.libraryID = ?
              AND NOT EXISTS (SELECT 1 FROM deletedItems d WHERE d.itemID = i.itemID)
            ORDER BY i.key
        """, (item_id, library_id)))
        if own_file is not None:
            attachments.insert(0, (item_id, key, *own_file))
        data["attachments"] = [attachment_entry(db, library_id, row, stable_id) for row in attachments]
        membership = [row[0] for row in db.execute("""
            SELECT c.collectionID FROM collectionItems ci JOIN collections c USING (collectionID)
            WHERE ci.itemID=? AND c.libraryID=? AND NOT EXISTS (
                SELECT 1 FROM deletedCollections d WHERE d.collectionID=c.collectionID)
            ORDER BY ci.collectionID
        """, (item_id, library_id))]
        yield key, data, None, membership


def transfer_attachments(data, args, opener, token, upload_slot, reuse_supported):
    storage = args.profile.resolve().parent / "storage"
    for entry in data["attachments"]:
        path = entry.pop("path") or ""
        key = entry["key"]
        if entry["mode"] in (0, 1, 4) and path.startswith("storage:"):
            parts = (key, path[len("storage:"):])
            if not re.fullmatch(r"[A-Za-z0-9]{8}", key) or not valid_parts(parts):
                entry["status"] = "invalid storage location"
                yield {"key": key, "skipped": entry["status"]}
                continue
            location = storage, parts
            missing = "missing managed file"
        elif entry["mode"] == 2:
            try:
                location = linked_location(path, args.linked_directories)
            except ValueError:
                entry["status"] = "invalid linked location"
                yield {"key": key, "skipped": entry["status"]}
                continue
            missing = "missing linked file"
        else:
            location = None
        if location is None:
            entry["status"] = "requires relink"
            yield {"key": key, "skipped": entry["status"]}
            continue
        root, parts = location
        try:
            source = open_attachment(root, parts)
        except (OSError, RuntimeError):
            entry["status"] = missing
            yield {"key": key, "skipped": entry["status"]}
            continue
        entry["name"] = parts[-1]
        with source:
            if args.dry_run:
                continue
            digest = hashlib.sha256()
            try:
                for chunk in iter(lambda: source.read(1024 * 1024), b""):
                    digest.update(chunk)
                size = source.tell()
            except OSError:
                entry["status"] = "could not read the source file"
                yield {"key": key, "failed": entry["status"]}
                continue
            sha256 = digest.hexdigest()
            url = f"{args.api.rstrip('/')}/v1/libraries/{args.destination}/blobs/{sha256}"
            try:
                if not reuse_attachment(args, opener, token, sha256, size, reuse_supported):
                    # A single upload per importer leaves room in small staging budgets.
                    with upload_slot:
                        upload_attachment(opener, url, token, source, size, sha256)
            except HTTPError as error:
                issue = {409: "the destination has conflicting stored file contents",
                         413: "file exceeds the destination upload limit",
                         422: "the destination could not verify the file checksum"}.get(error.code)
                if not issue:
                    raise
                error.close()
            except ValueError:
                issue = "the destination returned an invalid file receipt"
            except OSError as error:
                if not temporary_reply_failure(error):
                    raise
                issue = "the destination did not confirm the file upload"
            else:
                entry.update(size=size, sha256=sha256)
                continue
            entry["status"] = issue
            yield {"key": key, "failed": issue}


def retry_delay(header, fallback):
    if not header:
        return fallback
    seconds = header.strip()
    if re.fullmatch(r"[0-9]+", seconds):
        digits = seconds.lstrip("0")
        return float("inf") if len(digits) > 2 else int(digits or "0")
    try:
        deadline = parsedate_to_datetime(header)
        if deadline.tzinfo is None:
            deadline = deadline.replace(tzinfo=timezone.utc)
        return max(0, deadline.timestamp() - time.time())
    except (ValueError, OverflowError, OSError):
        return fallback


def temporary_reply_failure(error):
    cause = error.reason if isinstance(error, URLError) else error.__cause__ or error
    return isinstance(cause, (ConnectionError, TimeoutError, IncompleteRead)) or (
        isinstance(cause, gaierror) and cause.errno == EAI_AGAIN)


def request_json(opener, request, timeout, *, retries=2, rewind=None):
    for attempt in range(retries + 1):
        if rewind is not None:
            rewind()
        delay = 2 ** attempt
        try:
            with opener.open(request, timeout=timeout) as response:
                return json.load(response)
        except HTTPError as error:
            if attempt == retries or error.code not in (429, 502, 503, 504):
                raise
            delay = retry_delay(error.headers.get("Retry-After"), delay)
            if delay > 30:
                raise
            error.close()
        except (OSError, IncompleteRead) as error:
            if attempt == retries and isinstance(error, IncompleteRead):
                raise OSError("Incomplete reply from the destination library") from error
            if attempt == retries or not temporary_reply_failure(error):
                raise
        time.sleep(delay)


def upload_attachment(opener, url, token, source, size, digest):
    headers = {"Authorization": "Bearer " + token, "Content-Type": "application/octet-stream",
               "Content-Length": str(size)}
    request = Request(url, data=source, method="PUT", headers=headers)
    response = request_json(opener, request, 120, rewind=lambda: source.seek(0))
    if not isinstance(response, dict) or response.get("digest") != digest or response.get("size") != size:
        raise ValueError("Unexpected attachment receipt")


def api_json(args, opener, token, path, method="GET", data=None, identity=None, *, retryable=False):
    payload = None if data is None else json.dumps(data, separators=(",", ":")).encode()
    headers = {"Authorization": "Bearer " + token, "Content-Type": "application/json"}
    if identity is not None:
        headers["Idempotency-Key"] = str(uuid.uuid5(identity, hashlib.sha256(payload or b"").hexdigest()))
    url = f"{args.api.rstrip('/')}/v1/libraries/{args.destination}{path}"
    request = Request(url, data=payload, method=method, headers=headers)
    retries = 2 if method == "GET" or identity is not None or retryable else 0
    return request_json(opener, request, 30, retries=retries)


def reuse_attachment(args, opener, token, digest, size, supported):
    if not supported.is_set():
        return False
    try:
        receipt = api_json(args, opener, token, f"/blobs/{digest}/reuse", "POST", {"size": size}, retryable=True)
    except HTTPError as error:
        if error.code in (404, 405):
            supported.clear()
        elif error.code not in (429, 502, 503, 504):
            raise
        error.close()
        return False
    except OSError as error:
        if not temporary_reply_failure(error):
            raise
        return False
    except ValueError:
        return False
    return (isinstance(receipt, dict) and receipt.get("reused") is True and
            receipt.get("digest") == digest and receipt.get("size") == size)


def send_item(args, opener, token, data):
    identity = uuid.UUID(data["id"])
    path = f"/items/{identity}"
    try:
        return api_json(args, opener, token, path, "PUT", {"baseRevision": 0, "data": data}, identity)
    except HTTPError as conflict:
        if conflict.code != 409:
            raise
    for attempt in range(3):
        current = api_json(args, opener, token, path)
        fields = repair_fields(current["data"], data)
        if not fields:
            return current
        body = {"baseRevision": current["revision"], "fields": fields}
        try:
            return api_json(args, opener, token, path, "PATCH", body, identity)
        except HTTPError as conflict:
            if conflict.code != 409 or attempt == 2:
                raise


def send_shared_annotations(args, opener, token, data):
    files = [(file["key"], file.get("sha256"), file["annotations"])
             for file in data["attachments"] if file.get("annotations")]
    if not files:
        return 0
    version = hashlib.sha256(json.dumps(files, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    identity = uuid.uuid5(uuid.UUID(data["id"]), "zotero-annotations/" + version)
    for attempt in range(3):
        try:
            receipt = api_json(args, opener, token, f"/items/{data['id']}/annotations/zotero", "POST", identity=identity)
            return receipt["addedAnnotations"] + receipt["existingAnnotations"]
        except HTTPError as conflict:
            if conflict.code == 404:
                try:
                    unavailable = json.load(conflict) == {"error": "Unknown route"}
                except (UnicodeDecodeError, json.JSONDecodeError):
                    unavailable = False
                if unavailable:
                    conflict.close()
                    return None
            if conflict.code != 409 or attempt == 2:
                raise


FILE_FIELDS = ("status", "name", "sha256", "size")


def repair_attachment(before, after):
    archived_before = {key: value for key, value in before.items() if key not in FILE_FIELDS}
    archived_after = {key: value for key, value in after.items() if key not in FILE_FIELDS}
    if not extends_archive(archived_before, archived_after, {"annotations", "note"}):
        raise OSError("Existing Zotero attachment metadata differs from this profile")
    if before.get("sha256") and after.get("sha256") and before["sha256"] != after["sha256"]:
        raise OSError("An imported Zotero attachment now has different file contents")
    stored = after if not before.get("sha256") and after.get("name") else before
    return {**archived_after, **{key: stored[key] for key in FILE_FIELDS if key in stored}}


def repair_fields(previous, current):
    old_source, new_source = previous.get("zotero"), current["zotero"]
    if not extends_archive(old_source, new_source, {"tags", "notes", "libraryType", "groupId"}):
        raise OSError("Existing Zotero metadata differs from this profile")
    old_files = previous.get("attachments")
    if not isinstance(old_files, list):
        raise OSError("Existing Zotero attachments differ from this profile")
    remaining = {entry["key"]: entry for entry in current["attachments"]}
    files = []
    for before in old_files:
        if not isinstance(before, dict) or not isinstance(before.get("key"), str) or "mode" not in before:
            files.append(before)
            continue
        after = remaining.pop(before["key"], None)
        if after is None:
            raise OSError("Existing Zotero attachments differ from this profile")
        files.append(repair_attachment(before, after))
    if remaining:
        raise OSError("Existing Zotero attachments differ from this profile")

    fields = {}
    if old_source != new_source:
        fields["zotero"] = new_source
    if old_files != files:
        fields["attachments"] = files
    if "tags" in new_source and "tags" not in old_source:
        local_tags = previous.get("tags")
        local_tags = local_tags if isinstance(local_tags, list) else []
        fields["tags"] = portable_tags([{"label": name} for name in local_tags if isinstance(name, str)]
                                       + new_source["tags"])
    return fields


def extends_archive(previous, current, extensions):
    if not isinstance(previous, dict):
        return False
    raw_previous = {key: value for key, value in previous.items() if key not in extensions}
    raw_current = {key: value for key, value in current.items() if key not in extensions}
    return raw_previous == raw_current and all(previous[key] == current.get(key) for key in previous.keys() & extensions)


def import_record(record, args, opener, token, collection_ids, shared_annotations, stopped, upload_slot, reuse_supported):
    key, data, reason, memberships = record
    counts, issues = Counter(), []
    if reason:
        return Counter(skipped=1), [{"key": key, "skipped": reason}]
    try:
        for issue in transfer_attachments(data, args, opener, token, upload_slot, reuse_supported):
            issues.append(issue)
            counts["failed" if "failed" in issue else "skipped"] += 1
        if args.dry_run:
            counts["ready"] += 1
        else:
            if send_item(args, opener, token, data)["id"] != data["id"]:
                raise ValueError("Unexpected destination item ID")
            if shared_annotations.is_set():
                shared = send_shared_annotations(args, opener, token, data)
                if shared is None:
                    shared_annotations.clear()
                else:
                    counts["sharedAnnotations"] += shared
            counts["accepted"] += 1
        counts["tags"] += len(data.get("tags", []))
        counts["notes"] += len(data["zotero"].get("notes", [])) + sum(
            "note" in attachment for attachment in data["attachments"])
        counts["annotations"] += sum(len(attachment.get("annotations", [])) for attachment in data["attachments"])
        for source in memberships:
            target = collection_ids.get(source)
            if not target:
                issues.append({"key": key, "skipped": "collection membership has no destination"})
                counts["skipped"] += 1
                continue
            if not args.dry_run:
                relation = uuid.uuid5(uuid.UUID(data["id"]), "collection/" + target)
                api_json(args, opener, token, f"/collections/{target}/items/{data['id']}", "PUT", identity=relation)
            counts["memberships"] += 1
    except OSError as error:
        issues.append({"key": key, "failed": str(error)})
        counts["failed"] += 1
        if isinstance(error, HTTPError) and error.code in (401, 403):
            stopped.set()
    return counts, issues


def import_records(rows, args, token, collection_ids, shared_annotations, stopped):
    workers, upload_slot, thread = 4, Lock(), local()
    reuse_supported = Event()
    reuse_supported.set()

    def process(row):
        if not hasattr(thread, "opener"):
            thread.opener = build_opener(NoRedirect)
        return import_record(row, args, thread.opener, token, collection_ids, shared_annotations, stopped, upload_slot, reuse_supported)

    if args.dry_run:
        yield from map(process, rows)
        return
    # The caller owns the SQLite snapshot. Each worker receives one materialized reference.
    with ThreadPoolExecutor(max_workers=workers) as pool:
        pending = set()
        for row in rows:
            if stopped.is_set():
                break
            pending.add(pool.submit(process, row))
            if len(pending) == workers:
                done, pending = wait(pending, return_when=FIRST_COMPLETED)
                for job in done:
                    yield job.result()
        for job in as_completed(pending):
            yield job.result()


def run(args):
    parsed = urlsplit(args.api)
    if parsed.scheme != "https" and not (parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1", "::1"}):
        raise ValueError("Use HTTPS or a loopback API URL")
    token = os.environ.get("METIS_TOKEN")
    if not args.dry_run and not token:
        raise ValueError("Set METIS_TOKEN to the destination library credential")
    opener = build_opener(NoRedirect)
    db = sqlite3.connect(args.profile.resolve().as_uri() + "?mode=ro", uri=True)
    counts = Counter(accepted=0, ready=0, skipped=0, failed=0, collections=0, memberships=0, tags=0, notes=0, annotations=0)
    shared_annotations, stopped = Event(), Event()
    if not args.dry_run:
        shared_annotations.set()
        counts["sharedAnnotations"] = 0
    try:
        db.execute("BEGIN")
        source_library = db.execute("SELECT type FROM libraries WHERE libraryID = ?", (args.library,)).fetchone()
        if not source_library:
            raise ValueError("Source library does not exist")
        source_scope = {"libraryType": source_library[0]}
        if source_library[0] == "group" and db.execute(
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='groups'"
        ).fetchone():
            group = db.execute("SELECT groupID FROM groups WHERE libraryID = ?", (args.library,)).fetchone()
            if group:
                source_scope["groupId"] = str(group[0])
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
                    stopped.set()
                    break
        rows = records(db, args.library, args.origin, source_scope)
        results = import_records(rows, args, token, collection_ids, shared_annotations, stopped)
        for scanned, (record_counts, issues) in enumerate(results, 1):
            if args.progress and scanned % 25 == 0:
                print(json.dumps({"progress": scanned}), flush=True)
            for issue in issues:
                print(json.dumps(issue))
            counts.update(record_counts)
    finally:
        db.close()
    if not shared_annotations.is_set():
        counts.pop("sharedAnnotations", None)
    print(json.dumps(counts))
    return int(bool(counts["failed"]))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("profile", type=Path, help="Path to the copied zotero.sqlite database")
    parser.add_argument("--origin", type=uuid.UUID, help="Persistent UUID assigned to this source profile")
    parser.add_argument("--library", type=int, help="Numeric source library ID")
    parser.add_argument("--destination", type=uuid.UUID, help="Destination Metis library UUID")
    parser.add_argument("--api", default="http://127.0.0.1:8091")
    parser.add_argument("--linked-root", type=Path, help="Local copy of the Zotero linked attachment base directory")
    parser.add_argument("--map-linked-root", nargs=2, action="append", default=[], metavar=("RECORDED", "LOCAL"),
                        help="Map a recorded absolute attachment directory to its current local copy")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--list-libraries", action="store_true", help="List the source libraries in the selected database")
    parser.add_argument("--progress", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.list_libraries:
        with sqlite3.connect(args.profile.resolve().as_uri() + "?mode=ro", uri=True) as db:
            groups = dict(db.execute("SELECT libraryID,name FROM groups")) if db.execute(
                "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='groups'").fetchone() else {}
            print(json.dumps({"libraries": [{"id": library, "type": kind, "name": groups.get(library)}
                                            for library, kind in db.execute("SELECT libraryID,type FROM libraries ORDER BY libraryID")]}))
        sys.exit(0)
    if any(getattr(args, name) is None for name in ("origin", "library", "destination")):
        parser.error("--origin, --library and --destination are required for import")
    try:
        args.linked_directories = linked_roots(args.linked_root, args.map_linked_root)
    except ValueError as error:
        parser.error(str(error))
    sys.exit(run(args))
