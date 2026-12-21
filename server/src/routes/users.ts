import { Router } from "express";
import { db } from "../db/index.js";
import { userFromRow } from "../db/mappers.js";
import { asyncHandler, HttpError } from "../middleware/errorHandler.js";
import { requireAdmin } from "../middleware/auth.js";
import { hashPassword, listActiveSessions } from "../services/auth.js";
import { isValidMediaType } from "../services/mediaTypes.js";
import { CONTENT_RATING_ORDER } from "../services/contentRatings.js";
import { auditActor, logAuditEvent } from "../services/audit.js";

export const usersRouter = Router();
usersRouter.use(requireAdmin);

/** The same minimum first-run setup, invite signup and the AONARR_ADMIN_PASSWORD bootstrap ask for. */
const PASSWORD_TOO_SHORT = "Password must be at least 8 characters";

function isLongEnoughPassword(password: unknown): boolean {
  return typeof password === "string" && password.length >= 8;
}

async function getAllowedTypes(userId: number): Promise<string[]> {
  return (
    (await db.prepare("SELECT media_type FROM user_library_access WHERE user_id = ?").all(userId)) as {
      media_type: string;
    }[]
  ).map((r) => r.media_type);
}

usersRouter.get(
  "/",
  asyncHandler(async (_req, res) => {
    const rows = (await db.prepare("SELECT * FROM users ORDER BY username").all()) as any[];
    res.json(await Promise.all(rows.map(async (r) => ({ ...userFromRow(r), allowedTypes: await getAllowedTypes(r.id) }))));
  })
);

usersRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    const b = req.body ?? {};
    if (!b.username || !b.password) throw new HttpError(400, "username and password are required");
    if (!isLongEnoughPassword(b.password)) throw new HttpError(400, PASSWORD_TOO_SHORT);
    const allowedTypes: string[] = Array.isArray(b.allowedTypes) ? b.allowedTypes : [];
    for (const t of allowedTypes) {
      if (!isValidMediaType(t)) throw new HttpError(400, `Unknown media type "${t}"`);
    }

    if (b.maxContentRating && !CONTENT_RATING_ORDER.includes(b.maxContentRating)) {
      throw new HttpError(400, `Unknown content rating "${b.maxContentRating}"`);
    }

    let result;
    try {
      result = await db
        .prepare(
          "INSERT INTO users (username, password_hash, max_pending_requests, auto_approve, max_content_rating) VALUES (?, ?, ?, ?, ?)"
        )
        .run(b.username, hashPassword(b.password), b.maxPendingRequests ?? null, b.autoApprove ? 1 : 0, b.maxContentRating ?? null);
    } catch {
      throw new HttpError(409, "Username already exists");
    }

    const userId = Number(result.lastInsertRowid);
    await db.transaction(async () => {
      for (const t of allowedTypes) {
        await db.prepare("INSERT INTO user_library_access (user_id, media_type) VALUES (?, ?)").run(userId, t);
      }
    });
    const actor = auditActor(req);
    logAuditEvent(actor.userId, actor.username, "user_created", b.username);

    const row = await db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
    res.status(201).json({ ...userFromRow(row), allowedTypes: await getAllowedTypes(userId) });
  })
);

