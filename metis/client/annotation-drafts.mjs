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

export async function annotationDrafts(base, identity, {send, changed, signal}) {
  const queue = await editQueue(base + "/annotation-drafts", identity);
  const runner = draftReplay(queue, {send, changed, signal, conflict(entry, error) {
    const current = error.status === 409 && error.details?.current;
    const same = entry.body.baseRevision > 0 && current?.item === entry.item && current.id === entry.id &&
      current.attachment === entry.attachment && current.page === entry.page;
    return same ? {current} : null;
  }});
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
    stage: entry => stage(entry),
    async discard(entry) {
      if (!await queue.remove(entry)) throw new Error("This draft changed. Review the current annotation.");
      changed(entry, true);
    },
    retry(entry) {
      const {error, conflict, ...pending} = entry;
      return stage(pending, entry);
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
