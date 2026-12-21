import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import request from "supertest";
import type { Express } from "express";
import { setupTestDb } from "./helpers/testDb.js";
import { SoftAuthenticator, type CeremonyOverrides } from "./helpers/softAuthenticator.js";

/**
 * Passkeys end to end against the real routes and the real @simplewebauthn/server verification: the answers come from
 * a software authenticator (helpers/softAuthenticator.ts), never from a mocked verify function.
 */

const ORIGIN = "https://media.example.test";
const HOST = "media.example.test";

let app: Express;
let db: Awaited<ReturnType<typeof setupTestDb>>["db"];
let apiKey: string;

/** RFC 6238 code for `secretBase32` right now: a reference computation, independent of totp.ts. */
function currentTotpCode(secretBase32: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const char of secretBase32) bits += alphabet.indexOf(char).toString(2).padStart(5, "0");
  const key: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) key.push(parseInt(bits.slice(i, i + 8), 2));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000 / 30)));
  const hmac = crypto.createHmac("sha1", Buffer.from(key)).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) | ((hmac[offset + 1] & 0xff) << 16) | ((hmac[offset + 2] & 0xff) << 8) | (hmac[offset + 3] & 0xff);
  return String(binary % 10 ** 6).padStart(6, "0");
}

interface Account {
  id: number;
  username: string;
  password: string;
  session: string;
}

let accountNumber = 0;

