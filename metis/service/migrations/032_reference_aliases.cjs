exports.up = async db => {
  if (db.client.config.client === "mysql2") {
    // Apply the table, index and constraint in a single statement across MySQL's implicit DDL commits.
    await db.raw(`CREATE TABLE IF NOT EXISTS metis_reference_aliases (
      library CHAR(36) NOT NULL,
      id CHAR(36) NOT NULL,
      item CHAR(36) NOT NULL,
      PRIMARY KEY (library, id),
      INDEX metis_reference_alias_target (library, item),
      CONSTRAINT metis_reference_alias_item_fk FOREIGN KEY (library, item) REFERENCES metis_items (library, id)
    )`);
    return;
  }
  if (await db.schema.hasTable("metis_reference_aliases")) return;
  await db.schema.createTable("metis_reference_aliases", table => {
    table.uuid("library").notNullable();
    table.uuid("id").notNullable();
    table.uuid("item").notNullable();
    table.primary(["library", "id"]);
    table.index(["library", "item"], "metis_reference_alias_target");
    table.foreign(["library", "item"], "metis_reference_alias_item_fk").references(["library", "id"]).inTable("metis_items");
  });
};

exports.down = db => db.schema.dropTableIfExists("metis_reference_aliases");
