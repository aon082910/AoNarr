import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setupTestDb } from "./helpers/testDb.js";
import { nowExpr, nowOffsetHoursExpr } from "../src/db/asyncDb.js";

const searchAllIndexers = vi.fn();
const checkIndexerHealth = vi.fn();
const isIndexerBackedOff = vi.fn((_id: number) => false);
/** What a faked search reached, by the list it returned (as searchReachOf answers for the real one). */
const searchReaches = new WeakMap<object, { applicable: number; answered: number }>();
vi.mock("../src/services/indexerClient.js", () => ({
  searchAllIndexers: (...args: unknown[]) => searchAllIndexers(...args),
  checkIndexerHealth: (...args: unknown[]) => checkIndexerHealth(...args),
  isIndexerBackedOff: (...args: unknown[]) => isIndexerBackedOff(...(args as [number])),
  isIndexerAvailable: (indexer: { id: number }) => !isIndexerBackedOff(indexer.id),
  searchReachOf: (results: object) => searchReaches.get(results),
  loadIndexerStatuses: async () => {},
}));

const getDownloadClientAdapter = vi.fn();
const removeQueueItemDownload = vi.fn();
const applyRemotePathMapping = vi.fn();
const withQueueImportLock = vi.fn();
/** Whether a Blackhole release's output is still being written (downloadClient.ts); the real one reads the downloads folder. */
const blackholeOutputBusy = vi.fn((_downloadId: string, _withinMs?: number) => false);
const { DOWNLOAD_INTERRUPTED_REASON } = vi.hoisted(() => ({ DOWNLOAD_INTERRUPTED_REASON: "Download was interrupted by an AoNarr restart" }));
vi.mock("../src/services/downloadClient.js", () => ({
  getDownloadClientAdapter: (...args: unknown[]) => getDownloadClientAdapter(...args),
  removeQueueItemDownload: (...args: unknown[]) => removeQueueItemDownload(...args),
  applyRemotePathMapping: (...args: unknown[]) => applyRemotePathMapping(...args),
  withQueueImportLock: (...args: unknown[]) => withQueueImportLock(...args),
  blackholeOutputBusy: (...args: unknown[]) => blackholeOutputBusy(...(args as [string, number?])),
  DOWNLOAD_INTERRUPTED_REASON,
}));

const importQueueItem = vi.fn();
vi.mock("../src/services/importer.js", async (importOriginal) => {
  const actual = (await importOriginal()) as object; // keep the real ImportSkippedError class for instanceof checks
  return { ...actual, importQueueItem: (...args: unknown[]) => importQueueItem(...args) };
});

const notifyFailed = vi.fn();
const notifyGrabbed = vi.fn();
const notifyHealthIssue = vi.fn();
const notifyHealthRestored = vi.fn();
const notifyManualInteractionRequired = vi.fn();
const notifyUpdateAvailable = vi.fn();
vi.mock("../src/services/notifications.js", () => ({
  notifyFailed: (...args: unknown[]) => notifyFailed(...args),
  notifyGrabbed: (...args: unknown[]) => notifyGrabbed(...args),
  notifyHealthIssue: (...args: unknown[]) => notifyHealthIssue(...args),
  notifyHealthRestored: (...args: unknown[]) => notifyHealthRestored(...args),
  notifyManualInteractionRequired: (...args: unknown[]) => notifyManualInteractionRequired(...args),
  notifyUpdateAvailable: (...args: unknown[]) => notifyUpdateAvailable(...args),
  notifyAdded: vi.fn().mockResolvedValue(undefined),
  notifyDeleted: vi.fn().mockResolvedValue(undefined),
  notifyFileDeleted: vi.fn().mockResolvedValue(undefined),
  notifyRenamed: vi.fn().mockResolvedValue(undefined),
}));

const checkForUpdate = vi.fn();
vi.mock("../src/services/updateCheck.js", () => ({
  checkForUpdate: (...args: unknown[]) => checkForUpdate(...args),
}));

const fetchCollectionChildrenFor = vi.fn();
vi.mock("../src/services/metadata.js", () => ({
  fetchCollectionChildrenFor: (...args: unknown[]) => fetchCollectionChildrenFor(...args),
}));

const findUpgradeCandidates = vi.fn();
vi.mock("../src/services/upgradeCandidates.js", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  findUpgradeCandidates: (...args: unknown[]) => findUpgradeCandidates(...args),
}));

const registerJob = vi.fn();
const startAllJobs = vi.fn();
// Every job definition ever registered, by key: startScheduler registers them only once per module.
const registeredJobs = new Map<string, { run: (signal?: AbortSignal) => Promise<unknown> }>();
vi.mock("../src/services/jobRegistry.js", () => ({
  registerJob: (...args: unknown[]) => {
    const def = args[0] as { key: string; run: (signal?: AbortSignal) => Promise<unknown> };
    registeredJobs.set(def.key, def);
    return registerJob(...args);
  },
  startAllJobs: (...args: unknown[]) => startAllJobs(...args),
  hydrateJobHistory: async () => {},
  getFailingJobs: async () => [],
  catchUpMissedJobs: () => [],
  runJobNow: () => "started",
}));

const runTraktSync = vi.fn();
vi.mock("../src/services/traktSync.js", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  runTraktSync: (...args: unknown[]) => runTraktSync(...args),
}));

const runPlexWatchlistSync = vi.fn();
vi.mock("../src/services/plexWatchlistSync.js", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  runPlexWatchlistSync: (...args: unknown[]) => runPlexWatchlistSync(...args),
}));

const runMetadataFilesJob = vi.fn(async (..._args: unknown[]) => ({}));
vi.mock("../src/services/metadataFiles.js", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  runMetadataFilesJob: (...args: unknown[]) => runMetadataFilesJob(...args),
}));

let db: Awaited<ReturnType<typeof setupTestDb>>["db"];
let config: (typeof import("../src/config.js"))["config"];
let setSetting: (typeof import("../src/services/settingsStore.js"))["setSetting"];
let isAlreadyQueued: (typeof import("../src/services/scheduler.js"))["isAlreadyQueued"];
let grab: (typeof import("../src/services/scheduler.js"))["grab"];
let pickClientForProtocol: (typeof import("../src/services/scheduler.js"))["pickClientForProtocol"];
let searchAndGrabTargets: (typeof import("../src/services/scheduler.js"))["searchAndGrabTargets"];
let isWithinTimeWindow: (typeof import("../src/services/scheduler.js"))["isWithinTimeWindow"];
let isReleaseAvailableForSearch: (typeof import("../src/services/scheduler.js"))["isReleaseAvailableForSearch"];
let runAutoSearch: (typeof import("../src/services/scheduler.js"))["runAutoSearch"];
let runAutoUpgrade: (typeof import("../src/services/scheduler.js"))["runAutoUpgrade"];
let checkVideoChannels: (typeof import("../src/services/scheduler.js"))["checkVideoChannels"];
let checkPodcastFeeds: (typeof import("../src/services/scheduler.js"))["checkPodcastFeeds"];
let retryFailedGrab: (typeof import("../src/services/scheduler.js"))["retryFailedGrab"];
let pollQueue: (typeof import("../src/services/scheduler.js"))["pollQueue"];
let cleanupStalledDownloads: (typeof import("../src/services/scheduler.js"))["cleanupStalledDownloads"];
let pruneOldFailedQueueItems: (typeof import("../src/services/scheduler.js"))["pruneOldFailedQueueItems"];
let checkHealthAndNotify: (typeof import("../src/services/scheduler.js"))["checkHealthAndNotify"];
let checkAndNotifyUpdate: (typeof import("../src/services/scheduler.js"))["checkAndNotifyUpdate"];
let runSeedGoalCleanup: (typeof import("../src/services/scheduler.js"))["runSeedGoalCleanup"];
let startScheduler: (typeof import("../src/services/scheduler.js"))["startScheduler"];
let ImportSkippedError: (typeof import("../src/services/importer.js"))["ImportSkippedError"];
let ReleaseFaultError: (typeof import("../src/services/importer.js"))["ReleaseFaultError"];
let queueClientNote: (typeof import("../src/services/scheduler.js"))["queueClientNote"];
let chooseBestResult: (typeof import("../src/services/scheduler.js"))["chooseBestResult"];
let matchTierFor: (typeof import("../src/services/scheduler.js"))["matchTierFor"];
let autoSearchCronSchedule: (typeof import("../src/services/scheduler.js"))["autoSearchCronSchedule"];
let DEFAULT_AUTO_SEARCH_MAX_PER_CYCLE: number;

beforeAll(async () => {
  ({ db } = await setupTestDb());
  ({ config } = await import("../src/config.js"));
  DEFAULT_AUTO_SEARCH_MAX_PER_CYCLE = config.autoSearchMaxPerCycle;
  ({ setSetting } = await import("../src/services/settingsStore.js"));
  ({ ImportSkippedError, ReleaseFaultError } = await import("../src/services/importer.js"));
  ({
    queueClientNote,
    isAlreadyQueued,
    grab,
    pickClientForProtocol,
    searchAndGrabTargets,
    isWithinTimeWindow,
    isReleaseAvailableForSearch,
    runAutoSearch,
    runAutoUpgrade,
    checkVideoChannels,
    checkPodcastFeeds,
    retryFailedGrab,
    pollQueue,
    cleanupStalledDownloads,
    pruneOldFailedQueueItems,
    checkHealthAndNotify,
    checkAndNotifyUpdate,
    runSeedGoalCleanup,
    startScheduler,
    chooseBestResult,
    matchTierFor,
    autoSearchCronSchedule,
  } = await import("../src/services/scheduler.js"));
});

beforeEach(async () => {
  for (const t of ["history", "blocklist", "queue", "disk_usage_samples", "delay_profiles", "episodes", "sub_items", "tracks", "media_items", "root_folders", "download_clients", "indexers"]) {
    await db.prepare(`DELETE FROM ${t}`).run();
  }
  searchAllIndexers.mockReset().mockResolvedValue([]);
  checkIndexerHealth.mockReset().mockResolvedValue({ ok: true });
  isIndexerBackedOff.mockReset().mockReturnValue(false);
  getDownloadClientAdapter.mockReset();
  removeQueueItemDownload.mockReset().mockResolvedValue(undefined);
  blackholeOutputBusy.mockReset().mockReturnValue(false);
  applyRemotePathMapping.mockReset().mockImplementation(async (_id: number, p: string) => p);
  withQueueImportLock.mockReset().mockImplementation(async (_queueId: number, importFn: () => Promise<void>) => {
    await importFn();
    return true;
  });
  importQueueItem.mockReset().mockResolvedValue(undefined);
  notifyFailed.mockReset();
  notifyGrabbed.mockReset();
  notifyHealthIssue.mockReset();
  notifyHealthRestored.mockReset();
  notifyManualInteractionRequired.mockReset().mockResolvedValue(undefined);
  notifyUpdateAvailable.mockReset();
  checkForUpdate.mockReset();
  setSetting("lastNotifiedUpdate", "");
  fetchCollectionChildrenFor.mockReset().mockResolvedValue({ provider: null, children: [] });
  findUpgradeCandidates.mockReset().mockResolvedValue([]);
  registerJob.mockReset();
  startAllJobs.mockReset();

  setSetting("quietHoursEnabled", "0");
  setSetting("searchWindowEnabled", "0");
  setSetting("autoUpgradeEnabled", "0");
  setSetting("removeFailedDownloads", "0");
  setSetting("failedDownloadBehavior", "");
  setSetting("maxAutoRetries", "2");
  setSetting("lastHealthIssueSummary", "");
  setSetting("lastHealthIssueSources", "");
  setSetting("stalledDownloadHours", "6");
});

afterEach(() => {
  vi.useRealTimers();
  config.autoSearchMaxPerCycle = DEFAULT_AUTO_SEARCH_MAX_PER_CYCLE;
});

async function insertQualityProfile(overrides: Record<string, unknown> = {}): Promise<number> {
  const row = { name: `Profile ${Math.random()}`, allowed_qualities: "[]", cutoff: "", ...overrides };
  const result = await db
    .prepare("INSERT INTO quality_profiles (name, allowed_qualities, cutoff) VALUES (?, ?, ?)")
    .run(row.name, row.allowed_qualities, row.cutoff);
  return Number(result.lastInsertRowid);
}

async function insertMovie(overrides: Record<string, unknown> = {}): Promise<any> {
  const row = {
    title: "The Matrix",
    sort_title: "the matrix",
    year: 1999,
    monitored: 1,
    has_file: 0,
    quality_profile_id: null,
    minimum_availability: null,
    release_date: null,
    root_folder_id: null,
    ...overrides,
  };
  const result = await db
    .prepare(
      `INSERT INTO media_items (type, title, sort_title, year, monitored, has_file, quality_profile_id, minimum_availability, release_date, root_folder_id, status)
       VALUES ('movie', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'missing')`
    )
    .run(row.title, row.sort_title, row.year, row.monitored, row.has_file, row.quality_profile_id, row.minimum_availability, row.release_date, row.root_folder_id);
  return { id: Number(result.lastInsertRowid), ...row };
}

async function insertClient(overrides: Record<string, unknown> = {}): Promise<any> {
  const row = { name: "Test Client", type: "qbittorrent", enabled: 1, ...overrides };
  const result = await db
    .prepare("INSERT INTO download_clients (name, type, enabled) VALUES (?, ?, ?)")
    .run(row.name, row.type, row.enabled);
  return { id: Number(result.lastInsertRowid), ...row };
}

function fakeResult(overrides: Partial<Record<string, unknown>> = {}): any {
  return {
    // null, not a literal id: queue.indexer_id has a real FK to indexers(id), and no test here
    // inserts an actual indexer row (nothing under test needs one to be real).
    indexerId: null,
    indexerName: "Test Indexer",
    title: "The.Matrix.1999.1080p.WEB-DL",
    size: 5_000_000_000,
    seeders: 100,
    leechers: 10,
    publishDate: new Date().toISOString(),
    downloadUrl: "magnet:?xt=urn:btih:abc",
    protocol: "torrent",
    category: null,
    ...overrides,
  };
}

function fakeAdapter(overrides: Partial<Record<string, any>> = {}) {
  return { addDownload: vi.fn().mockResolvedValue({ downloadId: "dl-1" }), getStatus: vi.fn().mockResolvedValue([]), ...overrides };
}

async function insertSeries(title = "Show", seriesType: string | null = null): Promise<number> {
  const result = await db
    .prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, series_type, status) VALUES ('series', ?, ?, 1, 0, ?, 'missing')`)
    .run(title, title.toLowerCase(), seriesType);
  return Number(result.lastInsertRowid);
}

async function insertEpisode(showId: number, season: number, episode: number, airDate: string | null = "2020-01-01"): Promise<number> {
  const result = await db
    .prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, air_date) VALUES (?, ?, ?, 'Ep', 1, 0, ?)`)
    .run(showId, season, episode, airDate);
  return Number(result.lastInsertRowid);
}

// ---------------------------------------------------------------------------
// Pure / simple helpers
// ---------------------------------------------------------------------------

describe("isWithinTimeWindow", () => {
  it("returns null for an unparseable or zero-width window", () => {
    expect(isWithinTimeWindow("bad", "22:00")).toBeNull();
    expect(isWithinTimeWindow("10:00", "10:00")).toBeNull();
  });
});

describe("isReleaseAvailableForSearch", () => {
  it("always allows an 'announced' (or unset) item, regardless of release date", () => {
    expect(isReleaseAvailableForSearch({ minimumAvailability: null, releaseDate: null } as any)).toBe(true);
    expect(isReleaseAvailableForSearch({ minimumAvailability: "announced", releaseDate: "2999-01-01" } as any)).toBe(true);
  });

  it("'inCinemas' waits until the release date has passed", () => {
    expect(isReleaseAvailableForSearch({ minimumAvailability: "inCinemas", releaseDate: "2999-01-01" } as any)).toBe(false);
    expect(isReleaseAvailableForSearch({ minimumAvailability: "inCinemas", releaseDate: "2000-01-01" } as any)).toBe(true);
  });

  it("'released' waits until releaseDate plus the configured delay", () => {
    setSetting("minimumAvailabilityReleasedDelayDays", "90");
    const soon = new Date(Date.now() + 5 * 86_400_000).toISOString();
    const longAgo = new Date(Date.now() - 200 * 86_400_000).toISOString();
    expect(isReleaseAvailableForSearch({ minimumAvailability: "released", releaseDate: soon } as any)).toBe(false);
    expect(isReleaseAvailableForSearch({ minimumAvailability: "released", releaseDate: longAgo } as any)).toBe(true);
  });

  it("never gates an item with no release date at all", () => {
    expect(isReleaseAvailableForSearch({ minimumAvailability: "released", releaseDate: null } as any)).toBe(true);
  });

  it("'released' prefers a real digital/physical date over the flat delay approximation, even when the approximation would already be satisfied", () => {
    setSetting("minimumAvailabilityReleasedDelayDays", "90");
    const longAgo = new Date(Date.now() - 200 * 86_400_000).toISOString(); // delay-based threshold already passed
    const futureDigital = new Date(Date.now() + 5 * 86_400_000).toISOString(); // but TMDB's own digital date hasn't arrived yet
    expect(isReleaseAvailableForSearch({ minimumAvailability: "released", releaseDate: longAgo, digitalReleaseDate: futureDigital } as any)).toBe(
      false
    );
  });

  it("'released' becomes available once the real digital date passes, even if the flat delay approximation wouldn't have allowed it yet", () => {
    setSetting("minimumAvailabilityReleasedDelayDays", "90");
    const recent = new Date(Date.now() - 5 * 86_400_000).toISOString(); // delay-based threshold NOT yet passed
    const pastDigital = new Date(Date.now() - 1 * 86_400_000).toISOString();
    expect(isReleaseAvailableForSearch({ minimumAvailability: "released", releaseDate: recent, digitalReleaseDate: pastDigital } as any)).toBe(
      true
    );
  });

  it("'released' uses the earliest of digital/physical when both are present", () => {
    const recent = new Date(Date.now() - 5 * 86_400_000).toISOString();
    const earlyPhysical = new Date(Date.now() - 1 * 86_400_000).toISOString();
    const laterDigital = new Date(Date.now() + 30 * 86_400_000).toISOString();
    expect(
      isReleaseAvailableForSearch({
        minimumAvailability: "released",
        releaseDate: recent,
        digitalReleaseDate: laterDigital,
        physicalReleaseDate: earlyPhysical,
      } as any)
    ).toBe(true); // physical already passed, even though digital hasn't
  });

  it("'released' falls back to the flat delay approximation when TMDB has neither digital nor physical date for this movie", () => {
    setSetting("minimumAvailabilityReleasedDelayDays", "90");
    const longAgo = new Date(Date.now() - 200 * 86_400_000).toISOString();
    expect(
      isReleaseAvailableForSearch({ minimumAvailability: "released", releaseDate: longAgo, digitalReleaseDate: null, physicalReleaseDate: null } as any)
    ).toBe(true);
  });
});

describe("isAlreadyQueued", () => {
  it("matches by episode, sub-item, or bare media item independently", async () => {
    const movie = await insertMovie();
    await db.prepare("INSERT INTO queue (media_item_id, title, status) VALUES (?, 'x', 'queued')").run(movie.id);

    expect(await isAlreadyQueued(movie.id, null, null)).toBe(true);
    expect(await isAlreadyQueued(movie.id, 999, null)).toBe(false);
    expect(await isAlreadyQueued(999999, null, null)).toBe(false);
  });

  it("ignores a queue row that's already failed", async () => {
    const movie = await insertMovie();
    await db.prepare("INSERT INTO queue (media_item_id, title, status) VALUES (?, 'x', 'failed')").run(movie.id);

    expect(await isAlreadyQueued(movie.id, null, null)).toBe(false);
  });

  it("treats an in-flight season pack as covering every episode of that season only", async () => {
    const showId = await insertSeries();
    const s1e1 = await insertEpisode(showId, 1, 1);
    const s2e1 = await insertEpisode(showId, 2, 1);
    await db.prepare("INSERT INTO queue (media_item_id, season_number, title, status) VALUES (?, 1, 'Show.S01.1080p.WEB-DL', 'downloading')").run(showId);

    expect(await isAlreadyQueued(showId, s1e1, null)).toBe(true);
    expect(await isAlreadyQueued(showId, s2e1, null)).toBe(false);
  });

  it("ignores a season pack that has already failed", async () => {
    const showId = await insertSeries();
    const s1e1 = await insertEpisode(showId, 1, 1);
    await db.prepare("INSERT INTO queue (media_item_id, season_number, title, status) VALUES (?, 1, 'Show.S01.1080p.WEB-DL', 'failed')").run(showId);

    expect(await isAlreadyQueued(showId, s1e1, null)).toBe(false);
  });

  it("counts a single-episode release grabbed from a season search as covering only that episode", async () => {
    const showId = await insertSeries();
    const s2e5 = await insertEpisode(showId, 2, 5);
    const s2e6 = await insertEpisode(showId, 2, 6);
    await db.prepare("INSERT INTO queue (media_item_id, season_number, title, status) VALUES (?, 2, 'Show.S02E05.1080p.WEB-DL', 'queued')").run(showId);

    expect(await isAlreadyQueued(showId, s2e5, null)).toBe(true);
    expect(await isAlreadyQueued(showId, s2e6, null)).toBe(false);
  });

  it("treats a season pack grabbed for one episode as covering the rest of its season", async () => {
    const showId = await insertSeries();
    const s1e1 = await insertEpisode(showId, 1, 1);
    const s1e2 = await insertEpisode(showId, 1, 2);
    const s2e1 = await insertEpisode(showId, 2, 1);
    await db
      .prepare("INSERT INTO queue (media_item_id, episode_id, season_number, title, status) VALUES (?, ?, 1, 'Show.S01.1080p.WEB-DL', 'downloading')")
      .run(showId, s1e1);

    expect(await isAlreadyQueued(showId, s1e2, null)).toBe(true);
    expect(await isAlreadyQueued(showId, s2e1, null)).toBe(false);
  });

  it("doesn't count another season's pack recorded against this season as covering it", async () => {
    const showId = await insertSeries();
    const s1e1 = await insertEpisode(showId, 1, 1);
    await db.prepare("INSERT INTO queue (media_item_id, season_number, title, status) VALUES (?, 1, 'Show.S02.1080p.WEB-DL', 'queued')").run(showId);

    expect(await isAlreadyQueued(showId, s1e1, null)).toBe(false);
  });

  it("counts a queued ranged batch as covering only the episodes in its range", async () => {
    const showId = await insertSeries();
    const s2e3 = await insertEpisode(showId, 2, 3);
    const s2e14 = await insertEpisode(showId, 2, 14);
    await db.prepare("INSERT INTO queue (media_item_id, season_number, title, status) VALUES (?, 2, '[Group] Show S2 - 13-24 [1080p]', 'queued')").run(showId);

    expect(await isAlreadyQueued(showId, s2e14, null)).toBe(true);
    expect(await isAlreadyQueued(showId, s2e3, null)).toBe(false);
  });
});

describe("pickClientForProtocol", () => {
  it("prefers a client whose type matches the protocol, in preference order", () => {
    const clients = [{ type: "http" }, { type: "qbittorrent" }] as any[];
    expect(pickClientForProtocol(clients, "torrent")?.type).toBe("qbittorrent");
    expect(pickClientForProtocol(clients, "http")?.type).toBe("http");
  });

  it("returns null when no configured client speaks the protocol", () => {
    expect(pickClientForProtocol([{ type: "http" } as any], "torrent")).toBeNull();
  });

  it("defaults an unconfigured TorBox client to torrent-only, excluding it from usenet picks", () => {
    const clients = [{ type: "torbox", downloadTypes: null }] as any[];
    expect(pickClientForProtocol(clients, "torrent")?.type).toBe("torbox");
    expect(pickClientForProtocol(clients, "usenet")).toBeNull();
  });

  it("routes usenet releases to a TorBox client explicitly opted into Usenet", () => {
    const clients = [{ type: "sabnzbd", downloadTypes: null }, { type: "torbox", downloadTypes: ["usenet"] }] as any[];
    expect(pickClientForProtocol(clients, "usenet")?.type).toBe("sabnzbd"); // sabnzbd still wins by preference order
    expect(pickClientForProtocol([{ type: "torbox", downloadTypes: ["usenet"] }] as any[], "usenet")?.type).toBe("torbox");
    // A TorBox client scoped to usenet-only no longer matches a torrent release.
    expect(pickClientForProtocol([{ type: "torbox", downloadTypes: ["usenet"] }] as any[], "torrent")).toBeNull();
  });

  it("never routes usenet releases to Real-Debrid or AllDebrid, regardless of downloadTypes", () => {
    const clients = [{ type: "realdebrid", downloadTypes: ["usenet"] }, { type: "alldebrid", downloadTypes: ["usenet"] }] as any[];
    expect(pickClientForProtocol(clients, "usenet")).toBeNull();
  });
});

describe("grab", () => {
  it("adds the download, inserts queue and history rows, and notifies", async () => {
    const movie = await insertMovie();
    const client = await insertClient();
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);

    await grab(client, movie, null, null, { result: fakeResult(), quality: "WEBDL-1080p" });

    expect(adapter.addDownload).toHaveBeenCalledWith(client, fakeResult().downloadUrl, undefined, fakeResult().title, "torrent");
    const queueRow = (await db.prepare("SELECT * FROM queue WHERE media_item_id = ?").get(movie.id)) as any;
    expect(queueRow).toMatchObject({ download_id: "dl-1", quality: "WEBDL-1080p", status: "queued" });
    const historyRow = (await db.prepare("SELECT * FROM history WHERE media_item_id = ?").get(movie.id)) as any;
    expect(historyRow.event_type).toBe("grabbed");
    // The grab hands the notification its title and release, which the tag filter and the Sonarr/Radarr-shaped webhook body use.
    expect(notifyGrabbed).toHaveBeenCalledWith(
      movie.title,
      fakeResult().title,
      expect.objectContaining({
        mediaItemId: movie.id,
        release: expect.objectContaining({ title: fakeResult().title, quality: "WEBDL-1080p" }),
        downloadClient: expect.objectContaining({ name: client.name, downloadId: "dl-1" }),
      })
    );
  });

  it("records the season of a full-season pack grabbed for one episode, but not of a single-episode release", async () => {
    const showId = await insertSeries();
    const s3e1 = await insertEpisode(showId, 3, 1);
    const s3e2 = await insertEpisode(showId, 3, 2);
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    const show = { id: showId, title: "Show" } as any;

    const adapter = fakeAdapter();
    adapter.addDownload.mockResolvedValueOnce({ downloadId: "dl-single" }).mockResolvedValueOnce({ downloadId: "dl-pack" });
    getDownloadClientAdapter.mockReturnValue(adapter);
    await grab(client, show, s3e2, null, { result: fakeResult({ title: "Show.S03E02.1080p.WEB-DL-GRP" }), quality: "WEBDL-1080p" });
    await grab(client, show, s3e1, null, { result: fakeResult({ title: "Show.S03.1080p.WEB-DL-GRP" }), quality: "WEBDL-1080p" });

    const rows = (await db.prepare("SELECT episode_id, season_number FROM queue WHERE media_item_id = ? ORDER BY id").all(showId)) as any[];
    expect(rows).toEqual([
      { episode_id: s3e2, season_number: null },
      { episode_id: s3e1, season_number: 3 },
    ]);
  });

  it("sends a season pack chosen for several sibling episodes at once only once", async () => {
    const showId = await insertSeries();
    const episodes = [await insertEpisode(showId, 1, 1), await insertEpisode(showId, 1, 2), await insertEpisode(showId, 1, 3)];
    const client = await insertClient();
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const show = { id: showId, title: "Show" } as any;
    const pack = { result: fakeResult({ title: "Show.S01.1080p.BluRay-GRP" }), quality: "Bluray-1080p" };

    const outcomes = await Promise.all(episodes.map((epId) => grab(client, show, epId, null, pack)));

    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
    const rows = (await db.prepare("SELECT season_number FROM queue WHERE media_item_id = ?").all(showId)) as any[];
    expect(rows).toEqual([{ season_number: 1 }]);
  });

  it("records no second queue row when the client hands back a download another active row already tracks", async () => {
    const first = await insertMovie({ title: "First", sort_title: "first" });
    const second = await insertMovie({ title: "Second", sort_title: "second" });
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter({ addDownload: vi.fn().mockResolvedValue({ downloadId: "same-hash" }) }));

    expect(await grab(client, first, null, null, { result: fakeResult(), quality: "WEBDL-1080p" })).toBe(true);
    expect(await grab(client, second, null, null, { result: fakeResult(), quality: "WEBDL-1080p" })).toBe(false);

    const rows = (await db.prepare("SELECT media_item_id FROM queue WHERE download_id = 'same-hash'").all()) as any[];
    expect(rows).toEqual([{ media_item_id: first.id }]);
  });

  it("stores an unusable size as NULL and rounds a fractional one, so the insert can't fail on Postgres", async () => {
    const nanMovie = await insertMovie({ title: "NaN Size", sort_title: "nan size" });
    const fractionMovie = await insertMovie({ title: "Fraction Size", sort_title: "fraction size" });
    const client = await insertClient();
    const adapter = fakeAdapter();
    adapter.addDownload.mockResolvedValueOnce({ downloadId: "dl-nan" }).mockResolvedValueOnce({ downloadId: "dl-fraction" });
    getDownloadClientAdapter.mockReturnValue(adapter);

    await grab(client, nanMovie, null, null, { result: fakeResult({ size: Number.NaN }), quality: "WEBDL-1080p" });
    await grab(client, fractionMovie, null, null, { result: fakeResult({ size: 1_400_000_000.6 }), quality: "WEBDL-1080p" });

    const nanRow = (await db.prepare("SELECT size FROM queue WHERE download_id = 'dl-nan'").get()) as any;
    const fractionRow = (await db.prepare("SELECT size FROM queue WHERE download_id = 'dl-fraction'").get()) as any;
    expect(nanRow.size).toBeNull();
    expect(Number(fractionRow.size)).toBe(1_400_000_001);
  });
});

// ---------------------------------------------------------------------------
// searchAndGrabTargets (exercises chooseBestResult indirectly)
// ---------------------------------------------------------------------------

