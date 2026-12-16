exports.up = async db => {
  if (await db.schema.hasTable("metis_presence")) return;
  await db.schema.createTable("metis_presence", table => {
    table.uuid("library").notNullable().references("id").inTable("metis_libraries").onDelete("CASCADE");
    table.uuid("session").notNullable();
    table.uuid("item").notNullable();
    table.uuid("member");
    table.timestamp("expires_at").notNullable();
    table.primary(["library", "session"]);
    table.index(["library", "item", "expires_at"]);
    table.index(["expires_at"]);
  });
};

exports.down = db => db.schema.dropTableIfExists("metis_presence");
