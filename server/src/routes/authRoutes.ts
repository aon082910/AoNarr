import fs from "node:fs";
import path from "node:path";
import { Router } from "express";
import multer from "multer";
import { db } from "../db/index.js";
import { config } from "../config.js";
import { asyncHandler, HttpError } from "../middleware/errorHandler.js";
import { clientIp, mintStreamTicket, safeEqual } from "../middleware/auth.js";
import { getSetting } from "../services/settingsStore.js";
import {
  consumePendingLogin,
  createPendingLogin,
  createSession,
  destroySession,
  hashPassword,
  verifyPassword,
} from "../services/auth.js";
import { logAuditEvent, logLockout } from "../services/audit.js";
import { checkRateLimit, recordFailure, recordSuccess } from "../services/rateLimiter.js";
import { buildOtpauthUrl, generateBase32Secret, verifyTotp } from "../services/totp.js";
import { generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse } from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { streamFileWithRangeSupport } from "../services/rangeStream.js";
import { nowExpr } from "../db/asyncDb.js";
import {
  cleanPasskeyName,
  consumePasskeyCeremony,
  createPasskeyCeremony,
  listPasskeys,
  MAX_PASSKEY_NAME_LENGTH,
  MAX_PASSKEYS_PER_USER,
  PASSKEY_RP_NAME,
  passkeySiteOf,
  toPasskeySummary,
  transportsFromText,
  transportsToText,
  type PasskeyRow,
} from "../services/passkeys.js";

export const authRouter = Router();

const AVATAR_DIR = path.join(config.configDir, "avatars");
const AVATAR_EXTENSION_BY_MIMETYPE: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
};
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, file.mimetype in AVATAR_EXTENSION_BY_MIMETYPE),
});

/**
 * A brand-new install: no accounts and nothing added or configured yet. An instance run on the API
 * key alone (installs from before admin login existed, headless/scripted setups) has no user rows
 * but is already in use — creating its first admin account without the API key would let anyone
 * who can reach the login screen mint themselves admin.
 */
async function isFreshInstall(): Promise<boolean> {
  for (const table of ["users", "root_folders", "media_items", "indexers", "download_clients"]) {
    if (await db.prepare(`SELECT 1 AS present FROM ${table} LIMIT 1`).get()) return false;
  }
  return true;
}

/** Public — lets the web UI decide whether to show "create admin account" or the normal login form. */
authRouter.get(
  "/setup-status",
  asyncHandler(async (_req, res) => {
    res.json({ needsSetup: await isFreshInstall() });
  })
);

/**
 * Public, but only does anything while no admin account exists yet — creates the first admin
 * user and logs them in. Once an admin exists this always 403s, so it can't be used to mint a
 * second admin account without already being authenticated (use Settings → Users for that).
 * Anything but a fresh install also needs the API key (the web UI offers this on the Account
 * page after signing in with the key).
 */
authRouter.post(
  "/setup",
  asyncHandler(async (req, res) => {
    const existingAdmin = await db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get();
    if (existingAdmin) throw new HttpError(403, "An admin account already exists");
    const expectedApiKey = getSetting("apiKey");
    const providedApiKey = req.header("X-Api-Key") ?? "";
    if (!(expectedApiKey && providedApiKey && safeEqual(providedApiKey, expectedApiKey)) && !(await isFreshInstall())) {
      throw new HttpError(403, "This instance is already in use — sign in with the API key to create the first admin account");
    }

    const { username, password } = req.body ?? {};
    if (!username || typeof username !== "string" || username.trim().length < 1) {
      throw new HttpError(400, "username is required");
    }
    if (!password || typeof password !== "string" || password.length < 8) {
      throw new HttpError(400, "password must be at least 8 characters");
    }

    const passwordHash = hashPassword(password);
    const result = await db
      .prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'admin')")
      .run(username.trim(), passwordHash);
    const userId = Number(result.lastInsertRowid);

    logAuditEvent(userId, username.trim(), "admin_account_created");

    const session = await createSession(userId, req.header("User-Agent"));
    res.status(201).json({
      token: session.token,
      expiresAt: session.expiresAt,
      user: { id: userId, username: username.trim(), role: "admin", allowedTypes: [] },
    });
  })
);