describe("searchAndGrabTargets", () => {
  it("reports an error for a target whose media item no longer exists", async () => {
    const results = await searchAndGrabTargets([{ mediaItemId: 999999 }]);
    expect(results).toEqual([{ mediaItemId: 999999, grabbed: false, error: "Media item not found" }]);
  });

  it("grabs the best result and reports grabbed:true", async () => {
    const movie = await insertMovie();
    const client = await insertClient();
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    searchAllIndexers.mockResolvedValue([fakeResult()]);

    const [result] = await searchAndGrabTargets([{ mediaItemId: movie.id }]);

    expect(result).toEqual({ mediaItemId: movie.id, grabbed: true });
    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
  });

  it("reports 'No matching results' when nothing comes back from indexers", async () => {
    const movie = await insertMovie();
    searchAllIndexers.mockResolvedValue([]);

    const [result] = await searchAndGrabTargets([{ mediaItemId: movie.id }]);

    expect(result).toEqual({ mediaItemId: movie.id, grabbed: false, error: "No matching results" });
  });

  it("rejects a result whose quality isn't actually an upgrade over upgradeFromQuality", async () => {
    const movie = await insertMovie();
    await insertClient();
    searchAllIndexers.mockResolvedValue([fakeResult({ title: "The.Matrix.1999.720p.WEB-DL" })]);

    const [result] = await searchAndGrabTargets([{ mediaItemId: movie.id, upgradeFromQuality: "WEBDL-1080p" }]);

    expect(result.grabbed).toBe(false);
    expect(result.error).toBe("No release found that's an upgrade over WEBDL-1080p");
  });

  it("reports an error when no client speaks the winning result's protocol", async () => {
    const movie = await insertMovie();
    searchAllIndexers.mockResolvedValue([fakeResult()]);
    // No download clients inserted at all.

    const [result] = await searchAndGrabTargets([{ mediaItemId: movie.id }]);

    expect(result).toEqual({ mediaItemId: movie.id, grabbed: false, error: 'No "torrent" download client configured' });
  });

  it("never grabs a release that's in the item's blocklist", async () => {
    const movie = await insertMovie();
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    const blocked = fakeResult({ title: "Blocked.Release.1080p" });
    await db.prepare("INSERT INTO blocklist (media_item_id, release_title) VALUES (?, ?)").run(movie.id, blocked.title);
    searchAllIndexers.mockResolvedValue([blocked]);

    const [result] = await searchAndGrabTargets([{ mediaItemId: movie.id }]);

    expect(result).toEqual({ mediaItemId: movie.id, grabbed: false, error: "No matching results" });
  });

  it("never rejects on size when no size bounds are configured for the quality (the default)", async () => {
    // sizeWithinQualityBounds only rejects when an admin has actually configured min/max bounds
    // for that quality (a settings-driven cache) — with nothing configured, a wildly implausible
    // size (a "1080p" release at 2KB) still isn't rejected on size grounds alone.
    const movie = await insertMovie();
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    searchAllIndexers.mockResolvedValue([fakeResult({ title: "The.Matrix.1999.1080p.WEB-DL", size: 2000 })]);

    const [result] = await searchAndGrabTargets([{ mediaItemId: movie.id }]);

    expect(result.grabbed).toBe(true);
  });

  it("prefers the release with more seeders when qualities and format scores tie", async () => {
    const movie = await insertMovie();
    await insertClient();
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    searchAllIndexers.mockResolvedValue([
      fakeResult({ title: "The.Matrix.1999.1080p.WEB-DL", seeders: 5, downloadUrl: "magnet:?xt=low" }),
      fakeResult({ title: "The.Matrix.1999.1080p.WEB-DL", seeders: 500, downloadUrl: "magnet:?xt=high" }),
    ]);

    await searchAndGrabTargets([{ mediaItemId: movie.id }]);

    // category comes from the real DB-mapped client, which has no category set -> null, not
    // undefined; expect.anything() specifically excludes null, so it can't be used here either.
    expect(adapter.addDownload.mock.calls[0][1]).toBe("magnet:?xt=high");
  });

  it("builds an episode-shaped query and target for an episode grab", async () => {
    const show = (
      await db.prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, status) VALUES ('series','Breaking Bad','breaking bad',1,0,'missing')`).run()
    ).lastInsertRowid as number;
    const epId = (
      await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, air_date) VALUES (?,1,5,'Ep5',1,0,'2020-01-01')`).run(show)
    ).lastInsertRowid as number;
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    searchAllIndexers.mockResolvedValue([fakeResult({ title: "Breaking.Bad.S01E05.1080p.WEB-DL" })]);

    const [result] = await searchAndGrabTargets([{ mediaItemId: Number(show), episodeId: Number(epId) }]);

    expect(result.grabbed).toBe(true);
    expect(searchAllIndexers.mock.calls[0][1]).toBe("Breaking Bad S01E05");
  });

  it("hands the indexers the series' tvdb id, the numbers the query was built from and the show's other titles", async () => {
    const showId = Number(
      (
        await db
          .prepare(
            `INSERT INTO media_items (type, title, sort_title, monitored, has_file, status, external_ids) VALUES ('series','The Office (US)','the office (us)',1,0,'missing', ?)`
          )
          .run(JSON.stringify({ tvdb: "73244", imdb: "tt0386676" }))
      ).lastInsertRowid
    );
    const epId = Number(
      (await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, scene_season_number, scene_episode_number, title, monitored, has_file, air_date) VALUES (?,3,1,4,2,'Ep',1,0,'2020-01-01')`).run(showId))
        .lastInsertRowid
    );
    const { storeAliases } = await import("../src/services/releaseAliases.js");
    await storeAliases(showId, ["Das Büro"], "tmdb_alt");
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    searchAllIndexers.mockResolvedValue([]);

    await searchAndGrabTargets([{ mediaItemId: showId, episodeId: epId }]);

    const [, query, , , externalIds, hints] = searchAllIndexers.mock.calls[0];
    // Written the way a scene names the show: no "The", no brackets, no accents.
    expect(query).toBe("Office US S04E02");
    // The typed search asks by tvdb id alone; imdb and tmdb stay out of an episode search.
    expect(externalIds).toEqual({ tvdb: "73244" });
    expect(hints).toMatchObject({ season: 4, episode: 2, queryTitle: "Office US", alternateQueries: ["Office S04E02", "Das Buro S04E02"] });
  });

  it("searches a daily series' episode by air date and grabs a date-named release", async () => {
    const showId = await insertSeries("Daily Show", "daily");
    const epId = await insertEpisode(showId, 2024, 101, "2024-08-25");
    await insertClient();
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    searchAllIndexers.mockResolvedValue([
      fakeResult({ title: "Daily.Show.2024.08.24.1080p.WEB-DL-GRP", seeders: 500, downloadUrl: "magnet:?xt=wrong-day" }),
      fakeResult({ title: "Daily.Show.2024.08.25.1080p.WEB-DL-GRP", seeders: 5, downloadUrl: "magnet:?xt=right-day" }),
    ]);

    const [result] = await searchAndGrabTargets([{ mediaItemId: showId, episodeId: epId }]);

    expect(result.grabbed).toBe(true);
    expect(searchAllIndexers.mock.calls[0][1]).toBe("Daily Show 2024 08 25");
    expect(adapter.addDownload.mock.calls[0][1]).toBe("magnet:?xt=right-day");
  });

  it("continues past one target's exception and still reports the rest", async () => {
    // Branches on the query text rather than call order/mockRejectedValueOnce: both targets reach
    // searchAllIndexers exactly once each, but nothing guarantees the array order above is the
    // order the loop's awaits actually resolve the mock's queued once-values in.
    const willFail = await insertMovie({ title: "Will Fail", sort_title: "will fail" });
    const willSucceed = await insertMovie({ title: "Will Succeed", sort_title: "will succeed", year: 2001 });
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    searchAllIndexers.mockImplementation(async (_indexers: unknown, query: string) => {
      if (query.startsWith("Will Fail")) throw new Error("indexer exploded");
      return [fakeResult()];
    });

    const results = await searchAndGrabTargets([{ mediaItemId: willFail.id }, { mediaItemId: willSucceed.id }]);

    expect(results[0]).toEqual({ mediaItemId: willFail.id, grabbed: false, error: "indexer exploded" });
    expect(results[1]).toEqual({ mediaItemId: willSucceed.id, grabbed: true });
  });
});

// ---------------------------------------------------------------------------
// runAutoSearch
// ---------------------------------------------------------------------------

describe("runAutoSearch", () => {
  it("skips entirely during configured quiet hours", async () => {
    setSetting("quietHoursEnabled", "1");
    setSetting("quietHoursStart", "00:00");
    setSetting("quietHoursEnd", "23:59");
    await insertMovie();
    await insertClient();

    await runAutoSearch();

    expect(searchAllIndexers).not.toHaveBeenCalled();
    setSetting("quietHoursEnabled", "0");
  });

  it("skips when no enabled download clients are configured", async () => {
    await insertMovie();

    await runAutoSearch();

    expect(searchAllIndexers).not.toHaveBeenCalled();
  });

  it("skips a movie whose root folder is over its configured quota", async () => {
    // isRootFolderOverQuota stats the real filesystem path directly (fs.promises.statfs) — it has
    // nothing to do with the disk_usage_samples table (that only feeds checkHealthAndNotify's own,
    // separate low-disk-space warning) — and it also requires pause_grabs_at_quota to be truthy.
    const folderPath = "/quota-test-path";
    const folder = (
      await db.prepare("INSERT INTO root_folders (path, media_type, quota_percent, pause_grabs_at_quota) VALUES (?, 'movie', 50, 1)").run(folderPath)
    ).lastInsertRowid as number;
    stubOverQuotaFolder(folderPath);
    await insertMovie({ root_folder_id: Number(folder) });
    await insertClient();

    await runAutoSearch();

    expect(searchAllIndexers).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  it("skips a movie in a read-only library and says so, while a movie in a writable one is searched", async () => {
    const { log } = await import("../src/services/logger.js");
    const info = vi.spyOn(log, "info").mockImplementation(() => {});
    const readOnlyFolder = Number(
      (await db.prepare("INSERT INTO root_folders (path, media_type, read_only) VALUES ('/read-only-search-path', 'movie', 1)").run()).lastInsertRowid
    );
    const writableFolder = Number((await db.prepare("INSERT INTO root_folders (path, media_type) VALUES ('/writable-search-path', 'movie')").run()).lastInsertRowid);
    await insertMovie({ title: "Locked Movie", sort_title: "locked movie", root_folder_id: readOnlyFolder });
    await insertMovie({ title: "Open Movie", sort_title: "open movie", root_folder_id: writableFolder });
    await insertClient();

    await runAutoSearch();

    const searched = JSON.stringify(searchAllIndexers.mock.calls);
    expect(searched).toContain("Open Movie");
    expect(searched).not.toContain("Locked Movie");
    expect(info.mock.calls.some((call) => /skipping "Locked Movie": its root folder is read-only/.test(String(call[0])))).toBe(true);
    expect(info.mock.calls.some((call) => /skipping "Open Movie"/.test(String(call[0])))).toBe(false);
    info.mockRestore();
  });

  it("skips a movie that already has a file or is already queued", async () => {
    await insertClient();
    const withFile = await insertMovie({ title: "Has File", sort_title: "has file", has_file: 1 });
    const queued = await insertMovie({ title: "Queued", sort_title: "queued" });
    await db.prepare("INSERT INTO queue (media_item_id, title, status) VALUES (?, 'x', 'queued')").run(queued.id);

    await runAutoSearch();

    expect(searchAllIndexers).not.toHaveBeenCalled();
  });

  it("respects minimum availability before searching a movie", async () => {
    await insertClient();
    await insertMovie({ minimum_availability: "inCinemas", release_date: "2999-01-01" });

    await runAutoSearch();

    expect(searchAllIndexers).not.toHaveBeenCalled();
  });

  it("grabs a single-shape (movie) item when a result is found", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    searchAllIndexers.mockResolvedValue([fakeResult()]);
    await insertMovie();

    await runAutoSearch();

    expect(notifyGrabbed).toHaveBeenCalledTimes(1);
  });

  it("searches every monitored, fileless episode of a series independently", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    searchAllIndexers.mockResolvedValue([]);
    const showId = (
      await db.prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, status) VALUES ('series','Show','show',1,0,'missing')`).run()
    ).lastInsertRowid as number;
    await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, air_date) VALUES (?,1,1,'Ep1',1,0,'2020-01-01')`).run(showId);
    await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, air_date) VALUES (?,1,2,'Ep2',1,0,'2020-01-01')`).run(showId);
    await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,3,'Ep3',1,1)`).run(showId); // already has file

    await runAutoSearch();

    expect(searchAllIndexers).toHaveBeenCalledTimes(2); // only the two fileless episodes
  });

  it("never searches a future-dated daily-series episode", async () => {
    await insertClient();
    const showId = (
      await db
        .prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, series_type, status) VALUES ('series','Show','show',1,0,'daily','missing')`)
        .run()
    ).lastInsertRowid as number;
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    await db
      .prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, air_date) VALUES (?,1,1,'Ep1',1,0,?)`)
      .run(showId, tomorrow);

    await runAutoSearch();

    expect(searchAllIndexers).not.toHaveBeenCalled();
  });

  it("searches every monitored, fileless sub-item of a collection independently", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    searchAllIndexers.mockResolvedValue([]);
    const authorId = (
      await db.prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, status) VALUES ('author','Author','author',1,0,'missing')`).run()
    ).lastInsertRowid as number;
    await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, 'Book One', 1, 0)").run(authorId);
    await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, 'Book Two', 1, 0)").run(authorId);

    await runAutoSearch();

    expect(searchAllIndexers).toHaveBeenCalledTimes(2);
  });

  it("grabs a YouTube video sub-item directly via yt-dlp, bypassing indexer search", async () => {
    const ytClient = await insertClient({ type: "ytdlp" });
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const channelId = (
      await db.prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, status) VALUES ('video','Channel','channel',1,0,'missing')`).run()
    ).lastInsertRowid as number;
    await db
      .prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, external_provider, external_id) VALUES (?, 'A Video', 1, 0, 'youtube', 'abc123')")
      .run(channelId);

    await runAutoSearch();

    expect(searchAllIndexers).not.toHaveBeenCalled();
    expect(adapter.addDownload).toHaveBeenCalledWith(expect.objectContaining({ id: ytClient.id }), "https://www.youtube.com/watch?v=abc123", null, "A Video", "http");
  });

  it("doesn't re-grab a YouTube video whose direct grab failed and was blocklisted within the last day", async () => {
    await insertClient({ type: "ytdlp" });
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const channelId = (
      await db.prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, status) VALUES ('video','Channel','channel',1,0,'missing')`).run()
    ).lastInsertRowid as number;
    await db
      .prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, external_provider, external_id) VALUES (?, 'Members Only', 1, 0, 'youtube', 'locked1')")
      .run(channelId);
    await db
      .prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, external_provider, external_id) VALUES (?, 'Public Video', 1, 0, 'youtube', 'open1')")
      .run(channelId);
    await db.prepare("INSERT INTO blocklist (media_item_id, release_title) VALUES (?, 'Members Only')").run(channelId);

    await runAutoSearch();

    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
    expect(adapter.addDownload.mock.calls[0][1]).toBe("https://www.youtube.com/watch?v=open1");
  });

  it("doesn't re-grab a podcast episode whose enclosure download failed and was blocklisted within the last day", async () => {
    await insertClient({ type: "http" });
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const podcastId = (
      await db.prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, status) VALUES ('podcast','Cast','cast',1,0,'missing')`).run()
    ).lastInsertRowid as number;
    await db
      .prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, external_provider, external_id) VALUES (?, 'Dead Link', 1, 0, 'rss', 'https://cdn/gone.mp3')")
      .run(podcastId);
    await db.prepare("INSERT INTO blocklist (media_item_id, release_title) VALUES (?, 'Dead Link')").run(podcastId);

    await runAutoSearch();

    expect(adapter.addDownload).not.toHaveBeenCalled();
  });

  it("retries a failed direct grab once its blocklist entry is over a day old", async () => {
    await insertClient({ type: "ytdlp" });
    await insertClient({ type: "http" });
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const channelId = (
      await db.prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, status) VALUES ('video','Channel','channel',1,0,'missing')`).run()
    ).lastInsertRowid as number;
    await db
      .prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, external_provider, external_id) VALUES (?, 'Failed During Outage', 1, 0, 'youtube', 'vid9')")
      .run(channelId);
    const podcastId = (
      await db.prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, status) VALUES ('podcast','Cast','cast',1,0,'missing')`).run()
    ).lastInsertRowid as number;
    await db
      .prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, external_provider, external_id) VALUES (?, 'CDN Hiccup', 1, 0, 'rss', 'https://cdn/ep9.mp3')")
      .run(podcastId);
    for (const [mediaItemId, title] of [
      [channelId, "Failed During Outage"],
      [podcastId, "CDN Hiccup"],
    ] as const) {
      await db
        .prepare(`INSERT INTO blocklist (media_item_id, release_title, reason, created_at) VALUES (?, ?, 'Download failed at the download client', ${nowOffsetHoursExpr(db, -25)})`)
        .run(mediaItemId, title);
    }

    await runAutoSearch();

    const grabbedUrls = adapter.addDownload.mock.calls.map((c: any[]) => c[1]);
    expect(grabbedUrls).toEqual(expect.arrayContaining(["https://www.youtube.com/watch?v=vid9", "https://cdn/ep9.mp3"]));
    expect(grabbedUrls).toHaveLength(2);
  });

  it("keeps honouring an admin's own blocklisting of a video or episode however old it is", async () => {
    await insertClient({ type: "ytdlp" });
    await insertClient({ type: "http" });
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const channelId = (
      await db.prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, status) VALUES ('video','Channel','channel',1,0,'missing')`).run()
    ).lastInsertRowid as number;
    await db
      .prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, external_provider, external_id) VALUES (?, 'Unwanted Upload', 1, 0, 'youtube', 'vid10')")
      .run(channelId);
    const podcastId = (
      await db.prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, status) VALUES ('podcast','Cast','cast',1,0,'missing')`).run()
    ).lastInsertRowid as number;
    await db
      .prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, external_provider, external_id) VALUES (?, 'Unwanted Episode', 1, 0, 'rss', 'https://cdn/ep10.mp3')")
      .run(podcastId);
    await db
      .prepare(`INSERT INTO blocklist (media_item_id, release_title, created_at) VALUES (?, 'Unwanted Upload', ${nowOffsetHoursExpr(db, -72)})`)
      .run(channelId);
    await db
      .prepare(`INSERT INTO blocklist (media_item_id, release_title, reason, created_at) VALUES (?, 'Unwanted Episode', 'Removed from queue by admin', ${nowOffsetHoursExpr(db, -72)})`)
      .run(podcastId);

    await runAutoSearch();

    expect(adapter.addDownload).not.toHaveBeenCalled();
  });

  it("doesn't search episodes of a season whose pack is already downloading", async () => {
    await insertClient();
    const showId = await insertSeries();
    await insertEpisode(showId, 1, 1);
    await insertEpisode(showId, 1, 2);
    await insertEpisode(showId, 2, 1);
    await db.prepare("INSERT INTO queue (media_item_id, season_number, title, status) VALUES (?, 1, 'Show.S01.1080p.WEB-DL', 'downloading')").run(showId);

    await runAutoSearch();

    expect(searchAllIndexers).toHaveBeenCalledTimes(1);
    expect(searchAllIndexers.mock.calls[0][1]).toBe("Show S02E01");
  });

  it("continues past one item's exception and still processes the rest", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    searchAllIndexers.mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce([fakeResult()]);
    await insertMovie({ title: "Will Fail", sort_title: "aaa will fail" });
    await insertMovie({ title: "Will Succeed", sort_title: "zzz will succeed" });

    await runAutoSearch();

    expect(notifyGrabbed).toHaveBeenCalledTimes(1);
  });

  it("stops processing further items once the AbortSignal fires", async () => {
    await insertClient();
    await insertMovie({ title: "First", sort_title: "aaa first" });
    await insertMovie({ title: "Second", sort_title: "zzz second" });
    const controller = new AbortController();
    controller.abort();

    await runAutoSearch(controller.signal);

    expect(searchAllIndexers).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Per-cycle cap (AONARR_AUTO_SEARCH_MAX_PER_CYCLE) + fair oldest-first ordering
  // -------------------------------------------------------------------------

  it("caps how many candidates it actually searches in one cycle", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    searchAllIndexers.mockResolvedValue([]);
    config.autoSearchMaxPerCycle = 2;
    for (let i = 0; i < 5; i++) {
      await insertMovie({ title: `Movie ${i}`, sort_title: `movie ${i}` });
    }

    await runAutoSearch();

    expect(searchAllIndexers).toHaveBeenCalledTimes(2);
  });

  it("doesn't cap anything when the configured max is 0 (unlimited, the pre-cap behavior)", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    searchAllIndexers.mockResolvedValue([]);
    config.autoSearchMaxPerCycle = 0;
    for (let i = 0; i < 5; i++) {
      await insertMovie({ title: `Movie ${i}`, sort_title: `movie ${i}` });
    }

    await runAutoSearch();

    expect(searchAllIndexers).toHaveBeenCalledTimes(5);
  });

  it("searches candidates oldest-searched-first, with a never-searched one ahead of any already-searched one", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    searchAllIndexers.mockResolvedValue([]);
    config.autoSearchMaxPerCycle = 1;
    const recent = await insertMovie({ title: "Recently Searched", sort_title: "recently searched" });
    const stale = await insertMovie({ title: "Stale Search", sort_title: "stale search" });
    await insertMovie({ title: "Never Searched", sort_title: "never searched" }); // last_auto_searched_at stays NULL
    await db.prepare("UPDATE media_items SET last_auto_searched_at = ? WHERE id = ?").run(new Date().toISOString(), recent.id);
    await db
      .prepare("UPDATE media_items SET last_auto_searched_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 24 * 60 * 60_000).toISOString(), stale.id);

    await runAutoSearch();

    expect(searchAllIndexers).toHaveBeenCalledTimes(1);
    expect(searchAllIndexers.mock.calls[0][1]).toContain("Never Searched");
  });

  it("picks the oldest-stamped candidate next once every candidate has been searched at least once", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    searchAllIndexers.mockResolvedValue([]);
    config.autoSearchMaxPerCycle = 1;
    const older = await insertMovie({ title: "Older Search", sort_title: "older search" });
    const newer = await insertMovie({ title: "Newer Search", sort_title: "newer search" });
    await db
      .prepare("UPDATE media_items SET last_auto_searched_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 24 * 60 * 60_000).toISOString(), older.id);
    await db.prepare("UPDATE media_items SET last_auto_searched_at = ? WHERE id = ?").run(new Date().toISOString(), newer.id);

    await runAutoSearch();

    expect(searchAllIndexers).toHaveBeenCalledTimes(1);
    expect(searchAllIndexers.mock.calls[0][1]).toContain("Older Search");
  });

  it("stamps a searched candidate's last_auto_searched_at, so a second cycle picks a different one from the first once the backlog exceeds the cap", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    searchAllIndexers.mockResolvedValue([]);
    config.autoSearchMaxPerCycle = 1;
    const first = await insertMovie({ title: "First Movie", sort_title: "aaa first movie" });
    await insertMovie({ title: "Second Movie", sort_title: "zzz second movie" });

    await runAutoSearch();
    expect(searchAllIndexers).toHaveBeenCalledTimes(1);
    const firstCycleQuery = searchAllIndexers.mock.calls[0][1];

    const stamped = (await db.prepare("SELECT last_auto_searched_at FROM media_items WHERE id = ?").get(first.id)) as {
      last_auto_searched_at: string | null;
    };
    expect(stamped.last_auto_searched_at).not.toBeNull();

    searchAllIndexers.mockClear();
    await runAutoSearch();

    expect(searchAllIndexers).toHaveBeenCalledTimes(1);
    expect(searchAllIndexers.mock.calls[0][1]).not.toBe(firstCycleQuery);
  });

  it("doesn't stamp a candidate that was skipped without an actual search (already queued)", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    searchAllIndexers.mockResolvedValue([]);
    const queued = await insertMovie({ title: "Queued", sort_title: "queued" });
    await db.prepare("INSERT INTO queue (media_item_id, title, status) VALUES (?, 'x', 'queued')").run(queued.id);

    await runAutoSearch();

    expect(searchAllIndexers).not.toHaveBeenCalled();
    const row = (await db.prepare("SELECT last_auto_searched_at FROM media_items WHERE id = ?").get(queued.id)) as {
      last_auto_searched_at: string | null;
    };
    expect(row.last_auto_searched_at).toBeNull();
  });

  it("spreads a backlog bigger than the cap across multiple cycles instead of re-searching the same leaves forever", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    searchAllIndexers.mockResolvedValue([]);
    config.autoSearchMaxPerCycle = 2;
    const showA = await insertSeries("Show A");
    const showB = await insertSeries("Show B");
    // Show A alone has more missing episodes than one cycle's whole cap — a flat "first N in row
    // order" cap with no rotation would re-search the same two of Show A's episodes every cycle and
    // never reach Show B's at all (the exact starvation this fix exists to avoid).
    // (In different seasons: two missing episodes of one finished season are first searched for as a
    // pack, and that search is counted against the cap like any other.)
    const a1 = await insertEpisode(showA, 1, 1);
    const a2 = await insertEpisode(showA, 2, 1);
    const a3 = await insertEpisode(showA, 3, 1);
    const b1 = await insertEpisode(showB, 1, 1);

    await runAutoSearch();
    expect(searchAllIndexers).toHaveBeenCalledTimes(2);
    const searchedAfterCycle1 = new Set(
      ((await db.prepare("SELECT id FROM episodes WHERE last_auto_searched_at IS NOT NULL").all()) as { id: number }[]).map((r) => r.id)
    );
    expect(searchedAfterCycle1.size).toBe(2);

    searchAllIndexers.mockClear();
    await runAutoSearch();
    expect(searchAllIndexers).toHaveBeenCalledTimes(2);
    const searchedAfterCycle2 = (
      (await db.prepare("SELECT id FROM episodes WHERE last_auto_searched_at IS NOT NULL").all()) as { id: number }[]
    ).map((r) => r.id);

    // Every episode of both shows has now been searched at least once across the two cycles —
    // nothing was starved, including Show B's, which a per-show (rather than global) cap or a
    // non-rotating order would have left untouched forever.
    expect(new Set(searchedAfterCycle2)).toEqual(new Set([a1, a2, a3, b1]));
  });
});

// ---------------------------------------------------------------------------
// runAutoUpgrade
// ---------------------------------------------------------------------------

describe("runAutoUpgrade", () => {
  it("does nothing when disabled (the default)", async () => {
    findUpgradeCandidates.mockResolvedValue([{ mediaItemId: 1, currentQuality: "HDTV-720p", cutoff: "WEBDL-1080p", profileName: "P", target: "X" }]);

    await runAutoUpgrade();

    expect(findUpgradeCandidates).not.toHaveBeenCalled();
  });

  it("grabs an upgrade candidate when enabled", async () => {
    setSetting("autoUpgradeEnabled", "1");
    const movie = await insertMovie();
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    searchAllIndexers.mockResolvedValue([fakeResult()]);
    findUpgradeCandidates.mockResolvedValue([{ mediaItemId: movie.id, currentQuality: "HDTV-720p", cutoff: "WEBDL-1080p", profileName: "P", target: movie.title }]);

    await runAutoUpgrade();

    expect(notifyGrabbed).toHaveBeenCalledTimes(1);
  });

  it("skips a candidate that already has a grab in flight", async () => {
    setSetting("autoUpgradeEnabled", "1");
    const movie = await insertMovie();
    await db.prepare("INSERT INTO queue (media_item_id, title, status) VALUES (?, 'x', 'downloading')").run(movie.id);
    findUpgradeCandidates.mockResolvedValue([{ mediaItemId: movie.id, currentQuality: "HDTV-720p", cutoff: "WEBDL-1080p", profileName: "P", target: movie.title }]);

    await runAutoUpgrade();

    expect(searchAllIndexers).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// checkVideoChannels / checkPodcastFeeds
// ---------------------------------------------------------------------------

describe("checkVideoChannels", () => {
  it("inserts a new sub-item for each not-already-known video and grabs it when a yt-dlp client exists", async () => {
    const channelId = (
      await db
        .prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, external_ids, status) VALUES ('video','Channel','channel',1,0,?,'missing')`)
        .run(JSON.stringify({ youtube: "UC123" }))
    ).lastInsertRowid as number;
    await insertClient({ type: "ytdlp" });
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    fetchCollectionChildrenFor.mockResolvedValue({ provider: "youtube", children: [{ title: "New Video", releaseDate: null, externalId: "vid1" }] });

    await checkVideoChannels();

    const subs = (await db.prepare("SELECT * FROM sub_items WHERE media_item_id = ?").all(channelId)) as any[];
    expect(subs).toHaveLength(1);
    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
  });

  it("still records a new video without grabbing it when no yt-dlp client is configured", async () => {
    await db
      .prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, external_ids, status) VALUES ('video','Channel','channel',1,0,?,'missing')`)
      .run(JSON.stringify({ youtube: "UC123" }));
    fetchCollectionChildrenFor.mockResolvedValue({ provider: "youtube", children: [{ title: "New Video", releaseDate: null, externalId: "vid1" }] });

    await checkVideoChannels();

    expect(getDownloadClientAdapter).not.toHaveBeenCalled();
  });

  it("skips a channel with no youtube external id at all", async () => {
    await db
      .prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, external_ids, status) VALUES ('video','Channel','channel',1,0,'{}','missing')`)
      .run();

    await checkVideoChannels();

    expect(fetchCollectionChildrenFor).not.toHaveBeenCalled();
  });
});

describe("checkPodcastFeeds", () => {
  it("inserts a new episode and grabs it directly via its RSS enclosure URL", async () => {
    await db
      .prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, external_ids, status) VALUES ('podcast','Cast','cast',1,0,?,'missing')`)
      .run(JSON.stringify({ podcastFeed: "https://feed" }));
    await insertClient({ type: "http" });
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    fetchCollectionChildrenFor.mockResolvedValue({ provider: "rss", children: [{ title: "New Episode", releaseDate: null, externalId: "https://feed/ep1.mp3" }] });

    await checkPodcastFeeds();

    expect(adapter.addDownload).toHaveBeenCalledWith(expect.anything(), "https://feed/ep1.mp3", null, "New Episode");
  });

  async function insertPodcast(): Promise<number> {
    return Number(
      (
        await db
          .prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, external_ids, status) VALUES ('podcast','Cast','cast',1,0,?,'missing')`)
          .run(JSON.stringify({ podcastFeed: "https://feed" }))
      ).lastInsertRowid
    );
  }

  async function insertPodcastEpisode(podcastId: number, title: string, releaseDate: string, url: string): Promise<void> {
    await db
      .prepare("INSERT INTO sub_items (media_item_id, title, release_date, external_id, external_provider, monitored, has_file) VALUES (?, ?, ?, ?, 'rss', 1, 1)")
      .run(podcastId, title, releaseDate, url);
  }

  async function podcastEpisodes(podcastId: number): Promise<{ title: string; external_id: string }[]> {
    return (await db.prepare("SELECT title, external_id FROM sub_items WHERE media_item_id = ? ORDER BY external_id").all(podcastId)) as any[];
  }

  it("re-keys episodes whose enclosure URLs all changed instead of adding and downloading them again", async () => {
    const podcastId = await insertPodcast();
    await insertClient({ type: "http" });
    const adapter = urlKeyedAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    await insertPodcastEpisode(podcastId, "Episode 1", "2024-01-01", "https://old.example/ep1.mp3");
    await insertPodcastEpisode(podcastId, "Episode 2", "2024-01-08", "https://old.example/ep2.mp3");
    fetchCollectionChildrenFor.mockResolvedValue({
      provider: "rss",
      children: [
        { title: "Episode 1", releaseDate: "2024-01-01", externalId: "https://tracker.example/new.example/ep1.mp3?stamp=2" },
        { title: "Episode 2", releaseDate: "2024-01-08", externalId: "https://tracker.example/new.example/ep2.mp3?stamp=2" },
      ],
    });

    await checkPodcastFeeds();

    expect(await podcastEpisodes(podcastId)).toEqual([
      { title: "Episode 1", external_id: "https://tracker.example/new.example/ep1.mp3?stamp=2" },
      { title: "Episode 2", external_id: "https://tracker.example/new.example/ep2.mp3?stamp=2" },
    ]);
    expect(adapter.addDownload).not.toHaveBeenCalled();
  });

  it("still adds and downloads a genuinely new episode, and keeps two same-titled episodes of one day apart", async () => {
    const podcastId = await insertPodcast();
    await insertClient({ type: "http" });
    const adapter = urlKeyedAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    await insertPodcastEpisode(podcastId, "Bonus", "2024-02-01", "https://feed/bonus-a.mp3");
    fetchCollectionChildrenFor.mockResolvedValue({
      provider: "rss",
      children: [
        { title: "Bonus", releaseDate: "2024-02-01", externalId: "https://feed/bonus-a.mp3" },
        { title: "Bonus", releaseDate: "2024-02-01", externalId: "https://feed/bonus-b.mp3" },
        { title: "Episode 3", releaseDate: "2024-02-02", externalId: "https://feed/ep3.mp3" },
      ],
    });

    await checkPodcastFeeds();

    expect(await podcastEpisodes(podcastId)).toEqual([
      { title: "Bonus", external_id: "https://feed/bonus-a.mp3" },
      { title: "Bonus", external_id: "https://feed/bonus-b.mp3" },
      { title: "Episode 3", external_id: "https://feed/ep3.mp3" },
    ]);
    expect(adapter.addDownload.mock.calls.map((c) => c[1])).toEqual(["https://feed/bonus-b.mp3", "https://feed/ep3.mp3"]);
  });
});

