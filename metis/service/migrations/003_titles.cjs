// Backfill existing items in bounded primary-key order for searchable library lists.
exports.up = async function (db) {
  if (!(await db.schema.hasColumn("metis_items", "title"))) {
    await db.schema.alterTable("metis_items", table => table.text("title").nullable());
  }
  while (true) {
    const batch = await db("metis_items").whereNull("title").orderBy(["library", "id"])
      .limit(200).select("library", "id", "payload");
    if (!batch.length) break;
    for (const {library, id, payload} of batch) {
      await db("metis_items").where({library, id}).whereNull("title").update({title: JSON.parse(payload).title});
    }
  }
};
exports.down = async function (db) {
  await db.schema.alterTable("metis_items", table => table.dropColumn("title"));
};