/** Public — no session/API key required yet, since this is how a user gets one. */
authRouter.post(
  "/login",
  asyncHandler(async (req, res) => {
    const { username, password } = req.body ?? {};
    if (!username || !password) throw new HttpError(400, "username and password are required");

    // Keyed per target username too, not just per IP: with an IP-only bucket, any account's
    // successful login (recordSuccess below) wiped every earlier failure from that address — nine
    // guesses at "admin" plus one login to your own household account, repeated forever, never
    // hit the lockout.
    const rateLimitKey = `login:${clientIp(req)}:${String(username).trim().toLowerCase()}`;
    const rateLimit = checkRateLimit(rateLimitKey);
    if (!rateLimit.allowed) {
      res.status(429).json({ error: "Too many failed attempts. Try again later.", retryAfterSeconds: rateLimit.retryAfterSeconds });
      return;
    }
    // Counted as a failure before the first await and cleared again on success: on Postgres the
    // lookup below is a real network round trip, so a burst of parallel guesses would otherwise all
    // pass the check above before any of them had recorded its failure.
    const startsLockout = recordFailure(rateLimitKey);

    const user = (await db.prepare("SELECT * FROM users WHERE username = ?").get(username)) as
      | { id: number; username: string; password_hash: string; role: string; totp_enabled: number }
      | undefined;
    if (!user || !verifyPassword(password, user.password_hash)) {
      logAuditEvent(user?.id ?? null, username, "login_failed");
      if (startsLockout) logLockout(user?.id ?? null, username, "Login", clientIp(req));
      throw new HttpError(401, "Invalid username or password");
    }
    recordSuccess(rateLimitKey);

    if (user.totp_enabled) {
      res.json({ totpRequired: true, pendingToken: createPendingLogin(user.id) });
      return;
    }

    logAuditEvent(user.id, user.username, "login");
    const allowedTypes = (
      (await db.prepare("SELECT media_type FROM user_library_access WHERE user_id = ?").all(user.id)) as {
        media_type: string;
      }[]
    ).map((r) => r.media_type);

    const session = await createSession(user.id, req.header("User-Agent"));
    res.json({
      token: session.token,
      expiresAt: session.expiresAt,
      user: { id: user.id, username: user.username, role: user.role, allowedTypes },
    });
  })
);

/** Public — second step of login for an account with TOTP enabled; the pendingToken from /login
 * proves the password already checked out, so this only needs to check the 6-digit code. */
authRouter.post(
  "/login/totp",
  asyncHandler(async (req, res) => {
    const { pendingToken, code } = req.body ?? {};
    if (!pendingToken || !code) throw new HttpError(400, "pendingToken and code are required");

    const userId = consumePendingLogin(pendingToken);
    const user = userId
      ? ((await db.prepare("SELECT * FROM users WHERE id = ?").get(userId)) as
          | { id: number; username: string; role: string; totp_secret: string | null }
          | undefined)
      : undefined;

    // Checked only after the lookup, with nothing awaited between the check, the code comparison
    // and recordFailure: on Postgres the lookup is a real round trip, so a parallel burst of
    // guesses (one pending token each) checked before it would all pass before any failure landed.
    const rateLimitKey = `logintotp:${clientIp(req)}`;
    const rateLimit = checkRateLimit(rateLimitKey);
    if (!rateLimit.allowed) {
      res.status(429).json({ error: "Too many failed attempts. Try again later.", retryAfterSeconds: rateLimit.retryAfterSeconds });
      return;
    }
    if (!user || !user.totp_secret || !verifyTotp(user.totp_secret, code)) {
      if (recordFailure(rateLimitKey)) logLockout(user?.id ?? null, user?.username ?? "unknown", "Login 2FA code", clientIp(req));
      throw new HttpError(401, "Invalid or expired code — log in again");
    }
    // No recordSuccess here: this bucket is per IP only, so a success clearing it would let a
    // second TOTP-enabled account's valid login reset failures accumulated guessing another's
    // code. Failures simply age out of the window instead.
    logAuditEvent(user.id, user.username, "login");

    const allowedTypes = (
      (await db.prepare("SELECT media_type FROM user_library_access WHERE user_id = ?").all(user.id)) as {
        media_type: string;
      }[]
    ).map((r) => r.media_type);

    const session = await createSession(user.id, req.header("User-Agent"));
    res.json({
      token: session.token,
      expiresAt: session.expiresAt,
      user: { id: user.id, username: user.username, role: user.role, allowedTypes },
    });
  })
);

