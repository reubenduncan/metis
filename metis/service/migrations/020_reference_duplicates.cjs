exports.up = async db => {
  if (!(await db.schema.hasColumn("metis_items", "duplicate_of"))) {
    await db.schema.alterTable("metis_items", table => table.uuid("duplicate_of").nullable());
  }
};

exports.down = db => db.schema.alterTable("metis_items", table => table.dropColumn("duplicate_of"));
