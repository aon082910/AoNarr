import { describe, expect, it } from "vitest";
import { clientBaseUrl, clientHostName } from "../src/services/urlBase.js";

// Issue #53: an address pasted into a download client's Host box ("http://192.168.1.40") was put after another
// scheme, and every request went to a host called "http".
describe("download client host box", () => {
  const client = (host: string, extra: Partial<{ port: number; useSsl: boolean; urlBase: string }> = {}) =>
    ({ host, port: 8080, useSsl: false, urlBase: "", ...extra }) as Parameters<typeof clientBaseUrl>[0];

  it.each([
    ["192.168.1.40", "192.168.1.40"],
    ["  qbit.lan  ", "qbit.lan"],
    ["http://192.168.1.40", "192.168.1.40"],
    ["HTTP://192.168.1.40/", "192.168.1.40"],
    ["https://qbit.example.com:8443/qbittorrent/", "qbit.example.com"],
    ["192.168.1.40:8080", "192.168.1.40"],
    ["user:pass@qbit.lan", "qbit.lan"],
    ["[::1]:8080", "[::1]"],
    ["[fd00::5]", "[fd00::5]"],
    ["", ""],
  ])("%j is host %j", (typed, host) => {
    expect(clientHostName(typed)).toBe(host);
  });

  it("builds one scheme, the Port box's port and the URL base", () => {
    expect(clientBaseUrl(client("http://192.168.1.40"))).toBe("http://192.168.1.40:8080");
    expect(clientBaseUrl(client("192.168.1.40:9999", { urlBase: "/qb/" }))).toBe("http://192.168.1.40:8080/qb");
    expect(clientBaseUrl(client("qbit.lan", { useSsl: true }))).toBe("https://qbit.lan:8080");
  });

  it("uses https when the pasted address says so", () => {
    expect(clientBaseUrl(client("https://qbit.lan"))).toBe("https://qbit.lan:8080");
    expect(new URL(clientBaseUrl(client("http://192.168.1.40"))).hostname).toBe("192.168.1.40");
  });
});
