"""Map Zotero references to the CSL fields used by Metis."""
from calendar import monthrange
import re

# Zotero global schema v44, as pinned in resource/schema/global at
# 70c3aa98627413d6a30dca955886eafbde085ce9. Keep the mapping local for offline imports.
TYPES = {
    "artwork": "graphic",
    "audioRecording": "song",
    "bill": "bill",
    "blogPost": "post-weblog",
    "book": "book",
    "bookSection": "chapter",
    "case": "legal_case",
    "computerProgram": "software",
    "conferencePaper": "paper-conference",
    "dataset": "dataset",
    "dictionaryEntry": "entry-dictionary",
    "document": "document",
    "email": "personal_communication",
    "encyclopediaArticle": "entry-encyclopedia",
    "film": "motion_picture",
    "forumPost": "post",
    "hearing": "hearing",
    "instantMessage": "personal_communication",
    "interview": "interview",
    "journalArticle": "article-journal",
    "letter": "personal_communication",
    "magazineArticle": "article-magazine",
    "manuscript": "manuscript",
    "map": "map",
    "newspaperArticle": "article-newspaper",
    "patent": "patent",
    "podcast": "broadcast",
    "preprint": "article",
    "presentation": "speech",
    "radioBroadcast": "broadcast",
    "report": "report",
    "standard": "standard",
    "statute": "legislation",
    "thesis": "thesis",
    "tvBroadcast": "broadcast",
    "videoRecording": "motion_picture",
    "webpage": "webpage",
}

BASE_FIELDS = {
    "artwork": {"medium": "artworkMedium"},
    "audioRecording": {"medium": "audioRecordingFormat", "publisher": "label"},
    "bill": {
        "authority": "legislativeBody",
        "number": "billNumber",
        "pages": "codePages",
        "volume": "codeVolume",
    },
    "blogPost": {"publicationTitle": "blogTitle", "type": "websiteType"},
    "book": {"medium": "format"},
    "bookSection": {"medium": "format", "publicationTitle": "bookTitle"},
    "case": {
        "authority": "court",
        "date": "dateDecided",
        "number": "docketNumber",
        "pages": "firstPage",
        "title": "caseName",
        "volume": "reporterVolume",
    },
    "computerProgram": {"publisher": "company"},
    "conferencePaper": {"publicationTitle": "proceedingsTitle"},
    "dataset": {
        "medium": "format",
        "number": "identifier",
        "place": "repositoryLocation",
        "publisher": "repository",
    },
    "dictionaryEntry": {"publicationTitle": "dictionaryTitle"},
    "email": {"title": "subject"},
    "encyclopediaArticle": {"publicationTitle": "encyclopediaTitle"},
    "film": {"medium": "videoRecordingFormat", "publisher": "distributor", "type": "genre"},
    "forumPost": {"publicationTitle": "forumTitle", "type": "postType"},
    "hearing": {"authority": "legislativeBody", "number": "documentNumber"},
    "interview": {"medium": "interviewMedium"},
    "letter": {"type": "letterType"},
    "manuscript": {"publisher": "institution", "type": "manuscriptType"},
    "map": {"type": "mapType"},
    "patent": {
        "authority": "issuingAuthority",
        "date": "issueDate",
        "number": "patentNumber",
        "originalDate": "priorityDate",
        "status": "legalStatus",
    },
    "podcast": {"medium": "audioFileType", "number": "episodeNumber"},
    "preprint": {"number": "archiveID", "publisher": "repository", "type": "genre"},
    "presentation": {"publicationTitle": "sessionTitle", "type": "presentationType"},
    "radioBroadcast": {
        "medium": "audioRecordingFormat",
        "number": "episodeNumber",
        "publicationTitle": "programTitle",
        "publisher": "network",
    },
    "report": {"number": "reportNumber", "publisher": "institution", "type": "reportType"},
    "standard": {"authority": "organization"},
    "statute": {"date": "dateEnacted", "number": "publicLawNumber", "title": "nameOfAct"},
    "thesis": {"publisher": "university", "type": "thesisType"},
    "tvBroadcast": {
        "medium": "videoRecordingFormat",
        "number": "episodeNumber",
        "publicationTitle": "programTitle",
        "publisher": "network",
    },
    "videoRecording": {"medium": "videoRecordingFormat", "publisher": "studio"},
    "webpage": {"publicationTitle": "websiteTitle", "type": "websiteType"},
}

TEXT_FIELDS = {
    "DOI": ("DOI",),
    "ISBN": ("ISBN",),
    "ISSN": ("ISSN",),
    "PMCID": ("PMCID",),
    "PMID": ("PMID",),
    "URL": ("url",),
    "abstract": ("abstractNote",),
    "archive": ("archive",),
    "archive_location": ("archiveLocation",),
    "authority": ("authority",),
    "call-number": ("callNumber", "applicationNumber"),
    "chapter-number": ("session",),
    "citation-key": ("citationKey",),
    "collection-number": ("seriesNumber",),
    "collection-title": ("seriesTitle", "series"),
    "container-title": ("publicationTitle", "reporter", "code"),
    "container-title-short": ("journalAbbreviation",),
    "dimensions": ("artworkSize", "runningTime"),
    "edition": ("edition",),
    "event-place": ("eventPlace",),
    "event-title": ("meetingName", "conferenceName"),
    "genre": ("type", "programmingLanguage"),
    "issue": ("issue", "priorityNumbers"),
    "language": ("language",),
    "medium": ("medium", "system"),
    "number": ("number",),
    "number-of-pages": ("numPages",),
    "number-of-volumes": ("numberOfVolumes",),
    "original-publisher": ("originalPublisher",),
    "original-publisher-place": ("originalPlace",),
    "page": ("pages",),
    "part-title": ("partTitle",),
    "publisher": ("publisher",),
    "publisher-place": ("place",),
    "references": ("history", "references"),
    "scale": ("scale",),
    "section": ("section", "committee"),
    "source": ("libraryCatalog",),
    "status": ("status",),
    "title": ("title",),
    "title-short": ("shortTitle",),
    "version": ("versionNumber",),
    "volume": ("volume", "codeNumber"),
}

DATE_FIELDS = {
    "accessed": "accessDate",
    "issued": "date",
    "original-date": "originalDate",
    "submitted": "filingDate",
}

CREATOR_ROLES = {
    "author": "author",
    "bookAuthor": "container-author",
    "castMember": "performer",
    "chair": "chair",
    "composer": "composer",
    "contributor": "contributor",
    "creator": "author",
    "director": "director",
    "editor": "editor",
    "executiveProducer": "executive-producer",
    "guest": "guest",
    "host": "host",
    "interviewer": "interviewer",
    "narrator": "narrator",
    "organizer": "organizer",
    "originalCreator": "original-author",
    "podcaster": "host",
    "producer": "producer",
    "recipient": "recipient",
    "reviewedAuthor": "reviewed-author",
    "scriptwriter": "script-writer",
    "seriesCreator": "series-creator",
    "seriesEditor": "collection-editor",
    "translator": "translator",
}

PRIMARY_AUTHORS = {
    "artwork": "artist",
    "audioRecording": "performer",
    "bill": "sponsor",
    "computerProgram": "programmer",
    "interview": "interviewee",
    "map": "cartographer",
    "patent": "inventor",
    "presentation": "presenter",
}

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
    if kind in {"audioRecording", "presentation", "videoRecording"}:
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
