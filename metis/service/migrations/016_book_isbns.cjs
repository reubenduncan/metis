exports.up = async db => {
  if (!await db.schema.hasTable("metis_item_isbns")) {
    await db.schema.createTable("metis_item_isbns", table => {
      table.uuid("library").notNullable();
      table.uuid("item").notNullable();
      table.string("isbn", 13).notNullable();
      table.primary(["library", "item", "isbn"]);
      table.index(["library", "isbn", "item"]);
      table.foreign(["library", "item"]).references(["library", "id"]).inTable("metis_items").onDelete("CASCADE");
    });
  }
  const {isbnRows, insertIsbns} = await import("../isbns.mjs");
  let last;
  for (;;) {
    const next = await db.transaction(async tx => {
      const query = tx("metis_items").select("library", "id", "payload").orderBy(["library", "id"]).limit(32).forUpdate();
      if (last) query.whereRaw("(library, id) > (?, ?)", [last.library, last.id]);
      const rows = await query;
      if (!rows.length) return null;
      await tx("metis_item_isbns").whereIn(["library", "item"], rows.map(row => [row.library, row.id])).delete();
      await insertIsbns(tx, rows.flatMap(row => isbnRows(row.library, row.id, JSON.parse(row.payload))));
      const {library, id} = rows.at(-1);
      return {library, id};
    });
    if (!next) break;
    last = next;
  }
};

// MySQL commits DDL implicitly. Each backfill batch can be repeated.
exports.config = {transaction: false};

exports.down = async db => db.schema.dropTableIfExists("metis_item_isbns");
