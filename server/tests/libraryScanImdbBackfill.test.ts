import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { setupTestDb } from "./helpers/testDb.js";

const fetchImdbIdFor = vi.fn();
const searchMetadata = vi.fn();
const fetchByExternalId = vi.fn();
const fetchSeriesEpisodesFor = vi.fn();
const fetchSeriesEpisodesForProvider = vi.fn();
const fetchSeriesSeasonsFor = vi.fn();
const fetchArtistAlbumsFor = vi.fn();
const fetchCollectionChildrenFor = vi.fn();
const fetchMovieByTmdbId = vi.fn();
vi.mock("../src/services/metadata.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/services/metadata.js")>()),
  fetchImdbIdFor: (...args: unknown[]) => fetchImdbIdFor(...args),
  searchMetadata: (...args: unknown[]) => searchMetadata(...args),
  fetchByExternalId: (...args: unknown[]) => fetchByExternalId(...args),
  fetchSeriesEpisodesFor: (...args: unknown[]) => fetchSeriesEpisodesFor(...args),
  fetchSeriesEpisodesForProvider: (...args: unknown[]) => fetchSeriesEpisodesForProvider(...args),
  fetchSeriesSeasonsFor: (...args: unknown[]) => fetchSeriesSeasonsFor(...args),
  fetchArtistAlbumsFor: (...args: unknown[]) => fetchArtistAlbumsFor(...args),
  fetchCollectionChildrenFor: (...args: unknown[]) => fetchCollectionChildrenFor(...args),
  fetchMovieByTmdbId: (...args: unknown[]) => fetchMovieByTmdbId(...args),
}));

type LibraryScan = typeof import("../src/services/libraryScan.js");
let db: Awaited<ReturnType<typeof setupTestDb>>["db"];
let backfillImdbId: LibraryScan["backfillImdbId"];
let refreshOneMediaItem: LibraryScan["refreshOneMediaItem"];

beforeAll(async () => {
  ({ db } = await setupTestDb());
  ({ backfillImdbId, refreshOneMediaItem } = await import("../src/services/libraryScan.js"));
});

beforeEach(async () => {
  await db.prepare("DELETE FROM media_items").run();
  fetchImdbIdFor.mockReset().mockResolvedValue("tt1234567");
  searchMetadata.mockReset().mockResolvedValue([]);
  fetchByExternalId.mockReset().mockRejectedValue(new Error("not mocked"));
  fetchSeriesEpisodesFor.mockReset().mockResolvedValue([]);
  fetchSeriesEpisodesForProvider.mockReset().mockResolvedValue([]);
  fetchSeriesSeasonsFor.mockReset().mockResolvedValue([]);
  fetchArtistAlbumsFor.mockReset().mockResolvedValue(null);
  fetchCollectionChildrenFor.mockReset().mockResolvedValue({ provider: null, children: [] });
  fetchMovieByTmdbId.mockReset().mockResolvedValue({});
});

afterEach(() => {
  fetchImdbIdFor.mockReset();
});

async function insertItem(externalIds: string | null): Promise<number> {
  const result = await db
    .prepare("INSERT INTO media_items (type, title, sort_title, monitored, has_file, external_ids, status) VALUES ('series', 'Dark', 'dark', 1, 0, ?, 'continuing')")
    .run(externalIds);
  return Number(result.lastInsertRowid);
}

async function idsOf(itemId: number): Promise<Record<string, string>> {
  const row = (await db.prepare("SELECT external_ids FROM media_items WHERE id = ?").get(itemId)) as { external_ids: string | null };
  return row.external_ids ? JSON.parse(row.external_ids) : {};
}

async function rawIdsOf(itemId: number): Promise<string | null> {
  const row = (await db.prepare("SELECT external_ids FROM media_items WHERE id = ?").get(itemId)) as { external_ids: string | null };
  return row.external_ids;
}

describe("the IMDb id of a refreshed item", () => {
  it("asks the provider for the id an item that carries only another provider's id is missing", async () => {
    const id = await insertItem(JSON.stringify({ tmdb: "70523" }));

    await backfillImdbId(id, "series");

    expect(fetchImdbIdFor).toHaveBeenCalledTimes(1);
    expect(fetchImdbIdFor).toHaveBeenCalledWith("series", { tmdb: "70523" });
    expect(await idsOf(id)).toEqual({ tmdb: "70523", imdb: "tt1234567" });
  });

  it("keeps the other ids and writes only the missing one", async () => {
    const id = await insertItem(JSON.stringify({ tmdb: "70523", tvdb: "121361" }));

    await backfillImdbId(id, "series");

    expect(await idsOf(id)).toEqual({ tmdb: "70523", tvdb: "121361", imdb: "tt1234567" });
  });

  it("does not ask for an item that already has the id", async () => {
    const id = await insertItem(JSON.stringify({ tmdb: "70523", imdb: "tt5753856" }));

    await backfillImdbId(id, "series");

    expect(fetchImdbIdFor).not.toHaveBeenCalled();
    expect(await idsOf(id)).toEqual({ tmdb: "70523", imdb: "tt5753856" });
  });

  it("does not ask for an item that carries no provider id", async () => {
    const id = await insertItem(JSON.stringify({ musicbrainz: "abc" }));

    await backfillImdbId(id, "series");

    expect(fetchImdbIdFor).not.toHaveBeenCalled();
    expect(await idsOf(id)).toEqual({ musicbrainz: "abc" });
  });

  it("leaves the item as it is when no provider answers", async () => {
    fetchImdbIdFor.mockResolvedValue(null);
    const id = await insertItem(JSON.stringify({ tmdb: "70523" }));

    await backfillImdbId(id, "series");

    expect(await idsOf(id)).toEqual({ tmdb: "70523" });
  });

  it("leaves the item as it is when the lookup fails", async () => {
    fetchImdbIdFor.mockRejectedValue(new Error("no network"));
    const id = await insertItem(JSON.stringify({ tmdb: "70523" }));

    await expect(backfillImdbId(id, "series")).rejects.toThrow("no network");
    expect(await idsOf(id)).toEqual({ tmdb: "70523" });
  });

  it("leaves a malformed row alone rather than overwriting it", async () => {
    const id = await insertItem("not json");

    await backfillImdbId(id, "series");

    expect(fetchImdbIdFor).not.toHaveBeenCalled();
    expect(await rawIdsOf(id)).toBe("not json");
  });
});

describe("a refresh whose IMDb lookup fails", () => {
  it("goes on and leaves the item with the ids it had", async () => {
    fetchByExternalId.mockResolvedValue({ title: "Dark", year: 2017, overview: "A German town", posterUrl: null, externalIds: { tmdb: "70523" } });
    fetchImdbIdFor.mockRejectedValue(new Error("no network"));
    const id = await insertItem(JSON.stringify({ tmdb: "70523" }));

    const result = await refreshOneMediaItem(id);

    expect(result.ok).toBe(true);
    expect(await idsOf(id)).toEqual({ tmdb: "70523" });
  });

  it("gives the item its IMDb id", async () => {
    fetchByExternalId.mockResolvedValue({ title: "Dark", year: 2017, overview: "A German town", posterUrl: null, externalIds: { tmdb: "70523" } });
    const id = await insertItem(JSON.stringify({ tmdb: "70523" }));

    const result = await refreshOneMediaItem(id);

    expect(result.ok).toBe(true);
    expect(fetchImdbIdFor).toHaveBeenCalledWith("series", { tmdb: "70523" });
    expect(await idsOf(id)).toEqual({ tmdb: "70523", imdb: "tt1234567" });
  });
});
