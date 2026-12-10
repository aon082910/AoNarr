import { describe, it, expect, beforeAll } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { setupTestDb } from "./helpers/testDb.js";

let app: Express;
let db: Awaited<ReturnType<typeof setupTestDb>>["db"];
let auth: typeof import("../src/services/auth.js");

beforeAll(async () => {
  ({ app, db } = await setupTestDb());
  auth = await import("../src/services/auth.js");
});

async function createUser(username: string, password: string): Promise<{ id: number; token: string }> {
  const id = Number(
    (await db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'user')").run(username, auth.hashPassword(password))).lastInsertRowid
  );
  const { token } = await auth.createSession(id);
  return { id, token };
}

async function storedHash(userId: number): Promise<string> {
  return ((await db.prepare("SELECT password_hash FROM users WHERE id = ?").get(userId)) as { password_hash: string }).password_hash;
}

describe("POST /api/auth/password", () => {
  it("changes the password when the current one is right", async () => {
    const user = await createUser("changer", "old-password");

    const res = await request(app)
      .post("/api/auth/password")
      .set("X-Session-Token", user.token)
      .send({ currentPassword: "old-password", newPassword: "new-password" });

    expect(res.status).toBe(204);
    expect(auth.verifyPassword("new-password", await storedHash(user.id))).toBe(true);

    const oldLogin = await request(app).post("/api/auth/login").send({ username: "changer", password: "old-password" });
    expect(oldLogin.status).toBe(401);
    const newLogin = await request(app).post("/api/auth/login").send({ username: "changer", password: "new-password" });
    expect(newLogin.status).toBe(200);
  });

  it("keeps the session that made the change and signs out the account's other sessions", async () => {
    const user = await createUser("two-devices", "old-password");
    const { token: otherDevice } = await auth.createSession(user.id);
    const bystander = await createUser("bystander", "bystander-password");

    const res = await request(app)
      .post("/api/auth/password")
      .set("X-Session-Token", user.token)
      .send({ currentPassword: "old-password", newPassword: "new-password" });

    expect(res.status).toBe(204);
    expect((await request(app).get("/api/auth/me").set("X-Session-Token", user.token)).status).toBe(200);
    expect((await request(app).get("/api/auth/me").set("X-Session-Token", otherDevice)).status).toBe(401);
    expect((await request(app).get("/api/auth/me").set("X-Session-Token", bystander.token)).status).toBe(200);
  });

  it("refuses a wrong current password without signing the user out", async () => {
    const user = await createUser("wrong-current", "old-password");

    const res = await request(app)
      .post("/api/auth/password")
      .set("X-Session-Token", user.token)
      .send({ currentPassword: "not-it", newPassword: "new-password" });

    // Not a 401: the web client reads a 401 as an expired session and signs the user out.
    expect(res.status).toBe(400);
    expect(auth.verifyPassword("old-password", await storedHash(user.id))).toBe(true);
  });

  it("refuses a new password shorter than 8 characters", async () => {
    const user = await createUser("too-short", "old-password");

    const res = await request(app)
      .post("/api/auth/password")
      .set("X-Session-Token", user.token)
      .send({ currentPassword: "old-password", newPassword: "short" });

    expect(res.status).toBe(400);
    expect(auth.verifyPassword("old-password", await storedHash(user.id))).toBe(true);
  });

  it("rejects a request with no session (the API key has no user row)", async () => {
    const res = await request(app).post("/api/auth/password").send({ currentPassword: "a", newPassword: "new-password" });
    expect(res.status).toBe(401);
  });

  it("locks out after repeated wrong current passwords, even when the right one follows", async () => {
    const user = await createUser("guessed", "old-password");
    const attempt = (currentPassword: string) =>
      request(app).post("/api/auth/password").set("X-Session-Token", user.token).send({ currentPassword, newPassword: "new-password" });

    for (let i = 0; i < 10; i++) expect((await attempt(`guess-${i}`)).status).toBe(400);

    expect((await attempt("old-password")).status).toBe(429);
    expect(auth.verifyPassword("old-password", await storedHash(user.id))).toBe(true);
  });

  it("records the change in the audit log", async () => {
    const user = await createUser("audited", "old-password");

    await request(app)
      .post("/api/auth/password")
      .set("X-Session-Token", user.token)
      .send({ currentPassword: "old-password", newPassword: "new-password" });

    await expect
      .poll(async () => db.prepare("SELECT 1 AS found FROM audit_log WHERE user_id = ? AND event_type = 'password_changed'").get(user.id))
      .toBeTruthy();
  });
});
