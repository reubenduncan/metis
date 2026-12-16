exports.up = async function (db) {
  if (await db.schema.hasTable("metis_notes")) return;
  await db.schema.createTable("metis_notes", table => {
    table.uuid("library").notNullable().references("id").inTable("metis_libraries");
    table.uuid("id").notNullable();
    table.integer("revision").notNullable();
    table.text("snapshot", "longtext").notNullable();
    table.primary(["library", "id"]);
  });
};

exports.down = async function (db) {
  await db.schema.dropTableIfExists("metis_notes");
};
