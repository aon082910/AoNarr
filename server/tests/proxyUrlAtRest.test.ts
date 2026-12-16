import { describe, it, expect, beforeAll, vi } from "vitest";
import { setupTestDb } from "./helpers/testDb.js";

let db: Awaited<ReturnType<typeof setupTestDb>>["db"];
let settings: typeof import("../src/services/settingsStore.js");

beforeAll(async () => {
  ({ db } = await setupTestDb());
  settings = await import("../src/services/settingsStore.js");
});

/** setSetting() writes in the background, so the row is read until it is there. */
async function storedValue(key: string): Promise<string> {
  return vi.waitFor(
    async () => {
      const row = (await db.prepare("SELECT value FROM settings WHERE key = ?").get(key)) as { value: string } | undefined;
      if (!row?.value) throw new Error(`${key} is not stored yet`);
      return row.value;
    },
    { timeout: 5000 }
  );
}

describe("the proxy URL carries a password, so it is stored encrypted (ST1)", () => {
  it("keeps the credentials out of the settings table, and reads them back whole", async () => {
    const url = "socks5://vpnuser:s3cretpass@proxy.example.com:1080";
    settings.setSetting("socks5ProxyUrl", url);

    const stored = await storedValue("socks5ProxyUrl");

    expect(stored).not.toContain("s3cretpass");
    expect(stored).not.toContain("vpnuser");
    expect(settings.getSetting("socks5ProxyUrl")).toBe(url);
  });

  it("does not encrypt the bypass list, which is not a credential", async () => {
    settings.setSetting("proxyBypassFilter", "nas.example.com, *.corp.example");

    const stored = await storedValue("proxyBypassFilter");

    expect(stored).toBe("nas.example.com, *.corp.example");
  });
});
