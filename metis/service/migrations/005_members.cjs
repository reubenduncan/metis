exports.up = async db => {
  if (!(await db.schema.hasTable("metis_members"))) {
    await db.schema.createTable("metis_members", table => {
      table.uuid("library").notNullable().references("id").inTable("metis_libraries");
      table.uuid("id").notNullable();
      table.string("name", 120).notNullable();
      table.string("role", 16).notNullable();
      table.string("digest", 64).notNullable();
      table.bigInteger("created_ms").notNullable();
      table.bigInteger("expires_ms");
      table.bigInteger("revoked_ms");
      table.primary(["library", "id"]);
      table.unique(["library", "digest"]);
    });
  }
  if (!(await db.schema.hasColumn("metis_changes", "actor"))) {
    await db.schema.alterTable("metis_changes", table => table.string("actor", 36));
  }
};

exports.down = async db => {
  await db.schema.alterTable("metis_changes", table => table.dropColumn("actor"));
  await db.schema.dropTableIfExists("metis_members");
};
