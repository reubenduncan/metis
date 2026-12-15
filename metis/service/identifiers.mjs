import {createHash} from "node:crypto";
import {cslItemTypes} from "../citations/bibliography.mjs";
import {normalizedDoi} from "../citations/doi.mjs";
import {normalizedUrl} from "../citations/url.mjs";
import {insertIsbns, isbnRows} from "./isbns.mjs";
export {normalizedDoi, normalizedUrl};

const generalTypes = ["webpage", "document"];
const articleTypes = ["article-journal", "article-magazine", "article-newspaper", "paper-conference"];

export function relatedReferenceTypes(type) {
  if (generalTypes.includes(type)) return cslItemTypes.filter(candidate => candidate !== type);
  if (type === "article") return [...generalTypes, ...articleTypes];
  return articleTypes.includes(type) ? [...generalTypes, "article"] : generalTypes;
}

export function uuidFromText(namespace, text) {
  const digest = createHash("sha256").update(namespace + "\0").update(text).digest();
  digest[6] = (digest[6] & 0x0f) | 0x80;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  return [[0, 4], [4, 6], [6, 8], [8, 10], [10, 16]].map(([start, end]) => digest.toString("hex", start, end)).join("-");
}

export function identifiers(data) {
  const values = {doi: normalizedDoi(data.DOI), url: normalizedUrl(data.URL)};
  return Object.entries(values).filter(([, value]) => value)
    .map(([kind, value]) => ({kind, digest: createHash("sha256").update(value).digest("hex")}));
}

export function referenceTypeValue(db, column) {
  return db.raw(db.client.config.client === "pg" ? "(cast(?? as json) ->> 'type') collate \"C\""
    : "cast(json_unquote(json_extract(??, '$.type')) as binary)", [column]);
}

export function referenceIdentifierMatches(tx, library, {kind, digest}) {
  return tx("metis_item_identifiers as identifiers")
    .join("metis_items as items", join => join.on("items.library", "identifiers.library").on("items.id", "identifiers.item"))
    .where({"identifiers.library": library, "identifiers.kind": kind, "identifiers.digest": digest});
}

export async function indexItem(tx, library, item, data, {previous, replace = false} = {}) {
  if (!previous || replace || previous.DOI !== data.DOI || previous.URL !== data.URL) {
    if (previous || replace) await tx("metis_item_identifiers").where({library, item}).delete();
    const keys = identifiers(data);
    if (keys.length) await tx("metis_item_identifiers").insert(keys.map(key => ({library, item, ...key})));
  }
  if (!previous || replace || previous.ISBN !== data.ISBN || previous.type !== data.type) {
    if (previous || replace) await tx("metis_item_isbns").where({library, item}).delete();
    await insertIsbns(tx, isbnRows(library, item, data));
  }
}
