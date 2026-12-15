import {PDFDataRangeTransport} from "/pdfjs/pdf.min.mjs";

export const pdfRangeSize = 128 * 1024;
const retryable = new Set([408, 425, 429, 502, 503, 504]);

class PdfResponseError extends Error {
  constructor(response) {
    const {status} = response;
    super(status === 401 || status === 403 ? "Access to this PDF was denied."
      : status === 404 ? "This PDF is unavailable." : "The PDF request failed (HTTP " + status + ").");
    this.status = status;
    const hint = response.headers.get("retry-after") ?? "";
    const date = /[a-z]/i.test(hint) ? Date.parse(hint) : NaN;
    this.retryAfter = /^\d{1,8}$/.test(hint) ? Number(hint) * 1000
      : Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
  }
}

function pause(ms, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    function stop() { clearTimeout(timer); reject(signal.reason); }
    signal.addEventListener("abort", stop, {once: true});
  });
}

class PdfRanges extends PDFDataRangeTransport {
  #controller = new AbortController();
  #read;

  constructor(length, data, read, signal) {
    super(length, data, true);
    this.#read = read;
    this.signal = AbortSignal.any([signal, this.#controller.signal]);
  }

  async requestDataRange(begin, end) {
    try {
      const {data} = await this.#read(begin, end, this.length, this.signal);
      if (!this.signal.aborted) this.onDataRange(begin, data);
    } catch (error) {
      // PDF.js expects bytes through onDataRange and has no range error callback.
      this.#controller.abort(error);
    }
  }

  abort() { this.#controller.abort(); }
}

export async function openPdfRanges(url, {headers, digest, signal, waiting}) {
  const validator = '"' + digest + '"';

  async function read(begin, end, length, signal) {
    const requestHeaders = new Headers(headers);
    requestHeaders.set("range", "bytes=" + begin + "-" + (end - 1));
    requestHeaders.set("if-range", validator);
    const deadline = performance.now() + 60_000;
    let backoff = 500;
    for (;;) {
      signal.throwIfAborted();
      const attempt = new AbortController();
      const timeOut = () => attempt.abort();
      let timer = setTimeout(timeOut, Math.min(15_000, deadline - performance.now()));
      let response;
      try {
        response = await fetch(url, {headers: requestHeaders, signal: AbortSignal.any([signal, attempt.signal])});
        if (!response.ok) throw new PdfResponseError(response);
        const etag = response.headers.get("etag");
        if (etag && etag !== validator) throw new Error("The PDF server returned a different file.");
        if (response.status === 200 && length === undefined) {
          // An intermediary may ignore the initial Range header and serve the whole PDF.
          clearTimeout(timer);
          timer = setTimeout(timeOut, 120_000);
          const data = new Uint8Array(await response.arrayBuffer());
          return {data, length: data.byteLength};
        }
        const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("content-range") ?? "");
        const total = Number(match?.[3]);
        const last = Math.min(end, total) - 1;
        if (response.status !== 206 || !Number.isSafeInteger(total) || last < begin ||
            Number(match[1]) !== begin || Number(match[2]) !== last || (length !== undefined && total !== length)) {
          throw new Error("The PDF server returned an invalid byte range.");
        }
        const data = new Uint8Array(await response.arrayBuffer());
        if (data.byteLength !== last - begin + 1) throw new TypeError("The PDF download ended early.");
        return {data, length: total};
      } catch (error) {
        if (response?.body && !response.bodyUsed) void response.body.cancel().catch(() => {});
        signal.throwIfAborted();
        const disconnected = attempt.signal.aborted || error instanceof TypeError;
        if (!disconnected && !retryable.has(error.status)) throw error;
        const delay = Math.max(error.retryAfter ?? 0, backoff + Math.random() * backoff / 4);
        if (performance.now() + delay >= deadline) {
          if (disconnected) throw new Error("The PDF connection was interrupted. Reopen the PDF to try again.");
          throw error;
        }
        waiting();
        await pause(delay, signal);
        backoff = Math.min(backoff * 2, 5000);
      } finally { clearTimeout(timer); }
    }
  }

  const {data, length} = await read(0, pdfRangeSize, undefined, signal);
  return data.byteLength === length ? {data} : {range: new PdfRanges(length, data, read, signal)};
}
