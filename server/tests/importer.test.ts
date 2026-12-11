import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { setupTestDb } from "./helpers/testDb.js";
import { IMPORT_TAG_LIMITS, isAudioFileLocked, resetAudioFileLocksForTests, tryLockAudioFile, unlockAudioFile } from "../src/services/audioFileLock.js";

const notifyImported = vi.fn();
const notifyUpgraded = vi.fn();
const notifyManualInteractionRequired = vi.fn();
const notifyRenamed = vi.fn().mockResolvedValue(undefined);
vi.mock("../src/services/notifications.js", () => ({
  notifyImported: (...args: unknown[]) => notifyImported(...args),
  notifyUpgraded: (...args: unknown[]) => notifyUpgraded(...args),
  notifyManualInteractionRequired: (...args: unknown[]) => notifyManualInteractionRequired(...args),
  notifyRenamed: (...args: unknown[]) => notifyRenamed(...args),
}));

const writeNfoSidecar = vi.fn();
const writeEpisodeNfoSidecar = vi.fn();
const writeTvShowNfoIfMissing = vi.fn();
vi.mock("../src/services/metadataExport.js", () => ({
  writeNfoSidecar: (...args: unknown[]) => writeNfoSidecar(...args),
  writeEpisodeNfoSidecar: (...args: unknown[]) => writeEpisodeNfoSidecar(...args),
  writeTvShowNfoIfMissing: (...args: unknown[]) => writeTvShowNfoIfMissing(...args),
}));

const writeAudioTags = vi.fn();
vi.mock("../src/services/audioTagWriter.js", () => ({
  writeAudioTags: (...args: unknown[]) => writeAudioTags(...args),
}));

const unpackDownloadedArchives = vi.fn();
vi.mock("../src/services/archiveExtract.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/services/archiveExtract.js")>()),
  unpackDownloadedArchives: (...args: unknown[]) => unpackDownloadedArchives(...args),
}));

const removeQueueItemDownload = vi.fn();
const markDownloadImported = vi.fn();
vi.mock("../src/services/downloadClient.js", () => ({
  removeQueueItemDownload: (...args: unknown[]) => removeQueueItemDownload(...args),
  markDownloadImported: (...args: unknown[]) => markDownloadImported(...args),
}));

const syncSubtitleToVideo = vi.fn();
vi.mock("../src/services/subtitleSync.js", () => ({
  syncSubtitleToVideo: (...args: unknown[]) => syncSubtitleToVideo(...args),
}));

const convertComicImagesBestEffort = vi.fn();
vi.mock("../src/services/comicImageConvert.js", () => ({
  convertComicImagesBestEffort: (...args: unknown[]) => convertComicImagesBestEffort(...args),
}));

const probeMediaInfo = vi.fn();
vi.mock("../src/services/ffprobe.js", () => ({
  probeMediaInfo: (...args: unknown[]) => probeMediaInfo(...args),
}));

const searchSubtitles = vi.fn();
const searchCustomSubtitles = vi.fn();
const downloadSubtitleContent = vi.fn();
const downloadSubtitleFromUrl = vi.fn();
vi.mock("../src/services/subtitleClient.js", async (importOriginal) => {
  const actual = (await importOriginal()) as object;
  return {
    ...actual,
    searchSubtitles: (...args: unknown[]) => searchSubtitles(...args),
    searchCustomSubtitles: (...args: unknown[]) => searchCustomSubtitles(...args),
    downloadSubtitleContent: (...args: unknown[]) => downloadSubtitleContent(...args),
    downloadSubtitleFromUrl: (...args: unknown[]) => downloadSubtitleFromUrl(...args),
  };
});

let db: Awaited<ReturnType<typeof setupTestDb>>["db"];
let setSetting: (typeof import("../src/services/settingsStore.js"))["setSetting"];
let config: (typeof import("../src/config.js"))["config"];
let findDownloadedFile: (typeof import("../src/services/importer.js"))["findDownloadedFile"];
let listDownloadedFileCandidates: (typeof import("../src/services/importer.js"))["listDownloadedFileCandidates"];
let createLibraryFolderSkeleton: (typeof import("../src/services/importer.js"))["createLibraryFolderSkeleton"];
let placeFile: (typeof import("../src/services/importer.js"))["placeFile"];
let placeAlbumFiles: (typeof import("../src/services/importer.js"))["placeAlbumFiles"];
let placeSeasonPackFiles: (typeof import("../src/services/importer.js"))["placeSeasonPackFiles"];
let importQueueItem: (typeof import("../src/services/importer.js"))["importQueueItem"];
let removeEmptyParents: (typeof import("../src/services/importer.js"))["removeEmptyParents"];
let removeStaleImportTemps: (typeof import("../src/services/importer.js"))["removeStaleImportTemps"];
let renameLibraryFiles: (typeof import("../src/services/importer.js"))["renameLibraryFiles"];
let renameOneMediaItem: (typeof import("../src/services/importer.js"))["renameOneMediaItem"];
let ImportSkippedError: (typeof import("../src/services/importer.js"))["ImportSkippedError"];
let downloadSubtitleForLanguage: (typeof import("../src/services/importer.js"))["downloadSubtitleForLanguage"];

beforeAll(async () => {
  ({ db } = await setupTestDb());
  ({ setSetting } = await import("../src/services/settingsStore.js"));
  ({
    findDownloadedFile,
    listDownloadedFileCandidates,
    createLibraryFolderSkeleton,
    placeFile,
    placeAlbumFiles,
    placeSeasonPackFiles,
    importQueueItem,
    removeEmptyParents,
    removeStaleImportTemps,
    renameLibraryFiles,
    renameOneMediaItem,
    ImportSkippedError,
    downloadSubtitleForLanguage,
  } = await import("../src/services/importer.js"));
  ({ config } = await import("../src/config.js"));
  // Quality ranks decide whether a pack's file may replace an episode's existing one.
  await (await import("../src/services/quality.js")).loadQualityCaches();
  // setupTestDb() points AONARR_CONFIG_DIR and AONARR_DOWNLOADS_DIR at the SAME temp directory, so
  // config.downloadsDir also holds the app's own logs/DB — clearing it directly (as an earlier
  // version of this file did) deleted those and crashed the logger mid-run. A dedicated, fully
  // test-owned subfolder is safe to wipe completely; walk() still finds files inside it fine since
  // it recurses from config.downloadsDir.
  downloadsDir = path.join(config.downloadsDir, "test-fixtures");
  fs.mkdirSync(downloadsDir, { recursive: true });
});

// config.downloadsDir is a `const` computed once at config.js's module-load time from
// AONARR_DOWNLOADS_DIR (see config.ts) — setupTestDb() already set that env var and importer.ts's
// own `import { config }` already captured it by the time beforeAll's dynamic import resolves.
// Reassigning process.env afterward has no effect on the already-evaluated value, so every test
// must reuse this SAME fixed directory (clearing its contents) rather than pointing config at a
// fresh one per test.
let downloadsDir: string;
let libraryDir: string;

// Recreates rather than just clearing: cleanupDownloadSourceFolder's own removeEmptyParents walks
// upward from a just-removed release folder toward the real config.downloadsDir, and since
// test-fixtures is only an intermediate directory on that path, a prior test can legitimately
// remove it entirely as a "now-empty parent" — readdirSync on a missing directory would throw.
function resetDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

beforeEach(async () => {
  await db.prepare("DELETE FROM history").run();
  await db.prepare("DELETE FROM recycle_bin").run();
  await db.prepare("DELETE FROM queue").run();
  await db.prepare("DELETE FROM download_clients").run();
  await db.prepare("DELETE FROM tracks").run();
  await db.prepare("DELETE FROM episodes").run();
  await db.prepare("DELETE FROM sub_items").run();
  await db.prepare("DELETE FROM media_items").run();
  await db.prepare("DELETE FROM root_folders").run();
  await db.prepare("DELETE FROM subtitle_providers").run();

  notifyImported.mockReset();
  notifyUpgraded.mockReset();
  notifyManualInteractionRequired.mockReset().mockResolvedValue(undefined);
  writeNfoSidecar.mockReset();
  writeAudioTags.mockReset();
  unpackDownloadedArchives.mockReset().mockResolvedValue({ extracted: [], failed: [] });
  removeQueueItemDownload.mockReset().mockResolvedValue(undefined);
  markDownloadImported.mockReset().mockResolvedValue(undefined);
  syncSubtitleToVideo.mockReset().mockResolvedValue(false);
  convertComicImagesBestEffort.mockReset().mockResolvedValue(undefined);
  probeMediaInfo.mockReset().mockResolvedValue(null);
  searchSubtitles.mockReset().mockResolvedValue([]);
  searchCustomSubtitles.mockReset().mockResolvedValue([]);
  downloadSubtitleContent.mockReset();
  downloadSubtitleFromUrl.mockReset();

  resetDir(downloadsDir);
  libraryDir = fs.mkdtempSync(path.join(os.tmpdir(), "aonarr-importer-library-"));

  // Defaults matching this project's documented "on unless explicitly disabled" settings.
  setSetting("skipFreeSpaceCheck", "1"); // real free-space checks against the OS aren't worth testing here
  setSetting("removeCompletedDownloads", "0");
  setSetting("writeNfoOnImport", "0");
  setSetting("writeAudioTagsOnImport", "0");
  setSetting("writeAudioTagsMode", "");
  setSetting("scrubAudioTags", "");
  setSetting("embedAudioCover", "");
  setSetting("comicImageConvertEnabled", "0");
  setSetting("setPermissionsEnabled", "0");
  setSetting("subtitleSyncEnabled", "0");
  setSetting("importStrategy", "move");
  // The default recycle bin lives under the config dir, which setupTestDb() makes the downloads dir
  // too — a recycled .mkv there would be a candidate for every later downloads-wide search.
  setSetting("recycleBinEnabled", "1");
  setSetting("recycleBinDir", path.join(libraryDir, ".recycle-bin"));
});

afterEach(() => {
  fs.rmSync(libraryDir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

async function insertRootFolder(mediaType: string): Promise<{ id: number; path: string }> {
  const p = path.join(libraryDir, mediaType);
  fs.mkdirSync(p, { recursive: true });
  const result = await db.prepare("INSERT INTO root_folders (path, media_type, name) VALUES (?, ?, ?)").run(p, mediaType, mediaType);
  return { id: Number(result.lastInsertRowid), path: p };
}

function writeDownloadFile(name: string, content = "fake bytes"): string {
  const p = path.join(downloadsDir, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

async function insertMovie(overrides: Record<string, unknown> = {}): Promise<any> {
  const defaults = { title: "The Matrix", sort_title: "the matrix", year: 1999, root_folder_id: null, has_file: 0, path: null, status: "missing" };
  const row = { ...defaults, ...overrides };
  const result = await db
    .prepare(
      `INSERT INTO media_items (type, title, sort_title, year, root_folder_id, has_file, path, monitored, status)
       VALUES ('movie', ?, ?, ?, ?, ?, ?, 1, ?)`
    )
    .run(row.title, row.sort_title, row.year, row.root_folder_id, row.has_file, row.path, row.status);
  return { id: Number(result.lastInsertRowid), ...row };
}

// ---------------------------------------------------------------------------
// removeEmptyParents
// ---------------------------------------------------------------------------

describe("removeEmptyParents", () => {
  it("removes now-empty directories walking upward, stopping at the root folder", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "aonarr-emptyparents-"));
    const nested = path.join(root, "a", "b", "c");
    fs.mkdirSync(nested, { recursive: true });

    removeEmptyParents(nested, root);

    expect(fs.existsSync(path.join(root, "a"))).toBe(false);
    expect(fs.existsSync(root)).toBe(true); // the root folder itself is never removed
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("stops as soon as it reaches a directory that still has something in it", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "aonarr-emptyparents-"));
    const nested = path.join(root, "a", "b");
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(root, "a", "keepme.txt"), "x");

    removeEmptyParents(nested, root);

    expect(fs.existsSync(path.join(root, "a"))).toBe(true);
    expect(fs.existsSync(path.join(root, "a", "b"))).toBe(false);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// createLibraryFolderSkeleton
// ---------------------------------------------------------------------------

describe("createLibraryFolderSkeleton", () => {
  it("creates the item's top-level library folder", () => {
    createLibraryFolderSkeleton({ type: "movie", title: "New Movie", year: 2024 }, libraryDir);

    expect(fs.existsSync(path.join(libraryDir, "New Movie (2024)"))).toBe(true);
  });

  it("never throws, even for a root path that can't be created", () => {
    expect(() => createLibraryFolderSkeleton({ type: "movie", title: "X", year: null }, "\0invalid")).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// findDownloadedFile / listDownloadedFileCandidates
// ---------------------------------------------------------------------------

describe("findDownloadedFile", () => {
  it("returns null when nothing in the downloads directory matches the extension at all", () => {
    writeDownloadFile("notes.txt");
    expect(findDownloadedFile("Some Movie", "movie")).toBeNull();
  });

  it("picks the file whose path has the highest token overlap with the release title", () => {
    writeDownloadFile("Completely.Unrelated.File.mkv");
    const wanted = writeDownloadFile("The.Matrix.1999.1080p.WEB-DL.mkv");

    expect(findDownloadedFile("The Matrix 1999 1080p WEB-DL", "movie")).toBe(wanted);
  });

  it("returns null when the best match's score is below the 0.4 confidence threshold", () => {
    writeDownloadFile("zzz.mkv"); // shares zero tokens with the release title
    expect(findDownloadedFile("The Matrix 1999 1080p WEB-DL REMUX", "movie")).toBeNull();
  });

  it("takes the epub of a book shipped in several formats, though the pdf is the larger file", () => {
    writeDownloadFile(path.join("Frank Herbert - Dune (1965)", "Dune.pdf"), "p".repeat(5000));
    const epub = writeDownloadFile(path.join("Frank Herbert - Dune (1965)", "Dune.epub"), "e".repeat(500));
    writeDownloadFile(path.join("Frank Herbert - Dune (1965)", "Dune.mobi"), "m".repeat(900));
    expect(findDownloadedFile("Frank Herbert - Dune (1965) [EPUB MOBI PDF]", "author")).toBe(epub);
  });

  it("finds a disc image, a Switch dump and a Wii Ware archive of a ROM release", () => {
    const nsp = writeDownloadFile(path.join("Some.Game.NSW", "Some Game.nsp"));
    expect(findDownloadedFile("Some Game NSW", "rom")).toBe(nsp);
  });

  it("narrows to files that parse to the specific target episode in an episodic season pack", () => {
    const wanted = writeDownloadFile(path.join("Show.S01.PACK", "Show.S01E05.mkv"));
    writeDownloadFile(path.join("Show.S01.PACK", "Show.S01E06.mkv"));

    expect(findDownloadedFile("Show S01 PACK", "series", { season: 1, episode: 5 })).toBe(wanted);
  });

  it("falls back to plain token overlap when no file parses to the exact target episode", () => {
    const wanted = writeDownloadFile("Show.S01E99.mkv"); // doesn't match season 1 episode 5, but is the only file
    expect(findDownloadedFile("Show S01E99", "series", { season: 1, episode: 5 })).toBe(wanted);
  });

  it("narrows by air date for a daily/talk-show target", () => {
    const wanted = writeDownloadFile("Show.2024.01.15.mkv");
    writeDownloadFile("Show.2024.01.16.mkv");

    expect(findDownloadedFile("Show 2024 01 15", "series", { airDate: "2024-01-15" })).toBe(wanted);
  });

  it("uses searchRoot directly when it's a single matching file", () => {
    const exact = writeDownloadFile("exact-file.mkv");
    writeDownloadFile("would-otherwise-win.mkv"); // higher token overlap, but searchRoot bypasses scoring

    expect(findDownloadedFile("would otherwise win", "movie", undefined, exact)).toBe(exact);
  });

  it("scopes scoring to searchRoot when it's a directory, ignoring files elsewhere in downloads", () => {
    const scopedDir = path.join(downloadsDir, "this-release-only");
    const wanted = writeDownloadFile(path.join("this-release-only", "movie.mkv"));
    writeDownloadFile(path.join("elsewhere", "movie.mkv")); // same name, would also score, but out of scope

    expect(findDownloadedFile("movie", "movie", undefined, scopedDir)).toBe(wanted);
  });

  it("falls through to the full downloads directory when searchRoot no longer exists", () => {
    const wanted = writeDownloadFile("The.Matrix.1999.mkv");

    expect(findDownloadedFile("The Matrix 1999", "movie", undefined, path.join(downloadsDir, "does-not-exist"))).toBe(wanted);
  });

  it("never returns another show's download just because it carries the same episode number", () => {
    writeDownloadFile(path.join("Better.Call.Saul.S01E05.1080p.WEB-DL", "Better.Call.Saul.S01E05.1080p.WEB-DL.mkv"));

    expect(findDownloadedFile("Breaking.Bad.S01E05.1080p.WEB-DL", "series", { season: 1, episode: 5 })).toBeNull();
  });

  it("never returns another daily show's download just because it aired the same day", () => {
    writeDownloadFile("The.Late.Show.2024.01.15.1080p.mkv");

    expect(findDownloadedFile("The.Daily.Show.2024.01.15.1080p", "series", { airDate: "2024-01-15" })).toBeNull();
  });

  it("finds an obfuscated episode file inside the download's own folder by that folder's name", () => {
    const ownFolder = path.join(downloadsDir, "Breaking.Bad.S01E05.1080p.WEB-DL");
    const wanted = writeDownloadFile(path.join("Breaking.Bad.S01E05.1080p.WEB-DL", "a8f7d6c1.mkv"));

    expect(findDownloadedFile("Breaking.Bad.S01E05.1080p.WEB-DL", "series", { season: 1, episode: 5 }, ownFolder)).toBe(wanted);
  });

  it("picks the target's own file from a multi-episode release folder, not the folder's first episode for every file", () => {
    const ownFolder = path.join(downloadsDir, "Show.S02E01-E04.1080p");
    const wanted = writeDownloadFile(path.join("Show.S02E01-E04.1080p", "Show.S02E01.mkv"), "e1");
    writeDownloadFile(path.join("Show.S02E01-E04.1080p", "Show.S02E02.mkv"), "e2");
    writeDownloadFile(path.join("Show.S02E01-E04.1080p", "Show.S02E03.mkv"), "the largest file of the pack");

    expect(findDownloadedFile("Show.S02E01-E04.1080p", "series", { season: 2, episode: 1 }, ownFolder)).toBe(wanted);
  });

  it("picks an anime batch's file by its own absolute number, not the batch folder's season", () => {
    const ownFolder = path.join(downloadsDir, "[Grp] Show S01 [1080p]");
    writeDownloadFile(path.join("[Grp] Show S01 [1080p]", "[Grp] Show - 04.mkv"), "e4");
    const wanted = writeDownloadFile(path.join("[Grp] Show S01 [1080p]", "[Grp] Show - 05.mkv"), "e5");
    writeDownloadFile(path.join("[Grp] Show S01 [1080p]", "[Grp] Show - 06.mkv"), "the largest file of the batch");

    expect(findDownloadedFile("[Grp] Show S01 [1080p]", "anime", { season: 1, episode: 5, absoluteEpisode: 5 }, ownFolder)).toBe(wanted);
  });

  it("never takes a file named for another episode when only the folder's range matches the target", () => {
    const pack = "Other.Show.S03E01-E04.1080p";
    const ownFolder = path.join(downloadsDir, pack);
    writeDownloadFile(path.join(pack, "Other.Show.S03E01.mkv"), "the largest file of the pack, by far");
    writeDownloadFile(path.join(pack, "Other.Show.S03E02.mkv"), "e2");
    writeDownloadFile(path.join(pack, "Other.Show.S03E04.mkv"), "e4");
    const obfuscated = writeDownloadFile(path.join(pack, "a1b2.mkv"), "e3");

    expect(findDownloadedFile(pack, "series", { season: 3, episode: 3 }, ownFolder)).toBe(obfuscated);

    fs.rmSync(obfuscated);
    expect(findDownloadedFile(pack, "series", { season: 3, episode: 3 }, ownFolder)).toBeNull();
  });

  it("never takes a decimal special for a numbered episode when no file is named for that episode", () => {
    writeDownloadFile(path.join("anime", "[Group] Show S2 - 12.5 [1080p].mkv"));

    expect(findDownloadedFile("[Group] Show S2 - 12 [1080p]", "anime", { season: 2, episode: 12 })).toBeNull();
    expect(
      findDownloadedFile("[Group] Show S2 - 13 [1080p]", "anime", { season: 2, episode: 13 }, path.join(downloadsDir, "anime"), { category: "anime" })
    ).toBeNull();
  });

  it("passes over a release's sample for its own file, unless the release is itself titled with the word", () => {
    const release = "The.Matrix.1999.1080p.BluRay.x264-GRP";
    const wanted = writeDownloadFile(path.join(release, "the.matrix.1999.1080p.mkv"), "the movie");
    writeDownloadFile(path.join(release, "Sample", "the.matrix.1999.1080p.sample.mkv"), "a sample, larger than the movie here");

    expect(findDownloadedFile(release, "movie", undefined, path.join(downloadsDir, release))).toBe(wanted);
    expect(findDownloadedFile(release, "movie")).toBe(wanted);

    const titled = "Free.Sample.2019.1080p.BluRay-GRP";
    const titledFile = writeDownloadFile(path.join(titled, "free.sample.2019.1080p.mkv"), "the movie");
    expect(findDownloadedFile(titled, "movie", undefined, path.join(downloadsDir, titled))).toBe(titledFile);
  });

  it("finds a pack's episode titled with the word 'sample', still passing over the pack's real samples", () => {
    const pack = "Show.S01.1080p.WEB-DL";
    const packDir = path.join(downloadsDir, pack);
    writeDownloadFile(path.join(pack, "Show.S01E04.The.Letter.1080p.WEB-DL.mkv"), "episode four of the pack");
    const wanted = writeDownloadFile(path.join(pack, "Show.S01E05.The.Sample.1080p.WEB-DL.mkv"), "episode five of the pack");
    writeDownloadFile(path.join(pack, "Show.S01E06.The.Party.1080p.WEB-DL.mkv"), "episode six of the pack");
    writeDownloadFile(path.join(pack, "Show.S01E05.1080p.WEB-DL-sample.mkv"), "cut");
    writeDownloadFile(path.join(pack, "Sample", "show.s01e05.sample.mkv"), "a sample, larger than the episodes here");

    expect(findDownloadedFile(pack, "series", { season: 1, episode: 5 }, packDir)).toBe(wanted);
    expect(findDownloadedFile(pack, "series", { season: 1, episode: 5 })).toBe(wanted);
  });

  it("never picks a sample of a short episode, however close its size is to the episodes'", () => {
    const pack = "Cartoon.S01.720p.WEB-DL";
    const packDir = path.join(downloadsDir, pack);
    const wanted = writeDownloadFile(path.join(pack, "Cartoon.S01E02.720p.WEB-DL.mkv"), "short episode");
    writeDownloadFile(path.join(pack, "Cartoon.S01E03.720p.WEB-DL.mkv"), "short episode");
    // Samples as large as the episodes, and bigger than them once sorted by size.
    writeDownloadFile(path.join(pack, "Cartoon.S01E02.720p.WEB-DL-sample.mkv"), "a sample cut of episode two, longer");
    writeDownloadFile(path.join(pack, "sample-cartoon.s01e02.720p.mkv"), "another sample cut of episode two");

    expect(findDownloadedFile(pack, "series", { season: 1, episode: 2 }, packDir)).toBe(wanted);
  });

  it("does not fall back to the whole downloads directory for an episode once the download's own folder exists", () => {
    const ownFolder = path.join(downloadsDir, "Breaking.Bad.S01E05.1080p.WEB-DL");
    writeDownloadFile(path.join("Breaking.Bad.S01E05.1080p.WEB-DL", "readme.txt"));
    // An older grab of the same episode, still seeding.
    writeDownloadFile(path.join("Breaking.Bad.S01E05.720p.HDTV", "Breaking.Bad.S01E05.720p.HDTV.mkv"));

    expect(findDownloadedFile("Breaking.Bad.S01E05.1080p.WEB-DL", "series", { season: 1, episode: 5 }, ownFolder)).toBeNull();
  });

  it("requires the series title when the client reports a category folder shared with other downloads", () => {
    const categoryFolder = path.join(downloadsDir, "tv");
    writeDownloadFile(path.join("tv", "Better.Call.Saul.S01E05.1080p.mkv"));

    expect(findDownloadedFile("Breaking.Bad.S01E05.1080p.WEB-DL", "series", { season: 1, episode: 5 }, categoryFolder)).toBeNull();

    const wanted = writeDownloadFile(path.join("tv", "Breaking.Bad.S01E05.1080p.mkv"));

    expect(findDownloadedFile("Breaking.Bad.S01E05.1080p.WEB-DL", "series", { season: 1, episode: 5 }, categoryFolder)).toBe(wanted);
  });

  it("requires the series title in a save folder the client reports for a download with no folder of its own", () => {
    // qBittorrent reports a multi-file torrent saved without a subfolder by its save path, which
    // needn't be named for the client's category.
    const saveFolder = path.join(downloadsDir, "complete");
    writeDownloadFile(path.join("complete", "Heroes.S01E03.1080p.mkv"));

    expect(findDownloadedFile("Lost.S01.1080p.BluRay", "series", { season: 1, episode: 3 }, saveFolder, { category: "sonarr" })).toBeNull();
  });

  it("requires the series title in a save folder named only with quality words the release shares", () => {
    const saveFolder = path.join(downloadsDir, "UHD HDR");
    writeDownloadFile(path.join("UHD HDR", "Heroes.S01E03.2160p.UHD.HDR.mkv"));

    expect(findDownloadedFile("Lost.S01.2160p.UHD.HDR.WEB-DL", "series", { season: 1, episode: 3 }, saveFolder, { category: "tv-uhd" })).toBeNull();
  });

  it("requires the series title in a save folder named only with a pack word and a quality word the release shares", () => {
    const saveFolder = path.join(downloadsDir, "Complete 1080p");
    writeDownloadFile(path.join("Complete 1080p", "Heroes.S01E03.1080p.mkv"));

    expect(findDownloadedFile("Lost.S01.COMPLETE.1080p.BluRay", "series", { season: 1, episode: 3 }, saveFolder, { category: "tv" })).toBeNull();
  });

  it("requires every word of a multi-word title in a save folder name, not just one of them", () => {
    // A folder named for only one of "Breaking Bad"'s two words used to short-circuit as this
    // download's own folder (isSharedDownloadFolder's old `.some()` check), skipping the
    // series-title-in-path filter entirely and letting a different show's same-numbered episode
    // through on season/episode alone.
    const saveFolder = path.join(downloadsDir, "Bad Shows");
    writeDownloadFile(path.join("Bad Shows", "Other.Show.S01E05.1080p.mkv"));

    expect(findDownloadedFile("Breaking.Bad.S01E05.1080p.WEB-DL", "series", { season: 1, episode: 5 }, saveFolder)).toBeNull();

    const wanted = writeDownloadFile(path.join("Bad Shows", "Breaking.Bad.S01E05.1080p.mkv"));
    expect(findDownloadedFile("Breaking.Bad.S01E05.1080p.WEB-DL", "series", { season: 1, episode: 5 }, saveFolder)).toBe(wanted);
  });

  it("matches an indexer title's apostrophes and accents against release names that drop them", () => {
    const wanted = writeDownloadFile(path.join("Greys.Anatomy.S01E05.1080p", "Greys.Anatomy.S01E05.1080p.mkv"));
    writeDownloadFile(path.join("Pokemon.S01E05.1080p", "Pokemon.S01E05.1080p.mkv"));

    expect(findDownloadedFile("Grey's Anatomy S01E05 1080p", "series", { season: 1, episode: 5 })).toBe(wanted);
    expect(findDownloadedFile("Pokémon S01E05 1080p", "series", { season: 1, episode: 5 })).toBe(
      path.join(downloadsDir, "Pokemon.S01E05.1080p", "Pokemon.S01E05.1080p.mkv")
    );
  });

  it("tells numbered downloads apart even though their titles share every word", () => {
    const wanted = writeDownloadFile("Episode 13.mp3", "thirteen");
    writeDownloadFile("Episode 12.mp3", "twelve, still being written and already larger");

    expect(findDownloadedFile("Episode 13", "podcast")).toBe(wanted);

    fs.rmSync(wanted);
    expect(findDownloadedFile("Episode 13", "podcast")).toBeNull();
  });

  it("matches a title made only of short words by its number", () => {
    writeDownloadFile("Ep 4.mp3", "four, the larger file");
    const wanted = writeDownloadFile("Ep 5.mp3", "five");

    expect(findDownloadedFile("Ep 5", "podcast")).toBe(wanted);
  });

  it("prefers the wanted book's own file over the largest when a download holds several", () => {
    const pack = "Brandon Sanderson - Mistborn Trilogy (The Final Empire, The Well of Ascension, The Hero of Ages) epub";
    writeDownloadFile(path.join(pack, "The Final Empire.epub"), "one");
    const wanted = writeDownloadFile(path.join(pack, "The Well of Ascension.epub"), "two");
    writeDownloadFile(path.join(pack, "The Hero of Ages.epub"), "three, the largest file by far");

    expect(findDownloadedFile(pack, "author", undefined, path.join(downloadsDir, pack), { childTitle: "The Well of Ascension" })).toBe(wanted);
  });
});

describe("listDownloadedFileCandidates", () => {
  it("lists every matching-extension file, newest first", async () => {
    const older = writeDownloadFile("older.mkv");
    await new Promise((r) => setTimeout(r, 5));
    const newer = writeDownloadFile("newer.mkv");

    const candidates = listDownloadedFileCandidates("movie");

    expect(candidates.map((c) => c.path)).toEqual([newer, older]);
  });
});

describe("dangling symlinks in the downloads directory", () => {
  it("are skipped by the matcher and the manual-import picker instead of failing them", () => {
    // A debrid link whose torrent expired, left behind in a shared downloads folder.
    fs.symlinkSync(path.join(downloadsDir, "expired-debrid-target.mkv"), path.join(downloadsDir, "The.Matrix.1999.2160p.mkv"));
    const wanted = writeDownloadFile("The.Matrix.1999.1080p.mkv");

    expect(findDownloadedFile("The Matrix 1999 1080p", "movie")).toBe(wanted);
    expect(listDownloadedFileCandidates("movie").map((c) => c.path)).toEqual([wanted]);
  });

  it("returns no match rather than throwing when the only candidate dangles", () => {
    fs.symlinkSync(path.join(downloadsDir, "expired-debrid-target.mkv"), path.join(downloadsDir, "The.Matrix.1999.2160p.mkv"));
    fs.symlinkSync(path.join(downloadsDir, "expired-debrid-episode.mkv"), path.join(downloadsDir, "Show.S01E01.1080p.mkv"));

    expect(findDownloadedFile("The Matrix 1999 2160p", "movie")).toBeNull();
    expect(findDownloadedFile("Show.S01E01.1080p", "series", { season: 1, episode: 1 })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// placeFile
// ---------------------------------------------------------------------------

describe("placeFile — single shape (movie)", () => {
  it("moves the file, updates the media item, and fires notifyImported (not upgraded) for a first import", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 0 });
    const src = writeDownloadFile("source.mkv");

    const result = await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: "WEBDL-1080p" });

    const expectedDest = path.join(folder.path, "The Matrix (1999)", "The Matrix (1999).mkv");
    expect(result.destPath).toBe(expectedDest);
    expect(fs.existsSync(expectedDest)).toBe(true);
    expect(fs.existsSync(src)).toBe(false); // moved, not copied
    const row = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(movie.id)) as any;
    expect(row).toMatchObject({ has_file: 1, path: expectedDest, quality: "WEBDL-1080p" });
    expect(notifyImported).toHaveBeenCalledTimes(1);
    expect(notifyUpgraded).not.toHaveBeenCalled();
    const history = (await db.prepare("SELECT * FROM history WHERE media_item_id = ?").get(movie.id)) as any;
    expect(history.event_type).toBe("imported");
  });

  it("refuses to place into a root folder that does not exist, instead of creating the whole tree (MM5)", async () => {
    const missing = path.join(libraryDir, "unmounted-share-movies");
    const rootId = Number((await db.prepare("INSERT INTO root_folders (path, media_type, name) VALUES (?, 'movie', 'ghost')").run(missing)).lastInsertRowid);
    const movie = await insertMovie({ root_folder_id: rootId, has_file: 0 });
    const src = writeDownloadFile("ghost-source.mkv");

    const failure = await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null }).catch((e) => e);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/does not exist or is not a folder \(is the share mounted\?\)/);
    // Not a final skip: a share that is not mounted yet comes back, and a plain error is retried (15 min, 1 h, 6 h).
    const { ImportSkippedError } = await import("../src/services/importer.js");
    expect(failure).not.toBeInstanceOf(ImportSkippedError);

    expect(fs.existsSync(missing)).toBe(false); // nothing was created
    expect(fs.existsSync(src)).toBe(true); // and the download is still there for a manual import
    expect(((await db.prepare("SELECT has_file FROM media_items WHERE id = ?").get(movie.id)) as any).has_file).toBe(0);
  });

  it("fires notifyUpgraded instead when the item already had a file", async () => {
    const folder = await insertRootFolder("movie");
    const oldPath = writeDownloadFile("old-location.mkv");
    // The library is not an empty mount point (the guard against an unmounted share would refuse the import).
    fs.writeFileSync(path.join(folder.path, "already-there.mkv"), "old");
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 1, path: oldPath });
    const src = writeDownloadFile("new-source.mkv");

    await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null });

    expect(notifyUpgraded).toHaveBeenCalledTimes(1);
    expect(notifyImported).not.toHaveBeenCalled();
  });

  it("recycles the previous file when an upgrade changes the extension", async () => {
    const folder = await insertRootFolder("movie");
    const oldPath = path.join(folder.path, "The Matrix (1999)", "The Matrix (1999).mp4");
    fs.mkdirSync(path.dirname(oldPath), { recursive: true });
    fs.writeFileSync(oldPath, "old");
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 1, path: oldPath });
    const src = writeDownloadFile("The.Matrix.1999.2160p.mkv", "new");

    const result = await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null });

    expect(fs.readFileSync(result.destPath, "utf-8")).toBe("new");
    expect(fs.existsSync(oldPath)).toBe(false);
    const recycled = (await db.prepare("SELECT * FROM recycle_bin WHERE original_path = ?").get(oldPath)) as any;
    expect(fs.readFileSync(recycled.recycle_path, "utf-8")).toBe("old");
  });

  it("replaces the file when the upgrade lands on the same path, recycling the old one (Round 19, MM1)", async () => {
    const folder = await insertRootFolder("movie");
    const samePath = path.join(folder.path, "The Matrix (1999)", "The Matrix (1999).mkv");
    fs.mkdirSync(path.dirname(samePath), { recursive: true });
    fs.writeFileSync(samePath, "old");
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 1, path: samePath });
    const src = writeDownloadFile("The.Matrix.1999.2160p.mkv", "new");

    const result = await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null });

    expect(result.destPath).toBe(samePath);
    expect(fs.readFileSync(samePath, "utf-8")).toBe("new");
    // The old copy used to be overwritten with no trace, even with the recycle bin on.
    const recycled = (await db.prepare("SELECT * FROM recycle_bin WHERE original_path = ?").get(samePath)) as any;
    expect(fs.readFileSync(recycled.recycle_path, "utf-8")).toBe("old");
  });

  it("hardlinks an upgrade over the library file already at the same path", async () => {
    const folder = await insertRootFolder("movie");
    const samePath = path.join(folder.path, "The Matrix (1999)", "The Matrix (1999).mkv");
    fs.mkdirSync(path.dirname(samePath), { recursive: true });
    fs.writeFileSync(samePath, "old");
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 1, path: samePath });
    const src = writeDownloadFile("The.Matrix.1999.2160p.mkv", "new");
    setSetting("importStrategy", "hardlink");

    await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null });

    expect(fs.readFileSync(samePath, "utf-8")).toBe("new");
    expect(fs.existsSync(src)).toBe(true); // the download keeps seeding from its own copy
    expect(fs.readdirSync(path.dirname(samePath))).toEqual(["The Matrix (1999).mkv"]);
  });

  it("throws ImportSkippedError when the item has no root folder configured", async () => {
    const movie = await insertMovie({ root_folder_id: null });
    const src = writeDownloadFile("x.mkv");

    await expect(placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null })).rejects.toThrow(ImportSkippedError);
  });

  it("throws ImportSkippedError when the free-space check fails", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    const src = writeDownloadFile("x.mkv");
    setSetting("skipFreeSpaceCheck", "0");
    // Plenty free for root, almost nothing for the unprivileged server (ext4's reserved blocks).
    vi.spyOn(fs.promises, "statfs").mockResolvedValue({ bavail: 1, bfree: 1e15, bsize: 1 } as any);

    await expect(placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null })).rejects.toThrow(ImportSkippedError);
    vi.restoreAllMocks();
    expect(fs.existsSync(src)).toBe(true);
  });

  it("writes an NFO sidecar when enabled", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    const src = writeDownloadFile("x.mkv");
    setSetting("writeNfoOnImport", "1");

    await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null });

    expect(writeNfoSidecar).toHaveBeenCalledTimes(1);
  });

  it("stores probed media info and size", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    const src = writeDownloadFile("x.mkv", "some content bytes");
    probeMediaInfo.mockResolvedValue({ videoCodec: "hevc" });

    await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null });

    const row = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(movie.id)) as any;
    expect(JSON.parse(row.media_info)).toEqual({ videoCodec: "hevc" });
    expect(row.size_bytes).toBe("some content bytes".length);
  });

  it("attempts a subtitle download for a video file when a provider is configured", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    await db
      .prepare("INSERT INTO subtitle_providers (name, type, api_key, languages, enabled) VALUES ('OS', 'opensubtitles', 'key', 'eng', 1)")
      .run();
    const src = writeDownloadFile("x.mkv");

    await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null });

    expect(searchSubtitles).toHaveBeenCalledTimes(1);
  });

  it("never attempts a subtitle download for a non-video extension, even with a provider configured", async () => {
    const folder = await insertRootFolder("rom");
    const rom = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('rom','Game','game',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    await db
      .prepare("INSERT INTO subtitle_providers (name, type, api_key, languages, enabled) VALUES ('OS', 'opensubtitles', 'key', 'eng', 1)")
      .run();
    const src = writeDownloadFile("game.zip");

    await placeFile({ itemId: rom, episodeId: null, subItemId: null, sourceFile: src, quality: null });

    expect(searchSubtitles).not.toHaveBeenCalled();
    expect(searchCustomSubtitles).not.toHaveBeenCalled();
  });
});

