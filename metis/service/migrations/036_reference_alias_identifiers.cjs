const name = "metis_reference_alias_identifiers";

exports.up = async db => {
  if (db.client.config.client === "mysql2") {
    await db.raw(`CREATE TABLE IF NOT EXISTS ${name} (
      library CHAR(36) NOT NULL,
      id CHAR(36) NOT NULL,
      reference_alias CHAR(36) NOT NULL,
      kind VARCHAR(4) NOT NULL,
      fingerprint VARCHAR(64) NOT NULL,
      item_type VARCHAR(48) NOT NULL,
      PRIMARY KEY (library, id),
      INDEX metis_alias_identifier_lookup (library, kind, fingerprint, id),
      INDEX metis_alias_identifier_anchor (library, reference_alias),
      CONSTRAINT metis_alias_identifier_fk FOREIGN KEY (library, reference_alias)
        REFERENCES metis_reference_aliases (library, id)
    )`);
    return;
  }
  if (await db.schema.hasTable(name)) return;
  await db.schema.createTable(name, table => {
    table.uuid("library").notNullable();
    table.uuid("id").notNullable();
    table.uuid("reference_alias").notNullable();
    table.string("kind", 4).notNullable();
    table.string("fingerprint", 64).notNullable();
    table.string("item_type", 48).notNullable();
    table.primary(["library", "id"]);
    table.index(["library", "kind", "fingerprint", "id"], "metis_alias_identifier_lookup");
    table.index(["library", "reference_alias"], "metis_alias_identifier_anchor");
    table.foreign(["library", "reference_alias"], "metis_alias_identifier_fk")
      .references(["library", "id"]).inTable("metis_reference_aliases");
  });
};

exports.down = db => db.schema.dropTableIfExists(name);
