import {draftReplay} from "./draft-replay.mjs";
import {editQueue} from "./edit-queue.mjs";

export async function pdfUploads(base, identity, {send, changed, resumeAfterSignIn, signal}) {
  const queue = await editQueue(base + "/pdf-uploads", identity, {signal, onRemoteChange: notice => changed(notice, notice.synced)});
  const runner = draftReplay(queue, {send, changed, resumeAfterSignIn, signal});
  return {
    list: queue.list,
    replay: runner.replay,
    needsSignIn: runner.needsSignIn,
    stage(entry) {
      return runner.stage({...entry, id: entry.item + "/" + entry.sha256, key: entry.key ?? crypto.randomUUID(), created: Date.now()});
    },
    async discard(entry) {
      if (!await queue.remove(entry)) throw new Error("This PDF already synced or its draft changed.");
      changed(entry);
    },
    retry(entry) {
      const {error, ...upload} = entry;
      return runner.stage(upload, entry);
    }
  };
}
