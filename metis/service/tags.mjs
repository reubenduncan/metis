import {createHash} from "node:crypto";
import {ApiError} from "./errors.mjs";

export function tagLabel(label) {
  const value = typeof label === "string" ? label.normalize("NFC").trim() : "";
  if (!value || value.length > 150 || /[\p{Cc}]/u.test(value)) throw new ApiError(400, "Tag labels must contain 1 to 150 characters");
  return value;
}

export function tagDigest(label) {
  return createHash("sha256").update(tagLabel(label).toLowerCase().normalize("NFC")).digest("hex");
}

export function tagRows(library, item, tags, {strict = false} = {}) {
  if (!Array.isArray(tags) || tags.length > 200) {
    if (strict) throw new ApiError(400, "Tags must be a list of at most 200 labels");
    return [];
  }
  const rows = new Map();
  for (const value of tags) {
    try {
      const label = tagLabel(value);
      const digest = tagDigest(label);
      if (!rows.has(digest)) rows.set(digest, {library, item, digest, label});
    } catch (error) {
      if (strict) throw error;
      // Historical records may contain client-specific data under this field.
    }
  }
  return [...rows.values()];
}

export async function listTags(db, library, after) {
  const query = db("metis_item_tags").where({library});
  if (after) {
    if (!/^[a-f0-9]{64}$/.test(after)) throw new ApiError(400, "Invalid tag cursor");
    query.where("digest", ">", after);
  }
  const rows = await query.select("digest").min("label as label").groupBy("digest").orderBy("digest").limit(101);
  return {tags: rows.slice(0, 100).map(row => row.label), next: rows.length === 101 ? rows[99].digest : null};
}
