export function normalizedDoi(input) {
  if (typeof input !== "string") return null;
  let value = input.trim().replace(/^doi:\s*/i, "");
  if (/^https?:\/\/(?:dx\.)?doi\.org\//i.test(value)) {
    try { value = decodeURIComponent(new URL(value).pathname.slice(1)); }
    catch { return null; }
  }
  return value.length <= 500 && /^10\.\d{4,9}\/[^\s\p{Cc}]+$/u.test(value) ? value.toLowerCase() : null;
}