describe("placeFile — a disc game's cue sheet brings its tracks", () => {
  it("moves the .bin tracks a .cue names beside it, under their own names", async () => {
    const folder = await insertRootFolder("rom");
    const rom = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('rom','Disc Game','disc game',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    const cue = writeDownloadFile(
      path.join("Disc Game (USA)", "Disc Game (USA).cue"),
      'FILE "Disc Game (USA) (Track 1).bin" BINARY\n  TRACK 01 MODE2/2352\n    INDEX 01 00:00:00\nFILE "Disc Game (USA) (Track 2).bin" BINARY\n  TRACK 02 AUDIO\n    INDEX 01 00:00:00\n'
    );
    const track1 = writeDownloadFile(path.join("Disc Game (USA)", "Disc Game (USA) (Track 1).bin"), "data");
    const track2 = writeDownloadFile(path.join("Disc Game (USA)", "Disc Game (USA) (Track 2).bin"), "audio");
    const other = writeDownloadFile(path.join("Disc Game (USA)", "Other Game.bin"), "not named by the sheet");

    const placed = await placeFile({ itemId: rom, episodeId: null, subItemId: null, sourceFile: cue, quality: null });

    const dir = path.dirname(placed.destPath);
    expect(fs.existsSync(placed.destPath)).toBe(true);
    expect(fs.existsSync(path.join(dir, "Disc Game (USA) (Track 1).bin"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "Disc Game (USA) (Track 2).bin"))).toBe(true);
    expect(fs.existsSync(track1) || fs.existsSync(track2)).toBe(false);
    // A file the sheet does not name stays where it was.
    expect(fs.existsSync(other)).toBe(true);
    expect(fs.existsSync(path.join(dir, "Other Game.bin"))).toBe(false);
  });
});

describe("placeFile — a cue sheet's tracks, edge cases", () => {
  async function insertRom(): Promise<{ rom: number; folder: any }> {
    const folder = await insertRootFolder("rom");
    const rom = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('rom','Edge Game','edge game',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    return { rom, folder };
  }

  it("finds a track the sheet names in another case", async () => {
    const { rom } = await insertRom();
    const cue = writeDownloadFile(path.join("Edge Game", "Edge Game.cue"), 'FILE "Edge Game.bin" BINARY\n');
    writeDownloadFile(path.join("Edge Game", "EDGE GAME.BIN"), "data");

    const placed = await placeFile({ itemId: rom, episodeId: null, subItemId: null, sourceFile: cue, quality: null });

    // On a file system that ignores case (macOS) the sheet's own spelling finds the file, and it keeps that spelling.
    expect(fs.readdirSync(path.dirname(placed.destPath)).some((n) => n.toUpperCase() === "EDGE GAME.BIN")).toBe(true);
  });

  it("never overwrites a file of the same name already in the destination folder", async () => {
    const { rom } = await insertRom();
    const first = writeDownloadFile(path.join("First", "Edge Game.cue"), 'FILE "Track 01.bin" BINARY\n');
    writeDownloadFile(path.join("First", "Track 01.bin"), "first");
    const placed = await placeFile({ itemId: rom, episodeId: null, subItemId: null, sourceFile: first, quality: null });
    expect(fs.readFileSync(path.join(path.dirname(placed.destPath), "Track 01.bin"), "utf8")).toBe("first");

    const second = writeDownloadFile(path.join("Second", "Edge Game.cue"), 'FILE "Track 01.bin" BINARY\n');
    const other = writeDownloadFile(path.join("Second", "Track 01.bin"), "second");
    await expect(placeFile({ itemId: rom, episodeId: null, subItemId: null, sourceFile: second, quality: null })).rejects.toThrow(/already exists/);
    expect(fs.existsSync(other)).toBe(true);
    expect(fs.readFileSync(path.join(path.dirname(placed.destPath), "Track 01.bin"), "utf8")).toBe("first");
  });
});

describe("placeFile — episodic shape (series)", () => {
  async function insertShowWithEpisode(folderId: number, opts: { season?: number; episode?: number; hasFile?: boolean } = {}) {
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Breaking Bad','breaking bad',?,1,0,'missing')`).run(folderId))
        .lastInsertRowid
    );
    const epId = Number(
      (
        await db
          .prepare(
            `INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,?,?,?,1,?)`
          )
          .run(showId, opts.season ?? 1, opts.episode ?? 1, "Pilot", opts.hasFile ? 1 : 0)
      ).lastInsertRowid
    );
    return { showId, epId };
  }

  it("moves the file into a Season NN folder and updates the episode row", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epId } = await insertShowWithEpisode(folder.id, { season: 1, episode: 1 });
    const src = writeDownloadFile("ep.mkv");

    const result = await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: src, quality: "HDTV-720p" });

    const expectedDest = path.join(folder.path, "Breaking Bad", "Season 01", "Breaking Bad - S01E01 - Pilot.mkv");
    expect(result.destPath).toBe(expectedDest);
    const ep = (await db.prepare("SELECT * FROM episodes WHERE id = ?").get(epId)) as any;
    expect(ep).toMatchObject({ has_file: 1, file_path: expectedDest, quality: "HDTV-720p" });
  });

  it("marks the show as having a file as soon as one of its episodes does", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epId } = await insertShowWithEpisode(folder.id, { season: 1, episode: 1 });
    const src = writeDownloadFile("ep.mkv");

    await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: src, quality: null });

    const show = (await db.prepare("SELECT has_file FROM media_items WHERE id = ?").get(showId)) as any;
    expect(Number(show.has_file)).toBe(1);
  });

  it("computes absoluteEpisode across seasons, excluding season 0 specials", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Show','show',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,0,1,'Special',1,0)`).run(showId);
    await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,1,'Ep1',1,0)`).run(showId);
    const targetEpId = Number(
      (await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,2,'Ep2',1,0)`).run(showId))
        .lastInsertRowid
    );
    setSetting("namingSeriesTemplate", "{parentTitle}/{absoluteEpisode}");
    const src = writeDownloadFile("ep2.mkv");

    const result = await placeFile({ itemId: showId, episodeId: targetEpId, subItemId: null, sourceFile: src, quality: null });

    // Absolute count = 2 (season 1 episodes 1-2), the season-0 special is excluded.
    expect(result.destPath).toBe(path.join(folder.path, "Show", "2.mkv"));
    setSetting("namingSeriesTemplate", "");
  });

  it("does not overwrite an episode that already has a file when re-run for a different source", async () => {
    // placeFile itself has no has-file guard (that's scanAndImportLibrary's job) — this documents
    // that placeFile always places whatever it's given; verifying hadFileBefore drives Upgraded.
    const folder = await insertRootFolder("series");
    fs.writeFileSync(path.join(folder.path, "already-there.mkv"), "old"); // not an empty mount point
    const { showId, epId } = await insertShowWithEpisode(folder.id, { hasFile: true });
    const src = writeDownloadFile("replacement.mkv");

    await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: src, quality: null });

    expect(notifyUpgraded).toHaveBeenCalledTimes(1);
  });

  it("throws ImportSkippedError for an episodic type with no episodeId given", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Show','show',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    const src = writeDownloadFile("x.mkv");

    await expect(placeFile({ itemId: showId, episodeId: null, subItemId: null, sourceFile: src, quality: null })).rejects.toThrow(ImportSkippedError);
  });

  it("recognizes a multi-episode filename covers more than the one episode it was searched for, and writes both rows", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epId } = await insertShowWithEpisode(folder.id, { season: 1, episode: 1 });
    const ep2Id = Number(
      (await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,2,'Ep2',1,0)`).run(showId))
        .lastInsertRowid
    );
    // Queued/searched against episode 1 only (as every grab always is — see releaseParser.ts), but
    // the file that actually landed is a real multi-episode release covering episodes 1 AND 2.
    const src = writeDownloadFile("Breaking.Bad.S01E01-E02.HDTV-720p.mkv");

    const result = await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: src, quality: "HDTV-720p" });

    const ep1 = (await db.prepare("SELECT * FROM episodes WHERE id = ?").get(epId)) as any;
    const ep2 = (await db.prepare("SELECT * FROM episodes WHERE id = ?").get(ep2Id)) as any;
    expect(ep1).toMatchObject({ has_file: 1, file_path: result.destPath, quality: "HDTV-720p" });
    expect(ep2).toMatchObject({ has_file: 1, file_path: result.destPath, quality: "HDTV-720p" });
    const history = (await db.prepare("SELECT * FROM history WHERE media_item_id = ? ORDER BY id").all(showId)) as any[];
    expect(history).toHaveLength(2);
    expect(history.map((h) => JSON.parse(h.data).episodeId).sort()).toEqual([epId, ep2Id].sort());
  });

  it("does not treat a same-season sibling as covered when the filename only names the one episode it was searched for", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epId } = await insertShowWithEpisode(folder.id, { season: 1, episode: 1 });
    const ep2Id = Number(
      (await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,2,'Ep2',1,0)`).run(showId))
        .lastInsertRowid
    );
    const src = writeDownloadFile("Breaking.Bad.S01E01.HDTV-720p.mkv");

    await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: src, quality: "HDTV-720p" });

    const ep2 = (await db.prepare("SELECT * FROM episodes WHERE id = ?").get(ep2Id)) as any;
    expect(ep2.has_file).toBe(0);
  });

  it("does not mark the next TVDB episode downloaded when a scene-numbered file is imported for its mapped episode", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epId } = await insertShowWithEpisode(folder.id, { season: 1, episode: 13 });
    await db.prepare("UPDATE episodes SET scene_season_number = 1, scene_episode_number = 14 WHERE id = ?").run(epId);
    const ep14Id = Number(
      (
        await db
          .prepare(
            `INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, scene_season_number, scene_episode_number)
             VALUES (?,1,14,'Ep14',1,0,1,15)`
          )
          .run(showId)
      ).lastInsertRowid
    );
    // Grabbed under the scene numbering: scene S01E14 is TVDB S01E13.
    const src = writeDownloadFile("Breaking.Bad.S01E14.HDTV-720p.mkv");

    const result = await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: src, quality: null });

    expect(path.basename(result.destPath)).toBe("Breaking Bad - S01E13 - Pilot.mkv");
    const ep14 = (await db.prepare("SELECT * FROM episodes WHERE id = ?").get(ep14Id)) as any;
    expect(ep14.has_file).toBe(0);
  });

  it("maps a scene-numbered multi-episode file's extra episode through the scene numbering", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epId } = await insertShowWithEpisode(folder.id, { season: 1, episode: 13 });
    await db.prepare("UPDATE episodes SET scene_season_number = 1, scene_episode_number = 14 WHERE id = ?").run(epId);
    const insertScene = async (episode: number, sceneEpisode: number) =>
      Number(
        (
          await db
            .prepare(
              `INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, scene_season_number, scene_episode_number)
               VALUES (?,1,?,?,1,0,1,?)`
            )
            .run(showId, episode, `Ep${episode}`, sceneEpisode)
        ).lastInsertRowid
      );
    const ep14Id = await insertScene(14, 15);
    const ep15Id = await insertScene(15, 16);
    // Scene S01E14-E15 covers TVDB E13 and E14 — not TVDB E14 and E15.
    const src = writeDownloadFile("Breaking.Bad.S01E14-E15.HDTV-720p.mkv");

    const result = await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: src, quality: null });

    expect(path.basename(result.destPath)).toBe("Breaking Bad - S01E13-14 - Pilot.mkv");
    const [ep14, ep15] = (await Promise.all([
      db.prepare("SELECT * FROM episodes WHERE id = ?").get(ep14Id),
      db.prepare("SELECT * FROM episodes WHERE id = ?").get(ep15Id),
    ])) as any[];
    expect(ep14).toMatchObject({ has_file: 1, file_path: result.destPath });
    expect(ep15.has_file).toBe(0);
  });

  it("recycles the episode's previous file when the upgrade lands at a different path", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epId } = await insertShowWithEpisode(folder.id, { season: 1, episode: 1 });
    // Imported back when the episode's title was still "TBA".
    const oldPath = path.join(folder.path, "Breaking Bad", "Season 01", "Breaking Bad - S01E01 - TBA.mkv");
    fs.mkdirSync(path.dirname(oldPath), { recursive: true });
    fs.writeFileSync(oldPath, "old");
    await db.prepare("UPDATE episodes SET has_file = 1, file_path = ? WHERE id = ?").run(oldPath, epId);
    const src = writeDownloadFile("Breaking.Bad.S01E01.1080p.mkv", "new");

    const result = await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: src, quality: null });

    expect(path.basename(result.destPath)).toBe("Breaking Bad - S01E01 - Pilot.mkv");
    expect(fs.readFileSync(result.destPath, "utf-8")).toBe("new");
    expect(fs.existsSync(oldPath)).toBe(false);
    const recycled = (await db.prepare("SELECT * FROM recycle_bin WHERE original_path = ?").get(oldPath)) as any;
    expect(recycled.media_item_id).toBe(showId);
    expect(fs.readFileSync(recycled.recycle_path, "utf-8")).toBe("old");
    expect(notifyUpgraded).toHaveBeenCalledTimes(1);
  });

  it("keeps the previous file while another episode row still points at it", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epId } = await insertShowWithEpisode(folder.id, { season: 1, episode: 1 });
    const sharedPath = path.join(folder.path, "Breaking Bad", "Season 01", "Breaking Bad - S01E01-02 - Pilot.mkv");
    fs.mkdirSync(path.dirname(sharedPath), { recursive: true });
    fs.writeFileSync(sharedPath, "old");
    await db.prepare("UPDATE episodes SET has_file = 1, file_path = ? WHERE id = ?").run(sharedPath, epId);
    await db
      .prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, file_path) VALUES (?,1,2,'Ep2',1,1,?)`)
      .run(showId, sharedPath);
    const src = writeDownloadFile("Breaking.Bad.S01E01.1080p.mkv", "new");

    await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: src, quality: null });

    expect(fs.existsSync(sharedPath)).toBe(true);
    expect(await db.prepare("SELECT * FROM recycle_bin").all()).toEqual([]);
  });
});

describe("placeFile — collection shape, single-file-per-child (author/book)", () => {
  it("moves the file and updates the sub-item", async () => {
    const folder = await insertRootFolder("author");
    const authorId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('author','Some Author','some author',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    const subId = Number(
      (await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, 'Some Book', 1, 0)").run(authorId)).lastInsertRowid
    );
    const src = writeDownloadFile("book.epub");

    const result = await placeFile({ itemId: authorId, episodeId: null, subItemId: subId, sourceFile: src, quality: null });

    expect(result.destPath).toBe(path.join(folder.path, "Some Author", "Some Book.epub"));
    const sub = (await db.prepare("SELECT * FROM sub_items WHERE id = ?").get(subId)) as any;
    expect(sub).toMatchObject({ has_file: 1, file_path: result.destPath });
  });

  it("converts a comic CBZ when comic image conversion is enabled", async () => {
    const folder = await insertRootFolder("comic");
    const seriesId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('comic','Some Comic','some comic',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    const subId = Number(
      (await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, 'Issue 1', 1, 0)").run(seriesId)).lastInsertRowid
    );
    setSetting("comicImageConvertEnabled", "1");
    setSetting("comicImageFormat", "webp");
    const src = writeDownloadFile("issue1.cbz");

    await placeFile({ itemId: seriesId, episodeId: null, subItemId: subId, sourceFile: src, quality: null });

    expect(convertComicImagesBestEffort).toHaveBeenCalledWith(expect.stringContaining("Issue 1.cbz"), "webp", expect.any(Number));
  });
});

describe("placeFile — an item not yet converted to its type's current shape", () => {
  it("places an unconverted Adult item's file as the single-file item it still is", async () => {
    const folder = await insertRootFolder("adult");
    const itemId = Number(
      (
        await db
          .prepare(
            `INSERT INTO media_items (type, title, sort_title, year, root_folder_id, monitored, has_file, status, legacy_shape)
             VALUES ('adult', 'Some Scene', 'some scene', 2020, ?, 1, 0, 'missing', 'single')`
          )
          .run(folder.id)
      ).lastInsertRowid
    );
    const src = writeDownloadFile("Some.Scene.2020.1080p.mkv");

    const result = await placeFile({ itemId, episodeId: null, subItemId: null, sourceFile: src, quality: null });

    expect(result.destPath).toBe(path.join(folder.path, "Some Scene (2020)", "Some Scene (2020).mkv"));
    const row = (await db.prepare("SELECT has_file, path FROM media_items WHERE id = ?").get(itemId)) as any;
    expect(row).toMatchObject({ has_file: 1, path: result.destPath });
  });
});

describe("downloadSubtitleForLanguage", () => {
  it("asks OpenSubtitles for a three-letter language by its two-letter code, and names the file by the configured one", async () => {
    const movie = await insertMovie();
    const video = path.join(libraryDir, "Movie.mkv");
    fs.writeFileSync(video, "video");
    searchSubtitles.mockResolvedValue([
      { language: "fr", releaseName: "Movie", fileId: 1, downloadUrl: "", provider: "opensubtitles", downloadCount: 99 },
      { language: "en", releaseName: "Movie", fileId: 2, downloadUrl: "", provider: "opensubtitles", downloadCount: 5 },
    ]);
    downloadSubtitleContent.mockResolvedValue("1\n00:00:01,000 --> 00:00:02,000\nHello\n");

    const downloaded = await downloadSubtitleForLanguage(video, movie.id, "eng", { type: "opensubtitles", api_key: "key", languages: "eng", config: null }, false);

    expect(downloaded).toBe(true);
    expect(searchSubtitles.mock.calls[0][2]).toBe("en");
    expect(downloadSubtitleContent).toHaveBeenCalledWith("key", 2);
    expect(fs.readFileSync(path.join(libraryDir, "Movie.eng.srt"), "utf-8")).toContain("Hello");
  });
});

describe("library paths built from titles", () => {
  async function insertSeries(folderId: number, title: string, episodeTitle: string): Promise<{ showId: number; epId: number }> {
    const showId = Number(
      (
        await db
          .prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series',?,?,?,1,0,'missing')`)
          .run(title, title.toLowerCase(), folderId)
      ).lastInsertRowid
    );
    const epId = Number(
      (
        await db
          .prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,1,?,1,0)`)
          .run(showId, episodeTitle)
      ).lastInsertRowid
    );
    return { showId, epId };
  }

  it("keeps a '/' inside a title as part of the name instead of an extra folder", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id, title: "Face/Off", sort_title: "face/off", year: 1997 });
    const src = writeDownloadFile("Face.Off.1997.mkv");

    const result = await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null });

    expect(result.destPath).toBe(path.join(folder.path, "Face-Off (1997)", "Face-Off (1997).mkv"));
    expect(fs.readdirSync(folder.path)).toEqual(["Face-Off (1997)"]);
  });

  it("never lets an episode title climb out of the root folder", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epId } = await insertSeries(folder.id, "Breaking Bad", "x/../../../../../config/x");
    const src = writeDownloadFile("Breaking.Bad.S01E01.mkv");

    const result = await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: src, quality: null });

    expect(result.destPath).toBe(path.join(folder.path, "Breaking Bad", "Season 01", "Breaking Bad - S01E01 - x-..-..-..-..-..-config-x.mkv"));
    expect(fs.existsSync(result.destPath)).toBe(true);
  });

  it("turns a series title of '..' into a placeholder folder rather than the root's parent", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epId } = await insertSeries(folder.id, "..", "Pilot");
    const src = writeDownloadFile("show.s01e01.mkv");

    const result = await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: src, quality: null });

    // The title's dots are not kept at the start of the file name (a leading dot would hide it).
    expect(result.destPath).toBe(path.join(folder.path, "_", "Season 01", "- S01E01 - Pilot.mkv"));
  });

  it("neutralizes '..' levels written into a naming template itself", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    const src = writeDownloadFile("x.mkv");
    setSetting("namingMovieTemplate", "../../{title} ({year})/{title} ({year})");
    try {
      const result = await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null });

      expect(result.destPath).toBe(path.join(folder.path, "_", "_", "The Matrix (1999)", "The Matrix (1999).mkv"));
    } finally {
      setSetting("namingMovieTemplate", "");
    }
  });

  it("creates the skeleton folder for a title holding '../' inside the root folder", () => {
    createLibraryFolderSkeleton({ type: "movie", title: "../../escape", year: 2024 }, libraryDir);

    // Leading dots are dropped (a ".hack" folder is hidden on Linux and Samba); the title stays inside the root.
    expect(fs.readdirSync(libraryDir)).toContain("-..-escape (2024)");
  });
});

describe("placeFile — another entry's file at the destination", () => {
  it("gives a same-titled sibling with no date a file named with its id, leaving the first file intact", async () => {
    const folder = await insertRootFolder("author");
    const authorId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('author','Some Author','some author',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    const insertBook = async () =>
      Number((await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, 'Bonus Episode', 1, 0)").run(authorId)).lastInsertRowid);
    const firstId = await insertBook();
    const secondId = await insertBook();
    const first = writeDownloadFile("first.epub", "first");
    const second = writeDownloadFile("second.epub", "second");

    const placed = await placeFile({ itemId: authorId, episodeId: null, subItemId: firstId, sourceFile: first, quality: null });
    const placedSecond = await placeFile({ itemId: authorId, episodeId: null, subItemId: secondId, sourceFile: second, quality: null });

    expect(placed.destPath).toBe(path.join(folder.path, "Some Author", "Bonus Episode.epub"));
    expect(placedSecond.destPath).toBe(path.join(folder.path, "Some Author", `Bonus Episode [${secondId}].epub`));
    expect(fs.readFileSync(placed.destPath, "utf-8")).toBe("first");
    expect(fs.readFileSync(placedSecond.destPath, "utf-8")).toBe("second");
    const secondRow = (await db.prepare("SELECT * FROM sub_items WHERE id = ?").get(secondId)) as any;
    expect(secondRow).toMatchObject({ has_file: 1, file_path: placedSecond.destPath });
  });

  describe("same-titled podcast episodes", () => {
    async function insertPodcastEpisodes(folderId: number): Promise<{ showId: number; firstId: number; secondId: number }> {
      const showId = Number(
        (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('podcast','Some Show','some show',?,1,0,'missing')`).run(folderId))
          .lastInsertRowid
      );
      const insertEpisode = async (releaseDate: string) =>
        Number(
          (await db.prepare("INSERT INTO sub_items (media_item_id, title, release_date, monitored, has_file) VALUES (?, 'Bonus Episode', ?, 1, 0)").run(showId, releaseDate))
            .lastInsertRowid
        );
      return { showId, firstId: await insertEpisode("2024-01-05"), secondId: await insertEpisode("2024-02-09") };
    }

    it("imports both, the later one under a name carrying its release date, and keeps it there on a re-import", async () => {
      const folder = await insertRootFolder("podcast");
      const { showId, firstId, secondId } = await insertPodcastEpisodes(folder.id);
      const first = writeDownloadFile("bonus-a.mp3", "january bonus");
      const second = writeDownloadFile("bonus-b.mp3", "february bonus");

      const one = await placeFile({ itemId: showId, episodeId: null, subItemId: firstId, sourceFile: first, quality: null });
      const two = await placeFile({ itemId: showId, episodeId: null, subItemId: secondId, sourceFile: second, quality: null });

      expect(one.destPath).toBe(path.join(folder.path, "Some Show", "Bonus Episode.mp3"));
      expect(two.destPath).toBe(path.join(folder.path, "Some Show", "Bonus Episode (2024-02-09).mp3"));
      expect(fs.readFileSync(one.destPath, "utf-8")).toBe("january bonus");
      expect(fs.readFileSync(two.destPath, "utf-8")).toBe("february bonus");
      const rows = (await db.prepare("SELECT id, has_file, file_path FROM sub_items WHERE media_item_id = ? ORDER BY id").all(showId)) as any[];
      expect(rows.map((r) => [Number(r.has_file), r.file_path])).toEqual([
        [1, one.destPath],
        [1, two.destPath],
      ]);

      const again = writeDownloadFile("bonus-b-v2.mp3", "february bonus, re-downloaded");
      const three = await placeFile({ itemId: showId, episodeId: null, subItemId: secondId, sourceFile: again, quality: null });

      expect(three.destPath).toBe(two.destPath);
      expect(fs.readFileSync(three.destPath, "utf-8")).toBe("february bonus, re-downloaded");
      expect(fs.readFileSync(one.destPath, "utf-8")).toBe("january bonus");
    });

    it("leaves both where they are on Organize & Rename, and its preview reports no conflict", async () => {
      const folder = await insertRootFolder("podcast");
      const { showId, firstId, secondId } = await insertPodcastEpisodes(folder.id);
      const one = await placeFile({ itemId: showId, episodeId: null, subItemId: firstId, sourceFile: writeDownloadFile("bonus-a.mp3", "january"), quality: null });
      const two = await placeFile({ itemId: showId, episodeId: null, subItemId: secondId, sourceFile: writeDownloadFile("bonus-b.mp3", "february"), quality: null });

      const preview = await renameOneMediaItem(showId, undefined, true);
      expect(preview).toMatchObject({ renamed: [], errors: [] });
      const result = await renameOneMediaItem(showId);
      expect(result).toMatchObject({ renamed: [], errors: [] });

      expect(fs.readFileSync(one.destPath, "utf-8")).toBe("january");
      expect(fs.readFileSync(two.destPath, "utf-8")).toBe("february");
    });

    it("gives each its own name when a template change renames them both", async () => {
      const folder = await insertRootFolder("podcast");
      const { showId, firstId, secondId } = await insertPodcastEpisodes(folder.id);
      await placeFile({ itemId: showId, episodeId: null, subItemId: firstId, sourceFile: writeDownloadFile("bonus-a.mp3", "january"), quality: null });
      await placeFile({ itemId: showId, episodeId: null, subItemId: secondId, sourceFile: writeDownloadFile("bonus-b.mp3", "february"), quality: null });
      setSetting("namingPodcastTemplate", "{parentTitle}/Episodes/{childTitle}");
      try {
        const result = await renameOneMediaItem(showId);

        expect(result.errors).toEqual([]);
        const rows = (await db.prepare("SELECT file_path FROM sub_items WHERE media_item_id = ? ORDER BY id").all(showId)) as any[];
        const episodesDir = path.join(folder.path, "Some Show", "Episodes");
        expect(rows.map((r) => r.file_path)).toEqual([path.join(episodesDir, "Bonus Episode.mp3"), path.join(episodesDir, "Bonus Episode (2024-02-09).mp3")]);
        expect(rows.map((r) => fs.readFileSync(r.file_path, "utf-8"))).toEqual(["january", "february"]);
      } finally {
        setSetting("namingPodcastTemplate", "");
      }
    });

    it("puts the date on the file's own name when naming is disabled", async () => {
      const folder = await insertRootFolder("podcast");
      const { showId, firstId, secondId } = await insertPodcastEpisodes(folder.id);
      const first = writeDownloadFile(path.join("feed-a", "episode.mp3"), "january bonus");
      const second = writeDownloadFile(path.join("feed-b", "episode.mp3"), "february bonus");
      setSetting("namingEnabledPodcast", "0");
      try {
        const one = await placeFile({ itemId: showId, episodeId: null, subItemId: firstId, sourceFile: first, quality: null });
        const two = await placeFile({ itemId: showId, episodeId: null, subItemId: secondId, sourceFile: second, quality: null });

        expect(one.destPath).toBe(path.join(folder.path, "Some Show", "episode.mp3"));
        expect(two.destPath).toBe(path.join(folder.path, "Some Show", "episode (2024-02-09).mp3"));
        expect(fs.readFileSync(one.destPath, "utf-8")).toBe("january bonus");
      } finally {
        setSetting("namingEnabledPodcast", "1");
      }
    });
  });

  it("refuses to overwrite another item's file that renders the same path", async () => {
    const folder = await insertRootFolder("rom");
    const insertRom = async () =>
      Number(
        (
          await db
            .prepare(`INSERT INTO media_items (type, title, sort_title, year, root_folder_id, monitored, has_file, status) VALUES ('rom','Sonic the Hedgehog','sonic the hedgehog',1991,?,1,0,'missing')`)
            .run(folder.id)
        ).lastInsertRowid
      );
    const genesis = await insertRom();
    const masterSystem = await insertRom();
    const genesisZip = writeDownloadFile("sonic-genesis.zip", "genesis");
    const smsZip = writeDownloadFile("sonic-sms.zip", "master system");

    const placed = await placeFile({ itemId: genesis, episodeId: null, subItemId: null, sourceFile: genesisZip, quality: null });
    await expect(placeFile({ itemId: masterSystem, episodeId: null, subItemId: null, sourceFile: smsZip, quality: null })).rejects.toThrow(ImportSkippedError);

    expect(fs.readFileSync(placed.destPath, "utf-8")).toBe("genesis");
    expect(fs.existsSync(smsZip)).toBe(true);
  });

  it("still replaces the item's own previous file on an upgrade", async () => {
    const folder = await insertRootFolder("movie");
    const samePath = path.join(folder.path, "The Matrix (1999)", "The Matrix (1999).mkv");
    fs.mkdirSync(path.dirname(samePath), { recursive: true });
    fs.writeFileSync(samePath, "old");
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 1, path: samePath });
    const src = writeDownloadFile("upgrade.mkv", "new");

    await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null });

    expect(fs.readFileSync(samePath, "utf-8")).toBe("new");
  });

  it("refuses a second file of one batch for an episode the batch already filled", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Show','show',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    const epId = Number(
      (await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,1,'Pilot',1,0)`).run(showId))
        .lastInsertRowid
    );
    const real = writeDownloadFile(path.join("Show.S01E01.720p", "Show.S01E01.720p.mkv"), "REAL EPISODE");
    const sample = writeDownloadFile(path.join("Show.S01E01.720p", "Show.S01E01.720p.sample.mkv"), "sample");
    const batchClaims = new Set<string>();

    const placed = await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: real, quality: null, batchClaims });
    await expect(placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: sample, quality: null, batchClaims })).rejects.toThrow(
      ImportSkippedError
    );

    expect(fs.readFileSync(placed.destPath, "utf-8")).toBe("REAL EPISODE");
    expect(fs.readFileSync(sample, "utf-8")).toBe("sample");
    const ep = (await db.prepare("SELECT * FROM episodes WHERE id = ?").get(epId)) as any;
    expect(ep.file_path).toBe(placed.destPath);
  });

  describe("a multi-episode file in a batch that already filled one of its episodes", () => {
    async function insertTwoEpisodes(): Promise<{ folderPath: string; showId: number; ep1: number; ep2: number }> {
      const folder = await insertRootFolder("series");
      const showId = Number(
        (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Show','show',?,1,0,'missing')`).run(folder.id))
          .lastInsertRowid
      );
      const insertEpisode = async (n: number, title: string) =>
        Number(
          (await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,?,?,1,0)`).run(showId, n, title))
            .lastInsertRowid
        );
      return { folderPath: folder.path, showId, ep1: await insertEpisode(1, "One"), ep2: await insertEpisode(2, "Two") };
    }

    it("places it for the episode it was mapped to, leaving the earlier file on the other one", async () => {
      const { folderPath, showId, ep1, ep2 } = await insertTwoEpisodes();
      const e02 = writeDownloadFile("Show.S01E02.mkv", "episode two");
      const e01e02 = writeDownloadFile("Show.S01E01E02.mkv", "episodes one and two");
      const batchClaims = new Set<string>();

      const first = await placeFile({ itemId: showId, episodeId: ep2, subItemId: null, sourceFile: e02, quality: null, batchClaims });
      const second = await placeFile({ itemId: showId, episodeId: ep1, subItemId: null, sourceFile: e01e02, quality: null, batchClaims });

      expect(second.destPath).toBe(path.join(folderPath, "Show", "Season 01", "Show - S01E01 - One.mkv"));
      const rows = (await db.prepare("SELECT id, has_file, file_path FROM episodes WHERE media_item_id = ? ORDER BY episode_number").all(showId)) as any[];
      expect(rows.map((r) => [Number(r.has_file), r.file_path])).toEqual([
        [1, second.destPath],
        [1, first.destPath],
      ]);
      expect(fs.readFileSync(first.destPath, "utf-8")).toBe("episode two");
      expect(fs.readFileSync(second.destPath, "utf-8")).toBe("episodes one and two");
      expect(await db.prepare("SELECT * FROM recycle_bin").all()).toEqual([]);
    });

    it("records it only for the episodes next to its own that the batch left free", async () => {
      const { folderPath, showId, ep1, ep2 } = await insertTwoEpisodes();
      await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,3,'Three',1,0)`).run(showId);
      const e02 = writeDownloadFile("Show.S01E02.mkv", "episode two");
      const e01to03 = writeDownloadFile("Show.S01E01E02E03.mkv", "episodes one to three");
      const batchClaims = new Set<string>();

      const first = await placeFile({ itemId: showId, episodeId: ep2, subItemId: null, sourceFile: e02, quality: null, batchClaims });
      const second = await placeFile({ itemId: showId, episodeId: ep1, subItemId: null, sourceFile: e01to03, quality: null, batchClaims });

      expect(second.destPath).toBe(path.join(folderPath, "Show", "Season 01", "Show - S01E01 - One.mkv"));
      const rows = (await db.prepare("SELECT has_file, file_path FROM episodes WHERE media_item_id = ? ORDER BY episode_number").all(showId)) as any[];
      expect(rows.map((r) => [Number(r.has_file), r.file_path])).toEqual([
        [1, second.destPath],
        [1, first.destPath],
        [0, null],
      ]);
      expect(fs.readFileSync(first.destPath, "utf-8")).toBe("episode two");
      const history = (await db.prepare("SELECT data FROM history WHERE event_type = 'imported' ORDER BY id").all()) as any[];
      expect(history.map((h) => JSON.parse(h.data).episodeId)).toEqual([ep2, ep1]);
    });

    it("names the episode the batch already filled when refusing a file mapped to it", async () => {
      const { showId, ep1, ep2 } = await insertTwoEpisodes();
      const e01e02 = writeDownloadFile("Show.S01E01E02.mkv", "episodes one and two");
      const e02 = writeDownloadFile("Show.S01E02.mkv", "episode two");
      const batchClaims = new Set<string>();

      await placeFile({ itemId: showId, episodeId: ep1, subItemId: null, sourceFile: e01e02, quality: null, batchClaims });
      await expect(placeFile({ itemId: showId, episodeId: ep2, subItemId: null, sourceFile: e02, quality: null, batchClaims })).rejects.toThrow(
        "S01E02 already got a file from this import"
      );
      expect(fs.readFileSync(e02, "utf-8")).toBe("episode two");
    });
  });

  it("refuses a second file of one batch for the same movie, even with another extension", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    const first = writeDownloadFile("The.Matrix.1999.mkv", "the movie");
    const second = writeDownloadFile("The.Matrix.1999.trailer.mp4", "a trailer");
    const batchClaims = new Set<string>();

    const placed = await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: first, quality: null, batchClaims });
    await expect(placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: second, quality: null, batchClaims })).rejects.toThrow(
      ImportSkippedError
    );

    expect(fs.readFileSync(placed.destPath, "utf-8")).toBe("the movie");
    expect(fs.existsSync(second)).toBe(true);
    const row = (await db.prepare("SELECT path FROM media_items WHERE id = ?").get(movie.id)) as any;
    expect(row.path).toBe(placed.destPath);
    expect(await db.prepare("SELECT * FROM recycle_bin").all()).toEqual([]);
  });

  it("lets a batch retry a row whose earlier file failed to move", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    const missing = path.join(downloadsDir, "gone.mkv");
    const good = writeDownloadFile("The.Matrix.1999.mkv", "the movie");
    const batchClaims = new Set<string>();

    await expect(placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: missing, quality: null, batchClaims })).rejects.toThrow();
    const placed = await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: good, quality: null, batchClaims });

    expect(fs.readFileSync(placed.destPath, "utf-8")).toBe("the movie");
  });
});