/** A new account with a session of its own, signed in through the real login route. */
async function newAccount(role: "user" | "admin" = "user"): Promise<Account> {
  const { hashPassword } = await import("../src/services/auth.js");
  const username = `passkey-${role}-${++accountNumber}`;
  const password = crypto.randomBytes(12).toString("hex");
  const id = Number((await db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, ?)").run(username, hashPassword(password), role)).lastInsertRowid);
  const login = await request(app).post("/api/auth/login").send({ username, password });
  expect(login.status).toBe(200);
  return { id, username, password, session: login.body.token };
}

/** Every request as a browser on ORIGIN would send it. `ip` gives a test its own lockout bucket. */
function browserPost(path: string, options: { session?: string; origin?: string | null; host?: string; ip?: string } = {}) {
  const req = request(app).post(path).set("Host", options.host ?? HOST);
  if (options.origin !== null) req.set("Origin", options.origin ?? ORIGIN);
  if (options.session) req.set("X-Session-Token", options.session);
  if (options.ip) req.set("X-Real-IP", options.ip);
  return req;
}

function beginRegistration(account: Account, body: Record<string, unknown> = {}) {
  return browserPost("/api/auth/passkeys/register/options", { session: account.session }).send({ name: "Test key", currentPassword: account.password, ...body });
}

/** Adds a passkey to the account through both registration steps and returns the authenticator that holds it. */
async function addPasskey(account: Account, name = "Test key"): Promise<{ authenticator: SoftAuthenticator; passkeyId: number; credentialId: string }> {
  const authenticator = new SoftAuthenticator(ORIGIN);
  const begin = await beginRegistration(account, { name });
  expect(begin.status).toBe(200);
  const response = authenticator.create(begin.body.options);
  const finish = await browserPost("/api/auth/passkeys/register", { session: account.session }).send({ token: begin.body.token, response });
  expect(finish.status).toBe(201);
  return { authenticator, passkeyId: finish.body.id, credentialId: response.id };
}

let nextIp = 1;
/** An address no other test has used, so one test's failed sign-ins never count toward another's lockout. */
const freshIp = () => `198.51.100.${nextIp++}`;

/** Both sign-in steps. The answer is built with `overrides`; `ip` is where the request comes from. */
async function signIn(authenticator: SoftAuthenticator, overrides: CeremonyOverrides = {}, ip = freshIp()) {
  const begin = await browserPost("/api/auth/passkeys/login/options", { ip }).send({});
  expect(begin.status).toBe(200);
  return browserPost("/api/auth/passkeys/login", { ip }).send({ token: begin.body.token, response: authenticator.get(begin.body.options, overrides) });
}

async function auditRows(eventType: string, userId: number): Promise<{ username: string; detail: string | null }[]> {
  let rows: { username: string; detail: string | null }[] = [];
  // The audit log is written without being awaited, so give it a moment.
  for (let attempt = 0; attempt < 20 && rows.length === 0; attempt++) {
    rows = (await db.prepare("SELECT username, detail FROM audit_log WHERE event_type = ? AND user_id = ?").all(eventType, userId)) as typeof rows;
    if (rows.length === 0) await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return rows;
}

describe("passkeys", () => {
  beforeAll(async () => {
    ({ app, db, apiKey } = await setupTestDb());
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const { deleteSetting } = await import("../src/services/settingsStore.js");
    deleteSetting("externalUrl");
  });

  describe("adding a passkey", () => {
    it("needs a signed-in account: no credential is a 401, and the API key alone has no account to add one to", async () => {
      expect((await browserPost("/api/auth/passkeys/register/options").send({ name: "k", currentPassword: "x" })).status).toBe(401);
      const withKey = await browserPost("/api/auth/passkeys/register/options").set("X-Api-Key", apiKey).send({ name: "k", currentPassword: "x" });
      expect(withKey.status).toBe(401);
      expect((await request(app).get("/api/auth/passkeys")).status).toBe(401);
    });

    it("is refused without the current password, and without a usable name", async () => {
      const account = await newAccount();
      const noPassword = await beginRegistration(account, { currentPassword: undefined });
      expect(noPassword.status).toBe(400);
      expect(noPassword.body.error).toMatch(/currentPassword/);
      expect((await beginRegistration(account, { name: "   " })).status).toBe(400);
      expect((await beginRegistration(account, { name: "x".repeat(65) })).status).toBe(400);
      expect((await db.prepare("SELECT id FROM passkeys WHERE user_id = ?").all(account.id)).length).toBe(0);
    });

    it("is refused with a wrong password, which counts toward the lockout and is written to the audit log", async () => {
      const account = await newAccount();
      for (let attempt = 0; attempt < 10; attempt++) {
        const wrong = await beginRegistration(account, { currentPassword: "not-the-password" });
        expect(wrong.status).toBe(400);
        expect(wrong.body.error).toBe("Current password is incorrect");
        expect(wrong.body.options).toBeUndefined();
      }
      // Locked out now, even with the right password, and on the password-change route too: they share the budget.
      const locked = await beginRegistration(account);
      expect(locked.status).toBe(429);
      expect(locked.body.retryAfterSeconds).toBeGreaterThan(0);
      const change = await request(app).post("/api/auth/password").set("X-Session-Token", account.session).send({ currentPassword: account.password, newPassword: "another-password" });
      expect(change.status).toBe(429);
      const lockouts = await auditRows("lockout", account.id);
      expect(lockouts).toHaveLength(1);
      expect(lockouts[0].detail).toMatch(/Password to add a passkey/);
    });

    it("a right password clears the earlier failures, as a successful login does", async () => {
      const account = await newAccount();
      for (let round = 0; round < 3; round++) {
        for (let attempt = 0; attempt < 6; attempt++) expect((await beginRegistration(account, { currentPassword: "wrong" })).status).toBe(400);
        expect((await beginRegistration(account)).status).toBe(200);
      }
    });

    it("asks for the 2FA code as well when the account has two-factor on", async () => {
      const account = await newAccount();
      const { generateBase32Secret } = await import("../src/services/totp.js");
      const secret = generateBase32Secret();
      await db.prepare("UPDATE users SET totp_secret = ?, totp_enabled = 1 WHERE id = ?").run(secret, account.id);

      const noCode = await beginRegistration(account);
      expect(noCode.status).toBe(400);
      expect(noCode.body.error).toBe("Enter your 2FA code to add a passkey");
      const wrongCode = await beginRegistration(account, { code: "000000" === currentTotpCode(secret) ? "111111" : "000000" });
      expect(wrongCode.status).toBe(400);
      expect(wrongCode.body.error).toBe("Invalid 2FA code");
      // The right code with a wrong password is still refused.
      expect((await beginRegistration(account, { currentPassword: "wrong", code: currentTotpCode(secret) })).status).toBe(400);

      const ok = await beginRegistration(account, { code: currentTotpCode(secret) });
      expect(ok.status).toBe(200);
      expect(ok.body.options.challenge).toBeTruthy();
    });

    it("hands out options that require a discoverable passkey with user verification, for the page's own host", async () => {
      const account = await newAccount();
      const begin = await beginRegistration(account);
      expect(begin.status).toBe(200);
      const { options, token } = begin.body;
      expect(typeof token).toBe("string");
      expect(options.rp).toEqual({ name: "AoNarr", id: HOST });
      expect(options.user.name).toBe(account.username);
      expect(Buffer.from(options.user.id, "base64url").toString()).toBe(String(account.id));
      expect(options.authenticatorSelection.userVerification).toBe("required");
      expect(options.authenticatorSelection.residentKey).toBe("required");
      expect(options.attestation).toBe("none");
    });

    it("only starts from an address that is this instance", async () => {
      const account = await newAccount();
      const begin = (options: Parameters<typeof browserPost>[1]) =>
        browserPost("/api/auth/passkeys/register/options", { session: account.session, ...options }).send({ name: "k", currentPassword: account.password });

      expect((await begin({ origin: null })).status).toBe(400);
      // The page says it is one site while the request was addressed to another.
      const foreign = await begin({ origin: "https://evil.example.test" });
      expect(foreign.status).toBe(400);
      expect(foreign.body.error).toMatch(/External URL/);
      // Same host name, another port: a different app on the same machine.
      expect((await begin({ origin: "https://media.example.test:8443" })).status).toBe(400);
      // Browsers run passkeys on HTTPS and on http://localhost only, and never for an IP address.
      expect((await begin({ origin: "http://media.example.test" })).body.error).toMatch(/HTTPS/);
      expect((await begin({ origin: "https://192.0.2.10", host: "192.0.2.10" })).body.error).toMatch(/IP address/);
      expect((await begin({ origin: "https://[2001:db8::1]", host: "[2001:db8::1]" })).body.error).toMatch(/IP address/);
      expect((await begin({ origin: "file://media.example.test" })).status).toBe(400);

      const local = await begin({ origin: "http://localhost:8989", host: "localhost:8989" });
      expect(local.status).toBe(200);
      expect(local.body.options.rp.id).toBe("localhost");
    });

    it("accepts the External URL's address behind a proxy that rewrites Host", async () => {
      const account = await newAccount();
      const begin = () =>
        browserPost("/api/auth/passkeys/register/options", { session: account.session, origin: "https://public.example.test", host: "aonarr:8989" }).send({
          name: "k",
          currentPassword: account.password,
        });
      expect((await begin()).status).toBe(400);
      const { setSetting } = await import("../src/services/settingsStore.js");
      setSetting("externalUrl", "https://public.example.test/aonarr/");
      const ok = await begin();
      expect(ok.status).toBe(200);
      expect(ok.body.options.rp.id).toBe("public.example.test");
    });

    it("works for a household account and for an admin account, and lists only names and dates", async () => {
      for (const role of ["user", "admin"] as const) {
        const account = await newAccount(role);
        const { passkeyId, credentialId } = await addPasskey(account, `${role} laptop`);
        const list = await request(app).get("/api/auth/passkeys").set("X-Session-Token", account.session);
        expect(list.status).toBe(200);
        expect(list.body).toHaveLength(1);
        expect(Object.keys(list.body[0]).sort()).toEqual(["createdAt", "id", "lastUsedAt", "name"]);
        expect(list.body[0]).toMatchObject({ id: passkeyId, name: `${role} laptop`, lastUsedAt: null });
        expect(list.body[0].createdAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

        const row = (await db.prepare("SELECT * FROM passkeys WHERE id = ?").get(passkeyId)) as any;
        expect(row).toMatchObject({ user_id: account.id, credential_id: credentialId, origin: ORIGIN, rp_id: HOST, transports: '["internal"]' });
        expect(Number(row.counter)).toBe(0);
        expect((await auditRows("passkey_added", account.id))[0]).toMatchObject({ username: account.username, detail: `${role} laptop` });
      }
    });

    describe("the answer is really verified", () => {
      async function finishWith(overrides: CeremonyOverrides, authenticatorOrigin = ORIGIN) {
        const account = await newAccount();
        const begin = await beginRegistration(account);
        const response = new SoftAuthenticator(authenticatorOrigin).create(begin.body.options, overrides);
        const finish = await browserPost("/api/auth/passkeys/register", { session: account.session }).send({ token: begin.body.token, response });
        return { finish, account };
      }

      it.each([
        ["a challenge the server did not issue", { challenge: Buffer.from("made-up-challenge").toString("base64url") }],
        ["another site's origin", { origin: "https://evil.example.test" }],
        ["the same host on another port", { origin: "https://media.example.test:8443" }],
        ["another RP ID", { rpId: "evil.example.test" }],
        ["no user verification", { userVerified: false }],
      ] as [string, CeremonyOverrides][])("refuses %s", async (_name, overrides) => {
        const { finish, account } = await finishWith(overrides);
        expect(finish.status).toBe(400);
        expect(finish.body.error).toBe("The passkey could not be verified");
        expect((await db.prepare("SELECT id FROM passkeys WHERE user_id = ?").all(account.id)).length).toBe(0);
      });

      it("refuses a token used a second time, an unknown token, and one that belongs to another account", async () => {
        const account = await newAccount();
        const begin = await beginRegistration(account);
        const authenticator = new SoftAuthenticator(ORIGIN);
        const finish = (session: string, token: unknown) =>
          browserPost("/api/auth/passkeys/register", { session }).send({ token, response: authenticator.create(begin.body.options) });
        expect((await finish(account.session, begin.body.token)).status).toBe(201);
        expect((await finish(account.session, begin.body.token)).status).toBe(400);
        expect((await finish(account.session, "never-issued")).status).toBe(400);
        expect((await finish(account.session, undefined)).status).toBe(400);

        const other = await newAccount();
        const theirs = await beginRegistration(account);
        const stolen = await finish(other.session, theirs.body.token);
        expect(stolen.status).toBe(400);
        expect((await db.prepare("SELECT id FROM passkeys WHERE user_id = ?").all(other.id)).length).toBe(0);
        // Trying it spent the token: the owner has to start again too.
        expect((await finish(account.session, theirs.body.token)).status).toBe(400);
      });

      it("refuses a challenge older than five minutes", async () => {
        const account = await newAccount();
        const begin = await beginRegistration(account);
        const response = new SoftAuthenticator(ORIGIN).create(begin.body.options);
        const realNow = Date.now();
        vi.spyOn(Date, "now").mockReturnValue(realNow + 5 * 60 * 1000 + 1000);
        const finish = await browserPost("/api/auth/passkeys/register", { session: account.session }).send({ token: begin.body.token, response });
        expect(finish.status).toBe(400);
        expect(finish.body.error).toMatch(/expired/);
      });

      it("refuses a sign-in challenge as a registration challenge", async () => {
        const account = await newAccount();
        const begin = await beginRegistration(account);
        const signInBegin = await browserPost("/api/auth/passkeys/login/options").send({});
        const response = new SoftAuthenticator(ORIGIN).create({ ...begin.body.options, challenge: signInBegin.body.options.challenge });
        const finish = await browserPost("/api/auth/passkeys/register", { session: account.session }).send({ token: signInBegin.body.token, response });
        expect(finish.status).toBe(400);
      });

      it("tells the browser which passkeys the account already has, and refuses a passkey id that is already stored", async () => {
        const account = await newAccount();
        const { credentialId } = await addPasskey(account);
        const again = await beginRegistration(account);
        expect(again.body.options.excludeCredentials).toEqual([{ id: credentialId, type: "public-key", transports: ["internal"] }]);

        const other = await newAccount();
        const begin = await beginRegistration(other);
        const response = new SoftAuthenticator(ORIGIN).create(begin.body.options, {}, credentialId);
        const finish = await browserPost("/api/auth/passkeys/register", { session: other.session }).send({ token: begin.body.token, response });
        expect(finish.status).toBe(409);
        expect((await db.prepare("SELECT id FROM passkeys WHERE user_id = ?").all(other.id)).length).toBe(0);
      });
    });
  });

  describe("signing in with a passkey", () => {
    it("is open: both steps answer without a credential", async () => {
      const { isOpenApiPath } = await import("../src/middleware/auth.js");
      expect(isOpenApiPath("POST", "/auth/passkeys/login/options")).toBe(true);
      expect(isOpenApiPath("POST", "/auth/passkeys/login")).toBe(true);
      expect(isOpenApiPath("POST", "/auth/passkeys/register/options")).toBe(false);
      expect(isOpenApiPath("POST", "/auth/passkeys/register")).toBe(false);
      expect(isOpenApiPath("GET", "/auth/passkeys")).toBe(false);

      const begin = await browserPost("/api/auth/passkeys/login/options").send({});
      expect(begin.status).toBe(200);
      expect(begin.body.options.rpId).toBe(HOST);
      expect(begin.body.options.userVerification).toBe("required");
      // No allow list: the authenticator offers what it holds, so no username is asked for and none is confirmed.
      expect(begin.body.options.allowCredentials).toBeUndefined();
      expect((await browserPost("/api/auth/passkeys/login/options", { origin: "https://evil.example.test" }).send({})).status).toBe(400);
      expect((await browserPost("/api/auth/passkeys/login", { ip: freshIp() }).send({})).status).toBe(400);
    });

    it("gives an admin account a working admin session", async () => {
      const account = await newAccount("admin");
      const { authenticator, passkeyId } = await addPasskey(account, "Admin phone");
      const res = await signIn(authenticator);
      expect(res.status).toBe(200);
      expect(res.body.user).toEqual({ id: account.id, username: account.username, role: "admin", allowedTypes: [] });
      expect(res.body.token).not.toBe(account.session);
      expect(new Date(res.body.expiresAt).getTime()).toBeGreaterThan(Date.now());

      const me = await request(app).get("/api/auth/me").set("X-Session-Token", res.body.token);
      expect(me.status).toBe(200);
      expect(me.body.isAdmin).toBe(true);
      expect((await request(app).get("/api/users").set("X-Session-Token", res.body.token)).status).toBe(200);

      const row = (await db.prepare("SELECT counter, last_used_at FROM passkeys WHERE id = ?").get(passkeyId)) as any;
      expect(Number(row.counter)).toBe(1);
      expect(row.last_used_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      const logins = await auditRows("login", account.id);
      expect(logins.some((entry) => entry.detail === "Passkey: Admin phone")).toBe(true);
    });

    it("gives a household account a household session, not an admin one", async () => {
      const account = await newAccount("user");
      await db.prepare("INSERT INTO user_library_access (user_id, media_type) VALUES (?, 'movie')").run(account.id);
      const { authenticator } = await addPasskey(account);
      const res = await signIn(authenticator);
      expect(res.status).toBe(200);
      expect(res.body.user).toEqual({ id: account.id, username: account.username, role: "user", allowedTypes: ["movie"] });

      const me = await request(app).get("/api/auth/me").set("X-Session-Token", res.body.token);
      expect(me.body.isAdmin).toBe(false);
      expect(me.body.user.id).toBe(account.id);
      expect((await request(app).get("/api/users").set("X-Session-Token", res.body.token)).status).toBe(403);
      expect((await request(app).get("/api/settings").set("X-Session-Token", res.body.token)).status).toBe(403);
    });

    it("does not ask an account with two-factor on for its code: the verified passkey is two factors already", async () => {
      const account = await newAccount();
      const { authenticator } = await addPasskey(account);
      const { generateBase32Secret } = await import("../src/services/totp.js");
      await db.prepare("UPDATE users SET totp_secret = ?, totp_enabled = 1 WHERE id = ?").run(generateBase32Secret(), account.id);
      const res = await signIn(authenticator);
      expect(res.status).toBe(200);
      expect(res.body.totpRequired).toBeUndefined();
      expect((await request(app).get("/api/auth/me").set("X-Session-Token", res.body.token)).status).toBe(200);
      // The password login of the same account still stops at the code.
      const password = await request(app).post("/api/auth/login").send({ username: account.username, password: account.password });
      expect(password.body.totpRequired).toBe(true);
      expect(password.body.token).toBeUndefined();
    });

    it("signs in again and again while the counter goes up", async () => {
      const account = await newAccount();
      const { authenticator } = await addPasskey(account);
      for (let round = 0; round < 3; round++) expect((await signIn(authenticator)).status).toBe(200);
    });

    describe("the answer is really verified", () => {
      const REFUSAL = "Passkey sign-in failed. Try again, or sign in with your password.";

      it.each([
        ["a challenge the server did not issue", { challenge: Buffer.from("made-up-challenge").toString("base64url") }],
        ["another site's origin", { origin: "https://evil.example.test" }],
        ["the same host on another port", { origin: "https://media.example.test:8443" }],
        ["plain http on the same host", { origin: "http://media.example.test" }],
        ["another RP ID", { rpId: "evil.example.test" }],
        ["no user verification", { userVerified: false }],
        ["a tampered signature", { tamperSignature: true }],
      ] as [string, CeremonyOverrides][])("refuses %s", async (_name, overrides) => {
        const account = await newAccount();
        const { authenticator, passkeyId } = await addPasskey(account);
        const res = await signIn(authenticator, overrides);
        expect(res.status).toBe(401);
        expect(res.body).toEqual({ error: REFUSAL });
        const row = (await db.prepare("SELECT counter, last_used_at FROM passkeys WHERE id = ?").get(passkeyId)) as any;
        expect(Number(row.counter)).toBe(0);
        expect(row.last_used_at).toBeNull();
        expect((await db.prepare("SELECT token FROM sessions WHERE user_id = ?").all(account.id)).length).toBe(1);
        expect((await auditRows("login_failed", account.id))[0]).toMatchObject({ username: account.username, detail: "Passkey" });
        // The right answer still works afterwards.
        expect((await signIn(authenticator)).status).toBe(200);
      });

      it("refuses an origin the request claims for itself when the passkey was added somewhere else", async () => {
        const account = await newAccount();
        const { authenticator } = await addPasskey(account);
        // Another app on the same host name, on its own port, gets the passkey to sign for it (the RP ID is the bare host
        // name), then replays the answer here with headers that agree with it.
        const origin = "https://media.example.test:8443";
        const ip = freshIp();
        const begin = await browserPost("/api/auth/passkeys/login/options", { origin, host: "media.example.test:8443", ip }).send({});
        expect(begin.status).toBe(200);
        const res = await browserPost("/api/auth/passkeys/login", { origin, host: "media.example.test:8443", ip }).send({
          token: begin.body.token,
          response: authenticator.get(begin.body.options, { origin }),
        });
        expect(res.status).toBe(401);
      });

      it("refuses a replayed answer: a challenge is good once", async () => {
        const account = await newAccount();
        const { authenticator } = await addPasskey(account);
        const ip = freshIp();
        const begin = await browserPost("/api/auth/passkeys/login/options", { ip }).send({});
        const body = { token: begin.body.token, response: authenticator.get(begin.body.options) };
        expect((await browserPost("/api/auth/passkeys/login", { ip }).send(body)).status).toBe(200);
        const replay = await browserPost("/api/auth/passkeys/login", { ip }).send(body);
        expect(replay.status).toBe(401);
        expect(replay.body).toEqual({ error: REFUSAL });
      });

      it("refuses the same signed answer under a fresh challenge token", async () => {
        const account = await newAccount();
        const { authenticator } = await addPasskey(account);
        const ip = freshIp();
        const first = await browserPost("/api/auth/passkeys/login/options", { ip }).send({});
        const response = authenticator.get(first.body.options);
        expect((await browserPost("/api/auth/passkeys/login", { ip }).send({ token: first.body.token, response })).status).toBe(200);
        const second = await browserPost("/api/auth/passkeys/login/options", { ip }).send({});
        expect((await browserPost("/api/auth/passkeys/login", { ip }).send({ token: second.body.token, response })).status).toBe(401);
      });

      it("refuses a challenge older than five minutes", async () => {
        const account = await newAccount();
        const { authenticator } = await addPasskey(account);
        const ip = freshIp();
        const begin = await browserPost("/api/auth/passkeys/login/options", { ip }).send({});
        const response = authenticator.get(begin.body.options);
        const realNow = Date.now();
        vi.spyOn(Date, "now").mockReturnValue(realNow + 5 * 60 * 1000 + 1000);
        expect((await browserPost("/api/auth/passkeys/login", { ip }).send({ token: begin.body.token, response })).status).toBe(401);
      });

      it("refuses a registration challenge as a sign-in challenge", async () => {
        const account = await newAccount();
        const { authenticator } = await addPasskey(account);
        const registration = await beginRegistration(account);
        const response = authenticator.get({ challenge: registration.body.options.challenge, rpId: HOST });
        expect((await browserPost("/api/auth/passkeys/login", { ip: freshIp() }).send({ token: registration.body.token, response })).status).toBe(401);
      });

      it("refuses a passkey the server does not know, with the same answer as any other failure", async () => {
        const stranger = new SoftAuthenticator(ORIGIN);
        stranger.create({ rp: { name: "AoNarr", id: HOST }, user: { id: "MQ", name: "x", displayName: "x" }, challenge: "x", pubKeyCredParams: [] });
        const res = await signIn(stranger);
        expect(res.status).toBe(401);
        expect(res.body).toEqual({ error: REFUSAL });
      });

      it("refuses a known passkey id signed with another key", async () => {
        const account = await newAccount();
        const { authenticator, credentialId } = await addPasskey(account);
        expect((await signIn(authenticator.forgeCopyOf(credentialId))).status).toBe(401);
      });

      it("refuses a counter that did not go up (a copied authenticator), and keeps the stored one", async () => {
        const account = await newAccount();
        const { authenticator, passkeyId } = await addPasskey(account);
        expect((await signIn(authenticator, { counter: 5 })).status).toBe(200);
        expect((await signIn(authenticator, { counter: 5 })).status).toBe(401);
        expect((await signIn(authenticator, { counter: 3 })).status).toBe(401);
        expect(Number(((await db.prepare("SELECT counter FROM passkeys WHERE id = ?").get(passkeyId)) as any).counter)).toBe(5);
        expect((await signIn(authenticator, { counter: 6 })).status).toBe(200);
      });

      it("refuses a passkey that answers for another account than the one it belongs to", async () => {
        const account = await newAccount();
        const { authenticator, passkeyId } = await addPasskey(account);
        const other = await newAccount();
        await db.prepare("UPDATE passkeys SET user_id = ? WHERE id = ?").run(other.id, passkeyId);
        expect((await signIn(authenticator)).status).toBe(401);
      });
    });

    it("counts failed sign-ins toward a lockout of the address, which a later valid sign-in from it does not lift", async () => {
      const account = await newAccount();
      const { authenticator } = await addPasskey(account);
      const ip = "203.0.113.77";
      for (let attempt = 0; attempt < 10; attempt++) expect((await signIn(authenticator, { tamperSignature: true }, ip)).status).toBe(401);
      const locked = await signIn(authenticator, {}, ip);
      expect(locked.status).toBe(429);
      expect(locked.body.retryAfterSeconds).toBeGreaterThan(0);
      const lockouts = (await auditRows("lockout", account.id)).filter((entry) => entry.detail?.includes(ip));
      expect(lockouts).toHaveLength(1);
      expect(lockouts[0].detail).toBe(`Passkey sign-in, from ${ip}`);
      // Another address is not affected.
      expect((await signIn(authenticator)).status).toBe(200);
    });

    it("a valid sign-in does not wipe the failures counted against the address", async () => {
      const account = await newAccount();
      const { authenticator } = await addPasskey(account);
      const ip = "203.0.113.78";
      for (let attempt = 0; attempt < 9; attempt++) expect((await signIn(authenticator, { tamperSignature: true }, ip)).status).toBe(401);
      expect((await signIn(authenticator, {}, ip)).status).toBe(200);
      expect((await signIn(authenticator, { tamperSignature: true }, ip)).status).toBe(401);
      expect((await signIn(authenticator, {}, ip)).status).toBe(429);
    });
  });

  describe("managing passkeys", () => {
    it("renames and removes the account's own passkeys", async () => {
      const account = await newAccount();
      const { authenticator, passkeyId } = await addPasskey(account, "Old name");
      const rename = (name: unknown) => request(app).patch(`/api/auth/passkeys/${passkeyId}`).set("X-Session-Token", account.session).send({ name });
      expect((await rename("  New name  ")).status).toBe(204);
      expect((await rename("")).status).toBe(400);
      expect((await rename("x".repeat(65))).status).toBe(400);
      expect((await rename(42)).status).toBe(400);
      expect((await request(app).get("/api/auth/passkeys").set("X-Session-Token", account.session)).body[0].name).toBe("New name");

      expect((await request(app).delete(`/api/auth/passkeys/${passkeyId}`).set("X-Session-Token", account.session)).status).toBe(204);
      expect((await request(app).get("/api/auth/passkeys").set("X-Session-Token", account.session)).body).toEqual([]);
      expect((await auditRows("passkey_removed", account.id))[0]).toMatchObject({ username: account.username, detail: "New name" });
      expect((await request(app).delete(`/api/auth/passkeys/${passkeyId}`).set("X-Session-Token", account.session)).status).toBe(404);
      expect((await request(app).delete("/api/auth/passkeys/not-a-number").set("X-Session-Token", account.session)).status).toBe(404);
      expect((await request(app).patch("/api/auth/passkeys/not-a-number").set("X-Session-Token", account.session).send({ name: "x" })).status).toBe(404);
      // The removed passkey no longer signs in.
      expect((await signIn(authenticator)).status).toBe(401);
    });

    it("keeps one account away from another's passkeys, an admin included", async () => {
      const owner = await newAccount();
      const { authenticator, passkeyId } = await addPasskey(owner, "Mine");
      for (const role of ["user", "admin"] as const) {
        const other = await newAccount(role);
        expect((await request(app).get("/api/auth/passkeys").set("X-Session-Token", other.session)).body).toEqual([]);
        expect((await request(app).patch(`/api/auth/passkeys/${passkeyId}`).set("X-Session-Token", other.session).send({ name: "Taken" })).status).toBe(404);
        expect((await request(app).delete(`/api/auth/passkeys/${passkeyId}`).set("X-Session-Token", other.session)).status).toBe(404);
      }
      // Nor does the API key, which is no account at all.
      expect((await request(app).delete(`/api/auth/passkeys/${passkeyId}`).set("X-Api-Key", apiKey)).status).toBe(401);
      const list = await request(app).get("/api/auth/passkeys").set("X-Session-Token", owner.session);
      expect(list.body.map((p: any) => p.name)).toEqual(["Mine"]);
      expect((await signIn(authenticator)).status).toBe(200);
    });

    it("stops at twenty passkeys per account", async () => {
      const account = await newAccount();
      for (let n = 0; n < 20; n++) {
        await db
          .prepare("INSERT INTO passkeys (user_id, credential_id, public_key, name, origin, rp_id) VALUES (?, ?, 'x', ?, ?, ?)")
          .run(account.id, `filler-${account.id}-${n}`, `Key ${n}`, ORIGIN, HOST);
      }
      const begin = await beginRegistration(account);
      expect(begin.status).toBe(400);
      expect(begin.body.error).toMatch(/up to 20/);
    });
  });

  describe("when the account changes", () => {
    it("deleting a user removes their passkeys", async () => {
      const account = await newAccount();
      const { authenticator } = await addPasskey(account);
      expect((await request(app).delete(`/api/users/${account.id}`).set("X-Api-Key", apiKey)).status).toBe(204);
      expect((await db.prepare("SELECT id FROM passkeys WHERE user_id = ?").all(account.id)).length).toBe(0);
      expect((await signIn(authenticator)).status).toBe(401);
    });

    it("the database removes a user's passkeys with the user row itself", async () => {
      const account = await newAccount();
      await addPasskey(account);
      await db.prepare("DELETE FROM users WHERE id = ?").run(account.id);
      expect((await db.prepare("SELECT id FROM passkeys WHERE user_id = ?").all(account.id)).length).toBe(0);
    });

    it("an admin's password reset removes the user's passkeys", async () => {
      const account = await newAccount();
      const { authenticator } = await addPasskey(account);
      const reset = await request(app).patch(`/api/users/${account.id}`).set("X-Api-Key", apiKey).send({ password: "a-brand-new-password" });
      expect(reset.status).toBeLessThan(300);
      expect((await db.prepare("SELECT id FROM passkeys WHERE user_id = ?").all(account.id)).length).toBe(0);
      expect((await signIn(authenticator)).status).toBe(401);
    });

    it("an admin's edit that leaves the password alone keeps the passkeys", async () => {
      const account = await newAccount();
      const { authenticator } = await addPasskey(account);
      expect((await request(app).patch(`/api/users/${account.id}`).set("X-Api-Key", apiKey).send({ autoApprove: true })).status).toBeLessThan(300);
      expect((await signIn(authenticator)).status).toBe(200);
    });

    it("the user's own password change keeps their passkeys", async () => {
      const account = await newAccount();
      const { authenticator } = await addPasskey(account);
      const change = await request(app).post("/api/auth/password").set("X-Session-Token", account.session).send({ currentPassword: account.password, newPassword: "my-new-password-1" });
      expect(change.status).toBe(204);
      expect((await signIn(authenticator)).status).toBe(200);
    });
  });

  describe("the OpenAPI document", () => {
    it("lists every passkey route, the two sign-in steps as open and none as admin-only", async () => {
      const { openApiDocument } = await import("../src/openapi.js");
      const paths = openApiDocument(app).paths;
      const mark = (method: string, path: string) => {
        const operation = paths[path]?.[method];
        if (!operation) return "missing";
        return operation["x-aonarr-admin-only"] ? "admin" : operation.security?.length === 0 ? "open" : "signed-in";
      };
      expect(mark("get", "/auth/passkeys")).toBe("signed-in");
      expect(mark("post", "/auth/passkeys/register/options")).toBe("signed-in");
      expect(mark("post", "/auth/passkeys/register")).toBe("signed-in");
      expect(mark("patch", "/auth/passkeys/{id}")).toBe("signed-in");
      expect(mark("delete", "/auth/passkeys/{id}")).toBe("signed-in");
      expect(mark("post", "/auth/passkeys/login/options")).toBe("open");
      expect(mark("post", "/auth/passkeys/login")).toBe("open");
    });
  });
});
