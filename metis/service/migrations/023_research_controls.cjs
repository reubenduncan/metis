exports.up = async db => {
  if (await db.schema.hasTable("metis_research_controls")) return;
  await db.schema.createTable("metis_research_controls", table => {
    table.uuid("library").notNullable().references("id").inTable("metis_libraries");
    table.string("id", 8).notNullable();
    table.string("inference", 12).notNullable();
    table.boolean("external_discovery").notNullable();
    table.integer("daily_limit");
    table.integer("epoch_day");
    table.integer("requests").notNullable().defaultTo(0);
    table.primary(["library", "id"]);
  });
};
exports.down = db => db.schema.dropTableIfExists("metis_research_controls");
