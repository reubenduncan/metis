import {readFile} from "node:fs/promises";

const client = new URL("../client/", import.meta.url);
const pdfjs = new URL("../node_modules/pdfjs-dist/", import.meta.url);
const assets = new Map([
  ["/openapi.yaml", [new URL("../openapi.yaml", import.meta.url), "application/yaml"]],
  ["/events.schema.json", [new URL("../events.schema.json", import.meta.url), "application/schema+json"]],
  ["/", [new URL("index.html", client), "text/html; charset=utf-8"]],
  ["/library.css", [new URL("library.css", client), "text/css"]],
  ["/library.mjs", [new URL("build/library.mjs", client), "text/javascript"]],
  ["/reader.mjs", [new URL("reader.mjs", client), "text/javascript"]],
  ["/pdf-ranges.mjs", [new URL("pdf-ranges.mjs", client), "text/javascript"]],
  ["/pdfjs/pdf.min.mjs", [new URL("legacy/build/pdf.min.mjs", pdfjs), "text/javascript"]],
  ["/pdfjs/pdf.worker.min.mjs", [new URL("legacy/build/pdf.worker.min.mjs", pdfjs), "text/javascript"]]
]);

export async function staticAsset(path, res) {
  let asset = assets.get(path);
  if (!asset && /^\/pdfjs\/(?:cmaps\/[A-Za-z0-9-]+\.bcmap|standard_fonts\/[A-Za-z0-9-]+\.(?:ttf|pfb))$/.test(path)) {
    asset = [new URL(path.slice("/pdfjs/".length), pdfjs), "application/octet-stream"];
  }
  if (!asset) return false;
  let data;
  try { data = await readFile(asset[0]); }
  catch (error) { if (error.code === "ENOENT" && path.startsWith("/pdfjs/")) return false; throw error; }
  res.setHeader("content-security-policy", "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("content-type", asset[1]);
  res.end(data);
  return true;
}