describe("checkVideoChannels / checkPodcastFeeds — ids merged in from other providers", () => {
  it("lists a channel or playlist by its own ids, never by one merged in from another provider", async () => {
    const insertVideo = (title: string, externalIds: Record<string, string>, merged: Record<string, string>) =>
      db
        .prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, external_ids, extra_metadata, status) VALUES ('video', ?, ?, 1, 0, ?, ?, 'missing')`)
        .run(title, title.toLowerCase(), JSON.stringify(externalIds), JSON.stringify({ additionalProviderIds: merged }));
    await insertVideo("Vimeo Channel", { vimeo: "vimeo-channel", youtube: "UCmerged" }, { youtube: "UCmerged" });
    await insertVideo("Playlist", { youtubePlaylist: "PL1", youtube: "UCsameName" }, { youtube: "UCsameName" });

    await checkVideoChannels();

    expect(fetchCollectionChildrenFor.mock.calls.map((c) => c[0])).toEqual([{ youtubePlaylist: "PL1" }]);
  });

  it("skips a channel whose external ids aren't valid JSON", async () => {
    await db
      .prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, external_ids, status) VALUES ('video','Broken','broken',1,0,'{not json','missing')`)
      .run();
    await db
      .prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, external_ids, status) VALUES ('podcast','Broken Cast','broken cast',1,0,'{not json','missing')`)
      .run();

    await checkVideoChannels();
    await checkPodcastFeeds();

    expect(fetchCollectionChildrenFor).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// pollQueue
// ---------------------------------------------------------------------------

describe("pollQueue", () => {
  async function insertQueueItem(clientId: number, overrides: Record<string, unknown> = {}): Promise<{ id: number; mediaItemId: number }> {
    const movie = await insertMovie({ title: `Movie ${Math.random()}`, sort_title: "x" });
    const row = { title: "Some Release", download_id: "dl-1", status: "downloading", progress: 0, ...overrides };
    const result = await db
      .prepare("INSERT INTO queue (media_item_id, title, download_client_id, download_id, status, progress) VALUES (?, ?, ?, ?, ?, ?)")
      .run(movie.id, row.title, clientId, row.download_id, row.status, row.progress);
    return { id: Number(result.lastInsertRowid), mediaItemId: movie.id };
  }

  it("updates progress/status for an active queue item and applies remote path mapping", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 0.5, status: "downloading", remotePath: "/remote/x.mkv" }]) }));
    applyRemotePathMapping.mockResolvedValue("/local/x.mkv");
    const { id } = await insertQueueItem(client.id);

    await pollQueue();

    const row = (await db.prepare("SELECT * FROM queue WHERE id = ?").get(id)) as any;
    expect(row).toMatchObject({ progress: 0.5, status: "downloading", download_path: "/local/x.mkv" });
  });

  it("imports a completed download and removes the queue row on success", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 1, status: "completed" }]) }));
    importQueueItem.mockImplementation(async (queueId: number) => {
      await db.prepare("DELETE FROM queue WHERE id = ?").run(queueId); // mimics the real importQueueItem's own behavior
    });
    const { id } = await insertQueueItem(client.id);

    await pollQueue();

    expect(await db.prepare("SELECT * FROM queue WHERE id = ?").get(id)).toBeUndefined();
  });

  it("notifies for manual interaction (without retrying) when import is deliberately skipped", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 1, status: "completed" }]) }));
    importQueueItem.mockRejectedValue(new ImportSkippedError("no root folder configured"));
    await insertQueueItem(client.id);

    await pollQueue();

    expect(notifyManualInteractionRequired).toHaveBeenCalledTimes(1);
    expect(searchAllIndexers).not.toHaveBeenCalled(); // no retry attempted
  });

  it("marks failed and retries when the import finds nothing of the release (the release's own fault)", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 1, status: "completed" }]) }));
    importQueueItem.mockRejectedValue(new ReleaseFaultError('No matching file found in downloads directory for "Some Release"'));
    searchAllIndexers.mockResolvedValue([]); // retry search comes up empty -> notifies instead of re-grabbing
    const { id } = await insertQueueItem(client.id);

    await pollQueue();

    const row = (await db.prepare("SELECT * FROM queue WHERE id = ?").get(id)) as any;
    expect(row.status).toBe("failed");
    expect(notifyFailed).toHaveBeenCalledTimes(1);
  });

  it("removes the client-side download and retries when the client itself reports failure", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 0, status: "failed" }]) }));
    setSetting("removeFailedDownloads", "1");
    searchAllIndexers.mockResolvedValue([]);
    await insertQueueItem(client.id);

    await pollQueue();

    expect(removeQueueItemDownload).toHaveBeenCalledTimes(1);
    expect(notifyFailed).toHaveBeenCalledTimes(1);
  });

  it("re-grabs a download a restart cut off without blocklisting it or using up a retry", async () => {
    const client = await insertClient({ type: "http" });
    const adapter = fakeAdapter({
      addDownload: vi.fn().mockResolvedValue({ downloadId: "dl-2" }),
      getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 0, status: "failed", failureReason: DOWNLOAD_INTERRUPTED_REASON }]),
    });
    getDownloadClientAdapter.mockReturnValue(adapter);
    setSetting("removeFailedDownloads", "1");
    const release = "The.Matrix.1999.1080p.WEB-DL-RESTARTED";
    searchAllIndexers.mockResolvedValue([fakeResult({ title: release, protocol: "http", seeders: null, downloadUrl: "https://ddl.example/matrix.mkv" })]);
    const movie = await insertMovie();
    // Already at the retry cap: an interruption isn't the release failing, so it doesn't count.
    await db
      .prepare("INSERT INTO queue (media_item_id, title, download_client_id, download_id, status, progress, retry_count) VALUES (?, ?, ?, 'dl-1', 'downloading', 0.4, 2)")
      .run(movie.id, release, client.id);

    await pollQueue();

    expect(await db.prepare("SELECT * FROM blocklist WHERE media_item_id = ?").all(movie.id)).toEqual([]);
    expect(await db.prepare("SELECT * FROM release_group_stats WHERE LOWER(release_group) LIKE '%restarted%'").all()).toEqual([]);
    expect(removeQueueItemDownload).not.toHaveBeenCalled();
    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
    expect(adapter.addDownload.mock.calls[0][1]).toBe("https://ddl.example/matrix.mkv");
    const rows = (await db.prepare("SELECT title, download_id, status, retry_count FROM queue WHERE media_item_id = ?").all(movie.id)) as any[];
    expect(rows).toEqual([{ title: release, download_id: "dl-2", status: "queued", retry_count: 2 }]);
    expect(notifyFailed).not.toHaveBeenCalled();
  });

  it("re-grabs a download the client dropped as a copy or duplicate (noBlame) without blocklisting it or using up a retry (Round 30b, L7)", async () => {
    const client = await insertClient({ type: "http" });
    const adapter = fakeAdapter({
      addDownload: vi.fn().mockResolvedValue({ downloadId: "dl-2" }),
      getStatus: vi
        .fn()
        .mockResolvedValue([{ downloadId: "dl-1", progress: 1, status: "failed", failureReason: "NZBGet: dropped as a copy of another download (DELETED/COPY)", noBlame: true }]),
    });
    getDownloadClientAdapter.mockReturnValue(adapter);
    setSetting("removeFailedDownloads", "1");
    const release = "The.Matrix.1999.1080p.WEB-DL-COPIED";
    searchAllIndexers.mockResolvedValue([fakeResult({ title: release, protocol: "http", seeders: null, downloadUrl: "https://ddl.example/matrix.mkv" })]);
    const movie = await insertMovie();
    // Already at the retry cap: a drop the release did not cause does not count against it.
    await db
      .prepare("INSERT INTO queue (media_item_id, title, download_client_id, download_id, status, progress, retry_count) VALUES (?, ?, ?, 'dl-1', 'downloading', 0.4, 2)")
      .run(movie.id, release, client.id);

    await pollQueue();

    expect(await db.prepare("SELECT * FROM blocklist WHERE media_item_id = ?").all(movie.id)).toEqual([]);
    expect(await db.prepare("SELECT * FROM release_group_stats WHERE LOWER(release_group) LIKE '%copied%'").all()).toEqual([]);
    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
    expect(adapter.addDownload.mock.calls[0][1]).toBe("https://ddl.example/matrix.mkv");
    const rows = (await db.prepare("SELECT title, download_id, status, retry_count FROM queue WHERE media_item_id = ?").all(movie.id)) as any[];
    expect(rows).toEqual([{ title: release, download_id: "dl-2", status: "queued", retry_count: 2 }]);
    expect(notifyFailed).not.toHaveBeenCalled();
  });

  it("still blocklists a failed update that is not marked noBlame, whatever its reason says (Round 30b, L7)", async () => {
    const client = await insertClient({ type: "http" });
    const adapter = fakeAdapter({
      addDownload: vi.fn().mockResolvedValue({ downloadId: "dl-2" }),
      getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 1, status: "failed", failureReason: "NZBGet: deleted in NZBGet (DELETED/MANUAL)" }]),
    });
    getDownloadClientAdapter.mockReturnValue(adapter);
    setSetting("removeFailedDownloads", "1");
    searchAllIndexers.mockResolvedValue([]);
    const release = "The.Matrix.1999.1080p.WEB-DL-DELETED";
    const movie = await insertMovie();
    await db
      .prepare("INSERT INTO queue (media_item_id, title, download_client_id, download_id, status, progress, retry_count) VALUES (?, ?, ?, 'dl-1', 'downloading', 0.4, 0)")
      .run(movie.id, release, client.id);

    await pollQueue();

    expect(await db.prepare("SELECT release_title FROM blocklist WHERE media_item_id = ?").all(movie.id)).toEqual([{ release_title: release }]);
    expect(removeQueueItemDownload).toHaveBeenCalledTimes(1);
  });

  it("does nothing when there are no active queue items at all", async () => {
    await insertClient();

    await pollQueue();

    expect(getDownloadClientAdapter).not.toHaveBeenCalled();
  });

  it("rewrites a provisional download id to the one the client resolved it to", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(
      fakeAdapter({
        getStatus: vi.fn().mockResolvedValue([{ downloadId: "tag:aonarr-pending-abc", resolvedDownloadId: "c12fe1c06bba254a9dc9f519b335aa7c1367a88a", progress: 0.2, status: "downloading" }]),
      })
    );
    const { id } = await insertQueueItem(client.id, { download_id: "tag:aonarr-pending-abc" });

    await pollQueue();

    const row = (await db.prepare("SELECT * FROM queue WHERE id = ?").get(id)) as any;
    expect(row).toMatchObject({ download_id: "c12fe1c06bba254a9dc9f519b335aa7c1367a88a", progress: 0.2 });
  });

  it("fails and retries a qBittorrent add whose placeholder id never resolved within 30 minutes", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter({ getStatus: vi.fn().mockResolvedValue([]) }));
    const stuck = await insertMovie({ title: "Stuck", sort_title: "stuck" });
    const fresh = await insertMovie({ title: "Fresh", sort_title: "fresh" });
    const stuckId = Number(
      (
        await db
          .prepare(
            `INSERT INTO queue (media_item_id, title, download_client_id, download_id, status, added_at) VALUES (?, 'Stuck.2020.1080p', ?, 'tag:aonarr-pending-old', 'queued', ${nowOffsetHoursExpr(db, -1)})`
          )
          .run(stuck.id, client.id)
      ).lastInsertRowid
    );
    const freshId = Number(
      (
        await db
          .prepare("INSERT INTO queue (media_item_id, title, download_client_id, download_id, status) VALUES (?, 'Fresh.2020.1080p', ?, 'tag:aonarr-pending-new', 'queued')")
          .run(fresh.id, client.id)
      ).lastInsertRowid
    );

    await pollQueue();

    expect(((await db.prepare("SELECT status FROM queue WHERE id = ?").get(stuckId)) as any).status).toBe("failed");
    expect(((await db.prepare("SELECT status FROM queue WHERE id = ?").get(freshId)) as any).status).toBe("queued");
    const blocklisted = (await db.prepare("SELECT release_title FROM blocklist WHERE media_item_id = ?").all(stuck.id)) as any[];
    expect(blocklisted).toEqual([{ release_title: "Stuck.2020.1080p" }]);
    expect(notifyFailed).toHaveBeenCalledTimes(1);
  });

  it("re-keys an unresolved placeholder to a torrent qBittorrent already has under the release's name", async () => {
    const client = await insertClient();
    const hash = "c12fe1c06bba254a9dc9f519b335aa7c1367a88a";
    getDownloadClientAdapter.mockReturnValue(
      fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: hash, clientTitle: "Seeding.Show.S01.1080p", progress: 1, status: "completed" }]) })
    );
    const show = await insertMovie({ title: "Seeding", sort_title: "seeding" });
    const id = Number(
      (
        await db
          .prepare(
            `INSERT INTO queue (media_item_id, title, download_client_id, download_id, status, added_at) VALUES (?, 'Seeding.Show.S01.1080p', ?, 'tag:aonarr-pending-dupe', 'queued', ${nowOffsetHoursExpr(db, -1)})`
          )
          .run(show.id, client.id)
      ).lastInsertRowid
    );

    await pollQueue();

    expect(await db.prepare("SELECT download_id, status FROM queue WHERE id = ?").get(id)).toEqual({ download_id: hash, status: "queued" });
    expect(await db.prepare("SELECT * FROM blocklist WHERE media_item_id = ?").all(show.id)).toEqual([]);
  });

  it("fails a legacy .torrent-URL-keyed row it can't find, without blocklisting or re-grabbing", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter({ getStatus: vi.fn().mockResolvedValue([]) }));
    const movie = await insertMovie({ title: "Legacy", sort_title: "legacy" });
    const id = Number(
      (
        await db
          .prepare(
            `INSERT INTO queue (media_item_id, title, download_client_id, download_id, status, added_at) VALUES (?, 'Legacy.2020.1080p', ?, 'https://indexer.example/dl/1.torrent', 'queued', ${nowOffsetHoursExpr(db, -48)})`
          )
          .run(movie.id, client.id)
      ).lastInsertRowid
    );

    await pollQueue();

    expect(((await db.prepare("SELECT status FROM queue WHERE id = ?").get(id)) as any).status).toBe("failed");
    expect(await db.prepare("SELECT * FROM blocklist WHERE media_item_id = ?").all(movie.id)).toEqual([]);
    expect(searchAllIndexers).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// cleanupStalledDownloads / pruneOldFailedQueueItems
// ---------------------------------------------------------------------------

describe("cleanupStalledDownloads", () => {
  it("fails and retries a download whose progress hasn't moved past the configured threshold", async () => {
    const client = await insertClient();
    const movie = await insertMovie();
    // Dialect-native date arithmetic, not a JS ISO string — the threshold query compares this
    // column against nowOffsetHoursExpr(db, ...)'s own SQL-generated value, and a JS toISOString()
    // ("...T...Z") doesn't lexicographically compare correctly against either dialect's own
    // "YYYY-MM-DD HH:MM:SS" text format.
    const result = await db
      .prepare(
        `INSERT INTO queue (media_item_id, title, download_client_id, download_id, status, progress, last_progress_at) VALUES (?, 'x', ?, 'dl-1', 'downloading', 0.3, ${nowOffsetHoursExpr(db, -8)})`
      )
      .run(movie.id, client.id);
    const id = result.lastInsertRowid;
    getDownloadClientAdapter.mockReturnValue(fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 0.3, status: "downloading" }]) }));
    searchAllIndexers.mockResolvedValue([]);

    await cleanupStalledDownloads();

    const row = (await db.prepare("SELECT * FROM queue WHERE id = ?").get(id)) as any;
    expect(row.status).toBe("failed");
    expect(notifyFailed).toHaveBeenCalledTimes(1);
  });

  it("counts rows stalled on one shared download as one failure of its release, and still re-searches each row's target", async () => {
    const client = await insertClient();
    setSetting("removeFailedDownloads", "1");
    const release = "Some.Release.2020.1080p.WEB-DL-STALLEDSHARED";
    const movie = await insertMovie();
    const otherMovie = await insertMovie({ title: "Heat", sort_title: "heat", year: 1995 });
    const insertRow = async (mediaItemId: number) =>
      Number(
        (
          await db
            .prepare(
              `INSERT INTO queue (media_item_id, title, download_client_id, download_id, status, progress, last_progress_at) VALUES (?, ?, ?, 'dl-shared', 'downloading', 0.3, ${nowOffsetHoursExpr(db, -8)})`
            )
            .run(mediaItemId, release, client.id)
        ).lastInsertRowid
      );
    const rows = [await insertRow(movie.id), await insertRow(otherMovie.id)];
    getDownloadClientAdapter.mockReturnValue(fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-shared", progress: 0.3, status: "downloading" }]) }));

    await cleanupStalledDownloads();

    for (const id of rows) expect(await queueStatus(id)).toBe("failed");
    expect(removeQueueItemDownload).toHaveBeenCalledTimes(1);
    expect(await blocklistedTitles(movie.id)).toEqual([release]);
    expect(await blocklistedTitles(otherMovie.id)).toEqual([release]);
    const stats = (await db.prepare("SELECT failures FROM release_group_stats WHERE LOWER(release_group) LIKE '%stalledshared%'").all()) as { failures: number }[];
    expect(stats.map((s) => Number(s.failures))).toEqual([1]);
    expect(searchAllIndexers).toHaveBeenCalledTimes(2);
  });

  it("leaves a recently-progressing download alone", async () => {
    const client = await insertClient();
    const movie = await insertMovie();
    await db
      .prepare(`INSERT INTO queue (media_item_id, title, download_client_id, download_id, status, last_progress_at) VALUES (?, 'x', ?, 'dl-1', 'downloading', ${nowExpr(db)})`)
      .run(movie.id, client.id);

    await cleanupStalledDownloads();

    expect(notifyFailed).not.toHaveBeenCalled();
  });
});

describe("pruneOldFailedQueueItems", () => {
  it("removes a failed queue item untouched for over a week", async () => {
    const movie = await insertMovie();
    const weekAgo = new Date(Date.now() - 8 * 86_400_000).toISOString();
    const result = await db.prepare("INSERT INTO queue (media_item_id, title, status, updated_at) VALUES (?, 'x', 'failed', ?)").run(movie.id, weekAgo);

    await pruneOldFailedQueueItems();

    expect(await db.prepare("SELECT * FROM queue WHERE id = ?").get(result.lastInsertRowid)).toBeUndefined();
  });

  it("leaves a recently-failed item in place", async () => {
    const movie = await insertMovie();
    const result = await db.prepare(`INSERT INTO queue (media_item_id, title, status, updated_at) VALUES (?, 'x', 'failed', ${nowExpr(db)})`).run(movie.id);

    await pruneOldFailedQueueItems();

    expect(await db.prepare("SELECT * FROM queue WHERE id = ?").get(result.lastInsertRowid)).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// retryFailedGrab
// ---------------------------------------------------------------------------

describe("retryFailedGrab", () => {
  it("blocklists the release and grabs the next-best result", async () => {
    const movie = await insertMovie();
    await insertClient();
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    searchAllIndexers.mockResolvedValue([fakeResult({ title: "A.Different.Release.1080p" })]);
    const queueId = (await db.prepare("INSERT INTO queue (media_item_id, title, status, retry_count) VALUES (?, 'Bad.Release', 'failed', 0)").run(movie.id))
      .lastInsertRowid as number;

    await retryFailedGrab({ id: Number(queueId), mediaItemId: movie.id, title: "Bad.Release", episodeId: null, subItemId: null, retryCount: 0 } as any, "corrupt file");

    const blocklisted = (await db.prepare("SELECT * FROM blocklist WHERE media_item_id = ?").get(movie.id)) as any;
    expect(blocklisted.release_title).toBe("Bad.Release");
    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
    expect(await db.prepare("SELECT * FROM queue WHERE id = ?").get(queueId)).toBeUndefined(); // old row cleared
  });

  it("only blocklists and notifies (no retry) when failedDownloadBehavior is blocklistOnly", async () => {
    setSetting("failedDownloadBehavior", "blocklistOnly");
    const movie = await insertMovie();
    await retryFailedGrab({ id: 1, mediaItemId: movie.id, title: "Bad.Release", episodeId: null, subItemId: null, retryCount: 0 } as any, "corrupt file");

    expect(searchAllIndexers).not.toHaveBeenCalled();
    expect(notifyFailed).toHaveBeenCalledTimes(1);
  });

  it("leaves a release the admin picked by hand alone when redownloading failed interactive grabs is off (DL18)", async () => {
    setSetting("redownloadFailedInteractive", "0");
    const movie = await insertMovie();
    await retryFailedGrab({ id: 1, mediaItemId: movie.id, title: "Hand.Picked", episodeId: null, subItemId: null, retryCount: 0, grabSource: "interactive" } as any, "corrupt file");

    expect(searchAllIndexers).not.toHaveBeenCalled();
    expect(notifyFailed).toHaveBeenCalledTimes(1);
  });

  it("still searches for another release after a failed automatic grab when that switch is off", async () => {
    setSetting("redownloadFailedInteractive", "0");
    const movie = await insertMovie();
    searchAllIndexers.mockResolvedValue([]);
    await retryFailedGrab({ id: 1, mediaItemId: movie.id, title: "Auto.Grabbed", episodeId: null, subItemId: null, retryCount: 0, grabSource: "auto" } as any, "corrupt file");

    expect(searchAllIndexers).toHaveBeenCalled();
  });

  it("searches for another release after a failed interactive grab by default", async () => {
    setSetting("redownloadFailedInteractive", "");
    const movie = await insertMovie();
    searchAllIndexers.mockResolvedValue([]);
    await retryFailedGrab({ id: 1, mediaItemId: movie.id, title: "Hand.Picked.Too", episodeId: null, subItemId: null, retryCount: 0, grabSource: "interactive" } as any, "corrupt file");

    expect(searchAllIndexers).toHaveBeenCalled();
  });

  it("stops retrying once the configured retry cap is reached", async () => {
    setSetting("maxAutoRetries", "1");
    const movie = await insertMovie();
    await retryFailedGrab({ id: 1, mediaItemId: movie.id, title: "Bad.Release", episodeId: null, subItemId: null, retryCount: 1 } as any, "corrupt file");

    expect(searchAllIndexers).not.toHaveBeenCalled();
    expect(notifyFailed).toHaveBeenCalledTimes(1);
  });

  it("notifies instead of retrying when the retry search itself finds nothing", async () => {
    const movie = await insertMovie();
    searchAllIndexers.mockResolvedValue([]);

    await retryFailedGrab({ id: 1, mediaItemId: movie.id, title: "Bad.Release", episodeId: null, subItemId: null, retryCount: 0 } as any, "corrupt file");

    expect(notifyFailed).toHaveBeenCalledWith(movie.title, expect.stringContaining("no other releases found"), expect.objectContaining({ mediaItemId: expect.any(Number) }));
  });

  it("replaces a failed season pack only with another full pack of the same season, keeping its season number", async () => {
    const showId = await insertSeries();
    await insertEpisode(showId, 2, 1);
    await insertEpisode(showId, 2, 2);
    await insertClient();
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    searchAllIndexers.mockResolvedValue([
      fakeResult({ title: "Show.S04E07.1080p.WEB-DL-GRP", seeders: 1000, downloadUrl: "magnet:?xt=other-episode" }),
      fakeResult({ title: "Show.S02E03.1080p.WEB-DL-GRP", seeders: 900, downloadUrl: "magnet:?xt=single-episode" }),
      fakeResult({ title: "Show.S03.1080p.WEB-DL-GRP", seeders: 800, downloadUrl: "magnet:?xt=other-season" }),
      fakeResult({ title: "Show.S02.1080p.WEB-DL-GOOD", seeders: 5, downloadUrl: "magnet:?xt=right-pack" }),
    ]);
    const queueId = Number(
      (await db.prepare("INSERT INTO queue (media_item_id, season_number, title, status, retry_count) VALUES (?, 2, 'Show.S02.1080p.WEB-DL-BAD', 'failed', 0)").run(showId))
        .lastInsertRowid
    );

    await retryFailedGrab(
      { id: queueId, mediaItemId: showId, title: "Show.S02.1080p.WEB-DL-BAD", episodeId: null, subItemId: null, seasonNumber: 2, retryCount: 0 } as any,
      "No matching file found"
    );

    expect(searchAllIndexers.mock.calls[0][1]).toBe("Show S02");
    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
    expect(adapter.addDownload.mock.calls[0][1]).toBe("magnet:?xt=right-pack");
    const rows = (await db.prepare("SELECT * FROM queue WHERE media_item_id = ?").all(showId)) as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: "Show.S02.1080p.WEB-DL-GOOD", season_number: 2, episode_id: null, sub_item_id: null, retry_count: 1 });
  });

  it("notifies rather than grabbing an unrelated episode when no replacement season pack exists", async () => {
    const showId = await insertSeries();
    await insertClient();
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    searchAllIndexers.mockResolvedValue([fakeResult({ title: "Show.S04E07.2160p.WEB-DL-GRP" })]);

    await retryFailedGrab(
      { id: 1, mediaItemId: showId, title: "Show.S02.1080p.WEB-DL-BAD", episodeId: null, subItemId: null, seasonNumber: 2, retryCount: 0 } as any,
      "Download failed at the download client"
    );

    expect(adapter.addDownload).not.toHaveBeenCalled();
    expect(notifyFailed).toHaveBeenCalledWith("Show", expect.stringContaining("no other releases found"), expect.objectContaining({ mediaItemId: expect.any(Number) }));
  });

  it("replaces a failed single-episode grab from a season search with another release of that episode", async () => {
    const showId = await insertSeries();
    await insertClient();
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    searchAllIndexers.mockResolvedValue([
      fakeResult({ title: "Show.S02E06.1080p.WEB-DL-GRP", seeders: 1000, downloadUrl: "magnet:?xt=next-episode" }),
      fakeResult({ title: "Show.S03E05.1080p.WEB-DL-GRP", seeders: 900, downloadUrl: "magnet:?xt=other-season" }),
      fakeResult({ title: "Show.S02E05.1080p.WEB-DL-GOOD", seeders: 5, downloadUrl: "magnet:?xt=same-episode" }),
    ]);
    const queueId = Number(
      (await db.prepare("INSERT INTO queue (media_item_id, season_number, title, status, retry_count) VALUES (?, 2, 'Show.S02E05.1080p.WEB-DL-BAD', 'failed', 0)").run(showId))
        .lastInsertRowid
    );

    await retryFailedGrab(
      { id: queueId, mediaItemId: showId, title: "Show.S02E05.1080p.WEB-DL-BAD", episodeId: null, subItemId: null, seasonNumber: 2, retryCount: 0 } as any,
      "Download failed at the download client"
    );

    expect(searchAllIndexers.mock.calls[0][1]).toBe("Show S02E05");
    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
    expect(adapter.addDownload.mock.calls[0][1]).toBe("magnet:?xt=same-episode");
    const rows = (await db.prepare("SELECT * FROM queue WHERE media_item_id = ?").all(showId)) as any[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: "Show.S02E05.1080p.WEB-DL-GOOD", season_number: 2, episode_id: null });
  });

  it("retries a failed daily-series episode by air date", async () => {
    const showId = await insertSeries("Daily Show", "daily");
    const epId = await insertEpisode(showId, 2024, 101, "2024-08-25");
    await insertClient();
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    searchAllIndexers.mockResolvedValue([fakeResult({ title: "Daily.Show.2024.08.25.720p.WEB-DL-OTHER" })]);

    await retryFailedGrab(
      { id: 1, mediaItemId: showId, title: "Daily.Show.2024.08.25.1080p.WEB-DL-BAD", episodeId: epId, subItemId: null, seasonNumber: null, retryCount: 0 } as any,
      "corrupt file"
    );

    expect(searchAllIndexers.mock.calls[0][1]).toBe("Daily Show 2024 08 25");
    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// checkHealthAndNotify
// ---------------------------------------------------------------------------

describe("checkHealthAndNotify", () => {
  it("notifies when a new issue appears, and does not re-notify for the same unchanged summary", async () => {
    checkIndexerHealth.mockResolvedValue({ ok: false });
    await db.prepare("INSERT INTO indexers (name, protocol, url, enabled) VALUES ('Bad Indexer', 'torznab', 'http://x', 1)").run();

    await checkHealthAndNotify();
    await checkHealthAndNotify();

    expect(notifyHealthIssue).toHaveBeenCalledTimes(1);
  });

  it("does not notify at all when nothing is wrong", async () => {
    await checkHealthAndNotify();
    expect(notifyHealthIssue).not.toHaveBeenCalled();
    expect(notifyHealthRestored).not.toHaveBeenCalled();
  });

  it("sends a 'restored' notice, once, when everything the last notice listed has cleared (RB8)", async () => {
    checkIndexerHealth.mockResolvedValue({ ok: false });
    await db.prepare("INSERT INTO indexers (name, protocol, url, enabled) VALUES ('Bad Indexer', 'torznab', 'http://x', 1)").run();
    await checkHealthAndNotify();
    expect(notifyHealthIssue).toHaveBeenCalledTimes(1);

    checkIndexerHealth.mockResolvedValue({ ok: true });
    await checkHealthAndNotify();
    await checkHealthAndNotify();

    expect(notifyHealthRestored).toHaveBeenCalledTimes(1);
    expect(notifyHealthRestored).toHaveBeenCalledWith(expect.stringContaining('Indexer "Bad Indexer" is unreachable'));
  });

  it("does not announce the same problem again when only its detail changes, such as a backoff that steps up (review F8)", async () => {
    const id = Number((await db.prepare("INSERT INTO indexers (name, protocol, url, enabled) VALUES ('Flaky', 'torznab', 'http://x', 1)").run()).lastInsertRowid);
    const backoff = async (minutes: number, failures: number) => {
      await db.prepare("DELETE FROM indexer_status").run();
      await db
        .prepare("INSERT INTO indexer_status (indexer_id, consecutive_failures, backoff_until, backoff_reason) VALUES (?, ?, ?, 'failures')")
        .run(id, failures, new Date(Date.now() + minutes * 60_000).toISOString());
    };
    await backoff(5, 1);
    await checkHealthAndNotify();
    expect(notifyHealthIssue).toHaveBeenCalledTimes(1);

    await backoff(15, 2); // the text now names a later time and another count
    await checkHealthAndNotify();
    await backoff(60, 3);
    await checkHealthAndNotify();

    expect(notifyHealthIssue).toHaveBeenCalledTimes(1);
    await db.prepare("DELETE FROM indexer_status").run();
  });

  it("a restart during an outage that was already announced sends neither a false 'restored' nor the same issue again (review F3)", async () => {
    const { __setHealthStartupGraceMsForTests } = await import("../src/services/healthReport.js");
    checkIndexerHealth.mockResolvedValue({ ok: false });
    const id = Number((await db.prepare("INSERT INTO indexers (name, protocol, url, enabled) VALUES ('Down', 'torznab', 'http://x', 1)").run()).lastInsertRowid);
    await checkHealthAndNotify(); // announced before the restart
    expect(notifyHealthIssue).toHaveBeenCalledTimes(1);

    __setHealthStartupGraceMsForTests(15 * 60 * 1000);
    try {
      await checkHealthAndNotify(); // the first tick after the restart, inside the grace, the indexer still down
      expect(notifyHealthRestored).not.toHaveBeenCalled();
      expect(notifyHealthIssue).toHaveBeenCalledTimes(1);
    } finally {
      __setHealthStartupGraceMsForTests(0);
    }
    await checkHealthAndNotify(); // grace over, still the same problem
    expect(notifyHealthIssue).toHaveBeenCalledTimes(1);
    expect(id).toBeGreaterThan(0);
  });

  it("holds back problems that often clear by themselves during the start-up grace period, but not the others (RB8)", async () => {
    const { __setHealthStartupGraceMsForTests } = await import("../src/services/healthReport.js");
    __setHealthStartupGraceMsForTests(15 * 60 * 1000);
    try {
      checkIndexerHealth.mockResolvedValue({ ok: false });
      await db.prepare("INSERT INTO indexers (name, protocol, url, enabled) VALUES ('Slow To Boot', 'torznab', 'http://x', 1)").run();

      await checkHealthAndNotify();
      expect(notifyHealthIssue).not.toHaveBeenCalled();

      // A problem that does not clear by itself is told at once, and the held-back one stays out of the text.
      const folder = (await db.prepare("INSERT INTO root_folders (path, media_type) VALUES ('/x', 'movie')").run()).lastInsertRowid as number;
      await db.prepare("INSERT INTO disk_usage_samples (root_folder_id, free_bytes, total_bytes) VALUES (?, 1, 1000)").run(folder);
      await checkHealthAndNotify();
      expect(notifyHealthIssue).toHaveBeenCalledTimes(1);
      const text = notifyHealthIssue.mock.calls[0][0] as string;
      expect(text).toContain("low on disk space");
      expect(text).not.toContain("Slow To Boot");
      expect(text).not.toContain("is missing"); // the unmounted-looking /x root folder is transient too
    } finally {
      __setHealthStartupGraceMsForTests(0);
    }

    // Grace over: the held-back problems are told.
    await checkHealthAndNotify();
    expect(notifyHealthIssue).toHaveBeenCalledTimes(2);
    expect(notifyHealthIssue.mock.calls[1][0]).toContain("Slow To Boot");
  });

  it("reports a failed scheduled backup, once per distinct text, and nothing while backups are switched off (RB2)", async () => {
    setSetting("backupEnabled", "1");
    setSetting("backupProblem", "Scheduled backup failed: disk full");
    try {
      await checkHealthAndNotify();
      await checkHealthAndNotify();
      expect(notifyHealthIssue).toHaveBeenCalledTimes(1);
      expect(notifyHealthIssue).toHaveBeenCalledWith(expect.stringContaining("Scheduled backup failed: disk full"), expect.objectContaining({ health: expect.objectContaining({ level: expect.stringMatching(/warning|error/) }) }));

      setSetting("backupEnabled", "0");
      notifyHealthIssue.mockReset();
      await checkHealthAndNotify(); // the summary changed back to empty: nothing to say
      expect(notifyHealthIssue).not.toHaveBeenCalled();
    } finally {
      setSetting("backupProblem", "");
      setSetting("backupEnabled", "0");
    }
  });

  it("flags a root folder below its low-disk-space threshold", async () => {
    const folder = (await db.prepare("INSERT INTO root_folders (path, media_type) VALUES ('/x', 'movie')").run()).lastInsertRowid as number;
    await db.prepare("INSERT INTO disk_usage_samples (root_folder_id, free_bytes, total_bytes) VALUES (?, 1, 1000)").run(folder); // ~0% free

    await checkHealthAndNotify();

    expect(notifyHealthIssue).toHaveBeenCalledWith(expect.stringContaining("low on disk space"), expect.objectContaining({ health: expect.objectContaining({ level: expect.stringMatching(/warning|error/) }) }));
  });
});

// ---------------------------------------------------------------------------
// checkAndNotifyUpdate
// ---------------------------------------------------------------------------

describe("checkAndNotifyUpdate (RB5)", () => {
  const hubResult = {
    updateAvailable: true,
    source: "docker-hub",
    imageTag: "combined",
    latestPushedAt: "2026-11-02T12:00:00Z",
    latestId: "2026-11-02T12:00:00Z",
    latestRound: 372,
    latestTitle: "Selectable UI designs",
  };

  it("announces a newer Docker Hub image once, not on every daily run", async () => {
    checkForUpdate.mockResolvedValue(hubResult);

    await checkAndNotifyUpdate();
    await checkAndNotifyUpdate();

    expect(notifyUpdateAvailable).toHaveBeenCalledTimes(1);
    expect(notifyUpdateAvailable).toHaveBeenCalledWith(expect.stringContaining('"combined" image was pushed to Docker Hub on 2026-11-02'));
  });

  it("announces again when a still newer image is pushed", async () => {
    checkForUpdate.mockResolvedValue(hubResult);
    await checkAndNotifyUpdate();
    checkForUpdate.mockResolvedValue({ ...hubResult, latestPushedAt: "2026-11-09T12:00:00Z", latestId: "2026-11-09T12:00:00Z" });

    await checkAndNotifyUpdate();

    expect(notifyUpdateAvailable).toHaveBeenCalledTimes(2);
  });

  it("says nothing when there is no update, or when the check fails", async () => {
    checkForUpdate.mockResolvedValue({ ...hubResult, updateAvailable: false });
    await checkAndNotifyUpdate();
    checkForUpdate.mockRejectedValue(new Error("Docker Hub lookup failed: HTTP 429"));
    await checkAndNotifyUpdate();
    expect(notifyUpdateAvailable).not.toHaveBeenCalled();
  });

  it("names the round for a changelog based check", async () => {
    checkForUpdate.mockResolvedValue({ updateAvailable: true, source: "changelog", imageTag: null, latestPushedAt: null, latestId: "Round 400", latestRound: 400, latestTitle: "New things" });

    await checkAndNotifyUpdate();

    expect(notifyUpdateAvailable).toHaveBeenCalledWith("Round 400 — New things");
  });
});

// ---------------------------------------------------------------------------
// runSeedGoalCleanup
// ---------------------------------------------------------------------------

describe("runSeedGoalCleanup", () => {
  it("does nothing when no seed ratio/time goal is configured", async () => {
    await insertClient();
    await runSeedGoalCleanup();
    expect(getDownloadClientAdapter).not.toHaveBeenCalled();
  });

  it("calls removeSeededTorrents on every client that supports it, once a goal is configured", async () => {
    setSetting("torrentSeedRatioGoal", "2");
    await insertClient();
    const adapter = fakeAdapter({ removeSeededTorrents: vi.fn().mockResolvedValue(3) });
    getDownloadClientAdapter.mockReturnValue(adapter);

    await runSeedGoalCleanup();

    // The fourth argument is the set of downloads the queue still tracks (none here).
    expect(adapter.removeSeededTorrents).toHaveBeenCalledWith(expect.anything(), 2, null, new Set());
    setSetting("torrentSeedRatioGoal", "");
  });

  it("passes each client the lower-cased download ids of its own queued, downloading and completed rows, so a torrent still being imported is left alone (Round 30b, M2)", async () => {
    setSetting("torrentSeedRatioGoal", "2");
    try {
      const a = await insertClient({ name: "Client A" });
      const b = await insertClient({ name: "Client B" });
      const addRow = async (clientId: number, downloadId: string | null, status: string) => {
        const movie = await insertMovie({ title: `Seed ${Math.random()}`, sort_title: "x" });
        await db
          .prepare("INSERT INTO queue (media_item_id, title, download_client_id, download_id, status, progress) VALUES (?, 'Release', ?, ?, ?, 0)")
          .run(movie.id, clientId, downloadId, status);
      };
      await addRow(a.id, "AAAA-Completed", "completed");
      await addRow(a.id, "Bbbb-Downloading", "downloading");
      await addRow(a.id, "CCCC-queued", "queued");
      await addRow(a.id, "dddd-failed", "failed");
      await addRow(a.id, null, "downloading");
      await addRow(b.id, "eeee-other-client", "completed");
      const adapter = fakeAdapter({ removeSeededTorrents: vi.fn().mockResolvedValue(0) });
      getDownloadClientAdapter.mockReturnValue(adapter);

      await runSeedGoalCleanup();

      expect(adapter.removeSeededTorrents).toHaveBeenCalledTimes(2);
      const skipFor = (clientId: number) => adapter.removeSeededTorrents.mock.calls.find((call: any[]) => call[0].id === clientId)![3] as Set<string>;
      expect(skipFor(a.id)).toBeInstanceOf(Set);
      expect([...skipFor(a.id)].sort()).toEqual(["aaaa-completed", "bbbb-downloading", "cccc-queued"]);
      // Another client's row is not in it, and a failed row (its torrent is not wanted any more) is not either.
      expect(skipFor(a.id).has("eeee-other-client")).toBe(false);
      expect(skipFor(a.id).has("dddd-failed")).toBe(false);
      expect([...skipFor(b.id)]).toEqual(["eeee-other-client"]);
    } finally {
      setSetting("torrentSeedRatioGoal", "");
    }
  });

  it("still cleans up the other clients when one of them fails", async () => {
    setSetting("torrentSeedRatioGoal", "2");
    try {
      await insertClient({ name: "Broken" });
      await insertClient({ name: "Fine" });
      const adapter = fakeAdapter({
        removeSeededTorrents: vi.fn().mockImplementation(async (client: { name: string }) => {
          if (client.name === "Broken") throw new Error("boom");
          return 1;
        }),
      });
      getDownloadClientAdapter.mockReturnValue(adapter);

      await expect(runSeedGoalCleanup()).resolves.toBeUndefined();

      expect(adapter.removeSeededTorrents).toHaveBeenCalledTimes(2);
    } finally {
      setSetting("torrentSeedRatioGoal", "");
    }
  });
});

// ---------------------------------------------------------------------------
// startScheduler
// ---------------------------------------------------------------------------

describe("startScheduler", () => {
  it("registers a substantial set of jobs and starts them exactly once", () => {
    startScheduler();
    startScheduler(); // second call must be a no-op (the `started` guard)

    expect(registerJob.mock.calls.length).toBeGreaterThan(20); // one call per job; the second startScheduler() call registered nothing more
    expect(startAllJobs).toHaveBeenCalledTimes(1);
    const keys = registerJob.mock.calls.map((c) => c[0].key);
    expect(new Set(keys).size).toBe(keys.length); // every job key is unique
    expect(keys).toContain("autoSearch");
    expect(keys).toContain("queuePoll");
  });

  it("marks the library-walking jobs heavy, so only one of them runs at a time (RB7)", () => {
    startScheduler(); // registers only once per module: the definitions are kept in registeredJobs
    const defs = registeredJobs as unknown as Map<string, { heavy?: boolean; catchUp?: boolean; defaultSchedule: string }>;
    for (const key of ["libraryScan", "libraryRefresh", "corruptMediaCheck", "deletedFileCheck", "duplicateCheck", "subtitleRescan", "autoArchival", "housekeeping", "recycleBinCleanup"]) {
      expect(defs.get(key)?.heavy, key).toBe(true);
    }
    for (const key of ["autoSearch", "queuePoll", "rssSync", "healthCheckNotify"]) expect(defs.get(key)?.heavy, key).toBeFalsy();
    for (const key of ["corruptMediaCheck", "libraryRefresh", "sceneNumberingSync"]) expect(defs.get(key)?.catchUp, key).toBe(true);
  });

  it("spreads the default schedules over different minutes instead of starting 19 jobs at midnight (RB7)", () => {
    startScheduler();
    const bySchedule = new Map<string, string[]>();
    for (const def of registeredJobs.values() as unknown as Iterable<{ key: string; scheduleType: string; defaultSchedule: string }>) {
      if (def.scheduleType !== "cron") continue;
      bySchedule.set(def.defaultSchedule, [...(bySchedule.get(def.defaultSchedule) ?? []), def.key]);
    }
    // No more than a few jobs share one exact schedule (the old defaults had seven at "0 */6 * * *" and nineteen at midnight).
    for (const [schedule, keys] of bySchedule) expect(keys.length, `${schedule}: ${keys.join(", ")}`).toBeLessThanOrEqual(3);
    // And the heavy jobs never share a start time.
    const heavy = new Map<string, string[]>();
    for (const def of registeredJobs.values() as unknown as Iterable<{ key: string; heavy?: boolean; defaultSchedule: string }>) {
      if (def.heavy) heavy.set(def.defaultSchedule, [...(heavy.get(def.defaultSchedule) ?? []), def.key]);
    }
    for (const [schedule, keys] of heavy) expect(keys.length, `${schedule}: ${keys.join(", ")}`).toBe(1);
  });

  it("registers the housekeeping job and the cheap new-episode pass", () => {
    startScheduler();
    const keys = [...registeredJobs.keys()];
    expect(keys).toContain("housekeeping");
    expect(keys).toContain("newChildrenRefresh");
  });

  it("registers the metadata files job as a heavy job that starts switched off, so an update never writes files by itself (ST20)", () => {
    startScheduler();
    const def = (registeredJobs as unknown as Map<string, { heavy?: boolean; defaultOff?: boolean; name: string }>).get("writeMetadataFiles");
    expect(def).toMatchObject({ name: "Metadata Files", heavy: true, defaultOff: true });
  });

  it("tells the metadata files job whether the run was started by hand, so the weekly one can leave existing files alone (review Low 6)", async () => {
    startScheduler();
    const def = (registeredJobs as unknown as Map<string, { run: (signal: AbortSignal, info?: { manual: boolean }) => Promise<void> }>).get("writeMetadataFiles")!;
    const signal = new AbortController().signal;
    runMetadataFilesJob.mockClear();

    await def.run(signal, { manual: false });
    await def.run(signal, { manual: true });

    expect(runMetadataFilesJob.mock.calls).toEqual([
      [signal, { manual: false }],
      [signal, { manual: true }],
    ]);
  });
});

describe("autoSearchCronSchedule", () => {
  it("keeps sub-hour intervals that divide an hour evenly in the minute field", () => {
    expect(autoSearchCronSchedule(30)).toBe("*/30 * * * *");
    expect(autoSearchCronSchedule(15)).toBe("*/15 * * * *");
  });

  it("moves intervals of an hour or more into the hour field instead of collapsing them to hourly", () => {
    expect(autoSearchCronSchedule(60)).toBe("0 */1 * * *");
    expect(autoSearchCronSchedule(120)).toBe("0 */2 * * *");
    expect(autoSearchCronSchedule(360)).toBe("0 */6 * * *");
  });

  it("rounds an interval its field can't divide evenly up, never down", () => {
    expect(autoSearchCronSchedule(7)).toBe("*/10 * * * *");
    expect(autoSearchCronSchedule(45)).toBe("0 */1 * * *");
    expect(autoSearchCronSchedule(90)).toBe("0 */2 * * *");
    expect(autoSearchCronSchedule(300)).toBe("0 */6 * * *");
  });

  it("uses the day field for a day or longer, and falls back to 30 minutes for a non-number", () => {
    expect(autoSearchCronSchedule(1440)).toBe("0 0 */1 * *");
    expect(autoSearchCronSchedule(2880)).toBe("0 0 */2 * *");
    expect(autoSearchCronSchedule(Number.NaN)).toBe("*/30 * * * *");
  });
});

// ---------------------------------------------------------------------------
// matchTierFor / chooseBestResult — Title/Year/external-id matching (Round 336)
// ---------------------------------------------------------------------------

describe("matchTierFor", () => {
  it("returns 0 when no identity is given at all (episodic/collection searches)", () => {
    expect(matchTierFor(fakeResult(), null)).toBe(0);
  });

  it("returns 2 when the result's own reported imdbId matches the target's", () => {
    const result = fakeResult({ imdbId: "tt1234567", title: "Some.Movie.1999.1080p-GROUP" }); // wrong year in title, id still wins
    expect(matchTierFor(result, { year: 2020, externalIds: { imdb: "tt1234567" } })).toBe(2);
  });

  it("returns 2 when the result's own reported tmdbId matches the target's", () => {
    const result = fakeResult({ tmdbId: "603" });
    expect(matchTierFor(result, { year: 2020, externalIds: { tmdb: "603" } })).toBe(2);
  });

  it("returns 2 for an imdb id embedded in the title itself when the indexer reported none", () => {
    const result = fakeResult({ title: "Some.Movie.2020.1080p.WEB-DL.x264-GROUP[tt1234567]" });
    expect(matchTierFor(result, { year: 1999, externalIds: { imdb: "tt1234567" } })).toBe(2); // id wins even though year doesn't match
  });

  it("returns 1 when only the parsed year matches, with no id at all", () => {
    const result = fakeResult({ title: "Some.Movie.2020.1080p.WEB-DL.x264-GROUP" });
    expect(matchTierFor(result, { year: 2020, externalIds: {} })).toBe(1);
  });

  it("returns 0 when neither the id nor the year match", () => {
    const result = fakeResult({ title: "Some.Movie.1999.1080p.WEB-DL.x264-GROUP" });
    expect(matchTierFor(result, { year: 2020, externalIds: { imdb: "tt9999999" } })).toBe(0);
  });
});

describe("chooseBestResult — identity as a tiebreaker (never a hard filter)", () => {
  it("prefers a confirmed external-id match over a higher-seeder release with no identity signal at all", async () => {
    const confirmed = fakeResult({ title: "Correct.Movie.2020.1080p.WEB-DL.x264-GROUP", imdbId: "tt1234567", seeders: 5 });
    const wrong = fakeResult({ title: "Different.Movie.2020.1080p.WEB-DL.x264-OTHER", seeders: 500 });

    const best = await chooseBestResult(
      [wrong, confirmed],
      [],
      "",
      null,
      0,
      null,
      new Set(),
      "movie",
      null,
      { year: 2020, externalIds: { imdb: "tt1234567" } }
    );

    expect(best?.result.title).toBe(confirmed.title);
  });

  it("prefers a year match over a release with neither year nor id, even with fewer seeders", async () => {
    const rightYear = fakeResult({ title: "Some.Movie.2020.1080p.WEB-DL.x264-GROUP", seeders: 2 });
    const noSignal = fakeResult({ title: "Some.Movie.1080p.WEB-DL.x264-OTHER", seeders: 200 }); // no year at all in the title

    const best = await chooseBestResult([noSignal, rightYear], [], "", null, 0, null, new Set(), "movie", null, { year: 2020, externalIds: {} });

    expect(best?.result.title).toBe(rightYear.title);
  });

  it("never picks a release whose name is only a hash, however well seeded", async () => {
    const hashed = fakeResult({ title: "a1b2c3d4e5f67890abcdef1234567890", seeders: 5000 });
    const real = fakeResult({ title: "Some.Movie.2020.1080p.WEB-DL.x264-GROUP", seeders: 2 });

    expect((await chooseBestResult([hashed, real], [], "", null, 0, null, new Set(), "movie"))?.result.title).toBe(real.title);
    expect(await chooseBestResult([hashed], [], "", null, 0, null, new Set(), "movie")).toBeNull();
  });

  it("identity alone (no target name) never excludes a candidate — matchTierFor stays a tiebreaker", async () => {
    const onlyOption = fakeResult({ title: "Totally.Unrelated.1999.1080p.WEB-DL.x264-GROUP" });

    const best = await chooseBestResult([onlyOption], [], "", null, 0, null, new Set(), "movie", null, { year: 2020, externalIds: { imdb: "tt9999999" } });

    expect(best?.result.title).toBe(onlyOption.title);
  });

  it("with the target's name, the identity gate rejects a release of another title under enforce and only logs it under log", async () => {
    const onlyOption = fakeResult({ title: "Totally.Unrelated.1999.1080p.WEB-DL.x264-GROUP" });
    const identity = { year: 2020, externalIds: { imdb: "tt9999999" } };

    const enforced = await chooseBestResult([onlyOption], [], "", null, 0, null, new Set(), "movie", null, identity, null, {
      name: { title: "Some Movie" },
      identityMode: "enforce",
    });
    expect(enforced).toBeNull();

    const logged = await chooseBestResult([onlyOption], [], "", null, 0, null, new Set(), "movie", null, identity, null, {
      name: { title: "Some Movie" },
      identityMode: "log",
    });
    expect(logged?.result.title).toBe(onlyOption.title);
    expect(logged?.identity).toMatchObject({ ok: false, reason: "title" });
  });

  it("passing no identity at all (the episodic/collection call sites) doesn't change existing behavior — highest seeders wins", async () => {
    const higherSeeders = fakeResult({ title: "Show.S01E01.1080p.WEB-DL.x264-GROUP", seeders: 100 });
    const lowerSeeders = fakeResult({ title: "Show.S01E01.1080p.WEB-DL.x264-OTHER", seeders: 5 });

    const best = await chooseBestResult(
      [lowerSeeders, higherSeeders],
      [],
      "",
      null,
      0,
      { season: 1, episode: 1 },
      new Set(),
      "series",
      null
    );

    expect(best?.result.title).toBe(higherSeeders.title);
  });
});

// ---------------------------------------------------------------------------
// Release decisions: rejection order, quality tiers, upgrades, protocols, direct downloads
// ---------------------------------------------------------------------------

async function insertProfile(allowed: string[], cutoff: string, extra: { maxSizeGb?: number } = {}): Promise<number> {
  return Number(
    (
      await db
        .prepare("INSERT INTO quality_profiles (name, allowed_qualities, cutoff, max_size_gb) VALUES (?, ?, ?, ?)")
        .run(`Profile ${Math.random()}`, JSON.stringify(allowed), cutoff, extra.maxSizeGb ?? null)
    ).lastInsertRowid
  );
}

async function giveFile(table: "media_items" | "episodes" | "sub_items", id: number, quality: string | null): Promise<void> {
  await db.prepare(`UPDATE ${table} SET has_file = 1, quality = ? WHERE id = ?`).run(quality, id);
}

/** An adapter whose download id is the release URL, so several grabs in one test never collide. */
function urlKeyedAdapter(overrides: Partial<Record<string, any>> = {}) {
  return fakeAdapter({ addDownload: vi.fn(async (_client: unknown, url: string) => ({ downloadId: url })), ...overrides });
}

function stubOverQuotaFolder(folderPath: string): void {
  const originalStatfs = fs.promises.statfs;
  vi.spyOn(fs.promises, "statfs").mockImplementation(async (p: any, ...rest: any[]) =>
    p === folderPath ? ({ blocks: 1000, bsize: 1, bfree: 1, bavail: 1 } as any) : (originalStatfs as any)(p, ...rest)
  );
}

describe("chooseBestResult — rejections, tiers and protocols", () => {
  it("falls back to the next allowed tier when every release of the top tier is rejected", async () => {
    const profileId = await insertProfile(["Bluray-1080p", "Remux-1080p"], "Remux-1080p", { maxSizeGb: 15 });
    const remux = fakeResult({ title: "Movie.2020.1080p.BluRay.REMUX.AVC-FGT", size: 32_000_000_000 });
    const bluray = fakeResult({ title: "Movie.2020.1080p.BluRay.x264-SPARKS", size: 10_000_000_000 });

    const best = await chooseBestResult([remux, bluray], ["Bluray-1080p", "Remux-1080p"], "Remux-1080p", profileId, 0, null, new Set(), "movie", null, null, null);

    expect(best).toEqual({ result: bluray, quality: "Bluray-1080p" });
  });

  it("falls back to the next tier when the top tier only has releases below the minimum custom format score", async () => {
    const profileId = await insertProfile(["WEBDL-720p", "WEBDL-1080p"], "WEBDL-1080p");
    await db.prepare("UPDATE quality_profiles SET min_format_score = 0 WHERE id = ?").run(profileId);
    const formatId = Number(
      (await db.prepare("INSERT INTO custom_formats (name, patterns) VALUES (?, ?)").run(`LQ ${Math.random()}`, JSON.stringify([{ type: "releaseGroup", patterns: ["^LQGRP$"] }])))
        .lastInsertRowid
    );
    await db.prepare("INSERT INTO quality_profile_format_scores (quality_profile_id, custom_format_id, score) VALUES (?, ?, -10000)").run(profileId, formatId);
    try {
      const lowQualityGroup = fakeResult({ title: "Movie.2020.1080p.WEB-DL-LQGRP" });
      const clean720 = fakeResult({ title: "Movie.2020.720p.WEB-DL-GOOD" });

      const best = await chooseBestResult([lowQualityGroup, clean720], ["WEBDL-720p", "WEBDL-1080p"], "WEBDL-1080p", profileId, 0, null, new Set(), "movie");

      expect(best?.result.title).toBe(clean720.title);
    } finally {
      await db.prepare("DELETE FROM custom_formats WHERE id = ?").run(formatId);
    }
  });

  it("never chooses a release whose protocol no enabled client can take", async () => {
    const nzb = fakeResult({ title: "Movie.2020.1080p.BluRay.x264-NZB", protocol: "usenet", downloadUrl: "https://nzb/1" });
    const torrent = fakeResult({ title: "Movie.2020.1080p.WEB-DL-TOR", downloadUrl: "magnet:?xt=torrent" });
    const allowed = ["WEBDL-1080p", "Bluray-1080p"];

    const best = await chooseBestResult([nzb, torrent], allowed, "Bluray-1080p", null, 0, null, new Set(), "movie", null, null, null, {
      clients: [{ id: 1, type: "qbittorrent" }] as any[],
    });

    expect(best?.result.downloadUrl).toBe("magnet:?xt=torrent");
  });

  it("accepts any quality for a type whose releases have no video quality vocabulary (music, books, ...)", async () => {
    const album = fakeResult({ title: "Pink Floyd - The Dark Side of the Moon (1973) [FLAC 24-96]" });
    const book = fakeResult({ title: "Author - Book (2010) [EPUB]" });
    const videoTiers = ["SD", "WEBDL-1080p", "Bluray-1080p"];

    expect((await chooseBestResult([album], videoTiers, "WEBDL-1080p", null, 0, null, new Set(), "artist"))?.result.title).toBe(album.title);
    expect((await chooseBestResult([book], videoTiers, "WEBDL-1080p", null, 0, null, new Set(), "author"))?.result.title).toBe(book.title);
    // A video type still holds releases to its profile's tiers.
    expect(await chooseBestResult([book], videoTiers, "WEBDL-1080p", null, 0, null, new Set(), "movie")).toBeNull();
  });

  it("only takes a release naming the album or book for a type with no quality tiers, never another one or a pack", async () => {
    const choose = (results: any[], mediaType: string, name: { title: string; parentTitle?: string }) =>
      chooseBestResult(results, [], "", null, 0, null, new Set(), mediaType, null, null, null, { name });

    const discography = fakeResult({ title: "Metallica - Discography 1983-2016 [FLAC]", seeders: 900 });
    const selfTitled = fakeResult({ title: "Metallica - Metallica (1991) [FLAC]", seeders: 500 });
    const puppets = fakeResult({ title: "Metallica - Master of Puppets (1986) [FLAC]", seeders: 5 });
    expect((await choose([discography, selfTitled, puppets], "artist", { title: "Master of Puppets", parentTitle: "Metallica" }))?.result).toBe(puppets);
    // A self-titled album has to name the artist and the album, not just the artist.
    expect((await choose([discography, puppets, selfTitled], "artist", { title: "Metallica", parentTitle: "Metallica" }))?.result).toBe(selfTitled);

    const cosmere = fakeResult({ title: "Brandon Sanderson - Cosmere Collection (epub)", seeders: 900 });
    const trilogy = fakeResult({ title: "Brandon Sanderson - Mistborn Trilogy (epub)", seeders: 800 });
    const finalEmpire = fakeResult({ title: "Brandon Sanderson - Mistborn - The Final Empire (2006) [EPUB]", seeders: 5 });
    const book = { title: "Mistborn: The Final Empire (Mistborn, #1)", parentTitle: "Brandon Sanderson" };
    expect((await choose([cosmere, trilogy, finalEmpire], "author", book))?.result).toBe(finalEmpire);
    expect(await choose([cosmere, trilogy], "author", book)).toBeNull();

    // Nor the next volume of the same title.
    const hitsII = fakeResult({ title: "Queen - Greatest Hits II (1991) [FLAC]", seeders: 900 });
    const hitsVol2 = fakeResult({ title: "Queen - Greatest Hits Vol. 2 [FLAC]", seeders: 800 });
    const hits = fakeResult({ title: "Queen - Greatest Hits (1981) [FLAC]", seeders: 5 });
    expect((await choose([hitsII, hitsVol2, hits], "artist", { title: "Greatest Hits", parentTitle: "Queen" }))?.result).toBe(hits);
    expect((await choose([hits, hitsII], "artist", { title: "Greatest Hits II", parentTitle: "Queen" }))?.result).toBe(hitsII);
    const hitsVol1 = fakeResult({ title: "Queen - Greatest Hits Vol. 1 [FLAC]", seeders: 5 });
    expect((await choose([hitsVol2, hitsVol1], "artist", { title: "Greatest Hits", parentTitle: "Queen" }))?.result).toBe(hitsVol1);
    // Another artist's album of the same name leads with that artist (Round 3).
    const abbaHits = fakeResult({ title: "ABBA - Greatest Hits (1975) [FLAC]", seeders: 950 });
    expect(await choose([abbaHits], "artist", { title: "Greatest Hits", parentTitle: "Queen" })).toBeNull();
    expect((await choose([abbaHits, hits], "artist", { title: "Greatest Hits", parentTitle: "Queen" }))?.result).toBe(hits);
    // A bare sequel number right after the wanted title is the next entry (Round 3).
    const smb3 = fakeResult({ title: "Super Mario Bros. 3 (USA)", seeders: 900 });
    const smb = fakeResult({ title: "Super Mario Bros. (World)", seeders: 5 });
    expect(await choose([smb3], "rom", { title: "Super Mario Bros.", parentTitle: "NES" })).toBeNull();
    expect((await choose([smb3, smb], "rom", { title: "Super Mario Bros.", parentTitle: "NES" }))?.result).toBe(smb);
    expect((await choose([smb3, smb], "rom", { title: "Super Mario Bros. 3", parentTitle: "NES" }))?.result).toBe(smb3);
    const zeppelinII = fakeResult({ title: "Led Zeppelin - Led Zeppelin II (1969) [FLAC]", seeders: 900 });
    const zeppelin = fakeResult({ title: "Led Zeppelin - Led Zeppelin (1969) [FLAC]", seeders: 5 });
    expect((await choose([zeppelinII, zeppelin], "artist", { title: "Led Zeppelin", parentTitle: "Led Zeppelin" }))?.result).toBe(zeppelin);
    // A series-volume note elsewhere in a book's release title is no other volume.
    const volumeNoted = fakeResult({ title: "Brandon Sanderson - The Final Empire (Mistborn Vol 1) [EPUB]", seeders: 5 });
    expect((await choose([trilogy, volumeNoted], "author", book))?.result).toBe(volumeNoted);

    // A comic issue is named by its series and number, rarely by the issue's own title.
    const issue11 = fakeResult({ title: "Saga 011 (2013) (Digital) (Zone-Empire)", seeders: 900 });
    const issue12 = fakeResult({ title: "Saga 012 (2013) (Digital) (Zone-Empire)", seeders: 5 });
    expect((await choose([issue11, issue12], "comic", { title: "#12 - Chapter Twelve", parentTitle: "Saga" }))?.result).toBe(issue12);
  });

  it("takes a book release that leaves the title's subtitle off, but never one naming another subtitle", async () => {
    const choose = (results: any[], name: { title: string; parentTitle?: string }) =>
      chooseBestResult(results, [], "", null, 0, null, new Set(), "author", null, null, null, { name });

    const sapiens = fakeResult({ title: "Yuval Noah Harari - Sapiens (2014) [EPUB]" });
    expect((await choose([sapiens], { title: "Sapiens: A Brief History of Humankind", parentTitle: "Yuval Noah Harari" }))?.result).toBe(sapiens);
    const atomicHabits = { title: "Atomic Habits: An Easy & Proven Way to Build Good Habits & Break Bad Ones", parentTitle: "James Clear" };
    for (const title of [
      "James Clear - Atomic Habits (2018) [EPUB]",
      "James Clear - Atomic Habits.azw3",
      "Atomic Habits - James Clear (2018) [EPUB]",
      "Atomic Habits by James Clear",
      "James Clear - Atomic Habits",
    ]) {
      const release = fakeResult({ title });
      expect((await choose([release], atomicHabits))?.result, title).toBe(release);
    }
    // An audiobook's metadata carries the same subtitles.
    const audiobook = fakeResult({ title: "James Clear - Atomic Habits (2018) [M4B]" });
    expect(
      (await chooseBestResult([audiobook], [], "", null, 0, null, new Set(), "audiobook", null, null, null, { name: atomicHabits }))?.result
    ).toBe(audiobook);

    const finalEmpire = { title: "Mistborn: The Final Empire (Mistborn, #1)", parentTitle: "Brandon Sanderson" };
    expect(await choose([fakeResult({ title: "Brandon Sanderson - Mistborn - The Well of Ascension (2007) [EPUB]" })], finalEmpire)).toBeNull();
    expect(await choose([fakeResult({ title: "Mistborn - The Well of Ascension - Brandon Sanderson" })], finalEmpire)).toBeNull();
    expect(await choose([fakeResult({ title: "Yuval Noah Harari - Sapiens Graphic Novel (2020) [EPUB]" })], { title: "Sapiens: A Brief History of Humankind" })).toBeNull();

    // Another book whose title only contains the main title's words.
    const hobbit = { title: "The Hobbit: Or There and Back Again", parentTitle: "J.R.R. Tolkien" };
    const annotated = fakeResult({ title: "J.R.R. Tolkien - The Annotated Hobbit (1988) [EPUB]", seeders: 900 });
    const theHobbit = fakeResult({ title: "J.R.R. Tolkien - The Hobbit (1937) [EPUB]", seeders: 5 });
    expect(await choose([annotated], hobbit)).toBeNull();
    expect((await choose([annotated, theHobbit], hobbit))?.result).toBe(theHobbit);
    expect(await choose([fakeResult({ title: "Brandon Sanderson - Secret History of Mistborn (2016) [EPUB]" })], finalEmpire)).toBeNull();
    // The author may still come first, in any order, bracketed, with initials run together or
    // followed by a year.
    const sapiensBook = { title: "Sapiens: A Brief History of Humankind", parentTitle: "Yuval Noah Harari" };
    for (const title of [
      "Harari, Yuval Noah - Sapiens (2014) [EPUB]",
      "[Yuval Noah Harari] Sapiens (2014)",
      "Yuval Noah Harari - 2015 - Sapiens [EPUB]",
      "Sapiens - Harari, Yuval Noah [EPUB]",
    ]) {
      const release = fakeResult({ title });
      expect((await choose([release], sapiensBook))?.result, title).toBe(release);
    }
    // The same leading year segment in an audiobook's name; an ebook search never takes the audio.
    const sapiensAudio = fakeResult({ title: "Yuval Noah Harari - 2015 - Sapiens (Unabridged) [M4B]" });
    expect(
      (await chooseBestResult([sapiensAudio], [], "", null, 0, null, new Set(), "audiobook", null, null, null, { name: sapiensBook }))?.result
    ).toBe(sapiensAudio);
    expect(await choose([sapiensAudio], sapiensBook)).toBeNull();
    for (const title of ["JRR Tolkien - The Hobbit (1937) [EPUB]", "Tolkien, JRR - The Hobbit [EPUB]", "The Hobbit - JRR Tolkien [EPUB]"]) {
      const release = fakeResult({ title });
      expect((await choose([release], hobbit))?.result, title).toBe(release);
    }
    const babel = fakeResult({ title: "RF Kuang - Babel (2022) [EPUB]" });
    expect(
      (await choose([babel], { title: "Babel: Or the Necessity of Violence: An Arcane History of the Oxford Translators' Revolution", parentTitle: "R.F. Kuang" }))
        ?.result
    ).toBe(babel);
    // The author after the title is no licence for more words after it.
    expect(await choose([fakeResult({ title: "Mistborn Brandon Sanderson - The Well of Ascension [EPUB]" })], finalEmpire)).toBeNull();
    expect(await choose([fakeResult({ title: "JRR Tolkien - The Annotated Hobbit (1988) [EPUB]" })], hobbit)).toBeNull();

    // One naming the whole title wins over one naming only the part before the subtitle, however better seeded.
    const mistborn = fakeResult({ title: "Brandon Sanderson - Mistborn (2006) [EPUB]", seeders: 900 });
    const wholeTitle = fakeResult({ title: "Brandon Sanderson - Mistborn - The Final Empire (2006) [EPUB]", seeders: 5 });
    expect((await choose([mistborn, wholeTitle], finalEmpire))?.result).toBe(wholeTitle);
    expect((await choose([mistborn], finalEmpire))?.result).toBe(mistborn);
  });

  it("reads the artist out of a music release however it spells the name or orders the segments, and still refuses another artist's album", async () => {
    const choose = (results: any[], mediaType: string, name: { title: string; parentTitle?: string }) =>
      chooseBestResult(results, [], "", null, 0, null, new Set(), mediaType, null, null, null, { name });
    const accepted = async (title: string, mediaType: string, name: { title: string; parentTitle?: string }) => {
      const release = fakeResult({ title });
      expect((await choose([release], mediaType, name))?.result, title).toBe(release);
    };
    const hits = { title: "Greatest Hits", parentTitle: "Queen" };

    // The artist's name spelled with different punctuation, or by its initials.
    await accepted("REM - Automatic for the People (1992) [FLAC]", "artist", { title: "Automatic for the People", parentTitle: "R.E.M." });
    await accepted("Pink - Funhouse (2008) [FLAC]", "artist", { title: "Funhouse", parentTitle: "P!nk" });
    await accepted("NWA - Straight Outta Compton (1988) [FLAC]", "artist", { title: "Straight Outta Compton", parentTitle: "N.W.A" });
    await accepted("VA - Now That's What I Call Music (2020) [FLAC]", "artist", { title: "Now That's What I Call Music", parentTitle: "Various Artists" });
    // A segment ahead of the artist that is no artist: a year or a format tag.
    await accepted("1981 - Queen - Greatest Hits [FLAC]", "artist", hits);
    await accepted("FLAC - Queen - Greatest Hits", "artist", hits);
    await accepted("1981 - Greatest Hits", "artist", hits);
    await accepted("Greatest Hits - Queen [FLAC]", "artist", hits);
    // A number-only artist is still the artist.
    await accepted("311 - Transistor (1997) [FLAC]", "artist", { title: "Transistor", parentTitle: "311" });

    // None of those licenses another artist's album of the same name.
    await accepted("Queen – Greatest Hits (1981) [FLAC]", "artist", hits);
    await accepted("Queen_-_Greatest_Hits_(1981)_[FLAC]", "artist", hits);
    for (const title of [
      "ABBA - Greatest Hits (1975) [FLAC]",
      "VA - Greatest Hits (2010) [FLAC]",
      "1981 - ABBA - Greatest Hits [FLAC]",
      "ABBA – Greatest Hits (1975) [FLAC]",
      "ABBA_-_Greatest_Hits_(1975)_[FLAC]",
    ]) {
      expect(await choose([fakeResult({ title })], "artist", hits), title).toBeNull();
    }

    // An audiobook's title carries a subtitle that its releases lead with the main title of.
    const sapiens = { title: "Sapiens: A Brief History of Humankind", parentTitle: "Yuval Noah Harari" };
    const atomicHabits = { title: "Atomic Habits: An Easy & Proven Way to Build Good Habits & Break Bad Ones", parentTitle: "James Clear" };
    await accepted("Sapiens - Yuval Noah Harari [M4B]", "audiobook", sapiens);
    await accepted("Atomic Habits - James Clear (2018) [M4B]", "audiobook", atomicHabits);
    await accepted("Yuval Noah Harari - Sapiens [M4B]", "audiobook", sapiens);
    expect(await choose([fakeResult({ title: "Brandon Sanderson - Sapiens [M4B]" })], "audiobook", sapiens)).toBeNull();
  });

  it("does not take a disc count, bit depth, bitrate or edition after a title for a later volume", async () => {
    const choose = (results: any[], mediaType: string, name: { title: string; parentTitle?: string }) =>
      chooseBestResult(results, [], "", null, 0, null, new Set(), mediaType, null, null, null, { name });
    const hits = { title: "Greatest Hits", parentTitle: "Queen" };
    for (const title of [
      "Queen - Greatest Hits 2CD [FLAC]",
      "Queen - Greatest Hits (2CD) [FLAC]",
      "Queen - Greatest Hits 24bit 96kHz [FLAC]",
      "Queen - Greatest Hits 24-96 FLAC",
      "Queen - Greatest Hits 2LP Vinyl Rip",
      "Queen - Greatest Hits 20th Anniversary Edition [FLAC]",
      "Queen - Greatest Hits (10 Tracks) [FLAC]",
    ]) {
      const release = fakeResult({ title });
      expect((await choose([release], "artist", hits))?.result, title).toBe(release);
    }
    const stand = fakeResult({ title: "Stephen King - The Stand 64kbps MP3" });
    expect((await choose([stand], "audiobook", { title: "The Stand", parentTitle: "Stephen King" }))?.result).toBe(stand);
    const secondEdition = fakeResult({ title: "Author Name - Some Book 2nd Edition (epub)" });
    expect((await choose([secondEdition], "author", { title: "Some Book", parentTitle: "Author Name" }))?.result).toBe(secondEdition);

    // The roman numeral and Vol./Part markers still name the next volume, and a ROM's bare
    // sequel number still does too.
    expect(await choose([fakeResult({ title: "Queen - Greatest Hits II (1991) [FLAC]" })], "artist", hits)).toBeNull();
    expect(await choose([fakeResult({ title: "Queen - Greatest Hits Vol. 2 [FLAC]" })], "artist", hits)).toBeNull();
    expect(await choose([fakeResult({ title: "Super Mario Bros. 3 (USA)" })], "rom", { title: "Super Mario Bros.", parentTitle: "NES" })).toBeNull();
  });

  it("needs the whole title of a game or an album, whose subtitle is what tells it from the rest of its series", async () => {
    const choose = (results: any[], mediaType: string, name: { title: string; parentTitle?: string }) =>
      chooseBestResult(results, [], "", null, 0, null, new Set(), mediaType, null, null, null, { name });

    const nesCastlevania = fakeResult({ title: "Castlevania (USA)", seeders: 900 });
    const symphony = fakeResult({ title: "Castlevania - Symphony of the Night (USA)", seeders: 5 });
    const sotn = { title: "Castlevania: Symphony of the Night" };
    expect(await choose([nesCastlevania], "rom", sotn)).toBeNull();
    expect((await choose([nesCastlevania, symphony], "rom", sotn))?.result).toBe(symphony);
    expect(await choose([fakeResult({ title: "Legend of Zelda, The (USA)" })], "rom", { title: "The Legend of Zelda: A Link to the Past" })).toBeNull();

    const soundtrack = { title: "Star Wars: The Force Awakens (Original Motion Picture Soundtrack)", parentTitle: "John Williams" };
    const newHope = fakeResult({ title: "John Williams - Star Wars (1977) [FLAC]", seeders: 900 });
    const forceAwakens = fakeResult({ title: "John Williams - Star Wars - The Force Awakens (2015) [FLAC]", seeders: 5 });
    expect((await choose([newHope, forceAwakens], "artist", soundtrack))?.result).toBe(forceAwakens);
    expect(await choose([newHope], "artist", soundtrack)).toBeNull();
    expect(
      await choose([fakeResult({ title: "Herbert von Karajan - Beethoven (1963) [FLAC]" })], "artist", { title: "Beethoven: Symphony No. 9", parentTitle: "Herbert von Karajan" })
    ).toBeNull();
  });

  it("matches letters NFKD leaves whole, and never takes a pack or another artist for a title of symbols alone", async () => {
    const choose = (results: any[], name: { title: string; parentTitle?: string }) =>
      chooseBestResult(results, [], "", null, 0, null, new Set(), "artist", null, null, null, { name });

    const aenima = fakeResult({ title: "Tool - Aenima (1996) [FLAC]" });
    expect((await choose([aenima], { title: "Ænima", parentTitle: "Tool" }))?.result).toBe(aenima);
    const oresund = fakeResult({ title: "Band - Oresund Strasse (2001) [FLAC]" });
    expect((await choose([oresund], { title: "Øresund Straße", parentTitle: "Band" }))?.result).toBe(oresund);

    const divideAlbum = { title: "÷", parentTitle: "Ed Sheeran" };
    const discography = fakeResult({ title: "Ed Sheeran - Discography 2011-2023 [FLAC]", seeders: 900 });
    const otherArtist = fakeResult({ title: "Someone Else - Greatest Hits (2017) [FLAC]", seeders: 800 });
    const divide = fakeResult({ title: "Ed Sheeran - ÷ (Deluxe) (2017) [FLAC]", seeders: 5 });
    // The same artist's other albums, whose titles are symbols or a single letter too.
    const plus = fakeResult({ title: "Ed Sheeran - + (2011) [FLAC]", seeders: 700 });
    const multiply = fakeResult({ title: "Ed Sheeran - x (Multiply) (2014) [FLAC]", seeders: 600 });
    expect(await choose([discography, otherArtist, plus, multiply], divideAlbum)).toBeNull();
    expect((await choose([discography, otherArtist, plus, multiply, divide], divideAlbum))?.result).toBe(divide);

    // Symbols that are also a release name's punctuation: the " - " after the artist, a "FLAC+CUE" tag.
    const subtractAlbum = { title: "-", parentTitle: "Ed Sheeran" };
    const subtract = fakeResult({ title: "Ed Sheeran - - (Subtract) (2023) [FLAC]", seeders: 5 });
    expect(await choose([divide, multiply, plus], subtractAlbum)).toBeNull();
    expect((await choose([divide, multiply, plus, subtract], subtractAlbum))?.result).toBe(subtract);
    const plusAlbum = { title: "+", parentTitle: "Ed Sheeran" };
    const multiplyCue = fakeResult({ title: "Ed Sheeran - x (Multiply) (2014) [FLAC+CUE]", seeders: 900 });
    expect(await choose([multiplyCue, subtract, divide], plusAlbum)).toBeNull();
    expect((await choose([multiplyCue, subtract, divide, plus], plusAlbum))?.result).toBe(plus);
    // The symbols first, or after tags ahead of the name.
    for (const title of ["÷ - Ed Sheeran (2017) [FLAC]", "[FLAC] Ed Sheeran - ÷ (2017)", "Ed Sheeran ÷ (2017)"]) {
      const release = fakeResult({ title });
      expect((await choose([release], divideAlbum))?.result, title).toBe(release);
    }
    // A metadata source's typographic spelling ("×", "−") still finds the plain-ASCII release name.
    expect((await choose([divide, plus, multiply], { title: "×", parentTitle: "Ed Sheeran" }))?.result).toBe(multiply);
    expect((await choose([divide, multiply, plus, subtract], { title: "−", parentTitle: "Ed Sheeran" }))?.result).toBe(subtract);
  });

  it("ranks by indexer priority, then seeders, then the newer release (priority first for every type)", async () => {
    const indexers = [
      { id: 1, priority: 50 },
      { id: 2, priority: 10 },
    ];
    const lowPriority = fakeResult({ title: "Author - Book (2010) [EPUB]", indexerId: 1, seeders: 900, downloadUrl: "https://low" });
    const highPriority = fakeResult({ title: "Author - Book (2010) [EPUB]", indexerId: 2, seeders: 1, downloadUrl: "https://high" });
    const book = { title: "Book", parentTitle: "Author" };

    const best = await chooseBestResult([lowPriority, highPriority], [], "", null, 0, null, new Set(), "author", null, null, null, { name: book, indexers });
    expect(best?.result.downloadUrl).toBe("https://high");

    const older = fakeResult({ title: "Author - Book (2010) [EPUB]", protocol: "usenet", seeders: null, publishDate: "2020-01-01T00:00:00Z", downloadUrl: "https://older" });
    const newer = fakeResult({ title: "Author - Book (2010) [EPUB]", protocol: "usenet", seeders: null, publishDate: "2024-01-01T00:00:00Z", downloadUrl: "https://newer" });
    expect((await chooseBestResult([older, newer], [], "", null, 0, null, new Set(), "author", null, null, null, { name: book }))?.result.downloadUrl).toBe("https://newer");

    // A video type ranks by the indexer priority too (Round 11, D7), ahead of seeders.
    const movieLow = fakeResult({ title: "Movie.2020.1080p.WEB-DL-GRP", indexerId: 1, seeders: 900, downloadUrl: "https://movie-low" });
    const movieHigh = fakeResult({ title: "Movie.2020.1080p.WEB-DL-GRP", indexerId: 2, seeders: 1, downloadUrl: "https://movie-high" });
    expect((await chooseBestResult([movieLow, movieHigh], [], "", null, 0, null, new Set(), "movie", null, null, null, { indexers }))?.result.downloadUrl).toBe(
      "https://movie-high"
    );
  });

  it("ranks a release with an unreported size after one near the preferred size", async () => {
    const { loadQualityCaches } = await import("../src/services/quality.js");
    await db.prepare("UPDATE qualities SET preferred_size_mb = 4000 WHERE name = 'WEBDL-1080p'").run();
    await loadQualityCaches();
    try {
      const unknownSize = fakeResult({ title: "Movie.2020.1080p.WEB-DL-GRP", size: 0, downloadUrl: "https://unknown" });
      const nearPreferred = fakeResult({ title: "Movie.2020.1080p.WEB-DL-GRP", size: 4_200_000_000, downloadUrl: "https://near" });

      const best = await chooseBestResult([unknownSize, nearPreferred], [], "", null, 0, null, new Set(), "movie");

      expect(best?.result.downloadUrl).toBe("https://near");
    } finally {
      await db.prepare("UPDATE qualities SET preferred_size_mb = NULL WHERE name = 'WEBDL-1080p'").run();
      await loadQualityCaches();
    }
  });

  it("never treats a release as a quality upgrade for a type with no quality tiers", async () => {
    const book = fakeResult({ title: "Author - Book (2010) [EPUB]" });

    expect(await chooseBestResult([book], [], "", null, 0, null, new Set(), "author", null, null, null, { upgradeFromRank: -1 })).toBeNull();
  });

  it("only considers qualities above the file already on disk when upgrading", async () => {
    const allowed = ["HDTV-720p", "WEBDL-720p", "WEBDL-1080p", "Bluray-1080p"];
    const results = [
      fakeResult({ title: "Movie.2020.720p.WEB-DL-GRP", seeders: 500 }),
      fakeResult({ title: "Movie.2020.720p.HDTV.x264-GRP", seeders: 400 }),
      fakeResult({ title: "Movie.2020.1080p.BluRay.x264-GRP", seeders: 5 }),
    ];
    const { qualityRank } = await import("../src/services/quality.js");

    const best = await chooseBestResult(results, allowed, "WEBDL-1080p", null, 0, null, new Set(), "movie", null, null, null, {
      upgradeFromRank: qualityRank("WEBDL-720p"),
    });

    expect(best?.quality).toBe("Bluray-1080p");
  });

  it("treats a size of 0 as unknown, not as a 0-byte file failing a minimum size or matching a size format", async () => {
    const { loadQualityCaches } = await import("../src/services/quality.js");
    const profileId = await insertProfile([], "");
    const formatId = Number(
      (await db.prepare("INSERT INTO custom_formats (name, patterns) VALUES (?, ?)").run(`Tiny ${Math.random()}`, JSON.stringify([{ type: "size", maxMb: 500 }])))
        .lastInsertRowid
    );
    await db.prepare("INSERT INTO quality_profile_format_scores (quality_profile_id, custom_format_id, score) VALUES (?, ?, -1000)").run(profileId, formatId);
    await db.prepare("UPDATE qualities SET min_size_mb = 1000 WHERE name = 'WEBDL-1080p'").run();
    await loadQualityCaches();
    try {
      const unknownSize = fakeResult({ title: "Movie.2020.1080p.WEB-DL-GRP", size: 0 });
      const tooSmall = fakeResult({ title: "Movie.2020.1080p.WEB-DL-GRP", size: 200_000_000 });

      expect((await chooseBestResult([unknownSize], [], "", profileId, 0, null, new Set(), "movie"))?.result).toBe(unknownSize);
      expect(await chooseBestResult([tooSmall], [], "", profileId, 0, null, new Set(), "movie")).toBeNull();
    } finally {
      await db.prepare("UPDATE qualities SET min_size_mb = NULL WHERE name = 'WEBDL-1080p'").run();
      await db.prepare("DELETE FROM custom_formats WHERE id = ?").run(formatId);
      await loadQualityCaches();
    }
  });
});

describe("pickClientForProtocol — deterministic choice between clients", () => {
  it("prefers the protocol's own preference order over list order", () => {
    const clients = [
      { id: 1, type: "realdebrid" },
      { id: 2, type: "qbittorrent" },
    ] as any[];
    expect(pickClientForProtocol(clients, "torrent")?.id).toBe(2);
  });

  it("breaks a tie between two clients of the same type by id, whatever order they're listed in", () => {
    const clients = [
      { id: 7, type: "qbittorrent" },
      { id: 3, type: "qbittorrent" },
    ] as any[];
    expect(pickClientForProtocol(clients, "torrent")?.id).toBe(3);
  });
});

describe("isReleaseAvailableForSearch — a zero-day 'released' delay", () => {
  it("honours a configured delay of 0 days instead of reading it as the 90-day default", () => {
    setSetting("minimumAvailabilityReleasedDelayDays", "0");
    try {
      const yesterday = new Date(Date.now() - 86_400_000).toISOString();
      expect(isReleaseAvailableForSearch({ minimumAvailability: "released", releaseDate: yesterday } as any)).toBe(true);
    } finally {
      setSetting("minimumAvailabilityReleasedDelayDays", "90");
    }
  });
});

describe("runAutoSearch — decisions", () => {
  it("grabs the best torrent instead of skipping when the top release is an NZB and only a torrent client exists", async () => {
    await insertClient();
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const profileId = await insertProfile(["WEBDL-1080p", "Bluray-1080p"], "Bluray-1080p");
    await insertMovie({ quality_profile_id: profileId });
    searchAllIndexers.mockResolvedValue([
      fakeResult({ title: "The.Matrix.1999.1080p.BluRay.x264-NZB", protocol: "usenet", downloadUrl: "https://nzb/1" }),
      fakeResult({ title: "The.Matrix.1999.1080p.WEB-DL-TOR", downloadUrl: "magnet:?xt=torrent" }),
    ]);

    await runAutoSearch();

    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
    expect(adapter.addDownload.mock.calls[0][1]).toBe("magnet:?xt=torrent");
  });

  it("grabs a missing book even though the author's quality profile only lists video tiers", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    const profileId = await insertProfile(["SD", "WEBDL-1080p"], "WEBDL-1080p");
    const authorId = Number(
      (
        await db
          .prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, status, quality_profile_id) VALUES ('author','Author','author',1,0,'missing',?)`)
          .run(profileId)
      ).lastInsertRowid
    );
    const bookId = Number((await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, 'Book', 1, 0)").run(authorId)).lastInsertRowid);
    searchAllIndexers.mockResolvedValue([fakeResult({ title: "Author - Book (2010) [EPUB]" })]);

    await runAutoSearch();

    const row = (await db.prepare("SELECT sub_item_id FROM queue WHERE media_item_id = ?").get(authorId)) as any;
    expect(row).toEqual({ sub_item_id: bookId });
  });

  it("grabs only the release that names the missing album, not a better-seeded discography or other album", async () => {
    await insertClient();
    const adapter = urlKeyedAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const artistId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, status) VALUES ('artist','Band','band',1,0,'missing')`).run()).lastInsertRowid
    );
    await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, 'Debut', 1, 0)").run(artistId);
    searchAllIndexers.mockResolvedValue([
      fakeResult({ title: "Band - Discography (2001-2020) [FLAC]", seeders: 900, downloadUrl: "magnet:?xt=discography" }),
      fakeResult({ title: "Band - Second Album (2004) [FLAC]", seeders: 800, downloadUrl: "magnet:?xt=other" }),
      fakeResult({ title: "Band - Debut (2001) [FLAC]", seeders: 5, downloadUrl: "magnet:?xt=debut" }),
    ]);

    await runAutoSearch();

    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
    expect(adapter.addDownload.mock.calls[0][1]).toBe("magnet:?xt=debut");
  });

  it("sends a season pack found for several missing episodes only once", async () => {
    await insertClient();
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const showId = await insertSeries();
    for (let e = 1; e <= 3; e++) await insertEpisode(showId, 1, e);
    searchAllIndexers.mockResolvedValue([fakeResult({ title: "Show.S01.1080p.BluRay-GRP" })]);

    await runAutoSearch();

    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
    const rows = (await db.prepare("SELECT season_number FROM queue WHERE media_item_id = ?").all(showId)) as any[];
    expect(rows).toEqual([{ season_number: 1 }]);
  });

  it("tries the next-best release when the client refuses one, and still searches the remaining episodes", async () => {
    await insertClient();
    const adapter = urlKeyedAdapter();
    adapter.addDownload.mockImplementation(async (_client: unknown, url: string) => {
      if (url === "https://dead/e1.torrent") throw new Error("Failed to fetch release file for blackhole: HTTP 404");
      return { downloadId: url };
    });
    getDownloadClientAdapter.mockReturnValue(adapter);
    const showId = await insertSeries();
    const e1 = await insertEpisode(showId, 1, 1);
    const e2 = await insertEpisode(showId, 1, 2);
    searchAllIndexers.mockImplementation(async (_indexers: unknown, query: string) =>
      query === "Show S01E01"
        ? [
            fakeResult({ title: "Show.S01E01.1080p.WEB-DL-DEAD", seeders: 900, downloadUrl: "https://dead/e1.torrent" }),
            fakeResult({ title: "Show.S01E01.1080p.WEB-DL-GOOD", seeders: 5, downloadUrl: "magnet:?xt=e1" }),
          ]
        : [fakeResult({ title: "Show.S01E02.1080p.WEB-DL-GRP", downloadUrl: "magnet:?xt=e2" })]
    );

    await runAutoSearch();

    const rows = (await db.prepare("SELECT episode_id, download_id FROM queue WHERE media_item_id = ? ORDER BY episode_id").all(showId)) as any[];
    expect(rows).toEqual([
      { episode_id: e1, download_id: "magnet:?xt=e1" },
      { episode_id: e2, download_id: "magnet:?xt=e2" },
    ]);
  });

  it("keeps searching a collection's remaining sub-items when one grab throws", async () => {
    await insertClient();
    const adapter = urlKeyedAdapter();
    adapter.addDownload.mockImplementation(async (_client: unknown, url: string) => {
      if (url === "https://peer-offline/1") throw new Error("slskd enqueue failed: 404");
      return { downloadId: url };
    });
    getDownloadClientAdapter.mockReturnValue(adapter);
    const artistId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, status) VALUES ('artist','Band','band',1,0,'missing')`).run()).lastInsertRowid
    );
    await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, 'First', 1, 0)").run(artistId);
    const second = Number((await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, 'Second', 1, 0)").run(artistId)).lastInsertRowid);
    searchAllIndexers.mockImplementation(async (_indexers: unknown, query: string) =>
      query === "Band First" ? [fakeResult({ title: "Band - First [FLAC]", downloadUrl: "https://peer-offline/1" })] : [fakeResult({ title: "Band - Second [FLAC]", downloadUrl: "magnet:?xt=second" })]
    );

    await runAutoSearch();

    const rows = (await db.prepare("SELECT sub_item_id FROM queue WHERE media_item_id = ?").all(artistId)) as any[];
    expect(rows).toEqual([{ sub_item_id: second }]);
  });

  it("stops sending grabs to a download client it can't reach instead of trying release after release, target after target", async () => {
    await insertClient();
    const unreachable = Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8080"), { code: "ECONNREFUSED" }),
    });
    const adapter = urlKeyedAdapter({ addDownload: vi.fn().mockRejectedValue(unreachable) });
    getDownloadClientAdapter.mockReturnValue(adapter);
    await insertMovie({ title: "First", sort_title: "first" });
    await insertMovie({ title: "Second", sort_title: "second" });
    searchAllIndexers.mockResolvedValue([
      fakeResult({ title: "Movie.2020.1080p.WEB-DL-A", seeders: 900, downloadUrl: "magnet:?xt=a" }),
      fakeResult({ title: "Movie.2020.1080p.WEB-DL-B", seeders: 500, downloadUrl: "magnet:?xt=b" }),
      fakeResult({ title: "Movie.2020.1080p.WEB-DL-C", seeders: 100, downloadUrl: "magnet:?xt=c" }),
    ]);

    await runAutoSearch();

    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
    expect(searchAllIndexers).toHaveBeenCalledTimes(1);
    expect(await db.prepare("SELECT * FROM queue").all()).toEqual([]);
  });

  it("reports a client refusing AoNarr's login after one attempt, and leaves it out of the rest of a bulk search", async () => {
    await insertClient();
    const adapter = urlKeyedAdapter({ addDownload: vi.fn().mockRejectedValue(new Error('Failed to authenticate with qBittorrent client "Test Client"')) });
    getDownloadClientAdapter.mockReturnValue(adapter);
    const first = await insertMovie();
    const second = await insertMovie({ title: "Heat", sort_title: "heat", year: 1995 });
    searchAllIndexers.mockResolvedValue([
      fakeResult({ title: "Movie.2020.1080p.WEB-DL-A", seeders: 900, downloadUrl: "magnet:?xt=a" }),
      fakeResult({ title: "Movie.2020.1080p.WEB-DL-B", seeders: 500, downloadUrl: "magnet:?xt=b" }),
    ]);

    const results = await searchAndGrabTargets([{ mediaItemId: first.id }, { mediaItemId: second.id }]);

    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
    expect(searchAllIndexers).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.grabbed)).toEqual([false, false]);
    for (const r of results) expect(r.error).toContain("Failed to authenticate");
  });

  it("still tries the next release when only the release's own file couldn't be fetched", async () => {
    await insertClient({ type: "realdebrid" });
    const adapter = urlKeyedAdapter();
    adapter.addDownload.mockImplementation(async (_client: unknown, url: string) => {
      // A debrid client fetches a .torrent URL itself: the indexer behind it can be the one that's down.
      if (url === "https://indexer-down/1.torrent") {
        throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) });
      }
      if (url === "https://indexer/2.torrent") throw new Error("Failed to resolve download URL: HTTP 403");
      return { downloadId: url };
    });
    getDownloadClientAdapter.mockReturnValue(adapter);
    const movie = await insertMovie();
    searchAllIndexers.mockResolvedValue([
      fakeResult({ title: "The.Matrix.1999.1080p.WEB-DL-A", seeders: 900, downloadUrl: "https://indexer-down/1.torrent" }),
      fakeResult({ title: "The.Matrix.1999.1080p.WEB-DL-B", seeders: 500, downloadUrl: "https://indexer/2.torrent" }),
      fakeResult({ title: "The.Matrix.1999.1080p.WEB-DL-C", seeders: 100, downloadUrl: "magnet:?xt=c" }),
    ]);

    const [result] = await searchAndGrabTargets([{ mediaItemId: movie.id }]);

    expect(result.grabbed).toBe(true);
    expect(adapter.addDownload.mock.calls.map((c) => c[1])).toEqual(["https://indexer-down/1.torrent", "https://indexer/2.torrent", "magnet:?xt=c"]);
  });

  it("never reads an indexer's API key in a release URL quoted by a failed fetch as the client refusing its login", async () => {
    await insertClient({ type: "realdebrid" });
    const adapter = urlKeyedAdapter();
    adapter.addDownload.mockImplementation(async (_client: unknown, url: string) => {
      if (url.includes("/1/")) throw new Error(`Too many redirects resolving download URL "${url}"`);
      if (url.includes("/2/")) throw new Error(`Redirect from "${url}" had no Location header`);
      return { downloadId: url };
    });
    getDownloadClientAdapter.mockReturnValue(adapter);
    const first = await insertMovie();
    const second = await insertMovie({ title: "Heat", sort_title: "heat", year: 1995 });
    searchAllIndexers.mockImplementation(async (_indexers: unknown, query: string) => [
      fakeResult({ title: "Release.1080p.WEB-DL-A", seeders: 900, downloadUrl: `http://prowlarr:9696/1/download?apikey=abc&file=${query}` }),
      fakeResult({ title: "Release.1080p.WEB-DL-B", seeders: 500, downloadUrl: `http://prowlarr:9696/2/download?apikey=abc&file=${query}` }),
      fakeResult({ title: "Release.1080p.WEB-DL-C", seeders: 100, downloadUrl: `magnet:?xt=${query}` }),
    ]);

    const results = await searchAndGrabTargets([{ mediaItemId: first.id }, { mediaItemId: second.id }]);

    expect(results.map((r) => r.grabbed)).toEqual([true, true]);
    expect(adapter.addDownload).toHaveBeenCalledTimes(6);
  });

  it("starts only a few direct yt-dlp downloads per pass, counting ones already running", async () => {
    const ytClient = await insertClient({ type: "ytdlp" });
    const adapter = urlKeyedAdapter({
      getStatus: vi.fn(async (_client: unknown, ids: string[]) => ids.map((id) => ({ downloadId: id, progress: 0.5, status: "downloading" }))),
    });
    getDownloadClientAdapter.mockReturnValue(adapter);
    const channelId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, status) VALUES ('video','Channel','channel',1,0,'missing')`).run()).lastInsertRowid
    );
    for (let i = 1; i <= 6; i++) {
      await db
        .prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, external_provider, external_id) VALUES (?, ?, 1, 0, 'youtube', ?)")
        .run(channelId, `Video ${i}`, `vid${i}`);
    }
    // One download from an earlier pass is still running.
    await db.prepare("INSERT INTO queue (media_item_id, title, download_client_id, download_id, status) VALUES (?, 'Earlier', ?, 'running-1', 'downloading')").run(channelId, ytClient.id);

    await runAutoSearch();

    expect(adapter.addDownload).toHaveBeenCalledTimes(2);
  });
});

describe("searchAndGrabTargets — upgrades and whole-item targets", () => {
  it("only grabs a real upgrade for a target that already has a file, even when the caller sends no upgradeFromQuality", async () => {
    await insertClient();
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const profileId = await insertProfile(["HDTV-720p", "WEBDL-720p", "WEBDL-1080p", "Bluray-1080p"], "WEBDL-1080p");
    const movie = await insertMovie({ quality_profile_id: profileId });
    await giveFile("media_items", movie.id, "WEBDL-720p");
    searchAllIndexers.mockResolvedValue([fakeResult({ title: "The.Matrix.1999.720p.WEB-DL-GRP" }), fakeResult({ title: "The.Matrix.1999.720p.HDTV.x264-GRP" })]);

    const [result] = await searchAndGrabTargets([{ mediaItemId: movie.id }]);

    expect(result).toEqual({ mediaItemId: movie.id, grabbed: false, error: "No release found that's an upgrade over WEBDL-720p" });
    expect(adapter.addDownload).not.toHaveBeenCalled();
  });

  it("never replaces a file above the cutoff with the cutoff quality", async () => {
    await insertClient();
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const profileId = await insertProfile(["WEBDL-1080p", "Bluray-1080p", "Remux-2160p"], "WEBDL-1080p");
    const movie = await insertMovie({ quality_profile_id: profileId });
    await giveFile("media_items", movie.id, "Remux-2160p");
    searchAllIndexers.mockResolvedValue([fakeResult({ title: "The.Matrix.1999.1080p.WEB-DL-GRP" })]);

    const [result] = await searchAndGrabTargets([{ mediaItemId: movie.id }]);

    expect(result.grabbed).toBe(false);
    expect(adapter.addDownload).not.toHaveBeenCalled();
  });

  it("never searches for a file that already meets the profile's cutoff, and still upgrades one below it", async () => {
    await insertClient();
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const profileId = await insertProfile(["WEBDL-720p", "WEBDL-1080p", "Remux-2160p"], "WEBDL-1080p");
    const atCutoff = await insertMovie({ quality_profile_id: profileId });
    await giveFile("media_items", atCutoff.id, "WEBDL-1080p");
    const belowCutoff = await insertMovie({ title: "Heat", sort_title: "heat", year: 1995, quality_profile_id: profileId });
    await giveFile("media_items", belowCutoff.id, "WEBDL-720p");
    searchAllIndexers.mockResolvedValue([fakeResult({ title: "Movie.2160p.BluRay.REMUX.HEVC.DTS-HD.MA-GRP", size: 70_000_000_000 })]);

    const results = await searchAndGrabTargets([{ mediaItemId: atCutoff.id }, { mediaItemId: belowCutoff.id }]);

    expect(results).toEqual([
      { mediaItemId: atCutoff.id, grabbed: false, error: "Already meets the profile's cutoff (WEBDL-1080p)" },
      { mediaItemId: belowCutoff.id, grabbed: true },
    ]);
    expect(searchAllIndexers).toHaveBeenCalledTimes(1);
    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
  });

  it("gates an episode that already has a file the same way", async () => {
    await insertClient();
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const showId = await insertSeries();
    const epId = await insertEpisode(showId, 1, 1);
    await giveFile("episodes", epId, "WEBDL-1080p");
    searchAllIndexers.mockResolvedValue([fakeResult({ title: "Show.S01E01.720p.WEB-DL-GRP" })]);

    const [result] = await searchAndGrabTargets([{ mediaItemId: showId, episodeId: epId }]);

    expect(result.grabbed).toBe(false);
    expect(adapter.addDownload).not.toHaveBeenCalled();
  });

  it("takes an allowed above-cutoff upgrade even when a release at the current quality is also on offer", async () => {
    await insertClient();
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const profileId = await insertProfile(["HDTV-720p", "WEBDL-720p", "WEBDL-1080p", "Bluray-1080p"], "WEBDL-1080p");
    const movie = await insertMovie({ quality_profile_id: profileId });
    await giveFile("media_items", movie.id, "WEBDL-720p");
    searchAllIndexers.mockResolvedValue([
      fakeResult({ title: "The.Matrix.1999.720p.WEB-DL-GRP", seeders: 500, downloadUrl: "magnet:?xt=same" }),
      fakeResult({ title: "The.Matrix.1999.720p.HDTV.x264-GRP", seeders: 400, downloadUrl: "magnet:?xt=worse" }),
      fakeResult({ title: "The.Matrix.1999.1080p.BluRay.x264-GRP", seeders: 5, downloadUrl: "magnet:?xt=upgrade" }),
    ]);

    const [result] = await searchAndGrabTargets([{ mediaItemId: movie.id, upgradeFromQuality: "WEBDL-720p" }]);

    expect(result.grabbed).toBe(true);
    expect(adapter.addDownload.mock.calls[0][1]).toBe("magnet:?xt=upgrade");
  });

  it("searches a show target's missing monitored episodes one by one instead of grabbing a release for the show", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
    const showId = await insertSeries();
    const e1 = await insertEpisode(showId, 1, 1);
    const e2 = await insertEpisode(showId, 1, 2);
    const withFile = await insertEpisode(showId, 1, 3);
    await giveFile("episodes", withFile, "WEBDL-1080p");
    searchAllIndexers.mockImplementation(async (_indexers: unknown, query: string) =>
      query === "Show S01E01"
        ? [fakeResult({ title: "Show.S01E01.1080p.WEB-DL-GRP", downloadUrl: "magnet:?xt=e1" }), fakeResult({ title: "Show.S03E07.2160p.WEB-DL-GRP", seeders: 999, downloadUrl: "magnet:?xt=wrong" })]
        : query === "Show S01E02"
        ? [fakeResult({ title: "Show.S01E02.1080p.WEB-DL-GRP", downloadUrl: "magnet:?xt=e2" })]
        : [fakeResult({ title: "Show.S03E07.2160p.WEB-DL-GRP", downloadUrl: "magnet:?xt=wrong" })]
    );

    const [result] = await searchAndGrabTargets([{ mediaItemId: showId }]);

    // The season is looked for as a pack first (nothing is found), then each missing episode alone.
    expect(result).toEqual({ mediaItemId: showId, grabbed: true, childrenSearched: 3, childrenGrabbed: 2 });
    expect(searchAllIndexers.mock.calls.map((c) => c[1])).toEqual(["Show S01", "Show S01E01", "Show S01E02"]);
    const rows = (await db.prepare("SELECT episode_id, download_id FROM queue WHERE media_item_id = ? ORDER BY episode_id").all(showId)) as any[];
    expect(rows).toEqual([
      { episode_id: e1, download_id: "magnet:?xt=e1" },
      { episode_id: e2, download_id: "magnet:?xt=e2" },
    ]);
  });

  it("searches an artist target's missing albums one by one", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
    const artistId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, status) VALUES ('artist','Band','band',1,0,'missing')`).run()).lastInsertRowid
    );
    const album = Number((await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, 'Album', 1, 0)").run(artistId)).lastInsertRowid);
    await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, 'Unwanted', 0, 0)").run(artistId);
    searchAllIndexers.mockResolvedValue([fakeResult({ title: "Band - Album (2001) [FLAC]", downloadUrl: "magnet:?xt=album" })]);

    const [result] = await searchAndGrabTargets([{ mediaItemId: artistId }]);

    expect(result).toMatchObject({ grabbed: true, childrenSearched: 1, childrenGrabbed: 1 });
    expect(searchAllIndexers.mock.calls.map((c) => c[1])).toEqual(["Band Album"]);
    const rows = (await db.prepare("SELECT sub_item_id FROM queue WHERE media_item_id = ?").all(artistId)) as any[];
    expect(rows).toEqual([{ sub_item_id: album }]);
  });

  it("doesn't search the rest of a show target's season once a pack for it has been grabbed", async () => {
    await insertClient();
    const adapter = urlKeyedAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const showId = await insertSeries();
    for (let e = 1; e <= 3; e++) await insertEpisode(showId, 1, e);
    await insertEpisode(showId, 2, 1);
    searchAllIndexers.mockImplementation(async (_indexers: unknown, query: string) =>
      query.startsWith("Show S01")
        ? [fakeResult({ title: "Show.S01.1080p.WEB-DL-GRP", downloadUrl: "magnet:?xt=s1-pack" })]
        : [fakeResult({ title: "Show.S02E01.1080p.WEB-DL-GRP", downloadUrl: "magnet:?xt=s2e1" })]
    );

    const [result] = await searchAndGrabTargets([{ mediaItemId: showId }]);

    // One search for season 1's pack (grabbed, so its three episodes are not searched alone), and season 2's one episode.
    expect(result).toEqual({ mediaItemId: showId, grabbed: true, childrenSearched: 2, childrenGrabbed: 2 });
    expect(searchAllIndexers.mock.calls.map((c) => c[1])).toEqual(["Show S01", "Show S02E01"]);
    expect(adapter.addDownload).toHaveBeenCalledTimes(2);
  });

  it("keeps a show target that names a season to that season's wanted episodes", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
    const showId = await insertSeries();
    await insertEpisode(showId, 1, 1);
    const s2e1 = await insertEpisode(showId, 2, 1);
    const s2e2 = await insertEpisode(showId, 2, 2);
    const s2withFile = await insertEpisode(showId, 2, 3);
    await giveFile("episodes", s2withFile, "WEBDL-1080p");
    const s2unmonitored = await insertEpisode(showId, 2, 4);
    await db.prepare("UPDATE episodes SET monitored = 0 WHERE id = ?").run(s2unmonitored);
    searchAllIndexers.mockImplementation(async (_indexers: unknown, query: string) => {
      const episode = /^Show (S02E0[12])$/.exec(query)?.[1];
      return episode ? [fakeResult({ title: `Show.${episode}.1080p.WEB-DL-GRP`, downloadUrl: `magnet:?xt=${episode}` })] : [];
    });

    const [result] = await searchAndGrabTargets([{ mediaItemId: showId, seasonNumber: 2 }]);

    expect(result).toEqual({ mediaItemId: showId, seasonNumber: 2, grabbed: true, childrenSearched: 2, childrenGrabbed: 2 });
    // No pack is looked for: the season's other episodes are on disk or not monitored.
    expect(searchAllIndexers.mock.calls.map((c) => c[1])).toEqual(["Show S02E01", "Show S02E02"]);
    const rows = (await db.prepare("SELECT episode_id FROM queue WHERE media_item_id = ? ORDER BY episode_id").all(showId)) as any[];
    expect(rows).toEqual([{ episode_id: s2e1 }, { episode_id: s2e2 }]);
  });

  it("reports a season with nothing left to search", async () => {
    const showId = await insertSeries();
    await insertEpisode(showId, 1, 1);

    const [result] = await searchAndGrabTargets([{ mediaItemId: showId, seasonNumber: 2 }]);

    expect(result).toEqual({ mediaItemId: showId, seasonNumber: 2, grabbed: false, error: "No monitored episodes to search" });
    expect(searchAllIndexers).not.toHaveBeenCalled();
  });

  it("reports a show with nothing left to search instead of searching the show as a whole", async () => {
    const showId = await insertSeries();

    const [result] = await searchAndGrabTargets([{ mediaItemId: showId }]);

    expect(result).toEqual({ mediaItemId: showId, grabbed: false, error: "No monitored episodes to search" });
    expect(searchAllIndexers).not.toHaveBeenCalled();
  });

  it("grabs a YouTube video target straight through yt-dlp rather than searching indexers for it", async () => {
    const ytClient = await insertClient({ type: "ytdlp" });
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const channelId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, status) VALUES ('video','Channel','channel',1,0,'missing')`).run()).lastInsertRowid
    );
    const videoId = Number(
      (
        await db
          .prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, external_provider, external_id) VALUES (?, 'A Video', 1, 0, 'youtube', 'abc123')")
          .run(channelId)
      ).lastInsertRowid
    );

    const [result] = await searchAndGrabTargets([{ mediaItemId: channelId, subItemId: videoId }]);

    expect(result.grabbed).toBe(true);
    expect(searchAllIndexers).not.toHaveBeenCalled();
    expect(adapter.addDownload).toHaveBeenCalledWith(expect.objectContaining({ id: ytClient.id }), "https://www.youtube.com/watch?v=abc123", null, "A Video", "http");
  });
});

describe("runAutoUpgrade / retryFailedGrab — quota and upgrade gates", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("runAutoUpgrade skips a candidate whose root folder is over its quota", async () => {
    setSetting("autoUpgradeEnabled", "1");
    const folderPath = "/upgrade-quota-test";
    const folder = Number(
      (await db.prepare("INSERT INTO root_folders (path, media_type, quota_percent, pause_grabs_at_quota) VALUES (?, 'movie', 50, 1)").run(folderPath)).lastInsertRowid
    );
    stubOverQuotaFolder(folderPath);
    const movie = await insertMovie({ root_folder_id: folder });
    await insertClient();
    findUpgradeCandidates.mockResolvedValue([{ mediaItemId: movie.id, currentQuality: "SD", cutoff: "WEBDL-1080p", profileName: "P", target: movie.title }]);

    await runAutoUpgrade();

    expect(searchAllIndexers).not.toHaveBeenCalled();
  });

  it("retryFailedGrab notifies instead of re-grabbing into a root folder that's over its quota", async () => {
    const folderPath = "/retry-quota-test";
    const folder = Number(
      (await db.prepare("INSERT INTO root_folders (path, media_type, quota_percent, pause_grabs_at_quota) VALUES (?, 'movie', 50, 1)").run(folderPath)).lastInsertRowid
    );
    stubOverQuotaFolder(folderPath);
    const movie = await insertMovie({ root_folder_id: folder });

    await retryFailedGrab({ id: 1, mediaItemId: movie.id, title: "Bad.Release", episodeId: null, subItemId: null, retryCount: 0 } as any, "corrupt file");

    expect(searchAllIndexers).not.toHaveBeenCalled();
    expect(notifyFailed).toHaveBeenCalledWith(movie.title, expect.stringContaining("quota"), expect.objectContaining({ mediaItemId: expect.any(Number) }));
  });

  it("retryFailedGrab only replaces a failed upgrade with a release that's still an upgrade over the file on disk", async () => {
    await insertClient();
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const profileId = await insertProfile(["WEBDL-720p", "WEBDL-1080p", "Bluray-1080p"], "Bluray-1080p");
    const movie = await insertMovie({ quality_profile_id: profileId });
    await giveFile("media_items", movie.id, "WEBDL-1080p");
    searchAllIndexers.mockResolvedValue([fakeResult({ title: "The.Matrix.1999.1080p.WEB-DL-OTHER" }), fakeResult({ title: "The.Matrix.1999.720p.WEB-DL-GRP" })]);

    await retryFailedGrab(
      { id: 1, mediaItemId: movie.id, title: "The.Matrix.1999.1080p.BluRay.x264-GRP", episodeId: null, subItemId: null, retryCount: 0 } as any,
      "Stalled: no progress for over 6h"
    );

    expect(adapter.addDownload).not.toHaveBeenCalled();
    expect(notifyFailed).toHaveBeenCalledWith(movie.title, expect.stringContaining("upgrade over WEBDL-1080p"), expect.objectContaining({ mediaItemId: expect.any(Number) }));
  });

  it("retryFailedGrab grabs no replacement for a file that already meets the profile's cutoff", async () => {
    await insertClient();
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const profileId = await insertProfile(["WEBDL-1080p", "Remux-2160p"], "WEBDL-1080p");
    const movie = await insertMovie({ quality_profile_id: profileId });
    await giveFile("media_items", movie.id, "WEBDL-1080p");
    searchAllIndexers.mockResolvedValue([fakeResult({ title: "The.Matrix.1999.2160p.BluRay.REMUX.HEVC-OTHER" })]);

    await retryFailedGrab(
      { id: 1, mediaItemId: movie.id, title: "The.Matrix.1999.2160p.BluRay.REMUX.HEVC-BAD", episodeId: null, subItemId: null, retryCount: 0 } as any,
      "Download failed at the download client"
    );

    expect(searchAllIndexers).not.toHaveBeenCalled();
    expect(adapter.addDownload).not.toHaveBeenCalled();
    expect(notifyFailed).toHaveBeenCalledWith(movie.title, expect.stringContaining("already meets the profile's cutoff (WEBDL-1080p)"), expect.objectContaining({ mediaItemId: expect.any(Number) }));
  });

  it("retryFailedGrab only replaces a failed season pack with one better than every episode file it would replace", async () => {
    await insertClient();
    const adapter = urlKeyedAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const showId = await insertSeries();
    await giveFile("episodes", await insertEpisode(showId, 2, 1), "WEBDL-720p");
    await giveFile("episodes", await insertEpisode(showId, 2, 2), "Bluray-1080p");
    await insertEpisode(showId, 2, 3);
    const failed = { id: 1, mediaItemId: showId, title: "Show.S02.2160p.WEB-DL-BAD", episodeId: null, subItemId: null, seasonNumber: 2, retryCount: 0 } as any;

    searchAllIndexers.mockResolvedValue([fakeResult({ title: "Show.S02.1080p.WEB-DL-GRP", seeders: 900, downloadUrl: "magnet:?xt=worse" })]);
    await retryFailedGrab(failed, "Download failed at the download client");
    expect(adapter.addDownload).not.toHaveBeenCalled();
    expect(notifyFailed).toHaveBeenCalledWith("Show", expect.stringContaining("upgrade over Bluray-1080p"), expect.objectContaining({ mediaItemId: expect.any(Number) }));

    searchAllIndexers.mockResolvedValue([
      fakeResult({ title: "Show.S02.1080p.WEB-DL-GRP", seeders: 900, downloadUrl: "magnet:?xt=worse" }),
      fakeResult({ title: "Show.S02.2160p.WEB-DL-GOOD", seeders: 5, downloadUrl: "magnet:?xt=better" }),
    ]);
    await retryFailedGrab(failed, "Download failed at the download client");
    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
    expect(adapter.addDownload.mock.calls[0][1]).toBe("magnet:?xt=better");
  });

  it("retryFailedGrab never searches indexers to replace a failed yt-dlp grab", async () => {
    await insertClient();
    const channelId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, status) VALUES ('video','First We Feast','first we feast',1,0,'missing')`).run())
        .lastInsertRowid
    );
    const videoId = Number(
      (
        await db
          .prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, external_provider, external_id) VALUES (?, 'Hot Ones - Season 20 Finale', 1, 0, 'youtube', 'v1')")
          .run(channelId)
      ).lastInsertRowid
    );
    searchAllIndexers.mockResolvedValue([fakeResult({ title: "Hot.Ones.S20E12.1080p.WEB-DL-GRP" })]);

    await retryFailedGrab(
      { id: 1, mediaItemId: channelId, title: "Hot Ones - Season 20 Finale", episodeId: null, subItemId: videoId, retryCount: 0 } as any,
      "Download failed at the download client"
    );

    expect(searchAllIndexers).not.toHaveBeenCalled();
    expect(notifyFailed).toHaveBeenCalledWith("First We Feast", "Download failed at the download client", expect.objectContaining({ mediaItemId: expect.any(Number) }));
  });
});

