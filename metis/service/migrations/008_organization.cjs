exports.up = async db => {
  if (!(await db.schema.hasTable("metis_collections"))) {
    await db.schema.createTable("metis_collections", table => {
      table.uuid("library").notNullable().references("id").inTable("metis_libraries");
      table.uuid("id").notNullable();
      table.text("name").notNullable();
      table.uuid("parent");
      table.integer("revision").notNullable();
      table.boolean("deleted").notNullable().defaultTo(false);
      table.primary(["library", "id"]);
      table.index(["library", "parent"]);
    });
  }
  if (!(await db.schema.hasTable("metis_collection_items"))) {
    await db.schema.createTable("metis_collection_items", table => {
      table.uuid("library").notNullable();
      table.uuid("id").notNullable();
      table.uuid("collection").notNullable();
      table.uuid("item").notNullable();
      table.primary(["library", "id"]);
      table.unique(["library", "collection", "item"]);
      table.foreign(["library", "item"]).references(["library", "id"]).inTable("metis_items").onDelete("CASCADE");
      table.foreign(["library", "collection"]).references(["library", "id"]).inTable("metis_collections").onDelete("CASCADE");
    });
  }
  if (!(await db.schema.hasTable("metis_item_tags"))) {
    await db.schema.createTable("metis_item_tags", table => {
      table.uuid("library").notNullable();
      table.uuid("item").notNullable();
      table.string("digest", 64).notNullable();
      table.text("label").notNullable();
      table.primary(["library", "item", "digest"]);
      table.index(["library", "digest"]);
      table.foreign(["library", "item"]).references(["library", "id"]).inTable("metis_items").onDelete("CASCADE");
    });
  }
  const {tagRows} = await import("../tags.mjs");
  let last;
  for (;;) {
    const items = db("metis_items").select("library", "id", "payload").orderBy(["library", "id"]).limit(100);
    if (last) items.where(q => q.where("library", ">", last.library)
      .orWhere(inner => inner.where("library", last.library).where("id", ">", last.id)));
    const rows = await items;
    if (!rows.length) break;
    const tags = rows.flatMap(({library, id, payload}) => tagRows(library, id, JSON.parse(payload).tags));
    if (tags.length) await db("metis_item_tags").insert(tags).onConflict(["library", "item", "digest"]).merge(["label"]);
    last = rows.at(-1);
  }
};

exports.down = async db => {
  await db.schema.dropTableIfExists("metis_item_tags");
  await db.schema.dropTableIfExists("metis_collection_items");
  await db.schema.dropTableIfExists("metis_collections");
};