describe("placeFile — how the file is put in place", () => {
  /** Makes `src` look like it is on another filesystem than the library: neither renaming nor hard-linking it works. */
  function exdevOnceFor(src: string) {
    const realRename = fs.renameSync;
    const realLink = fs.linkSync;
    const crossDevice = () => Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
    const rename = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(from) === src) throw crossDevice();
      return realRename(from, to);
    });
    const link = vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
      if (String(from) === src) throw crossDevice();
      return realLink(from, to);
    });
    return {
      mockRestore: () => {
        rename.mockRestore();
        link.mockRestore();
      },
    };
  }

  async function insertMovieWithFile(folder: { id: number; path: string }): Promise<{ movie: any; samePath: string }> {
    const samePath = path.join(folder.path, "The Matrix (1999)", "The Matrix (1999).mkv");
    fs.mkdirSync(path.dirname(samePath), { recursive: true });
    fs.writeFileSync(samePath, "old");
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 1, path: samePath });
    return { movie, samePath };
  }

  it("copies a cross-device upgrade beside the library file and swaps it in", async () => {
    const folder = await insertRootFolder("movie");
    const { movie, samePath } = await insertMovieWithFile(folder);
    const src = writeDownloadFile("The.Matrix.1999.2160p.mkv", "new");
    const rename = exdevOnceFor(src);
    try {
      await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null });
    } finally {
      rename.mockRestore();
    }

    expect(fs.readFileSync(samePath, "utf-8")).toBe("new");
    expect(fs.existsSync(src)).toBe(false);
    expect(fs.readdirSync(path.dirname(samePath))).toEqual(["The Matrix (1999).mkv"]);
  });

  it("leaves the existing library file intact when a cross-device copy fails partway", async () => {
    const folder = await insertRootFolder("movie");
    const { movie, samePath } = await insertMovieWithFile(folder);
    const src = writeDownloadFile("The.Matrix.1999.2160p.mkv", "new");
    const rename = exdevOnceFor(src);
    const copy = vi.spyOn(fsp, "copyFile").mockImplementation(async (_from, to) => {
      fs.writeFileSync(String(to), "ne");
      throw Object.assign(new Error("EIO: i/o error, copyfile"), { code: "EIO" });
    });
    try {
      await expect(placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null })).rejects.toThrow("EIO");
    } finally {
      copy.mockRestore();
      rename.mockRestore();
    }

    expect(fs.readFileSync(samePath, "utf-8")).toBe("old");
    expect(fs.readdirSync(path.dirname(samePath))).toEqual(["The Matrix (1999).mkv"]);
    expect(fs.readFileSync(src, "utf-8")).toBe("new");
  });

  it("clears a partial copy an earlier interrupted import left beside the destination, but not a fresh one", async () => {
    const folder = await insertRootFolder("movie");
    const { movie, samePath } = await insertMovieWithFile(folder);
    const dir = path.dirname(samePath);
    const stale = path.join(dir, ".aonarr-tmp-0123456789ab");
    const fresh = path.join(dir, ".aonarr-tmp-ba9876543210");
    fs.writeFileSync(stale, "half of an old copy");
    fs.writeFileSync(fresh, "another copy still running");
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(stale, twoHoursAgo, twoHoursAgo);
    const src = writeDownloadFile("The.Matrix.1999.2160p.mkv", "new");
    const rename = exdevOnceFor(src);
    try {
      await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null });
    } finally {
      rename.mockRestore();
    }

    expect(fs.readFileSync(samePath, "utf-8")).toBe("new");
    expect(fs.readdirSync(dir).sort()).toEqual([".aonarr-tmp-ba9876543210", "The Matrix (1999).mkv"]);
  });

  it("never clears the temp of a copy still in progress, however old its mtime", async () => {
    const folder = await insertRootFolder("movie");
    const { movie, samePath } = await insertMovieWithFile(folder);
    const src = writeDownloadFile("The.Matrix.1999.2160p.mkv", "new");
    const rename = exdevOnceFor(src);
    const realCopy = fsp.copyFile;
    // The copy's mtime carried over from an old source (as macOS copyfile does), and another
    // import sweeping the same folder while it is still in flight.
    const copy = vi.spyOn(fsp, "copyFile").mockImplementation(async (from, to) => {
      await realCopy(from, to);
      const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
      fs.utimesSync(String(to), old, old);
      removeStaleImportTemps(path.dirname(String(to)));
    });
    try {
      await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null });
    } finally {
      copy.mockRestore();
      rename.mockRestore();
    }

    expect(fs.readFileSync(samePath, "utf-8")).toBe("new");
    expect(fs.readdirSync(path.dirname(samePath))).toEqual(["The Matrix (1999).mkv"]);
  });

  it("clears the partial copy a killed import left as soon as that same import is retried", async () => {
    const folder = await insertRootFolder("movie");
    const { movie, samePath } = await insertMovieWithFile(folder);
    const dir = path.dirname(samePath);
    const src = writeDownloadFile("The.Matrix.1999.2160p.mkv", "new");
    const rename = exdevOnceFor(src);
    // A killed process runs no cleanup, so the first attempt's half-written temp stays behind.
    let leftover = "";
    const copy = vi.spyOn(fsp, "copyFile").mockImplementationOnce(async (_from, to) => {
      leftover = String(to);
      fs.writeFileSync(leftover, "ne");
      throw new Error("killed mid-copy");
    });
    const rm = vi.spyOn(fs, "rmSync").mockImplementationOnce(() => undefined);
    try {
      await expect(placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null })).rejects.toThrow("killed mid-copy");
      copy.mockRestore();
      rm.mockRestore();
      expect(fs.readdirSync(dir).sort()).toEqual([path.basename(leftover), "The Matrix (1999).mkv"].sort());

      await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null });
    } finally {
      copy.mockRestore();
      rm.mockRestore();
      rename.mockRestore();
    }

    expect(fs.readFileSync(samePath, "utf-8")).toBe("new");
    expect(fs.readdirSync(dir)).toEqual(["The Matrix (1999).mkv"]);
  });

  it("hardlinks a destination whose name alone is close to the filesystem's length limit", async () => {
    const folder = await insertRootFolder("movie");
    const title = "A".repeat(235); // "<title> (1999).mkv" is 246 bytes, under NAME_MAX (255)
    const movie = await insertMovie({ root_folder_id: folder.id, title, sort_title: title.toLowerCase() });
    const src = writeDownloadFile("long.mkv", "bytes");
    setSetting("importStrategy", "hardlink");

    const result = await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null });

    expect(path.basename(result.destPath)).toBe(`${title} (1999).mkv`);
    expect(fs.readFileSync(result.destPath, "utf-8")).toBe("bytes");
    expect(fs.readdirSync(path.dirname(result.destPath))).toEqual([`${title} (1999).mkv`]);
  });

  it("symlinks over a dangling link left at the destination", async () => {
    const folder = await insertRootFolder("movie");
    const dest = path.join(folder.path, "The Matrix (1999)", "The Matrix (1999).mkv");
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.symlinkSync(path.join(libraryDir, "expired-debrid-file.mkv"), dest);
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 0 });
    const src = writeDownloadFile("The.Matrix.1999.mkv", "from the mount");
    setSetting("importStrategy", "symlink");

    const result = await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null });

    expect(result.destPath).toBe(dest);
    expect(fs.readlinkSync(dest)).toBe(path.resolve(src));
    expect(fs.readFileSync(dest, "utf-8")).toBe("from the mount");
  });

  it("never replaces a library file with a link to itself when it's imported onto its own path", async () => {
    const folder = await insertRootFolder("movie");
    const { movie, samePath } = await insertMovieWithFile(folder);
    setSetting("importStrategy", "symlink");

    await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: samePath, quality: null });

    expect(fs.lstatSync(samePath).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(samePath, "utf-8")).toBe("old");
  });

  it("applies the configured folder permissions to every folder it creates, not just the deepest", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Show','show',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    const epId = Number(
      (await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,1,'Pilot',1,0)`).run(showId))
        .lastInsertRowid
    );
    const src = writeDownloadFile("Show.S01E01.mkv");
    setSetting("setPermissionsEnabled", "1");
    setSetting("folderChmod", "770");

    await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: src, quality: null });

    expect(fs.statSync(path.join(folder.path, "Show")).mode & 0o777).toBe(0o770);
    expect(fs.statSync(path.join(folder.path, "Show", "Season 01")).mode & 0o777).toBe(0o770);
  });
});

// ---------------------------------------------------------------------------
// placeAlbumFiles
// ---------------------------------------------------------------------------

describe("placeAlbumFiles", () => {
  async function insertArtistAlbum(folderId: number) {
    const artistId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('artist','Some Artist','some artist',?,1,0,'missing')`).run(folderId))
        .lastInsertRowid
    );
    const albumId = Number(
      (await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, 'Some Album', 1, 0)").run(artistId)).lastInsertRowid
    );
    return { artistId, albumId };
  }

  it("moves every sibling audio file next to the anchor and matches tracks by leading number", async () => {
    const folder = await insertRootFolder("artist");
    const { artistId, albumId } = await insertArtistAlbum(folder.id);
    await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, 1, 'Track One')").run(albumId);
    await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, 2, 'Track Two')").run(albumId);
    const anchor = writeDownloadFile(path.join("Some.Album.2020", "01 - Track One.mp3"));
    writeDownloadFile(path.join("Some.Album.2020", "02 - Track Two.mp3"));

    const result = await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: anchor, quality: null });

    expect(result.fileCount).toBe(2);
    expect(result.destFolder).toBe(path.join(folder.path, "Some Artist", "Some Album"));
    const tracks = (await db.prepare("SELECT * FROM tracks WHERE sub_item_id = ? ORDER BY track_number").all(albumId)) as any[];
    expect(tracks.every((t) => t.has_file === 1)).toBe(true);
    const album = (await db.prepare("SELECT * FROM sub_items WHERE id = ?").get(albumId)) as any;
    expect(album).toMatchObject({ has_file: 1, file_path: result.destFolder });
  });

  it("leaves a folder of several albums for a manual import instead of filing it all under one", async () => {
    const folder = await insertRootFolder("artist");
    const { artistId, albumId } = await insertArtistAlbum(folder.id);
    for (const n of [1, 2, 3]) await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, ?, ?)").run(albumId, n, `Track ${n}`);
    const anchor = writeDownloadFile(path.join("Discography", "01 - Track 1.mp3"));
    for (let n = 2; n <= 30; n++) writeDownloadFile(path.join("Discography", `${String(n).padStart(2, "0")} - Other ${n}.mp3`));

    await expect(placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: anchor, quality: null })).rejects.toThrow(/several albums/);
    expect(fs.existsSync(anchor)).toBe(true);
  });

  it("records the release an album came from, and refuses to replace a complete album with part of one", async () => {
    const folder = await insertRootFolder("artist");
    const { artistId, albumId } = await insertArtistAlbum(folder.id);
    for (const n of [1, 2, 3]) await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, ?, ?)").run(albumId, n, `Track ${n}`);
    const first = writeDownloadFile(path.join("Some.Album.MP3", "01 - Track 1.mp3"));
    writeDownloadFile(path.join("Some.Album.MP3", "02 - Track 2.mp3"));
    writeDownloadFile(path.join("Some.Album.MP3", "03 - Track 3.mp3"));
    await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: first, quality: null, releaseTitle: "Some Artist - Some Album [MP3 320]" });
    const album = (await db.prepare("SELECT has_file, file_release_title FROM sub_items WHERE id = ?").get(albumId)) as any;
    expect(Number(album.has_file)).toBe(1);
    expect(album.file_release_title).toBe("Some Artist - Some Album [MP3 320]");

    // A lossless download of two of the three tracks must not replace it.
    const flac = writeDownloadFile(path.join("Some.Album.FLAC", "01 - Track 1.flac"));
    writeDownloadFile(path.join("Some.Album.FLAC", "02 - Track 2.flac"));
    await expect(
      placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: flac, quality: null, releaseTitle: "Some Artist - Some Album [FLAC]" })
    ).rejects.toThrow(/not replacing the album with part of it/);
    expect(fs.existsSync(flac)).toBe(true);
    expect(((await db.prepare("SELECT file_release_title FROM sub_items WHERE id = ?").get(albumId)) as any).file_release_title).toBe("Some Artist - Some Album [MP3 320]");

    // The whole album replaces it.
    writeDownloadFile(path.join("Some.Album.FLAC", "03 - Track 3.flac"));
    await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: flac, quality: null, releaseTitle: "Some Artist - Some Album [FLAC]" });
    expect(((await db.prepare("SELECT file_release_title FROM sub_items WHERE id = ?").get(albumId)) as any).file_release_title).toBe("Some Artist - Some Album [FLAC]");
  });

  it("keeps an unmatched file's original filename (no track list fetched yet)", async () => {
    const folder = await insertRootFolder("artist");
    const { artistId, albumId } = await insertArtistAlbum(folder.id);
    const anchor = writeDownloadFile(path.join("Album", "weird-name.mp3"));

    const result = await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: anchor, quality: null });

    expect(fs.existsSync(path.join(result.destFolder, "weird-name.mp3"))).toBe(true);
  });

  it("gives an album whose title sanitizes to nothing a placeholder folder instead of the artist folder", async () => {
    const folder = await insertRootFolder("artist");
    const { artistId, albumId } = await insertArtistAlbum(folder.id);
    await db.prepare("UPDATE sub_items SET title = ? WHERE id = ?").run("?", albumId);
    await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, 1, 'Look at Me/Intro')").run(albumId);
    const anchor = writeDownloadFile(path.join("Album", "01 - look at me.mp3"));

    const result = await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: anchor, quality: null });

    expect(result.destFolder).toBe(path.join(folder.path, "Some Artist", "_"));
    expect(fs.readdirSync(result.destFolder)).toEqual(["01 - Look at Me-Intro.mp3"]);
  });

  it("collapses a multi-disc CD1/CD2 download into one album folder with a continuous track offset", async () => {
    const folder = await insertRootFolder("artist");
    const { artistId, albumId } = await insertArtistAlbum(folder.id);
    await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, 1, 'Disc1 Track1')").run(albumId);
    await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, 2, 'Disc1 Track2')").run(albumId);
    await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, 3, 'Disc2 Track1')").run(albumId);
    const anchor = writeDownloadFile(path.join("Big Album [2CD]", "CD1", "01 - a.mp3"));
    writeDownloadFile(path.join("Big Album [2CD]", "CD1", "02 - b.mp3"));
    writeDownloadFile(path.join("Big Album [2CD]", "CD2", "01 - c.mp3"));

    const result = await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: anchor, quality: null });

    expect(result.fileCount).toBe(3);
    const tracks = (await db.prepare("SELECT * FROM tracks WHERE sub_item_id = ? AND has_file = 1").all(albumId)) as any[];
    expect(tracks).toHaveLength(3); // CD2's "01" correctly matched track_number 3 (offset by CD1's 2 files), not track 1 again
  });

  it("writes audio tags per track when enabled", async () => {
    const folder = await insertRootFolder("artist");
    const { artistId, albumId } = await insertArtistAlbum(folder.id);
    await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, 1, 'Track One')").run(albumId);
    setSetting("writeAudioTagsOnImport", "1");
    const anchor = writeDownloadFile(path.join("Album", "01 - Track One.mp3"));

    await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: anchor, quality: null });

    expect(writeAudioTags).toHaveBeenCalledTimes(1);
    expect(writeAudioTags.mock.calls[0][1]).toMatchObject({ title: "Track One", artist: "Some Artist", album: "Some Album" });
  });

  describe("write-tags modes on import", () => {
    async function importOneTrack(): Promise<void> {
      const folder = await insertRootFolder("artist");
      const { artistId, albumId } = await insertArtistAlbum(folder.id);
      await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, 1, 'Track One')").run(albumId);
      await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, 2, 'Track Two')").run(albumId);
      const anchor = writeDownloadFile(path.join("Album", "01 - Track One.mp3"));
      writeDownloadFile(path.join("Album", "02 - Track Two.mp3"));
      await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: anchor, quality: null });
    }

    it("tags what an import places in the modes new, all and sync, and nothing in none", async () => {
      for (const [mode, expected] of [["none", 0], ["new", 2], ["all", 2], ["sync", 2]] as const) {
        writeAudioTags.mockClear();
        await db.prepare("DELETE FROM tracks").run();
        await db.prepare("DELETE FROM sub_items").run();
        await db.prepare("DELETE FROM media_items").run();
        await db.prepare("DELETE FROM root_folders").run();
        setSetting("writeAudioTagsMode", mode);
        await importOneTrack();
        expect(writeAudioTags, mode).toHaveBeenCalledTimes(expected);
      }
    });

    it("an explicit mode wins over the old on/off flag, which means 'new' until a mode is chosen", async () => {
      setSetting("writeAudioTagsOnImport", "1");
      setSetting("writeAudioTagsMode", "none");
      await importOneTrack();
      expect(writeAudioTags).not.toHaveBeenCalled();
    });

    it("gives the writer the track's number out of the album's total, and the scrub and cover options", async () => {
      setSetting("writeAudioTagsMode", "new");
      setSetting("scrubAudioTags", "1");
      await importOneTrack();

      expect(writeAudioTags).toHaveBeenCalledTimes(2);
      expect(writeAudioTags.mock.calls[1][1]).toMatchObject({ title: "Track Two", trackNumber: 2, trackTotal: 2, albumArtist: "Some Artist" });
      expect(writeAudioTags.mock.calls[0][2]).toMatchObject({ scrub: true });
      expect(writeAudioTags.mock.calls[0][2].cover ?? null).toBeNull();
    });

    it("embeds the cover from the album's folder, found once for the album", async () => {
      setSetting("writeAudioTagsMode", "new");
      setSetting("embedAudioCover", "1");
      const folder = await insertRootFolder("artist");
      const { artistId, albumId } = await insertArtistAlbum(folder.id);
      await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, 1, 'Track One')").run(albumId);
      await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, 2, 'Track Two')").run(albumId);
      const anchor = writeDownloadFile(path.join("Album", "01 - Track One.mp3"));
      writeDownloadFile(path.join("Album", "02 - Track Two.mp3"));
      fs.writeFileSync(path.join(downloadsDir, "Album", "cover.jpg"), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16, 1)]));
      // The cover is in the download folder the tracks came from; the library folder has none yet.
      const result = await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: anchor, quality: null, ownFolder: true });
      expect(result.fileCount).toBeGreaterThan(0);

      const covers = writeAudioTags.mock.calls.map((c) => c[2].cover);
      expect(covers).toHaveLength(2);
      expect(covers[0]).toMatchObject({ mime: "image/jpeg" });
      expect(covers[0]).toBe(covers[1]);
    });

    it("does not fail the import when the tags cannot be written", async () => {
      setSetting("writeAudioTagsMode", "new");
      writeAudioTags.mockResolvedValue({ outcome: "failed", reason: "ffmpeg is not available", format: "FLAC" });
      await expect(importOneTrack()).resolves.toBeUndefined();
      expect(writeAudioTags).toHaveBeenCalledTimes(2);
    });

    describe("the old on/off switch", () => {
      it("with no mode chosen tags with the old reach: five fields of an MP3, no cover, no scrubbing", async () => {
        setSetting("writeAudioTagsOnImport", "1");
        setSetting("scrubAudioTags", "1");
        setSetting("embedAudioCover", "1");
        await importOneTrack();

        expect(writeAudioTags).toHaveBeenCalledTimes(2);
        for (const call of writeAudioTags.mock.calls) {
          expect(call[2]).toMatchObject({ legacy: true });
          expect(call[2].scrub).toBeUndefined();
          expect(call[2].cover).toBeUndefined();
        }
      });

      it("a chosen mode, even 'new', gives the full behavior", async () => {
        setSetting("writeAudioTagsOnImport", "1");
        setSetting("writeAudioTagsMode", "new");
        await importOneTrack();

        expect(writeAudioTags).toHaveBeenCalledTimes(2);
        for (const call of writeAudioTags.mock.calls) {
          expect(call[2].legacy).toBeUndefined();
          expect(call[2]).toMatchObject({ scrub: false });
        }
      });
    });

    describe("a tag write of a file the album replaces, and a hung one", () => {
      afterEach(() => {
        IMPORT_TAG_LIMITS.lockWaitMs = 60_000;
        IMPORT_TAG_LIMITS.fileTimeoutMs = 120_000;
        resetAudioFileLocksForTests();
      });

      /** An album with one track imported once; the next import of it is an upgrade that replaces the file. */
      async function importedOnce(): Promise<{ artistId: number; albumId: number; dest: string; next: string }> {
        const folder = await insertRootFolder("artist");
        const { artistId, albumId } = await insertArtistAlbum(folder.id);
        await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, 1, 'Track One')").run(albumId);
        const first = writeDownloadFile(path.join("First.Album", "01 - Track One.mp3"), "the first copy");
        await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: first, quality: null });
        const dest = path.join(folder.path, "Some Artist", "Some Album", "01 - Track One.mp3");
        expect(fs.readFileSync(dest, "utf-8")).toBe("the first copy");
        const next = writeDownloadFile(path.join("Better.Album", "01 - Track One.mp3"), "the better copy");
        return { artistId, albumId, dest, next };
      }

      it("waits for a tag write of the file it replaces, then places the better file", async () => {
        setSetting("writeAudioTagsMode", "");
        const { artistId, albumId, dest, next } = await importedOnce();
        // A retag has the old file open: it read it, and will rename its tagged copy over the path when it is done.
        expect(tryLockAudioFile(dest)).toBe(true);

        const upgrade = placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: next, quality: null });
        await new Promise((r) => setTimeout(r, 120));
        // Nothing has moved while the retag holds the file.
        expect(fs.existsSync(next)).toBe(true);
        expect(fs.readFileSync(dest, "utf-8")).toBe("the first copy");

        unlockAudioFile(dest);
        await upgrade;

        expect(fs.readFileSync(dest, "utf-8")).toBe("the better copy");
        expect(fs.existsSync(next)).toBe(false);
        expect(isAudioFileLocked(dest)).toBe(false);
      });

      it("refuses the upgrade, leaving the download where it is, when the tag write outlasts the wait", async () => {
        IMPORT_TAG_LIMITS.lockWaitMs = 60;
        const { artistId, albumId, dest, next } = await importedOnce();
        expect(tryLockAudioFile(dest)).toBe(true);

        await expect(placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: next, quality: null })).rejects.toThrow(/tag write of "Some Album" is still running/);

        expect(fs.existsSync(next)).toBe(true);
        expect(fs.readFileSync(dest, "utf-8")).toBe("the first copy");
        // The lock is still the tag write's own.
        expect(isAudioFileLocked(dest)).toBe(true);
        const track = (await db.prepare("SELECT * FROM tracks WHERE sub_item_id = ?").get(albumId)) as any;
        expect(track).toMatchObject({ has_file: 1, file_path: dest });
      });

      it("hands the file to its tag write once it is in place, and the tag write takes the lock itself, waiting for it", async () => {
        setSetting("writeAudioTagsMode", "new");
        const seen: { file: string; lockedByImport: boolean; options: any }[] = [];
        writeAudioTags.mockImplementation(async (file: string, _info: unknown, options: any) => {
          // The import let go of its own hold before calling: the writer is the one to take it (and it waits up to a minute).
          seen.push({ file, lockedByImport: isAudioFileLocked(file), options });
          return { outcome: "written", format: "MP3" };
        });
        await importOneTrack();

        expect(seen).toHaveLength(2);
        expect(seen.every((s) => !s.lockedByImport)).toBe(true);
        expect(seen.every((s) => s.options.lockWaitMs === 60_000)).toBe(true);
        expect(seen.every((s) => s.options.signal instanceof AbortSignal)).toBe(true);
      });

      it("never waits more than the limit for one file's tags: the import goes on and the write is told to stop", async () => {
        setSetting("writeAudioTagsMode", "new");
        IMPORT_TAG_LIMITS.fileTimeoutMs = 80;
        const signals: AbortSignal[] = [];
        writeAudioTags.mockImplementation((_file: string, _info: unknown, options: { signal: AbortSignal }) => {
          signals.push(options.signal);
          return new Promise(() => {});
        });
        const started = Date.now();

        await importOneTrack();

        // Two files, each held up 80 ms and no longer; both tracks are imported.
        expect(Date.now() - started).toBeLessThan(10_000);
        expect(signals).toHaveLength(2);
        expect(signals.every((s) => s.aborted)).toBe(true);
        const tracks = (await db.prepare("SELECT has_file FROM tracks ORDER BY track_number").all()) as any[];
        expect(tracks.map((t) => Number(t.has_file))).toEqual([1, 1]);
      });
    });
  });

  it("takes only the matched file when it sits loose in the downloads root among other downloads", async () => {
    const folder = await insertRootFolder("artist");
    const { artistId, albumId } = await insertArtistAlbum(folder.id);
    // In-process downloaders (HTTP, debrid) save straight into the downloads root itself.
    const anchor = path.join(config.downloadsDir, "01 - Track One.mp3");
    const otherDownload = path.join(config.downloadsDir, "01 - Another Albums Opener.mp3");
    fs.writeFileSync(anchor, "a");
    fs.writeFileSync(otherDownload, "b");
    try {
      const result = await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: anchor, quality: null });

      expect(result.fileCount).toBe(1);
      expect(result.leftInPlace).toBe(1);
      expect(result.destFolder).toBe(path.join(folder.path, "Some Artist", "Some Album"));
      expect(fs.existsSync(otherDownload)).toBe(true);
      expect(notifyManualInteractionRequired).toHaveBeenCalledTimes(1);
      expect(notifyManualInteractionRequired.mock.calls[0][0]).toBe("Some Artist");
    } finally {
      fs.rmSync(anchor, { force: true });
      fs.rmSync(otherDownload, { force: true });
    }
  });

  it("takes only the matched file from a client category folder, but the whole album from the release's own folder", async () => {
    const folder = await insertRootFolder("artist");
    const { artistId, albumId } = await insertArtistAlbum(folder.id);
    const releaseTitle = "Some Artist - Some Album (2020) [MP3]";
    const loose = writeDownloadFile(path.join("music", "01 - Track One.mp3"));
    const otherDownload = writeDownloadFile(path.join("music", "02 - Another Albums Song.mp3"));

    const fromCategory = await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: loose, quality: null, releaseTitle });

    expect(fromCategory.fileCount).toBe(1);
    expect(fs.existsSync(otherDownload)).toBe(true);

    const anchor = writeDownloadFile(path.join("music", "Some.Artist-Some.Album-2020-MP3", "01 - Track One.mp3"));
    writeDownloadFile(path.join("music", "Some.Artist-Some.Album-2020-MP3", "02 - Track Two.mp3"));

    const fromReleaseFolder = await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: anchor, quality: null, releaseTitle });

    expect(fromReleaseFolder.fileCount).toBe(2);
  });

  it("takes every track named for the release from a shared folder, and asks for a manual import of the rest", async () => {
    const folder = await insertRootFolder("artist");
    const { artistId, albumId } = await insertArtistAlbum(folder.id);
    const releaseTitle = "Some Artist - Some Album (2020) [FLAC]";
    // An in-process downloader's flat layout inside a client category folder.
    const anchor = writeDownloadFile(path.join("music", "Some Artist - Some Album - 01 - Track One.flac"));
    const second = writeDownloadFile(path.join("music", "Some Artist - Some Album - 02 - Track Two.flac"));
    const otherAlbum = writeDownloadFile(path.join("music", "Other Artist - Other Album - 01 - Opener.flac"));

    const result = await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: anchor, quality: null, releaseTitle });

    expect(result).toMatchObject({ fileCount: 2, leftInPlace: 1 });
    expect(fs.existsSync(second)).toBe(false);
    expect(fs.existsSync(path.join(result.destFolder, "Some Artist - Some Album - 02 - Track Two.flac"))).toBe(true);
    expect(fs.existsSync(otherAlbum)).toBe(true);
    expect(notifyManualInteractionRequired).toHaveBeenCalledTimes(1);
    expect(notifyManualInteractionRequired.mock.calls[0][1]).toContain("1 other audio file(s)");
  });

  it("raises no manual-import notice once every loose track in a shared folder was the release's own", async () => {
    const folder = await insertRootFolder("artist");
    const { artistId, albumId } = await insertArtistAlbum(folder.id);
    const releaseTitle = "Some Artist - Some Album (2020) [FLAC]";
    const anchor = writeDownloadFile(path.join("music", "Some Artist - Some Album - 01 - Track One.flac"));
    writeDownloadFile(path.join("music", "Some Artist - Some Album - 02 - Track Two.flac"));

    const result = await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: anchor, quality: null, releaseTitle });

    expect(result).toMatchObject({ fileCount: 2, leftInPlace: 0 });
    expect(notifyManualInteractionRequired).not.toHaveBeenCalled();
  });

  it("never sweeps the same artist's other album, or a deluxe edition, out of a shared folder", async () => {
    const folder = await insertRootFolder("artist");
    const { artistId, albumId } = await insertArtistAlbum(folder.id);
    const releaseTitle = "Some Artist - Some Album (2020) [FLAC]";
    const anchor = writeDownloadFile(path.join("music", "Some Artist - Some Album - 01 - Track One.flac"));
    const otherAlbum = writeDownloadFile(path.join("music", "Some Artist - Later Album - 01 - Opener.flac"));
    const deluxe = writeDownloadFile(path.join("music", "Some Artist - Some Album (Deluxe) - 14 - Bonus.flac"));

    const result = await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: anchor, quality: null, releaseTitle });

    expect(result).toMatchObject({ fileCount: 1, leftInPlace: 2 });
    expect(fs.existsSync(otherAlbum)).toBe(true);
    expect(fs.existsSync(deluxe)).toBe(true);
  });

  it("takes the whole album from its own folder named by nothing but a year-like title and a format tag", async () => {
    const folder = await insertRootFolder("artist");
    const artistId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('artist','Taylor Swift','taylor swift',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    const albumId = Number((await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, '1989', 1, 0)").run(artistId)).lastInsertRowid);
    const anchor = writeDownloadFile(path.join("1989 [FLAC]", "01.flac"), "one");
    writeDownloadFile(path.join("1989 [FLAC]", "02.flac"), "two");
    writeDownloadFile(path.join("1989 [FLAC]", "03.flac"), "three");

    const result = await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: anchor, quality: null, releaseTitle: "Taylor Swift - 1989 [FLAC]" });

    expect(result).toMatchObject({ fileCount: 3, leftInPlace: 0 });
    expect(fs.readdirSync(result.destFolder).sort()).toEqual(["01.flac", "02.flac", "03.flac"]);
    expect(notifyManualInteractionRequired).not.toHaveBeenCalled();
  });

  describe("an artist's same-titled albums", () => {
    async function insertQueenAlbums(folderId: number, secondReleaseDate: string | null) {
      const artistId = Number(
        (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('artist','Queen','queen',?,1,0,'missing')`).run(folderId))
          .lastInsertRowid
      );
      const insertAlbum = async (releaseDate: string | null) => {
        const id = Number(
          (await db.prepare("INSERT INTO sub_items (media_item_id, title, release_date, monitored, has_file) VALUES (?, 'Greatest Hits', ?, 1, 0)").run(artistId, releaseDate))
            .lastInsertRowid
        );
        await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, 1, 'Bohemian Rhapsody')").run(id);
        return id;
      };
      return { artistId, first: await insertAlbum("1981-10-26"), second: await insertAlbum(secondReleaseDate) };
    }

    it("puts the later one in a folder named with its year, leaving the earlier one's tracks intact", async () => {
      const folder = await insertRootFolder("artist");
      const { artistId, first, second } = await insertQueenAlbums(folder.id, "1991-10-28");
      const firstAnchor = writeDownloadFile(path.join("Queen - Greatest Hits (1981)", "01 - Bohemian Rhapsody.flac"), "album one");
      const secondAnchor = writeDownloadFile(path.join("Queen - Greatest Hits II (1991)", "01 - Bohemian Rhapsody.flac"), "album two");

      const one = await placeAlbumFiles({ itemId: artistId, subItemId: first, anchorFile: firstAnchor, quality: null });
      const two = await placeAlbumFiles({ itemId: artistId, subItemId: second, anchorFile: secondAnchor, quality: null });

      expect(one.destFolder).toBe(path.join(folder.path, "Queen", "Greatest Hits"));
      expect(two.destFolder).toBe(path.join(folder.path, "Queen", "Greatest Hits (1991)"));
      const firstTrack = (await db.prepare("SELECT file_path FROM tracks WHERE sub_item_id = ?").get(first)) as any;
      const secondTrack = (await db.prepare("SELECT file_path FROM tracks WHERE sub_item_id = ?").get(second)) as any;
      expect(fs.readFileSync(firstTrack.file_path, "utf-8")).toBe("album one");
      expect(fs.readFileSync(secondTrack.file_path, "utf-8")).toBe("album two");

      // Re-importing the later album finds its own year folder again, not the earlier album's.
      const again = writeDownloadFile(path.join("Queen - Greatest Hits II (1991) [24bit]", "01 - Bohemian Rhapsody.flac"), "album two, again");
      const three = await placeAlbumFiles({ itemId: artistId, subItemId: second, anchorFile: again, quality: null });
      expect(three.destFolder).toBe(two.destFolder);
      expect(fs.readFileSync(firstTrack.file_path, "utf-8")).toBe("album one");
    });

    it("refuses the later one when it has no year to tell the folders apart", async () => {
      const folder = await insertRootFolder("artist");
      const { artistId, first, second } = await insertQueenAlbums(folder.id, null);
      const firstAnchor = writeDownloadFile(path.join("Queen - Greatest Hits (1981)", "01 - Bohemian Rhapsody.flac"), "album one");
      const secondAnchor = writeDownloadFile(path.join("Queen - Greatest Hits II", "01 - Bohemian Rhapsody.flac"), "album two");

      const one = await placeAlbumFiles({ itemId: artistId, subItemId: first, anchorFile: firstAnchor, quality: null });
      await expect(placeAlbumFiles({ itemId: artistId, subItemId: second, anchorFile: secondAnchor, quality: null })).rejects.toThrow(ImportSkippedError);

      expect(fs.readFileSync(path.join(one.destFolder, "01 - Bohemian Rhapsody.flac"), "utf-8")).toBe("album one");
      expect(fs.readFileSync(secondAnchor, "utf-8")).toBe("album two");
      const secondRow = (await db.prepare("SELECT has_file FROM sub_items WHERE id = ?").get(second)) as any;
      expect(secondRow.has_file).toBe(0);
    });

    it("moves nothing when one track would land on another album's track file", async () => {
      const folder = await insertRootFolder("artist");
      const { artistId, first, second } = await insertQueenAlbums(folder.id, "1991-10-28");
      // The earlier album's folder isn't recorded on its row, but its track file is there.
      const takenTrack = path.join(folder.path, "Queen", "Greatest Hits", "02 - We Will Rock You.flac");
      fs.mkdirSync(path.dirname(takenTrack), { recursive: true });
      fs.writeFileSync(takenTrack, "album one");
      await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title, has_file, file_path) VALUES (?, 2, 'We Will Rock You', 1, ?)").run(first, takenTrack);
      await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, 2, 'We Will Rock You')").run(second);
      const firstSrc = writeDownloadFile(path.join("GH2", "01 - Bohemian Rhapsody.flac"), "track one");
      writeDownloadFile(path.join("GH2", "02 - We Will Rock You.flac"), "album two");

      await expect(placeAlbumFiles({ itemId: artistId, subItemId: second, anchorFile: firstSrc, quality: null })).rejects.toThrow(ImportSkippedError);

      expect(fs.readFileSync(takenTrack, "utf-8")).toBe("album one");
      expect(fs.existsSync(firstSrc)).toBe(true);
      expect(fs.existsSync(path.join(folder.path, "Queen", "Greatest Hits", "01 - Bohemian Rhapsody.flac"))).toBe(false);
    });
  });

  it("recycles a track's previous file when the re-import brings it in another format", async () => {
    const folder = await insertRootFolder("artist");
    const { artistId, albumId } = await insertArtistAlbum(folder.id);
    const oldTrack = path.join(folder.path, "Some Artist", "Some Album", "01 - Track One.mp3");
    fs.mkdirSync(path.dirname(oldTrack), { recursive: true });
    fs.writeFileSync(oldTrack, "old");
    await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title, has_file, file_path) VALUES (?, 1, 'Track One', 1, ?)").run(albumId, oldTrack);
    const anchor = writeDownloadFile(path.join("Some.Album.2020.FLAC", "01 - Track One.flac"), "new");

    await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: anchor, quality: null });

    const track = (await db.prepare("SELECT * FROM tracks WHERE sub_item_id = ?").get(albumId)) as any;
    expect(track.file_path).toBe(path.join(folder.path, "Some Artist", "Some Album", "01 - Track One.flac"));
    expect(fs.existsSync(oldTrack)).toBe(false);
    expect(await db.prepare("SELECT * FROM recycle_bin WHERE original_path = ?").get(oldTrack)).toBeDefined();
  });

  describe("multi-disc albums in one folder", () => {
    async function insertTracks(albumId: number, titles: string[]) {
      for (const [i, title] of titles.entries()) {
        await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, ?, ?)").run(albumId, i + 1, title);
      }
    }
    async function trackContents(albumId: number): Promise<string[]> {
      const rows = (await db.prepare("SELECT file_path FROM tracks WHERE sub_item_id = ? ORDER BY track_number").all(albumId)) as any[];
      return rows.map((r) => fs.readFileSync(r.file_path, "utf-8"));
    }

    it("maps '1-01'/'2-01' files onto consecutive tracks without moving any over another", async () => {
      const folder = await insertRootFolder("artist");
      const { artistId, albumId } = await insertArtistAlbum(folder.id);
      await insertTracks(albumId, ["Intro", "Song", "Reprise", "Outro"]);
      const anchor = writeDownloadFile(path.join("Some Album (2CD)", "1-01 Intro.flac"), "disc 1 track 1");
      writeDownloadFile(path.join("Some Album (2CD)", "1-02 Song.flac"), "disc 1 track 2");
      writeDownloadFile(path.join("Some Album (2CD)", "2-01 Reprise.flac"), "disc 2 track 1");
      writeDownloadFile(path.join("Some Album (2CD)", "2-02 Outro.flac"), "disc 2 track 2");

      const result = await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: anchor, quality: null });

      expect(result.fileCount).toBe(4);
      expect(fs.readdirSync(result.destFolder).sort()).toEqual(["01 - Intro.flac", "02 - Song.flac", "03 - Reprise.flac", "04 - Outro.flac"]);
      expect(await trackContents(albumId)).toEqual(["disc 1 track 1", "disc 1 track 2", "disc 2 track 1", "disc 2 track 2"]);
    });

    it("reads '101'-style disc and track numbers the same way", async () => {
      const folder = await insertRootFolder("artist");
      const { artistId, albumId } = await insertArtistAlbum(folder.id);
      await insertTracks(albumId, ["Intro", "Song", "Reprise"]);
      const anchor = writeDownloadFile(path.join("Some Album", "101 Intro.flac"), "d1t1");
      writeDownloadFile(path.join("Some Album", "102 Song.flac"), "d1t2");
      writeDownloadFile(path.join("Some Album", "201 Reprise.flac"), "d2t1");

      await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: anchor, quality: null });

      expect(await trackContents(albumId)).toEqual(["d1t1", "d1t2", "d2t1"]);
    });

    it("reads scene-named tracks by their leading number even when the artist's name starts with digits", async () => {
      const folder = await insertRootFolder("artist");
      const { artistId, albumId } = await insertArtistAlbum(folder.id);
      await insertTracks(albumId, ["Intro", "What Up Gangsta", "Patiently Waiting"]);
      const album = "50_Cent-Get_Rich_or_Die_Tryin-2003-GRP";
      const anchor = writeDownloadFile(path.join(album, "01-50_cent-intro.mp3"), "t1");
      writeDownloadFile(path.join(album, "02-50_cent-what_up_gangsta.mp3"), "t2");
      writeDownloadFile(path.join(album, "03-50_cent-patiently_waiting.mp3"), "t3");

      await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: anchor, quality: null });

      expect(await trackContents(albumId)).toEqual(["t1", "t2", "t3"]);
    });

    it("reads a track whose title starts with a number as that track, when the album isn't named disc-track", async () => {
      const folder = await insertRootFolder("artist");
      const { artistId, albumId } = await insertArtistAlbum(folder.id);
      const titles = [...Array.from({ length: 9 }, (_, i) => `Song ${i + 1}`), "21 Guns"];
      await insertTracks(albumId, titles);
      // "10-21 Guns" alone reads like disc 10's track 21.
      const files = titles.map((title, i) => writeDownloadFile(path.join("Some Album", `${String(i + 1).padStart(2, "0")}-${title}.mp3`), `t${i + 1}`));

      await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: files[0], quality: null });

      expect(await trackContents(albumId)).toEqual(titles.map((_, i) => `t${i + 1}`));
    });

    it("gives neither of two files the one track both claim, so neither is renamed over the other", async () => {
      const folder = await insertRootFolder("artist");
      const { artistId, albumId } = await insertArtistAlbum(folder.id);
      await insertTracks(albumId, ["Intro"]);
      const anchor = writeDownloadFile(path.join("Some Album", "01 - Intro.flac"), "studio");
      writeDownloadFile(path.join("Some Album", "01 - Intro (Live).flac"), "live");

      const result = await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: anchor, quality: null });

      expect(result.fileCount).toBe(2);
      expect(fs.readFileSync(path.join(result.destFolder, "01 - Intro.flac"), "utf-8")).toBe("studio");
      expect(fs.readFileSync(path.join(result.destFolder, "01 - Intro (Live).flac"), "utf-8")).toBe("live");
    });

    it("keeps same-named files of different disc folders in their own disc folder", async () => {
      const folder = await insertRootFolder("artist");
      const { artistId, albumId } = await insertArtistAlbum(folder.id);
      const anchor = writeDownloadFile(path.join("Big Album", "CD1", "Intro.flac"), "disc one");
      writeDownloadFile(path.join("Big Album", "CD2", "Intro.flac"), "disc two");

      const result = await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: anchor, quality: null });

      expect(result.fileCount).toBe(2);
      expect(fs.readFileSync(path.join(result.destFolder, "CD1", "Intro.flac"), "utf-8")).toBe("disc one");
      expect(fs.readFileSync(path.join(result.destFolder, "CD2", "Intro.flac"), "utf-8")).toBe("disc two");
    });
  });

  it("places a manually picked track into its album's folder on its own, matched to its track", async () => {
    const folder = await insertRootFolder("artist");
    const { artistId, albumId } = await insertArtistAlbum(folder.id);
    await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, 1, 'Track One')").run(albumId);
    await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, 2, 'Track Two')").run(albumId);
    const picked = writeDownloadFile(path.join("Some.Album.2020", "01 - Track One.mp3"), "one");
    const notPicked = writeDownloadFile(path.join("Some.Album.2020", "02 - Track Two.mp3"), "two");

    const result = await placeFile({ itemId: artistId, episodeId: null, subItemId: albumId, sourceFile: picked, quality: null });

    const albumFolder = path.join(folder.path, "Some Artist", "Some Album");
    expect(result.destPath).toBe(path.join(albumFolder, "01 - Track One.mp3"));
    expect(fs.existsSync(notPicked)).toBe(true);
    const tracks = (await db.prepare("SELECT track_number, has_file FROM tracks WHERE sub_item_id = ? ORDER BY track_number").all(albumId)) as any[];
    expect(tracks.map((t) => Number(t.has_file))).toEqual([1, 0]);
    const album = (await db.prepare("SELECT has_file, file_path FROM sub_items WHERE id = ?").get(albumId)) as any;
    expect(album).toMatchObject({ has_file: 1, file_path: albumFolder });
    const artist = (await db.prepare("SELECT has_file FROM media_items WHERE id = ?").get(artistId)) as any;
    expect(Number(artist.has_file)).toBe(1);
    expect(notifyManualInteractionRequired).not.toHaveBeenCalled();
  });

  it("matches a track picked by hand out of a category folder holding other albums' tracks", async () => {
    const folder = await insertRootFolder("artist");
    const artistId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('artist','Adele','adele',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    const albumId = Number(
      (await db.prepare("INSERT INTO sub_items (media_item_id, title, release_date, monitored, has_file) VALUES (?, '25', '2015-11-20', 1, 0)").run(artistId)).lastInsertRowid
    );
    await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, 1, 'Hello')").run(albumId);
    await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, 2, 'Send My Love')").run(albumId);
    const picked = writeDownloadFile(path.join("music", "01 - Hello.flac"), "hello");
    const otherAlbum = writeDownloadFile(path.join("music", "01 - Other Band Intro.flac"), "other band");

    const result = await placeFile({ itemId: artistId, episodeId: null, subItemId: albumId, sourceFile: picked, quality: "FLAC" });

    expect(result.destPath).toBe(path.join(folder.path, "Adele", "25", "01 - Hello.flac"));
    const tracks = (await db.prepare("SELECT has_file, file_path FROM tracks WHERE sub_item_id = ? ORDER BY track_number").all(albumId)) as any[];
    expect(tracks.map((t) => [Number(t.has_file), t.file_path])).toEqual([
      [1, result.destPath],
      [0, null],
    ]);
    expect(fs.readFileSync(otherAlbum, "utf-8")).toBe("other band");
  });

  describe("a two-disc album picked by hand, one disc folder at a time", () => {
    const albumDir = "AM (2013) [2CD]";
    async function insertTwoDiscAlbum(folderId: number): Promise<{ artistId: number; albumId: number; albumFolder: string }> {
      const artistId = Number(
        (
          await db
            .prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('artist','Arctic Monkeys','arctic monkeys',?,1,0,'missing')`)
            .run(folderId)
        ).lastInsertRowid
      );
      const albumId = Number(
        (await db.prepare("INSERT INTO sub_items (media_item_id, title, release_date, monitored, has_file) VALUES (?, 'AM', '2013-09-09', 1, 0)").run(artistId)).lastInsertRowid
      );
      for (const [i, title] of ["Do I Wanna Know", "R U Mine", "Bonus One", "Bonus Two"].entries()) {
        await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, ?, ?)").run(albumId, i + 1, title);
      }
      const root = (await db.prepare("SELECT path FROM root_folders WHERE id = ?").get(folderId)) as { path: string };
      return { artistId, albumId, albumFolder: path.join(root.path, "Arctic Monkeys", "AM") };
    }
    function writeDiscs(): { cd1: string[]; cd2: string[] } {
      return {
        cd1: [
          writeDownloadFile(path.join(albumDir, "CD1", "01 - Do I Wanna Know.flac"), "disc 1 track 1"),
          writeDownloadFile(path.join(albumDir, "CD1", "02 - R U Mine.flac"), "disc 1 track 2"),
        ],
        cd2: [
          writeDownloadFile(path.join(albumDir, "CD2", "01 - Bonus One.flac"), "disc 2 track 1"),
          writeDownloadFile(path.join(albumDir, "CD2", "02 - Bonus Two.flac"), "disc 2 track 2"),
        ],
      };
    }
    async function importBatches(artistId: number, albumId: number, batches: string[][]): Promise<void> {
      for (const batch of batches) {
        const batchClaims = new Set<string>();
        for (const sourceFile of batch) await placeFile({ itemId: artistId, episodeId: null, subItemId: albumId, sourceFile, quality: "FLAC", batchClaims });
      }
    }
    async function trackFiles(albumId: number): Promise<[number, string | null][]> {
      const rows = (await db.prepare("SELECT has_file, file_path FROM tracks WHERE sub_item_id = ? ORDER BY track_number").all(albumId)) as any[];
      return rows.map((r) => [Number(r.has_file), r.file_path]);
    }

    it("matches a pick from the second disc folder after the first disc's files, even with the album folder not named for the artist", async () => {
      const folder = await insertRootFolder("artist");
      const { artistId, albumId, albumFolder } = await insertTwoDiscAlbum(folder.id);
      const { cd2 } = writeDiscs();

      const result = await placeFile({ itemId: artistId, episodeId: null, subItemId: albumId, sourceFile: cd2[0], quality: "FLAC" });

      expect(result.destPath).toBe(path.join(albumFolder, "03 - Bonus One.flac"));
      expect(await trackFiles(albumId)).toEqual([
        [0, null],
        [0, null],
        [1, result.destPath],
        [0, null],
      ]);
    });

    it("matches every track when the second disc is picked while the first is still in the download", async () => {
      const folder = await insertRootFolder("artist");
      const { artistId, albumId, albumFolder } = await insertTwoDiscAlbum(folder.id);
      const { cd1, cd2 } = writeDiscs();

      await importBatches(artistId, albumId, [cd2, cd1]);

      const names = ["01 - Do I Wanna Know.flac", "02 - R U Mine.flac", "03 - Bonus One.flac", "04 - Bonus Two.flac"];
      expect(await trackFiles(albumId)).toEqual(names.map((name) => [1, path.join(albumFolder, name)]));
      expect(names.map((name) => fs.readFileSync(path.join(albumFolder, name), "utf-8"))).toEqual([
        "disc 1 track 1",
        "disc 1 track 2",
        "disc 2 track 1",
        "disc 2 track 2",
      ]);
    });

    it("never puts the second disc on the first disc's tracks once the first disc's folder was emptied by an earlier pick", async () => {
      const folder = await insertRootFolder("artist");
      const { artistId, albumId, albumFolder } = await insertTwoDiscAlbum(folder.id);
      const { cd1, cd2 } = writeDiscs();

      await importBatches(artistId, albumId, [cd1, cd2]);

      expect(fs.readFileSync(path.join(albumFolder, "01 - Do I Wanna Know.flac"), "utf-8")).toBe("disc 1 track 1");
      expect(fs.readFileSync(path.join(albumFolder, "02 - R U Mine.flac"), "utf-8")).toBe("disc 1 track 2");
      // Nothing left to count disc 1's tracks from: disc 2's files keep their names and disc folder.
      expect(fs.readFileSync(path.join(albumFolder, "CD2", "01 - Bonus One.flac"), "utf-8")).toBe("disc 2 track 1");
      expect(fs.readFileSync(path.join(albumFolder, "CD2", "02 - Bonus Two.flac"), "utf-8")).toBe("disc 2 track 2");
      expect(await trackFiles(albumId)).toEqual([
        [1, path.join(albumFolder, "01 - Do I Wanna Know.flac")],
        [1, path.join(albumFolder, "02 - R U Mine.flac")],
        [0, null],
        [0, null],
      ]);
    });

    it("never puts the second disc on the first disc's tracks when disc 1's folder is deleted outright, not merely emptied", async () => {
      const folder = await insertRootFolder("artist");
      const { artistId, albumId, albumFolder } = await insertTwoDiscAlbum(folder.id);
      const { cd1, cd2 } = writeDiscs();

      await importBatches(artistId, albumId, [cd1]);
      // Disc 1's folder is gone from disk entirely (e.g. cleaned up by the download client) —
      // unlike the "emptied" case above, fs.readdirSync(albumSourceDir) won't list it at all.
      fs.rmSync(path.dirname(cd1[0]), { recursive: true, force: true });

      const result = await placeFile({ itemId: artistId, episodeId: null, subItemId: albumId, sourceFile: cd2[0], quality: "FLAC" });

      expect(fs.readFileSync(path.join(albumFolder, "01 - Do I Wanna Know.flac"), "utf-8")).toBe("disc 1 track 1");
      expect(fs.readFileSync(path.join(albumFolder, "02 - R U Mine.flac"), "utf-8")).toBe("disc 1 track 2");
      // Nothing left on disk to count disc 1's tracks from, so disc 2's pick is refused as track 3
      // ("Bonus One") and instead kept unmatched in its own disc folder, rather than silently
      // landing on — and colliding with — disc 1's already-imported track 1.
      expect(result.destPath).toBe(path.join(albumFolder, "CD2", "01 - Bonus One.flac"));
      expect(fs.readFileSync(result.destPath, "utf-8")).toBe("disc 2 track 1");
      expect(await trackFiles(albumId)).toEqual([
        [1, path.join(albumFolder, "01 - Do I Wanna Know.flac")],
        [1, path.join(albumFolder, "02 - R U Mine.flac")],
        [0, null],
        [0, null],
      ]);
    });

    it("refuses a pick whose destination already holds a file rather than overwriting it", async () => {
      const folder = await insertRootFolder("artist");
      const { artistId, albumId, albumFolder } = await insertTwoDiscAlbum(folder.id);
      const { cd2 } = writeDiscs();
      // Track 3 already has its file; disc 2's "01" is counted onto it from disc 1's two files.
      const existing = path.join(albumFolder, "03 - Bonus One.flac");
      fs.mkdirSync(albumFolder, { recursive: true });
      fs.writeFileSync(existing, "library copy");
      await db.prepare("UPDATE tracks SET has_file = 1, file_path = ? WHERE sub_item_id = ? AND track_number = 3").run(existing, albumId);
      await db.prepare("UPDATE sub_items SET has_file = 1, file_path = ? WHERE id = ?").run(albumFolder, albumId);

      await expect(placeFile({ itemId: artistId, episodeId: null, subItemId: albumId, sourceFile: cd2[0], quality: "FLAC" })).rejects.toThrow(/already exists/);

      expect(fs.readFileSync(existing, "utf-8")).toBe("library copy");
      expect(fs.readFileSync(cd2[0], "utf-8")).toBe("disc 2 track 1");
    });
  });

  it("replaces a single-file audiobook found loose in the root folder with an imported download of it", async () => {
    const folder = await insertRootFolder("audiobook");
    const authorId = Number(
      (
        await db
          .prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('audiobook','Frank Herbert','frank herbert',?,1,1,'downloaded')`)
          .run(folder.id)
      ).lastInsertRowid
    );
    const loose = path.join(folder.path, "Dune.m4b");
    fs.writeFileSync(loose, "old loose copy");
    const bookId = Number(
      (await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, file_path) VALUES (?, 'Dune', 1, 1, ?)").run(authorId, loose)).lastInsertRowid
    );
    await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title, has_file, file_path) VALUES (?, 1, 'Dune', 1, ?)").run(bookId, loose);
    const release = "Frank Herbert - Dune (Unabridged) [M4B]";
    const anchor = writeDownloadFile(path.join(release, "Dune.m4b"), "new download");

    const result = await placeAlbumFiles({ itemId: authorId, subItemId: bookId, anchorFile: anchor, quality: null, releaseTitle: release });

    const bookFolder = path.join(folder.path, "Frank Herbert", "Dune");
    expect(result.anchorDest).toBe(path.join(bookFolder, "Dune.m4b"));
    const tracks = (await db.prepare("SELECT has_file, file_path FROM tracks WHERE sub_item_id = ?").all(bookId)) as any[];
    expect(tracks.map((t) => [Number(t.has_file), t.file_path])).toEqual([[1, result.anchorDest]]);
    const book = (await db.prepare("SELECT has_file, file_path FROM sub_items WHERE id = ?").get(bookId)) as any;
    expect(book).toMatchObject({ has_file: 1, file_path: bookFolder });
    expect(fs.existsSync(loose)).toBe(false);
    expect(await db.prepare("SELECT * FROM recycle_bin WHERE original_path = ?").get(loose)).toBeDefined();
    expect(fs.readFileSync(result.anchorDest!, "utf-8")).toBe("new download");
  });

  describe("a hand-picked file named like one already in the library", () => {
    it("replaces a single-file audiobook's own file, recycling the old copy", async () => {
      const folder = await insertRootFolder("audiobook");
      const authorId = Number(
        (
          await db
            .prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('audiobook','Frank Herbert','frank herbert',?,1,1,'downloaded')`)
            .run(folder.id)
        ).lastInsertRowid
      );
      const bookFolder = path.join(folder.path, "Frank Herbert", "Dune");
      const existing = path.join(bookFolder, "Dune.m4b");
      fs.mkdirSync(bookFolder, { recursive: true });
      fs.writeFileSync(existing, "old copy");
      const bookId = Number(
        (await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, file_path) VALUES (?, 'Dune', 1, 1, ?)").run(authorId, bookFolder)).lastInsertRowid
      );
      await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title, has_file, file_path) VALUES (?, 1, 'Dune', 1, ?)").run(bookId, existing);
      const picked = writeDownloadFile(path.join("Frank Herbert - Dune (Unabridged) [M4B]", "Dune.m4b"), "new copy");

      const result = await placeFile({ itemId: authorId, episodeId: null, subItemId: bookId, sourceFile: picked, quality: null });

      expect(result.destPath).toBe(existing);
      expect(fs.readFileSync(existing, "utf-8")).toBe("new copy");
      const recycled = (await db.prepare("SELECT recycle_path FROM recycle_bin WHERE original_path = ?").get(existing)) as any;
      expect(fs.readFileSync(recycled.recycle_path, "utf-8")).toBe("old copy");
      const tracks = (await db.prepare("SELECT has_file, file_path FROM tracks WHERE sub_item_id = ?").all(bookId)) as any[];
      expect(tracks.map((t) => [Number(t.has_file), t.file_path])).toEqual([[1, existing]]);
    });

    it("replaces the file of the track it matches by its own number, recycling the old copy", async () => {
      const folder = await insertRootFolder("artist");
      const { artistId, albumId } = await insertArtistAlbum(folder.id);
      const existing = path.join(folder.path, "Some Artist", "Some Album", "01 - Rolling in the Deep.mp3");
      fs.mkdirSync(path.dirname(existing), { recursive: true });
      fs.writeFileSync(existing, "old copy");
      await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title, has_file, file_path) VALUES (?, 1, 'Rolling in the Deep', 1, ?)").run(albumId, existing);
      await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, 2, 'Rumour Has It')").run(albumId);
      const picked = writeDownloadFile(path.join("Some.Artist-Some.Album-2011-MP3", "01 - Rolling in the Deep.mp3"), "new copy");

      const result = await placeFile({ itemId: artistId, episodeId: null, subItemId: albumId, sourceFile: picked, quality: null });

      expect(result.destPath).toBe(existing);
      expect(fs.readFileSync(existing, "utf-8")).toBe("new copy");
      const recycled = (await db.prepare("SELECT recycle_path FROM recycle_bin WHERE original_path = ?").get(existing)) as any;
      expect(fs.readFileSync(recycled.recycle_path, "utf-8")).toBe("old copy");
      const track = (await db.prepare("SELECT has_file, file_path FROM tracks WHERE sub_item_id = ? AND track_number = 1").get(albumId)) as any;
      expect([Number(track.has_file), track.file_path]).toEqual([1, existing]);
    });

    it("refuses a file whose title merely starts with a number, rather than replace that track's file", async () => {
      const folder = await insertRootFolder("artist");
      const { artistId, albumId } = await insertArtistAlbum(folder.id);
      const existing = path.join(folder.path, "Some Artist", "Some Album", "07 - Song Seven.flac");
      fs.mkdirSync(path.dirname(existing), { recursive: true });
      fs.writeFileSync(existing, "library copy");
      for (let n = 1; n <= 9; n++) {
        await db
          .prepare("INSERT INTO tracks (sub_item_id, track_number, title, has_file, file_path) VALUES (?, ?, ?, ?, ?)")
          .run(albumId, n, n === 7 ? "Song Seven" : `Other Song ${n}`, n === 7 ? 1 : 0, n === 7 ? existing : null);
      }
      const picked = writeDownloadFile(path.join("Ariana Grande - 7 rings (Single)", "7 rings.flac"), "a single");

      await expect(placeFile({ itemId: artistId, episodeId: null, subItemId: albumId, sourceFile: picked, quality: null })).rejects.toThrow(/already exists/);

      expect(fs.readFileSync(existing, "utf-8")).toBe("library copy");
      expect(fs.readFileSync(picked, "utf-8")).toBe("a single");
      expect(await db.prepare("SELECT * FROM recycle_bin").all()).toEqual([]);
    });

    it("leaves both the library file and the download as they were when the new copy can't be completed", async () => {
      const folder = await insertRootFolder("audiobook");
      const authorId = Number(
        (
          await db
            .prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('audiobook','Frank Herbert','frank herbert',?,1,1,'downloaded')`)
            .run(folder.id)
        ).lastInsertRowid
      );
      const bookFolder = path.join(folder.path, "Frank Herbert", "Dune");
      const existing = path.join(bookFolder, "Dune.m4b");
      fs.mkdirSync(bookFolder, { recursive: true });
      fs.writeFileSync(existing, "old copy");
      const bookId = Number(
        (await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, file_path) VALUES (?, 'Dune', 1, 1, ?)").run(authorId, bookFolder)).lastInsertRowid
      );
      await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title, has_file, file_path) VALUES (?, 1, 'Dune', 1, ?)").run(bookId, existing);
      const picked = writeDownloadFile(path.join("Frank Herbert - Dune (Unabridged) [M4B]", "Dune.m4b"), "new copy");
      // Another filesystem, and the disk fills up part-way through the copy.
      const link = vi.spyOn(fs, "linkSync").mockImplementation(() => {
        throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
      });
      const copy = vi.spyOn(fsp, "copyFile").mockRejectedValue(Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }));
      try {
        await expect(placeFile({ itemId: authorId, episodeId: null, subItemId: bookId, sourceFile: picked, quality: null })).rejects.toThrow(/ENOSPC/);
      } finally {
        link.mockRestore();
        copy.mockRestore();
      }

      expect(fs.readFileSync(existing, "utf-8")).toBe("old copy");
      expect(fs.readdirSync(bookFolder)).toEqual(["Dune.m4b"]);
      expect(fs.readFileSync(picked, "utf-8")).toBe("new copy");
      expect(await db.prepare("SELECT * FROM recycle_bin").all()).toEqual([]);
      const tracks = (await db.prepare("SELECT has_file, file_path FROM tracks WHERE sub_item_id = ?").all(bookId)) as any[];
      expect(tracks.map((t) => [Number(t.has_file), t.file_path])).toEqual([[1, existing]]);
    });

    it("refuses an unmatched file whose name is another track's file", async () => {
      const folder = await insertRootFolder("artist");
      const { artistId, albumId } = await insertArtistAlbum(folder.id);
      const existing = path.join(folder.path, "Some Artist", "Some Album", "Hidden Track.flac");
      fs.mkdirSync(path.dirname(existing), { recursive: true });
      fs.writeFileSync(existing, "library copy");
      await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, 1, 'Intro')").run(albumId);
      await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title, has_file, file_path) VALUES (?, 2, 'Hidden Track', 1, ?)").run(albumId, existing);
      const picked = writeDownloadFile(path.join("Some Album", "Hidden Track.flac"), "another file");

      await expect(placeFile({ itemId: artistId, episodeId: null, subItemId: albumId, sourceFile: picked, quality: null })).rejects.toThrow(/already exists/);

      expect(fs.readFileSync(existing, "utf-8")).toBe("library copy");
      expect(fs.readFileSync(picked, "utf-8")).toBe("another file");
      expect(await db.prepare("SELECT * FROM recycle_bin").all()).toEqual([]);
    });
  });

  it("records a manual import of an album's tracks, one call per track, as one import of the album", async () => {
    const { findRepeatedImports, clearRepeatedImportsCache } = await import("../src/services/duplicates.js");
    clearRepeatedImportsCache();
    const folder = await insertRootFolder("artist");
    const { artistId, albumId } = await insertArtistAlbum(folder.id);
    const names = ["01 - Track One.mp3", "02 - Track Two.mp3", "03 - Track Three.mp3"];
    for (const [i, name] of names.entries()) {
      await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, ?, ?)").run(albumId, i + 1, name.slice(5, -4));
    }
    const files = names.map((name) => writeDownloadFile(path.join("Some.Album.2020", name)));

    // Unbatched, as the manual-import endpoints call it today, then as one batch.
    for (const sourceFile of files) await placeFile({ itemId: artistId, episodeId: null, subItemId: albumId, sourceFile, quality: "MP3-320" });

    let history = (await db.prepare("SELECT data FROM history WHERE media_item_id = ? AND event_type = 'imported'").all(artistId)) as any[];
    expect(history).toHaveLength(1);
    expect(notifyImported).toHaveBeenCalledTimes(1);
    expect(await findRepeatedImports()).toEqual([]);

    const flacs = names.map((name) => writeDownloadFile(path.join("Some.Album.2020.FLAC", name.replace(".mp3", ".flac"))));
    const batchClaims = new Set<string>();
    for (const sourceFile of flacs) await placeFile({ itemId: artistId, episodeId: null, subItemId: albumId, sourceFile, quality: "FLAC", batchClaims });

    history = (await db.prepare("SELECT data FROM history WHERE media_item_id = ? AND event_type = 'imported' ORDER BY id").all(artistId)) as any[];
    expect(history.map((h) => JSON.parse(h.data).quality)).toEqual(["MP3-320", "FLAC"]);
    expect(notifyImported).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// placeSeasonPackFiles
// ---------------------------------------------------------------------------

describe("placeSeasonPackFiles", () => {
  it("imports every file it can match to a known episode of the season, leaving unmatched ones in place", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Show','show',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    const ep1 = Number((await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,1,'Ep1',1,0)`).run(showId)).lastInsertRowid);
    const ep2 = Number((await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,2,'Ep2',1,0)`).run(showId)).lastInsertRowid);
    const anchor = writeDownloadFile(path.join("Show.S01.PACK", "Show.S01E01.mkv"));
    writeDownloadFile(path.join("Show.S01.PACK", "Show.S01E02.mkv"));
    writeDownloadFile(path.join("Show.S01.PACK", "Show.S01E99.mkv")); // no matching episode

    const result = await placeSeasonPackFiles({ itemId: showId, seasonNumber: 1, anchorFile: anchor, quality: null });

    expect(result.episodeCount).toBe(2);
    const [row1, row2] = (await Promise.all([
      db.prepare("SELECT * FROM episodes WHERE id = ?").get(ep1),
      db.prepare("SELECT * FROM episodes WHERE id = ?").get(ep2),
    ])) as any[];
    expect(row1.has_file).toBe(1);
    expect(row2.has_file).toBe(1);
    // The unmatched E99 file was never moved.
    expect(fs.existsSync(path.join(downloadsDir, "Show.S01.PACK", "Show.S01E99.mkv"))).toBe(true);
  });

  it("writes a single multi-episode file in the pack to every episode row it covers", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Show','show',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    const ep1 = Number((await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,1,'Ep1',1,0)`).run(showId)).lastInsertRowid);
    const ep2 = Number((await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,2,'Ep2',1,0)`).run(showId)).lastInsertRowid);
    const ep3 = Number((await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,3,'Ep3',1,0)`).run(showId)).lastInsertRowid);
    const anchor = writeDownloadFile(path.join("Show.S01.PACK", "Show.S01E01-E02.mkv"));
    writeDownloadFile(path.join("Show.S01.PACK", "Show.S01E03.mkv"));

    const result = await placeSeasonPackFiles({ itemId: showId, seasonNumber: 1, anchorFile: anchor, quality: null });

    expect(result.episodeCount).toBe(3);
    const [row1, row2, row3] = (await Promise.all([
      db.prepare("SELECT * FROM episodes WHERE id = ?").get(ep1),
      db.prepare("SELECT * FROM episodes WHERE id = ?").get(ep2),
      db.prepare("SELECT * FROM episodes WHERE id = ?").get(ep3),
    ])) as any[];
    expect(row1.has_file).toBe(1);
    expect(row2.has_file).toBe(1);
    expect(row3.has_file).toBe(1);
    // Episodes 1 and 2 came from the same physical multi-episode file, so they share a path.
    expect(row1.file_path).toBe(row2.file_path);
    expect(row1.file_path).not.toBe(row3.file_path);
    const history = (await db.prepare("SELECT * FROM history WHERE media_item_id = ? ORDER BY id").all(showId)) as any[];
    expect(history).toHaveLength(3);
  });

  it("throws ImportSkippedError when not a single file in the pack matches a known episode", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Show','show',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,1,'Ep1',1,0)`).run(showId);
    const anchor = writeDownloadFile(path.join("Show.S01.PACK", "Show.S01E99.mkv"));

    await expect(placeSeasonPackFiles({ itemId: showId, seasonNumber: 1, anchorFile: anchor, quality: null })).rejects.toThrow(ImportSkippedError);
  });

  async function insertShowWithEpisodes(folderId: number, episodeNumbers: number[]): Promise<{ showId: number; epIds: number[] }> {
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Show','show',?,1,0,'missing')`).run(folderId))
        .lastInsertRowid
    );
    const epIds: number[] = [];
    for (const n of episodeNumbers) {
      epIds.push(
        Number(
          (await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,?,?,1,0)`).run(showId, n, `Ep${n}`))
            .lastInsertRowid
        )
      );
    }
    return { showId, epIds };
  }

  it("imports only this series' files from a pack left loose among other downloads", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epIds } = await insertShowWithEpisodes(folder.id, [1, 2, 3]);
    // Loose in a folder shared with other downloads (a client category folder, or the downloads root).
    const anchor = writeDownloadFile("Show.S01E01.1080p.mkv");
    writeDownloadFile("Show.S01E02.1080p.mkv");
    const otherShow = writeDownloadFile("Other.Program.S01E03.1080p.mkv");

    const result = await placeSeasonPackFiles({ itemId: showId, seasonNumber: 1, anchorFile: anchor, quality: null, releaseTitle: "Show.S01.1080p.WEB-DL" });

    expect(result.episodeCount).toBe(2);
    expect(fs.existsSync(otherShow)).toBe(true);
    const ep3 = (await db.prepare("SELECT * FROM episodes WHERE id = ?").get(epIds[2])) as any;
    expect(ep3.has_file).toBe(0);
  });

  it("does not take a parent show's loose episode for a spin-off's pack", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epIds } = await insertShowWithEpisodes(folder.id, [1, 2, 3]);
    const anchor = writeDownloadFile("Star.Trek.Discovery.S01E01.1080p.mkv");
    writeDownloadFile("Star.Trek.Discovery.S01E02.1080p.mkv");
    const parentShow = writeDownloadFile("Star.Trek.S01E03.1080p.mkv");

    const result = await placeSeasonPackFiles({
      itemId: showId,
      seasonNumber: 1,
      anchorFile: anchor,
      quality: null,
      releaseTitle: "Star.Trek.Discovery.S01.1080p.WEB-DL",
    });

    expect(result).toMatchObject({ episodeCount: 2, leftInPlace: 1 });
    expect(fs.existsSync(parentShow)).toBe(true);
    const ep3 = (await db.prepare("SELECT * FROM episodes WHERE id = ?").get(epIds[2])) as any;
    expect(ep3.has_file).toBe(0);
  });

  it("takes a loose pack's episodes when its release title names the season in words", async () => {
    const folder = await insertRootFolder("series");
    const { showId } = await insertShowWithEpisodes(folder.id, [1, 2]);
    const anchor = writeDownloadFile(path.join("tv", "Show.S01E01.1080p.mkv"));
    const second = writeDownloadFile(path.join("tv", "Show.S01E02.1080p.mkv"));

    const result = await placeSeasonPackFiles({
      itemId: showId,
      seasonNumber: 1,
      anchorFile: anchor,
      quality: null,
      releaseTitle: "Show Season 1 Complete 1080p WEB-DL",
    });

    expect(result).toMatchObject({ episodeCount: 2, leftInPlace: 0 });
    expect(fs.existsSync(second)).toBe(false);
  });

  it("counts this season's unknown episodes and other seasons' files as unmatched, not extras or specials", async () => {
    const folder = await insertRootFolder("series");
    const { showId } = await insertShowWithEpisodes(folder.id, [1, 2, 3]);
    const pack = "Show.S01.1080p.BluRay-GRP";
    const anchor = writeDownloadFile(path.join(pack, "Show.S01E01.mkv"));
    writeDownloadFile(path.join(pack, "Show.S01E02.mkv"));
    const extra = writeDownloadFile(path.join(pack, "Featurettes", "Making.Of.mkv"));
    writeDownloadFile(path.join(pack, "Extras", "Show.NCOP.mkv"));
    writeDownloadFile(path.join(pack, "Show.S00E01.Special.mkv"));
    writeDownloadFile(path.join(pack, "Show.S02E01.mkv"));

    const clean = await placeSeasonPackFiles({ itemId: showId, seasonNumber: 1, anchorFile: anchor, quality: null, releaseTitle: pack });

    // S02E01 is another season's episode: left in place and counted, so the download's data is kept.
    expect(clean).toMatchObject({ episodeCount: 2, unmatchedCount: 1, leftInPlace: 0 });
    expect(fs.existsSync(extra)).toBe(true);

    const nextAnchor = writeDownloadFile(path.join("Show.S01.REPACK", "Show.S01E03.mkv"));
    writeDownloadFile(path.join("Show.S01.REPACK", "Show.S01E07.mkv"));

    const withUnknown = await placeSeasonPackFiles({ itemId: showId, seasonNumber: 1, anchorFile: nextAnchor, quality: null, releaseTitle: "Show.S01.REPACK" });

    expect(withUnknown.unmatchedCount).toBe(1);
  });

  it("imports every episode of a pack laid out as per-episode folders, skipping samples", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epIds } = await insertShowWithEpisodes(folder.id, [1, 2]);
    const pack = "Show.S01.1080p.BluRay-GRP";
    // Each episode in its own folder, and archive extraction adds one more level.
    const anchor = writeDownloadFile(path.join(pack, "Show.S01E01.1080p.BluRay-GRP", "show.s01e01", "show.s01e01.mkv"), "episode one");
    writeDownloadFile(path.join(pack, "Show.S01E02.1080p.BluRay-GRP", "show.s01e02", "show.s01e02.mkv"), "episode two");
    const sample = writeDownloadFile(path.join(pack, "Show.S01E01.1080p.BluRay-GRP", "Sample", "show.s01e01.sample.mkv"), "sample");

    const result = await placeSeasonPackFiles({ itemId: showId, seasonNumber: 1, anchorFile: anchor, quality: null, releaseTitle: pack });

    expect(result).toMatchObject({ episodeCount: 2, unmatchedCount: 0 });
    const [row1, row2] = (await Promise.all([
      db.prepare("SELECT * FROM episodes WHERE id = ?").get(epIds[0]),
      db.prepare("SELECT * FROM episodes WHERE id = ?").get(epIds[1]),
    ])) as any[];
    expect(fs.readFileSync(row1.file_path, "utf-8")).toBe("episode one");
    expect(fs.readFileSync(row2.file_path, "utf-8")).toBe("episode two");
    expect(fs.existsSync(sample)).toBe(true);
  });

  it("imports a pack's episode titled with the word 'sample' along with the rest, but not the pack's samples", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epIds } = await insertShowWithEpisodes(folder.id, [1, 2]);
    const pack = "Show.S01.1080p.WEB-DL";
    const anchor = writeDownloadFile(path.join(pack, "Show.S01E01.Pilot.1080p.WEB-DL.mkv"), "episode one of the pack");
    writeDownloadFile(path.join(pack, "Show.S01E02.The.Sample.1080p.WEB-DL.mkv"), "episode two of the pack");
    const cut = writeDownloadFile(path.join(pack, "Show.S01E01.1080p.WEB-DL-sample.mkv"), "cut");
    const sample = writeDownloadFile(path.join(pack, "Sample", "show.s01e02.sample.mkv"), "a sample, larger than the episodes here");

    const result = await placeSeasonPackFiles({ itemId: showId, seasonNumber: 1, anchorFile: anchor, quality: null, releaseTitle: pack, downloadPath: path.join(downloadsDir, pack) });

    expect(result).toMatchObject({ episodeCount: 2, unmatchedCount: 0 });
    const [row1, row2] = (await Promise.all([
      db.prepare("SELECT * FROM episodes WHERE id = ?").get(epIds[0]),
      db.prepare("SELECT * FROM episodes WHERE id = ?").get(epIds[1]),
    ])) as any[];
    expect(fs.readFileSync(row1.file_path, "utf-8")).toBe("episode one of the pack");
    expect(fs.readFileSync(row2.file_path, "utf-8")).toBe("episode two of the pack");
    expect(fs.existsSync(cut) && fs.existsSync(sample)).toBe(true);
  });

  it("collects the pack from the client-reported download folder even when its name doesn't carry the season", async () => {
    const folder = await insertRootFolder("series");
    const { showId } = await insertShowWithEpisodes(folder.id, [1, 2]);
    const pack = path.join("tv", "Show.Complete.First.Season.1080p");
    const anchor = writeDownloadFile(path.join(pack, "Episode.One", "Show.S01E01.mkv"));
    writeDownloadFile(path.join(pack, "Episode.Two", "Show.S01E02.mkv"));

    const result = await placeSeasonPackFiles({
      itemId: showId,
      seasonNumber: 1,
      anchorFile: anchor,
      quality: null,
      releaseTitle: "Show.Complete.First.Season.1080p",
      downloadPath: path.join(downloadsDir, pack),
    });

    expect(result.episodeCount).toBe(2);
  });

  describe("files not named SxxEyy", () => {
    /** `seasons` maps a season number to its episode count; `airDates` sets episodes' air dates by "SxE". */
    async function insertShow(type: string, folderId: number, seasons: Record<number, number>, airDates: Record<string, string> = {}) {
      const showId = Number(
        (
          await db
            .prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES (?,'Show','show',?,1,0,'missing')`)
            .run(type, folderId)
        ).lastInsertRowid
      );
      const ids: Record<string, number> = {};
      for (const [season, count] of Object.entries(seasons)) {
        for (let n = 1; n <= count; n++) {
          ids[`${season}x${n}`] = Number(
            (
              await db
                .prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, air_date, monitored, has_file) VALUES (?,?,?,?,?,1,0)`)
                .run(showId, Number(season), n, `Ep${n}`, airDates[`${season}x${n}`] ?? null)
            ).lastInsertRowid
          );
        }
      }
      return { showId, ids };
    }
    async function fileOf(episodeId: number): Promise<string | null> {
      const row = (await db.prepare("SELECT has_file, file_path FROM episodes WHERE id = ?").get(episodeId)) as any;
      return Number(row.has_file) ? fs.readFileSync(row.file_path, "utf-8") : null;
    }

    it("maps an anime batch's absolute numbers onto the season's episodes", async () => {
      const folder = await insertRootFolder("anime");
      const { showId, ids } = await insertShow("anime", folder.id, { 1: 12, 2: 3 });
      const pack = "[Grp] Show S2 [1080p]";
      const anchor = writeDownloadFile(path.join(pack, "[Grp] Show - 13.mkv"), "abs 13");
      writeDownloadFile(path.join(pack, "[Grp] Show - 14.mkv"), "abs 14");
      writeDownloadFile(path.join(pack, "[Grp] Show - 15.mkv"), "abs 15");

      const result = await placeSeasonPackFiles({ itemId: showId, seasonNumber: 2, anchorFile: anchor, quality: null, releaseTitle: pack });

      expect(result).toMatchObject({ episodeCount: 3, unmatchedCount: 0 });
      expect([await fileOf(ids["2x1"]), await fileOf(ids["2x2"]), await fileOf(ids["2x3"])]).toEqual(["abs 13", "abs 14", "abs 15"]);
      expect(await fileOf(ids["1x1"])).toBeNull();
    });

    it("reads a batch numbered from 1 again as that season's own numbering", async () => {
      const folder = await insertRootFolder("anime");
      const { showId, ids } = await insertShow("anime", folder.id, { 1: 12, 2: 3 });
      const pack = "[Grp] Show S2 [1080p]";
      const anchor = writeDownloadFile(path.join(pack, "[Grp] Show - 01.mkv"), "s2 e1");
      writeDownloadFile(path.join(pack, "[Grp] Show - 02.mkv"), "s2 e2");

      await placeSeasonPackFiles({ itemId: showId, seasonNumber: 2, anchorFile: anchor, quality: null, releaseTitle: pack });

      expect([await fileOf(ids["2x1"]), await fileOf(ids["2x2"])]).toEqual(["s2 e1", "s2 e2"]);
      expect(await fileOf(ids["1x1"])).toBeNull();
    });

    it("maps a daily show's dated files by air date, and names them with it", async () => {
      const folder = await insertRootFolder("series");
      const { showId, ids } = await insertShow("series", folder.id, { 2024: 2 }, { "2024x1": "2024-01-15", "2024x2": "2024-01-16" });
      setSetting("namingSeriesTemplate", "{parentTitle}/{airDate}");
      try {
        const pack = "Show.2024.Pack.1080p";
        const anchor = writeDownloadFile(path.join(pack, "Show.2024.01.15.1080p.mkv"), "jan 15");
        writeDownloadFile(path.join(pack, "Show.2024.01.16.1080p.mkv"), "jan 16");

        const result = await placeSeasonPackFiles({ itemId: showId, seasonNumber: 2024, anchorFile: anchor, quality: null, releaseTitle: pack });

        expect(result.episodeCount).toBe(2);
        expect([await fileOf(ids["2024x1"]), await fileOf(ids["2024x2"])]).toEqual(["jan 15", "jan 16"]);
        const row = (await db.prepare("SELECT file_path FROM episodes WHERE id = ?").get(ids["2024x1"])) as any;
        expect(path.basename(row.file_path)).toBe("2024-01-15.mkv");
      } finally {
        setSetting("namingSeriesTemplate", "");
      }
    });

    it("maps files named only by their episode number inside a folder named for the season", async () => {
      const folder = await insertRootFolder("series");
      const { showId, ids } = await insertShow("series", folder.id, { 1: 2 });
      const pack = "Show.S01.1080p.WEB-DL";
      const anchor = writeDownloadFile(path.join(pack, "01.mkv"), "one");
      writeDownloadFile(path.join(pack, "E02.mkv"), "two");

      await placeSeasonPackFiles({ itemId: showId, seasonNumber: 1, anchorFile: anchor, quality: null, releaseTitle: pack });

      expect([await fileOf(ids["1x1"]), await fileOf(ids["1x2"])]).toEqual(["one", "two"]);
    });

    it("marks the show as having a file", async () => {
      const folder = await insertRootFolder("series");
      const { showId } = await insertShow("series", folder.id, { 1: 1 });
      const anchor = writeDownloadFile(path.join("Show.S01.PACK", "Show.S01E01.mkv"));

      await placeSeasonPackFiles({ itemId: showId, seasonNumber: 1, anchorFile: anchor, quality: null });

      const show = (await db.prepare("SELECT has_file FROM media_items WHERE id = ?").get(showId)) as any;
      expect(Number(show.has_file)).toBe(1);
    });
  });

  describe("episodes that already have a file", () => {
    /** Episode 1 has a library file of `existingQuality`; episode 2 has none. */
    async function insertShowWithOneFile(folderPath: string, folderId: number, existingQuality: string) {
      const { showId, epIds } = await insertShowWithEpisodes(folderId, [1, 2]);
      const existing = path.join(folderPath, "Show", "Season 01", "Show.S01E01.Older.Release.mkv");
      fs.mkdirSync(path.dirname(existing), { recursive: true });
      fs.writeFileSync(existing, "existing file");
      await db.prepare("UPDATE episodes SET has_file = 1, file_path = ?, quality = ? WHERE id = ?").run(existing, existingQuality, epIds[0]);
      return { showId, epIds, existing };
    }

    it("leaves an episode's better file alone, keeping the pack's copy in the download", async () => {
      const folder = await insertRootFolder("series");
      const { showId, epIds, existing } = await insertShowWithOneFile(folder.path, folder.id, "Bluray-1080p");
      const pack = "Show.S01.1080p.WEB-DL";
      const anchor = writeDownloadFile(path.join(pack, "Show.S01E01.mkv"), "web e1");
      writeDownloadFile(path.join(pack, "Show.S01E02.mkv"), "web e2");

      const result = await placeSeasonPackFiles({ itemId: showId, seasonNumber: 1, anchorFile: anchor, quality: "WEBDL-1080p", releaseTitle: pack });

      expect(result).toMatchObject({ episodeCount: 1, notUpgradedCount: 1 });
      const ep1 = (await db.prepare("SELECT * FROM episodes WHERE id = ?").get(epIds[0])) as any;
      expect(ep1).toMatchObject({ file_path: existing, quality: "Bluray-1080p" });
      expect(fs.readFileSync(existing, "utf-8")).toBe("existing file");
      expect(fs.readFileSync(anchor, "utf-8")).toBe("web e1");
      const ep2 = (await db.prepare("SELECT * FROM episodes WHERE id = ?").get(epIds[1])) as any;
      expect(fs.readFileSync(ep2.file_path, "utf-8")).toBe("web e2");
      expect(await db.prepare("SELECT * FROM recycle_bin").get()).toBeUndefined();
      expect(notifyImported).toHaveBeenCalledTimes(1);
      expect(notifyUpgraded).not.toHaveBeenCalled();
    });

    it("replaces a worse file, recycling it, and reports that episode as upgraded", async () => {
      const folder = await insertRootFolder("series");
      const { showId, epIds, existing } = await insertShowWithOneFile(folder.path, folder.id, "HDTV-720p");
      const pack = "Show.S01.1080p.WEB-DL";
      const anchor = writeDownloadFile(path.join(pack, "Show.S01E01.mkv"), "web e1");
      writeDownloadFile(path.join(pack, "Show.S01E02.mkv"), "web e2");

      const result = await placeSeasonPackFiles({ itemId: showId, seasonNumber: 1, anchorFile: anchor, quality: "WEBDL-1080p", releaseTitle: pack });

      expect(result).toMatchObject({ episodeCount: 2, notUpgradedCount: 0 });
      const ep1 = (await db.prepare("SELECT * FROM episodes WHERE id = ?").get(epIds[0])) as any;
      expect(ep1.quality).toBe("WEBDL-1080p");
      expect(fs.readFileSync(ep1.file_path, "utf-8")).toBe("web e1");
      expect(await db.prepare("SELECT * FROM recycle_bin WHERE original_path = ?").get(existing)).toBeDefined();
      expect(notifyUpgraded).toHaveBeenCalledTimes(1);
      expect(notifyUpgraded.mock.calls[0][1]).toContain("1 episode(s)");
      expect(notifyImported).toHaveBeenCalledTimes(1);
      const history = (await db.prepare("SELECT data FROM history WHERE media_item_id = ? AND event_type = 'imported'").all(showId)) as any[];
      const byEpisode = new Map(history.map((h) => [JSON.parse(h.data).episodeId, JSON.parse(h.data)]));
      expect(byEpisode.get(epIds[0])).toMatchObject({ upgraded: true, previousQuality: "HDTV-720p" });
      expect(byEpisode.get(epIds[1]).upgraded).toBeUndefined();
    });

    it("refuses a pack that upgrades none of the episodes it matched, moving nothing", async () => {
      const folder = await insertRootFolder("series");
      const { showId, existing } = await insertShowWithOneFile(folder.path, folder.id, "Bluray-1080p");
      const anchor = writeDownloadFile(path.join("Show.S01.1080p.WEB-DL", "Show.S01E01.mkv"), "web e1");

      await expect(
        placeSeasonPackFiles({ itemId: showId, seasonNumber: 1, anchorFile: anchor, quality: "WEBDL-1080p", releaseTitle: "Show.S01.1080p.WEB-DL" })
      ).rejects.toThrow(/Not an upgrade/);

      expect(fs.readFileSync(existing, "utf-8")).toBe("existing file");
      expect(fs.existsSync(anchor)).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// importQueueItem
// ---------------------------------------------------------------------------

describe("importQueueItem", () => {
  async function insertQueueRow(mediaItemId: number, overrides: Record<string, unknown> = {}): Promise<number> {
    const row = {
      episode_id: null,
      sub_item_id: null,
      season_number: null,
      title: "Some.Release.2020",
      quality: null,
      download_path: null,
      download_client_id: null,
      ...overrides,
    };
    const result = await db
      .prepare(
        `INSERT INTO queue (media_item_id, episode_id, sub_item_id, season_number, title, quality, download_path, download_client_id, status) VALUES (?,?,?,?,?,?,?,?, 'downloaded')`
      )
      .run(mediaItemId, row.episode_id, row.sub_item_id, row.season_number, row.title, row.quality, row.download_path, row.download_client_id);
    return Number(result.lastInsertRowid);
  }

  it("finds and places a movie file, then removes the queue row and notifies", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    writeDownloadFile("The.Matrix.1999.1080p.mkv");
    const queueId = await insertQueueRow(movie.id, { title: "The Matrix 1999 1080p" });

    await importQueueItem(queueId);

    expect(await db.prepare("SELECT * FROM queue WHERE id = ?").get(queueId)).toBeUndefined();
    const row = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(movie.id)) as any;
    expect(row.has_file).toBe(1);
  });

  it("throws when no matching file can be found", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    const queueId = await insertQueueRow(movie.id, { title: "Nothing Matches This At All" });

    const err = await importQueueItem(queueId).catch((e) => e);
    expect(err.message).toContain("No matching file found");
    expect(err).not.toBeInstanceOf(ImportSkippedError);
  });

  it("holds a download named by a scene number TheXEM only carried forward, but not one named by the aired number (Round 12, I11)", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Guess Show','guess show',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    const episodeId = Number(
      (await db
        .prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, scene_season_number, scene_episode_number, scene_unverified) VALUES (?,1,27,'Ep27',1,0,2,14,1)`)
        .run(showId)).lastInsertRowid
    );
    writeDownloadFile(path.join("Guess.Show.S02E14.720p.HDTV-GRP", "Guess.Show.S02E14.720p.HDTV-GRP.mkv"));
    const held = await insertQueueRow(showId, { title: "Guess.Show.S02E14.720p.HDTV-GRP", episode_id: episodeId });

    const err = await importQueueItem(held).catch((e) => e);
    expect(err).toBeInstanceOf(ImportSkippedError);
    expect(err.message).toMatch(/carried forward from TheXEM/);

    // Named by the aired numbers it is not the guess, and imports.
    writeDownloadFile(path.join("Guess.Show.S01E27.720p.HDTV-GRP", "Guess.Show.S01E27.720p.HDTV-GRP.mkv"));
    const aired = await insertQueueRow(showId, { title: "Guess.Show.S01E27.720p.HDTV-GRP", episode_id: episodeId });
    await importQueueItem(aired);
    expect(await db.prepare("SELECT * FROM queue WHERE id = ?").get(aired)).toBeUndefined();
  });

  it("dispatches season-pack imports when the queue row has a season but no specific episode", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Show','show',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,1,'Ep1',1,0)`).run(showId);
    writeDownloadFile(path.join("Show.S01.PACK", "Show.S01E01.mkv"));
    const queueId = await insertQueueRow(showId, { title: "Show S01 PACK", season_number: 1 });

    await importQueueItem(queueId);

    expect(await db.prepare("SELECT * FROM queue WHERE id = ?").get(queueId)).toBeUndefined();
  });

  it("validates a manual source file is inside the downloads directory", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    const queueId = await insertQueueRow(movie.id);

    await expect(importQueueItem(queueId, "/etc/passwd")).rejects.toThrow("must be inside the downloads directory");
  });

  it("uses the manual source file directly, skipping the fuzzy matcher and archive unpacking", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    const manualFile = writeDownloadFile("manually-picked.mkv");
    const queueId = await insertQueueRow(movie.id);

    await importQueueItem(queueId, manualFile);

    expect(unpackDownloadedArchives).not.toHaveBeenCalled();
    expect((await db.prepare("SELECT * FROM media_items WHERE id = ?").get(movie.id) as any).has_file).toBe(1);
  });

  it("removes the download from the client and cleans up the source folder when configured", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    writeDownloadFile(path.join("The Matrix Release", "The.Matrix.1999.mkv"));
    const queueId = await insertQueueRow(movie.id, { title: "The Matrix 1999" });
    setSetting("removeCompletedDownloads", "1");

    await importQueueItem(queueId);

    expect(removeQueueItemDownload).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(downloadsDir, "The Matrix Release"))).toBe(false);
  });

  it("never deletes the source folder for a hardlink/symlink import strategy", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    writeDownloadFile(path.join("Release Folder", "The.Matrix.1999.mkv"));
    const queueId = await insertQueueRow(movie.id, { title: "The Matrix 1999" });
    setSetting("removeCompletedDownloads", "1");
    setSetting("importStrategy", "symlink");

    await importQueueItem(queueId);

    expect(fs.existsSync(path.join(downloadsDir, "Release Folder"))).toBe(true);
    expect(removeQueueItemDownload).not.toHaveBeenCalled();
  });

  it("leaves a hardlinked import's download in its client to keep seeding", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    const src = writeDownloadFile(path.join("Release Folder", "The.Matrix.1999.mkv"));
    const queueId = await insertQueueRow(movie.id, { title: "The Matrix 1999" });
    setSetting("removeCompletedDownloads", "1");
    setSetting("importStrategy", "hardlink");

    await importQueueItem(queueId);

    expect(removeQueueItemDownload).not.toHaveBeenCalled();
    expect(fs.existsSync(src)).toBe(true);
  });

  it("keeps a season pack's download data when some of its files couldn't be matched to an episode", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Show','show',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,1,'Ep1',1,0)`).run(showId);
    writeDownloadFile(path.join("Show.S01.PACK", "Show.S01E01.mkv"));
    const leftover = writeDownloadFile(path.join("Show.S01.PACK", "Show.S01E99.mkv"));
    const queueId = await insertQueueRow(showId, { title: "Show S01 PACK", season_number: 1 });
    setSetting("removeCompletedDownloads", "1");

    await importQueueItem(queueId);

    expect(removeQueueItemDownload).toHaveBeenCalledTimes(1);
    expect(removeQueueItemDownload.mock.calls[0][1]).toBe(false);
    expect(fs.existsSync(leftover)).toBe(true);
    expect(await db.prepare("SELECT * FROM queue WHERE id = ?").get(queueId)).toBeUndefined();
  });

  it("keeps a loose season pack's download data while its shared category folder still holds other videos", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Show','show',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,1,'Ep1',1,0)`).run(showId);
    await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,2,'Ep2',1,0)`).run(showId);
    // A torrent saved without a subfolder straight into the client's category folder.
    writeDownloadFile(path.join("tv", "Show.S01E01.mkv"), "episode one, the largest");
    writeDownloadFile(path.join("tv", "Show.S01E02.mkv"), "episode two");
    const unrecognized = writeDownloadFile(path.join("tv", "05 - Title.mkv"));
    const queueId = await insertQueueRow(showId, { title: "Show S01", season_number: 1, download_path: path.join(downloadsDir, "tv") });
    setSetting("removeCompletedDownloads", "1");

    await importQueueItem(queueId);

    const imported = (await db.prepare("SELECT COUNT(*) AS c FROM episodes WHERE media_item_id = ? AND has_file = 1").get(showId)) as { c: number };
    expect(Number(imported.c)).toBe(2);
    expect(removeQueueItemDownload).toHaveBeenCalledTimes(1);
    expect(removeQueueItemDownload.mock.calls[0][1]).toBe(false);
    expect(fs.existsSync(unrecognized)).toBe(true);
  });

  it("deletes a season pack's download data when only extras were left unimported", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Show','show',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,1,'Ep1',1,0)`).run(showId);
    writeDownloadFile(path.join("Show.S01.PACK", "Show.S01E01.mkv"), "episode one, the largest");
    writeDownloadFile(path.join("Show.S01.PACK", "Extras", "Show.NCED.mkv"));
    const queueId = await insertQueueRow(showId, { title: "Show S01 PACK", season_number: 1 });
    setSetting("removeCompletedDownloads", "1");

    await importQueueItem(queueId);

    expect(removeQueueItemDownload).toHaveBeenCalledTimes(1);
    expect(removeQueueItemDownload.mock.calls[0][1]).toBe(true);
  });

  it("keeps the download's data when a multi-disc ROM imports one disc", async () => {
    const folder = await insertRootFolder("rom");
    const romId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('rom','Big Game','big game',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    const disc1 = writeDownloadFile(path.join("Big Game (USA)", "Big Game (USA) (Disc 1).iso"));
    const disc2 = writeDownloadFile(path.join("Big Game (USA)", "Big Game (USA) (Disc 2).iso"));
    const queueId = await insertQueueRow(romId, { title: "Big Game (USA) (Disc 1 + 2)", download_path: path.dirname(disc1) });
    setSetting("removeCompletedDownloads", "1");

    await importQueueItem(queueId);

    // One disc was placed; the other is still in the download, and the client must not delete it.
    expect(fs.existsSync(disc1) !== fs.existsSync(disc2)).toBe(true);
    expect(removeQueueItemDownload).toHaveBeenCalledTimes(1);
    expect(removeQueueItemDownload.mock.calls[0][1]).toBe(false);
    expect(fs.existsSync(path.join(downloadsDir, "Big Game (USA)"))).toBe(true);
  });

  it("keeps the download's data when an album's track sat loose in a shared category folder", async () => {
    const folder = await insertRootFolder("artist");
    const artistId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('artist','Some Artist','some artist',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    const albumId = Number(
      (await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, 'Some Album', 1, 0)").run(artistId)).lastInsertRowid
    );
    const anchor = writeDownloadFile(path.join("music", "01 - Track One.mp3"));
    const unplaced = writeDownloadFile(path.join("music", "02 - Track Two.mp3"));
    const queueId = await insertQueueRow(artistId, { sub_item_id: albumId, title: "Some Artist - Some Album (2020) [MP3]", download_path: anchor });
    setSetting("removeCompletedDownloads", "1");

    await importQueueItem(queueId);

    expect(fs.existsSync(anchor)).toBe(false);
    expect(fs.existsSync(unplaced)).toBe(true);
    expect(removeQueueItemDownload).toHaveBeenCalledTimes(1);
    expect(removeQueueItemDownload.mock.calls[0][1]).toBe(false);
  });

  it("imports the whole album from the client-reported folder even when its name shares no word with the release", async () => {
    const folder = await insertRootFolder("artist");
    const artistId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('artist','Adele','adele',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    const albumId = Number((await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, '25', 1, 0)").run(artistId)).lastInsertRowid);
    const clientId = Number((await db.prepare("INSERT INTO download_clients (name, type, category) VALUES ('qBittorrent', 'qbittorrent', 'music')").run()).lastInsertRowid);
    const albumDir = path.join("music", "25 (2015) [FLAC]");
    for (const name of ["01 - Hello.flac", "02 - Send My Love.flac", "03 - I Miss You.flac"]) writeDownloadFile(path.join(albumDir, name));
    const queueId = await insertQueueRow(artistId, {
      sub_item_id: albumId,
      title: "Adele - 25 (2015) [FLAC]",
      download_path: path.join(downloadsDir, albumDir),
      download_client_id: clientId,
    });
    setSetting("removeCompletedDownloads", "1");

    await importQueueItem(queueId);

    expect(fs.readdirSync(path.join(folder.path, "Adele", "25")).sort()).toEqual(["01 - Hello.flac", "02 - Send My Love.flac", "03 - I Miss You.flac"]);
    expect(notifyManualInteractionRequired).not.toHaveBeenCalled();
    expect(removeQueueItemDownload.mock.calls[0][1]).toBe(true);
  });

  it("never deletes the category folder a single-file download was saved into", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    const file = writeDownloadFile(path.join("movies", "The.Matrix.1999.1080p.mkv"));
    const otherRom = writeDownloadFile(path.join("movies", "Game (USA).zip"));
    const stillDownloading = writeDownloadFile(path.join("movies", "Other.Movie.2020.mkv.!qB"));
    const queueId = await insertQueueRow(movie.id, { title: "The Matrix 1999 1080p", download_path: file });
    setSetting("removeCompletedDownloads", "1");

    await importQueueItem(queueId);

    expect(fs.existsSync(otherRom)).toBe(true);
    expect(fs.existsSync(stillDownloading)).toBe(true);
  });

  it("keeps a release's own folder while it holds anything besides its leftovers, and removes it once it doesn't", async () => {
    const folder = await insertRootFolder("movie");
    const kept = await insertMovie({ root_folder_id: folder.id });
    writeDownloadFile(path.join("The Matrix Release", "The.Matrix.1999.mkv"));
    const archive = writeDownloadFile(path.join("The Matrix Release", "extras.rar"));
    setSetting("removeCompletedDownloads", "1");

    await importQueueItem(await insertQueueRow(kept.id, { title: "The Matrix 1999" }));

    expect(fs.existsSync(archive)).toBe(true);

    const removed = await insertMovie({ root_folder_id: folder.id, title: "Heat", sort_title: "heat", year: 1995 });
    writeDownloadFile(path.join("Heat Release", "Heat.1995.mkv"));
    writeDownloadFile(path.join("Heat Release", "Heat.1995.nfo"));
    writeDownloadFile(path.join("Heat Release", "Sample", "heat.sample.mkv"));
    writeDownloadFile(path.join("Heat Release", "Subs", "English.srt"));

    await importQueueItem(await insertQueueRow(removed.id, { title: "Heat 1995" }));

    expect(fs.existsSync(path.join(downloadsDir, "Heat Release"))).toBe(false);
  });

  it("keeps the rest of a pack's data when one episode of it is imported by hand", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Show','show',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,1,'Ep1',1,0)`).run(showId);
    const ep2 = Number(
      (await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,2,'Ep2',1,0)`).run(showId)).lastInsertRowid
    );
    const pack = "Show.S01.1080p.WEB-DL";
    const other = writeDownloadFile(path.join(pack, "Show.S01E01.mkv"), "one");
    const picked = writeDownloadFile(path.join(pack, "Show.S01E02.mkv"), "two");
    const queueId = await insertQueueRow(showId, { episode_id: ep2, season_number: 1, title: pack, download_path: path.join(downloadsDir, pack) });
    setSetting("removeCompletedDownloads", "1");

    await importQueueItem(queueId, picked);

    expect(fs.existsSync(other)).toBe(true);
    expect(removeQueueItemDownload).toHaveBeenCalledTimes(1);
    expect(removeQueueItemDownload.mock.calls[0][1]).toBe(false);
  });

  it("imports the grabbed episode's own file when none of its pack's files can be mapped to an episode", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Show','show',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    // Scene-numbered: the pack's season 1 is the scene's season 2, which the pack's own mapping skips.
    const ep5 = Number(
      (
        await db
          .prepare(
            `INSERT INTO episodes (media_item_id, season_number, episode_number, scene_season_number, scene_episode_number, title, monitored, has_file) VALUES (?,1,5,2,1,'Ep5',1,0)`
          )
          .run(showId)
      ).lastInsertRowid
    );
    const pack = "Show.S01.1080p";
    writeDownloadFile(path.join(pack, "Show.S02E01.mkv"), "episode five");
    const queueId = await insertQueueRow(showId, { episode_id: ep5, season_number: 1, title: pack, download_path: path.join(downloadsDir, pack) });

    await importQueueItem(queueId);

    const row = (await db.prepare("SELECT has_file, file_path FROM episodes WHERE id = ?").get(ep5)) as any;
    expect(Number(row.has_file)).toBe(1);
    expect(fs.readFileSync(row.file_path, "utf-8")).toBe("episode five");
  });

  it("never guesses the grabbed episode's file out of a pack none of whose files names an episode", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Show','show',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    const ep1 = Number(
      (await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,1,'Ep1',1,0)`).run(showId)).lastInsertRowid
    );
    const pack = "Show.S01.1080p";
    const small = writeDownloadFile(path.join(pack, "a1b2c3.mkv"), "one");
    const largest = writeDownloadFile(path.join(pack, "d4e5f6.mkv"), "some other episode, the largest file");
    const queueId = await insertQueueRow(showId, { episode_id: ep1, season_number: 1, title: pack, download_path: path.join(downloadsDir, pack) });
    setSetting("removeCompletedDownloads", "1");

    await expect(importQueueItem(queueId)).rejects.toThrow(ImportSkippedError);

    const row = (await db.prepare("SELECT has_file FROM episodes WHERE id = ?").get(ep1)) as any;
    expect(Number(row.has_file)).toBe(0);
    expect(fs.existsSync(small) && fs.existsSync(largest)).toBe(true);
    expect(removeQueueItemDownload).not.toHaveBeenCalled();
  });

  it("maps a batch's re-released 'v2' files onto their own episodes, not the largest onto the grabbed one", async () => {
    const folder = await insertRootFolder("anime");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('anime','Show','show',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    const epIds: number[] = [];
    for (const n of [1, 2]) {
      epIds.push(
        Number(
          (await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,?,?,1,0)`).run(showId, n, `Ep${n}`))
            .lastInsertRowid
        )
      );
    }
    const pack = "[Grp] Show S01 [1080p]";
    writeDownloadFile(path.join(pack, "[Grp] Show - 01v2 [1080p].mkv"), "episode one");
    writeDownloadFile(path.join(pack, "[Grp] Show - 02v2 [1080p].mkv"), "episode two, the largest file");
    const queueId = await insertQueueRow(showId, { episode_id: epIds[0], season_number: 1, title: pack, download_path: path.join(downloadsDir, pack) });
    setSetting("removeCompletedDownloads", "1");

    await importQueueItem(queueId);

    const contents = [];
    for (const id of epIds) {
      const row = (await db.prepare("SELECT file_path FROM episodes WHERE id = ?").get(id)) as any;
      contents.push(fs.readFileSync(row.file_path, "utf-8"));
    }
    expect(contents).toEqual(["episode one", "episode two, the largest file"]);
    expect(removeQueueItemDownload.mock.calls[0][1]).toBe(true);
  });

  it("keeps a pack's data when the client reports a save folder shared with other downloads for it", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Lost','lost',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    const epIds: number[] = [];
    for (const n of [1, 2, 3]) {
      epIds.push(
        Number(
          (await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,?,?,1,0)`).run(showId, n, `Ep${n}`))
            .lastInsertRowid
        )
      );
    }
    const clientId = Number((await db.prepare("INSERT INTO download_clients (name, type, category) VALUES ('qBittorrent', 'qbittorrent', 'sonarr')").run()).lastInsertRowid);
    // A multi-file torrent saved without a subfolder: qBittorrent reports its save path, "complete".
    writeDownloadFile(path.join("complete", "Lost.S01E01.1080p.BluRay.mkv"), "lost one");
    writeDownloadFile(path.join("complete", "Lost.S01E02.1080p.BluRay.mkv"), "lost two");
    const otherShow = writeDownloadFile(path.join("complete", "Heroes.S01E03.1080p.mkv"), "heroes three");
    const queueId = await insertQueueRow(showId, {
      season_number: 1,
      title: "Lost.S01.1080p.BluRay",
      download_path: path.join(downloadsDir, "complete"),
      download_client_id: clientId,
    });
    setSetting("removeCompletedDownloads", "1");

    await importQueueItem(queueId);

    const rows = (await db.prepare("SELECT has_file FROM episodes WHERE media_item_id = ? ORDER BY episode_number").all(showId)) as any[];
    expect(rows.map((r) => Number(r.has_file))).toEqual([1, 1, 0]);
    expect(fs.readFileSync(otherShow, "utf-8")).toBe("heroes three");
    expect(removeQueueItemDownload.mock.calls[0][1]).toBe(false);
  });

  it("never takes a save folder named only with the release's quality words for the pack's own", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Lost','lost',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    for (const n of [1, 2, 3]) {
      await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,?,?,1,0)`).run(showId, n, `Ep${n}`);
    }
    const clientId = Number((await db.prepare("INSERT INTO download_clients (name, type, category) VALUES ('qBittorrent', 'qbittorrent', 'tv-uhd')").run()).lastInsertRowid);
    writeDownloadFile(path.join("UHD HDR", "Lost.S01E01.2160p.UHD.HDR.WEB-DL.mkv"), "lost one");
    writeDownloadFile(path.join("UHD HDR", "Lost.S01E02.2160p.UHD.HDR.WEB-DL.mkv"), "lost two");
    const otherShow = writeDownloadFile(path.join("UHD HDR", "Heroes.S01E03.2160p.UHD.HDR.mkv"), "heroes three");
    const queueId = await insertQueueRow(showId, {
      season_number: 1,
      title: "Lost.S01.2160p.UHD.HDR.WEB-DL",
      download_path: path.join(downloadsDir, "UHD HDR"),
      download_client_id: clientId,
    });
    setSetting("removeCompletedDownloads", "1");

    await importQueueItem(queueId);

    const rows = (await db.prepare("SELECT has_file FROM episodes WHERE media_item_id = ? ORDER BY episode_number").all(showId)) as any[];
    expect(rows.map((r) => Number(r.has_file))).toEqual([1, 1, 0]);
    expect(fs.readFileSync(otherShow, "utf-8")).toBe("heroes three");
    expect(removeQueueItemDownload.mock.calls[0][1]).toBe(false);
  });

  it("keeps the other books' data when a pack gives each book a folder of its own under one shared file name", async () => {
    const folder = await insertRootFolder("author");
    const authorId = Number(
      (
        await db
          .prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('author','Brandon Sanderson','brandon sanderson',?,1,0,'missing')`)
          .run(folder.id)
      ).lastInsertRowid
    );
    const bookId = Number(
      (await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, 'The Well of Ascension', 1, 0)").run(authorId)).lastInsertRowid
    );
    const pack = "Brandon Sanderson - Mistborn Trilogy (The Final Empire, The Well of Ascension, The Hero of Ages) epub";
    const firstBook = writeDownloadFile(path.join(pack, "The Final Empire", "book.epub"), "one");
    const picked = writeDownloadFile(path.join(pack, "The Well of Ascension", "book.epub"), "two");
    const thirdBook = writeDownloadFile(path.join(pack, "The Hero of Ages", "book.epub"), "three");
    const queueId = await insertQueueRow(authorId, { sub_item_id: bookId, title: pack, download_path: path.join(downloadsDir, pack) });
    setSetting("removeCompletedDownloads", "1");

    await importQueueItem(queueId, picked);

    const book = (await db.prepare("SELECT file_path FROM sub_items WHERE id = ?").get(bookId)) as any;
    expect(fs.readFileSync(book.file_path, "utf-8")).toBe("two");
    expect(fs.existsSync(firstBook) && fs.existsSync(thirdBook)).toBe(true);
    expect(removeQueueItemDownload).toHaveBeenCalledTimes(1);
    expect(removeQueueItemDownload.mock.calls[0][1]).toBe(false);
  });

  it("unpacks only this download's archives, and leaves it for a manual import when one of them couldn't be", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    const releaseDir = path.join(downloadsDir, "The.Matrix.1999.1080p");
    const archive = writeDownloadFile(path.join("The.Matrix.1999.1080p", "the.matrix.1999.1080p.rar"), "rar");
    const queueId = await insertQueueRow(movie.id, { title: "The.Matrix.1999.1080p", download_path: releaseDir });
    unpackDownloadedArchives.mockResolvedValue({ extracted: [], failed: [{ archive, reason: "unrar is not installed" }] });

    const err = await importQueueItem(queueId).catch((e) => e);

    expect(unpackDownloadedArchives).toHaveBeenCalledWith({ downloadPath: releaseDir, releaseTitle: "The.Matrix.1999.1080p", mediaType: "movie" });
    expect(err).toBeInstanceOf(ImportSkippedError);
    expect(err.message).toContain("couldn't unpack: the.matrix.1999.1080p.rar: unrar is not installed");
    expect(await db.prepare("SELECT id FROM queue WHERE id = ?").get(queueId)).toBeDefined();
    expect(await db.prepare("SELECT * FROM blocklist").all()).toEqual([]);
  });

  describe("a download whose archive couldn't be unpacked", () => {
    async function expectLeftForManualImport(queueId: number, movieId: number): Promise<void> {
      const err = await importQueueItem(queueId).catch((e) => e);
      expect(err).toBeInstanceOf(ImportSkippedError);
      expect(err.message).toContain("couldn't unpack: ");
      expect(err.message).toContain(": unrar is not installed");
      const row = (await db.prepare("SELECT has_file FROM media_items WHERE id = ?").get(movieId)) as any;
      expect(Number(row.has_file)).toBe(0);
      expect(await db.prepare("SELECT id FROM queue WHERE id = ?").get(queueId)).toBeDefined();
      expect(removeQueueItemDownload).not.toHaveBeenCalled();
    }

    it("is left for a manual import rather than having its sample imported as the movie", async () => {
      const folder = await insertRootFolder("movie");
      const movie = await insertMovie({ root_folder_id: folder.id });
      const release = "The.Matrix.1999.1080p.BluRay.x264-GRP";
      const archive = writeDownloadFile(path.join(release, "the.matrix.1999.1080p.rar"), "rar");
      const sample = writeDownloadFile(path.join(release, "Sample", "the.matrix.1999.1080p.sample.mkv"), "sample");
      const queueId = await insertQueueRow(movie.id, { title: release, download_path: path.join(downloadsDir, release) });
      unpackDownloadedArchives.mockResolvedValue({ extracted: [], failed: [{ archive, reason: "unrar is not installed" }] });
      setSetting("removeCompletedDownloads", "1");

      await expectLeftForManualImport(queueId, movie.id);
      expect(fs.readFileSync(sample, "utf-8")).toBe("sample");
    });

    it("is left for a manual import when a release titled with the word 'sample' has only its sample beside the archive", async () => {
      const folder = await insertRootFolder("movie");
      const movie = await insertMovie({ root_folder_id: folder.id, title: "Free Sample", sort_title: "free sample", year: 2019 });
      const release = "Free.Sample.2019.1080p.BluRay-GRP";
      const archive = writeDownloadFile(path.join(release, "free.sample.2019.1080p.rar"), "rar");
      writeDownloadFile(path.join(release, "Sample", "free.sample.2019.1080p-sample.mkv"), "sample");
      const queueId = await insertQueueRow(movie.id, { title: release, download_path: path.join(downloadsDir, release) });
      unpackDownloadedArchives.mockResolvedValue({ extracted: [], failed: [{ archive, reason: "unrar is not installed" }] });
      setSetting("removeCompletedDownloads", "1");

      await expectLeftForManualImport(queueId, movie.id);
    });

    it("never takes another download's copy of the movie instead", async () => {
      const folder = await insertRootFolder("movie");
      const movie = await insertMovie({ root_folder_id: folder.id });
      const release = "The.Matrix.1999.1080p.BluRay.x264-GRP";
      const archive = writeDownloadFile(path.join(release, "the.matrix.1999.1080p.rar"), "rar");
      const otherGrab = writeDownloadFile(path.join("The.Matrix.1999.1080p.BluRay.x264-OTHER", "The.Matrix.1999.1080p.BluRay.x264-OTHER.mkv"), "still seeding");
      const queueId = await insertQueueRow(movie.id, { title: release, download_path: path.join(downloadsDir, release) });
      unpackDownloadedArchives.mockResolvedValue({ extracted: [], failed: [{ archive, reason: "unrar is not installed" }] });
      setSetting("removeCompletedDownloads", "1");

      await expectLeftForManualImport(queueId, movie.id);
      expect(fs.readFileSync(otherGrab, "utf-8")).toBe("still seeding");
    });

    it("still imports the movie file sitting beside a Sample folder", async () => {
      const folder = await insertRootFolder("movie");
      const movie = await insertMovie({ root_folder_id: folder.id });
      const release = "The.Matrix.1999.1080p.BluRay.x264-GRP";
      const archive = writeDownloadFile(path.join(release, "subs", "the.matrix.1999.1080p.subs.rar"), "rar");
      writeDownloadFile(path.join(release, "the.matrix.1999.1080p.mkv"), "the movie");
      writeDownloadFile(path.join(release, "Sample", "the.matrix.1999.1080p.sample.mkv"), "a sample, larger than the movie here");
      const queueId = await insertQueueRow(movie.id, { title: release, download_path: path.join(downloadsDir, release) });
      unpackDownloadedArchives.mockResolvedValue({ extracted: [], failed: [{ archive, reason: "unrar is not installed" }] });

      await importQueueItem(queueId);

      const row = (await db.prepare("SELECT has_file, path FROM media_items WHERE id = ?").get(movie.id)) as any;
      expect(Number(row.has_file)).toBe(1);
      expect(fs.readFileSync(row.path, "utf-8")).toBe("the movie");
    });
  });

  it("never takes another download's copy of the movie when the download's own folder holds only its sample", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    const release = "The.Matrix.1999.1080p.BluRay.x264-GRP";
    const sample = writeDownloadFile(path.join(release, "Sample", "the.matrix.1999.1080p.sample.mkv"), "sample");
    const otherRelease = "The.Matrix.1999.720p.BluRay.x264-OTHER";
    const otherGrab = writeDownloadFile(path.join(otherRelease, "The.Matrix.1999.720p.BluRay.x264-OTHER.mkv"), "still seeding");
    const queueId = await insertQueueRow(movie.id, { title: release, download_path: path.join(downloadsDir, release) });
    setSetting("removeCompletedDownloads", "1");

    await expect(importQueueItem(queueId)).rejects.toThrow(/No matching file found/);

    const row = (await db.prepare("SELECT has_file FROM media_items WHERE id = ?").get(movie.id)) as any;
    expect(Number(row.has_file)).toBe(0);
    expect(fs.readFileSync(otherGrab, "utf-8")).toBe("still seeding");
    expect(fs.readFileSync(sample, "utf-8")).toBe("sample");
    expect(removeQueueItemDownload).not.toHaveBeenCalled();
  });

  it("keeps a pack's data when one episode is imported by hand from a download with no folder of its own", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Lost','lost',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    const ep1 = Number(
      (await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,1,'Ep1',1,0)`).run(showId)).lastInsertRowid
    );
    await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,2,'Ep2',1,0)`).run(showId);
    const clientId = Number((await db.prepare("INSERT INTO download_clients (name, type, category) VALUES ('qBittorrent', 'qbittorrent', 'tv')").run()).lastInsertRowid);
    const picked = writeDownloadFile(path.join("tv", "Lost.S01E01.mkv"), "one");
    const rest = writeDownloadFile(path.join("tv", "Lost.S01E02.mkv"), "two");
    const queueId = await insertQueueRow(showId, {
      episode_id: ep1,
      season_number: 1,
      title: "Lost.S01.1080p",
      download_path: path.join(downloadsDir, "tv"),
      download_client_id: clientId,
    });
    setSetting("removeCompletedDownloads", "1");

    await importQueueItem(queueId, picked);

    expect(fs.existsSync(rest)).toBe(true);
    expect(removeQueueItemDownload).toHaveBeenCalledTimes(1);
    expect(removeQueueItemDownload.mock.calls[0][1]).toBe(false);
  });

  it("lets the client delete a book's download once only other formats of that same book are left", async () => {
    const folder = await insertRootFolder("author");
    const authorId = Number(
      (
        await db
          .prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('author','Brandon Sanderson','brandon sanderson',?,1,0,'missing')`)
          .run(folder.id)
      ).lastInsertRowid
    );
    const bookId = Number(
      (await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, 'Elantris', 1, 0)").run(authorId)).lastInsertRowid
    );
    const release = "Brandon Sanderson - Elantris (2005) [epub, mobi, azw3]";
    writeDownloadFile(path.join(release, "Brandon Sanderson - Elantris.epub"), "the epub, the largest file");
    writeDownloadFile(path.join(release, "Brandon Sanderson - Elantris.mobi"), "mobi");
    writeDownloadFile(path.join(release, "brandon sanderson - elantris.azw3"), "azw3");
    const queueId = await insertQueueRow(authorId, { sub_item_id: bookId, title: release, download_path: path.join(downloadsDir, release) });
    setSetting("removeCompletedDownloads", "1");

    await importQueueItem(queueId);

    const book = (await db.prepare("SELECT has_file FROM sub_items WHERE id = ?").get(bookId)) as any;
    expect(Number(book.has_file)).toBe(1);
    expect(removeQueueItemDownload.mock.calls[0][1]).toBe(true);
  });

  it("keeps a pack's data when some of its episodes weren't upgrades over the files already there", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Show','show',?,1,0,'missing')`).run(folder.id))
        .lastInsertRowid
    );
    const existing = path.join(folder.path, "Show", "Season 01", "Show.S01E01.Remux.mkv");
    fs.mkdirSync(path.dirname(existing), { recursive: true });
    fs.writeFileSync(existing, "remux");
    await db
      .prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, file_path, quality) VALUES (?,1,1,'Ep1',1,1,?,'Remux-1080p')`)
      .run(showId, existing);
    await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,2,'Ep2',1,0)`).run(showId);
    const pack = "Show.S01.1080p.WEB-DL";
    const packE01 = writeDownloadFile(path.join(pack, "Show.S01E01.mkv"), "web e1");
    writeDownloadFile(path.join(pack, "Show.S01E02.mkv"), "web e2");
    const queueId = await insertQueueRow(showId, { season_number: 1, title: pack, quality: "WEBDL-1080p", download_path: path.join(downloadsDir, pack) });
    setSetting("removeCompletedDownloads", "1");

    await importQueueItem(queueId);

    expect(fs.readFileSync(existing, "utf-8")).toBe("remux");
    expect(fs.existsSync(packE01)).toBe(true);
    expect(removeQueueItemDownload.mock.calls[0][1]).toBe(false);
  });

  it("imports the wanted book out of a trilogy download and keeps the other books' data", async () => {
    const folder = await insertRootFolder("author");
    const authorId = Number(
      (
        await db
          .prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('author','Brandon Sanderson','brandon sanderson',?,1,0,'missing')`)
          .run(folder.id)
      ).lastInsertRowid
    );
    const bookId = Number(
      (await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, 'The Well of Ascension', 1, 0)").run(authorId)).lastInsertRowid
    );
    const pack = "Brandon Sanderson - Mistborn Trilogy (The Final Empire, The Well of Ascension, The Hero of Ages) epub";
    writeDownloadFile(path.join(pack, "The Final Empire.epub"), "one");
    writeDownloadFile(path.join(pack, "The Well of Ascension.epub"), "two");
    const largest = writeDownloadFile(path.join(pack, "The Hero of Ages.epub"), "three, the largest file by far");
    const queueId = await insertQueueRow(authorId, { sub_item_id: bookId, title: pack, download_path: path.join(downloadsDir, pack) });
    setSetting("removeCompletedDownloads", "1");

    await importQueueItem(queueId);

    const book = (await db.prepare("SELECT file_path FROM sub_items WHERE id = ?").get(bookId)) as any;
    expect(fs.readFileSync(book.file_path, "utf-8")).toBe("two");
    expect(fs.existsSync(largest)).toBe(true);
    expect(removeQueueItemDownload.mock.calls[0][1]).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// renameLibraryFiles / renameOneMediaItem
// ---------------------------------------------------------------------------

describe("renameLibraryFiles / renameOneMediaItem", () => {
  it("renames a movie file to match a changed naming template", async () => {
    const folder = await insertRootFolder("movie");
    const oldPath = path.join(folder.path, "old-name.mkv");
    fs.mkdirSync(path.dirname(oldPath), { recursive: true });
    fs.writeFileSync(oldPath, "x");
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 1, path: oldPath });

    const result = await renameOneMediaItem(movie.id);

    const expectedDest = path.join(folder.path, "The Matrix (1999)", "The Matrix (1999).mkv");
    expect(result.renamed).toEqual([{ title: "The Matrix", from: oldPath, to: expectedDest }]);
    expect(fs.existsSync(expectedDest)).toBe(true);
    expect(fs.existsSync(oldPath)).toBe(false);
    const row = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(movie.id)) as any;
    expect(row.path).toBe(expectedDest);
  });

  it("does nothing (not even a no-op rename entry) when the file is already at the correct destination", async () => {
    const folder = await insertRootFolder("movie");
    const correctPath = path.join(folder.path, "The Matrix (1999)", "The Matrix (1999).mkv");
    fs.mkdirSync(path.dirname(correctPath), { recursive: true });
    fs.writeFileSync(correctPath, "x");
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 1, path: correctPath });

    const result = await renameOneMediaItem(movie.id);

    expect(result.renamed).toEqual([]);
  });

  it("dryRun reports what would change without touching the filesystem or database", async () => {
    const folder = await insertRootFolder("movie");
    const oldPath = path.join(folder.path, "old-name.mkv");
    fs.mkdirSync(path.dirname(oldPath), { recursive: true });
    fs.writeFileSync(oldPath, "x");
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 1, path: oldPath });

    const result = await renameOneMediaItem(movie.id, undefined, true);

    expect(result.renamed).toHaveLength(1);
    expect(fs.existsSync(oldPath)).toBe(true); // untouched
    const row = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(movie.id)) as any;
    expect(row.path).toBe(oldPath); // DB untouched too
  });

  it("skips an item with no file at all", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 0, path: null });

    const result = await renameOneMediaItem(movie.id);

    expect(result.renamed).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it("counts (but does not rename) Music sub-items, since their filenames are always kept as-downloaded", async () => {
    const folder = await insertRootFolder("artist");
    const artistId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('artist','Artist','artist',?,1,1,'downloaded')`).run(folder.id))
        .lastInsertRowid
    );
    await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, file_path) VALUES (?, 'Album', 1, 1, '/x/album')").run(artistId);

    const result = await renameOneMediaItem(artistId);

    expect(result.renamed).toEqual([]);
    expect(result.skippedMusic).toBe(1);
  });

  it("renames a multi-episode file's shared path exactly once, updating both episode rows", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Show','show',?,1,1,'downloaded')`).run(folder.id))
        .lastInsertRowid
    );
    const oldPath = path.join(folder.path, "old-e1e2.mkv");
    fs.mkdirSync(path.dirname(oldPath), { recursive: true });
    fs.writeFileSync(oldPath, "x");
    const ep1 = Number(
      (await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, file_path) VALUES (?,1,1,'Ep1',1,1,?)`).run(showId, oldPath))
        .lastInsertRowid
    );
    const ep2 = Number(
      (await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, file_path) VALUES (?,1,2,'Ep2',1,1,?)`).run(showId, oldPath))
        .lastInsertRowid
    );

    const result = await renameOneMediaItem(showId);

    // One rename entry for the shared file, not two — a second attempt to move the same
    // already-relocated physical file would otherwise throw ENOENT on the second episode row.
    expect(result.renamed).toHaveLength(1);
    expect(result.errors).toEqual([]);
    expect(fs.existsSync(oldPath)).toBe(false);
    const [row1, row2] = (await Promise.all([
      db.prepare("SELECT * FROM episodes WHERE id = ?").get(ep1),
      db.prepare("SELECT * FROM episodes WHERE id = ?").get(ep2),
    ])) as any[];
    expect(row1.file_path).toBe(row2.file_path);
    expect(fs.existsSync(row1.file_path)).toBe(true);
  });

  it("renameLibraryFiles processes every item of a type and continues past one item's failure", async () => {
    const folder = await insertRootFolder("movie");
    const goodPath = path.join(folder.path, "good-old-name.mkv");
    fs.mkdirSync(path.dirname(goodPath), { recursive: true });
    fs.writeFileSync(goodPath, "x");
    await insertMovie({ root_folder_id: folder.id, has_file: 1, path: goodPath, title: "Good Movie", sort_title: "good movie" });
    // A path that doesn't actually exist on disk — moveFile's rename will throw ENOENT.
    await insertMovie({ root_folder_id: folder.id, has_file: 1, path: "/does/not/exist.mkv", title: "Broken Movie", sort_title: "broken movie", year: 2021 });

    const result = await renameLibraryFiles("movie");

    expect(result.renamed).toHaveLength(1);
    expect(result.renamed[0].title).toBe("Good Movie");
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].title).toBe("Broken Movie");
  });

  it("scopes to mediaItemIds when given, leaving other items of the type untouched — for the Library page's bulk-selection action", async () => {
    const folder = await insertRootFolder("movie");
    const oldPathA = path.join(folder.path, "old-a.mkv");
    const oldPathB = path.join(folder.path, "old-b.mkv");
    fs.mkdirSync(path.dirname(oldPathA), { recursive: true });
    fs.writeFileSync(oldPathA, "x");
    fs.writeFileSync(oldPathB, "x");
    const selected = await insertMovie({ root_folder_id: folder.id, has_file: 1, path: oldPathA, title: "Selected Movie", sort_title: "selected movie" });
    const notSelected = await insertMovie({ root_folder_id: folder.id, has_file: 1, path: oldPathB, title: "Other Movie", sort_title: "other movie", year: 2022 });

    const result = await renameLibraryFiles("movie", false, [selected.id]);

    expect(result.renamed).toHaveLength(1);
    expect(result.renamed[0].title).toBe("Selected Movie");
    const untouchedRow = (await db.prepare("SELECT path FROM media_items WHERE id = ?").get(notSelected.id)) as any;
    expect(untouchedRow.path).toBe(oldPathB); // never even considered
    expect(fs.existsSync(oldPathB)).toBe(true);
  });

  it("moves the file's own subtitles and .nfo along with it, then removes the emptied folder", async () => {
    const folder = await insertRootFolder("movie");
    const oldDir = path.join(folder.path, "Old Folder");
    fs.mkdirSync(oldDir, { recursive: true });
    const oldPath = path.join(oldDir, "old-name.mkv");
    fs.writeFileSync(oldPath, "video");
    fs.writeFileSync(path.join(oldDir, "old-name.en.srt"), "en");
    fs.writeFileSync(path.join(oldDir, "old-name.pt-BR.forced.srt"), "pt forced");
    fs.writeFileSync(path.join(oldDir, "old-name.nfo"), "<movie/>");
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 1, path: oldPath });

    const result = await renameOneMediaItem(movie.id);

    expect(result.errors).toEqual([]);
    const newDir = path.join(folder.path, "The Matrix (1999)");
    expect(fs.readdirSync(newDir).sort()).toEqual(
      ["The Matrix (1999).en.srt", "The Matrix (1999).mkv", "The Matrix (1999).nfo", "The Matrix (1999).pt-BR.forced.srt"].sort()
    );
    expect(fs.readFileSync(path.join(newDir, "The Matrix (1999).pt-BR.forced.srt"), "utf-8")).toBe("pt forced");
    expect(fs.existsSync(oldDir)).toBe(false);
  });

  it("leaves files that only share the name's beginning where they are", async () => {
    const folder = await insertRootFolder("movie");
    const oldPath = path.join(folder.path, "old-name.mkv");
    fs.writeFileSync(oldPath, "video");
    const extendedCut = path.join(folder.path, "old-name.Extended.srt");
    const otherSubtitle = path.join(folder.path, "old-name-commentary.srt");
    fs.writeFileSync(extendedCut, "x");
    fs.writeFileSync(otherSubtitle, "x");
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 1, path: oldPath });

    await renameOneMediaItem(movie.id);

    expect(fs.existsSync(extendedCut)).toBe(true);
    expect(fs.existsSync(otherSubtitle)).toBe(true);
  });

  it("never overwrites a different file already at the destination", async () => {
    const folder = await insertRootFolder("movie");
    const oldPath = path.join(folder.path, "old-name.mkv");
    fs.writeFileSync(oldPath, "mine");
    const occupied = path.join(folder.path, "The Matrix (1999)", "The Matrix (1999).mkv");
    fs.mkdirSync(path.dirname(occupied), { recursive: true });
    fs.writeFileSync(occupied, "someone else's");
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 1, path: oldPath });

    const result = await renameOneMediaItem(movie.id);

    expect(result.renamed).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0].error).toContain("already exists");
    expect(fs.readFileSync(oldPath, "utf-8")).toBe("mine");
    expect(fs.readFileSync(occupied, "utf-8")).toBe("someone else's");
    const row = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(movie.id)) as any;
    expect(row.path).toBe(oldPath);
  });

  it("renames only one of two files bound for the same name, reporting the other (and says so in the preview)", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Course X','course x',?,1,1,'downloaded')`).run(folder.id))
        .lastInsertRowid
    );
    const lesson = (module: string, content: string) => {
      const p = path.join(folder.path, "Course X", module, "Introduction.mp4");
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
      return p;
    };
    const firstPath = lesson("Module 1", "module one");
    const secondPath = lesson("Module 2", "module two");
    for (const [episode, filePath] of [[1, firstPath], [5, secondPath]] as const) {
      await db
        .prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, file_path) VALUES (?,1,?,'Introduction',1,1,?)`)
        .run(showId, episode, filePath);
    }
    // With naming disabled both keep their own filename under the template's "Season 01" folder.
    setSetting("namingEnabledSeries", "0");
    try {
      const preview = await renameOneMediaItem(showId, undefined, true);
      expect(preview.renamed).toHaveLength(1);
      expect(preview.errors).toHaveLength(1);

      const result = await renameOneMediaItem(showId);

      const dest = path.join(folder.path, "Course X", "Season 01", "Introduction.mp4");
      expect(result.renamed).toHaveLength(1);
      expect(result.errors).toHaveLength(1);
      const rows = (await db.prepare("SELECT * FROM episodes WHERE media_item_id = ? ORDER BY episode_number").all(showId)) as any[];
      const moved = rows.find((r) => r.file_path === dest);
      const stayed = rows.find((r) => r.file_path !== dest);
      expect(moved).toBeDefined();
      expect(stayed).toBeDefined();
      expect(fs.readFileSync(dest, "utf-8")).toBe(moved.episode_number === 1 ? "module one" : "module two");
      expect(fs.readFileSync(stayed.file_path, "utf-8")).toBe(stayed.episode_number === 1 ? "module one" : "module two");
    } finally {
      setSetting("namingEnabledSeries", "1");
    }
  });
});

// ---------------------------------------------------------------------------
// Import-side identity verification (MATCHING_ACCURACY_PLAN.md, Round 2)
// ---------------------------------------------------------------------------

describe("import verification (Round 2)", () => {
  let locateDownloadedFile: (typeof import("../src/services/importer.js"))["locateDownloadedFile"];
  let fileContradictsTarget: (typeof import("../src/services/importer.js"))["fileContradictsTarget"];
  let ImportIdentityMismatchError: (typeof import("../src/services/importer.js"))["ImportIdentityMismatchError"];

  beforeAll(async () => {
    ({ locateDownloadedFile, fileContradictsTarget, ImportIdentityMismatchError } = await import("../src/services/importer.js"));
  });

  beforeEach(() => {
    setSetting("strictReleaseIdentity", "");
    setSetting("strictReleaseIdentity.movie", "");
    setSetting("strictReleaseIdentity.series", "");
    setSetting("importDownloadsWideSearch", "");
  });

  async function insertSeries(title: string, year: number | null, rootFolderId: number | null): Promise<number> {
    const result = await db
      .prepare(`INSERT INTO media_items (type, title, sort_title, year, root_folder_id, monitored, has_file, status) VALUES ('series', ?, ?, ?, ?, 1, 0, 'missing')`)
      .run(title, title.toLowerCase(), year, rootFolderId);
    return Number(result.lastInsertRowid);
  }

  async function insertEpisode(showId: number, season: number, episode: number): Promise<number> {
    const result = await db
      .prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?, ?, ?, ?, 1, 0)`)
      .run(showId, season, episode, `S${season}E${episode}`);
    return Number(result.lastInsertRowid);
  }

  async function insertQueueRow(mediaItemId: number, overrides: Record<string, unknown> = {}): Promise<number> {
    const row = {
      episode_id: null,
      sub_item_id: null,
      season_number: null,
      title: "Some.Release.2020",
      quality: null,
      download_path: null,
      match_type: null,
      grab_source: null,
      ...overrides,
    };
    const result = await db
      .prepare(
        `INSERT INTO queue (media_item_id, episode_id, sub_item_id, season_number, title, quality, download_path, match_type, grab_source, status) VALUES (?,?,?,?,?,?,?,?,?, 'downloaded')`
      )
      .run(mediaItemId, row.episode_id, row.sub_item_id, row.season_number, row.title, row.quality, row.download_path, row.match_type, row.grab_source);
    return Number(result.lastInsertRowid);
  }

  describe("locateDownloadedFile", () => {
    it("treats a reported single file of another type as the download itself, not a reason to look elsewhere", () => {
      writeDownloadFile("The.Matrix.1999.1080p.BluRay-OLD.mkv"); // an older grab still seeding
      const iso = writeDownloadFile("The.Matrix.1999.BluRay-GRP.iso");

      expect(locateDownloadedFile("The.Matrix.1999.BluRay-GRP", "movie", undefined, iso)).toEqual({ file: null, reason: "unsupported-extension" });
    });

    it("does not search the rest of the downloads directory when the reported folder holds nothing importable", () => {
      const releaseDir = path.join(downloadsDir, "The.Matrix.1999.1080p.WEB-GRP");
      writeDownloadFile(path.join("The.Matrix.1999.1080p.WEB-GRP", "readme.nfo"));
      const elsewhere = writeDownloadFile("The.Matrix.1999.720p.HDTV-OLD.mkv");

      expect(locateDownloadedFile("The.Matrix.1999.1080p.WEB-GRP", "movie", undefined, releaseDir)).toEqual({ file: null, reason: "nothing-in-reported-folder" });

      // The legacy widening stays available behind a setting.
      setSetting("importDownloadsWideSearch", "1");
      expect(locateDownloadedFile("The.Matrix.1999.1080p.WEB-GRP", "movie", undefined, releaseDir)).toEqual({ file: elsewhere });
    });

    it("still searches the downloads directory when the reported path does not exist", () => {
      const wanted = writeDownloadFile("The.Matrix.1999.1080p.mkv");
      expect(locateDownloadedFile("The.Matrix.1999.1080p", "movie", undefined, path.join(downloadsDir, "gone"))).toEqual({ file: wanted });
    });

    it("never takes a file of the same title from another year when a wide search is all it has", () => {
      writeDownloadFile("Dune.2021.1080p.WEB.H264-GRP.mkv");
      expect(findDownloadedFile("Dune.Part.Two.2024.1080p.WEB.H264-GRP", "movie")).toBeNull();
    });

    it("never takes another show's episode for a title too short to have words of its own", () => {
      const categoryFolder = path.join(downloadsDir, "tv");
      writeDownloadFile(path.join("tv", "Breaking.Bad.S01E03.720p.HDTV-GRP.mkv"));

      expect(findDownloadedFile("24.S01E03.720p.HDTV-GRP", "series", { season: 1, episode: 3 }, categoryFolder, { category: "tv" })).toBeNull();

      const wanted = writeDownloadFile(path.join("tv", "24.S01E03.720p.HDTV-GRP.mkv"));
      expect(findDownloadedFile("24.S01E03.720p.HDTV-GRP", "series", { season: 1, episode: 3 }, categoryFolder, { category: "tv" })).toBe(wanted);
    });

    it("passes over a release's extras for its own obfuscated file and the feature over its featurette", () => {
      const release = "Show.S01E05.1080p.WEB-GRP";
      const wanted = writeDownloadFile(path.join(release, "x7k2q.mkv"), "the episode");
      writeDownloadFile(path.join(release, "Extras", "Making.Of.Show.mkv"), "a long making-of, the larger file");
      expect(findDownloadedFile(release, "series", { season: 1, episode: 5 }, path.join(downloadsDir, release))).toBe(wanted);

      const movie = "Heat.1995.1080p.BluRay-GRP";
      const feature = writeDownloadFile(path.join(movie, "Heat.1995.1080p.BluRay-GRP.mkv"), "the feature");
      writeDownloadFile(path.join(movie, "Heat.1995.Featurette.1080p.BluRay-GRP.mkv"), "a featurette, the larger file here");
      expect(findDownloadedFile(movie, "movie", undefined, path.join(downloadsDir, movie))).toBe(feature);
    });
  });

  describe("fileContradictsTarget", () => {
    const breakingBad = { type: "series", title: "Breaking Bad", year: 2008, externalIds: {} };
    const ctx = { releaseTitle: "Breaking.Bad.S01E01.1080p.WEB-GRP" };

    it("names another show's file, and lets the show's own, an obfuscated or a numbers-only name through", () => {
      setSetting("strictReleaseIdentity.series", "enforce");
      const other = writeDownloadFile(path.join("Breaking.Bad.S01E01.1080p.WEB-GRP", "Better.Call.Saul.S01E01.1080p.WEB-GRP.mkv"));
      expect(fileContradictsTarget(other, ctx, breakingBad)).toMatch(/Better Call Saul.*doesn't name "Breaking Bad"/);
      expect(fileContradictsTarget(writeDownloadFile("Breaking.Bad.S01E01.1080p.WEB-GRP.mkv"), ctx, breakingBad)).toBeNull();
      expect(fileContradictsTarget(writeDownloadFile(path.join("Breaking.Bad.S01E01.1080p.WEB-GRP", "a8f7d6c1.mkv")), ctx, breakingBad)).toBeNull();
      expect(fileContradictsTarget(writeDownloadFile(path.join("Breaking.Bad.S01E01.1080p.WEB-GRP", "S01E01.mkv")), ctx, breakingBad)).toBeNull();
    });

    it("reads the release folder's name when the file's says nothing", () => {
      setSetting("strictReleaseIdentity.series", "enforce");
      const obfuscated = writeDownloadFile(path.join("Better.Call.Saul.S01E01.1080p.WEB-GRP", "a8f7d6c1.mkv"));
      expect(fileContradictsTarget(obfuscated, { ...ctx, downloadPath: path.dirname(obfuscated) }, breakingBad)).toMatch(/folder "Better\.Call\.Saul/);
    });

    it("rejects the same title from another year", () => {
      setSetting("strictReleaseIdentity.movie", "enforce");
      const dune = { type: "movie", title: "Dune: Part Two", year: 2024, externalIds: {} };
      expect(fileContradictsTarget(writeDownloadFile("Dune.2021.1080p.WEB.H264-GRP.mkv"), { releaseTitle: "Dune.Part.Two.2024.1080p.WEB-GRP" }, dune)).toMatch(/2021/);
      expect(fileContradictsTarget(writeDownloadFile("Dune.Part.Two.2024.1080p.WEB.H264-GRP.mkv"), { releaseTitle: "Dune.Part.Two.2024.1080p.WEB-GRP" }, dune)).toBeNull();
    });

    it("only logs in log mode and judges nothing when off, or for a type without quality tiers", () => {
      const other = writeDownloadFile("Better.Call.Saul.S01E01.1080p.WEB-GRP.mkv");
      setSetting("strictReleaseIdentity.series", "log");
      expect(fileContradictsTarget(other, ctx, breakingBad)).toBeNull();
      setSetting("strictReleaseIdentity.series", "off");
      expect(fileContradictsTarget(other, ctx, breakingBad)).toBeNull();
      setSetting("strictReleaseIdentity", "enforce");
      expect(fileContradictsTarget(writeDownloadFile("Other Artist - Other Album.flac"), { releaseTitle: "Artist - Album" }, { type: "artist", title: "Artist", year: null, externalIds: {} })).toBeNull();
    });
  });

  describe("placeFile and importQueueItem under the gate", () => {
    it("refuses to place another show's file when enforcing, and places it in log mode", async () => {
      const folder = await insertRootFolder("series");
      const showId = await insertSeries("Breaking Bad", 2008, folder.id);
      const epId = await insertEpisode(showId, 1, 1);
      const verify = { releaseTitle: "Breaking.Bad.S01E01.1080p.WEB-GRP" };

      setSetting("strictReleaseIdentity.series", "enforce");
      const wrong = writeDownloadFile("Better.Call.Saul.S01E01.1080p.WEB-GRP.mkv");
      const err = await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: wrong, quality: null, verify }).catch((e) => e);
      expect(err).toBeInstanceOf(ImportIdentityMismatchError);
      expect(err).toBeInstanceOf(ImportSkippedError);
      expect(fs.existsSync(wrong)).toBe(true);
      expect((await db.prepare("SELECT has_file FROM episodes WHERE id = ?").get(epId) as any).has_file).toBe(0);

      setSetting("strictReleaseIdentity.series", "log");
      await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: wrong, quality: null, verify });
      expect((await db.prepare("SELECT has_file FROM episodes WHERE id = ?").get(epId) as any).has_file).toBe(1);
    });

    it("accepts a file named by one of the item's stored alternate titles (Round 3)", async () => {
      setSetting("strictReleaseIdentity.series", "enforce");
      const folder = await insertRootFolder("series");
      const showId = await insertSeries("Attack on Titan", 2013, folder.id);
      const epId = await insertEpisode(showId, 4, 1);
      const verify = { releaseTitle: "Shingeki.no.Kyojin.S04E01.1080p.WEB-GRP" };
      const file = writeDownloadFile("Shingeki.no.Kyojin.S04E01.1080p.WEB-GRP.mkv");

      // Without the alias the release and the file name another show.
      const err = await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: file, quality: null, verify }).catch((e) => e);
      expect(err).toBeInstanceOf(ImportIdentityMismatchError);

      const { storeAliases } = await import("../src/services/releaseAliases.js");
      await storeAliases(showId, ["Shingeki no Kyojin"], "anilist_synonym");
      await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: file, quality: null, verify });
      expect((await db.prepare("SELECT has_file FROM episodes WHERE id = ?").get(epId) as any).has_file).toBe(1);
    });

    it("holds a release whose own folder holds another show's episode for a manual import, data kept", async () => {
      setSetting("strictReleaseIdentity.series", "enforce");
      setSetting("removeCompletedDownloads", "1");
      const folder = await insertRootFolder("series");
      const showId = await insertSeries("Breaking Bad", 2008, folder.id);
      const epId = await insertEpisode(showId, 1, 1);
      const releaseDir = path.join(downloadsDir, "Breaking.Bad.S01E01.1080p.WEB-GRP");
      const wrong = writeDownloadFile(path.join("Breaking.Bad.S01E01.1080p.WEB-GRP", "Better.Call.Saul.S01E01.1080p.WEB-GRP.mkv"));
      const queueId = await insertQueueRow(showId, { episode_id: epId, title: "Breaking.Bad.S01E01.1080p.WEB-GRP", download_path: releaseDir, grab_source: "auto", match_type: "title" });

      const err = await importQueueItem(queueId).catch((e) => e);

      // The folder is this release's, the file inside names another show: a review case, not a retry.
      expect(err).toBeInstanceOf(ImportIdentityMismatchError);
      expect(err.message).toMatch(/Better Call Saul.*doesn't name "Breaking Bad"/);
      expect(fs.existsSync(wrong)).toBe(true);
      expect(removeQueueItemDownload).not.toHaveBeenCalled();
      expect(await db.prepare("SELECT id FROM queue WHERE id = ?").get(queueId)).toBeDefined();
    });

    it("lets a manual import place whatever file the admin chose", async () => {
      setSetting("strictReleaseIdentity.series", "enforce");
      const folder = await insertRootFolder("series");
      const showId = await insertSeries("Breaking Bad", 2008, folder.id);
      const epId = await insertEpisode(showId, 1, 1);
      const chosen = writeDownloadFile("Better.Call.Saul.S01E01.1080p.WEB-GRP.mkv");
      const queueId = await insertQueueRow(showId, { episode_id: epId, title: "Breaking.Bad.S01E01.1080p.WEB-GRP" });

      await importQueueItem(queueId, chosen);

      expect((await db.prepare("SELECT has_file FROM episodes WHERE id = ?").get(epId) as any).has_file).toBe(1);
    });

    it("holds an automatic grab matched by indexer id only for a manual import while enforcing", async () => {
      const folder = await insertRootFolder("movie");
      const movie = await insertMovie({ root_folder_id: folder.id });
      writeDownloadFile("Some.Other.Name.1999.1080p.WEB-GRP.mkv");

      setSetting("strictReleaseIdentity.movie", "enforce");
      const auto = await insertQueueRow(movie.id, { title: "Some.Other.Name.1999.1080p.WEB-GRP", match_type: "id", grab_source: "auto" });
      const err = await importQueueItem(auto).catch((e) => e);
      expect(err).toBeInstanceOf(ImportSkippedError);
      expect(err.message).toMatch(/indexer's id only/);
      expect(await db.prepare("SELECT id FROM queue WHERE id = ?").get(auto)).toBeDefined();

      // The admin's own interactive grab imports as before: neither the id-only hold nor the file gate applies to the
      // file of the folder the client reported.
      const reported = writeDownloadFile(path.join("Some.Other.Name.1999.1080p.WEB-GRP", "Some.Other.Name.1999.1080p.WEB-GRP.mkv"), "reported");
      const interactive = await insertQueueRow(movie.id, {
        title: "Some.Other.Name.1999.1080p.WEB-GRP",
        match_type: "id",
        grab_source: "interactive",
        download_path: path.dirname(reported),
      });
      await importQueueItem(interactive);
      expect((await db.prepare("SELECT has_file FROM media_items WHERE id = ?").get(movie.id) as any).has_file).toBe(1);

      // With no path reported, the file came from a search of the whole downloads folder and could be another
      // download's: it is checked against the title like any other (the admin's way round it is a manual import).
      await db.prepare("UPDATE media_items SET has_file = 0, path = NULL WHERE id = ?").run(movie.id);
      fs.rmSync(reported, { force: true });
      writeDownloadFile("Some.Other.Name.1999.1080p.WEB-GRP.mkv");
      const noPath = await insertQueueRow(movie.id, { title: "Some.Other.Name.1999.1080p.WEB-GRP", match_type: "id", grab_source: "interactive" });
      const refused = await importQueueItem(noPath).catch((e) => e);
      expect(refused.constructor.name).toBe("ImportIdentityMismatchError");
      expect((await db.prepare("SELECT has_file FROM media_items WHERE id = ?").get(movie.id) as any).has_file).toBe(0);
    });

    it("in log mode imports an id-only automatic grab, logging only", async () => {
      const folder = await insertRootFolder("movie");
      const movie = await insertMovie({ root_folder_id: folder.id });
      writeDownloadFile("Some.Other.Name.1999.1080p.WEB-GRP.mkv");
      setSetting("strictReleaseIdentity.movie", "log");
      const auto = await insertQueueRow(movie.id, { title: "Some.Other.Name.1999.1080p.WEB-GRP", match_type: "id", grab_source: "auto" });
      await importQueueItem(auto);
      expect((await db.prepare("SELECT has_file FROM media_items WHERE id = ?").get(movie.id) as any).has_file).toBe(1);
    });

    it("leaves a reported disc image for a manual import instead of failing the download", async () => {
      const folder = await insertRootFolder("movie");
      const movie = await insertMovie({ root_folder_id: folder.id });
      writeDownloadFile("The.Matrix.1999.720p.HDTV-OLD.mkv");
      const iso = writeDownloadFile("The.Matrix.1999.BluRay-GRP.iso");
      const queueId = await insertQueueRow(movie.id, { title: "The.Matrix.1999.BluRay-GRP", download_path: iso });

      const err = await importQueueItem(queueId).catch((e) => e);

      expect(err).toBeInstanceOf(ImportSkippedError);
      expect(err.message).toMatch(/not a file type this library imports/);
      expect((await db.prepare("SELECT has_file FROM media_items WHERE id = ?").get(movie.id) as any).has_file).toBe(0);
    });
  });

  describe("season packs", () => {
    it("keeps a multi-season pack's other season on disk instead of deleting it with the download", async () => {
      setSetting("removeCompletedDownloads", "1");
      const folder = await insertRootFolder("series");
      const showId = await insertSeries("Show", 2015, folder.id);
      await insertEpisode(showId, 1, 1);
      await insertEpisode(showId, 2, 1);
      const pack = "Show.S01-S02.COMPLETE.1080p.WEB-GRP";
      writeDownloadFile(path.join(pack, "Show.S01E01.1080p.WEB-GRP.mkv"), "s1e1");
      const s2 = writeDownloadFile(path.join(pack, "Show.S02E01.1080p.WEB-GRP.mkv"), "s2e1");
      const queueId = await insertQueueRow(showId, { title: pack, season_number: 1, download_path: path.join(downloadsDir, pack) });

      await importQueueItem(queueId);

      expect((await db.prepare("SELECT has_file FROM episodes WHERE media_item_id = ? AND season_number = 1").get(showId) as any).has_file).toBe(1);
      expect((await db.prepare("SELECT has_file FROM episodes WHERE media_item_id = ? AND season_number = 2").get(showId) as any).has_file).toBe(0);
      expect(fs.existsSync(s2)).toBe(true);
      expect(removeQueueItemDownload).toHaveBeenCalledTimes(1);
      expect(removeQueueItemDownload.mock.calls[0][1]).toBe(false); // data kept
    });

    it("places the show's own files of a pack and leaves another show's in the download when enforcing", async () => {
      setSetting("strictReleaseIdentity.series", "enforce");
      const folder = await insertRootFolder("series");
      const showId = await insertSeries("Show", 2015, folder.id);
      await insertEpisode(showId, 1, 1);
      await insertEpisode(showId, 1, 2);
      const pack = "Show.S01.1080p.WEB-GRP";
      writeDownloadFile(path.join(pack, "Show.S01E01.1080p.WEB-GRP.mkv"), "e1");
      const other = writeDownloadFile(path.join(pack, "Other.Show.S01E02.1080p.WEB-GRP.mkv"), "another show's e2");

      const result = await placeSeasonPackFiles({ itemId: showId, seasonNumber: 1, anchorFile: path.join(downloadsDir, pack, "Show.S01E01.1080p.WEB-GRP.mkv"), quality: null, releaseTitle: pack, downloadPath: path.join(downloadsDir, pack), verify: true });

      expect(result.episodeCount).toBe(1);
      expect(result.unmatchedCount).toBe(1);
      expect(fs.existsSync(other)).toBe(true);
    });

    it("refuses a pack every file of which names another show", async () => {
      setSetting("strictReleaseIdentity.series", "enforce");
      const folder = await insertRootFolder("series");
      const showId = await insertSeries("Show", 2015, folder.id);
      await insertEpisode(showId, 1, 1);
      const pack = "Show.S01.1080p.WEB-GRP";
      const anchor = writeDownloadFile(path.join(pack, "Other.Show.S01E01.1080p.WEB-GRP.mkv"));

      const err = await placeSeasonPackFiles({ itemId: showId, seasonNumber: 1, anchorFile: anchor, quality: null, releaseTitle: pack, downloadPath: path.join(downloadsDir, pack), verify: true }).catch((e) => e);

      expect(err).toBeInstanceOf(ImportIdentityMismatchError);
      expect(fs.existsSync(anchor)).toBe(true);
    });
  });
});

