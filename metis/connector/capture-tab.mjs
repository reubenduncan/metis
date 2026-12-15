import {pageReference} from "./extract.mjs";
import {request} from "./connection.mjs";
import {extension} from "./browser-api.mjs";
import {captureDestination, queueCapture} from "./capture-queue.mjs";
import {maxPdfBytes, pdfFilename, preparePdfAttachment} from "./pdf-file.mjs";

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
  return tail && /\.pdf$/i.test(tail) ? tail : title + ".pdf";
}

async function captureDetails(tab, page, direct, extracted) {
  const details = {reference: extracted.reference, pdfUnavailable: Boolean(extracted.pdf || extracted.pdfAdvertised)};
  if (!details.pdfUnavailable) return details;
  let pdf;
  try { if (extracted.pdf) pdf = new URL(extracted.pdf); } catch {}
  // Use the full source URLs for matching and show only the page's origin and path.
  const urls = [page.href, pdf?.href].map(url => url?.split("#", 1)[0]);
  const fingerprint = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(urls)));
  details.recoverySource = {page: page.origin + page.pathname, key: btoa(String.fromCharCode(...new Uint8Array(fingerprint)))};
  if (!pdf) return details;
  details.pdfNameHint = pdfFilename(pdfName(pdf, extracted.pdfTitle ?? extracted.reference.title));
  if (pdf.origin !== page.origin || pdf.username || pdf.password ||
      !(pdf.protocol === "https:" || ["127.0.0.1", "localhost", "[::1]"].includes(pdf.hostname))) return details;
  details.downloadPdf = async () => preparePdfAttachment(await downloadPdf(tab, pdf, direct), details.pdfNameHint);
  return details;
}

export async function captureTab(tab, config) {
  const target = await captureDestination(config);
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
  const {downloadPdf: fetchPdf, ...metadata} = await captureDetails(tab, page, direct, extracted);
  const draft = {scope: target.scope, id: crypto.randomUUID(), createdAt: Date.now(), ...metadata};
  if (config.zoteroTranslation !== true || direct || page.protocol !== "https:" || extracted.extractor === "arxiv") {
    return queueCapture(draft, {downloadPdf: fetchPdf});
  }
  return queueCapture(draft, {
    downloadPdf: fetchPdf,
    async translate() {
      try {
        const {result: translated} = await request(target, "/capture/translate", {method: "POST",
          headers: {"content-type": "application/json"}, body: JSON.stringify({url: page.origin + page.pathname + page.search})}, 7000);
        if (!translated) return;
        const reference = translated.reference.type === "webpage"
          ? {...translated.reference, ...extracted.reference}
          : {...extracted.reference, ...translated.reference};
        return await captureDetails(tab, page, direct, {...extracted, reference, pdf: extracted.pdf ?? translated.pdf});
      } catch { /* The queued page metadata remains usable during a translator outage. */ }
    }
  });
}
