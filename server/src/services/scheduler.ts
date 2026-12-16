import fs from "node:fs";
import { scopeAllows } from "./tagScope.js";
import { queueHistoryFields } from "./queueHistory.js";
import { clientBackoffUntil, isClientBackedOff, recordClientFailure, recordClientSuccess } from "./clientStatus.js";
import { languageRejection } from "./profileLanguage.js";
import path from "node:path";
import { log } from "./logger.js";
import { redactLinks } from "./linkRedaction.js";
import { db } from "../db/index.js";
import { nowExpr, nowOffsetHoursExpr } from "../db/asyncDb.js";
import { config } from "../config.js";
import { isIndexerAvailable, isIndexerBackedOff, searchAllIndexers, searchReachOf } from "./indexerClient.js";
import { leafDue, recordLeafOutcome, recordSeasonSearch, seasonSearchDue, wakeLeaf, wakeSeason, type LeafTable } from "./searchBackoff.js";
import {
  getDownloadClientAdapter,
  removeQueueItemDownload,
  applyRemotePathMapping,
  DOWNLOAD_INTERRUPTED_REASON,
  withQueueImportLock,
  blackholeOutputBusy,
} from "./downloadClient.js";
import { categoryForType } from "./clientCategory.js";
import type { AddOptions, QueueStatusUpdate, SeedGoal } from "./downloadClient.js";
import { parseReleaseTitle, releaseMatchesAirDate, releaseMatchesEpisode } from "./releaseParser.js";
import { identityModeFor, releaseIdentifiesTarget, type IdentityMode, type IdentityVerdict } from "./releaseIdentity.js";
import { releaseRejection } from "./releaseRejections.js";
import { applyDelayProfile, type DelayProfile } from "./delayHold.js";
import { availabilityRejection } from "./releaseAvailability.js";
import { releaseRuntimeMinutes, runtimeContextFor } from "./releaseRuntime.js";
import { recordPending } from "./pendingStore.js";
import { compareRevisions, formatCutoffNotMet, judgeUpgrade, propersMode, upgradeProfileOf, type ExistingFile, type UpgradeProfile } from "./upgradeRules.js";
import { existingFileRecord } from "./fileRelease.js";
import { editionlessTitle, FORMAT_UPGRADE_STEP, formatUpgradeFloor, nonVideoPreference, nonVideoRejection } from "./nonVideoMatch.js";
import { freeBytesForItem, freeSpaceCheckEnabled, freeSpaceReason, freeSpaceReserveBytes } from "./freeSpace.js";
import { recordGrabbed, recordHeld } from "./grabHistory.js";
import { getThrottlearrSettings, limitsFor } from "./throttlearr/settings.js";
import { classifyGrab, priorityFor, type PriorityClass } from "./throttlearr/rules.js";
import { nzbInspectorFor, preflightContextFor, preflightRejection } from "./throttlearr/preflight.js";
import {
  bypassesHold,
  clientIsGated,
  evaluateHold,
  recordAdd,
  gateTimestamp,
  heldCount,
  measureClientState,
  notWaitingAtGate,
  withClientGate,
  type HeldPayload,
} from "./throttlearr/gate.js";
import {
  discographyAlbumsOf,
  discographyFallbackSingleEnabled,
  discographyGrabsEnabled,
  FALLBACK_MAX_ALBUMS,
  isWantedAlbum,
  judgeDiscography,
  MIN_WANTED_FOR_AUTOMATIC_DISCOGRAPHY,
  MIN_WANTED_SHARE_FOR_AUTOMATIC_DISCOGRAPHY,
  queueTargetIds,
  releaseNamesArtist,
  type DiscographyAlbum,
  type DiscographyVerdict,
} from "./discography.js";
import { compareUsenetAge, comparePeers, largerIsBetterKey, normalizePreferredProtocol, protocolGroup, protocolPreferenceKey } from "./releaseRanking.js";
import { aliasSeasonsFor, aliasTitlesFor, applyAliasSeason, identityContextFor, seasonEpisodeCounts } from "./releaseAliases.js";
import { childNumberOf, volumeYearOf } from "./searchQueries.js";
import { judgeSeasonPack, loadPackEpisodes, packSettings, type PackEpisode } from "./seasonPacks.js";
import {
  airedFrontierFor,
  discographyPlanFor,
  episodeNotAired,
  episodePlanFor,
  searchHintsOf,
  seasonPlanFor,
  singlePlanFor,
  subItemPlanFor,
  type ReleaseTarget,
  type SearchPlan,
} from "./searchPlan.js";
import { backfillProviderAliases } from "./aliasBackfill.js";
import { backfillAnilistSeasons } from "./anilistSeasons.js";
import {
  GLOBAL_RANKING,
  groupedRank,
  isUnderCutoff,
  groupRankOfRank,
  knownReleaseSize,
  pickBestAllowedQuality,
  preferredSizeDistance,
  qualityRank,
  rankingForProfile,
  rankingOf,
  sameQualityGroup,
  sizeWithinQualityBounds,
  usesQualityTiers,
  type ProfileRanking,
} from "./quality.js";
import { indexerInfoOf, scoreRelease } from "./customFormatScoring.js";
import { mapLimit } from "./mapLimit.js";
import { getMediaTypeConfig, MEDIA_TYPES } from "./mediaTypes.js";
import {
  downloadClientFromRow,
  indexerFromRow,
  mediaItemFromRow,
  qualityProfileFromRow,
  queueItemFromRow,
} from "../db/mappers.js";
import { downloadsFolderHasEntries, EpisodeTitleHoldError, importQueueItem, ImportSkippedError, ReleaseFaultError } from "./importer.js";
import { EPISODE_TITLE_HOLD_PREFIX } from "./episodeTitleRule.js";
import { notifyFailed, notifyGrabbed, notifyHealthIssue, notifyHealthRestored, notifyManualInteractionRequired, notifyUpdateAvailable } from "./notifications.js";
import { getHealthReport, inHealthStartupGrace } from "./healthReport.js";
import { checkForUpdate } from "./updateCheck.js";
import { checkIndexerHealth } from "./indexerClient.js";
import { sceneIndexFor, syncAllSceneNumbering } from "./sceneNumbering.js";
import { runDeletedFileCheckJob } from "./deletedFileJob.js";
import { sweepStaleImportTemps } from "./importTempSweep.js";
import {
  collectionBooksOf,
  collectionGrabsEnabled,
  COLLECTION_ITEM_TYPES,
  COLLECTION_SEARCH_KEY,
  importedReleaseTitles,
  isWantedBook,
  judgeCollection,
  MIN_WANTED_FOR_AUTOMATIC_COLLECTION,
  MIN_WANTED_SHARE_FOR_AUTOMATIC_COLLECTION,
  type CollectionBook,
  type CollectionVerdict,
} from "./bookCollections.js";
import { collectionPlanFor } from "./searchPlan.js";

/** Radarr/Sonarr-style seed-goal cleanup — removes a torrent from every enabled download client
 * that supports it (qBittorrent) once it's met a configured ratio and/or seed-time goal. Both
 * settings default unset (feature off); a goal of "0" is treated as unset too, since a ratio/time
 * goal of literally zero would remove a torrent the instant it finished, which nobody wants. */
export async function runSeedGoalCleanup(): Promise<void> {
  const ratioGoal = parseFloat(getSetting("torrentSeedRatioGoal") ?? "") || null;
  const seedTimeGoalHours = parseFloat(getSetting("torrentSeedTimeGoalHours") ?? "") || null;
  // An indexer can carry its own goal, which is recorded on its torrents (see markDownloadImported): the job runs for it too.
  const indexerGoal = await db.prepare("SELECT 1 AS ok FROM indexers WHERE seed_ratio IS NOT NULL OR seed_time_minutes IS NOT NULL LIMIT 1").get();
  if (ratioGoal === null && seedTimeGoalHours === null && !indexerGoal) return;

  const clients = await rowsToDownloadClients();
  let totalRemoved = 0;
  for (const client of clients) {
    const adapter = getDownloadClientAdapter(client.type);
    if (!adapter.removeSeededTorrents) continue;
    try {
      // Downloads the queue still tracks (not imported yet) are left alone: a torrent that met its goal while its import waits
      // would otherwise disappear from the client under its queue row.
      const tracked = (await db
        .prepare("SELECT download_id FROM queue WHERE download_client_id = ? AND download_id IS NOT NULL AND status IN ('queued','downloading','completed')")
        .all(client.id)) as { download_id: string }[];
      const skipIds = new Set(tracked.map((row) => String(row.download_id).toLowerCase()));
      const removed = await adapter.removeSeededTorrents(client, ratioGoal, seedTimeGoalHours !== null ? seedTimeGoalHours * 60 : null, skipIds);
      totalRemoved += removed;
    } catch (err) {
      log.warn(`[scheduler] seed-goal cleanup failed for client "${client.name}":`, (err as Error).message);
    }
  }
  if (totalRemoved > 0) log.info(`[scheduler] seed-goal cleanup: removed ${totalRemoved} torrent(s) that met their seed goal`);
}
import { setSetting } from "./settingsStore.js";
import { notifyQueueChanged } from "./realtime.js";
import { runAutoArchival } from "./archival.js";
import { addToBlocklist, getBlocklistedTitles } from "./blocklist.js";
import { isBlockedRelease } from "./blocklistMatch.js";
import { runTraktSync } from "./traktSync.js";
import { runPlexWatchlistSync } from "./plexWatchlistSync.js";
import { runAllImportLists } from "./importLists.js";
import { recordDiskUsageSamples } from "./storageForecast.js";
import { getBackupProblem, runScheduledBackup } from "./scheduledBackup.js";
import { purgeExpiredRecycleBinEntries } from "./recycleBin.js";
import { syncFromProwlarr } from "./prowlarrSync.js";
import { rescanMissingSubtitles } from "./subtitleRescan.js";
import { runAutoRequestFromWatchHistory } from "./recommendations.js";
import { syncFromJackett } from "./jackettSync.js";
import { checkForCorruptMedia } from "./corruptMediaCheck.js";
import { runScheduledDuplicateCheck } from "./duplicateCheck.js";
import { getGroupReputation, recordGroupFailure } from "./releaseGroupStats.js";
import { isRootFolderOverQuota } from "./rootFolderSelect.js";
import { findUpgradeCandidates, isDirectSource } from "./upgradeCandidates.js";
import { fetchCollectionChildrenFor } from "./metadata.js";
import { scanAndImportAllLibraries, refreshAllLibraries, refreshNewChildren, childListProviderIds, recentFullScan } from "./libraryScan.js";
import { getSetting } from "./settingsStore.js";
import { getMediaServerConfig, triggerFullMediaServerScan } from "./mediaServer.js";
import { syncWatchStatusFromMediaServer } from "./mediaServerWebhook.js";
import { catchUpMissedJobs, hydrateJobHistory, isJobsStopped, registerJob, runJobNow, startAllJobs } from "./jobRegistry.js";
import { runHousekeeping } from "./housekeeping.js";
import { AUTO_TAG_JOB_DEF } from "./autoTag.js";
import type { DownloadClient, Indexer, MediaItem, QueueItem, SearchResult } from "../types/index.js";

/** Runs `fn` over `items` with at most `concurrency` in flight at once — plain `Promise.all` would
 * fire every item simultaneously (for a show with dozens of missing episodes, that's dozens of
 * simultaneous full-indexer-fanout searches at once, working against the per-indexer query-limit
 * throttle and backoff this app already has); a strict sequential loop (the previous behavior)
 * is correct but slow for a show with many missing episodes. A small fixed batch size is a
 * reasonable middle ground — real speedup without bursting past what a configured query limit
 * expects "one show's worth of search activity" to look like. */
async function mapWithConcurrency<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += concurrency) {
    await Promise.all(items.slice(i, i + concurrency).map(fn));
  }
}

/**
 * Like mapWithConcurrency, but never runs two DIFFERENT media items' candidates concurrently with
 * each other: `candidates` is walked in exactly the order given (runAutoSearch's fair
 * oldest-searched-first sort), and only a run of up to `concurrency` consecutive-in-order
 * candidates that all belong to the SAME media item is ever awaited together. That restores the
 * cross-item-sequential guarantee some shared, only-safe-sequentially state depends on — notably
 * the `unavailable` download-client map (populated only once a grab against a client has actually
 * failed; two different items' candidates racing to read it before either failure registers would
 * both send a real grab to a client already known to be dead) — while still letting one item's own
 * leaf candidates (its episodes, its sub-items) run with concurrency up to `concurrency` among
 * themselves, same as grab()'s own documented invariant just below ("Grabs for one media item run
 * one at a time. Episode searches run concurrently").
 */
async function forEachCandidateAcrossItemsSequentially(
  candidates: AutoSearchCandidate[],
  concurrency: number,
  fn: (candidate: AutoSearchCandidate) => Promise<void>
): Promise<void> {
  let i = 0;
  while (i < candidates.length) {
    const itemId = candidates[i].item.id;
    let j = i + 1;
    while (j < candidates.length && j - i < concurrency && candidates[j].item.id === itemId) j++;
    await mapWithConcurrency(candidates.slice(i, j), concurrency, fn);
    i = j;
  }
}

export async function rowsToIndexers(): Promise<Indexer[]> {
  return ((await db.prepare("SELECT * FROM indexers").all()) as any[]).map(indexerFromRow);
}

/**
 * Radarr-style "minimum availability" gate for "single"-shape items (movies, ROMs, adult — Movies
 * is the real driving case): "announced"/null searches as soon as the item's added, same as
 * always. "inCinemas" waits until releaseDate has passed. "released" prefers TMDB's own real
 * Digital/Physical dates (whichever comes first) when it has recorded either — matching Radarr's
 * own multi-date minimumAvailability semantics — falling back to releaseDate plus a configurable
 * delay (default 90 days) only for a movie TMDB hasn't recorded either date for yet. An item with
 * no releaseDate at all is never gated — there's nothing to wait on, so it behaves like "announced".
 */
export function isReleaseAvailableForSearch(item: MediaItem): boolean {
  const availability = item.minimumAvailability;
  if (!availability || availability === "announced") return true;
  if (!item.releaseDate) return true;
  const releaseDate = new Date(item.releaseDate);
  if (isNaN(releaseDate.getTime())) return true;

  if (availability !== "released") return releaseDate.getTime() <= Date.now();

  const realDates = [item.digitalReleaseDate, item.physicalReleaseDate]
    .map((d) => (d ? new Date(d) : null))
    .filter((d): d is Date => !!d && !isNaN(d.getTime()));
  if (realDates.length > 0) {
    return Math.min(...realDates.map((d) => d.getTime())) <= Date.now();
  }

  const threshold = new Date(releaseDate);
  // 0 is a valid delay ("search from the release date"); `|| 90` read it as unset.
  const configuredDelay = parseInt(getSetting("minimumAvailabilityReleasedDelayDays") ?? "", 10);
  const delayDays = Number.isFinite(configuredDelay) && configuredDelay >= 0 ? configuredDelay : 90;
  threshold.setDate(threshold.getDate() + delayDays);
  return threshold.getTime() <= Date.now();
}

export async function rowsToDownloadClients(): Promise<DownloadClient[]> {
  return ((await db.prepare("SELECT * FROM download_clients WHERE enabled = 1 ORDER BY id").all()) as any[]).map(
    downloadClientFromRow
  );
}

export async function getQualityProfile(id: number | null) {
  if (!id) return null;
  const row = await db.prepare("SELECT * FROM quality_profiles WHERE id = ?").get(id);
  return row ? qualityProfileFromRow(row) : null;
}

export type { DelayProfile } from "./delayHold.js";

/** Every configured delay profile, tag-scoped ones first in their saved order, the untagged
 * default (if any) last — so `pickDelayProfile` can just take the first match. Fetched once per
 * search cycle rather than per item; the table is tiny and rarely changes mid-cycle. */
export async function loadDelayProfiles(): Promise<{ tagId: number | null; profile: DelayProfile }[]> {
  const rows = (await db.prepare("SELECT * FROM delay_profiles ORDER BY (tag_id IS NULL), order_index, id").all()) as any[];
  return rows.map((row) => ({
    tagId: row.tag_id,
    profile: {
      enableUsenet: !!row.enable_usenet,
      enableTorrent: !!row.enable_torrent,
      usenetDelayMinutes: row.usenet_delay_minutes,
      torrentDelayMinutes: row.torrent_delay_minutes,
      bypassIfHighestQuality: !!row.bypass_if_highest_quality,
      preferredProtocol: normalizePreferredProtocol(row.preferred_protocol),
      bypassIfAboveFormatScore: !!Number(row.bypass_if_above_format_score ?? 0),
      minimumBypassFormatScore: Number(row.minimum_bypass_format_score ?? 0),
    },
  }));
}

/** First tag-matching profile wins; falls back to the untagged default profile, then to no delay
 * at all (every release eligible immediately) if nothing's configured — same "absent means off"
 * default every other opt-in gate in this file uses (isReleaseAvailableForSearch, quiet hours, ...). */
export function pickDelayProfile(profiles: { tagId: number | null; profile: DelayProfile }[], itemTagIds: number[]): DelayProfile | null {
  for (const p of profiles) {
    if (p.tagId !== null && itemTagIds.includes(p.tagId)) return p.profile;
  }
  return profiles.find((p) => p.tagId === null)?.profile ?? null;
}

export async function tagIdsForMediaItem(mediaItemId: number): Promise<number[]> {
  const rows = (await db.prepare("SELECT tag_id FROM media_item_tags WHERE media_item_id = ?").all(mediaItemId)) as {
    tag_id: number;
  }[];
  return rows.map((r) => r.tag_id);
}

export async function isAlreadyQueued(mediaItemId: number, episodeId: number | null, subItemId: number | null): Promise<boolean> {
  if (episodeId) {
    if (await db.prepare("SELECT id FROM queue WHERE episode_id = ? AND status NOT IN ('failed')").get(episodeId)) return true;
    const ep = (await db
      .prepare("SELECT media_item_id, season_number, episode_number, scene_season_number, scene_episode_number, air_date FROM episodes WHERE id = ?")
      .get(episodeId)) as
      | {
          media_item_id: number;
          season_number: number;
          episode_number: number;
          scene_season_number: number | null;
          scene_episode_number: number | null;
          air_date: string | null;
        }
      | undefined;
    if (!ep) return false;
    // Another in-flight grab for this season covers this episode only when its release does: a
    // pack of this very season (from a season search, or grabbed for a sibling episode), or one
    // naming this episode. A season search can grab a single-episode release — or another season's
    // pack — too, which must not hold up the rest of the season.
    const sameSeason = (await db
      .prepare("SELECT title FROM queue WHERE media_item_id = ? AND season_number = ? AND status NOT IN ('failed')")
      .all(ep.media_item_id, ep.season_number)) as { title: string }[];
    const sceneIndex = await sceneIndexFor(ep.media_item_id);
    const coveredBySeason = sameSeason.some(({ title }) => {
      const parsed = parseReleaseTitle(title);
      // A ranged batch ("S2 - 13-24") covers only its own episodes; releaseMatchesEpisode enforces the range.
      // A pack calls its season by the scene's number where the show has one (TheXEM).
      if (parsed.isFullSeason && !parsed.episodeRange) return parsed.seasonNumber == null || parsed.seasonNumber === (ep.scene_season_number ?? ep.season_number);
      return (
        releaseMatchesEpisode(parsed, ep.season_number, ep.episode_number, ep.scene_season_number, ep.scene_episode_number, null, sceneIndex) ||
        (!!ep.air_date && releaseMatchesAirDate(parsed, ep.air_date))
      );
    });
    if (coveredBySeason) return true;
    // A release of several episodes ("Show.S01E01E02") is queued against its first episode only (it has no
    // season number on its row): it covers its siblings too.
    const others = (await db
      .prepare("SELECT title FROM queue WHERE media_item_id = ? AND episode_id IS NOT NULL AND episode_id <> ? AND season_number IS NULL AND status NOT IN ('failed')")
      .all(ep.media_item_id, episodeId)) as { title: string }[];
    return others.some(({ title }) => {
      const parsed = parseReleaseTitle(title);
      if ((parsed.episodeNumbers?.length ?? 0) < 2) return false;
      return releaseMatchesEpisode(parsed, ep.season_number, ep.episode_number, ep.scene_season_number, ep.scene_episode_number, null, sceneIndex);
    });
  }
  if (subItemId) {
    // A queued discography is for every album it was grabbed for (queue_targets), not only a queue row's own sub-item.
    return !!(await db
      .prepare(
        `SELECT id FROM queue WHERE status NOT IN ('failed') AND (sub_item_id = ? OR id IN (SELECT queue_id FROM queue_targets WHERE sub_item_id = ?)) LIMIT 1`
      )
      .get(subItemId, subItemId));
  }
  return !!(await db
    .prepare(
      "SELECT id FROM queue WHERE media_item_id = ? AND episode_id IS NULL AND sub_item_id IS NULL AND status NOT IN ('failed')"
    )
    .get(mediaItemId));
}

/** Whether a download of a whole season (not a ranged batch of it) is queued for the show already.
 * `packSeason` is the season number the new pack calls itself: an aired season a scene splits in two
 * takes a pack of each part. */
async function seasonPackQueued(mediaItemId: number, season: number, packSeason: number | null): Promise<boolean> {
  const rows = (await db
    .prepare("SELECT title FROM queue WHERE media_item_id = ? AND season_number = ? AND status NOT IN ('failed')")
    .all(mediaItemId, season)) as { title: string }[];
  return rows.some(({ title }) => {
    const parsed = parseReleaseTitle(title);
    return parsed.isFullSeason && !parsed.episodeRange && (packSeason == null || parsed.seasonNumber == null || parsed.seasonNumber === packSeason);
  });
}

/** An automatic failure entry only holds a direct (yt-dlp/RSS) grab back for `hours` — the failure
 * is often transient (a yt-dlp that needs updating, a CDN error) and there's no other release to
 * fall back to. An admin's own blocklisting (no reason, from Interactive Search, or "Remove and
 * Blocklist" in Activity) stays permanent. */
async function titlesBlocklistedWithinHours(mediaItemId: number, hours: number): Promise<Set<string>> {
  const rows = (await db
    .prepare(
      `SELECT release_title FROM blocklist WHERE media_item_id = ?
       AND (reason IS NULL OR reason = 'Removed from queue by admin' OR created_at >= ${nowOffsetHoursExpr(db, -hours)})`
    )
    .all(mediaItemId)) as { release_title: string }[];
  return new Set(rows.map((r) => r.release_title));
}

export interface ChosenResult {
  result: SearchResult;
  quality: string;
  /** The identity gate's verdict on the release (null when the gate didn't judge it: a type with
   * no quality tiers, the gate switched off, or no target name given). Recorded on the queue row
   * as match_type. */
  identity?: IdentityVerdict | null;
}

/** What grabbed a release, recorded on the queue row as grab_source. */
export type GrabSource = "auto" | "interactive" | "irc" | "retry" | "rss" | "push";

/** A target's own identity (year + external provider ids). Two uses in chooseBestResult: the
 * identity gate (releaseIdentity.ts) compares a release's title year and ids against it, and
 * matchTierFor prefers a release confirmed to be this item over an unconfirmed one among the
 * releases the gate let through. Episodic callers pass the series' identity too: the year tells a
 * remake's episode from the original's ("Charmed.2018.S01E01"), which the SxxEyy match alone can't. */
export interface TargetIdentity {
  year: number | null;
  externalIds: Record<string, string>;
}

export function targetIdentityOf(item: Pick<MediaItem, "year" | "externalIds">): TargetIdentity {
  return { year: item.year, externalIds: item.externalIds ? JSON.parse(item.externalIds) : {} };
}

/**
 * 2 = the release's own reported or title-embedded external id matches the target's; 1 = the
 * release's parsed year matches the target's; 0 = neither, or no identity was given at all
 * (episodic/collection searches, which confirm identity a different way). Used purely as an
 * additional sort key in chooseBestResult below, never to exclude a candidate — a title/year
 * mismatch is common even for the objectively correct release (a regional premiere date, an
 * indexer that mis-scraped the year), so this is a tiebreaker among already-viable candidates,
 * not a filter.
 */
export function matchTierFor(result: SearchResult, identity: TargetIdentity | null): number {
  if (!identity) return 0;
  const parsed = parseReleaseTitle(result.title);
  const candidateImdb = (result.imdbId ?? parsed.imdbId)?.toLowerCase();
  if (candidateImdb && identity.externalIds.imdb && candidateImdb === identity.externalIds.imdb.toLowerCase()) return 2;
  if (result.tmdbId && identity.externalIds.tmdb && result.tmdbId === identity.externalIds.tmdb) return 2;
  if (result.tvdbId && identity.externalIds.tvdb && String(result.tvdbId) === String(identity.externalIds.tvdb)) return 2;
  if (parsed.year != null && identity.year != null && parsed.year === identity.year) return 1;
  return 0;
}

/** What a target is called: a whole item's own title, or an album/book/issue's title under its
 * artist/author/series (`parentTitle`). */
export interface TargetName {
  title: string;
  parentTitle?: string | null;
  /** The titles of the parent's other children (a book's siblings in its author's list). A book's
   * main title ("Dune" of "Dune: Messiah") names the book only if no sibling is called that too. */
  siblingTitles?: string[];
  /** An album's release year, and the years of the artist's other albums of the same title (a reissue that
   * shares a name with a later album tells them apart only by year). */
  releaseYear?: number | null;
  sameTitledYears?: number[];
}

/** The titles of the other children of a collection item, for TargetName.siblingTitles: only a book
 * is named by the part of its title before the subtitle, so only an author's or audiobook's children
 * are read. */
export async function siblingTitlesOf(item: Pick<MediaItem, "id" | "type">, subItemId: number): Promise<string[] | undefined> {
  if (!SUBTITLE_OPTIONAL_TYPES.has(item.type)) return undefined;
  const mediaItemId = item.id;
  const rows = (await db.prepare("SELECT title FROM sub_items WHERE media_item_id = ? AND id <> ?").all(mediaItemId, subItemId)) as { title: string }[];
  return rows.map((r) => r.title);
}

/** The year of a sub-item's "2013-01-29"-style release date, or null. */
function yearOfDate(date: unknown): number | null {
  const m = String(date ?? "").match(/^(\d{4})/);
  return m ? Number(m[1]) : null;
}

/** What a sub-item's name carries beyond its title: its release year and, for an album, the years of the
 * artist's other albums that share its title. */
export async function yearFieldsOf(item: Pick<MediaItem, "id" | "type">, sub: { id: number; title: string; release_date?: string | null }): Promise<Pick<TargetName, "releaseYear" | "sameTitledYears">> {
  const releaseYear = yearOfDate(sub.release_date);
  if (item.type !== "artist") return { releaseYear };
  const rows = (await db.prepare("SELECT title, release_date FROM sub_items WHERE media_item_id = ? AND id <> ?").all(item.id, sub.id)) as { title: string; release_date: string | null }[];
  const key = (t: string) => t.trim().toLowerCase();
  const years = rows.filter((r) => key(r.title) === key(sub.title)).map((r) => yearOfDate(r.release_date)).filter((y): y is number => y != null);
  return { releaseYear, ...(years.length > 0 ? { sameTitledYears: years } : {}) };
}

/** What a season pack is judged against (seasonPacks.ts): the show, the season a release's numbering
 * calls it when the pack names none, and the show's episodes (loaded only if a pack turns up). */
export interface PackContext {
  item: Pick<MediaItem, "type" | "seriesType">;
  season: number;
  episodes: PackEpisode[] | (() => Promise<PackEpisode[]>);
}

export interface ChooseOptions {
  /** With it, a season pack among the results must pass the pack guards (every episode it covers has
   * aired and is monitored, and it fills or upgrades enough of them). Omitted = no pack guards. */
  pack?: PackContext;
  /** A season pack is judged by the pack guards alone, which count the episodes it would upgrade by the profile's
   * upgrade rules, so the minimum-rank gate (`upgradeFromRank`) does not also apply to it. Set by the season-level
   * search; a retry of a failed pack keeps the gate (the replacement must beat every file). */
  packJudgesUpgrades?: boolean;
  /** The enabled download clients: a release whose protocol none of them takes is never chosen, so
   * an NZB with no usenet client can't beat a grabbable torrent. Omitted = no protocol filter. */
  clients?: DownloadClient[];
  /** Rank of the file the target already has (-1 when its quality is unknown): only a strictly
   * higher quality is considered. Omitted/null = the target has no file. */
  upgradeFromRank?: number | null;
  /** The file the target already has and the profile's upgrade rules (upgradeRules.ts): a better quality
   * below the cutoff, a later revision of the file's own release, or a same-quality release that adds enough
   * custom-format score replaces it. Takes the place of `upgradeFromRank` when given. */
  existing?: { file: ExistingFile; profile: UpgradeProfile };
  /** What the target is called. For a type with no quality tiers, only a release naming this
   * target is considered (releaseNameMatch); for a quality-tiered type it is the title the
   * identity gate (releaseIdentity.ts) compares each release against. */
  name?: TargetName | null;
  /** Overrides the identity gate's configured mode (settings `strictReleaseIdentity[.<type>]`)
   * for this call; tests use it to exercise `enforce` and `log` without seeding settings. */
  identityMode?: IdentityMode;
  /** Indexer priorities (lower is preferred, ranked after the preferred protocol and before seeders)
   * and each indexer's minimum seeders for a torrent. */
  indexers?: (Pick<Indexer, "id" | "priority"> & { minimumSeeders?: number })[];
  /** The admin ran this search themselves (the bulk "Search selected"): the delay profile's delay
   * does not apply, as in Sonarr. Its protocol switches still do. */
  userInvoked?: boolean;
  /** Overrides quality_profiles.prefer_cutoff_quality for this call (true = never pick a quality
   * above the cutoff while one at or below it is on offer). Omitted = the profile's own setting. */
  preferCutoffQuality?: boolean;
  /** How the profile ranks the ladder (the qualities it treats as one tier and its order); read from the quality profile when omitted. */
  ranking?: ProfileRanking;
  /** An album, book or issue that has a file: the format preference of that file (nonVideoMatch.ts). Only a release a
   * format step better than it is taken, so the file is replaced by a better format and never by an equal one. */
  nonVideoUpgradeFrom?: number;
  /** The artist's discography is wanted (not an album): only a discography release naming the artist (`name`) that
   * passes judgeDiscography against these albums is taken, and the one adding the most missing albums comes first
   * among releases of the same format. */
  discography?: { albums: DiscographyAlbum[]; minWanted: number; minShare?: number; mustCover?: number; maxCovered?: number };
  /** The author's collection is wanted (not a book): only a collection naming the author (`name`) that passes judgeCollection
   * against these books is taken, and the one adding the most missing books comes first among releases of the same format. */
  collection?: { books: CollectionBook[]; minWanted: number; minShare?: number };
  /** Told of every release the call turns away, with the reason it is logged with (the first one for a release counts). */
  onRejected?: (result: SearchResult, reason: string) => void;
  /** Human-readable "media title" (plus episode/season where relevant) for this call's log lines
   * only — has no effect on matching/scoring. Omitted = log lines drop the "for ..." suffix. */
  label?: string | null;
}

/** How many season packs are scored at once when a search judges them (customFormatScoring.scoreRelease). */
export const PACK_SCORING_CONCURRENCY = 8;

/** indexers.priority's column default. */
const DEFAULT_INDEXER_PRIORITY = 25;

const TITLE_STOPWORDS = new Set(["a", "an", "the", "and", "of", "to", "in", "on", "at", "for", "by", "with"]);
// A pack names the one album/book it was found for as only one entry of many.
const MULTI_RELEASE_PACK =
  /\b(discography|discografia|anthology|box[ ._-]?set|trilogy|omnibus|collection|complete[ ._-]+(?:series|works|discography)|collected[ ._-]+works|bibliograph(?:y|ie)|gesamtausgabe|oeuvres[ ._-]+completes|obras[ ._-]+completas)\b/i;
// Comic issues ("#12 - Name") and manga chapters ("Chapter 5 — Name") as metadata titles them.
const NUMBERED_CHILD = /^\s*(?:#|issue\s*#?\s*|chapter\s*|ch\.?\s*)(\d+(?:\.\d+)?)/i;
const SEQUEL_NUMERALS = new Set(["ii", "iii", "iv", "vi", "vii", "viii", "ix"]);
const VOLUME_WORDS = new Set(["vol", "volume", "pt", "part"]);

// What a number right after a title counts: discs, bit depths, sample and bit rates, track counts,
// ordinals ("2CD", "24bit", "96kHz", "64kbps", "2LP", "(10 Tracks)", "20th Anniversary", "2nd Edition").
const MEDIUM_UNITS = new Set(["cd", "cds", "bit", "khz", "kbps", "lp", "lps", "tracks", "disc", "discs", "st", "nd", "rd", "th"]);

/** Whether the wanted title is directly followed by a later volume's marker ("Greatest Hits II",
 * "Greatest Hits Vol. 2"): that's the next volume, not the one wanted. `bareNumberIsSequel` is for
 * the types whose sequels are numbered with nothing but the digit ("Super Mario Bros. 3"); an
 * album or book has a bare number after its title for its disc count, bit depth or edition. */
function namesLaterVolume(releaseTokens: string[], wanted: string[], bareNumberIsSequel: boolean): boolean {
  for (let i = 0; i + wanted.length < releaseTokens.length; i++) {
    if (!wanted.every((t, j) => releaseTokens[i + j] === t)) continue;
    const next = releaseTokens[i + wanted.length];
    const after = releaseTokens[i + wanted.length + 1] ?? "";
    if (SEQUEL_NUMERALS.has(next)) return true;
    // "Super Mario Bros 3" when wanting "Super Mario Bros": a bare sequel number right after the
    // title is the next entry (a wanted title that itself ends in a number keeps its own).
    if (bareNumberIsSequel && /^\d{1,2}$/.test(next) && next !== "1" && !MEDIUM_UNITS.has(after) && !/^\d+$/.test(wanted[wanted.length - 1] ?? "")) return true;
    if (VOLUME_WORDS.has(next) && (SEQUEL_NUMERALS.has(after) || (/^\d{1,2}$/.test(after) && after !== "1"))) return true;
  }
  return false;
}

// Letters NFKD leaves whole, spelled the way release names write them ("Ænima" -> "Aenima").
const FOLDED_LETTERS: Record<string, string> = { æ: "ae", ø: "o", ß: "ss", œ: "oe" };

function titleTokens(text: string): string[] {
  return text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[æøßœ]/g, (c) => FOLDED_LETTERS[c])
    .replace(/['’`]/g, "")
    .split(/[^\p{L}\p{N}]+|(?<=\p{L})(?=\p{N})|(?<=\p{N})(?=\p{L})/u)
    .filter(Boolean)
    .map((t) => (/^\d+$/.test(t) ? t.replace(/^0+(?=\d)/, "") : t));
}

/** Types whose metadata titles carry a subtitle their releases usually leave off (Goodreads, iTunes
 * and Open Library book titles). A game's "Series: Subtitle" or an album's "Composer: Work" names
 * the one release apart from the rest of its series, so those always need the whole title. */
const SUBTITLE_OPTIONAL_TYPES = new Set(["author", "audiobook"]);

/** A name written the way release names spell a symbol inside a word: "P!nk" -> "Pink", "Ke$ha" -> "Kesha". */
function spelledOut(text: string): string {
  return text.replace(/(?<=\p{L})!(?=\p{L})/gu, "i").replace(/(?<=\p{L})\$(?=\p{L})/gu, "s");
}

/** A name's tokens run together, stopwords kept: "R.E.M." and "REM" are both "rem", "N.W.A" and
 * "NWA" both "nwa". */
function runTogether(text: string): string {
  return titleTokens(spelledOut(text.replace(/\([^)]*\)|\[[^\]]*\]/g, " "))).join("");
}

