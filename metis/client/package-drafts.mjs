import {draftNeedsSignIn, draftReplay, temporaryDraftError} from "./draft-replay.mjs";
import {editQueue} from "./edit-queue.mjs";

function checkedReceipt(receipt) {
  if (!["imported", "present"].includes(receipt?.status) || !Number.isInteger(receipt.addedFiles)) {
    throw new Error("The library did not return a reference package receipt.");
  }
  return receipt;
}

export async function uploadReferencePackage(json, {key, file}, signal, checkReceipt) {
  async function findReceipt() {
    try {
      return checkedReceipt(await json("/receipts/" + key,
        {signal: AbortSignal.any([signal, AbortSignal.timeout(5000)])}));
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
  }
  if (checkReceipt) {
    const saved = await findReceipt();
    if (saved) return saved;
  }
  signal.throwIfAborted();
  try {
    return checkedReceipt(await json("/reference-packages", {method: "POST", body: file, signal,
      headers: {"content-type": "application/zip", "idempotency-key": key}}));
  } catch (error) {
    signal.throwIfAborted();
    if (draftNeedsSignIn(error)) throw error;
    // A session can expire after the upload starts and fail the write check with 403.
    if (!temporaryDraftError(error) && error.status !== 403) throw error;
    try {
      const saved = await findReceipt();
      if (saved) return saved;
    } catch (lookup) {
      if (draftNeedsSignIn(lookup)) throw lookup;
    }
    signal.throwIfAborted();
    throw error;
  }
}

export async function packageDrafts(base, identity, {send, changed, signal}) {
  const queue = await editQueue(base + "/reference-packages", identity, {signal,
    onRemoteChange: notice => changed(notice, notice.synced, notice.receipt)});
  const runner = draftReplay(queue, {signal, changed, send, resumeAfterSignIn: true, receipt: value => value});

  async function stage(entry, previous) {
    if (!await runner.stage(entry, previous)) throw new Error("This package already has a pending import.");
  }

  return {
    list: queue.list,
    replay: runner.replay,
    needsSignIn: runner.needsSignIn,
    stage: entry => stage(entry),
    async discard(entry) {
      if (!await queue.remove(entry)) throw new Error("This package already imported or its draft changed.");
      changed(entry);
      void runner.replay().catch(() => {});
    },
    retry(entry) {
      const {error, ...pending} = entry;
      return stage(pending, entry);
    }
  };
}
