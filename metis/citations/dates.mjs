export const dateFields = ["issued", "accessed", "original-date"];

export function validDateParts(parts) {
  if (!Array.isArray(parts) || parts.length < 1 || parts.length > 3 || !parts.every(Number.isSafeInteger)) return false;
  const [year, month = 1, day = 1] = parts;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1];
}

export function readDate(value) {
  const dates = value.split("/").map(date => {
    const match = /^(-?\d{4,})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(date.trim());
    return match ? match.slice(1).filter(part => part !== undefined).map(Number) : null;
  });
  return dates.length <= 2 && dates.every(validDateParts) ? {"date-parts": dates} : {literal: value};
}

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
