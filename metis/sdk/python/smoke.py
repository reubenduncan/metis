import hashlib
import json
import os
from pathlib import Path
from threading import Event
from uuid import UUID, uuid4

from metis_client import DefaultApi, connect, watch_changes
from metis_client.exceptions import ConflictException, ServiceException
from metis_client.models import (BibliographyReference, CaptureMetadata, CapturedPdfReceipt, IndexedAnalysisInput,
                                 PatchItemFieldsRequest, ReferencePackageReceipt, ResearchInput, ResearchJob,
                                 ResearchSourceSearch, ReuseBlobRequest, SaveDiscoveryResultRequest, ZoteroAnnotationReceipt)


item = UUID(os.environ["METIS_SMOKE_ITEM"])
digest = os.environ["METIS_SMOKE_DIGEST"]
pdf = Path(os.environ["METIS_SMOKE_PDF"]).read_bytes()

with connect() as api:
    session = api.current_session()
    assert session.role == "editor"
    assert str(session.mcp_endpoint) == os.environ["METIS_SMOKE_MCP"]
    captured = api.get_write_receipt(UUID(os.environ["METIS_SMOKE_RECEIPT"])).actual_instance
    assert captured.id == item and captured.created is True
    recovered_pdf = api.get_write_receipt(UUID(os.environ["METIS_SMOKE_PDF_RECEIPT"])).actual_instance
    assert isinstance(recovered_pdf, CapturedPdfReceipt)
    assert recovered_pdf.id == item and recovered_pdf.sha256 == digest and recovered_pdf.attached
    recovered_package = api.get_write_receipt(UUID(os.environ["METIS_SMOKE_PACKAGE_RECEIPT"])).actual_instance
    assert isinstance(recovered_package, ReferencePackageReceipt)
    assert recovered_package.id == item and recovered_package.status == "present"
    assert recovered_package.added_files == 0 and recovered_package.existing_annotations == 2
    recovered_zotero = api.get_write_receipt(UUID(os.environ["METIS_SMOKE_ZOTERO_RECEIPT"])).actual_instance
    assert isinstance(recovered_zotero, ZoteroAnnotationReceipt)
    assert recovered_zotero.id == item and recovered_zotero.added_annotations == 1
    zotero = api.resolve_zotero_link(url=os.environ["METIS_SMOKE_ZOTERO_LINK"])
    assert zotero.reference == item and zotero.library == UUID(os.environ["METIS_LIBRARY_ID"])
    policy = api.get_research_policy()
    assert policy.policy.inference == "local" and policy.usage.remaining == 0
    indexed = ResearchInput(IndexedAnalysisInput(mode="analyse", question="What do the indexed PDFs say?",
                                                source_search=ResearchSourceSearch(query="evidence", limit=2)))
    try:
        api.submit_research(idempotency_key=uuid4(), research_input=indexed)
    except ServiceException as error:
        assert error.status == 503
    else:
        raise AssertionError("The unconfigured provider accepted an indexed analysis request")
    extraction_id = UUID(os.environ["METIS_SMOKE_EXTRACT_JOB"])
    extraction = api.get_research_job(extraction_id, include_page_text=False)
    assert extraction.result.extracted_sources[0].pages == 2 and extraction.result.sources is None
    control_key = uuid4()
    assert api.cancel_research_job(extraction_id, idempotency_key=control_key).state == "succeeded"
    try:
        api.retry_research_job(extraction_id, idempotency_key=control_key)
    except ConflictException as error:
        assert error.status == 409
    else:
        raise AssertionError("The Python client did not preserve the research command key")
    extracted = api.list_extracted_research_pages(extraction_id, after=1)
    assert extracted.pages[0].page == 2 and extracted.next is None and extracted.sha256 == digest
    record = api.get_item(item)
    assert record.data.title == "SDK contract reference"
    assert record.data.catalogue_evidence.sources[0].provider == "Crossref"
    candidate = SaveDiscoveryResultRequest.from_json(os.environ["METIS_SMOKE_CANDIDATE"])
    receipt = api.save_discovery_result(idempotency_key=uuid4(), save_discovery_result_request=candidate)
    assert receipt.id == item and receipt.revision == record.revision and receipt.created is False
    source = CaptureMetadata.from_dict({"title": record.data.title, "type": "book", "DOI": "10.5100/sdk"})
    assert api.capture_reference(idempotency_key=uuid4(), capture_metadata=source).id == item
    legal = CaptureMetadata.from_dict({"title": "SDK court record", "type": "legal_case", "URL": "https://publisher.example.org/ruling",
                                      "authority": "Regional Court", "number": "42-R", "jurisdiction": "North District"})
    court_receipt = api.capture_reference(idempotency_key=uuid4(), capture_metadata=legal)
    court = api.get_item(court_receipt.id).data.to_dict()
    assert court_receipt.created and court["authority"] == "Regional Court" and court["number"] == "42-R"
    assert court["jurisdiction"] == "North District"
    key = uuid4()
    body = PatchItemFieldsRequest(base_revision=record.revision, fields={"publisher": "Verified publisher"})
    edited = api.patch_item_fields(id=item, idempotency_key=key, patch_item_fields_request=body)
    replayed = api.patch_item_fields(id=item, idempotency_key=key, patch_item_fields_request=body)
    assert edited.to_dict() == replayed.to_dict()
    assert edited.revision == record.revision + 1
    followed = api.list_changes(after=str(int(edited.cursor) - 1), wait=1)
    assert any(change.actual_instance.cursor == edited.cursor for change in followed.changes)
    assert int(api.get_change_head().cursor) >= int(edited.cursor)
    live_note = api.follow_shared_note(item).actual_instance
    assert live_note.type == "snapshot"
    assert api.follow_shared_note_with_http_info(item, after=live_note.revision).status_code == 204
    bibliography = api.parse_bibliography_text("bibtex", "@book{sdk, title={Python bibliography sample}}")
    assert bibliography.items[0].title == "Python bibliography sample"
    exported = api.export_formatted_bibliography("bibtex")
    assert str(item) in "".join(exported.parts)
    assert api.upload_blob(digest, pdf).digest == digest
    reused = api.reuse_blob(digest, ReuseBlobRequest(size=len(pdf)))
    assert reused.reused and reused.digest == digest and reused.size == len(pdf)
    attachment = api.attach_pdf(idempotency_key=uuid4(), id=item, sha256=digest, body=pdf)
    assert attachment.sha256 == digest and attachment.attached is False
    pdf_reference = uuid4()
    pdf_import = api.import_pdf(idempotency_key=uuid4(), id=pdf_reference, sha256=digest, body=pdf,
                                x_metis_filename="Python%20import.pdf")
    assert pdf_import.id == pdf_reference and pdf_import.sha256 == digest and pdf_import.attached
    assert api.get_item(pdf_reference).data.title == "Python import"
    annotation_id = UUID(os.environ["METIS_SMOKE_OCR_NOTE"])
    rediscovered = api.resolve_reference_link(id=uuid4(), doi="10.5100/sdk")
    assert rediscovered.matched_by == "doi" and rediscovered.id == item
    aliased = api.resolve_reference_link(id=UUID(os.environ["METIS_SMOKE_ALIAS"]))
    assert aliased.matched_by == "alias" and aliased.id == item
    linked = api.resolve_reference_link(id=item, attachment=digest, annotation=annotation_id)
    assert linked.matched_by == "annotation" and linked.annotation.id == annotation_id and linked.annotation.page == 1
    notes = api.list_annotations(id=item, attachment=digest, page=1, focus=annotation_id).annotations
    evidence = next(note.research_evidence for note in notes if note.id == annotation_id)
    assert evidence.ocr_rects == [[10, 20, 80, 32]]
    response = api.download_blob_without_preload_content(digest)
    try:
        assert hashlib.sha256(response.read()).hexdigest() == digest
    finally:
        response.release_conn()

