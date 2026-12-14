exports.createArxivRequestTable = async (db, name) => {
  if (!await db.schema.hasTable(name)) {
    await db.schema.createTable(name, table => {
      table.string("id", 12).primary();
      table.uuid("lease").nullable();
      table.bigInteger("lease_until").notNullable().defaultTo(0);
      table.bigInteger("next_ms").notNullable().defaultTo(0);
    });
  }
  await db(name).insert({id: "arxiv"}).onConflict("id").ignore();
};
