const index = "metis_jobs_shard_ready";

exports.up = db => db.schema.alterTable("metis_jobs", table => {
  table.index(["state", "lease_until", "library"], index);
});

exports.down = db => db.schema.alterTable("metis_jobs", table => {
  table.dropIndex(["state", "lease_until", "library"], index);
});
