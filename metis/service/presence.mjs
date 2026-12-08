import {owner} from "./members.mjs";

export const presenceRenewMs = 15000;
export const maxVisibleViewers = 12;
const sweptAt = new WeakMap();

export function referencePresence(db, library) {
  const postgres = db.client.config.client === "pg";
  const expires = tx => tx.raw(postgres
    ? "CURRENT_TIMESTAMP + INTERVAL '45 seconds'" : "CURRENT_TIMESTAMP + INTERVAL 45 SECOND");
  const expired = tx => tx.raw(postgres
    ? "CURRENT_TIMESTAMP - INTERVAL '5 minutes'" : "CURRENT_TIMESTAMP - INTERVAL 5 MINUTE");
  const rows = tx => tx("metis_presence").where({library});
  const signal = tx => postgres ? tx.raw("select pg_notify('metis_live_v1', ?)", [library + "/presence"]) : undefined;

  return {
    async set(session, item, actor) {
      return db.transaction(async tx => {
        const existing = item && await tx("metis_items").where({library, id: item}).first("id");
        if (!existing) {
          if (await rows(tx).where({session}).delete()) await signal(tx);
          return null;
        }
        const row = {library, session, item, member: actor.role === "owner" ? null : actor.id, expires_at: expires(tx)};
        await tx("metis_presence").insert(row).onConflict(["library", "session"]).merge(["item", "expires_at"]);
        await signal(tx);
        return item;
      });
    },
    async renew(sessions) {
      for (let offset = 0; offset < sessions.length; offset += 500) {
        await rows(db).whereIn("session", sessions.slice(offset, offset + 500)).update({expires_at: expires(db)});
      }
    },
    async list(items) {
      const result = new Map();
      for (let offset = 0; offset < items.length; offset += 500) {
        const visible = db("metis_presence as p").leftJoin("metis_members as m", join =>
          join.on("p.library", "m.library").on("p.member", "m.id"))
          .where("p.library", library).whereIn("p.item", items.slice(offset, offset + 500))
          .where("p.expires_at", ">", db.fn.now())
          .andWhere(q => q.whereNull("p.member").orWhere(member => member.whereIn("m.role", ["reader", "editor"])
            .whereNull("m.revoked_ms").andWhere(expiry => expiry.whereNull("m.expires_ms").orWhere("m.expires_ms", ">", Date.now()))))
          .distinct("p.item", "m.id", "m.name", "m.role");
        const ranked = db.select("item", "id", "name", "role").select(db.raw(
          "row_number() over (partition by ?? order by ??) as ??", ["item", "id", "position"]
        )).from(visible.as("visible"));
        const viewers = await db.select("item", "id", "name", "role").from(ranked.as("ranked"))
          .where("position", "<=", maxVisibleViewers + 2).orderBy(["item", "position"]);
        for (const {item, id, name, role} of viewers) {
          if (!result.has(item)) result.set(item, []);
          result.get(item).push(id == null ? owner : {id, name, role});
        }
      }
      return result;
    },
    async prune() {
      const now = Date.now();
      if (now - (sweptAt.get(db) ?? 0) < presenceRenewMs) return;
      sweptAt.set(db, now);
      // Keep a short grace period so a lease can be renewed after a brief outage.
      const stale = await db("metis_presence").where("expires_at", "<", expired(db)).limit(500).select("library", "session");
      if (stale.length) await db("metis_presence").where("expires_at", "<", expired(db))
        .whereIn(["library", "session"], stale.map(row => [row.library, row.session])).delete();
    }
  };
}
