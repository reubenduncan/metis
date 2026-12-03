exports.up = async db => {
  const {referenceTermBytes, referenceTermRows, insertReferenceTerms} = await import("../reference-search.mjs");
  if (!await db.schema.hasTable("metis_reference_terms")) {
    await db.schema.createTable("metis_reference_terms", table => {
      table.uuid("library").notNullable();
      table.uuid("item").notNullable();
      table.binary("term", referenceTermBytes).notNullable();
      table.primary(["library", "term", "item"]);
      table.index(["library", "item"]);
      table.foreign(["library", "item"]).references(["library", "id"]).inTable("metis_items").onDelete("CASCADE");
    });
  }
  let last;
  for (;;) {
    const next = await db.transaction(async tx => {
      const query = tx("metis_items").select("library", "id", "payload").orderBy(["library", "id"]).limit(32).forUpdate();
      if (last) query.whereRaw("(library, id) > (?, ?)", [last.library, last.id]);
      const rows = await query;
      if (!rows.length) return null;
      await tx("metis_reference_terms").whereIn(["library", "item"], rows.map(row => [row.library, row.id])).delete();
      await insertReferenceTerms(tx, rows.flatMap(row => referenceTermRows(row.library, row.id, JSON.parse(row.payload))));
      const {library, id} = rows.at(-1);
      return {library, id};
    });
    if (!next) break;
    last = next;
  }
};

// Keep backfill batches independently retryable on engines that commit DDL immediately.
exports.config = {transaction: false};

exports.down = async db => db.schema.dropTableIfExists("metis_reference_terms");
