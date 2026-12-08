exports.up = async db => {
  if (!await db.schema.hasColumn("metis_members", "identity")) {
    await db.schema.alterTable("metis_members", table => {
      table.string("identity", 64);
      table.unique(["library", "identity"]);
    });
  }
  if (!await db.schema.hasTable("metis_member_sessions")) {
    await db.schema.createTable("metis_member_sessions", table => {
      table.uuid("library").notNullable();
      table.string("digest", 64).notNullable();
      table.string("issuer", 64).notNullable();
      table.uuid("member").notNullable();
      table.bigInteger("expires_ms").notNullable();
      table.primary(["library", "digest"]);
      table.foreign(["library", "member"]).references(["library", "id"]).inTable("metis_members").onDelete("CASCADE");
      table.index(["library", "expires_ms"]);
    });
  }
};

exports.down = async db => {
  await db.schema.dropTableIfExists("metis_member_sessions");
  await db.schema.alterTable("metis_members", table => {
    table.dropUnique(["library", "identity"]);
    table.dropColumn("identity");
  });
};
