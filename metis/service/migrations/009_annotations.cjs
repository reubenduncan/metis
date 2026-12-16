exports.up = async db => {
  if (await db.schema.hasTable("metis_annotations")) return;
  await db.schema.createTable("metis_annotations", table => {
    table.uuid("library").notNullable();
    table.uuid("id").notNullable();
    table.uuid("item").notNullable();
    table.string("attachment", 64).notNullable();
    table.integer("page").notNullable();
    table.integer("revision").notNullable();
    table.text("payload", "longtext").notNullable();
    table.boolean("deleted").notNullable().defaultTo(false);
    table.primary(["library", "id"]);
    table.index(["library", "item", "attachment", "page", "id"], "metis_annotation_page");
    table.foreign(["library", "item"]).references(["library", "id"]).inTable("metis_items").onDelete("CASCADE");
  });
};

exports.down = db => db.schema.dropTableIfExists("metis_annotations");
