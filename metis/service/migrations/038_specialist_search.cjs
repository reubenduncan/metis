async function reindex(db, specialist) {
  const {specialistSearchFields, insertReferenceTerms, referenceTermRows} = await import("../reference-search.mjs");
  const postgres = db.client.config.client === "pg";
  const candidate = '"(' + specialistSearchFields.join("|") + ')"[[:space:]]*:';
  let last;
  for (;;) {
    const next = await db.transaction(async tx => {
      const query = tx("metis_items").whereRaw(postgres ? "payload ~ ?" : "payload regexp ?", [candidate])
        .select("library", "id", "payload").orderBy(["library", "id"]).limit(32).forUpdate();
      if (last) {
        if (postgres) query.whereRaw("(library, id) > (?, ?)", [last.library, last.id]);
        else query.where(withinRange => withinRange.where("library", ">", last.library)
          .orWhere(sameLibrary => sameLibrary.where("library", last.library).where("id", ">", last.id)));
      }
      const rows = await query;
      if (!rows.length) return null;
      const affected = rows.map(({library, id, payload}) => ({library, id, data: JSON.parse(payload)}))
        .filter(({data}) => specialistSearchFields.some(field => Object.hasOwn(data, field)));
      if (affected.length) {
        await tx("metis_reference_terms").whereIn(["library", "item"], affected.map(({library, id}) => [library, id])).delete();
        await insertReferenceTerms(tx,
          affected.flatMap(({library, id, data}) => referenceTermRows(library, id, data, {specialist})));
      }
      const {library, id} = rows.at(-1);
      return {library, id};
    });
    if (!next) break;
    last = next;
  }
}

// Each batch updates only derived metadata and can be replayed after interruption.
exports.config = {transaction: false};
exports.up = db => reindex(db, true);
exports.down = db => reindex(db, false);
