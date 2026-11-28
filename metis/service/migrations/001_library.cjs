exports.up = async function (db) {
  // Each step is restartable after MySQL's implicit DDL commits.
  if (!(await db.schema.hasTable("metis_libraries"))) {
    await db.schema.createTable("metis_libraries", table => {
      table.uuid("id").primary();
      table.bigInteger("cursor").notNullable().defaultTo(0);
    });
  }
  if (!(await db.schema.hasTable("metis_items"))) {
    await db.schema.createTable("metis_items", table => {
      table.uuid("library").notNullable().references("id").inTable("metis_libraries");
      table.uuid("id").notNullable();
      table.integer("revision").notNullable();
      table.text("payload", "longtext").notNullable();
      table.primary(["library", "id"]);
    });
  }
  if (!(await db.schema.hasTable("metis_changes"))) {
    await db.schema.createTable("metis_changes", table => {
      table.uuid("library").notNullable().references("id").inTable("metis_libraries");
      table.bigInteger("cursor").notNullable();
      table.uuid("request_id").notNullable();
      table.string("digest", 64).notNullable();
      table.text("result", "longtext").notNullable();
      table.primary(["library", "cursor"]);
      table.unique(["library", "request_id"]);
    });
  }
};

exports.down = async function (db) {
  await db.schema.dropTableIfExists("metis_changes");
  await db.schema.dropTableIfExists("metis_items");
  await db.schema.dropTableIfExists("metis_libraries");
};
