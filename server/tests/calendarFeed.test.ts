import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import request from "supertest";
import type { Express } from "express";
import { setupTestDb } from "./helpers/testDb.js";

let app: Express;
let db: Awaited<ReturnType<typeof setupTestDb>>["db"];
const token = "calendar-test-token";

beforeAll(async () => {
  ({ app, db } = await setupTestDb());
  const { setSetting } = await import("../src/services/settingsStore.js");
  setSetting("calendarToken", token);
});

afterEach(() => {
  vi.useRealTimers();
});

async function insertItem(type: string, title: string, releaseDate: string | null = null): Promise<number> {
  return Number(
    (
      await db
        .prepare("INSERT INTO media_items (type, title, sort_title, monitored, has_file, status, release_date) VALUES (?, ?, ?, 1, 0, 'unknown', ?)")
        .run(type, title, title.toLowerCase(), releaseDate)
    ).lastInsertRowid
  );
}

function dtstartLines(ics: string): string[] {
  return ics.split("\r\n").filter((l) => l.startsWith("DTSTART"));
}

/** Undo RFC 5545 line folding: a CRLF followed by one space or tab continues the previous line. */
function unfold(ics: string): string[] {
  return ics.replace(/\r\n[ \t]/g, "").split("\r\n");
}

function unescapeText(value: string): string {
  return value.replace(/\\([\\;,nN])/g, (_m, c: string) => (c === "n" || c === "N" ? "\n" : c));
}

function parseEvents(ics: string): Record<string, string>[] {
  const events: Record<string, string>[] = [];
  let current: Record<string, string> | null = null;
  for (const line of unfold(ics)) {
    if (line === "BEGIN:VEVENT") current = {};
    else if (line === "END:VEVENT") {
      if (current) events.push(current);
      current = null;
    } else if (current) {
      const colon = line.indexOf(":");
      current[line.slice(0, colon).split(";")[0]] = line.slice(colon + 1);
    }
  }
  return events;
}