describe("checkVideoChannels — direct download budget", () => {
  it("grabs only a few of a channel's new uploads at once, leaving the rest monitored for auto-search", async () => {
    const channelId = Number(
      (
        await db
          .prepare(`INSERT INTO media_items (type, title, sort_title, monitored, has_file, external_ids, status) VALUES ('video','Channel','channel',1,0,?,'missing')`)
          .run(JSON.stringify({ youtube: "UC123" }))
      ).lastInsertRowid
    );
    await insertClient({ type: "ytdlp" });
    const adapter = urlKeyedAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    notifyGrabbed.mockResolvedValue(undefined);
    const children = Array.from({ length: 6 }, (_, i) => ({ title: `Upload ${i}`, releaseDate: null, externalId: `up${i}` }));
    fetchCollectionChildrenFor.mockResolvedValue({ provider: "youtube", children });

    await checkVideoChannels();

    expect(adapter.addDownload).toHaveBeenCalledTimes(3);
    const monitored = (await db.prepare("SELECT COUNT(*) AS n FROM sub_items WHERE media_item_id = ? AND monitored = 1").get(channelId)) as { n: number | string };
    expect(Number(monitored.n)).toBe(6);
  });
});

// ---------------------------------------------------------------------------
// Downloads that never progress, unseeded torrents, library-side import failures, skipped imports
// ---------------------------------------------------------------------------

