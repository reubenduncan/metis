exports.up = async db => {
  if (!await db.schema.hasColumn("metis_library_placements", "move_id")) {
    await db.schema.alterTable("metis_library_placements", table => table.uuid("move_id").nullable());
  }
  if (!await db.schema.hasColumn("metis_library_placements", "move_target")) {
    await db.schema.alterTable("metis_library_placements", table => table.string("move_target", 80).nullable());
  }
};

exports.down = db => db.schema.alterTable("metis_library_placements", table => {
  table.dropColumns("move_id", "move_target");
});
