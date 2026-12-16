const index = "metis_jobs_history";

exports.up = db => db.schema.alterTable("metis_jobs", table => {
  table.index(["library", "index_sha", "created_ms", "id"], index);
});

exports.down = db => db.schema.alterTable("metis_jobs", table => {
  table.dropIndex(["library", "index_sha", "created_ms", "id"], index);
});
