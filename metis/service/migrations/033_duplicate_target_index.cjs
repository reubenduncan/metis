const index = "metis_items_duplicate_target";

exports.up = async db => {
  try { await db.schema.alterTable("metis_items", table => table.index(["library", "duplicate_of"], index)); }
  catch (error) {
    if (db.client.config.client !== "mysql2" || error.code !== "ER_DUP_KEYNAME") throw error;
  }
};

exports.down = db => db.schema.alterTable("metis_items", table => table.dropIndex(["library", "duplicate_of"], index));
