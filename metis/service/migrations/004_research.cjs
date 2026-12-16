exports.up = async db => {
  if (await db.schema.hasTable("metis_jobs")) return;
  await db.schema.createTable("metis_jobs", table => {
    table.uuid("library").notNullable().references("id").inTable("metis_libraries");
    table.uuid("id").notNullable();
    table.string("digest", 64).notNullable();
    table.string("state", 16).notNullable();
    table.bigInteger("created_ms").notNullable();
    table.uuid("lease");
    table.bigInteger("lease_until").notNullable().defaultTo(0);
    table.integer("attempts").notNullable().defaultTo(0);
    table.text("input", "longtext").notNullable();
    table.text("output", "longtext");
    table.string("error", 255);
    table.primary(["library", "id"]);
    table.index(["library", "state", "lease_until"]);
  });
};
exports.down = db => db.schema.dropTableIfExists("metis_jobs");
