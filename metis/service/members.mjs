import {createHash, randomBytes, randomUUID} from "node:crypto";
import {ApiError, uuid} from "./errors.mjs";
import {lockWritableLibrary, recordMoveChanges} from "./fence.mjs";

export const owner = Object.freeze({id: "owner", role: "owner", name: "Installation owner"});
export const tokenDigest = token => createHash("sha256").update(token).digest("hex");
export const memberAccessKey = actor => actor.sessionId ?? actor.id;
export const desktopSessionToken = /^msd_[0-9a-f]{64}$/;

function validSessions(db, library) {
  return db("metis_member_sessions").where({library}).where("expires_ms", ">", Date.now());
}

function activeRows(db, library) {
  return db("metis_members").where({library}).whereNull("revoked_ms")
    .where(q => q.whereNull("expires_ms").orWhere("expires_ms", ">", Date.now()));
}

export function activeCredentialRows(db, library, actors, role) {
  const ids = [...new Set(actors.map(actor => actor.id))];
  const sessions = [...new Set(actors.map(actor => actor.sessionId).filter(Boolean))];
  const query = activeRows(db, library).whereIn("id", ids);
  if (role) query.where({role});
  if (!sessions.length) return query.select("id", db.raw("null as digest"));
  const tickets = validSessions(db, library).whereIn("digest", sessions).select("digest", "member");
  return query.leftJoin(tickets.as("active_session"), "metis_members.id", "active_session.member")
    .select("metis_members.id", "active_session.digest");
}

export function actorsWithAccess(actors, rows) {
  const active = new Set(rows.map(row => row.id));
  const byDigest = new Map(rows.filter(row => row.digest).map(row => [row.digest, row.id]));
  return actors.filter(actor => active.has(actor.id) && (!actor.sessionId || byDigest.get(actor.sessionId) === actor.id));
}

export async function assertEditor(db, library, actor, capture = false) {
  // Trusted local callers and workers may use the repository directly.
  if (!actor || actor.role === "owner") return;
  const member = await activeRows(db, library).where({id: actor.id}).whereIn("role", capture ? ["editor", "capture"] : ["editor"]).first("id");
  if (!member || (actor.sessionId && !await validSessions(db, library).where({digest: actor.sessionId, member: actor.id}).first("digest"))) {
    throw new ApiError(403, "Write access has ended");
  }
}

function details(row) {
  return {id: row.id, name: row.name, role: row.role, createdAt: Number(row.created_ms),
    expiresAt: row.expires_ms == null ? null : Number(row.expires_ms),
    revokedAt: row.revoked_ms == null ? null : Number(row.revoked_ms),
    ...(row.identity && {institutional: true})};
}

export function institutionalIdentity(issuer, subject) {
  if (typeof subject !== "string" || !/^[ -~]{1,255}$/.test(subject)) throw new ApiError(400, "Expected an OpenID Connect subject identifier");
  return tokenDigest(JSON.stringify([issuer, subject]));
}

export function memberships(db, library) {
  return {
    async authenticate(token) {
      if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return null;
      const row = await activeRows(db, library).where({digest: tokenDigest(token)}).first("id", "role", "name");
      return row ?? null;
    },
    async authenticateSession(sessionId, issuer) {
      const ticket = validSessions(db, library).where({digest: sessionId, issuer: tokenDigest(issuer)}).select("member");
      const member = await activeRows(db, library).whereIn("id", ticket).first("id", "name", "role");
      return member ? {...member, sessionId} : null;
    },
    async sessionMember(sessionId, issuer) {
      return (await validSessions(db, library).where({digest: sessionId, issuer: tokenDigest(issuer)}).first("member"))?.member;
    },
    async issueDesktopSignIn(issuer, subject, digest, expiresAt) {
      const identity = institutionalIdentity(issuer, subject);
      return db.transaction(async tx => {
        await lockWritableLibrary(tx, library);
        if (expiresAt <= Date.now() || !await activeRows(tx, library).where({identity}).first("id")) return false;
        await tx("metis_desktop_sign_ins").where({library}).where("expires_ms", "<=", Date.now()).delete();
        await tx("metis_desktop_sign_ins").insert({library, digest, expires_ms: expiresAt});
        return true;
      });
    },
    async openInstitution(issuer, subject, expiresAt, handoffDigest) {
      const identity = institutionalIdentity(issuer, subject);
      const token = (handoffDigest ? "msd_" : "") + randomBytes(32).toString("hex");
      return db.transaction(async tx => {
        await lockWritableLibrary(tx, library);
        const now = Date.now();
        if (expiresAt <= now) return null;
        if (handoffDigest) {
          const consumed = await tx("metis_desktop_sign_ins").where({library, digest: handoffDigest}).where("expires_ms", ">", now).delete();
          if (!consumed) return null;
        }
        const member = await activeRows(tx, library).where({identity}).first("id");
        if (!member) return null;
        await tx("metis_member_sessions").where({library}).where("expires_ms", "<=", now).delete();
        await tx("metis_member_sessions").insert({library, member: member.id, digest: tokenDigest(token),
          issuer: tokenDigest(issuer), expires_ms: expiresAt});
        return {token, expiresAt};
      });
    },
    async closeSession(sessionId) {
      await db.transaction(async tx => {
        await lockWritableLibrary(tx, library);
        const deleted = await tx("metis_member_sessions").where({library, digest: sessionId}).delete();
        if (deleted && db.client.config.client === "pg") await tx.raw("select pg_notify('metis_live_v1', ?)", [library + "/access"]);
      });
    },
    async active(actors) {
      const rows = actors.length ? await activeCredentialRows(db, library, actors) : [];
      return new Set(actorsWithAccess(actors, rows).map(memberAccessKey));
    },
    async list() {
      const rows = await db("metis_members").where({library}).orderBy("created_ms").orderBy("id");
      return rows.map(details);
    },
    async issue(body, issuer) {
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const now = Date.now();
      const expiresAt = body.expiresAt ?? null;
      if (!name || name.length > 120 || !["reader", "editor", "capture"].includes(body.role) ||
          (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= now))) {
        throw new ApiError(400, "Expected a label, reader, editor or capture role, and optional future expiry");
      }
      const institutional = Object.hasOwn(body, "subject");
      if (institutional && (!issuer || body.role === "capture")) throw new ApiError(400, "Institutional sign-in requires a reader or editor role and a configured provider");
      const identity = institutional ? institutionalIdentity(issuer, body.subject) : null;
      const token = randomBytes(32).toString("hex");
      const row = {id: randomUUID(), library, name, role: body.role, digest: tokenDigest(token),
        created_ms: now, expires_ms: expiresAt, revoked_ms: null, identity};
      await db.transaction(async tx => {
        const clock = await lockWritableLibrary(tx, library);
        const existing = institutional && await tx("metis_members").where({library, identity}).first();
        if (existing) {
          if (existing.revoked_ms == null && (existing.expires_ms == null || Number(existing.expires_ms) > now)) {
            throw new ApiError(409, "This institutional account already has library access");
          }
          row.id = existing.id;
          row.created_ms = existing.created_ms;
          await tx("metis_member_sessions").where({library, member: row.id}).delete();
          await tx("metis_members").where({library, id: row.id}).update(row);
        } else await tx("metis_members").insert(row);
        await recordMoveChanges(tx, library, clock, ["members", row.id]);
      });
      return {...details(row), ...(!institutional && {token})};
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