with connect(token=os.environ["METIS_SMOKE_OWNER"]) as owner_api:
    assert owner_api.list_research_webhooks().webhooks == []

with connect(origin=os.environ["METIS_SMOKE_WATCH_ORIGIN"]) as edge:
    stop = Event()
    expected = json.loads(os.environ["METIS_SMOKE_WATCHED"])
    feed = watch_changes(edge, after=os.environ["METIS_SMOKE_AFTER"], wait=1, stop=stop)
    assert [next(feed).actual_instance.cursor for _ in expected] == expected
    stop.set()
    assert next(feed, None) is None

# Keep the wider OpenAPI surface and known polymorphic fields in the generated client.
assert len([name for name in vars(DefaultApi) if name.endswith("_with_http_info")]) == int(os.environ["METIS_SMOKE_OPERATIONS"])
assert CaptureMetadata.from_dict({"title": "Atlas", "type": "book", "DOI": "10.5100/atlas"}).to_dict()["DOI"] == "10.5100/atlas"
assert BibliographyReference.from_dict({"id": 7, "title": "Atlas", "type": "book"}).to_dict()["id"] == 7
authors = [{"family": "Rivera"}]
job = ResearchJob.from_dict({
    "id": str(uuid4()), "state": "succeeded", "attempts": 1, "createdAt": 1000,
    "input": {"mode": "parse", "sources": [{"itemId": str(item), "sha256": digest}]}, "error": None,
    "result": {"retrieval": {"method": "hybrid", "embeddingModel": "local-embeddings"},
               "findings": [{"field": "author", "value": authors, "evidence": [{"method": "ocr", "ocrRects": [[10, 20, 80, 32]]}]}],
               "metadataProposals": [{"index": 0, "itemId": str(item), "field": "author", "value": authors}]},
})
result = json.loads(job.to_json())["result"]
assert result["retrieval"] == {"method": "hybrid", "embeddingModel": "local-embeddings"}
assert result["findings"][0]["value"] == authors
assert result["findings"][0]["evidence"][0]["ocrRects"] == [[10, 20, 80, 32]]
assert result["metadataProposals"][0]["value"] == authors

indexed_job = ResearchJob.from_dict({
    "id": str(uuid4()), "state": "queued", "attempts": 0, "createdAt": 1000, "error": None,
    "input": {"mode": "analyse", "question": "What do the PDFs say?", "sourceSearch": {"query": "evidence", "limit": 2},
              "sources": [{"itemId": str(item), "sha256": digest, "matchedPage": 7, "title": "An indexed PDF", "revision": 2}]},
})
assert indexed_job.input.actual_instance.source_search.query == "evidence"
assert indexed_job.input.actual_instance.sources[0].matched_page == 7
