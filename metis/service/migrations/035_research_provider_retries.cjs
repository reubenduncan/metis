exports.up = async db => {
  if (await db.schema.hasColumn("metis_jobs", "provider_retries")) return;
  await db.schema.alterTable("metis_jobs", table => {
    table.integer("provider_retries").notNullable().defaultTo(0);
  });
};

exports.down = async db => {
  if (!await db.schema.hasColumn("metis_jobs", "provider_retries")) return;
  await db.schema.alterTable("metis_jobs", table => {
    table.dropColumn("provider_retries");
  });
};
