import {pageReference} from "./extract.mjs";
import {request} from "./connection.mjs";
import {extension} from "./browser-api.mjs";
import {captureDestination, deliverCapture, scheduleCaptureRetry} from "./capture-queue.mjs";
import {stageCapture} from "./capture-store.mjs";

const maxPdfBytes = 32 * 1024 * 1024;

// The browser serializes this function when it runs in the tab. That context can
// fetch its own origin. It only returns the bytes and never receives Metis credentials.
async function publisherPdf(url, limit, inTab) {
  if (inTab && new URL(url).origin !== location.origin) throw new Error("Publisher origin changed");
  const response = await fetch(url, {credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(20000)});
  const media = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (response.status !== 200 || !response.body ||
      !["application/pdf", "application/octet-stream", "binary/octet-stream"].includes(media) ||
      Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new Error("Publisher PDF is unavailable");
  }
  const reader = response.body.getReader();
  const chunks = [];
  const prefix = new Uint8Array(1024);
  let size = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      if (size < prefix.length) prefix.set(value.subarray(0, prefix.length - size), size);
      size += value.byteLength;
      if (size > limit) throw new Error("Publisher PDF exceeds 32 MiB");
      let binary = "";
      for (let offset = 0; offset < value.length; offset += 8192) {
        binary += String.fromCharCode(...value.subarray(offset, offset + 8192));
      }
      chunks.push(btoa(binary));
    }
  } finally { await reader.cancel().catch(() => {}); }
  if (!new TextDecoder().decode(prefix).includes("%PDF-")) throw new Error("Publisher returned a file without a PDF header");
  return {size, chunks};
}

async function downloadPdf(tab, url, direct) {
  const args = [url.href, maxPdfBytes, !direct];
  const payload = direct ? await publisherPdf(...args) : (await extension.scripting.executeScript({
    target: {tabId: tab.id}, func: publisherPdf, args
  }))[0]?.result;
  if (!Number.isSafeInteger(payload?.size) || payload.size < 1 || payload.size > maxPdfBytes ||
      !Array.isArray(payload.chunks)) throw new Error("PDF download did not complete");
  const bytes = new Uint8Array(payload.size);
  let offset = 0;
  for (const chunk of payload.chunks) {
    const binary = atob(chunk);
    if (offset + binary.length > bytes.length) throw new Error("PDF download size changed");
    for (let i = 0; i < binary.length; i++) bytes[offset + i] = binary.charCodeAt(i);
    offset += binary.length;
  }
  if (offset !== bytes.length) throw new Error("PDF download size changed");
  return bytes;
}

function pdfName(url, title) {
  let tail = url.pathname.split("/").at(-1);
  try { tail = decodeURIComponent(tail); } catch {}
  const name = tail && /\.pdf$/i.test(tail) ? tail : title + ".pdf";
  const stem = name.replace(/\.pdf$/i, "").normalize("NFC").replace(/[\p{Cc}\p{Cf}/\\]/gu, " ").trim();
  // Array.from preserves complete Unicode code points when encoding the header.
  return Array.from(stem).slice(0, 175).join("") + ".pdf";
}

export async function captureTab(tab, config) {
  const target = await captureDestination(config);
  const draft = await prepareCapture(tab, target, config.zoteroTranslation === true);
  await scheduleCaptureRetry(Date.now() + 60_000);
  await stageCapture(draft);
  return deliverCapture(draft.scope, draft.id);
}

async function prepareCapture(tab, target, translate) {
  if (!tab?.id || !/^https?:\/\//.test(tab.url ?? "")) throw new Error("Open a web page to save a reference.");
  const page = new URL(tab.url);
  const direct = /\.pdf$/i.test(page.pathname);
  let extracted;
  if (direct) {
    // The built-in PDF viewer restricts script injection.
    extracted = {reference: {title: tab.title?.trim() || page.pathname.split("/").at(-1), type: "report",
      URL: page.origin + page.pathname}, origin: page.origin, pdf: page.href};
  } else {
    const [frame] = await extension.scripting.executeScript({target: {tabId: tab.id}, func: pageReference});
    extracted = frame?.result;
  }
  if (!extracted?.reference?.title || extracted.origin !== page.origin) throw new Error("No reference metadata was found on this page.");
  if (translate && !direct && page.protocol === "https:" && extracted.extractor !== "arxiv") {
    try {
      const {result: translation} = await request(target, "/capture/translate", {method: "POST",
        headers: {"content-type": "application/json"}, body: JSON.stringify({url: page.origin + page.pathname + page.search})}, 7000);
      if (translation) {
        extracted.reference = translation.reference.type === "webpage"
          ? {...translation.reference, ...extracted.reference}
          : {...extracted.reference, ...translation.reference};
        extracted.pdf ??= translation.pdf;
      }
    } catch { /* The page metadata remains usable during a translator outage. */ }
  }
  const draft = {scope: target.scope, id: crypto.randomUUID(), reference: extracted.reference, createdAt: Date.now(),
    pdfUnavailable: Boolean(extracted.pdf || extracted.pdfAdvertised)};
  if (!extracted.pdf) return draft;
  try {
    const pdf = new URL(extracted.pdf);
    if (pdf.origin !== page.origin || pdf.username || pdf.password ||
        !(pdf.protocol === "https:" || ["127.0.0.1", "localhost", "[::1]"].includes(pdf.hostname))) {
      return draft;
    }
    const bytes = await downloadPdf(tab, pdf, direct);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const sha256 = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
    draft.pdf = {key: crypto.randomUUID(), sha256, name: pdfName(pdf, extracted.pdfTitle ?? extracted.reference.title),
      data: new Blob([bytes], {type: "application/pdf"})};
    draft.pdfUnavailable = false;
  } catch { /* A blocked publisher download still leaves a usable reference. */ }
  return draft;
}
