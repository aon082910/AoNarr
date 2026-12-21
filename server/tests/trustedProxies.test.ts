import { describe, it, expect, beforeAll, afterEach } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { setupTestDb } from "./helpers/testDb.js";
import { isKnownSettingKey, settingValueProblem } from "../src/services/settingsRegistry.js";

let app: Express;
let apiKey: string;
let setSetting: (typeof import("../src/services/settingsStore.js"))["setSetting"];
let clientIp: (typeof import("../src/middleware/auth.js"))["clientIp"];
let isLocalRequest: (typeof import("../src/middleware/auth.js"))["isLocalRequest"];
let ignoredProxyObservations: (typeof import("../src/middleware/auth.js"))["ignoredProxyObservations"];
let networkSecurityIssues: (typeof import("../src/services/healthReport.js"))["networkSecurityIssues"];

beforeAll(async () => {
  ({ app, apiKey } = await setupTestDb());
  ({ setSetting } = await import("../src/services/settingsStore.js"));
  ({ clientIp, isLocalRequest, ignoredProxyObservations } = await import("../src/middleware/auth.js"));
  ({ networkSecurityIssues } = await import("../src/services/healthReport.js"));
});

afterEach(() => {
  for (const key of ["trustedProxies", "authRequired", "localNetworks"]) setSetting(key, "");
});

const fakeRequest = (peer: string, headers: Record<string, string> = {}) =>
  ({
    socket: { remoteAddress: peer },
    ip: peer,
    header: (name: string) => headers[name] ?? headers[name.toLowerCase()],
  }) as any;

describe("clientIp with no trusted proxies listed", () => {
  it("still believes X-Real-IP from any private or loopback peer, and from no other", () => {
    expect(clientIp(fakeRequest("127.0.0.1", { "X-Real-IP": "203.0.113.9" }))).toBe("203.0.113.9");
    expect(clientIp(fakeRequest("172.18.0.3", { "X-Real-IP": "203.0.113.9" }))).toBe("203.0.113.9");
    expect(clientIp(fakeRequest("198.51.100.7", { "X-Real-IP": "203.0.113.9" }))).toBe("198.51.100.7");
  });
});

describe("clientIp with trusted proxies listed", () => {
  it("ignores the headers of a private peer that is not on the list", () => {
    setSetting("trustedProxies", "172.18.0.3");
    const lanDevice = fakeRequest("192.168.1.66", { "X-Real-IP": "203.0.113.9", "X-Forwarded-For": "203.0.113.9" });
    expect(clientIp(lanDevice)).toBe("192.168.1.66");
  });

  it("believes a listed peer, by address or by range, and an IPv4-mapped spelling of it", () => {
    setSetting("trustedProxies", "172.18.0.0/16, fd12:3456::1");
    expect(clientIp(fakeRequest("172.18.0.3", { "X-Real-IP": "203.0.113.9", "X-Forwarded-For": "203.0.113.9" }))).toBe("203.0.113.9");
    expect(clientIp(fakeRequest("::ffff:172.18.0.3", { "X-Forwarded-For": "203.0.113.9" }))).toBe("203.0.113.9");
    expect(clientIp(fakeRequest("fd12:3456::1", { "X-Forwarded-For": "203.0.113.9" }))).toBe("203.0.113.9");
  });

  it("always believes loopback, so the bundled proxy of the single-container image needs no entry", () => {
    setSetting("trustedProxies", "192.168.1.2");
    expect(clientIp(fakeRequest("127.0.0.1", { "X-Real-IP": "203.0.113.9", "X-Forwarded-For": "203.0.113.9" }))).toBe("203.0.113.9");
    expect(clientIp(fakeRequest("::1", { "X-Forwarded-For": "203.0.113.9" }))).toBe("203.0.113.9");
  });

  it("looks past a listed second proxy to the visitor, where X-Real-IP only names that proxy", () => {
    setSetting("trustedProxies", "192.168.1.2");
    // visitor -> reverse proxy at 192.168.1.2 -> bundled nginx on loopback -> AoNarr
    const viaTwo = fakeRequest("127.0.0.1", { "X-Real-IP": "192.168.1.2", "X-Forwarded-For": "203.0.113.9, 192.168.1.2" });
    expect(clientIp(viaTwo)).toBe("203.0.113.9");
  });

  it("does not believe addresses a visitor put in X-Forwarded-For in front of the real chain", () => {
    setSetting("trustedProxies", "192.168.1.2");
    const spoofed = fakeRequest("127.0.0.1", { "X-Forwarded-For": "10.0.0.1, 192.168.1.2, 203.0.113.9, 192.168.1.2" });
    expect(clientIp(spoofed)).toBe("203.0.113.9");
  });

  it("names the first address of the chain when every address in it is a trusted proxy", () => {
    setSetting("trustedProxies", "192.168.1.2, 192.168.1.3");
    expect(clientIp(fakeRequest("127.0.0.1", { "X-Forwarded-For": "192.168.1.3, 192.168.1.2" }))).toBe("192.168.1.3");
  });

  it("falls back to X-Real-IP, then to the peer, when a trusted peer sends no chain", () => {
    setSetting("trustedProxies", "192.168.1.2");
    expect(clientIp(fakeRequest("192.168.1.2", { "X-Real-IP": "203.0.113.9" }))).toBe("203.0.113.9");
    expect(clientIp(fakeRequest("192.168.1.2"))).toBe("192.168.1.2");
  });

  it("keeps 'disabled for local addresses' closed to a visitor from outside behind a listed proxy", () => {
    setSetting("trustedProxies", "192.168.1.2");
    const outside = fakeRequest("127.0.0.1", { "X-Real-IP": "192.168.1.2", "X-Forwarded-For": "203.0.113.9, 192.168.1.2" });
    expect(isLocalRequest(outside)).toBe(false);
    const home = fakeRequest("127.0.0.1", { "X-Real-IP": "192.168.1.2", "X-Forwarded-For": "192.168.1.50, 192.168.1.2" });
    expect(isLocalRequest(home)).toBe(true);
  });

  it("keeps 'disabled for local addresses' closed when a private proxy that is not listed names an outside visitor in X-Real-IP alone", () => {
    setSetting("trustedProxies", "172.18.0.3");
    expect(isLocalRequest(fakeRequest("192.168.1.2", { "X-Real-IP": "8.8.8.8" }))).toBe(false);
    expect(isLocalRequest(fakeRequest("192.168.1.2", { "X-Real-IP": "192.168.1.50" }))).toBe(true);
  });

  it("keeps 'disabled for local addresses' closed when a listed proxy passes on a private X-Forwarded-For the visitor sent, and names the visitor in X-Real-IP", () => {
    setSetting("trustedProxies", "172.18.0.3");
    expect(isLocalRequest(fakeRequest("172.18.0.3", { "X-Real-IP": "8.8.8.8", "X-Forwarded-For": "10.0.0.5" }))).toBe(false);
    expect(isLocalRequest(fakeRequest("172.18.0.3", { "X-Real-IP": "192.168.1.50", "X-Forwarded-For": "10.0.0.5" }))).toBe(true);
  });

  it("keys the login lockout on the visitor, so two visitors behind one listed proxy do not share it", async () => {
    setSetting("trustedProxies", "192.168.1.2");
    const login = (visitor: string) =>
      request(app)
        .post("/api/auth/login")
        .set("X-Real-IP", "192.168.1.2")
        .set("X-Forwarded-For", `${visitor}, 192.168.1.2`)
        .send({ username: "nobody-here", password: "guess" });

    for (let i = 0; i < 10; i++) expect((await login("203.0.113.80")).status).toBe(401);
    expect((await login("203.0.113.80")).status).toBe(429);
    expect((await login("203.0.113.81")).status).toBe(401);
  });
});

