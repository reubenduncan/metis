exports.up = async db => {
  if (!await db.schema.hasTable("metis_zotero_links")) {
    await db.schema.createTable("metis_zotero_links", table => {
      table.uuid("library").notNullable();
      table.uuid("item").notNullable();
      table.string("binding", 64).notNullable();
      table.string("fingerprint", 64).notNullable();
      table.string("attachment", 64);
      table.uuid("annotation");
      table.primary(["library", "item", "binding"]);
      table.index(["library", "fingerprint", "item"]);
      table.foreign(["library", "item"]).references(["library", "id"]).inTable("metis_items").onDelete("CASCADE");
    });
  }
  const {reindexZoteroBatch} = await import("../zotero-links.mjs");
  let last;
  for (;;) {
    const next = await db.transaction(async tx => {
      const indexed = tx("metis_zotero_links").whereColumn("library", "metis_items.library").whereColumn("item", "metis_items.id").select("item");
      const query = tx("metis_items").where(candidate => candidate.where("payload", "like", '%"zotero"%')
        .orWhere("payload", "like", '%"zoteroLinks"%').orWhereExists(indexed))
        .select("library", "id", "payload").orderBy(["library", "id"]).limit(32).forUpdate();
      if (last) query.whereRaw("(library, id) > (?, ?)", [last.library, last.id]);
      const rows = await query;
      if (!rows.length) return null;
      await reindexZoteroBatch(tx, rows);
      const {library, id} = rows.at(-1);
      return {library, id};
    });
    if (!next) break;
    last = next;
  }
};

// Keep backfill batches repeatable on engines that commit DDL immediately.
exports.config = {transaction: false};
exports.down = async db => db.schema.dropTableIfExists("metis_zotero_links");
