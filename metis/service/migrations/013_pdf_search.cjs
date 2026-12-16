exports.up = async db => {
  if (!await db.schema.hasColumn("metis_jobs", "index_sha")) {
    await db.raw("ALTER TABLE metis_jobs ADD COLUMN index_sha VARCHAR(64), ADD CONSTRAINT metis_jobs_pdf_index UNIQUE (library, index_sha)");
  }
  if (!await db.schema.hasTable("metis_pdf_links")) {
    await db.schema.createTable("metis_pdf_links", table => {
      table.uuid("library").notNullable();
      table.uuid("item").notNullable();
      table.string("sha256", 64).notNullable();
      table.primary(["library", "item", "sha256"]);
      table.index(["library", "sha256", "item"]);
      table.foreign(["library", "item"]).references(["library", "id"]).inTable("metis_items").onDelete("CASCADE");
    });
  }
  if (!await db.schema.hasTable("metis_pdf_pages")) {
    await db.schema.createTable("metis_pdf_pages", table => {
      table.uuid("library").notNullable().references("id").inTable("metis_libraries").onDelete("CASCADE");
      table.string("sha256", 64).notNullable();
      table.integer("page").notNullable();
      table.text("text", "mediumtext").notNullable();
      table.string("method", 16).notNullable();
      table.boolean("truncated").notNullable();
      table.bigInteger("created_ms").notNullable();
      table.uuid("job").notNullable();
      table.primary(["library", "sha256", "page"]);
    });
  }
  if (!await db.schema.hasTable("metis_pdf_terms")) {
    await db.schema.createTable("metis_pdf_terms", table => {
      table.uuid("library").notNullable();
      table.string("term", 32).notNullable();
      table.string("sha256", 64).notNullable();
      table.integer("page").notNullable();
      table.primary(["library", "term", "sha256", "page"]);
      table.index(["library", "sha256", "page"]);
      table.foreign(["library", "sha256", "page"]).references(["library", "sha256", "page"])
        .inTable("metis_pdf_pages").onDelete("CASCADE");
    });
  }
  const {indexExtractedPages, updatePdfLinks} = await import("../pdf-search.mjs");
  for (const [table, columns, update] of [
    ["metis_items", ["library", "id", "payload"], (tx, row) => {
      const data = JSON.parse(row.payload);
      if (Array.isArray(data.attachments) && data.attachments.length) return updatePdfLinks(tx, row.library, row.id, data);
    }],
    ["metis_jobs", ["library", "id", "state", "mode", "created_ms", "output"], (tx, row) => indexExtractedPages(tx, row.library, row)]
  ]) {
    let last;
    for (;;) {
      const query = db(table).select(columns).orderBy(["library", "id"]).limit(100);
      if (table === "metis_jobs") query.where({state: "succeeded", mode: "extract"});
      if (last) query.whereRaw("(library, id) > (?, ?)", [last.library, last.id]);
      const rows = await query;
      if (!rows.length) break;
      await db.transaction(async tx => {
        for (const row of rows) await update(tx, row);
      });
      last = rows.at(-1);
    }
  }
};

// MySQL commits schema statements implicitly. Keep the data backfill in
// explicit transactions so it can safely resume after a failed migration.
exports.config = {transaction: false};

exports.down = async db => {
  await db.schema.dropTableIfExists("metis_pdf_terms");
  await db.schema.dropTableIfExists("metis_pdf_pages");
  await db.schema.dropTableIfExists("metis_pdf_links");
  await db.schema.alterTable("metis_jobs", table => table.dropUnique(["library", "index_sha"], "metis_jobs_pdf_index"));
  await db.schema.alterTable("metis_jobs", table => table.dropColumn("index_sha"));
};
