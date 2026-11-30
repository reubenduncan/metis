import {createHash, randomBytes, randomUUID} from "node:crypto";
import {ApiError, uuid} from "./errors.mjs";
import {lockWritableLibrary, recordMoveChanges} from "./fence.mjs";

export const owner = Object.freeze({id: "owner", role: "owner", name: "Installation owner"});
export const tokenDigest = token => createHash("sha256").update(token).digest("hex");

function activeRows(db, library) {
  return db("metis_members").where({library}).whereNull("revoked_ms")
    .where(q => q.whereNull("expires_ms").orWhere("expires_ms", ">", Date.now()));
}

export async function assertEditor(db, library, actor, capture = false) {
  // Trusted local callers and workers may use the repository directly.
  if (!actor || actor.role === "owner") return;
  const member = await activeRows(db, library).where({id: actor.id}).whereIn("role", capture ? ["editor", "capture"] : ["editor"]).first("id");
  if (!member) throw new ApiError(403, "Write access has ended");
}

function details(row) {
  return {id: row.id, name: row.name, role: row.role, createdAt: Number(row.created_ms),
    expiresAt: row.expires_ms == null ? null : Number(row.expires_ms),
    revokedAt: row.revoked_ms == null ? null : Number(row.revoked_ms)};
}

export function memberships(db, library) {
  return {
    async authenticate(token) {
      if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return null;
      const row = await activeRows(db, library).where({digest: tokenDigest(token)}).first("id", "role", "name");
      return row ?? null;
    },
    async active(ids) {
      if (!ids.length) return new Set();
      const rows = await activeRows(db, library).whereIn("id", ids).select("id");
      return new Set(rows.map(row => row.id));
    },
    async list() {
      const rows = await db("metis_members").where({library}).orderBy("created_ms").orderBy("id");
      return rows.map(details);
    },
    async issue(body) {
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const now = Date.now();
      const expiresAt = body.expiresAt ?? null;
      if (!name || name.length > 120 || !["reader", "editor", "capture"].includes(body.role) ||
          (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= now))) {
        throw new ApiError(400, "Expected a label, reader, editor or capture role, and optional future expiry");
      }
      const token = randomBytes(32).toString("hex");
      const row = {id: randomUUID(), library, name, role: body.role, digest: tokenDigest(token),
        created_ms: now, expires_ms: expiresAt, revoked_ms: null};
      await db.transaction(async tx => {
        const clock = await lockWritableLibrary(tx, library);
        await tx("metis_members").insert(row);
        await recordMoveChanges(tx, library, clock, ["members", row.id]);
      });
      return {...details(row), token};
    },
    async revoke(id) {
      uuid(id);
      return db.transaction(async tx => {
        // The same lock gates commits made by a member, including queued note edits.
        const clock = await lockWritableLibrary(tx, library);
        const rows = tx("metis_members").where({library, id});
        const entry = await rows.clone().first();
        if (!entry) throw new ApiError(404, "Member not found");
        if (entry.revoked_ms == null) {
          entry.revoked_ms = Date.now();
          await rows.update({revoked_ms: entry.revoked_ms});
          await recordMoveChanges(tx, library, clock, ["members", id]);
        }
        return details(entry);
      });
    }
  };
}
