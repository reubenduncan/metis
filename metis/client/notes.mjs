import * as Y from "yjs";
import {decodeNoteUpdate} from "./note-outbox.mjs";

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

export async function sharedNote({base, token, sessionId, itemId, title, outbox, editable, editor, status, signal, changed}) {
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
  let socket, timer, retrySave, collecting, saving = false;
  const unsaved = [];

  function message(text) { if (!signal.aborted) status.textContent = text; }
  function apply(update) {
    const start = Y.createRelativePositionFromTypeIndex(body, editor.selectionStart, -1);
    const end = Y.createRelativePositionFromTypeIndex(body, editor.selectionEnd, -1);
    Y.applyUpdate(doc, update, "remote");
    const value = body.toString();
    if (value === editor.value) return;
    const resolve = position => Y.createAbsolutePositionFromRelativePosition(position, doc)?.index ?? 0;
    editor.value = value;
    editor.setSelectionRange(resolve(start), resolve(end));
  }

  doc.on("update", (update, origin) => { if (origin === "edit") collecting.push(update); });
  function persist() {
    if (saving || !unsaved.length) return;
    clearTimeout(retrySave);
    saving = true;
    const batch = unsaved.slice();
    void outbox.stage(itemId, title, batch).then(() => {
      unsaved.splice(0, batch.length);
      saving = false;
      if (!unsaved.length && !signal.aborted) {
        delete status.dataset.saving;
        message("Saved on this device");
      }
      changed();
      persist();
    }, () => {
      saving = false;
      message("Device storage unavailable. Keep this note open.");
      if (!signal.aborted) retrySave = setTimeout(persist, 2000);
    });
  }
  function input() {
    collecting = [];
    editText(doc, body, editor.value);
    const updates = collecting;
    collecting = null;
    if (!updates.length) return;
    unsaved.push(...updates);
    status.dataset.saving = "true";
    message("Saving on this device…");
    persist();
  }
  if (editable) editor.addEventListener("input", input);
  let retry = 1200;
  function connect() {
    if (signal.aborted) return;
    let checkpoint, revision, firstSnapshot = true;
    socket = new WebSocket(url);
    socket.onopen = () => socket.send(JSON.stringify({type: "auth", token, sessionId, deltas: true}));
    socket.onmessage = event => {
      if (signal.aborted) return;
      const frame = JSON.parse(event.data);
      let update;
      if (frame.type === "snapshot") {
        update = decodeNoteUpdate(frame.snapshot);
        checkpoint = update;
      } else if (frame.type === "delta") {
        if (!checkpoint || frame.baseRevision !== revision) { socket.close(); return; }
        update = decodeNoteUpdate(frame.update);
        checkpoint = Y.mergeUpdates([checkpoint, update]);
      } else return;
      revision = frame.revision;
      apply(update);
      editor.disabled = !editable;
      if (firstSnapshot) {
        firstSnapshot = false;
        retry = 1200;
        if (!unsaved.length) message("Connected");
      }
      void outbox.saveSnapshot(itemId, checkpoint, revision).catch(() => message("Device storage unavailable. Keep this note open."));
    };
    socket.onclose = event => {
      if (signal.aborted) return;
      if (event.code === 1008) { message("Sync rejected. Local edits are retained."); return; }
      message("Offline · saved edits stay on this device");
      timer = setTimeout(connect, retry + Math.random() * (retry / 4));
      retry = Math.min(retry * 2, 5000);
    };
  }
  message("Connecting…");
  signal.addEventListener("abort", () => {
    clearTimeout(timer);
    clearTimeout(retrySave);
    editor.removeEventListener("input", input);
    if (socket?.readyState === WebSocket.CONNECTING) socket.onopen = () => socket.close();
    else socket?.close();
    doc.destroy();
  }, {once: true});
  connect();
  if (migrated || updates.length) changed();
}
