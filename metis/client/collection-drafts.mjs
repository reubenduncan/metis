import {draftReplay} from "./draft-replay.mjs";
import {editQueue} from "./edit-queue.mjs";

export async function collectionDrafts(base, identity, {references, send, changed, resumeAfterSignIn, signal}) {
  const queue = await editQueue(base + "/collection-drafts", identity, {signal, onRemoteChange: changed});
  const runner = draftReplay(queue, {signal, resumeAfterSignIn,
    async send(entry) {
      const {collection, item, body, method} = entry;
      const destination = item ? collection : body?.parent;
      if (destination && (await queue.get(destination))?.body?.baseRevision === 0) return false;
      if (item && (await references.get(item))?.method === "PUT") return false;
      if (!item && method === "DELETE") {
        const pending = await queue.list();
        if (pending.some(change => !change.error && (change.item
          ? change.collection === collection && change.method === "DELETE"
          : change.original?.parent === collection && change.body?.parent !== collection))) return false;
      }
      await send(entry);
    },
    conflict(entry, error) {
      if (!entry.item && error.status === 409 && Object.hasOwn(error.details ?? {}, "current")) return error.details;
    },
    changed(entry, synced) {
      changed(entry, synced);
      if (synced) void runner.replay().catch(() => {});
    }
  });

  async function stage(entry, previous) {
    if (!await runner.stage(entry, previous)) throw new Error("This change already has a pending draft. Review it in Pending collection changes.");
  }

  return {
    list: queue.list,
    replay: runner.replay,
    needsSignIn: runner.needsSignIn,
    stage({collection, item, ...entry}) {
      const id = item ? collection + "/" + item : collection;
      return stage({...entry, id, collection, item, key: crypto.randomUUID(), created: Date.now()});
    },
    async discard(entry) {
      if (!await queue.remove(entry)) throw new Error("This collection change already synced or its draft changed.");
      changed(entry);
      void runner.replay().catch(() => {});
    },
    apply(entry) {
      const {error, conflict, ...pending} = entry;
      const current = conflict?.current;
      if (!current || !entry.original) throw new Error("This collection is no longer available for editing.");
      const body = {baseRevision: current.revision};
      if (pending.method === "PUT") {
        for (const field of ["name", "parent"]) {
          body[field] = pending.body[field] === entry.original[field] ? current[field] : pending.body[field];
        }
      }
      return stage({...pending, original: current, body, key: crypto.randomUUID()}, entry);
    },
    retry(entry) {
      const {error, ...pending} = entry;
      return stage(pending, entry);
    }
  };
}