/** Whether `lead` (the part of a release name before its first " - ") is the artist: it carries all
 * of the artist's words, or is the artist's name written with different punctuation ("REM" for
 * "R.E.M.", "Pink" for "P!nk"), or its initials ("VA" for "Various Artists"). */
function leadNamesParent(lead: string, parent: string): boolean {
  const leadTokens = significantTitleTokens(lead);
  const parentTokens = significantTitleTokens(parent);
  if (leadTokens.length === 0 || parentTokens.length === 0) return false;
  if (parentTokens.every((t) => leadTokens.includes(t))) return true;
  const leadKey = runTogether(lead);
  if (leadKey === runTogether(parent)) return true;
  if (leadKey.length < 2 || parentTokens.length < 2) return false;
  return leadKey === parentTokens.map((t) => t[0]).join("") || leadKey === titleTokens(parent).map((t) => t[0]).join("");
}

/** The segment of a " - " separated release name that stands where the artist or author goes: the
 * first with a word in it. "1981 - Queen - Greatest Hits" leads with a year and "FLAC - Queen -
 * Greatest Hits" with a format tag, neither of which is another artist. A segment that names the
 * parent is always the lead, whatever it looks like ("311"). */
function releaseLead(releaseTitle: string, parent: string): string {
  const segments = releaseTitle.replace(/^\s*(?:\[[^\]]*\]\s*)+/, "").split(/\s+-\s+/);
  const isWord = (segment: string) => {
    const tokens = titleTokens(segment);
    return tokens.some((t) => !/^\d+$/.test(t)) && !RELEASE_FORMAT_NAMES.includes(tokens.join(""));
  };
  return segments.find((s) => isWord(s) || leadNamesParent(s, parent)) ?? "";
}

/**
 * How a release names this target rather than another release of the same artist, author or
 * series: by its whole title, only by the part before a book's subtitle, or not at all (null). A
 * type with no quality tiers is searched by free text ("Artist Album") with nothing like a
 * season/episode to match on, so the query's other hits — another album, a discography, a
 * trilogy — would otherwise be grabbed and imported as this one.
 */
function releaseNameMatch(releaseTitle: string, name: TargetName, mediaType: string): "whole" | "main" | null {
  // "ABBA - Greatest Hits" names another artist's album of the same name: a music release that
  // leads with an artist-like segment before " - " has to name this artist (or the album itself)
  // there. Books and ROMs are left alone: their releases lead with authors, series or nothing.
  // Underscores and en/em dashes stand for the spaces and hyphen of "ABBA - Greatest Hits" too.
  const separated = releaseTitle.replace(/_/g, " ").replace(/[–—]/g, "-");
  if ((mediaType === "artist" || mediaType === "audiobook" || mediaType === "author") && name.parentTitle && / - /.test(separated)) {
    const lead = releaseLead(separated, name.parentTitle);
    const leadTokens = significantTitleTokens(lead);
    const wantedTokens = significantTitleTokens(name.title);
    const namesTitle =
      wantedTokens.length > 0 &&
      (wantedTokens.every((t) => leadTokens.includes(t)) ||
        // An audiobook's title carries a subtitle its releases leave off: "Sapiens - Yuval Noah Harari [M4B]".
        (SUBTITLE_OPTIONAL_TYPES.has(mediaType) && leadTokens.every((t) => wantedTokens.includes(t))));
    // A book's release may lead with its series ("Mistborn - The Well of Ascension - Brandon Sanderson") or its
    // narrator ("Ray Porter - Project Hail Mary (Andy Weir)"): the author stands somewhere else in the name.
    const leadsWithSeries = SUBTITLE_OPTIONAL_TYPES.has(mediaType) && leadTokens.length > 0 && leadTokens.every((t) => seriesTokensOf(name.title).includes(t));
    const parentTokens = significantTitleTokens(name.parentTitle);
    const nameTokens = titleTokens(separated);
    // The author's initials may be run together, left off or spelled out ("Ursula Le Guin" for "Ursula K. Le
    // Guin"): every word of the name longer than an initial has to be there.
    const authorWords = parentTokens.filter((t) => t.length > 1);
    const namesAuthorElsewhere =
      SUBTITLE_OPTIONAL_TYPES.has(mediaType) && authorWords.length > 0 && authorWords.every((t) => nameTokens.includes(t));
    if (leadTokens.length > 0 && !leadNamesParent(lead, name.parentTitle) && !namesTitle && !leadsWithSeries && !namesAuthorElsewhere) return null;
  }
  const verdict = releaseNamesTarget(releaseTitle, name, mediaType)
    ? "whole"
    : SUBTITLE_OPTIONAL_TYPES.has(mediaType) &&
      !NUMBERED_CHILD.test(name.title) &&
      !(MULTI_RELEASE_PACK.test(releaseTitle) && !MULTI_RELEASE_PACK.test(`${name.parentTitle ?? ""} ${name.title}`)) &&
      namesMainTitle(releaseTitle, name)
    ? "main"
    : null;
  if (verdict && mediaType === "comic" && !comicVolumeAgrees(releaseTitle, name)) return null;
  // The title has to stand on its own in the name, not merely occur in it (nonVideoMatch.ts).
  if (!verdict) return verdict;
  const refusal = nonVideoRejection(releaseTitle, name, mediaType);
  if (refusal) log.info(`[scheduler] rejected "${releaseTitle}": ${refusal}`);
  return refusal ? null : verdict;
}

/**
 * Whether a release names the wanted album, book, comic issue or ROM, and if not why (interactive search shows it).
 * The same two tests an automatic search applies: the looser containment one, then the stricter "stands on its own".
 */
export function releaseNameVerdict(releaseTitle: string, name: TargetName, mediaType: string): { ok: boolean; reason: string | null } {
  if (releaseNameMatch(releaseTitle, name, mediaType) !== null) return { ok: true, reason: null };
  return { ok: false, reason: nonVideoRejection(releaseTitle, name, mediaType) ?? `its title does not match "${name.title}"` };
}

/** The words of the series a book's title names in its bracket ("(Mistborn, #2)" -> mistborn). */
function seriesTokensOf(title: string): string[] {
  const m = title.match(/\(([^)]*?)(?:,?\s*#?\d+[\d.]*)?\)/);
  return m ? significantTitleTokens(m[1]) : [];
}

/**
 * Whether a comic release belongs to the volume the series name gives ("Batman (2016)"). Another
 * volume of the series has an issue of the same number: a release dated before the volume began is
 * the former volume's, and one dated long after the issue can have come out is a later volume's. A
 * release with no year, or a series name with none, cannot be told apart this way.
 */
function comicVolumeAgrees(releaseTitle: string, name: TargetName): boolean {
  const volume = name.parentTitle ? volumeYearOf(name.parentTitle) : null;
  if (volume == null) return true;
  const years = Array.from(releaseTitle.matchAll(/(?<!\d)(?:19|20)\d{2}(?!\d)/g), (m) => Number(m[0]));
  if (years.length === 0) return true;
  const latest = volume + 2 + Math.ceil((childNumberOf(name.title) ?? 12) / 6);
  return years.some((year) => year >= volume && year <= latest);
}

function releaseNamesTarget(releaseTitle: string, name: TargetName, mediaType: string): boolean {
  if (MULTI_RELEASE_PACK.test(releaseTitle) && !MULTI_RELEASE_PACK.test(`${name.parentTitle ?? ""} ${name.title}`)) return false;
  const releaseTokens = titleTokens(releaseTitle);
  const counts = new Map<string, number>();
  for (const t of releaseTokens) counts.set(t, (counts.get(t) ?? 0) + 1);
  const parent = name.parentTitle ? significantTitleTokens(name.parentTitle) : [];
  const numbered = name.title.match(NUMBERED_CHILD);
  // An issue or chapter release carries the series and the number, rarely the issue's own name.
  const wanted = numbered ? [...parent, ...titleTokens(numbered[1])] : significantTitleTokens(name.title);
  // A title of symbols alone ("÷") has no words to look for: the release has to carry the symbols
  // themselves, or any other release of the artist's ("+", "x") would do.
  if (wanted.length === 0) return namesSymbolTitle(releaseTitle, name.title, parent) && parent.every((t) => counts.has(t));
  // A self-titled album ("Metallica - Metallica") names the artist and then the album.
  const selfTitled = !numbered && parent.length > 0 && wanted.every((t) => parent.includes(t));
  const needed = new Map<string, number>();
  for (const t of selfTitled ? [...wanted, ...parent] : wanted) needed.set(t, (needed.get(t) ?? 0) + 1);
  if (!Array.from(needed).every(([t, n]) => (counts.get(t) ?? 0) >= n)) return false;
  return !!numbered || !namesLaterVolume(releaseTokens.filter((t) => !TITLE_STOPWORDS.has(t)), wanted, MEDIA_TYPES[mediaType]?.shape === "single");
}

/**
 * Whether the release names a title of symbols alone ("÷", "+", "-"), standing on their own either
 * first or right after the artist and its separator ("Ed Sheeran - - (Subtract)"). Anywhere else the
 * same characters may be that separator ("Ed Sheeran - ÷") or part of a tag ("[FLAC+CUE]").
 */
// NFKC keeps typographic lookalikes apart; a metadata source may spell "x" as "×" or "-" as "−".
const SYMBOL_LOOKALIKES: Record<string, string> = { "×": "x", "−": "-", "–": "-", "—": "-", "‐": "-", "‑": "-" };
function foldSymbols(text: string): string {
  return text.normalize("NFKC").replace(/[×−–—‐‑]/g, (c) => SYMBOL_LOOKALIKES[c] ?? c);
}

function namesSymbolTitle(releaseTitle: string, title: string, parent: string[]): boolean {
  const symbols = foldSymbols(title.replace(/\([^)]*\)|\[[^\]]*\]/g, " ").trim() || title.trim()).replace(/\s+/g, " ").toLowerCase();
  if (!symbols) return false;
  const standsFirst = (text: string) => text.startsWith(symbols) && /^(?:$|[\s()[\]{}])/.test(text.slice(symbols.length));
  const whole = foldSymbols(releaseTitle).toLowerCase().replace(/_/g, " ").replace(/\s+/g, " ").trim();
  if (standsFirst(whole)) return true;
  // "[FLAC] Ed Sheeran - ÷": tags ahead of the name.
  const release = whole.replace(/^(?:[[(][^\])]*[\])]\s*)+/, "");
  if (standsFirst(release)) return true;
  if (parent.length === 0) return false;
  let named = 0;
  let artistEnd = 0;
  for (const word of release.matchAll(/\S+/g)) {
    if (named === parent.length) break;
    const tokens = titleTokens(word[0]).filter((t) => !TITLE_STOPWORDS.has(t));
    // A stopword the artist's name is written with ("The Beatles") may come first too.
    if (tokens.length === 0 ? !/[\p{L}\p{N}]/u.test(word[0]) : !tokens.every((t, j) => parent[named + j] === t)) break;
    named += tokens.length;
    artistEnd = (word.index ?? 0) + word[0].length;
  }
  return named === parent.length && standsFirst(release.slice(artistEnd).replace(/^\s*(?:[-–—:]\s+)?/, ""));
}

/** A title's words, less stopwords and bracketed annotations ("(Deluxe Edition)", "(Mistborn, #1)",
 * "(2012)"), which vary from release to release. */
function significantTitleTokens(text: string): string[] {
  return titleTokens(text.replace(/\([^)]*\)|\[[^\]]*\]/g, " ").trim() || text).filter((t) => !TITLE_STOPWORDS.has(t));
}

const RELEASE_BRACKET = "(";
const RELEASE_YEAR = /^(?:1[89]|20)\d\d$/;
const RELEASE_FORMAT_NAMES = ["epub", "mobi", "azw3", "azw", "pdf", "cbz", "cbr", "flac", "alac", "mp3", "m4b", "m4a", "aac", "ogg", "opus"];
const RELEASE_FORMAT_TAGS = RELEASE_FORMAT_NAMES.map((tag) => titleTokens(tag).filter((t) => !TITLE_STOPWORDS.has(t)));

/** A name's initials run together, the way release names often write them: "jrr" of "J.R.R.
 * Tolkien", "rf" of "R.F. Kuang". */
function joinedInitials(text: string): string[] {
  const joined: string[] = [];
  let run = "";
  for (const t of [...titleTokens(text), ""]) {
    if (t.length === 1 && /\p{L}/u.test(t)) {
      run += t;
      continue;
    }
    if (run.length > 1) joined.push(run);
    run = "";
  }
  return joined;
}

/**
 * Whether the release names the part of a book's title before its subtitle ("Sapiens" of "Sapiens: A
 * Brief History of Humankind"), which book releases usually leave off. Only when nothing but the
 * author, a year, a bracket or a format tag stands on either side of it: "Mistborn - The Well of
 * Ascension" names another subtitle, and "The Annotated Hobbit" or "Secret History of Mistborn"
 * another book, not the one wanted.
 */
function namesMainTitle(releaseTitle: string, name: TargetName): boolean {
  const parts = name.title.replace(/\([^)]*\)|\[[^\]]*\]/g, " ").split(/\s*:\s*|\s+[-–—]\s+/);
  if (parts.length < 2) return false;
  const main = significantTitleTokens(parts[0]);
  if (main.length === 0) return false;
  // Another book of the author that is called "Dune", or that starts "Dune: ...", is as much what a
  // release of "Dune" names as this one is: the main title alone cannot say which.
  const sameMain = (title: string) => {
    const tokens = significantTitleTokens(title.replace(/\([^)]*\)|\[[^\]]*\]/g, " ").split(/\s*:\s*|\s+[-–—]\s+/)[0]);
    return tokens.length === main.length && tokens.every((t, i) => t === main[i]);
  };
  if (name.siblingTitles?.some(sameMain)) return false;
  const author = name.parentTitle ? [...significantTitleTokens(name.parentTitle), ...joinedInitials(name.parentTitle)] : [];
  const tokens = releaseTitle
    .split(/[()[\]{}]/)
    .flatMap((segment, i) => (i === 0 ? titleTokens(segment) : [RELEASE_BRACKET, ...titleTokens(segment)]))
    .filter((t) => !TITLE_STOPWORDS.has(t));
  const startsWith = (at: number, seq: string[]) => seq.every((t, j) => tokens[at + j] === t);
  /** How many tokens at `at` are the author, a year, a bracket or a format tag (0 for none). */
  const besideTitle = (at: number): number => {
    const t = tokens[at];
    if (t === RELEASE_BRACKET || RELEASE_YEAR.test(t) || author.includes(t)) return 1;
    return RELEASE_FORMAT_TAGS.find((tag) => startsWith(at, tag))?.length ?? 0;
  };
  for (let i = 0; i + main.length <= tokens.length; i++) {
    if (!startsWith(i, main)) continue;
    // "James Clear - Atomic Habits", "Harari, Yuval Noah - Sapiens", "Tolkien, JRR - The Hobbit",
    // "Yuval Noah Harari - 2015 - Sapiens", "[Tolkien] The Hobbit".
    let before = 0;
    for (let n = besideTitle(0); before < i && n > 0 && before + n <= i; n = besideTitle(before)) before += n;
    if (before !== i) continue;
    // "Atomic Habits - James Clear", "Atomic Habits by James Clear", "Sapiens (2014) [EPUB]".
    let next = i + main.length;
    while (next < tokens.length && author.includes(tokens[next])) next++;
    if (next === tokens.length || besideTitle(next) > 0) return true;
  }
  return false;
}

/** Whether a quality profile caps its pick at the cutoff (quality_profiles.prefer_cutoff_quality, on by
 * default and for a call with no profile). */
async function preferCutoffQualityFor(qualityProfileId: number | null): Promise<boolean> {
  if (!qualityProfileId) return true;
  const row = (await db.prepare("SELECT prefer_cutoff_quality FROM quality_profiles WHERE id = ?").get(qualityProfileId)) as
    | { prefer_cutoff_quality: number | boolean | null }
    | undefined;
  return row?.prefer_cutoff_quality == null ? true : !!Number(row.prefer_cutoff_quality);
}

/** Quality tiers in the order the profile prefers them: pickBestAllowedQuality's choice first,
 * then its choice among what's left, and so on. */
function tierPreference(qualities: string[], allowedQualities: string[], cutoff: string, capAtCutoff: boolean, ranking: ProfileRanking = GLOBAL_RANKING): string[] {
  const remaining = Array.from(new Set(qualities));
  const order: string[] = [];
  while (remaining.length > 0) {
    const next =
      allowedQualities.length > 0
        ? pickBestAllowedQuality(remaining, allowedQualities, cutoff, capAtCutoff, ranking)
        : [...remaining].sort((a, b) => groupedRank(b, ranking) - groupedRank(a, ranking))[0];
    if (!next) break;
    order.push(next);
    // A group is one tier: its other members are not a tier of their own.
    for (let i = remaining.length - 1; i >= 0; i--) if (sameQualityGroup(remaining[i], next, ranking)) remaining.splice(i, 1);
  }
  return order;
}

/**
 * Picks the best result for a target: prefers matching episode/season, drops every release that
 * is rejected (blocklist, delay profile, protocol, size bounds, allowed qualities, release
 * profiles, minimum custom format score — Sonarr/Radarr's gate) and only then picks the quality
 * tier, ranking within it by custom-format score, then seeders; a torrent with no seeders at all is
 * a last resort. Types with no quality tiers (see
 * usesQualityTiers) skip the tier step entirely and rank every surviving release that names the
 * target (options.name) together.
 */
export async function chooseBestResult(
  results: SearchResult[],
  allowedQualities: string[],
  cutoff: string,
  qualityProfileId: number | null,
  minFormatScore: number,
  target: ReleaseTarget | null,
  blocklisted: Set<string>,
  mediaType: string,
  delayProfile: DelayProfile | null = null,
  identity: TargetIdentity | null = null,
  mediaItemId: number | null = null,
  options: ChooseOptions = {}
): Promise<ChosenResult | null> {
  const { clients, upgradeFromRank = null, name: wantedName = null, label = null, existing = null } = options;
  // The edition a provider adds to a title ("Thriller - Remastered") is not in the plain album's releases (N26).
  const name =
    wantedName && (mediaType === "artist" || mediaType === "author" || mediaType === "audiobook") ? { ...wantedName, title: editionlessTitle(wantedName.title) } : wantedName;
  // Every release turned away is logged with its reason, and handed to the caller that asked to hear them (the RSS sync keeps
  // them for its list of recent releases). The first reason a release gets is the one kept.
  const noteRejected = (r: SearchResult, reason: string) => {
    log.info(`[scheduler] rejected "${r.title}": ${reason}`);
    options.onRejected?.(r, reason);
  };
  const revisionMode = propersMode();
  // Same-quality releases that could still replace the file by their custom-format score, which is only known
  // once they are scored.
  const needsScore = new Set<SearchResult>();
  const targetSuffix = target
    ? "airDate" in target
      ? ` (${target.airDate})`
      : ` S${String(target.season).padStart(2, "0")}E${String(target.episode).padStart(2, "0")}`
    : "";
  const forLabel = label ? ` for "${label}${targetSuffix}"` : "";
  const tiered = usesQualityTiers(mediaType);
  if (!tiered) {
    if (upgradeFromRank !== null || existing) return null;
    allowedQualities = [];
    cutoff = "";
  }
  const preferCutoffQuality = options.preferCutoffQuality ?? (await preferCutoffQualityFor(qualityProfileId));
  // Names TheXEM gives a season of the show (a cour's own title): a release counted from 1 under one is that season's.
  const aliasSeasons = tiered && mediaItemId != null ? await aliasSeasonsFor(mediaItemId) : new Map<string, number>();
  const aliasSeasonCounts = aliasSeasons.size > 0 && mediaItemId != null ? await seasonEpisodeCounts(mediaItemId) : undefined;
  const ranking = options.ranking ?? (tiered ? await rankingForProfile(qualityProfileId) : GLOBAL_RANKING);
  // The profile's wanted language (Radarr): a release named in another language is not taken.
  const wantedLanguage =
    tiered && qualityProfileId
      ? (((await db.prepare("SELECT language FROM quality_profiles WHERE id = ?").get(qualityProfileId)) as { language: string | null } | undefined)?.language ?? null)
      : null;
  // The rank of what is on disk, as the profile reads it (a group ranks as its best member).
  const upgradeFromGroupRank = upgradeFromRank === null ? null : groupRankOfRank(upgradeFromRank, ranking);

  const minimumSeedersById = new Map((options.indexers ?? []).map((i) => [i.id, i.minimumSeeders ?? 0]));
  // A download client scoped to tags takes only titles carrying one of them: a release no allowed client can take is not a candidate.
  const titleTags = clients && mediaItemId != null ? await tagIdsForMediaItem(mediaItemId) : undefined;
  // Free space on the item's root folder, read once per call: a release that would not fit is not worth downloading.
  const freeBytes = freeSpaceCheckEnabled() ? await freeBytesForItem(mediaItemId) : null;
  const reserveBytes = freeSpaceReserveBytes();
  // Throttlearr's pre-flight (junk names, size floor), null while it is off or for media without qualities.
  const preflight = await preflightContextFor(mediaItemId, mediaType);

  // Radarr/Sonarr-style per-release rejection reasons — each filter below is unchanged logic,
  // just with a log.info added on the reject path so a search's container-log trail shows why
  // every candidate that didn't make it was dropped, not just the final survivor count.
  const withParsed = results
    .filter((r) => {
      if (isBlockedRelease(blocklisted, r)) {
        noteRejected(r, `blocklisted`);
        return false;
      }
      return true;
    })
    .filter((r) => {
      if (clients && pickClientForProtocol(clients, r.protocol, { itemTags: titleTags }) === null) {
        noteRejected(r, `no configured download client handles its protocol (${r.protocol})`);
        return false;
      }
      return true;
    })
    .map((r) => ({ result: r, parsed: applyAliasSeason(parseReleaseTitle(r.title), aliasSeasons, aliasSeasonCounts), size: knownReleaseSize(r.size) }))
    .filter(({ result, parsed }) => {
      if (parsed.rejected) {
        noteRejected(result, `its name is a hash, so there is no title to check it against`);
        return false;
      }
      return true;
    })
    .filter(({ result, parsed, size }) => {
      // Packs of several seasons, parts of a season, extras, disc images, samples and (films)
      // hard-coded subtitles: refused before any quality or title decision, as Sonarr/Radarr do.
      const rejection = releaseRejection(parsed, { title: result.title, size }, mediaType);
      if (rejection) {
        noteRejected(result, `${rejection.reason}`);
        return false;
      }
      return true;
    })
    .filter(({ result, parsed, size }) => {
      // A release that can never end in a usable import is skipped here, and the next best one is tried.
      const refused = preflight ? preflightRejection(preflight, result, parsed, size) : null;
      if (refused) {
        noteRejected(result, refused.reason);
        return false;
      }
      return true;
    })
    .filter(({ result, size }) => {
      const reason = availabilityRejection(result, minimumSeedersById) ?? freeSpaceReason(size, freeBytes, reserveBytes);
      if (reason) noteRejected(result, `${reason}`);
      return !reason;
    });

  const episodeFiltered = !target
    ? withParsed
    : "airDate" in target
    ? withParsed.filter(({ result, parsed }) => {
        const ok = releaseMatchesAirDate(parsed, target.airDate) || (target.season != null && target.episode != null && releaseMatchesEpisode(parsed, target.season, target.episode));
        if (!ok) noteRejected(result, `doesn't match the target air date (${target.airDate})`);
        return ok;
      })
    : withParsed.filter(({ result, parsed }) => {
        const ok = releaseMatchesEpisode(parsed, target.season, target.episode, target.sceneSeason, target.sceneEpisode, target.absoluteEpisode, target.sceneIndex);
        if (!ok) {
          noteRejected(
            result,
            `doesn't match the target episode (S${String(target.season).padStart(2, "0")}E${String(target.episode).padStart(2, "0")})`
          );
        }
        return ok;
      });

  // A season pack is no good for what is wanted of its season unless it passes the pack guards.
  let packFiltered = episodeFiltered;
  const packContext = options.pack;
  if (packContext && episodeFiltered.some(({ parsed }) => parsed.isFullSeason)) {
    const episodes = typeof packContext.episodes === "function" ? await packContext.episodes() : packContext.episodes;
    const settings = packSettings();
    // Whether the pack upgrades an episode's file is the profile's upgrade rules applied to that file's own
    // release, as for a single episode: a later revision (PROPER, REPACK, v2) and a score gain count too.
    const upgradeProfile = upgradeProfileOf(await getQualityProfile(qualityProfileId));
    packFiltered = [];
    // The pack's own score matters only while a format cutoff is set (otherwise no score rule can apply). Each pack is
    // scored on its own, so many are scored at once (a few at a time: scoring is several queries) and the verdicts
    // below are given in the order of the results, as before.
    const packEntries = episodeFiltered.filter((entry) => entry.parsed.isFullSeason);
    const packScores =
      upgradeProfile.cutoffFormatScore > 0
        ? await mapLimit(packEntries, PACK_SCORING_CONCURRENCY, async ({ result, size }) =>
            (await scoreRelease(result.title, size, qualityProfileId, mediaType, indexerInfoOf(result), mediaItemId, result.indexerId ?? null)).totalScore
          )
        : [];
    const packScoreOf = new Map(packEntries.map((entry, i) => [entry, packScores[i] as number | undefined]));
    for (const entry of episodeFiltered) {
      const { result, parsed } = entry;
      if (!parsed.isFullSeason) {
        packFiltered.push(entry);
        continue;
      }
      const packScore = packScoreOf.get(entry);
      const verdict = judgeSeasonPack({
        parsed,
        season: parsed.seasonNumber ?? packContext.season,
        episodes,
        item: packContext.item,
        packQuality: parsed.quality,
        cutoff,
        ranking,
        settings,
        upgrade: { profile: upgradeProfile, mode: revisionMode, packTitle: result.title, packScore },
      });
      if (!verdict.ok) noteRejected(result, `${verdict.reason}`);
      else packFiltered.push(entry);
    }
  }

  // Identity gate for quality-tiered types (Sonarr/Radarr reject a release that doesn't name the
  // series/movie before any quality decision). `log` computes and logs the verdict without
  // rejecting, so a type can run that way for a while and the log shows what `enforce` would drop.
  const identityMode: IdentityMode = tiered && name ? options.identityMode ?? identityModeFor(mediaType) : "off";
  const identityTarget =
    name && identityMode !== "off"
      ? {
          type: mediaType,
          title: name.title,
          year: identity?.year ?? null,
          externalIds: identity?.externalIds ?? {},
          // The item's alternate titles (releaseAliases.ts): a release named "Shingeki.no.Kyojin"
          // names "Attack on Titan".
          aliases: mediaItemId != null ? await aliasTitlesFor(mediaItemId) : [],
          // Where it was made and whether another item shares its title: a scene region tag or a
          // missing year only names this item when that is not in doubt.
          ...(mediaItemId != null ? await identityContextFor(mediaItemId) : {}),
        }
      : null;
  const verdicts = new Map<SearchResult, IdentityVerdict>();
  if (tiered && withParsed.length > 0) {
    // How often indexers report an id with their results decides how much an id-based match can
    // carry (see the plan's decision 8); one line per search, by indexer.
    const perIndexer = new Map<string, { withId: number; total: number }>();
    for (const { result } of withParsed) {
      const tally = perIndexer.get(result.indexerName) ?? { withId: 0, total: 0 };
      tally.total++;
      if (result.imdbId || result.tmdbId) tally.withId++;
      perIndexer.set(result.indexerName, tally);
    }
    const withId = Array.from(perIndexer.values()).reduce((n, t) => n + t.withId, 0);
    const breakdown = Array.from(perIndexer, ([indexer, t]) => `${indexer} ${t.withId}/${t.total}`).join(", ");
    log.info(`[scheduler] ${withId} of ${withParsed.length} result(s)${forLabel} carried an indexer-reported imdb/tmdb id (${breakdown})`);
  }

  const allowed = new Set(allowedQualities);
  // With size limits written per minute, a release is judged by its size per minute of the video it holds.
  const runtimeContext = await runtimeContextFor(mediaItemId, mediaType);
  const runtimeOf = (parsed: Parameters<typeof releaseRuntimeMinutes>[0]) => (runtimeContext ? releaseRuntimeMinutes(parsed, runtimeContext) : null);
  const namesMainTitleOnly = new Set<SearchResult>();
  const discographyVerdicts = new Map<SearchResult, DiscographyVerdict>();
  const collectionVerdicts = new Map<SearchResult, CollectionVerdict>();
  const relevant = packFiltered.filter(({ result, parsed, size }) => {
    if (!tiered) {
      if (options.collection) {
        if (!parsed.collection) {
          noteRejected(result, `it is not a collection`);
          return false;
        }
        const verdict = judgeCollection(result.title, name?.title ?? "", options.collection.books, {
          minWanted: options.collection.minWanted,
          minShare: options.collection.minShare,
          isUnreleased: isNotYetReleased,
          mediaType,
        });
        if (!verdict.ok) {
          noteRejected(result, `${verdict.reason}`);
          return false;
        }
        collectionVerdicts.set(result, verdict);
        return true;
      }
      if (options.discography) {
        if (!parsed.discography) {
          noteRejected(result, `it is not a discography`);
          return false;
        }
        if (!name || !releaseNamesArtist(result.title, name.title)) {
          noteRejected(result, `it is not a discography of "${name?.title ?? "the artist"}"`);
          return false;
        }
        const verdict = judgeDiscography(result.title, options.discography.albums, {
          minWanted: options.discography.minWanted,
          minShare: options.discography.minShare,
          mustCover: options.discography.mustCover,
          maxCovered: options.discography.maxCovered,
          isUnreleased: isNotYetReleased,
        });
        if (!verdict.ok) {
          noteRejected(result, `${verdict.reason}`);
          return false;
        }
        discographyVerdicts.set(result, verdict);
        return true;
      }
      if (!name) return true;
      const match = releaseNameMatch(result.title, name, mediaType);
      if (match === "main") namesMainTitleOnly.add(result);
      if (match === null) noteRejected(result, `title doesn't match "${name.title}"`);
      if (match !== null && options.nonVideoUpgradeFrom != null && nonVideoPreference(result.title, mediaType) < options.nonVideoUpgradeFrom + FORMAT_UPGRADE_STEP) {
        noteRejected(result, `its format is no better than the file's`);
        return false;
      }
      return match !== null;
    }
    if (identityMode !== "off" && identityTarget) {
      const verdict = releaseIdentifiesTarget(result, parsed, identityTarget);
      verdicts.set(result, verdict);
      if (!verdict.ok) {
        if (identityMode === "enforce") {
          noteRejected(result, `${verdict.detail}`);
          return false;
        }
        log.info(`[scheduler] identity gate (log-only) would reject "${result.title}": ${verdict.detail}`);
      } else if (verdict.matchType === "id" && identityMode === "enforce" && preflight?.settings.preflight.strictIdentity) {
        // Throttlearr: the indexer's id is not taken for proof. Judged by its name alone, the release must still name the item.
        const byName = releaseIdentifiesTarget({ title: result.title }, parsed, identityTarget);
        if (!byName.ok) {
          noteRejected(result, `the indexer's id matches, but the name does not (ids are not trusted here): ${byName.detail}`);
          return false;
        }
      }
    }
    if (allowed.size > 0 && !allowed.has(parsed.quality)) {
      noteRejected(result, `quality "${parsed.quality}" isn't allowed by this quality profile`);
      return false;
    }
    if (existing) {
      const verdict = judgeUpgrade(existing.profile, revisionMode, existing.file, { quality: parsed.quality, title: result.title });
      if (verdict === "no") {
        noteRejected(result, `it isn't an upgrade over what's already on disk`);
        return false;
      }
      if (verdict === "needs-score") needsScore.add(result);
    } else if (!(options.packJudgesUpgrades && parsed.isFullSeason) && upgradeFromGroupRank !== null && groupedRank(parsed.quality, ranking) <= upgradeFromGroupRank) {
      noteRejected(result, `quality "${parsed.quality}" isn't an upgrade over what's already on disk`);
      return false;
    }
    // Drop releases whose size doesn't fit their claimed quality's configured size range — usually
    // a mislabeled or fake release (e.g. a 200MB file claiming to be 1080p).
    if (!sizeWithinQualityBounds(parsed.quality, size, runtimeOf(parsed))) {
      noteRejected(result, `size doesn't fit this quality's configured size range`);
      return false;
    }
    const wrongLanguage = languageRejection(wantedLanguage, parsed.languages);
    if (wrongLanguage) {
      noteRejected(result, `${wrongLanguage}`);
      return false;
    }
    return true;
  });
  if (relevant.length === 0) {
    log.info(`[scheduler] no eligible releases among ${results.length} result(s)${forLabel}`);
    return null;
  }

  // The delay profile judges the releases that are otherwise fit to grab, so the oldest of them
  // shows whether the wait for a better one has run out (see applyDelayProfile).
  const delay = await applyDelayProfile(
    relevant,
    delayProfile,
    { cutoff, allowedQualities, ranking, preferCutoffQuality, userInvoked: !!options.userInvoked },
    ({ parsed }) => parsed.quality,
    async ({ result, size }) => {
      const scored = await scoreRelease(result.title, size, qualityProfileId, mediaType, indexerInfoOf(result), mediaItemId, result.indexerId ?? null);
      return !scored.rejected && scored.totalScore >= minFormatScore;
    }
  );
  // A held release scoring at or above the profile's bypass score is not held after all.
  if (delayProfile?.bypassIfAboveFormatScore && delay.held.length > 0) {
    for (const held of [...delay.held]) {
      const { totalScore, rejected } = await scoreRelease(
        held.result.title,
        held.size,
        qualityProfileId,
        mediaType,
        indexerInfoOf(held.result),
        mediaItemId,
        held.result.indexerId ?? null
      );
      if (!rejected && totalScore >= delayProfile.minimumBypassFormatScore) {
        delay.held.splice(delay.held.indexOf(held), 1);
        delay.kept.push(held);
      }
    }
  }
  for (const { result } of delay.disabled) {
    noteRejected(result, `its protocol (${result.protocol}) is turned off in the delay profile`);
  }
  for (const { result } of delay.held) {
    noteRejected(result, `not yet eligible under the configured delay profile`);
  }
  if (delay.kept.length === 0) {
    log.info(`[scheduler] no eligible releases among ${results.length} result(s)${forLabel}`);
    return null;
  }
  const eligible = delay.kept;

  // The tier comes from releases that survived every rejection: picked first, one oversized or
  // must-not-matched release at the top tier left nothing to grab even with the next tier on offer.
  // Tiers are scored best first, stopping at the first with a survivor — scoring a release costs
  // several queries, and auto-search runs this for every missing target.
  // A torrent nobody seeds sits at 0% until the stalled cleanup gives up on it, holding its target
  // all that time, so it's only taken when no other release survives at any tier. A book release
  // naming only the title before its subtitle may be another book of that name ("Mistborn" the
  // trilogy), so it comes after every release naming the whole title.
  const unseeded = (c: { result: SearchResult }) => c.result.protocol === "torrent" && c.result.seeders === 0;
  const pools = [false, true].flatMap((mainOnly) => {
    const named = eligible.filter((c) => namesMainTitleOnly.has(c.result) === mainOnly);
    return [named.filter((c) => !unseeded(c)), named.filter(unseeded)];
  });
  let candidates: {
    result: SearchResult;
    size: number | null;
    quality: string;
    revision: ReturnType<typeof parseReleaseTitle>["revision"];
    runtime: number | null;
    matchTier: number;
    totalScore: number;
  }[] = [];
  for (const pool of pools) {
    const tiers: (string | null)[] = tiered ? tierPreference(pool.map((c) => c.parsed.quality), allowedQualities, cutoff, preferCutoffQuality, ranking) : [null];
    for (const tier of tiers) {
      const inTier = tier === null ? pool : pool.filter((c) => sameQualityGroup(c.parsed.quality, tier, ranking));
      candidates = (
        await Promise.all(
          inTier.map(async ({ result, parsed, size }) => ({
            result,
            size,
            quality: parsed.quality,
            revision: parsed.revision,
            runtime: runtimeOf(parsed),
            matchTier: matchTierFor(result, identity),
            ...(await scoreRelease(
              result.title,
              size,
              qualityProfileId,
              mediaType,
              indexerInfoOf(result),
              mediaItemId,
              result.indexerId ?? null
            )),
          }))
        )
      )
        .filter((c) => c.totalScore >= (tiered ? minFormatScore : 0) && !c.rejected)
        // A same-quality release is an upgrade by its score only when it adds enough to the file's.
        .filter(
          (c) =>
            !existing ||
            !needsScore.has(c.result) ||
            judgeUpgrade(existing.profile, revisionMode, existing.file, { quality: c.quality, title: c.result.title, score: c.totalScore }) === "yes"
        );
      if (candidates.length > 0) break;
    }
    if (candidates.length > 0) break;
  }
  if (candidates.length === 0) {
    for (const { result } of eligible) {
      options.onRejected?.(result, "its custom-format score is under the profile's minimum, a release profile refused it, or it adds too little over the file");
    }
    log.info(`[scheduler] ${eligible.length} eligible release(s)${forLabel}, but none met the minimum format score`);
    return null;
  }

  // getGroupReputation is now async (DB-backed) — a .sort() comparator can't await, so reputation
  // for every distinct release group in play is precomputed into a plain Map first, and the
  // comparator does a synchronous lookup against it.
  const releaseGroups = new Set(candidates.map((c) => parseReleaseTitle(c.result.title).releaseGroup));
  const reputationByGroup = new Map<string | null, number>(
    await Promise.all(Array.from(releaseGroups).map(async (g) => [g, await getGroupReputation(g)] as const))
  );

  // After the format score and the identity tier, as in Sonarr/Radarr's DownloadDecisionComparer: the
  // delay profile's preferred protocol, the admin's indexer priority (lower first), then peers of a
  // torrent against another torrent (log10 buckets; a usenet result has none to compare) and the age
  // of an NZB against another NZB. Types with no quality tier take the raw seeder count and then the
  // newer release, as before. Last come the release group's record and the size: the one closest to
  // the quality's preferred size, else the larger.
  const priorityById = new Map((options.indexers ?? []).map((i) => [i.id, i.priority]));
  const priorityOf = (c: { result: SearchResult }) => priorityById.get(c.result.indexerId ?? -1) ?? DEFAULT_INDEXER_PRIORITY;
  const preferredProtocol = delayProfile?.preferredProtocol ?? "none";
  const publishedAt = (c: { result: SearchResult }) => {
    const at = !tiered && c.result.publishDate ? Date.parse(c.result.publishDate) : NaN;
    return Number.isFinite(at) ? at : 0;
  };
  const bothTorrents = (a: SearchResult, b: SearchResult) => a.protocol === "torrent" && b.protocol === "torrent";
  const now = Date.now();

  candidates.sort(
    (a, b) =>
      // Within one quality the later revision comes first (Sonarr: quality, revision, format score), unless
      // the admin asked for revisions to be ignored.
      (revisionMode === "doNotPrefer" || !a.revision || !b.revision ? 0 : compareRevisions(b.revision, a.revision)) ||
      b.totalScore - a.totalScore ||
      b.matchTier - a.matchTier ||
      // Types with no quality tiers: the lossless rip, the common ebook format or the right ROM region first.
      (tiered ? 0 : nonVideoPreference(b.result.title, mediaType) - nonVideoPreference(a.result.title, mediaType)) ||
      protocolPreferenceKey(preferredProtocol, b.result.protocol) - protocolPreferenceKey(preferredProtocol, a.result.protocol) ||
      priorityOf(a) - priorityOf(b) ||
      protocolGroup(a.result.protocol) - protocolGroup(b.result.protocol) ||
      (tiered
        ? comparePeers(a.result, b.result) || compareUsenetAge(a.result, b.result, now)
        : bothTorrents(a.result, b.result)
        ? (b.result.seeders ?? 0) - (a.result.seeders ?? 0)
        : 0) ||
      // A discography: the one that adds more missing albums. Lidarr compares album count after quality, protocol,
      // priority and peers, so the admin's own choices come first.
      (discographyVerdicts.get(b.result)?.wanted.length ?? 0) - (discographyVerdicts.get(a.result)?.wanted.length ?? 0) ||
      // The same for a collection: the one that adds more missing books.
      (collectionVerdicts.get(b.result)?.wanted.length ?? 0) - (collectionVerdicts.get(a.result)?.wanted.length ?? 0) ||
      publishedAt(b) - publishedAt(a) ||
      (reputationByGroup.get(parseReleaseTitle(b.result.title).releaseGroup) ?? 0.5) -
        (reputationByGroup.get(parseReleaseTitle(a.result.title).releaseGroup) ?? 0.5) ||
      preferredSizeDistance(a.quality, a.size, a.runtime) - preferredSizeDistance(b.quality, b.size, b.runtime) ||
      (tiered ? largerIsBetterKey(b.size) - largerIsBetterKey(a.size) : 0)
  );
  const winner = candidates[0];
  if (winner) {
    log.info(`[scheduler] picked "${winner.result.title}" (${winner.quality}, score ${winner.totalScore})${forLabel}`);
  }
  if (!winner) return null;
  const verdict = verdicts.get(winner.result);
  return { result: winner.result, quality: winner.quality, ...(verdict ? { identity: verdict } : {}) };
}

