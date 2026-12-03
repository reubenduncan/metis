function isbn13Check(prefix) {
  const sum = [...prefix].reduce((total, digit, index) => total + Number(digit) * (index % 2 ? 3 : 1), 0);
  return (10 - sum % 10) % 10;
}

function canonicalIsbn(value) {
  const number = value.replace(/[\s\p{Pd}]/gu, "").toUpperCase();
  if (/^(?:978\d|979[1-9])\d{9}$/.test(number)) {
    return isbn13Check(number.slice(0, -1)) === Number(number.at(-1)) ? number : null;
  }
  if (!/^\d{9}[\dX]$/.test(number)) return null;
  const sum = [...number].reduce((total, digit, index) => total + (digit === "X" ? 10 : Number(digit)) * (10 - index), 0);
  if (sum % 11 !== 0) return null;
  const prefix = "978" + number.slice(0, -1);
  return prefix + isbn13Check(prefix);
}

const isbnLabel = /\bISBN(?:[\p{Pd} ]?1[03])?\b\s*:?\s*/giu;

export function singleIsbn(value) {
  return canonicalIsbn(value.replace(isbnLabel, ""));
}

export function isbns(value) {
  if (typeof value !== "string") return [];
  const numbers = new Set();
  const entries = value.replace(isbnLabel, "\n").split(/[;,/|\r\n]/);
  for (const entry of entries) {
    if (/\b(?:invalid|cancell?ed)\b/i.test(entry)) continue;
    for (const field of entry.split(/\([^()]*\)/)) {
      const whole = canonicalIsbn(field);
      if (whole) numbers.add(whole);
      else for (const token of field.trim().split(/\s+/)) {
        const value = canonicalIsbn(token);
        if (value) numbers.add(value);
      }
    }
  }
  return [...numbers];
}

export function bookIsbns(item) {
  // A chapter can carry the ISBN of its containing book.
  return item.type === "book" ? isbns(item.ISBN) : [];
}

export function isbnRows(library, item, data) {
  return bookIsbns(data).map(isbn => ({library, item, isbn}));
}

export async function insertIsbns(tx, rows) {
  for (let offset = 0; offset < rows.length; offset += 250) {
    await tx("metis_item_isbns").insert(rows.slice(offset, offset + 250));
  }
}
