"""Map Zotero references to the CSL fields used by Metis."""
from calendar import monthrange
import json
from pathlib import Path
import re
import sys

# The offline importer and web translation use the same pinned Zotero field map.
mapping_path = (Path(__file__).with_name("zotero-mapping.json") if getattr(sys, "frozen", False)
                else Path(__file__).resolve().parents[1] / "citations" / "zotero-mapping.json")
mapping = json.loads(mapping_path.read_text(encoding="utf-8"))
TYPES = mapping["types"]
BASE_FIELDS = mapping["baseFields"]
TEXT_FIELDS = mapping["textFields"]
DATE_FIELDS = mapping["dateFields"]
CREATOR_ROLES = mapping["creatorRoles"]
PRIMARY_AUTHORS = mapping["primaryAuthors"]
EVENT_PLACE_TYPES = frozenset(mapping["eventPlaceTypes"])

CALENDAR_DATE = re.compile(r"([0-9]{4})(?:-([0-9]{2})(?:-([0-9]{2}))?)?")
MULTIPART_DATE = re.compile(r"([0-9]{4}-[0-9]{2}-[0-9]{2}) (.+)", re.DOTALL)
ISO_TIMESTAMP = re.compile(r"([0-9]{4}-[0-9]{2}-[0-9]{2})T[0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]+)?)?(?:Z|[+-][0-9]{2}:?[0-9]{2})?")


def source_field(fields, aliases, name):
    value = fields.get(name)
    if value is None or not str(value).strip():
        value = fields.get(aliases.get(name))
    return str(value).strip() if value is not None else ""


def title_fields(kind):
    return "title", BASE_FIELDS.get(kind, {}).get("title", "title")


def reference_title(kind, fields):
    return source_field(fields, BASE_FIELDS.get(kind, {}), "title")


def csl_date(text):
    multipart = MULTIPART_DATE.fullmatch(text)
    timestamp = ISO_TIMESTAMP.fullmatch(text)
    prefix = multipart or timestamp
    parsed = CALENDAR_DATE.fullmatch(prefix[1] if prefix else text)
    if parsed:
        year, month, day = (int(part or 0) for part in parsed.groups())
        if year and month <= 12 and (not day or month and day <= monthrange(year, month)[1]):
            if multipart and not month and multipart[2].strip() != str(year):
                return {"literal": multipart[2].strip()}
            result = [year]
            if month:
                result.append(month)
            if day:
                result.append(day)
            return {"date-parts": [result]}
    # Multipart values keep the original date text after Zotero's normalized prefix.
    return {"literal": multipart[2] if multipart else text}


def citation_fields(kind, fields, creators):
    aliases = BASE_FIELDS.get(kind, {})
    result = {}
    for key, candidates in TEXT_FIELDS.items():
        for candidate in candidates:
            value = source_field(fields, aliases, candidate)
            if value:
                result[key] = value
                break
    if kind in EVENT_PLACE_TYPES:
        place = result.pop("publisher-place", None)
        if place:
            result.setdefault("event-place", place)
    for key, field in DATE_FIELDS.items():
        value = source_field(fields, aliases, field)
        if value:
            result[key] = csl_date(value)
    for role, first, last, single in creators:
        key = CREATOR_ROLES.get(role)
        if not key and role == PRIMARY_AUTHORS.get(kind):
            key = "author"
        if key:
            name = {"literal": last or first} if single else {"family": last, "given": first}
            name = {field: value for field, value in name.items() if value}
            if name:
                result.setdefault(key, []).append(name)
    return result
