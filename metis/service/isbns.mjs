import {bookIsbns} from "../citations/isbns.mjs";
export {bookIsbns, isbns, singleIsbn} from "../citations/isbns.mjs";

export function compatibleIsbns(incoming, existing) {
  return !incoming.length || !existing.length || incoming.some(value => existing.includes(value));
}

export function isbnRows(library, item, data) {
  return bookIsbns(data).map(isbn => ({library, item, isbn}));
}

export async function insertIsbns(tx, rows) {
  for (let offset = 0; offset < rows.length; offset += 250) {
    await tx("metis_item_isbns").insert(rows.slice(offset, offset + 250));
  }
}