/**
 * Whether a sub-item's release date ("2026-11-04", "2026-11", "2026") is still ahead of `now`. A year or a month
 * alone is ahead only once the whole year or month is. An unreadable or missing date is not ahead.
 */
export function isNotYetReleased(releaseDate: string | null | undefined, now: Date = new Date()): boolean {
  const m = String(releaseDate ?? "").trim().match(/^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?/);
  if (!m) return false;
  const today = now.toISOString().slice(0, 10);
  if (m[3]) return `${m[1]}-${m[2]}-${m[3]}` > today;
  if (m[2]) return `${m[1]}-${m[2]}` > today.slice(0, 7);
  return m[1] > today.slice(0, 4);
}

/** The download client refused the release itself (a dead .torrent link, an offline slskd peer)
 * before anything was downloaded, so trying another release can't download the target twice. */
export class ReleaseRefusedError extends Error {}

/** The admin sent a release that is already in the queue for the same target. */
export class DuplicateGrabError extends Error {
  constructor(title: string) {
    super(`"${title}" is already in the queue for this item.`);
  }
}

/** The download client itself failed — unreachable, timed out, or refusing AoNarr's credentials — so
 * every other release sent to it would fail the same way. */
export class DownloadClientUnavailableError extends Error {
  constructor(readonly client: DownloadClient, cause: unknown) {
    super(`Download client "${client.name}" is unavailable: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

const CLIENT_NETWORK_ERRNOS = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN"]);
/** Clients whose addDownload fetches a non-magnet release URL itself before handing it on: a network
 * failure there may be the indexer's rather than the client's. */
const FETCHES_RELEASE_URL_TYPES = new Set(["realdebrid", "alldebrid", "torbox", "blackhole"]);

function isClientLevelError(client: DownloadClient, downloadUrl: string, err: unknown): boolean {
  // An in-process client's "network" is the source it downloads from.
  if (DIRECT_CLIENT_TYPES.has(client.type)) return false;
  const message = err instanceof Error ? err.message : String(err);
  // The release file itself couldn't be fetched: that's the indexer answering, not the client.
  if (/^Failed to (?:resolve download URL|fetch release)/i.test(message)) return false;
  // A release URL quoted in the message ("...download?apikey=...") says nothing about the client's login.
  const withoutUrls = message.replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|magnet:\?)\S*/gi, " ");
  if (/\bHTTP 40[13]\b|authenticat|\blog ?in\b|\bapi ?(?:key|token)\b|unauthori[sz]ed/i.test(withoutUrls)) return true;
  if (FETCHES_RELEASE_URL_TYPES.has(client.type) && !downloadUrl.startsWith("magnet:")) return false;
  let e: any = err;
  for (let depth = 0; e && depth < 5; depth++, e = e.cause) {
    if (e.name === "AbortError" || e.name === "TimeoutError") return true;
    if (typeof e.code === "string" && CLIENT_NETWORK_ERRNOS.has(e.code)) return true;
    if (e.name === "TypeError" && e.message === "fetch failed") return true;
  }
  return false;
}

/** Leaves a client that failed at the client level out of the rest of a search pass, rather than
 * trying it again (each a connect timeout) for every remaining target. True when `err` was such a
 * failure. */
export function noteUnavailableClient(err: unknown, unavailable: Map<number, string>): boolean {
  if (!(err instanceof DownloadClientUnavailableError)) return false;
  if (!unavailable.has(err.client.id)) {
    // The client's own message can quote the release link it was given, and it is kept for the answers that name the failure.
    const said = redactLinks(err.message);
    unavailable.set(err.client.id, said);
    log.warn(`[scheduler] ${said}; no more grabs go to it this pass`);
  }
  return true;
}

// Grabs for one media item run one at a time. Episode searches run concurrently, and a bulk search
// can hold several episodes of one season: each grab re-checks coverage under this chain, so a
// season pack chosen for several sibling episodes at once is sent only once.
const grabChains = new Map<number, Promise<unknown>>();

function serializeForItem<T>(mediaItemId: number, fn: () => Promise<T>): Promise<T> {
  const run = (grabChains.get(mediaItemId) ?? Promise.resolve()).then(fn);
  const settled = run.catch(() => undefined);
  grabChains.set(mediaItemId, settled);
  void settled.then(() => {
    if (grabChains.get(mediaItemId) === settled) grabChains.delete(mediaItemId);
  });
  return run;
}

/** The seed goal for a torrent from this indexer: the indexer's own ratio and time where it set them, the global goal for the rest. */
export async function seedGoalFor(indexerId: number | null | undefined): Promise<SeedGoal | null> {
  let ratio = parseFloat(getSetting("torrentSeedRatioGoal") ?? "") || null;
  const hours = parseFloat(getSetting("torrentSeedTimeGoalHours") ?? "") || null;
  let minutes = hours !== null ? hours * 60 : null;
  if (indexerId) {
    const row = (await db.prepare("SELECT seed_ratio, seed_time_minutes FROM indexers WHERE id = ?").get(indexerId)) as
      | { seed_ratio: number | null; seed_time_minutes: number | null }
      | undefined;
    if (row?.seed_ratio != null) ratio = Number(row.seed_ratio) || null;
    if (row?.seed_time_minutes != null) minutes = Number(row.seed_time_minutes) || null;
  }
  return ratio === null && minutes === null ? null : { ratio, minutes };
}

/** What `sendToClient` needs to add one release to a download client. */
export interface ClientSend {
  downloadUrl: string;
  title: string;
  protocol: SearchResult["protocol"];
  indexerId: number | null | undefined;
  /** The client category for this release. A function so a lookup that throws is reported like any other add failure. */
  category: string | null | (() => string | null);
  /** Throttlearr's look inside an NZB the client adapter has fetched (see throttlearr/preflight.ts). */
  inspectNzb?: (nzb: Buffer) => string | null;
  /** An admin asked for this send by name ("Release now"): the client's back-off after a recent failure does not stop it. */
  ignoreBackoff?: boolean;
}

/**
 * Adds one release to a download client and returns the client's download id. The one place a grab reaches a
 * client: `grab()` calls it at once, and the Throttlearr release worker calls it for a grab it held back. A
 * client that is down or backed off throws DownloadClientUnavailableError (the release is not at fault); any
 * other refusal throws ReleaseRefusedError.
 */
export async function sendToClient(client: DownloadClient, send: ClientSend, source: GrabSource = "auto"): Promise<string> {
  const adapter = getDownloadClientAdapter(client.type);
  // Grabs for one title run one after another here, so a client that failed while this one waited is not asked again at
  // full cost (a hand-picked release is always tried).
  if (source !== "interactive" && !send.ignoreBackoff && isClientBackedOff(client.id)) {
    throw new DownloadClientUnavailableError(client, new Error("it is being left alone after failing a moment ago"));
  }
  try {
    // A torrent client is told the seed goal that applies (its indexer's, else the global one) when it is added.
    const seedGoal = send.protocol === "torrent" ? await seedGoalFor(send.indexerId) : null;
    const category = typeof send.category === "function" ? send.category() : send.category;
    const addOptions: AddOptions = {};
    if (seedGoal) addOptions.seedGoal = seedGoal;
    if (send.inspectNzb) addOptions.inspectNzb = send.inspectNzb;
    const { downloadId } = Object.keys(addOptions).length > 0
      ? await adapter.addDownload(client, send.downloadUrl, category, send.title, send.protocol, addOptions)
      : await adapter.addDownload(client, send.downloadUrl, category, send.title, send.protocol);
    await recordClientSuccess(client.id);
    recordAdd(client.id);
    return downloadId;
  } catch (err) {
    if (isClientLevelError(client, send.downloadUrl, err)) throw new DownloadClientUnavailableError(client, err);
    throw new ReleaseRefusedError(err instanceof Error ? err.message : String(err));
  }
}

/** Sends a release to the client and records it. Resolves false without sending anything when a
 * queued download already covers the target, and false without a second queue row when the client
 * answers with a download another active row already tracks (qBittorrent drops a duplicate add). */
export async function grab(
  client: DownloadClient,
  mediaItem: MediaItem,
  episodeId: number | null,
  subItemId: number | null,
  chosen: ChosenResult,
  retryCount = 0,
  seasonNumber: number | null = null,
  source: GrabSource = "auto",
  /** `allowCovered`: the admin chose this release by hand, so a queued download that already covers the
   * target does not stop it (the other checks do).
   *
   * `minOpen`, `minShare` and `judgedCovered` (with `targetSubItemIds`): the bar an automatic discography or collection was judged
   * by. The targets were chosen before a search and some may have got a download since; what is left once those are dropped must
   * still reach the bar, or the release (a 40-album discography, a 300-book collection) is not sent for the one or two that remain.
   * `judgedCovered` is how many titles the release covers: `minShare` is a share of that. */
  options: { allowCovered?: boolean; refuseSameRelease?: boolean; forced?: boolean; targetSubItemIds?: number[]; minOpen?: number; minShare?: number; judgedCovered?: number } = {}
): Promise<boolean> {
  return serializeForItem(mediaItem.id, async () => {
    const { result: best, quality } = chosen;
    // A discography is for several albums at once: it has no album of its own on the queue row, and is
    // recorded against each of the albums it was grabbed for.
    const targetSubItemIds = Array.from(new Set(options.targetSubItemIds ?? []));
    if (targetSubItemIds.length > 0 && (episodeId || subItemId)) {
      throw new Error("A release for several albums is not also for one of them");
    }
    // The same release already on its way for this target: checked here, inside the per-item chain, so two
    // clicks that arrive together cannot both pass it before either has been recorded.
    if (options.refuseSameRelease) {
      const same = await db
        .prepare(
          `SELECT id FROM queue WHERE media_item_id = ? AND title = ? AND status IN ('queued', 'downloading', 'completed')
           AND COALESCE(episode_id, 0) = ? AND COALESCE(sub_item_id, 0) = ? LIMIT 1`
        )
        .get(mediaItem.id, best.title, episodeId ?? 0, subItemId ?? 0);
      if (same) throw new DuplicateGrabError(best.title);
    }
    let targets = targetSubItemIds;
    if (targets.length > 0) {
      // An album with a download on its way is not downloaded a second time, whoever picked the release: judged here, inside
      // the per-item chain, because the albums were chosen before a search and a grab of one of them may have come in since.
      const open: number[] = [];
      for (const id of targets) if (!(await isAlreadyQueued(mediaItem.id, null, id))) open.push(id);
      if (open.length === 0) {
        log.info(`[scheduler] not grabbing "${best.title}" for "${mediaItem.title}": a queued download already covers every album it is for`);
        return false;
      }
      if (open.length < targetSubItemIds.length) {
        const shortOf =
          options.minOpen !== undefined && open.length < options.minOpen
            ? `at least ${options.minOpen}`
            : options.minShare && options.judgedCovered && open.length < Math.ceil(options.judgedCovered * options.minShare)
            ? `${Math.round(options.minShare * 100)}% of the ${options.judgedCovered} it covers`
            : null;
        if (shortOf) {
          log.info(`[scheduler] not grabbing "${best.title}" for "${mediaItem.title}": a queued download took ${targetSubItemIds.length - open.length} of the ${targetSubItemIds.length} it was chosen for, and the ${open.length} left are under ${shortOf}`);
          return false;
        }
      }
      targets = open;
    } else if (!options.allowCovered && (episodeId || subItemId || seasonNumber == null) && (await isAlreadyQueued(mediaItem.id, episodeId, subItemId))) {
      log.info(`[scheduler] not grabbing "${best.title}" for "${mediaItem.title}": a queued download already covers it`);
      return false;
    }
    // A pack for a whole season is sent once: the search and the RSS sync can reach the same one in the same minute.
    if (!episodeId && !subItemId && seasonNumber != null && source !== "interactive" && (await seasonPackQueued(mediaItem.id, seasonNumber, parseReleaseTitle(best.title).seasonNumber ?? null))) {
      log.info(`[scheduler] not grabbing "${best.title}" for "${mediaItem.title}": a pack for season ${seasonNumber} is already queued`);
      return false;
    }
    // A season pack grabbed for one episode covers the rest of its season too — recording the season
    // is what lets isAlreadyQueued see that, rather than the same pack being grabbed once per episode.
    let packSeason = seasonNumber;
    const parsedBest = parseReleaseTitle(best.title);
    if (episodeId && packSeason == null && parsedBest.isFullSeason) {
      const ep = (await db.prepare("SELECT season_number FROM episodes WHERE id = ?").get(episodeId)) as { season_number: number } | undefined;
      // A scene-numbered pack of another season ("Show.S02" for TVDB S01E13) doesn't cover this one.
      if (ep && (parsedBest.seasonNumber == null || parsedBest.seasonNumber === ep.season_number)) packSeason = ep.season_number;
    }
    // queue.size is BIGINT: Postgres rejects NaN or a fraction (from an indexer's odd size field)
    // after the client has already accepted the download, leaving it untracked.
    const size = Number.isFinite(best.size) ? Math.round(best.size) : null;
    // Throttlearr: a limited client decides and places one grab at a time, so two grabs cannot both see the same free slot.
    const gate = getThrottlearrSettings();
    // A hand-picked grab that skips the hold has no decision to make under the lock, so it does not wait behind a release pass.
    const placed = await withClientGate(clientIsGated(gate, client.id) && !bypassesHold(gate, source, !!options.forced) ? client.id : null, async () => {
      let heldReason: string | null = null;
      let priorityClass: PriorityClass = "backlog";
      if (gate.enabled) {
        // A client without limits is not measured; a client that does not answer is counted from AoNarr's own rows.
        const limited = clientIsGated(gate, client.id);
        // An episode by its own air date; a season pack by the latest episode of the season it covers.
        const airDate = episodeId
          ? (((await db.prepare("SELECT air_date FROM episodes WHERE id = ?").get(episodeId)) as { air_date: string | null } | undefined)?.air_date ?? null)
          : packSeason != null
          ? (((await db.prepare("SELECT MAX(air_date) AS air_date FROM episodes WHERE media_item_id = ? AND season_number = ?").get(mediaItem.id, packSeason)) as { air_date: string | null } | undefined)?.air_date ?? null)
          : null;
        priorityClass = classifyGrab({ type: mediaItem.type, episodeId, seasonNumber: packSeason, airDate });
        const measured = limited ? await measureClientState(client, limitsFor(gate, client.id), { strict: false }) : null;
        const verdict = evaluateHold({
          settings: gate,
          client,
          source,
          forced: !!options.forced,
          state: measured?.state ?? { active: 0, bytesLeft: null, addsLastHour: 0, freeBytes: null, titleActive: new Map() },
          heldAhead: limited ? await heldCount(client.id) : 0,
          candidate: { mediaItemId: mediaItem.id, size, priorityClass },
          now: new Date(),
        });
        if (verdict.hold && gate.dryRun) {
          log.info(`[throttlearr] dry run: would hold "${best.title}" for "${mediaItem.title}": ${verdict.reason}`);
        } else if (verdict.hold) {
          heldReason = verdict.reason ?? "Waiting for room in the download client";
        }
      }

      let downloadId: string | null = null;
      let gatePayload: string | null = null;
      if (heldReason === null) {
        downloadId = await sendToClient(
          client,
          {
            downloadUrl: best.downloadUrl,
            title: best.title,
            protocol: best.protocol,
            indexerId: best.indexerId,
            category: () => categoryForType(client, mediaItem.type),
            // A hand-picked release is looked at too, but only the user can say it is wrong: its NZB is not refused.
            inspectNzb: source === "interactive" ? undefined : await nzbInspectorFor(gate, best, mediaItem.id, mediaItem.type),
          },
          source
        );
        const tracked = await db
          .prepare("SELECT id FROM queue WHERE download_client_id = ? AND download_id = ? AND status NOT IN ('failed')")
          .get(client.id, downloadId);
        if (tracked) {
          log.info(`[scheduler] "${best.title}" is already being downloaded by "${client.name}" for another queue entry`);
          return { kind: "tracked" as const };
        }
      } else {
        const payload: HeldPayload = {
          v: 1,
          release: best,
          category: categoryForType(client, mediaItem.type),
          quality,
          source,
          forced: !!options.forced,
          releaseGroup: parsedBest.releaseGroup ?? null,
          history: targets.length > 0 ? { episodeId: null, subItemId: null, seasonNumber: null } : { episodeId, subItemId, seasonNumber: packSeason },
          targetSubItemIds: targets,
          priorityClass,
        };
        gatePayload = JSON.stringify(payload);
      }

      const grabFacts = { source, quality, client: { id: client.id, name: client.name }, forced: options.forced, releaseGroup: parsedBest.releaseGroup, downloadId: downloadId ?? "" };
      // The row, the albums it is for and the history are written together: the client already has the download, and
      // a row with some of its albums, or none, would be a download nothing tracks properly. A held grab writes a `held`
      // history row now and its `grabbed` row when it is sent.
      await db.transaction(async () => {
        const inserted = await db
          .prepare(
            `INSERT INTO queue (media_item_id, episode_id, sub_item_id, season_number, title, indexer_id, download_client_id, download_id, size, quality, status, retry_count, match_type, grab_source, protocol, publish_date, info_hash, gate_state, gate_held_at, gate_reason, gate_payload, gate_priority)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            mediaItem.id,
            episodeId,
            subItemId,
            packSeason,
            best.title,
            best.indexerId,
            client.id,
            downloadId,
            size,
            quality,
            retryCount,
            chosen.identity?.matchType ?? null,
            source,
            best.protocol,
            best.publishDate ?? null,
            best.infoHash ?? null,
            heldReason === null ? null : "held",
            heldReason === null ? null : gateTimestamp(),
            heldReason,
            gatePayload,
            heldReason === null ? 0 : priorityFor(priorityClass, gate.priority)
          );
        const queueId = Number(inserted.lastInsertRowid);
        if (targets.length > 0) {
          for (const id of targets) {
            await db.prepare("INSERT INTO queue_targets (queue_id, sub_item_id) VALUES (?, ?)").run(queueId, id);
            if (heldReason === null) await recordGrabbed(mediaItem.id, { episodeId: null, subItemId: id, seasonNumber: null }, best, grabFacts);
            else await recordHeld(mediaItem.id, { episodeId: null, subItemId: id, seasonNumber: null }, best, { ...grabFacts, heldReason });
          }
        } else if (heldReason === null) {
          await recordGrabbed(mediaItem.id, { episodeId, subItemId, seasonNumber: packSeason }, best, grabFacts);
        } else {
          await recordHeld(mediaItem.id, { episodeId, subItemId, seasonNumber: packSeason }, best, { ...grabFacts, heldReason });
        }
      });
      return heldReason === null ? { kind: "sent" as const, downloadId: downloadId! } : { kind: "held" as const, reason: heldReason };
    });
    if (placed.kind === "tracked") return false;
    if (placed.kind === "held") {
      notifyQueueChanged();
      log.info(`[throttlearr] held "${best.title}" for "${mediaItem.title}": ${placed.reason}`);
      return true;
    }
    const downloadId = placed.downloadId;

    // A manual grab answers at once; waiting for a webhook that never answers held the response (and every other
    // grab for the item) for the notification timeout.
    // What the Sonarr/Radarr-shaped webhook body and the connections' tag filters need to know about this grab.
    const grabContext = {
      mediaItemId: mediaItem.id,
      episodeIds: episodeId ? [episodeId] : undefined,
      release: { title: best.title, indexer: best.indexerName, size, quality, releaseGroup: parsedBest.releaseGroup, protocol: best.protocol },
      downloadClient: { name: client.name, type: client.type, downloadId },
    };
    // A discography (or an author's collection) is one grab for many albums (books): one notification that says how many, never one per child.
    const group = COLLECTION_ITEM_TYPES.has(mediaItem.type) ? { label: "Collection", noun: "book" } : { label: "Discography", noun: "album" };
    const notifiedTitle = targets.length > 0 ? `${mediaItem.title} - ${group.label}: ${targets.length} ${group.noun}${targets.length === 1 ? "" : "s"}` : mediaItem.title;
    if (source === "interactive") {
      void Promise.resolve()
        .then(() => notifyGrabbed(notifiedTitle, best.title, grabContext))
        .catch((e) => log.warn("[scheduler] notification failed:", e.message));
    } else {
      await notifyGrabbed(notifiedTitle, best.title, grabContext);
    }
    notifyQueueChanged();
    log.info(`[scheduler] grabbed "${best.title}" for "${mediaItem.title}"`);
    return true;
  });
}

/** Debrid client types whose provider can genuinely handle more than one release protocol — right
 * now just TorBox, which caches both torrents and Usenet (Real-Debrid/AllDebrid only ever do
 * torrents, so they're never worth gating on their own downloadTypes). */
const MULTI_PROTOCOL_DEBRID_TYPES = new Set(["torbox"]);

/** A grabbed release only works with a download client that speaks its protocol — picking
 * `clients[0]` blindly (the old behavior) breaks the moment more than one client type is
 * configured, which is now common since http/ytdlp clients coexist with qBittorrent/SABnzbd.
 * A client whose provider handles more than one protocol (see MULTI_PROTOCOL_DEBRID_TYPES) is only
 * considered a match when its own `downloadTypes` setting includes this protocol — unconfigured
 * (null) keeps the historical torrent-only default so existing setups are unaffected until an
 * admin opts a client into Usenet from Settings -> Download Clients. */
export function pickClientForProtocol(
  clients: DownloadClient[],
  protocol: SearchResult["protocol"],
  /** `clientId`: the client the release's indexer is set to use. `itemTags`: the tags of the title it is for. */
  prefer: { clientId?: number | null; itemTags?: number[]; ignoreBackoff?: boolean; rotate?: boolean } = {}
): DownloadClient | null {
  const typesForProtocol: Record<string, string[]> = {
    torrent: ["qbittorrent", "transmission", "deluge", "realdebrid", "alldebrid", "torbox", "blackhole"],
    usenet: ["sabnzbd", "nzbget", "torbox", "blackhole"],
    http: ["http"],
    slskd: ["slskd"],
  };
  const preferred = typesForProtocol[protocol] ?? [];
  const matching = clients.filter((c) => {
    if (!preferred.includes(c.type)) return false;
    if (MULTI_PROTOCOL_DEBRID_TYPES.has(c.type)) return (c.downloadTypes ?? ["torrent"]).includes(protocol);
    return true;
  });
  // Ranked by the preference order above, then by id — never by list order, which comes from an
  // unordered SELECT that Postgres reshuffles after any UPDATE, moving grabs to another client.
  // The priority the admin set comes first (1 to 50, lower is preferred); clients of equal priority keep the order above.
  matching.sort((a, b) => (a.priority ?? 1) - (b.priority ?? 1) || preferred.indexOf(a.type) - preferred.indexOf(b.type) || a.id - b.id);
  // A client that failed lately is left alone until its wait is over (clientStatus.ts).
  const live = prefer.ignoreBackoff ? matching : matching.filter((c) => !isClientBackedOff(c.id));
  // The client the indexer names is the one used, when it can take this protocol.
  const named = prefer.clientId != null ? live.find((c) => c.id === prefer.clientId) : undefined;
  if (named) return named;
  // A client scoped to tags takes only titles carrying one of them, and wins over an unscoped client for those; an unscoped client takes the rest.
  if (prefer.itemTags) {
    const scoped = live.filter((c) => (c.tagIds?.length ?? 0) > 0);
    const forTitle = firstOrRotated(scoped.filter((c) => scopeAllows(c.tagIds, prefer.itemTags!)), protocol, !!prefer.rotate);
    if (forTitle) return forTitle;
    const unscoped = live.filter((c) => (c.tagIds?.length ?? 0) === 0);
    return firstOrRotated(unscoped, protocol, !!prefer.rotate);
  }
  return firstOrRotated(live, protocol, !!prefer.rotate);
}

/** Where the last grab went among clients of one priority and type (in memory: a restart starts the rotation over). */
const roundRobinCursor = new Map<string, number>();

/**
 * The first of `list` (already ranked), or, when `rotate` is on and several clients share the first one's priority and
 * type, the next of them in turn, so two qBittorrents set to the same priority share the grabs as Sonarr's clients of
 * equal priority do. The type order stays a preference: a client of another type with the same priority is not
 * mixed in. Only the grab itself rotates; checks that ask "is there a client for this release" do not use it up.
 */
function firstOrRotated(list: DownloadClient[], protocol: SearchResult["protocol"], rotate: boolean): DownloadClient | null {
  if (list.length === 0) return null;
  const head = list[0];
  if (!rotate) return head;
  const run = list.filter((c) => (c.priority ?? 1) === (head.priority ?? 1) && c.type === head.type);
  if (run.length < 2) return head;
  // The clients in the run are part of the key: tag-scoped and unscoped groups of the same priority and type each keep their own turn.
  const key = `${protocol}:${head.priority ?? 1}:${head.type}:${run.map((c) => c.id).join(",")}`;
  const at = roundRobinCursor.get(key) ?? 0;
  roundRobinCursor.set(key, at + 1);
  return run[at % run.length];
}

/** Clients that download in-process — a yt-dlp child process or a plain HTTP fetch per grab,
 * started the moment it's grabbed. */
const DIRECT_CLIENT_TYPES = new Set(["ytdlp", "http"]);
/** A channel or podcast with hundreds of missing uploads would otherwise start hundreds of yt-dlp
 * processes / HTTP downloads in a single pass. */
const MAX_ACTIVE_DIRECT_DOWNLOADS = 3;

export interface DirectDownloadBudget {
  readonly available: boolean;
  /** `clients`, minus the in-process ones once the budget is spent. */
  usableClients(): DownloadClient[];
  consume(client: DownloadClient): void;
  /**
   * Synchronously checks and reserves one slot for `client` — a single check-and-decrement with no
   * `await` in between, the same way reserveSearchSlot (see runAutoSearch) guards the per-cycle
   * cap. Always true, reserving nothing, for a client whose type isn't direct-download at all,
   * since no budget applies to it; otherwise true (and one slot spent) only while a slot is free.
   * Where a plain `available` read followed by a later `consume()` can race — several of one media
   * item's own leaf candidates run concurrently (see forEachCandidateAcrossItemsSequentially) and
   * can all read `available` before any of them has awaited far enough to call `consume` — this
   * can't, since the check and the decrement happen in the same synchronous step.
   */
  reserve(client: DownloadClient): boolean;
  /** Gives back a slot `reserve` took but that turned out unused — the grab it guarded wasn't
   * actually sent (already covered by a concurrent sibling, refused, or the client threw). No-op
   * for a client whose type isn't direct-download. */
  release(client: DownloadClient): void;
}