describe("import verification (Round 2) — review follow-ups", () => {
  let locateDownloadedFile: (typeof import("../src/services/importer.js"))["locateDownloadedFile"];
  let fileContradictsTarget: (typeof import("../src/services/importer.js"))["fileContradictsTarget"];
  let ImportIdentityMismatchError: (typeof import("../src/services/importer.js"))["ImportIdentityMismatchError"];

  beforeAll(async () => {
    ({ locateDownloadedFile, fileContradictsTarget, ImportIdentityMismatchError } = await import("../src/services/importer.js"));
  });

  beforeEach(() => {
    setSetting("strictReleaseIdentity", "");
    setSetting("strictReleaseIdentity.movie", "");
    setSetting("strictReleaseIdentity.series", "");
    setSetting("importDownloadsWideSearch", "");
  });

  async function insertSeries(title: string, year: number | null, rootFolderId: number | null): Promise<number> {
    const result = await db
      .prepare(`INSERT INTO media_items (type, title, sort_title, year, root_folder_id, monitored, has_file, status) VALUES ('series', ?, ?, ?, ?, 1, 0, 'missing')`)
      .run(title, title.toLowerCase(), year, rootFolderId);
    return Number(result.lastInsertRowid);
  }
  async function insertEpisode(showId: number, season: number, episode: number): Promise<number> {
    const result = await db
      .prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?, ?, ?, ?, 1, 0)`)
      .run(showId, season, episode, `S${season}E${episode}`);
    return Number(result.lastInsertRowid);
  }
  async function insertQueueRow(mediaItemId: number, overrides: Record<string, unknown> = {}): Promise<number> {
    const row = { episode_id: null, sub_item_id: null, season_number: null, title: "Some.Release.2020", quality: null, download_path: null, match_type: null, grab_source: null, ...overrides };
    const result = await db
      .prepare(
        `INSERT INTO queue (media_item_id, episode_id, sub_item_id, season_number, title, quality, download_path, match_type, grab_source, status) VALUES (?,?,?,?,?,?,?,?,?, 'downloaded')`
      )
      .run(mediaItemId, row.episode_id, row.sub_item_id, row.season_number, row.title, row.quality, row.download_path, row.match_type, row.grab_source);
    return Number(result.lastInsertRowid);
  }

  it("imports an id-confirmed grab whose title also matches under enforce; only an id-ONLY grab is held", async () => {
    setSetting("strictReleaseIdentity.movie", "enforce");
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    writeDownloadFile("The.Matrix.1999.1080p.BluRay-GRP.mkv");
    // grab() records 'title' for such a release even when the indexer id matched too (see releaseIdentity).
    const row = await insertQueueRow(movie.id, { title: "The.Matrix.1999.1080p.BluRay-GRP", match_type: "title", grab_source: "auto" });
    await importQueueItem(row);
    expect((await db.prepare("SELECT has_file FROM media_items WHERE id = ?").get(movie.id) as any).has_file).toBe(1);
  });

  it("looks inside a reported archive's extraction folder instead of calling the archive unsupported", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    const rar = writeDownloadFile("The.Matrix.1999.1080p.BluRay-GRP.rar", "rar bytes");
    const extracted = writeDownloadFile(path.join("The.Matrix.1999.1080p.BluRay-GRP", "The.Matrix.1999.1080p.BluRay-GRP.mkv"), "the movie");
    unpackDownloadedArchives.mockResolvedValue({ extracted: [rar], failed: [] });

    expect(locateDownloadedFile("The.Matrix.1999.1080p.BluRay-GRP", "movie", undefined, rar)).toEqual({ file: extracted });

    const queueId = await insertQueueRow(movie.id, { title: "The.Matrix.1999.1080p.BluRay-GRP", download_path: rar });
    await importQueueItem(queueId);
    const row = (await db.prepare("SELECT has_file, path FROM media_items WHERE id = ?").get(movie.id)) as any;
    expect(Number(row.has_file)).toBe(1);
    expect(fs.readFileSync(row.path, "utf-8")).toBe("the movie");
  });

  it("treats a folder holding only a disc image like a reported disc image: manual import, not a failed release", () => {
    const releaseDir = path.join(downloadsDir, "The.Matrix.1999.COMPLETE.BLURAY-GRP");
    writeDownloadFile(path.join("The.Matrix.1999.COMPLETE.BLURAY-GRP", "The.Matrix.1999.iso"));
    writeDownloadFile(path.join("The.Matrix.1999.COMPLETE.BLURAY-GRP", "release.nfo"));
    expect(locateDownloadedFile("The.Matrix.1999.COMPLETE.BLURAY-GRP", "movie", undefined, releaseDir)).toEqual({ file: null, reason: "unsupported-extension" });
  });

  it("keeps a show whose title contains an extras word, and never lets the extras filter leave only a promo", () => {
    const tv = path.join(downloadsDir, "tv");
    writeDownloadFile(path.join("tv", "Other.Show.S02E03.720p.HDTV-GRP.mkv"));
    const tpb = writeDownloadFile(path.join("tv", "Trailer.Park.Boys.S01E01.720p.HDTV-GRP.mkv"));
    expect(findDownloadedFile("Trailer.Park.Boys.S01E01.720p.HDTV-GRP", "series", { season: 1, episode: 1 }, tv, { category: "tv" })).toBe(tpb);
    expect(findDownloadedFile("Trailer.Park.Boys.S01E01.720p.HDTV-GRP", "series", { season: 1, episode: 1 })).toBe(tpb);

    const release = "Show.S01E05.1080p.WEB-GRP";
    const episode = writeDownloadFile(path.join(release, "Show.S01E05.The.Trailer.1080p.WEB-GRP.mkv"), "the episode");
    writeDownloadFile(path.join(release, "RARBG.mp4"), "promo");
    expect(findDownloadedFile(release, "series", { season: 1, episode: 5 }, path.join(downloadsDir, release))).toBe(episode);

    const movie = "Trailer.Park.Boys.The.Movie.2006.1080p.BluRay-GRP";
    const feature = writeDownloadFile(path.join(movie, "Trailer.Park.Boys.The.Movie.2006.1080p.BluRay-GRP.mkv"), "feature");
    writeDownloadFile(path.join(movie, "RARBG.mp4"), "promo");
    expect(findDownloadedFile(movie, "movie", undefined, path.join(downloadsDir, movie))).toBe(feature);
  });

  it("keeps a scene group-prefixed file and a title-only file for a token-less show", () => {
    const own = "24.S01E03.720p.HDTV-GRP";
    const sceneNamed = writeDownloadFile(path.join(own, "grp-24.s01e03.mkv"));
    expect(findDownloadedFile(own, "series", { season: 1, episode: 3 }, path.join(downloadsDir, own))).toBe(sceneNamed);

    const dvd = "24.S01E03.DVDRip-GRP";
    const titled = writeDownloadFile(path.join(dvd, "Day 1 - 2.00 AM - 3.00 AM.mkv"));
    expect(findDownloadedFile(dvd, "series", { season: 1, episode: 3 }, path.join(downloadsDir, dvd))).toBe(titled);

    const tv = path.join(downloadsDir, "tv");
    const er = writeDownloadFile(path.join("tv", "E.R.S01E01.720p.HDTV-GRP.mkv"));
    expect(findDownloadedFile("ER.S01E01.720p.HDTV-GRP", "series", { season: 1, episode: 1 }, tv, { category: "tv" })).toBe(er);
  });

  it("tells numbered downloads apart by year even beside a 10bit tag", () => {
    writeDownloadFile("Dune.2021.10bit.1080p.WEB-GRP.mkv");
    expect(findDownloadedFile("Dune.Part.Two.2024.10bit.1080p.WEB-GRP", "movie")).toBeNull();
    expect(findDownloadedFile("Dune.Part.Two.2024.1080p.WEB-GRP", "movie")).toBeNull();
  });

  describe("fileContradictsTarget", () => {
    it("accepts scene group-prefixed names, episode-title-only names in the show's folder, and a film inside its collection folder", () => {
      setSetting("strictReleaseIdentity.movie", "enforce");
      setSetting("strictReleaseIdentity.series", "enforce");
      const heat = { type: "movie", title: "Heat", year: 1995, externalIds: {} };
      expect(fileContradictsTarget(writeDownloadFile(path.join("Heat.1995.1080p.BluRay.x264-SPARKS", "sparks-heat.1080p.mkv")), { releaseTitle: "Heat.1995.1080p.BluRay.x264-SPARKS" }, heat)).toBeNull();

      const bb = { type: "series", title: "Breaking Bad", year: 2008, externalIds: {} };
      const packCtx = { releaseTitle: "Breaking.Bad.S01.1080p.WEB-GRP" };
      expect(fileContradictsTarget(writeDownloadFile(path.join("Breaking.Bad.S01.1080p.WEB-GRP", "Episode 2 - Cat's in the Bag.mkv")), packCtx, bb)).toBeNull();
      expect(fileContradictsTarget(writeDownloadFile(path.join("Breaking.Bad.S01E02.1080p.WEB-GRP", "Cat's in the Bag.mkv")), { releaseTitle: "Breaking.Bad.S01E02.1080p.WEB-GRP" }, bb)).toBeNull();
      // ...but the same title-only name inside another show's folder is that show's.
      expect(fileContradictsTarget(writeDownloadFile(path.join("Better.Call.Saul.S01.1080p.WEB-GRP", "Episode 1 - Pilot.mkv")), packCtx, bb)).toMatch(/folder "Better\.Call\.Saul/);

      const alien = { type: "movie", title: "Alien", year: 1979, externalIds: {} };
      const quad = path.join(downloadsDir, "Alien.Quadrilogy.1979-1997.1080p.BluRay-GRP");
      expect(fileContradictsTarget(writeDownloadFile(path.join("Alien.Quadrilogy.1979-1997.1080p.BluRay-GRP", "Alien.1979.1080p.BluRay-GRP.mkv")), { releaseTitle: "Alien.Quadrilogy.1979-1997.1080p.BluRay-GRP", downloadPath: quad }, alien)).toBeNull();
    });

    it("looks past a 'Season 1' folder to the pack folder", () => {
      setSetting("strictReleaseIdentity.series", "enforce");
      const friends = { type: "series", title: "Friends", year: 1994, externalIds: {} };
      const ctx = { releaseTitle: "Friends.S01.COMPLETE.1080p-GRP" };
      expect(fileContradictsTarget(writeDownloadFile(path.join("Friends.S01.COMPLETE.1080p-GRP", "Season 1", "Friends.S01E01.1080p-GRP.mkv")), ctx, friends)).toBeNull();
      expect(fileContradictsTarget(writeDownloadFile(path.join("Friends.S01.COMPLETE.1080p-GRP", "Season 1", "a8f7d6c1.mkv")), ctx, friends)).toBeNull();
      expect(fileContradictsTarget(writeDownloadFile(path.join("Better.Call.Saul.S01.COMPLETE.1080p-GRP", "Season 1", "a8f7d6c1.mkv")), ctx, friends)).toMatch(/folder "Better\.Call\.Saul/);
    });
  });

  it("judges a pack's files before mapping them, so a foreign file never shadows the show's own", async () => {
    setSetting("strictReleaseIdentity.series", "enforce");
    const folder = await insertRootFolder("series");
    const showId = await insertSeries("Show", 2015, folder.id);
    await insertEpisode(showId, 1, 1);
    const pack = "Show.S01.1080p.WEB-GRP";
    const foreign = writeDownloadFile(path.join(pack, "Aaa.Other.Show.S01E01.1080p.WEB-GRP.mkv"), "another show");
    const own = writeDownloadFile(path.join(pack, "Show.S01E01.1080p.WEB-GRP.mkv"), "the episode");

    const result = await placeSeasonPackFiles({ itemId: showId, seasonNumber: 1, anchorFile: own, quality: null, releaseTitle: pack, downloadPath: path.join(downloadsDir, pack), verify: true });

    expect(result).toMatchObject({ episodeCount: 1, unmatchedCount: 1 });
    expect(fs.existsSync(foreign)).toBe(true);
    const ep = (await db.prepare("SELECT file_path FROM episodes WHERE media_item_id = ?").get(showId)) as any;
    expect(fs.readFileSync(ep.file_path, "utf-8")).toBe("the episode");
  });

  it("deletes a fully imported pack's data whatever a bundled special's name sorts as", async () => {
    setSetting("removeCompletedDownloads", "1");
    const folder = await insertRootFolder("series");
    for (const special of ["Show.S00E01.Special.mkv", "Zzz.Show.S00E01.Special.mkv"]) {
      removeQueueItemDownload.mockClear();
      const showId = await insertSeries(`Show ${special.length}`, 2015, folder.id);
      await insertEpisode(showId, 1, 1);
      const pack = `Show.${special.length}.S01.1080p.WEB-GRP`;
      writeDownloadFile(path.join(pack, `Show.${special.length}.S01E01.1080p.WEB-GRP.mkv`), "e1");
      writeDownloadFile(path.join(pack, special), "special, the larger file");
      const queueId = await insertQueueRow(showId, { title: pack, season_number: 1, download_path: path.join(downloadsDir, pack) });

      await importQueueItem(queueId);

      expect(removeQueueItemDownload.mock.calls[0][1]).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Round 19: no import destroys a library file or lands on a better one
// (backend parity audit MM1, MM2, MM4, MM8, MM9, MM10, MM24, DL1)
// ---------------------------------------------------------------------------

describe("Round 19 — an import never destroys a file (MM1, MM4)", () => {
  async function movieWithFile(folder: { id: number; path: string }, content: string) {
    const samePath = path.join(folder.path, "The Matrix (1999)", "The Matrix (1999).mkv");
    fs.mkdirSync(path.dirname(samePath), { recursive: true });
    fs.writeFileSync(samePath, content);
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 1, path: samePath });
    return { movie, samePath };
  }

  it("recycles an episode's old file when its upgrade lands on the same path", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Breaking Bad','breaking bad',?,1,1,'downloaded')`).run(folder.id))
        .lastInsertRowid
    );
    const oldPath = path.join(folder.path, "Breaking Bad", "Season 01", "Breaking Bad - S01E01 - Pilot.mkv");
    fs.mkdirSync(path.dirname(oldPath), { recursive: true });
    fs.writeFileSync(oldPath, "old episode");
    const epId = Number(
      (await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, file_path) VALUES (?,1,1,'Pilot',1,1,?)`).run(showId, oldPath)).lastInsertRowid
    );
    const src = writeDownloadFile("Breaking.Bad.S01E01.2160p.mkv", "new episode");

    const result = await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: src, quality: null });

    expect(result.destPath).toBe(oldPath);
    expect(fs.readFileSync(oldPath, "utf-8")).toBe("new episode");
    const recycled = (await db.prepare("SELECT * FROM recycle_bin WHERE original_path = ?").get(oldPath)) as any;
    expect(fs.readFileSync(recycled.recycle_path, "utf-8")).toBe("old episode");
  });

  it("refuses to overwrite a file nothing tracks, leaving it and the download alone", async () => {
    const folder = await insertRootFolder("movie");
    const occupied = path.join(folder.path, "The Matrix (1999)", "The Matrix (1999).mkv");
    fs.mkdirSync(path.dirname(occupied), { recursive: true });
    fs.writeFileSync(occupied, "the user's own copy, not known to AoNarr");
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 0 });
    const src = writeDownloadFile("The.Matrix.1999.2160p.mkv", "download");

    await expect(placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null })).rejects.toThrow(ImportSkippedError);

    expect(fs.readFileSync(occupied, "utf-8")).toBe("the user's own copy, not known to AoNarr");
    expect(fs.readFileSync(src, "utf-8")).toBe("download");
    expect(await db.prepare("SELECT * FROM recycle_bin").all()).toEqual([]);
    const row = (await db.prepare("SELECT has_file FROM media_items WHERE id = ?").get(movie.id)) as any;
    expect(Number(row.has_file)).toBe(0);
  });

  it("replaces a leftover copy of the same file (an import a restart cut off) through the recycle bin", async () => {
    const folder = await insertRootFolder("movie");
    const leftover = path.join(folder.path, "The Matrix (1999)", "The Matrix (1999).mkv");
    fs.mkdirSync(path.dirname(leftover), { recursive: true });
    fs.writeFileSync(leftover, "same-length");
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 0 });
    const src = writeDownloadFile("The.Matrix.1999.2160p.mkv", "SAME-LENGTH");

    await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null });

    expect(fs.readFileSync(leftover, "utf-8")).toBe("SAME-LENGTH");
    const recycled = (await db.prepare("SELECT * FROM recycle_bin WHERE original_path = ?").get(leftover)) as any;
    expect(fs.readFileSync(recycled.recycle_path, "utf-8")).toBe("same-length");
  });

  it("keeps the old file, and the download, when the recycle bin cannot take the old file", async () => {
    const folder = await insertRootFolder("movie");
    const { movie, samePath } = await movieWithFile(folder, "old");
    const blocker = path.join(libraryDir, "bin-blocker");
    fs.writeFileSync(blocker, "a regular file where the bin's folder would go");
    setSetting("recycleBinDir", blocker);
    const src = writeDownloadFile("The.Matrix.1999.2160p.mkv", "new");

    await expect(placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null })).rejects.toThrow(/recycle bin/);

    expect(fs.readFileSync(samePath, "utf-8")).toBe("old");
    expect(fs.readFileSync(src, "utf-8")).toBe("new");
    const row = (await db.prepare("SELECT path FROM media_items WHERE id = ?").get(movie.id)) as any;
    expect(row.path).toBe(samePath);
  });

  it("removes the folders a failed placement created", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 0 });

    await expect(
      placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: path.join(downloadsDir, "not-there.mkv"), quality: null })
    ).rejects.toThrow();

    expect(fs.existsSync(path.join(folder.path, "The Matrix (1999)"))).toBe(false);
  });
});

describe("Round 19 — an automatic import never puts a worse file over a better one (MM2)", () => {
  async function insertQueueRow(mediaItemId: number, overrides: Record<string, unknown> = {}): Promise<number> {
    const row = { title: "The.Matrix.1999.720p.HDTV.x264-GRP", quality: "HDTV-720p", download_path: null, grab_source: null, ...overrides };
    const result = await db
      .prepare(`INSERT INTO queue (media_item_id, title, quality, download_path, grab_source, status) VALUES (?,?,?,?,?, 'downloaded')`)
      .run(mediaItemId, row.title, row.quality, row.download_path, row.grab_source);
    return Number(result.lastInsertRowid);
  }

  async function remuxMovie() {
    const folder = await insertRootFolder("movie");
    const libraryFile = path.join(folder.path, "The Matrix (1999)", "The Matrix (1999).mkv");
    fs.mkdirSync(path.dirname(libraryFile), { recursive: true });
    fs.writeFileSync(libraryFile, "remux");
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 1, path: libraryFile });
    await db.prepare("UPDATE media_items SET quality = 'Remux-2160p' WHERE id = ?").run(movie.id);
    return { movie, libraryFile };
  }

  it("leaves a Remux-2160p file and the 720p download alone", async () => {
    const { movie, libraryFile } = await remuxMovie();
    const download = writeDownloadFile("The.Matrix.1999.720p.HDTV.x264-GRP.mkv", "hdtv");
    const queueId = await insertQueueRow(movie.id, { download_path: download });

    const err = await importQueueItem(queueId).catch((e) => e);

    expect(err).toBeInstanceOf(ImportSkippedError);
    expect(err.message).toMatch(/Not an upgrade/);
    expect(fs.readFileSync(libraryFile, "utf-8")).toBe("remux");
    expect(fs.existsSync(download)).toBe(true);
    const row = (await db.prepare("SELECT quality FROM media_items WHERE id = ?").get(movie.id)) as any;
    expect(row.quality).toBe("Remux-2160p");
  });

  it("imports the same release the admin picked from the interactive search", async () => {
    const { movie, libraryFile } = await remuxMovie();
    const download = writeDownloadFile("The.Matrix.1999.720p.HDTV.x264-GRP.mkv", "hdtv");
    const queueId = await insertQueueRow(movie.id, { download_path: download, grab_source: "interactive" });

    await importQueueItem(queueId);

    expect(fs.readFileSync(libraryFile, "utf-8")).toBe("hdtv");
    const row = (await db.prepare("SELECT quality FROM media_items WHERE id = ?").get(movie.id)) as any;
    expect(row.quality).toBe("HDTV-720p");
  });

  it("imports a file the admin chose in a manual import", async () => {
    const { movie, libraryFile } = await remuxMovie();
    const download = writeDownloadFile("The.Matrix.1999.720p.HDTV.x264-GRP.mkv", "hdtv");
    const queueId = await insertQueueRow(movie.id);

    await importQueueItem(queueId, download);

    expect(fs.readFileSync(libraryFile, "utf-8")).toBe("hdtv");
  });

  it("still replaces a file with the same quality (a repair, a repack, a retry)", async () => {
    const { movie, libraryFile } = await remuxMovie();
    await db.prepare("UPDATE media_items SET quality = 'HDTV-720p' WHERE id = ?").run(movie.id);
    const download = writeDownloadFile("The.Matrix.1999.720p.HDTV.x264-GRP.mkv", "again");
    const queueId = await insertQueueRow(movie.id, { download_path: download });

    await importQueueItem(queueId);

    expect(fs.readFileSync(libraryFile, "utf-8")).toBe("again");
  });

  it("clears the queue row of a download whose import finished before a restart cut off its clean-up", async () => {
    const { movie } = await remuxMovie();
    await db.prepare("UPDATE media_items SET file_release_title = ? WHERE id = ?").run("The.Matrix.1999.720p.HDTV.x264-GRP", movie.id);
    const queueId = await insertQueueRow(movie.id); // its download is gone: the file was moved into the library

    await importQueueItem(queueId);

    expect(await db.prepare("SELECT * FROM queue WHERE id = ?").get(queueId)).toBeUndefined();
  });
});

describe("Round 19 — the row is written before the slow steps (MM8)", () => {
  it("has the file in the library and on its row while ffprobe is still running", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id, has_file: 0 });
    const src = writeDownloadFile("The.Matrix.1999.1080p.mkv", "video");
    let finishProbe!: (info: object) => void;
    probeMediaInfo.mockReturnValue(new Promise((resolve) => { finishProbe = resolve; }));
    const expected = path.join(folder.path, "The Matrix (1999)", "The Matrix (1999).mkv");

    const placing = placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: "WEBDL-1080p" });

    await vi.waitFor(async () => {
      const row = (await db.prepare("SELECT has_file, path FROM media_items WHERE id = ?").get(movie.id)) as any;
      expect(Number(row.has_file)).toBe(1);
      expect(row.path).toBe(expected);
    });
    expect(fs.existsSync(expected)).toBe(true);
    expect(fs.existsSync(src)).toBe(false);

    finishProbe({ container: "mkv" });
    await placing;
    const done = (await db.prepare("SELECT media_info FROM media_items WHERE id = ?").get(movie.id)) as any;
    expect(JSON.parse(done.media_info)).toEqual({ container: "mkv" });
  });
});

describe("Round 19 — names that fit and read cleanly (MM9, MM10)", () => {
  const nameBytes = (p: string) => p.split(path.sep).map((s) => Buffer.byteLength(s));

  async function insertShowWithEpisode(folderId: number, showTitle: string, episodeTitle: string) {
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series',?,?,?,1,0,'missing')`).run(showTitle, showTitle.toLowerCase(), folderId))
        .lastInsertRowid
    );
    const epId = Number(
      (await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,1,?,1,0)`).run(showId, episodeTitle)).lastInsertRowid
    );
    return { showId, epId };
  }

  it("shortens a very long movie title so no name passes 255 bytes", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id, title: "A Very Long Title ".repeat(20).trim() });
    const src = writeDownloadFile("long.mkv");

    const { destPath } = await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null });

    expect(fs.existsSync(destPath)).toBe(true);
    expect(Math.max(...nameBytes(path.relative(folder.path, destPath)))).toBeLessThanOrEqual(255);
    expect(path.basename(destPath)).toMatch(/\.\.\. \(1999\)\.mkv$/);
  });

  it("shortens a long CJK title by bytes, not characters", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id, title: "漢".repeat(120) });
    const src = writeDownloadFile("cjk.mkv");

    const { destPath } = await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null });

    expect(fs.existsSync(destPath)).toBe(true);
    expect(Math.max(...nameBytes(path.relative(folder.path, destPath)))).toBeLessThanOrEqual(255);
  });

  it("shortens a long episode title first and keeps the season and episode number", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epId } = await insertShowWithEpisode(folder.id, "Breaking Bad", "An Episode Title ".repeat(20).trim());
    const src = writeDownloadFile("ep.mkv");

    const { destPath } = await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: src, quality: null });

    expect(fs.existsSync(destPath)).toBe(true);
    expect(Math.max(...nameBytes(path.relative(folder.path, destPath)))).toBeLessThanOrEqual(255);
    expect(path.basename(destPath)).toMatch(/^Breaking Bad - S01E01 - An Episode Title/);
  });

  it("leaves no empty () for a movie without a year", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id, year: null });
    const src = writeDownloadFile("x.mkv");

    const { destPath } = await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null });

    expect(path.relative(folder.path, destPath)).toBe(path.join("The Matrix", "The Matrix.mkv"));
  });

  it("leaves no dangling dash for an episode that has no title yet", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epId } = await insertShowWithEpisode(folder.id, "Breaking Bad", "");
    const src = writeDownloadFile("ep.mkv");

    const { destPath } = await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: src, quality: null });

    expect(path.basename(destPath)).toBe("Breaking Bad - S01E01.mkv");
  });

  it("does not hide a show whose title starts with a dot", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epId } = await insertShowWithEpisode(folder.id, ".hack//SIGN", "Role Play");
    const src = writeDownloadFile("ep.mkv");

    const { destPath } = await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: src, quality: null });

    for (const segment of path.relative(folder.path, destPath).split(path.sep)) expect(segment.startsWith(".")).toBe(false);
  });
});

describe("Round 19 — only the download the client reported is trusted (MM24, DL1)", () => {
  beforeEach(() => setSetting("strictReleaseIdentity.movie", "enforce"));
  afterEach(() => setSetting("strictReleaseIdentity.movie", ""));

  async function insertQueueRow(mediaItemId: number, overrides: Record<string, unknown> = {}): Promise<number> {
    const row = { title: "Some.Release.2020", quality: null, download_path: null, grab_source: null, ...overrides };
    const result = await db
      .prepare(`INSERT INTO queue (media_item_id, title, quality, download_path, grab_source, status) VALUES (?,?,?,?,?, 'downloaded')`)
      .run(mediaItemId, row.title, row.quality, row.download_path, row.grab_source);
    return Number(result.lastInsertRowid);
  }

  it("does not take a file from a usenet client's _UNPACK_ or _FAILED_ working folder", () => {
    writeDownloadFile(path.join("_UNPACK_The.Matrix.1999.1080p", "The.Matrix.1999.1080p.mkv"));
    writeDownloadFile(path.join("_FAILED_The.Matrix.1999.1080p", "The.Matrix.1999.1080p.mkv"));
    expect(findDownloadedFile("The Matrix 1999 1080p", "movie")).toBeNull();

    const finished = writeDownloadFile("The.Matrix.1999.1080p.mkv");
    expect(findDownloadedFile("The Matrix 1999 1080p", "movie")).toBe(finished);
  });

  it("checks an interactive grab's file when the client's path is missing and another download is picked instead", async () => {
    const { ImportIdentityMismatchError } = await import("../src/services/importer.js");
    setSetting("strictReleaseIdentity.movie", "enforce");
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id, title: "The Italian Job", sort_title: "the italian job", year: 2003 });
    const other = writeDownloadFile(path.join("The.Matrix.Reloaded.2003.1080p.BluRay.x264-OTHER", "The.Matrix.Reloaded.2003.1080p.BluRay.x264-OTHER.mkv"), "someone else's");
    const queueId = await insertQueueRow(movie.id, {
      title: "The.Italian.Job.2003.1080p.BluRay.x264-GRP",
      download_path: path.join(downloadsDir, "gone-after-a-bad-path-mapping"),
      grab_source: "interactive",
    });

    const err = await importQueueItem(queueId).catch((e) => e);

    expect(err).toBeInstanceOf(ImportIdentityMismatchError);
    expect(fs.readFileSync(other, "utf-8")).toBe("someone else's");
    const row = (await db.prepare("SELECT has_file FROM media_items WHERE id = ?").get(movie.id)) as any;
    expect(Number(row.has_file)).toBe(0);
  });

  it("still imports an interactive grab's file from the folder the client reported, whatever it is named", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id, title: "The Italian Job", sort_title: "the italian job", year: 2003 });
    const file = writeDownloadFile(path.join("The.Italian.Job.2003.1080p.BluRay.x264-GRP", "whatever.mkv"), "the film");
    const queueId = await insertQueueRow(movie.id, {
      title: "The.Italian.Job.2003.1080p.BluRay.x264-GRP",
      download_path: path.dirname(file),
      grab_source: "interactive",
    });

    await importQueueItem(queueId);

    const row = (await db.prepare("SELECT has_file, path FROM media_items WHERE id = ?").get(movie.id)) as any;
    expect(Number(row.has_file)).toBe(1);
    expect(fs.readFileSync(row.path, "utf-8")).toBe("the film");
  });
});

// ---------------------------------------------------------------------------
// Round 19, review follow-ups: multi-file imports never stop half way, an album is not downgraded
// ---------------------------------------------------------------------------

describe("Round 19 — multi-file imports and the recycle bin (review follow-ups)", () => {
  async function insertShowWithEpisodes(folderId: number, count: number) {
    const showId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series','Show','show',?,1,0,'missing')`).run(folderId))
        .lastInsertRowid
    );
    const episodes: number[] = [];
    for (let n = 1; n <= count; n++) {
      episodes.push(
        Number((await db.prepare(`INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?,1,?,?,1,0)`).run(showId, n, `Ep${n}`)).lastInsertRowid)
      );
    }
    return { showId, episodes };
  }

  async function insertArtistAlbumWithTracks(folderId: number, tracks: number) {
    const artistId = Number(
      (await db.prepare(`INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('artist','Some Artist','some artist',?,1,0,'missing')`).run(folderId))
        .lastInsertRowid
    );
    const albumId = Number(
      (await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file) VALUES (?, 'Some Album', 1, 0)").run(artistId)).lastInsertRowid
    );
    for (let n = 1; n <= tracks; n++) await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title) VALUES (?, ?, ?)").run(albumId, n, `Track ${n}`);
    return { artistId, albumId };
  }

  it("a season pack imports around a destination holding a file nothing tracks, instead of stopping half way", async () => {
    const folder = await insertRootFolder("series");
    const { showId, episodes } = await insertShowWithEpisodes(folder.id, 3);
    const occupied = path.join(folder.path, "Show", "Season 01", "Show - S01E02 - Ep2.mkv");
    fs.mkdirSync(path.dirname(occupied), { recursive: true });
    fs.writeFileSync(occupied, "the user's own copy of episode two, not known to AoNarr");
    const anchor = writeDownloadFile(path.join("Show.S01.PACK", "Show.S01E01.mkv"), "one");
    const second = writeDownloadFile(path.join("Show.S01.PACK", "Show.S01E02.mkv"), "two");
    writeDownloadFile(path.join("Show.S01.PACK", "Show.S01E03.mkv"), "three");

    const result = await placeSeasonPackFiles({ itemId: showId, seasonNumber: 1, anchorFile: anchor, quality: null });

    expect(result.episodeCount).toBe(2);
    const has = async (id: number) => Number(((await db.prepare("SELECT has_file FROM episodes WHERE id = ?").get(id)) as any).has_file);
    expect([await has(episodes[0]), await has(episodes[1]), await has(episodes[2])]).toEqual([1, 0, 1]);
    expect(fs.readFileSync(occupied, "utf-8")).toBe("the user's own copy of episode two, not known to AoNarr");
    expect(fs.readFileSync(second, "utf-8")).toBe("two");
    expect(Number(((await db.prepare("SELECT has_file FROM media_items WHERE id = ?").get(showId)) as any).has_file)).toBe(1);
  });

  it("an album with a destination holding a file nothing tracks is refused before any track moves", async () => {
    const folder = await insertRootFolder("artist");
    const { artistId, albumId } = await insertArtistAlbumWithTracks(folder.id, 3);
    const occupied = path.join(folder.path, "Some Artist", "Some Album", "03 - Track 3.mp3");
    fs.mkdirSync(path.dirname(occupied), { recursive: true });
    fs.writeFileSync(occupied, "the user's own track three");
    const first = writeDownloadFile(path.join("Some.Album.MP3", "01 - Track 1.mp3"), "a");
    writeDownloadFile(path.join("Some.Album.MP3", "02 - Track 2.mp3"), "b");
    writeDownloadFile(path.join("Some.Album.MP3", "03 - Track 3.mp3"), "cc");

    await expect(placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: first, quality: null })).rejects.toThrow(ImportSkippedError);

    expect(fs.readFileSync(occupied, "utf-8")).toBe("the user's own track three");
    expect(fs.existsSync(first)).toBe(true);
    expect(fs.readdirSync(path.join(folder.path, "Some Artist", "Some Album"))).toEqual(["03 - Track 3.mp3"]);
    const placed = (await db.prepare("SELECT COUNT(*) AS c FROM tracks WHERE sub_item_id = ? AND has_file = 1").get(albumId)) as any;
    expect(Number(placed.c)).toBe(0);
  });

  it("an automatic import of an mp3 release does not replace a tracked flac album, a flac one does replace an mp3 album", async () => {
    const folder = await insertRootFolder("artist");
    const { artistId, albumId } = await insertArtistAlbumWithTracks(folder.id, 2);
    const flacAnchor = writeDownloadFile(path.join("Some.Album.FLAC", "01 - Track 1.flac"), "lossless one");
    writeDownloadFile(path.join("Some.Album.FLAC", "02 - Track 2.flac"), "lossless two");
    await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: flacAnchor, quality: null, releaseTitle: "Some Artist - Some Album [FLAC]" });

    const mp3Anchor = writeDownloadFile(path.join("Some.Album.MP3", "01 - Track 1.mp3"), "lossy one");
    writeDownloadFile(path.join("Some.Album.MP3", "02 - Track 2.mp3"), "lossy two");
    await expect(
      placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: mp3Anchor, quality: null, releaseTitle: "Some Artist - Some Album [MP3]", refuseDowngrade: true })
    ).rejects.toThrow(/Not an upgrade/);
    expect(fs.existsSync(mp3Anchor)).toBe(true);
    expect(fs.readdirSync(path.join(folder.path, "Some Artist", "Some Album")).sort()).toEqual(["01 - Track 1.flac", "02 - Track 2.flac"]);

    // The admin's own choice (no refuseDowngrade) still goes through, the flac files going to the recycle bin.
    await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: mp3Anchor, quality: null, releaseTitle: "Some Artist - Some Album [MP3]" });
    expect(fs.existsSync(path.join(folder.path, "Some Artist", "Some Album", "01 - Track 1.mp3"))).toBe(true);

    // And lossless over lossy is an upgrade for an automatic import too.
    const flacAgain = writeDownloadFile(path.join("Some.Album.FLAC", "01 - Track 1.flac"), "lossless one again");
    writeDownloadFile(path.join("Some.Album.FLAC", "02 - Track 2.flac"), "lossless two again");
    await placeAlbumFiles({ itemId: artistId, subItemId: albumId, anchorFile: flacAgain, quality: null, releaseTitle: "Some Artist - Some Album [FLAC]", refuseDowngrade: true });
    expect(fs.existsSync(path.join(folder.path, "Some Artist", "Some Album", "01 - Track 1.flac"))).toBe(true);
  });

  it("lists a failed usenet job's file for a manual import, though the automatic search passes it over", () => {
    const failed = writeDownloadFile(path.join("_FAILED_Some.Movie.2020", "Some.Movie.2020.mkv"));

    expect(findDownloadedFile("Some Movie 2020", "movie")).toBeNull();
    expect(listDownloadedFileCandidates("movie").map((c) => c.path)).toContain(failed);
  });
});