/** Self-service two-factor for the currently logged-in account (household or admin-via-session —
 * not the legacy API-key admin, which has its own instance-wide TOTP under Settings). */
authRouter.post(
  "/totp/setup",
  asyncHandler(async (req, res) => {
    if (!req.auth?.user) throw new HttpError(401, "Not authenticated");
    const user = (await db.prepare("SELECT totp_secret, totp_enabled FROM users WHERE id = ?").get(req.auth.user.id)) as
      | { totp_secret: string | null; totp_enabled: number }
      | undefined;
    // Re-keying an already-enabled account needs proof of the *current* second factor first — a
    // session-token-only compromise (XSS, a leaked/shared token) could otherwise silently swap in
    // the attacker's own authenticator as the account's 2FA, invisibly to the real owner, since
    // "2FA enabled" in the UI wouldn't change. First-time setup has no prior secret to prove.
    if (user?.totp_enabled && (!user.totp_secret || !verifyTotp(user.totp_secret, req.body?.code ?? ""))) {
      throw new HttpError(400, "Enter your current 2FA code to set up a new one");
    }
    const secret = generateBase32Secret();
    await db.prepare("UPDATE users SET totp_secret = ? WHERE id = ?").run(secret, req.auth.user.id);
    res.json({ secret, otpauthUrl: buildOtpauthUrl(secret, req.auth.user.username) });
  })
);

authRouter.post(
  "/totp/verify",
  asyncHandler(async (req, res) => {
    if (!req.auth?.user) throw new HttpError(401, "Not authenticated");
    const user = (await db.prepare("SELECT totp_secret FROM users WHERE id = ?").get(req.auth.user.id)) as
      | { totp_secret: string | null }
      | undefined;
    if (!user?.totp_secret) throw new HttpError(400, "No pending TOTP setup — call /totp/setup first");
    if (!verifyTotp(user.totp_secret, req.body?.code ?? "")) throw new HttpError(400, "Invalid code");
    await db.prepare("UPDATE users SET totp_enabled = 1 WHERE id = ?").run(req.auth.user.id);
    res.status(204).send();
  })
);

authRouter.post(
  "/totp/disable",
  asyncHandler(async (req, res) => {
    if (!req.auth?.user) throw new HttpError(401, "Not authenticated");
    const user = (await db.prepare("SELECT totp_secret FROM users WHERE id = ?").get(req.auth.user.id)) as
      | { totp_secret: string | null }
      | undefined;
    // The client already collects and sends a code for this (Account.tsx's "Enter a code to
    // disable it") — it just wasn't being checked, so a hijacked session token alone could strip
    // 2FA from an account, defeating the point of 2FA surviving a token-only compromise.
    if (!user?.totp_secret || !verifyTotp(user.totp_secret, req.body?.code ?? "")) {
      throw new HttpError(400, "Invalid code");
    }
    await db.prepare("UPDATE users SET totp_enabled = 0, totp_secret = NULL WHERE id = ?").run(req.auth.user.id);
    res.status(204).send();
  })
);

/** Self-service password change for the logged-in account. The current password is asked for again,
 * and the 2FA code when the account has one, so a session token alone (a shared or leaked one, a
 * browser left open) can't take the account over. */
authRouter.post(
  "/password",
  asyncHandler(async (req, res) => {
    if (!req.auth?.user) throw new HttpError(401, "Not authenticated");
    const { currentPassword, newPassword, code } = req.body ?? {};
    if (typeof currentPassword !== "string" || !currentPassword) throw new HttpError(400, "currentPassword is required");
    if (typeof newPassword !== "string" || newPassword.length < 8) {
      throw new HttpError(400, "New password must be at least 8 characters");
    }

    // Keyed per account, not per IP: whoever holds the session would otherwise get unlimited guesses at the password.
    const rateLimitKey = `password:${req.auth.user.id}`;
    const rateLimit = checkRateLimit(rateLimitKey);
    if (!rateLimit.allowed) {
      res.status(429).json({ error: "Too many failed attempts. Try again later.", retryAfterSeconds: rateLimit.retryAfterSeconds });
      return;
    }
    // Counted before the first await and cleared on success, same as /login: parallel guesses can't all pass the check.
    recordFailure(rateLimitKey);

    const user = (await db.prepare("SELECT password_hash, totp_secret, totp_enabled FROM users WHERE id = ?").get(req.auth.user.id)) as
      | { password_hash: string; totp_secret: string | null; totp_enabled: number }
      | undefined;
    // A 400, not a 401: the web client reads a 401 as an expired session and signs the user out.
    if (!user || !verifyPassword(currentPassword, user.password_hash)) throw new HttpError(400, "Current password is incorrect");
    if (user.totp_enabled && (!user.totp_secret || !verifyTotp(user.totp_secret, typeof code === "string" ? code : ""))) {
      throw new HttpError(400, code ? "Invalid 2FA code" : "Enter your 2FA code to change your password");
    }
    recordSuccess(rateLimitKey);

    await db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(hashPassword(newPassword), req.auth.user.id);
    // Sessions opened under the old password end here, as with an admin's reset; the one making the change stays.
    await db
      .prepare("DELETE FROM sessions WHERE user_id = ? AND token <> ?")
      .run(req.auth.user.id, req.header("X-Session-Token") ?? "");
    logAuditEvent(req.auth.user.id, req.auth.user.username, "password_changed");
    res.status(204).send();
  })
);

