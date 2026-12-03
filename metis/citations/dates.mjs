export const dateFields = ["issued", "accessed", "original-date"];

export function dateText(value, separator = " / ") {
  if (typeof value?.literal === "string") return value.literal;
  if (Array.isArray(value?.["date-parts"])) {
    return value["date-parts"].map(parts => Array.isArray(parts) ? parts.map((part, index) => {
      const width = index === 0 ? 4 : 2;
      return (part < 0 ? "-" : "") + String(Math.abs(part)).padStart(width, "0");
    }).join("-") : "").join(separator);
  }
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}