usersRouter.patch(
  "/:id",
  asyncHandler(async (req, res) => {
    const existing = await db.prepare("SELECT * FROM users WHERE id = ?").get(req.params.id);
    if (!existing) throw new HttpError(404, "User not found");
    const actor = auditActor(req);

    const b = req.body ?? {};
    // Every field is validated before the first write — a 400 thrown partway through the writes
    // would otherwise keep the earlier ones (a rename, a password reset) without auditing them.
    let username: string | undefined;
    if (b.username !== undefined) {
      username = typeof b.username === "string" ? b.username.trim() : "";
      if (!username) throw new HttpError(400, "username can't be empty");
    }
    // A blank password means "keep the current one" (the edit form sends none); anything else has to pass.
    if (b.password && !isLongEnoughPassword(b.password)) throw new HttpError(400, PASSWORD_TOO_SHORT);
    if (b.maxContentRating !== undefined && b.maxContentRating !== null && !CONTENT_RATING_ORDER.includes(b.maxContentRating)) {
      throw new HttpError(400, `Unknown content rating "${b.maxContentRating}"`);
    }
    if (Array.isArray(b.allowedTypes)) {
      for (const t of b.allowedTypes) {
        if (!isValidMediaType(t)) throw new HttpError(400, `Unknown media type "${t}"`);
      }
    }
    if (b.maxPendingRequests !== undefined && b.maxPendingRequests !== null) {
      const n = Number(b.maxPendingRequests);
      if (!Number.isInteger(n) || n < 0) throw new HttpError(400, "maxPendingRequests must be a whole number of 0 or more, or null");
    }

    const permissionChanges: string[] = [];
    if (username !== undefined && username !== (existing as any).username) {
      try {
        await db.prepare("UPDATE users SET username = ? WHERE id = ?").run(username, req.params.id);
      } catch {
        throw new HttpError(409, "Username already exists");
      }
      permissionChanges.push(`username → ${username}`);
    }
    if (b.password) {
      await db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPassword(b.password), req.params.id);
      // A password reset should invalidate any session issued under the old password — otherwise
      // a compromised account stays logged in elsewhere even after the admin "fixes" it.
      await db.prepare("DELETE FROM sessions WHERE user_id = ?").run(req.params.id);
      // A reset is what an admin does for a lost or taken-over account: a passkey added under the old password
      // would otherwise still open it. The user adds theirs again after signing in.
      await db.prepare("DELETE FROM passkeys WHERE user_id = ?").run(req.params.id);
      logAuditEvent(actor.userId, actor.username, "user_password_reset", (existing as any).username);
    }
    if (b.maxPendingRequests !== undefined) {
      await db
        .prepare("UPDATE users SET max_pending_requests = ? WHERE id = ?")
        .run(b.maxPendingRequests === null ? null : Number(b.maxPendingRequests), req.params.id);
      permissionChanges.push(`max pending requests → ${b.maxPendingRequests ?? "unlimited"}`);
    }
    if (b.autoApprove !== undefined) {
      await db.prepare("UPDATE users SET auto_approve = ? WHERE id = ?").run(b.autoApprove ? 1 : 0, req.params.id);
      permissionChanges.push(`auto-approve → ${b.autoApprove ? "on" : "off"}`);
    }
    if (b.maxContentRating !== undefined) {
      await db.prepare("UPDATE users SET max_content_rating = ? WHERE id = ?").run(b.maxContentRating, req.params.id);
      permissionChanges.push(`max content rating → ${b.maxContentRating ?? "none"}`);
    }
    if (Array.isArray(b.allowedTypes)) {
      // Transactional so a DB error mid-loop can't leave a user with access deleted but only
      // partially re-granted — an admin's intended replacement set either fully applies or the
      // user keeps whatever access they had before this request.
      await db.transaction(async () => {
        await db.prepare("DELETE FROM user_library_access WHERE user_id = ?").run(req.params.id);
        for (const t of b.allowedTypes) {
          await db.prepare("INSERT INTO user_library_access (user_id, media_type) VALUES (?, ?)").run(req.params.id, t);
        }
      });
      permissionChanges.push(`allowed libraries → ${b.allowedTypes.length ? b.allowedTypes.join(", ") : "none"}`);
    }
    if (permissionChanges.length > 0) {
      logAuditEvent(actor.userId, actor.username, "user_permissions_changed", `${(existing as any).username}: ${permissionChanges.join("; ")}`);
    }

    const row = await db.prepare("SELECT * FROM users WHERE id = ?").get(req.params.id);
    res.json({ ...userFromRow(row), allowedTypes: await getAllowedTypes(Number(req.params.id)) });
  })
);

/** GET /api/users/sessions — every active household-user session, for the admin session-management screen. */
usersRouter.get(
  "/sessions",
  asyncHandler(async (_req, res) => {
    res.json(await listActiveSessions());
  })
);

/** DELETE /api/users/sessions/:token — force-log-out one session. */
usersRouter.delete(
  "/sessions/:token",
  asyncHandler(async (req, res) => {
    const session = (await db.prepare("SELECT user_id FROM sessions WHERE token = ?").get(req.params.token)) as
      | { user_id: number }
      | undefined;
    const result = await db.prepare("DELETE FROM sessions WHERE token = ?").run(req.params.token);
    if (result.changes === 0) throw new HttpError(404, "Session not found");
    if (session) {
      const user = (await db.prepare("SELECT username FROM users WHERE id = ?").get(session.user_id)) as
        | { username: string }
        | undefined;
      const actor = auditActor(req);
      logAuditEvent(actor.userId, actor.username, "session_revoked", user?.username ?? `user #${session.user_id}`);
    }
    res.status(204).send();
  })
);

usersRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    const existing = (await db.prepare("SELECT username, role FROM users WHERE id = ?").get(req.params.id)) as
      | { username: string; role: string }
      | undefined;
    if (!existing) throw new HttpError(404, "User not found");
    if (req.auth?.user && String(req.auth.user.id) === String(req.params.id)) {
      throw new HttpError(400, "You can't delete the account you're signed in with");
    }
    if (existing.role === "admin") {
      // With no admin row left, the unauthenticated first-run POST /auth/setup reopens and anyone
      // on the network could claim a fresh admin account.
      const admins = (await db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'").get()) as { c: number };
      if (Number(admins.c) <= 1) throw new HttpError(400, "Can't delete the last admin account");
    }
    await db.prepare("DELETE FROM sessions WHERE user_id = ?").run(req.params.id);
    await db.prepare("DELETE FROM passkeys WHERE user_id = ?").run(req.params.id);
    const result = await db.prepare("DELETE FROM users WHERE id = ?").run(req.params.id);
    if (result.changes === 0) throw new HttpError(404, "User not found");
    if (existing) {
      const actor = auditActor(req);
      logAuditEvent(actor.userId, actor.username, "user_deleted", existing.username);
    }
    res.status(204).send();
  })
);