/** A row id as it appears in a path; anything else would be an error from Postgres instead of "not found". */
const PASSKEY_ID = /^\d{1,9}$/;
const PASSKEY_NAME_PROBLEM = `Give the passkey a name of up to ${MAX_PASSKEY_NAME_LENGTH} characters`;

/** The logged-in account's passkeys: name and dates only, never the credential itself. */
authRouter.get(
  "/passkeys",
  asyncHandler(async (req, res) => {
    if (!req.auth?.user) throw new HttpError(401, "Not authenticated");
    res.json((await listPasskeys(req.auth.user.id)).map(toPasskeySummary));
  })
);

/** First step of adding a passkey to the logged-in account. The current password is asked for again, and the 2FA code
 * when the account has one, as for a password change: a session token alone (a shared or leaked one, a browser left
 * open) must not be enough to add a way of signing in that outlives it. */
authRouter.post(
  "/passkeys/register/options",
  asyncHandler(async (req, res) => {
    if (!req.auth?.user) throw new HttpError(401, "Not authenticated");
    const { currentPassword, code } = req.body ?? {};
    const name = cleanPasskeyName(req.body?.name);
    if (!name) throw new HttpError(400, PASSKEY_NAME_PROBLEM);
    if (typeof currentPassword !== "string" || !currentPassword) throw new HttpError(400, "currentPassword is required");
    const located = passkeySiteOf(req);
    if ("problem" in located) throw new HttpError(400, located.problem);

    // The same per-account bucket as POST /password: both guess at the same password, so they share one budget.
    const rateLimitKey = `password:${req.auth.user.id}`;
    const rateLimit = checkRateLimit(rateLimitKey);
    if (!rateLimit.allowed) {
      res.status(429).json({ error: "Too many failed attempts. Try again later.", retryAfterSeconds: rateLimit.retryAfterSeconds });
      return;
    }
    // Counted before the first await and cleared on success, same as /login: parallel guesses can't all pass the check.
    const startsLockout = recordFailure(rateLimitKey);

    const user = (await db.prepare("SELECT password_hash, totp_secret, totp_enabled FROM users WHERE id = ?").get(req.auth.user.id)) as
      | { password_hash: string; totp_secret: string | null; totp_enabled: number }
      | undefined;
    const passwordOk = !!user && verifyPassword(currentPassword, user.password_hash);
    const codeOk = !!user && (!user.totp_enabled || (!!user.totp_secret && verifyTotp(user.totp_secret, typeof code === "string" ? code : "")));
    if (!passwordOk || !codeOk) {
      if (startsLockout) logLockout(req.auth.user.id, req.auth.user.username, "Password to add a passkey", clientIp(req));
      // A 400, not a 401: the web client reads a 401 as an expired session and signs the user out.
      if (!passwordOk) throw new HttpError(400, "Current password is incorrect");
      throw new HttpError(400, code ? "Invalid 2FA code" : "Enter your 2FA code to add a passkey");
    }
    recordSuccess(rateLimitKey);

    const existing = await listPasskeys(req.auth.user.id);
    if (existing.length >= MAX_PASSKEYS_PER_USER) throw new HttpError(400, `An account can have up to ${MAX_PASSKEYS_PER_USER} passkeys. Remove one first.`);

    const options = await generateRegistrationOptions({
      rpName: PASSKEY_RP_NAME,
      rpID: located.site.rpId,
      userName: req.auth.user.username,
      userDisplayName: req.auth.user.displayName ?? req.auth.user.username,
      // The user handle the authenticator stores and hands back at sign-in: the account's id, nothing personal.
      userID: isoBase64URL.toBuffer(isoBase64URL.fromUTF8String(String(req.auth.user.id))),
      attestationType: "none",
      excludeCredentials: existing.map((row) => ({ id: row.credential_id, transports: transportsFromText(row.transports) })),
      // Sign-in asks for no username, so the authenticator has to keep the account with the key ("discoverable"),
      // and it has to check who is holding it (PIN, fingerprint, face): that is what makes a passkey two factors.
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    const token = createPasskeyCeremony({ kind: "registration", challenge: options.challenge, site: located.site, userId: req.auth.user.id, name });
    res.json({ token, options });
  })
);

/** Second step: the browser's answer to the options above. The token names the challenge it has to carry. */
authRouter.post(
  "/passkeys/register",
  asyncHandler(async (req, res) => {
    if (!req.auth?.user) throw new HttpError(401, "Not authenticated");
    const { token, response } = req.body ?? {};
    const ceremony = consumePasskeyCeremony(token, "registration");
    if (!ceremony || ceremony.userId !== req.auth.user.id) throw new HttpError(400, "This passkey request has expired. Start again.");

    let verification: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge: ceremony.challenge,
        expectedOrigin: ceremony.site.origin,
        expectedRPID: ceremony.site.rpId,
        requireUserVerification: true,
      });
    } catch {
      // The library's reason names internals (and can quote the challenge); the user only needs to know it failed.
      throw new HttpError(400, "The passkey could not be verified");
    }
    if (!verification.verified || !verification.registrationInfo.userVerified) throw new HttpError(400, "The passkey could not be verified");

    const { credential } = verification.registrationInfo;
    if (await db.prepare("SELECT id FROM passkeys WHERE credential_id = ?").get(credential.id)) {
      throw new HttpError(409, "This passkey is already added to an account");
    }
    const result = await db
      .prepare("INSERT INTO passkeys (user_id, credential_id, public_key, counter, transports, name, origin, rp_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(
        req.auth.user.id,
        credential.id,
        isoBase64URL.fromBuffer(credential.publicKey),
        credential.counter,
        transportsToText(credential.transports),
        ceremony.name,
        ceremony.site.origin,
        ceremony.site.rpId
      );
    logAuditEvent(req.auth.user.id, req.auth.user.username, "passkey_added", ceremony.name);
    const row = (await db.prepare("SELECT * FROM passkeys WHERE id = ?").get(Number(result.lastInsertRowid))) as PasskeyRow;
    res.status(201).json(toPasskeySummary(row));
  })
);

