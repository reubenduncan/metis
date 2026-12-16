exports.up = async db => {
  if (await db.schema.hasTable("metis_webhook_subscriptions")) return;
  await db.schema.createTable("metis_webhook_subscriptions", table => {
    table.uuid("library").notNullable().references("id").inTable("metis_libraries").onDelete("CASCADE");
    table.string("id", 64).notNullable();
    table.boolean("enabled").notNullable();
    table.bigInteger("cursor").notNullable();
    table.bigInteger("pending_cursor");
    table.integer("attempts").notNullable().defaultTo(0);
    table.uuid("lease");
    table.bigInteger("lease_until").notNullable().defaultTo(0);
    table.bigInteger("retry_at").notNullable().defaultTo(0);
    table.integer("last_status");
    table.primary(["library", "id"]);
    table.index(["enabled", "library", "id"]);
  });
};
exports.down = db => db.schema.dropTableIfExists("metis_webhook_subscriptions");
