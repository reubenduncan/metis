exports.up = async db => {
  for (const [column, add] of [
    ["tracking_move", table => table.uuid("tracking_move").nullable()],
    ["move_sequence", table => table.bigInteger("move_sequence").notNullable().defaultTo(0)],
    ["move_replayed", table => table.bigInteger("move_replayed").nullable()]
  ]) {
    if (!await db.schema.hasColumn("metis_libraries", column)) {
      await db.schema.alterTable("metis_libraries", add);
    }
  }
  if (!await db.schema.hasTable("metis_move_journal")) {
    await db.schema.createTable("metis_move_journal", table => {
      table.uuid("library").notNullable().references("id").inTable("metis_libraries").onDelete("CASCADE");
      table.bigInteger("sequence").notNullable();
      table.text("records").notNullable();
      table.primary(["library", "sequence"]);
    });
  }
};

exports.down = async db => {
  await db.schema.dropTableIfExists("metis_move_journal");
  await db.schema.alterTable("metis_libraries", table => {
    table.dropColumns("tracking_move", "move_sequence", "move_replayed");
  });
};