authRouter.patch(
  "/passkeys/:id",
  asyncHandler(async (req, res) => {
    if (!req.auth?.user) throw new HttpError(401, "Not authenticated");
    const name = cleanPasskeyName(req.body?.name);
    if (!name) throw new HttpError(400, PASSKEY_NAME_PROBLEM);
    if (!PASSKEY_ID.test(req.params.id)) throw new HttpError(404, "Passkey not found");
    // Looked up by owner as well as id: someone else's passkey is "not found", the same as one that does not exist.
    const result = await db.prepare("UPDATE passkeys SET name = ? WHERE id = ? AND user_id = ?").run(name, req.params.id, req.auth.user.id);
    if (result.changes === 0) throw new HttpError(404, "Passkey not found");
    res.status(204).send();
  })
);

/** Removing a passkey takes away a way of signing in and leaves the password (and 2FA) as they were, so being signed in is enough. */
authRouter.delete(
  "/passkeys/:id",
  asyncHandler(async (req, res) => {
    if (!req.auth?.user) throw new HttpError(401, "Not authenticated");
    const row = PASSKEY_ID.test(req.params.id)
      ? ((await db.prepare("SELECT name FROM passkeys WHERE id = ? AND user_id = ?").get(req.params.id, req.auth.user.id)) as { name: string } | undefined)
      : undefined;
    if (!row) throw new HttpError(404, "Passkey not found");
    await db.prepare("DELETE FROM passkeys WHERE id = ? AND user_id = ?").run(req.params.id, req.auth.user.id);
    logAuditEvent(req.auth.user.id, req.auth.user.username, "passkey_removed", row.name);
    res.status(204).send();
  })
);

