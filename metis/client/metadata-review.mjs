const el = id => document.getElementById(id);

export function metadataReview({json, label, describe, openEvidence, saved}) {
  const dialog = el("metadataReviewDialog"), form = el("metadataReviewForm");
  const scope = el("metadataReviewSource"), fields = el("metadataReviewFields");
  const status = el("metadataReviewStatus"), submit = el("approveMetadata");
  let job, reference, awaiting, attempt, version = 0;

  function render() {
    fields.replaceChildren();
    submit.disabled = true;
    if (!reference || reference.trashed) return;
    const grouped = new Map();
    for (const proposal of job.result.metadataProposals) {
      if (proposal.itemId !== reference.id) continue;
      if (!grouped.has(proposal.field)) grouped.set(proposal.field, []);
      grouped.get(proposal.field).push(proposal);
    }
    for (const [key, proposals] of grouped) {
      const group = document.createElement("fieldset");
      const title = document.createElement("legend");
      title.textContent = label(key);
      group.append(title);
      const option = (value, caption) => {
        const row = document.createElement("label");
        const radio = document.createElement("input");
        radio.type = "radio";
        radio.name = key;
        radio.value = value;
        radio.checked = value === "";
        row.append(radio, caption);
        group.append(row);
      };
      option("", "Keep current · " + describe(key, reference.data[key]));
      for (const {index, value} of proposals) {
        option(String(index), describe(key, value));
        const quotes = document.createElement("ul");
        for (const evidence of job.result.findings[index].evidence) {
          const row = document.createElement("li");
          const quote = document.createElement("q");
          quote.textContent = evidence.quote;
          const page = document.createElement("button");
          page.type = "button";
          page.textContent = "Read page " + evidence.page + (evidence.method === "ocr" ? " · OCR" : "");
          page.onclick = () => { void openEvidence(evidence, reference.data.title).catch(error => { status.textContent = error.message; }); };
          row.append(quote, page);
          if (evidence.attribution === "literal-match") {
            const attribution = document.createElement("span");
            attribution.textContent = "Exact text match";
            row.append(attribution);
          }
          quotes.append(row);
        }
        group.append(quotes);
      }
      fields.append(group);
    }
  }

  async function load(message = "") {
    const request = ++version, id = scope.value;
    reference = null;
    el("metadataReviewReference").textContent = "";
    render();
    status.textContent = "Loading current fields…";
    try {
      const current = await json("/items/" + id);
      if (!dialog.open || request !== version) return;
      reference = current;
      el("metadataReviewReference").textContent = current.data.title;
      render();
      status.textContent = current.trashed ? "Restore this reference from Trash before approving fields." : message;
    } catch (error) {
      if (dialog.open && request === version) status.textContent = error.message;
    }
  }

  const choices = () => [...new FormData(form).values()].filter(value => value !== "").map(Number);
  form.onchange = () => { submit.disabled = awaiting || !choices().length; };
  scope.onchange = () => { void load(); };
  el("closeMetadataReview").onclick = () => dialog.close();
  form.onsubmit = async event => {
    event.preventDefault();
    const findings = choices(), current = reference, request = version;
    if (!current || !findings.length || awaiting) return;
    const body = JSON.stringify({jobId: job.id, baseRevision: current.revision, findings});
    const path = "/items/" + current.id + "/metadata-approval";
    if (attempt?.body !== body || attempt.path !== path) attempt = {body, path, key: crypto.randomUUID()};
    awaiting = submit.disabled = scope.disabled = fields.disabled = true;
    status.textContent = "Saving approved fields…";
    try {
      const receipt = await json(path, {method: "POST", body, headers: {"idempotency-key": attempt.key}});
      attempt = null;
      saved(receipt);
      if (dialog.open && request === version) await load(findings.length === 1 ? "Field approved." : "Fields approved.");
    } catch (error) {
      if (!dialog.open || request !== version) return;
      if (error.status === 409 && error.details?.fields) {
        await load("The reference changed. Compare the current fields and choose your proposals again.");
      } else status.textContent = error.message;
    } finally {
      awaiting = scope.disabled = fields.disabled = false;
      submit.disabled = !choices().length;
    }
  };

  return function open(result, itemId) {
    if (awaiting || dialog.open) return;
    job = result;
    const ids = new Set(job.result.metadataProposals.map(proposal => proposal.itemId));
    const references = new Map(job.input.sources.filter(source => ids.has(source.itemId)).map(source => [source.itemId, source.title]));
    scope.replaceChildren(...[...references].map(([id, title]) => new Option(title || "Reference", id)));
    if (references.has(itemId)) scope.value = itemId;
    el("metadataReviewSourceLabel").hidden = references.size < 2;
    dialog.showModal();
    void load();
  };
}