async function insertActiveQueueRow(
  clientId: number | null,
  opts: { status?: string; downloadId?: string; progress?: number; addedHoursAgo?: number; updatedHoursAgo?: number } = {}
): Promise<{ id: number; mediaItemId: number }> {
  const { status = "downloading", downloadId = "dl-1", progress = 0, addedHoursAgo = 8, updatedHoursAgo = 0 } = opts;
  const movie = await insertMovie({ title: `Movie ${Math.random()}`, sort_title: "x" });
  const result = await db
    .prepare(
      `INSERT INTO queue (media_item_id, title, download_client_id, download_id, status, progress, added_at, updated_at)
       VALUES (?, 'Some.Release.2020.1080p.WEB-DL-GRP', ?, ?, ?, ?, ${nowOffsetHoursExpr(db, -addedHoursAgo)}, ${nowOffsetHoursExpr(db, -updatedHoursAgo)})`
    )
    .run(movie.id, clientId, downloadId, status, progress);
  return { id: Number(result.lastInsertRowid), mediaItemId: movie.id };
}

/** Runs `fn` with Date.now() moved `hours` ahead; the database's own clock is left alone. */
async function atClockOffset<T>(hours: number, fn: () => Promise<T>): Promise<T> {
  const realNow = Date.now.bind(Date);
  const spy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + hours * 3_600_000);
  try {
    return await fn();
  } finally {
    spy.mockRestore();
  }
}

async function queueStatus(id: number): Promise<string | undefined> {
  return ((await db.prepare("SELECT status FROM queue WHERE id = ?").get(id)) as { status: string } | undefined)?.status;
}

async function blocklistedTitles(mediaItemId: number): Promise<string[]> {
  return ((await db.prepare("SELECT release_title FROM blocklist WHERE media_item_id = ?").all(mediaItemId)) as { release_title: string }[]).map(
    (r) => r.release_title
  );
}

