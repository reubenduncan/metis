exports.up = async db => {
  if (!await db.schema.hasColumn("metis_items", "trashed")) {
    await db.raw(`ALTER TABLE metis_items ADD COLUMN trashed BOOLEAN NOT NULL DEFAULT FALSE,
      ADD CONSTRAINT metis_items_trash_order UNIQUE (library, trashed, id)`);
  }
};

exports.down = async db => {
  await db.schema.alterTable("metis_items", table => {
    table.dropUnique(["library", "trashed", "id"], "metis_items_trash_order");
    table.dropColumn("trashed");
  });
};