describe("Health: forwarding headers that were ignored", () => {
  it("warns when a private peer that is not listed sent them, naming it, and only while a list is set", async () => {
    setSetting("trustedProxies", "192.168.1.2");
    const before = ignoredProxyObservations().count;
    clientIp(fakeRequest("172.18.0.3", { "X-Real-IP": "203.0.113.9", "X-Forwarded-For": "203.0.113.9" }));

    expect(ignoredProxyObservations().count).toBe(before + 1);
    expect(ignoredProxyObservations().lastPeer).toBe("172.18.0.3");
    const issue = (await networkSecurityIssues()).find((i) => i.source === "trusted-proxies-ignored");
    expect(issue).toMatchObject({ severity: "warning" });
    expect(issue!.message).toContain("172.18.0.3");

    setSetting("trustedProxies", "");
    expect((await networkSecurityIssues()).map((i) => i.source)).not.toContain("trusted-proxies-ignored");
  });

  it("does not count a peer from outside, whose headers were never believed, or a peer that sent none", () => {
    setSetting("trustedProxies", "192.168.1.2");
    const before = ignoredProxyObservations().count;
    clientIp(fakeRequest("198.51.100.7", { "X-Real-IP": "203.0.113.9" }));
    clientIp(fakeRequest("192.168.1.66"));
    expect(ignoredProxyObservations().count).toBe(before);
  });
});

describe("the trustedProxies setting", () => {
  const put = (value: unknown) => request(app).put("/api/settings/trustedProxies").set("X-Api-Key", apiKey).send({ value });

  it("is a known setting that takes addresses and ranges of both families, and an empty value", () => {
    expect(isKnownSettingKey("trustedProxies")).toBe(true);
    expect(settingValueProblem("trustedProxies", "")).toBeNull();
    expect(settingValueProblem("trustedProxies", "172.18.0.0/16, 192.168.1.2, fd12:3456::1")).toBeNull();
  });

  it("refuses a host name, a broken entry and a range that is too wide", () => {
    expect(settingValueProblem("trustedProxies", "proxy.example.com")).toMatch(/IP addresses and ranges/);
    expect(settingValueProblem("trustedProxies", "192.168.1.0/33")).toContain("192.168.1.0/33");
    expect(settingValueProblem("trustedProxies", "0.0.0.0/0")).toMatch(/too wide/);
  });

  it("is refused by the settings route with a 400, and saved when it is fine", async () => {
    expect((await put("0.0.0.0/0")).status).toBe(400);
    expect((await put("192.168.1.2")).status).toBe(200);
    expect((await put("")).status).toBe(200);
  });
});