export async function directDownloadBudget(clients: DownloadClient[]): Promise<DirectDownloadBudget> {
  let running = 0;
  for (const client of clients.filter((c) => DIRECT_CLIENT_TYPES.has(c.type))) {
    const ids = (
      (await db
        .prepare("SELECT download_id FROM queue WHERE download_client_id = ? AND status IN ('queued', 'downloading') AND download_id IS NOT NULL")
        .all(client.id)) as { download_id: string }[]
    ).map((r) => r.download_id);
    if (ids.length === 0) continue;
    // Asked of the adapter rather than counted from rows: a job lost to a restart isn't running.
    try {
      const statuses = await getDownloadClientAdapter(client.type).getStatus(client, ids);
      running += statuses.filter((s) => s.status === "downloading").length;
    } catch {
      running += ids.length;
    }
  }
  let free = MAX_ACTIVE_DIRECT_DOWNLOADS - running;
  return {
    get available() {
      return free > 0;
    },
    usableClients: () => (free > 0 ? clients : clients.filter((c) => !DIRECT_CLIENT_TYPES.has(c.type))),
    consume(client) {
      if (DIRECT_CLIENT_TYPES.has(client.type)) free--;
    },
    reserve(client) {
      if (!DIRECT_CLIENT_TYPES.has(client.type)) return true;
      if (free <= 0) return false;
      free--;
      return true;
    },
    release(client) {
      if (DIRECT_CLIENT_TYPES.has(client.type)) free++;
    },
  };
}

/** Online Videos with a stored YouTube id and podcast episodes with a stored RSS enclosure aren't on
 * any indexer: they're downloaded straight from that source by an in-process client. */
function directSourceFor(item: MediaItem, sub: any): { clientType: "ytdlp" | "http"; chosen: ChosenResult } | null {
  if (!isDirectSource(item.type, sub.external_provider ?? null, sub.external_id ?? null)) return null;
  const source =
    item.type === "video"
      ? { clientType: "ytdlp" as const, indexerName: "yt-dlp", downloadUrl: `https://www.youtube.com/watch?v=${sub.external_id}` }
      : { clientType: "http" as const, indexerName: "rss", downloadUrl: String(sub.external_id) };
  return {
    clientType: source.clientType,
    chosen: {
      result: {
        indexerId: null,
        indexerName: source.indexerName,
        title: sub.title,
        size: 0,
        seeders: null,
        leechers: null,
        publishDate: null,
        downloadUrl: source.downloadUrl,
        protocol: "http",
        category: null,
      },
      quality: "",
    },
  };
}

const MAX_RELEASES_TRIED = 3;

/**
 * Chooses the best release and grabs it through a client that speaks its protocol. A release the
 * client refuses is set aside and the next-best one tried, a few at most: otherwise the same dead
 * release wins, and fails, on every pass and its target is never downloaded. Resolves null when
 * nothing was chosen; rethrows the refusal when every release tried was refused.
 */
export async function grabBestRelease(
  results: SearchResult[],
  clients: DownloadClient[],
  choose: (results: SearchResult[]) => Promise<ChosenResult | null>,
  send: (client: DownloadClient, chosen: ChosenResult) => Promise<boolean>,
  /** The title grabbed for and the indexers searched: the client is chosen by the indexer's own client and by the title's tags. */
  scope?: { itemId: number; indexers?: Pick<Indexer, "id" | "downloadClientId">[] }
): Promise<{ chosen: ChosenResult; client: DownloadClient; grabbed: boolean } | null> {
  let remaining = results;
  let refusal: ReleaseRefusedError | null = null;
  const itemTags = scope ? await tagIdsForMediaItem(scope.itemId) : [];
  attempts: for (let attempt = 0; attempt < MAX_RELEASES_TRIED; attempt++) {
    const chosen = await choose(remaining);
    const indexerClient = scope?.indexers?.find((i) => i.id === chosen?.result.indexerId)?.downloadClientId ?? null;
    if (!chosen) break;
    // Clients that were unreachable for this release: the next client of the protocol is tried at once (Sonarr's
    // failover), and only when none is left does the failure go to the caller.
    const unreachable = new Set<number>();
    let lastUnavailable: DownloadClientUnavailableError | null = null;
    for (;;) {
      const client = pickClientForProtocol(clients.filter((c) => !unreachable.has(c.id)), chosen.result.protocol, { clientId: indexerClient, itemTags, rotate: true });
      if (!client) {
        if (lastUnavailable) throw lastUnavailable;
        // No client may take this protocol for this title (every one is scoped to other tags): the other protocols are still worth a try.
        const left = remaining.filter((r) => r.protocol !== chosen.result.protocol);
        if (left.length === remaining.length || left.length === 0) break attempts;
        remaining = left;
        continue attempts;
      }
      try {
        return { chosen, client, grabbed: await send(client, chosen) };
      } catch (err) {
        if (err instanceof DownloadClientUnavailableError) {
          unreachable.add(client.id);
          lastUnavailable = err;
          await recordClientFailure(client.id, err.message).catch(() => undefined);
          continue;
        }
        if (!(err instanceof ReleaseRefusedError)) throw err;
        refusal = err;
        // The client's message can quote the release's link, which may carry an indexer key or a tracker passkey.
        log.warn(`[scheduler] "${client.name}" refused "${chosen.result.title}":`, redactLinks(err.message));
        remaining = remaining.filter((r) => r.downloadUrl !== chosen.result.downloadUrl);
        continue attempts;
      }
    }
  }
  if (refusal) throw refusal;
  return null;
}

/** Why a search grabbed nothing, for bulk-search results and retry notifications. */
export function whyNothingGrabbed(
  results: SearchResult[],
  clients: DownloadClient[],
  usableClients: DownloadClient[],
  upgradeFrom: string | null | undefined,
  unavailable: Map<number, string> = new Map(),
  /** The tags of the title the search was for: a client scoped to other tags does not count as a client for it. */
  itemTags?: number[]
): string {
  if (results.length > 0 && results.every((r) => !pickClientForProtocol(clients, r.protocol, { ignoreBackoff: true }))) {
    const protocols = Array.from(new Set(results.map((r) => `"${r.protocol}"`)));
    return `No ${protocols.join("/")} download client configured`;
  }
  // A client exists for the protocol, but every one is scoped to tags this title does not carry.
  if (itemTags && results.length > 0 && results.every((r) => !pickClientForProtocol(clients, r.protocol, { ignoreBackoff: true, itemTags }))) {
    return "No download client takes this title's tags";
  }
  // A client that failed lately and is being left alone (clientStatus.ts) is why nothing could be sent.
  const waiting = clients.filter((c) => clientBackoffUntil(c.id) !== null);
  if (waiting.length > 0 && results.length > 0 && results.every((r) => !pickClientForProtocol(clients, r.protocol, { itemTags }))) {
    const until = Math.min(...waiting.map((c) => clientBackoffUntil(c.id)!));
    return `Download client "${waiting[0].name}" failed and is being left alone until ${new Date(until).toISOString().slice(11, 16)} UTC`;
  }
  const reachable = clients.filter((c) => !unavailable.has(c.id));
  if (results.length > 0 && results.every((r) => !pickClientForProtocol(reachable, r.protocol, { itemTags }))) {
    return Array.from(unavailable.values()).join("; ");
  }
  if (results.length > 0 && results.every((r) => !pickClientForProtocol(usableClients, r.protocol, { itemTags }))) {
    return `${MAX_ACTIVE_DIRECT_DOWNLOADS} direct downloads are already running; search again once they finish`;
  }
  if (upgradeFrom !== undefined) return `No release found that's an upgrade over ${upgradeFrom || "the existing file"}`;
  return "No matching results";
}

/** The quality of the file a target already has: undefined when it has none, null when that
 * file's quality is unknown. */
export async function existingFileQuality(item: MediaItem, episodeId: number | null, subItemId: number | null): Promise<string | null | undefined> {
  const row = (
    episodeId
      ? await db.prepare("SELECT has_file, quality FROM episodes WHERE id = ?").get(episodeId)
      : subItemId
      ? await db.prepare("SELECT has_file, quality FROM sub_items WHERE id = ?").get(subItemId)
      : { has_file: item.hasFile, quality: item.quality }
  ) as { has_file: number | boolean | null; quality: string | null } | undefined;
  return row && Number(row.has_file) ? row.quality ?? null : undefined;
}

/** existingFileQuality for a season-level grab: importing a pack replaces the file of every episode
 * it covers (the whole season, or just `episodeNumbers`), so the best quality among those files is
 * the one it has to beat. */
async function seasonFileQuality(mediaItemId: number, seasonNumber: number, episodeNumbers: number[] | null, ranking?: ProfileRanking): Promise<string | null | undefined> {
  const rows = (await db
    .prepare("SELECT episode_number, quality FROM episodes WHERE media_item_id = ? AND season_number = ? AND has_file = 1")
    .all(mediaItemId, seasonNumber)) as { episode_number: number; quality: string | null }[];
  const covered = episodeNumbers ? rows.filter((r) => episodeNumbers.includes(Number(r.episode_number))) : rows;
  if (covered.length === 0) return undefined;
  return covered.reduce<string | null>((best, r) => (groupedRank(r.quality, ranking) > groupedRank(best, ranking) ? r.quality : best), null);
}

/** Parses "HH:MM" into minutes-since-midnight and checks whether the current local time falls
 * inside [start, end) — handles the common overnight case (e.g. 22:00–06:00) by treating
 * start > end as wrapping past midnight. Returns null (caller decides the fallback) if the window
 * is unparseable or zero-width. */
export function isWithinTimeWindow(start: string, end: string): boolean | null {
  const toMinutes = (hhmm: string): number | null => {
    const m = hhmm.match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]);
  };
  const startMin = toMinutes(start);
  const endMin = toMinutes(end);
  if (startMin === null || endMin === null || startMin === endMin) return null;

  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();

  if (startMin < endMin) return nowMin >= startMin && nowMin < endMin;
  return nowMin >= startMin || nowMin < endMin; // wraps past midnight
}

function isWithinQuietHours(): boolean {
  if (getSetting("quietHoursEnabled") !== "1") return false;
  const start = getSetting("quietHoursStart");
  const end = getSetting("quietHoursEnd");
  if (!start || !end) return false;
  return isWithinTimeWindow(start, end) ?? false;
}

/** Beyond quiet hours (which just pauses inside a window), this restricts auto-search to running
 * only inside a configured daily window — e.g. "only between 2am and 6am" — instead of every
 * `searchIntervalMinutes` around the clock. Independent of quiet hours; both can be configured
 * together (though doing so is redundant, whichever is more restrictive wins). */
function isOutsideSearchWindow(): boolean {
  if (getSetting("searchWindowEnabled") !== "1") return false;
  const start = getSetting("searchWindowStart");
  const end = getSetting("searchWindowEnd");
  if (!start || !end) return false;
  const within = isWithinTimeWindow(start, end);
  return within === null ? false : !within;
}

/** One leaf runAutoSearch can search this cycle: a whole single-shape item, one episode of an
 * episodic-shape item, or one sub-item of a collection-shape item. `lastSearchedAt` is that leaf's
 * own `last_auto_searched_at` column — what the fair ordering below sorts candidates by. */
interface AutoSearchCandidate {
  item: MediaItem;
  shape: "single" | "episodic" | "collection";
  episode?: any;
  subItem?: any;
  lastSearchedAt: string | null;
  /** Discovery order — the tiebreaker for candidates that tie on lastSearchedAt (typically every
   * candidate, the first time this ever runs and nothing has a timestamp yet), so behavior with an
   * empty or small-enough backlog matches today's plain per-item/per-row order exactly. */
  seq: number;
}

/** Marks `table.id` as searched this auto-search cycle, so next cycle's oldest-first ordering (see
 * AutoSearchCandidate above) naturally rotates on to whatever wasn't reached this time. */
async function stampAutoSearched(table: "media_items" | "episodes" | "sub_items", id: number): Promise<void> {
  await db.prepare(`UPDATE ${table} SET last_auto_searched_at = ${nowExpr(db)} WHERE id = ?`).run(id);
}

/** Per-item state shared by every candidate leaf of that item (its quality profile, delay profile,
 * blocklist, ...) — computed once per item no matter how many of its episodes/sub-items end up as
 * candidates, the same way the old per-item loop computed it once before fanning out to them. */
interface AutoSearchItemContext {
  allowedQualities: string[];
  cutoff: string;
  minFormatScore: number;
  delayProfile: DelayProfile | null;
  blocklisted: Set<string>;
  overQuota: boolean;
  /** Video/podcast collection sub-items only — see titlesBlocklistedWithinHours. */
  recentDirectFailures: Set<string>;
}

/** How a search for one target ended: a release was grabbed, nothing was fit to grab, or the target
 * was left alone (already covered by a download, no client to send to, an unreachable client). */
export type GrabResult = "grabbed" | "none" | "held" | "skipped";

/** What a search just made reached: "answered" when an indexer answered it, "unreached" when the
 * indexers for the type were asked and none answered (down, rate limited, over their hourly limit),
 * "unsearchable" when no indexer takes the type. Only an answered search says anything about the target. */
type SearchReachState = "answered" | "unreached" | "unsearchable";

function reachOf(results: SearchResult[], indexers: Indexer[], type: string): SearchReachState {
  const reach = searchReachOf(results);
  if (reach) return reach.applicable === 0 ? "unsearchable" : reach.answered === 0 ? "unreached" : "answered";
  // A list searchAllIndexers did not make: the indexers' state now is all there is to go by.
  const applicable = indexers.filter((i) => i.enabled && i.mediaTypes.split(",").includes(type));
  if (applicable.length === 0) return "unsearchable";
  return applicable.some((i) => !isIndexerBackedOff(i.id)) ? "answered" : "unreached";
}

/** Whether the indexers an automatic search of the type would ask are all down, rate limited or at
 * their hourly limit: no request would leave, so the target is left alone (not searched, not stamped,
 * no slot of the cycle's cap used). A type no indexer takes is searched as before (the search no-ops). */
function noIndexerAvailable(indexers: Indexer[], type: string): boolean {
  const asked = indexers.filter(
    (i) => i.enabled && i.mediaTypes.split(",").includes(type) && !(config.rssSyncIntervalMinutes > 0 && i.protocol === "rss")
  );
  return asked.length > 0 && asked.every((i) => !isIndexerAvailable(i));
}

/** Whether the delay profile alone kept a search from grabbing: with no delay the same releases would
 * have been grabbed. Such a release is grabbed once it has aged, so the target is searched again soon. */
export async function isHeldByDelay(
  results: SearchResult[],
  cutoff: string,
  delayProfile: DelayProfile | null,
  choose: (remaining: SearchResult[], delay: DelayProfile | null) => Promise<ChosenResult | null>,
  /** Told the release that would have been grabbed without the delay, to be kept until it ends. */
  onHeld?: (release: SearchResult) => Promise<void>
): Promise<boolean> {
  // Called only after a search that grabbed nothing: it was the delay if the same releases would have
  // been grabbed without it.
  if (!delayProfile) return false;
  // Nothing was held unless some release is on a protocol the profile switches off or has a delay to wait out.
  const gated = (r: SearchResult) =>
    (r.protocol === "torrent" && (!delayProfile.enableTorrent || delayProfile.torrentDelayMinutes > 0)) ||
    (r.protocol === "usenet" && (!delayProfile.enableUsenet || delayProfile.usenetDelayMinutes > 0));
  if (!results.some(gated)) return false;
  const chosen = await choose(results, null);
  // A release on a switched-off protocol is never grabbed, so there is nothing to wait for.
  const waiting = chosen !== null && gated(chosen.result) && !(chosen.result.protocol === "torrent" ? !delayProfile.enableTorrent : chosen.result.protocol === "usenet" && !delayProfile.enableUsenet);
  if (chosen && waiting && onHeld) await onHeld(chosen.result);
  return chosen !== null;
}

/** How a search that grabbed nothing ended, for the backoff: "skipped" when it says nothing about the
 * target (no indexer answered, or nothing could be sent to a client), "held" when the delay profile
 * alone holds a release back, "none" when the target really has nothing to grab. `searched` is what
 * searchAllIndexers returned, `candidates` the releases that were judged (a season search keeps packs only). */
async function noGrabVerdict(o: {
  searched: SearchResult[];
  candidates: SearchResult[];
  indexers: Indexer[];
  type: string;
  usable: DownloadClient[];
  cutoff: string;
  delayProfile: DelayProfile | null;
  choose: (remaining: SearchResult[], delay: DelayProfile | null) => Promise<ChosenResult | null>;
  onHeld?: (release: SearchResult) => Promise<void>;
  /** The tags of the title: a release only a client scoped to other tags could take is not sendable. */
  itemTags?: number[];
}): Promise<"none" | "held" | "skipped"> {
  if (reachOf(o.searched, o.indexers, o.type) !== "answered") return "skipped";
  if (o.candidates.length > 0 && o.candidates.every((r) => !pickClientForProtocol(o.usable, r.protocol, { itemTags: o.itemTags }))) return "skipped";
  return (await isHeldByDelay(o.candidates, o.cutoff, o.delayProfile, o.choose, o.onHeld)) ? "held" : "none";
}

/** Notes how an automatic search of a target ended, for the backoff (searchBackoff.ts). A release the
 * delay profile holds back wakes the target: it is found again at the next cycle, not after a wait. */
async function recordAutoSearchResult(table: LeafTable, id: number, result: GrabResult): Promise<void> {
  if (result === "grabbed") await recordLeafOutcome(table, id, true);
  else if (result === "none") await recordLeafOutcome(table, id, false);
  else if (result === "held") await wakeLeaf(table, id);
}

/** The same for the search of a season for a pack. `automatic` is false for the admin's own search, which
 * does not count against the automatic backoff. */
async function recordSeasonResult(mediaItemId: number, season: number, result: GrabResult, automatic: boolean): Promise<void> {
  if (result === "grabbed") await recordSeasonSearch(mediaItemId, season, true);
  else if (result === "none" && automatic) await recordSeasonSearch(mediaItemId, season, false);
  else if (result === "held") await wakeSeason(mediaItemId, season);
}

/** The season pack guards for a search of a show's episode or season (undefined for anything else). */
export function packContextFor(item: MediaItem, plan: SearchPlan): PackContext | undefined {
  if (getMediaTypeConfig(item.type).shape !== "episodic" || plan.hints.season == null) return undefined;
  return { item, season: plan.hints.season, episodes: () => loadPackEpisodes(item.id) };
}

/** A show with packs to look for: a series or anime that is not a daily show. */
export function packsPossibleFor(item: MediaItem): boolean {
  return (item.type === "series" || item.type === "anime") && item.seriesType !== "daily";
}

/** The wanted episodes of a show by season: the aired season, the scene's number for it (what a
 * release calls it) and the episodes' ids. */
export interface SeasonGroup {
  aired: number;
  scene: number;
  ids: number[];
}

export function seasonGroupsOf(episodes: { id: number; season_number: number; scene_season_number: number | null }[]): SeasonGroup[] {
  const groups = new Map<string, SeasonGroup>();
  for (const ep of episodes) {
    const scene = ep.scene_season_number ?? ep.season_number;
    const key = `${ep.season_number}:${scene}`;
    const group = groups.get(key) ?? { aired: ep.season_number, scene, ids: [] };
    group.ids.push(ep.id);
    groups.set(key, group);
  }
  return Array.from(groups.values());
}

/** Whether a pack for the season could pass the pack guards at all (it has aired in full, none of it
 * is unmonitored, and enough of it is wanted): if not, searching for one is wasted requests. */
async function seasonCouldHoldPack(item: MediaItem, group: SeasonGroup, cutoff: string): Promise<boolean> {
  const episodes = await loadPackEpisodes(item.id);
  // No pack is known yet: a file counts as upgradable when the profile's cutoff (quality or format score) is not met for it.
  const couldUpgrade = upgradeProfileOf(await getQualityProfile(item.qualityProfileId));
  return judgeSeasonPack({ parsed: { episodeRange: null }, season: group.scene, episodes, item, packQuality: cutoff, cutoff, couldUpgrade }).ok;
}

/** Whether any of the episodes still has no queued download covering it. */
async function anyUncovered(itemId: number, episodeIds: number[]): Promise<boolean> {
  for (const id of episodeIds) if (!(await isAlreadyQueued(itemId, id, null))) return true;
  return false;
}

/**
 * For each monitored, fileless target (movie / episode / album / book), search and grab the best release.
 *
 * config.ts's `autoSearchMaxPerCycle` bounds how many targets this actually searches in one pass —
 * every monitored item's own missing episodes/sub-items scale with library size, and this runs
 * unattended every `searchIntervalMinutes`, so nothing here used to bound the total volume of full
 * multi-indexer searches one cycle could issue. A flat "first N in row order" cap would be unsafe on
 * its own: with a fixed, unchanging candidate order, the same early rows would be re-searched every
 * cycle and later ones would never be reached once the backlog exceeds the cap. Instead, every
 * candidate (single item / episode / sub-item) is stamped with when it was last searched
 * (stampAutoSearched), and candidates are considered oldest-searched-first, never-searched first of
 * all (see AutoSearchCandidate's sort below), so a backlog bigger than the cap spreads its coverage
 * across multiple cycles instead of starving whatever doesn't fit in this one.
 */
export async function runAutoSearch(signal?: AbortSignal) {
  if (isWithinQuietHours()) {
    log.info("[scheduler] skipping auto-search: within configured quiet hours");
    return;
  }
  if (isOutsideSearchWindow()) {
    log.info("[scheduler] skipping auto-search: outside the configured search window");
    return;
  }

  // Not gated on indexers.length: a yt-dlp-only setup (Online Videos, no torrent/usenet indexer
  // at all) is valid, and each searchAllIndexers() call below already no-ops cleanly on an empty
  // indexer list.
  const indexers = await rowsToIndexers();

  const clients = await rowsToDownloadClients();
  if (clients.length === 0) {
    log.info("[scheduler] skipping auto-search: no enabled download clients configured");
    return;
  }

  const delayProfiles = await loadDelayProfiles();
  const directBudget = await directDownloadBudget(clients);
  let deferredDirect = 0;
  const unavailable = new Map<number, string>();
  const noClientReachable = () => clients.every((c) => unavailable.has(c.id));

  const monitoredItems = (
    (await db.prepare("SELECT * FROM media_items WHERE monitored = 1").all()) as any[]
  ).map(mediaItemFromRow) as MediaItem[];

  // Every leaf this cycle could search, across every monitored item, before any cap or ordering is
  // applied — discovered the same way the old per-item loop found its own episodes/sub-items, just
  // gathered up front instead of searched immediately, so the ordering/cap below sees the whole
  // cycle's pool at once instead of only one item's.
  let seq = 0;
  const candidates: AutoSearchCandidate[] = [];
  /** Each show's wanted episodes, due or not: the season searches below look at the season as a whole. */
  const wantedByShow = new Map<number, { item: MediaItem; episodes: any[] }>();
  /** The artists with enough albums missing for a discography to be worth looking for. */
  const discographyArtists: MediaItem[] = [];
  /** The authors with enough books missing for a collection to be worth looking for. */
  const collectionAuthors: MediaItem[] = [];
  for (const item of monitoredItems) {
    // Cheap to check even though neither ever actually fires mid-discovery today (this map starts
    // empty and nothing populates it until the processing loop below runs) — it's a guard against
    // wasted per-item episode/sub-item queries if that ever changes, and against continuing to
    // discover once the caller's abort signal has already fired.
    if (signal?.aborted || noClientReachable()) break;
    const shape = getMediaTypeConfig(item.type).shape;
    if (shape === "single") {
      // A target the last few searches found nothing for waits (searchBackoff.ts).
      if (!item.hasFile && !leafDue({ auto_search_misses: item.autoSearchMisses, last_auto_searched_at: item.lastAutoSearchedAt }, item.releaseDate)) continue;
      candidates.push({ item, shape, lastSearchedAt: item.lastAutoSearchedAt ?? null, seq: seq++ });
    } else if (shape === "episodic") {
      const episodes = (await db
        .prepare("SELECT * FROM episodes WHERE media_item_id = ? AND monitored = 1 AND has_file = 0 ORDER BY season_number, episode_number")
        .all(item.id)) as any[];
      if (episodes.length > 0) wantedByShow.set(item.id, { item, episodes });
      for (const episode of episodes) {
        if (!leafDue(episode, episode.air_date)) continue;
        candidates.push({ item, shape, episode, lastSearchedAt: episode.last_auto_searched_at ?? null, seq: seq++ });
      }
    } else {
      // collection shape: albums / books / comic issues / videos / lessons
      const subItems = (await db
        .prepare("SELECT * FROM sub_items WHERE media_item_id = ? AND monitored = 1 AND has_file = 0")
        .all(item.id)) as any[];
      // An artist with several albums missing is looked for as a discography before its albums are looked for one by one.
      if (item.type === "artist" && subItems.filter((s) => !isNotYetReleased(s.release_date)).length >= MIN_WANTED_FOR_AUTOMATIC_DISCOGRAPHY) {
        discographyArtists.push(item);
      }
      // An author with several books missing is looked for as a collection before its books are looked for one by one.
      if (COLLECTION_ITEM_TYPES.has(item.type) && subItems.filter((s) => !isNotYetReleased(s.release_date)).length >= MIN_WANTED_FOR_AUTOMATIC_COLLECTION) {
        collectionAuthors.push(item);
      }
      for (const subItem of subItems) {
        // An album or book not yet out has nothing to find (Lidarr and Readarr wait for the release date too).
        // (A comic issue's date is its cover date, often a month ahead of the issue.)
        if (["artist", "author", "audiobook"].includes(item.type) && isNotYetReleased(subItem.release_date)) continue;
        if (!leafDue(subItem, subItem.release_date)) continue;
        candidates.push({ item, shape, subItem, lastSearchedAt: subItem.last_auto_searched_at ?? null, seq: seq++ });
      }
    }
  }

  // Oldest-searched-first, never-searched (NULL, folded to "" so it sorts first of all) ahead of
  // everything else; `seq` (discovery order) breaks ties, so with nothing stamped yet — every fresh
  // install, or any cycle whose whole backlog already fit under the cap — this is exactly today's
  // per-item/per-row order.
  candidates.sort((a, b) => {
    const aKey = a.lastSearchedAt ?? "";
    const bKey = b.lastSearchedAt ?? "";
    return aKey < bKey ? -1 : aKey > bKey ? 1 : a.seq - b.seq;
  });

  const cap = config.autoSearchMaxPerCycle > 0 ? config.autoSearchMaxPerCycle : Infinity;
  let searchedCount = 0;
  // Reserves this cycle's next search slot for the one real search/grab-attempt call it's placed
  // right before — synchronously, with no `await` between the check and the increment. That's what
  // keeps concurrent candidates (mapWithConcurrency below) from all passing the check at once and
  // overshooting the cap: only the first of them can see the pre-increment count in the same tick.
  const reserveSearchSlot = (): boolean => {
    if (searchedCount >= cap) return false;
    searchedCount++;
    return true;
  };

  let cancelled = false;
  let clientsExhausted = false;
  const loggedItemErrors = new Set<number>();
  /** The artists whose discography was looked for as the fallback of a single album in this cycle. */
  const fallbackTried = new Set<number>();
  const itemContexts = new Map<number, Promise<AutoSearchItemContext>>();

  function getItemContext(item: MediaItem): Promise<AutoSearchItemContext> {
    let ctx = itemContexts.get(item.id);
    if (!ctx) {
      ctx = (async (): Promise<AutoSearchItemContext> => {
        if (await isRootFolderOverQuota(item.rootFolderId)) {
          log.info(`[scheduler] skipping "${item.title}": its root folder is read-only, at/over its configured quota or below its minimum free space`);
          return {
            allowedQualities: [],
            cutoff: "",
            minFormatScore: 0,
            delayProfile: null,
            blocklisted: new Set<string>(),
            overQuota: true,
            recentDirectFailures: new Set<string>(),
          };
        }
        const profile = await getQualityProfile(item.qualityProfileId);
        const delayProfile = pickDelayProfile(delayProfiles, await tagIdsForMediaItem(item.id));
        const blocklisted = await getBlocklistedTitles(item.id);
        // A direct grab (yt-dlp, an RSS enclosure) has no other release to fall back to: re-grabbing
        // a failed one every pass would just fail and re-notify, but skipping it for good would
        // strand everything that failed during a transient outage (an outdated yt-dlp, a CDN 5xx).
        const recentDirectFailures =
          item.type === "video" || item.type === "podcast" ? await titlesBlocklistedWithinHours(item.id, 24) : new Set<string>();
        return {
          allowedQualities: profile?.allowedQualities ?? [],
          cutoff: profile?.cutoff ?? "",
          minFormatScore: profile?.minFormatScore ?? 0,
          delayProfile,
          blocklisted,
          overQuota: false,
          recentDirectFailures,
        };
      })();
      itemContexts.set(item.id, ctx);
    }
    return ctx;
  }

  const grabBestFor = async (
    item: MediaItem,
    ctx: AutoSearchItemContext,
    results: SearchResult[],
    target: ReleaseTarget | null,
    identity: TargetIdentity | null,
    episodeId: number | null,
    subItemId: number | null,
    name: TargetName | null,
    pack?: PackContext
  ): Promise<GrabResult> => {
    const usable = directBudget.usableClients().filter((c) => !unavailable.has(c.id));
    // Reserves (and, if the grab doesn't pan out, gives back) the direct-download budget
    // synchronously around the actual grab, rather than checking `usable` once up front and
    // consuming only after grab() resolves: up to 3 of this item's own leaf candidates can be
    // attempting a grab at once (forEachCandidateAcrossItemsSequentially below), and a plain
    // check-then-consume-later would let all of them see the same pre-consumption budget — see
    // DirectDownloadBudget.reserve's own comment.
    const send = async (client: DownloadClient, chosen: ChosenResult) => {
      if (!directBudget.reserve(client)) return false;
      try {
        const grabbed = await grab(client, item, episodeId, subItemId, chosen);
        if (!grabbed) directBudget.release(client);
        return grabbed;
      } catch (err) {
        directBudget.release(client);
        throw err;
      }
    };
    const choose = (remaining: SearchResult[], delay: DelayProfile | null) =>
      chooseBestResult(
        remaining,
        ctx.allowedQualities,
        ctx.cutoff,
        item.qualityProfileId,
        ctx.minFormatScore,
        target,
        ctx.blocklisted,
        item.type,
        delay,
        identity,
        item.id,
        { clients: usable, name, indexers, label: item.title, pack }
      );
    let outcome: Awaited<ReturnType<typeof grabBestRelease>>;
    try {
      outcome = await grabBestRelease(results, usable, (remaining) => choose(remaining, ctx.delayProfile), send, { itemId: item.id, indexers });
    } catch (err) {
      if (noteUnavailableClient(err, unavailable)) return "skipped";
      throw err;
    }
    const itemTags = !outcome ? await tagIdsForMediaItem(item.id) : undefined;
    if (!outcome && results.length > 0 && results.every((r) => !pickClientForProtocol(usable, r.protocol, { itemTags }))) {
      log.warn(`[scheduler] ${whyNothingGrabbed(results, clients, usable, undefined, undefined, itemTags)}, skipping "${item.title}"`);
      return "skipped";
    }
    if (!outcome) {
      return noGrabVerdict({ searched: results, candidates: results, indexers, type: item.type, usable, cutoff: ctx.cutoff, delayProfile: ctx.delayProfile, choose, itemTags });
    }
    return outcome.grabbed ? "grabbed" : "skipped";
  };

  /** For an item with an undated episode: which episodes of it are known to have aired (searchPlan.airedFrontierOf). */
  const frontiers = new Map<number, Promise<Map<number, number>>>();
  function airedFrontier(itemId: number): Promise<Map<number, number>> {
    let frontier = frontiers.get(itemId);
    if (!frontier) {
      frontier = airedFrontierFor(itemId);
      frontiers.set(itemId, frontier);
    }
    return frontier;
  }

  async function searchSingle(item: MediaItem, ctx: AutoSearchItemContext): Promise<void> {
    if (item.hasFile || (await isAlreadyQueued(item.id, null, null))) return;
    if (!isReleaseAvailableForSearch(item)) {
      log.info(`[scheduler] skipping "${item.title}": not yet available per its minimum-availability setting`);
      return;
    }
    if (noIndexerAvailable(indexers, item.type)) return;
    if (!reserveSearchSlot()) return;
    const plan = await singlePlanFor(item);
    const identity = targetIdentityOf(item);
    const results = await searchAllIndexers(indexers, plan.query, item.type, false, plan.ids, searchHintsOf(plan, item.id));
    // A search no indexer answered leaves the target as it was: it is the next to be searched, and its wait does not grow.
    if (reachOf(results, indexers, item.type) !== "unreached") await stampAutoSearched("media_items", item.id);
    const result = await grabBestFor(item, ctx, results, null, identity, null, null, { title: item.title });
    await recordAutoSearchResult("media_items", item.id, result);
  }

  async function searchEpisode(item: MediaItem, ctx: AutoSearchItemContext, ep: any): Promise<void> {
    if (await isAlreadyQueued(item.id, ep.id, null)) return;
    // An episode that has not aired has no real release to find yet — searching for one anyway just
    // returns noise (unrelated titles that happen to match the query) and risks a false-positive
    // grab — and neither has one of a show or an anime with no air date at all (a TBA episode), or a
    // daily show's with no date to search by. Only the date portion is compared (not time-of-day)
    // since an air date is stored as a bare date with no timezone/time — "today" should still search.
    if (episodeNotAired(item, ep, undefined, ep.air_date ? undefined : await airedFrontier(item.id))) return;
    if (noIndexerAvailable(indexers, item.type)) return;
    if (!reserveSearchSlot()) return;
    // The plan has the scene-numbered (TheXEM) season/episode in the QUERY when known — that's the
    // numbering a scene-mapped show's releases actually use — and in the target too, with the aired
    // numbering as the fallback for a release that doesn't follow the scene convention (see
    // releaseMatchesEpisode).
    const plan = await episodePlanFor(item, ep);
    const results = await searchAllIndexers(indexers, plan.query, item.type, false, plan.ids, searchHintsOf(plan, item.id));
    if (reachOf(results, indexers, item.type) !== "unreached") await stampAutoSearched("episodes", ep.id);
    // The series' own identity and title go along so the identity gate can tell another show's
    // same-numbered episode (a remake, a similarly named show) from this one.
    const result = await grabBestFor(item, ctx, results, plan.target, targetIdentityOf(item), ep.id, null, { title: item.title }, packContextFor(item, plan));
    await recordAutoSearchResult("episodes", ep.id, result);
  }

  async function searchSubItem(item: MediaItem, ctx: AutoSearchItemContext, sub: any): Promise<void> {
    if (await isAlreadyQueued(item.id, null, sub.id)) return;

    // Online Videos and podcast episodes aren't on Torznab/Newznab indexers at all — they're
    // grabbed directly via the YouTube id / RSS enclosure URL stored at discovery time.
    const direct = directSourceFor(item, sub);
    if (direct) {
      if (ctx.recentDirectFailures.has(sub.title)) return;
      const directClient = clients.find((c) => c.type === direct.clientType);
      if (!directClient) {
        log.warn(`[scheduler] no "${direct.clientType}" download client configured, skipping "${sub.title}"`);
        return;
      }
      // Reserves the slot synchronously, before the grab, rather than checking `available` and
      // consuming only afterward: several of this channel's other sub-items can be running this
      // same check concurrently (up to 3 at once), and a plain check-then-consume-later would let
      // all of them see the same pre-consumption budget — see DirectDownloadBudget.reserve's
      // own comment.
      if (!directBudget.reserve(directClient)) {
        deferredDirect++;
        return;
      }
      if (!reserveSearchSlot()) {
        directBudget.release(directClient);
        return;
      }
      let grabbed: boolean;
      try {
        grabbed = await grab(directClient, item, null, sub.id, direct.chosen);
      } catch (err) {
        directBudget.release(directClient);
        throw err;
      }
      if (!grabbed) directBudget.release(directClient);
      await stampAutoSearched("sub_items", sub.id);
      return;
    }

    if (noIndexerAvailable(indexers, item.type)) return;
    if (!reserveSearchSlot()) return;
    const plan = subItemPlanFor(item, sub);
    const results = await searchAllIndexers(indexers, plan.query, item.type, false, undefined, searchHintsOf(plan, item.id));
    if (reachOf(results, indexers, item.type) !== "unreached") await stampAutoSearched("sub_items", sub.id);
    const result = await grabBestFor(item, ctx, results, null, null, null, sub.id, {
      title: sub.title,
      parentTitle: item.title,
      siblingTitles: await siblingTitlesOf(item, sub.id),
      ...(await yearFieldsOf(item, sub)),
    });
    // Nothing usable for the album itself: with the setting on, its artist's discography is looked for too.
    const fallback = result === "none" ? await searchDiscographyFallback(item, sub.id, seasonEnv, fallbackTried, reserveSearchSlot) : null;
    await recordAutoSearchResult("sub_items", sub.id, fallback === "grabbed" ? "grabbed" : result);
  }

  // Season packs. A finished season with two or more of its episodes wanted is searched once for a
  // pack before any of its episodes is searched alone: one request set instead of one per episode,
  // and a pack is often all that is left of an old season. A pack that fills the season is queued,
  // and the episodes it covers are then skipped below (isAlreadyQueued); the rest are searched
  // alone as usual. A season that has not finished airing, or has unmonitored episodes, or has too
  // few wanted for a pack to pass the guards (seasonPacks.ts) is not searched for a pack at all.
  const seasonEnv: BulkSearchContext = { indexers, clients, delayProfiles, directBudget, unavailable, automatic: true };
  for (const { item, episodes } of wantedByShow.values()) {
    if (signal?.aborted || noClientReachable() || searchedCount >= cap) break;
    if (!packsPossibleFor(item)) continue;
    for (const group of seasonGroupsOf(episodes)) {
      if (signal?.aborted || searchedCount >= cap) break;
      if (group.ids.length < 2) continue;
      try {
        const ctx = await getItemContext(item);
        if (ctx.overQuota) break;
        // The backoff is kept per season number as a release calls it (the query "Show S02"), not as it aired.
        if (!(await seasonSearchDue(item.id, group.scene))) continue;
        if (!(await seasonCouldHoldPack(item, group, ctx.cutoff))) continue;
        if (!(await anyUncovered(item.id, group.ids))) continue;
        if (noIndexerAvailable(indexers, item.type)) continue;
        if (!reserveSearchSlot()) break;
        const found = await searchAndGrabSeason(item, group, null, seasonEnv);
        await recordSeasonResult(item.id, group.scene, found.result, true);
      } catch (err) {
        log.warn(`[scheduler] season search failed for "${item.title}" S${group.aired}:`, (err as Error).message);
      }
    }
  }

  // Discographies. An artist with two or more albums missing is searched once for a discography before any of
  // its albums is searched alone; the albums a grabbed one covers are then skipped below (isAlreadyQueued).
  if (discographyGrabsEnabled()) {
    for (const item of discographyArtists) {
      if (signal?.aborted || noClientReachable() || searchedCount >= cap) break;
      try {
        const ctx = await getItemContext(item);
        if (ctx.overQuota) continue;
        // The slot is taken before the search and given back when no search was made (not due, or nothing to look for).
        if (!reserveSearchSlot()) break;
        const made = await searchDiscographyFirst(item, seasonEnv);
        if (made.searches === 0) searchedCount--;
        // Its discography was just looked for: the fallback of a single album has nothing to add to that search.
        else fallbackTried.add(item.id);
      } catch (err) {
        log.warn(`[scheduler] discography search failed for "${item.title}":`, (err as Error).message);
      }
    }
  }

  // Collections of books, the same way: an author with three or more books missing is searched once for a collection before
  // any of its books is searched alone; the books a grabbed one covers are then skipped below (isAlreadyQueued).
  if (collectionGrabsEnabled()) {
    for (const item of collectionAuthors) {
      if (signal?.aborted || noClientReachable() || searchedCount >= cap) break;
      try {
        const ctx = await getItemContext(item);
        if (ctx.overQuota) continue;
        if (!reserveSearchSlot()) break;
        const made = await searchCollectionFirst(item, seasonEnv);
        if (made.searches === 0) searchedCount--;
      } catch (err) {
        log.warn(`[scheduler] collection search failed for "${item.title}":`, (err as Error).message);
      }
    }
  }

  // The concurrency-3 burst throttle still applies, now across this cycle's whole selected
  // candidate pool rather than one show's episodes at a time — but, per
  // forEachCandidateAcrossItemsSequentially's own comment, never lets two DIFFERENT media items'
  // candidates run at once: only a run of up to 3 consecutive-in-order candidates that share one
  // item ever overlaps. That's strictly tighter on worst-case simultaneous indexer load than
  // before (multiple shows could each run their own 3 concurrently), never looser, and it's what
  // keeps this safe for the `unavailable` client map and the direct-download budget above, both of
  // which only ever tolerated one media item's own leaves racing each other, never two different
  // items'.
  await forEachCandidateAcrossItemsSequentially(candidates, 3, async (candidate) => {
    if (signal?.aborted) {
      cancelled = true;
      return;
    }
    if (noClientReachable()) {
      clientsExhausted = true;
      return;
    }
    const { item } = candidate;
    try {
      const ctx = await getItemContext(item);
      if (ctx.overQuota) return;
      if (candidate.shape === "single") {
        await searchSingle(item, ctx);
      } else if (candidate.shape === "episodic") {
        // Caught per episode: one failure used to reject the whole batch and skip every later
        // episode of the show, on every pass.
        try {
          await searchEpisode(item, ctx, candidate.episode);
        } catch (err) {
          log.warn(
            `[scheduler] auto-search failed for "${item.title}" S${candidate.episode.season_number}E${candidate.episode.episode_number}:`,
            (err as Error).message
          );
        }
      } else {
        try {
          await searchSubItem(item, ctx, candidate.subItem);
        } catch (err) {
          log.warn(`[scheduler] auto-search failed for "${item.title}" / "${candidate.subItem.title}":`, (err as Error).message);
        }
      }
    } catch (err) {
      // getItemContext's promise is shared by every candidate of this item — only log its failure
      // once, the same way the old per-item loop's own single try/catch only logged it once.
      if (!loggedItemErrors.has(item.id)) {
        loggedItemErrors.add(item.id);
        log.warn(`[scheduler] auto-search failed for "${item.title}":`, (err as Error).message);
      }
    }
  });

  if (cancelled) {
    log.info("[scheduler] auto-search cancelled");
    return;
  }
  if (clientsExhausted) {
    log.info("[scheduler] auto-search stopped: no download client is reachable");
    return;
  }
  if (deferredDirect > 0) {
    log.info(`[scheduler] ${deferredDirect} direct download(s) left for a later pass: ${MAX_ACTIVE_DIRECT_DOWNLOADS} already running`);
  }
}

