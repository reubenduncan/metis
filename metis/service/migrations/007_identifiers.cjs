exports.up = async db => {
  if (!(await db.schema.hasTable("metis_item_identifiers"))) {
    await db.schema.createTable("metis_item_identifiers", table => {
      table.uuid("library").notNullable();
      table.uuid("item").notNullable();
      table.string("kind", 8).notNullable();
      table.string("digest", 64).notNullable();
      table.primary(["library", "item", "kind"]);
      table.index(["library", "kind", "digest"]);
      table.foreign(["library", "item"]).references(["library", "id"]).inTable("metis_items").onDelete("CASCADE");
    });
  }
  const {identifiers} = await import("../identifiers.mjs");
  let last;
  for (;;) {
    const items = db("metis_items").select("library", "id", "payload")
      .orderBy(["library", "id"]).limit(500);
    if (last) {
      items.where(q => q.where("library", ">", last.library)
        .orWhere(inner => inner.where("library", last.library).where("id", ">", last.id)));
    }
    const rows = await items;
    if (!rows.length) break;
    const keys = rows.flatMap(row => identifiers(JSON.parse(row.payload))
      .map(key => ({library: row.library, item: row.id, ...key})));
    if (keys.length) await db("metis_item_identifiers").insert(keys)
      .onConflict(["library", "item", "kind"]).merge(["digest"]);
    last = rows.at(-1);
  }
};

exports.down = async db => {
  await db.schema.dropTableIfExists("metis_item_identifiers");
};