// ---------------------------------------------------------------------------
// Round 20 review follow-ups: what AoNarr cannot see is not the release's fault; hardlinked torrents are tagged
// ---------------------------------------------------------------------------

describe("Round 20 — a download AoNarr cannot see does not fail the release (DL8)", () => {
  async function queueRow(mediaItemId: number, downloadPath: string | null) {
    const result = await db
      .prepare(`INSERT INTO queue (media_item_id, title, quality, download_path, status) VALUES (?, 'The.Matrix.1999.1080p.WEB-GRP', NULL, ?, 'downloaded')`)
      .run(mediaItemId, downloadPath);
    return Number(result.lastInsertRowid);
  }

  it("parks the row for a manual import when the client's folder is not there for AoNarr (a mount or mapping problem)", async () => {
    const { ReleaseFaultError } = await import("../src/services/importer.js");
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    const queueId = await queueRow(movie.id, path.join(downloadsDir, "not-visible-here"));

    const err = await importQueueItem(queueId).catch((e) => e);

    expect(err).toBeInstanceOf(ImportSkippedError);
    expect(err).not.toBeInstanceOf(ReleaseFaultError);
    expect(err.message).toMatch(/cannot see.*Remote Path Mappings/);
  });

  it("parks the row when the client's folder is there but empty", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    const empty = path.join(downloadsDir, "The.Matrix.1999.1080p.WEB-GRP");
    fs.mkdirSync(empty, { recursive: true });
    const queueId = await queueRow(movie.id, empty);

    const err = await importQueueItem(queueId).catch((e) => e);

    expect(err).toBeInstanceOf(ImportSkippedError);
    expect(err.message).toMatch(/nothing is in it/);
  });

  it("still blames the release when its folder holds files and none of them is importable", async () => {
    const { ReleaseFaultError } = await import("../src/services/importer.js");
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    const dir = path.join(downloadsDir, "The.Matrix.1999.1080p.WEB-GRP");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "readme.nfo"), "no video here");
    const queueId = await queueRow(movie.id, dir);

    const err = await importQueueItem(queueId).catch((e) => e);

    expect(err).toBeInstanceOf(ReleaseFaultError);
  });
});