export interface BulkSearchTarget {
  mediaItemId: number;
  episodeId?: number | null;
  subItemId?: number | null;
  /** Keeps a show target (no episodeId) to the wanted episodes of this one season. */
  seasonNumber?: number | null;
  /** Only a release strictly better than this quality is grabbed. A target that already has a
   * file is always held to that file's own quality, whether or not this is sent. */
  upgradeFromQuality?: string | null;
}

export interface BulkSearchResult extends BulkSearchTarget {
  grabbed: boolean;
  error?: string;
  /** Set for a show/artist/author target, which is searched episode by episode (or sub-item by
   * sub-item): how many of those were searched, and how many grabbed. */
  childrenSearched?: number;
  childrenGrabbed?: number;
}

/** How many episodes/sub-items the show/artist/author targets of one bulk search may expand to in
 * total — the route caps a call at 100 targets for the same reason: each one is a full search. */
const MAX_EXPANDED_CHILD_SEARCHES = 100;

interface BulkSearchContext {
  indexers: Indexer[];
  clients: DownloadClient[];
  delayProfiles: { tagId: number | null; profile: DelayProfile }[];
  directBudget: DirectDownloadBudget;
  /** Clients found unavailable earlier in this run (see noteUnavailableClient), with why. */
  unavailable: Map<number, string>;
  /** A run the scheduler started (the auto-upgrade job), not one the admin asked for: it stamps what
   * it searches and keeps to the backoff (searchBackoff.ts). */
  automatic?: boolean;
}

export function isBelowCutoff(quality: string | null, cutoff: string, ranking?: ProfileRanking): boolean {
  return isUnderCutoff(quality, cutoff, ranking);
}

/** Sonarr/Radarr's "existing file meets cutoff": with lower tiers filtered out, the profile's best
 * pick is whatever allowed tier lies above the cutoff, so an upgrade search would otherwise replace
 * a file that's already good enough with, say, a 70 GB remux. */
export function meetsCutoff(quality: string | null, cutoff: string, ranking?: ProfileRanking): boolean {
  const cutoffRank = groupedRank(cutoff, ranking);
  return cutoffRank >= 0 && groupedRank(quality, ranking) >= cutoffRank;
}

/** A show/artist/author can't be grabbed as one item-level release: the importer only places a
 * download against an episode or sub-item, so such a grab never imports. Its monitored children
 * that are missing — or, for a type with quality tiers, below the profile's cutoff — are searched
 * one by one instead, missing ones first, the way Missing and Cutoff Unmet search them. */
async function searchableChildrenOf(
  item: MediaItem,
  cutoff: string,
  ranking?: ProfileRanking,
  seasonNumber?: number | null
): Promise<{ episodeId?: number; subItemId?: number }[]> {
  const tiered = usesQualityTiers(item.type);
  const wanted = (row: { has_file: number; quality: string | null }) => !Number(row.has_file) || (tiered && isBelowCutoff(row.quality, cutoff, ranking));
  const missingFirst = (a: { has_file: number }, b: { has_file: number }) => Number(a.has_file) - Number(b.has_file);
  if (getMediaTypeConfig(item.type).shape === "episodic") {
    const today = new Date().toISOString().slice(0, 10);
    const episodes = (await db
      .prepare("SELECT id, season_number, episode_number, has_file, quality, air_date FROM episodes WHERE media_item_id = ? AND monitored = 1 ORDER BY season_number, episode_number")
      .all(item.id)) as { id: number; season_number: number; episode_number: number; has_file: number; quality: string | null; air_date: string | null }[];
    // The item's unmonitored episodes show which of the undated ones have aired too.
    const frontier = episodes.some((ep) => !ep.air_date) ? await airedFrontierFor(item.id, today) : undefined;
    return episodes
      .filter((ep) => seasonNumber == null || ep.season_number === seasonNumber)
      .filter((ep) => wanted(ep) && !episodeNotAired(item, ep, today, frontier))
      .sort(missingFirst)
      .map((ep) => ({ episodeId: ep.id }));
  }
  const subItems = (await db
    .prepare("SELECT id, has_file, quality FROM sub_items WHERE media_item_id = ? AND monitored = 1 ORDER BY id")
    .all(item.id)) as { id: number; has_file: number; quality: string | null }[];
  return subItems
    .filter(wanted)
    .sort(missingFirst)
    .map((s) => ({ subItemId: s.id }));
}

/**
 * One search for a pack of a season. Only a full-season (or ranged) pack of that season is taken from
 * its results; a single-episode release it turns up is left to the searches of that episode. The
 * pack passes the pack guards (seasonPacks.ts), the identity gate and the profile like any release,
 * and is recorded against the season (the importer fills every episode of it that is wanted).
 * `upgradeFromRank` is set when what is wanted of the season is an upgrade of files on disk.
 */
async function searchAndGrabSeason(
  item: MediaItem,
  seasons: { aired: number; scene: number },
  upgradeFromRank: number | null,
  ctx: BulkSearchContext
): Promise<{ result: GrabResult; error?: string }> {
  if (ctx.clients.length > 0 && ctx.clients.every((c) => ctx.unavailable.has(c.id))) {
    return { result: "skipped", error: Array.from(ctx.unavailable.values()).join("; ") };
  }
  const profile = await getQualityProfile(item.qualityProfileId);
  const plan = await seasonPlanFor(item, seasons.scene);
  const blocklisted = await getBlocklistedTitles(item.id);
  const delayProfile = pickDelayProfile(ctx.delayProfiles, await tagIdsForMediaItem(item.id));
  const found = await searchAllIndexers(ctx.indexers, plan.query, item.type, false, plan.ids, { ...searchHintsOf(plan, item.id), includeFeeds: !ctx.automatic });
  const packs = found.filter((r) => {
    const parsed = parseReleaseTitle(r.title);
    return parsed.isFullSeason && (parsed.seasonNumber == null || parsed.seasonNumber === seasons.scene);
  });
  const usable = ctx.directBudget.usableClients().filter((c) => !ctx.unavailable.has(c.id));
  const cutoff = profile?.cutoff ?? "";
  const choose = (remaining: SearchResult[], delay: DelayProfile | null) =>
    chooseBestResult(
      remaining,
      profile?.allowedQualities ?? [],
      cutoff,
      item.qualityProfileId,
      profile?.minFormatScore ?? 0,
      null,
      blocklisted,
      item.type,
      delay,
      targetIdentityOf(item),
      item.id,
      {
        clients: usable,
        upgradeFromRank,
        name: { title: item.title },
        indexers: ctx.indexers,
        label: `${item.title} S${String(seasons.scene).padStart(2, "0")}`,
        pack: packContextFor(item, plan),
        packJudgesUpgrades: true,
        userInvoked: !ctx.automatic,
      }
    );
  let outcome: Awaited<ReturnType<typeof grabBestRelease>>;
  try {
    outcome = await grabBestRelease(
      packs,
      usable,
      (remaining) => choose(remaining, delayProfile),
      (client, chosen) => grab(client, item, null, null, chosen, 0, seasons.aired, "auto"),
      { itemId: item.id, indexers: ctx.indexers }
    );
  } catch (err) {
    if (!noteUnavailableClient(err, ctx.unavailable)) throw err;
    return { result: "skipped", error: (err as Error).message };
  }
  if (!outcome) {
    return {
      result: await noGrabVerdict({ searched: found, candidates: packs, indexers: ctx.indexers, type: item.type, usable, cutoff, delayProfile, choose, itemTags: await tagIdsForMediaItem(item.id) }),
    };
  }
  if (!outcome.grabbed) return { result: "skipped" };
  ctx.directBudget.consume(outcome.client);
  return { result: "grabbed" };
}

/**
 * The season searches that come before the searches of single episodes: for each season of the show
 * that two or more of `episodeIds` belong to and that could hold a pack (seasonCouldHoldPack),
 * one search for a pack. Returns how many were made. A pack that is grabbed is queued against the
 * season, so the episodes it covers are skipped by the searches that follow (isAlreadyQueued).
 */
async function searchSeasonsFirst(item: MediaItem, episodeIds: number[], ctx: BulkSearchContext): Promise<{ searches: number; grabbed: number }> {
  if (!packsPossibleFor(item) || episodeIds.length < 2) return { searches: 0, grabbed: 0 };
  const rows = (await db
    .prepare(`SELECT id, season_number, scene_season_number, has_file, quality FROM episodes WHERE media_item_id = ? AND id IN (${episodeIds.map(() => "?").join(", ")})`)
    .all(item.id, ...episodeIds)) as { id: number; season_number: number; scene_season_number: number | null; has_file: number; quality: string | null }[];
  const seasonProfile = await getQualityProfile(item.qualityProfileId);
  const cutoff = seasonProfile?.cutoff ?? "";
  const ranking = rankingOf(seasonProfile);
  let searches = 0;
  let grabbed = 0;
  for (const group of seasonGroupsOf(rows)) {
    if (group.ids.length < 2) continue;
    if (ctx.automatic && !(await seasonSearchDue(item.id, group.scene))) continue;
    if (!(await seasonCouldHoldPack(item, group, cutoff))) continue;
    if (!(await anyUncovered(item.id, group.ids))) continue;
    if (ctx.automatic && noIndexerAvailable(ctx.indexers, item.type)) continue;
    // What is wanted of the season is an upgrade when every one of its episodes has a file: the pack has to beat the worst of them.
    const groupRows = rows.filter((r) => group.ids.includes(r.id));
    // Each episode's quality as the profile ranks it (a group as its best member) before the worst is taken.
    const upgradeFromRank = groupRows.every((r) => Number(r.has_file)) ? Math.min(...groupRows.map((r) => groupedRank(r.quality, ranking))) : null;
    try {
      const found = await searchAndGrabSeason(item, group, upgradeFromRank, ctx);
      searches++;
      if (found.result === "grabbed") grabbed++;
      await recordSeasonResult(item.id, group.scene, found.result, !!ctx.automatic);
    } catch (err) {
      log.warn(`[scheduler] season search failed for "${item.title}" S${group.aired}:`, (err as Error).message);
    }
  }
  return { searches, grabbed };
}

/** The key an artist's search for a discography has in season_searches, which an artist has no seasons in. */
export const DISCOGRAPHY_SEARCH_KEY = -1;

/** What a discography is judged by (judgeDiscography): the albums it must add, and what share of the albums it covers. */
export interface DiscographyJudge {
  minWanted: number;
  minShare?: number;
  /** An album the release has to cover: the one whose own search found nothing, for the fallback. */
  mustCover?: number;
  /** Most albums the release may cover (FALLBACK_MAX_ALBUMS for the fallback). */
  maxCovered?: number;
}

/** The terms of a discography taken without the admin choosing it: by the automatic search, an RSS feed or an IRC announce. */
export const AUTOMATIC_DISCOGRAPHY_JUDGE: DiscographyJudge = {
  minWanted: MIN_WANTED_FOR_AUTOMATIC_DISCOGRAPHY,
  minShare: MIN_WANTED_SHARE_FOR_AUTOMATIC_DISCOGRAPHY,
};

/**
 * The artist's albums as a discography is judged against them. An album already downloading is covered by the release but is
 * not one it is wanted for (it is marked unmonitored). `wantedCount` is what a grab would add; `queuedCount` the albums that
 * would be wanted had a download not been on its way already.
 */
export async function discographyJudgingAlbums(mediaItemId: number): Promise<{ albums: DiscographyAlbum[]; wantedCount: number; queuedCount: number }> {
  const albums: DiscographyAlbum[] = [];
  let wantedCount = 0;
  let queuedCount = 0;
  for (const album of await discographyAlbumsOf(mediaItemId)) {
    const missing = isWantedAlbum(album, (date) => isNotYetReleased(date));
    const queued = missing && (await isAlreadyQueued(mediaItemId, null, album.id));
    if (missing && !queued) wantedCount++;
    if (queued) queuedCount++;
    albums.push(missing && !queued ? album : { ...album, monitored: false });
  }
  return { albums, wantedCount, queuedCount };
}

/**
 * Sends a discography to a client for the albums it would add. Every way a discography comes in (the search, an RSS feed,
 * an announce) ends here, so they file it against the albums the same way.
 */
export async function grabDiscography(
  client: DownloadClient,
  item: MediaItem,
  chosen: ChosenResult,
  albums: DiscographyAlbum[],
  judge: DiscographyJudge,
  source: GrabSource
): Promise<boolean> {
  const verdict = judgeDiscography(chosen.result.title, albums, { ...judge, isUnreleased: (date) => isNotYetReleased(date) });
  // A release that no longer adds an album (they were queued while it was chosen) is not sent as a download of the artist.
  if (verdict.wanted.length === 0) return false;
  // The bar the release was judged against holds again inside grab(), after it dropped the albums another download queued
  // meanwhile: a release judged to add two albums is not sent for the one that is left.
  return grab(client, item, null, null, chosen, 0, null, source, {
    targetSubItemIds: verdict.wanted.map((album) => album.id),
    minOpen: judge.minWanted,
    minShare: judge.minShare,
    judgedCovered: verdict.covered.length,
  });
}

/**
 * One search for an artist's discography, grabbed for the albums it would add. `albums` is the artist's albums as
 * the release is judged against (an album already on its way is marked unmonitored, so it is covered but not
 * wanted). Only a release that passes judgeDiscography is taken: the albums it covers are all out, and enough of
 * them are missing.
 */
async function searchAndGrabDiscography(
  item: MediaItem,
  albums: DiscographyAlbum[],
  judge: DiscographyJudge,
  ctx: BulkSearchContext
): Promise<{ result: GrabResult; error?: string }> {
  if (ctx.clients.length > 0 && ctx.clients.every((c) => ctx.unavailable.has(c.id))) {
    return { result: "skipped", error: Array.from(ctx.unavailable.values()).join("; ") };
  }
  const plan = await discographyPlanFor(item);
  const blocklisted = await getBlocklistedTitles(item.id);
  const delayProfile = pickDelayProfile(ctx.delayProfiles, await tagIdsForMediaItem(item.id));
  const found = await searchAllIndexers(ctx.indexers, plan.query, item.type, false, plan.ids, { ...searchHintsOf(plan, item.id), includeFeeds: !ctx.automatic });
  const discographies = found.filter((r) => !!parseReleaseTitle(r.title).discography);
  const usable = ctx.directBudget.usableClients().filter((c) => !ctx.unavailable.has(c.id));
  const choose = (remaining: SearchResult[], delay: DelayProfile | null) =>
    chooseBestResult(remaining, [], "", item.qualityProfileId, 0, null, blocklisted, item.type, delay, null, item.id, {
      clients: usable,
      name: { title: item.title },
      indexers: ctx.indexers,
      label: `${item.title} discography`,
      discography: { albums, ...judge },
      userInvoked: !ctx.automatic,
    });
  let outcome: Awaited<ReturnType<typeof grabBestRelease>>;
  try {
    outcome = await grabBestRelease(
      discographies,
      usable,
      (remaining) => choose(remaining, delayProfile),
      (client, chosen) => grabDiscography(client, item, chosen, albums, judge, "auto"),
      { itemId: item.id, indexers: ctx.indexers }
    );
  } catch (err) {
    if (!noteUnavailableClient(err, ctx.unavailable)) throw err;
    return { result: "skipped", error: (err as Error).message };
  }
  if (!outcome) {
    return { result: await noGrabVerdict({ searched: found, candidates: discographies, indexers: ctx.indexers, type: item.type, usable, cutoff: "", delayProfile, choose, itemTags: await tagIdsForMediaItem(item.id) }) };
  }
  if (!outcome.grabbed) return { result: "skipped" };
  ctx.directBudget.consume(outcome.client);
  return { result: "grabbed" };
}

/**
 * The discography search that comes before the searches of single albums: when two or more of an artist's
 * albums are missing, one search for a discography. A discography that is grabbed is queued against the
 * albums it covers, so the album searches that follow skip them (isAlreadyQueued). Returns how many
 * searches were made and how many grabbed. Automatic runs keep to the backoff of searchBackoff.ts.
 */
async function searchDiscographyFirst(item: MediaItem, ctx: BulkSearchContext): Promise<{ searches: number; grabbed: number }> {
  if (item.type !== "artist" || !discographyGrabsEnabled()) return { searches: 0, grabbed: 0 };
  const { albums: forJudging, wantedCount } = await discographyJudgingAlbums(item.id);
  if (wantedCount < MIN_WANTED_FOR_AUTOMATIC_DISCOGRAPHY) return { searches: 0, grabbed: 0 };
  if (ctx.automatic && !(await seasonSearchDue(item.id, DISCOGRAPHY_SEARCH_KEY))) return { searches: 0, grabbed: 0 };
  if (ctx.automatic && noIndexerAvailable(ctx.indexers, item.type)) return { searches: 0, grabbed: 0 };
  try {
    const found = await searchAndGrabDiscography(item, forJudging, AUTOMATIC_DISCOGRAPHY_JUDGE, ctx);
    await recordSeasonResult(item.id, DISCOGRAPHY_SEARCH_KEY, found.result, !!ctx.automatic);
    return { searches: 1, grabbed: found.result === "grabbed" ? 1 : 0 };
  } catch (err) {
    log.warn(`[scheduler] discography search failed for "${item.title}":`, (err as Error).message);
    return { searches: 1, grabbed: 0 };
  }
}

/**
 * The fallback for one missing album (Settings, off by default): the album's own search found nothing usable, so its artist's
 * discography is looked for as well, and one that covers the album is taken even though it adds just that one (unless it covers
 * more than FALLBACK_MAX_ALBUMS albums: the rest of a big one would be left in the download). Looked for once
 * per wait of the discography key's backoff (the one searchDiscographyFirst keeps, so an artist with several albums missing
 * that was just searched for one is not searched again), and once per artist in a cycle. Returns how the search ended, or
 * null when none was made.
 */
async function searchDiscographyFallback(
  item: MediaItem,
  subItemId: number,
  ctx: BulkSearchContext,
  tried: Set<number>,
  reserveSlot: () => boolean
): Promise<GrabResult | null> {
  if (item.type !== "artist" || !discographyGrabsEnabled() || !discographyFallbackSingleEnabled()) return null;
  if (tried.has(item.id)) return null;
  tried.add(item.id);
  try {
    if (!(await seasonSearchDue(item.id, DISCOGRAPHY_SEARCH_KEY))) return null;
    if (noIndexerAvailable(ctx.indexers, item.type)) return null;
    const { albums } = await discographyJudgingAlbums(item.id);
    // The album must still be one that is wanted (it may have been queued, or got its files, since its own search began).
    if (!albums.some((album) => album.id === subItemId && album.monitored)) return null;
    if (!reserveSlot()) return null;
    const found = await searchAndGrabDiscography(item, albums, { minWanted: 1, minShare: 0, mustCover: subItemId, maxCovered: FALLBACK_MAX_ALBUMS }, ctx);
    await recordSeasonResult(item.id, DISCOGRAPHY_SEARCH_KEY, found.result, true);
    return found.result;
  } catch (err) {
    log.warn(`[scheduler] discography search (for one album) failed for "${item.title}":`, (err as Error).message);
    return null;
  }
}

/**
 * One search for an author's collection, grabbed for the books it would add. `books` is the author's books as the release is
 * judged against them (a book already on its way is marked unmonitored, so it is covered but not wanted). Only a release that
 * passes judgeCollection is taken, and not one that already filled books of this author: its files are in the library, and
 * the books it lacked are searched one by one.
 */
async function searchAndGrabCollection(
  item: MediaItem,
  books: CollectionBook[],
  minWanted: number,
  ctx: BulkSearchContext
): Promise<{ result: GrabResult; error?: string }> {
  if (ctx.clients.length > 0 && ctx.clients.every((c) => ctx.unavailable.has(c.id))) {
    return { result: "skipped", error: Array.from(ctx.unavailable.values()).join("; ") };
  }
  const plan = await collectionPlanFor(item);
  const blocklisted = await getBlocklistedTitles(item.id);
  const delayProfile = pickDelayProfile(ctx.delayProfiles, await tagIdsForMediaItem(item.id));
  const found = await searchAllIndexers(ctx.indexers, plan.query, item.type, false, plan.ids, { ...searchHintsOf(plan, item.id), includeFeeds: !ctx.automatic });
  const imported = await importedReleaseTitles(item.id);
  const collections = found.filter((r) => !!parseReleaseTitle(r.title).collection && !imported.has(r.title));
  const usable = ctx.directBudget.usableClients().filter((c) => !ctx.unavailable.has(c.id));
  const judging = { minWanted, minShare: MIN_WANTED_SHARE_FOR_AUTOMATIC_COLLECTION, isUnreleased: (date: string | null) => isNotYetReleased(date), mediaType: item.type };
  const choose = (remaining: SearchResult[], delay: DelayProfile | null) =>
    chooseBestResult(remaining, [], "", item.qualityProfileId, 0, null, blocklisted, item.type, delay, null, item.id, {
      clients: usable,
      name: { title: item.title },
      indexers: ctx.indexers,
      label: `${item.title} collection`,
      collection: { books, minWanted, minShare: MIN_WANTED_SHARE_FOR_AUTOMATIC_COLLECTION },
      userInvoked: !ctx.automatic,
    });
  let outcome: Awaited<ReturnType<typeof grabBestRelease>>;
  try {
    outcome = await grabBestRelease(
      collections,
      usable,
      (remaining) => choose(remaining, delayProfile),
      (client, chosen) => {
        const verdict = judgeCollection(chosen.result.title, item.title, books, judging);
        if (verdict.wanted.length === 0) return Promise.resolve(false);
        // The bar it was judged by holds again once the books that got a download meanwhile are dropped (see grab).
        return grab(client, item, null, null, chosen, 0, null, "auto", {
          targetSubItemIds: verdict.wanted.map((book) => book.id),
          minOpen: judging.minWanted,
          minShare: judging.minShare,
          judgedCovered: verdict.covered.length,
        });
      },
      { itemId: item.id, indexers: ctx.indexers }
    );
  } catch (err) {
    if (!noteUnavailableClient(err, ctx.unavailable)) throw err;
    return { result: "skipped", error: (err as Error).message };
  }
  if (!outcome) {
    return { result: await noGrabVerdict({ searched: found, candidates: collections, indexers: ctx.indexers, type: item.type, usable, cutoff: "", delayProfile, choose, itemTags: await tagIdsForMediaItem(item.id) }) };
  }
  if (!outcome.grabbed) return { result: "skipped" };
  ctx.directBudget.consume(outcome.client);
  return { result: "grabbed" };
}

/**
 * The collection search that comes before the searches of single books: when three or more of an author's books are
 * missing, one search for a collection. A collection that is grabbed is queued against the books it covers, so the book
 * searches that follow skip them (isAlreadyQueued). Returns how many searches were made and how many grabbed. Automatic
 * runs keep to the backoff of searchBackoff.ts, under their own key.
 */
async function searchCollectionFirst(item: MediaItem, ctx: BulkSearchContext): Promise<{ searches: number; grabbed: number }> {
  if (!COLLECTION_ITEM_TYPES.has(item.type) || !collectionGrabsEnabled()) return { searches: 0, grabbed: 0 };
  const books = await collectionBooksOf(item.id);
  // A book already downloading is covered by the release but is not one it is wanted for.
  const forJudging: CollectionBook[] = [];
  let wantedCount = 0;
  for (const book of books) {
    const wanted = isWantedBook(book, (date) => isNotYetReleased(date)) && !(await isAlreadyQueued(item.id, null, book.id));
    if (wanted) wantedCount++;
    forJudging.push(wanted ? book : { ...book, monitored: false });
  }
  if (wantedCount < MIN_WANTED_FOR_AUTOMATIC_COLLECTION) return { searches: 0, grabbed: 0 };
  if (ctx.automatic && !(await seasonSearchDue(item.id, COLLECTION_SEARCH_KEY))) return { searches: 0, grabbed: 0 };
  if (ctx.automatic && noIndexerAvailable(ctx.indexers, item.type)) return { searches: 0, grabbed: 0 };
  try {
    const found = await searchAndGrabCollection(item, forJudging, MIN_WANTED_FOR_AUTOMATIC_COLLECTION, ctx);
    await recordSeasonResult(item.id, COLLECTION_SEARCH_KEY, found.result, !!ctx.automatic);
    return { searches: 1, grabbed: found.result === "grabbed" ? 1 : 0 };
  } catch (err) {
    log.warn(`[scheduler] collection search failed for "${item.title}":`, (err as Error).message);
    return { searches: 1, grabbed: 0 };
  }
}