describe("cleanupStalledDownloads — downloads that never made progress", () => {
  it("fails, blocklists and retries a download its client has flagged as stalled at 0% for longer than the threshold", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(
      fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 0, status: "downloading", stalled: true }]) })
    );
    const { id, mediaItemId } = await insertActiveQueueRow(client.id);

    await cleanupStalledDownloads();
    expect(await queueStatus(id)).toBe("downloading");
    await atClockOffset(7, () => cleanupStalledDownloads());

    expect(await queueStatus(id)).toBe("failed");
    expect(await blocklistedTitles(mediaItemId)).toEqual(["Some.Release.2020.1080p.WEB-DL-GRP"]);
    expect(notifyFailed).toHaveBeenCalledWith(expect.any(String), expect.stringContaining("Stalled"), expect.objectContaining({ mediaItemId: expect.any(Number) }));
  });

  it("doesn't fail a download its client has only just flagged as stalled, however long ago it was grabbed", async () => {
    // qBittorrent can hold a healthy torrent in its own queue for hours, then flag it stalled for the
    // minute it spends fetching the torrent's metadata.
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(
      fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 0, status: "downloading", stalled: true }]) })
    );
    const { id, mediaItemId } = await insertActiveQueueRow(client.id, { addedHoursAgo: 30 });

    await cleanupStalledDownloads();

    expect(await queueStatus(id)).toBe("downloading");
    expect(await blocklistedTitles(mediaItemId)).toEqual([]);
    expect(notifyFailed).not.toHaveBeenCalled();
  });

  it("starts the stalled clock over when the client stops flagging the download in between", async () => {
    const client = await insertClient();
    const flagged = [{ downloadId: "dl-1", progress: 0, status: "downloading", stalled: true }];
    const getStatus = vi.fn().mockResolvedValue(flagged);
    getDownloadClientAdapter.mockReturnValue(fakeAdapter({ getStatus }));
    const { id } = await insertActiveQueueRow(client.id, { addedHoursAgo: 30 });

    await cleanupStalledDownloads();
    getStatus.mockResolvedValue([{ downloadId: "dl-1", progress: 0, status: "downloading" }]);
    await atClockOffset(4, () => cleanupStalledDownloads());
    getStatus.mockResolvedValue(flagged);
    await atClockOffset(7, () => cleanupStalledDownloads());
    expect(await queueStatus(id)).toBe("downloading");

    await atClockOffset(14, () => cleanupStalledDownloads());
    expect(await queueStatus(id)).toBe("failed");
  });

  it("counts the time the queue poller has already seen the download flagged stalled", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(
      fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 0, status: "downloading", stalled: true }]) })
    );
    const { id } = await insertActiveQueueRow(client.id);

    await pollQueue();
    await atClockOffset(7, () => cleanupStalledDownloads());

    expect(await queueStatus(id)).toBe("failed");
  });

  it("fails and re-searches a download whose client was deleted, whatever its age, without blocklisting its release", async () => {
    const release = "The.Matrix.1999.1080p.WEB-DL-ORPHANED";
    const movie = await insertMovie();
    await insertClient();
    const adapter = urlKeyedAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    searchAllIndexers.mockResolvedValue([fakeResult({ title: "The.Matrix.1999.1080p.WEB-DL-OTHER", downloadUrl: "magnet:?xt=replacement" })]);
    const id = Number(
      (
        await db
          .prepare(
            `INSERT INTO queue (media_item_id, title, download_client_id, download_id, status, added_at) VALUES (?, ?, NULL, 'dl-gone', 'downloading', ${nowOffsetHoursExpr(db, -1)})`
          )
          .run(movie.id, release)
      ).lastInsertRowid
    );

    await cleanupStalledDownloads();

    expect(await queueStatus(id)).toBeUndefined();
    expect(await blocklistedTitles(movie.id)).toEqual([]);
    expect(await db.prepare("SELECT * FROM release_group_stats WHERE LOWER(release_group) LIKE '%orphaned%'").all()).toEqual([]);
    expect(removeQueueItemDownload).not.toHaveBeenCalled();
    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
    expect(adapter.addDownload.mock.calls[0][1]).toBe("magnet:?xt=replacement");
    const history = (await db.prepare("SELECT data FROM history WHERE media_item_id = ? AND event_type = 'failed'").all(movie.id)) as { data: string }[];
    expect(history.map((h) => JSON.parse(h.data).reason)).toEqual(["Its download client no longer exists"]);
  });

  it("leaves a never-started download the client is still holding in its own queue", async () => {
    const client = await insertClient();
    setSetting("removeFailedDownloads", "1");
    getDownloadClientAdapter.mockReturnValue(
      fakeAdapter({
        getStatus: vi.fn().mockResolvedValue([
          // How qBittorrent's queuedDL and SABnzbd's "Queued" slots are reported today.
          { downloadId: "waiting", progress: 0, status: "downloading" },
          { downloadId: "client-queued", progress: 0, status: "queued" },
        ]),
      })
    );
    const waiting = await insertActiveQueueRow(client.id, { downloadId: "waiting", addedHoursAgo: 30 });
    const clientQueued = await insertActiveQueueRow(client.id, { downloadId: "client-queued", status: "queued", addedHoursAgo: 30 });

    await cleanupStalledDownloads();

    expect(await queueStatus(waiting.id)).toBe("downloading");
    expect(await queueStatus(clientQueued.id)).toBe("queued");
    expect(await blocklistedTitles(waiting.mediaItemId)).toEqual([]);
    expect(await blocklistedTitles(clientQueued.mediaItemId)).toEqual([]);
    expect(removeQueueItemDownload).not.toHaveBeenCalled();
    expect(notifyFailed).not.toHaveBeenCalled();
  });

  it("still fails a download that made progress once and then stopped, whether or not the client flags it", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 0.3, status: "downloading" }]) }));
    const { id } = await insertActiveQueueRow(client.id, { progress: 0.3, addedHoursAgo: 30 });
    await db.prepare(`UPDATE queue SET last_progress_at = ${nowOffsetHoursExpr(db, -8)} WHERE id = ?`).run(id);

    await cleanupStalledDownloads();

    expect(await queueStatus(id)).toBe("failed");
  });

  it("fails a queued download its client no longer reports at all", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter({ getStatus: vi.fn().mockResolvedValue([]) }));
    const { id } = await insertActiveQueueRow(client.id, { status: "queued" });

    await cleanupStalledDownloads();

    expect(await queueStatus(id)).toBe("failed");
  });

  it("leaves a download that's moving again, or that was only grabbed recently", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(
      fakeAdapter({
        getStatus: vi.fn(async (_client: unknown, ids: string[]) =>
          ids.map((downloadId) => ({ downloadId, progress: downloadId === "moving" ? 0.4 : 0, status: "downloading" }))
        ),
      })
    );
    const moving = await insertActiveQueueRow(client.id, { downloadId: "moving" });
    const recent = await insertActiveQueueRow(client.id, { downloadId: "recent", addedHoursAgo: 1 });

    await cleanupStalledDownloads();

    expect(await queueStatus(moving.id)).toBe("downloading");
    expect(await queueStatus(recent.id)).toBe("downloading");
    expect(notifyFailed).not.toHaveBeenCalled();
  });

  it("never fails downloads of an unreachable or disabled client, or of a blackhole", async () => {
    const unreachable = await insertClient({ name: "Down" });
    const disabled = await insertClient({ name: "Off", enabled: 0 });
    const blackhole = await insertClient({ name: "Watch folder", type: "blackhole" });
    const getStatus = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));
    getDownloadClientAdapter.mockReturnValue(fakeAdapter({ getStatus }));
    const rows = [
      await insertActiveQueueRow(unreachable.id, { downloadId: "a" }),
      await insertActiveQueueRow(disabled.id, { downloadId: "b" }),
      await insertActiveQueueRow(blackhole.id, { downloadId: "c" }),
    ];

    await cleanupStalledDownloads();

    for (const row of rows) expect(await queueStatus(row.id)).toBe("downloading");
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(notifyFailed).not.toHaveBeenCalled();
  });
});

describe("chooseBestResult — torrents nobody seeds", () => {
  const allowed = ["WEBDL-1080p", "Bluray-1080p"];

  it("prefers a seeded release of a lower allowed tier over an unseeded one at the top tier", async () => {
    const dead = fakeResult({ title: "Movie.2020.1080p.BluRay.x264-GRP", seeders: 0, downloadUrl: "magnet:?xt=dead" });
    const seeded = fakeResult({ title: "Movie.2020.1080p.WEB-DL-GRP", seeders: 300, downloadUrl: "magnet:?xt=seeded" });

    const best = await chooseBestResult([dead, seeded], allowed, "Bluray-1080p", null, 0, null, new Set(), "movie");

    expect(best).toEqual({ result: seeded, quality: "WEBDL-1080p" });
  });

  it("still takes an unseeded torrent when nothing else is on offer, and never counts unknown seeders or usenet as unseeded", async () => {
    const dead = fakeResult({ title: "Movie.2020.1080p.BluRay.x264-GRP", seeders: 0, downloadUrl: "magnet:?xt=dead" });
    const seeded = fakeResult({ title: "Movie.2020.1080p.WEB-DL-GRP", seeders: 300, downloadUrl: "magnet:?xt=seeded" });
    const unknownSeeders = fakeResult({ title: "Movie.2020.1080p.BluRay.x264-GRP", seeders: null, downloadUrl: "magnet:?xt=unknown" });
    const nzb = fakeResult({ title: "Movie.2020.1080p.BluRay.x264-NZB", protocol: "usenet", seeders: 0, downloadUrl: "https://nzb/1" });
    const choose = (results: any[]) => chooseBestResult(results, allowed, "Bluray-1080p", null, 0, null, new Set(), "movie");

    expect((await choose([dead]))?.result).toBe(dead);
    expect((await choose([seeded, unknownSeeders]))?.result).toBe(unknownSeeders);
    expect((await choose([seeded, nzb]))?.result).toBe(nzb);
  });
});

describe("pollQueue — imports that fail on the library side", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aonarr-sched-"));
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function fsError(code: string, paths: { path?: string; dest?: string }): Error {
    return Object.assign(new Error(`${code}: import failed`), { code, ...paths });
  }

  function completesEverything() {
    return fakeAdapter({
      getStatus: vi.fn(async (_client: unknown, ids: string[]) => ids.map((downloadId) => ({ downloadId, progress: 1, status: "completed" }))),
    });
  }

  it("keeps a download whose import can't write to the library for a manual import, without blocklisting or re-grabbing it", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(completesEverything());
    importQueueItem.mockRejectedValue(fsError("EACCES", { path: "/media/movies/Movie (2020)" }));
    const { id, mediaItemId } = await insertActiveQueueRow(client.id, { addedHoursAgo: 1 });

    await pollQueue();

    expect(await queueStatus(id)).toBe("completed");
    expect(await blocklistedTitles(mediaItemId)).toEqual([]);
    expect(searchAllIndexers).not.toHaveBeenCalled();
    expect(notifyManualInteractionRequired).toHaveBeenCalledWith(expect.any(String), expect.stringContaining("EACCES"), expect.objectContaining({ mediaItemId: expect.any(Number) }));
  });

  it("tells a missing destination (kept for a manual import) apart from a download whose files are gone (retried)", async () => {
    const library = path.join(tmp, "library");
    await db.prepare("INSERT INTO root_folders (path, media_type) VALUES (?, 'movie')").run(library);
    const source = path.join(tmp, "Some.Release.mkv");
    fs.writeFileSync(source, "x");
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(completesEverything());
    const destMissing = await insertActiveQueueRow(client.id, { downloadId: "dest-missing", addedHoursAgo: 1 });
    const sourceGone = await insertActiveQueueRow(client.id, { downloadId: "source-gone", addedHoursAgo: 1 });
    const libraryFolderMissing = await insertActiveQueueRow(client.id, { downloadId: "library-folder", addedHoursAgo: 1 });
    const downloadFolderMissing = await insertActiveQueueRow(client.id, { downloadId: "download-folder", addedHoursAgo: 1 });
    const errors = new Map<number, Error>([
      [destMissing.id, fsError("ENOENT", { path: source, dest: path.join(library, "Movie", "Movie.mkv") })],
      [sourceGone.id, fsError("ENOENT", { path: path.join(tmp, "gone.mkv"), dest: path.join(library, "Movie", "Movie.mkv") })],
      [libraryFolderMissing.id, fsError("ENOENT", { path: path.join(library, "Movie") })],
      [downloadFolderMissing.id, fsError("ENOENT", { path: path.join(tmp, "downloads", "Some.Release") })],
    ]);
    importQueueItem.mockImplementation(async (queueId: number) => {
      throw errors.get(queueId);
    });

    await pollQueue();

    expect(await queueStatus(destMissing.id)).toBe("completed");
    expect(await queueStatus(libraryFolderMissing.id)).toBe("completed");
    expect(await queueStatus(sourceGone.id)).toBe("failed");
    expect(await queueStatus(downloadFolderMissing.id)).toBe("failed");
    expect(await blocklistedTitles(destMissing.mediaItemId)).toEqual([]);
    expect(await blocklistedTitles(sourceGone.mediaItemId)).toEqual(["Some.Release.2020.1080p.WEB-DL-GRP"]);
    expect(notifyManualInteractionRequired).toHaveBeenCalledTimes(2);
  });
});

describe("pollQueue — rows that change while a poll is running", () => {
  function reports(...updates: Record<string, unknown>[]) {
    return fakeAdapter({ getStatus: vi.fn().mockResolvedValue(updates) });
  }

  it("leaves a completed download alone while another import of it holds the import lock", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(reports({ downloadId: "dl-1", progress: 1, status: "completed" }));
    withQueueImportLock.mockResolvedValue(false);
    const { id, mediaItemId } = await insertActiveQueueRow(client.id, { addedHoursAgo: 1 });

    await pollQueue();

    expect(withQueueImportLock).toHaveBeenCalledWith(id, expect.any(Function));
    expect(importQueueItem).not.toHaveBeenCalled();
    expect(await queueStatus(id)).toBe("completed");
    expect(await blocklistedTitles(mediaItemId)).toEqual([]);
    expect(searchAllIndexers).not.toHaveBeenCalled();
    expect(notifyFailed).not.toHaveBeenCalled();
    expect(notifyManualInteractionRequired).not.toHaveBeenCalled();
  });

  it("never imports, fails or replaces a row removed after the poll read it", async () => {
    const client = await insertClient();
    searchAllIndexers.mockResolvedValue([fakeResult({ downloadUrl: "magnet:?xt=replacement" })]);
    let removeFirst = 0;
    getDownloadClientAdapter.mockReturnValue(
      fakeAdapter({
        addDownload: vi.fn().mockResolvedValue({ downloadId: "replacement" }),
        getStatus: vi.fn(async () => {
          await db.prepare("DELETE FROM queue WHERE id = ?").run(removeFirst);
          return [
            { downloadId: "removed-before-status", progress: 1, status: "completed" },
            { downloadId: "removed-during-import", progress: 1, status: "completed" },
          ];
        }),
      })
    );
    const beforeStatus = await insertActiveQueueRow(client.id, { downloadId: "removed-before-status", addedHoursAgo: 1 });
    const duringImport = await insertActiveQueueRow(client.id, { downloadId: "removed-during-import", addedHoursAgo: 1 });
    removeFirst = beforeStatus.id;
    importQueueItem.mockImplementation(async (queueId: number) => {
      await db.prepare("DELETE FROM queue WHERE id = ?").run(queueId);
      throw new Error(`Queue item ${queueId} not found`);
    });

    await pollQueue();

    expect(importQueueItem.mock.calls.map((c) => c[0])).toEqual([duringImport.id]);
    expect(await queueStatus(beforeStatus.id)).toBeUndefined();
    expect(await queueStatus(duringImport.id)).toBeUndefined();
    expect(await blocklistedTitles(beforeStatus.mediaItemId)).toEqual([]);
    expect(await blocklistedTitles(duringImport.mediaItemId)).toEqual([]);
    expect(searchAllIndexers).not.toHaveBeenCalled();
    expect(notifyFailed).not.toHaveBeenCalled();
  });

  it("doesn't write a row back to downloading after deleting its client failed it mid-poll", async () => {
    const client = await insertClient();
    let rowId = 0;
    getDownloadClientAdapter.mockReturnValue(
      fakeAdapter({
        getStatus: vi.fn(async () => {
          // What deleting the client does meanwhile: its active rows fail, and the FK clears their client.
          await db.prepare("UPDATE queue SET status = 'failed', download_client_id = NULL WHERE id = ?").run(rowId);
          return [{ downloadId: "dl-1", progress: 0.5, status: "downloading" }];
        }),
      })
    );
    ({ id: rowId } = await insertActiveQueueRow(client.id, { addedHoursAgo: 1 }));

    await pollQueue();

    expect(await db.prepare("SELECT status, progress, download_client_id FROM queue WHERE id = ?").get(rowId)).toEqual({
      status: "failed",
      progress: 0,
      download_client_id: null,
    });
  });

  it("updates every row tracking the same download, and keeps a later one that can't import after an earlier one did, without blocklisting", async () => {
    const client = await insertClient();
    const getStatus = vi.fn().mockResolvedValue([{ downloadId: "dl-shared", progress: 0.5, status: "downloading" }]);
    getDownloadClientAdapter.mockReturnValue(fakeAdapter({ getStatus }));
    const first = await insertActiveQueueRow(client.id, { downloadId: "dl-shared", addedHoursAgo: 1 });
    const second = await insertActiveQueueRow(client.id, { downloadId: "dl-shared", addedHoursAgo: 1 });

    await pollQueue();

    const progressOf = async (id: number) => ((await db.prepare("SELECT progress FROM queue WHERE id = ?").get(id)) as { progress: number }).progress;
    expect([await progressOf(first.id), await progressOf(second.id)]).toEqual([0.5, 0.5]);

    getStatus.mockResolvedValue([{ downloadId: "dl-shared", progress: 1, status: "completed" }]);
    let imported = 0;
    importQueueItem.mockImplementation(async (queueId: number) => {
      // The first import takes the download's files with it.
      if (imported > 0) throw new Error("No video file found in the download");
      imported = queueId;
      await db.prepare("DELETE FROM queue WHERE id = ?").run(queueId);
    });

    await pollQueue();

    expect(importQueueItem).toHaveBeenCalledTimes(2);
    const leftOver = imported === first.id ? second : first;
    expect(await queueStatus(imported)).toBeUndefined();
    expect(await queueStatus(leftOver.id)).toBe("completed");
    expect(await blocklistedTitles(first.mediaItemId)).toEqual([]);
    expect(await blocklistedTitles(second.mediaItemId)).toEqual([]);
    expect(searchAllIndexers).not.toHaveBeenCalled();
    expect(notifyFailed).not.toHaveBeenCalled();
    expect(notifyManualInteractionRequired).toHaveBeenCalledTimes(1);
  });

  it("counts a failed download tracked by several rows as one failure of its release, and still re-searches every row's target", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(reports({ downloadId: "dl-shared", progress: 0, status: "failed" }));
    setSetting("removeFailedDownloads", "1");
    const release = "Some.Release.2020.1080p.WEB-DL-SHAREDFAILURE";
    const movie = await insertMovie();
    const otherMovie = await insertMovie({ title: "Heat", sort_title: "heat", year: 1995 });
    const insertRow = async (mediaItemId: number) =>
      Number(
        (
          await db
            .prepare("INSERT INTO queue (media_item_id, title, download_client_id, download_id, status) VALUES (?, ?, ?, 'dl-shared', 'downloading')")
            .run(mediaItemId, release, client.id)
        ).lastInsertRowid
      );
    const rows = [await insertRow(movie.id), await insertRow(movie.id), await insertRow(otherMovie.id)];

    await pollQueue();

    for (const id of rows) expect(await queueStatus(id)).toBe("failed");
    expect(removeQueueItemDownload).toHaveBeenCalledTimes(1);
    expect(await blocklistedTitles(movie.id)).toEqual([release]);
    expect(await blocklistedTitles(otherMovie.id)).toEqual([release]);
    const stats = (await db.prepare("SELECT failures FROM release_group_stats WHERE LOWER(release_group) LIKE '%sharedfailure%'").all()) as { failures: number }[];
    expect(stats.map((s) => Number(s.failures))).toEqual([1]);
    expect(searchAllIndexers).toHaveBeenCalledTimes(3);
  });
});

describe("pruneOldFailedQueueItems — imports that were skipped", () => {
  it("prunes a week-old 'completed' row nobody imported, so its target can be searched again, and keeps a recent one", async () => {
    const old = await insertActiveQueueRow(null, { status: "completed", addedHoursAgo: 24 * 9, updatedHoursAgo: 24 * 8 });
    const recent = await insertActiveQueueRow(null, { status: "completed", addedHoursAgo: 2, updatedHoursAgo: 1 });

    await pruneOldFailedQueueItems();

    expect(await queueStatus(old.id)).toBeUndefined();
    expect(await isAlreadyQueued(old.mediaItemId, null, null)).toBe(false);
    expect(await queueStatus(recent.id)).toBe("completed");
  });
});

describe("scheduled Trakt / Plex watchlist syncs", () => {
  it("fail the job run when the sync reports an error, instead of recording a success", async () => {
    startScheduler();
    const trakt = registeredJobs.get("traktSync")!;
    const plex = registeredJobs.get("plexWatchlistSync")!;

    runTraktSync.mockResolvedValue({ added: 0, error: "Trakt returned HTTP 403" });
    await expect(trakt.run()).rejects.toThrow("HTTP 403");
    runPlexWatchlistSync.mockResolvedValue({ added: 0, error: "Plex returned HTTP 401" });
    await expect(plex.run()).rejects.toThrow("HTTP 401");

    runTraktSync.mockResolvedValue({ added: 2 });
    await expect(trakt.run()).resolves.toBeUndefined();
  });

  it("log a partial success's warning without failing the job run", async () => {
    startScheduler();
    const { log } = await import("../src/services/logger.js");
    const warn = vi.spyOn(log, "warn").mockImplementation(() => {});
    try {
      runPlexWatchlistSync.mockResolvedValue({ added: 1, warning: "2 item(s) not added: no root folder is configured for series" });
      await expect(registeredJobs.get("plexWatchlistSync")!.run()).resolves.toBeUndefined();
      runTraktSync.mockResolvedValue({ added: 0, warning: "1 item(s) not added: no root folder is configured for movie" });
      await expect(registeredJobs.get("traktSync")!.run()).resolves.toBeUndefined();

      expect(warn).toHaveBeenCalledWith("[scheduler] Plex watchlist sync: 2 item(s) not added: no root folder is configured for series");
      expect(warn).toHaveBeenCalledWith("[scheduler] Trakt sync: 1 item(s) not added: no root folder is configured for movie");
    } finally {
      warn.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// Identity gate for quality-tiered types (MATCHING_ACCURACY_PLAN.md, Round 1)

describe("chooseBestResult — identity gate for tiered types", () => {
  const movie = (title: string, year: number | null, externalIds: Record<string, string> = {}) => ({
    identity: { year, externalIds },
    name: { title },
  });
  const choose = (results: any[], target: ReturnType<typeof movie>, mode: "enforce" | "log" | "off", mediaType = "movie", episode: { season: number; episode: number } | null = null) =>
    chooseBestResult(results, [], "", null, 0, episode, new Set(), mediaType, null, target.identity, null, { name: target.name, identityMode: mode });

  it("accepts the release that names the movie and its year", async () => {
    const dune = fakeResult({ title: "Dune.2021.1080p.BluRay.x264-GRP" });
    const best = await choose([dune], movie("Dune", 2021), "enforce");
    expect(best?.result.title).toBe(dune.title);
    expect(best?.identity).toMatchObject({ ok: true, matchType: "title" });
  });

  it("rejects a sequel, a longer title and a same-title release from another year", async () => {
    const partTwo = fakeResult({ title: "Dune.Part.Two.2024.1080p.WEB-DL.x265-GRP", seeders: 500 });
    const dune1984 = fakeResult({ title: "Dune.1984.1080p.BluRay.x264-GRP", seeders: 400, downloadUrl: "magnet:?xt=1984" });
    const upInTheAir = fakeResult({ title: "Up.in.the.Air.2009.1080p.WEB.x265-GRP" });
    expect(await choose([partTwo, dune1984], movie("Dune", 2021), "enforce")).toBeNull();
    expect(await choose([upInTheAir], movie("Up", 2009), "enforce")).toBeNull();
    expect(await choose([fakeResult({ title: "Dead.Heat.1988.1080p.BluRay-GRP" })], movie("Heat", 1995), "enforce")).toBeNull();
  });

  it("picks the right title over a wrong one with more seeders and a better score", async () => {
    const wrong = fakeResult({ title: "Up.in.the.Air.2009.1080p.WEB.x265-GRP", seeders: 900, downloadUrl: "magnet:?xt=wrong" });
    const right = fakeResult({ title: "Up.2009.1080p.BluRay.x264-GRP", seeders: 3, downloadUrl: "magnet:?xt=right" });
    const best = await choose([wrong, right], movie("Up", 2009), "enforce");
    expect(best?.result.title).toBe(right.title);
  });

  it("accepts a year within one of the item's, a yearless release, and an item without a year", async () => {
    expect((await choose([fakeResult({ title: "Heat.1996.1080p.BluRay-GRP" })], movie("Heat", 1995), "enforce"))?.identity).toMatchObject({ ok: true });
    expect((await choose([fakeResult({ title: "Heat.1080p.BluRay-GRP" })], movie("Heat", 1995), "enforce"))?.result).toBeDefined();
    expect((await choose([fakeResult({ title: "Heat.1995.1080p.BluRay-GRP" })], movie("Heat", null), "enforce"))?.identity).toMatchObject({ matchType: "title-noyear" });
  });

  it("lets an indexer-reported id confirm a translated release whose title differs", async () => {
    const byId = fakeResult({ title: "Some.Other.Name.2021.German.DL.1080p.WEB-GRP", imdbId: "tt1160419" });
    const best = await choose([byId], movie("Dune", 2021, { imdb: "tt1160419" }), "enforce");
    expect(best?.identity).toMatchObject({ ok: true, matchType: "id" });
  });

  it("tells a remake's episode from the original's and rejects another show's same-numbered episode", async () => {
    const reboot = fakeResult({ title: "Charmed.2018.S01E01.1080p.AMZN.WEB-DL-NTb", seeders: 900, downloadUrl: "magnet:?xt=2018" });
    const original = fakeResult({ title: "Charmed.1998.S01E01.1080p.WEB-GRP", seeders: 5, downloadUrl: "magnet:?xt=1998" });
    const other = fakeResult({ title: "Breaking.Bad.S01E01.1080p.WEB-GRP", seeders: 950, downloadUrl: "magnet:?xt=bb" });
    const ep = { season: 1, episode: 1 };
    const best = await choose([reboot, original, other], movie("Charmed", 1998), "enforce", "series", ep);
    expect(best?.result.title).toBe(original.title);
    expect(await choose([other], movie("Charmed", 1998), "enforce", "series", ep)).toBeNull();
    // A yearless release of the right title is fine for a known target.
    expect((await choose([fakeResult({ title: "Charmed.S01E01.1080p.WEB-GRP" })], movie("Charmed (2018)", 2018), "enforce", "series", ep))?.result).toBeDefined();
  });

  it("accepts a country qualifier with or without brackets, and the part of a title before its subtitle", async () => {
    const ep = { season: 3, episode: 1 };
    expect((await choose([fakeResult({ title: "The.Office.US.S03E01.720p.HDTV-GRP" })], movie("The Office (US)", 2005), "enforce", "series", ep))?.result).toBeDefined();
    expect((await choose([fakeResult({ title: "The.Office.S03E01.720p.HDTV-GRP" })], movie("The Office (US)", 2005), "enforce", "series", ep))?.result).toBeDefined();
    // A bare provider title can't tell the regions apart, so the scene's region tag is accepted
    // for it (ranked lowest); a title naming another region rejects it.
    expect((await choose([fakeResult({ title: "The.Office.US.S03E01.720p.HDTV-GRP" })], movie("The Office", 2001), "enforce", "series", ep))?.identity).toMatchObject({ matchType: "title-region" });
    expect(await choose([fakeResult({ title: "The.Office.US.S03E01.720p.HDTV-GRP" })], movie("The Office (UK)", 2001), "enforce", "series", ep)).toBeNull();
    expect((await choose([fakeResult({ title: "Leon.1994.1080p.BluRay-GRP" })], movie("Léon: The Professional", 1994), "enforce"))?.identity).toMatchObject({ matchType: "title-main" });
  });

  it("never applies the year check to an air-dated release", async () => {
    const daily = fakeResult({ title: "The.Daily.Show.2024.08.25.1080p.WEB-GRP" });
    const late = fakeResult({ title: "The.Late.Show.2024.08.25.1080p.WEB-GRP", downloadUrl: "magnet:?xt=late" });
    const target = { identity: { year: 1996, externalIds: {} }, name: { title: "The Daily Show" } };
    const best = await chooseBestResult([late, daily], [], "", null, 0, { airDate: "2024-08-25" }, new Set(), "series", null, target.identity, null, { name: target.name, identityMode: "enforce" });
    expect(best?.result.title).toBe(daily.title);
  });

  it("in log mode keeps every release and reports the verdict on the chosen one", async () => {
    const wrong = fakeResult({ title: "Dune.Part.Two.2024.1080p.WEB-DL.x265-GRP" });
    const best = await choose([wrong], movie("Dune", 2021), "log");
    expect(best?.result.title).toBe(wrong.title);
    expect(best?.identity).toMatchObject({ ok: false, reason: "title" });
  });

  it("off mode judges nothing", async () => {
    const wrong = fakeResult({ title: "Dune.Part.Two.2024.1080p.WEB-DL.x265-GRP" });
    const best = await choose([wrong], movie("Dune", 2021), "off");
    expect(best?.result.title).toBe(wrong.title);
    expect(best?.identity).toBeUndefined();
  });

  it("reads the mode from settings: strictReleaseIdentity.<type>, then strictReleaseIdentity, default log", async () => {
    const wrong = fakeResult({ title: "Dune.Part.Two.2024.1080p.WEB-DL.x265-GRP" });
    const configured = (results: any[]) => chooseBestResult(results, [], "", null, 0, null, new Set(), "movie", null, { year: 2021, externalIds: {} }, null, { name: { title: "Dune" } });
    expect((await configured([wrong]))?.result.title).toBe(wrong.title); // default: log
    setSetting("strictReleaseIdentity", "enforce");
    expect(await configured([wrong])).toBeNull();
    setSetting("strictReleaseIdentity.movie", "log");
    expect((await configured([wrong]))?.result.title).toBe(wrong.title);
    // An empty or unrecognised per-type value is unset: the global mode applies again.
    setSetting("strictReleaseIdentity.movie", "");
    expect(await configured([wrong])).toBeNull();
    setSetting("strictReleaseIdentity.movie", "Enforce "); // casing and whitespace are tolerated
    expect(await configured([wrong])).toBeNull();
    setSetting("strictReleaseIdentity.movie", "sometimes");
    expect(await configured([wrong])).toBeNull();
    setSetting("strictReleaseIdentity.movie", "");
    setSetting("strictReleaseIdentity", "");
  });

  it("enforces by default when no setting or environment default says otherwise", async () => {
    const wrong = fakeResult({ title: "Dune.Part.Two.2024.1080p.WEB-DL.x265-GRP" });
    const configured = () => chooseBestResult([wrong], [], "", null, 0, null, new Set(), "movie", null, { year: 2021, externalIds: {} }, null, { name: { title: "Dune" } });
    const saved = process.env.AONARR_STRICT_IDENTITY_DEFAULT;
    try {
      delete process.env.AONARR_STRICT_IDENTITY_DEFAULT;
      expect(await configured()).toBeNull();
      process.env.AONARR_STRICT_IDENTITY_DEFAULT = "log";
      expect((await configured())?.result.title).toBe(wrong.title);
      delete process.env.AONARR_STRICT_IDENTITY_DEFAULT;
      setSetting("strictReleaseIdentity", "log");
      expect((await configured())?.result.title).toBe(wrong.title);
    } finally {
      setSetting("strictReleaseIdentity", "");
      if (saved === undefined) delete process.env.AONARR_STRICT_IDENTITY_DEFAULT;
      else process.env.AONARR_STRICT_IDENTITY_DEFAULT = saved;
    }
  });

  it("enforces the bare setting for the containment types and anime too", async () => {
    const wrong = fakeResult({ title: "Some.Other.Event.2024.1080p.WEB-GRP" });
    const ppv = (results: any[]) =>
      chooseBestResult(results, [], "", null, 0, null, new Set(), "ppv", null, { year: 2024, externalIds: {} }, null, { name: { title: "UFC 300" } });
    setSetting("strictReleaseIdentity", "enforce");
    expect(await ppv([wrong])).toBeNull();
    setSetting("strictReleaseIdentity.ppv", "log");
    expect((await ppv([wrong]))?.identity).toMatchObject({ ok: false }); // an explicit per-type setting still wins
    setSetting("strictReleaseIdentity.ppv", "");
    const wrongAnime = fakeResult({ title: "Some.Other.Anime.S01E05.1080p.WEB-GRP" });
    const anime = () =>
      chooseBestResult([wrongAnime], [], "", null, 0, { season: 1, episode: 5 }, new Set(), "anime", null, { year: 2020, externalIds: {} }, null, { name: { title: "Show" } });
    expect(await anime()).toBeNull();
    setSetting("strictReleaseIdentity.anime", "log");
    expect((await anime())?.identity).toMatchObject({ ok: false });
    setSetting("strictReleaseIdentity.anime", "");
    setSetting("strictReleaseIdentity", "");
  });

  it("accepts a release named by one of the item's stored alternate titles", async () => {
    const profileId = Number((await db.prepare("INSERT INTO quality_profiles (name, allowed_qualities, cutoff) VALUES ('alias-gate', '[]', '')").run()).lastInsertRowid);
    const itemId = Number(
      (
        await db
          .prepare("INSERT INTO media_items (type, title, sort_title, year, monitored, has_file, status, quality_profile_id) VALUES ('anime', 'Attack on Titan', 'attack on titan', 2013, 1, 0, 'unknown', ?)")
          .run(profileId)
      ).lastInsertRowid
    );
    await db.prepare("INSERT INTO media_item_titles (media_item_id, title, clean_title, source) VALUES (?, 'Shingeki no Kyojin', 'shingekinokyojin', 'anilist_synonym')").run(itemId);
    const release = fakeResult({ title: "Shingeki.no.Kyojin.S04E01.1080p.WEB-GRP" });
    const ep = { season: 4, episode: 1 };
    const target = { year: 2013, externalIds: {} };
    const withAlias = await chooseBestResult([release], [], "", null, 0, ep, new Set(), "anime", null, target, itemId, { name: { title: "Attack on Titan" }, identityMode: "enforce" });
    expect(withAlias?.identity).toMatchObject({ ok: true, matchType: "alias" });
    // Without the item id (no alias lookup) the same release is rejected.
    expect(await chooseBestResult([release], [], "", null, 0, ep, new Set(), "anime", null, target, null, { name: { title: "Attack on Titan" }, identityMode: "enforce" })).toBeNull();
  });

  it("only needs the item title to appear inside a sports/PPV release", async () => {
    const card = fakeResult({ title: "UFC.300.Pereira.vs.Hill.PPV.1080p.WEB-GRP" });
    const otherCard = fakeResult({ title: "UFC.301.Pantoja.vs.Erceg.PPV.1080p.WEB-GRP", downloadUrl: "magnet:?xt=301" });
    const best = await choose([otherCard, card], movie("UFC 300", 2024), "enforce", "ppv");
    expect(best?.result.title).toBe(card.title);
  });

  it("leaves types without quality tiers to their own title match", async () => {
    const album = fakeResult({ title: "Artist - Album (2020) [FLAC]" });
    const best = await chooseBestResult([album], [], "", null, 0, null, new Set(), "artist", null, null, null, {
      name: { title: "Album", parentTitle: "Artist" },
      identityMode: "enforce",
    });
    expect(best?.result.title).toBe(album.title);
    expect(best?.identity).toBeUndefined();
  });
});

describe("chooseBestResult — releases that can never import (matching Round 7)", () => {
  const choose = (results: any[], allowed: string[], mediaType = "movie", target: { season: number; episode: number } | null = null) =>
    chooseBestResult(results, allowed, allowed[allowed.length - 1] ?? "", null, 0, target, new Set(), mediaType);

  it("grades a cam or telesync copy as no tier any profile allows", async () => {
    const allowed = ["WEBDL-1080p", "Bluray-1080p"];
    for (const title of [
      "Movie.Name.2024.1080p.HQCAM.x264-GRP",
      "Movie.Name.2024.NEWCAM.1080p.HEVC-GRP",
      "Movie.Name.2024.1080p.TSRip.x264-GRP",
      "Movie.Name.2024.1080p.TS.x264-GRP",
      "Movie.Name.2024.1080p.SCREENER.x264-GRP",
    ]) {
      expect(await choose([fakeResult({ title, seeders: 900 })], allowed), title).toBeNull();
    }
    const real = fakeResult({ title: "Movie.Name.2024.1080p.WEB-DL.DDP5.1.H.264-GRP", seeders: 2 });
    const best = await choose([fakeResult({ title: "Movie.Name.2024.1080p.HQCAM.x264-GRP", seeders: 900, downloadUrl: "magnet:?xt=cam" }), real], allowed);
    expect(best?.result.title).toBe(real.title);
  });

  it("takes a 720p Blu-ray encode now that the ladder has the tier", async () => {
    const best = await choose([fakeResult({ title: "Movie.Name.2020.720p.BluRay.x264-GRP" })], ["Bluray-720p"]);
    expect(best?.quality).toBe("Bluray-720p");
  });

  it("refuses a pack of several seasons for one episode, however well seeded", async () => {
    const pack = fakeResult({ title: "Show.Name.S01-S05.COMPLETE.1080p.BluRay.x265-GRP", seeders: 900, size: 100_000_000_000 });
    const single = fakeResult({ title: "Show.Name.S01E03.1080p.WEB-DL.DDP5.1.H.264-GRP", seeders: 4, downloadUrl: "magnet:?xt=single" });
    expect((await choose([pack, single], [], "series", { season: 1, episode: 3 }))?.result.title).toBe(single.title);
    expect(await choose([pack], [], "series", { season: 1, episode: 3 })).toBeNull();
    // The off switch restores the old behaviour.
    setSetting("rejectMultiSeasonPacks", "0");
    try {
      expect((await choose([pack], [], "series", { season: 1, episode: 3 }))?.result.title).toBe(pack.title);
    } finally {
      setSetting("rejectMultiSeasonPacks", "");
    }
  });

  it("matches no episode with one part of a split season or a season's extras", async () => {
    for (const title of ["Show.Name.S02.Part.1.1080p.NF.WEBRip.DDP5.1.x264-NTb", "Show.Name.S02.Vol.2.1080p.WEB-DL-GRP", "Show.Name.S02.EXTRAS.1080p.WEB-GRP", "Show.Name.S02.SUBPACK.1080p.WEB-GRP"]) {
      expect(await choose([fakeResult({ title })], [], "series", { season: 2, episode: 3 }), title).toBeNull();
    }
  });

  it("takes a single episode written S01.Ep06 for that episode only", async () => {
    const release = fakeResult({ title: "Super.Series.S01.Ep06.1080p.BluRay.DTS.x264-MiR" });
    expect((await choose([release], [], "series", { season: 1, episode: 6 }))?.result.title).toBe(release.title);
    expect(await choose([release], [], "series", { season: 1, episode: 7 })).toBeNull();
  });

  it("refuses a raw Blu-ray or DVD disc image", async () => {
    for (const title of [
      "Movie Title 2014 1080p Blu-ray AVC DTS-HD MA 5.1-PTP",
      "Movie.Title.2010.COMPLETE.UHD.BLURAY-GRP",
      "Movie.Title.1997.1080p.NL.BD-50",
      "Movie.Title.2008.DVD9.NTSC-GRP",
    ]) {
      expect(await choose([fakeResult({ title })], []), title).toBeNull();
    }
    expect((await choose([fakeResult({ title: "Movie.Title.2010.1080p.BluRay.x264-GRP" })], []))?.quality).toBe("Bluray-1080p");
    setSetting("rejectRawDiscs", "0");
    try {
      expect((await choose([fakeResult({ title: "Movie.Title.1997.1080p.NL.BD-50" })], []))?.result).toBeDefined();
    } finally {
      setSetting("rejectRawDiscs", "");
    }
  });

  it("refuses a sample clip, not a full-size release with sample in its name", async () => {
    const sample = fakeResult({ title: "Movie.Name.2020.1080p.BluRay.x264.Sample-GRP", size: 50_000_000 });
    expect(await choose([sample], [])).toBeNull();
    const big = fakeResult({ title: "The.Sample.2020.1080p.BluRay.x264-GRP", size: 8_000_000_000 });
    expect((await choose([big], []))?.result.title).toBe(big.title);
    // An unreported size is no proof of a clip.
    expect((await choose([{ ...sample, size: 0 }], []))?.result).toBeDefined();
  });

  it("refuses burned-in subtitles for a film, not for an episode", async () => {
    const hc = fakeResult({ title: "Movie.Name.2021.1080p.WEB-DL.HC.x264-GRP" });
    expect(await choose([hc], [])).toBeNull();
    expect(await choose([fakeResult({ title: "Movie.Name.2021.1080p.BluRay.KORSUB.x264-GRP" })], [])).toBeNull();
    expect((await choose([fakeResult({ title: "Movie.Name.2021.1080p.BluRay.MultiSubs.x264-GRP" })], []))?.result).toBeDefined();
    expect((await choose([fakeResult({ title: "Show.Name.S01E03.1080p.WEB-DL.HC.x264-GRP" })], [], "series", { season: 1, episode: 3 }))?.result).toBeDefined();
  });

  it("leaves a type with no video tiers to its own rules", async () => {
    const album = fakeResult({ title: "Artist - Album 2020 BD-50 [FLAC]" });
    expect((await choose([album], [], "artist"))?.result.title).toBe(album.title);
  });
});

// ---------------------------------------------------------------------------
// What a search asks the indexers (searchPlan.ts): the same on every path
// ---------------------------------------------------------------------------

describe("what an automatic search asks the indexers for", () => {
  async function insertTyped(type: string, title: string, extra: { year?: number | null; ids?: Record<string, string> } = {}): Promise<number> {
    const result = await db
      .prepare("INSERT INTO media_items (type, title, sort_title, year, monitored, has_file, status, external_ids) VALUES (?, ?, ?, ?, 1, 0, 'missing', ?)")
      .run(type, title, title.toLowerCase(), extra.year ?? null, extra.ids ? JSON.stringify(extra.ids) : null);
    return Number(result.lastInsertRowid);
  }

  it("asks for an anime episode by its absolute number, with the season form and tvdb id beside it", async () => {
    await insertClient();
    const showId = await insertTyped("anime", "Jujutsu Kaisen", { ids: { anilist: "113415", tvdb: "377543", imdb: "tt12343534" } });
    await insertEpisode(showId, 1, 1);
    await insertEpisode(showId, 1, 2);

    await runAutoSearch();

    const calls = searchAllIndexers.mock.calls;
    // (and the season, which has aired in full with two episodes wanted, as a pack)
    expect(calls.map((c) => c[1]).sort()).toEqual(["Jujutsu Kaisen 01", "Jujutsu Kaisen 02", "Jujutsu Kaisen S01"]);
    const second = calls.find((c) => c[1] === "Jujutsu Kaisen 02")!;
    expect(second[4]).toEqual({ tvdb: "377543" });
    expect(second[5]).toMatchObject({ season: 1, episode: 2, absolute: 2, alsoQueries: ["Jujutsu Kaisen S01E02"] });
  });

  it("does not search an episode of a show or an anime that has no air date, but does a course's lesson", async () => {
    await insertClient();
    const showId = await insertSeries("Brand New Show");
    await insertEpisode(showId, 1, 1, null);
    const animeId = await insertTyped("anime", "New Anime");
    await insertEpisode(animeId, 1, 1, null);
    const courseId = await insertTyped("course", "Learn Rust");
    await insertEpisode(courseId, 1, 1, null);

    await runAutoSearch();

    expect(searchAllIndexers.mock.calls.map((c) => c[1])).toEqual(["Learn Rust S01E01"]);
  });

  it("searches only the aired episodes when a whole show is searched, undated ones left out", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    const showId = await insertSeries("Bulk Show");
    await insertEpisode(showId, 1, 1);
    await insertEpisode(showId, 1, 2, null);
    await insertEpisode(showId, 1, 3, new Date(Date.now() + 86_400_000).toISOString().slice(0, 10));

    const [result] = await searchAndGrabTargets([{ mediaItemId: showId }]);

    expect(searchAllIndexers.mock.calls.map((c) => c[1])).toEqual(["Bulk Show S01E01"]);
    expect(result).toMatchObject({ mediaItemId: showId, childrenSearched: 1 });
  });

  it("asks for a book by its author and main title, and a comic issue by its number", async () => {
    await insertClient();
    const authorId = await insertTyped("author", "Brandon Sanderson");
    await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, 'Mistborn: The Final Empire (Mistborn, #1)', 1, 0)").run(authorId);
    const comicId = await insertTyped("comic", "Saga (2012)");
    await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, '#12 - Chapter Twelve', 1, 0)").run(comicId);

    await runAutoSearch();

    const byQuery = (query: string) => searchAllIndexers.mock.calls.find((c) => c[1] === query);
    expect(byQuery("Brandon Sanderson Mistborn")![5]).toMatchObject({ alternateQueries: ["Mistborn"] });
    expect(byQuery("Saga 2012 012")![5]).toMatchObject({ alternateQueries: ["Saga 012", "Saga 12"] });
  });

  it("asks for a ROM by its title, without the year RAWG gave it", async () => {
    await insertClient();
    await insertTyped("rom", "Super Mario Bros.", { year: 1985 });

    await runAutoSearch();

    expect(searchAllIndexers.mock.calls.map((c) => c[1])).toEqual(["Super Mario Bros"]);
  });

  it("asks for a film by its clean title and year, by all its ids", async () => {
    await insertClient();
    await insertTyped("movie", "The Matrix", { year: 1999, ids: { imdb: "tt0133093", tmdb: "603" } });

    await runAutoSearch();

    const [, query, , , ids] = searchAllIndexers.mock.calls[0];
    expect(query).toBe("Matrix 1999");
    expect(ids).toEqual({ imdb: "tt0133093", tmdb: "603" });
  });

  it("hands a retry of a failed episode grab the tvdb id alone, like the first search", async () => {
    const showId = await insertTyped("series", "Retry Show", { ids: { tvdb: "7", imdb: "tt0000007", tmdb: "70" } });
    const epId = await insertEpisode(showId, 1, 5);
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());

    await retryFailedGrab(
      { id: 1, mediaItemId: showId, title: "Retry.Show.S01E05.1080p.WEB-DL-BAD", episodeId: epId, subItemId: null, seasonNumber: null, retryCount: 0 } as any,
      "corrupt file"
    );

    const [, query, , , ids, hints] = searchAllIndexers.mock.calls[0];
    expect(query).toBe("Retry Show S01E05");
    expect(ids).toEqual({ tvdb: "7" });
    expect(hints).toMatchObject({ season: 1, episode: 5, queryTitle: "Retry Show" });
  });
});

describe("episodes with no air date", () => {
  async function insertAnime(title: string): Promise<number> {
    const result = await db
      .prepare("INSERT INTO media_items (type, title, sort_title, monitored, has_file, status) VALUES ('anime', ?, ?, 1, 0, 'missing')")
      .run(title, title.toLowerCase());
    return Number(result.lastInsertRowid);
  }

  it("searches an undated episode that a later episode of its season has aired after, as an AniList long runner's back catalogue", async () => {
    await insertClient();
    const showId = await insertAnime("Long Runner");
    for (let n = 1; n <= 4; n++) await insertEpisode(showId, 1, n, null);
    await insertEpisode(showId, 1, 5, "2020-01-05");
    await insertEpisode(showId, 1, 6, null); // after the last aired one: not aired as far as anyone knows

    await runAutoSearch();

    expect(searchAllIndexers.mock.calls.map((c) => c[1]).sort()).toEqual(["Long Runner 01", "Long Runner 02", "Long Runner 03", "Long Runner 04", "Long Runner 05"]);
  });

  it("searches an undated episode of an earlier season once a later season has aired", async () => {
    await insertClient();
    const showId = await insertSeries("Two Seasons");
    await insertEpisode(showId, 1, 1, null);
    await insertEpisode(showId, 2, 1, "2020-02-01");

    await runAutoSearch();

    expect(searchAllIndexers.mock.calls.map((c) => c[1]).sort()).toEqual(["Two Seasons S01E01", "Two Seasons S02E01"]);
  });

  it("searches the undated ones of a whole show that have aired, and no other", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    const showId = await insertSeries("Bulk Undated");
    await insertEpisode(showId, 1, 1, null);
    await insertEpisode(showId, 1, 2, "2020-01-02");
    await insertEpisode(showId, 1, 3, null);

    await searchAndGrabTargets([{ mediaItemId: showId }]);

    expect(searchAllIndexers.mock.calls.map((c) => c[1]).sort()).toEqual(["Bulk Undated S01E01", "Bulk Undated S01E02"]);
  });
});

