exports.up = async db => {
  if (!await db.schema.hasColumn("metis_jobs", "mode")) {
    await db.schema.alterTable("metis_jobs", table => table.string("mode", 16).nullable());
  }
};

exports.down = db => db.schema.alterTable("metis_jobs", table => table.dropColumn("mode"));