async function searchAndGrabTarget(item: MediaItem, t: BulkSearchTarget, ctx: BulkSearchContext): Promise<{ grabbed: boolean; error?: string }> {
  const episodeId = t.episodeId ?? null;
  const subItemId = t.subItemId ?? null;
  // A download already covers it (a pack grabbed for a sibling a moment ago): no search is made for it.
  if (await isAlreadyQueued(item.id, episodeId, subItemId)) return { grabbed: false, error: "Already queued" };
  const profile = await getQualityProfile(item.qualityProfileId);
  const allowedQualities = profile?.allowedQualities ?? [];
  const cutoff = profile?.cutoff ?? "";
  const minFormatScore = profile?.minFormatScore ?? 0;
  const leafTable: LeafTable = episodeId ? "episodes" : subItemId ? "sub_items" : "media_items";
  const leafId = episodeId ?? subItemId ?? item.id;

  let plan: SearchPlan;
  let episodeTarget: ReleaseTarget | null = null;
  let identity: TargetIdentity | null = null;
  let name: TargetName | null = null;
  let sub: any = null;
  if (episodeId) {
    const ep = (await db.prepare("SELECT * FROM episodes WHERE id = ?").get(episodeId)) as any;
    if (!ep) return { grabbed: false, error: "Episode not found" };
    plan = await episodePlanFor(item, ep);
    episodeTarget = plan.target;
    identity = targetIdentityOf(item);
    name = { title: item.title };
  } else if (subItemId) {
    sub = await db.prepare("SELECT * FROM sub_items WHERE id = ?").get(subItemId);
    if (!sub) return { grabbed: false, error: "Sub-item not found" };
    plan = subItemPlanFor(item, sub);
    name = { title: sub.title, parentTitle: item.title, siblingTitles: await siblingTitlesOf(item, sub.id), ...(await yearFieldsOf(item, sub)) };
  } else {
    plan = await singlePlanFor(item);
    identity = targetIdentityOf(item);
    name = { title: item.title };
  }

  // Cutoff Unmet, Library and Media Analyzer searches reach here for targets that already have a
  // file: only a real upgrade may replace it, whatever the caller sent.
  const onDisk = await existingFileQuality(item, episodeId, subItemId);
  const upgradeFrom = onDisk !== undefined ? onDisk : t.upgradeFromQuality ?? undefined;
  const direct = sub ? directSourceFor(item, sub) : null;
  // An album, book or issue is replaced only by a better format (lossless over lossy, epub over pdf), when the admin
  // asked for it and the release the file came from is known (N24).
  let nonVideoFrom: number | null = null;
  if (upgradeFrom !== undefined && !direct && !usesQualityTiers(item.type) && getSetting("nonVideoUpgrades") === "1") {
    nonVideoFrom = formatUpgradeFloor(item.type, (await existingFileRecord(item, episodeId, subItemId))?.releaseTitle);
  }
  if (upgradeFrom !== undefined && (direct || !usesQualityTiers(item.type)) && nonVideoFrom === null) {
    return { grabbed: false, error: "Already has a file, and this media type has no quality to upgrade by" };
  }
  // A file at the quality cutoff is still worth a search while its custom-format score is under the format cutoff.
  const upgradeProfile = upgradeProfileOf(profile);
  const existingFile = onDisk !== undefined ? await existingFileRecord(item, episodeId, subItemId) : undefined;
  if (existingFile && !upgradeProfile.upgradeAllowed) {
    return { grabbed: false, error: "This quality profile does not allow upgrades" };
  }
  if (onDisk !== undefined && meetsCutoff(onDisk, cutoff, rankingOf(profile)) && !(existingFile && formatCutoffNotMet(upgradeProfile, existingFile))) {
    return { grabbed: false, error: `Already meets the profile's cutoff (${cutoff})` };
  }

  if (direct) {
    if ((await titlesBlocklistedWithinHours(item.id, 24)).has(sub.title)) {
      return { grabbed: false, error: "Its download failed within the last day; auto-search retries it after that" };
    }
    const directClient = ctx.clients.find((c) => c.type === direct.clientType);
    if (!directClient) return { grabbed: false, error: `No "${direct.clientType}" download client configured` };
    if (!ctx.directBudget.available) {
      return { grabbed: false, error: `${MAX_ACTIVE_DIRECT_DOWNLOADS} direct downloads are already running; search again once they finish` };
    }
    if (!(await grab(directClient, item, null, sub.id, direct.chosen))) return { grabbed: false, error: "Already queued" };
    ctx.directBudget.consume(directClient);
    return { grabbed: true };
  }

  // Searching spends indexer queries on releases nothing could be sent to.
  if (ctx.clients.length > 0 && ctx.clients.every((c) => ctx.unavailable.has(c.id))) {
    return { grabbed: false, error: Array.from(ctx.unavailable.values()).join("; ") };
  }
  const blocklisted = await getBlocklistedTitles(item.id);
  const delayProfile = pickDelayProfile(ctx.delayProfiles, await tagIdsForMediaItem(item.id));
  if (ctx.automatic && noIndexerAvailable(ctx.indexers, item.type)) return { grabbed: false, error: "No indexer can be searched right now" };
  const searchResults = await searchAllIndexers(ctx.indexers, plan.query, item.type, false, plan.ids, { ...searchHintsOf(plan, item.id), includeFeeds: !ctx.automatic });
  if (ctx.automatic && reachOf(searchResults, ctx.indexers, item.type) !== "unreached") await stampAutoSearched(leafTable, leafId);
  const usable = ctx.directBudget.usableClients().filter((c) => !ctx.unavailable.has(c.id));
  const choose = (remaining: SearchResult[], delay: DelayProfile | null) =>
    chooseBestResult(
      remaining,
      allowedQualities,
      cutoff,
      item.qualityProfileId,
      minFormatScore,
      episodeTarget,
      blocklisted,
      item.type,
      delay,
      identity,
      item.id,
      {
        clients: usable,
        upgradeFromRank: upgradeFrom === undefined || nonVideoFrom !== null ? null : qualityRank(upgradeFrom),
        existing: existingFile && nonVideoFrom === null ? { file: existingFile, profile: upgradeProfile } : undefined,
        ...(nonVideoFrom !== null ? { nonVideoUpgradeFrom: nonVideoFrom } : {}),
        name,
        indexers: ctx.indexers,
        label: item.title,
        pack: packContextFor(item, plan),
        userInvoked: !ctx.automatic,
      }
    );
  let outcome: Awaited<ReturnType<typeof grabBestRelease>>;
  try {
    outcome = await grabBestRelease(
      searchResults,
      usable,
      (remaining) => choose(remaining, delayProfile),
      (client, chosen) => grab(client, item, episodeId, subItemId, chosen),
      { itemId: item.id, indexers: ctx.indexers }
    );
  } catch (err) {
    if (!noteUnavailableClient(err, ctx.unavailable)) throw err;
    return { grabbed: false, error: (err as Error).message };
  }
  if (!outcome) {
    const itemTags = await tagIdsForMediaItem(item.id);
    // Nothing fit to grab counts against the target only in the scheduler's own runs, and only when an indexer answered.
    if (ctx.automatic) {
      const verdict = await noGrabVerdict({
        searched: searchResults,
        candidates: searchResults,
        indexers: ctx.indexers,
        type: item.type,
        usable,
        cutoff,
        delayProfile,
        choose,
        onHeld: (release) => recordPending(leafTable, leafId, item.id, release),
        itemTags,
      });
      await recordAutoSearchResult(leafTable, leafId, verdict);
    }
    return { grabbed: false, error: whyNothingGrabbed(searchResults, ctx.clients, usable, upgradeFrom, ctx.unavailable, itemTags) };
  }
  if (!outcome.grabbed) return { grabbed: false, error: "Already queued" };
  await recordLeafOutcome(leafTable, leafId, true);
  ctx.directBudget.consume(outcome.client);
  return { grabbed: true };
}

/** Same search-and-grab logic as the scheduler's own auto-search, but scoped to an explicit list
 * of targets and run on demand — backs the Library/Missing pages' "bulk search" action. Ignores
 * `monitored`/`hasFile` on the target itself (the caller already chose specifically what to search
 * for), except that a target with a file only ever takes an upgrade. */
export async function searchAndGrabTargets(targets: BulkSearchTarget[], opts: { automatic?: boolean } = {}): Promise<BulkSearchResult[]> {
  const clients = await rowsToDownloadClients();
  const ctx: BulkSearchContext = {
    indexers: await rowsToIndexers(),
    clients,
    delayProfiles: await loadDelayProfiles(),
    directBudget: await directDownloadBudget(clients),
    unavailable: new Map(),
    automatic: opts.automatic,
  };
  const results: BulkSearchResult[] = [];
  let childSearchesLeft = MAX_EXPANDED_CHILD_SEARCHES;

  // Episodes of one season among the explicit targets (the Missing page's selection, the
  // auto-upgrade job's candidates) are looked for as a pack first, as the auto search does.
  const episodesByShow = new Map<number, number[]>();
  for (const t of targets) if (t.episodeId) episodesByShow.set(t.mediaItemId, [...(episodesByShow.get(t.mediaItemId) ?? []), t.episodeId]);
  for (const [mediaItemId, episodeIds] of episodesByShow) {
    if (episodeIds.length < 2) continue;
    try {
      const itemRow = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(mediaItemId)) as any;
      if (itemRow) await searchSeasonsFirst(mediaItemFromRow(itemRow) as MediaItem, episodeIds, ctx);
    } catch (err) {
      log.warn("[scheduler] season search for the selected episodes failed:", (err as Error).message);
    }
  }

  for (const t of targets) {
    try {
      const itemRow = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(t.mediaItemId)) as any;
      if (!itemRow) {
        results.push({ ...t, grabbed: false, error: "Media item not found" });
        continue;
      }
      const item = mediaItemFromRow(itemRow) as MediaItem;
      const typeConfig = getMediaTypeConfig(item.type);
      if (t.episodeId || t.subItemId || typeConfig.shape === "single") {
        results.push({ ...t, ...(await searchAndGrabTarget(item, t, ctx)) });
        continue;
      }

      const profile = await getQualityProfile(item.qualityProfileId);
      const children: { episodeId?: number; subItemId?: number }[] = [];
      for (const child of await searchableChildrenOf(item, profile?.cutoff ?? "", rankingOf(profile), t.seasonNumber)) {
        if (!(await isAlreadyQueued(item.id, child.episodeId ?? null, child.subItemId ?? null))) children.push(child);
      }
      const label = typeConfig.shape === "episodic" ? "episodes" : `${(typeConfig.childLabel ?? "item").toLowerCase()}s`;
      if (children.length === 0) {
        results.push({ ...t, grabbed: false, error: `No monitored ${label} to search` });
        continue;
      }
      let searchedCount = 0;
      let grabbedCount = 0;
      let notReached = 0;
      const problems = new Set<string>();
      // A show's wanted episodes are looked for as packs, season by season, before one by one:
      // each search is counted as a search, a pack grabbed as a grab, and the episodes it covers are not searched again.
      const seasons = await searchSeasonsFirst(
        item,
        children.flatMap((c) => (c.episodeId ? [c.episodeId] : [])),
        ctx
      );
      childSearchesLeft -= seasons.searches;
      searchedCount += seasons.searches;
      grabbedCount += seasons.grabbed;
      // An artist's missing albums are looked for as a discography first, as a show's episodes are looked for as packs.
      const discographies = children.length >= 2 ? await searchDiscographyFirst(item, ctx) : { searches: 0, grabbed: 0 };
      childSearchesLeft -= discographies.searches;
      searchedCount += discographies.searches;
      grabbedCount += discographies.grabbed;
      // An author's missing books are looked for as a collection first, the same way.
      const collections = children.length >= 2 ? await searchCollectionFirst(item, ctx) : { searches: 0, grabbed: 0 };
      childSearchesLeft -= collections.searches;
      searchedCount += collections.searches;
      grabbedCount += collections.grabbed;
      if (seasons.grabbed > 0 || discographies.grabbed > 0 || collections.grabbed > 0) {
        for (let i = children.length - 1; i >= 0; i--) {
          if (await isAlreadyQueued(item.id, children[i].episodeId ?? null, children[i].subItemId ?? null)) children.splice(i, 1);
        }
      }
      for (const child of children) {
        // A season pack grabbed for an earlier episode covers its siblings: searching them anyway
        // spends indexer queries (and query limits) on grabs that are then refused as queued.
        if (searchedCount > 0 && (await isAlreadyQueued(item.id, child.episodeId ?? null, child.subItemId ?? null))) continue;
        if (childSearchesLeft <= 0) {
          notReached++;
          continue;
        }
        childSearchesLeft--;
        searchedCount++;
        try {
          const r = await searchAndGrabTarget(item, { mediaItemId: item.id, ...child }, ctx);
          if (r.grabbed) grabbedCount++;
          else if (r.error) problems.add(r.error);
        } catch (err) {
          problems.add((err as Error).message);
        }
      }
      if (grabbedCount > 0) problems.clear();
      if (notReached > 0) {
        problems.add(`${notReached} more ${label} not searched in this run; search again for the rest`);
      }
      results.push({
        ...t,
        grabbed: grabbedCount > 0,
        childrenSearched: searchedCount,
        childrenGrabbed: grabbedCount,
        ...(problems.size > 0 ? { error: Array.from(problems).join("; ") } : {}),
      });
    } catch (err) {
      results.push({ ...t, grabbed: false, error: (err as Error).message });
    }
  }

  return results;
}

/**
 * Downloaded files never get revisited automatically once imported (see upgradeCandidates.ts) —
 * this job closes that gap for admins who opt in: on its own schedule, it finds everything
 * currently below its quality profile's cutoff and runs it through the same search-and-grab
 * pipeline as a manual bulk search, so a raised cutoff actually gets enforced over time instead
 * of just being a "surface it in a report" affordance. Off by default (`autoUpgradeEnabled`
 * setting) since it consumes indexer/download-client capacity same as any other search.
 */
export async function runAutoUpgrade(): Promise<void> {
  if (getSetting("autoUpgradeEnabled") !== "1") return;
  const candidates = await findUpgradeCandidates();
  if (candidates.length === 0) return;

  // Skip anything with an upgrade already in flight — the candidate's on-disk quality doesn't
  // change until that import lands, so it would otherwise be re-grabbed every run. The
  // upgradeFromQuality gate below stops an equal-or-worse release from replacing the existing file.
  // "Pause grabs at quota" holds here too: upgrades are usually the largest files of all.
  const overQuota = new Map<number, boolean>();
  const targets: BulkSearchTarget[] = [];
  for (const c of candidates) {
    if (await isAlreadyQueued(c.mediaItemId, c.episodeId ?? null, c.subItemId ?? null)) continue;
    if (!overQuota.has(c.mediaItemId)) {
      const row = (await db.prepare("SELECT root_folder_id FROM media_items WHERE id = ?").get(c.mediaItemId)) as
        | { root_folder_id: number | null }
        | undefined;
      overQuota.set(c.mediaItemId, await isRootFolderOverQuota(row?.root_folder_id ?? null));
    }
    if (overQuota.get(c.mediaItemId)) continue;
    targets.push({
      mediaItemId: c.mediaItemId,
      episodeId: c.episodeId ?? null,
      subItemId: c.subItemId ?? null,
      upgradeFromQuality: c.currentQuality,
    });
  }
  if (targets.length === 0) return;
  // The same limits as the auto search: not those a few searches in a row found nothing for, the
  // longest unsearched first, and no more than a cycle's worth.
  const state = new Map<BulkSearchTarget, string>();
  const due: BulkSearchTarget[] = [];
  for (const t of targets) {
    const table = t.episodeId ? "episodes" : t.subItemId ? "sub_items" : "media_items";
    const row = (await db
      .prepare(`SELECT last_auto_searched_at, auto_search_misses, ${t.episodeId ? "air_date" : "release_date"} AS reference FROM ${table} WHERE id = ?`)
      .get(t.episodeId ?? t.subItemId ?? t.mediaItemId)) as { last_auto_searched_at: string | null; auto_search_misses: number | null; reference: string | null } | undefined;
    if (row && !leafDue(row, row.reference)) continue;
    state.set(t, row?.last_auto_searched_at ?? "");
    due.push(t);
  }
  const cap = config.autoSearchMaxPerCycle > 0 ? config.autoSearchMaxPerCycle : Infinity;
  const batch = due.sort((a, b) => (state.get(a)! < state.get(b)! ? -1 : state.get(a)! > state.get(b)! ? 1 : 0)).slice(0, cap);
  if (batch.length === 0) return;
  const results = await searchAndGrabTargets(batch, { automatic: true });
  const grabbed = results.filter((r) => r.grabbed).length;
  if (grabbed > 0) log.info(`[scheduler] auto-upgrade: grabbed ${grabbed} of ${candidates.length} upgrade candidate(s)`);
}

/**
 * Online Videos channels only ever get their video list populated once, at add time — there's no
 * Sonarr-style "new episode appeared" concept for them since a channel keeps posting indefinitely.
 * This re-lists every monitored channel's current uploads, inserts any video not already known as
 * a new sub-item, and — if a yt-dlp download client is configured — immediately grabs it, the same
 * way the manual per-video "Download" button does. Un-monitoring a channel (the same flag used
 * everywhere else in the app) is how an admin opts a channel out of this.
 */
export async function checkVideoChannels(): Promise<void> {
  const channels = (await db.prepare("SELECT * FROM media_items WHERE type = 'video' AND monitored = 1").all()) as any[];
  if (channels.length === 0) return;

  // Mapped like grab() does — the raw snake_case row would hand the adapter `audio_only`
  // where it reads `audioOnly`, so scheduled channel downloads ignored the audio-only setting.
  const ytClientRow = (await db.prepare("SELECT * FROM download_clients WHERE type = 'ytdlp' AND enabled = 1 LIMIT 1").get()) as any;
  const ytClient = ytClientRow ? downloadClientFromRow(ytClientRow) : null;
  // Videos past the direct-download budget stay monitored and missing; auto-search grabs them later.
  const budget = await directDownloadBudget(await rowsToDownloadClients());

  let newVideos = 0;
  for (const channel of channels) {
    // Not the ids merged in from other providers: a Vimeo channel with a matched YouTube id would be
    // listed as that YouTube channel, and a playlist as its channel's uploads.
    const externalIds = childListProviderIds(channel);
    if (!externalIds.youtube && !externalIds.youtubePlaylist) continue;

    let children;
    try {
      children = (await fetchCollectionChildrenFor(externalIds)).children;
    } catch (err) {
      log.warn(`[scheduler] video channel check failed for "${channel.title}":`, (err as Error).message);
      continue;
    }

    const existingIds = new Set(
      ((await db.prepare("SELECT external_id FROM sub_items WHERE media_item_id = ?").all(channel.id)) as { external_id: string | null }[])
        .map((r) => r.external_id)
        .filter((id): id is string => !!id)
    );

    for (const child of children) {
      if (!child.externalId || existingIds.has(child.externalId)) continue;
      const insertResult = await db
        .prepare(
          `INSERT INTO sub_items (media_item_id, title, release_date, external_id, external_provider, monitored)
           VALUES (?, ?, ?, ?, 'youtube', 1)`
        )
        .run(channel.id, child.title, child.releaseDate, child.externalId);
      newVideos++;

      if (ytClient && budget.available) {
        try {
          const sourceUrl = `https://www.youtube.com/watch?v=${child.externalId}`;
          const adapter = getDownloadClientAdapter(ytClient.type);
          const grab = await adapter.addDownload(ytClient, sourceUrl, ytClient.category, child.title);
          await db
            .prepare(
              `INSERT INTO queue (media_item_id, episode_id, sub_item_id, title, indexer_id, download_client_id, download_id, size, quality, status)
             VALUES (?, NULL, ?, ?, NULL, ?, ?, 0, NULL, 'queued')`
            )
            .run(channel.id, insertResult.lastInsertRowid, child.title, ytClient.id, grab.downloadId);
          await db.prepare(`INSERT INTO history (media_item_id, event_type, data) VALUES (?, 'grabbed', ?)`).run(
            channel.id,
            JSON.stringify({ title: child.title, source: sourceUrl })
          );
          budget.consume(ytClient);
          notifyGrabbed(channel.title, child.title, { mediaItemId: channel.id }).catch(() => {});
          notifyQueueChanged();
        } catch (err) {
          log.warn(`[scheduler] failed to auto-download new video "${child.title}":`, (err as Error).message);
        }
      }
    }
  }
  if (newVideos > 0) log.info(`[scheduler] video channel check: found ${newVideos} new video(s)`);
}

/**
 * Podcasts' equivalent of checkVideoChannels — a podcast keeps posting indefinitely, so there's
 * no Sonarr-style "new episode appeared" concept to react to, just "re-check the feed and see
 * what's new." Every monitored podcast's RSS feed is re-fetched, any `<enclosure>` not already
 * known as a sub-item is inserted, and — if an "http" download client is configured — grabbed
 * immediately via that enclosure's URL directly (no yt-dlp-style resolution step needed, since an
 * RSS enclosure is already a direct file URL). Un-monitoring a podcast opts it out.
 */
export async function checkPodcastFeeds(): Promise<void> {
  const podcasts = (await db.prepare("SELECT * FROM media_items WHERE type = 'podcast' AND monitored = 1").all()) as any[];
  if (podcasts.length === 0) return;

  const httpClientRow = (await db.prepare("SELECT * FROM download_clients WHERE type = 'http' AND enabled = 1 LIMIT 1").get()) as any;
  const httpClient = httpClientRow ? downloadClientFromRow(httpClientRow) : null;
  // Episodes past the direct-download budget stay monitored and missing; auto-search grabs them later.
  const budget = await directDownloadBudget(await rowsToDownloadClients());

  let newEpisodes = 0;
  for (const podcast of podcasts) {
    const externalIds = childListProviderIds(podcast);
    if (!externalIds.podcastFeed) continue;

    let children;
    try {
      children = (await fetchCollectionChildrenFor(externalIds)).children;
    } catch (err) {
      log.warn(`[scheduler] podcast feed check failed for "${podcast.title}":`, (err as Error).message);
      continue;
    }

    const existing = (await db
      .prepare("SELECT id, title, release_date, external_id FROM sub_items WHERE media_item_id = ?")
      .all(podcast.id)) as { id: number; title: string; release_date: string | null; external_id: string | null }[];
    const existingIds = new Set(existing.map((r) => r.external_id).filter((id): id is string => !!id));
    const feedUrls = new Set(children.map((c) => c.externalId).filter((id): id is string => !!id));

    for (const child of children) {
      if (!child.externalId || existingIds.has(child.externalId)) continue;
      // Feeds that rotate enclosure URLs (tracking prefixes, signed query strings, a new host) would
      // otherwise hand every episode back as new: the same episode is the one whose old URL left the feed.
      const moved = child.releaseDate
        ? existing.find(
            (r) => r.title === child.title && r.release_date === child.releaseDate && !!r.external_id && !feedUrls.has(r.external_id)
          )
        : undefined;
      if (moved) {
        await db.prepare("UPDATE sub_items SET external_id = ? WHERE id = ?").run(child.externalId, moved.id);
        moved.external_id = child.externalId;
        existingIds.add(child.externalId);
        continue;
      }
      const insertResult = await db
        .prepare(
          `INSERT INTO sub_items (media_item_id, title, release_date, external_id, external_provider, monitored)
           VALUES (?, ?, ?, ?, 'rss', 1)`
        )
        .run(podcast.id, child.title, child.releaseDate, child.externalId);
      newEpisodes++;

      if (httpClient && budget.available) {
        try {
          const adapter = getDownloadClientAdapter(httpClient.type);
          const grab = await adapter.addDownload(httpClient, child.externalId, httpClient.category, child.title);
          await db
            .prepare(
              `INSERT INTO queue (media_item_id, episode_id, sub_item_id, title, indexer_id, download_client_id, download_id, size, quality, status)
             VALUES (?, NULL, ?, ?, NULL, ?, ?, 0, NULL, 'queued')`
            )
            .run(podcast.id, insertResult.lastInsertRowid, child.title, httpClient.id, grab.downloadId);
          await db.prepare(`INSERT INTO history (media_item_id, event_type, data) VALUES (?, 'grabbed', ?)`).run(
            podcast.id,
            JSON.stringify({ title: child.title, source: child.externalId })
          );
          budget.consume(httpClient);
          notifyGrabbed(podcast.title, child.title, { mediaItemId: podcast.id }).catch(() => {});
          notifyQueueChanged();
        } catch (err) {
          log.warn(`[scheduler] failed to auto-download new podcast episode "${child.title}":`, (err as Error).message);
        }
      }
    }
  }
  if (newEpisodes > 0) log.info(`[scheduler] podcast feed check: found ${newEpisodes} new episode(s)`);
}

const DEFAULT_MAX_AUTO_RETRIES = 2;

/** Radarr/Sonarr's "Redownload failed" setting — "blocklistAndSearch" (default) tries the
 * next-best release automatically, up to a configurable retry cap; "blocklistOnly" just
 * blocklists and notifies, leaving the re-search to a person or the next scheduled auto-search
 * pass instead of the immediate automatic retry. */
function maxAutoRetries(): number {
  const configured = parseInt(getSetting("maxAutoRetries") ?? "", 10);
  return Number.isFinite(configured) && configured >= 0 ? configured : DEFAULT_MAX_AUTO_RETRIES;
}

/**
 * A failed grab (either the download client reported failure, or the file couldn't be imported
 * afterward) blocklists the release that failed and, unless "Redownload failed" is set to
 * blocklist-only, tries the next-best result for the same target — up to a configurable retry cap
 * — before giving up and notifying like before. This mirrors what an admin would do by hand — a
 * single bad release (fake, corrupt, wrong language) shouldn't need a person to notice and
 * manually re-search.
 *
 * `releaseAtFault: false` is for a download that died through no fault of its release (an AoNarr
 * restart cut it off): nothing is blocklisted or held against its group, the same release stays
 * eligible to be grabbed again, and the attempt doesn't use up one of the automatic retries.
 * `failureRecorded: true` is for another row tracking the same download, whose failure was already
 * held against its release group for the row before it: it isn't counted twice.
 */
export async function retryFailedGrab(
  match: QueueItem,
  reason: string,
  opts: { releaseAtFault?: boolean; failureRecorded?: boolean } = {}
): Promise<void> {
  const releaseAtFault = opts.releaseAtFault ?? true;
  const recordFailure = releaseAtFault && !opts.failureRecorded;
  const mediaRow = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(match.mediaItemId)) as any;
  const mediaTitle = mediaRow?.title ?? match.title;
  const notifyContext = {
    mediaItemId: match.mediaItemId,
    episodeIds: match.episodeId ? [match.episodeId] : undefined,
    release: { title: match.title, size: match.size, quality: match.quality, protocol: match.protocol },
    downloadClient: { downloadId: match.downloadId },
  };

  if (recordFailure || (releaseAtFault && !(await getBlocklistedTitles(match.mediaItemId)).has(match.title))) {
    await addToBlocklist({
      mediaItemId: match.mediaItemId,
      releaseTitle: match.title,
      indexerId: match.indexerId,
      reason,
      protocol: match.protocol,
      size: match.size,
      publishDate: match.publishDate,
      // The hash the client resolved for the torrent stands in when the indexer gave none (many proxies
      // don't): the same torrent from another indexer or under another title is then blocked too.
      infoHash: match.infoHash ?? (match.protocol === "torrent" && /^[0-9a-f]{40}$/i.test(match.downloadId ?? "") ? match.downloadId!.toLowerCase() : null),
    });
  }
  await db.prepare("INSERT INTO history (media_item_id, event_type, data) VALUES (?, 'failed', ?)").run(
    match.mediaItemId,
    JSON.stringify({ title: match.title, reason, ...queueHistoryFields(match) })
  );
  if (recordFailure) await recordGroupFailure(parseReleaseTitle(match.title).releaseGroup);

  if (
    !mediaRow ||
    getSetting("failedDownloadBehavior") === "blocklistOnly" ||
    // Sonarr's "Redownload failed from interactive search": a release the admin picked by hand is not replaced by another when it is off.
    (match.grabSource === "interactive" && getSetting("redownloadFailedInteractive") === "0") ||
    (releaseAtFault && match.retryCount >= maxAutoRetries())
  ) {
    await notifyFailed(mediaTitle, reason, notifyContext);
    return;
  }

  try {
    const item = mediaItemFromRow(mediaRow) as MediaItem;
    // A direct yt-dlp/RSS grab has no alternative release on any indexer: searching them for its
    // title grabs whatever torrent shares a few of its words. Auto-search retries it after a cooldown.
    const clientRow = match.downloadClientId
      ? ((await db.prepare("SELECT type FROM download_clients WHERE id = ?").get(match.downloadClientId)) as { type: string } | undefined)
      : undefined;
    if (clientRow?.type === "ytdlp") {
      await notifyFailed(mediaTitle, reason, notifyContext);
      return;
    }
    if (await isRootFolderOverQuota(item.rootFolderId)) {
      await notifyFailed(mediaTitle, `${reason} (not retried: its root folder is at its configured quota or below its minimum free space)`, notifyContext);
      return;
    }
    // A failed discography has no single album to look another release up for: it is blocklisted (above), and the
    // albums it was for, and the discography search, are woken so the next cycle looks for them again.
    if (item.type === "artist" && !match.subItemId && !match.episodeId && match.seasonNumber == null && parseReleaseTitle(match.title).discography) {
      for (const id of await queueTargetIds(match.id)) await wakeLeaf("sub_items", id);
      await wakeSeason(item.id, DISCOGRAPHY_SEARCH_KEY);
      await notifyFailed(mediaTitle, `${reason} (the albums it was for are searched again)`, notifyContext);
      return;
    }
    // A failed collection of books is the same: blocklisted above, its books and the collection search woken.
    if (COLLECTION_ITEM_TYPES.has(item.type) && !match.subItemId && !match.episodeId && match.seasonNumber == null && parseReleaseTitle(match.title).collection) {
      for (const id of await queueTargetIds(match.id)) await wakeLeaf("sub_items", id);
      await wakeSeason(item.id, COLLECTION_SEARCH_KEY);
      await notifyFailed(mediaTitle, `${reason} (the books it was for are searched again)`, notifyContext);
      return;
    }
    const profile = await getQualityProfile(item.qualityProfileId);
    const blocklisted = await getBlocklistedTitles(item.id);

    let episodeTarget: ReleaseTarget | null = null;
    let identity: TargetIdentity | null = null;
    let name: TargetName | null = null;
    let seasonPack: number | null = null;
    let releaseSeason: number | null = null;
    let seasonEpisodes: number[] | null = null;
    let plan: SearchPlan;
    if (match.episodeId) {
      const ep = (await db.prepare("SELECT * FROM episodes WHERE id = ?").get(match.episodeId)) as any;
      if (!ep) throw new Error("episode no longer exists");
      plan = await episodePlanFor(item, ep);
      episodeTarget = plan.target;
      identity = targetIdentityOf(item);
      name = { title: item.title };
    } else if (match.subItemId) {
      const sub = (await db.prepare("SELECT * FROM sub_items WHERE id = ?").get(match.subItemId)) as any;
      if (!sub) throw new Error("sub-item no longer exists");
      if (directSourceFor(item, sub)) {
        await notifyFailed(mediaTitle, reason, notifyContext);
        return;
      }
      plan = subItemPlanFor(item, sub);
      name = { title: sub.title, parentTitle: item.title, siblingTitles: await siblingTitlesOf(item, sub.id), ...(await yearFieldsOf(item, sub)) };
    } else if (match.seasonNumber != null && getMediaTypeConfig(item.type).shape === "episodic") {
      seasonPack = match.seasonNumber;
      // A season search can grab a single-episode release too. Its replacement only has to cover
      // the same episode(s) — a still-airing season often has no full pack to offer yet.
      const failed = parseReleaseTitle(match.title);
      if (!failed.isFullSeason && failed.episodeNumbers?.length) seasonEpisodes = failed.episodeNumbers;
      // The queue row has the aired season; a replacement calls its season by the scene's number, as the failed release did.
      releaseSeason = failed.seasonNumber ?? seasonPack;
      plan = await seasonPlanFor(item, releaseSeason, seasonEpisodes ? seasonEpisodes[0] : null);
      // The season filter below only checks the season number: without the identity gate another
      // show's "S02.COMPLETE" would replace the failed pack.
      identity = targetIdentityOf(item);
      name = { title: item.title };
    } else {
      plan = await singlePlanFor(item);
      identity = targetIdentityOf(item);
      name = { title: item.title };
    }

    // Retrying a failed upgrade must still be an upgrade: the next-best release is often the quality
    // already on disk, or worse, and importing it would replace the existing file.
    const onDisk =
      seasonPack === null
        ? await existingFileQuality(item, match.episodeId, match.subItemId)
        : await seasonFileQuality(item.id, seasonPack, seasonEpisodes, rankingOf(profile));
    if (onDisk !== undefined && !usesQualityTiers(item.type)) {
      await notifyFailed(mediaTitle, `${reason} (not retried: it already has a file)`, notifyContext);
      return;
    }
    if (onDisk !== undefined && meetsCutoff(onDisk, profile?.cutoff ?? "", rankingOf(profile))) {
      log.info(`[scheduler] retry grabbed nothing for "${mediaTitle}": it already meets the profile's cutoff (${profile!.cutoff})`);
      await notifyFailed(mediaTitle, `${reason} (not retried: it already meets the profile's cutoff (${profile!.cutoff}))`, notifyContext);
      return;
    }

    const indexers = await rowsToIndexers();
    // A retry is a search the RSS sync will not repeat: the plain feeds are looked through too.
    const searchResults = await searchAllIndexers(indexers, plan.query, item.type, false, plan.ids, { ...searchHintsOf(plan, item.id), includeFeeds: true });
    // A season-search grab's replacement has to be a full pack of that same season (or cover the
    // same episodes): with no target, chooseBestResult would accept any release of the show, which
    // the importer can't place.
    const results =
      seasonPack === null
        ? searchResults
        : searchResults.filter((r) => {
            const parsed = parseReleaseTitle(r.title);
            if (parsed.seasonNumber !== releaseSeason) return false;
            const range = parsed.episodeRange;
            if (parsed.isFullSeason) return !range || (!!seasonEpisodes && seasonEpisodes.every((e) => e >= range[0] && e <= range[1]));
            return !!seasonEpisodes && seasonEpisodes.every((e) => parsed.episodeNumbers?.includes(e));
          });
    const delayProfiles = await loadDelayProfiles();
    const delayProfile = pickDelayProfile(delayProfiles, await tagIdsForMediaItem(item.id));
    const clients = await rowsToDownloadClients();
    const outcome = await grabBestRelease(
      results,
      clients,
      (remaining) =>
        chooseBestResult(
          remaining,
          profile?.allowedQualities ?? [],
          profile?.cutoff ?? "",
          item.qualityProfileId,
          profile?.minFormatScore ?? 0,
          episodeTarget,
          blocklisted,
          item.type,
          delayProfile,
          identity,
          item.id,
          { clients, upgradeFromRank: onDisk === undefined ? null : qualityRank(onDisk), name, indexers, label: mediaTitle, pack: packContextFor(item, plan) }
        ),
      (client, chosen) =>
        grab(client, item, match.episodeId, match.subItemId, chosen, match.retryCount + (releaseAtFault ? 1 : 0), seasonPack, "retry"),
      { itemId: item.id, indexers }
    );
    if (!outcome) {
      const why = whyNothingGrabbed(results, clients, clients, onDisk, undefined, await tagIdsForMediaItem(item.id));
      log.info(`[scheduler] retry found nothing to grab for "${mediaTitle}" (${why}) — notifying instead`);
      const detail = why === "No matching results" ? "no other releases found" : why.charAt(0).toLowerCase() + why.slice(1);
      await notifyFailed(mediaTitle, `${reason} (retried, ${detail})`, notifyContext);
      return;
    }

    // Superseded either way — by the replacement grab() just queued, or by a queued download that
    // already covers the target — and would otherwise linger in the queue forever, which was the
    // other half of the queue-never-clears-out bug this fixes.
    await db.prepare("DELETE FROM queue WHERE id = ?").run(match.id);
    notifyQueueChanged();
    log.info(
      outcome.grabbed
        ? `[scheduler] retried failed grab for "${mediaTitle}" with "${outcome.chosen.result.title}"`
        : `[scheduler] failed grab for "${mediaTitle}" is already covered by another queued download`
    );
  } catch (err) {
    log.warn(`[scheduler] retry failed for "${mediaTitle}":`, (err as Error).message);
    await notifyFailed(mediaTitle, reason, notifyContext);
  }
}

