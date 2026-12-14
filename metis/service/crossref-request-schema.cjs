exports.createCrossrefRequestTable = async (db, name) => {
  if (!await db.schema.hasTable(name)) {
    await db.schema.createTable(name, table => {
      table.string("id", 12).primary();
      table.uuid("lease").nullable();
      for (const column of ["lease_until", "next_query_ms", "next_doi_ms", "cooldown_until"]) {
        table.bigInteger(column).notNullable().defaultTo(0);
      }
    });
  }
  await db(name).insert({id: "crossref"}).onConflict("id").ignore();
};
