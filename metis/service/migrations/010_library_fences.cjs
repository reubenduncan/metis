exports.up = async db => {
  for (const column of ["write_fence", "restore_id"]) {
    if (await db.schema.hasColumn("metis_libraries", column)) continue;
    await db.schema.alterTable("metis_libraries", table => table.uuid(column).nullable());
  }
};

exports.down = db => db.schema.alterTable("metis_libraries", table => {
  table.dropColumns("write_fence", "restore_id");
});
