import {ApiError} from "./errors.mjs";

export function libraryRow(db, id) {
  return db("metis_libraries").where({id});
}

export async function lockWritableLibrary(tx, id) {
  const row = await libraryRow(tx, id).forUpdate().first("cursor", "write_fence");
  if (!row || row.write_fence) throw new ApiError(503, "Library writes are temporarily unavailable at this location");
  return row;
}
