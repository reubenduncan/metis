exports.up = async db => {
  if (await db.schema.hasTable("metis_worker_placements")) return;
  await db.schema.createTable("metis_worker_placements", table => {
    table.uuid("library").primary().references("id").inTable("metis_libraries").onDelete("CASCADE");
    table.string("shard", 80).notNullable();
    table.index(["shard", "library"]);
  });
};

exports.down = db => db.schema.dropTableIfExists("metis_worker_placements");
