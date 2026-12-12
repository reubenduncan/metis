exports.up = async db => {
  if (await db.schema.hasColumn("metis_library_placements", "provision_id")) return;
  if (db.client.config.client === "mysql2") {
    return db.raw("ALTER TABLE metis_library_placements ADD COLUMN provision_id CHAR(36) NULL, ADD INDEX metis_placements_shard_id (shard, id)");
  }
  await db.schema.alterTable("metis_library_placements", table => {
    table.uuid("provision_id").nullable();
    table.index(["shard", "id"], "metis_placements_shard_id");
  });
};

exports.down = db => db.schema.alterTable("metis_library_placements", table => {
  table.dropIndex(["shard", "id"], "metis_placements_shard_id");
  table.dropColumn("provision_id");
});
