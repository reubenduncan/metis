async function reindex(db, includeDetached) {
  const {reindexZoteroBatch} = await import("../zotero-links.mjs");
  let last;
  for (;;) {
    const next = await db.transaction(async tx => {
      const query = tx("metis_items").where("payload", "like", '%"zoteroLinks"%')
        .select("library", "id", "payload").orderBy(["library", "id"]).limit(32).forUpdate();
      if (last) query.whereRaw("(library, id) > (?, ?)", [last.library, last.id]);
      const rows = await query;
      if (!rows.length) return null;
      await reindexZoteroBatch(tx, rows, includeDetached);
      const {library, id} = rows.at(-1);
      return {library, id};
    });
    if (!next) return;
    last = next;
  }
}

exports.config = {transaction: false};
exports.up = db => reindex(db, true);
exports.down = db => reindex(db, false);