const UNRESOLVED_TORRENT_TIMEOUT_MS = 30 * 60 * 1000;

/** Permission, free-space and name-length failures: whichever path they name, every other release
 * would fail the same way. */
const ENVIRONMENT_ERRNOS = new Set(["EACCES", "EPERM", "EROFS", "ENOSPC", "EDQUOT", "ENAMETOOLONG"]);

function isSameOrInside(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Whether an import failed on the library side — the destination isn't writable, is full or
 * read-only, or is missing — rather than because of what was downloaded. Blocklisting the release
 * and grabbing another for such a failure only burned through good releases, each failing the same.
 */
async function isLibrarySideImportError(err: unknown): Promise<boolean> {
  const e = err as (NodeJS.ErrnoException & { dest?: string }) | null;
  if (!e || typeof e.code !== "string") return false;
  if (ENVIRONMENT_ERRNOS.has(e.code)) return true;
  if (e.code !== "ENOENT") return false;
  // A rename/copy/link names its source in `path`: a source that's gone (removed at the client) is
  // the download's problem, and another release may well import.
  if (e.dest) return !!e.path && fs.existsSync(e.path);
  if (!e.path) return false;
  const roots = (await db.prepare("SELECT path FROM root_folders").all()) as { path: string }[];
  return roots.some((r) => isSameOrInside(e.path!, r.path));
}

/** When each active queue row was first seen flagged stalled by its client (qBittorrent fetching
 * metadata or finding no peers, slskd waiting on a remote queue) since it was last seen moving or
 * unflagged. Lost on a restart, which only delays spotting a stalled download. */
const stalledSince = new Map<number, number>();

function trackStalledFlag(queueId: number, flagged: boolean): void {
  if (!flagged) stalledSince.delete(queueId);
  else if (!stalledSince.has(queueId)) stalledSince.set(queueId, Date.now());
}

/** What a client says about an active row beyond its progress: held paused or queued, or a warning that
 * is the client's own (a full disk), with when it was first seen. In memory like the stalled flags: a
 * restart loses it, and the next poll sets it again. */
interface ClientNote {
  paused: boolean;
  warning: string | null;
  since: number;
  notified: boolean;
}
const clientNotes = new Map<number, ClientNote>();
/** A warning that outlasts this long is put in front of the admin once; the download is still kept. */
const CLIENT_WARNING_NOTIFY_MS = 24 * 3_600_000;

function trackClientNote(match: QueueItem, status: PolledStatus): void {
  const paused = status.status === "downloading" && status.paused === true;
  const warning = status.status === "downloading" && status.warning ? status.warning : null;
  if (!paused && !warning) {
    clientNotes.delete(match.id);
    return;
  }
  const previous = clientNotes.get(match.id);
  if (warning && previous?.warning !== warning) {
    log.warn(`[scheduler] "${match.title}": ${warning}; the download is kept, not failed or blocklisted`);
  }
  const note: ClientNote = {
    paused,
    warning,
    since: previous && previous.warning === warning && previous.paused === paused ? previous.since : Date.now(),
    notified: previous && previous.warning === warning ? previous.notified : false,
  };
  clientNotes.set(match.id, note);
  if (warning && !note.notified && Date.now() - note.since >= CLIENT_WARNING_NOTIFY_MS) {
    note.notified = true;
    notifyManualInteractionRequired(match.title, `${warning} (for over a day)`, { mediaItemId: match.mediaItemId }).catch((e) => log.warn("[scheduler] notification failed:", e.message));
  }
}

/**
 * The state a client reports for a row and the sentence that goes with it (Sonarr's trackedDownloadState and
 * statusMessages, simplified): downloading, paused (held or waiting its turn), stalled (active but receiving
 * nothing), warning (the client's own problem, such as a full disk), completed or failed (with its reason).
 */
export function clientStateOf(status: Pick<QueueStatusUpdate, "status" | "paused" | "stalled" | "warning" | "failureReason">): {
  state: "downloading" | "paused" | "stalled" | "warning" | "completed" | "failed";
  message: string | null;
} {
  if (status.status === "completed") return { state: "completed", message: null };
  if (status.status === "failed") return { state: "failed", message: status.failureReason ?? null };
  if (status.warning) return { state: "warning", message: status.warning };
  if (status.paused) return { state: "paused", message: "Paused or waiting its turn at the download client" };
  if (status.stalled) return { state: "stalled", message: "Stalled: the client reports no connections or no data" };
  return { state: "downloading", message: null };
}

/** What the client reports about a queue row beyond its progress, for the Activity page: "paused" or
 * "queued" while the client holds it, or the client's warning. Null for a row nothing is wrong with. */
export function queueClientNote(queueId: number): string | null {
  const note = clientNotes.get(queueId);
  if (!note) return null;
  return note.warning ?? (note.paused ? "Paused or waiting its turn at the download client" : null);
}

/** queue.import_resume_state: whether the one automatic retry of an import a restart cut off is
 * still to come (resumeInterruptedImports). A Manual import running is never retried that way: the
 * automatic importer would pick its own file and quality rather than the ones the admin chose. */
const IMPORT_RESUME_NONE = 0;
const IMPORT_RESUME_PENDING = 1;
const IMPORT_RESUME_USED = 2;
const IMPORT_RESUME_MANUAL = 3;

const INTERRUPTED_TWICE_REASON = "Import was interrupted by a restart twice — use Manual import";
const MANUAL_INTERRUPTED_REASON = "Manual import was interrupted by a restart — run it again";

/** A parked reason ends with the note of its last retry: "(retried after a restart: ...)", "(retried automatically: ...)",
 * "(retried after the library scan: ...)" or "(tried again: ...)" (a download that waited for an episode title). */
const RETRY_NOTE_SUFFIX = / \((?:retried|tried again)\b[\s\S]*$/;

/** The reason without that note, so a retry that fails the same way again writes the very same reason (it neither grows by
 * a note each time nor tells the admin again), whichever of the retriers wrote the note. */
function withoutRetryNote(reason: string): string {
  return reason.replace(RETRY_NOTE_SUFFIX, "");
}

/**
 * Imports a row its client reports completed as the only import of that row in flight: an admin's
 * Retry import or Manual import of it races on the same files, and whichever finishes first deletes
 * the row and the client's data while the other is still copying. Resolves true once imported.
 * `sharedDownloadImported`: another row tracking the same download was imported in this poll and
 * took its files, so this row failing says nothing about the release. The row's import_started_at
 * is already set; a successful import deletes the row, and a skip or a failure clears it.
 */
/** `keepForManual`: the row had already been left for a manual import before a restart cut off a
 * retry of it, so a failure goes back to waiting for the admin instead of blocklisting the release. */
async function importCompletedDownload(
  match: QueueItem,
  sharedDownloadImported: boolean,
  keepForManual = false,
  retryNote = "retried after a restart"
): Promise<boolean> {
  let imported = false;
  const ran = await withQueueImportLock(match.id, async () => {
    try {
      await importQueueItem(match.id);
      imported = true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const skipped = err instanceof ImportSkippedError;
      // Only a fault of the release itself fails it, blocklists it and grabs another: nothing importable
      // in its folder, or its source gone at the client. Anything else (a flaky share, a timeout, a
      // placement bug, a database error) is not the release's: the completed download stays and waits for
      // a manual import, as in Sonarr's import-blocked state, instead of burning a good release.
      // A source that is gone only counts while the downloads folder itself is there: an unmounted or empty
      // share makes every download look gone.
      const sourceGone = (err as NodeJS.ErrnoException)?.code === "ENOENT" && !(await isLibrarySideImportError(err)) && downloadsFolderHasEntries();
      const releaseFault = err instanceof ReleaseFaultError || sourceGone;
      if (skipped || sharedDownloadImported || keepForManual || !releaseFault) {
        // Left 'completed' for a manual import. A reason that is not a release's or a policy's (the generic
        // "Couldn't place the file") is retried a few times by retryTransientParkedImports.
        const reason = skipped
          ? message
          : sharedDownloadImported
          ? `Another queue entry for the same download was already imported: ${message}`
          : keepForManual && match.importSkippedReason
          ? `${withoutRetryNote(match.importSkippedReason)} (${retryNote}: ${message})`
          : `Couldn't place the file: ${message}`;
        log.info(`[scheduler] import skipped for "${match.title}": ${reason}`);
        await db.prepare(`UPDATE queue SET import_started_at = NULL, import_skipped_reason = ?, updated_at = ${nowExpr(db)} WHERE id = ?`).run(reason, match.id);
        // A recent episode waiting for its title is Sonarr's "import pending": it sorts itself out, so nobody is told.
        if (err instanceof EpisodeTitleHoldError) return;
        // A retry that ends with the reason the admin was already told about is not news.
        if (reason === match.importSkippedReason) return;
        const mediaRow = (await db.prepare("SELECT title FROM media_items WHERE id = ?").get(match.mediaItemId)) as
          | { title: string }
          | undefined;
        notifyManualInteractionRequired(mediaRow?.title ?? match.title, reason, { mediaItemId: match.mediaItemId }).catch((e) =>
          log.warn("[scheduler] notification failed:", e.message)
        );
        return;
      }
      log.warn(`[scheduler] import failed for "${match.title}":`, message);
      // A row removed meanwhile, or already moved on by someone else, leaves nothing to fail or retry.
      const failed = await db
        .prepare(`UPDATE queue SET status = 'failed', import_started_at = NULL, updated_at = ${nowExpr(db)} WHERE id = ? AND status = 'completed'`)
        .run(match.id);
      if (failed.changes === 0) return;
      notifyQueueChanged();
      await retryFailedGrab(match, message);
    }
  });
  if (!ran) log.info(`[scheduler] "${match.title}" is being imported or removed from Activity; leaving it to that`);
  return imported;
}

/**
 * Where a poll's imports run. Inline (the default, and what the tests use): the poll waits for each import before it
 * goes on. On the import lane (`background`, what the Queue Poll job uses): the poll hands the import over and goes
 * on polling, so a RAR extraction of up to two hours or a multi-GB copy across devices no longer freezes every
 * client's progress. The lane runs one import at a time, so imports still never run side by side.
 */
interface PollContext {
  background: boolean;
}
const INLINE_POLL: PollContext = { background: false };

/** Rows waiting for, or running on, the import lane: the next poll must not hand them over a second time. */
const importLaneIds = new Set<number>();
let importLaneTail: Promise<void> = Promise.resolve();
let importLaneDepth = 0;

/** Whether the import lane has an import running or waiting (shutdown and restore wait for it as for the poll itself). */
export function importLaneBusy(): boolean {
  return importLaneDepth > 0;
}

/** Runs `work` after the imports already on the lane. It never rejects; once the jobs are stopped (a shutdown or a
 * restore) it starts nothing new: a row it skips keeps its claim, which resumeInterruptedImports hands back at the next start. */
function enqueueImport(rowIds: number[], work: () => Promise<void>): void {
  for (const id of rowIds) importLaneIds.add(id);
  importLaneDepth++;
  importLaneTail = importLaneTail.then(async () => {
    try {
      if (isJobsStopped()) return;
      await work();
    } catch (err) {
      log.warn("[scheduler] an import on the import lane failed unexpectedly:", (err as Error).message);
    } finally {
      for (const id of rowIds) importLaneIds.delete(id);
      importLaneDepth--;
    }
  });
}

/** A test hook: resolves when everything handed to the import lane so far has finished. */
export function whenImportLaneIdle(): Promise<void> {
  return importLaneTail;
}

/** A Manual import that has ended takes the row back to never having been resumed. */
const MANUAL_IMPORT_ENDED = `import_resume_state = CASE WHEN import_resume_state = ${IMPORT_RESUME_MANUAL} THEN ${IMPORT_RESUME_NONE} ELSE import_resume_state END`;

/**
 * Marks an import Activity runs on a queue row (Retry import, Manual import) as started, like the
 * poller's own, so a restart during it is caught too: a Retry import is then retried by the poller,
 * a Manual import (`manual`) left for the admin. Either stands in for an automatic retry still
 * waiting for the poller, which then doesn't run on top of it.
 */
export async function markQueueImportStarted(queueId: number, manual = false): Promise<void> {
  const resumeState = manual
    ? String(IMPORT_RESUME_MANUAL)
    : `CASE WHEN import_resume_state = ${IMPORT_RESUME_PENDING} THEN ${IMPORT_RESUME_USED}
         WHEN import_resume_state = ${IMPORT_RESUME_MANUAL} THEN ${IMPORT_RESUME_NONE} ELSE import_resume_state END`;
  await db
    .prepare(`UPDATE queue SET import_started_at = ${nowExpr(db)}, import_resume_state = ${resumeState} WHERE id = ?`)
    .run(queueId);
}

/** Clears the mark markQueueImportStarted set, for an Activity import that failed; a skip also
 * records why. */
export async function markQueueImportFailed(queueId: number, err: unknown): Promise<void> {
  if (err instanceof ImportSkippedError) {
    await db
      .prepare(`UPDATE queue SET import_started_at = NULL, import_skipped_reason = ?, ${MANUAL_IMPORT_ENDED} WHERE id = ?`)
      .run(err.message, queueId);
  } else {
    await db.prepare(`UPDATE queue SET import_started_at = NULL, ${MANUAL_IMPORT_ENDED} WHERE id = ?`).run(queueId);
  }
}

/**
 * Hands each 'completed' queue row whose import a restart or shutdown cut off (import_started_at
 * still set) back to the queue poller, which imports it once more (resumePendingImports). One cut
 * off again after that, and a Manual import cut off, are left for the admin. Rows whose import was
 * skipped, and rows from before import_started_at existed, don't have it set, so they are neither
 * re-run nor re-notified. Runs at startup, before the first poll.
 */
export async function resumeInterruptedImports(): Promise<void> {
  const manualCutOff = await db
    .prepare(
      `UPDATE queue SET import_started_at = NULL, import_skipped_reason = ?, import_resume_state = ${IMPORT_RESUME_NONE}, updated_at = ${nowExpr(db)}
       WHERE status = 'completed' AND import_started_at IS NOT NULL AND import_resume_state = ${IMPORT_RESUME_MANUAL}`
    )
    .run(MANUAL_INTERRUPTED_REASON);
  const cutOffTwice = await db
    .prepare(
      `UPDATE queue SET import_started_at = NULL, import_skipped_reason = ?, updated_at = ${nowExpr(db)}
       WHERE status = 'completed' AND import_started_at IS NOT NULL AND import_resume_state <> ${IMPORT_RESUME_NONE}`
    )
    .run(INTERRUPTED_TWICE_REASON);
  const resumed = await db
    .prepare(
      `UPDATE queue SET import_started_at = NULL, import_resume_state = ${IMPORT_RESUME_PENDING}, updated_at = ${nowExpr(db)}
       WHERE status = 'completed' AND import_started_at IS NOT NULL AND import_resume_state = ${IMPORT_RESUME_NONE}`
    )
    .run();
  // An Activity import of a failed row leaves it failed whether or not it finished.
  await db
    .prepare(`UPDATE queue SET import_started_at = NULL, ${MANUAL_IMPORT_ENDED} WHERE import_started_at IS NOT NULL AND status <> 'completed'`)
    .run();
  const leftForAdmin = manualCutOff.changes + cutOffTwice.changes;
  if (resumed.changes > 0) log.info(`[scheduler] ${resumed.changes} import(s) cut off by a restart will be retried by the queue poller`);
  if (leftForAdmin > 0) log.warn(`[scheduler] ${leftForAdmin} import(s) cut off by a restart are left for a manual import`);
  if (resumed.changes > 0 || leftForAdmin > 0) notifyQueueChanged();
}

/** When a parked import was last tried again by retryTransientParkedImports, and how many times. */
const parkedRetries = new Map<number, { attempts: number; nextAt: number }>();
/** The waits before the automatic retries of an import that hit an unexpected error: a flaky share or a
 * timeout usually clears in minutes. After the last one the row stays parked for the admin. */
const PARKED_RETRY_DELAYS_MS = [15 * 60_000, 60 * 60_000, 6 * 3_600_000];

/**
 * A completed download whose import hit an unexpected error is parked for a manual import (importCompletedDownload).
 * That error was most often transient (EIO, ESTALE or a timeout on a network share), and a parked row holds its
 * target from every search, so it is tried again after 15 minutes, an hour and six hours. A skip with a reason of
 * its own (not an upgrade, identity mismatch, no root folder) is deterministic and is left to the admin.
 */
async function retryTransientParkedImports(ctx: PollContext = INLINE_POLL): Promise<void> {
  const rows = (
    (await db
      .prepare("SELECT * FROM queue WHERE status = 'completed' AND import_started_at IS NULL AND import_skipped_reason LIKE ? ORDER BY id")
      .all("Couldn't place the file:%")) as any[]
  ).map(queueItemFromRow) as QueueItem[];
  const parkedIds = new Set(rows.map((r) => r.id));
  for (const id of parkedRetries.keys()) if (!parkedIds.has(id)) parkedRetries.delete(id);
  for (const match of rows) {
    if (ctx.background && importLaneIds.has(match.id)) continue;
    const entry = parkedRetries.get(match.id);
    if (!entry) {
      parkedRetries.set(match.id, { attempts: 0, nextAt: Date.now() + PARKED_RETRY_DELAYS_MS[0] });
      continue;
    }
    if (Date.now() < entry.nextAt) continue;
    if (entry.attempts >= PARKED_RETRY_DELAYS_MS.length) {
      entry.nextAt = Number.POSITIVE_INFINITY;
      notifyManualInteractionRequired(match.title, `${match.importSkippedReason} (automatic retries used up; import it by hand)`, { mediaItemId: match.mediaItemId }).catch((e) =>
        log.warn("[scheduler] notification failed:", e.message)
      );
      continue;
    }
    entry.attempts += 1;
    // After the last try the next poll says the retries are used up (and is the only one that does).
    entry.nextAt = Date.now() + (PARKED_RETRY_DELAYS_MS[entry.attempts] ?? 0);
    const tryNumber = entry.attempts;
    const attempt = async () => {
      const claimed = await db
        .prepare(`UPDATE queue SET import_started_at = ${nowExpr(db)} WHERE id = ? AND status = 'completed' AND import_started_at IS NULL`)
        .run(match.id);
      if (claimed.changes === 0) return;
      notifyQueueChanged();
      log.info(`[scheduler] retrying the parked import of "${match.title}" (try ${tryNumber} of ${PARKED_RETRY_DELAYS_MS.length})`);
      await importCompletedDownload(match, false, true, "retried automatically");
    };
    if (ctx.background) enqueueImport([match.id], attempt);
    else await attempt();
  }
}

/** When each queue row held for an episode title was last looked at again (in memory: a restart allows one more look, which is harmless). */
const titleHoldTriedAt = new Map<number, number>();
/** How often a download that waits for an episode title is tried again. */
let titleHoldRetryMs = 10 * 60_000;

/** Test-only: how often held downloads are tried again. */
export function __setEpisodeTitleRetryMsForTests(ms: number): void {
  titleHoldRetryMs = ms;
}

/**
 * An automatic import held because a recent episode has no title yet (episodeTitleRequired) is tried again every ten
 * minutes: a metadata refresh may have named the episode by then, or two days have passed since it aired, or the admin
 * has switched the setting off. The import itself decides again; a row still waiting is held with a fresh message and
 * no notification, and one that now imports is cleared like any other.
 */
async function retryHeldForEpisodeTitles(ctx: PollContext = INLINE_POLL): Promise<void> {
  const rows = (
    (await db
      .prepare("SELECT * FROM queue WHERE status = 'completed' AND import_started_at IS NULL AND import_skipped_reason LIKE ? ORDER BY id")
      .all(`${EPISODE_TITLE_HOLD_PREFIX}%`)) as any[]
  ).map(queueItemFromRow) as QueueItem[];
  const heldIds = new Set(rows.map((r) => r.id));
  for (const id of titleHoldTriedAt.keys()) if (!heldIds.has(id)) titleHoldTriedAt.delete(id);
  for (const match of rows) {
    if (ctx.background && importLaneIds.has(match.id)) continue;
    const last = titleHoldTriedAt.get(match.id) ?? sqlTimeToMs(match.updatedAt);
    // A time that cannot be read starts the wait now, rather than trying the import again on every poll.
    if (!Number.isFinite(last)) {
      titleHoldTriedAt.set(match.id, Date.now());
      continue;
    }
    if (Date.now() - last < titleHoldRetryMs) continue;
    titleHoldTriedAt.set(match.id, Date.now());
    const attempt = async () => {
      const claimed = await db
        .prepare(`UPDATE queue SET import_started_at = ${nowExpr(db)} WHERE id = ? AND status = 'completed' AND import_started_at IS NULL`)
        .run(match.id);
      if (claimed.changes === 0) return;
      notifyQueueChanged();
      log.info(`[scheduler] trying the import of "${match.title}" again, which was waiting for an episode title`);
      await importCompletedDownload(match, false, true, "tried again");
    };
    if (ctx.background) enqueueImport([match.id], attempt);
    else await attempt();
  }
}

/** Parked because the file was already at its destination and no library entry owned it (importer.ts destinationRefusedMessage). */
const UNTRACKED_DESTINATION_REASON = "%no library entry tracks it%";
/** The full scan each such row was last retried after (in memory: a restart allows one more retry, which is harmless). */
const retriedAfterScan = new Map<number, number>();

function sqlTimeToMs(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(value) ? value : `${value.replace(" ", "T")}Z`);
}

/**
 * An import refused because its destination holds a file no row owns is waiting for the library scan to link that
 * file (the message says "Scan the library to link it"). Once a full scan has finished after the row was parked, the
 * import is tried again, once per scan: the file is then either linked (an upgrade or the same release, which the
 * normal rules decide) or still unowned (the row stays parked, with the same reason and no second notification).
 */
async function retryParkedAfterScan(ctx: PollContext = INLINE_POLL): Promise<void> {
  const rows = (
    (await db
      .prepare("SELECT * FROM queue WHERE status = 'completed' AND import_started_at IS NULL AND import_skipped_reason LIKE ? ORDER BY id")
      .all(UNTRACKED_DESTINATION_REASON)) as any[]
  ).map(queueItemFromRow) as QueueItem[];
  const parkedIds = new Set(rows.map((r) => r.id));
  for (const id of retriedAfterScan.keys()) if (!parkedIds.has(id)) retriedAfterScan.delete(id);
  if (rows.length === 0) return;
  const scanAt = Date.parse(getSetting("lastFullScanAt") || "");
  if (!Number.isFinite(scanAt)) return;
  for (const match of rows) {
    if (ctx.background && importLaneIds.has(match.id)) continue;
    const parkedAt = sqlTimeToMs(match.updatedAt);
    if (Number.isFinite(parkedAt) && scanAt <= parkedAt) continue;
    if ((retriedAfterScan.get(match.id) ?? 0) >= scanAt) continue;
    retriedAfterScan.set(match.id, scanAt);
    const attempt = async () => {
      const claimed = await db
        .prepare(`UPDATE queue SET import_started_at = ${nowExpr(db)} WHERE id = ? AND status = 'completed' AND import_started_at IS NULL`)
        .run(match.id);
      if (claimed.changes === 0) return;
      notifyQueueChanged();
      log.info(`[scheduler] retrying the parked import of "${match.title}" after the library scan`);
      await importCompletedDownload(match, false, true, "retried after the library scan");
    };
    if (ctx.background) enqueueImport([match.id], attempt);
    else await attempt();
  }
}

/** Imports the rows resumeInterruptedImports handed back, through the same path as a download its
 * client has just reported complete; claiming each first makes this its one automatic retry. */
async function resumePendingImports(ctx: PollContext = INLINE_POLL): Promise<void> {
  const pending = (
    (await db
      .prepare(`SELECT * FROM queue WHERE status = 'completed' AND import_resume_state = ${IMPORT_RESUME_PENDING} AND import_started_at IS NULL ORDER BY id`)
      .all()) as any[]
  ).map(queueItemFromRow) as QueueItem[];
  for (const match of pending) {
    if (ctx.background && importLaneIds.has(match.id)) continue;
    // Claimed when its turn on the lane comes, not when it is handed over: a restart in between leaves it unclaimed,
    // so it is still entitled to its one retry.
    const attempt = async () => {
      const claimed = await db
        .prepare(
          `UPDATE queue SET import_resume_state = ${IMPORT_RESUME_USED}, import_started_at = ${nowExpr(db)}, updated_at = ${nowExpr(db)}
           WHERE id = ? AND status = 'completed' AND import_resume_state = ${IMPORT_RESUME_PENDING} AND import_started_at IS NULL`
        )
        .run(match.id);
      if (claimed.changes === 0) return;
      notifyQueueChanged();
      log.info(`[scheduler] retrying the import of "${match.title}", which a restart cut off`);
      await importCompletedDownload(match, false, !!match.importSkippedReason);
    };
    if (ctx.background) enqueueImport([match.id], attempt);
    else await attempt();
  }
}

type PolledStatus = QueueStatusUpdate & { stalled?: boolean };

/**
 * Poll download clients for progress on active queue items, and import completed ones. Every
 * client is asked at once, so a slow or unreachable one doesn't hold up the rest; what they report
 * is then handled one client after another, so imports never run side by side. With `background`, the imports go
 * to the import lane and the poll does not wait for them (see PollContext).
 */
export async function pollQueue(options: { background?: boolean } = {}) {
  const ctx: PollContext = options.background ? { background: true } : INLINE_POLL;
  try {
    await resumePendingImports(ctx);
  } catch (err) {
    log.warn("[scheduler] retrying interrupted imports failed:", (err as Error).message);
  }
  try {
    await retryTransientParkedImports(ctx);
  } catch (err) {
    log.warn("[scheduler] retrying parked imports failed:", (err as Error).message);
  }
  try {
    await retryParkedAfterScan(ctx);
  } catch (err) {
    log.warn("[scheduler] retrying imports parked until a library scan failed:", (err as Error).message);
  }
  try {
    await retryHeldForEpisodeTitles(ctx);
  } catch (err) {
    log.warn("[scheduler] retrying imports held for an episode title failed:", (err as Error).message);
  }

  const clients = await rowsToDownloadClients();
  const active = (
    // A grab Throttlearr holds is not at a client yet: there is nothing to ask the client about.
    (await db.prepare(`SELECT * FROM queue WHERE status IN ('queued','downloading') AND ${notWaitingAtGate()}`).all()) as any[]
  ).map(queueItemFromRow) as QueueItem[];
  const activeIds = new Set(active.map((q) => q.id));
  for (const id of stalledSince.keys()) if (!activeIds.has(id)) stalledSince.delete(id);
  for (const id of clientNotes.keys()) if (!activeIds.has(id)) clientNotes.delete(id);
  if (active.length === 0) return;

  const withRows = clients
    .map((client) => ({ client, relevant: active.filter((q) => q.downloadClientId === client.id) }))
    .filter(({ relevant }) => relevant.length > 0);
  // A client that failed lately is left alone until its wait is over: its rows keep their progress, but not an
  // ETA that nothing updates any more.
  const polled = withRows.filter(({ client }) => !isClientBackedOff(client.id));
  for (const { client, relevant } of withRows) {
    if (isClientBackedOff(client.id)) await markClientNotAnswering(client.id, relevant).catch(() => undefined);
  }
  const answers = await Promise.allSettled(
    polled.map(
      async ({ client, relevant }): Promise<PolledStatus[]> =>
        getDownloadClientAdapter(client.type).getStatus(client, relevant.map((q) => q.downloadId!).filter(Boolean))
    )
  );

  for (const [i, { client, relevant }] of polled.entries()) {
    const answer = answers[i];
    if (answer.status === "rejected") {
      const reason = answer.reason instanceof Error ? answer.reason.message : String(answer.reason);
      log.warn(`[scheduler] queue poll failed for client "${client.name}":`, reason);
      await recordClientFailure(client.id, reason).catch(() => undefined);
      await markClientNotAnswering(client.id, relevant).catch(() => undefined);
      continue;
    }
    await recordClientSuccess(client.id).catch(() => undefined);
    try {
      await applyClientStatuses(client, relevant, answer.value, ctx);
    } catch (err) {
      log.warn(`[scheduler] queue poll failed for client "${client.name}":`, (err as Error).message);
    }
  }
  // A download that finished frees a slot: held grabs are released now, not at the next minute.
  if (getThrottlearrSettings().enabled) {
    void import("./throttlearr/release.js").then((m) => m.releaseHeldGrabsSafely());
  }
}

/** What an active row says while its download client does not answer. */
export const CLIENT_NOT_ANSWERING_NOTE = "Download client not answering";

/**
 * A client that stops answering leaves its rows with the last ETA and size left it reported, which look live
 * for as long as the client is down. One update per client clears them and says why (a warning, not a failure:
 * the download itself may be fine); the next good poll overwrites it with what the client then reports.
 * Rows already marked are left alone, so a long outage writes nothing after the first poll.
 */
async function markClientNotAnswering(clientId: number, rows: QueueItem[]): Promise<void> {
  const updated = await db
    .prepare(
      `UPDATE queue SET eta_seconds = NULL, size_left = NULL, client_state = 'warning', status_message = ?
       WHERE download_client_id = ? AND status IN ('queued','downloading') AND ${notWaitingAtGate()}
         AND (eta_seconds IS NOT NULL OR size_left IS NOT NULL OR client_state IS NULL OR client_state <> 'warning' OR status_message IS NULL OR status_message <> ?)`
    )
    .run(CLIENT_NOT_ANSWERING_NOTE, clientId, CLIENT_NOT_ANSWERING_NOTE);
  if (updated.changes === 0) return;
  // The client's own note from its last answer (paused, a warning) is as stale as the ETA.
  for (const row of rows) clientNotes.delete(row.id);
  notifyQueueChanged();
}

/** Records what one client reported for its active rows, importing, failing and retrying them. */
async function applyClientStatuses(client: DownloadClient, relevant: QueueItem[], statuses: PolledStatus[], ctx: PollContext = INLINE_POLL): Promise<void> {
  for (const status of statuses) {
    // Translated through any configured remote path mapping before it's ever stored, so
    // nothing downstream (importer.ts included) has to know or care whether one applies —
    // undefined (the common case: no mapping configured, or this adapter doesn't report a
    // path at all) leaves the column untouched rather than clobbering it with null.
    const downloadPath = status.remotePath
      ? await applyRemotePathMapping(client.id, status.remotePath)
      : undefined;
    // Rows grabbed before grab() refused duplicates can share one download: it's imported for each
    // of them, but a failure of it is one failure of its release, removed and held against it once.
    let sharedDownloadImported = false;
    let releaseFailureRecorded = false;
    // On the import lane: the rows of this download that just completed, imported together once the loop is done.
    const handedToLane: QueueItem[] = [];

    for (const match of relevant.filter((q) => q.downloadId === status.downloadId)) {
      // Every write only applies while the row is still active: since this run read it, an admin
      // may have removed it on Activity or deleted its client (which fails the client's rows), and
      // writing it back would resurrect it, or import and retry a download nobody wants any more.
      if (status.resolvedDownloadId && status.resolvedDownloadId !== match.downloadId) {
        const rekeyed = await db
          .prepare("UPDATE queue SET download_id = ? WHERE id = ? AND status IN ('queued','downloading')")
          .run(status.resolvedDownloadId, match.id);
        if (rekeyed.changes === 0) continue;
      }

      // last_progress_at only moves forward when progress actually changed — that's the signal
      // stalled-download cleanup uses to tell "still downloading, just slow" apart from "stuck".
      const progressChanged = status.progress !== match.progress;
      const pathSet = downloadPath !== undefined ? ", download_path = ?" : "";
      const pathArgs = downloadPath !== undefined ? [downloadPath] : [];
      // Marked in the same write that completes the row, so a restart before its import even
      // starts is caught by resumeInterruptedImports too.
      const importStart = status.status === "completed" ? `, import_started_at = ${nowExpr(db)}` : "";
      // What the client says besides progress, kept on the row so Activity shows it and a restart does not lose it.
      const clientView = clientStateOf(status);
      const noteSet = ", eta_seconds = ?, size_left = ?, client_state = ?, status_message = ?";
      const noteArgs = [status.etaSeconds ?? null, status.sizeLeft == null ? null : Math.round(status.sizeLeft), clientView.state, clientView.message];
      const updated = progressChanged
        ? await db
            .prepare(
              `UPDATE queue SET progress = ?, status = ?, updated_at = ${nowExpr(db)}, last_progress_at = ${nowExpr(db)}${noteSet}${pathSet}${importStart} WHERE id = ? AND status IN ('queued','downloading')`
            )
            .run(status.progress, status.status, ...noteArgs, ...pathArgs, match.id)
        : await db
            .prepare(`UPDATE queue SET status = ?, updated_at = ${nowExpr(db)}${noteSet}${pathSet}${importStart} WHERE id = ? AND status IN ('queued','downloading')`)
            .run(status.status, ...noteArgs, ...pathArgs, match.id);
      if (updated.changes === 0) continue;
      trackStalledFlag(match.id, status.status === "downloading" && !progressChanged && status.stalled === true);
      trackClientNote(match, status);
      notifyQueueChanged();

      // Download-monitor visibility, Radarr/Sonarr-style: one line for "started downloading" and
      // one for "finished, importing" — not per-poll progress (that would fire every 20s per
      // active download) but the two transitions someone watching container logs actually cares
      // about.
      if (match.status === "queued" && status.status === "downloading") {
        log.info(`[scheduler] "${match.title}" started downloading via "${client.name}"`);
      }

      if (status.status === "completed") {
        log.info(`[scheduler] "${match.title}" finished downloading via "${client.name}" — importing`);
        if (ctx.background) handedToLane.push(match);
        else if (await importCompletedDownload(match, sharedDownloadImported)) sharedDownloadImported = true;
      } else if (status.status === "failed") {
        if (status.failureReason === DOWNLOAD_INTERRUPTED_REASON || status.noBlame) {
          // Cut off by an AoNarr restart: the release did nothing wrong, so it's grabbed again
          // rather than blocklisted and swapped for a worse one (the adapter already dropped
          // whatever partial file the lost job left).
          await retryFailedGrab(match, status.failureReason ?? "Download failed at the download client", { releaseAtFault: false });
        } else if (releaseFailureRecorded) {
          await retryFailedGrab(match, status.failureReason ?? "Download failed at the download client", { failureRecorded: true });
        } else {
          // A client-level failure (the download itself died — a bad torrent, a failed usenet
          // repair) means there's no completed data worth keeping around, unlike an import-level
          // failure (handled above), where the file did finish downloading and the "Manual
          // import..." picker needs it to still be there. Removed before retrying, not after, so
          // it happens whether or not a replacement release is found.
          releaseFailureRecorded = true;
          if (getSetting("removeFailedDownloads") !== "0") {
            await removeQueueItemDownload(match, true);
          }
          await retryFailedGrab(match, status.failureReason ?? "Download failed at the download client");
        }
      }
    }

    if (handedToLane.length > 0) {
      const group = handedToLane;
      enqueueImport(
        group.map((m) => m.id),
        async () => {
          // One after another, as the poll did inline: the rows that share a download are imported for each of them,
          // and a later one is told when an earlier one took the files. A row removed from Activity meanwhile is left out.
          let shared = false;
          for (const m of group) {
            const row = (await db.prepare("SELECT status FROM queue WHERE id = ?").get(m.id)) as { status: string } | undefined;
            if (row?.status !== "completed") continue;
            if (await importCompletedDownload(m, shared)) shared = true;
          }
        }
      );
    }
  }

  // qBittorrent fetches a .torrent URL on its own after accepting the add: when that fetch fails,
  // or it already has the torrent and drops the duplicate untagged, the placeholder id never
  // resolves and the row would sit at 'queued' forever, holding up every search for its target.
  if (client.type === "qbittorrent") {
    const cutoff = new Date(Date.now() - UNRESOLVED_TORRENT_TIMEOUT_MS).toISOString().slice(0, 19).replace("T", " ");
    const comparable = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    for (const q of relevant) {
      if (!q.downloadId || statuses.some((s) => s.downloadId === q.downloadId)) continue;
      // A pending tag, or a .torrent URL a row was keyed by before hashes were resolved at add time.
      const legacyUrl = /^https?:\/\//i.test(q.downloadId);
      if (!q.downloadId.startsWith("tag:") && !legacyUrl) continue;
      if (!q.addedAt || q.addedAt > cutoff) continue;
      // qBittorrent drops a duplicate add (a release it's still seeding) without applying the new
      // tags, so the torrent can be there all along under its own name.
      const byName = statuses.find(
        (s) =>
          !s.resolvedDownloadId &&
          !!s.clientTitle &&
          comparable(s.clientTitle) === comparable(q.title) &&
          !relevant.some((other) => other.id !== q.id && other.downloadId === s.downloadId)
      );
      if (byName) {
        await db.prepare("UPDATE queue SET download_id = ? WHERE id = ?").run(byName.downloadId, q.id);
        continue;
      }
      const failed = await db
        .prepare(`UPDATE queue SET status = 'failed', updated_at = ${nowExpr(db)} WHERE id = ? AND status IN ('queued','downloading')`)
        .run(q.id);
      if (failed.changes === 0) continue;
      notifyQueueChanged();
      // A legacy row's torrent was most likely added and may well have finished — failing it just
      // stops it holding up searches, without blocklisting a release that probably worked.
      if (!legacyUrl) await retryFailedGrab(q, "qBittorrent never added the torrent");
    }
  }
}

/**
 * Fails the active rows nothing will ever poll — their client was deleted, or they never got a
 * download id — and searches their targets again, whatever their age: they can't move again, and each
 * holds its target from every search meanwhile. Their release did nothing wrong, so it's neither
 * blocklisted nor held against its group, and there's no client left to remove anything from.
 */
async function failOrphanedDownloads(): Promise<void> {
  const rows = (await db
    .prepare(
      `SELECT q.*, c.id AS client_row_id FROM queue q LEFT JOIN download_clients c ON c.id = q.download_client_id
       WHERE q.status IN ('queued', 'downloading') AND (c.id IS NULL OR q.download_id IS NULL OR q.download_id = '')
       AND ${notWaitingAtGate("q.")}`
    )
    .all()) as any[];
  for (const row of rows) {
    const item = queueItemFromRow(row) as QueueItem;
    const moved = await db
      .prepare(`UPDATE queue SET status = 'failed', updated_at = ${nowExpr(db)} WHERE id = ? AND status IN ('queued', 'downloading')`)
      .run(item.id);
    if (moved.changes === 0) continue;
    stalledSince.delete(item.id);
    notifyQueueChanged();
    const reason = row.client_row_id == null ? "Its download client no longer exists" : "Its download client never reported an id to track it by";
    await retryFailedGrab(item, reason, { releaseAtFault: false });
    log.info(`[scheduler] failed untrackable download "${item.title}": ${reason}`);
  }
}

/** Removes/retries queue items whose progress hasn't moved in longer than the configured
 * threshold — a download stuck at the client (dead peers, a paused torrent, a stalled usenet
 * connection) would otherwise sit in the queue forever since pollQueue only acts on status
 * changes the client itself reports. */
export async function cleanupStalledDownloads(): Promise<void> {
  const thresholdHours = Math.max(1, parseInt(getSetting("stalledDownloadHours") ?? "6", 10) || 6);
  await failOrphanedDownloads();
  // A download that never made any progress (a dead torrent at 0%, one deleted at the client) has
  // no last_progress_at: it ages from when it was grabbed, or it would hold its target forever.
  const rows = (await db
    .prepare(
      `SELECT * FROM queue WHERE status IN ('queued', 'downloading') AND ${notWaitingAtGate()}
       AND COALESCE(last_progress_at, added_at) <= ${nowOffsetHoursExpr(db, -thresholdHours)}`
    )
    .all()) as any[];
  if (rows.length === 0) return;
  const neverProgressed = new Set(rows.filter((r) => r.last_progress_at == null).map((r) => Number(r.id)));
  const candidates = rows.map(queueItemFromRow) as QueueItem[];

  const clientsById = new Map(
    ((await db.prepare("SELECT * FROM download_clients").all()) as any[]).map((row) => {
      const client = downloadClientFromRow(row) as DownloadClient;
      return [client.id, client] as const;
    })
  );
  const stalled: QueueItem[] = [];
  const noBlame = new Set<number>();
  const blackholeCandidates: QueueItem[] = [];
  const toConfirm = new Map<number, QueueItem[]>();
  for (const q of candidates) {
    const client = q.downloadClientId != null ? clientsById.get(q.downloadClientId) : undefined;
    // Orphaned since failOrphanedDownloads ran: the next run takes it.
    if (!client || !q.downloadId) continue;
    // A blackhole reports no progress; a release that never turns up in the downloads folder is dealt
    // with below. A disabled client isn't asked.
    if (client.type === "blackhole") {
      if (client.enabled) blackholeCandidates.push(q);
      continue;
    }
    if (!client.enabled) continue;
    toConfirm.set(client.id, [...(toConfirm.get(client.id) ?? []), q]);
  }
  for (const [clientId, clientRows] of toConfirm) {
    const client = clientsById.get(clientId)!;
    let statuses: (QueueStatusUpdate & { stalled?: boolean })[];
    try {
      statuses = await getDownloadClientAdapter(client.type).getStatus(client, clientRows.map((q) => q.downloadId!));
    } catch (err) {
      // An unreachable client says nothing about its downloads: failing them would blocklist every
      // release it holds.
      log.warn(`[scheduler] stalled-download check skipped for client "${client.name}":`, (err as Error).message);
      continue;
    }
    for (const q of clientRows) {
      const status = statuses.find((s) => s.downloadId === q.downloadId);
      if (status) {
        // Moving again, or finished/failed at the client: the queue poller takes it from here.
        if (status.status !== "downloading" || status.progress !== q.progress) {
          stalledSince.delete(q.id);
          continue;
        }
        // Paused by the user or waiting its turn in the client's queue, or held up by a problem that is
        // the client's own (a full disk): healthy as far as the release goes, and deleting its partial
        // data and blocklisting it would only burn a good release. It resumes by itself, or the admin
        // sees the warning.
        if (status.paused || status.warning) {
          stalledSince.delete(q.id);
          continue;
        }
        // Adapters also report a download still waiting its turn in the client's own queue
        // (qBittorrent queuedDL, SABnzbd "Queued" or paused) as downloading at 0%, so a download that
        // never progressed only counts once the client itself has flagged it as active but getting
        // nothing for the whole threshold. Its age says nothing: it counts from the grab, and a
        // healthy torrent can wait in the client's queue for hours, then sit flagged at 0% for a
        // minute while it fetches its metadata.
        if (neverProgressed.has(Number(q.id))) {
          trackStalledFlag(q.id, status.stalled === true);
          const since = stalledSince.get(q.id);
          if (since === undefined || Date.now() - since < thresholdHours * 3_600_000) continue;
        }
      }
      // The client no longer lists a download it had warned about (SABnzbd purged its history, or a retried
      // job got a new id): nothing to wait for, and the warning is the client's, not the release's.
      if (!status && clientNotes.get(q.id)?.warning) noBlame.add(Number(q.id));
      stalled.push(q);
    }
  }

  await expireBlackholeReleases(blackholeCandidates);

  // Rows sharing one download are one failure of its release: removed at the client and held
  // against its group once, while each row's target is still searched again.
  const failedDownloads = new Set<string>();
  for (const item of stalled) {
    // The poller may have moved the row (completed it, say) since it was read.
    const moved = await db
      .prepare(`UPDATE queue SET status = 'failed', updated_at = ${nowExpr(db)} WHERE id = ? AND status IN ('queued', 'downloading')`)
      .run(item.id);
    if (moved.changes === 0) continue;
    stalledSince.delete(item.id);
    notifyQueueChanged();
    if (noBlame.has(Number(item.id))) {
      clientNotes.delete(item.id);
      await retryFailedGrab(item, "The download client no longer lists this download (after a warning of its own)", { releaseAtFault: false });
      log.info(`[scheduler] cleaned up the vanished download "${item.title}" without blame`);
      continue;
    }
    const reason = `Stalled: no progress for over ${thresholdHours}h`;
    const downloadKey = item.downloadId ? `${item.downloadClientId}:${item.downloadId}` : null;
    if (downloadKey && failedDownloads.has(downloadKey)) {
      await retryFailedGrab(item, reason, { failureRecorded: true });
      log.info(`[scheduler] cleaned up stalled download "${item.title}"`);
      continue;
    }
    if (downloadKey) failedDownloads.add(downloadKey);
    // Not every download-client adapter can cancel a specific download at the client itself
    // (optional on the adapter interface — see downloadClient.ts) — where it can (qBittorrent,
    // SABnzbd), a stalled download is dead weight worth clearing out rather than leaving it stuck
    // at the client's own UI too; where it can't, this is still a no-op, same as before.
    if (getSetting("removeFailedDownloads") !== "0") {
      await removeQueueItemDownload(item, true);
    }
    await retryFailedGrab(item, reason);
    log.info(`[scheduler] cleaned up stalled download "${item.title}"`);
  }
}

/** How long a Blackhole release may sit in the watch folder before its output is looked for no more. */
function blackholeTimeoutHours(): number {
  return Math.max(1, parseInt(getSetting("blackholeTimeoutHours") ?? "168", 10) || 168);
}

/**
 * A Blackhole release whose output never appeared in the downloads folder for a week (the external
 * client never took the file, or writes elsewhere) would hold its target from every search for ever.
 * It is marked failed so the admin sees it and can import by hand, with no blocklist entry and no
 * replacement grab: nothing says the release was bad, and the same release would be chosen again.
 */
async function expireBlackholeReleases(rows: QueueItem[]): Promise<void> {
  const cutoff = Date.now() - blackholeTimeoutHours() * 3_600_000;
  for (const q of rows) {
    const added = q.addedAt ? Date.parse(q.addedAt.replace(" ", "T") + "Z") : NaN;
    if (!Number.isFinite(added) || added > cutoff) continue;
    // Its output is there and still growing (a slow external client, a big pack): giving up now would fail a download that is working.
    if (q.downloadId && blackholeOutputBusy(q.downloadId)) continue;
    const moved = await db
      .prepare(`UPDATE queue SET status = 'failed', updated_at = ${nowExpr(db)} WHERE id = ? AND status IN ('queued', 'downloading')`)
      .run(q.id);
    if (moved.changes === 0) continue;
    notifyQueueChanged();
    const reason = `Nothing named like this release appeared in the downloads folder within ${blackholeTimeoutHours()}h of the watch-folder drop`;
    await db.prepare("INSERT INTO history (media_item_id, event_type, data) VALUES (?, 'failed', ?)").run(q.mediaItemId, JSON.stringify({ title: q.title, reason, ...queueHistoryFields(q) }));
    await notifyFailed(q.title, reason, { mediaItemId: q.mediaItemId, episodeIds: q.episodeId ? [q.episodeId] : undefined, release: { title: q.title, size: q.size, quality: q.quality, protocol: q.protocol } });
    log.info(`[scheduler] expired blackhole release "${q.title}": ${reason}`);
  }
}

/** A queue row at status='failed' stays visible on purpose — Retry import / Manual import... /
 * Remove all need something to act on — but if nobody ever does, it would otherwise sit there
 * forever, right back to the same "queue never clears out" problem this whole cleanup pass exists
 * to fix. Prunes any 'failed' row untouched for over a week; its own 'failed' history entry (see
 * retryFailedGrab) already recorded the permanent record, so nothing is lost by dropping the row.
 * A 'completed' row whose import was skipped (pollQueue) waits for a manual import and holds its target
 * from every search while it does; it is never pruned (Sonarr keeps an import-blocked item until the admin
 * acts), and one parked for an unexpected error is retried a few times first (retryTransientParkedImports). */
export async function pruneOldFailedQueueItems(): Promise<void> {
  const stale = (await db
    // A completed row waiting for a manual import (import_skipped_reason set) is never pruned, as
    // Sonarr keeps an import-blocked item until the admin acts: dropping it after a week freed its
    // target, and the same release was grabbed again.
    .prepare(
      `SELECT id FROM queue WHERE status IN ('failed', 'completed') AND NOT (status = 'completed' AND import_skipped_reason IS NOT NULL)
       AND updated_at <= ${nowOffsetHoursExpr(db, -24 * 7)}`
    )
    .all()) as { id: number }[];
  if (stale.length === 0) return;
  await db.prepare(`DELETE FROM queue WHERE id IN (${stale.map(() => "?").join(",")})`).run(...stale.map((s) => s.id));
  notifyQueueChanged();
  log.info(`[scheduler] pruned ${stale.length} week-old failed or unimported queue item(s) nobody acted on`);
}

/**
 * Radarr/Sonarr-style "On Health Issue" notification — the System page's health check
 * (routes/system.ts) is only ever computed on demand when someone loads it, so an admin who isn't
 * looking never finds out an indexer died or a root folder is nearly full. This runs the same
 * kind of checks (indexer reachability, download client reachability, low disk space) on a
 * schedule and fires one combined notification, deduped against the last-notified summary (stored
 * in the `lastHealthIssueSummary` setting) so a still-broken indexer doesn't re-notify every run —
 * only a *change* in what's wrong (new issue, resolved issue, or recovery) fires again.
 */
export async function checkHealthAndNotify(): Promise<void> {
  const report = await getHealthReport({ refresh: true });
  const lastSourcesRaw = getSetting("lastHealthIssueSources");
  let lastSources: string[] = [];
  try {
    lastSources = lastSourcesRaw ? (JSON.parse(lastSourcesRaw) as string[]) : [];
  } catch {
    lastSources = [];
  }
  const lastSummary = getSetting("lastHealthIssueSummary") ?? "";

  // For the first minutes after a start, problems that often clear by themselves (a download client or a share
  // that comes up after AoNarr) are not announced when they are new, so a reboot does not send a "health issue"
  // and then, when they recover, a "restored". One that was already announced before the restart is kept: leaving
  // it out would send a false "restored" now and the same "issue" again when the grace ends.
  const grace = inHealthStartupGrace();
  const issues = report.issues.filter((i) => !(grace && i.transient && !lastSources.includes(i.source)));

  // Compared by the kind of problem (its stable source key), not by the text: the text carries counts, times and
  // paths that change while the problem stays the same (a backoff that steps up, a growing failure count), and
  // each change used to send the same problem again as a new notice.
  const sources = [...new Set(issues.map((i) => i.source))].sort();
  const known = !!lastSourcesRaw; // an install from before this key existed has only the text
  if (known ? sources.join("\n") === [...lastSources].sort().join("\n") : issues.length === 0 && !lastSummary) return;

  const summary = issues.map((i) => i.message).join("; ");
  setSetting("lastHealthIssueSources", JSON.stringify(sources));
  setSetting("lastHealthIssueSummary", summary);
  if (summary) await notifyHealthIssue(summary, { health: { level: issues.some((i) => i.severity === "error") ? "error" : "warning", types: sources } });
  else if (lastSummary || lastSources.length > 0) await notifyHealthRestored(lastSummary || lastSources.join(", "));
}

/** Pushes an "Update Available" notification once per newly-seen build, instead of the System
 * page's existing on-demand check — deduped against `lastNotifiedUpdate` (a setting) so an
 * admin who's simply behind for a while doesn't get renotified every single day. */
export async function checkAndNotifyUpdate(): Promise<void> {
  let result;
  try {
    result = await checkForUpdate();
  } catch (err) {
    log.warn("[scheduler] update check failed:", (err as Error).message);
    return;
  }
  if (!result.updateAvailable || result.latestId == null) return;

  if (getSetting("lastNotifiedUpdate") === result.latestId) return;

  setSetting("lastNotifiedUpdate", result.latestId);
  const title =
    result.source === "docker-hub"
      ? `A newer "${result.imageTag}" image was pushed to Docker Hub on ${result.latestPushedAt?.slice(0, 10)}${result.latestRound != null ? ` (changelog: Round ${result.latestRound} — ${result.latestTitle ?? ""})` : ""}`
      : `Round ${result.latestRound} — ${result.latestTitle ?? "see CHANGELOG.md"}`;
  await notifyUpdateAvailable(title);
}

// A cron step only counts within its own field: a minute step of 120 runs hourly at :00, and one
// that doesn't divide 60 (45 -> :00 and :45) runs more often than asked, burning indexer quota.
// Round up to a step that divides its field evenly, moving to the hour/day field past 30 minutes.
export function autoSearchCronSchedule(intervalMinutes: number): string {
  const minutes = Number.isFinite(intervalMinutes) ? Math.max(1, Math.ceil(intervalMinutes)) : 30;
  const minuteStep = [1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30].find((s) => s >= minutes);
  if (minuteStep) return `*/${minuteStep} * * * *`;
  const hourStep = [1, 2, 3, 4, 6, 8, 12].find((s) => s * 60 >= minutes);
  if (hourStep) return `0 */${hourStep} * * *`;
  return `0 0 */${Math.min(28, Math.ceil(minutes / 1440))} * *`;
}

let started = false;

export function startScheduler() {
  if (started) return;
  started = true;

  const autoSearchSchedule = autoSearchCronSchedule(config.searchIntervalMinutes);
  registerJob({
    key: "autoSearch",
    name: "Auto Search",
    scheduleType: "cron",
    defaultSchedule: autoSearchSchedule,
    run: (signal) => runAutoSearch(signal),
  });

  // What is new on the indexers (rssSync.ts): each one's newest releases, matched to what is wanted.
  // Loaded when it runs: rssSync.ts takes its grab and search helpers from this file.
  if (config.rssSyncIntervalMinutes > 0) {
    registerJob({
      key: "rssSync",
      name: "RSS Sync",
      scheduleType: "cron",
      defaultSchedule: autoSearchCronSchedule(config.rssSyncIntervalMinutes),
      run: async (signal) => {
        const { runRssSync } = await import("./rssSync.js");
        await runRssSync(signal);
      },
    });
  }

  // Releases a delay profile held back are judged again as their delay ends (pendingReleases.ts).
  registerJob({
    key: "pendingReleases",
    name: "Delayed Releases",
    scheduleType: "cron",
    defaultSchedule: "*/10 * * * *",
    run: async () => {
      const { runPendingReleases } = await import("./pendingReleases.js");
      await runPendingReleases();
    },
  });

  // Throttlearr: sends the grabs it held back as their download client has room (throttlearr/release.ts).
  registerJob({
    key: "throttlearrRelease",
    name: "Throttlearr Release",
    scheduleType: "cron",
    defaultSchedule: "* * * * *",
    run: async () => {
      const { releaseHeldGrabs } = await import("./throttlearr/release.js");
      await releaseHeldGrabs();
    },
  });

  // Alternate titles for the identity gate (releaseAliases.ts): asks the provider once per item,
  // rate-limited; nightly for items added since, and once shortly after startup for the backlog.
  registerJob({
    key: "aliasBackfill",
    name: "Alternate Titles",
    scheduleType: "cron",
    defaultSchedule: "20 4 * * *",
    run: async (signal) => {
      await backfillProviderAliases(signal);
    },
  });
  // Through the registry like the nightly run, so the two share one running flag, "Cancel" and a
  // shutdown reach this one too, and its outcome is recorded.
  setTimeout(() => {
    runJobNow("aliasBackfill");
  }, 2 * 60_000).unref();

  // Which season of its show each AniList anime is (anilistSeasons.ts): read once per entry, nightly for
  // entries added since and once shortly after startup for the backlog.
  registerJob({
    key: "anilistSeasons",
    name: "Anime Seasons",
    scheduleType: "cron",
    defaultSchedule: "40 4 * * *",
    run: async (signal) => {
      await backfillAnilistSeasons(signal);
    },
  });
  setTimeout(() => {
    runJobNow("anilistSeasons");
  }, 4 * 60_000).unref();

  // Awaited by every poll (a manual "run now" included), so none starts before it's done.
  const interruptedImportsHandedBack = resumeInterruptedImports().catch((err) =>
    log.warn("[scheduler] couldn't hand imports cut off by a restart back to the queue poller:", (err as Error).message)
  );
  registerJob({
    key: "queuePoll",
    name: "Queue Poll",
    essential: true,
    scheduleType: "interval",
    defaultSchedule: String(Math.max(5, config.queuePollIntervalSeconds)),
    run: async () => {
      await interruptedImportsHandedBack;
      // Imports go to the import lane (one at a time) so a long one does not stop every client being polled.
      await pollQueue({ background: true });
    },
  });

  registerJob({
    key: "autoArchival",
    name: "Watch-status Auto-Archival",
    scheduleType: "cron",
    defaultSchedule: "5 */6 * * *",
    heavy: true,
    run: () => runAutoArchival(),
  });

  // Previously watch status only ever got refreshed on a schedule as a side effect of the archival
  // job above — an admin who wanted AoNarr to just track what's been watched (for the dashboard,
  // say) without wanting files auto-archived had no recurring sync at all, only the on-demand
  // dashboard fetch or webhook events. Independent `watchStatusSyncEnabled` setting; runs more
  // often than archival since "what's been watched" benefits from staying fresher than "what to
  // clean up," which doesn't need to react within minutes.
  registerJob({
    key: "watchStatusSync",
    name: "Media Server Watch-status Sync",
    scheduleType: "cron",
    defaultSchedule: "*/30 * * * *",
    run: async () => {
      if (getSetting("watchStatusSyncEnabled") !== "1" || !getMediaServerConfig()) return;
      const r = await syncWatchStatusFromMediaServer();
      if (r.recorded > 0) log.info(`[scheduler] watch-status sync recorded ${r.recorded} new watch event(s)`);
    },
  });

  // The other "more sync options" half of the same ask — a periodic full media-server library
  // scan, independent of (and in addition to) the existing per-import targeted refresh
  // (refreshMediaServerLibrary, still fired on every import regardless of this setting).
  registerJob({
    key: "mediaServerScanSync",
    name: "Media Server Library Scan",
    scheduleType: "cron",
    defaultSchedule: "10 */6 * * *",
    run: async () => {
      if (getSetting("mediaServerScanSyncEnabled") !== "1" || !getMediaServerConfig()) return;
      await triggerFullMediaServerScan();
      log.info("[scheduler] triggered a full media server library scan");
    },
  });

  registerJob({
    key: "traktSync",
    name: "Trakt List Sync",
    scheduleType: "cron",
    defaultSchedule: "15 */12 * * *",
    run: async () => {
      const r = await runTraktSync();
      // Thrown so the Jobs page records the run as failed; runTraktSync reports errors, never throws.
      if (r.error) throw new Error(r.error);
      // A partial success (some items couldn't be added) still counts as a successful run.
      const warning = (r as { warning?: string }).warning;
      if (warning) log.warn(`[scheduler] Trakt sync: ${warning}`);
      if (r.added > 0) log.info(`[scheduler] Trakt sync added ${r.added} item(s)`);
    },
  });

  registerJob({
    key: "plexWatchlistSync",
    name: "Plex Watchlist Sync",
    scheduleType: "cron",
    defaultSchedule: "20 */12 * * *",
    run: async () => {
      const r = await runPlexWatchlistSync();
      if (r.error) throw new Error(r.error);
      if (r.warning) log.warn(`[scheduler] Plex watchlist sync: ${r.warning}`);
      if (r.added > 0) log.info(`[scheduler] Plex watchlist sync added ${r.added} item(s)`);
    },
  });

  registerJob({
    key: "importLists",
    name: "Import Lists",
    scheduleType: "cron",
    defaultSchedule: "25 */12 * * *",
    run: (signal) => runAllImportLists(signal),
  });

  // NFO and picture files for the titles already in the library (metadataFiles.ts). Off until switched on: it writes files, and
  // the same run is one click away from Settings, Metadata Files ("Write files now") or the Jobs page. The scheduled run does not
  // replace files that are there even with "Replace files" on, unless overwriteMetadataFilesInJob is on too (see runMetadataFilesJob).
  registerJob({
    key: "writeMetadataFiles",
    name: "Metadata Files",
    scheduleType: "cron",
    defaultSchedule: "10 5 * * 0",
    heavy: true,
    defaultOff: true,
    run: async (signal, info) => {
      const { runMetadataFilesJob } = await import("./metadataFiles.js");
      await runMetadataFilesJob(signal, info);
    },
  });

  registerJob({
    key: "diskUsageSampling",
    name: "Disk Usage Sampling",
    scheduleType: "cron",
    defaultSchedule: "30 0 * * *",
    run: async () => recordDiskUsageSamples(),
  });

  registerJob({
    key: "stalledDownloadCleanup",
    name: "Stalled Download Cleanup",
    scheduleType: "cron",
    defaultSchedule: "35 * * * *",
    run: async () => {
      await cleanupStalledDownloads();
      await pruneOldFailedQueueItems();
    },
  });

  registerJob({
    key: "prowlarrSync",
    name: "Prowlarr Indexer Sync",
    scheduleType: "cron",
    defaultSchedule: "40 */6 * * *",
    run: async () => {
      const r = await syncFromProwlarr();
      if (r.error) log.warn(`[scheduler] Prowlarr sync: ${r.error}`);
      else if (r.synced > 0) log.info(`[scheduler] Prowlarr sync: ${r.synced} indexer(s)`);
    },
  });

  registerJob({
    key: "jackettSync",
    name: "Jackett Indexer Sync",
    scheduleType: "cron",
    defaultSchedule: "42 */6 * * *",
    run: async () => {
      const r = await syncFromJackett();
      if (r.error) log.warn(`[scheduler] Jackett sync: ${r.error}`);
      else if (r.synced > 0) log.info(`[scheduler] Jackett sync: ${r.synced} indexer(s)`);
    },
  });

  registerJob({
    key: "corruptMediaCheck",
    name: "Corrupt Media Check",
    scheduleType: "cron",
    defaultSchedule: "0 4 * * 0",
    heavy: true,
    catchUp: true,
    run: async (signal) => {
      const r = await checkForCorruptMedia(signal);
      if (r.corrupt > 0) log.info(`[scheduler] corrupt media check: ${r.corrupt} of ${r.checked} file(s) failed validation`);
    },
  });

  registerJob({
    key: "duplicateCheck",
    name: "Duplicate Check",
    scheduleType: "cron",
    // Daily rather than corruptMediaCheck's weekly cadence — this only queries media_items, no
    // file I/O, so it's cheap enough to run far more often than a job that opens every file.
    defaultSchedule: "30 5 * * *",
    heavy: true,
    run: async () => {
      const r = await runScheduledDuplicateCheck();
      if (r.newGroups > 0) log.info(`[scheduler] duplicate check: ${r.newGroups} new duplicate group(s) found`);
    },
  });

  registerJob({
    key: "recycleBinCleanup",
    name: "Recycle Bin Cleanup",
    scheduleType: "cron",
    defaultSchedule: "15 3 * * *",
    heavy: true,
    run: () => purgeExpiredRecycleBinEntries(),
  });

  registerJob({
    key: "housekeeping",
    name: "Housekeeping",
    scheduleType: "cron",
    defaultSchedule: "30 3 * * *",
    heavy: true,
    run: async (signal) => {
      await runHousekeeping(signal);
    },
  });

  registerJob({
    key: "autoUpgrade",
    name: "Auto Upgrade",
    scheduleType: "cron",
    defaultSchedule: "45 */6 * * *",
    run: () => runAutoUpgrade(),
  });

  registerJob({
    key: "videoChannelCheck",
    name: "Video Channel Check",
    scheduleType: "cron",
    defaultSchedule: "50 */4 * * *",
    run: () => checkVideoChannels(),
  });

  registerJob({
    key: "autoRequestFromWatchHistory",
    name: "Auto-Request from Watch History",
    scheduleType: "cron",
    defaultSchedule: "45 5 * * *",
    run: () => runAutoRequestFromWatchHistory(),
  });

  registerJob({
    key: "subtitleRescan",
    name: "Subtitle Rescan",
    scheduleType: "cron",
    defaultSchedule: "30 4 * * *",
    heavy: true,
    run: () => rescanMissingSubtitles(),
  });

  registerJob({
    key: "podcastFeedCheck",
    name: "Podcast Feed Check",
    scheduleType: "cron",
    defaultSchedule: "55 */2 * * *",
    run: () => checkPodcastFeeds(),
  });

  registerJob({
    key: "libraryScan",
    name: "Library Scan & Import",
    scheduleType: "cron",
    defaultSchedule: "0 5 * * *",
    heavy: true,
    run: async (signal, info) => {
      // "Run now" always scans; the schedule skips when the deleted-file job's scan finished a few hours ago.
      if (!info?.manual && recentFullScan()) {
        log.info("[libraryScan] skipped: a full library scan finished within the last 4 hours");
        return;
      }
      await scanAndImportAllLibraries(signal);
    },
  });

  registerJob({
    key: "importTempSweep",
    name: "Import Leftover Sweep",
    scheduleType: "cron",
    defaultSchedule: "30 4 * * 0",
    heavy: true,
    catchUp: true,
    run: (signal) => sweepStaleImportTemps(signal),
  });

  // Writing the tags of music and audiobook files (audioRetag.ts): the library pass of the "all" and "sync" modes, and what the
  // "Retag now" button of Settings -> Media Management runs. A scheduled run does nothing while the mode is none or new.
  registerJob({
    key: "audioRetag",
    name: "Retag Audio Files",
    scheduleType: "cron",
    defaultSchedule: "45 4 * * 0",
    heavy: true,
    run: async (signal, info) => {
      const { runLibraryRetag } = await import("./audioRetag.js");
      await runLibraryRetag(signal, { manual: info?.manual === true });
    },
  });

  registerJob({
    key: "newChildrenRefresh",
    name: "Refresh New Episodes and Releases",
    scheduleType: "cron",
    defaultSchedule: "15 1,13 * * *",
    run: async (signal) => {
      await refreshNewChildren(signal);
    },
  });

  registerJob({
    key: "libraryRefresh",
    name: "Library Refresh",
    scheduleType: "cron",
    defaultSchedule: "0 6 * * 0",
    heavy: true,
    catchUp: true,
    run: (signal) => refreshAllLibraries(signal),
  });

  registerJob({
    key: "updateCheckNotify",
    name: "Update Check Notify",
    scheduleType: "cron",
    defaultSchedule: "0 8 * * *",
    run: () => checkAndNotifyUpdate(),
  });

  registerJob({
    key: "seedGoalCleanup",
    name: "Seed Goal Cleanup",
    scheduleType: "cron",
    defaultSchedule: "38 * * * *",
    run: () => runSeedGoalCleanup(),
  });

  registerJob({
    key: "deletedFileCheck",
    name: "Deleted File Check",
    scheduleType: "cron",
    defaultSchedule: "0 3 * * *",
    heavy: true,
    run: (signal) => runDeletedFileCheckJob(signal),
  });

  registerJob({
    key: "sceneNumberingSync",
    name: "Scene Numbering Sync (TheXEM)",
    scheduleType: "cron",
    defaultSchedule: "0 2 * * 0",
    catchUp: true,
    run: () => syncAllSceneNumbering(),
  });

  registerJob({
    key: "healthCheckNotify",
    name: "Health Check Notify",
    scheduleType: "cron",
    defaultSchedule: "*/30 * * * *",
    run: () => checkHealthAndNotify(),
  });

  registerJob({
    key: "scheduledBackup",
    name: "Scheduled Backup",
    scheduleType: "cron",
    defaultSchedule: "12 * * * *",
    run: () => runScheduledBackup(),
  });

  // Auto tagging rules over the whole library: a weekly safety net (the rules also run on every add, refresh and list sync).
  registerJob(AUTO_TAG_JOB_DEF);

  startAllJobs();
  // Last results from job_runs (so the Jobs page survives a restart), then the weekly jobs a restart skipped.
  hydrateJobHistory()
    .then(() => catchUpMissedJobs())
    .catch((err) => log.warn("[scheduler] could not load job history:", (err as Error).message));

  log.info(
    `[scheduler] started: auto-search "${autoSearchSchedule}" (interval ${config.searchIntervalMinutes}m), queue poll every ${config.queuePollIntervalSeconds}s`
  );
}