describe("a book's main title and the author's other books", () => {
  const choose = (results: any[], name: { title: string; parentTitle?: string; siblingTitles?: string[] }) =>
    chooseBestResult(results, [], "", null, 0, null, new Set(), "author", null, null, null, { name });

  it("is not enough for a book when another book of the author is called that", async () => {
    const dune = fakeResult({ title: "Frank Herbert - Dune (1965) [EPUB]" });
    const messiah = { title: "Dune: Messiah", parentTitle: "Frank Herbert" };
    // With nothing known of the author's other books the main title names the book, as it always did.
    expect((await choose([dune], messiah))?.result).toBe(dune);
    expect(await choose([dune], { ...messiah, siblingTitles: ["Dune", "Children of Dune"] })).toBeNull();
    // The book's own releases are still found, and so is a book whose main title is its own.
    const own = fakeResult({ title: "Frank Herbert - Dune Messiah (1969) [EPUB]" });
    expect((await choose([dune, own], { ...messiah, siblingTitles: ["Dune"] }))?.result).toBe(own);
    const sapiens = fakeResult({ title: "Yuval Noah Harari - Sapiens (2014) [EPUB]" });
    expect(
      (await choose([sapiens], { title: "Sapiens: A Brief History of Humankind", parentTitle: "Yuval Noah Harari", siblingTitles: ["Homo Deus: A Brief History of Tomorrow"] }))?.result
    ).toBe(sapiens);
  });

  it("is not enough for a book of a series whose other books start with the same words", async () => {
    const mistborn = fakeResult({ title: "Brandon Sanderson - Mistborn (2006) [EPUB]" });
    const book = { title: "Mistborn: The Final Empire (Mistborn, #1)", parentTitle: "Brandon Sanderson" };
    expect(await choose([mistborn], { ...book, siblingTitles: ["Mistborn: The Well of Ascension (Mistborn, #2)"] })).toBeNull();
  });
});

describe("a comic issue and the volume of the series", () => {
  const choose = (results: any[], name: { title: string; parentTitle?: string }) =>
    chooseBestResult(results, [], "", null, 0, null, new Set(), "comic", null, null, null, { name });
  const issue = { title: "#12 - The Dark Knight", parentTitle: "Batman (2016)" };

  it("takes the issue of the volume the series name gives, not the same number of another volume", async () => {
    const former = fakeResult({ title: "Batman 012 (1942) (digital)", seeders: 900 });
    const wanted = fakeResult({ title: "Batman 012 (2017) (digital)", seeders: 5 });
    expect(await choose([former], issue)).toBeNull();
    expect((await choose([former, wanted], issue))?.result).toBe(wanted);
    // A release that names no year cannot be told apart.
    const unyeared = fakeResult({ title: "Batman 012 (digital-Empire)" });
    expect((await choose([unyeared], issue))?.result).toBe(unyeared);
    // A series name with no volume year takes any.
    expect((await choose([former], { title: "#12", parentTitle: "Batman" }))?.result).toBe(former);
  });
});

describe("matchTierFor — the tvdb id an indexer reports", () => {
  it("is 2 when the indexer's tvdbid is the show's, and 0 when it is another show's", () => {
    expect(matchTierFor(fakeResult({ tvdbId: "81189" }), { year: null, externalIds: { tvdb: "81189" } })).toBe(2);
    expect(matchTierFor(fakeResult({ tvdbId: "81190" }), { year: null, externalIds: { tvdb: "81189" } })).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Round 10: season packs and search backoff
// ---------------------------------------------------------------------------

async function insertIndexerRow(): Promise<void> {
  await db.prepare("INSERT INTO indexers (name, protocol, url, enabled, media_types) VALUES ('Idx', 'torznab', 'http://idx.example.com', 1, 'movie,series,anime')").run();
}

const queryCalls = (): string[] => searchAllIndexers.mock.calls.map((c) => c[1] as string);
const seasonQueries = (): string[] => queryCalls().filter((q) => /^.+ S[0-9][0-9]$/.test(q));
const futureDate = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const storedAgo = (ms: number): string => new Date(Date.now() - ms).toISOString().slice(0, 19).replace("T", " ");

describe("a finished season is looked for as a pack first", () => {
  it("searches the season once, queues a pack against it, and leaves the episodes it covers alone", async () => {
    await insertClient();
    const adapter = urlKeyedAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const showId = await insertSeries("Pack Show");
    for (let n = 1; n <= 3; n++) await insertEpisode(showId, 1, n);
    searchAllIndexers.mockImplementation(async (_i: unknown, query: string) =>
      query === "Pack Show S01" ? [fakeResult({ title: "Pack.Show.S01.1080p.WEB-DL-GRP", downloadUrl: "magnet:?xt=pack" })] : []
    );

    await runAutoSearch();

    expect(queryCalls()).toEqual(["Pack Show S01"]);
    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
    const rows = (await db.prepare("SELECT season_number, episode_id, title FROM queue WHERE media_item_id = ?").all(showId)) as any[];
    expect(rows).toEqual([{ season_number: 1, episode_id: null, title: "Pack.Show.S01.1080p.WEB-DL-GRP" }]);
  });

  it("searches the episodes one by one when the season has no pack", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
    const showId = await insertSeries("Single Show");
    for (let n = 1; n <= 3; n++) await insertEpisode(showId, 1, n);
    searchAllIndexers.mockResolvedValue([]);

    await runAutoSearch();

    const calls = queryCalls();
    expect(calls[0]).toBe("Single Show S01");
    expect(calls.slice(1).sort()).toEqual(["Single Show S01E01", "Single Show S01E02", "Single Show S01E03"]);
  });

  it("does not take a two-episode release as a season pack", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
    const showId = await insertSeries("Batch Show");
    for (let n = 1; n <= 4; n++) await insertEpisode(showId, 1, n);
    searchAllIndexers.mockImplementation(async (_i: unknown, query: string) =>
      query === "Batch Show S01" ? [fakeResult({ title: "Batch.Show.S01E01-E02.1080p.WEB-DL-GRP", downloadUrl: "magnet:?xt=batch" })] : []
    );

    await runAutoSearch();

    // The episodes are searched side by side, so only the season search's place (first) is fixed.
    const calls = queryCalls();
    expect(calls[0]).toBe("Batch Show S01");
    expect(calls.slice(1).sort()).toEqual(["Batch Show S01E01", "Batch Show S01E02", "Batch Show S01E03", "Batch Show S01E04"]);
  });

  it("does not look for a pack of a season that is still airing, has an unmonitored episode, or wants one episode", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
    searchAllIndexers.mockResolvedValue([]);
    const airing = await insertSeries("Airing");
    await insertEpisode(airing, 1, 1);
    await insertEpisode(airing, 1, 2);
    await insertEpisode(airing, 1, 3, futureDate(5));
    const unmonitored = await insertSeries("Unmonitored");
    await insertEpisode(unmonitored, 1, 1);
    await insertEpisode(unmonitored, 1, 2);
    await db.prepare("UPDATE episodes SET monitored = 0 WHERE id = ?").run(await insertEpisode(unmonitored, 1, 3));
    const single = await insertSeries("One Wanted");
    await insertEpisode(single, 1, 1);
    await giveFile("episodes", await insertEpisode(single, 1, 2), "WEBDL-1080p");
    await giveFile("episodes", await insertEpisode(single, 1, 3), "WEBDL-1080p");

    await runAutoSearch();

    expect(seasonQueries()).toEqual([]);
    expect(queryCalls()).toContain("Airing S01E01");
    expect(queryCalls()).not.toContain("Airing S01E03");
    expect(queryCalls()).toContain("One Wanted S01E01");
  });

  it("looks for a season pack twice, then once a day", async () => {
    await insertClient();
    await insertIndexerRow();
    getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
    searchAllIndexers.mockResolvedValue([]);
    const showId = await insertSeries("Backoff Show");
    for (let n = 1; n <= 2; n++) await insertEpisode(showId, 1, n);

    for (let cycle = 0; cycle < 3; cycle++) await runAutoSearch();

    expect(queryCalls().filter((q) => q === "Backoff Show S01")).toHaveLength(2);
    const row = (await db.prepare("SELECT misses FROM season_searches WHERE media_item_id = ?").get(showId)) as { misses: number };
    expect(Number(row.misses)).toBe(2);
  });

  it("counts a season search against the cycle's cap", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
    searchAllIndexers.mockResolvedValue([]);
    config.autoSearchMaxPerCycle = 2;
    const showId = await insertSeries("Capped Show");
    for (let n = 1; n <= 3; n++) await insertEpisode(showId, 1, n);

    await runAutoSearch();

    // The season search takes one of the two slots, so one episode is searched, not two. Which one is not fixed:
    // a show's episodes run three at a time, and the one that reaches the slot first takes it.
    const calls = queryCalls();
    expect(calls[0]).toBe("Capped Show S01");
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatch(/^Capped Show S01E0[1-3]$/);
  });
});

describe("a season pack found by an episode search", () => {
  const profileOf = () => insertProfile(["HDTV-720p", "WEBDL-720p", "WEBDL-1080p", "Bluray-1080p"], "Bluray-1080p");

  it("is passed over for the single episode when it would fill one episode of ten", async () => {
    await insertClient();
    const adapter = urlKeyedAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const showId = await insertSeries("Almost Done");
    await db.prepare("UPDATE media_items SET quality_profile_id = ? WHERE id = ?").run(await profileOf(), showId);
    let target = 0;
    for (let n = 1; n <= 10; n++) {
      const id = await insertEpisode(showId, 1, n);
      if (n === 5) target = id;
      else await giveFile("episodes", id, "Bluray-1080p");
    }
    searchAllIndexers.mockResolvedValue([
      fakeResult({ title: "Almost.Done.S01.1080p.WEB-DL-GRP", size: 20_000_000_000, seeders: 900, downloadUrl: "magnet:?xt=pack" }),
      fakeResult({ title: "Almost.Done.S01E05.720p.WEB-DL-GRP", size: 1_000_000_000, seeders: 5, downloadUrl: "magnet:?xt=single" }),
    ]);

    await searchAndGrabTargets([{ mediaItemId: showId, episodeId: target }]);

    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
    expect(adapter.addDownload.mock.calls[0][1]).toBe("magnet:?xt=single");
  });

  it("is taken when most of the season is missing, and covers the season in the queue", async () => {
    await insertClient();
    const adapter = urlKeyedAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const showId = await insertSeries("Mostly Missing");
    await db.prepare("UPDATE media_items SET quality_profile_id = ? WHERE id = ?").run(await profileOf(), showId);
    let target = 0;
    for (let n = 1; n <= 10; n++) {
      const id = await insertEpisode(showId, 1, n);
      if (n > 6) await giveFile("episodes", id, "Bluray-1080p");
      else if (n === 5) target = id;
    }
    searchAllIndexers.mockResolvedValue([
      fakeResult({ title: "Mostly.Missing.S01.1080p.WEB-DL-GRP", size: 20_000_000_000, downloadUrl: "magnet:?xt=pack" }),
      fakeResult({ title: "Mostly.Missing.S01E05.720p.WEB-DL-GRP", size: 1_000_000_000, downloadUrl: "magnet:?xt=single" }),
    ]);

    const [result] = await searchAndGrabTargets([{ mediaItemId: showId, episodeId: target }]);

    expect(result.grabbed).toBe(true);
    expect(adapter.addDownload.mock.calls[0][1]).toBe("magnet:?xt=pack");
    const rows = (await db.prepare("SELECT episode_id, season_number FROM queue WHERE media_item_id = ?").all(showId)) as any[];
    expect(rows).toEqual([{ episode_id: target, season_number: 1 }]);
  });

  it("is passed over when the season has not finished airing or has an unmonitored episode", async () => {
    await insertClient();
    const adapter = urlKeyedAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const airing = await insertSeries("Still Airing");
    const e1 = await insertEpisode(airing, 3, 1);
    await insertEpisode(airing, 3, 2, futureDate(9));
    const hidden = await insertSeries("Has Hidden");
    const h1 = await insertEpisode(hidden, 1, 1);
    await db.prepare("UPDATE episodes SET monitored = 0 WHERE id = ?").run(await insertEpisode(hidden, 1, 2));
    searchAllIndexers.mockImplementation(async (_i: unknown, query: string) => {
      const still = query.startsWith("Still");
      const show = still ? "Still.Airing" : "Has.Hidden";
      const season = still ? "S03" : "S01";
      return [
        fakeResult({ title: `${show}.${season}.1080p.WEB-DL-GRP`, seeders: 900, downloadUrl: `magnet:?xt=${show}-pack` }),
        fakeResult({ title: `${show}.${season}E01.720p.WEB-DL-GRP`, seeders: 5, downloadUrl: `magnet:?xt=${show}-single` }),
      ];
    });

    await searchAndGrabTargets([
      { mediaItemId: airing, episodeId: e1 },
      { mediaItemId: hidden, episodeId: h1 },
    ]);

    expect(adapter.addDownload.mock.calls.map((c) => c[1]).sort()).toEqual(["magnet:?xt=Has.Hidden-single", "magnet:?xt=Still.Airing-single"]);
  });

  it("is taken whatever it covers once the guards are switched off", async () => {
    await insertClient();
    const adapter = urlKeyedAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    setSetting("seasonPackGuards", "0");
    try {
      const showId = await insertSeries("No Guards");
      await db.prepare("UPDATE media_items SET quality_profile_id = ? WHERE id = ?").run(await profileOf(), showId);
      let target = 0;
      for (let n = 1; n <= 10; n++) {
        const id = await insertEpisode(showId, 1, n);
        if (n === 5) target = id;
        else await giveFile("episodes", id, "Bluray-1080p");
      }
      searchAllIndexers.mockResolvedValue([
        fakeResult({ title: "No.Guards.S01.1080p.WEB-DL-GRP", size: 20_000_000_000, downloadUrl: "magnet:?xt=pack" }),
        fakeResult({ title: "No.Guards.S01E05.720p.WEB-DL-GRP", size: 1_000_000_000, downloadUrl: "magnet:?xt=single" }),
      ]);

      await searchAndGrabTargets([{ mediaItemId: showId, episodeId: target }]);

      expect(adapter.addDownload.mock.calls[0][1]).toBe("magnet:?xt=pack");
    } finally {
      setSetting("seasonPackGuards", "");
    }
  });
});

describe("explicit episode targets of one season", () => {
  it("are looked for as a pack once, and the episodes the pack covers are not searched", async () => {
    await insertClient();
    const adapter = urlKeyedAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const showId = await insertSeries("Selected");
    const ids = [await insertEpisode(showId, 1, 1), await insertEpisode(showId, 1, 2), await insertEpisode(showId, 1, 3)];
    searchAllIndexers.mockImplementation(async (_i: unknown, query: string) =>
      query === "Selected S01" ? [fakeResult({ title: "Selected.S01.1080p.WEB-DL-GRP", downloadUrl: "magnet:?xt=pack" })] : []
    );

    const results = await searchAndGrabTargets(ids.map((episodeId) => ({ mediaItemId: showId, episodeId })));

    expect(queryCalls()).toEqual(["Selected S01"]);
    expect(adapter.addDownload).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(3);
  });
});

describe("search backoff", () => {
  const missesOf = async (table: string, id: number): Promise<number> =>
    Number(((await db.prepare(`SELECT auto_search_misses FROM ${table} WHERE id = ?`).get(id)) as { auto_search_misses: number }).auto_search_misses);

  it("searches a target that found nothing three times, then not again for a day", async () => {
    await insertClient();
    await insertIndexerRow();
    getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
    searchAllIndexers.mockResolvedValue([]);
    const movie = await insertMovie();

    for (let cycle = 0; cycle < 5; cycle++) await runAutoSearch();

    expect(new Set(queryCalls()).size).toBe(1);
    const searches = queryCalls().length;
    expect(await missesOf("media_items", movie.id)).toBe(3);
    expect(searches).toBeGreaterThanOrEqual(3);
    for (let cycle = 0; cycle < 3; cycle++) await runAutoSearch();
    expect(queryCalls()).toHaveLength(searches);
  });

  it("searches it again after its wait, and starts the count over once something is grabbed", async () => {
    await insertClient();
    await insertIndexerRow();
    getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
    searchAllIndexers.mockResolvedValue([]);
    const movie = await insertMovie();
    await db.prepare("UPDATE media_items SET auto_search_misses = 4, last_auto_searched_at = ? WHERE id = ?").run(storedAgo(2 * 3_600_000), movie.id);
    await runAutoSearch();
    expect(searchAllIndexers).not.toHaveBeenCalled();

    await db.prepare("UPDATE media_items SET last_auto_searched_at = ? WHERE id = ?").run(storedAgo(25 * 3_600_000), movie.id);
    searchAllIndexers.mockResolvedValue([fakeResult()]);
    await runAutoSearch();

    expect(searchAllIndexers).toHaveBeenCalled();
    expect(await missesOf("media_items", movie.id)).toBe(0);
  });

  it("always searches an episode that aired in the last two weeks", async () => {
    await insertClient();
    await insertIndexerRow();
    getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
    searchAllIndexers.mockResolvedValue([]);
    const showId = await insertSeries("Fresh Show");
    const fresh = await insertEpisode(showId, 5, 1, futureDate(-2));
    const old = await insertEpisode(showId, 1, 1, "2019-01-01");
    await db.prepare("UPDATE episodes SET auto_search_misses = 9, last_auto_searched_at = ? WHERE id IN (?, ?)").run(storedAgo(1000), fresh, old);

    await runAutoSearch();

    expect(queryCalls()).toEqual(["Fresh Show S05E01"]);
  });

  const stampOf = async (table: string, id: number): Promise<string | null> =>
    ((await db.prepare(`SELECT last_auto_searched_at FROM ${table} WHERE id = ?`).get(id)) as { last_auto_searched_at: string | null }).last_auto_searched_at;

  it("leaves a target alone while every indexer for its type is backed off: not searched, not stamped, not counted", async () => {
    await insertClient();
    await insertIndexerRow();
    getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
    searchAllIndexers.mockResolvedValue([]);
    isIndexerBackedOff.mockReturnValue(true);
    const movie = await insertMovie();

    await runAutoSearch();

    expect(searchAllIndexers).not.toHaveBeenCalled();
    expect(await missesOf("media_items", movie.id)).toBe(0);
    expect(await stampOf("media_items", movie.id)).toBeNull();
  });

  it("does not count or stamp a search no indexer answered (one that failed, or was over its hourly limit)", async () => {
    await insertClient();
    await insertIndexerRow();
    getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
    const unanswered: any[] = [];
    searchReaches.set(unanswered, { applicable: 1, answered: 0 });
    searchAllIndexers.mockResolvedValue(unanswered);
    const movie = await insertMovie();
    await db.prepare("UPDATE media_items SET auto_search_misses = 4, last_auto_searched_at = ? WHERE id = ?").run(storedAgo(25 * 3_600_000), movie.id);
    const stampBefore = await stampOf("media_items", movie.id);

    await runAutoSearch();

    expect(searchAllIndexers).toHaveBeenCalled();
    expect(await missesOf("media_items", movie.id)).toBe(4);
    expect(await stampOf("media_items", movie.id)).toBe(stampBefore);
  });

  it("counts a search an indexer answered, however few of them did", async () => {
    await insertClient();
    await insertIndexerRow();
    getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
    const answered: any[] = [];
    searchReaches.set(answered, { applicable: 3, answered: 1 });
    searchAllIndexers.mockResolvedValue(answered);
    const movie = await insertMovie();

    await runAutoSearch();

    expect(await missesOf("media_items", movie.id)).toBe(1);
    expect(await stampOf("media_items", movie.id)).not.toBeNull();
  });

  it("does not count a release the delay profile alone is holding back, and searches for it again at the next cycle", async () => {
    await insertClient();
    await insertIndexerRow();
    getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
    await db
      .prepare(
        "INSERT INTO delay_profiles (tag_id, enable_usenet, enable_torrent, usenet_delay_minutes, torrent_delay_minutes, bypass_if_highest_quality, order_index) VALUES (NULL, 1, 1, 0, 1440, 0, 0)"
      )
      .run();
    searchAllIndexers.mockResolvedValue([fakeResult({ publishDate: new Date().toISOString() })]);
    const movie = await insertMovie();
    await db.prepare("UPDATE media_items SET auto_search_misses = 4, last_auto_searched_at = ? WHERE id = ?").run(storedAgo(25 * 3_600_000), movie.id);

    await runAutoSearch();

    expect(searchAllIndexers).toHaveBeenCalledTimes(1);
    expect(await db.prepare("SELECT 1 AS x FROM queue").all()).toHaveLength(0);
    expect(await missesOf("media_items", movie.id)).toBe(0);
  });

  it("still counts a search whose releases the delay profile does not explain", async () => {
    await insertClient();
    await insertIndexerRow();
    getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
    await db
      .prepare(
        "INSERT INTO delay_profiles (tag_id, enable_usenet, enable_torrent, usenet_delay_minutes, torrent_delay_minutes, bypass_if_highest_quality, order_index) VALUES (NULL, 1, 1, 0, 1440, 0, 0)"
      )
      .run();
    // A blocklisted release is refused with or without the delay, so the delay does not explain the empty-handed search.
    searchAllIndexers.mockResolvedValue([fakeResult({ publishDate: new Date().toISOString() })]);
    const movie = await insertMovie();
    await db.prepare("INSERT INTO blocklist (media_item_id, release_title, reason) VALUES (?, ?, 'bad')").run(movie.id, fakeResult().title);

    await runAutoSearch();

    expect(await missesOf("media_items", movie.id)).toBe(1);
  });

  it("is switched off by the searchBackoff setting", async () => {
    await insertClient();
    await insertIndexerRow();
    getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
    searchAllIndexers.mockResolvedValue([]);
    setSetting("searchBackoff", "0");
    try {
      await insertMovie();
      await runAutoSearch();
      const perCycle = queryCalls().length;
      for (let cycle = 0; cycle < 4; cycle++) await runAutoSearch();
      expect(queryCalls()).toHaveLength(perCycle * 5);
    } finally {
      setSetting("searchBackoff", "");
    }
  });
});

describe("the auto-upgrade job's limits", () => {
  const candidate = (mediaItemId: number, episodeId?: number) => ({
    mediaItemId,
    ...(episodeId ? { episodeId } : {}),
    currentQuality: "HDTV-720p",
    cutoff: "WEBDL-1080p",
    profileName: "P",
    target: "T",
  });

  it("searches no more than a cycle's cap, the longest unsearched first, and stamps what it searched", async () => {
    setSetting("autoUpgradeEnabled", "1");
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
    searchAllIndexers.mockResolvedValue([]);
    config.autoSearchMaxPerCycle = 2;
    const movies = [];
    for (let i = 0; i < 3; i++) {
      const movie = await insertMovie({ title: `Upgrade ${i}`, sort_title: `upgrade ${i}`, year: 2000 + i });
      await giveFile("media_items", movie.id, "HDTV-720p");
      movies.push(movie);
    }
    await db.prepare("UPDATE media_items SET last_auto_searched_at = ? WHERE id = ?").run("2026-01-01 00:00:00", movies[0].id);
    await db.prepare("UPDATE media_items SET last_auto_searched_at = ? WHERE id = ?").run("2026-02-01 00:00:00", movies[1].id);
    findUpgradeCandidates.mockResolvedValue(movies.map((m) => candidate(m.id)));

    await runAutoUpgrade();

    // The never-searched one and the longest-ago searched, not the most recently searched.
    const searched = queryCalls();
    expect(searched).toHaveLength(2);
    expect(searched.some((q) => q.includes("Upgrade 1"))).toBe(false);
    const stamped = (await db.prepare("SELECT id FROM media_items WHERE last_auto_searched_at > '2026-06-01' ORDER BY id").all()) as { id: number }[];
    expect(stamped.map((r) => r.id)).toEqual([movies[0].id, movies[2].id]);
  });

  it("looks for a pack once for several below-cutoff episodes of a finished season, and skips the ones it covers", async () => {
    setSetting("autoUpgradeEnabled", "1");
    await insertClient();
    const adapter = urlKeyedAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const showId = await insertSeries("Upgrade Season");
    await db.prepare("UPDATE media_items SET quality_profile_id = ? WHERE id = ?").run(await insertProfile(["HDTV-720p", "WEBDL-1080p"], "WEBDL-1080p"), showId);
    const ids = [];
    for (let n = 1; n <= 3; n++) {
      const id = await insertEpisode(showId, 1, n);
      await giveFile("episodes", id, "HDTV-720p");
      ids.push(id);
    }
    searchAllIndexers.mockImplementation(async (_i: unknown, query: string) =>
      query === "Upgrade Season S01" ? [fakeResult({ title: "Upgrade.Season.S01.1080p.WEB-DL-GRP", downloadUrl: "magnet:?xt=upgrade-pack" })] : []
    );
    findUpgradeCandidates.mockResolvedValue(ids.map((id) => candidate(showId, id)));

    await runAutoUpgrade();

    expect(queryCalls()).toEqual(["Upgrade Season S01"]);
    expect(adapter.addDownload.mock.calls.map((c) => c[1])).toEqual(["magnet:?xt=upgrade-pack"]);
  });
});

describe("after the Round 10 review", () => {
  const packOf = (title: string) => ({ result: fakeResult({ title, downloadUrl: `magnet:?xt=${title}` }), quality: "WEBDL-1080p" });

  describe("a pack for a season is sent once", () => {
    it("whoever finds it: a second pack of the same season is refused while one is queued, unless an admin sends it", async () => {
      const showId = await insertSeries();
      await insertEpisode(showId, 1, 1);
      const client = await insertClient();
      const adapter = urlKeyedAdapter();
      getDownloadClientAdapter.mockReturnValue(adapter);
      const show = { id: showId, title: "Show" } as any;

      expect(await grab(client, show, null, null, packOf("Show.S01.1080p.WEB-DL-GRP"), 0, 1, "rss")).toBe(true);
      expect(await grab(client, show, null, null, packOf("Show.S01.2160p.WEB-DL-OTHER"), 0, 1, "auto")).toBe(false);
      expect(adapter.addDownload).toHaveBeenCalledTimes(1);
      expect(await grab(client, show, null, null, packOf("Show.S01.720p.WEB-DL-THIRD"), 0, 1, "interactive")).toBe(true);
      expect(adapter.addDownload).toHaveBeenCalledTimes(2);
    });

    it("but takes a pack of each part of an aired season that a scene splits in two", async () => {
      const showId = await insertSeries();
      await insertEpisode(showId, 1, 1);
      const client = await insertClient();
      const adapter = urlKeyedAdapter();
      getDownloadClientAdapter.mockReturnValue(adapter);
      const show = { id: showId, title: "Show" } as any;

      expect(await grab(client, show, null, null, packOf("Show.S02.1080p.WEB-DL-GRP"), 0, 1, "auto")).toBe(true);
      expect(await grab(client, show, null, null, packOf("Show.S03.1080p.WEB-DL-GRP"), 0, 1, "auto")).toBe(true);
      expect(adapter.addDownload).toHaveBeenCalledTimes(2);
    });
  });

  it("sees an episode as covered by a queued pack that calls the season by the scene's number", async () => {
    const showId = await insertSeries();
    const inSceneTwo = await insertEpisode(showId, 1, 1);
    const inSceneThree = await insertEpisode(showId, 1, 2);
    await db.prepare("UPDATE episodes SET scene_season_number = 2, scene_episode_number = 1 WHERE id = ?").run(inSceneTwo);
    await db.prepare("UPDATE episodes SET scene_season_number = 3, scene_episode_number = 1 WHERE id = ?").run(inSceneThree);
    await db.prepare("INSERT INTO queue (media_item_id, season_number, title, status) VALUES (?, 1, 'Show.S02.1080p.WEB-DL-GRP', 'downloading')").run(showId);

    expect(await isAlreadyQueued(showId, inSceneTwo, null)).toBe(true);
    expect(await isAlreadyQueued(showId, inSceneThree, null)).toBe(false);
  });

  describe("a season a scene splits", () => {
    it("is looked for by the number a release calls it, with its own backoff", async () => {
      await insertClient();
      await insertIndexerRow();
      getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
      searchAllIndexers.mockResolvedValue([]);
      const showId = await insertSeries("Scene Show");
      for (const n of [1, 2]) {
        const id = await insertEpisode(showId, 1, n);
        await db.prepare("UPDATE episodes SET scene_season_number = 2, scene_episode_number = ? WHERE id = ?").run(n, id);
      }

      await runAutoSearch();

      expect(seasonQueries()).toEqual(["Scene Show S02"]);
      const rows = (await db.prepare("SELECT season_number, misses FROM season_searches WHERE media_item_id = ?").all(showId)) as any[];
      expect(rows.map((r) => ({ season_number: Number(r.season_number), misses: Number(r.misses) }))).toEqual([{ season_number: 2, misses: 1 }]);
    });
  });

  it("wakes a season whose pack the delay profile holds back, instead of counting a miss", async () => {
    await insertClient();
    await insertIndexerRow();
    getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
    await db
      .prepare(
        "INSERT INTO delay_profiles (tag_id, enable_usenet, enable_torrent, usenet_delay_minutes, torrent_delay_minutes, bypass_if_highest_quality, order_index) VALUES (NULL, 1, 1, 0, 1440, 0, 0)"
      )
      .run();
    const showId = await insertSeries("Held Show");
    for (let n = 1; n <= 3; n++) await insertEpisode(showId, 1, n);
    await db.prepare("INSERT INTO season_searches (media_item_id, season_number, misses, last_searched_at) VALUES (?, 1, 5, ?)").run(showId, storedAgo(25 * 3_600_000));
    searchAllIndexers.mockImplementation(async (_i: unknown, query: string) =>
      query === "Held Show S01" ? [fakeResult({ title: "Held.Show.S01.1080p.WEB-DL-GRP", downloadUrl: "magnet:?xt=held", publishDate: new Date().toISOString() })] : []
    );

    await runAutoSearch();

    expect(seasonQueries()).toEqual(["Held Show S01"]);
    expect(await db.prepare("SELECT 1 AS x FROM queue").all()).toHaveLength(0);
    expect(await db.prepare("SELECT 1 AS x FROM season_searches WHERE media_item_id = ?").all(showId)).toHaveLength(0);
  });

  it("does not search a show for packs unless it is a series or an anime", async () => {
    const { packsPossibleFor } = await import("../src/services/scheduler.js");
    expect(packsPossibleFor({ type: "series", seriesType: null } as any)).toBe(true);
    expect(packsPossibleFor({ type: "anime", seriesType: "anime" } as any)).toBe(true);
    expect(packsPossibleFor({ type: "series", seriesType: "daily" } as any)).toBe(false);
    for (const type of ["sports", "course", "adult", "movie", "artist"]) expect(packsPossibleFor({ type, seriesType: null } as any)).toBe(false);
  });

  describe("the plain RSS feeds", () => {
    const hintsOfCall = (index: number) => (searchAllIndexers.mock.calls[index]?.[5] ?? {}) as { includeFeeds?: boolean };

    it("are left to the RSS sync by an automatic search, and looked through by one the admin asked for", async () => {
      await insertClient();
      await insertIndexerRow();
      getDownloadClientAdapter.mockReturnValue(urlKeyedAdapter());
      searchAllIndexers.mockResolvedValue([]);
      const movie = await insertMovie();

      await runAutoSearch();
      expect(searchAllIndexers).toHaveBeenCalled();
      expect(hintsOfCall(0).includeFeeds).toBeFalsy();

      searchAllIndexers.mockClear();
      await searchAndGrabTargets([{ mediaItemId: movie.id }]);
      expect(hintsOfCall(0).includeFeeds).toBe(true);
    });
  });
});