describe("Round 20 — a hardlink-imported torrent is marked so its data can go after seeding (DL6)", () => {
  async function importMovieAs(strategy: string) {
    setSetting("importStrategy", strategy);
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    const dir = path.join(downloadsDir, "The.Matrix.1999.1080p.WEB-GRP");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "The.Matrix.1999.1080p.WEB-GRP.mkv"), "the film");
    const result = await db
      .prepare("INSERT INTO queue (media_item_id, title, download_id, download_path, status) VALUES (?, 'The.Matrix.1999.1080p.WEB-GRP', ?, ?, 'downloaded')")
      .run(movie.id, "a".repeat(40), dir);
    await importQueueItem(Number(result.lastInsertRowid));
  }

  it("marks the download after a complete hardlink import, and leaves it in the client", async () => {
    await importMovieAs("hardlink");
    expect(markDownloadImported).toHaveBeenCalledTimes(1);
    expect(removeQueueItemDownload).not.toHaveBeenCalled();
  });

  it("marks nothing after a move import", async () => {
    await importMovieAs("move");
    expect(markDownloadImported).not.toHaveBeenCalled();
  });

  it("marks nothing after a symlink import: the library points at that data", async () => {
    await importMovieAs("symlink");
    expect(markDownloadImported).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Round 25: one folder per show (MM11), naming settings (MM15), multi-episode files (MM25)
// ---------------------------------------------------------------------------

describe("a show keeps one folder (MM11)", () => {
  async function insertShow(folderId: number, title: string, episodes: number): Promise<{ showId: number; epIds: number[] }> {
    const showId = Number(
      (await db.prepare("INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series', ?, ?, ?, 1, 0, 'missing')").run(title, title.toLowerCase(), folderId))
        .lastInsertRowid
    );
    const epIds: number[] = [];
    for (let n = 1; n <= episodes; n++) {
      epIds.push(
        Number((await db.prepare("INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?, 1, ?, ?, 1, 0)").run(showId, n, `Ep ${n}`)).lastInsertRowid)
      );
    }
    return { showId, epIds };
  }

  it("imports the second episode into the first one's folder after the title was corrected", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epIds } = await insertShow(folder.id, "Agents of SHIELD", 2);

    const first = await placeFile({ itemId: showId, episodeId: epIds[0], subItemId: null, sourceFile: writeDownloadFile("a.mkv"), quality: "HDTV-720p" });
    await db.prepare("UPDATE media_items SET title = ? WHERE id = ?").run("Marvel's Agents of S.H.I.E.L.D.", showId);
    const second = await placeFile({ itemId: showId, episodeId: epIds[1], subItemId: null, sourceFile: writeDownloadFile("b.mkv"), quality: "HDTV-720p" });

    expect(path.dirname(path.dirname(second.destPath))).toBe(path.dirname(path.dirname(first.destPath)));
    expect(fs.readdirSync(folder.path)).toEqual(["Agents of SHIELD"]);
    expect(((await db.prepare("SELECT library_folder FROM media_items WHERE id = ?").get(showId)) as any).library_folder).toBe("Agents of SHIELD");
    // The file name follows the title; the folder does not.
    expect(path.basename(second.destPath)).toBe("Marvel's Agents of S.H.I.E.L.D. - S01E02 - Ep 2.mkv");
  });

  it("uses the folder the show's files are already in when none is stored (a library that was there first)", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epIds } = await insertShow(folder.id, "Real Name", 2);
    const existing = path.join(folder.path, "Old Folder Name", "Season 01", "x.mkv");
    fs.mkdirSync(path.dirname(existing), { recursive: true });
    fs.writeFileSync(existing, "x");
    await db.prepare("UPDATE episodes SET has_file = 1, file_path = ? WHERE id = ?").run(existing, epIds[0]);

    const placed = await placeFile({ itemId: showId, episodeId: epIds[1], subItemId: null, sourceFile: writeDownloadFile("b.mkv"), quality: null });

    expect(placed.destPath.startsWith(path.join(folder.path, "Old Folder Name") + path.sep)).toBe(true);
  });

  it("does not move the show to a new folder when it is organized after a title change", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epIds } = await insertShow(folder.id, "Old Title", 1);
    await placeFile({ itemId: showId, episodeId: epIds[0], subItemId: null, sourceFile: writeDownloadFile("a.mkv"), quality: null });
    await db.prepare("UPDATE media_items SET title = ? WHERE id = ?").run("New Title", showId);

    const result = await renameOneMediaItem(showId);

    expect(result.renamed).toHaveLength(1);
    expect(result.renamed[0].to).toBe(path.join(folder.path, "Old Title", "Season 01", "New Title - S01E01 - Ep 1.mkv"));
    expect(fs.readdirSync(folder.path)).toEqual(["Old Title"]);
  });
});

