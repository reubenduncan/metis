import * as Y from "yjs";
import {decodeNoteUpdate, encodeNoteUpdate} from "./note-outbox.mjs";
import {liveSocket} from "./live-socket.mjs";
import {httpFallback, pauseLiveRead, retryLiveRead} from "./live-http.mjs";

const splitsPair = (text, index) => index > 0 && /[\uD800-\uDBFF]/.test(text[index - 1]) && /[\uDC00-\uDFFF]/.test(text[index] ?? "");

function editText(doc, body, value) {
  const previous = body.toString();
  let start = 0, suffix = 0;
  while (start < previous.length && start < value.length && previous[start] === value[start]) start++;
  if (splitsPair(previous, start) || splitsPair(value, start)) start--;
  while (suffix < previous.length - start && suffix < value.length - start &&
    previous[previous.length - 1 - suffix] === value[value.length - 1 - suffix]) suffix++;
  if (splitsPair(previous, previous.length - suffix) || splitsPair(value, value.length - suffix)) suffix--;

  // Bound independent wire updates for large replacements and pastes.
  let end = previous.length - suffix;
  while (end > start) {
    let from = Math.max(start, end - 4096);
    if (splitsPair(previous, from)) from--;
    doc.transact(() => body.delete(from, end - from), "edit");
    end = from;
  }
  end = value.length - suffix;
  while (start < end) {
    let to = Math.min(end, start + 32768);
    if (splitsPair(value, to)) to--;
    doc.transact(() => body.insert(start, value.slice(start, to)), "edit");
    start = to;
  }
}