describe("Round 14: choosing among releases of a music, book or ROM title", () => {
  const choose = (results: any[], mediaType: string, name: { title: string; parentTitle?: string }) =>
    chooseBestResult(results, [], "", null, 0, null, new Set(), mediaType, null, null, null, { name });

  it("takes the lossless rip over a better-seeded lossy one of the same album", async () => {
    const mp3 = fakeResult({ title: "Queen - Greatest Hits (1981) [MP3 320]", seeders: 900 });
    const flac = fakeResult({ title: "Queen - Greatest Hits (1981) [FLAC]", seeders: 5 });
    expect((await choose([mp3, flac], "artist", { title: "Greatest Hits", parentTitle: "Queen" }))?.result).toBe(flac);
  });

  it("takes the epub over a better-seeded pdf, and a USA ROM over a Japanese one", async () => {
    const pdf = fakeResult({ title: "Frank Herbert - Dune (1965) [PDF]", seeders: 900 });
    const epub = fakeResult({ title: "Frank Herbert - Dune (1965) [EPUB]", seeders: 5 });
    expect((await choose([pdf, epub], "author", { title: "Dune", parentTitle: "Frank Herbert" }))?.result).toBe(epub);
    const japan = fakeResult({ title: "Super Mario Bros. (Japan)", seeders: 900 });
    const usa = fakeResult({ title: "Super Mario Bros. (USA)", seeders: 5 });
    expect((await choose([japan, usa], "rom", { title: "Super Mario Bros." }))?.result).toBe(usa);
  });

  it("refuses the other year's album when the artist has two of that title", async () => {
    const old = fakeResult({ title: "Queen - Greatest Hits (1981) [FLAC]", seeders: 900 });
    const wanted = { title: "Greatest Hits", parentTitle: "Queen", releaseYear: 2008, sameTitledYears: [1981] };
    expect(await choose([old], "artist", wanted)).toBeNull();
    const reissue = fakeResult({ title: "Queen - Greatest Hits (2008) [FLAC]", seeders: 5 });
    expect((await choose([old, reissue], "artist", wanted))?.result).toBe(reissue);
  });
});

describe("N24: a better format replaces the file of an album, a book or an issue", () => {
  async function albumWithFile(releaseTitle: string | null): Promise<{ artistId: number; albumId: number }> {
    const artistId = Number(
      (await db.prepare("INSERT INTO media_items (type, title, sort_title, monitored, has_file, status) VALUES ('artist','Queen','queen',1,1,'downloaded')").run()).lastInsertRowid
    );
    const albumId = Number(
      (
        await db
          .prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, quality, file_release_title) VALUES (?, 'Greatest Hits', 1, 1, 'Unknown', ?)")
          .run(artistId, releaseTitle)
      ).lastInsertRowid
    );
    return { artistId, albumId };
  }

  it("takes a lossless release for a lossy file when the setting is on, and nothing when it is off", async () => {
    await insertClient();
    const adapter = fakeAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const { artistId, albumId } = await albumWithFile("Queen - Greatest Hits (1981) [MP3 320]");
    searchAllIndexers.mockResolvedValue([fakeResult({ title: "Queen - Greatest Hits (1981) [FLAC]" })]);

    const [off] = await searchAndGrabTargets([{ mediaItemId: artistId, subItemId: albumId }]);
    expect(off.grabbed).toBe(false);
    expect(off.error).toMatch(/no quality to upgrade by/);

    setSetting("nonVideoUpgrades", "1");
    try {
      const [on] = await searchAndGrabTargets([{ mediaItemId: artistId, subItemId: albumId }]);
      expect(on).toMatchObject({ grabbed: true });
      expect(adapter.addDownload).toHaveBeenCalledTimes(1);
    } finally {
      setSetting("nonVideoUpgrades", "");
    }
  });

  it("refuses an equal or a lower format, a file already in the best format and a file whose release is unknown", async () => {
    await insertClient();
    getDownloadClientAdapter.mockReturnValue(fakeAdapter());
    setSetting("nonVideoUpgrades", "1");
    try {
      const lossy = await albumWithFile("Queen - Greatest Hits (1981) [MP3 320]");
      searchAllIndexers.mockResolvedValue([fakeResult({ title: "Queen - Greatest Hits (1981) [MP3 320]" }), fakeResult({ title: "Queen - Greatest Hits (1981) [MP3 128]" })]);
      const [same] = await searchAndGrabTargets([{ mediaItemId: lossy.artistId, subItemId: lossy.albumId }]);
      expect(same.grabbed).toBe(false);

      const best = await albumWithFile("Queen - Greatest Hits (1981) [FLAC]");
      searchAllIndexers.mockResolvedValue([fakeResult({ title: "Queen - Greatest Hits (1981) [FLAC 24-96]" })]);
      const [already] = await searchAndGrabTargets([{ mediaItemId: best.artistId, subItemId: best.albumId }]);
      expect(already.error).toMatch(/no quality to upgrade by/);

      const unknown = await albumWithFile(null);
      searchAllIndexers.mockResolvedValue([fakeResult({ title: "Queen - Greatest Hits (1981) [FLAC]" })]);
      const [nothing] = await searchAndGrabTargets([{ mediaItemId: unknown.artistId, subItemId: unknown.albumId }]);
      expect(nothing.error).toMatch(/no quality to upgrade by/);
    } finally {
      setSetting("nonVideoUpgrades", "");
    }
  });

  it("lists such files as upgrade candidates only with the setting on, never the best format", async () => {
    const { findUpgradeCandidates, clearUpgradeCandidatesCache } = await vi.importActual<typeof import("../src/services/upgradeCandidates.js")>("../src/services/upgradeCandidates.js");
    const lossy = await albumWithFile("Queen - Greatest Hits (1981) [MP3 320]");
    await albumWithFile("Queen - Greatest Hits (1981) [FLAC]");
    clearUpgradeCandidatesCache();
    expect((await findUpgradeCandidates()).filter((c) => c.subItemId)).toEqual([]);
    setSetting("nonVideoUpgrades", "1");
    try {
      clearUpgradeCandidatesCache();
      const found = (await findUpgradeCandidates()).filter((c) => c.subItemId);
      expect(found.map((c) => c.subItemId)).toEqual([lossy.albumId]);
    } finally {
      setSetting("nonVideoUpgrades", "");
      clearUpgradeCandidatesCache();
    }
  });
});

describe("the minimum format score is a video setting (N30)", () => {
  it("does not stop an album from being grabbed for want of a score no format of its type can give", async () => {
    const profile = Number(
      (
        await db
          .prepare("INSERT INTO quality_profiles (name, allowed_qualities, cutoff, min_format_score) VALUES (?, ?, 'WEBDL-1080p', 10)")
          .run(`Min-${Math.random()}`, JSON.stringify(["WEBDL-1080p"]))
      ).lastInsertRowid
    );
    const album = fakeResult({ title: "Queen - Greatest Hits (1981) [FLAC]" });
    const chosen = await chooseBestResult([album], [], "", profile, 10, null, new Set(), "artist", null, null, null, { name: { title: "Greatest Hits", parentTitle: "Queen" } });
    expect(chosen?.result).toBe(album);
  });
});

describe("N26: a wanted title that carries a provider's edition", () => {
  it("takes the plain album's release for 'Thriller - Remastered' and its own edition's release too", async () => {
    const choose = (results: any[]) =>
      chooseBestResult(results, [], "", null, 0, null, new Set(), "artist", null, null, null, { name: { title: "Thriller - Remastered", parentTitle: "Michael Jackson" } });
    const plain = fakeResult({ title: "Michael Jackson - Thriller (1982) [FLAC]" });
    const edition = fakeResult({ title: "Michael Jackson - Thriller (Remastered) [FLAC]" });
    expect((await choose([plain]))?.result).toBe(plain);
    expect((await choose([edition]))?.result).toBe(edition);
    expect(await choose([fakeResult({ title: "Michael Jackson - Bad (1987) [FLAC]" })])).toBeNull();
  });
});

describe("Round 14: an album or book not yet out", () => {
  it("is not yet released until its date has passed, a year or month alone only once the whole of it has", async () => {
    const { isNotYetReleased } = await import("../src/services/scheduler.js");
    const now = new Date("2026-10-26T12:00:00Z");
    expect(isNotYetReleased("2026-11-04", now)).toBe(true);
    expect(isNotYetReleased("2026-10-26", now)).toBe(false);
    expect(isNotYetReleased("2025-01-01", now)).toBe(false);
    expect(isNotYetReleased("2026-11", now)).toBe(true);
    expect(isNotYetReleased("2026-10", now)).toBe(false);
    expect(isNotYetReleased("2027", now)).toBe(true);
    expect(isNotYetReleased("2026", now)).toBe(false);
    expect(isNotYetReleased(null, now)).toBe(false);
    expect(isNotYetReleased("sometime", now)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Round 20: a client's own problems are not the release's, and only the release's fault fails an import
// (backend parity audit DL2, DL3, DL4, DL6, DL8, DL11, DL15)
// ---------------------------------------------------------------------------

describe("Round 20 — paused downloads and client warnings are kept, not failed", () => {
  async function insertStuckRow(clientId: number, download = "dl-1", hoursAgo = 8) {
    const movie = await insertMovie({ title: `Movie ${Math.random()}`, sort_title: "x" });
    const result = await db
      .prepare(
        `INSERT INTO queue (media_item_id, title, download_client_id, download_id, status, progress, last_progress_at) VALUES (?, 'Some.Release.2020.1080p-GRP', ?, ?, 'downloading', 0.3, ${nowOffsetHoursExpr(db, -hoursAgo)})`
      )
      .run(movie.id, clientId, download);
    return { id: Number(result.lastInsertRowid), mediaItemId: movie.id };
  }

  it("leaves a paused or queued download alone however long its progress has not moved", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(
      fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 0.3, status: "downloading", paused: true }]) })
    );
    const { id, mediaItemId } = await insertStuckRow(client.id);

    await cleanupStalledDownloads();

    expect(await queueStatus(id)).toBe("downloading");
    expect(removeQueueItemDownload).not.toHaveBeenCalled();
    expect(await blocklistedTitles(mediaItemId)).toEqual([]);
    expect(notifyFailed).not.toHaveBeenCalled();
  });

  it("leaves a download alone while the client reports a warning of its own", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(
      fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 0.3, status: "downloading", warning: "qBittorrent reports an error" }]) })
    );
    const { id, mediaItemId } = await insertStuckRow(client.id);

    await cleanupStalledDownloads();

    expect(await queueStatus(id)).toBe("downloading");
    expect(await blocklistedTitles(mediaItemId)).toEqual([]);
  });

  it("still fails a download that is running but has made no progress (the stall clock is for those)", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(
      fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 0.3, status: "downloading" }]) })
    );
    searchAllIndexers.mockResolvedValue([]);
    const { id } = await insertStuckRow(client.id);

    await cleanupStalledDownloads();

    expect(await queueStatus(id)).toBe("failed");
  });

  it("keeps a warned download through the poll, shows the warning, and clears it once the client stops saying it", async () => {
    const client = await insertClient();
    const getStatus = vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 0.3, status: "downloading", warning: "SABnzbd: Unpacking failed, write error or disk is full?" }]);
    getDownloadClientAdapter.mockReturnValue(fakeAdapter({ getStatus }));
    const { id, mediaItemId } = await insertStuckRow(client.id, "dl-1", 0);

    await pollQueue();

    expect(await queueStatus(id)).toBe("downloading");
    expect(queueClientNote(id)).toBe("SABnzbd: Unpacking failed, write error or disk is full?");
    expect(removeQueueItemDownload).not.toHaveBeenCalled();
    expect(await blocklistedTitles(mediaItemId)).toEqual([]);
    expect(searchAllIndexers).not.toHaveBeenCalled();

    getStatus.mockResolvedValue([{ downloadId: "dl-1", progress: 0.4, status: "downloading" }]);
    await pollQueue();
    expect(queueClientNote(id)).toBeNull();
  });

  it("notes a paused download for the Activity page without treating it as a problem", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(
      fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 0.3, status: "downloading", paused: true }]) })
    );
    const { id } = await insertStuckRow(client.id, "dl-1", 0);

    await pollQueue();

    expect(queueClientNote(id)).toMatch(/paused/i);
    expect(await queueStatus(id)).toBe("downloading");
  });

  it("blocklists a release the client failed with the client's own words as the reason", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(
      fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 1, status: "failed", failureReason: "SABnzbd: Aborted, cannot be completed" }]) })
    );
    searchAllIndexers.mockResolvedValue([]);
    const { mediaItemId } = await insertStuckRow(client.id, "dl-1", 0);

    await pollQueue();

    const row = (await db.prepare("SELECT reason FROM blocklist WHERE media_item_id = ?").get(mediaItemId)) as { reason: string };
    expect(row.reason).toBe("SABnzbd: Aborted, cannot be completed");
  });
});

describe("Round 20 — a Blackhole release that never appears ages out without blame (DL3)", () => {
  it("fails a week-old Blackhole row without blocklisting its release or searching again, and leaves a younger one", async () => {
    const client = await insertClient({ type: "blackhole" });
    const movie = await insertMovie({ title: "Black Hole Movie", sort_title: "x" });
    const young = await insertMovie({ title: "Young Hole Movie", sort_title: "y" });
    const insert = async (mediaItemId: number, hoursAgo: number) =>
      Number(
        (
          await db
            .prepare(
              `INSERT INTO queue (media_item_id, title, download_client_id, download_id, status, progress, added_at) VALUES (?, 'Release.BH', ?, 'uuid|Release.BH', 'downloading', 0, ${nowOffsetHoursExpr(db, -hoursAgo)})`
            )
            .run(mediaItemId, client.id)
        ).lastInsertRowid
      );
    const oldId = await insert(movie.id, 24 * 8);
    const youngId = await insert(young.id, 24);

    await cleanupStalledDownloads();

    expect(await queueStatus(oldId)).toBe("failed");
    expect(await queueStatus(youngId)).toBe("downloading");
    expect(await blocklistedTitles(movie.id)).toEqual([]);
    expect(searchAllIndexers).not.toHaveBeenCalled();
    expect(notifyFailed).toHaveBeenCalledTimes(1);
    const history = (await db.prepare("SELECT data FROM history WHERE media_item_id = ? AND event_type = 'failed'").get(movie.id)) as { data: string };
    expect(history.data).toMatch(/downloads folder/);
  });
});

describe("Round 30b — a Blackhole release whose output is still being written is not expired", () => {
  async function blackholeRow(name: string, hoursAgo: number, downloadId: string | null = `uuid-${name}|${name}`): Promise<number> {
    const client = (await db.prepare("SELECT id FROM download_clients WHERE type = 'blackhole' LIMIT 1").get()) as { id: number } | undefined;
    const clientId = client?.id ?? (await insertClient({ type: "blackhole" })).id;
    const movie = await insertMovie({ title: `Movie of ${name}`, sort_title: name.toLowerCase() });
    return Number(
      (
        await db
          .prepare(`INSERT INTO queue (media_item_id, title, download_client_id, download_id, status, progress, added_at) VALUES (?, ?, ?, ?, 'downloading', 0, ${nowOffsetHoursExpr(db, -hoursAgo)})`)
          .run(movie.id, name, clientId, downloadId)
      ).lastInsertRowid
    );
  }

  it("leaves a week-old row alone while the adapter says its output is busy, and expires it once it is not", async () => {
    const id = await blackholeRow("Slow.Release.2020", 24 * 9);
    blackholeOutputBusy.mockReturnValue(true);

    await cleanupStalledDownloads();

    expect(await queueStatus(id)).toBe("downloading");
    expect(blackholeOutputBusy).toHaveBeenCalledWith("uuid-Slow.Release.2020|Slow.Release.2020");
    expect(notifyFailed).not.toHaveBeenCalled();
    expect((await db.prepare("SELECT id FROM history WHERE event_type = 'failed'").all()) as unknown[]).toHaveLength(0);

    blackholeOutputBusy.mockReturnValue(false);
    await cleanupStalledDownloads();

    expect(await queueStatus(id)).toBe("failed");
    expect(notifyFailed).toHaveBeenCalledTimes(1);
  });

  it("asks about the rows past the timeout only, and each by its own id", async () => {
    const old = await blackholeRow("Old.One.2020", 24 * 9);
    const alsoOld = await blackholeRow("Old.Two.2020", 24 * 8);
    const young = await blackholeRow("Young.One.2020", 24 * 3);
    blackholeOutputBusy.mockImplementation((downloadId: string) => downloadId.includes("Old.One"));

    await cleanupStalledDownloads();

    expect(blackholeOutputBusy.mock.calls.map((c) => c[0]).sort()).toEqual(["uuid-Old.One.2020|Old.One.2020", "uuid-Old.Two.2020|Old.Two.2020"]);
    expect(await queueStatus(old)).toBe("downloading");
    expect(await queueStatus(alsoOld)).toBe("failed");
    expect(await queueStatus(young)).toBe("downloading");
  });

  it("uses the same timeout setting for the age and for the failure text", async () => {
    setSetting("blackholeTimeoutHours", "24");
    try {
      const id = await blackholeRow("Day.Old.2020", 30);

      await cleanupStalledDownloads();

      expect(await queueStatus(id)).toBe("failed");
      const history = (await db.prepare("SELECT data FROM history WHERE event_type = 'failed'").get()) as { data: string };
      expect(history.data).toMatch(/within 24h/);
    } finally {
      setSetting("blackholeTimeoutHours", "");
    }
  });
});

describe("Round 20 — only the release's own fault fails an import (DL8)", () => {
  async function completedRow(clientId: number) {
    const movie = await insertMovie({ title: `Movie ${Math.random()}`, sort_title: "x" });
    const result = await db
      .prepare("INSERT INTO queue (media_item_id, title, download_client_id, download_id, status, progress) VALUES (?, 'Some.Release.2020', ?, 'dl-1', 'downloading', 0)")
      .run(movie.id, clientId);
    return { id: Number(result.lastInsertRowid), mediaItemId: movie.id };
  }
  const finished = () => fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 1, status: "completed" }]) });

  it("leaves a completed download for a manual import when the import hits a flaky share, instead of blocklisting the release", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(finished());
    importQueueItem.mockRejectedValue(Object.assign(new Error("EIO: i/o error, rename"), { code: "EIO", path: "/downloads/x.mkv", dest: "/media/x.mkv" }));
    const { id, mediaItemId } = await completedRow(client.id);

    await pollQueue();

    const row = (await db.prepare("SELECT status, import_skipped_reason FROM queue WHERE id = ?").get(id)) as any;
    expect(row.status).toBe("completed");
    expect(row.import_skipped_reason).toMatch(/Couldn't place the file: EIO/);
    expect(await blocklistedTitles(mediaItemId)).toEqual([]);
    expect(searchAllIndexers).not.toHaveBeenCalled();
    expect(notifyManualInteractionRequired).toHaveBeenCalledTimes(1);
  });

  it("parks a plain unexpected error the same way", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(finished());
    importQueueItem.mockRejectedValue(new Error("SQLITE_BUSY: database is locked"));
    const { id, mediaItemId } = await completedRow(client.id);

    await pollQueue();

    expect(await queueStatus(id)).toBe("completed");
    expect(await blocklistedTitles(mediaItemId)).toEqual([]);
  });

  it("still fails the release when its source is gone at the client", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(finished());
    importQueueItem.mockRejectedValue(Object.assign(new Error("ENOENT: no such file or directory, rename"), { code: "ENOENT", path: "/downloads/gone.mkv", dest: "/media/x.mkv" }));
    searchAllIndexers.mockResolvedValue([]);
    const { id } = await completedRow(client.id);

    await pollQueue();

    expect(await queueStatus(id)).toBe("failed");
  });
});

describe("Round 20 — import-blocked rows stay, and the torrent's own hash is blocklisted (DL11, DL15)", () => {
  it("does not prune a completed row that is waiting for a manual import, however old", async () => {
    const movie = await insertMovie();
    const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
    const waiting = Number((await db.prepare("INSERT INTO queue (media_item_id, title, status, import_skipped_reason, updated_at) VALUES (?, 'x', 'completed', 'not an upgrade', ?)").run(movie.id, old)).lastInsertRowid);
    const forgotten = Number((await db.prepare("INSERT INTO queue (media_item_id, title, status, updated_at) VALUES (?, 'y', 'completed', ?)").run(movie.id, old)).lastInsertRowid);

    await pruneOldFailedQueueItems();

    expect(await db.prepare("SELECT id FROM queue WHERE id = ?").get(waiting)).toBeTruthy();
    expect(await db.prepare("SELECT id FROM queue WHERE id = ?").get(forgotten)).toBeUndefined();
  });

  it("blocklists the hash the client resolved when the indexer gave none", async () => {
    const movie = await insertMovie();
    searchAllIndexers.mockResolvedValue([]);

    await retryFailedGrab(
      {
        id: 1,
        mediaItemId: movie.id,
        title: "Bad.Release",
        episodeId: null,
        subItemId: null,
        retryCount: 0,
        protocol: "torrent",
        downloadId: "C12FE1C06BBA254A9DC9F519B335AA7C1367A88A",
        infoHash: null,
      } as any,
      "stalled"
    );

    const row = (await db.prepare("SELECT info_hash FROM blocklist WHERE media_item_id = ?").get(movie.id)) as { info_hash: string };
    expect(row.info_hash).toBe("c12fe1c06bba254a9dc9f519b335aa7c1367a88a");
  });

  it("keeps the indexer's hash when it gave one", async () => {
    const movie = await insertMovie();
    searchAllIndexers.mockResolvedValue([]);

    await retryFailedGrab(
      { id: 1, mediaItemId: movie.id, title: "Bad.Release", episodeId: null, subItemId: null, retryCount: 0, protocol: "torrent", downloadId: "a".repeat(40), infoHash: "b".repeat(40) } as any,
      "stalled"
    );

    const row = (await db.prepare("SELECT info_hash FROM blocklist WHERE media_item_id = ?").get(movie.id)) as { info_hash: string };
    expect(row.info_hash).toBe("b".repeat(40));
  });
});

// ---------------------------------------------------------------------------
// Round 20 review follow-ups: a parked import is retried a few times; a vanished warned download is not blamed
// ---------------------------------------------------------------------------

describe("Round 20 — a parked import is retried automatically a few times (DL8)", () => {
  async function parkedRow() {
    const movie = await insertMovie({ title: `Parked ${Math.random()}`, sort_title: "x" });
    const result = await db
      .prepare(
        "INSERT INTO queue (media_item_id, title, download_id, status, progress, import_skipped_reason) VALUES (?, 'Parked.Release.2020', 'dl-parked', 'completed', 1, 'Couldn''t place the file: EIO: i/o error')"
      )
      .run(movie.id);
    return { id: Number(result.lastInsertRowid), mediaItemId: movie.id };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("imports it again after the first wait, and the row is gone once that works", async () => {
    const { id } = await parkedRow();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date());

    await pollQueue(); // sees the parked row and schedules the first retry
    expect(importQueueItem).not.toHaveBeenCalled();

    vi.setSystemTime(new Date(Date.now() + 16 * 60_000));
    importQueueItem.mockImplementation(async (queueId: number) => {
      await db.prepare("DELETE FROM queue WHERE id = ?").run(queueId);
    });
    await pollQueue();

    expect(importQueueItem).toHaveBeenCalledTimes(1);
    expect(await db.prepare("SELECT id FROM queue WHERE id = ?").get(id)).toBeUndefined();
  });

  it("tries three times at growing intervals, keeps one note on the row, then tells the admin it gave up", async () => {
    const { id, mediaItemId } = await parkedRow();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date());
    importQueueItem.mockRejectedValue(Object.assign(new Error("EIO: i/o error again"), { code: "EIO", path: "/downloads/x", dest: "/media/x" }));

    await pollQueue();
    for (const minutes of [16, 61, 361]) {
      vi.setSystemTime(new Date(Date.now() + minutes * 60_000));
      await pollQueue();
    }
    expect(importQueueItem).toHaveBeenCalledTimes(3);

    vi.setSystemTime(new Date(Date.now() + 24 * 3_600_000));
    notifyManualInteractionRequired.mockClear();
    await pollQueue();
    await pollQueue();

    expect(importQueueItem).toHaveBeenCalledTimes(3); // no fourth try
    expect(notifyManualInteractionRequired).toHaveBeenCalledTimes(1);
    expect(notifyManualInteractionRequired.mock.calls[0][1]).toMatch(/automatic retries used up/);
    const row = (await db.prepare("SELECT status, import_skipped_reason FROM queue WHERE id = ?").get(id)) as any;
    expect(row.status).toBe("completed");
    expect(row.import_skipped_reason).toMatch(/^Couldn't place the file: EIO: i\/o error \(retried automatically: EIO: i\/o error again\)$/);
    expect(await blocklistedTitles(mediaItemId)).toEqual([]);
  });

  it("leaves a row parked for a reason of its own to the admin", async () => {
    const movie = await insertMovie({ title: "Policy Parked", sort_title: "x" });
    await db
      .prepare("INSERT INTO queue (media_item_id, title, download_id, status, progress, import_skipped_reason) VALUES (?, 'Policy.Release', 'dl-p', 'completed', 1, 'Not an upgrade: the library has Remux-2160p')")
      .run(movie.id);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date());

    await pollQueue();
    vi.setSystemTime(new Date(Date.now() + 24 * 3_600_000));
    await pollQueue();

    expect(importQueueItem).not.toHaveBeenCalled();
  });
});

describe("Round 20 — a warned download that vanished at the client is cleaned up without blame (DL4)", () => {
  it("fails it without blocklisting its release once the client no longer lists it", async () => {
    const client = await insertClient();
    const movie = await insertMovie({ title: `Vanished ${Math.random()}`, sort_title: "x" });
    const id = Number(
      (
        await db
          .prepare(
            `INSERT INTO queue (media_item_id, title, download_client_id, download_id, status, progress, last_progress_at) VALUES (?, 'Vanished.Release.2020', ?, 'dl-gone', 'downloading', 0.5, ${nowExpr(db)})`
          )
          .run(movie.id, client.id)
      ).lastInsertRowid
    );
    const getStatus = vi.fn().mockResolvedValue([{ downloadId: "dl-gone", progress: 0.5, status: "downloading", warning: "SABnzbd: Unpacking failed, write error or disk is full?" }]);
    getDownloadClientAdapter.mockReturnValue(fakeAdapter({ getStatus }));
    await pollQueue(); // the warning is noted
    expect(queueClientNote(id)).toMatch(/disk is full/);

    await db.prepare(`UPDATE queue SET last_progress_at = ${nowOffsetHoursExpr(db, -8)} WHERE id = ?`).run(id);
    getStatus.mockResolvedValue([]); // SABnzbd purged it from its history
    searchAllIndexers.mockResolvedValue([]);
    await cleanupStalledDownloads();

    expect(await queueStatus(id)).toBe("failed");
    expect(await blocklistedTitles(movie.id)).toEqual([]);
  });
});

describe("a season pack that replaces files of the same quality (SR7)", () => {
  const candidate = (mediaItemId: number, episodeId: number) => ({
    mediaItemId,
    episodeId,
    currentQuality: "WEBDL-1080p",
    cutoff: "Bluray-1080p",
    profileName: "P",
    target: "T",
  });
  async function showWithFiles(name: string) {
    setSetting("autoUpgradeEnabled", "1");
    await insertClient();
    const adapter = urlKeyedAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const showId = await insertSeries(name);
    await db.prepare("UPDATE media_items SET quality_profile_id = ? WHERE id = ?").run(await insertProfile(["WEBDL-1080p", "Bluray-1080p"], "Bluray-1080p"), showId);
    const ids: number[] = [];
    for (let n = 1; n <= 3; n++) {
      const id = await insertEpisode(showId, 1, n);
      await giveFile("episodes", id, "WEBDL-1080p");
      await db.prepare("UPDATE episodes SET file_release_title = ?, file_format_score = 0 WHERE id = ?").run(`${name.replace(/ /g, ".")}.S01E0${n}.1080p.WEB-DL-GRP`, id);
      ids.push(id);
    }
    findUpgradeCandidates.mockResolvedValue(ids.map((id) => candidate(showId, id)));
    return { adapter, showId };
  }

  it("takes a PROPER pack of the group's own release for files that meet the profile's upgrade rules", async () => {
    const { adapter } = await showWithFiles("Revised Season");
    searchAllIndexers.mockImplementation(async (_i: unknown, query: string) =>
      query === "Revised Season S01" ? [fakeResult({ title: "Revised.Season.S01.PROPER.1080p.WEB-DL-GRP", downloadUrl: "magnet:?xt=proper-pack" })] : []
    );

    await runAutoUpgrade();

    expect(adapter.addDownload.mock.calls.map((c) => c[1])).toEqual(["magnet:?xt=proper-pack"]);
  });

  it("leaves a plain pack of the same quality alone", async () => {
    const { adapter } = await showWithFiles("Plain Season");
    searchAllIndexers.mockImplementation(async (_i: unknown, query: string) =>
      query === "Plain Season S01" ? [fakeResult({ title: "Plain.Season.S01.1080p.WEB-DL-GRP", downloadUrl: "magnet:?xt=plain-pack" })] : []
    );

    await runAutoUpgrade();

    expect(adapter.addDownload).not.toHaveBeenCalledWith(expect.anything(), "magnet:?xt=plain-pack", expect.anything(), expect.anything(), expect.anything());
    expect(adapter.addDownload.mock.calls.map((c) => c[1])).not.toContain("magnet:?xt=plain-pack");
  });

  it("looks for a pack when the files reached the quality cutoff but are under the format-score cutoff", async () => {
    setSetting("autoUpgradeEnabled", "1");
    await insertClient();
    const adapter = urlKeyedAdapter();
    getDownloadClientAdapter.mockReturnValue(adapter);
    const showId = await insertSeries("Scored Season");
    const profileId = await insertProfile(["WEBDL-1080p", "Bluray-1080p"], "Bluray-1080p");
    await db.prepare("UPDATE quality_profiles SET cutoff_format_score = 5000 WHERE id = ?").run(profileId);
    await db.prepare("UPDATE media_items SET quality_profile_id = ? WHERE id = ?").run(profileId, showId);
    const ids: number[] = [];
    for (let n = 1; n <= 3; n++) {
      const id = await insertEpisode(showId, 1, n);
      await giveFile("episodes", id, "Bluray-1080p");
      await db.prepare("UPDATE episodes SET file_release_title = ?, file_format_score = 0 WHERE id = ?").run(`Scored.Season.S01E0${n}.1080p.BluRay-GRP`, id);
      ids.push(id);
    }
    findUpgradeCandidates.mockResolvedValue(ids.map((id) => ({ mediaItemId: showId, episodeId: id, currentQuality: "Bluray-1080p", cutoff: "Bluray-1080p", profileName: "P", target: "T" })));
    searchAllIndexers.mockImplementation(async (_i: unknown, query: string) =>
      query === "Scored Season S01" ? [fakeResult({ title: "Scored.Season.S01.PROPER.1080p.BluRay-GRP", downloadUrl: "magnet:?xt=scored-pack" })] : []
    );

    await runAutoUpgrade();

    expect(adapter.addDownload.mock.calls.map((c) => c[1])).toEqual(["magnet:?xt=scored-pack"]);
  });
});

describe("what the client says about a download is kept on its row (DL12)", () => {
  async function insertRow(clientId: number) {
    const movie = await insertMovie({ title: `Movie ${Math.random()}`, sort_title: "x" });
    const result = await db
      .prepare(`INSERT INTO queue (media_item_id, title, download_client_id, download_id, status, progress) VALUES (?, 'Some.Release.2020.1080p-GRP', ?, 'dl-1', 'downloading', 0.1)`)
      .run(movie.id, clientId);
    return Number(result.lastInsertRowid);
  }
  const rowOf = async (id: number) => (await db.prepare("SELECT eta_seconds, size_left, client_state, status_message, status FROM queue WHERE id = ?").get(id)) as any;

  it("stores the remaining time and size, and a plain downloading state", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(
      fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 0.4, status: "downloading", etaSeconds: 5400, sizeLeft: 3_000_000_000 }]) })
    );
    const id = await insertRow(client.id);

    await pollQueue();

    expect(await rowOf(id)).toMatchObject({ client_state: "downloading", status_message: null });
    expect(Number((await rowOf(id)).eta_seconds)).toBe(5400);
    expect(Number((await rowOf(id)).size_left)).toBe(3_000_000_000);
  });

  it("stores paused, stalled and warning with the sentence that goes with each", async () => {
    const client = await insertClient();
    const cases: [Record<string, unknown>, string, RegExp][] = [
      [{ paused: true }, "paused", /Paused or waiting/],
      [{ stalled: true }, "stalled", /Stalled/],
      [{ warning: "qBittorrent: the download folder is full" }, "warning", /folder is full/],
    ];
    for (const [flags, state, message] of cases) {
      getDownloadClientAdapter.mockReturnValue(fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 0.1, status: "downloading", ...flags }]) }));
      const id = await insertRow(client.id);

      await pollQueue();

      const row = await rowOf(id);
      expect(row.client_state, state).toBe(state);
      expect(row.status_message, state).toMatch(message);
      await db.prepare("DELETE FROM queue WHERE id = ?").run(id);
    }
  });

  it("keeps the client's reason on a row it failed", async () => {
    const client = await insertClient();
    getDownloadClientAdapter.mockReturnValue(
      fakeAdapter({ getStatus: vi.fn().mockResolvedValue([{ downloadId: "dl-1", progress: 1, status: "failed", failureReason: "SABnzbd: Aborted, cannot be completed" }]) })
    );
    searchAllIndexers.mockResolvedValue([]);
    const id = await insertRow(client.id);

    await pollQueue();

    expect(await rowOf(id)).toMatchObject({ client_state: "failed", status_message: "SABnzbd: Aborted, cannot be completed", status: "failed" });
  });

  it("clientStateOf puts a warning before a pause and a pause before a stall", async () => {
    const { clientStateOf } = await import("../src/services/scheduler.js");
    expect(clientStateOf({ status: "downloading", warning: "w", paused: true, stalled: true }).state).toBe("warning");
    expect(clientStateOf({ status: "downloading", paused: true, stalled: true }).state).toBe("paused");
    expect(clientStateOf({ status: "downloading", stalled: true }).state).toBe("stalled");
    expect(clientStateOf({ status: "completed" })).toEqual({ state: "completed", message: null });
  });
});
