exports.up = async db => {
  if (db.client.config.client !== "mysql2" || await db.schema.hasTable("metis_live_hints")) return;
  await db.schema.createTable("metis_live_hints", table => {
    table.uuid("library").notNullable().references("id").inTable("metis_libraries").onDelete("CASCADE");
    table.string("kind", 8).notNullable();
    table.bigInteger("version").notNullable();
    table.uuid("note").nullable();
    table.primary(["library", "kind"]);
  });
};

exports.down = async db => {
  if (db.client.config.client === "mysql2") await db.schema.dropTableIfExists("metis_live_hints");
};