describe("naming settings (MM15)", () => {
  it("writes a colon as the setting says", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ title: "Mission: Impossible", year: 1996, root_folder_id: folder.id });
    const place = async (name: string) =>
      (await placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: writeDownloadFile(name), quality: null })).destPath;

    expect(path.basename(await place("a.mkv"))).toBe("Mission - Impossible (1996).mkv");
    const cases = [
      ["dash", "Mission- Impossible (1996).mkv"],
      ["delete", "Mission Impossible (1996).mkv"],
      ["smart", "Mission - Impossible (1996).mkv"],
      ["spaceDash", "Mission - Impossible (1996).mkv"],
    ] as const;
    for (const [setting, expected] of cases) {
      setSetting("namingColonReplacement", setting);
      await db.prepare("UPDATE media_items SET has_file = 0, path = NULL WHERE id = ?").run(movie.id);
      expect(path.basename(await place(`${setting}.mkv`)), setting).toBe(expected);
    }
    setSetting("namingColonReplacement", "");
  });

  it("puts the release group and full quality in a name through the new tokens", async () => {
    const folder = await insertRootFolder("movie");
    setSetting("namingMovieTemplate", "{Movie Title} ({Release Year})/{Movie Title} ({Release Year}) [{Quality Full}]-{Release Group}");
    const movie = await insertMovie({ title: "Film", year: 2020, root_folder_id: folder.id });

    const placed = await placeFile({
      itemId: movie.id,
      episodeId: null,
      subItemId: null,
      sourceFile: writeDownloadFile("a.mkv"),
      quality: "WEBDL-1080p",
      releaseTitle: "Film.2020.1080p.WEB-DL.x264-GRP",
    });

    expect(path.basename(placed.destPath)).toBe("Film (2020) [WEBDL-1080p]-GRP.mkv");
    setSetting("namingMovieTemplate", "");
  });

  it("writes a two-episode file in the style the setting names", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare("INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series', 'Show', 'show', ?, 1, 0, 'missing')").run(folder.id)).lastInsertRowid
    );
    const ids: number[] = [];
    for (const n of [1, 2]) {
      ids.push(Number((await db.prepare("INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?, 1, ?, ?, 1, 0)").run(showId, n, `T${n}`)).lastInsertRowid));
    }
    setSetting("namingMultiEpisodeStyle", "prefixedRange");
    setSetting("namingSeriesTemplate", "{parentTitle}/Season {season:00}/{parentTitle} - S{season:00}E{episode:00}");

    const placed = await placeFile({ itemId: showId, episodeId: ids[0], subItemId: null, sourceFile: writeDownloadFile("Show.S01E01-E02.mkv"), quality: null });

    expect(path.basename(placed.destPath)).toBe("Show - S01E01-E02.mkv");
    setSetting("namingMultiEpisodeStyle", "");
    setSetting("namingSeriesTemplate", "");
  });
});

describe("an existing file with more episodes is not replaced by a single one (MM25)", () => {
  it("leaves the download for a manual import", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare("INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series', 'Show', 'show', ?, 1, 1, 'downloaded')").run(folder.id)).lastInsertRowid
    );
    const twoParter = path.join(folder.path, "Show", "Season 01", "Show - S01E01-02.mkv");
    fs.mkdirSync(path.dirname(twoParter), { recursive: true });
    fs.writeFileSync(twoParter, "x");
    const ids: number[] = [];
    for (const n of [1, 2]) {
      ids.push(
        Number(
          (await db.prepare("INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, file_path, quality) VALUES (?, 1, ?, ?, 1, 1, ?, 'WEBDL-720p')").run(showId, n, `T${n}`, twoParter))
            .lastInsertRowid
        )
      );
    }
    const src = writeDownloadFile("Show.S01E01.1080p.mkv");

    await expect(
      placeFile({ itemId: showId, episodeId: ids[0], subItemId: null, sourceFile: src, quality: "WEBDL-1080p", refuseDowngrade: true })
    ).rejects.toThrow(/covers more episodes/);
    expect(fs.existsSync(src)).toBe(true);
    expect(fs.existsSync(twoParter)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Round 25, second part: what comes with a release (MM17), file dates (MM23), the checks of the file (MM20),
// the import reserve (MM18), the manual import's mode and warnings (MM26), album folders (MM16), the explicit folder move (MM11)
// ---------------------------------------------------------------------------

describe("the extras that came with a release (MM17)", () => {
  async function movieWithRelease(): Promise<{ src: string; movieId: number }> {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ title: "Film", year: 2020, root_folder_id: folder.id });
    const src = writeDownloadFile("Film.2020.1080p/Film.2020.1080p.mkv");
    writeDownloadFile("Film.2020.1080p/Film.2020.1080p.en.srt", "english");
    writeDownloadFile("Film.2020.1080p/Film.2020.1080p.nfo", "nfo");
    writeDownloadFile("Film.2020.1080p/Subs/2_French.srt", "french");
    writeDownloadFile("Film.2020.1080p/Subs/commentary.idx", "idx");
    return { src, movieId: movie.id };
  }

  it("copies the subtitles next to the file, named for it, when importExtraFiles is on", async () => {
    setSetting("importExtraFiles", "1");
    const { src, movieId } = await movieWithRelease();

    const placed = await placeFile({ itemId: movieId, episodeId: null, subItemId: null, sourceFile: src, quality: null });

    const names = fs.readdirSync(path.dirname(placed.destPath)).sort();
    expect(names).toEqual(["Film (2020).French.srt", "Film (2020).en.srt", "Film (2020).mkv"]);
    setSetting("importExtraFiles", "");
  });

  it("copies nothing by default", async () => {
    const { src, movieId } = await movieWithRelease();

    const placed = await placeFile({ itemId: movieId, episodeId: null, subItemId: null, sourceFile: src, quality: null });

    expect(fs.readdirSync(path.dirname(placed.destPath))).toEqual(["Film (2020).mkv"]);
  });

  it("takes the extensions the setting lists", async () => {
    setSetting("importExtraFiles", "1");
    setSetting("importExtraFileExtensions", "srt, idx");
    const { src, movieId } = await movieWithRelease();

    const placed = await placeFile({ itemId: movieId, episodeId: null, subItemId: null, sourceFile: src, quality: null });

    expect(fs.readdirSync(path.dirname(placed.destPath))).toContain("Film (2020).commentary.idx");
    setSetting("importExtraFiles", "");
    setSetting("importExtraFileExtensions", "");
  });
});

