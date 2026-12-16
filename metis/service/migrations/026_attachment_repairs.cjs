exports.up = async db => {
  if (await db.schema.hasTable("metis_attachment_repairs")) return;
  await db.schema.createTable("metis_attachment_repairs", table => {
    table.uuid("library").notNullable().references("id").inTable("metis_libraries").onDelete("CASCADE");
    table.string("digest", 64).notNullable();
    table.uuid("generation").notNullable();
    table.uuid("lease");
    table.bigInteger("lease_until").notNullable().defaultTo(0);
    table.bigInteger("retry_at").notNullable().defaultTo(0);
    table.integer("attempts").notNullable().defaultTo(0);
    table.primary(["library", "digest"]);
    table.index(["retry_at", "library"]);
  });
};
exports.down = db => db.schema.dropTableIfExists("metis_attachment_repairs");