/** Public — first step of signing in with a passkey. No username is asked for: the authenticator offers the passkeys it
 * holds for this address, and the one picked names the account. */
authRouter.post(
  "/passkeys/login/options",
  asyncHandler(async (req, res) => {
    const located = passkeySiteOf(req);
    if ("problem" in located) throw new HttpError(400, located.problem);
    const options = await generateAuthenticationOptions({ rpID: located.site.rpId, userVerification: "required" });
    res.json({ token: createPasskeyCeremony({ kind: "authentication", challenge: options.challenge }), options });
  })
);

/** Public — second step: the signed answer. A passkey that checked who is holding it is two factors by itself (the
 * device, and its PIN or biometric), so an account with 2FA is not asked for its code as well. */
authRouter.post(
  "/passkeys/login",
  asyncHandler(async (req, res) => {
    const { token, response } = req.body ?? {};
    if (typeof token !== "string" || !token || typeof response?.id !== "string") throw new HttpError(400, "token and response are required");

    // A signature can't be guessed, so this lockout only keeps one address from hammering the check. It is counted after
    // the answer was checked and never cleared by a success: the bucket is per address, and one account's sign-in
    // must not wipe the failures of attempts at another.
    const rateLimitKey = `passkey:${clientIp(req)}`;
    const rateLimit = checkRateLimit(rateLimitKey);
    if (!rateLimit.allowed) {
      res.status(429).json({ error: "Too many failed attempts. Try again later.", retryAfterSeconds: rateLimit.retryAfterSeconds });
      return;
    }

    const ceremony = consumePasskeyCeremony(token, "authentication");
    const passkey = ceremony
      ? ((await db.prepare("SELECT * FROM passkeys WHERE credential_id = ?").get(response.id)) as PasskeyRow | undefined)
      : undefined;
    const user = passkey
      ? ((await db.prepare("SELECT id, username, role FROM users WHERE id = ?").get(passkey.user_id)) as
          | { id: number; username: string; role: string }
          | undefined)
      : undefined;

    let newCounter: number | null = null;
    if (ceremony && passkey && user) {
      try {
        // Checked against the address the passkey was added at, not against anything this request says about itself.
        const verification = await verifyAuthenticationResponse({
          response,
          expectedChallenge: ceremony.challenge,
          expectedOrigin: passkey.origin,
          expectedRPID: passkey.rp_id,
          credential: {
            id: passkey.credential_id,
            publicKey: isoBase64URL.toBuffer(passkey.public_key),
            counter: Number(passkey.counter),
            transports: transportsFromText(passkey.transports),
          },
          requireUserVerification: true,
        });
        const handle = response.response?.userHandle;
        const handleOk = handle === undefined || handle === null || handle === isoBase64URL.fromUTF8String(String(user.id));
        if (verification.verified && verification.authenticationInfo.userVerified && handleOk) newCounter = verification.authenticationInfo.newCounter;
      } catch {
        // A wrong challenge, origin, RP ID or signature, a missing user-verification flag, a counter that went backwards
        // (a copied authenticator): all the same refusal below.
      }
    }
    if (!passkey || !user || newCounter === null) {
      logAuditEvent(user?.id ?? null, user?.username ?? "unknown", "login_failed", "Passkey");
      if (recordFailure(rateLimitKey)) logLockout(user?.id ?? null, user?.username ?? "unknown", "Passkey sign-in", clientIp(req));
      // One answer for every reason, so it does not tell a stranger whether a passkey exists.
      throw new HttpError(401, "Passkey sign-in failed. Try again, or sign in with your password.");
    }

    await db.prepare(`UPDATE passkeys SET counter = ?, last_used_at = ${nowExpr(db)} WHERE id = ?`).run(newCounter, passkey.id);
    logAuditEvent(user.id, user.username, "login", `Passkey: ${passkey.name}`);
    const allowedTypes = (
      (await db.prepare("SELECT media_type FROM user_library_access WHERE user_id = ?").all(user.id)) as {
        media_type: string;
      }[]
    ).map((r) => r.media_type);

    const session = await createSession(user.id, req.header("User-Agent"));
    res.json({
      token: session.token,
      expiresAt: session.expiresAt,
      user: { id: user.id, username: user.username, role: user.role, allowedTypes },
    });
  })
);

