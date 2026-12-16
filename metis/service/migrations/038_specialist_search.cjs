async function reindex(db, specialist) {
  const {specialistSearchFields, insertReferenceTerms, referenceTermRows} = await import("../reference-search.mjs");
  const postgres = db.client.config.client === "pg";
  const candidate = '"(' + specialistSearchFields.join("|") + ')"[[:space:]]*:';
  const matches = db.raw(postgres ? "(payload ~ ?) as contains_specialist" : "(payload regexp ?) as contains_specialist", [candidate]);
  let last;
  for (;;) {
    // Page by the primary key before filtering candidates. A selective SQL
    // filter on each page can make the planner repeatedly scan the shard.
    const query = db("metis_items").select("library", "id", matches).orderBy(["library", "id"]).limit(2048);
    if (last) {
      if (postgres) query.whereRaw("(library, id) > (?, ?)", [last.library, last.id]);
      else query.where(withinRange => withinRange.where("library", ">", last.library)
        .orWhere(sameLibrary => sameLibrary.where("library", last.library).where("id", ">", last.id)));
    }
    const page = await query;
    if (!page.length) break;
    const keys = page.filter(row => Number(row.contains_specialist) === 1).map(({library, id}) => [library, id]);
    for (let offset = 0; offset < keys.length; offset += 32) {
      await db.transaction(async tx => {
        const rows = await tx("metis_items").whereIn(["library", "id"], keys.slice(offset, offset + 32))
          .select("library", "id", "payload").orderBy(["library", "id"]).forUpdate();
        const affected = rows.map(({library, id, payload}) => ({library, id, data: JSON.parse(payload)}))
          .filter(({data}) => specialistSearchFields.some(field => Object.hasOwn(data, field)));
        if (!affected.length) return;
        await tx("metis_reference_terms").whereIn(["library", "item"], affected.map(({library, id}) => [library, id])).delete();
        await insertReferenceTerms(tx,
          affected.flatMap(({library, id, data}) => referenceTermRows(library, id, data, {specialist})));
      });
    }
    last = page.at(-1);
  }
}

// Each batch updates only derived metadata and can be replayed after interruption.
exports.config = {transaction: false};
exports.up = db => reindex(db, true);
exports.down = db => reindex(db, false);