describe("GET /api/calendar.ics", () => {
  it("never emits a DTSTART for a year-only or year-month release date", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));

    const artistId = await insertItem("artist", "Partial Date Artist");
    await db.prepare("INSERT INTO sub_items (media_item_id, title, release_date, monitored) VALUES (?, 'Announced Album', '2026-11', 1)").run(artistId);
    await db.prepare("INSERT INTO sub_items (media_item_id, title, release_date, monitored) VALUES (?, 'Dated Album', '2026-07-01', 1)").run(artistId);
    await insertItem("movie", "Partial Date Movie", "2026-08");

    const res = await request(app).get(`/api/calendar.ics?token=${token}`);
    expect(res.status).toBe(200);
    const lines = dtstartLines(res.text);
    expect(lines).toContain("DTSTART;VALUE=DATE:20260701");
    for (const line of lines) expect(line).toMatch(/^DTSTART;VALUE=DATE:\d{8}$/);
    expect(res.text).not.toContain("Announced Album");
    expect(res.text).not.toContain("Partial Date Movie");
  });

  it("keeps tonight's episode after UTC has already rolled over to the next day", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // 17:30 on 2026-06-20 in UTC-7 — already 00:30 on the 21st in UTC.
    vi.setSystemTime(new Date("2026-06-21T00:30:00Z"));

    const seriesId = await insertItem("series", "Tonight Show");
    await db
      .prepare("INSERT INTO episodes (media_item_id, season_number, episode_number, title, air_date, monitored) VALUES (?, 1, 1, 'Pilot', '2026-06-20', 1)")
      .run(seriesId);

    const res = await request(app).get(`/api/calendar.ics?token=${token}`);
    expect(res.status).toBe(200);
    expect(res.text).toContain("SUMMARY:Tonight Show S01E01 - Pilot");
    expect(dtstartLines(res.text)).toContain("DTSTART;VALUE=DATE:20260620");
  });

  it("rejects a request with the wrong token", async () => {
    const res = await request(app).get("/api/calendar.ics?token=wrong");
    expect(res.status).toBe(401);
  });

  it("gives every event a DTSTAMP and a UID built from row ids, not titles", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T12:34:56Z"));

    const seriesId = await insertItem("series", "Café, Später; Show");
    const episodeId = Number(
      (
        await db
          .prepare("INSERT INTO episodes (media_item_id, season_number, episode_number, title, air_date, monitored) VALUES (?, 2, 3, 'Ünïcode', '2026-06-18', 1)")
          .run(seriesId)
      ).lastInsertRowid
    );
    const movieId = await insertItem("movie", "Spaced Out Movie", "2026-06-19");
    const artistId = await insertItem("artist", "Uid Artist");
    const subId = Number(
      (await db.prepare("INSERT INTO sub_items (media_item_id, title, release_date, monitored) VALUES (?, 'Uid Album', '2026-06-20', 1)").run(artistId))
        .lastInsertRowid
    );
    const customId = Number(
      (await db.prepare("INSERT INTO custom_calendar_events (title, date, note) VALUES ('Uid Custom', '2026-06-21', NULL)").run()).lastInsertRowid
    );

    const res = await request(app).get(`/api/calendar.ics?token=${token}`);
    expect(res.status).toBe(200);
    const events = parseEvents(res.text);
    expect(events.length).toBeGreaterThanOrEqual(4);
    for (const ev of events) {
      expect(ev.DTSTAMP).toBe("20260615T123456Z");
      expect(ev.UID).toMatch(/^[a-z]+-\d+@aonarr$/);
    }
    const uids = events.map((ev) => ev.UID);
    expect(new Set(uids).size).toBe(uids.length);
    expect(uids).toEqual(expect.arrayContaining([`episode-${episodeId}@aonarr`, `media-${movieId}@aonarr`, `subitem-${subId}@aonarr`, `custom-${customId}@aonarr`]));

    // Same event, later request: the UID must not move or calendar apps show the event twice.
    vi.setSystemTime(new Date("2026-06-16T08:00:00Z"));
    const again = parseEvents((await request(app).get(`/api/calendar.ics?token=${token}`)).text);
    expect(again.find((ev) => ev.SUMMARY === "Spaced Out Movie")?.UID).toBe(`media-${movieId}@aonarr`);
  });

  it("folds long lines at 75 octets without splitting a character, and a long non-ASCII title round-trips", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));

    // Mixed 1-, 2-, 3- and 4-byte characters so a fold point lands inside a character at some offset.
    const title = "Ünïcödé 映画のタイトル 🎬 a; b, c\\d ".repeat(6).trim();
    const note = "Línea uno, con coma; y punto y coma\r\nLínea dos 🎉 " + "ž".repeat(120) + "\nLínea tres";
    await db.prepare("INSERT INTO custom_calendar_events (title, date, note) VALUES (?, '2026-06-22', ?)").run(title, note);

    const res = await request(app).get(`/api/calendar.ics?token=${token}`).buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on("data", (c: Buffer) => chunks.push(c));
      r.on("end", () => cb(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    const raw = res.body as Buffer;
    const text = raw.toString("utf8");
    // A character cut in half by a fold would decode to U+FFFD.
    expect(text).not.toContain("\uFFFD");
    expect(text.endsWith("END:VCALENDAR\r\n")).toBe(true);
    expect(text.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);

    const physicalLines = text.split("\r\n");
    expect(physicalLines.some((l) => l.startsWith(" "))).toBe(true);
    for (const line of physicalLines) expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(75);

    const event = parseEvents(text).find((ev) => unescapeText(ev.SUMMARY) === title);
    expect(event).toBeDefined();
    expect(unescapeText(event!.DESCRIPTION)).toBe(note.replace(/\r\n/g, "\n"));
  });
});