/** Self-service profile fields — display name, bio, and a free-form list of social/website links.
 * Deliberately NOT the username here: that stays admin-managed via PATCH /api/users/:id (a
 * household account can't rename itself), same boundary the TOTP routes above already
 * draw between "manage my own account" and "manage the account." */
authRouter.patch(
  "/me",
  asyncHandler(async (req, res) => {
    if (!req.auth?.user) throw new HttpError(401, "Not authenticated");
    const b = req.body ?? {};
    const socialLinks = Array.isArray(b.socialLinks)
      ? b.socialLinks
          .filter((l: any) => l && typeof l.label === "string" && typeof l.url === "string" && l.label.trim() && l.url.trim())
          .map((l: any) => ({ label: l.label.trim(), url: l.url.trim() }))
      : [];
    await db
      .prepare("UPDATE users SET display_name = ?, bio = ?, social_links = ? WHERE id = ?")
      .run(b.displayName?.trim() || null, b.bio?.trim() || null, JSON.stringify(socialLinks), req.auth.user.id);
    res.status(204).send();
  })
);

authRouter.post(
  "/me/avatar",
  avatarUpload.single("file"),
  asyncHandler(async (req, res) => {
    if (!req.auth?.user) throw new HttpError(401, "Not authenticated");
    if (!req.file) throw new HttpError(400, "file is required (multipart form field \"file\"), and must be a JPEG/PNG/WebP/GIF image");

    const ext = AVATAR_EXTENSION_BY_MIMETYPE[req.file.mimetype];
    fs.mkdirSync(AVATAR_DIR, { recursive: true });
    // Clears out a previous avatar under any of the other extensions first — otherwise switching
    // from a .png to a .jpg avatar would leave the old .png sitting on disk forever, orphaned once
    // avatar_path below points at the new file instead.
    for (const oldExt of Object.values(AVATAR_EXTENSION_BY_MIMETYPE)) {
      try {
        fs.unlinkSync(path.join(AVATAR_DIR, `user-${req.auth.user.id}${oldExt}`));
      } catch {
        // no existing avatar with this extension, nothing to clean up
      }
    }
    const fileName = `user-${req.auth.user.id}${ext}`;
    fs.writeFileSync(path.join(AVATAR_DIR, fileName), req.file.buffer);
    await db.prepare("UPDATE users SET avatar_path = ? WHERE id = ?").run(fileName, req.auth.user.id);
    res.json({ avatarPath: fileName });
  })
);

/** Not gated to "only the logged-in user's own id" — every account in a household can see every
 * other account's display name/avatar already (Users.tsx lists them all for an admin, and a
 * shared-library household has no real privacy boundary between its own members), so there's
 * nothing an avatar image itself would leak that isn't already visible elsewhere. Still requires
 * *some* valid session/API key, same as every other route under /auth and /api. */
authRouter.get(
  "/me/avatar/:userId",
  asyncHandler(async (req, res) => {
    const user = (await db.prepare("SELECT avatar_path FROM users WHERE id = ?").get(req.params.userId)) as { avatar_path: string | null } | undefined;
    if (!user?.avatar_path) throw new HttpError(404, "No avatar set");
    streamFileWithRangeSupport(req, res, path.join(AVATAR_DIR, user.avatar_path));
  })
);

/** A single-use ticket for opening one of the SSE streams (see mintStreamTicket in middleware/auth.ts). */
authRouter.post("/stream-ticket", (req, res) => {
  const ticket = mintStreamTicket(req);
  if (!ticket) throw new HttpError(401, "Not authenticated");
  res.json(ticket);
});

authRouter.post(
  "/logout",
  asyncHandler(async (req, res) => {
    const token = req.header("X-Session-Token");
    if (token) await destroySession(token);
    if (req.auth?.user) logAuditEvent(req.auth.user.id, req.auth.user.username, "logout");
    res.status(204).send();
  })
);

authRouter.get(
  "/me",
  asyncHandler(async (req, res) => {
    if (req.auth?.user) {
      res.json({ isAdmin: req.auth.isAdmin, user: req.auth.user });
      return;
    }
    if (req.auth?.isAdmin) {
      res.json({ isAdmin: true });
      return;
    }
    throw new HttpError(401, "Not authenticated");
  })
);
