import {editQueue} from "./edit-queue.mjs";
import {draftReplay, temporaryDraftError} from "./draft-replay.mjs";

export function annotationPage(annotations, drafts) {
  const rows = new Map(annotations.map(annotation => [annotation.id, {annotation}]));
  for (const draft of drafts) {
    const current = draft.conflict?.current ?? rows.get(draft.id)?.annotation;
    const researchEvidence = (current ?? draft.original)?.researchEvidence;
    const proposed = draft.method === "PUT" ? {...draft.body, id: draft.id, ...(researchEvidence && {researchEvidence})} : current ?? draft.original;
    rows.set(draft.id, {annotation: proposed, current, draft});
  }
  return [...rows.values()];
}

function sameAnchor(entry, annotation) {
  return annotation && annotation.item === entry.item && annotation.id === entry.id &&
    annotation.attachment === entry.attachment && annotation.page === entry.page;
}

export async function annotationDrafts(base, identity, {send, changed, resumeAfterSignIn, signal}) {
  const queue = await editQueue(base + "/annotation-drafts", identity, {signal, onRemoteChange: notice => changed(notice, notice.synced)});
  const runner = draftReplay(queue, {changed, signal, resumeAfterSignIn,
    async send(entry) {
      try { return await send(entry); }
      catch (error) {
        // A collaborator already completed this deletion on the same page and PDF version.
        if (entry.method === "DELETE" && error.status === 409 && sameAnchor(entry, error.details?.deleted)) return;
        throw error;
      }
    },
    conflict(entry, error) {
      if (error.status !== 409 || entry.body.baseRevision < 1) return null;
      const {current, deleted} = error.details ?? {};
      if (sameAnchor(entry, deleted)) return {deleted: true};
      return sameAnchor(entry, current) ? {current} : null;
    }
  });
  async function stage(entry, previous) {
    if (!await runner.stage(entry, previous)) throw new Error("This annotation already has a pending change.");
  }

  return {
    list: queue.list,
    temporary: temporaryDraftError,
    async page(annotations, item, attachment, page) {
      const entries = (await queue.list()).filter(draft => draft.item === item && draft.attachment === attachment && draft.page === page);
      return annotationPage(annotations, entries);
    },
    replay: runner.replay,
    needsSignIn: runner.needsSignIn,
    stage: entry => stage(entry),
    async discard(entry) {
      if (!await queue.remove(entry)) throw new Error("This draft changed. Review the current annotation.");
      changed(entry, true);
    },
    retry(entry) {
      const {error, conflict, ...pending} = entry;
      return stage(pending, entry);
    },
    saveAsNew(entry) {
      const {error, conflict, original, retryAt, ...pending} = entry;
      return stage({...pending, id: crypto.randomUUID(), key: crypto.randomUUID(), body: {...entry.body, baseRevision: 0}}, entry);
    },
    resolve(entry) {
      const {error, conflict: {current}, ...pending} = entry;
      const {kind, quote, rects, revision: baseRevision} = current;
      const body = entry.method === "DELETE" ? {baseRevision} :
        {kind, quote, rects, baseRevision, attachment: entry.attachment, page: entry.page, comment: entry.body.comment};
      return stage({...pending, key: crypto.randomUUID(), body, original: current}, entry);
    }
  };
}
