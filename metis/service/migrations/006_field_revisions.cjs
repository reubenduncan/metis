exports.up = async db => {
  if (!(await db.schema.hasColumn("metis_items", "field_revisions"))) {
    await db.schema.alterTable("metis_items", table => table.text("field_revisions", "longtext"));
  }
};
exports.down = async db => {
  await db.schema.alterTable("metis_items", table => table.dropColumn("field_revisions"));
};
