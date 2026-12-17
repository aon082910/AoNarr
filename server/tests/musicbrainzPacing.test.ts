import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { setupTestDb } from "./helpers/testDb.js";

let metadata: typeof import("../src/services/metadata.js");
let calls: { url: string; at: number }[];
let answers: ((url: string) => Response | undefined)[];

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

describe("MusicBrainz requests keep to its one-request-a-second limit", () => {
  beforeAll(async () => {
    await setupTestDb();
    metadata = await import("../src/services/metadata.js");
  });

  beforeEach(() => {
    vi.useFakeTimers();
    // Each test starts well clear of the previous one's last request.
    vi.setSystemTime(Date.now() + 60_000);
    calls = [];
    answers = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (!url.includes("musicbrainz.org")) return json({ data: [] });
        calls.push({ url, at: Date.now() });
        for (const answer of answers) {
          const res = answer(url);
          if (res) return res;
        }
        if (url.includes("/release-group/")) return json({ releases: [{ id: "rel-1", status: "Official" }] });
        if (url.includes("/release/")) return json({ media: [{ tracks: [{ title: "One", length: 1000 }] }] });
        return json({ artists: [{ id: "mbid-1", name: "Band" }] });
      })
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("spaces the two requests of one album's track list", async () => {
    const pending = metadata.fetchAlbumTracksFor("musicbrainz", "rg-1");
    await vi.runAllTimersAsync();

    expect(await pending).toHaveLength(1);
    expect(calls).toHaveLength(2);
    expect(calls[1].at - calls[0].at).toBeGreaterThanOrEqual(1000);
  });

  it("spaces requests made by separate callers at the same moment", async () => {
    const pending = Promise.all([metadata.fetchAlbumTracksFor("musicbrainz", "rg-1"), metadata.searchMetadata("artist", "Band", "musicbrainz")]);
    await vi.runAllTimersAsync();
    await pending;

    const times = calls.map((c) => c.at).sort((a, b) => a - b);
    expect(times).toHaveLength(3);
    for (let i = 1; i < times.length; i++) expect(times[i] - times[i - 1]).toBeGreaterThanOrEqual(1000);
  });

  it("asks again when MusicBrainz answers 503, after the wait it names", async () => {
    let refused = false;
    answers.push(() => {
      if (refused) return undefined;
      refused = true;
      return json({ error: "rate limited" }, 503, { "Retry-After": "5" });
    });

    const pending = metadata.searchMetadata("artist", "Band", "musicbrainz");
    await vi.runAllTimersAsync();

    expect((await pending).map((r) => r.title)).toEqual(["Band"]);
    expect(calls).toHaveLength(2);
    expect(calls[1].at - calls[0].at).toBeGreaterThanOrEqual(5000);
  });

  it("gives up with the status once MusicBrainz keeps answering 503", async () => {
    answers.push(() => json({ error: "rate limited" }, 503));

    const pending = metadata.searchMetadata("artist", "Band", "musicbrainz");
    const failure = expect(pending).rejects.toThrow("HTTP 503");
    await vi.runAllTimersAsync();

    await failure;
    expect(calls).toHaveLength(5);
    // 1, 2, 4 and 8 seconds between the attempts.
    expect(calls[4].at - calls[0].at).toBeGreaterThanOrEqual(15_000);
  });
});
