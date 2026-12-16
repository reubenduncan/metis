exports.up = async db => {
  if (!await db.schema.hasColumn("metis_libraries", "provision_id")) {
    await db.schema.alterTable("metis_libraries", table => table.uuid("provision_id").nullable());
  }
};

exports.down = db => db.schema.alterTable("metis_libraries", table => table.dropColumn("provision_id"));
