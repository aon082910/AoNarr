import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { db } from "../db/index.js";
import { createYielder, FS_CALL_TIMEOUT_MS, guardedFsCall, StorageTimeoutError, statAsync } from "./fsAsync.js";
import { getSetting, setSetting } from "./settingsStore.js";
import { getMediaTypeConfig, isPlaceholderParent, isProbeableFile, MEDIA_TYPE_KEYS } from "./mediaTypes.js";
import { rootFolderFromRow } from "../db/mappers.js";
import { parseReleaseTitle, FILE_NAME, type ParsedRelease } from "./releaseParser.js";
import { probeAudioTags } from "./ffprobe.js";
import { probeLibraryFile } from "./mediaInfoSwitch.js";
import { cleanEmbeddedAuthor, cleanEmbeddedTitle, firstAuthor, readBookFileMetadata } from "./bookFileMetadata.js";
import {
  searchMetadata,
  fetchByExternalId,
  fetchSeriesEpisodesFor,
  fetchSeriesEpisodesForProvider,
  fetchSeriesSeasonsFor,
  fetchArtistAlbumsFor,
  fetchCollectionChildrenFor,
  fetchImdbIdFor,
  fetchMovieByTmdbId,
  isEpisodeMonitoredByDefault,
  proxyScreenscraperArtwork,
  upcomingEpisodes,
  type MetadataEpisode,
  type MetadataSearchResult,
} from "./metadata.js";
import { childrenSyncedBefore, finishFirstChildren, monitorNewItemsOf, newSubItemMonitored } from "./monitorModes.js";
import { resolveMetadataProfile } from "./metadataProfiles.js";
import { log } from "./logger.js";
import { startBackgroundJob, updateBackgroundJob, incrementBackgroundJobDone, finishBackgroundJob, isBackgroundJobRunning } from "./backgroundJobs.js";
import {
  findFileSidecar,
  findShowSidecar,
  findEpisodeSidecar,
  findMovieSidecar,
  findArtistSidecar,
  findAlbumSidecar,
  holdsOnlyThisItem,
  isOsMetadataEntry,
  type SidecarMetadata,
} from "./sidecarMetadata.js";
import { isExcludedFile, isExcludedFolder, scanFilterFor, type ScanFilter } from "./scanExclusions.js";
import { recycleBinDirectory } from "./recycleBin.js";

// Title normalization/comparison moved to titleMatch.ts so the release identity gate and the
// scheduler can share it without this module's metadata/ffprobe imports; re-exported so existing
// importers of libraryScan keep working.
import { buildScopeTitleIndex } from "./scopeTitleIndex.js";
import { normalizeForMatch, pickVerifiedProviderHit, sameTitleIgnoringQualifier, titlesMatch } from "./titleMatch.js";
import { syncPrimaryTitle } from "./releaseAliases.js";
import { refreshProviderAliases } from "./aliasBackfill.js";
import { applyAnilistSeasonToEpisodes } from "./anilistSeasons.js";
import { evaluateRulesForItem } from "./autoTag.js";
export { normalizeForMatch, pickVerifiedProviderHit, sameTitleIgnoringQualifier, titlesMatch };

/** What a file's guessed title and year say about a type's existing items: the one it belongs to, the
 * several it could belong to, or (null) none. */
type ExistingMatch<T> = { item: T } | { ambiguous: T[] } | null;

/**
 * The existing item a file belongs to by its guessed title and year. Every title match is a
 * candidate. With a SOLE candidate:
 *  - an episodic file takes it whatever the years say: a daily show's air-date filename carries that
 *    episode's year, not the series', and that must not spawn a duplicate show;
 *  - any other file takes it unless both years are known and more than one apart: "It.2017.mkv" is
 *    not "It" (1990), and gets a row of its own.
 * With SEVERAL (a remake or reboot sharing its title: "It" 1990/2017, "Charmed" 1998/2018) the file's
 * year picks one, exactly first and then within one. A file with no year, or with none that fits, is
 * ambiguous for an episodic file and a new movie for any other (unless exactly one candidate has no
 * year of its own): attaching it to whichever row came first is how a reboot's episodes end up in
 * the original, and its movie file replaces nothing but the wrong film's slot.
 */
function matchExistingItem<T extends { title: string; year?: number | null }>(
  items: T[],
  title: string,
  year: number | null | undefined,
  episodic: boolean
): ExistingMatch<T> {
  const matches = items.filter((m) => titlesMatch(m.title, title));
  if (matches.length === 0) return null;
  if (matches.length === 1) {
    const only = matches[0];
    return episodic || year == null || only.year == null || Math.abs(only.year - year) <= 1 ? { item: only } : null;
  }
  if (year == null) return { ambiguous: matches };
  const picked = matches.find((m) => m.year === year) ?? matches.find((m) => m.year != null && Math.abs(m.year - year) <= 1);
  if (picked) return { item: picked };
  if (episodic) return { ambiguous: matches };
  const undated = matches.filter((m) => m.year == null);
  return undated.length === 1 ? { item: undated[0] } : null;
}

/** Why a file matching several items was left alone. */
function ambiguousReason(candidates: { title: string; year?: number | null }[]): string {
  const names = candidates.map((c) => (c.year ? `"${c.title}" (${c.year})` : `"${c.title}"`)).join(", ");
  return `matches ${candidates.length} items (${names}); name the year in the file name to say which`;
}

/** Upserts one `tracks` row for a file inside a multiFilePerChild (Music) album folder — parses a
 * leading "01 - " / "01." style track number out of the filename where present (same convention
 * placeAlbumFiles() in importer.ts assumes for the download-import path), falling back to the next
 * number after this album's current highest track for anything unnumbered. Shared by the live scan
 * loop and backfillMissingAlbumTracks() below so both stay in sync. */
async function upsertTrackFromFile(subItemId: number, filePath: string, title?: string): Promise<void> {
  const base = path.basename(filePath, path.extname(filePath));
  const leadingNumber = base.match(/^(\d{1,3})\b/);
  let trackNumber = leadingNumber ? Number(leadingNumber[1]) : null;
  if (trackNumber) {
    // A multi-disc album's filenames typically restart at "01" per disc, but track_number is one
    // continuous sequence for the whole album (fetchAlbumTracksMusicbrainz already numbers a 2nd+
    // medium starting after the previous one's count) — if this exact number already belongs to a
    // DIFFERENT file, it almost certainly means this file is a later disc's own "01", not a
    // re-scan of the same track. Falls through to "no confident number" below (appended at the
    // end) instead of silently overwriting the earlier disc's already-tracked file.
    const existing = (await db
      .prepare("SELECT file_path FROM tracks WHERE sub_item_id = ? AND track_number = ?")
      .get(subItemId, trackNumber)) as { file_path: string | null } | undefined;
    if (existing?.file_path && path.resolve(existing.file_path) !== path.resolve(filePath)) trackNumber = null;
  }
  if (trackNumber === null || trackNumber === 0) {
    const maxRow = (await db
      .prepare("SELECT COALESCE(MAX(track_number), 0) AS m FROM tracks WHERE sub_item_id = ?")
      .get(subItemId)) as { m: number };
    trackNumber = Number(maxRow.m) + 1;
  }
  const trackTitle = title ?? (guessTitleFromText(base.replace(/^\d{1,3}[\s._-]*/, "")) || base);
  await db
    .prepare(
      `INSERT INTO tracks (sub_item_id, track_number, title, has_file, file_path)
       VALUES (?, ?, ?, 1, ?)
       ON CONFLICT (sub_item_id, track_number) DO UPDATE SET has_file = 1, file_path = excluded.file_path`
    )
    .run(subItemId, trackNumber, trackTitle, filePath);
}

/**
 * A movie file's title. guessTitleFromText cuts at the first year-like number, which calls
 * "Blade.Runner.2049.2017" "Blade Runner"; the release parser keeps the 2049. The parser's title
 * is taken only where it EXTENDS the old guess (or the old guess found nothing: "1917.2019"):
 * with no year or quality word to end the title it reads a trailing "-Man" as a release group
 * ("Spider-Man" -> "Spider"), " - 2" as an episode number and a leading "(500)" as a tag.
 */
function guessMovieTitle(base: string): string {
  const old = guessTitleFromText(base);
  const parsed = parseReleaseTitle(base.replace(/_/g, " ")).title;
  if (!old) return parsed;
  const key = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return parsed && key(parsed).startsWith(`${key(old)} `) ? parsed : old;
}

/** Cuts a piece of text off at the first season/year/quality marker to get a plausible title —
 * the same "everything before the release metadata starts" heuristic release names use, just
 * applied to a plain filename (or folder name) instead of a scene-style release string. */
