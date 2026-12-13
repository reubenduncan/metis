exports.up = async db => {
  if (await db.schema.hasTable("metis_desktop_sign_ins")) return;
  await db.schema.createTable("metis_desktop_sign_ins", table => {
    table.uuid("library").notNullable().references("id").inTable("metis_libraries").onDelete("CASCADE");
    table.string("digest", 64).notNullable();
    table.bigInteger("expires_ms").notNullable();
    table.primary(["library", "digest"]);
    table.index(["library", "expires_ms"]);
  });
};

exports.down = db => db.schema.dropTableIfExists("metis_desktop_sign_ins");