describe("the file's date (MM23)", () => {
  it("dates an episode by its air date when fileDate is set, and leaves the download time otherwise", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare("INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series', 'Show', 'show', ?, 1, 0, 'missing')").run(folder.id)).lastInsertRowid
    );
    const ids: number[] = [];
    for (const n of [1, 2]) {
      ids.push(Number((await db.prepare("INSERT INTO episodes (media_item_id, season_number, episode_number, title, air_date, monitored, has_file) VALUES (?, 1, ?, ?, '2015-03-04', 1, 0)").run(showId, n, `T${n}`)).lastInsertRowid));
    }

    const plain = await placeFile({ itemId: showId, episodeId: ids[0], subItemId: null, sourceFile: writeDownloadFile("a.mkv"), quality: null });
    expect(fs.statSync(plain.destPath).mtime.getUTCFullYear()).toBeGreaterThan(2020);

    setSetting("fileDate", "utcAirDate");
    const dated = await placeFile({ itemId: showId, episodeId: ids[1], subItemId: null, sourceFile: writeDownloadFile("b.mkv"), quality: null });
    expect(fs.statSync(dated.destPath).mtime.toISOString()).toBe("2015-03-04T12:00:00.000Z");
    setSetting("fileDate", "");
  });
});

describe("the checks of the file an automatic import makes (MM20)", () => {
  it("lets a course carry its installers and a clip of a title with no known runtime through", async () => {
    const folder = await insertRootFolder("course");
    const courseId = Number(
      (await db.prepare("INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('course', 'Learn', 'learn', ?, 1, 0, 'missing')").run(folder.id)).lastInsertRowid
    );
    const lessonId = Number((await db.prepare("INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?, 1, 1, 'Intro', 1, 0)").run(courseId)).lastInsertRowid);
    const src = writeDownloadFile("Learn.Python.Course/Lesson 1.mkv");
    writeDownloadFile("Learn.Python.Course/tools/python-setup.exe");
    probeMediaInfo.mockResolvedValue({ durationSeconds: 45, videoCodec: "h264", audioStreams: [{}] });

    await expect(
      placeFile({ itemId: courseId, episodeId: lessonId, subItemId: null, sourceFile: src, quality: null, verify: { releaseTitle: "Learn.Python.Course", downloadPath: path.dirname(src) } })
    ).resolves.toBeTruthy();
  });

  async function importable(): Promise<{ src: string; movieId: number; ctx: { releaseTitle: string; downloadPath: string } }> {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ title: "Film", year: 2020, root_folder_id: folder.id });
    await db.prepare("UPDATE media_items SET runtime_minutes = 120 WHERE id = ?").run(movie.id);
    const src = writeDownloadFile("Film.2020.1080p.WEB-DL-GRP/Film.2020.1080p.WEB-DL-GRP.mkv");
    return { src, movieId: movie.id, ctx: { releaseTitle: "Film.2020.1080p.WEB-DL-GRP", downloadPath: path.dirname(src) } };
  }
  const place = (movieId: number, src: string, ctx: { releaseTitle: string; downloadPath: string }) =>
    placeFile({ itemId: movieId, episodeId: null, subItemId: null, sourceFile: src, quality: "WEBDL-1080p", verify: ctx });

  it("leaves a download that holds a program in it", async () => {
    const { src, movieId, ctx } = await importable();
    writeDownloadFile("Film.2020.1080p.WEB-DL-GRP/play-me.exe");

    await expect(place(movieId, src, ctx)).rejects.toThrow(/play-me\.exe.*rejected/);
    expect(fs.existsSync(src)).toBe(true);
  });

  it("also leaves one with an extension the admin listed, and allows the program when the check is off", async () => {
    const { src, movieId, ctx } = await importable();
    writeDownloadFile("Film.2020.1080p.WEB-DL-GRP/readme.xyz");
    setSetting("rejectedFileExtensions", "xyz");
    await expect(place(movieId, src, ctx)).rejects.toThrow(/readme\.xyz/);
    setSetting("rejectedFileExtensions", "");

    writeDownloadFile("Film.2020.1080p.WEB-DL-GRP/play-me.exe");
    setSetting("rejectDangerousFiles", "0");
    await expect(place(movieId, src, ctx)).resolves.toBeTruthy();
    setSetting("rejectDangerousFiles", "");
  });

  it("leaves a video far shorter than the film, and one with no audio, but not an unreadable one", async () => {
    const { src, movieId, ctx } = await importable();

    probeMediaInfo.mockResolvedValue({ durationSeconds: 20, videoCodec: "h264", audioStreams: [{}] });
    await expect(place(movieId, src, ctx)).rejects.toThrow(/too short/);

    probeMediaInfo.mockResolvedValue({ durationSeconds: 7200, videoCodec: "h264", audioStreams: [] });
    await expect(place(movieId, src, ctx)).rejects.toThrow(/no audio/);

    probeMediaInfo.mockResolvedValue(null);
    await expect(place(movieId, src, ctx)).resolves.toBeTruthy();
  });

  it("does not hold a manual import to them", async () => {
    const { src, movieId } = await importable();
    probeMediaInfo.mockResolvedValue({ durationSeconds: 20, videoCodec: "h264", audioStreams: [] });
    writeDownloadFile("Film.2020.1080p.WEB-DL-GRP/play-me.exe");

    await expect(placeFile({ itemId: movieId, episodeId: null, subItemId: null, sourceFile: src, quality: null })).resolves.toBeTruthy();
  });
});

describe("the free space an import keeps (MM18)", () => {
  it("refuses an import that would leave less than the reserve", async () => {
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ title: "Film", year: 2020, root_folder_id: folder.id });
    const src = writeDownloadFile("a.mkv", "x");
    setSetting("skipFreeSpaceCheck", "0");
    setSetting("minimumFreeSpaceMb", "999999999");

    await expect(placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null })).rejects.toThrow(/kept free/);

    setSetting("minimumFreeSpaceMb", "");
    await expect(placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null })).resolves.toBeTruthy();
    setSetting("skipFreeSpaceCheck", "1");
  });

  it("uses the root folder's own minimum when it is larger", async () => {
    const folder = await insertRootFolder("movie");
    await db.prepare("UPDATE root_folders SET min_free_space_gb = ? WHERE id = ?").run(999999, folder.id);
    const movie = await insertMovie({ title: "Film", year: 2020, root_folder_id: folder.id });
    setSetting("skipFreeSpaceCheck", "0");

    await expect(
      placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: writeDownloadFile("a.mkv", "x"), quality: null })
    ).rejects.toThrow(/kept free/);
    setSetting("skipFreeSpaceCheck", "1");
  });
});

describe("a manual import's mode and warnings (MM26)", () => {
  it("copies the file and leaves the original when the mode is copy", async () => {
    const { withImportStrategy } = await import("../src/services/importer.js");
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ title: "Film", year: 2020, root_folder_id: folder.id });
    const src = writeDownloadFile("keep-me.mkv", "payload");

    const placed = await withImportStrategy("copy", () => placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null }));

    expect(fs.readFileSync(placed.destPath, "utf-8")).toBe("payload");
    expect(fs.existsSync(src)).toBe(true);
    expect(fs.statSync(src).ino).not.toBe(fs.statSync(placed.destPath).ino);
  });

  it("moves it by default, and an unknown mode changes nothing", async () => {
    const { withImportStrategy } = await import("../src/services/importer.js");
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ title: "Film", year: 2020, root_folder_id: folder.id });
    const src = writeDownloadFile("move-me.mkv");

    await withImportStrategy("nonsense", () => placeFile({ itemId: movie.id, episodeId: null, subItemId: null, sourceFile: src, quality: null }));

    expect(fs.existsSync(src)).toBe(false);
  });

  it("warns about what an automatic import would have refused", async () => {
    const { manualImportWarnings } = await import("../src/services/importer.js");
    const folder = await insertRootFolder("movie");
    const existing = path.join(folder.path, "Film (2020)", "Film (2020).mkv");
    fs.mkdirSync(path.dirname(existing), { recursive: true });
    fs.writeFileSync(existing, "x");
    const movie = await insertMovie({ title: "Film", year: 2020, root_folder_id: folder.id, has_file: 1, path: existing });
    await db.prepare("UPDATE media_items SET quality = 'Bluray-1080p', runtime_minutes = 120 WHERE id = ?").run(movie.id);
    const src = writeDownloadFile("Film.2020.720p/Film.2020.720p.mkv");
    writeDownloadFile("Film.2020.720p/malware.exe");
    probeMediaInfo.mockResolvedValue({ durationSeconds: 30, videoCodec: "h264", audioStreams: [{}] });

    const warnings = await manualImportWarnings({ itemId: movie.id, sourceFile: src, quality: "HDTV-720p" });

    expect(warnings.some((w) => /Not an upgrade/.test(w))).toBe(true);
    expect(warnings.some((w) => /malware\.exe/.test(w))).toBe(true);
    expect(warnings.some((w) => /too short/.test(w))).toBe(true);
  });

  it("has nothing to say about a file that is fine", async () => {
    const { manualImportWarnings } = await import("../src/services/importer.js");
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ title: "Film", year: 2020, root_folder_id: folder.id });
    probeMediaInfo.mockResolvedValue({ durationSeconds: 7000, videoCodec: "h264", audioStreams: [{}] });

    expect(await manualImportWarnings({ itemId: movie.id, sourceFile: writeDownloadFile("Film.2020.1080p/Film.2020.1080p.mkv"), quality: "WEBDL-1080p" })).toEqual([]);
  });
});

describe("an album's folder follows the template (MM16)", () => {
  it("moves the album folder when the artist is renamed, and keeps the tracks pointing at their files", async () => {
    const folder = await insertRootFolder("artist");
    const artistId = Number(
      (await db.prepare("INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('artist', 'New Name', 'new name', ?, 1, 1, 'downloaded')").run(folder.id)).lastInsertRowid
    );
    const oldAlbum = path.join(folder.path, "Old Name", "Some Album");
    fs.mkdirSync(oldAlbum, { recursive: true });
    fs.writeFileSync(path.join(oldAlbum, "01 - Song.flac"), "x");
    const albumId = Number(
      (await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, file_path) VALUES (?, 'Some Album', 1, 1, ?)").run(artistId, oldAlbum)).lastInsertRowid
    );
    await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title, has_file, file_path) VALUES (?, 1, 'Song', 1, ?)").run(albumId, path.join(oldAlbum, "01 - Song.flac"));

    const preview = await renameOneMediaItem(artistId, undefined, true);
    expect(preview.renamed).toHaveLength(1);
    expect(fs.existsSync(oldAlbum)).toBe(true);

    const result = await renameOneMediaItem(artistId);

    const newAlbum = path.join(folder.path, "New Name", "Some Album");
    expect(result.renamed.map((r) => r.to)).toEqual([newAlbum]);
    expect(fs.existsSync(path.join(newAlbum, "01 - Song.flac"))).toBe(true);
    expect(fs.existsSync(path.join(folder.path, "Old Name"))).toBe(false);
    expect(((await db.prepare("SELECT file_path FROM sub_items WHERE id = ?").get(albumId)) as any).file_path).toBe(newAlbum);
    expect(((await db.prepare("SELECT file_path FROM tracks WHERE sub_item_id = ?").get(albumId)) as any).file_path).toBe(path.join(newAlbum, "01 - Song.flac"));
  });

  it("does not move an album onto a folder that is already there", async () => {
    const folder = await insertRootFolder("artist");
    const artistId = Number(
      (await db.prepare("INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('artist', 'Artist', 'artist', ?, 1, 1, 'downloaded')").run(folder.id)).lastInsertRowid
    );
    const oldAlbum = path.join(folder.path, "Elsewhere", "Some Album");
    fs.mkdirSync(oldAlbum, { recursive: true });
    fs.mkdirSync(path.join(folder.path, "Artist", "Some Album"), { recursive: true });
    await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, file_path) VALUES (?, 'Some Album', 1, 1, ?)").run(artistId, oldAlbum);

    const result = await renameOneMediaItem(artistId);

    expect(result.renamed).toEqual([]);
    expect(result.errors[0].error).toMatch(/already taken/);
    expect(fs.existsSync(oldAlbum)).toBe(true);
  });
});

describe("moving a show's folder on purpose (MM11)", () => {
  it("moves the whole folder to the name the title gives and points the episodes at it", async () => {
    const { moveItemFolder } = await import("../src/services/importer.js");
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare("INSERT INTO media_items (type, title, sort_title, root_folder_id, library_folder, monitored, has_file, status) VALUES ('series', 'New Title', 'new title', ?, 'Old Title', 1, 1, 'downloaded')").run(folder.id)).lastInsertRowid
    );
    const file = path.join(folder.path, "Old Title", "Season 01", "x.mkv");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "x");
    fs.writeFileSync(path.join(folder.path, "Old Title", "poster.jpg"), "p");
    const epId = Number((await db.prepare("INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, file_path) VALUES (?, 1, 1, 'E', 1, 1, ?)").run(showId, file)).lastInsertRowid);

    const moved = await moveItemFolder(showId);

    expect(moved.to).toBe(path.join(folder.path, "New Title"));
    expect(moved.episodesUpdated).toBe(1);
    expect(fs.existsSync(path.join(folder.path, "Old Title"))).toBe(false);
    expect(fs.existsSync(path.join(folder.path, "New Title", "poster.jpg"))).toBe(true);
    expect(((await db.prepare("SELECT file_path FROM episodes WHERE id = ?").get(epId)) as any).file_path).toBe(path.join(folder.path, "New Title", "Season 01", "x.mkv"));
    expect(((await db.prepare("SELECT library_folder FROM media_items WHERE id = ?").get(showId)) as any).library_folder).toBe("New Title");
  });

  it("refuses to move onto a folder that exists, and takes a name of the admin's own", async () => {
    const { moveItemFolder } = await import("../src/services/importer.js");
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare("INSERT INTO media_items (type, title, sort_title, root_folder_id, library_folder, monitored, has_file, status) VALUES ('series', 'Show', 'show', ?, 'Old', 1, 1, 'downloaded')").run(folder.id)).lastInsertRowid
    );
    fs.mkdirSync(path.join(folder.path, "Old"), { recursive: true });
    fs.mkdirSync(path.join(folder.path, "Show"), { recursive: true });

    await expect(moveItemFolder(showId)).rejects.toThrow(/already exists/);
    const named = await moveItemFolder(showId, "Custom Name");
    expect(named.to).toBe(path.join(folder.path, "Custom Name"));
    expect(fs.existsSync(path.join(folder.path, "Custom Name"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Round 25 review fixes: layouts the new code must not assume
// ---------------------------------------------------------------------------

describe("Organize & Rename leaves an album alone unless it is a folder of its own (R25-01, R25-04)", () => {
  async function artistWithAlbums(title: string, folderName: string): Promise<{ folder: { id: number; path: string }; artistId: number }> {
    const folder = await insertRootFolder("artist");
    const artistId = Number(
      (await db.prepare("INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('artist', ?, ?, ?, 1, 1, 'downloaded')").run(title, title.toLowerCase(), folder.id))
        .lastInsertRowid
    );
    fs.mkdirSync(path.join(folder.path, folderName), { recursive: true });
    return { folder, artistId };
  }

  it("does not rename a single-file audiobook to a name without its extension", async () => {
    const folder = await insertRootFolder("audiobook");
    const authorId = Number(
      (await db.prepare("INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('audiobook', 'Frank Herbert', 'frank herbert', ?, 1, 1, 'downloaded')").run(folder.id))
        .lastInsertRowid
    );
    const book = path.join(folder.path, "Frank Herbert", "Dune.m4b");
    fs.mkdirSync(path.dirname(book), { recursive: true });
    fs.writeFileSync(book, "x");
    await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, file_path) VALUES (?, 'Dune', 1, 1, ?)").run(authorId, book);

    const result = await renameOneMediaItem(authorId);

    expect(result.renamed).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(fs.existsSync(book)).toBe(true);
  });

  it("does not move the artist's folder when an album's path is that folder", async () => {
    const { folder, artistId } = await artistWithAlbums("Artist (Band)", "Artist");
    const real = path.join(folder.path, "Artist", "Real Album");
    fs.mkdirSync(real, { recursive: true });
    fs.writeFileSync(path.join(real, "01.mp3"), "x");
    fs.writeFileSync(path.join(folder.path, "Artist", "loose.mp3"), "x");
    await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, file_path) VALUES (?, 'Artist', 1, 1, ?)").run(artistId, path.join(folder.path, "Artist"));
    await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, file_path) VALUES (?, 'Real Album', 1, 1, ?)").run(artistId, real);

    const result = await renameOneMediaItem(artistId);

    // The real album follows the template to the artist's new folder; the folder the self-titled album points at
    // stays, with the loose track in it, and its row still points there.
    expect(result.errors).toEqual([]);
    expect(result.renamed.map((r) => r.to)).toEqual([path.join(folder.path, "Artist (Band)", "Real Album")]);
    expect(fs.existsSync(path.join(folder.path, "Artist", "loose.mp3"))).toBe(true);
    expect(fs.existsSync(path.join(folder.path, "Artist (Band)", "Real Album", "01.mp3"))).toBe(true);
    const self = (await db.prepare("SELECT file_path FROM sub_items WHERE media_item_id = ? AND title = 'Artist'").get(artistId)) as { file_path: string };
    expect(self.file_path).toBe(path.join(folder.path, "Artist"));
  });

  it("does not report an error for a self-titled album that is the artist's folder", async () => {
    const { folder, artistId } = await artistWithAlbums("Artist", "Artist");
    fs.writeFileSync(path.join(folder.path, "Artist", "loose.mp3"), "x");
    await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, file_path) VALUES (?, 'Artist', 1, 1, ?)").run(artistId, path.join(folder.path, "Artist"));

    const result = await renameOneMediaItem(artistId);

    expect(result.errors).toEqual([]);
    expect(result.renamed).toEqual([]);
  });
});

describe("a show's folder in a library with a category level (R25-02)", () => {
  async function adoptedShow(folder: { id: number; path: string }, title: string, relative: string): Promise<{ showId: number; epIds: number[] }> {
    const showId = Number(
      (await db.prepare("INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series', ?, ?, ?, 1, 1, 'downloaded')").run(title, title.toLowerCase(), folder.id))
        .lastInsertRowid
    );
    const file = path.join(folder.path, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "x");
    const epIds = [
      Number((await db.prepare("INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, file_path) VALUES (?, 1, 1, 'Ep 1', 1, 1, ?)").run(showId, file)).lastInsertRowid),
      Number((await db.prepare("INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?, 1, 2, 'Ep 2', 1, 0)").run(showId)).lastInsertRowid),
    ];
    return { showId, epIds };
  }

  it("imports the next episode into the show's own folder below the category folder", async () => {
    const folder = await insertRootFolder("series");
    const { showId, epIds } = await adoptedShow(folder, "Arrow", path.join("A", "Arrow", "Season 01", "Arrow - S01E01 - Ep 1.mkv"));

    const placed = await placeFile({ itemId: showId, episodeId: epIds[1], subItemId: null, sourceFile: writeDownloadFile("b.mkv"), quality: null });

    expect(placed.destPath).toBe(path.join(folder.path, "A", "Arrow", "Season 01", "Arrow - S01E02 - Ep 2.mkv"));
    expect(((await db.prepare("SELECT library_folder FROM media_items WHERE id = ?").get(showId)) as any).library_folder).toBe("A/Arrow");
  });

  it("keeps two shows in their own folders when both are organized", async () => {
    const folder = await insertRootFolder("series");
    const arrow = await adoptedShow(folder, "Arrow", path.join("A", "Arrow", "Season 01", "x.mkv"));
    const ant = await adoptedShow(folder, "Ant Man", path.join("A", "Ant Man", "Season 01", "y.mkv"));

    const r1 = await renameOneMediaItem(arrow.showId);
    const r2 = await renameOneMediaItem(ant.showId);

    expect(r1.renamed[0].to).toBe(path.join(folder.path, "A", "Arrow", "Season 01", "Arrow - S01E01 - Ep 1.mkv"));
    expect(r2.renamed[0].to).toBe(path.join(folder.path, "A", "Ant Man", "Season 01", "Ant Man - S01E01 - Ep 1.mkv"));
  });

  it("stores no folder for a template whose first folder changes with the season", async () => {
    const folder = await insertRootFolder("series");
    setSetting("namingSeriesTemplate", "{parentTitle} - Season {season:00}/{parentTitle} - S{season:00}E{episode:00}");
    const showId = Number(
      (await db.prepare("INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series', 'Show', 'show', ?, 1, 0, 'missing')").run(folder.id)).lastInsertRowid
    );
    const ids: number[] = [];
    for (const season of [1, 2]) {
      ids.push(Number((await db.prepare("INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file) VALUES (?, ?, 1, 'E', 1, 0)").run(showId, season)).lastInsertRowid));
    }

    const first = await placeFile({ itemId: showId, episodeId: ids[0], subItemId: null, sourceFile: writeDownloadFile("a.mkv"), quality: null });
    const second = await placeFile({ itemId: showId, episodeId: ids[1], subItemId: null, sourceFile: writeDownloadFile("b.mkv"), quality: null });

    expect(path.basename(path.dirname(first.destPath))).toBe("Show - Season 01");
    expect(path.basename(path.dirname(second.destPath))).toBe("Show - Season 02");
    expect(((await db.prepare("SELECT library_folder FROM media_items WHERE id = ?").get(showId)) as any).library_folder).toBeNull();
    setSetting("namingSeriesTemplate", "");
  });
});

describe("moving a folder that is not the show's alone (R25-03)", () => {
  it("refuses while another title's file is in it", async () => {
    const { moveItemFolder } = await import("../src/services/importer.js");
    const folder = await insertRootFolder("series");
    const insertShow = async (title: string, rel: string, libraryFolder: string | null) => {
      const id = Number(
        (await db.prepare("INSERT INTO media_items (type, title, sort_title, root_folder_id, library_folder, monitored, has_file, status) VALUES ('series', ?, ?, ?, ?, 1, 1, 'downloaded')").run(title, title.toLowerCase(), folder.id, libraryFolder))
          .lastInsertRowid
      );
      const file = path.join(folder.path, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "x");
      await db.prepare("INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, file_path) VALUES (?, 1, 1, 'E', 1, 1, ?)").run(id, file);
      return id;
    };
    const mine = await insertShow("Doctor Who (1963)", path.join("Doctor Who", "Season 01", "a.mkv"), "Doctor Who");
    await insertShow("Doctor Who (2005)", path.join("Doctor Who", "Season 02", "b.mkv"), "Doctor Who");

    await expect(moveItemFolder(mine)).rejects.toThrow(/belongs to another title/);
    expect(fs.existsSync(path.join(folder.path, "Doctor Who", "Season 02", "b.mkv"))).toBe(true);
  });

  it("renames only the show's level and keeps the category folder above it", async () => {
    const { moveItemFolder } = await import("../src/services/importer.js");
    const folder = await insertRootFolder("series");
    const file = path.join(folder.path, "A", "Arrow", "Season 01", "x.mkv");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "x");
    const id = Number(
      (await db.prepare("INSERT INTO media_items (type, title, sort_title, root_folder_id, library_folder, monitored, has_file, status) VALUES ('series', 'Arrow Reborn', 'arrow reborn', ?, 'A/Arrow', 1, 1, 'downloaded')").run(folder.id))
        .lastInsertRowid
    );
    await db.prepare("INSERT INTO episodes (media_item_id, season_number, episode_number, title, monitored, has_file, file_path) VALUES (?, 1, 1, 'E', 1, 1, ?)").run(id, file);

    const moved = await moveItemFolder(id);

    expect(moved.to).toBe(path.join(folder.path, "A", "Arrow Reborn"));
    expect(fs.existsSync(path.join(folder.path, "A", "Arrow Reborn", "Season 01", "x.mkv"))).toBe(true);
  });
});

describe("what a season pack brings (R25-08) and what a rename keeps (R25-16, R25-18)", () => {
  it("copies the pack's subtitles and dates its files when asked", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare("INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series', 'Show', 'show', ?, 1, 0, 'missing')").run(folder.id)).lastInsertRowid
    );
    for (const n of [1, 2]) {
      await db.prepare("INSERT INTO episodes (media_item_id, season_number, episode_number, title, air_date, monitored, has_file) VALUES (?, 1, ?, ?, '2012-05-06', 1, 0)").run(showId, n, `Ep${n}`);
    }
    const anchor = writeDownloadFile(path.join("Show.S01.PACK", "Show.S01E01.mkv"));
    writeDownloadFile(path.join("Show.S01.PACK", "Show.S01E02.mkv"));
    writeDownloadFile(path.join("Show.S01.PACK", "Show.S01E01.en.srt"), "one");
    setSetting("importExtraFiles", "1");
    setSetting("fileDate", "utcAirDate");

    await placeSeasonPackFiles({ itemId: showId, seasonNumber: 1, anchorFile: anchor, quality: null });

    const seasonFolder = path.join(folder.path, "Show", "Season 01");
    expect(fs.readdirSync(seasonFolder).sort()).toEqual(["Show - S01E01 - Ep1.en.srt", "Show - S01E01 - Ep1.mkv", "Show - S01E02 - Ep2.mkv"]);
    expect(fs.statSync(path.join(seasonFolder, "Show - S01E02 - Ep2.mkv")).mtime.toISOString()).toBe("2012-05-06T12:00:00.000Z");
    setSetting("importExtraFiles", "");
    setSetting("fileDate", "");
  });

  it("does not touch the date of a hardlinked file, which is the seeding source", async () => {
    const folder = await insertRootFolder("series");
    const showId = Number(
      (await db.prepare("INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('series', 'Show', 'show', ?, 1, 0, 'missing')").run(folder.id)).lastInsertRowid
    );
    const epId = Number((await db.prepare("INSERT INTO episodes (media_item_id, season_number, episode_number, title, air_date, monitored, has_file) VALUES (?, 1, 1, 'E', '2012-05-06', 1, 0)").run(showId)).lastInsertRowid);
    setSetting("importStrategy", "hardlink");
    setSetting("fileDate", "utcAirDate");

    const placed = await placeFile({ itemId: showId, episodeId: epId, subItemId: null, sourceFile: writeDownloadFile("a.mkv"), quality: null });

    expect(fs.statSync(placed.destPath).mtime.getUTCFullYear()).toBeGreaterThan(2020);
    setSetting("importStrategy", "move");
    setSetting("fileDate", "");
  });

  it("keeps the release group of a file the scan adopted when the template carries it", async () => {
    const folder = await insertRootFolder("movie");
    setSetting("namingMovieTemplate", "{title} ({year})/{title} ({year}) [{Quality Full}]-{Release Group}");
    const file = path.join(folder.path, "Film (2020)", "Film (2020) [WEBDL-1080p]-GRP.mkv");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "x");
    const movie = await insertMovie({ title: "Film", year: 2020, root_folder_id: folder.id, has_file: 1, path: file });
    await db.prepare("UPDATE media_items SET quality = 'WEBDL-1080p' WHERE id = ?").run(movie.id);

    const result = await renameOneMediaItem(movie.id);

    expect(result.renamed).toEqual([]);
    expect(fs.existsSync(file)).toBe(true);
    setSetting("namingMovieTemplate", "");
  });
});

// ---------------------------------------------------------------------------
// Round 27: the Auto import strategy (MM14, ST8, DL5) and what an import writes to history (DL17)
// ---------------------------------------------------------------------------

describe("Round 27 — Auto import strategy and the download's facts in history", () => {
  async function importAuto(protocol: string | null, strategy = "auto", clientType: string | null = protocol === "torrent" ? "qbittorrent" : protocol === "usenet" ? "sabnzbd" : null) {
    setSetting("importStrategy", strategy);
    const clientId = clientType
      ? Number((await db.prepare("INSERT INTO download_clients (name, type) VALUES (?, ?)").run(`${clientType} for auto`, clientType)).lastInsertRowid)
      : null;
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    const dir = path.join(downloadsDir, `The.Matrix.1999.1080p.${protocol ?? "none"}-GRP`);
    fs.mkdirSync(dir, { recursive: true });
    const source = path.join(dir, `The.Matrix.1999.1080p.${protocol ?? "none"}-GRP.mkv`);
    fs.writeFileSync(source, "the film");
    const result = await db
      .prepare("INSERT INTO queue (media_item_id, title, download_id, download_path, status, protocol, size, download_client_id) VALUES (?, ?, ?, ?, 'downloaded', ?, 4321, ?)")
      .run(movie.id, `The.Matrix.1999.1080p.${protocol ?? "none"}-GRP`, "f".repeat(40), dir, protocol, clientId);
    await importQueueItem(Number(result.lastInsertRowid));
    return { movie, source };
  }

  it("auto hardlinks a torrent, so it keeps seeding, and marks it for the seed-goal job", async () => {
    const { source } = await importAuto("torrent");
    expect(fs.existsSync(source)).toBe(true);
    expect(markDownloadImported).toHaveBeenCalledTimes(1);
    expect(removeQueueItemDownload).not.toHaveBeenCalled();
  });

  it.each(["realdebrid", "blackhole"])("auto moves a torrent that %s downloaded, since nothing there seeds from the folder", async (type) => {
    const { source } = await importAuto("torrent", "auto", type);
    expect(fs.existsSync(source)).toBe(false);
    expect(markDownloadImported).not.toHaveBeenCalled();
  });

  it.each(["transmission", "deluge"])("auto hardlinks a %s torrent as well", async (type) => {
    const { source } = await importAuto("torrent", "auto", type);
    expect(fs.existsSync(source)).toBe(true);
  });

  it("auto moves a usenet download and removes it from the client", async () => {
    setSetting("removeCompletedDownloads", "1");
    const { source } = await importAuto("usenet");
    expect(fs.existsSync(source)).toBe(false);
    expect(markDownloadImported).not.toHaveBeenCalled();
    expect(removeQueueItemDownload).toHaveBeenCalledTimes(1);
  });

  it("auto moves a download of an unknown protocol, as the default does", async () => {
    const { source } = await importAuto(null);
    expect(fs.existsSync(source)).toBe(false);
  });

  it("a plain move setting still moves a torrent", async () => {
    const { source } = await importAuto("torrent", "move");
    expect(fs.existsSync(source)).toBe(false);
    expect(markDownloadImported).not.toHaveBeenCalled();
  });

  it("a manual import that asked for a strategy keeps it under auto", async () => {
    setSetting("importStrategy", "auto");
    const folder = await insertRootFolder("movie");
    const movie = await insertMovie({ root_folder_id: folder.id });
    const dir = path.join(downloadsDir, "The.Matrix.1999.1080p.manual-GRP");
    fs.mkdirSync(dir, { recursive: true });
    const source = path.join(dir, "The.Matrix.1999.1080p.manual-GRP.mkv");
    fs.writeFileSync(source, "the film");
    const result = await db
      .prepare("INSERT INTO queue (media_item_id, title, download_id, download_path, status, protocol) VALUES (?, 'The.Matrix.1999.1080p.manual-GRP', ?, ?, 'downloaded', 'torrent')")
      .run(movie.id, "e".repeat(40), dir);
    const { withImportStrategy } = await import("../src/services/importer.js");
    await withImportStrategy("copy", () => importQueueItem(Number(result.lastInsertRowid)));
    expect(fs.existsSync(source)).toBe(true);
    expect(markDownloadImported).not.toHaveBeenCalled();
  });

  it("the imported history row names the release, the download, the client's id and where it came from", async () => {
    const { movie, source } = await importAuto("usenet", "move");
    const row = (await db.prepare("SELECT data FROM history WHERE media_item_id = ? AND event_type = 'imported'").get(movie.id)) as any;
    expect(JSON.parse(row.data)).toMatchObject({
      releaseTitle: "The.Matrix.1999.1080p.usenet-GRP",
      downloadId: "f".repeat(40),
      size: 4321,
      sourcePath: path.dirname(source),
    });
  });
});

// ---------------------------------------------------------------------------
// Round 30c: Organize & Rename covers the track files of albums and audiobooks
// ---------------------------------------------------------------------------

describe("Organize & Rename names music tracks and audiobook parts by the track template (R30c)", () => {
  async function albumWithTracks(
    type: "artist" | "audiobook",
    files: { name: string; number: number; title: string }[],
    sub = ""
  ): Promise<{ folder: { id: number; path: string }; albumDir: string; artistId: number; albumId: number; trackIds: number[] }> {
    const folder = await insertRootFolder(type);
    const artistId = Number(
      (await db.prepare("INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES (?, 'Band', 'band', ?, 1, 1, 'downloaded')").run(type, folder.id)).lastInsertRowid
    );
    const albumDir = path.join(folder.path, "Band", "Record");
    const albumId = Number((await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, file_path) VALUES (?, 'Record', 1, 1, ?)").run(artistId, albumDir)).lastInsertRowid);
    const trackIds: number[] = [];
    for (const f of files) {
      const file = path.join(albumDir, sub, f.name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "audio");
      trackIds.push(Number((await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title, has_file, file_path) VALUES (?, ?, ?, 1, ?)").run(albumId, f.number, f.title, file)).lastInsertRowid));
    }
    return { folder, albumDir, artistId, albumId, trackIds };
  }
  const trackPath = async (id: number) => ((await db.prepare("SELECT file_path FROM tracks WHERE id = ?").get(id)) as any).file_path as string;

  it("renames a track kept under its downloaded name, updates its row, and takes its lyrics file along", async () => {
    const { albumDir, artistId, trackIds } = await albumWithTracks("artist", [
      { name: "track01.flac", number: 1, title: "Opening" },
      { name: "02 - Already Right.flac", number: 2, title: "Already Right" },
    ]);
    fs.writeFileSync(path.join(albumDir, "track01.lrc"), "lyrics");

    const result = await renameOneMediaItem(artistId);

    expect(result.errors).toEqual([]);
    expect(result.renamed.map((r) => [path.basename(r.from), path.basename(r.to)])).toEqual([["track01.flac", "01 - Opening.flac"]]);
    expect(await trackPath(trackIds[0])).toBe(path.join(albumDir, "01 - Opening.flac"));
    expect(await trackPath(trackIds[1])).toBe(path.join(albumDir, "02 - Already Right.flac"));
    expect(fs.readdirSync(albumDir).sort()).toEqual(["01 - Opening.flac", "01 - Opening.lrc", "02 - Already Right.flac"]);
  });

  it("a preview reports the same renames and changes nothing", async () => {
    const { albumDir, artistId, trackIds } = await albumWithTracks("artist", [{ name: "track01.flac", number: 1, title: "Opening" }]);

    const preview = await renameOneMediaItem(artistId, undefined, true);

    expect(preview.renamed.map((r) => path.basename(r.to))).toEqual(["01 - Opening.flac"]);
    expect(fs.readdirSync(albumDir)).toEqual(["track01.flac"]);
    expect(await trackPath(trackIds[0])).toBe(path.join(albumDir, "track01.flac"));
  });

  it("uses the track template setting, and keeps a disc subfolder", async () => {
    setSetting("namingArtistTrackTemplate", "{parentTitle} - {trackNumber:00} - {trackTitle}");
    try {
      const { albumDir, artistId, trackIds } = await albumWithTracks("artist", [{ name: "a.flac", number: 3, title: "Third" }], "CD2");

      const result = await renameOneMediaItem(artistId);

      expect(result.errors).toEqual([]);
      expect(await trackPath(trackIds[0])).toBe(path.join(albumDir, "CD2", "Band - 03 - Third.flac"));
    } finally {
      setSetting("namingArtistTrackTemplate", "");
    }
  });

  it("renames an audiobook's parts the same way", async () => {
    const { albumDir, artistId, trackIds } = await albumWithTracks("audiobook", [
      { name: "part1.mp3", number: 1, title: "Chapter One" },
      { name: "part2.mp3", number: 2, title: "Chapter Two" },
    ]);

    const result = await renameOneMediaItem(artistId);

    expect(result.errors).toEqual([]);
    expect(await trackPath(trackIds[1])).toBe(path.join(albumDir, "02 - Chapter Two.mp3"));
  });

  it("leaves a file alone when its new name is taken by another file, and never moves a file out of the album folder", async () => {
    const { albumDir, artistId, albumId, trackIds } = await albumWithTracks("artist", [{ name: "track01.flac", number: 1, title: "Opening" }]);
    fs.writeFileSync(path.join(albumDir, "01 - Opening.flac"), "someone else");
    const outside = path.join(path.dirname(albumDir), "elsewhere.flac");
    fs.writeFileSync(outside, "x");
    const stray = Number((await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title, has_file, file_path) VALUES (?, 9, 'Stray', 1, ?)").run(albumId, outside)).lastInsertRowid);

    const result = await renameOneMediaItem(artistId);

    expect(result.errors[0].error).toMatch(/already exists/);
    expect(fs.readFileSync(path.join(albumDir, "01 - Opening.flac"), "utf8")).toBe("someone else");
    expect(await trackPath(trackIds[0])).toBe(path.join(albumDir, "track01.flac"));
    expect(await trackPath(stray)).toBe(outside);
    expect(fs.existsSync(outside)).toBe(true);
  });

  it("does nothing to tracks when naming is switched off for the type, and for a single-file book", async () => {
    setSetting("namingEnabledArtist", "0");
    try {
      const { artistId, trackIds, albumDir } = await albumWithTracks("artist", [{ name: "track01.flac", number: 1, title: "Opening" }]);
      const result = await renameOneMediaItem(artistId);
      expect(result.renamed).toEqual([]);
      expect(await trackPath(trackIds[0])).toBe(path.join(albumDir, "track01.flac"));
    } finally {
      setSetting("namingEnabledArtist", "");
    }

    const folder = await insertRootFolder("audiobook");
    const bookId = Number(
      (await db.prepare("INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('audiobook', 'Author', 'author', ?, 1, 1, 'downloaded')").run(folder.id)).lastInsertRowid
    );
    const single = path.join(folder.path, "Author", "Dune.m4b");
    fs.mkdirSync(path.dirname(single), { recursive: true });
    fs.writeFileSync(single, "x");
    const album = Number((await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, file_path) VALUES (?, 'Dune', 1, 1, ?)").run(bookId, single)).lastInsertRowid);
    const track = Number((await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title, has_file, file_path) VALUES (?, 1, 'Dune', 1, ?)").run(album, single)).lastInsertRowid);

    const result = await renameOneMediaItem(bookId);

    expect(result.renamed).toEqual([]);
    expect(await trackPath(track)).toBe(single);
    expect(fs.existsSync(single)).toBe(true);
  });

  it("a preview of an album folder move shows the track renames in the new folder", async () => {
    const folder = await insertRootFolder("artist");
    const artistId = Number(
      (await db.prepare("INSERT INTO media_items (type, title, sort_title, root_folder_id, monitored, has_file, status) VALUES ('artist', 'New Name', 'new name', ?, 1, 1, 'downloaded')").run(folder.id)).lastInsertRowid
    );
    const oldAlbum = path.join(folder.path, "Old Name", "Some Album");
    fs.mkdirSync(oldAlbum, { recursive: true });
    fs.writeFileSync(path.join(oldAlbum, "track01.flac"), "x");
    const albumId = Number((await db.prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, file_path) VALUES (?, 'Some Album', 1, 1, ?)").run(artistId, oldAlbum)).lastInsertRowid);
    await db.prepare("INSERT INTO tracks (sub_item_id, track_number, title, has_file, file_path) VALUES (?, 1, 'Song', 1, ?)").run(albumId, path.join(oldAlbum, "track01.flac"));

    const preview = await renameOneMediaItem(artistId, undefined, true);
    const newAlbum = path.join(folder.path, "New Name", "Some Album");
    expect(preview.renamed.map((r) => r.to)).toEqual([newAlbum, path.join(newAlbum, "01 - Song.flac")]);

    const real = await renameOneMediaItem(artistId);
    expect(real.errors).toEqual([]);
    expect(real.renamed.map((r) => r.to)).toEqual([newAlbum, path.join(newAlbum, "01 - Song.flac")]);
    expect(fs.existsSync(path.join(newAlbum, "01 - Song.flac"))).toBe(true);
    expect(((await db.prepare("SELECT file_path FROM tracks WHERE sub_item_id = ?").get(albumId)) as any).file_path).toBe(path.join(newAlbum, "01 - Song.flac"));
  });
});
