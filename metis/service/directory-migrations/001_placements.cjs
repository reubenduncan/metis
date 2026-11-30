exports.up = async db => {
  if (await db.schema.hasTable("metis_library_placements")) return;
  await db.schema.createTable("metis_library_placements", table => {
    table.uuid("id").primary();
    table.string("shard", 80).notNullable();
    table.string("owner_digest", 64).notNullable().unique();
    table.string("state", 16).notNullable();
  });
};

exports.down = db => db.schema.dropTableIfExists("metis_library_placements");