export async function sharedNote({base, token, sessionId, itemId, title, outbox, editable, editor, status, signal, changed, read}) {
  const migrated = editable && await outbox.migrate(itemId, title);
  const {snapshot, updates} = await outbox.load(itemId);
  if (signal.aborted) return;
  const doc = new Y.Doc();
  const body = doc.getText("body");
  for (const update of [snapshot, ...updates]) if (update) Y.applyUpdate(doc, update);
  editor.value = body.toString();
  if (snapshot || updates.length) editor.disabled = !editable;
  const url = new URL(base + "/notes/" + itemId, location.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  let collecting, reconnecting = false, latest;
  let composing = false, compositionTimer, deferredCheckpoint;

  function message(text) { if (!signal.aborted) status.textContent = text; }
  function apply(update) {
    const start = Y.createRelativePositionFromTypeIndex(body, editor.selectionStart, -1);
    const end = Y.createRelativePositionFromTypeIndex(body, editor.selectionEnd, -1);
    const direction = editor.selectionDirection;
    Y.applyUpdate(doc, update, "remote");
    const value = body.toString();
    if (value === editor.value) return;
    const resolve = position => Y.createAbsolutePositionFromRelativePosition(position, doc)?.index ?? 0;
    editor.value = value;
    editor.setSelectionRange(resolve(start), resolve(end), direction);
  }

  doc.on("update", (update, origin) => { if (origin === "edit") collecting.push(update); });
  function showStorage(state) {
    if (state) status.dataset.saving = "true";
    else delete status.dataset.saving;
    message(state === "failed" ? "Device storage unavailable. Retrying local save." :
      state ? "Saving on this device…" : "Saved on this device");
  }
  outbox.watchStorage(({itemId: changedItem, state}) => { if (changedItem === itemId) showStorage(state); }, signal);

  function stageEditorText() {
    const value = editor.value;
    collecting = [];
    editText(doc, body, value);
    const updates = collecting;
    collecting = null;
    if (updates.length) outbox.stage(itemId, title, updates, value);
  }
  function finishComposition() {
    clearTimeout(compositionTimer);
    compositionTimer = undefined;
    composing = false;
    // Stage the committed text against the document the user composed into.
    stageEditorText();
    if (deferredCheckpoint && !signal.aborted) apply(deferredCheckpoint);
    deferredCheckpoint = undefined;
  }

  if (editable) {
    editor.addEventListener("compositionstart", () => {
      if (compositionTimer !== undefined) finishComposition();
      composing = true;
    }, {signal});
    editor.addEventListener("compositionend", () => {
      // The final input can arrive on either side of compositionend.
      if (composing && compositionTimer === undefined) compositionTimer = setTimeout(finishComposition, 0);
    }, {signal});
    editor.addEventListener("input", event => {
      if (event.isComposing) return;
      if (compositionTimer !== undefined) finishComposition();
      else if (!composing) stageEditorText();
    }, {signal});
  }
  function checkpointFrom(frame, previous) {
    const {revision} = frame;
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("Invalid shared note revision");
    if (frame.type === "snapshot") {
      const update = decodeNoteUpdate(frame.snapshot);
      return {checkpoint: update, update, revision};
    }
    if (!previous || frame.type !== "delta" || frame.baseRevision !== previous.revision || revision <= previous.revision) {
      throw new Error("The shared note delta has a different base revision");
    }
    const update = decodeNoteUpdate(frame.update);
    return {checkpoint: Y.mergeUpdates([previous.checkpoint, update]), update, revision};
  }
  function receive(state) {
    const {checkpoint, revision, update} = state;
    latest = state;
    if (composing) deferredCheckpoint = deferredCheckpoint ? Y.mergeUpdates([deferredCheckpoint, update]) : checkpoint;
    else apply(update);
    editor.disabled = !editable;
    void outbox.saveSnapshot(itemId, checkpoint, revision).catch(() => {
      if (!outbox.storageState(itemId)) message("Device storage unavailable.");
    });
  }
  function connected() {
    if (!outbox.storageState(itemId)) message("Connected");
    if (reconnecting) {
      reconnecting = false;
      changed();
    }
  }
  function markDisconnected() {
    reconnecting = true;
    if (!outbox.storageState(itemId)) message("Offline · saved edits stay on this device");
  }
  function denied() {
    fallback.stop();
    live.close();
    message("Sync rejected. Local edits are retained.");
  }
  async function followHttp(stop) {
    let first = true;
    while (!stop.aborted) {
      const previous = latest;
      const query = new URLSearchParams();
      if (previous) {
        query.set("after", String(previous.revision));
        const vector = encodeNoteUpdate(Y.encodeStateVectorFromUpdate(previous.checkpoint))
          .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
        if (vector.length <= 4096) query.set("vector", vector);
      }
      if (!first) query.set("wait", "25");
      const started = performance.now();
      try {
        const frame = await retryLiveRead(attempt => read("/notes/" + itemId + "/changes?" + query, attempt),
          {signal: stop, timeoutMs: first ? 8000 : 33000, retrying: markDisconnected});
        if (stop.aborted) return;
        if (frame) receive(checkpointFrom(frame, previous));
        if (first || reconnecting) connected();
        first = false;
        if (!frame) await pauseLiveRead(250 - (performance.now() - started), stop);
      } catch (error) {
        if (!stop.aborted && [401, 403].includes(error.status)) denied();
        return;
      }
    }
  }
  const fallback = httpFallback(followHttp, markDisconnected);
  function handlers(channel) {
    let previous;
    return frame => {
      if (signal.aborted || !["snapshot", "delta"].includes(frame.type)) return;
      try {
        const state = checkpointFrom(frame, previous);
        receive(state);
        if (!previous) {
          channel.ready();
          fallback.stop();
          connected();
        }
        previous = state;
      } catch { channel.reconnect(); }
    };
  }
  message("Connecting…");
  const initialStorage = outbox.storageState(itemId);
  if (initialStorage) showStorage(initialStorage);
  const live = liveSocket({url, initialRetryMs: 1200, authenticate: () => ({token, sessionId, deltas: true}), handlers, denied,
    disconnected() {
      if (!fallback.active) markDisconnected();
      fallback.schedule();
    }});
  fallback.schedule();
  signal.addEventListener("abort", () => {
    fallback.stop();
    live.close();
    if (compositionTimer !== undefined) finishComposition();
    doc.destroy();
  }, {once: true});
  if (migrated || updates.length) changed();
}
