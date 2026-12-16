export const maxPdfBytes = 32 * 1024 * 1024;

export function pdfFilename(name) {
  const stem = name?.replace(/\.pdf$/i, "").normalize("NFC").replace(/[\p{Cc}\p{Cf}/\\]/gu, " ").trim();
  // Keep complete Unicode code points when encoding the filename header.
  return Array.from(stem || "attachment").slice(0, 175).join("") + ".pdf";
}

export async function preparePdfAttachment(data, name = data.name) {
  const downloaded = data instanceof Uint8Array;
  const size = downloaded ? data.byteLength : data.size;
  if (size > maxPdfBytes) throw new Error("Choose a PDF of at most 32 MiB.");
  const prefix = downloaded ? new TextDecoder().decode(data.subarray(0, 1024)) : await data.slice(0, 1024).text();
  if (!prefix.includes("%PDF-")) throw new Error("Choose a valid PDF file.");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", downloaded ? data : await data.arrayBuffer()));
  const sha256 = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  const blob = downloaded ? new Blob([data], {type: "application/pdf"}) : data.slice(0, size, "application/pdf");
  return {key: crypto.randomUUID(), sha256, name: pdfFilename(name), data: blob};
}