export function guessTitleFromText(text: string): string {
  const normalized = text.replace(/[._]/g, " ");
  const cutPatterns = [
    /\bS\d{1,2}(E\d{1,3})?\b/i,
    /\b\d{1,2}x\d{1,3}\b/i, // "1x02"
    /\bE\d{1,3}\b/i, // bare "E03" — a season-folder-relative episode file with no series name at all
    /\b(19|20)\d{2}\b/,
    /\b(2160p|1080p|720p|480p|bluray|blu-ray|web-?dl|webrip|hdtv|dvdrip|brrip|remux)\b/i,
    /\b(x264|x265|h264|h265|hevc|xvid|divx)\b/i,
    /\b(aac|ac3|dts|atmos|ddp?5\s?1|truehd)\b/i,
    /\b(proper|repack|extended|unrated|directors?\s?cut|imax)\b/i,
    /\bimdb-tt\d+\b/i,
    /\btmdb-\d+\b/i,
    /\btvdb-\d+\b/i,
  ];
  let cutIndex = normalized.length;
  for (const p of cutPatterns) {
    const m = normalized.match(p);
    if (m && m.index !== undefined && m.index < cutIndex) cutIndex = m.index;
  }
  // The cut lands right at the start of the matched marker (e.g. the "2" in "2015"), so whatever
  // separator introduced it — "(", "[", "-", a trailing "." — is still dangling at the end of the
  // slice (e.g. "45 Years (2015)" -> "45 Years ("). Strip that off, along with any other trailing
  // punctuation left over from the cut (not just the exact separator immediately before the
  // marker — a stray unmatched "(" or "[" earlier in the leftover text can otherwise survive too).
  return normalized
    .slice(0, cutIndex)
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\s([{.,:;_-]+$/, "")
    .trim();
}

/** No-Intro/GoodTools/TOSEC-style ROM filenames carry a whole different set of parenthetical/
 * bracketed tags than a movie/TV release name does (region, revision, language, dump-verification)
 * — none of which guessTitleFromText's marker list above knows about, so a name like "Super Mario
 * World (USA) (Rev 1).sfc" guessed literally everything after "Super Mario World" as part of the
 * title. Same "cut at the earliest recognized marker" strategy, with a ROM-specific marker list. */
const ROM_CUT_PATTERNS = [
  // A whole region parenthetical — one or more comma-separated region names. The older GoodTools
  // single-letter convention (U)/(E)/(J)/(K) is intentionally its own, stricter pattern (matched
  // only when a letter is the ENTIRE parenthetical) to avoid misfiring on a real single-letter word
  // that happens to sit in parentheses mid-title.
  /\((USA|Europe|World|Japan|Asia|Australia|Brazil|Canada|China|Denmark|Finland|France|Germany|Greece|Hong Kong|Italy|Korea|Netherlands|Norway|Portugal|Russia|Spain|Sweden|Taiwan|UK|Unknown|Unl)(\s*,\s*[A-Za-z ]+)*\)/i,
  /\([UEJKA]\)/,
  // Revision/version tags: "(Rev 1)", "(Rev A)", "(v1.1)".
  /\(Rev\s?\w+\)/i,
  /\(v\d+(\.\d+)?\)/i,
  // A language-code list: "(En,Fr,De)".
  /\((?:[A-Z][a-z]?)(?:\s*,\s*[A-Z][a-z]?)+\)/,
  // Dump-verification / translation-patch bracket tags: "[!]", "[b1]", "[o]", "[t1]", "[f1]",
  // "[h1C]", "[T+Eng100%]".
  /\[!\]/,
  /\[[bo]\d*\]/i,
  /\[t\d*\]/i,
  /\[f\d*\]/i,
  /\[h\d*[a-z]?\]/i,
  /\[T[+-][A-Za-z0-9%_.]+\]/i,
];

export function cleanRomTitle(text: string): string {
  const normalized = text.replace(/[._]/g, " ");
  let cutIndex = normalized.length;
  for (const p of ROM_CUT_PATTERNS) {
    const m = normalized.match(p);
    if (m && m.index !== undefined && m.index < cutIndex) cutIndex = m.index;
  }
  return normalized
    .slice(0, cutIndex)
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\s([{.,:;_-]+$/, "")
    .trim();
}

// "Specials" is Kodi/Plex/Jellyfin's Season 0 folder (no capture group — read as season 0).
const SEASON_FOLDER = /^season\s*0*(\d{1,3})$|^s0*(\d{1,3})$|^specials$/i;
const EPISODE_X_FORMAT = /\b0*(\d{1,2})x0*(\d{1,3})\b/i; // "1x01"

const EPISODE_ONLY_RANGE = /\bE0*(\d{1,3})(?:-E?0*(\d{1,3})|((?:E0*\d{1,3})+))?\b/i;

/** Every episode number a bare "E01"/"E01-E02"/"E01E02" marker (no season prefix, used with the
 * SEASON_FOLDER fallback below) covers — same range/chain expansion releaseParser.ts's
 * SEASON_EP_RANGE already does for a full "S01E01-E02"-style match, just without the season part
 * baked into the same regex. */
function expandEpisodeOnlyMatch(match: RegExpMatchArray): number[] {
  const start = Number(match[1]);
  if (match[2]) {
    const end = Number(match[2]);
    const nums: number[] = [];
    for (let n = start; n <= end; n++) nums.push(n);
    return nums;
  }
  if (match[3]) {
    const nums = [start];
    const chained = match[3].match(/\d+/g) ?? [];
    for (const n of chained) nums.push(Number(n));
    return nums;
  }
  return [start];
}

/**
 * Real TV libraries very often only carry the series name in the folder structure (e.g.
 * `Series Name/Season 01/S01E01.mkv`, sometimes even just `Series Name/Season 01/01.mkv`) rather
 * than repeating it — and the season number — in every single episode's filename. Falls back
 * through, in order: season+episode(s) straight from the filename (handles "S01E01"/"1x01"/
 * Sonarr-style multi-episode "S01E01-E02"/"S01E01E02" embedded in the file itself, the common
 * scene-release-style case) → a "Season NN"/"SNN" parent folder plus an "E01"/"E01-E02"-style
 * marker in the filename. Doesn't guess a bare episode number with no season context or marker at
 * all — too easy to misfire on an unrelated number in the name (a resolution, a year, part of the
 * title itself). `episodes` is `[]` (not a single null) when nothing at all was recognized, and
 * ordinarily a one-element array — multi-episode files are the exception, not the common case.
 */
export function detectSeasonEpisode(parentFolderName: string, filenameBase: string): { season: number | null; episodes: number[] } {
  const parsed = parseReleaseTitle(filenameBase, FILE_NAME);
  if (parsed.seasonNumber !== null && parsed.episodeNumbers && parsed.episodeNumbers.length > 0) {
    return { season: parsed.seasonNumber, episodes: parsed.episodeNumbers };
  }
  const xMatch = filenameBase.match(EPISODE_X_FORMAT);
  if (xMatch) return { season: Number(xMatch[1]), episodes: [Number(xMatch[2])] };

  const seasonFolderMatch = parentFolderName.match(SEASON_FOLDER);
  if (seasonFolderMatch) {
    const season = Number(seasonFolderMatch[1] ?? seasonFolderMatch[2] ?? 0);
    const epMatch = filenameBase.match(EPISODE_ONLY_RANGE);
    if (epMatch) return { season, episodes: expandEpisodeOnlyMatch(epMatch) };
  }
  return { season: null, episodes: [] };
}

/**
 * The episode of a show that a file numbered by something other than season and episode is: a fansub
 * absolute number ("[Group] One Piece - 1085") through the stored `episodes.absolute_episode_number`,
 * an air date ("The.Daily.Show.2024.05.01") through `episodes.air_date`. Null unless exactly one
 * episode answers.
 */
async function episodeFromList(mediaItemId: number, parsed: ParsedRelease): Promise<{ season: number; episode: number } | null> {
  const rows = (
    parsed.airDate
      ? await db.prepare("SELECT season_number, episode_number FROM episodes WHERE media_item_id = ? AND air_date LIKE ?").all(mediaItemId, `${parsed.airDate}%`)
      : parsed.absoluteEpisode != null
      ? await db
          .prepare("SELECT season_number, episode_number FROM episodes WHERE media_item_id = ? AND absolute_episode_number = ? AND season_number > 0")
          .all(mediaItemId, parsed.absoluteEpisode)
      : []
  ) as { season_number: number; episode_number: number }[];
  if (rows.length === 1) return { season: rows[0].season_number, episode: rows[0].episode_number };
  // Only an episode some code path numbered has the stored column (the grab, IRC and import paths count
  // the rows instead): with none stored, the Nth regular episode in order is the one, as computeAbsoluteEpisodeNumber counts.
  if (!parsed.airDate && parsed.absoluteEpisode != null && rows.length === 0) {
    const nth = (await db
      .prepare("SELECT season_number, episode_number, absolute_episode_number FROM episodes WHERE media_item_id = ? AND season_number > 0 ORDER BY season_number, episode_number LIMIT 1 OFFSET ?")
      .get(mediaItemId, parsed.absoluteEpisode - 1)) as { season_number: number; episode_number: number; absolute_episode_number: number | null } | undefined;
    // An episode that carries its own stored number is found by it above; one with none is the Nth by count.
    if (nth && nth.absolute_episode_number == null) return { season: nth.season_number, episode: nth.episode_number };
  }
  return null;
}

/** Walks up from a file's own directory to the direct child of its library root — the folder that
 * actually represents the "show" for a sequentialEpisodeFallback type (course/adult), no matter how
 * many category/module/week-style subfolders the file is nested under. Returns null when the file
 * sits loose directly in the root (no wrapping folder at all) or rootPath isn't actually an
 * ancestor, so the caller can fall back to the old season-folder-aware guess. */
function topLevelFolderPath(fileDir: string, rootPathRaw: string): string | null {
  // Resolved so a root saved with a trailing separator ("/media/courses/") still compares equal
  // to path.dirname()'s separator-less output.
  const rootPath = path.resolve(rootPathRaw);
  let candidate = path.resolve(fileDir);
  while (candidate !== rootPath) {
    const parent = path.dirname(candidate);
    if (parent === candidate) return null; // hit the filesystem root without ever reaching rootPath
    if (parent === rootPath) return candidate;
    candidate = parent;
  }
  return null; // fileDir === rootPath: no course/show folder wrapping the file at all
}

/** tvshow.nfo for the show a file belongs to. For course/adult the show is the root's direct child
 * folder (see guessShowTitleFromFolder), so that folder's tvshow.nfo is the one that counts — looking
 * only beside the file gave lessons directly in the course folder the NFO's title and lessons in a
 * "Module 2" subfolder the folder name, splitting one course into two shows. */
async function findShowSidecarFor(
  typeConfig: ReturnType<typeof getMediaTypeConfig>,
  fileDir: string,
  rootPath: string | null | undefined
): Promise<SidecarMetadata | null> {
  if (typeConfig.sequentialEpisodeFallback && rootPath) {
    const showDir = topLevelFolderPath(fileDir, rootPath);
    if (showDir) return findShowSidecar(showDir);
  }
  return findShowSidecar(fileDir);
}

/** The parent folder's own name (or the grandparent, when the parent is just a "Season NN" folder
 * rather than the show's own) — the folder-only half of guessSeriesTitle below, extracted so a
 * sequentialEpisodeFallback type (course/adult) can use it directly without ever considering the
 * filename. For those types the filename is a LESSON/CLIP's own title, not the show's — a bare
 * lesson file like "01 - Getting Started.mp4" has nothing for guessTitleFromText to cut at, so the
 * whole filename would otherwise look "substantial" and get mistaken for the show title itself
 * (every lesson in a course folder would end up creating its own separate "show").
 *
 * When `rootPath` is known, prefers walking all the way up to the library root's direct child
 * instead of the old single-level "Season NN" special case — a course folder can have arbitrarily
 * named/nested subfolders (Module 1, Week 2, ...) that aren't "Season NN" at all, and each one used
 * to get mistaken for its own separate course. */
function guessShowTitleFromFolder(parentDir: string, rootPath?: string): string {
  if (rootPath) {
    const topFolder = topLevelFolderPath(parentDir, rootPath);
    if (topFolder) return guessTitleFromText(path.basename(topFolder));
  }
  const parentName = path.basename(parentDir);
  const folderName = SEASON_FOLDER.test(parentName) ? path.basename(path.dirname(parentDir)) : parentName;
  return guessTitleFromText(folderName);
}

/** Same folder-awareness reasoning as detectSeasonEpisode: prefers a title guessed from the
 * filename itself when it looks substantial, otherwise falls back to the parent folder name (or
 * the grandparent, when the parent is just a "Season NN" folder rather than the series' own). Only
 * used for provider-backed episodic types (series/anime/sports), where the filename really is
 * expected to carry the show's own name alongside its season/episode marker — see
 * guessShowTitleFromFolder above for the sequentialEpisodeFallback (course/adult) case. */
function guessSeriesTitle(parentDir: string, filenameBase: string): string {
  const fromFilename = guessTitleFromText(filenameBase);
  if (fromFilename.length > 2) return fromFilename;
  return guessShowTitleFromFolder(parentDir);
}

/**
 * Walks a folder tree for files of the given extensions. Each folder is read off the main thread and raced against a
 * timeout (fsAsync.ts): a share that has gone away used to freeze the whole server in readdirSync, for as long as
 * the scan took to get there. A folder that does not answer is skipped, as an unreadable one always was.
 */
async function walkForExtensions(
  dir: string,
  extensions: string[],
  knownPaths: Set<string>,
  out: string[],
  filter?: ScanFilter,
  depth = 0,
  problems?: { outages: number }
): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await guardedFsCall("readdir", dir, FS_CALL_TIMEOUT_MS, () => fs.promises.readdir(dir, { withFileTypes: true }));
  } catch (err) {
    // A folder the scan could not read because its storage is not answering is told apart from one it may not read:
    // the first says nothing about the files in it, the second never did.
    if (err instanceof StorageTimeoutError || ["ENOTCONN", "EIO", "ESTALE", "ETIMEDOUT", "EHOSTDOWN"].includes((err as NodeJS.ErrnoException)?.code ?? "")) {
      if (problems) problems.outages++;
    }
    return;
  }
  for (const entry of entries) {
    if (isOsMetadataEntry(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (filter && isExcludedFolder(entry.name, full, filter, depth)) continue;
      await walkForExtensions(full, extensions, knownPaths, out, filter, depth + 1, problems);
    } else if (extensions.includes(path.extname(entry.name).toLowerCase()) && !knownPaths.has(full)) {
      if (filter && isExcludedFile(entry.name, filter)) continue;
      out.push(full);
    }
  }
}

/** A collection file's parent (author/series) and child (book/issue) worked out from the file's
 * own metadata or filename, for when the folder it sits in doesn't name its parent. */
interface CollectionFileIdentity {
  parentTitle: string;
  childTitle: string;
  /** Nothing named a parent, so parentTitle is the type's placeholder ("Unknown Author"). */
  placeholder?: boolean;
  /** For a placeholder child titled only by the file's own embedded metadata: that title plus the
   * file's name. Every unidentified book shares the one placeholder parent, so a generic embedded
   * title ("Introduction") would otherwise make an unrelated second book look like a copy of the
   * first and skip it as a duplicate. */
  uniqueChildTitle?: string;
  /** The existing parent row to use — set when another format of the same book is already tracked
   * there, so the new format joins it rather than being identified afresh. */
  parentId?: number;
  /** How much of this came from a sidecar or the file's own metadata rather than its name: 2 for
   * the parent, 1 for the child's title. Picks which of one book's formats speaks for all of them. */
  evidence?: number;
}

const FULL_EVIDENCE = 3;

type LooseFileVerdict = CollectionFileIdentity | { skipReason: string };

/** "(1937)"/"[2012]" at the end of a title or folder name. */
function stripTrailingYear(text: string): string {
  return text.replace(/\s*[([]\s*(?:19|20)\d{2}\s*[)\]]\s*$/, "").trim();
}

const AUTHOR_TITLE_SPLIT = /^(.+?)\s+[-–—]\s+(.+)$/; // on the first separator
const TITLE_AUTHOR_SPLIT = /^(.+)\s+[-–—]\s+(.+?)$/; // on the last separator

/** "Author - Title" (hyphen, en or em dash) split on its first separator — or, with
 * order "title-author", "Title - Author" split on its last. Null unless both halves survive
 * cleanup — and an author half with a digit in it is taken as series/volume numbering
 * ("Discworld 01 - ...", "Book 3 - ...", "01 - Chapter One"), not a name. */
export function splitAuthorTitleFilename(
  base: string,
  order: "author-title" | "title-author" = "author-title"
): { author: string; title: string } | null {
  const match = base.replace(/_/g, " ").match(order === "author-title" ? AUTHOR_TITLE_SPLIT : TITLE_AUTHOR_SPLIT);
  if (!match) return null;
  const [authorText, titleText] = order === "author-title" ? [match[1], match[2]] : [match[2], match[1]];
  if (/\d/.test(authorText)) return null;
  const author = firstAuthor(authorText);
  const title = guessTitleFromText(titleText);
  return author && title ? { author, title } : null;
}

/** The filename's author/title pair, read whichever way round the book's known author/title (from
 * its sidecar or embedded metadata) agrees with — "Carrie - Stephen King.pdf" whose PDF title is
 * "Carrie" is "Title - Author". "Author - Title" when nothing says otherwise, with `agreed` false. */
function filenameAuthorTitle(
  base: string,
  known: { title: string | null; author: string | null }
): { pair: { author: string; title: string } | null; agreed: boolean } {
  const agrees = (pair: { author: string; title: string } | null) =>
    !!pair && ((!!known.title && titlesMatch(pair.title, known.title)) || (!!known.author && titlesMatch(pair.author, known.author)));
  const straight = splitAuthorTitleFilename(base);
  if (agrees(straight)) return { pair: straight, agreed: true };
  const swapped = splitAuthorTitleFilename(base, "title-author");
  return agrees(swapped) ? { pair: swapped, agreed: true } : { pair: straight, agreed: false };
}

const YEAR_TOKEN = /^(?:19|20)\d{2}$/;

/** A comic/manga series name from an issue's filename: whatever comes before its issue/volume/
 * chapter number ("Saga 001 (2012)", "Saga #12", "One Piece v03", "Naruto Vol. 3", "Bleach Ch. 45",
 * "Chainsaw Man - Chapter 045", "Saga.001.2012"), with "(2012)"/"[Digital]"-style tags dropped. A
 * bare number only counts as the issue's when the name ends on it, or " - <issue title>" or an
 * unbracketed year follows it, so a number that's part of the name itself ("2000 AD 001", "Batman
 * 66 003", "Spider-Man 2099 001") stays in the series. With no numbering at all the whole name is
 * the series (a one-shot). Null when nothing with a letter in it is left. */
export function guessComicSeriesFromFilename(base: string): string | null {
  let text = base.replace(/_/g, " ");
  if (!/\s/.test(text)) text = text.replace(/\./g, " ");
  text = text
    .replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  let series = text;
  const marker = text.match(/\s(?:#\s*\d|v(?:ol(?:ume)?)?\.?\s*\d|ch(?:ap(?:ter)?)?\.?\s*\d|issue\s*#?\s*\d|c\d{2,4}\b)/i);
  if (marker?.index != null) {
    series = text.slice(0, marker.index);
  } else {
    const tokens = text.split(" ");
    for (let i = 1; i < tokens.length; i++) {
      if (!/^\d{1,4}(?:\.\d+)?$/.test(tokens[i])) continue;
      const next = tokens[i + 1];
      if (next === undefined || /^[-–—:]$/.test(next) || (YEAR_TOKEN.test(next) && !YEAR_TOKEN.test(tokens[i]))) {
        series = tokens.slice(0, i).join(" ");
        break;
      }
    }
  }
  series = series.replace(/[\s\-–—:,#]+$/, "").trim();
  return /\p{L}/u.test(series) ? series : null;
}

type EmbeddedTitleAuthor = { title: string | null; author: string | null } | null;

// A loose file can stay untracked scan after scan (a copy skipped as a duplicate, a book whose folder
// is kept as its author) and would otherwise be re-read every time — a PDF fully re-parsed by
// pdf.js on each scheduled scan. Keyed on path, checked against size + mtime.
const embeddedMetadataCache = new Map<string, { size: number; mtimeMs: number; value: EmbeddedTitleAuthor }>();
const EMBEDDED_METADATA_CACHE_MAX = 5000;

async function readEmbeddedUncached(filePath: string): Promise<EmbeddedTitleAuthor> {
  if (isProbeableFile(filePath)) {
    const tags = await probeAudioTags(filePath);
    if (!tags) return null;
    // A track's own title tag is usually its chapter's ("Chapter 1", "01 - Prologue"), never the book's.
    const trackTitle = tags.title && !looksLikeAudiobookPartName(tags.title) ? tags.title : null;
    return {
      author: cleanEmbeddedAuthor(tags.artist) ?? cleanEmbeddedAuthor(tags.albumArtist) ?? cleanEmbeddedAuthor(tags.author),
      title: cleanEmbeddedTitle(tags.album) ?? cleanEmbeddedTitle(trackTitle),
    };
  }
  return readBookFileMetadata(filePath);
}

/** Title/author embedded in the file itself: audio tags (via ffprobe) for an audio file, the
 * EPUB/MOBI/PDF's own metadata for an ebook. Only ever called for files whose folder doesn't name
 * their author — reading every book of every scan this way would be far too slow. */
async function readEmbeddedTitleAuthor(filePath: string): Promise<EmbeddedTitleAuthor> {
  let stat: fs.Stats;
  try {
    stat = await statAsync(filePath);
  } catch {
    return null;
  }
  const cached = embeddedMetadataCache.get(filePath);
  if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.value;
  const value = await readEmbeddedUncached(filePath);
  embeddedMetadataCache.delete(filePath);
  if (embeddedMetadataCache.size >= EMBEDDED_METADATA_CACHE_MAX) {
    const oldest = embeddedMetadataCache.keys().next().value;
    if (oldest !== undefined) embeddedMetadataCache.delete(oldest);
  }
  embeddedMetadataCache.set(filePath, { size: stat.size, mtimeMs: stat.mtimeMs, value });
  return value;
}

/** Why a file loose in the root of a type with no placeholder parent is skipped, and how to fix it. */
const LOOSE_ROOT_FIX: Record<string, string> = {
  artist: `move it into an "Artist/Album/" folder so its artist and album are known`,
  video: `move it into a folder named after its channel ("Channel/video.ext")`,
  podcast: `move it into a folder named after its podcast ("Podcast/episode.ext")`,
};

/**
 * Parent/child for a collection file sitting directly in a root folder, with no Author/Series
 * folder above it. Books/Audiobooks: author and title from its own "<basename>.opf", then its
 * embedded metadata, then an "Author - Title" filename — else the type's placeholder parent
 * ("Unknown Author"), so the book still shows up in its library. Comics/Manga: ComicInfo.xml's
 * <Series>, else the series named by the filename, else "Unknown Series". Types with no
 * placeholder (Music, Online Videos, Podcasts) are skipped with a reason saying what layout to use.
 */
async function identifyLooseRootFile(
  typeConfig: ReturnType<typeof getMediaTypeConfig>,
  filePath: string,
  fileSidecar: SidecarMetadata | null
): Promise<LooseFileVerdict> {
  const placeholder = typeConfig.placeholderParentTitle;
  if (!placeholder) {
    const fix = LOOSE_ROOT_FIX[typeConfig.key] ?? "move it into a folder named after what it belongs to";
    return { skipReason: `sits directly in the root folder with no parent folder — ${fix}` };
  }
  const base = path.basename(filePath, path.extname(filePath));
  const titleFromFilename = guessTitleFromText(base) || base.trim();
  const withFileName = (title: string) => (titlesMatch(title, titleFromFilename) ? undefined : `${title} (${titleFromFilename})`);
  const unidentified = (childTitle: string, evidence: number, titleFromEmbedded: boolean): CollectionFileIdentity => ({
    parentTitle: placeholder,
    childTitle,
    placeholder: true,
    uniqueChildTitle: titleFromEmbedded ? withFileName(childTitle) : undefined,
    evidence,
  });

  if (typeConfig.sidecarFormat === "comicinfo") {
    const series = fileSidecar?.parentTitle || guessComicSeriesFromFilename(base);
    const childTitle = fileSidecar?.title || titleFromFilename;
    const titleEvidence = fileSidecar?.title ? 1 : 0;
    if (!series) return unidentified(childTitle, titleEvidence, !!fileSidecar?.title);
    return { parentTitle: series, childTitle, evidence: (fileSidecar?.parentTitle ? 2 : 0) + titleEvidence };
  }

  const sidecarAuthor = firstAuthor(fileSidecar?.parentTitle);
  const sidecarTitle = fileSidecar?.title ?? null;
  const embedded = sidecarAuthor && sidecarTitle ? null : await readEmbeddedTitleAuthor(filePath);
  const author = sidecarAuthor ?? embedded?.author ?? null;
  const title = sidecarTitle ?? embedded?.title ?? null;
  const evidence = (author ? 2 : 0) + (title ? 1 : 0);
  if (author && title) return { parentTitle: author, childTitle: title, evidence };

  const { pair: named, agreed } = filenameAuthorTitle(base, { author, title });
  if (!author) {
    // Embedded metadata naming no author tends to carry a placeholder title too ("Layout 1",
    // "Introduction") — the filename's own Author - Title pair belongs together.
    if (named) return { parentTitle: named.author, childTitle: sidecarTitle ?? named.title, evidence: sidecarTitle ? 1 : 0 };
    return unidentified(title ?? titleFromFilename, evidence, !sidecarTitle && !!title);
  }
  // Only the author is known. The filename's halves say which one is the title only when the other
  // is that author — "Deep Learning - Adaptive Computation.pdf" by Ian Goodfellow is titled by its
  // whole name, not "Adaptive Computation".
  return { parentTitle: author, childTitle: named && agreed ? named.title : titleFromFilename, evidence };
}

/**
 * A book laid out as "Root/<Book Title>/book.epub" — a folder directly under the root that's named
 * after the book rather than its author. When the book's per-book OPF, else its embedded metadata,
 * gives a title matching the folder name and an author other than it, the book is filed under that
 * author; otherwise null, and the folder is taken as the author as before. The filename is never
 * used here: in "Stephen King/Carrie - Stephen King.epub" one half always matches the folder, and
 * nothing says which half is the author. Only for a folder holding just this one book — see
 * CollectionIdentifier.identifyInTitleFolder.
 */
async function identifyBookInTitleFolder(
  filePath: string,
  folderName: string,
  fileSidecar: SidecarMetadata | null
): Promise<CollectionFileIdentity | null> {
  const folderTitle = stripTrailingYear(folderName);
  const own = fileSidecar?.title
    ? { title: fileSidecar.title, author: firstAuthor(fileSidecar.parentTitle) }
    : await readEmbeddedTitleAuthor(filePath);
  if (!own?.title || !own.author) return null;
  if (!titlesMatch(stripTrailingYear(own.title), folderTitle) || titlesMatch(own.author, folderTitle)) return null;
  return { parentTitle: own.author, childTitle: own.title, evidence: FULL_EVIDENCE };
}

/** A file's folder plus its lowercased basename — shared by one book saved in several formats
 * ("Dune.epub", "Dune.pdf"), the same unit holdsOnlyThisItem counts as one item. */
function formatGroupKey(filePath: string): string {
  return `${path.dirname(filePath)}\0${path.basename(filePath, path.extname(filePath)).toLowerCase()}`;
}

// The order one book's formats are read for its metadata: the richest and cheapest first, PDF (a
// pdf.js parse) last.
const METADATA_FORMAT_ORDER = [".epub", ".azw3", ".mobi", ".azw", ".prc", ".cbz", ".m4b", ".m4a"];

function metadataFormatRank(filePath: string): number {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".pdf") return METADATA_FORMAT_ORDER.length + 1;
  const index = METADATA_FORMAT_ORDER.indexOf(ext);
  return index === -1 ? METADATA_FORMAT_ORDER.length : index;
}

type CollectionIdentifier = Awaited<ReturnType<typeof createCollectionIdentifier>>;

/**
 * Identifies the collection files whose folder doesn't name their parent (identifyLooseRootFile,
 * identifyBookInTitleFolder) once per book rather than once per file, for one scan. The formats of
 * a book — the untracked files sharing its folder and basename — all take the verdict of the format
 * whose sidecar/embedded metadata says the most, so "Dune.epub" (by Frank Herbert) and a bare
 * "Dune.pdf" beside it can't land under two different authors. When a format of the book is already
 * tracked, a new one joins that same parent and child instead (where the duplicate guard meets it),
 * without its metadata being read at all.
 */
async function createCollectionIdentifier(type: string, typeConfig: ReturnType<typeof getMediaTypeConfig>, files: string[]) {
  const formats = new Map<string, string[]>();
  for (const f of files) {
    const key = formatGroupKey(f);
    formats.set(key, [...(formats.get(key) ?? []), f]);
  }
  for (const group of formats.values()) group.sort((a, b) => metadataFormatRank(a) - metadataFormatRank(b));

  const tracked = new Map<string, CollectionFileIdentity>();
  // Only types that identify loose files at all — the rest skip a loose file whatever sits beside it.
  const trackedRows = !typeConfig.placeholderParentTitle
    ? []
    : ((await db
        .prepare(
          `SELECT s.file_path, s.title AS child_title, m.id AS parent_id, m.title AS parent_title, m.external_ids
           FROM sub_items s JOIN media_items m ON m.id = s.media_item_id
           WHERE s.file_path IS NOT NULL AND m.type = ?`
        )
        .all(type)) as { file_path: string; child_title: string; parent_id: number; parent_title: string; external_ids: string | null }[]);
  for (const row of trackedRows) {
    // Files only: a multiFilePerChild book's file_path is normally its whole folder.
    if (!typeConfig.extensions.includes(path.extname(row.file_path).toLowerCase())) continue;
    tracked.set(formatGroupKey(row.file_path), {
      parentTitle: row.parent_title,
      childTitle: row.child_title,
      parentId: Number(row.parent_id),
      placeholder: isPlaceholderParent({ type, title: row.parent_title, external_ids: row.external_ids }),
      evidence: FULL_EVIDENCE,
    });
  }

  const memo = <T>(cache: Map<string, Promise<T>>, key: string, compute: () => Promise<T>): Promise<T> => {
    let pending = cache.get(key);
    if (!pending) {
      pending = compute();
      cache.set(key, pending);
    }
    return pending;
  };
  const sidecars = new Map<string, Promise<SidecarMetadata | null>>();
  const looseVerdicts = new Map<string, Promise<LooseFileVerdict>>();
  const titleFolderVerdicts = new Map<string, Promise<CollectionFileIdentity | null>>();
  const formatsOf = (filePath: string) => formats.get(formatGroupKey(filePath)) ?? [filePath];

  /** The file's per-item sidecar (OPF / ComicInfo.xml), read once per scan. */
  const sidecarFor = (filePath: string, rootPath: string) => memo(sidecars, filePath, () => findFileSidecar(typeConfig, filePath, rootPath));

  return {
    sidecarFor,
    /** identifyLooseRootFile, for the whole book `filePath` is one format of. */
    identifyLoose(filePath: string, rootPath: string): Promise<LooseFileVerdict> {
      const known = tracked.get(formatGroupKey(filePath));
      if (known) return Promise.resolve(known);
      return memo(looseVerdicts, formatGroupKey(filePath), async () => {
        let best: CollectionFileIdentity | null = null;
        for (const f of formatsOf(filePath)) {
          const verdict = await identifyLooseRootFile(typeConfig, f, await sidecarFor(f, rootPath));
          if ("skipReason" in verdict) return verdict;
          if (!best || (verdict.evidence ?? 0) > (best.evidence ?? 0)) best = verdict;
          if ((best.evidence ?? 0) >= FULL_EVIDENCE) break;
        }
        return best!;
      });
    },
    /** identifyBookInTitleFolder, for the whole book `filePath` is one format of. Only a folder
     * holding just this one book can be that book's own folder; one holding several is an
     * author's, whatever their metadata says. */
    identifyInTitleFolder(filePath: string, rootPath: string, folderName: string): Promise<CollectionFileIdentity | null> {
      const known = tracked.get(formatGroupKey(filePath));
      if (known) return Promise.resolve(known);
      return memo(titleFolderVerdicts, formatGroupKey(filePath), async () => {
        if (!holdsOnlyThisItem(filePath, typeConfig.extensions)) return null;
        for (const f of formatsOf(filePath)) {
          const identity = await identifyBookInTitleFolder(f, folderName, await sidecarFor(f, rootPath));
          if (identity) return identity;
        }
        return null;
      });
    },
  };
}

const MULTI_PART_AUDIOBOOK_REASON =
  `looks like one part of a multi-file audiobook — put all of that book's files together in an "Author/Title/" folder ` +
  `(if it is a whole book on its own, give it its own "Author/Title/" folder or name it "Author - Title.m4b")`;
// "Chapter 03", "Part 2", "CD1", "Track 07" — one piece of a longer book.
const AUDIO_PART_KEYWORD = /\b(?:chapter|chap|ch|part|pt|track|trk|disc|disk|cd|section)[\s._-]*\d{1,3}\b/i;
// A track number in front of the name: "03", "01 - Opening Credits", "007 Prologue", "7. The
// Beginning", "1-01 Title". A plain number followed by words is a title ("100 Years of Solitude",
// "12 Rules for Life"), as is one that is all numbers ("11-22-63"). Never applied to .m4b, the
// single-file audiobook container, where a leading number always belongs to the title.
const LEADING_TRACK_NUMBER = /^(?:\d{1,3}$|0\d{1,2}(?:[\s._-]|$)|\d{1,3}\s*[._-].*\p{L})/u;

function looksLikeAudiobookPartName(name: string): boolean {
  return AUDIO_PART_KEYWORD.test(name) || LEADING_TRACK_NUMBER.test(name);
}

function looksLikeAudiobookPart(filePath: string): boolean {
  const base = path.basename(filePath, path.extname(filePath));
  return path.extname(filePath).toLowerCase() === ".m4b" ? AUDIO_PART_KEYWORD.test(base) : looksLikeAudiobookPartName(base);
}

/**
 * Which audio files loose in an Audiobooks root are each a whole book. A loose file has no book
 * folder, so it is imported as a book on its own — which is only right when nothing marks it as a
 * piece of a longer one: a chapter/part/track-style name, other loose files differing from it only
 * in their numbers ("Dune 01.mp3", "Dune 02.mp3"), or other loose files resolving to the same author
 * and title (tagged chapter files). Every file of such a set is skipped: importing one as the whole
 * book leaves the rest looking like duplicates, and one book per file splits it up. The same
 * basename in two formats is one book, not two parts, and numbered .m4b files ("Mistborn 1.m4b",
 * "Mistborn 2.m4b") are separate books — that container holds a whole book. The filename checks
 * come first, so a root full of chapter files is never probed.
 */
async function identifyLooseAudiobookFiles(
  files: string[],
  fileRootFolders: Map<string, { path: string }>,
  identifier: CollectionIdentifier,
  signal?: AbortSignal
): Promise<Map<string, LooseFileVerdict>> {
  const verdicts = new Map<string, LooseFileVerdict>();
  const stem = (f: string) => path.basename(f, path.extname(f)).toLowerCase();
  const groupBy = (items: string[], key: (f: string) => string) => {
    const groups = new Map<string, string[]>();
    for (const f of items) groups.set(key(f), [...(groups.get(key(f)) ?? []), f]);
    return [...groups.values()];
  };
  const skipIfSeveralParts = (group: string[]) => {
    if (new Set(group.map(stem)).size < 2) return;
    for (const f of group) verdicts.set(f, { skipReason: MULTI_PART_AUDIOBOOK_REASON });
  };

  const byRoot = new Map<string, string[]>();
  for (const f of files) {
    const root = fileRootFolders.get(f);
    if (!root || path.relative(root.path, f).split(path.sep).filter(Boolean).length >= 2) continue;
    byRoot.set(root.path, [...(byRoot.get(root.path) ?? []), f]);
  }
  for (const [rootPath, loose] of byRoot) {
    for (const f of loose) if (looksLikeAudiobookPart(f)) verdicts.set(f, { skipReason: MULTI_PART_AUDIOBOOK_REASON });
    // A name that is nothing but numbers ("1984", "11-22-63") is a title, not a numbered part of one.
    const numberable = loose.filter((f) => /\p{L}/u.test(stem(f)) && path.extname(f).toLowerCase() !== ".m4b");
    groupBy(numberable, (f) => normalizeForMatch(stem(f).replace(/\d+/g, " "))).forEach(skipIfSeveralParts);

    const identified: string[] = [];
    const identities = new Map<string, CollectionFileIdentity>();
    for (const f of loose) {
      if (signal?.aborted) return verdicts;
      if (verdicts.has(f)) continue;
      const verdict = await identifier.identifyLoose(f, rootPath);
      verdicts.set(f, verdict);
      if ("skipReason" in verdict) continue;
      identified.push(f);
      identities.set(f, verdict);
    }
    // An .m4b holds a whole book, so unidentified ones titled only by the same embedded tag (a
    // generic album several unrelated books share) are separate books, not parts of one.
    const bookKey = (f: string) => {
      const identity = identities.get(f)!;
      const child = identity.uniqueChildTitle && path.extname(f).toLowerCase() === ".m4b" ? identity.uniqueChildTitle : identity.childTitle;
      return `${normalizeForMatch(identity.parentTitle)}\n${normalizeForMatch(child)}`;
    };
    groupBy(identified, bookKey).forEach(skipIfSeveralParts);
  }
  return verdicts;
}

/** The existing child a collection file lands on, by title. Every unidentified book shares its
 * root's placeholder parent, so there a clash on a title read from the file's own metadata is a
 * generic title two unrelated books share, unless it's the same book in another format — the file
 * then takes its own unique title instead. */
function matchChildForFile(
  childSubItems: any[],
  childTitle: string,
  identity: CollectionFileIdentity | null,
  filePath: string
): { childTitle: string; childMatch: any } {
  const childMatch = childSubItems.find((s) => titlesMatch(s.title, childTitle));
  const stem = (p: string) => path.basename(p, path.extname(p)).toLowerCase();
  const uniqueTitle = identity?.uniqueChildTitle;
  if (uniqueTitle && childMatch?.has_file && childMatch.file_path && childMatch.file_path !== filePath && stem(childMatch.file_path) !== stem(filePath)) {
    return { childTitle: uniqueTitle, childMatch: childSubItems.find((s) => titlesMatch(s.title, uniqueTitle)) };
  }
  return { childTitle, childMatch };
}

async function defaultQualityProfileId(): Promise<number | null> {
  const row = (await db.prepare("SELECT id FROM quality_profiles ORDER BY id LIMIT 1").get()) as { id: number } | undefined;
  return row?.id ?? null;
}

export interface SkippedFile {
  path: string;
  reason: string;
}

/** One title a scan is limited to. */
export interface ScanScopeItem {
  id?: number;
  title: string;
}

export interface ScanImportResult {
  matched: number;
  created: number;
  skipped: number;
  skippedFiles: SkippedFile[];
  unsupported?: string;
  alreadyRunning?: boolean;
  /** A folder of the library did not answer (a share that hung or is gone): what is not found says nothing about its files. */
  incomplete?: boolean;
}

/** Guards against two overlapping scans of the same type racing each other — e.g. a scheduled
 * "Library Import" job firing while an admin's manual "Scan & Import" click (or a duplicate click)
 * is still in flight. Both would otherwise load their own independent snapshot of existing
 * series/collection parents before either had inserted anything, each conclude "no existing match"
 * for the same new show, and both insert their own duplicate media_items row for it — this was the
 * cause of library-wide duplicate TV shows reported after scanning. probeMediaInfo's per-file
 * ffprobe call is slow enough (real subprocess I/O) that this race was easy to hit in practice, not
 * just a theoretical window. */
const scansInProgress = new Set<string>();

// Every scan of a type — whole-library or per-item (the Scan & Import button, or Refresh re-scanning
// a course/adult show) — runs one at a time. A per-item scan overlapping a whole-library one took its
// own snapshot of known files, re-imported a lesson the other had just added, and numbered it
// MAX(episode)+1: the same file twice, as two episodes.
const scanQueues = new Map<string, Promise<unknown>>();

function runScanExclusively<T>(type: string, task: () => Promise<T>): Promise<T> {
  const previous = scanQueues.get(type) ?? Promise.resolve();
  const run = previous.then(task);
  // Never rejects, so one failed scan doesn't fail every scan queued behind it.
  const settled = run.catch(() => undefined);
  scanQueues.set(type, settled);
  void settled.then(() => {
    if (scanQueues.get(type) === settled) scanQueues.delete(type);
  });
  return run;
}

/**
 * Scans a library type's root folder(s) for media files not already tracked by any media_item/
 * episode/sub_item, and imports them: matches an existing "missing" item (movie) or series
 * (episodic) by a guessed title where possible (has_file=1 + path, same as a normal grab import),
 * else creates a new minimal item/series outright — a fresh library with nothing pre-added in
 * AoNarr yet still gets fully imported, not just files that happen to match something already
 * there. For "collection" shapes (books, comics, music, video channels, courses), the same idea
 * applies one level deeper: the file's immediate parent folder (relative to the root folder) is
 * taken as the parent item's title (Artist/Author/Creator — matched against an existing item or
 * created), and the child (Album/Book/Issue) is either the next folder down (for
 * `multiFilePerChild` types like Music, where an album is a folder of tracks — the whole folder
 * becomes one sub_item) or the file's own name (for everything else, one file per child). A
 * book/audiobook/comic file loose in the root itself has no such folder and is identified from its
 * own metadata/filename instead (see identifyLooseRootFile).
 */
/** `onlyTitle`, when given, scopes the scan to just the one item with that title — every file
 * whose guessed title/parent-folder title doesn't match it is skipped without touching the
 * database (no new item gets created for it), rather than the normal whole-library behavior of
 * importing anything it finds. Used by the per-item "Scan & Import" button on a media page. */
export async function scanAndImportLibrary(
  type: string,
  signal?: AbortSignal,
  onlyTitle?: string,
  onlySeasonNumber?: number,
  onlyMediaItemId?: number,
  linkOnly = false,
  scope?: ScanScopeItem[]
): Promise<ScanImportResult> {
  // A per-item scan while a whole-library scan is running or queued is left to that scan, which
  // walks this item's files too. Per-item scans only queue behind each other: they're short.
  if (scansInProgress.has(type)) {
    log.warn(`[libraryScan] a scan for "${type}" is already running — skipping this overlapping request`);
    return { matched: 0, created: 0, skipped: 0, skippedFiles: [], alreadyRunning: true };
  }
  const scoped = !!onlyTitle || !!scope?.length;
  if (!scoped) scansInProgress.add(type);
  // Only a whole-library scan (not a per-item one) gets a tracked progress entry — a per-item scan
  // is fast and isn't what the client's progress widget is for. scanAndImportLibraryInner's own
  // updateBackgroundJob/incrementBackgroundJobDone calls below are always made unconditionally and
  // just no-op when there's no tracked job to update (see backgroundJobs.ts), so nothing here needs
  // to thread a "is this job tracked" flag down into it.
  const jobId = !scoped ? startBackgroundJob("scan", type, `Scan & Import — ${getMediaTypeConfig(type).label}`) : null;
  let errorMessage: string | undefined;
  try {
    return await runScanExclusively(type, () => scanAndImportLibraryInner(type, signal, onlyTitle, onlySeasonNumber, onlyMediaItemId, linkOnly, scope));
  } catch (err) {
    errorMessage = (err as Error).message;
    throw err;
  } finally {
    if (!scoped) scansInProgress.delete(type);
    if (jobId) finishBackgroundJob(jobId, errorMessage);
  }
}

async function scanAndImportLibraryInner(
  type: string,
  signal?: AbortSignal,
  onlyTitle?: string,
  onlySeasonNumber?: number,
  onlyMediaItemId?: number,
  linkOnly = false,
  scope?: ScanScopeItem[]
): Promise<ScanImportResult> {
  const typeConfig = getMediaTypeConfig(type);
  const result: ScanImportResult = { matched: 0, created: 0, skipped: 0, skippedFiles: [] };
  // Which titles this scan is for: one (the per-item button), several (the scan after a batch of adds shares one walk), or all.
  const scopeTargets: ScanScopeItem[] | null = scope?.length ? scope : onlyTitle ? [{ id: onlyMediaItemId, title: onlyTitle }] : null;
  // The targets' titles are normalized once here, not once per file and target.
  const scopeIndex = scopeTargets ? buildScopeTitleIndex(scopeTargets) : null;
  const inScope = (title: string): boolean => !scopeIndex || scopeIndex.has(title);
  const scopeIdOf = (title: string): number | undefined => (scopeIndex ? scopeIndex.find(title)?.id : onlyMediaItemId);

  const folders = ((await db.prepare("SELECT * FROM root_folders WHERE media_type = ?").all(type)) as any[]).map(rootFolderFromRow);
  if (folders.length === 0) return result;

  const knownPaths = new Set<string>([
    ...((await db.prepare("SELECT path FROM media_items WHERE path IS NOT NULL AND type = ?").all(type)) as { path: string }[]).map(
      (r) => r.path
    ),
    ...(
      (await db
        .prepare(
          `SELECT e.file_path FROM episodes e JOIN media_items m ON m.id = e.media_item_id WHERE e.file_path IS NOT NULL AND m.type = ?`
        )
        .all(type)) as { file_path: string }[]
    ).map((r) => r.file_path),
    ...(
      (await db
        .prepare(
          `SELECT s.file_path FROM sub_items s JOIN media_items m ON m.id = s.media_item_id WHERE s.file_path IS NOT NULL AND m.type = ?`
        )
        .all(type)) as { file_path: string }[]
    ).map((r) => r.file_path),
  ]);

  let files: string[] = [];
  // Tracks which root folder each file came from — used for a new item's root_folder_id, a
  // collection file's path relative to its root, and (course/adult) its true top-level show folder
  // (see guessShowTitleFromFolder). Looked up here rather than by string prefix against the folder
  // list, which picked /data/music for a file under /data/music-lossless.
  const fileRootFolders = new Map<string, (typeof folders)[number]>();
  const scanFilter = scanFilterFor(type, [recycleBinDirectory()]);
  const walkProblems = { outages: 0 };
  for (const folder of folders) {
    const folderFiles: string[] = [];
    await walkForExtensions(folder.path, typeConfig.extensions, knownPaths, folderFiles, scanFilter, 0, walkProblems);
    for (const f of folderFiles) fileRootFolders.set(f, folder);
    files.push(...folderFiles);
  }

  // multiFilePerChild sub_items track a whole album FOLDER as one file_path — a plain per-file
  // knownPaths check above wouldn't catch individual track files inside an already-known album, so
  // every already-tracked album folder's files are excluded here instead, up front.
  if (typeConfig.shape === "collection" && typeConfig.multiFilePerChild) {
    const knownAlbumFolders = new Set(
      (
        (await db
          .prepare(
            `SELECT s.file_path FROM sub_items s JOIN media_items m ON m.id = s.media_item_id WHERE s.file_path IS NOT NULL AND m.type = ?`
          )
          .all(type)) as { file_path: string }[]
      ).map((r) => r.file_path)
    );
    // A multi-disc album's stored file_path is the album's own folder (the disc subfolders'
    // grandparent, e.g. "Artist/Album [2CD]"), not a track's immediate parent (its own disc
    // subfolder, "Artist/Album [2CD]/CD1") — check both levels so those tracks are actually
    // excluded here instead of being re-walked/re-matched on every future scan.
    files = files.filter((f) => {
      const dir = path.dirname(f);
      return !knownAlbumFolders.has(dir) && !knownAlbumFolders.has(path.dirname(dir));
    });
  }

  // Matched against ALL items of this type, not just has_file=0 ones — same reasoning as
  // seriesItems/collectionParents below. Filtering to only-missing here was the root cause of
  // movies (and other single-shape types) getting duplicated: an already-imported movie is
  // invisible to this match once it has a file, so a second file that guesses the same title
  // (an extra copy, a sample left behind, a re-download) always fell to the "no match" branch and
  // created a brand new row instead of being recognized as the same movie.
  const singleShapeItems = (await db.prepare("SELECT * FROM media_items WHERE type = ?").all(type)) as any[];
  const seriesItems = typeConfig.shape === "episodic" ? ((await db.prepare("SELECT * FROM media_items WHERE type = ?").all(type)) as any[]) : [];
  const collectionParents =
    typeConfig.shape === "collection" ? ((await db.prepare("SELECT * FROM media_items WHERE type = ?").all(type)) as any[]) : [];
  const qualityProfileId = await defaultQualityProfileId();
  const identifier = typeConfig.shape === "collection" ? await createCollectionIdentifier(type, typeConfig, files) : null;
  const looseAudiobookVerdicts =
    identifier && typeConfig.multiFilePerChild && typeConfig.placeholderParentTitle
      ? await identifyLooseAudiobookFiles(files, fileRootFolders, identifier, signal)
      : new Map<string, LooseFileVerdict>();
  // The "Unknown Author"/"Unknown Series" bucket of one root folder. Each root gets its own, so
  // Organize & Rename never moves one root's unidentified files into another root's folder.
  const placeholderParentIn = (rootFolderId: number) =>
    collectionParents.find(
      (m) => Number(m.root_folder_id) === rootFolderId && isPlaceholderParent({ type, title: m.title, external_ids: m.external_ids })
    );

  // No-ops when this particular call has no tracked job (a per-item scan — see
  // scanAndImportLibrary's own comment on jobId above) — safe to call unconditionally.
  updateBackgroundJob("scan", type, { total: files.length });

  for (const filePath of files) {
    if (signal?.aborted) break;
    incrementBackgroundJobDone("scan", type);
    const base = path.basename(filePath, path.extname(filePath));
    const parentDir = path.dirname(filePath);

    try {
      if (typeConfig.shape === "episodic") {
        let { season, episodes: parsedEpisodes } = detectSeasonEpisode(path.basename(parentDir), base);

        // A per-episode sidecar (Kodi's own-basename .nfo, e.g. "S01E01.nfo" next to "S01E01.mkv")
        // can supply season/episode when the filename itself carries no scene-style marker at all
        // — checked before the "couldn't detect" skip guard below, so a real per-episode NFO can
        // rescue a file that would otherwise be skipped (or, for a sequentialEpisodeFallback type,
        // would otherwise get a synthesized number instead of the NFO's own real one).
        const episodeSidecar = typeConfig.sidecarFormat === "kodi-video" ? await findEpisodeSidecar(filePath) : null;
        // Whether the filename itself carries the show's own numbering ("Show.S01E03", "Show 1x03",
        // "Show.2024.05.01") and so, in front of it, the show's name. A bare "E03" only counts as
        // numbering relative to its Season/Specials folder — the words before it are the episode's
        // own title, never the show's.
        const ownParse = parseReleaseTitle(base, FILE_NAME);
        const filenameHasMarker =
          parsedEpisodes.length > 0 &&
          ((ownParse.seasonNumber != null && !!ownParse.episodeNumbers?.length) || EPISODE_X_FORMAT.test(base) || !!ownParse.airDate);
        // Never collapses a multi-episode filename ("S01E01-E02") to the NFO's single <episode> —
        // that linked only E01 and left E02 "missing" although this file contains it.
        if (episodeSidecar?.season != null && episodeSidecar?.episode != null && parsedEpisodes.length <= 1) {
          season = episodeSidecar.season;
          parsedEpisodes = [episodeSidecar.episode];
        }
        // A file numbered only by a fansub absolute number or an air date names its episode through
        // the show's stored episode list: resolved below, once the show is known.
        const numberedByList =
          (season === null || parsedEpisodes.length === 0) && !typeConfig.sequentialEpisodeFallback && (ownParse.absoluteEpisode != null || !!ownParse.airDate);
        // Only a fallback-enabled type (course/adult — folder-as-show with no episode-listing
        // provider that could ever backfill a real episode list) tolerates a file with no
        // scene-style marker at all; everything else keeps the original "skip it" behavior
        // unchanged. Season defaults to 1 immediately (independent of which show it belongs to);
        // the episode number, when still unknown, is resolved further below once the show itself
        // is known, since numbering needs to see that show's own existing episodes.
        if ((season === null || parsedEpisodes.length === 0) && !typeConfig.sequentialEpisodeFallback && !numberedByList) {
          result.skipped++;
          result.skippedFiles.push({ path: filePath, reason: "couldn't detect a season/episode number from the filename or folder" });
          continue;
        }
        if (season === null && !numberedByList) season = 1;
        // Only the sequential-fallback numbering path below (course/adult, always exactly one
        // synthesized episode per file — never a real multi-episode release) still deals in a
        // single scalar; every other type moves straight to `parsedEpisodes` for the write loop.
        let episode: number | null = parsedEpisodes.length > 0 ? parsedEpisodes[0] : null;

        // A show-level sidecar (tvshow.nfo) always wins over filename/folder guessing when
        // present — sequentialEpisodeFallback types (course/adult) otherwise take the show title
        // from the FOLDER (the filename there is a lesson/clip's own title, never the show's
        // name), unlike a provider-backed episodic type's filename ("Breaking.Bad.S01E01.mkv"),
        // which really does carry the show's own name alongside its season/episode marker.
        const rootPath = fileRootFolders.get(filePath)?.path;
        const showSidecar = typeConfig.sidecarFormat === "kodi-video" ? await findShowSidecarFor(typeConfig, parentDir, rootPath) : null;
        let guessedTitle = showSidecar?.title ?? "";
        if (!guessedTitle) {
          if (typeConfig.sequentialEpisodeFallback) {
            guessedTitle = guessShowTitleFromFolder(parentDir, rootPath);
          } else if (filenameHasMarker) {
            guessedTitle = guessSeriesTitle(parentDir, base);
          } else if (numberedByList && ownParse.title) {
            // "[SubsPlease] One Piece - 1085" names its show; the folder is the second choice below.
            guessedTitle = ownParse.title;
          } else if (!rootPath || path.resolve(parentDir) !== path.resolve(rootPath)) {
            // Numbered only by its .nfo, so the filename is the episode's own title ("Behind the
            // Scenes.mkv"), not the show's — guessing from it created and enriched an unrelated
            // show. The folder names the show; a file loose in the library root has none.
            guessedTitle = guessShowTitleFromFolder(parentDir);
          }
        }
        if (!guessedTitle) {
          result.skipped++;
          result.skippedFiles.push({ path: filePath, reason: "couldn't guess a series title from the filename or folder" });
          continue;
        }
        if (!inScope(guessedTitle)) continue;
        if (onlySeasonNumber != null && season !== onlySeasonNumber) continue;
        const parsed = parseReleaseTitle(base, FILE_NAME);
        const quality = parsed.quality === "Unknown" ? null : parsed.quality;

        // A year in the filename is the show's only when the filename names the show before its
        // numbering (not an encode year after it), and never an air date's (that's the episode's
        // year, not the premiere's).
        const fileYear = filenameHasMarker && !parsed.airDate ? parsed.titleYear : null;
        let found = matchExistingItem(seriesItems, guessedTitle, showSidecar?.year ?? fileYear, true);
        // The show's own folder says whose file this is when the name in the file does not: "Andor.S02E01"
        // in "Star Wars - Andor/" belongs to that show, and a second show "Andor" sharing its folder is
        // a duplicate. Episodes of one show already sitting in the folder are not taken as a sign: in a
        // folder several shows share, they would claim every other show's files.
        const showDir = SEASON_FOLDER.test(path.basename(parentDir)) ? path.dirname(parentDir) : parentDir;
        const inShowFolder = !!rootPath && path.resolve(showDir) !== path.resolve(rootPath);
        if (!found && !showSidecar && inShowFolder && (numberedByList || filenameHasMarker)) {
          const rootFolderId = fileRootFolders.get(filePath)?.id;
          const storedFolder = path.relative(path.resolve(rootPath), path.resolve(showDir)).split(path.sep).join("/");
          const owners = seriesItems.filter(
            (m) => m.library_folder === storedFolder && (m.root_folder_id == null || Number(m.root_folder_id) === rootFolderId)
          );
          if (owners.length === 1) found = { item: owners[0] };
        }
        if (!found && !showSidecar && (numberedByList || (filenameHasMarker && inShowFolder))) {
          const folderTitle = guessShowTitleFromFolder(parentDir);
          if (folderTitle && folderTitle !== guessedTitle) found = matchExistingItem(seriesItems, folderTitle, fileYear, true);
        }
        let seriesMatch: any = found && "item" in found ? found.item : undefined;
        // A per-item scan already passed the loose onlyTitle gate above for this file — it belongs
        // to the known target, so attach it there rather than creating a "The Office" twin next to
        // "The Office (US)" because the strict match missed, or skipping it as ambiguous between
        // two shows that share the title.
        const scopedId = scopeIdOf(guessedTitle);
        if (!seriesMatch && scopedId) {
          seriesMatch = seriesItems.find((m) => m.id === scopedId && (!found || !("ambiguous" in found) || found.ambiguous.includes(m)));
        }
        if (!seriesMatch && found && "ambiguous" in found) {
          result.skipped++;
          result.skippedFiles.push({ path: filePath, reason: ambiguousReason(found.ambiguous) });
          continue;
        }

        if (seriesMatch && seriesMatch.legacy_shape) {
          // An existing show that predates this type's switch to "episodic" and hasn't been
          // converted yet (see media_items.legacy_shape) — its real data still lives in the old
          // sub_items/single-file structure, so attaching a new episode row here would create a
          // hybrid, half-old/half-new item. Leave it alone until the admin runs Convert to Episodic.
          result.skipped++;
          result.skippedFiles.push({
            path: filePath,
            reason: `"${seriesMatch.title}" hasn't been converted to the new episode structure yet — run Convert to Episodic for this library first`,
          });
          continue;
        }

        if (numberedByList) {
          const numbered = seriesMatch ? await episodeFromList(seriesMatch.id, ownParse) : null;
          if (!numbered) {
            result.skipped++;
            result.skippedFiles.push({
              path: filePath,
              reason: seriesMatch
                ? `couldn't place it in "${seriesMatch.title}": no single episode there has ${ownParse.airDate ? `the air date ${ownParse.airDate}` : `the absolute number ${ownParse.absoluteEpisode}`} (Refresh the show to fill its episode list in)`
                : `no show in the library is called "${guessedTitle}", so there is no episode list to place a ${ownParse.airDate ? "date-named" : "number-only"} file in`,
            });
            continue;
          }
          // "Show/Season 02/Show - 05.mkv": a season folder that disagrees with where the number
          // falls says the number is not the show's absolute one (or the folder is wrong).
          const folderMatch = path.basename(parentDir).match(SEASON_FOLDER);
          const folderSeason = folderMatch ? Number(folderMatch[1] ?? folderMatch[2] ?? 0) : null;
          if (folderSeason != null && folderSeason !== numbered.season) {
            result.skipped++;
            result.skippedFiles.push({
              path: filePath,
              reason: `its season folder says season ${folderSeason}, but "${seriesMatch.title}" has that number in season ${numbered.season}`,
            });
            continue;
          }
          season = numbered.season;
          parsedEpisodes = [numbered.episode];
        }

        if (!seriesMatch) {
          // A scan run to link one new title's files never creates another title.
          if (linkOnly) {
            result.skipped++;
            continue;
          }
          // No existing series to match against at all — create one, same as the single-shape
          // branch already does for movies. Otherwise a fresh TV library with nothing pre-added
          // in AoNarr yet would skip every single file with nothing to show for it.
          const folder = fileRootFolders.get(filePath);
          const insertResult = await db
            .prepare(
              `INSERT INTO media_items (type, title, sort_title, root_folder_id, quality_profile_id, monitored, has_file, status)
               VALUES (?, ?, ?, ?, ?, 1, 0, 'unknown')`
            )
            .run(type, guessedTitle, guessedTitle.toLowerCase(), folder?.id ?? null, qualityProfileId);
          const newId = Number(insertResult.lastInsertRowid);
          seriesMatch = { id: newId, title: guessedTitle, has_file: 0 };
          seriesItems.push(seriesMatch);

          // Best-effort: enrich the new show right away and seed the real episode list (title/air
          // date/overview) — without this, every episode this scan creates for a brand new show
          // gets stuck with a generic "Episode N" title and no air date forever, since nothing else
          // ever revisits an episode row once it exists. A show-level sidecar (tvshow.nfo) always
          // wins when present — including for a sequentialEpisodeFallback type (course/adult),
          // which has no metadataProviders at all and would otherwise never get enriched here — a
          // plain title/provider search runs otherwise, exactly as before. Only external_ids/
          // overview/poster/year are saved on the show itself, never title/sort_title — overwriting
          // those here would make this show's own title stop matching the very filename-guessed
          // title future scans of the same folder guess, breaking re-matching.
          try {
            // The year re-rank puts any same-year hit (a newer spin-off) first, so a hit whose title
            // or year disagrees is no match. course/adult shows are folder-titled and never renamed
            // by a hit (see refreshOneItem), so only the year applies to them.
            const best = showSidecar
              ? await resolveSidecarEnrichment(type, showSidecar)
              : typeConfig.sequentialEpisodeFallback
              ? (await searchMetadata(type as any, guessedTitle, undefined, fileYear)).find((r) => fileYear == null || r.year == null || Math.abs(r.year - fileYear) <= 1)
              : // Two same-titled hits (a remake and its original) and no year in the file: neither is
                // verifiably this show, and the first is wrong half the time.
                pickVerifiedProviderHit(await searchMetadata(type as any, guessedTitle, undefined, fileYear), guessedTitle, fileYear);
            if (best) {
              // A local poster/backdrop (see localArtwork.ts) always wins over whatever `best`
              // resolved to, live-fetched or not — the same "an explicit local file is the most
              // deliberate signal there is" reasoning the rest of the sidecar work already applies.
              const poster = artworkColumns(showSidecar?.localPosterPath, best.posterUrl);
              const backdrop = artworkColumns(showSidecar?.localBackdropPath, best.backdropUrl);
              await db
                .prepare(
                  `UPDATE media_items SET overview = ?, poster_url = ?, backdrop_url = COALESCE(?, backdrop_url), year = ?,
                   external_ids = ?, release_date = ?, content_rating = ?, genres = ?, status = COALESCE(?, status),
                   local_poster_path = ?, local_poster_token = COALESCE(?, local_poster_token),
                   local_backdrop_path = ?, local_backdrop_token = COALESCE(?, local_backdrop_token) WHERE id = ?`
                )
                .run(
                  best.overview ?? null,
                  poster.url,
                  backdrop.url,
                  best.year ?? null,
                  JSON.stringify(best.externalIds ?? {}),
                  best.releaseDate ?? null,
                  best.contentRating ?? null,
                  best.genres && best.genres.length > 0 ? JSON.stringify(best.genres) : null,
                  best.status ?? null,
                  poster.localPath,
                  poster.token,
                  backdrop.localPath,
                  backdrop.token,
                  newId
                );
              await syncMissingChildren(newId, typeConfig, best.externalIds ?? {});
            }
          } catch {
            // No network / provider unavailable — falls back to the guessed title and placeholder
            // episode below, same as before this enrichment existed.
          }
        }

        if (episode === null) {
          // sequentialEpisodeFallback is guaranteed true here (the only way season/episode could
          // both still be null past the initial guard above) — try a leading "01 - " style number
          // in the filename first, same convention/collision-guard upsertTrackFromFile already uses
          // for un-numbered album tracks, so numbered lessons land in content order rather than
          // whatever order the filesystem happens to walk them in; falls back to appending after
          // this show's current highest episode in the season for anything else unnumbered.
          const leadingNumber = base.match(/^(\d{1,3})\b/);
          let candidate = leadingNumber ? Number(leadingNumber[1]) : null;
          if (candidate) {
            const collision = (await db
              .prepare("SELECT file_path FROM episodes WHERE media_item_id = ? AND season_number = ? AND episode_number = ?")
              .get(seriesMatch.id, season, candidate)) as { file_path: string | null } | undefined;
            if (collision?.file_path && path.resolve(collision.file_path) !== path.resolve(filePath)) candidate = null;
          }
          if (!candidate) {
            const maxRow = (await db
              .prepare("SELECT COALESCE(MAX(episode_number), 0) AS m FROM episodes WHERE media_item_id = ? AND season_number = ?")
              .get(seriesMatch.id, season)) as { m: number };
            candidate = Number(maxRow.m) + 1;
          }
          episode = candidate;
        }

        const mediaInfo = isProbeableFile(filePath) ? await probeLibraryFile(filePath) : null;
        const mediaInfoJson = mediaInfo ? JSON.stringify(mediaInfo) : null;
        // Sonarr-style multi-episode file: one physical file that's actually episodes 1 and 2
        // together (a "S01E01-E02"/"S01E01E02" filename) gets the SAME file_path/quality/
        // media_info written to every one of those episodes' own rows, not just the first — see
        // detectSeasonEpisode's own doc comment. The sequential-fallback path (course/adult)
        // always synthesizes exactly one number here, so this loop runs once for every file
        // outside the real multi-episode case, unchanged from before.
        const targetEpisodeNumbers = parsedEpisodes.length > 0 ? parsedEpisodes : [episode as number];
        for (const targetEpisode of targetEpisodeNumbers) {
          const existingEp = (await db
            .prepare("SELECT id, has_file, file_path FROM episodes WHERE media_item_id = ? AND season_number = ? AND episode_number = ?")
            .get(seriesMatch.id, season, targetEpisode)) as { id: number; has_file: number; file_path: string | null } | undefined;
          if (existingEp?.has_file && existingEp.file_path !== filePath) {
            // Already has a different file — same reasoning as the "single" shape branch below:
            // leave the already-tracked file alone rather than silently repointing the episode at
            // an unrelated second file (a leftover sample, a stray duplicate) that merely parses to
            // the same season/episode.
            result.skipped++;
            result.skippedFiles.push({
              path: filePath,
              reason: `matched existing episode S${season}E${targetEpisode} which already has a file — left in place rather than duplicating or overwriting`,
            });
            continue;
          } else if (existingEp) {
            // Reached when this episode's row already exists but its *file path* just changed (a
            // re-download/re-encode under a new filename, still same season/episode) — a per-episode
            // sidecar at the new path always wins here too, not just on first import. Note this is
            // NOT how an in-place edit to an already-tracked file's own .nfo gets picked up (that
            // file's path is unchanged, so the scan walk never revisits it at all — see knownPaths
            // in scanAndImportLibraryInner); refreshOneItem's own dedicated per-episode sidecar pass
            // handles that case instead. Same single-target-episode guard as the create branch below.
            const sidecarTitle = targetEpisodeNumbers.length === 1 ? episodeSidecar?.title : null;
            await db
              .prepare(
                `UPDATE episodes SET has_file = 1, file_path = ?, quality = ?, media_info = ?
                 ${sidecarTitle ? ", title = ?, overview = COALESCE(?, overview)" : ""} WHERE id = ?`
              )
              .run(
                filePath,
                quality,
                mediaInfoJson,
                ...(sidecarTitle ? [sidecarTitle, episodeSidecar?.overview ?? null] : []),
                existingEp.id
              );
          } else {
            // A per-episode sidecar's own title always wins when present, for every episodic type
            // (not just sequentialEpisodeFallback ones) — checked before either fallback below.
            // Only meaningful when this file resolves to exactly one target episode; a real
            // multi-episode file's sidecar (rare in practice) would otherwise apply one episode's
            // title to every episode it covers, which is worse than the plain placeholder.
            // Otherwise: a fallback type has no episode-listing provider that will ever revisit
            // this row and give it a real title later (unlike series/anime, where
            // syncMissingChildren backfills the provider's own episode titles) — seed the
            // filename-derived title up front instead of a permanent "Episode N" placeholder.
            // Non-fallback types keep that placeholder, exactly as before.
            // Same leading-number stripping upsertTrackFromFile already applies to a track's own
            // title — without it, a numbered lesson's title would keep its own "01 - " prefix, which
            // looks redundant next to the episode number the UI already shows beside it.
            const singleTargetSidecar = targetEpisodeNumbers.length === 1 ? episodeSidecar : null;
            const episodeTitle =
              singleTargetSidecar?.title ??
              (typeConfig.sequentialEpisodeFallback
                ? guessTitleFromText(base.replace(/^\d{1,3}[\s._-]*/, "")) || `Episode ${targetEpisode}`
                : `Episode ${targetEpisode}`);
            await db
              .prepare(
                `INSERT INTO episodes (media_item_id, season_number, episode_number, title, overview, monitored, has_file, file_path, quality, media_info)
                 VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, ?)`
              )
              .run(seriesMatch.id, season, targetEpisode, episodeTitle, singleTargetSidecar?.overview ?? null, filePath, quality, mediaInfoJson);
          }
          result.matched++;
        }
      } else if (typeConfig.shape === "collection") {
        const folder = fileRootFolders.get(filePath);
        if (!folder) {
          result.skipped++;
          result.skippedFiles.push({ path: filePath, reason: "not inside any configured root folder" });
          continue;
        }
        const relSegments = path.relative(folder.path, filePath).split(path.sep).filter(Boolean);
        const looseInRoot = relSegments.length < 2;
        // The per-book OPF / per-issue ComicInfo.xml — one issue's ComicInfo.xml carries both its
        // series and its own title, so it's read once here and reused for both the parent and the
        // child below. Books/Audiobooks' OPF is per-book only, with no author-level sidecar
        // convention — their parent stays folder-guessed unless the folder doesn't name the author.
        // Music's artist.nfo/album.nfo are folder-based and read separately.
        const fileSidecar =
          typeConfig.sidecarFormat === "opf" || typeConfig.sidecarFormat === "comicinfo"
            ? await identifier!.sidecarFor(filePath, folder.path)
            : null;
        // Normally the first folder under the root names the parent. A file loose in the root has
        // no such folder, and a book in "Root/<Book Title>/" has one named after the book itself —
        // both are identified from the file's own metadata/filename instead.
        let identity: CollectionFileIdentity | null = null;
        if (looseInRoot) {
          const loose = looseAudiobookVerdicts.get(filePath) ?? (await identifier!.identifyLoose(filePath, folder.path));
          if ("skipReason" in loose) {
            result.skipped++;
            result.skippedFiles.push({ path: filePath, reason: loose.skipReason });
            continue;
          }
          identity = loose;
        } else if (relSegments.length === 2 && typeConfig.sidecarFormat === "opf" && !typeConfig.multiFilePerChild) {
          identity = await identifier!.identifyInTitleFolder(filePath, folder.path, relSegments[0]);
        }
        const artistSidecar = typeConfig.sidecarFormat === "kodi-music" ? await findArtistSidecar(path.join(folder.path, relSegments[0])) : null;
        const parentTitle =
          identity?.parentTitle ??
          artistSidecar?.title ??
          (typeConfig.sidecarFormat === "comicinfo" ? fileSidecar?.parentTitle : null) ??
          guessTitleFromText(relSegments[0]);
        if (!parentTitle) {
          result.skipped++;
          result.skippedFiles.push({
            path: filePath,
            reason: `couldn't guess a title from the parent folder name "${relSegments[0]}" — rename the folder to the name of the author/series/artist it holds`,
          });
          continue;
        }
        if (!inScope(parentTitle)) continue;

        const folderId = Number(folder.id);
        const isPlaceholderRow = (m: any) => isPlaceholderParent({ type, title: m.title, external_ids: m.external_ids });
        // Unidentified files (and a folder named like the placeholder) belong in this root's own
        // placeholder bucket. An unidentified file never joins a same-titled author/series that has
        // since been matched to a provider — it'd be filed under a stranger.
        const wantsPlaceholder = !!identity?.placeholder || isPlaceholderParent({ type, title: parentTitle });
        let parentMatch =
          (identity?.parentId != null ? collectionParents.find((m) => Number(m.id) === identity!.parentId) : undefined) ??
          (wantsPlaceholder ? placeholderParentIn(folderId) : undefined) ??
          (identity?.placeholder ? undefined : collectionParents.find((m) => titlesMatch(m.title, parentTitle) && !isPlaceholderRow(m)));
        const scopedId = scopeIdOf(parentTitle);
        if (!parentMatch && scopedId && !wantsPlaceholder) {
          const target = collectionParents.find((m) => Number(m.id) === scopedId);
          // A parent read from the file's own metadata or name ("Stephen King - It.epub") only falls
          // back to the target when it names the target: the loose title gate lets "Stephen King"
          // through for an author "King", who is someone else.
          if (identity && target && !sameTitleIgnoringQualifier(parentTitle, target.title)) continue;
          parentMatch = target;
        }
        // A per-item scan never files anything outside its own item. The loose title gate above lets
        // an unidentified file through for any item with "Unknown" in its title, but that file only
        // belongs to a scan of its own root's placeholder bucket.
        if (scopedId && wantsPlaceholder && Number(parentMatch?.id) !== scopedId) continue;
        if (!parentMatch) {
          if (linkOnly) continue;
          // The "Unknown Author"/"Unknown Series" bucket is never auto-searched: there's no real
          // author/series to find releases for (see isPlaceholderParent).
          const monitored = isPlaceholderParent({ type, title: parentTitle }) ? 0 : 1;
          const insertResult = await db
            .prepare(
              `INSERT INTO media_items (type, title, sort_title, root_folder_id, quality_profile_id, monitored, has_file, status)
               VALUES (?, ?, ?, ?, ?, ?, 0, 'unknown')`
            )
            .run(type, parentTitle, parentTitle.toLowerCase(), folder.id, qualityProfileId, monitored);
          parentMatch = { id: Number(insertResult.lastInsertRowid), title: parentTitle, has_file: 0, root_folder_id: folderId, external_ids: null };
          collectionParents.push(parentMatch);

          // Same best-effort enrichment-on-creation the episodic branch already does — a
          // sidecar-matched new artist otherwise sits with no overview/poster until something else
          // revisits it. Comics/Manga/Books/Audiobooks stay unenriched here (their sidecar is
          // per-child, not per-parent) — their own children enrich the parent below once matched.
          if (artistSidecar) {
            try {
              const best = await resolveSidecarEnrichment(type, artistSidecar);
              if (best) {
                const poster = artworkColumns(artistSidecar.localPosterPath, best.posterUrl);
                const backdrop = artworkColumns(artistSidecar.localBackdropPath, best.backdropUrl);
                await db
                  .prepare(
                    `UPDATE media_items SET overview = COALESCE(?, overview), poster_url = COALESCE(?, poster_url),
                     backdrop_url = COALESCE(?, backdrop_url), year = COALESCE(?, year), release_date = COALESCE(?, release_date),
                     content_rating = COALESCE(?, content_rating), genres = COALESCE(?, genres), external_ids = ?,
                     local_poster_path = COALESCE(?, local_poster_path), local_poster_token = COALESCE(?, local_poster_token),
                     local_backdrop_path = COALESCE(?, local_backdrop_path), local_backdrop_token = COALESCE(?, local_backdrop_token)
                     WHERE id = ?`
                  )
                  .run(
                    best.overview,
                    poster.url,
                    backdrop.url,
                    best.year,
                    best.releaseDate ?? null,
                    best.contentRating ?? null,
                    best.genres && best.genres.length > 0 ? JSON.stringify(best.genres) : null,
                    JSON.stringify(best.externalIds ?? {}),
                    poster.localPath,
                    poster.token,
                    backdrop.localPath,
                    backdrop.token,
                    parentMatch.id
                  );
              }
            } catch {
              // best-effort only — a bad/unreachable id shouldn't block the rest of the scan
            }
          }
        }

        const childSubItems = (await db.prepare("SELECT * FROM sub_items WHERE media_item_id = ?").all(parentMatch.id)) as any[];

        if (typeConfig.multiFilePerChild && identity && looseInRoot) {
          // A single-file audiobook loose in the root: there's no book folder, so the file itself is
          // the book's file_path (plus its one track row). Everything reading a multiFilePerChild
          // file_path copes with a file there — Organize & Rename skips these types, moving their
          // root folder is refused, and deletion/recycling/the missing-file check take either.
          const { childTitle, childMatch } = matchChildForFile(childSubItems, identity.childTitle, identity, filePath);
          if (childMatch?.has_file && childMatch.file_path !== filePath) {
            result.skipped++;
            result.skippedFiles.push({
              path: filePath,
              reason: `matched existing "${childMatch.title}" which already has a file — left in place rather than duplicating or overwriting`,
            });
            continue;
          }
          let subItemId: number;
          if (childMatch) {
            await db.prepare("UPDATE sub_items SET has_file = 1, file_path = ? WHERE id = ?").run(filePath, childMatch.id);
            subItemId = childMatch.id;
          } else {
            const insertResult = await db
              .prepare("INSERT INTO sub_items (media_item_id, title, monitored, has_file, file_path) VALUES (?, ?, 1, 1, ?)")
              .run(parentMatch.id, childTitle, filePath);
            subItemId = Number(insertResult.lastInsertRowid);
          }
          await upsertTrackFromFile(subItemId, filePath, childTitle);
          result.matched++;
        } else if (typeConfig.multiFilePerChild) {
          // Album is whichever folder the file directly sits in (relSegments[0] = parent/artist,
          // so a real "Artist/Album/track.mp3" layout has the album as relSegments[1]; a flatter
          // "Artist/track.mp3" layout with no album subfolder falls back to the artist's own name
          // as a single self-titled album rather than being skipped outright). This also already
          // correctly identifies the shared album folder for a multi-disc layout laid out as
          // "Artist/Album [2CD]/CD1/track.mp3" (relSegments[1] is still "Album [2CD]" regardless
          // of how many disc-subfolder levels sit beneath it) — see albumDir below for why the
          // *file_path* side of that case needed a matching fix.
          const albumFolderName = relSegments.length >= 3 ? relSegments[1] : relSegments[0];
          // The album's own directory, not necessarily the specific file's immediate parent — for
          // a multi-disc album (CD1/CD2 subfolders under the album folder), the file's immediate
          // parent is one specific disc's subfolder, but sub_items.file_path needs to point at the
          // folder that actually contains every disc, or a later disc's tracks look "missing" to
          // anything that treats file_path as the album's whole location (deletedFileCheck.ts,
          // cleanupSuggestions.ts). Matches albumFolderName's own segment choice above exactly.
          const albumDir = relSegments.length >= 3 ? path.join(folder.path, relSegments[0], relSegments[1]) : path.join(folder.path, relSegments[0]);
          // album.nfo for Music, metadata.opf for Audiobooks (the only two multiFilePerChild
          // types) — sub_items has no overview/poster columns to enrich further with (unlike
          // media_items), so a sidecar's contribution here is just the child's own title, matching
          // the album-folder-derived guess it otherwise falls back to.
          const albumSidecar = typeConfig.sidecarFormat === "kodi-music" ? await findAlbumSidecar(albumDir) : fileSidecar;
          const albumTitle = albumSidecar?.title ?? guessTitleFromText(albumFolderName);
          if (!albumTitle) {
            result.skipped++;
            result.skippedFiles.push({
              path: filePath,
              reason: `couldn't guess an album title from the folder name "${albumFolderName}" — rename the folder to the ${(typeConfig.childLabel ?? "album").toLowerCase()}'s title`,
            });
            continue;
          }
          let childMatch = childSubItems.find((s) => titlesMatch(s.title, albumTitle));
          if (!childMatch) {
            const insertResult = await db
              .prepare("INSERT INTO sub_items (media_item_id, title, monitored) VALUES (?, ?, 1)")
              .run(parentMatch.id, albumTitle);
            childMatch = { id: Number(insertResult.lastInsertRowid), title: albumTitle, has_file: 0 };
            childSubItems.push(childMatch);
          }
          if (!childMatch.has_file) {
            await db.prepare("UPDATE sub_items SET has_file = 1, file_path = ? WHERE id = ?").run(albumDir, childMatch.id);
            childMatch.has_file = 1;
            result.matched++;
          } else {
            // Already-known album that just gained another track file — nothing new to record at
            // the album level, but the file itself is now accounted for rather than re-scanned
            // forever (its containing folder join the knownAlbumFolders exclusion on the next run).
            result.skipped++;
          }

          // A track row per file, not just the album-level has_file/file_path set above — without
          // this the album detail page shows "0 have / 0 total, no track data available" forever
          // for a Scan & Import-created album, since no metadata provider ever ran to populate the
          // track list the way an Add Media search + fetchAlbumTracksFor() would.
          await upsertTrackFromFile(childMatch.id, filePath);
        } else {
          const guessedChildTitle = identity?.childTitle ?? fileSidecar?.title ?? guessTitleFromText(base);
          if (!guessedChildTitle) {
            result.skipped++;
            result.skippedFiles.push({
              path: filePath,
              reason: `couldn't guess a title from the filename "${base}" — rename the file to the ${(typeConfig.childLabel ?? "item").toLowerCase()}'s title`,
            });
            continue;
          }
          const parsed = parseReleaseTitle(base, FILE_NAME);
          const quality = parsed.quality === "Unknown" ? null : parsed.quality;
          const mediaInfo = isProbeableFile(filePath) ? await probeLibraryFile(filePath) : null;
          const mediaInfoJson = mediaInfo ? JSON.stringify(mediaInfo) : null;

          const { childTitle, childMatch } = matchChildForFile(childSubItems, guessedChildTitle, identity, filePath);
          if (childMatch?.has_file && childMatch.file_path !== filePath) {
            // Same reasoning as the episodic and "single" shape branches — don't clobber an
            // already-tracked file with an unrelated second file that merely guesses the same title.
            result.skipped++;
            result.skippedFiles.push({
              path: filePath,
              reason: `matched existing "${childMatch.title}" which already has a file — left in place rather than duplicating or overwriting`,
            });
            continue;
          } else if (childMatch) {
            await db
              .prepare("UPDATE sub_items SET has_file = 1, file_path = ?, quality = ?, media_info = ? WHERE id = ?")
              .run(filePath, quality, mediaInfoJson, childMatch.id);
          } else {
            await db
              .prepare(
                `INSERT INTO sub_items (media_item_id, title, monitored, has_file, file_path, quality, media_info)
                 VALUES (?, ?, 1, 1, ?, ?, ?)`
              )
              .run(parentMatch.id, childTitle, filePath, quality, mediaInfoJson);
          }
          result.matched++;
        }
      } else {
        // A sidecar (movie.nfo or <basename>.nfo, Kodi convention) only exists for movie/ppv —
        // rom has no sidecarFormat configured (no real-world sidecar convention for ROMs).
        const movieSidecar = typeConfig.sidecarFormat === "kodi-video" ? await findMovieSidecar(filePath) : null;
        const guessedTitle = movieSidecar?.title ?? (type === "rom" ? cleanRomTitle(base) : guessMovieTitle(base));
        if (!guessedTitle) {
          result.skipped++;
          result.skippedFiles.push({ path: filePath, reason: `couldn't guess a title from the filename "${base}"` });
          continue;
        }
        if (!inScope(guessedTitle)) continue;
        const parsed = parseReleaseTitle(base, FILE_NAME);
        const quality = parsed.quality === "Unknown" ? null : parsed.quality;
        // The year the file gives its own title (before the quality words or in brackets), not one
        // from an encode date after them: "Blade.Runner.2049.2017.mkv" is a 2017 film.
        const year = movieSidecar?.year ?? parsed.titleYear;

        // The per-item fallback to the target only when the years don't contradict it either — a
        // per-item scan on "It" (1990) must not claim "It.2017.mkv" just because the loose title
        // gate let it through.
        const scopedId = scopeIdOf(guessedTitle);
        const target = scopedId ? singleShapeItems.find((m) => m.id === scopedId) : undefined;
        const found = matchExistingItem(singleShapeItems, guessedTitle, year, false);
        if (found && "ambiguous" in found && !(target && found.ambiguous.includes(target))) {
          result.skipped++;
          result.skippedFiles.push({ path: filePath, reason: ambiguousReason(found.ambiguous) });
          continue;
        }
        const match =
          found && "item" in found
            ? found.item
            : found && "ambiguous" in found
            ? target
            : target && (year == null || target.year == null || Math.abs(target.year - year) <= 1)
            ? target
            : undefined;
        if (match && match.has_file && match.path !== filePath) {
          // Already has a different file — most likely an extra copy, a sample, or a re-download
          // sitting alongside the one already tracked. Matching (not creating a new row) but not
          // overwriting an existing good file with this one is the safer default; the file is left
          // on disk, untouched, for manual review rather than silently duplicated or clobbered.
          result.skipped++;
          result.skippedFiles.push({
            path: filePath,
            reason: `matched existing movie "${match.title}" which already has a file — left in place rather than duplicating or overwriting`,
          });
          continue;
        }

        const mediaInfo = isProbeableFile(filePath) ? await probeLibraryFile(filePath) : null;
        const mediaInfoJson = mediaInfo ? JSON.stringify(mediaInfo) : null;
        if (match) {
          await db
            .prepare("UPDATE media_items SET has_file = 1, path = ?, quality = ?, media_info = ? WHERE id = ?")
            .run(filePath, quality, mediaInfoJson, match.id);
          match.has_file = 1;
          match.path = filePath;
          result.matched++;
        } else {
          if (linkOnly) {
            result.skipped++;
            continue;
          }
          const folder = fileRootFolders.get(filePath);
          const insertResult = await db
            .prepare(
              `INSERT INTO media_items (type, title, sort_title, year, path, root_folder_id, quality_profile_id, monitored, has_file, quality, media_info, status)
               VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, 'unknown')`
            )
            .run(type, guessedTitle, guessedTitle.toLowerCase(), year, filePath, folder?.id ?? null, qualityProfileId, quality, mediaInfoJson);
          const newId = Number(insertResult.lastInsertRowid);
          // Pushed into the same array this scan matches against — without this, two files in one
          // scan that both guess the same new title (e.g. a movie's main file and its sample) each
          // create their own row instead of the second one matching the first's.
          singleShapeItems.push({ id: newId, title: guessedTitle, has_file: 1, path: filePath });
          result.created++;

          // Best-effort enrichment-on-creation via the sidecar — extends the same pattern the
          // episodic branch already has to single-shape items, which never got any scan-time
          // enrichment before (a movie/ppv previously sat with no overview/poster until an admin
          // ran Refresh by hand).
          if (movieSidecar) {
            try {
              const best = await resolveSidecarEnrichment(type, movieSidecar);
              if (best) {
                const poster = artworkColumns(movieSidecar.localPosterPath, best.posterUrl);
                const backdrop = artworkColumns(movieSidecar.localBackdropPath, best.backdropUrl);
                await db
                  .prepare(
                    `UPDATE media_items SET overview = ?, poster_url = ?, backdrop_url = COALESCE(?, backdrop_url),
                     year = COALESCE(?, year), external_ids = ?, release_date = ?, content_rating = ?, genres = ?,
                     status = COALESCE(?, status), local_poster_path = ?, local_poster_token = COALESCE(?, local_poster_token),
                     local_backdrop_path = ?, local_backdrop_token = COALESCE(?, local_backdrop_token) WHERE id = ?`
                  )
                  .run(
                    best.overview ?? null,
                    poster.url,
                    backdrop.url,
                    best.year ?? null,
                    JSON.stringify(best.externalIds ?? {}),
                    best.releaseDate ?? null,
                    best.contentRating ?? null,
                    best.genres && best.genres.length > 0 ? JSON.stringify(best.genres) : null,
                    best.status ?? null,
                    poster.localPath,
                    poster.token,
                    backdrop.localPath,
                    backdrop.token,
                    newId
                  );
              }
            } catch {
              // best-effort only — a bad/unreachable id shouldn't block the rest of the scan
            }
          }
        }
      }
    } catch (err) {
      log.warn(`[libraryScan] failed to import "${filePath}":`, (err as Error).message);
      result.skipped++;
      result.skippedFiles.push({ path: filePath, reason: (err as Error).message });
    }
  }

  // The episodic/collection branches above only ever set has_file on the child episode/sub_item
  // row they just matched or created — never on the parent series/collection media_items row
  // itself, since a parent can gain files one child at a time across many separate scan runs.
  // Without this rollup (the same one mediaServerImport.ts/starrImport.ts already do after their
  // own episode/sub-item import passes) a Scan & Import-created series or collection parent's
  // has_file stayed 0 forever, which is what the Library page's hasFile-driven "Missing" badge
  // reads — so every episodic/collection item scanned in looked permanently "missing" even once
  // every episode/album was actually present on disk.
  if (typeConfig.shape === "episodic") {
    await db
      .prepare(
        `UPDATE media_items SET has_file = 1 WHERE type = ? AND has_file = 0 AND id IN (SELECT DISTINCT media_item_id FROM episodes WHERE has_file = 1)`
      )
      .run(type);
  } else if (typeConfig.shape === "collection") {
    await db
      .prepare(
        `UPDATE media_items SET has_file = 1 WHERE type = ? AND has_file = 0 AND id IN (SELECT DISTINCT media_item_id FROM sub_items WHERE has_file = 1)`
      )
      .run(type);
  }

  if (walkProblems.outages > 0) result.incomplete = true;
  return result;
}

const refreshesInProgress = new Set<string>();

/** How long a scheduled full refresh waits for the cheap new-children pass (or a button's refresh) on the same type. */
const REFRESH_SLOT_WAIT_MS = 45 * 60 * 1000;

/** True once the type's refresh slot is free (the caller takes it in the same tick), false when the wait ran out or was cancelled. */
async function waitForRefreshSlot(type: string, signal: AbortSignal | undefined, maxWaitMs: number): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs;
  while (refreshesInProgress.has(type)) {
    if (signal?.aborted || Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  return true;
}

/** Re-pulls overview/poster/year from the same metadata provider used at add-time for every item
 * of a type. An already-matched item is looked up directly by its own stored id (see
 * refreshOneItem's REFRESH_ID_LOOKUP_PROVIDERS) rather than by title, so a shared/ambiguous title
 * can't drift it onto a different result; an item with no id yet falls back to a title search,
 * since that's the only thing available for a first-time match.
 *
 * Title/external ids are only overwritten for items that don't have external ids yet — i.e. items
 * that were never actually matched to real metadata in the first place, almost always a Scan &
 * Import guess parsed straight from a filename. For those, this Refresh is the only "match" they
 * ever get, so leaving the guessed title in place forever (the previous behavior) meant Scan &
 * Import's filename guess was permanent even after the item's overview/poster/year had all been
 * correctly filled in from the real provider result. An item that's already matched (has external
 * ids) keeps its title untouched — renaming something that was already correct would be a
 * surprising side effect of a button that only advertises refreshing overview/poster/year. A show,
 * author, artist or series keeps the title Scan matches its files by either way (see refreshOneItem). */
export async function refreshLibraryMetadata(
  type: string,
  signal?: AbortSignal,
  mediaItemIds?: number[],
  options: { waitForSlotMs?: number } = {}
): Promise<{ updated: number; failed: number; childrenAdded: number; alreadyRunning?: boolean }> {
  // The Library page's Refresh button and the weekly job would otherwise walk the same items twice
  // at once, each backfilling the same children. A selected-items run shares this same guard/slot,
  // so it can't overlap a whole-library refresh for the same type either. The weekly job waits its turn
  // behind the short new-children pass instead of skipping the type for the week.
  if (options.waitForSlotMs && refreshesInProgress.has(type)) {
    log.info(`[libraryScan] a refresh of "${type}" is running — the scheduled full refresh waits for it`);
    await waitForRefreshSlot(type, signal, options.waitForSlotMs);
  }
  if (refreshesInProgress.has(type)) {
    log.warn(`[libraryScan] a refresh of "${type}" is already running — skipping this overlapping request`);
    return { updated: 0, failed: 0, childrenAdded: 0, alreadyRunning: true };
  }
  refreshesInProgress.add(type);
  const items = (
    mediaItemIds && mediaItemIds.length > 0
      ? await db
          .prepare(`SELECT * FROM media_items WHERE type = ? AND id IN (${mediaItemIds.map(() => "?").join(",")})`)
          .all(type, ...mediaItemIds)
      : await db.prepare("SELECT * FROM media_items WHERE type = ?").all(type)
  ) as any[];
  const label =
    mediaItemIds && mediaItemIds.length > 0
      ? `Refresh — ${items.length} selected item(s) (${getMediaTypeConfig(type).label})`
      : `Refresh — ${getMediaTypeConfig(type).label}`;
  const jobId = startBackgroundJob("refresh", type, label, items.length);
  let errorMessage: string | undefined;
  try {
    const typeConfig = getMediaTypeConfig(type as any);
    let updated = 0;
    let failed = 0;
    let childrenAdded = 0;

    for (const item of items) {
      if (signal?.aborted) break;
      const result = await refreshOneItem(item, type, typeConfig);
      if (result.ok) {
        updated++;
        childrenAdded += result.childrenAdded;
      } else {
        failed++;
      }
      incrementBackgroundJobDone("refresh", type);
    }

    return { updated, failed, childrenAdded };
  } catch (err) {
    errorMessage = (err as Error).message;
    throw err;
  } finally {
    refreshesInProgress.delete(type);
    finishBackgroundJob(jobId, errorMessage);
  }
}

/** Re-pulls one item's own overview/poster/year from its metadata provider and backfills any
 * episode/child it's missing — the single-item unit of work shared by refreshLibraryMetadata's
 * whole-library loop above and the per-item "Refresh" button on a media page. */
/** Providers `fetchByExternalId` can look up directly, in the order tried when an already-matched
 * item carries more than one — same tmdb-first bias as fetchSeriesEpisodesFor's own priority list.
 * Deliberately not every provider `metadataProviders` can list (fetchByExternalId doesn't support
 * all of them) — an id it can't look up just falls through to the title-search fallback below. */
const REFRESH_ID_LOOKUP_PROVIDERS = ["tmdb", "tvdb", "tvmaze", "trakt", "anilist", "imdb", "igdb", "rawg"] as const;

/** extra_metadata key recording the ids matchAdditionalProviders merged into external_ids. */
export const ADDITIONAL_PROVIDER_IDS_KEY = "additionalProviderIds";

function parseExtraMetadata(extraMetadataJson: string | null | undefined): Record<string, any> {
  try {
    const parsed = extraMetadataJson ? JSON.parse(extraMetadataJson) : null;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    // unreadable extra_metadata — every id counts as the item's own
    return {};
  }
}

/** The ids merged into `externalIds` from other providers: the ADDITIONAL_PROVIDER_IDS_KEY record
 * when there is one (even empty), else what an older merge left behind. Merges made before that
 * record existed staged the provider's result under extra_metadata[provider], so an id equal to that
 * result's own id for that provider was merged in — compared on the provider's own key only, since
 * a result also carries other providers' ids (TVMaze's tvdb id) the item may have had all along.
 * The first stored id is the item's own unless it was also the first result staged: Add, Scan and
 * Different Match wrote the item's own ids first and a merge only ever appended, while "Fetch from
 * X" also staged a result for the item's own provider — which made a TVDB show's tvdb id look
 * merged too and put it on TMDB's episodes. Such a fetch stages after the merges it follows,
 * whereas an item with no ids of its own got its first id and first staged result from the same
 * merge; exempting that id too hid that every id was merged, so Refresh listed episodes from that
 * one provider and let its air dates replace the ones the item had.
 * A writer creating the record spreads this in first, so those older merges aren't forgotten. */
export function mergedProviderIds(externalIds: Record<string, string>, extraMetadata: Record<string, any> | null | undefined): Record<string, string> {
  const recorded = extraMetadata?.[ADDITIONAL_PROVIDER_IDS_KEY];
  if (recorded && typeof recorded === "object") return recorded;
  const stagedId = (key: string) => extraMetadata?.[key]?.externalIds?.[key];
  const firstStaged = Object.keys(extraMetadata ?? {}).find((key) => stagedId(key) != null);
  const [firstKey] = Object.keys(externalIds);
  const inferred: Record<string, string> = {};
  for (const [key, value] of Object.entries(externalIds)) {
    if (key === firstKey && key !== firstStaged) continue;
    const staged = stagedId(key);
    if (staged != null && String(staged) === String(value)) inferred[key] = String(value);
  }
  return inferred;
}

function isMergedId(merged: Record<string, string>, key: string, value: string): boolean {
  return merged[key] != null && String(merged[key]) === String(value);
}

/** The item's ids minus those merged in from other providers (unless that's all of them). The
 * episode/album/book fetchers pick their provider by which ids are present, TMDB/MusicBrainz/Open
 * Library first — so a merged-in id of one of those moved an item added through TVDB, Deezer or
 * Google Books onto that provider's list on the next Refresh, adding its differently titled or
 * numbered children beside the ones it had, all monitored. */
function ownProviderIds(externalIds: Record<string, string>, extraMetadataJson: string | null | undefined): Record<string, string> {
  const merged = mergedProviderIds(externalIds, parseExtraMetadata(extraMetadataJson));
  // A TVDB id after a leading tvmaze id came with TVMaze's own result (it lists the show's TVDB id): the show is
  // TVMaze's, and looked up or listed by that id it would take TVDB's details and seasons instead.
  const tvmazeOwn = Object.keys(externalIds)[0] === "tvmaze";
  const own = Object.fromEntries(
    Object.entries(externalIds).filter(([key, value]) => !isMergedId(merged, key, value) && !(key === "tvdb" && tvmazeOwn))
  );
  return Object.keys(own).length > 0 ? own : externalIds;
}

/** The ids metadata.ts's child-list dispatchers act on for each shape: fetchSeriesEpisodesFor,
 * fetchArtistAlbumsFor (also used for audiobooks) and fetchCollectionChildrenFor. */
function childListProviderKeys(typeConfig: ReturnType<typeof getMediaTypeConfig>): readonly string[] {
  if (typeConfig.shape === "episodic") return ["tmdb", "tvdb", "tvmaze", "trakt", "anilist"];
  if (typeConfig.shape !== "collection") return [];
  if (typeConfig.multiFilePerChild) return ["musicbrainz", "deezer", "discogs", "lastfm"];
  return [
    "openlibrary",
    "googlebooks",
    "itunes",
    "hardcover",
    "goodreads",
    "audible",
    "comicvine",
    "mangadex",
    "youtube",
    "youtubePlaylist",
    "vimeo",
    "podcastFeed",
  ];
}

/** The ids an item's episodes/albums/books/videos should be listed by: its own ids (see
 * ownProviderIds) when one of them has a child list, otherwise all of them. A manga added through
 * AniList, or an author through Audnexus, has no list of its own — only the MangaDex/Open Library
 * id matchAdditionalProviders merged in ever gave it chapters or books. */
export function childListProviderIds(item: { type: string; external_ids?: string | null; extra_metadata?: string | null }): Record<string, string> {
  let externalIds: Record<string, string> = {};
  try {
    externalIds = item.external_ids ? JSON.parse(item.external_ids) ?? {} : {};
  } catch {
    return {};
  }
  const own = ownProviderIds(externalIds, item.extra_metadata);
  return childListProviderKeys(getMediaTypeConfig(item.type)).some((key) => own[key]) ? own : externalIds;
}

/** Whether `ids` (from childListProviderIds) surely list the item's own provider's children: they
 * leave the dispatcher one child-list provider, or none of theirs was merged in. When every id
 * looks merged, all are used and the dispatcher may pick another provider's list, whose air dates
 * must then only fill gaps rather than replace the item's own. */
function childListIsOwn(item: { type: string; extra_metadata?: string | null }, ids: Record<string, string>): boolean {
  const keys = childListProviderKeys(getMediaTypeConfig(item.type)).filter((key) => ids[key]);
  if (keys.length <= 1) return true;
  const merged = mergedProviderIds(ids, parseExtraMetadata(item.extra_metadata));
  return !keys.some((key) => isMergedId(merged, key, ids[key]));
}

/** Turns a parsed sidecar into the same MetadataSearchResult shape a provider search/lookup
 * returns, so every existing bit of enrichment code downstream (studio/release-dates/genres/
 * syncMissingChildren/etc., in both the scan-time "brand new item" path below and refreshOneItem)
 * keeps working completely unmodified against `best`, regardless of whether it came from a
 * sidecar or a live provider call.
 *
 * When the sidecar carries a provider id (a Kodi <uniqueid>, or a Calibre ISBN/Goodreads
 * identifier that happens to match a lookup-capable provider), fetches the FULL live record for
 * that id — richer overview/poster/genres/content rating than a bare sidecar ever has on its own,
 * the same "prefer live enrichment" REFRESH_ID_LOOKUP_PROVIDERS already gives an already-matched
 * item. Falls back to the sidecar's own fields directly (fully offline-capable) when there's no
 * id, the id's provider isn't lookup-capable, or the live call itself fails — a sidecar always
 * wins over guessing from a filename, live-enriched or not. */
async function resolveSidecarEnrichment(type: string, sidecar: SidecarMetadata): Promise<MetadataSearchResult | null> {
  if (!sidecar.title) return null;
  for (const provider of REFRESH_ID_LOOKUP_PROVIDERS) {
    const id = sidecar.externalIds?.[provider];
    if (!id) continue;
    try {
      return await fetchByExternalId(type as any, provider, id);
    } catch {
      // this id's provider lookup isn't supported for this type, or the call itself failed — try
      // the next id the sidecar has, or fall through to the sidecar's own fields below
    }
  }
  return {
    title: sidecar.title,
    year: sidecar.year,
    overview: sidecar.overview,
    posterUrl: sidecar.posterUrl,
    externalIds: sidecar.externalIds ?? {},
    contentRating: sidecar.contentRating ?? null,
    genres: sidecar.genres ?? [],
  };
}

/** A local poster/backdrop file (see localArtwork.ts) needs its own unguessable token before it's
 * anything the browser can actually load — poster_url/backdrop_url get set to the route URL below,
 * not the raw filesystem path (never exposed to the frontend at all), and GET
 * /api/media/local-artwork/:token looks the row up by that token, exempt from the normal API-key/
 * session auth the same way /share/:token already is, since an <img src> can't carry either.
 * Reuses `existingToken` when one was already generated for this item/kind — keeps the URL stable
 * across repeated scans/refreshes of the same folder instead of needlessly rotating it every time. */
function localArtworkToken(existingToken: string | null | undefined): string {
  return existingToken ?? crypto.randomBytes(20).toString("hex");
}

function localArtworkUrl(token: string): string {
  return `/api/media/local-artwork/${token}`;
}

/** The *_url, local_*_path and local_*_token values for one poster/backdrop: a local sidecar file
 * wins, else the provider's value — ScreenScraper's through the local-artwork proxy, since its image
 * URLs only load with the admin's credentials added. `stored` is the row's current path/token: its
 * token is kept for the same file or reference, so the URL (and browser caches) stay stable. */
function artworkColumns(
  localFile: string | null | undefined,
  providerValue: string | null | undefined,
  stored: { path?: string | null; token?: string | null } = {}
): { url: string | null; localPath: string | null; token: string | null } {
  if (localFile) {
    const token = localArtworkToken(stored.token);
    return { url: localArtworkUrl(token), localPath: localFile, token };
  }
  const proxied = proxyScreenscraperArtwork(providerValue);
  if (!proxied) return { url: providerValue ?? null, localPath: null, token: null };
  if (stored.token && stored.path === proxied.localPath) {
    return { url: localArtworkUrl(stored.token), localPath: proxied.localPath, token: stored.token };
  }
  return proxied;
}

/** Resolves an already-scanned item's own sidecar for Refresh — from whatever file on disk this
 * item actually has, since refreshOneItem (unlike the scan loop above) starts from a DB row, not
 * a filesystem walk. Nothing to check against for an item with no file at all yet (same as the
 * scan loop's own "no file, no sidecar" reality) — returns null, same as a type with no
 * `sidecarFormat` configured. */
async function findItemSidecar(item: any, typeConfig: ReturnType<typeof getMediaTypeConfig>): Promise<SidecarMetadata | null> {
  if (!typeConfig.sidecarFormat) return null;
  if (typeConfig.shape === "single") {
    return item.path ? findFileSidecar(typeConfig, item.path) : null;
  }
  if (typeConfig.shape === "episodic") {
    const epRow = (await db
      .prepare("SELECT file_path FROM episodes WHERE media_item_id = ? AND has_file = 1 AND file_path IS NOT NULL LIMIT 1")
      .get(item.id)) as { file_path: string } | undefined;
    if (!epRow) return null;
    const rootRow =
      typeConfig.sequentialEpisodeFallback && item.root_folder_id != null
        ? ((await db.prepare("SELECT path FROM root_folders WHERE id = ?").get(item.root_folder_id)) as { path: string } | undefined)
        : undefined;
    return findShowSidecarFor(typeConfig, path.dirname(epRow.file_path), rootRow?.path);
  }
  if (typeConfig.shape === "collection") {
    const subRow = (await db
      .prepare("SELECT file_path FROM sub_items WHERE media_item_id = ? AND has_file = 1 AND file_path IS NOT NULL LIMIT 1")
      .get(item.id)) as { file_path: string } | undefined;
    if (!subRow) return null;
    // multiFilePerChild's file_path is already the ALBUM folder itself (see the scan loop's own
    // albumDir comment) — the artist folder .refreshOneItem cares about (the show/parent-level
    // sidecar it enriches) is one level up.
    if (typeConfig.sidecarFormat === "kodi-music") return findArtistSidecar(path.dirname(subRow.file_path));
    // Calibre metadata.opf and ComicInfo.xml only ever describe ONE book/issue — there is no
    // author- or series-level file. Feeding one child's sidecar in as the parent's own metadata
    // renamed an author to one of their book titles (and a comic series to an issue title), wrote
    // that child's ids onto the parent, and skipped the real provider lookup entirely. The scan
    // still uses these per child (and their <Series>/<dc:creator> for matching the parent); on
    // Refresh the parent just falls through to the normal provider path.
    return null;
  }
  return null;
}

export interface RefreshOneOptions {
  /** The caller just gave the item its ids (Different Match), so this Refresh brings the first
   * episode list of the title it now is: listed episodes are monitored like an Add's rather than
   * only the recently aired ones a Refresh of an already-matched show adds. */
  firstMatch?: boolean;
}

async function refreshOneItem(
  item: any,
  type: string,
  typeConfig: ReturnType<typeof getMediaTypeConfig>,
  onlySeasonNumber?: number,
  opts: RefreshOneOptions = {}
): Promise<{ ok: true; childrenAdded: number } | { ok: false }> {
  // Nothing to look up for the "Unknown Author"/"Unknown Series" bucket — a title search would
  // rename it after whoever a provider ranks first for those words.
  if (isPlaceholderParent(item)) return { ok: true, childrenAdded: 0 };
  try {
    const alreadyMatched = item.external_ids && item.external_ids !== "{}";
    const existingExternalIds: Record<string, string> = alreadyMatched ? JSON.parse(item.external_ids) : {};
    const ownExternalIds = ownProviderIds(existingExternalIds, item.extra_metadata);
    let childrenAdded = 0;

    // An already-matched item must be looked up BY ITS OWN ID, not by re-running a plain title
    // search — a title search can drift to an entirely different result (a shared title, a
    // different regional version, a reboot) even though the title/external_ids columns themselves
    // are never touched below. That drift silently overwrote overview/poster/backdrop/rating with
    // the wrong show's data, which is what made "fix a wrong match via Different Match, then hit
    // Refresh" put the wrong poster/overview right back — the title text alone stayed correct, so
    // it looked like nothing had changed until you looked past the title.
    let best: MetadataSearchResult | null = null;
    let sidecar: SidecarMetadata | null = null;

    try {
      sidecar = await findItemSidecar(item, typeConfig);
    } catch {
      // best-effort — fall through to the id-lookup/title-search path below
    }
    // The sidecar's data only counts for an unmatched item (the same first match Scan makes), or
    // when its ids agree with the item's own. A stale tvshow.nfo/movie.nfo id otherwise put the
    // wrong title's poster/overview/year back over a Different Match fix on every Refresh. Its
    // local poster/backdrop files still apply either way (see artworkColumns below).
    const sidecarDescribesItem =
      !!sidecar &&
      (!alreadyMatched ||
        Object.entries(sidecar.externalIds ?? {}).some(([k, v]) => existingExternalIds[k] != null && String(existingExternalIds[k]) === String(v)));

    if (alreadyMatched) {
      for (const provider of REFRESH_ID_LOOKUP_PROVIDERS) {
        if (!ownExternalIds[provider]) continue;
        try {
          best = await fetchByExternalId(type as any, provider, ownExternalIds[provider]);
          break;
        } catch {
          // this id's provider lookup isn't supported for this type, or the call itself failed —
          // try the next id the item has, or fall through to the sidecar/title search below
        }
      }
    }
    if (!best && sidecar && sidecarDescribesItem) {
      try {
        best = await resolveSidecarEnrichment(type, sidecar);
      } catch {
        // best-effort — fall through to the title search below
      }
    }

    if (!best) {
      try {
        // Year-assisted, and a result whose year contradicts a known one is no match at all:
        // "Halloween" (1978) must not become the 2018 film just because TMDB ranks it first.
        const knownYear = item.year != null ? Number(item.year) : null;
        const results = await searchMetadata(type as any, item.title, undefined, knownYear);
        const yearAgrees = (r: MetadataSearchResult) => knownYear == null || r.year == null || Math.abs(r.year - knownYear) <= 1;
        // A title search can't tell two same-named authors/artists apart, so "collection"-shape
        // items (author/artist) intentionally skip this check — a folder guessed as "Tolkien" or
        // "Beatles" is meant to match a hit titled "J.R.R. Tolkien"/"The Beatles" with no title
        // agreement required at all, same as always. An already-matched item (one whose provider
        // has no by-id lookup: MusicBrainz, Deezer, Open Library, ...) only takes a hit carrying
        // one of its own ids — the first same-named hit put another person's bio, photo and year on
        // it on every scheduled refresh. But a "single"-shape item (movie/ROM/PPV) has no such
        // excuse: it used to fall under the same `typeConfig.shape !== "episodic"` bypass as
        // collection, so ANY same-year(-ish) hit was accepted with its title entirely unchecked. A
        // guessed title too short or generic for its provider's own search to rank correctly ("28
        // Days" for a "28 Days (2000)" folder) then had this item's title AND external_ids silently
        // overwritten with a same-year but unrelated hit's ("28 Days Later", 2002) on the very next
        // scheduled Refresh — this is what actually produced the "duplicate" that
        // services/duplicateCheck.ts later (correctly) flagged: two rows sharing that wrong id.
        const isThisItem = (r: MetadataSearchResult) =>
          alreadyMatched
            ? Object.entries(r.externalIds ?? {}).some(([key, value]) => ownExternalIds[key] != null && String(ownExternalIds[key]) === String(value))
            : typeConfig.shape === "collection" || !!typeConfig.sequentialEpisodeFallback || sameTitleIgnoringQualifier(r.title, item.title);
        // An unmatched item takes a hit only when the title (and year) verify it, with two same-titled
        // hits and no known year left unanswered rather than answered with the first.
        best =
          !alreadyMatched && typeConfig.shape !== "collection" && !typeConfig.sequentialEpisodeFallback
            ? pickVerifiedProviderHit(results, item.title, knownYear) ?? null
            : results.find((r) => yearAgrees(r) && isThisItem(r)) ?? null;
      } catch {
        // No metadata provider configured at all (course) or the search call itself failed — for a
        // sequentialEpisodeFallback type (course/adult) there's still useful work for Refresh to do
        // below (picking up new episode files from disk), so this doesn't abort the whole function;
        // every other type's contract (no metadata found = a failed refresh) is preserved by the
        // `!typeConfig.sequentialEpisodeFallback` check right below.
      }
    }
    // A sidecar's own title (movieSidecar.title, via resolveSidecarEnrichment above) never goes
    // through isThisItem's check — a stale or copy-pasted .nfo with the wrong id would otherwise
    // still overwrite an unmatched "single"-shape item's (movie/ROM/PPV) title and external_ids
    // unconditionally (the newTitle branch below takes best.title as-is for "single" shape).
    // Discard it here, the same as a title-search hit that failed isThisItem, rather than trust it
    // unverified.
    if (best && !alreadyMatched && typeConfig.shape === "single" && !sameTitleIgnoringQualifier(best.title, item.title)) {
      best = null;
    }
    // An already-matched show/artist/author with no show-level data found keeps its own and still
    // has its episodes/children synced from its ids below.
    if (!best && !typeConfig.sequentialEpisodeFallback && (!alreadyMatched || typeConfig.shape === "single")) return { ok: false };
    // Scoped to one season leaves the show's own overview/poster/year/title untouched — those
    // aren't season-level data, and re-writing them on a "just refresh this season" click would be
    // a surprising side effect the button never advertised.
    if (best && onlySeasonNumber == null) {
      // Same "an explicit local file always wins" rule Scan applies — reuses this item's own
      // existing token (already on `item`, the row this function started from) rather than
      // rotating it on every refresh, so a bookmarked/cached local-artwork URL keeps working.
      const poster = artworkColumns(sidecar?.localPosterPath, best.posterUrl, { path: item.local_poster_path, token: item.local_poster_token });
      const backdrop = artworkColumns(sidecar?.localBackdropPath, best.backdropUrl, {
        path: item.local_backdrop_path,
        token: item.local_backdrop_token,
      });
      // A show is titled by its folder/filename or its own tvshow.nfo — the title Scan matches new
      // episode files against, exactly — never by a provider hit, just as when Scan created it.
      // Renamed to "Grey's Anatomy" (a "Greys Anatomy" folder) or "Frieren: Beyond Journey's End"
      // ("Sousou no Frieren"), the next episode file created a duplicate folder-titled show, and so
      // did every course/adult show renamed to a ThePornDB scene title. An author/artist/series is
      // joined by its folder title the same way, so it only takes a hit's title Scan would still
      // match ("stephen king" -> "Stephen King"): "Tolkien" renamed to "J.R.R. Tolkien" put the next
      // book in that folder under a second, new "Tolkien".
      const newTitle =
        typeConfig.shape === "single"
          ? best.title
          : typeConfig.shape === "episodic"
          ? sidecar?.title ?? null
          : sidecar?.title ?? (titlesMatch(best.title, item.title) ? best.title : null);
      await db
        .prepare(
          `UPDATE media_items SET overview = COALESCE(?, overview), poster_url = COALESCE(?, poster_url), year = COALESCE(?, year),
           release_date = COALESCE(?, release_date), backdrop_url = COALESCE(?, backdrop_url), rating = COALESCE(?, rating),
           runtime_minutes = COALESCE(?, runtime_minutes), status = COALESCE(?, status), content_rating = COALESCE(?, content_rating),
           genres = COALESCE(?, genres),
           local_poster_path = COALESCE(?, local_poster_path), local_poster_token = COALESCE(?, local_poster_token),
           local_backdrop_path = COALESCE(?, local_backdrop_path), local_backdrop_token = COALESCE(?, local_backdrop_token)
           ${alreadyMatched ? "" : newTitle ? ", title = ?, sort_title = ?, external_ids = ?" : ", external_ids = ?"}
           WHERE id = ?`
        )
        .run(
          // The language request failed, so this is the default language's text: a stored overview (a translation an
          // earlier refresh put there) stays, and COALESCE keeps it. Without one the default text is better than none.
          best.localizationFailed && item.overview ? null : best.overview,
          poster.url,
          best.year,
          best.releaseDate ?? null,
          backdrop.url,
          best.rating ?? null,
          best.runtimeMinutes ?? null,
          best.status ?? null,
          best.contentRating ?? null,
          best.genres && best.genres.length > 0 ? JSON.stringify(best.genres) : null,
          poster.localPath,
          poster.token,
          backdrop.localPath,
          backdrop.token,
          ...(alreadyMatched
            ? []
            : newTitle
            ? [newTitle, newTitle.toLowerCase(), JSON.stringify(best.externalIds ?? {})]
            : [JSON.stringify(best.externalIds ?? {})]),
          item.id
        );
      // Every refresh path, the library-wide ones included, renames an item here: the title it was
      // scanned in under becomes an alias, the new one keys the alias index.
      if (!alreadyMatched && newTitle) await syncPrimaryTitle(item.id);

      // TMDB's title-search endpoint doesn't include production_companies — only the by-id detail
      // endpoint does (fetchByExternalId's tmdb branch above already calls it for an already-matched
      // movie, but doesn't thread `studio` into the main UPDATE above, so this re-fetches rather
      // than plumbing that through) — Studio needs its own lookup either way. This is also the only
      // place Digital/Physical release dates get refreshed from (fetchMovieByTmdbId's own separate
      // release_dates call — see metadata.ts), for the same reason. Best-effort: a movie with no
      // TMDB id yet, or a hiccup on this one extra call, just leaves these fields unset/unchanged
      // rather than failing the whole refresh.
      if (type === "movie") {
        try {
          const tmdbId = (alreadyMatched ? existingExternalIds : best.externalIds ?? {}).tmdb;
          if (tmdbId) {
            const detail = await fetchMovieByTmdbId(String(tmdbId));
            if (detail.studio) {
              await db.prepare("UPDATE media_items SET studio = ? WHERE id = ?").run(detail.studio, item.id);
            }
            if (detail.digitalReleaseDate || detail.physicalReleaseDate) {
              await db
                .prepare("UPDATE media_items SET digital_release_date = COALESCE(?, digital_release_date), physical_release_date = COALESCE(?, physical_release_date) WHERE id = ?")
                .run(detail.digitalReleaseDate ?? null, detail.physicalReleaseDate ?? null, item.id);
            }
          }
        } catch {
          // best-effort only, see comment above
        }
      }
    }

    // Backfills any episode/child the provider now lists that this item doesn't have yet —
    // e.g. a show Scan & Import or a Starr import only ever created rows for downloaded files
    // for, or a season that's aired since this item was first added — as missing, and monitored
    // like a normal Add Media's children (for a show matched before this Refresh that already has
    // episodes, only its upcoming or recently aired ones — see mergeEpisodesIntoItem). Never touches
    // an existing row's has_file/file_path, so this can't un-download anything.
    const externalIdsForChildren = alreadyMatched ? childListProviderIds(item) : best?.externalIds ?? {};
    if (Object.keys(externalIdsForChildren).length > 0) {
      const fromOwnProvider = !alreadyMatched || childListIsOwn(item, externalIdsForChildren);
      const matchedBefore = !!alreadyMatched && !opts.firstMatch;
      childrenAdded += await syncMissingChildren(item.id, typeConfig, externalIdsForChildren, onlySeasonNumber, fromOwnProvider, matchedBefore);

      if (typeConfig.shape === "episodic") {
        const seasons = await fetchSeriesSeasonsFor(externalIdsForChildren).catch(() => []);
        for (const s of seasons) {
          if (onlySeasonNumber != null && s.seasonNumber !== onlySeasonNumber) continue;
          if (!s.posterUrl) continue;
          await db
            .prepare(
              `INSERT INTO seasons (media_item_id, season_number, poster_url) VALUES (?, ?, ?)
               ON CONFLICT (media_item_id, season_number) DO UPDATE SET poster_url = excluded.poster_url`
            )
            .run(item.id, s.seasonNumber, s.posterUrl);
        }
      }
    }

    if (typeConfig.sequentialEpisodeFallback) {
      // No episode-listing provider exists for these types (course has none at all; adult's
      // ThePornDB has no per-show episode list) that syncMissingChildren above could ever backfill
      // new episodes from — so "Refresh" instead re-scans this show's own folder for files added
      // since it was last scanned, the same per-item machinery the "Scan & Import" button already
      // uses. Without this, Refresh only ever re-pulled overview/poster/year for these two types
      // and silently never picked up a single new lesson/clip file. This only ever walks paths NOT
      // already tracked (see knownPaths in scanAndImportLibraryInner) — an already-downloaded
      // episode's own file is never revisited here even if its sidecar changed, which is exactly
      // what the dedicated pass right below is for.
      const scanResult = await scanAndImportOneMediaItem(item.id, undefined, onlySeasonNumber);
      childrenAdded += scanResult.matched + scanResult.created;
    }

    if (typeConfig.shape === "episodic" && typeConfig.sidecarFormat === "kodi-video") {
      // A per-episode .nfo always wins on Refresh too, not just Scan & Import — without this, an
      // admin who adds/edits episodedetails.nfo files *after* a show has already been scanned once
      // (the ordinary real-world order) had no way to ever get that data into AoNarr short of
      // deleting and re-adding the episode, since Scan & Import itself only ever walks paths it
      // doesn't already know about (see knownPaths above) and never revisits an already-tracked
      // file just because its sidecar changed. syncMissingChildren above has the same blind spot
      // from the other direction — it only ever pulls a NEW episode's title/overview from the
      // metadata provider's own episode list. Scoped to has_file rows only, since there's nothing
      // on disk to check a sidecar against otherwise; best-effort per episode so one bad/unreadable
      // .nfo doesn't stall the rest. Runs for every kodi-video episodic type, sequentialEpisodeFallback
      // included — the rescan above only ever adds new files, never re-syncs an existing one's sidecar.
      const episodeRows = (await db
        .prepare("SELECT id, season_number, file_path FROM episodes WHERE media_item_id = ? AND has_file = 1 AND file_path IS NOT NULL")
        .all(item.id)) as { id: number; season_number: number; file_path: string }[];
      // A multi-episode file's one NFO can't title each episode it covers — applying it to every
      // row sharing the file renamed E02 to E01's title on each Refresh.
      const rowsPerFile = new Map<string, number>();
      for (const ep of episodeRows) rowsPerFile.set(ep.file_path, (rowsPerFile.get(ep.file_path) ?? 0) + 1);
      for (const ep of episodeRows) {
        if (onlySeasonNumber != null && ep.season_number !== onlySeasonNumber) continue;
        if ((rowsPerFile.get(ep.file_path) ?? 0) > 1) continue;
        try {
          const epSidecar = await findEpisodeSidecar(ep.file_path);
          if (epSidecar?.title) {
            await db
              .prepare("UPDATE episodes SET title = ?, overview = COALESCE(?, overview) WHERE id = ?")
              .run(epSidecar.title, epSidecar.overview ?? null, ep.id);
          }
        } catch {
          // best-effort — see comment above
        }
      }
    }

    // Genres, ids and so the lists that hold the title may have changed: auto tagging rules look at it again.
    await evaluateRulesForItem(item.id);

    // The IMDb id is a nicety on top of the refresh: a provider that cannot answer, a row that
    // cannot be written — the item keeps the ids it has and the refresh goes on.
    try {
      await backfillImdbId(item.id, type);
    } catch {
      // best-effort only — see the comment above
    }

    return { ok: true, childrenAdded };
  } catch {
    return { ok: false };
  }
}

/**
 * Adds the IMDb id to an item that carries only another provider's id. A typed indexer search
 * (t=movie&imdbid, t=series&imdbid) can only aim at a title that has one, and an item
 * added through a title search often carries just the provider's own id. One lookup per refresh
 * is enough: an item that already has the id is not asked again, and a provider that cannot
 * answer leaves the item exactly as it was.
 */
export async function backfillImdbId(itemId: number, type: string): Promise<void> {
  const row = (await db.prepare("SELECT external_ids FROM media_items WHERE id = ?").get(itemId)) as
    | { external_ids: string | null }
    | undefined;
  const raw = row?.external_ids;
  if (!raw || raw === "{}") return;
  let ids: Record<string, string>;
  try {
    ids = JSON.parse(raw);
  } catch {
    // A malformed row belongs to whoever wrote it — it is left alone rather than overwritten here.
    return;
  }
  if (typeof ids?.imdb === "string" && /^tt\d+$/.test(ids.imdb)) return;
  if (!ids?.tmdb && !ids?.tvdb) return;
  const imdb = await fetchImdbIdFor(type, ids);
  if (!imdb) return;
  await db.prepare("UPDATE media_items SET external_ids = ? WHERE id = ?").run(JSON.stringify({ ...ids, imdb }), itemId);
}

/** Per-item version of refreshLibraryMetadata, for the "Refresh" button on a single media page —
 * `onlySeasonNumber`, when given, is the season-scoped "Refresh season" button on the season
 * toolbar: still re-fetches the whole show's episode/season list from the provider (there's no
 * cheaper season-only fetch for every provider — see fetchSeriesEpisodesFor), but only writes back
 * the episodes/season poster belonging to that one season, and skips the show-level
 * overview/poster/year update entirely. */
export async function refreshOneMediaItem(
  mediaItemId: number,
  onlySeasonNumber?: number,
  opts: RefreshOneOptions = {}
): Promise<{ ok: boolean; childrenAdded: number }> {
  const item = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(mediaItemId)) as any;
  if (!item) return { ok: false, childrenAdded: 0 };
  const typeConfig = getMediaTypeConfig(item.type);
  const result = await refreshOneItem(item, item.type, typeConfig, onlySeasonNumber, opts);
  if (result.ok) {
    // The refreshed title keys the alias index, and the provider's alternate titles come along
    // (best effort: no TMDB key or no id just means none are stored).
    await syncPrimaryTitle(mediaItemId);
    await refreshProviderAliases(mediaItemId).catch(() => undefined);
  }
  return result.ok ? { ok: true, childrenAdded: result.childrenAdded } : { ok: false, childrenAdded: 0 };
}

/** Per-item version of scanAndImportLibrary, for the "Scan & Import" button on a single media
 * page — scopes the whole-library scan to just this item's own title, same reasoning as
 * scanAndImportLibrary's onlyTitle param. `seasonNumber`, when given, additionally skips any file
 * that doesn't parse to that season (the season toolbar's "Scan & Import" button). */
export async function scanAndImportOneMediaItem(mediaItemId: number, signal?: AbortSignal, seasonNumber?: number, linkOnly = false): Promise<ScanImportResult> {
  const item = (await db.prepare("SELECT type, title FROM media_items WHERE id = ?").get(mediaItemId)) as { type: string; title: string } | undefined;
  if (!item) return { matched: 0, created: 0, skipped: 0, skippedFiles: [] };
  return scanAndImportLibrary(item.type, signal, item.title, seasonNumber, mediaItemId, linkOnly);
}

/**
 * Scan & Import for several titles of one type at once, linking files already on disk to them (never creating another
 * title): one walk of the root folders for all of them, where a scan per title walked the whole root each time.
 */
export async function scanAndImportItems(type: string, items: { id: number; title: string }[], linkOnly = true): Promise<ScanImportResult> {
  if (items.length === 0) return { matched: 0, created: 0, skipped: 0, skippedFiles: [] };
  return scanAndImportLibrary(type, undefined, undefined, undefined, undefined, linkOnly, items);
}

/** Inserts any episode/child a metadata provider lists that isn't already tracked for this item —
 * shared by refreshLibraryMetadata above (existing items) and the same shape the initial "Add
 * Media" import (routes/metadata.ts) uses for a brand new one. Returns how many were added.
 *
 * Also backfills the episodic case: an existing episode row with a Scan & Import-style placeholder
 * title ("Episode N" or none) and/or a null air date gets updated with the real title/air date/
 * overview from the provider list — without this, a placeholder episode, once it exists, was never
 * revisited by anything and kept its placeholder forever even after a later Refresh matched the
 * show to real metadata. */
/** Inserts any episode from `episodes` that isn't already tracked for this item (matched by
 * season+episode number), and backfills a placeholder title/missing air-date on an existing row —
 * the actual DB-write half of the episodic branch `syncMissingChildren` used to do inline. Split
 * out (and exported) so a caller that already has a *specific* provider's episode list in hand —
 * e.g. matchAdditionalProviders below, merging in a second provider's Season 0/specials that the
 * item's primary provider doesn't report — can reuse the exact same non-destructive merge instead
 * of re-fetching through fetchSeriesEpisodesFor's one-provider priority dispatch. Returns how many
 * episodes were newly inserted. Never touches has_file/file_path on an existing row.
 *
 * `fromOwnProvider`: the list comes from the provider the item's episodes are fetched from (Refresh,
 * or a new show's first sync), so its air dates replace stored ones — a premiere moved by two weeks
 * otherwise kept its old date forever, on the Calendar and in the future-episode search gate.
 * Another provider's list (whose numbering can differ) only fills gaps.
 *
 * A new Season 0 special is always added unmonitored (Sonarr's default). `onlyRecentOnceTracked`
 * (a Refresh of an item matched before it): once the item has regular episodes, a newly listed one
 * is monitored only if it is upcoming or aired in the last RECENTLY_AIRED_DAYS days. A provider that
 * starts listing a long runner's back catalogue (AniList's undated episodes of an ongoing show)
 * otherwise queued hundreds of old episodes for the missing search — even for a show added to
 * monitor only future episodes, which isn't stored. An item with no regular episodes yet (a series
 * request approved with none, a show whose provider listed nothing at Add) is getting its first
 * list, which is monitored like an Add's. */
export async function mergeEpisodesIntoItem(
  mediaItemId: number,
  episodes: MetadataEpisode[],
  onlySeasonNumber?: number,
  monitored = true,
  fromOwnProvider = false,
  onlyRecentOnceTracked = false
): Promise<number> {
  const filtered = onlySeasonNumber != null ? episodes.filter((ep) => ep.seasonNumber === onlySeasonNumber) : episodes;
  if (filtered.length === 0) return 0;
  const existing = (await db
    .prepare("SELECT id, season_number, episode_number, title, air_date, thumb_url FROM episodes WHERE media_item_id = ?")
    .all(mediaItemId)) as { id: number; season_number: number; episode_number: number; title: string | null; air_date: string | null; thumb_url: string | null }[];
  const existingByKey = new Map(existing.map((e) => [`${e.season_number}:${e.episode_number}`, e]));
  // A second provider's own season split for a show can number the same real episodes completely
  // differently from the item's primary provider (classic-cartoon syndication reruns are the
  // repeat offender: TMDB lists them as the tail end of one season, a second provider splits them
  // into their own following season) — matched by season+episode number alone, that list adds
  // every one of them again as "new" under the other numbering, duplicating already-tracked
  // episodes rather than filling a real gap (e.g. "A Pup Named Scooby-Doo"'s last 5 season-3
  // episodes reappearing as all of season 4). A title this exact and non-placeholder is too
  // specific a coincidence to be two different real episodes, so it's treated as the same one
  // under different numbering and skipped rather than inserted a second time.
  const existingByTitle = new Map<string, (typeof existing)[number]>();
  for (const e of existing) {
    const t = e.title?.trim() ?? "";
    if (!t || PLACEHOLDER_EPISODE_TITLE.test(t)) continue;
    const norm = normalizeForMatch(t);
    if (norm && !existingByTitle.has(norm)) existingByTitle.set(norm, e);
  }
  const tracksRegularEpisodes = existing.some((e) => Number(e.season_number) !== 0);
  // The item's own "Monitor New Items" choice, for episodes listed after the first sync: none monitors
  // none, all monitors every new regular episode, new only what is upcoming or just aired. Unset keeps
  // the earlier behavior. The first list of an item is the Add's, so the choice does not apply to it.
  // A first fetch that failed or listed nothing leaves the item without episodes, so the next one is still its first list
  // (children_synced_at also remembers a fetch whose episodes were all removed since).
  const syncedBefore = await childrenSyncedBefore(mediaItemId, tracksRegularEpisodes);
  const newItemMode = syncedBefore ? await monitorNewItemsOf(mediaItemId) : null;
  // "None" is about new seasons, as in Sonarr: an episode that is upcoming or just aired in a season the show already
  // tracks is still wanted, or a show set to none would stop downloading its own airing season.
  const trackedSeasons = new Set(existing.map((e) => Number(e.season_number)));
  const recentOnly = newEpisodeMonitor(episodes, existing, monitored, true);
  const monitorNew =
    newItemMode === "none"
      ? (ep: MetadataEpisode) => trackedSeasons.has(ep.seasonNumber) && recentOnly(ep)
      : newEpisodeMonitor(episodes, existing, monitored, newItemMode === "all" ? false : newItemMode === "new" ? true : onlyRecentOnceTracked && syncedBefore);
  let added = 0;
  let monitoredAdded = 0;
  let regularAdded = 0;
  for (const ep of filtered) {
    const row = existingByKey.get(`${ep.seasonNumber}:${ep.episodeNumber}`);
    if (!row) {
      const epTitle = ep.title?.trim() ?? "";
      const titleDup = epTitle && !PLACEHOLDER_EPISODE_TITLE.test(epTitle) ? existingByTitle.get(normalizeForMatch(epTitle)) : undefined;
      if (titleDup) {
        if (!titleDup.air_date && ep.airDate) {
          await db.prepare("UPDATE episodes SET air_date = ? WHERE id = ?").run(ep.airDate, titleDup.id);
        }
        continue;
      }
      const epMonitored = monitorNew(ep);
      await db
        .prepare(
          `INSERT INTO episodes (media_item_id, season_number, episode_number, title, air_date, overview, monitored, thumb_url)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(mediaItemId, ep.seasonNumber, ep.episodeNumber, ep.title, ep.airDate, ep.overview, epMonitored ? 1 : 0, ep.thumbUrl ?? null);
      added++;
      if (ep.seasonNumber !== 0) regularAdded++;
      if (epMonitored) monitoredAdded++;
      continue;
    }
    // The provider's still for an episode that had none (an episode added before stills were kept).
    if (ep.thumbUrl && !row.thumb_url) await db.prepare("UPDATE episodes SET thumb_url = ? WHERE id = ?").run(ep.thumbUrl, row.id);
    const storedTitle = row.title?.trim() ?? "";
    const isPlaceholderTitle = !storedTitle || PLACEHOLDER_EPISODE_TITLE.test(storedTitle);
    const airDate = fromOwnProvider ? ep.airDate ?? row.air_date : row.air_date ?? ep.airDate;
    if (isPlaceholderTitle || !row.air_date || airDate !== row.air_date) {
      await db
        .prepare("UPDATE episodes SET title = ?, air_date = ?, overview = COALESCE(overview, ?) WHERE id = ?")
        .run(isPlaceholderTitle && ep.title ? ep.title : row.title, airDate ?? null, ep.overview, row.id);
    }
  }
  // The first list that put regular episodes in: record it, and apply the Monitor choice an add could not.
  if (regularAdded > 0) await finishFirstChildren(mediaItemId, "episodes", !syncedBefore);
  if (onlyRecentOnceTracked && added > 0) {
    log.info(`[libraryScan] media item ${mediaItemId}: added ${added} episode(s) from its provider, ${monitoredAdded} of them monitored`);
  }
  // A sequel's new rows are numbered like its older ones (anilistSeasons.ts): offline, and a no-op for any other show.
  if (added > 0) await applyAnilistSeasonToEpisodes(mediaItemId).catch(() => 0);
  return added;
}

// Tolerates a Refresh that runs late: an episode that aired since the last one is still wanted.
const RECENTLY_AIRED_DAYS = 30;

/** Whether mergeEpisodesIntoItem adds a newly listed episode monitored. */
function newEpisodeMonitor(
  episodes: MetadataEpisode[],
  existing: { season_number: number; episode_number: number }[],
  monitored: boolean,
  onlyRecent: boolean
): (ep: MetadataEpisode) => boolean {
  if (!monitored) return () => false;
  if (!onlyRecent) return (ep) => isEpisodeMonitoredByDefault(ep);
  const today = new Date().toISOString().slice(0, 10);
  const recentFrom = new Date(Date.now() - RECENTLY_AIRED_DAYS * 86_400_000).toISOString().slice(0, 10);
  const upcoming = new Set(upcomingEpisodes(episodes, today).map((e) => `${e.seasonNumber}:${e.episodeNumber}`));
  // upcomingEpisodes only sees an undated episode as aired when a dated, aired one follows it in the
  // list, which AniList's list lacks when its airing schedule is empty. An episode the item already
  // tracks numbered after it says the same: the undated ones before it aren't still to come.
  const lastTracked = new Map<number, number>();
  for (const e of existing) {
    const season = Number(e.season_number);
    lastTracked.set(season, Math.max(lastTracked.get(season) ?? -Infinity, Number(e.episode_number)));
  }
  return (ep) => {
    if (!isEpisodeMonitoredByDefault(ep)) return false;
    if (ep.airDate) return ep.airDate.slice(0, 10) >= recentFrom;
    return upcoming.has(`${ep.seasonNumber}:${ep.episodeNumber}`) && ep.episodeNumber > (lastTracked.get(ep.seasonNumber) ?? -Infinity);
  };
}

// What a provider lists before an episode is named — TMDB's "Episode 5", TVMaze/TVDB's "TBA" — and
// Scan & Import's own "Episode N".
const PLACEHOLDER_EPISODE_TITLE = /^(?:Episode \d+|TBA|TBD|TBC|To Be Announced)$/i;

/** The latest release date among the albums or books an item already has. */
function latestReleaseDate(items: { release_date: string | null }[]): string | null {
  const dates = items.map((i) => i.release_date).filter((d): d is string => !!d);
  return dates.length > 0 ? dates.reduce((a, b) => (String(a) >= String(b) ? a : b)) : null;
}

async function syncMissingChildren(
  mediaItemId: number,
  typeConfig: ReturnType<typeof getMediaTypeConfig>,
  externalIds: Record<string, string>,
  onlySeasonNumber?: number,
  fromOwnProvider = true,
  matchedBefore = false
): Promise<number> {
  if (Object.keys(externalIds).length === 0) return 0;

  if (typeConfig.shape === "episodic") {
    const episodes = await fetchSeriesEpisodesFor(externalIds).catch(() => []);
    return mergeEpisodesIntoItem(mediaItemId, episodes, onlySeasonNumber, true, fromOwnProvider, matchedBefore);
  }

  if (typeConfig.shape === "collection" && typeConfig.multiFilePerChild) {
    const itemRow = (await db.prepare("SELECT metadata_profile_id, root_folder_id FROM media_items WHERE id = ?").get(mediaItemId)) as any;
    const profile = itemRow ? await resolveMetadataProfile(itemRow) : null;
    const result = await fetchArtistAlbumsFor(externalIds, profile).catch(() => null);
    if (!result || result.albums.length === 0) return 0;
    const existing = (await db.prepare("SELECT title, release_date FROM sub_items WHERE media_item_id = ?").all(mediaItemId)) as {
      title: string;
      release_date: string | null;
    }[];
    const known = new Set(existing.map((s) => s.title));
    const syncedBefore = await childrenSyncedBefore(mediaItemId, existing.length > 0);
    const monitorMode = syncedBefore ? await monitorNewItemsOf(mediaItemId) : null;
    const latestKnown = latestReleaseDate(existing);
    let added = 0;
    for (const album of result.albums) {
      if (!album.title || known.has(album.title)) continue;
      await db
        .prepare(
          `INSERT INTO sub_items (media_item_id, title, release_date, external_id, external_provider, monitored, poster_url)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          mediaItemId,
          album.title,
          album.releaseDate,
          album.externalId ?? null,
          result.provider,
          newSubItemMonitored(monitorMode, album.releaseDate, latestKnown) ? 1 : 0,
          album.posterUrl ?? null
        );
      added++;
    }
    // The first list that put albums or books in: record it, and apply the Monitor choice an add could not.
    if (added > 0) await finishFirstChildren(mediaItemId, "subItems", !syncedBefore);
    return added;
  }

  if (typeConfig.shape === "collection") {
    const itemRow = (await db.prepare("SELECT metadata_profile_id, root_folder_id FROM media_items WHERE id = ?").get(mediaItemId)) as any;
    const profile = itemRow ? await resolveMetadataProfile(itemRow) : null;
    const result = await fetchCollectionChildrenFor(externalIds, profile).catch(() => ({ provider: null, children: [] }));
    if (result.children.length === 0) return 0;
    const existing = (await db.prepare("SELECT title, release_date FROM sub_items WHERE media_item_id = ?").all(mediaItemId)) as {
      title: string;
      release_date: string | null;
    }[];
    const known = new Set(existing.map((s) => s.title));
    const syncedBefore = await childrenSyncedBefore(mediaItemId, existing.length > 0);
    const monitorMode = syncedBefore ? await monitorNewItemsOf(mediaItemId) : null;
    const latestKnown = latestReleaseDate(existing);
    let added = 0;
    for (const child of result.children) {
      if (!child.title || known.has(child.title)) continue;
      await db
        .prepare(
          `INSERT INTO sub_items (media_item_id, title, release_date, external_id, external_provider, monitored)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(mediaItemId, child.title, child.releaseDate, child.externalId ?? null, result.provider, newSubItemMonitored(monitorMode, child.releaseDate, latestKnown) ? 1 : 0);
      added++;
    }
    // The first list that put albums or books in: record it, and apply the Monitor choice an add could not.
    if (added > 0) await finishFirstChildren(mediaItemId, "subItems", !syncedBefore);
    return added;
  }

  return 0;
}

export interface ProviderMatchResult {
  provider: string;
  episodesAdded: number;
}

/**
 * Automatically searches every OTHER configured metadata provider for this item's type (skipping
 * any provider whose id the item already carries) and, for each hit: merges its id into
 * `external_ids`, stages its full result under `extra_metadata[provider]` (the same shape the
 * manual "Fetch from X" button already writes — see routes/media.ts's `POST /:id/metadata/fetch`),
 * and for an episodic item, merges in any Season 0 special that provider lists but this item doesn't
 * have yet (e.g. TVDB/TVMaze's specials on a show whose primary match is TMDB, which excludes them —
 * see fetchSeriesEpisodesFor's per-provider table).
 *
 * This is what actually fixes duplicate shows caused by two different providers disagreeing on
 * year/title/episode-list: once an item carries every provider's id, services/duplicateCheck.ts's
 * external-id match can catch a later re-add regardless of which provider it happens to search
 * against next time. Runs providers sequentially, not in parallel — several of these APIs
 * (MusicBrainz in particular) expect roughly one request per second, and this can run against a
 * whole library's worth of items via matchProvidersForLibrary below.
 *
 * Never throws — a provider with no result, or one whose API call fails outright, is skipped and
 * logged rather than aborting the rest. Returns an empty array immediately once every configured
 * provider for the type is already represented in `external_ids` (trivially true for a type with
 * 0 configured providers at all) — nothing left to check.
 */
export async function matchAdditionalProviders(mediaItemId: number): Promise<ProviderMatchResult[]> {
  const item = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(mediaItemId)) as any;
  if (!item || isPlaceholderParent(item)) return [];
  const typeConfig = getMediaTypeConfig(item.type);
  const externalIds: Record<string, string> = item.external_ids ? JSON.parse(item.external_ids) : {};
  const otherProviders = typeConfig.metadataProviders.filter((p) => !externalIds[p]);
  if (otherProviders.length === 0) return [];
  // Each provider takes a rate-limited search and episode fetch, so a run lasts a while — long enough
  // for a Different Match or Refresh to change the item meanwhile. Writes go onto the row as it is
  // then, and the run stops once anything else has changed its ids: it used to write its starting
  // snapshot back, restoring the old match's ids and merging in the old show's specials.
  let expectedIdsJson: string | null = item.external_ids ?? null;

  const query = item.year ? `${item.title} ${item.year}` : item.title;
  const itemYear = item.year != null ? Number(item.year) : null;
  // A fuzzy search's first hit may be another show, and AniList (one entry per season/cour, all
  // numbered season 1) doesn't share TVDB/TMDB's numbering — merging their franchise-wide list, or
  // their id (which then outranks anilist in fetchSeriesEpisodesFor), queued every other season as
  // wanted episodes.
  const anilistNumbered =
    typeConfig.shape === "episodic" && !!externalIds.anilist && !["tmdb", "tvdb", "tvmaze", "trakt"].some((p) => externalIds[p]);
  const results: ProviderMatchResult[] = [];
  for (const provider of otherProviders) {
    try {
      const searchResults = await searchMetadata(item.type, query, provider);
      const best = pickVerifiedProviderHit(searchResults, item.title, itemYear);
      if (!best) continue;

      const newIds: Record<string, string> = {};
      let episodes: MetadataEpisode[] = [];
      if (!anilistNumbered) {
        for (const [key, value] of Object.entries(best.externalIds ?? {})) {
          if (!externalIds[key]) newIds[key] = value;
        }
        const providerId = best.externalIds?.[provider];
        if (typeConfig.shape === "episodic" && providerId) {
          episodes = await fetchSeriesEpisodesForProvider(provider, providerId).catch(() => []);
        }
      }

      const current = (await db.prepare("SELECT external_ids, extra_metadata FROM media_items WHERE id = ?").get(mediaItemId)) as
        | { external_ids: string | null; extra_metadata: string | null }
        | undefined;
      if (!current || (current.external_ids ?? null) !== expectedIdsJson) {
        log.info(`[matchAdditionalProviders] "${item.title}" was changed while matching other providers — stopping`);
        break;
      }
      // Unmonitored (Sonarr's default for specials): this runs after the Add, so monitoring
      // them would override the Add's own monitor strategy ("Future"/"None") and queue the
      // specials as wanted.
      const episodesAdded = episodes.length > 0 ? await mergeEpisodesIntoItem(mediaItemId, episodes, 0, false) : 0;

      const extraMetadata: Record<string, any> = current.extra_metadata ? JSON.parse(current.extra_metadata) : {};
      const mergedBefore = mergedProviderIds(externalIds, extraMetadata);
      Object.assign(externalIds, newIds);
      extraMetadata[provider] = best;
      // Kept apart from the item's own ids for child fetching — see ownProviderIds.
      if (Object.keys(newIds).length > 0) {
        extraMetadata[ADDITIONAL_PROVIDER_IDS_KEY] = { ...mergedBefore, ...newIds };
      }
      // Persisted per-provider (not batched until the loop ends) so a crash or a later provider's
      // failure can't lose a provider that was already successfully matched.
      const nextIdsJson = JSON.stringify(externalIds);
      const write = await db
        .prepare("UPDATE media_items SET external_ids = ?, extra_metadata = ? WHERE id = ? AND COALESCE(external_ids, '') = ?")
        .run(nextIdsJson, JSON.stringify(extraMetadata), mediaItemId, expectedIdsJson ?? "");
      if (write.changes === 0) break;
      expectedIdsJson = nextIdsJson;

      // Staged for review only (no id merged), so it isn't a matched provider.
      if (!anilistNumbered) results.push({ provider, episodesAdded });
    } catch (err) {
      log.warn(`[matchAdditionalProviders] "${provider}" failed for "${item.title}":`, (err as Error).message);
    }
  }
  return results;
}

/** Library-wide, one-time backfill version of matchAdditionalProviders above — for items that were
 * already imported before this feature existed, or that only ever got matched to one provider.
 * Sequential across items too, for the same rate-limit reasons. Progress (done/total) is tracked in
 * services/backgroundJobs.ts, polled by the client's minimizable progress widget — this used to be
 * pure fire-and-forget with no way to see it was even still running short of the Logs page. */
export async function matchProvidersForLibrary(
  type: string,
  mediaItemIds?: number[]
): Promise<{ itemsMatched: number; providersMatched: number; alreadyRunning?: boolean }> {
  if (isBackgroundJobRunning("matchProviders", type)) {
    log.warn(`[libraryScan] a match-providers run for "${type}" is already running — skipping this overlapping request`);
    return { itemsMatched: 0, providersMatched: 0, alreadyRunning: true };
  }
  // Selected-items runs (from the Library page's bulk-selection toolbar) share this same
  // `matchProviders:type` tracking slot as a whole-library run — the guard above already rejects
  // two runs of either kind overlapping for the same type.
  const items = (
    mediaItemIds && mediaItemIds.length > 0
      ? await db
          .prepare(`SELECT id FROM media_items WHERE type = ? AND id IN (${mediaItemIds.map(() => "?").join(",")})`)
          .all(type, ...mediaItemIds)
      : await db.prepare("SELECT id FROM media_items WHERE type = ?").all(type)
  ) as { id: number }[];
  const label =
    mediaItemIds && mediaItemIds.length > 0
      ? `Match All Providers — ${items.length} selected item(s) (${getMediaTypeConfig(type).label})`
      : `Match All Providers — ${getMediaTypeConfig(type).label}`;
  const jobId = startBackgroundJob("matchProviders", type, label, items.length);
  let itemsMatched = 0;
  let providersMatched = 0;
  let errorMessage: string | undefined;
  try {
    for (const item of items) {
      const results = await matchAdditionalProviders(item.id);
      if (results.length > 0) {
        itemsMatched++;
        providersMatched += results.length;
      }
      incrementBackgroundJobDone("matchProviders", type);
    }
    return { itemsMatched, providersMatched };
  } catch (err) {
    errorMessage = (err as Error).message;
    throw err;
  } finally {
    finishBackgroundJob(jobId, errorMessage);
  }
}

export interface ConvertToEpisodicResult {
  convertedShows: number;
  convertedEpisodes: number;
}

/**
 * One-time, admin-triggered restructuring of every not-yet-converted row of a type (see
 * media_items.legacy_shape) into the real episodic shape — course's old "collection" rows
 * (sub_items -> episodes) or adult's old "single" rows (one file directly on the item -> one
 * episode). Never runs automatically: existing rows keep rendering/behaving under their old shape
 * (via services/mediaTypes.ts's effectiveShape()) until this is explicitly invoked for that
 * library, by design — see the CHANGELOG entry for why. The whole per-type conversion runs in one
 * transaction, same safety model duplicateCheck.ts's mergeMediaItems already uses: a failure
 * partway rolls back the entire batch rather than leaving some items converted and others not.
 */
export async function convertLibraryToEpisodic(type: string): Promise<ConvertToEpisodicResult> {
  if (type !== "course" && type !== "adult") {
    throw new Error(`Convert to Episodic isn't supported for type "${type}"`);
  }

  let convertedShows = 0;
  let convertedEpisodes = 0;

  await db.transaction(async () => {
    if (type === "course") {
      const items = (await db
        .prepare("SELECT id FROM media_items WHERE type = 'course' AND legacy_shape = 'collection'")
        .all()) as { id: number }[];
      for (const item of items) {
        // sub_items has no explicit position column — release_date is the closest thing to a
        // meaningful order a lesson list ever had; NULLs (never had one) sort last, then by id
        // (insertion/scan order) as the final tiebreaker.
        const lessons = (await db
          .prepare("SELECT * FROM sub_items WHERE media_item_id = ? ORDER BY release_date IS NULL, release_date, id")
          .all(item.id)) as any[];
        let episodeNumber = 1;
        for (const lesson of lessons) {
          await db
            .prepare(
              `INSERT INTO episodes (media_item_id, season_number, episode_number, title, has_file, file_path, quality, media_info, monitored)
               VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              item.id,
              episodeNumber,
              lesson.title,
              lesson.has_file ?? 0,
              lesson.file_path ?? null,
              lesson.quality ?? null,
              lesson.media_info ?? null,
              lesson.monitored ?? 1
            );
          episodeNumber++;
          convertedEpisodes++;
        }
        await db.prepare("DELETE FROM sub_items WHERE media_item_id = ?").run(item.id);
        await db.prepare("UPDATE media_items SET legacy_shape = NULL WHERE id = ?").run(item.id);
        convertedShows++;
      }
    } else {
      // adult: a per-item 1:1 transform (not a folder-based merge of multiple old items into one
      // show) — each existing single-file item becomes its own show with exactly one episode.
      const items = (await db.prepare("SELECT * FROM media_items WHERE type = 'adult' AND legacy_shape = 'single'").all()) as any[];
      for (const item of items) {
        await db
          .prepare(
            `INSERT INTO episodes (media_item_id, season_number, episode_number, title, has_file, file_path, quality, media_info, monitored)
             VALUES (?, 1, 1, ?, ?, ?, ?, ?, 1)`
          )
          .run(item.id, item.title, item.has_file ?? 0, item.path ?? null, item.quality ?? null, item.media_info ?? null);
        await db
          .prepare("UPDATE media_items SET legacy_shape = NULL, path = NULL, quality = NULL, media_info = NULL WHERE id = ?")
          .run(item.id);
        convertedShows++;
        convertedEpisodes++;
      }
    }
  });

  return { convertedShows, convertedEpisodes };
}

/**
 * One-time-per-startup data fix for installs that hit the has_file rollup gap described above
 * (fixed going forward in scanAndImportLibrary itself, as of this same change) — a Scan &
 * Import-created series/collection parent whose children all have files, but whose own has_file
 * never got flipped, so it still shows as "Missing" on the Library page. Safe to run unconditionally
 * on every startup: each UPDATE is scoped to `has_file = 0` rows with at least one has_file=1 child,
 * so it's a no-op once every affected row has been fixed once.
 */
export async function backfillEpisodicAndCollectionHasFile(): Promise<void> {
  let fixed = 0;
  for (const type of MEDIA_TYPE_KEYS) {
    const shape = getMediaTypeConfig(type).shape;
    if (shape === "episodic") {
      const result = await db
        .prepare(
          `UPDATE media_items SET has_file = 1 WHERE type = ? AND has_file = 0 AND id IN (SELECT DISTINCT media_item_id FROM episodes WHERE has_file = 1)`
        )
        .run(type);
      fixed += result.changes;
    } else if (shape === "collection") {
      const result = await db
        .prepare(
          `UPDATE media_items SET has_file = 1 WHERE type = ? AND has_file = 0 AND id IN (SELECT DISTINCT media_item_id FROM sub_items WHERE has_file = 1)`
        )
        .run(type);
      fixed += result.changes;
    }
  }
  if (fixed > 0) log.info(`[libraryScan] startup data fix: corrected has_file on ${fixed} item(s) that had files but were still marked missing`);
}

/** When a folder, or one of its direct subfolders (a multi-disc album's CD1/CD2), last changed: files added inside an
 * existing disc folder change that folder's time, not the album folder's. */
async function folderChangeStamp(dir: string): Promise<number> {
  let latest = (await statAsync(dir)).mtimeMs;
  let entries: fs.Dirent[] = [];
  try {
    entries = await guardedFsCall("readdir", dir, FS_CALL_TIMEOUT_MS, () => fs.promises.readdir(dir, { withFileTypes: true }));
  } catch {
    return latest; // the folder itself answered; its listing is the walk's problem
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      latest = Math.max(latest, (await statAsync(path.join(dir, entry.name))).mtimeMs);
    } catch {
      // a subfolder that vanished between the listing and the stat
    }
  }
  return latest;
}

/**
 * One-time-per-startup data fix for albums that were Scan & Import-created before this round added
 * per-file track-row insertion (see upsertTrackFromFile()) — those albums have `has_file = 1` and a
 * `file_path` (the album folder) but zero rows in `tracks`, so the album detail page permanently
 * showed "no track data available" even with every file right there on disk. Re-lists each such
 * album's own folder and inserts the same guessed track rows the main scan loop now creates going
 * forward. Safe to run unconditionally on every startup: scoped to albums with zero known tracks,
 * so it's a no-op once every affected album has been backfilled once — and normal re-scans skip an
 * already-known album folder entirely, so without this fix those albums would never self-heal.
 */
export async function backfillMissingAlbumTracks(): Promise<void> {
  let fixed = 0;
  // Runs after the port is open (index.ts), so it must not hold the event loop: each album is a folder walk.
  const giveEventLoopATurn = createYielder();
  // An album whose folder holds no audio file (moved away, emptied) is walked again at every start for nothing: its
  // folder's modification time is remembered, and it is walked again only once the folder has changed.
  let emptyAt: Record<string, number> = {};
  try {
    emptyAt = JSON.parse(getSetting("albumBackfillEmpty") || "{}") as Record<string, number>;
  } catch {
    emptyAt = {};
  }
  let emptyChanged = false;
  const candidateIds = new Set<string>();
  for (const type of MEDIA_TYPE_KEYS) {
    const cfg = getMediaTypeConfig(type);
    if (cfg.shape !== "collection" || !cfg.multiFilePerChild) continue;

    const albums = (await db
      .prepare(
        `SELECT s.id, s.file_path FROM sub_items s
         JOIN media_items m ON m.id = s.media_item_id
         WHERE m.type = ? AND s.has_file = 1 AND s.file_path IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM tracks t WHERE t.sub_item_id = s.id)`
      )
      .all(type)) as { id: number; file_path: string }[];

    for (const album of albums) candidateIds.add(String(album.id));
    for (const album of albums) candidateIds.add(String(album.id));
    for (const album of albums) {
      await giveEventLoopATurn();
      // A scan running in the meantime may have filled this album's tracks since the list was read.
      if (await db.prepare("SELECT 1 AS x FROM tracks WHERE sub_item_id = ? LIMIT 1").get(album.id)) continue;
      // Recursive — a multi-disc album's file_path is the album's own folder, with tracks actually
      // living one level deeper in per-disc subfolders (CD1/CD2/...), not directly inside it.
      let mtimeMs: number;
      try {
        mtimeMs = await folderChangeStamp(album.file_path);
      } catch {
        continue; // the folder is gone or its storage is not answering: nothing to walk
      }
      if (emptyAt[album.id] === mtimeMs) continue;
      const files: string[] = [];
      await walkForExtensions(album.file_path, cfg.extensions, new Set(), files);
      if (files.length === 0) {
        emptyAt[album.id] = mtimeMs;
        emptyChanged = true;
        continue;
      }
      if (album.id in emptyAt) {
        delete emptyAt[album.id];
        emptyChanged = true;
      }
      for (const filePath of files) await upsertTrackFromFile(album.id, filePath);
      fixed++;
    }
  }
  // An album a scan has filled since, or that is gone, no longer needs its entry.
  for (const id of Object.keys(emptyAt)) {
    if (!candidateIds.has(id)) {
      delete emptyAt[id];
      emptyChanged = true;
    }
  }
  // An album a scan has filled since, or that is gone, no longer needs its entry.
  for (const id of Object.keys(emptyAt)) {
    if (!candidateIds.has(id)) {
      delete emptyAt[id];
      emptyChanged = true;
    }
  }
  if (emptyChanged) setSetting("albumBackfillEmpty", Object.keys(emptyAt).length > 0 ? JSON.stringify(emptyAt) : "");
  if (fixed > 0) log.info(`[libraryScan] startup data fix: backfilled track listings for ${fixed} previously-scanned album(s)`);
}

/** Logs a scan's outcome, including WHY each skipped file was skipped — not just the bare count.
 * Without the per-file reason, a file that's silently skipped (unparseable filename, wrong folder
 * depth, etc.) looks like it simply vanished, with nothing in the logs pointing at which file or
 * why; every caller of scanAndImportLibrary should route its result through this instead of
 * logging matched/created/skipped counts alone. Capped at 20 reasons per call so a library with a
 * systemic naming-convention mismatch (hundreds of skips) doesn't flood the log — the count above
 * the list still reflects the true total. */
export function logScanResult(type: string, result: ScanImportResult): void {
  log.info(`[libraryScan] "${type}": matched ${result.matched}, created ${result.created}, skipped ${result.skipped}`);
  if (result.skippedFiles.length === 0) return;
  const shown = result.skippedFiles.slice(0, 20);
  for (const { path: filePath, reason } of shown) {
    log.info(`[libraryScan] "${type}" skipped "${filePath}": ${reason}`);
  }
  if (result.skippedFiles.length > shown.length) {
    log.info(`[libraryScan] "${type}": ${result.skippedFiles.length - shown.length} more skipped file(s) not shown`);
  }
}

export async function scanAndImportAllLibraries(signal?: AbortSignal): Promise<boolean> {
  let complete = true;
  for (const type of MEDIA_TYPE_KEYS) {
    if (signal?.aborted) return false;
    const result = await scanAndImportLibrary(type, signal);
    if (result.matched > 0 || result.created > 0 || result.skipped > 0) {
      logScanResult(type, result);
    }
    // Another scan of this type was already running (this one looked at nothing), or a folder did not answer.
    if (result.alreadyRunning || result.incomplete) complete = false;
  }
  // Only a scan that looked at every library counts: the 05:00 job skips itself right after one (see recentFullScan).
  // A cancel during the last library leaves the loop without returning early, so it is checked here too.
  if (signal?.aborted) return false;
  if (complete) setSetting(LAST_FULL_SCAN_KEY, new Date().toISOString());
  return complete;
}

const LAST_FULL_SCAN_KEY = "lastFullScanAt";

/** A full scan this recent makes the scheduled one pointless: the deleted-file job scans straight after a check, and
 * the 05:00 job then walked the same folders again (twice the disk reads on a big library, for no new files). */
export const RECENT_FULL_SCAN_MS = 4 * 60 * 60 * 1000;

export function recentFullScan(now = Date.now()): boolean {
  const at = Date.parse(getSetting(LAST_FULL_SCAN_KEY) || "");
  return Number.isFinite(at) && now - at >= 0 && now - at < RECENT_FULL_SCAN_MS;
}

/** A series that has ended or been cancelled gets no new episodes; everything else (returning, in
 * production, unknown) may. Providers word the status many ways, so this matches loosely. */
function isFinishedStatus(status: string | null | undefined): boolean {
  return /\b(ended|cancel+ed|canceled|completed|finished)\b/i.test(status ?? "");
}

/**
 * The cheap half of Refresh, for the 12-hourly job: for every monitored, already-matched show (that has not
 * ended), artist, author or series, asks the provider for the child list and adds the episodes, albums or
 * books it lists that the item does not have yet. It does not re-pull any show's overview, poster or
 * ratings and it never touches a title or id, which is the full Refresh's job once a week. Before this,
 * `libraryRefresh` (weekly) was the only scheduled job that added children to an existing item, so a weekly
 * show's new episode could be up to a week late before AoNarr even looked for it (Sonarr rescans every
 * series every 12 hours, Radarr, Lidarr and Readarr every 24).
 */
export async function refreshNewChildren(signal?: AbortSignal): Promise<{ checked: number; childrenAdded: number }> {
  let checked = 0;
  let childrenAdded = 0;
  for (const type of MEDIA_TYPE_KEYS) {
    if (signal?.aborted) break;
    const typeConfig = getMediaTypeConfig(type);
    // A single item (movie, ROM) has no children, and the sequential-fallback types add children by rescanning
    // their folders, which the library scan job already does.
    if (typeConfig.shape === "single" || typeConfig.sequentialEpisodeFallback) continue;
    // Shares the full refresh's slot, so the two never walk the same items at once.
    if (refreshesInProgress.has(type)) continue;
    refreshesInProgress.add(type);
    try {
      const items = (await db
        .prepare("SELECT * FROM media_items WHERE type = ? AND monitored = 1 AND external_ids IS NOT NULL AND external_ids != '{}'")
        .all(type)) as any[];
      for (const item of items) {
        if (signal?.aborted) break;
        if (typeConfig.shape === "episodic" && isFinishedStatus(item.status)) continue;
        if (isPlaceholderParent(item)) continue;
        const ids = childListProviderIds(item);
        if (Object.keys(ids).length === 0) continue;
        checked++;
        try {
          childrenAdded += await syncMissingChildren(item.id, typeConfig, ids, undefined, childListIsOwn(item, ids), true);
        } catch (err) {
          log.warn(`[libraryScan] could not check "${item.title}" for new ${typeConfig.shape === "episodic" ? "episodes" : "releases"}:`, (err as Error).message);
        }
      }
    } finally {
      refreshesInProgress.delete(type);
    }
  }
  if (childrenAdded > 0) log.info(`[libraryScan] new-episode refresh: ${childrenAdded} episode(s)/release(s) added across ${checked} item(s) checked`);
  return { checked, childrenAdded };
}

export async function refreshAllLibraries(signal?: AbortSignal): Promise<void> {
  for (const type of MEDIA_TYPE_KEYS) {
    if (signal?.aborted) return;
    const result = await refreshLibraryMetadata(type, signal, undefined, { waitForSlotMs: REFRESH_SLOT_WAIT_MS });
    if (result.updated > 0)
      log.info(
        `[libraryScan] refreshed "${type}": ${result.updated} updated, ${result.failed} failed, ${result.childrenAdded} episode(s)/child(ren) added`
      );
  }
}
