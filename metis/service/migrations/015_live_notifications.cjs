const triggers = [
  ["metis_changes", "AFTER INSERT", "", "changes"],
  ["metis_notes", "AFTER INSERT OR UPDATE OF revision", "", "notes"],
  ["metis_members", "AFTER UPDATE OF revoked_ms", "WHEN (OLD.revoked_ms IS DISTINCT FROM NEW.revoked_ms)", "access"],
  ["metis_libraries", "AFTER UPDATE OF write_fence", "WHEN (OLD.write_fence IS DISTINCT FROM NEW.write_fence)", "fence"]
];

exports.up = async db => {
  if (db.client.config.client !== "pg") return;
  await db.raw(`
    CREATE FUNCTION metis_live_signal() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_ARGV[0] = 'fence' THEN
        PERFORM pg_catalog.pg_notify('metis_live_v1', NEW.id::text || '/access');
      ELSIF TG_ARGV[0] = 'notes' THEN
        PERFORM pg_catalog.pg_notify('metis_live_v1', NEW.library::text || '/notes/' || NEW.id::text);
      ELSE
        PERFORM pg_catalog.pg_notify('metis_live_v1', NEW.library::text || '/' || TG_ARGV[0]);
      END IF;
      RETURN NEW;
    END;
    $$
  `);
  for (const [table, event, condition, kind] of triggers) {
    await db.raw(`CREATE TRIGGER metis_live_signal ${event} ON ${table}
      FOR EACH ROW ${condition} EXECUTE FUNCTION metis_live_signal('${kind}')`);
  }
};

exports.down = async db => {
  if (db.client.config.client !== "pg") return;
  for (const [table] of triggers) await db.raw("DROP TRIGGER metis_live_signal ON " + table);
  await db.raw("DROP FUNCTION metis_live_signal()");
};
