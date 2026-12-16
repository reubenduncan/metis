const itemTable = "metis_items";
const aliasTable = "metis_reference_aliases";
const guards = [
  {name: "metis_item_identity_guard", table: itemTable, other: aliasTable},
  {name: "metis_alias_identity_guard", table: aliasTable, other: itemTable}
];
const conflict = "A reference and a transfer alias cannot share the same ID in a library";

async function rejectExistingConflicts(db) {
  const collision = await db(`${aliasTable} as alias`).join(`${itemTable} as item`, join =>
    join.on("item.library", "alias.library").on("item.id", "alias.id")).first("alias.library", "alias.id");
  if (collision) throw new Error(`${conflict}. Library ${collision.library}, reference ${collision.id}`);
}

exports.up = async db => {
  // Library writers, including older gateways, lock the library before reading
  // its records. The checks can use that snapshot.
  if (db.client.config.client === "mysql2") {
    await rejectExistingConflicts(db);
    for (const {name, table, other} of guards) {
      for (const event of ["insert", "update"]) {
        const unchanged = event === "update" ? "IF NEW.library = OLD.library AND NEW.id = OLD.id THEN LEAVE check_id; END IF;" : "";
        // Read in a separate SELECT so the insert does not take shared gap locks in the other table.
        await db.raw(`CREATE TRIGGER IF NOT EXISTS ${name}_${event} BEFORE ${event} ON ${table} FOR EACH ROW
          check_id: BEGIN
            DECLARE matches_id INT;
            ${unchanged}
            SELECT COUNT(*) INTO matches_id FROM ${other} WHERE library = NEW.library AND id = NEW.id;
            IF matches_id > 0 THEN
              SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = '${conflict}';
            END IF;
          END`);
      }
    }
  } else {
    for (const {name, table, other} of guards) {
      await db.raw(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF EXISTS (SELECT 1 FROM ${other} WHERE library = NEW.library AND id = NEW.id) THEN
            RAISE EXCEPTION USING ERRCODE = '23505', CONSTRAINT = '${name}', MESSAGE = '${conflict}';
          END IF;
          RETURN NEW;
        END;
      $$`);
      await db.raw(`CREATE TRIGGER ${name} BEFORE INSERT OR UPDATE OF library, id ON ${table}
        FOR EACH ROW EXECUTE FUNCTION ${name}()`);
    }
  }
  // Validate after both tables are guarded, including writes between MySQL's implicit DDL commits.
  await rejectExistingConflicts(db);
};

exports.down = async db => {
  for (const {name, table} of guards) {
    if (db.client.config.client === "mysql2") {
      await db.raw(`DROP TRIGGER IF EXISTS ${name}_update`);
      await db.raw(`DROP TRIGGER IF EXISTS ${name}_insert`);
    } else {
      await db.raw(`DROP TRIGGER IF EXISTS ${name} ON ${table}`);
      await db.raw(`DROP FUNCTION IF EXISTS ${name}()`);
    }
  }
};
