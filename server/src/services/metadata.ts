import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as cheerio from "cheerio";
import { parseStringPromise } from "xml2js";
import { config } from "../config.js";
import { db } from "../db/index.js";
import { log } from "./logger.js";
import { getSetting } from "./settingsStore.js";
import { MEDIA_TYPES, getMediaTypeConfig } from "./mediaTypes.js";
import { CONTENT_RATING_ORDER } from "./contentRatings.js";
import { filterAlbumsByProfile, filterBooksByProfile, musicbrainzTypeFilter, type MetadataProfile } from "./metadataProfiles.js";
import {
  baseLanguage,
  fetchTmdbLocalized,
  localizationFailed,
  metadataLanguage,
  overlayTmdbRows,
  preferLocalized,
  tmdbLanguage,
  traktLanguage,
  tvdbLanguageFor,
} from "./metadataLanguage.js";
import { hasRealEpisodeTitle } from "./episodeTitleRule.js";
import type { MediaType } from "../types/index.js";

/** Keeps a provider's raw certification string only if it's an exact match for this app's own
 * MPAA/TV-Parental-Guidelines vocabulary (contentRatings.ts) — anything else (OMDb's "Not
 * Rated"/"Unrated"/"Approved"/"Passed", a region code that doesn't map cleanly) is dropped to null
 * rather than guessed at, same "unranked stays unblocked" philosophy contentRatingRank() already
 * uses for values it doesn't recognize. */
function normalizeContentRating(raw: string | null | undefined): string | null {
  return raw && (CONTENT_RATING_ORDER as string[]).includes(raw) ? raw : null;
}

export interface MetadataSearchResult {
  title: string;
  year: number | null;
  overview: string | null;
  posterUrl: string | null;
  externalIds: Record<string, string>;
  /** Full YYYY-MM-DD release date, when the provider has one — currently only TMDB movie search
   * populates this (used by the Calendar page, which otherwise has no date to show movies by). */
  releaseDate?: string | null;
  /** Fanart/background image (TMDB's backdrop_path) — shown full-bleed behind the media detail
   * header, distinct from posterUrl. Also populated by AniList, RAWG, and IGDB. */
  backdropUrl?: string | null;
  /** Provider vote average (TMDB's 0-10 `vote_average`) shown as a ratings badge next to quality/
   * status. Also populated by AniList, RAWG, and IGDB, each normalized to the same 0-10 scale. */
  rating?: number | null;
  /** TMDB only, and only when true: the request for the metadata language FAILED (a timeout, a network or HTTP error; not
   * "TMDB has no translation"), so the overview and artwork are the default language's. A refresh keeps the overview it
   * already stored rather than write this one over a translation. */
  localizationFailed?: boolean;
  /** Only populated by the by-id TMDB detail lookups (search results don't carry it). */
  runtimeMinutes?: number | null;
  /** Movies only, and only from the by-id TMDB detail lookup (production_companies isn't in TMDB's
   * search results) — the first listed production company, Radarr's "Studio" field/column. Also
   * populated by ThePornDB's site name for the "adult" type (Whisparr's "Studio"). */
  studio?: string | null;
  /** Whisparr-style performer tracking — ThePornDB scene search only; stored as-is in the item's
   * extra_metadata (see routes/metadata.ts's /import), not a dedicated performer-entity system. */
  performers?: string[];
  /** The provider's own real-world status string — TMDB movies: "Released"/"Post
   * Production"/"In Production"/etc.; TMDB/TVDB series: "Returning Series"/"Ended"/"Canceled"/etc.
   * Only populated by the by-id detail lookups (search results don't carry it). Written into
   * media_items.status by libraryScan.ts, replacing the 'unknown'/'missing' placeholder every item
   * otherwise keeps forever — most providers/types have no such concept and simply leave this unset. */
  status?: string | null;
  /** Movies only, and only from the by-id TMDB detail lookup (TMDB's separate
   * /movie/{id}/release_dates endpoint, not the main movie detail response) — the earliest Digital
   * and Physical release dates, distinct from `releaseDate` (the theatrical/primary date). Most
   * movies don't have these yet (they're only known once TMDB itself records them), so both are
   * usually null even for a fully-matched movie. */
  digitalReleaseDate?: string | null;
  physicalReleaseDate?: string | null;
  /** MPAA (movies) or TV Parental Guidelines (series) certification, normalized to an exact member
   * of contentRatings.ts's CONTENT_RATING_ORDER (e.g. "PG-13", "TV-MA") — anything a provider
   * returns that isn't an exact match (an OMDb "Not Rated"/"Approved", an unmapped region code) is
   * left null rather than guessed at, same "unranked stays unblocked" philosophy as the rest of that
   * module. Only populated by the by-id detail lookups; list/search endpoints don't carry it. */
  contentRating?: string | null;
  /** Multi-valued, unlike every other field on this interface — TMDB movie/series by-id detail
   * responses and RAWG's search+detail responses already include a full genre list in the same
   * object this interface's other fields already come from, no extra API call needed. Not
   * populated by every provider (AniList/IGDB/TVDB would each need their own field-list/endpoint
   * addition, left for later). */
  genres?: string[];
}

export interface MetadataEpisode {
  seasonNumber: number;
  episodeNumber: number;
  title: string | null;
  airDate: string | null;
  overview: string | null;
  /** The provider's still for the episode, when it lists one (TMDB, TheTVDB, TVmaze); written beside the file as "<file>-thumb.jpg". */
  thumbUrl?: string;
}

/** Sonarr's default: Season 0 specials (featurettes, recaps, shorts) are added unmonitored, so they
 * don't flood Wanted and the missing search. Only TVDB lists them among a provider's own episodes.
 * The `monitored` value for a provider episode newly inserted on Add or Refresh. */
export function isEpisodeMonitoredByDefault(episode: Pick<MetadataEpisode, "seasonNumber">): boolean {
  return episode.seasonNumber !== 0;
}

/** The episodes still to air (`today` is a YYYY-MM-DD date), for the "future episodes" monitor
 * option. A null air date alone doesn't make an episode upcoming: a provider can list episodes it
 * knows have aired without dating them (AniList numbers every episode before its next airing one,
 * but its schedule covers only a long runner's most recent ones). An undated episode that a later,
 * already-aired episode of the same season follows has aired too. Treated as upcoming, a "future
 * episodes" add of such a show monitored and searched its entire back catalogue. */
export function upcomingEpisodes<T extends Pick<MetadataEpisode, "seasonNumber" | "episodeNumber" | "airDate">>(
  episodes: T[],
  today: string
): T[] {
  const lastAiredBySeason = new Map<number, number>();
  for (const e of episodes) {
    if (!e.airDate || e.airDate.slice(0, 10) >= today) continue;
    lastAiredBySeason.set(e.seasonNumber, Math.max(lastAiredBySeason.get(e.seasonNumber) ?? -Infinity, e.episodeNumber));
  }
  return episodes.filter((e) =>
    e.airDate ? e.airDate.slice(0, 10) >= today : e.episodeNumber > (lastAiredBySeason.get(e.seasonNumber) ?? -Infinity)
  );
}

export interface MetadataSeason {
  seasonNumber: number;
  posterUrl: string | null;
}

export interface MetadataSubItem {
  title: string;
  releaseDate: string | null;
  externalId?: string;
  posterUrl?: string | null;
  /** Podcast episodes only: the feed item's `<guid>`. Unlike `externalId` (the enclosure URL, which
   * is also the download source), it survives a tracking-prefix change, host migration or query
   * stamp on the enclosure, so it is the key to recognize an already-known episode by. */
  guid?: string;
  /** A music release group's primary type (MusicBrainz: Album, EP, Single, ...), when the provider reports one. */
  primaryType?: string | null;
  /** A music release group's secondary types (Live, Compilation, ...), when the provider reports them. */
  secondaryTypes?: string[];
}

export interface MetadataTrack {
  trackNumber: number;
  title: string;
  durationSeconds: number | null;
}

export const TMDB_IMAGE_BASE = "https://image.tmdb.org/t/p/w342";
const TMDB_BACKDROP_BASE = "https://image.tmdb.org/t/p/w1280";
const TMDB_EPISODE_STILL_BASE = "https://image.tmdb.org/t/p/original";
const MUSICBRAINZ_USER_AGENT = "AoNarr/0.1 (self-hosted media manager)";
const DISCOGS_USER_AGENT = "AoNarr/0.1 (self-hosted media manager)";
/** How long the lookup of an artist by its MusicBrainz id waits for the poster Deezer may have for it. */
const POSTER_WAIT_MS = 3000;

/**
 * A bare fetch() has no timeout — a single stalled request hangs forever. That's tolerable for a
 * one-off user-triggered lookup, but fetchAlbumTracksFor is now also called in a tight per-album
 * loop right after an artist/album import (see insertTracksForAlbum), where one hung request would
 * otherwise block the entire artist add indefinitely.
 */
function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs = 10000): Promise<Response> {
  return fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
}

function requireSetting(key: string, label: string): string {
  const value = getSetting(key);
  if (!value) throw new Error(`${label} is not configured. Add one in Settings.`);
  return value;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Holds each request to a per-minute-limited API until at least `gapMs` after the previous one,
 * across every call in the process. Refresh lists one artist or volume after another, so spacing
 * only the pages within one list still let a list's last page and the next list's first go out
 * back to back, and a run of them went over the limit. */
function requestSpacer(gapMs: number): () => Promise<void> {
  let lastAt = -Infinity;
  return async () => {
    for (;;) {
      const now = Date.now();
      if (now < lastAt) lastAt = now; // the clock was set back: wait one gap from now, not until it catches up
      const wait = lastAt + gapMs - now;
      if (wait <= 0) {
        lastAt = now;
        return;
      }
      await sleep(wait);
    }
  };
}

/** MusicBrainz asks one client for about one request a second. Every request goes through this one
 * gate, because the limit is on all of them together: a search, an artist's album pages and the two
 * lookups of each album's tracks were each paced on their own, and the two lookups went out back to back. */
const musicbrainzSlot = requestSpacer(1100);
const MUSICBRAINZ_ATTEMPTS = 5;

/** A MusicBrainz request in its turn. Its 503 is routine, not an outage: the server answers it to a
 * share of all requests whenever it is busy ("x-ratelimit-zone: global"), however slowly one client
 * asks, with a Retry-After of a second. So a 503 is asked again, after 1, 2, 4 and 8 seconds (or the
 * wait it names when that is longer, ten at most); the last attempt's response is returned whatever it is. */
async function musicbrainzFetch(url: string): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    await musicbrainzSlot();
    const res = await fetchWithTimeout(url, { headers: { "User-Agent": MUSICBRAINZ_USER_AGENT } });
    if (res.status !== 503 || attempt >= MUSICBRAINZ_ATTEMPTS) return res;
    const namedMs = Number(res.headers.get("Retry-After")) * 1000;
    await sleep(Math.min(Math.max(namedMs > 0 ? namedMs : 0, 1000 * 2 ** (attempt - 1)), 10_000));
  }
}

/** Reads every page of a provider's paged child list (albums, books, issues, chapters) — Add and
 * Refresh both only ever see what this returns, so a first-page-only read left the rest missing
 * for good. `fetchPage` gets the page index and how many raw items were collected so far (the
 * offset, for offset-based APIs). Only a first-page failure throws: a later one keeps what was
 * already read, since Add and Refresh only ever add missing children and the next Refresh picks
 * up the rest, whereas throwing would drop even the pages that did load. */
async function collectPages<T>(maxPages: number, fetchPage: (page: number, collected: number) => Promise<{ items: T[]; done: boolean }>): Promise<T[]> {
  const all: T[] = [];
  for (let page = 0; page < maxPages; page++) {
    let result: { items: T[]; done: boolean };
    try {
      result = await fetchPage(page, all.length);
    } catch (err) {
      if (page === 0) throw err;
      break;
    }
    all.push(...result.items);
    if (result.done || result.items.length === 0) break;
  }
  return all;
}

/** A provider timestamp as the calendar date in the broadcaster's own time zone. Sliced as a UTC
 * string, a US evening broadcast (Sunday 9pm ET is Monday 01:00Z) lands on the next day, which
 * breaks daily-show air-date matching. Falls back to the UTC date for a missing/unknown zone. */
function dateInTimeZone(timestamp: Date, timeZone: string | null | undefined): string | null {
  if (isNaN(timestamp.getTime())) return null;
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(timestamp);
      const part = (type: string) => parts.find((p) => p.type === type)?.value;
      return `${part("year")}-${part("month")}-${part("day")}`;
    } catch {
      // RangeError for a zone name Intl doesn't know — use the UTC date below
    }
  }
  return timestamp.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// TMDB in the configured metadata language (see metadataLanguage.ts for why only descriptions follow it)
// ---------------------------------------------------------------------------

/** One TMDB list endpoint: the English rows (the request every install has always made) plus the language's descriptive fields. */
async function fetchTmdbList(url: URL, failure: string): Promise<any[]> {
  const [res, localized] = await Promise.all([fetch(url.toString()), fetchTmdbLocalized(url)]);
  if (!res.ok) throw new Error(`${failure}: HTTP ${res.status}`);
  const body: any = await res.json();
  const rows = overlayTmdbRows(body.results ?? [], localized?.results);
  // The language request failed (as opposed to TMDB having no translation): say so on every row, see MetadataSearchResult.localizationFailed.
  return localizationFailed(localized) ? rows.map((row) => ({ ...row, localizationFailed: true })) : rows;
}

// ---------------------------------------------------------------------------
// Movies: TMDB, OMDb
// ---------------------------------------------------------------------------

async function searchMoviesTmdb(query: string): Promise<MetadataSearchResult[]> {
  const key = requireSetting("tmdbApiKey", "TMDB API key");
  const url = new URL("https://api.themoviedb.org/3/search/movie");
  url.searchParams.set("api_key", key);
  url.searchParams.set("query", query);

  const rows = await fetchTmdbList(url, "TMDB movie search failed");

  return rows.map((r: any) => ({
    title: r.title,
    year: r.release_date ? Number(r.release_date.slice(0, 4)) : null,
    overview: r.overview || null,
    posterUrl: r.poster_path ? `${TMDB_IMAGE_BASE}${r.poster_path}` : null,
    externalIds: { tmdb: String(r.id) },
    releaseDate: r.release_date || null,
    backdropUrl: r.backdrop_path ? `${TMDB_BACKDROP_BASE}${r.backdrop_path}` : null,
    rating: typeof r.vote_average === "number" && r.vote_average > 0 ? r.vote_average : null,
    ...(r.localizationFailed ? { localizationFailed: true } : {}),
  }));
}

/** TMDB's separate /movie/{id}/release_dates endpoint — the main movie detail response only ever
 * carries one generic `release_date` (usually the theatrical/earliest one, already used for
 * `releaseDate` above); this is the only place Digital/Physical dates AND the MPAA certification
 * live. Per-region (each TMDB "result" is one country), with a `type` enum: 1=Premiere, 2=Limited
 * theatrical, 3=Theatrical, 4=Digital, 5=Physical, 6=TV — each entry can also carry its own
 * `certification` string. Prefers the US region (the most consistently populated one) and falls
 * back to any region — most movies have neither release-date type yet, so both date fields are
 * often null even for an otherwise fully-matched movie. */
async function fetchMovieReleaseDatesTmdb(
  tmdbId: string,
  apiKey: string
): Promise<{ digitalReleaseDate: string | null; physicalReleaseDate: string | null; contentRating: string | null }> {
  const res = await fetch(`https://api.themoviedb.org/3/movie/${tmdbId}/release_dates?api_key=${apiKey}`);
  if (!res.ok) throw new Error(`TMDB release dates lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();
  const regions: any[] = body.results ?? [];
  const us = regions.filter((r) => r.iso_3166_1 === "US");

  function datesOfType(regionList: any[], type: number): string[] {
    return regionList
      .flatMap((r) => r.release_dates ?? [])
      .filter((d) => d.type === type && d.release_date)
      .map((d) => String(d.release_date).slice(0, 10))
      .sort();
  }

  function earliestDateForType(type: number): string | null {
    const usDates = datesOfType(us, type);
    if (usDates.length > 0) return usDates[0];
    return datesOfType(regions, type)[0] ?? null;
  }

  function certificationOf(regionList: any[]): string | null {
    for (const entry of regionList.flatMap((r) => r.release_dates ?? [])) {
      if (entry.certification) return entry.certification;
    }
    return null;
  }

  return {
    digitalReleaseDate: earliestDateForType(4),
    physicalReleaseDate: earliestDateForType(5),
    contentRating: normalizeContentRating(certificationOf(us) ?? certificationOf(regions)),
  };
}

/** Direct-by-id lookup, not search — for callers that already have a TMDB id (an Overseerr/
 * Jellyseerr webhook's approved request, for one) rather than a title to search for. */
export async function fetchMovieByTmdbId(tmdbId: string): Promise<MetadataSearchResult> {
  const key = requireSetting("tmdbApiKey", "TMDB API key");
  const detailUrl = new URL(`https://api.themoviedb.org/3/movie/${tmdbId}`);
  detailUrl.searchParams.set("api_key", key);
  const [res, localized] = await Promise.all([fetch(detailUrl.toString()), fetchTmdbLocalized(detailUrl)]);
  if (!res.ok) throw new Error(`TMDB movie lookup failed: HTTP ${res.status}`);
  const r: any = await res.json();
  // Best-effort: a hiccup on this second call (or a movie TMDB simply has no digital/physical
  // dates/certification recorded for) just leaves those fields null rather than failing the whole
  // lookup.
  const releaseDates = await fetchMovieReleaseDatesTmdb(String(r.id), key).catch(() => ({
    digitalReleaseDate: null,
    physicalReleaseDate: null,
    contentRating: null,
  }));
  const posterPath = localized?.poster_path || r.poster_path;
  const backdropPath = localized?.backdrop_path || r.backdrop_path;
  return {
    title: r.title,
    year: r.release_date ? Number(r.release_date.slice(0, 4)) : null,
    overview: preferLocalized(r.overview, localized?.overview),
    posterUrl: posterPath ? `${TMDB_IMAGE_BASE}${posterPath}` : null,
    externalIds: { tmdb: String(r.id) },
    releaseDate: r.release_date || null,
    backdropUrl: backdropPath ? `${TMDB_BACKDROP_BASE}${backdropPath}` : null,
    rating: typeof r.vote_average === "number" && r.vote_average > 0 ? r.vote_average : null,
    ...(localizationFailed(localized) ? { localizationFailed: true } : {}),
    runtimeMinutes: typeof r.runtime === "number" && r.runtime > 0 ? r.runtime : null,
    studio: r.production_companies?.[0]?.name ?? null,
    digitalReleaseDate: releaseDates.digitalReleaseDate,
    physicalReleaseDate: releaseDates.physicalReleaseDate,
    status: r.status || null,
    contentRating: releaseDates.contentRating,
    genres: Array.isArray(r.genres) ? r.genres.map((g: any) => g.name).filter(Boolean) : [],
  };
}

/**
 * The IMDb id of a title that carries only another provider's id, asked of the providers that list external ids:
 * TMDB (/external_ids of the movie or show) first, then TheTVDB (the series' remote ids). Null when no provider
 * answers (no key, an unknown id, a network error), so a caller can leave the title as it is.
 */
/** How long one provider may take to answer an IMDb id lookup. */
const IMDB_LOOKUP_TIMEOUT_MS = 10_000;

export async function fetchImdbIdFor(type: MediaType, externalIds: Record<string, string>): Promise<string | null> {
  const isImdb = (v: unknown): v is string => typeof v === "string" && /^tt\d+$/.test(v);
  if (isImdb(externalIds.imdb)) return externalIds.imdb;
  const isMovie = type === "movie" || type === "ppv";
  const isShow = type === "series" || type === "anime";
  if (!isMovie && !isShow) return null;

  const tmdbKey = getSetting("tmdbApiKey");
  if (externalIds.tmdb && tmdbKey) {
    try {
      const res = await fetchWithTimeout(`https://api.themoviedb.org/3/${isMovie ? "movie" : "tv"}/${encodeURIComponent(externalIds.tmdb)}/external_ids?api_key=${tmdbKey}`, {}, IMDB_LOOKUP_TIMEOUT_MS);
      if (res.ok) {
        const body: any = await res.json();
        if (isImdb(body?.imdb_id)) return body.imdb_id;
      }
    } catch {
      // fall through to the next provider
    }
  }
  if (isShow && externalIds.tvdb) {
    try {
      const body = await tvdbFetch(`/v4/series/${encodeURIComponent(externalIds.tvdb)}/extended`, {}, IMDB_LOOKUP_TIMEOUT_MS);
      const remote = (body?.data?.remoteIds ?? []).find((r: any) => /imdb/i.test(String(r?.sourceName ?? "")));
      if (isImdb(remote?.id)) return remote.id;
    } catch {
      // no TheTVDB key, or it does not know the id
    }
  }
  return null;
}

/** TMDB's separate /tv/{id}/content_ratings endpoint — the main series detail response carries no
 * certification at all. Same per-region shape and US-then-any-region preference as
 * fetchMovieReleaseDatesTmdb's certification lookup, just a flatter response (one `rating` string
 * per region, no `type` enum to filter by). Best-effort: most shows don't have a certification for
 * every region, so this often ends up null even for a fully-matched series. */
async function fetchSeriesContentRatingTmdb(tmdbId: string, apiKey: string): Promise<string | null> {
  const res = await fetch(`https://api.themoviedb.org/3/tv/${tmdbId}/content_ratings?api_key=${apiKey}`);
  if (!res.ok) throw new Error(`TMDB content ratings lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();
  const regions: any[] = body.results ?? [];
  const us = regions.find((r) => r.iso_3166_1 === "US");
  return normalizeContentRating(us?.rating || regions.find((r) => r.rating)?.rating || null);
}

export async function fetchSeriesByTmdbId(tmdbId: string): Promise<MetadataSearchResult> {
  const key = requireSetting("tmdbApiKey", "TMDB API key");
  const detailUrl = new URL(`https://api.themoviedb.org/3/tv/${tmdbId}`);
  detailUrl.searchParams.set("api_key", key);
  const [res, localized] = await Promise.all([fetch(detailUrl.toString()), fetchTmdbLocalized(detailUrl)]);
  if (!res.ok) throw new Error(`TMDB series lookup failed: HTTP ${res.status}`);
  const r: any = await res.json();
  // Best-effort: a hiccup on this second call just leaves contentRating null rather than failing
  // the whole lookup.
  const contentRating = await fetchSeriesContentRatingTmdb(String(r.id), key).catch(() => null);
  const posterPath = localized?.poster_path || r.poster_path;
  const backdropPath = localized?.backdrop_path || r.backdrop_path;
  return {
    title: r.name,
    year: r.first_air_date ? Number(r.first_air_date.slice(0, 4)) : null,
    overview: preferLocalized(r.overview, localized?.overview),
    posterUrl: posterPath ? `${TMDB_IMAGE_BASE}${posterPath}` : null,
    externalIds: { tmdb: String(r.id) },
    backdropUrl: backdropPath ? `${TMDB_BACKDROP_BASE}${backdropPath}` : null,
    rating: typeof r.vote_average === "number" && r.vote_average > 0 ? r.vote_average : null,
    ...(localizationFailed(localized) ? { localizationFailed: true } : {}),
    runtimeMinutes: Array.isArray(r.episode_run_time) && r.episode_run_time.length > 0 ? r.episode_run_time[0] : null,
    status: r.status || null,
    contentRating,
    genres: Array.isArray(r.genres) ? r.genres.map((g: any) => g.name).filter(Boolean) : [],
  };
}

async function searchMoviesOmdb(query: string): Promise<MetadataSearchResult[]> {
  const key = requireSetting("omdbApiKey", "OMDb API key");
  const url = new URL("https://www.omdbapi.com/");
  url.searchParams.set("apikey", key);
  url.searchParams.set("s", query);
  url.searchParams.set("type", "movie");

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`OMDb movie search failed: HTTP ${res.status}`);
  const body: any = await res.json();
  if (body.Response === "False") return [];

  return (body.Search ?? []).map((m: any) => ({
    title: m.Title,
    year: m.Year ? Number(String(m.Year).slice(0, 4)) : null,
    overview: null,
    posterUrl: m.Poster && m.Poster !== "N/A" ? m.Poster : null,
    externalIds: { imdb: m.imdbID },
  }));
}

export interface ExternalRatings {
  imdbRating: number | null;
  rottenTomatoesScore: number | null;
  metacriticScore: number | null;
  /** OMDb's own `Rated` field (e.g. "PG-13"), normalized against CONTENT_RATING_ORDER — junk values
   * ("N/A"/"Not Rated"/"Unrated") and pre-MPAA classic-era ratings ("Approved"/"Passed") fall out to
   * null via the same normalizeContentRating() the TMDB lookups use. Exposed here for a caller that
   * wants OMDb's opinion specifically; not wired into the automatic scan/refresh pipeline itself,
   * which (like every other auto-populated field) stays TMDB-only, matching fetchOmdbRatings' own
   * on-demand-only role. */
  contentRating: string | null;
}

/** Radarr-style extra ratings row (IMDb + Rotten Tomatoes + Metacritic) via OMDb's by-id lookup,
 * which — unlike its search endpoint (searchMoviesOmdb above) — returns a `Ratings[]` array with
 * each source's own score. On-demand only (not stored on the item), same pattern as
 * fetchCastFor/fetchAlternateTitlesFor, since OMDb's free tier is rate-limited and these are
 * rarely-viewed extras rather than something every page load needs. */
export async function fetchOmdbRatings(imdbId: string): Promise<ExternalRatings> {
  const key = requireSetting("omdbApiKey", "OMDb API key");
  const url = new URL("https://www.omdbapi.com/");
  url.searchParams.set("apikey", key);
  url.searchParams.set("i", imdbId);

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`OMDb lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();
  if (body.Response === "False") throw new Error(body.Error || "OMDb has no record for this title");

  const ratings: { Source: string; Value: string }[] = body.Ratings ?? [];
  const rt = ratings.find((r) => r.Source === "Rotten Tomatoes")?.Value;
  const mc = ratings.find((r) => r.Source === "Metacritic")?.Value;
  const imdbRating = body.imdbRating && body.imdbRating !== "N/A" ? Number(body.imdbRating) : null;

  return {
    imdbRating: Number.isFinite(imdbRating) ? imdbRating : null,
    rottenTomatoesScore: rt ? Number(rt.replace("%", "")) : null,
    metacriticScore: mc ? Number(mc.split("/")[0]) : null,
    contentRating: normalizeContentRating(body.Rated),
  };
}

const TRAKT_USER_AGENT = "AoNarr/0.1 (self-hosted media manager)";

function traktHeaders(clientId: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "trakt-api-version": "2",
    "trakt-api-key": clientId,
    "User-Agent": TRAKT_USER_AGENT,
  };
}

/** Trakt's documented limit is 1000 GET calls per 5 minutes (an average of one every 300ms), but
 * real-world reports (their own forums/GitHub issues) show even ~1s spacing alone still 429s
 * sometimes — the limit is enforced as a burst window, not a smooth average, so pacing alone isn't
 * airtight the way it is for Discogs/ComicVine below. 400ms keeps comfortably under the documented
 * average while staying fast for the common case (one item's search + episode fetch = 2-3 calls). */
const traktRequestSlot = requestSpacer(400);

/** Every Trakt call funnels through here: paced by traktRequestSlot, and a 429 (which Trakt's own
 * API docs say every client must be prepared to handle, not just avoid) waits out the `Retry-After`
 * header — or a conservative default when Trakt doesn't send one — and retries a few times before
 * giving up, instead of the search/lookup failing outright on what's usually a transient burst. */
async function traktFetch(url: string, clientId: string): Promise<Response> {
  const headers = traktHeaders(clientId);
  for (let attempt = 0; ; attempt++) {
    await traktRequestSlot();
    const res = await fetch(url, { headers });
    if (res.status !== 429 || attempt >= 3) return res;
    const retryAfterSeconds = Number(res.headers.get("Retry-After"));
    const waitMs = (Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds : 2) * 1000;
    log.warn(`[metadata] Trakt rate limit hit, waiting ${waitMs}ms before retry ${attempt + 1}/3`);
    await sleep(waitMs);
  }
}

/** The overview Trakt holds for a movie or show in the metadata language (its translations endpoint takes the two-letter code),
 * or null for English and when Trakt has no translation. Only an overview is taken: the title is what the item is matched by. */
async function traktTranslatedOverview(kind: "movies" | "shows", id: string, clientId: string): Promise<string | null> {
  const language = traktLanguage();
  if (!language) return null;
  try {
    const res = await traktFetch(`https://api.trakt.tv/${kind}/${encodeURIComponent(id)}/translations/${language}`, clientId);
    if (!res.ok) return null;
    const rows: any = await res.json();
    return Array.isArray(rows) ? rows.find((row) => typeof row?.overview === "string" && row.overview.trim() !== "")?.overview ?? null : null;
  } catch {
    return null;
  }
}

async function searchMoviesTrakt(query: string): Promise<MetadataSearchResult[]> {
  const clientId = requireSetting("traktClientId", "Trakt Client ID");
  const url = new URL("https://api.trakt.tv/search/movie");
  url.searchParams.set("query", query);
  url.searchParams.set("extended", "full"); // the minimal default response has no overview

  const res = await traktFetch(url.toString(), clientId);
  if (!res.ok) throw new Error(`Trakt movie search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  return (body ?? []).map((r: any) => ({
    title: r.movie.title,
    year: r.movie.year ?? null,
    overview: r.movie.overview || null,
    posterUrl: null, // Trakt's basic search response has no images
    externalIds: {
      trakt: String(r.movie.ids.trakt),
      ...(r.movie.ids.imdb ? { imdb: r.movie.ids.imdb } : {}),
    },
  }));
}

// ---------------------------------------------------------------------------
// Series: TMDB, TVDB, TVMaze, Trakt
// ---------------------------------------------------------------------------

async function searchSeriesTmdb(query: string): Promise<MetadataSearchResult[]> {
  const key = requireSetting("tmdbApiKey", "TMDB API key");
  const url = new URL("https://api.themoviedb.org/3/search/tv");
  url.searchParams.set("api_key", key);
  url.searchParams.set("query", query);

  const rows = await fetchTmdbList(url, "TMDB series search failed");

  return rows.map((r: any) => ({
    title: r.name,
    year: r.first_air_date ? Number(r.first_air_date.slice(0, 4)) : null,
    overview: r.overview || null,
    posterUrl: r.poster_path ? `${TMDB_IMAGE_BASE}${r.poster_path}` : null,
    externalIds: { tmdb: String(r.id) },
    backdropUrl: r.backdrop_path ? `${TMDB_BACKDROP_BASE}${r.backdrop_path}` : null,
    rating: typeof r.vote_average === "number" && r.vote_average > 0 ? r.vote_average : null,
    ...(r.localizationFailed ? { localizationFailed: true } : {}),
  }));
}

// ---------------------------------------------------------------------------
// Discover — TMDB's trending endpoint, for a browse/discover page (Overseerr/Jellyseerr-style)
// instead of only search-then-request. Movies and TV only; TMDB has no equivalent trending concept
// for the other library types.
// ---------------------------------------------------------------------------

export async function fetchTrendingMovies(): Promise<MetadataSearchResult[]> {
  const key = requireSetting("tmdbApiKey", "TMDB API key");
  const url = new URL("https://api.themoviedb.org/3/trending/movie/week");
  url.searchParams.set("api_key", key);
  const rows = await fetchTmdbList(url, "TMDB trending movies failed");
  return rows.map((r: any) => ({
    title: r.title,
    year: r.release_date ? Number(r.release_date.slice(0, 4)) : null,
    overview: r.overview || null,
    posterUrl: r.poster_path ? `${TMDB_IMAGE_BASE}${r.poster_path}` : null,
    externalIds: { tmdb: String(r.id) },
    releaseDate: r.release_date || null,
    backdropUrl: r.backdrop_path ? `${TMDB_BACKDROP_BASE}${r.backdrop_path}` : null,
    rating: typeof r.vote_average === "number" && r.vote_average > 0 ? r.vote_average : null,
  }));
}

export async function fetchTrendingSeries(): Promise<MetadataSearchResult[]> {
  const key = requireSetting("tmdbApiKey", "TMDB API key");
  const url = new URL("https://api.themoviedb.org/3/trending/tv/week");
  url.searchParams.set("api_key", key);
  const rows = await fetchTmdbList(url, "TMDB trending series failed");
  return rows.map((r: any) => ({
    title: r.name,
    year: r.first_air_date ? Number(r.first_air_date.slice(0, 4)) : null,
    overview: r.overview || null,
    posterUrl: r.poster_path ? `${TMDB_IMAGE_BASE}${r.poster_path}` : null,
    externalIds: { tmdb: String(r.id) },
    backdropUrl: r.backdrop_path ? `${TMDB_BACKDROP_BASE}${r.backdrop_path}` : null,
    rating: typeof r.vote_average === "number" && r.vote_average > 0 ? r.vote_average : null,
  }));
}

async function fetchSeriesEpisodesTmdb(tmdbId: string): Promise<MetadataEpisode[]> {
  const key = requireSetting("tmdbApiKey", "TMDB API key");
  const detailUrl = new URL(`https://api.themoviedb.org/3/tv/${tmdbId}`);
  detailUrl.searchParams.set("api_key", key);
  const detailRes = await fetch(detailUrl.toString());
  if (!detailRes.ok) throw new Error(`TMDB series lookup failed: HTTP ${detailRes.status}`);
  const detail: any = await detailRes.json();

  const seasonNumbers: number[] = (detail.seasons ?? [])
    .map((s: any) => s.season_number)
    .filter((n: number) => n > 0);

  const episodes: MetadataEpisode[] = [];
  for (const seasonNumber of seasonNumbers) {
    const seasonUrl = new URL(`https://api.themoviedb.org/3/tv/${tmdbId}/season/${seasonNumber}`);
    seasonUrl.searchParams.set("api_key", key);
    const [seasonRes, localizedSeason] = await Promise.all([fetch(seasonUrl.toString()), fetchTmdbLocalized(seasonUrl)]);
    if (!seasonRes.ok) continue;
    const season: any = await seasonRes.json();
    // Episode titles stay as TMDB lists them by default: the episodes table keeps one title, which
    // naming, release matching and the importer all read, so only the overview follows the language.
    const localizedOverviews = new Map<number, string>(
      (localizedSeason?.episodes ?? []).map((ep: any): [number, string] => [ep.episode_number, ep.overview])
    );
    for (const ep of season.episodes ?? []) {
      episodes.push({
        seasonNumber,
        episodeNumber: ep.episode_number,
        title: ep.name || null,
        airDate: ep.air_date || null,
        overview: preferLocalized(ep.overview, localizedOverviews.get(ep.episode_number)),
        ...(ep.still_path ? { thumbUrl: `${TMDB_EPISODE_STILL_BASE}${ep.still_path}` } : {}),
      });
    }
  }
  return episodes;
}

/** TMDB's own show-detail response (the same endpoint fetchSeriesEpisodesTmdb already hits) already
 * carries each season's poster_path in `seasons[]` — this is a second, cheap call to that one
 * endpoint (not a new API surface) rather than threading season posters through the much larger
 * per-season episode fetch loop. TVDB/TVMaze have no season-poster field wired up on the endpoints
 * already used here, so they fall through to fetchSeriesSeasonsFor's [] default below. */
async function fetchSeriesSeasonsTmdb(tmdbId: string): Promise<MetadataSeason[]> {
  const key = requireSetting("tmdbApiKey", "TMDB API key");
  const detailUrl = new URL(`https://api.themoviedb.org/3/tv/${tmdbId}`);
  detailUrl.searchParams.set("api_key", key);
  const [detailRes, localized] = await Promise.all([fetch(detailUrl.toString()), fetchTmdbLocalized(detailUrl)]);
  if (!detailRes.ok) throw new Error(`TMDB series lookup failed: HTTP ${detailRes.status}`);
  const detail: any = await detailRes.json();
  // A season poster in the metadata language when TMDB has one, else the default one.
  const localizedPosters = new Map<number, string>((localized?.seasons ?? []).map((s: any): [number, string] => [s.season_number, s.poster_path]));
  return (detail.seasons ?? [])
    .filter((s: any) => s.season_number > 0)
    .map((s: any) => {
      const posterPath = localizedPosters.get(s.season_number) || s.poster_path;
      return { seasonNumber: s.season_number, posterUrl: posterPath ? `${TMDB_IMAGE_BASE}${posterPath}` : null };
    });
}

/** Best-effort — a show not matched to TMDB simply gets no season artwork rather than an error. */
export async function fetchSeriesSeasonsFor(externalIds: Record<string, string>): Promise<MetadataSeason[]> {
  if (externalIds.tmdb) return fetchSeriesSeasonsTmdb(externalIds.tmdb).catch(() => []);
  return [];
}

let tvdbToken: string | null = null;

/** A fetch with a timeout when one is given, else the plain one (the TVDB callers that always had none keep that). */
function fetchMaybeTimed(url: string, options: RequestInit, timeoutMs?: number): Promise<Response> {
  return timeoutMs ? fetchWithTimeout(url, options, timeoutMs) : fetch(url, options);
}

async function getTvdbToken(forceRefresh = false, timeoutMs?: number): Promise<string> {
  if (tvdbToken && !forceRefresh) return tvdbToken;
  const key = requireSetting("tvdbApiKey", "TVDB API key");
  const res = await fetchMaybeTimed(
    "https://api4.thetvdb.com/v4/login",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apikey: key }),
    },
    timeoutMs
  );
  if (!res.ok) throw new Error(`TVDB login failed: HTTP ${res.status}`);
  const body: any = await res.json();
  if (!body.data?.token) throw new Error("TVDB login did not return a token");
  tvdbToken = body.data.token;
  return tvdbToken as string;
}

async function tvdbFetch(path: string, params: Record<string, string> = {}, timeoutMs?: number): Promise<any> {
  const url = new URL(`https://api4.thetvdb.com${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);

  let token = await getTvdbToken(false, timeoutMs);
  let res = await fetchMaybeTimed(url.toString(), { headers: { Authorization: `Bearer ${token}` } }, timeoutMs);
  if (res.status === 401) {
    token = await getTvdbToken(true, timeoutMs);
    res = await fetchMaybeTimed(url.toString(), { headers: { Authorization: `Bearer ${token}` } }, timeoutMs);
  }
  if (!res.ok) throw new Error(`TVDB request failed: HTTP ${res.status}`);
  return res.json();
}

async function searchSeriesTvdb(query: string): Promise<MetadataSearchResult[]> {
  const body = await tvdbFetch("/v4/search", { query, type: "series" });
  // A search hit carries its overview in every language TheTVDB has it in ("overviews", keyed by the
  // three-letter code), so the metadata language costs no extra request here. Its default overview is
  // in the series' original language (primary_language), which for an anime is not English.
  return (body.data ?? []).map((s: any) => {
    const language = tvdbLanguageFor(s.primary_language);
    return {
      title: s.name,
      year: s.year ? Number(s.year) : null,
      overview: preferLocalized(s.overview, language ? s.overviews?.[language] : null),
      posterUrl: s.image_url || s.thumbnail || null,
      externalIds: { tvdb: String(s.tvdb_id ?? s.id) },
    };
  });
}

/** Every page of one TheTVDB episode listing, with the series record the first page carries. */
async function tvdbEpisodePages(path: string): Promise<{ series: any; episodes: any[] }> {
  // This endpoint is paged (500 episodes per page); without following links.next, a long-running
  // show's later seasons are never created. The page cap only guards against a runaway `next`.
  const episodes: any[] = [];
  let series: any = null;
  for (let page = 0; page < 100; page++) {
    const body = await tvdbFetch(path, { page: String(page) });
    series ??= body.data?.series ?? null;
    const pageEpisodes: any[] = body.data?.episodes ?? [];
    episodes.push(...pageEpisodes);
    if (!body.links?.next || pageEpisodes.length === 0) break;
  }
  return { series, episodes };
}

async function fetchSeriesEpisodesTvdb(tvdbId: string): Promise<MetadataEpisode[]> {
  const { series, episodes } = await tvdbEpisodePages(`/v4/series/${tvdbId}/episodes/default`);

  // The same listing in the metadata language supplies the overviews. The episode title stays the one
  // the default listing gives (the episodes table keeps a single title, which naming and release
  // matching read), except in English for a series first made in another language: there the default
  // title is in that language (Japanese for an anime), which neither release names nor Sonarr use, so
  // the English title is taken when TheTVDB has a real one. A missing translation leaves the default.
  const key = (e: any) => `${e.seasonNumber}:${e.number}`;
  const overviews = new Map<string, string>();
  const titles = new Map<string, string>();
  const language = tvdbLanguageFor(series?.originalLanguage);
  if (language) {
    const englishTitles = language === "eng";
    try {
      for (const e of (await tvdbEpisodePages(`/v4/series/${tvdbId}/episodes/default/${language}`)).episodes) {
        if (e.overview) overviews.set(key(e), e.overview);
        if (englishTitles && hasRealEpisodeTitle(e.name)) titles.set(key(e), e.name);
      }
    } catch {
      // the default text stands
    }
  }
  return episodes.map((e: any) => ({
    seasonNumber: e.seasonNumber,
    episodeNumber: e.number,
    title: titles.get(key(e)) || e.name || null,
    airDate: e.aired || null,
    overview: preferLocalized(e.overview, overviews.get(key(e))),
    ...(typeof e.image === "string" && /^https:\/\//.test(e.image) ? { thumbUrl: e.image } : {}),
  }));
}

/** TVMaze's own id first, then the TVDB and IMDb ids it lists for the show (TheXEM's scene numbering is keyed by
 * the TVDB one). Its own id stays first: that is how fetchSeriesEpisodesFor tells the show is TVMaze's. */
function tvmazeExternalIds(show: any): Record<string, string> {
  return {
    tvmaze: String(show.id),
    ...(show.externals?.thetvdb ? { tvdb: String(show.externals.thetvdb) } : {}),
    ...(show.externals?.imdb ? { imdb: String(show.externals.imdb) } : {}),
  };
}

async function searchSeriesTvmaze(query: string): Promise<MetadataSearchResult[]> {
  const url = new URL("https://api.tvmaze.com/search/shows");
  url.searchParams.set("q", query);
  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`TVMaze search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  return (body ?? []).map((r: any) => ({
    title: r.show.name,
    year: r.show.premiered ? Number(r.show.premiered.slice(0, 4)) : null,
    overview: r.show.summary ? r.show.summary.replace(/<[^>]+>/g, "") : null,
    posterUrl: r.show.image?.medium || null,
    externalIds: tvmazeExternalIds(r.show),
  }));
}

async function fetchSeriesEpisodesTvmaze(tvmazeId: string): Promise<MetadataEpisode[]> {
  const res = await fetch(`https://api.tvmaze.com/shows/${tvmazeId}/episodes`);
  if (!res.ok) throw new Error(`TVMaze episodes lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();

  return (body ?? []).map((e: any) => ({
    seasonNumber: e.season,
    episodeNumber: e.number,
    title: e.name || null,
    airDate: e.airdate || null,
    overview: e.summary ? e.summary.replace(/<[^>]+>/g, "") : null,
    ...(e.image?.original || e.image?.medium ? { thumbUrl: String(e.image.original || e.image.medium) } : {}),
  }));
}

async function searchSeriesTrakt(query: string): Promise<MetadataSearchResult[]> {
  const clientId = requireSetting("traktClientId", "Trakt Client ID");
  const url = new URL("https://api.trakt.tv/search/show");
  url.searchParams.set("query", query);
  url.searchParams.set("extended", "full"); // the minimal default response has no overview

  const res = await traktFetch(url.toString(), clientId);
  if (!res.ok) throw new Error(`Trakt series search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  return (body ?? []).map((r: any) => ({
    title: r.show.title,
    year: r.show.year ?? null,
    overview: r.show.overview || null,
    posterUrl: null,
    externalIds: { trakt: String(r.show.ids.trakt) },
  }));
}

async function fetchSeriesEpisodesTrakt(traktId: string): Promise<MetadataEpisode[]> {
  const clientId = requireSetting("traktClientId", "Trakt Client ID");
  const url = new URL(`https://api.trakt.tv/shows/${traktId}/seasons`);
  // Plain `extended=episodes` returns bare episode stubs with no first_aired/overview — every
  // Trakt-sourced episode then had a null air date, so daily shows were never searched and the
  // "future" monitor option monitored the whole back catalogue.
  url.searchParams.set("extended", "full,episodes");

  // first_aired is a UTC timestamp; the show's airs.timezone turns it into the local air date.
  // Best-effort: without it the date falls back to UTC rather than failing the episode list.
  const [res, showRes] = await Promise.all([
    traktFetch(url.toString(), clientId),
    traktFetch(`https://api.trakt.tv/shows/${traktId}?extended=full`, clientId).catch(() => null),
  ]);
  if (!res.ok) throw new Error(`Trakt season lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();
  const show: any = showRes?.ok ? await showRes.json().catch(() => null) : null;
  const timeZone: string | null = show?.airs?.timezone ?? null;

  const episodes: MetadataEpisode[] = [];
  for (const season of body ?? []) {
    if (season.number === 0) continue; // specials
    for (const ep of season.episodes ?? []) {
      episodes.push({
        seasonNumber: season.number,
        episodeNumber: ep.number,
        title: ep.title || null,
        airDate: ep.first_aired ? dateInTimeZone(new Date(ep.first_aired), timeZone) : null,
        overview: ep.overview || null,
      });
    }
  }
  return episodes;
}

async function searchSeriesAnilist(query: string): Promise<MetadataSearchResult[]> {
  const gql = `
    query ($search: String) {
      Page(perPage: 15) {
        media(search: $search, type: ANIME) {
          id
          title { romaji english native }
          synonyms
          startDate { year }
          description(asHtml: false)
          coverImage { medium }
          bannerImage
          averageScore
          duration
        }
      }
    }
  `;
  const res = await fetch("https://graphql.anilist.co", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: gql, variables: { search: query } }),
  });
  if (!res.ok) throw new Error(`AniList search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  return (body?.data?.Page?.media ?? []).map((m: any) => ({
    title: m.title.english || m.title.romaji,
    year: m.startDate?.year ?? null,
    overview: m.description || null,
    posterUrl: m.coverImage?.medium || null,
    externalIds: { anilist: String(m.id) },
    backdropUrl: m.bannerImage || null,
    rating: typeof m.averageScore === "number" && m.averageScore > 0 ? m.averageScore / 10 : null,
    runtimeMinutes: typeof m.duration === "number" && m.duration > 0 ? m.duration : null,
  }));
}

/** AniList's airingAt is an absolute timestamp; anime air dates are Japanese broadcast dates. */
const ANILIST_BROADCAST_TIME_ZONE = "Asia/Tokyo";
/** AniList's per-page maximum. */
const ANILIST_PAGE_SIZE = 50;

async function anilistEpisodeQuery(query: string, variables: Record<string, number>): Promise<any> {
  const res = await fetch("https://graphql.anilist.co", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`AniList episode lookup failed: HTTP ${res.status}`);
  return res.json();
}

/**
 * AniList's public API doesn't expose per-episode titles/air dates through a simple query (that
 * needs the airing-schedule API), so this generates placeholder numbered episodes from the total
 * count — enough to track monitoring/download status per episode, titles just won't be filled in.
 *
 * A show still airing with no announced total (One Piece, Detective Conan) has `episodes: null`;
 * its `nextAiringEpisode` (or, between cours, its latest aired schedule entry) supplies the count
 * instead. Without it such a show never got any episode rows at all.
 *
 * Air dates come from AniList's airing schedule: every aired entry it has (newest first, so a cap
 * only drops the oldest) and the next ones to air. On a long runner that schedule reaches back only
 * a few seasons (One Piece's starts at episode 1123), so the older episodes stay undated — followed
 * by dated, already-aired ones, which is what marks them as aired rather than upcoming (see
 * upcomingEpisodes).
 */
async function fetchSeriesEpisodesAnilist(anilistId: string): Promise<MetadataEpisode[]> {
  const variables = { id: Number(anilistId) };
  const airedPage = `pageInfo { hasNextPage } airingSchedules(mediaId: $id, notYetAired: false, sort: EPISODE_DESC) { episode airingAt }`;
  let media: any = null;
  let upcoming: any[] = [];
  const aired = await collectPages<any>(10, async (page) => {
    if (page === 0) {
      const body = await anilistEpisodeQuery(
        `query ($id: Int) {
          Media(id: $id, type: ANIME) { episodes status endDate { year month day } nextAiringEpisode { episode airingAt } }
          aired: Page(perPage: ${ANILIST_PAGE_SIZE}) { ${airedPage} }
          upcoming: Page(perPage: ${ANILIST_PAGE_SIZE}) { airingSchedules(mediaId: $id, notYetAired: true, sort: EPISODE) { episode airingAt } }
        }`,
        variables
      );
      media = body?.data?.Media ?? null;
      upcoming = body?.data?.upcoming?.airingSchedules ?? [];
      return { items: body?.data?.aired?.airingSchedules ?? [], done: !body?.data?.aired?.pageInfo?.hasNextPage };
    }
    const body = await anilistEpisodeQuery(
      `query ($id: Int, $page: Int) { aired: Page(page: $page, perPage: ${ANILIST_PAGE_SIZE}) { ${airedPage} } }`,
      { ...variables, page: page + 1 }
    );
    return { items: body?.data?.aired?.airingSchedules ?? [], done: !body?.data?.aired?.pageInfo?.hasNextPage };
  });

  const next = media?.nextAiringEpisode;
  const nextNumber = typeof next?.episode === "number" && next.episode > 0 ? next.episode : 0;
  const airDates = new Map<number, string>();
  for (const entry of [...aired, ...upcoming, next]) {
    if (typeof entry?.episode !== "number" || typeof entry.airingAt !== "number") continue;
    const date = dateInTimeZone(new Date(entry.airingAt * 1000), ANILIST_BROADCAST_TIME_ZONE);
    if (date) airDates.set(entry.episode, date);
  }
  const lastAired = Math.max(0, ...aired.map((entry) => (typeof entry?.episode === "number" ? entry.episode : 0)));
  const count = Math.max(Number(media?.episodes) || 0, nextNumber, lastAired);
  if (!count) return [];
  const episodes: MetadataEpisode[] = Array.from({ length: count }, (_, i) => ({
    seasonNumber: 1,
    episodeNumber: i + 1,
    title: null,
    airDate: airDates.get(i + 1) ?? null,
    overview: null,
  }));
  // A finished show has aired every episode, but its schedule is often partial or missing (older
  // shows have none), leaving the tail undated and so counted as upcoming. Dating the final episode
  // marks every undated one before it as aired (see upcomingEpisodes). Lacking an end date, the
  // latest aired schedule entry is still a day the finale can't have preceded.
  const final = episodes[episodes.length - 1];
  if ((media?.status === "FINISHED" || media?.status === "CANCELLED") && !final.airDate) {
    const latestAired = aired
      .map((entry) => (typeof entry?.episode === "number" ? airDates.get(entry.episode) : undefined))
      .filter((date): date is string => !!date)
      .sort()
      .pop();
    final.airDate = anilistFuzzyDate(media.endDate) ?? latestAired ?? "1970-01-01";
  }
  return episodes;
}

/** An AniList FuzzyDate as YYYY-MM-DD, a missing month or day taken as the first: the earliest day
 * it can mean. Null without a year. */
function anilistFuzzyDate(date: { year?: unknown; month?: unknown; day?: unknown } | null | undefined): string | null {
  const year = Number(date?.year);
  if (!Number.isInteger(year) || year <= 0) return null;
  const part = (value: unknown) => String(Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : 1).padStart(2, "0");
  return `${String(year).padStart(4, "0")}-${part(date?.month)}-${part(date?.day)}`;
}

// ---------------------------------------------------------------------------
// Artists: MusicBrainz, Deezer, Discogs, Last.fm
// ---------------------------------------------------------------------------

async function searchArtistsMusicbrainz(query: string): Promise<MetadataSearchResult[]> {
  const url = new URL("https://musicbrainz.org/ws/2/artist");
  url.searchParams.set("query", query);
  url.searchParams.set("fmt", "json");
  url.searchParams.set("limit", "15");

  const res = await musicbrainzFetch(url.toString());
  if (!res.ok) throw new Error(`MusicBrainz artist search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  return (body.artists ?? []).map((a: any) => ({
    title: a.name,
    year: a["life-span"]?.begin ? Number(String(a["life-span"].begin).slice(0, 4)) : null,
    overview: a.disambiguation || null,
    posterUrl: null,
    externalIds: { musicbrainz: a.id },
  }));
}

/** Lidarr-style album-type filtering — MusicBrainz's release-group "type" covers Album/EP/Single/
 * Broadcast/Other; without this AoNarr always hardcoded "album" only, silently never offering an
 * artist's EPs/singles/live broadcasts at all. `musicAlbumTypes` is a global comma-separated
 * setting (not per-artist — AoNarr has no per-artist profile concept to hang it off yet) defaulting
 * to "album" alone so existing libraries see no behavior change until an admin opts into more. */
function configuredAlbumTypes(): string[] {
  const raw = getSetting("musicAlbumTypes");
  const types = (raw ? raw.split(",") : ["album"]).map((t) => t.trim().toLowerCase()).filter(Boolean);
  return types.length > 0 ? types : ["album"];
}

async function fetchArtistAlbumsMusicbrainz(mbid: string, profile: MetadataProfile | null = null): Promise<MetadataSubItem[]> {
  const types = musicbrainzTypeFilter(profile, configuredAlbumTypes());
  const groups = await collectPages<any>(20, async (_page, collected) => {
    const url = new URL("https://musicbrainz.org/ws/2/release-group");
    url.searchParams.set("artist", mbid);
    url.searchParams.set("fmt", "json");
    url.searchParams.set("limit", "100");
    url.searchParams.set("offset", String(collected));
    url.searchParams.set("type", types);

    const res = await musicbrainzFetch(url.toString());
    if (!res.ok) throw new Error(`MusicBrainz album lookup failed: HTTP ${res.status}`);
    const body: any = await res.json();
    const items: any[] = body["release-groups"] ?? [];
    return { items, done: collected + items.length >= (Number(body["release-group-count"]) || 0) };
  });

  return groups.map((rg: any) => ({
    title: rg.title,
    releaseDate: rg["first-release-date"] || null,
    externalId: rg.id,
    // Only what the provider sent, so an album from a source that reports no types looks as it always did.
    ...(rg["primary-type"] ? { primaryType: String(rg["primary-type"]).toLowerCase() } : {}),
    ...(Array.isArray(rg["secondary-types"]) && rg["secondary-types"].length > 0 ? { secondaryTypes: rg["secondary-types"].map((t: unknown) => String(t).toLowerCase()) } : {}),
  }));
}

/** Prefers an "Official" release (as opposed to a Bootleg/Promotion/Pseudo-Release), then one
 * tagged for a broad/worldwide or major English-speaking market (an original mainstream pressing
 * over a regional reissue), then the earliest date — a reasonable default "pick the release most
 * people mean by this album" heuristic in place of MusicBrainz's own arbitrary API ordering.
 * Not a manual picker (Lidarr lets an admin choose a specific release by hand); scoped here to an
 * automatic best-guess, since a full release-picker UI is a much bigger feature for a rarely-hit
 * edge case (most release-groups only have one release anyway). */
function pickBestRelease(releases: any[]): any | undefined {
  if (releases.length === 0) return undefined;
  const preferredCountries = new Set(["XW", "US", "GB"]);
  return [...releases].sort((a, b) => {
    const officialA = a.status === "Official" ? 1 : 0;
    const officialB = b.status === "Official" ? 1 : 0;
    if (officialA !== officialB) return officialB - officialA;
    const countryA = preferredCountries.has(a.country) ? 1 : 0;
    const countryB = preferredCountries.has(b.country) ? 1 : 0;
    if (countryA !== countryB) return countryB - countryA;
    const dateA = a.date ?? "9999";
    const dateB = b.date ?? "9999";
    return dateA.localeCompare(dateB);
  })[0];
}

async function fetchAlbumTracksMusicbrainz(releaseGroupMbid: string): Promise<MetadataTrack[]> {
  const rgUrl = new URL(`https://musicbrainz.org/ws/2/release-group/${releaseGroupMbid}`);
  rgUrl.searchParams.set("inc", "releases");
  rgUrl.searchParams.set("fmt", "json");
  const rgRes = await musicbrainzFetch(rgUrl.toString());
  if (!rgRes.ok) throw new Error(`MusicBrainz release-group lookup failed: HTTP ${rgRes.status}`);
  const rgBody: any = await rgRes.json();

  const releaseId = pickBestRelease(rgBody.releases ?? [])?.id;
  if (!releaseId) return [];

  const relUrl = new URL(`https://musicbrainz.org/ws/2/release/${releaseId}`);
  relUrl.searchParams.set("inc", "recordings");
  relUrl.searchParams.set("fmt", "json");
  const relRes = await musicbrainzFetch(relUrl.toString());
  if (!relRes.ok) throw new Error(`MusicBrainz release lookup failed: HTTP ${relRes.status}`);
  const relBody: any = await relRes.json();

  // Track numbers restart at 1 on every disc of a multi-disc release; `tracks` is keyed
  // UNIQUE(sub_item_id, track_number), so number them continuously across discs instead.
  const tracks: MetadataTrack[] = [];
  for (const medium of relBody.media ?? []) {
    const offset = tracks.length;
    for (const track of medium.tracks ?? []) {
      tracks.push({
        trackNumber: offset + (Number(track.number) || tracks.length - offset + 1),
        title: track.title ?? `Track ${track.number}`,
        durationSeconds: track.length ? Math.round(track.length / 1000) : null,
      });
    }
  }
  return tracks;
}

/** The Open Library author id (OL...A) in an `authors` entry of a book record: its `url` or `key` is a path such as /authors/OL79034A/Frank_Herbert. */
function openLibraryAuthorKey(author: any): string | null {
  for (const field of [author?.key, author?.url, author?.author?.key]) {
    const hit = typeof field === "string" ? /\/authors\/(OL\d+A)(?:[/?#]|$)/i.exec(field) : null;
    if (hit) return hit[1].toUpperCase();
  }
  return null;
}

async function searchArtistsDeezer(query: string): Promise<MetadataSearchResult[]> {
  const url = new URL("https://api.deezer.com/search/artist");
  url.searchParams.set("q", query);

  // Bounded like the MusicBrainz call: the add of an artist (one queue for all four Starr apps) waits for this poster lookup.
  const res = await fetchWithTimeout(url.toString());
  if (!res.ok) throw new Error(`Deezer artist search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  return (body.data ?? []).map((a: any) => ({
    title: a.name,
    year: null,
    overview: null,
    posterUrl: a.picture_medium || null,
    externalIds: { deezer: String(a.id) },
  }));
}

async function fetchArtistAlbumsDeezer(deezerArtistId: string): Promise<MetadataSubItem[]> {
  const albums = await collectPages<any>(20, async (_page, collected) => {
    const res = await fetch(`https://api.deezer.com/artist/${deezerArtistId}/albums?limit=100&index=${collected}`);
    if (!res.ok) throw new Error(`Deezer album lookup failed: HTTP ${res.status}`);
    const body: any = await res.json();
    return { items: body.data ?? [], done: !body.next };
  });

  return albums.map((al: any) => ({
    title: al.title,
    releaseDate: al.release_date || null,
    externalId: String(al.id),
    posterUrl: al.cover_medium || al.cover || null,
  }));
}

async function fetchAlbumTracksDeezer(deezerAlbumId: string): Promise<MetadataTrack[]> {
  const rows: any[] = [];
  for (let page = 0; page < 20; page++) {
    const res = await fetchWithTimeout(`https://api.deezer.com/album/${deezerAlbumId}/tracks?limit=500&index=${rows.length}`);
    if (!res.ok) throw new Error(`Deezer track lookup failed: HTTP ${res.status}`);
    const body: any = await res.json();
    const pageRows: any[] = body.data ?? [];
    rows.push(...pageRows);
    if (!body.next || pageRows.length === 0) break;
  }

  // track_position restarts at 1 on every disc, and `tracks` is keyed UNIQUE(sub_item_id,
  // track_number) — so, like the MusicBrainz fetch, number continuously by offsetting each disc
  // past every lower disc's highest track number.
  const discOf = (t: any): number => Number(t.disk_number) || 1;
  const highestOnDisc = new Map<number, number>();
  const numberOnDisc = rows.map((t) => {
    const disc = discOf(t);
    const n = Number(t.track_position) || (highestOnDisc.get(disc) ?? 0) + 1;
    highestOnDisc.set(disc, Math.max(highestOnDisc.get(disc) ?? 0, n));
    return n;
  });
  const discOffset = new Map<number, number>();
  let running = 0;
  for (const disc of [...highestOnDisc.keys()].sort((a, b) => a - b)) {
    discOffset.set(disc, running);
    running += highestOnDisc.get(disc)!;
  }

  return rows.map((t, i) => ({
    trackNumber: discOffset.get(discOf(t))! + numberOnDisc[i],
    title: t.title,
    durationSeconds: t.duration ?? null,
  }));
}

async function searchArtistsDiscogs(query: string): Promise<MetadataSearchResult[]> {
  const token = requireSetting("discogsToken", "Discogs personal access token");
  const url = new URL("https://api.discogs.com/database/search");
  url.searchParams.set("q", query);
  url.searchParams.set("type", "artist");
  url.searchParams.set("token", token);

  const res = await fetch(url.toString(), { headers: { "User-Agent": DISCOGS_USER_AGENT } });
  if (!res.ok) throw new Error(`Discogs artist search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  return (body.results ?? []).map((r: any) => ({
    title: r.title,
    year: null,
    overview: null,
    posterUrl: r.thumb || null,
    externalIds: { discogs: String(r.id) },
  }));
}

/** Discogs allows 60 authenticated requests per rolling minute. Unpaced, one large discography
 * (Pink Floyd is 37 pages) followed by the next artist on Refresh went past it, and the 429s
 * silently truncated the same artists on every Refresh. */
const discogsReleasePageSlot = requestSpacer(1100);

async function fetchArtistAlbumsDiscogs(discogsArtistId: string): Promise<MetadataSubItem[]> {
  const token = requireSetting("discogsToken", "Discogs personal access token");
  const releases = await collectPages<any>(50, async (page) => {
    await discogsReleasePageSlot();
    const url = new URL(`https://api.discogs.com/artists/${discogsArtistId}/releases`);
    url.searchParams.set("token", token);
    url.searchParams.set("per_page", "100");
    url.searchParams.set("page", String(page + 1));
    url.searchParams.set("sort", "year");

    const res = await fetch(url.toString(), { headers: { "User-Agent": DISCOGS_USER_AGENT } });
    if (!res.ok) throw new Error(`Discogs release lookup failed: HTTP ${res.status}`);
    const body: any = await res.json();
    return { items: body.releases ?? [], done: page + 1 >= (Number(body.pagination?.pages) || 0) };
  });

  const seen = new Set<string>();
  const results: MetadataSubItem[] = [];
  for (const r of releases) {
    if (r.role && r.role !== "Main") continue; // skip appearances/remixes credited to this artist
    if (seen.has(r.title)) continue;
    seen.add(r.title);
    results.push({ title: r.title, releaseDate: r.year ? String(r.year) : null, externalId: String(r.id), posterUrl: r.thumb || null });
  }
  return results;
}

async function searchArtistsLastfm(query: string): Promise<MetadataSearchResult[]> {
  const key = requireSetting("lastfmApiKey", "Last.fm API key");
  const url = new URL("https://ws.audioscrobbler.com/2.0/");
  url.searchParams.set("method", "artist.search");
  url.searchParams.set("artist", query);
  url.searchParams.set("api_key", key);
  url.searchParams.set("format", "json");

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Last.fm artist search failed: HTTP ${res.status}`);
  const body: any = await res.json();
  const matches = body?.results?.artistmatches?.artist ?? [];
  const list = Array.isArray(matches) ? matches : [matches];

  return list.map((a: any) => ({
    title: a.name,
    year: null,
    overview: null,
    posterUrl: Array.isArray(a.image) ? a.image.find((i: any) => i.size === "large")?.["#text"] || null : null,
    // Last.fm's MBID is often blank for lesser-known artists; fall back to name so the artist is
    // still re-queryable for albums even without one.
    externalIds: { lastfm: a.mbid || a.name },
  }));
}

async function fetchArtistAlbumsLastfm(idOrName: string): Promise<MetadataSubItem[]> {
  const key = requireSetting("lastfmApiKey", "Last.fm API key");
  const url = new URL("https://ws.audioscrobbler.com/2.0/");
  url.searchParams.set("method", "artist.gettopalbums");
  const looksLikeMbid = /^[0-9a-f-]{36}$/i.test(idOrName);
  url.searchParams.set(looksLikeMbid ? "mbid" : "artist", idOrName);
  url.searchParams.set("api_key", key);
  url.searchParams.set("format", "json");
  url.searchParams.set("limit", "100");

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Last.fm album lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();
  const rawAlbums = body?.topalbums?.album ?? [];
  // Same XML-to-JSON quirk as searchArtistsLastfm above: an artist with exactly one top album
  // gets a bare object here instead of a 1-element array, which would otherwise crash `.map`.
  const albums = Array.isArray(rawAlbums) ? rawAlbums : [rawAlbums];

  return albums.map((al: any) => ({
    title: al.name,
    releaseDate: null, // Last.fm's album endpoints don't include a release date
    externalId: al.mbid || al.name,
    posterUrl: Array.isArray(al.image) ? al.image.find((i: any) => i.size === "large")?.["#text"] || null : null,
  }));
}

// ---------------------------------------------------------------------------
// Authors: Open Library, Google Books
// ---------------------------------------------------------------------------

/** Open Library represents both an author's bio and a work's description as either a plain string
 * or a "{type: '/type/text', value: '...'}" wikitext wrapper, depending on the record — never both
 * shapes for the same field, but a caller can't predict which one a given entry uses. */
function openLibraryText(value: unknown): string | null {
  if (typeof value === "string") return value || null;
  if (value && typeof value === "object" && typeof (value as any).value === "string") return (value as any).value || null;
  return null;
}

async function searchAuthorsOpenlibrary(query: string): Promise<MetadataSearchResult[]> {
  const url = new URL("https://openlibrary.org/search/authors.json");
  url.searchParams.set("q", query);

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Open Library author search failed: HTTP ${res.status}`);
  const body: any = await res.json();
  const docs: any[] = body.docs ?? [];

  // The search endpoint above never includes a bio (just birth_date/top_work/work_count) — only
  // the per-author detail endpoint does. Fetched concurrently per candidate, not just for whichever
  // one ends up picked: a name search realistically returns a handful of results, not hundreds, so
  // the extra round trip per candidate is cheap, and it lets the admin actually read a real bio
  // before picking one rather than just the "Known for: X" placeholder every result used to show.
  return Promise.all(
    docs.map(async (d) => {
      let bio: string | null = null;
      if (d.key) {
        try {
          const detailRes = await fetch(`https://openlibrary.org/authors/${d.key}.json`);
          if (detailRes.ok) bio = openLibraryText(((await detailRes.json()) as any).bio);
        } catch {
          // Best-effort enrichment only — the "Known for:" fallback below still gives a usable result.
        }
      }
      return {
        title: d.name,
        year: d.birth_date ? Number(String(d.birth_date).slice(-4)) || null : null,
        overview: bio || (d.top_work ? `Known for: ${d.top_work}` : null),
        posterUrl: d.key ? `https://covers.openlibrary.org/a/olid/${d.key}-M.jpg` : null,
        externalIds: { openlibrary: d.key },
      };
    })
  );
}

async function fetchAuthorBooksOpenlibrary(openLibraryKey: string): Promise<MetadataSubItem[]> {
  // Without an explicit limit this endpoint returns only 50 works (of 600+ for a prolific author).
  const works = await collectPages<any>(10, async (_page, collected) => {
    const url = `https://openlibrary.org/authors/${openLibraryKey}/works.json?limit=1000&offset=${collected}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Open Library works lookup failed: HTTP ${res.status}`);
    const body: any = await res.json();
    const items: any[] = body.entries ?? [];
    return { items, done: collected + items.length >= (Number(body.size) || 0) };
  });

  // A handful of Open Library "work" entries carry no title at all (data-quality gaps in their
  // catalog, not a query issue on our end) — sub_items.title is NOT NULL, so skip those rather
  // than let one bad entry fail the whole author's book-list insert transaction.
  return works
    .filter((w: any) => w.title)
    .map((w: any) => ({
      title: w.title,
      releaseDate: w.first_publish_date || null,
    }));
}

/** Google Books has no stable per-author id, so the author's display name doubles as its "external id" for re-querying. */
async function searchAuthorsGoogleBooks(query: string): Promise<MetadataSearchResult[]> {
  const key = getSetting("googleBooksApiKey");
  const url = new URL("https://www.googleapis.com/books/v1/volumes");
  url.searchParams.set("q", `inauthor:"${query}"`);
  url.searchParams.set("maxResults", "20");
  if (key) url.searchParams.set("key", key);

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Google Books search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  const seen = new Map<string, MetadataSearchResult>();
  for (const item of body.items ?? []) {
    for (const author of item.volumeInfo?.authors ?? []) {
      if (seen.has(author)) continue;
      seen.set(author, {
        title: author,
        year: null,
        overview: item.volumeInfo?.title ? `Known for: ${item.volumeInfo.title}` : null,
        posterUrl: item.volumeInfo?.imageLinks?.thumbnail || null,
        externalIds: { googlebooks: author },
      });
    }
  }
  return Array.from(seen.values());
}

async function fetchAuthorBooksGoogleBooks(authorName: string): Promise<MetadataSubItem[]> {
  const key = getSetting("googleBooksApiKey");
  // 40 is the API's per-request maximum; its totalItems is only an estimate, so a short page ends it.
  const volumes = await collectPages<any>(10, async (_page, collected) => {
    const url = new URL("https://www.googleapis.com/books/v1/volumes");
    url.searchParams.set("q", `inauthor:"${authorName}"`);
    url.searchParams.set("maxResults", "40");
    url.searchParams.set("startIndex", String(collected));
    if (key) url.searchParams.set("key", key);

    const res = await fetch(url.toString());
    if (!res.ok) throw new Error(`Google Books works lookup failed: HTTP ${res.status}`);
    const body: any = await res.json();
    const items: any[] = body.items ?? [];
    return { items, done: items.length < 40 };
  });

  // Google Books lists every edition as its own volume, which multiplies once several pages are
  // read — one child per title, the same key Refresh uses to spot a book it already has.
  const seen = new Set<string>();
  const books: MetadataSubItem[] = [];
  for (const item of volumes) {
    const title = item.volumeInfo?.title ?? "Untitled";
    if (seen.has(title)) continue;
    seen.add(title);
    books.push({ title, releaseDate: item.volumeInfo?.publishedDate || null });
  }
  return books;
}

/** Apple's iTunes Search API — public, keyless, official. Searches ebooks by title/keyword like
 * Google Books, so the same author-grouping trick applies: dedupe results by author name to
 * surface authors (this type's search unit), re-query with attribute=authorTerm for their works. */
async function searchAuthorsItunes(query: string): Promise<MetadataSearchResult[]> {
  const url = new URL("https://itunes.apple.com/search");
  url.searchParams.set("term", query);
  url.searchParams.set("entity", "ebook");
  url.searchParams.set("limit", "25");

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`iTunes search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  const seen = new Map<string, MetadataSearchResult>();
  for (const b of body.results ?? []) {
    const author = b.artistName;
    if (!author || seen.has(author)) continue;
    seen.set(author, {
      title: author,
      year: null,
      overview: b.trackName ? `Known for: ${b.trackName}` : null,
      posterUrl: b.artworkUrl100 ? b.artworkUrl100.replace("100x100", "600x600") : null,
      externalIds: { itunes: author },
    });
  }
  return Array.from(seen.values());
}

async function fetchAuthorBooksItunes(authorName: string): Promise<MetadataSubItem[]> {
  const url = new URL("https://itunes.apple.com/search");
  url.searchParams.set("term", authorName);
  url.searchParams.set("entity", "ebook");
  url.searchParams.set("attribute", "authorTerm");
  url.searchParams.set("limit", "50");

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`iTunes works lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();

  return (body.results ?? [])
    .filter((b: any) => b.artistName === authorName)
    .map((b: any) => ({ title: b.trackName ?? "Untitled", releaseDate: b.releaseDate ? String(b.releaseDate).slice(0, 10) : null }));
}

/** hardcover.app's GraphQL API (Typesense-backed search) — needs the admin's own API token from
 * their account. Field shapes are documented but this hasn't been exercised against a live key,
 * so it's implemented defensively (lots of `?.` fallbacks) the same way this file already treats
 * every other provider whose exact response shape can't be verified without real credentials. */
async function hardcoverGraphql(query: string, variables: Record<string, unknown>): Promise<any> {
  const token = requireSetting("hardcoverApiToken", "Hardcover API token");
  const res = await fetch("https://api.hardcover.app/v1/graphql", {
    method: "POST",
    headers: { Authorization: token.startsWith("Bearer ") ? token : `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`Hardcover search failed: HTTP ${res.status}`);
  const body: any = await res.json();
  if (body.errors?.length) throw new Error(`Hardcover search failed: ${body.errors[0]?.message ?? "unknown error"}`);
  return body.data;
}

async function searchAuthorsHardcover(query: string): Promise<MetadataSearchResult[]> {
  const data = await hardcoverGraphql(
    `query ($q: String!) { search(query: $q, query_type: "Author", per_page: 15) { results } }`,
    { q: query }
  );
  const hits: any[] = data?.search?.results?.hits ?? [];
  return hits.map((h) => {
    const doc = h.document ?? h;
    return {
      title: doc.name ?? "Unknown",
      year: null,
      overview: doc.bio ?? null,
      posterUrl: doc.image?.url ?? null,
      externalIds: { hardcover: String(doc.id) },
    };
  });
}

async function fetchAuthorBooksHardcover(authorId: string): Promise<MetadataSubItem[]> {
  const data = await hardcoverGraphql(
    `query ($id: Int!) { authors(where: {id: {_eq: $id}}) { contributions { book { id title release_date } } } }`,
    { id: Number(authorId) }
  );
  const contributions: any[] = data?.authors?.[0]?.contributions ?? [];
  return contributions
    .filter((c) => c.book?.title)
    .map((c) => ({ title: c.book.title, releaseDate: c.book.release_date ?? null }));
}

/** Goodreads shut down its public API years ago — this parses its still-public (no login
 * required) search/author pages instead, same trade-off BookOrbit and most other "Goodreads
 * metadata" tools make today. Fragile by nature (breaks whenever Goodreads changes its markup,
 * with no advance notice) — the selectors below were verified against a live fetch of both the
 * search page and an author's book-list page at the time this was written, not guessed blind. */
const GOODREADS_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

function parseGoodreadsBookRows($: cheerio.CheerioAPI): { title: string; authorId: string | null; authorName: string; coverUrl: string | null; year: number | null }[] {
  const rows: ReturnType<typeof parseGoodreadsBookRows> = [];
  $('tr[itemtype="http://schema.org/Book"]').each((_, el) => {
    const row = $(el);
    const title = row.find("a.bookTitle span[itemprop='name']").first().text().trim();
    if (!title) return;
    const authorLink = row.find("a.authorName").first();
    const authorHref = authorLink.attr("href") ?? "";
    const authorId = authorHref.match(/\/author\/show\/([^?]+)/)?.[1] ?? null;
    const authorName = authorLink.find("span[itemprop='name']").text().trim();
    const coverUrl = row.find("img.bookCover").attr("src") ?? null;
    const infoText = row.find(".greyText.smallText.uitext").first().text();
    const yearMatch = infoText.match(/published\s+(\d{4})/);
    rows.push({ title, authorId, authorName, coverUrl, year: yearMatch ? Number(yearMatch[1]) : null });
  });
  return rows;
}

async function searchAuthorsGoodreads(query: string): Promise<MetadataSearchResult[]> {
  const url = new URL("https://www.goodreads.com/search");
  url.searchParams.set("q", query);
  const res = await fetch(url.toString(), { headers: { "User-Agent": GOODREADS_USER_AGENT } });
  if (!res.ok) throw new Error(`Goodreads search failed: HTTP ${res.status}`);
  const $ = cheerio.load(await res.text());

  const seen = new Map<string, MetadataSearchResult>();
  for (const row of parseGoodreadsBookRows($)) {
    if (!row.authorId || !row.authorName || seen.has(row.authorId)) continue;
    seen.set(row.authorId, {
      title: row.authorName,
      year: null,
      overview: `Known for: ${row.title}`,
      posterUrl: null, // the book cover isn't the author's own photo
      externalIds: { goodreads: row.authorId },
    });
  }
  return Array.from(seen.values());
}

async function fetchAuthorBooksGoodreads(authorId: string): Promise<MetadataSubItem[]> {
  // The list is paged (30 rows by default); follows the page's own "next" link.
  const rows = await collectPages<ReturnType<typeof parseGoodreadsBookRows>[number]>(10, async (page) => {
    const res = await fetch(`https://www.goodreads.com/author/list/${authorId}?page=${page + 1}&per_page=100`, {
      headers: { "User-Agent": GOODREADS_USER_AGENT },
    });
    if (!res.ok) throw new Error(`Goodreads author book list failed: HTTP ${res.status}`);
    const $ = cheerio.load(await res.text());
    return { items: parseGoodreadsBookRows($), done: $("a.next_page").length === 0 };
  });
  return rows.map((row) => ({
    title: row.title,
    releaseDate: row.year ? `${row.year}-01-01` : null,
  }));
}

/** AudNexus (audnex.us) — a free, open, community-run API built specifically to enrich Audible
 * author data with a real bio and photo, which Audible's own catalog search doesn't return at all
 * (see searchAuthorsAudible above, which has no bio/image fields to draw from). Not a book-search
 * provider in its own right — it only ever has an author's name, bio, and photo, no book list — so
 * this is offered as a "Fetch from audnexus" enrichment source (Additional Metadata Sources on the
 * media page) rather than a primary Add Media search provider, the same role Fanart.tv plays for
 * movies/series/artists. `/authors?name=` returns dozens of loosely name-matched candidates with no
 * bio/photo (a person-directory lookup, not a search-relevance-ranked one) — this filters to exact
 * name matches first, then only fetches the (bio-carrying) full detail for a handful of candidates
 * rather than every loose match, since the caller only ever uses the first result anyway. */
async function searchAuthorsAudnexus(query: string): Promise<MetadataSearchResult[]> {
  const url = new URL("https://api.audnex.us/authors");
  url.searchParams.set("name", query);
  url.searchParams.set("region", "us");

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`AudNexus search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  const seenAsins = new Set<string>();
  const candidates: { asin: string; name: string }[] = [];
  for (const a of body ?? []) {
    if (!a?.asin || seenAsins.has(a.asin)) continue;
    seenAsins.add(a.asin);
    candidates.push(a);
  }
  candidates.sort((a, b) => {
    const aExact = a.name?.toLowerCase() === query.toLowerCase() ? 0 : 1;
    const bExact = b.name?.toLowerCase() === query.toLowerCase() ? 0 : 1;
    return aExact - bExact;
  });

  const results = await Promise.all(
    candidates.slice(0, 5).map(async (c): Promise<MetadataSearchResult | null> => {
      try {
        const detailRes = await fetch(`https://api.audnex.us/authors/${c.asin}`);
        if (!detailRes.ok) return null;
        const detail: any = await detailRes.json();
        return {
          title: detail.name ?? c.name,
          year: null,
          overview: detail.description || null,
          posterUrl: detail.image || null,
          externalIds: { audnexus: c.asin },
        };
      } catch {
        return null;
      }
    })
  );
  return results.filter((r): r is MetadataSearchResult => r !== null);
}

// ---------------------------------------------------------------------------
// Books (not authors): title search for a single sub_item's own "Different Match" — every
// function above searches/lists by AUTHOR (an author name, or an author id's book list), never by
// a specific book's own title, so a wrongly-matched or unmatched book had nothing to search
// against directly. Only two providers have a genuine free-text book-title search endpoint of
// their own (as opposed to "list this author's books", which needs an author identity already in
// hand, not a query string) — the rest of author.metadataProviders (itunes/hardcover/goodreads/
// audnexus) are left out rather than bent into a book search they weren't built for.
// ---------------------------------------------------------------------------

/** Open Library's title search, enriched with each result's real description the same way author
 * bios are above — search.json's docs[] never carries one, only the per-work detail endpoint does.
 * Bounded to 20 results (never hundreds for a real book title), so the extra per-result round trip
 * stays cheap. */
async function searchBooksOpenlibrary(query: string): Promise<MetadataSearchResult[]> {
  const url = new URL("https://openlibrary.org/search.json");
  url.searchParams.set("q", query);
  url.searchParams.set("limit", "20");
  url.searchParams.set("fields", "key,title,first_publish_year,cover_i,author_name");

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Open Library book search failed: HTTP ${res.status}`);
  const body: any = await res.json();
  const docs: any[] = body.docs ?? [];

  return Promise.all(
    docs.map(async (d) => {
      let description: string | null = null;
      if (d.key) {
        try {
          const workRes = await fetch(`https://openlibrary.org${d.key}.json`);
          if (workRes.ok) description = openLibraryText(((await workRes.json()) as any).description);
        } catch {
          // Best-effort enrichment only — falls back to the author byline below.
        }
      }
      return {
        title: d.title,
        year: d.first_publish_year ?? null,
        overview: description || (d.author_name?.length ? `by ${d.author_name.join(", ")}` : null),
        posterUrl: d.cover_i ? `https://covers.openlibrary.org/b/id/${d.cover_i}-M.jpg` : null,
        externalIds: { openlibrary: d.key },
        releaseDate: d.first_publish_year ? String(d.first_publish_year) : null,
      };
    })
  );
}

/** Google Books' volume search already includes a real per-book description and cover inline, no
 * follow-up lookup needed (unlike the author-name search above, which only gets a book title as a
 * "Known for:" placeholder since a *person* isn't itself a Google Books volume). */
async function searchBooksGoogleBooks(query: string): Promise<MetadataSearchResult[]> {
  const key = getSetting("googleBooksApiKey");
  const url = new URL("https://www.googleapis.com/books/v1/volumes");
  url.searchParams.set("q", query);
  url.searchParams.set("maxResults", "20");
  if (key) url.searchParams.set("key", key);

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Google Books search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  return (body.items ?? []).map((item: any) => {
    const info = item.volumeInfo ?? {};
    const year = info.publishedDate ? Number(String(info.publishedDate).slice(0, 4)) || null : null;
    return {
      title: info.title ?? "Untitled",
      year,
      overview: info.description || (info.authors?.length ? `by ${info.authors.join(", ")}` : null),
      posterUrl: info.imageLinks?.thumbnail || null,
      externalIds: { googlebooks: item.id },
      releaseDate: info.publishedDate || null,
    };
  });
}

const BOOK_SEARCH_FNS: Record<string, (query: string) => Promise<MetadataSearchResult[]>> = {
  openlibrary: searchBooksOpenlibrary,
  googlebooks: searchBooksGoogleBooks,
};

export const BOOK_SEARCH_PROVIDERS = Object.keys(BOOK_SEARCH_FNS);

/** Title search scoped to a book itself, for routes/media.ts's sub-item "Different Match" —
 * distinct from searchMetadata (which always searches AUTHORS for type "author", since that's
 * what an author's own "Different Match"/Add flow needs). */
export async function searchBooks(query: string, provider: string): Promise<MetadataSearchResult[]> {
  const fn = BOOK_SEARCH_FNS[provider];
  if (!fn) throw new Error(`"${provider}" doesn't support searching for a book by title`);
  return fn(query);
}

// ---------------------------------------------------------------------------
// Audiobooks: Audible — audiobook.metadataProviders previously only reused the
// book providers (Open Library/Google Books have no audio-edition concept at
// all), so this is the first provider actually built for audiobooks specifically.
// ---------------------------------------------------------------------------

/** Audible has no official public metadata API — this is the same undocumented
 * api.audible.com JSON endpoint several established open-source audiobook tools already use
 * (e.g. the `audible` Python package, audiobookshelf's own Audible provider) — a real JSON API,
 * not HTML scraping, just not one Audible/Amazon formally publishes or supports. */
async function searchAuthorsAudible(query: string): Promise<MetadataSearchResult[]> {
  const url = new URL("https://api.audible.com/1.0/catalog/products");
  url.searchParams.set("keywords", query);
  url.searchParams.set("num_results", "25");
  url.searchParams.set("products_sort_by", "Relevance");
  url.searchParams.set("response_groups", "product_desc,media,contributors");

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Audible search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  const seen = new Map<string, MetadataSearchResult>();
  for (const p of body.products ?? []) {
    const author = p.authors?.[0]?.name;
    if (!author || seen.has(author)) continue;
    seen.set(author, {
      title: author,
      year: null,
      overview: p.title ? `Known for: ${p.title}` : null,
      posterUrl: p.product_images?.["500"] ?? null,
      externalIds: { audible: author },
    });
  }
  return Array.from(seen.values());
}

async function fetchAuthorBooksAudible(authorName: string): Promise<MetadataSubItem[]> {
  const url = new URL("https://api.audible.com/1.0/catalog/products");
  url.searchParams.set("keywords", authorName);
  url.searchParams.set("num_results", "50");
  url.searchParams.set("products_sort_by", "Relevance");
  url.searchParams.set("response_groups", "product_desc,contributors");

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`Audible works lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();

  return (body.products ?? [])
    .filter((p: any) => p.authors?.some((a: any) => a.name === authorName))
    .map((p: any) => ({ title: p.title ?? "Untitled", releaseDate: p.release_date || null }));
}

// ---------------------------------------------------------------------------
// Comics: Comic Vine
// ---------------------------------------------------------------------------

const COMICVINE_USER_AGENT = "AoNarr/0.1 (self-hosted media manager)";

async function searchComicsComicVine(query: string): Promise<MetadataSearchResult[]> {
  const key = requireSetting("comicVineApiKey", "Comic Vine API key");
  const url = new URL("https://comicvine.gamespot.com/api/search/");
  url.searchParams.set("api_key", key);
  url.searchParams.set("format", "json");
  url.searchParams.set("resources", "volume");
  url.searchParams.set("query", query);
  url.searchParams.set("limit", "15");

  const res = await fetch(url.toString(), { headers: { "User-Agent": COMICVINE_USER_AGENT } });
  if (!res.ok) throw new Error(`Comic Vine search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  return (body.results ?? []).map((v: any) => ({
    title: v.name,
    year: v.start_year ? Number(v.start_year) : null,
    overview: v.description ? v.description.replace(/<[^>]+>/g, "") : null,
    posterUrl: v.image?.medium_url || null,
    externalIds: { comicvine: String(v.id) },
  }));
}

/** Comic Vine blocks clients that request too fast (velocity detection, on top of 200 requests per
 * resource per hour); Mylar spaces its calls 2 seconds apart for the same reason. */
const comicvineIssuePageSlot = requestSpacer(2000);

async function fetchComicIssuesComicVine(volumeId: string): Promise<MetadataSubItem[]> {
  const key = requireSetting("comicVineApiKey", "Comic Vine API key");
  // 100 is the API's per-request maximum; long runs (Detective Comics) have over 1000 issues.
  const issues = await collectPages<any>(50, async (_page, collected) => {
    await comicvineIssuePageSlot();
    const url = new URL("https://comicvine.gamespot.com/api/issues/");
    url.searchParams.set("api_key", key);
    url.searchParams.set("format", "json");
    url.searchParams.set("filter", `volume:${volumeId}`);
    url.searchParams.set("field_list", "id,issue_number,name,cover_date");
    url.searchParams.set("limit", "100");
    url.searchParams.set("offset", String(collected));
    url.searchParams.set("sort", "issue_number:asc");

    const res = await fetch(url.toString(), { headers: { "User-Agent": COMICVINE_USER_AGENT } });
    if (!res.ok) throw new Error(`Comic Vine issue lookup failed: HTTP ${res.status}`);
    const body: any = await res.json();
    const items: any[] = body.results ?? [];
    return { items, done: collected + items.length >= (Number(body.number_of_total_results) || 0) };
  });

  return issues.map((issue: any) => ({
    title: issue.name ? `#${issue.issue_number} - ${issue.name}` : `#${issue.issue_number}`,
    releaseDate: issue.cover_date || null,
    externalId: String(issue.id),
  }));
}

// ---------------------------------------------------------------------------
// ROMs: RAWG, IGDB
// ---------------------------------------------------------------------------

async function searchRomsRawg(query: string): Promise<MetadataSearchResult[]> {
  const key = requireSetting("rawgApiKey", "RAWG API key");
  const url = new URL("https://api.rawg.io/api/games");
  url.searchParams.set("key", key);
  url.searchParams.set("search", query);
  url.searchParams.set("page_size", "15");

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`RAWG search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  return (body.results ?? []).map((g: any) => ({
    title: g.name,
    year: g.released ? Number(String(g.released).slice(0, 4)) : null,
    overview: null,
    posterUrl: g.background_image || null,
    externalIds: { rawg: String(g.id) },
    // RAWG's own critic score (0-100, Metacritic-sourced) — normalized to the same 0-10 scale as
    // every other provider's `rating`. Its plain 0-5 user `rating` field is deliberately not used
    // here since it'd need a different multiplier and RAWG's docs call `metacritic` the more
    // reliable of the two.
    rating: typeof g.metacritic === "number" && g.metacritic > 0 ? g.metacritic / 10 : null,
    backdropUrl: g.short_screenshots?.[1]?.image || null,
    genres: Array.isArray(g.genres) ? g.genres.map((genre: any) => genre.name).filter(Boolean) : [],
  }));
}

let igdbToken: { token: string; expiresAt: number } | null = null;

async function getIgdbToken(): Promise<string> {
  if (igdbToken && igdbToken.expiresAt > Date.now()) return igdbToken.token;
  const clientId = requireSetting("igdbClientId", "IGDB Client ID");
  const clientSecret = requireSetting("igdbClientSecret", "IGDB Client Secret");

  const url = new URL("https://id.twitch.tv/oauth2/token");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("client_secret", clientSecret);
  url.searchParams.set("grant_type", "client_credentials");

  const res = await fetch(url.toString(), { method: "POST" });
  if (!res.ok) throw new Error(`IGDB auth failed: HTTP ${res.status}`);
  const body: any = await res.json();
  igdbToken = { token: body.access_token, expiresAt: Date.now() + (body.expires_in - 60) * 1000 };
  return igdbToken.token;
}

async function searchRomsIgdb(query: string): Promise<MetadataSearchResult[]> {
  const clientId = requireSetting("igdbClientId", "IGDB Client ID");
  const token = await getIgdbToken();

  const res = await fetch("https://api.igdb.com/v4/games", {
    method: "POST",
    headers: { "Client-ID": clientId, Authorization: `Bearer ${token}`, "Content-Type": "text/plain" },
    body: `search "${query.replace(/"/g, '\\"')}"; fields name,first_release_date,cover.url,total_rating,screenshots.url; limit 15;`,
  });
  if (!res.ok) throw new Error(`IGDB search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  return (body ?? []).map((g: any) => ({
    title: g.name,
    year: g.first_release_date ? new Date(g.first_release_date * 1000).getUTCFullYear() : null,
    overview: null,
    posterUrl: g.cover?.url ? `https:${String(g.cover.url).replace("t_thumb", "t_cover_big")}` : null,
    externalIds: { igdb: String(g.id) },
    // IGDB's `total_rating` (0-100, blends critic + user scores) is its own recommended field over
    // plain `rating` — normalized to the same 0-10 scale used everywhere else.
    rating: typeof g.total_rating === "number" && g.total_rating > 0 ? g.total_rating / 10 : null,
    backdropUrl: g.screenshots?.[0]?.url ? `https:${String(g.screenshots[0].url).replace("t_thumb", "t_screenshot_big")}` : null,
  }));
}

export interface RomDetails {
  overview: string | null;
  system: string | null;
  maker: string | null;
  /** IGDB's own platform logo, for the System group's tile — RAWG has no equivalent asset, so a
   * RAWG-sourced game falls back to an opportunistic name-match lookup against IGDB if IGDB
   * credentials happen to also be configured (best-effort, not required). */
  systemLogoUrl: string | null;
}

function igdbImageUrl(url: string | undefined, size: string): string | null {
  return url ? `https:${url.replace("t_thumb", size)}` : null;
}

/** Neither RAWG's nor IGDB's search/list endpoint returns overview/platform/developer — those only
 * come back from a per-game detail lookup, so this is a separate call the client makes once, after
 * the user picks a search result on Add Media, rather than bloating every search result with it. */
export async function fetchRomDetailsFor(externalIds: Record<string, string>): Promise<RomDetails | null> {
  if (externalIds.rawg) return fetchRomDetailsRawg(externalIds.rawg);
  if (externalIds.igdb) return fetchRomDetailsIgdb(externalIds.igdb);
  if (externalIds.screenscraper) return fetchRomDetailsScreenscraper(externalIds.screenscraper);
  if (externalIds.thegamesdb) return fetchRomDetailsTheGamesDb(externalIds.thegamesdb);
  return null;
}

async function fetchRomDetailsRawg(id: string): Promise<RomDetails> {
  const key = requireSetting("rawgApiKey", "RAWG API key");
  const res = await fetch(`https://api.rawg.io/api/games/${id}?key=${key}`);
  if (!res.ok) throw new Error(`RAWG game lookup failed: HTTP ${res.status}`);
  const g: any = await res.json();
  const system = g.platforms?.[0]?.platform?.name ?? null;
  const systemLogoUrl = system ? await fetchIgdbPlatformLogo(system).catch(() => null) : null;
  return {
    overview: g.description_raw ? String(g.description_raw).trim() || null : null,
    system,
    maker: g.developers?.[0]?.name ?? g.publishers?.[0]?.name ?? null,
    systemLogoUrl,
  };
}

async function fetchRomDetailsIgdb(id: string): Promise<RomDetails> {
  const clientId = requireSetting("igdbClientId", "IGDB Client ID");
  const token = await getIgdbToken();
  const res = await fetch("https://api.igdb.com/v4/games", {
    method: "POST",
    headers: { "Client-ID": clientId, Authorization: `Bearer ${token}`, "Content-Type": "text/plain" },
    body: `fields summary,platforms.name,platforms.platform_logo.url,involved_companies.company.name,involved_companies.developer,involved_companies.publisher; where id = ${Number(id)};`,
  });
  if (!res.ok) throw new Error(`IGDB game lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();
  const g = body?.[0];
  if (!g) return { overview: null, system: null, maker: null, systemLogoUrl: null };
  const companies: any[] = g.involved_companies ?? [];
  const developer = companies.find((c) => c.developer)?.company?.name;
  const publisher = companies.find((c) => c.publisher)?.company?.name;
  return {
    overview: g.summary ? String(g.summary).trim() || null : null,
    system: g.platforms?.[0]?.name ?? null,
    maker: developer ?? publisher ?? null,
    systemLogoUrl: igdbImageUrl(g.platforms?.[0]?.platform_logo?.url, "t_logo_med"),
  };
}

/** Opportunistic platform-logo lookup by name, for a RAWG-sourced game (RAWG itself has no
 * platform-logo asset) — silently unavailable if IGDB credentials aren't configured, since this
 * is only ever a nice-to-have on top of RAWG being the chosen provider. */
async function fetchIgdbPlatformLogo(platformName: string): Promise<string | null> {
  if (!getSetting("igdbClientId") || !getSetting("igdbClientSecret")) return null;
  const clientId = requireSetting("igdbClientId", "IGDB Client ID");
  const token = await getIgdbToken();
  const res = await fetch("https://api.igdb.com/v4/platforms", {
    method: "POST",
    headers: { "Client-ID": clientId, Authorization: `Bearer ${token}`, "Content-Type": "text/plain" },
    body: `search "${platformName.replace(/"/g, '\\"')}"; fields platform_logo.url; limit 1;`,
  });
  if (!res.ok) return null;
  const body: any = await res.json();
  return igdbImageUrl(body?.[0]?.platform_logo?.url, "t_logo_med");
}

// ---------------------------------------------------------------------------
// ROMs (continued): ScreenScraper, TheGamesDB — both retro/emulation-focused,
// unlike RAWG/IGDB which skew modern-game — for better box-art/older-system coverage.
// ---------------------------------------------------------------------------

/** ScreenScraper requires a registered "dev" app id/password (approved by their team, not
 * something AoNarr ships baked in) plus the admin's own account id/password — same shape every
 * other Skyscraper/EmulationStation-style tool asks a self-hoster to supply. User creds are
 * optional (ScreenScraper allows anonymous, heavily rate-limited requests without them). */
function screenscraperCreds(): { devid: string; devpassword: string; ssid: string; sspassword: string } {
  return {
    devid: requireSetting("screenscraperDevId", "ScreenScraper Dev ID"),
    devpassword: requireSetting("screenscraperDevPassword", "ScreenScraper Dev Password"),
    ssid: getSetting("screenscraperUserId") ?? "",
    sspassword: getSetting("screenscraperUserPassword") ?? "",
  };
}

function screenscraperParams(creds: ReturnType<typeof screenscraperCreds>): URLSearchParams {
  const params = new URLSearchParams({ devid: creds.devid, devpassword: creds.devpassword, softname: "AoNarr", output: "json" });
  if (creds.ssid) params.set("ssid", creds.ssid);
  if (creds.sspassword) params.set("sspassword", creds.sspassword);
  return params;
}

/** ScreenScraper echoes every credential a request carried (the dev password and the admin's own
 * account password included) into each media `url` it returns, and its media endpoints refuse any
 * request without the dev credentials. Stored as-is, such a URL handed the admin's ScreenScraper
 * password to every account that can see the ROM library (and into exported NFOs). So a media URL
 * only ever leaves this module credential-free behind this prefix — the same pattern as
 * mediaServer.ts's MEDIA_SERVER_ARTWORK_PREFIX — to be served through the token-gated
 * local-artwork proxy, which re-adds the credentials server-side (fetchScreenscraperArtwork). */
export const SCREENSCRAPER_ARTWORK_PREFIX = "screenscraper:";
const SCREENSCRAPER_CREDENTIAL_PARAMS = new Set(["devid", "devpassword", "ssid", "sspassword"]);

export function isScreenscraperArtworkRef(value: string | null | undefined): value is string {
  return !!value && value.startsWith(SCREENSCRAPER_ARTWORK_PREFIX);
}

function parseScreenscraperUrl(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase();
  return host === "screenscraper.fr" || host.endsWith(".screenscraper.fr") ? url : null;
}

/** A ScreenScraper URL (or an existing reference) as a credential-free reference; null for anything
 * that isn't a ScreenScraper URL. */
function screenscraperArtworkRef(value: string | null | undefined): string | null {
  if (!value) return null;
  const url = parseScreenscraperUrl(isScreenscraperArtworkRef(value) ? value.slice(SCREENSCRAPER_ARTWORK_PREFIX.length) : value);
  if (!url) return null;
  for (const key of [...url.searchParams.keys()]) {
    if (SCREENSCRAPER_CREDENTIAL_PARAMS.has(key.toLowerCase())) url.searchParams.delete(key);
  }
  url.protocol = "https:";
  return `${SCREENSCRAPER_ARTWORK_PREFIX}${url.toString()}`;
}

/** The poster_url/local_*_path/local_*_token values that serve a ScreenScraper image through the
 * local-artwork proxy — for any code storing a provider's artwork value into media_items. Null when
 * `value` isn't ScreenScraper artwork (store it as-is). */
export function proxyScreenscraperArtwork(value: string | null | undefined): { url: string; localPath: string; token: string } | null {
  const ref = screenscraperArtworkRef(value);
  if (!ref) return null;
  const token = crypto.randomBytes(20).toString("hex");
  return { url: `/api/media/local-artwork/${token}`, localPath: ref, token };
}

/** ScreenScraper serves an account only so many simultaneous requests (its maxthreads, 1 for most
 * members) and refuses the rest with HTTP 429/430, so a ROM grid asking for dozens of posters at
 * once came back mostly refused. Every request to it runs one at a time, with its body read before
 * the next one starts. API calls (a search, a game lookup) always go ahead of waiting image
 * downloads: someone is waiting on them, while the first view of an uncached ROM library can queue
 * hundreds of posters, and a search stuck behind those outlasted the reverse proxy's timeout. */
type ScreenscraperLane = "api" | "image";
const screenscraperLanes: Record<ScreenscraperLane, (() => Promise<void>)[]> = { api: [], image: [] };
let screenscraperBusy = false;

function screenscraperRequest<T>(lane: ScreenscraperLane, task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    screenscraperLanes[lane].push(() => Promise.resolve().then(task).then(resolve, reject));
    void runScreenscraperQueue();
  });
}

async function runScreenscraperQueue(): Promise<void> {
  if (screenscraperBusy) return;
  screenscraperBusy = true;
  try {
    let next: (() => Promise<void>) | undefined;
    while ((next = screenscraperLanes.api.shift() ?? screenscraperLanes.image.shift())) await next();
  } finally {
    screenscraperBusy = false;
  }
}

/** A queued ScreenScraper API call. The timeout matters more than usual here: one hung request
 * would hold up every later ScreenScraper request behind it. */
function screenscraperJson(url: string, label: string): Promise<any> {
  return screenscraperRequest("api", async () => {
    const res = await fetchWithTimeout(url, {}, 30_000);
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`${label} failed: HTTP ${res.status}`);
    }
    return res.json();
  });
}

/** Raster types only, each with the extension its cached copy is stored under: the proxy serves
 * them from AoNarr's own origin, where an SVG could run script. */
const SCREENSCRAPER_IMAGE_EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };
const screenscraperArtworkLoads = new Map<string, Promise<{ data: Buffer; type: string } | null>>();
/** Past this many image downloads waiting their turn, another is refused rather than queued (and
 * not remembered as failed), so the browser asks for it again on a later view. */
const SCREENSCRAPER_IMAGE_BACKLOG = 32;
/** A failed image download (keyed like the disk cache) isn't tried again for this long, so each
 * view of a grid showing it doesn't queue it again — with ScreenScraper down, for its full timeout. */
const SCREENSCRAPER_IMAGE_RETRY_MS = 5 * 60_000;
const screenscraperArtworkFailures = new Map<string, number>();

function screenscraperArtworkCachePath(key: string, ext: string): string {
  return path.join(config.configDir, "cache", "screenscraper", `${key}.${ext}`);
}

/** One ScreenScraper image for the local-artwork proxy. Each image is downloaded once and then
 * served from a disk cache (keyed by its credential-free reference), since every download counts
 * against the admin's daily ScreenScraper quota. The configured credentials are added only for the
 * download, and only ScreenScraper's own media endpoints are ever sent them: a reference can come
 * from a stored poster_url, and the credentials must never reach any other URL. Null when the
 * reference isn't a media URL, or the image isn't cached and ScreenScraper isn't configured, doesn't
 * answer with an image, failed to within the last few minutes, or has too many downloads waiting. */
export async function fetchScreenscraperArtwork(ref: string): Promise<Response | null> {
  if (!isScreenscraperArtworkRef(ref)) return null;
  const url = parseScreenscraperUrl(ref.slice(SCREENSCRAPER_ARTWORK_PREFIX.length));
  if (!url || !/^\/api2\/media\w*\.php$/i.test(url.pathname)) return null;
  for (const key of [...url.searchParams.keys()]) {
    if (SCREENSCRAPER_CREDENTIAL_PARAMS.has(key.toLowerCase())) url.searchParams.delete(key);
  }
  url.protocol = "https:";
  // Re-serialized in a fixed order, so the same image stored with and without credentials (which
  // re-encodes the query when they're stripped) shares one cache entry.
  url.searchParams.sort();
  const key = crypto.createHash("sha256").update(url.toString()).digest("hex");
  let load = screenscraperArtworkLoads.get(key);
  if (!load) {
    load = loadScreenscraperArtwork(url, key).finally(() => screenscraperArtworkLoads.delete(key));
    screenscraperArtworkLoads.set(key, load);
  }
  const image = await load;
  return image ? new Response(new Uint8Array(image.data), { headers: { "content-type": image.type } }) : null;
}

async function loadScreenscraperArtwork(url: URL, key: string): Promise<{ data: Buffer; type: string } | null> {
  for (const [type, ext] of Object.entries(SCREENSCRAPER_IMAGE_EXTENSIONS)) {
    try {
      return { data: await fs.promises.readFile(screenscraperArtworkCachePath(key, ext)), type };
    } catch {
      // not cached as this type
    }
  }
  const devid = getSetting("screenscraperDevId");
  const devpassword = getSetting("screenscraperDevPassword");
  if (!devid || !devpassword) return null;
  const failedAt = screenscraperArtworkFailures.get(key);
  if (failedAt !== undefined) {
    if (Date.now() - failedAt < SCREENSCRAPER_IMAGE_RETRY_MS) return null;
    screenscraperArtworkFailures.delete(key);
  }
  if (screenscraperLanes.image.length >= SCREENSCRAPER_IMAGE_BACKLOG) return null;
  url.searchParams.set("devid", devid);
  url.searchParams.set("devpassword", devpassword);
  const ssid = getSetting("screenscraperUserId");
  const sspassword = getSetting("screenscraperUserPassword");
  if (ssid) url.searchParams.set("ssid", ssid);
  if (sspassword) url.searchParams.set("sspassword", sspassword);
  if (!url.searchParams.has("softname")) url.searchParams.set("softname", "AoNarr");

  return screenscraperRequest("image", async () => {
    let image: { data: Buffer; type: string; ext: string } | null = null;
    try {
      const res = await fetch(url.toString(), { signal: AbortSignal.timeout(15_000) });
      const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
      const ext = SCREENSCRAPER_IMAGE_EXTENSIONS[type];
      if (res.ok && ext) image = { data: Buffer.from(await res.arrayBuffer()), type, ext };
      else await res.body?.cancel().catch(() => undefined);
    } catch {
      // a timeout or network error is a failed download like any other
    }
    if (!image) {
      screenscraperArtworkFailures.set(key, Date.now());
      return null;
    }
    const file = screenscraperArtworkCachePath(key, image.ext);
    try {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(`${file}.tmp`, image.data);
      await fs.promises.rename(`${file}.tmp`, file);
    } catch {
      // an unwritable config dir only costs the cache; this image is still served
    }
    return { data: image.data, type: image.type };
  });
}

const SCREENSCRAPER_CREDENTIAL_LIKE = "%screenscraper.fr%password=%";
const SCREENSCRAPER_REF_LIKE = `${SCREENSCRAPER_ARTWORK_PREFIX}%`;

function redactScreenscraperUrls(value: unknown): unknown {
  if (typeof value === "string") return parseScreenscraperUrl(value) ? screenscraperArtworkRef(value) : value;
  if (Array.isArray(value)) return value.map(redactScreenscraperUrls);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactScreenscraperUrls(v)]));
  }
  return value;
}

/** Startup migration: moves every stored ScreenScraper image behind the local-artwork proxy — URLs
 * saved with the credentials in them, and bare references a caller stored as-is. Also scrubs the
 * provider results staged in extra_metadata, and clears System-group logos and request posters that
 * came from ScreenScraper (neither has a proxy route). Idempotent: a converted row no longer matches
 * the LIKE filters. Returns the number of rows changed. */
export async function migrateScreenscraperArtwork(): Promise<number> {
  const rows = (await db
    .prepare(
      `SELECT id, poster_url, backdrop_url, extra_metadata FROM media_items
       WHERE poster_url LIKE ? OR poster_url LIKE ? OR backdrop_url LIKE ? OR backdrop_url LIKE ? OR extra_metadata LIKE ?`
    )
    .all(SCREENSCRAPER_CREDENTIAL_LIKE, SCREENSCRAPER_REF_LIKE, SCREENSCRAPER_CREDENTIAL_LIKE, SCREENSCRAPER_REF_LIKE, SCREENSCRAPER_CREDENTIAL_LIKE)) as {
    id: number;
    poster_url: string | null;
    backdrop_url: string | null;
    extra_metadata: string | null;
  }[];

  let changed = 0;
  for (const row of rows) {
    const sets: string[] = [];
    const values: unknown[] = [];
    const poster = proxyScreenscraperArtwork(row.poster_url);
    if (poster) {
      sets.push("poster_url = ?", "local_poster_path = ?", "local_poster_token = ?");
      values.push(poster.url, poster.localPath, poster.token);
    }
    const backdrop = proxyScreenscraperArtwork(row.backdrop_url);
    if (backdrop) {
      sets.push("backdrop_url = ?", "local_backdrop_path = ?", "local_backdrop_token = ?");
      values.push(backdrop.url, backdrop.localPath, backdrop.token);
    }
    if (row.extra_metadata?.includes("password=")) {
      try {
        const scrubbed = JSON.stringify(redactScreenscraperUrls(JSON.parse(row.extra_metadata)));
        if (scrubbed !== row.extra_metadata) {
          sets.push("extra_metadata = ?");
          values.push(scrubbed);
        }
      } catch {
        // not valid JSON — nothing this migration can safely rewrite
      }
    }
    if (sets.length === 0) continue;
    await db.prepare(`UPDATE media_items SET ${sets.join(", ")} WHERE id = ?`).run(...values, row.id);
    changed++;
  }

  const logos = await db
    .prepare("UPDATE library_groups SET logo_url = NULL WHERE logo_url LIKE ? OR logo_url LIKE ?")
    .run(SCREENSCRAPER_CREDENTIAL_LIKE, SCREENSCRAPER_REF_LIKE);
  // A request has no local-artwork token to proxy through, and approving one drops a ScreenScraper
  // poster anyway (not an allowed request poster host).
  const requestPosters = await db
    .prepare("UPDATE requests SET poster_url = NULL WHERE poster_url LIKE ? OR poster_url LIKE ?")
    .run(SCREENSCRAPER_CREDENTIAL_LIKE, SCREENSCRAPER_REF_LIKE);
  return changed + logos.changes + requestPosters.changes;
}

/** Region/language fields on ScreenScraper come back as an array of {region/langue, text} — "wor"
 * (world) is the most game-agnostic pick, falling back to whatever's first. */
function screenscraperLocalized(entries: any[] | undefined, keyField: "region" | "langue", preferred: string | readonly string[]): string | null {
  if (!entries || entries.length === 0) return null;
  for (const wanted of typeof preferred === "string" ? [preferred] : preferred) {
    const match = entries.find((e) => e[keyField] === wanted);
    if (match?.text) return match.text;
  }
  return entries[0]?.text ?? null;
}

/** A game's synopsis in the metadata language, else English, else whatever ScreenScraper lists first. */
function screenscraperSynopsis(game: any): string | null {
  return screenscraperLocalized(game.synopsis, "langue", [baseLanguage(metadataLanguage()), "en"]);
}

async function searchRomsScreenscraper(query: string): Promise<MetadataSearchResult[]> {
  const url = new URL("https://api.screenscraper.fr/api2/jeuRecherche.php");
  url.search = screenscraperParams(screenscraperCreds()).toString();
  url.searchParams.set("recherche", query);

  const body: any = await screenscraperJson(url.toString(), "ScreenScraper search");
  const games: any[] = body?.response?.jeux ?? [];

  return games.map((g) => {
    const dateStr = screenscraperLocalized(g.dates, "region", "wor");
    const boxart = (g.medias ?? []).find((m: any) => m.type === "box-2D" || m.type === "box-3D")?.url ?? null;
    return {
      title: screenscraperLocalized(g.noms, "region", "wor") ?? g.nom ?? "Unknown",
      year: dateStr ? Number(String(dateStr).slice(0, 4)) || null : null,
      overview: screenscraperSynopsis(g),
      posterUrl: screenscraperArtworkRef(boxart),
      externalIds: { screenscraper: String(g.id) },
    };
  });
}

async function fetchScreenscraperGame(id: string): Promise<any | null> {
  const url = new URL("https://api.screenscraper.fr/api2/jeuInfos.php");
  url.search = screenscraperParams(screenscraperCreds()).toString();
  url.searchParams.set("gameid", id);
  const body: any = await screenscraperJson(url.toString(), "ScreenScraper game lookup");
  return body?.response?.jeu ?? null;
}

async function fetchRomDetailsScreenscraper(id: string): Promise<RomDetails> {
  const g = await fetchScreenscraperGame(id);
  if (!g) return { overview: null, system: null, maker: null, systemLogoUrl: null };
  const system = g.systeme?.text ?? null;
  // The game's "wheel" media is not used for the System group's logo: it is this one game's title
  // art, and it is only reachable with the ScreenScraper credentials, which a group logo (stored as
  // a plain URL, with no proxy) would expose.
  return {
    overview: screenscraperSynopsis(g),
    system,
    maker: g.developpeur?.text ?? g.editeur?.text ?? null,
    systemLogoUrl: system ? await fetchIgdbPlatformLogo(system).catch(() => null) : null,
  };
}

async function fetchArtworkScreenscraper(id: string): Promise<ArtworkOptions> {
  const g = await fetchScreenscraperGame(id);
  const medias: any[] = g?.medias ?? [];
  const refs = (types: string[]) =>
    medias
      .filter((m) => types.includes(m.type))
      .map((m) => screenscraperArtworkRef(m.url))
      .filter((u): u is string => !!u);
  return { posters: refs(["box-2D", "box-3D", "box-texture"]), backgrounds: refs(["fanart", "ss", "screenshot"]), logos: [] };
}

async function searchRomsTheGamesDb(query: string): Promise<MetadataSearchResult[]> {
  const key = requireSetting("theGamesDbApiKey", "TheGamesDB API key");
  const url = new URL("https://api.thegamesdb.net/v1/Games/ByGameName");
  url.searchParams.set("apikey", key);
  url.searchParams.set("name", query);
  url.searchParams.set("fields", "overview");
  url.searchParams.set("include", "boxart");

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`TheGamesDB search failed: HTTP ${res.status}`);
  const body: any = await res.json();
  const games: any[] = body?.data?.games ?? [];
  const boxartBase = body?.include?.boxart?.base_url?.medium ?? body?.include?.boxart?.base_url?.original ?? null;
  const boxartData = body?.include?.boxart?.data ?? {};

  return games.map((g) => {
    const art = (boxartData[String(g.id)] ?? []).find((b: any) => b.side === "front") ?? boxartData[String(g.id)]?.[0];
    return {
      title: g.game_title,
      year: g.release_date ? Number(String(g.release_date).slice(0, 4)) || null : null,
      overview: g.overview || null,
      posterUrl: art && boxartBase ? `${boxartBase}${art.filename}` : null,
      externalIds: { thegamesdb: String(g.id) },
    };
  });
}

async function fetchRomDetailsTheGamesDb(id: string): Promise<RomDetails> {
  const key = requireSetting("theGamesDbApiKey", "TheGamesDB API key");
  const url = new URL("https://api.thegamesdb.net/v1/Games/ByGameID");
  url.searchParams.set("apikey", key);
  url.searchParams.set("id", id);
  url.searchParams.set("fields", "overview,developers,publishers");
  url.searchParams.set("include", "developers,publishers,platform");

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`TheGamesDB game lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();
  const g = body?.data?.games?.[0];
  if (!g) return { overview: null, system: null, maker: null, systemLogoUrl: null };
  const system = body?.include?.platform?.data?.[String(g.platform)]?.name ?? null;
  const developer = body?.include?.developers?.data?.[String(g.developers?.[0])]?.name;
  const publisher = body?.include?.publishers?.data?.[String(g.publishers?.[0])]?.name;
  return {
    overview: g.overview || null,
    system,
    maker: developer ?? publisher ?? null,
    systemLogoUrl: system ? await fetchIgdbPlatformLogo(system).catch(() => null) : null,
  };
}

async function fetchArtworkTheGamesDb(id: string): Promise<ArtworkOptions> {
  const key = requireSetting("theGamesDbApiKey", "TheGamesDB API key");
  const url = new URL("https://api.thegamesdb.net/v1/Games/Images");
  url.searchParams.set("apikey", key);
  url.searchParams.set("games_id", id);
  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`TheGamesDB images lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();
  const base = body?.data?.base_url?.large ?? body?.data?.base_url?.original ?? body?.data?.base_url?.medium ?? "";
  const images: any[] = body?.data?.images?.[String(id)] ?? [];
  const posters = images.filter((i) => i.type === "boxart").map((i) => `${base}${i.filename}`);
  const backgrounds = images.filter((i) => i.type === "fanart" || i.type === "screenshot").map((i) => `${base}${i.filename}`);
  return { posters, backgrounds, logos: [] };
}

// ---------------------------------------------------------------------------
// Online Videos: YouTube Data API (search finds a channel; children are that
// channel's uploaded videos)
// ---------------------------------------------------------------------------

async function searchVideosYoutube(query: string): Promise<MetadataSearchResult[]> {
  const key = requireSetting("youtubeApiKey", "YouTube Data API key");
  const url = new URL("https://www.googleapis.com/youtube/v3/search");
  url.searchParams.set("part", "snippet");
  url.searchParams.set("type", "channel");
  url.searchParams.set("q", query);
  url.searchParams.set("maxResults", "15");
  url.searchParams.set("key", key);

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`YouTube search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  return (body.items ?? []).map((c: any) => ({
    title: c.snippet.title,
    year: c.snippet.publishedAt ? Number(String(c.snippet.publishedAt).slice(0, 4)) : null,
    overview: c.snippet.description || null,
    posterUrl: c.snippet.thumbnails?.medium?.url || null,
    externalIds: { youtube: c.snippet.channelId ?? c.id.channelId },
  }));
}

/** Paginates youtube/v3/playlistItems for any playlist id — a channel's own uploads playlist
 * (fetchChannelVideosYoutube) or an arbitrary playlist someone pasted a link to
 * (fetchPlaylistVideosYoutube), same underlying shape either way. */
async function fetchYoutubePlaylistItems(playlistId: string, key: string): Promise<MetadataSubItem[]> {
  const videos: MetadataSubItem[] = [];
  let pageToken: string | undefined;
  do {
    const plUrl = new URL("https://www.googleapis.com/youtube/v3/playlistItems");
    plUrl.searchParams.set("part", "snippet");
    plUrl.searchParams.set("playlistId", playlistId);
    plUrl.searchParams.set("maxResults", "50");
    plUrl.searchParams.set("key", key);
    if (pageToken) plUrl.searchParams.set("pageToken", pageToken);

    const plRes = await fetch(plUrl.toString());
    if (!plRes.ok) throw new Error(`YouTube playlist items lookup failed: HTTP ${plRes.status}`);
    const plBody: any = await plRes.json();

    for (const item of plBody.items ?? []) {
      videos.push({
        title: item.snippet.title,
        releaseDate: item.snippet.publishedAt ? String(item.snippet.publishedAt).slice(0, 10) : null,
        externalId: item.snippet.resourceId?.videoId,
      });
    }
    pageToken = plBody.nextPageToken;
  } while (pageToken && videos.length < 500); // safety cap against runaway playlists

  return videos;
}

async function fetchChannelVideosYoutube(channelId: string): Promise<MetadataSubItem[]> {
  const key = requireSetting("youtubeApiKey", "YouTube Data API key");

  const channelUrl = new URL("https://www.googleapis.com/youtube/v3/channels");
  channelUrl.searchParams.set("part", "contentDetails");
  channelUrl.searchParams.set("id", channelId);
  channelUrl.searchParams.set("key", key);
  const channelRes = await fetch(channelUrl.toString());
  if (!channelRes.ok) throw new Error(`YouTube channel lookup failed: HTTP ${channelRes.status}`);
  const channelBody: any = await channelRes.json();
  const uploadsPlaylistId = channelBody.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!uploadsPlaylistId) return [];

  return fetchYoutubePlaylistItems(uploadsPlaylistId, key);
}

/** Youtarr-style playlist import — an arbitrary YouTube playlist (not necessarily a whole channel
 * of uploads) tracked and re-checked for new videos the same way a channel is, keyed by
 * `externalIds.youtubePlaylist` instead of `externalIds.youtube`. */
async function fetchPlaylistVideosYoutube(playlistId: string): Promise<MetadataSubItem[]> {
  const key = requireSetting("youtubeApiKey", "YouTube Data API key");
  return fetchYoutubePlaylistItems(playlistId, key);
}

async function fetchPlaylistByIdYoutube(playlistId: string): Promise<MetadataSearchResult> {
  const key = requireSetting("youtubeApiKey", "YouTube Data API key");
  const url = new URL("https://www.googleapis.com/youtube/v3/playlists");
  url.searchParams.set("part", "snippet");
  url.searchParams.set("id", playlistId);
  url.searchParams.set("key", key);
  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`YouTube playlist lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();
  const p = body.items?.[0];
  if (!p) throw new Error(`No YouTube playlist found for id "${playlistId}"`);
  return {
    title: p.snippet.title,
    year: p.snippet.publishedAt ? Number(String(p.snippet.publishedAt).slice(0, 4)) : null,
    overview: p.snippet.description || null,
    posterUrl: p.snippet.thumbnails?.medium?.url || null,
    externalIds: { youtubePlaylist: playlistId },
  };
}

const VIMEO_ACCEPT = "application/vnd.vimeo.*+json;version=3.4";

async function searchVideosVimeo(query: string): Promise<MetadataSearchResult[]> {
  const token = requireSetting("vimeoAccessToken", "Vimeo access token");
  const url = new URL("https://api.vimeo.com/users");
  url.searchParams.set("query", query);
  url.searchParams.set("per_page", "15");

  const res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${token}`, Accept: VIMEO_ACCEPT } });
  if (!res.ok) throw new Error(`Vimeo search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  return (body.data ?? []).map((u: any) => {
    const sizes = u.pictures?.sizes ?? [];
    return {
      title: u.name,
      year: u.created_time ? Number(String(u.created_time).slice(0, 4)) : null,
      overview: u.bio || null,
      posterUrl: sizes[sizes.length - 1]?.link ?? null,
      externalIds: { vimeo: String(u.uri ?? "").replace("/users/", "") },
    };
  });
}

async function fetchChannelVideosVimeo(userId: string): Promise<MetadataSubItem[]> {
  const token = requireSetting("vimeoAccessToken", "Vimeo access token");
  const videos: MetadataSubItem[] = [];
  let page = 1;
  for (;;) {
    const url = new URL(`https://api.vimeo.com/users/${encodeURIComponent(userId)}/videos`);
    url.searchParams.set("per_page", "50");
    url.searchParams.set("page", String(page));

    const res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${token}`, Accept: VIMEO_ACCEPT } });
    if (!res.ok) throw new Error(`Vimeo videos lookup failed: HTTP ${res.status}`);
    const body: any = await res.json();

    for (const v of body.data ?? []) {
      videos.push({
        title: v.name,
        releaseDate: v.release_time ? String(v.release_time).slice(0, 10) : null,
        externalId: String(v.uri ?? "").replace("/videos/", ""),
      });
    }
    if (!body.paging?.next || videos.length >= 500) break; // safety cap against runaway channels
    page++;
  }
  return videos;
}

async function fetchArtworkVideoVimeo(userId: string): Promise<ArtworkOptions> {
  const token = requireSetting("vimeoAccessToken", "Vimeo access token");
  const res = await fetch(`https://api.vimeo.com/users/${encodeURIComponent(userId)}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: VIMEO_ACCEPT },
  });
  if (!res.ok) throw new Error(`Vimeo user lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();
  const posters = (body.pictures?.sizes ?? []).map((s: any) => s.link).filter(Boolean);
  return { posters, backgrounds: [], logos: [] };
}

// ---------------------------------------------------------------------------
// Podcasts: iTunes Search API resolves a show name to its RSS feed URL (free, keyless — same
// endpoint Books' searchAuthorsItunes uses); episodes then come straight from that feed, the
// same "channel monitoring" idea Online Videos uses for YouTube (see scheduler.ts's
// checkPodcastFeeds). No API key needed at all for either step.
// ---------------------------------------------------------------------------

async function searchPodcastsItunes(query: string): Promise<MetadataSearchResult[]> {
  const url = new URL("https://itunes.apple.com/search");
  url.searchParams.set("term", query);
  url.searchParams.set("media", "podcast");
  url.searchParams.set("limit", "15");

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`iTunes podcast search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  return (body.results ?? [])
    .filter((p: any) => p.feedUrl)
    .map((p: any) => ({
      title: p.collectionName ?? p.trackName,
      year: p.releaseDate ? Number(String(p.releaseDate).slice(0, 4)) : null,
      overview: p.artistName ? `By ${p.artistName}` : null,
      posterUrl: p.artworkUrl600 ?? p.artworkUrl100 ?? null,
      // Deliberately not the "itunes" key every other type's iTunes provider uses (a numeric
      // catalog id) — fetchCollectionChildrenFor dispatches on key presence alone regardless of
      // media type, so reusing "itunes" here would misroute a podcast into fetchAuthorBooksItunes.
      externalIds: { podcastFeed: p.feedUrl },
    }));
}

/** Parses a podcast's own RSS feed for its episode list — each `<item>`'s `<enclosure url>` is
 * the direct, already-downloadable audio file URL, so unlike YouTube (an opaque video id that
 * yt-dlp resolves) this needs no download-client-specific resolution step at all: the http
 * download client (see downloadClient.ts's HttpDownloadAdapter) can fetch it directly. That URL
 * is not a stable identity, though (tracking prefixes come and go, hosts migrate, ad re-insertion
 * stamps the query), so each episode also carries its `<guid>` for recognizing it across such a
 * change. */
async function fetchPodcastEpisodesRss(feedUrl: string): Promise<MetadataSubItem[]> {
  // Node's fetch() also answers data: URLs; a feed is only ever a web URL.
  let protocol: string | null = null;
  try {
    protocol = new URL(feedUrl).protocol;
  } catch {
    // not a URL at all
  }
  if (protocol !== "http:" && protocol !== "https:") throw new Error("Podcast feed URL must be an http:// or https:// URL");
  const res = await fetch(feedUrl);
  if (!res.ok) throw new Error(`Podcast feed fetch failed: HTTP ${res.status}`);
  const xml = await res.text();
  const parsed = await parseStringPromise(xml, { explicitArray: true, mergeAttrs: false });
  const items: any[] = parsed?.rss?.channel?.[0]?.item ?? [];

  const episodes: MetadataSubItem[] = [];
  for (const item of items.slice(0, 500)) {
    // safety cap against a feed with unbounded history
    const enclosureUrl = item.enclosure?.[0]?.$?.url;
    if (!enclosureUrl) continue;
    const title = item.title?.[0] ?? "Untitled episode";
    const pubDate = item.pubDate?.[0] ? new Date(item.pubDate[0]) : null;
    // xml2js yields a bare string for <guid>x</guid> but {_, $} once it has attributes (isPermaLink).
    const rawGuid = item.guid?.[0];
    const guid = String((typeof rawGuid === "object" ? rawGuid?._ : rawGuid) ?? "").trim();
    episodes.push({
      title,
      releaseDate: pubDate && !isNaN(pubDate.getTime()) ? pubDate.toISOString().slice(0, 10) : null,
      externalId: enclosureUrl,
      ...(guid ? { guid } : {}),
    });
  }
  return episodes;
}

// ---------------------------------------------------------------------------
// Adult: ThePornDB (the same metadata source the real self-hosted *Starr fork
// for this content, Whisparr, uses)
// ---------------------------------------------------------------------------

async function searchAdultThePornDb(query: string): Promise<MetadataSearchResult[]> {
  const key = requireSetting("thePornDbApiKey", "ThePornDB API key");
  const url = new URL("https://api.theporndb.net/scenes");
  url.searchParams.set("q", query);
  url.searchParams.set("limit", "15");

  const res = await fetch(url.toString(), { headers: { Authorization: `Bearer ${key}`, Accept: "application/json" } });
  if (!res.ok) throw new Error(`ThePornDB search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  return (body.data ?? []).map((s: any) => ({
    title: s.title,
    year: s.date ? Number(String(s.date).slice(0, 4)) : null,
    overview: s.description || null,
    posterUrl: s.image || s.posters?.[0]?.url || null,
    externalIds: { theporndb: String(s.id) },
    studio: s.site?.name ?? null,
    performers: Array.isArray(s.performers)
      ? s.performers.map((p: any) => p.name ?? p.parent?.name).filter((name: unknown): name is string => !!name)
      : undefined,
  }));
}

/**
 * Trailer lookup for the media detail page — TMDB's /videos endpoint covers movies and TV series
 * (which also serves anime, since anime-via-TMDB uses the same tv endpoint). Prefers an
 * "official" YouTube "Trailer", falls back to any YouTube video TMDB has listed.
 */
export async function fetchTrailerFor(type: MediaType, externalIds: Record<string, string>): Promise<string | null> {
  if (!externalIds.tmdb) return null;
  const key = getSetting("tmdbApiKey");
  if (!key) return null;

  const kind = type === "movie" || type === "ppv" ? "movie" : "tv";
  const url = new URL(`https://api.themoviedb.org/3/${kind}/${externalIds.tmdb}/videos`);
  url.searchParams.set("api_key", key);

  // A trailer in the metadata language when TMDB lists one (its English ones are asked for too, so
  // asking for the language never leaves a title without a trailer it had); the plain request below
  // is what an English install has always made, and is the fallback when the language has nothing.
  const language = tmdbLanguage();
  if (language) {
    const localizedUrl = new URL(url.toString());
    localizedUrl.searchParams.set("language", language);
    localizedUrl.searchParams.set("include_video_language", `${baseLanguage(language)},en`);
    const localized = await trailerFromTmdbVideos(localizedUrl, baseLanguage(language)).catch(() => null);
    if (localized) return localized;
  }
  return trailerFromTmdbVideos(url, null);
}

/** The best YouTube trailer in one TMDB /videos response; a trailer in `language` wins over one in another language. */
async function trailerFromTmdbVideos(url: URL, language: string | null): Promise<string | null> {
  const res = await fetch(url.toString());
  if (!res.ok) return null;
  const body: any = await res.json();
  const videos: any[] = body.results ?? [];

  const youtube = videos.filter((v) => v.site === "YouTube");
  const inLanguage = language ? youtube.filter((v) => v.iso_639_1 === language) : [];
  const trailerOf = (pool: any[]) => pool.find((v) => v.type === "Trailer" && v.official) ?? pool.find((v) => v.type === "Trailer");
  const best = trailerOf(inLanguage) ?? trailerOf(youtube) ?? inLanguage[0] ?? youtube[0];
  return best ? `https://www.youtube.com/watch?v=${best.key}` : null;
}

// ---------------------------------------------------------------------------
// Manga: AniList (same GraphQL API used for anime, just `type: MANGA`) and MangaDex (public, no key)
// ---------------------------------------------------------------------------

async function searchMangaAnilist(query: string): Promise<MetadataSearchResult[]> {
  const gql = `
    query ($search: String) {
      Page(perPage: 15) {
        media(search: $search, type: MANGA) {
          id
          title { romaji english }
          startDate { year }
          description(asHtml: false)
          coverImage { medium }
          bannerImage
          averageScore
        }
      }
    }
  `;
  const res = await fetch("https://graphql.anilist.co", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ query: gql, variables: { search: query } }),
  });
  if (!res.ok) throw new Error(`AniList search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  return (body?.data?.Page?.media ?? []).map((m: any) => ({
    title: m.title.english || m.title.romaji,
    year: m.startDate?.year ?? null,
    overview: m.description || null,
    posterUrl: m.coverImage?.medium || null,
    externalIds: { anilist: String(m.id) },
    backdropUrl: m.bannerImage || null,
    rating: typeof m.averageScore === "number" && m.averageScore > 0 ? m.averageScore / 10 : null,
  }));
}

async function searchMangaMangadex(query: string): Promise<MetadataSearchResult[]> {
  const url = new URL("https://api.mangadex.org/manga");
  url.searchParams.set("title", query);
  url.searchParams.set("limit", "15");
  url.searchParams.set("includes[]", "cover_art");

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`MangaDex search failed: HTTP ${res.status}`);
  const body: any = await res.json();

  return (body.data ?? []).map((m: any) => {
    const title = m.attributes?.title?.en || Object.values(m.attributes?.title ?? {})[0] || "Unknown";
    const cover = m.relationships?.find((r: any) => r.type === "cover_art")?.attributes?.fileName;
    // MangaDex keeps a description per language ("pt-br", "zh-hk", "de"): the metadata language's when it has one.
    const descriptions = m.attributes?.description ?? {};
    const language = metadataLanguage();
    return {
      title: String(title),
      year: m.attributes?.year ?? null,
      overview: preferLocalized(descriptions.en, descriptions[language.toLowerCase()] ?? descriptions[baseLanguage(language)]),
      posterUrl: cover ? `https://uploads.mangadex.org/covers/${m.id}/${cover}.256.jpg` : null,
      externalIds: { mangadex: String(m.id) },
    };
  });
}

/** MangaDex's own chapter feed for a manga — the actual chapter source (AniList is a
 * database/tracker with no per-chapter listing), used to populate a manga's "collection" children
 * the same way ComicVine populates a comic's Issues. Deduplicates by chapter number since the same
 * chapter is routinely re-translated by multiple scanlation groups, keeping whichever the API
 * returns first under the requested `order[chapter]=asc` sort. */
async function fetchMangaChaptersMangadex(mangaId: string): Promise<MetadataSubItem[]> {
  // 500 is the feed's per-request maximum, and MangaDex rejects offset + limit past 10000.
  const MANGADEX_PAGE = 500;
  const MANGADEX_WINDOW = 10000;
  const entries = await collectPages<any>(MANGADEX_WINDOW / MANGADEX_PAGE, async (_page, collected) => {
    const url = new URL(`https://api.mangadex.org/manga/${mangaId}/feed`);
    url.searchParams.set("translatedLanguage[]", "en");
    url.searchParams.set("order[chapter]", "asc");
    url.searchParams.set("limit", String(MANGADEX_PAGE));
    url.searchParams.set("offset", String(collected));

    const res = await fetch(url.toString());
    if (!res.ok) throw new Error(`MangaDex chapter lookup failed: HTTP ${res.status}`);
    const body: any = await res.json();
    const items: any[] = body.data ?? [];
    const next = collected + items.length;
    return { items, done: next >= (Number(body.total) || 0) || next + MANGADEX_PAGE > MANGADEX_WINDOW };
  });

  const seenChapters = new Set<string>();
  const results: MetadataSubItem[] = [];
  for (const c of entries) {
    const num = c.attributes?.chapter;
    if (!num || seenChapters.has(num)) continue;
    seenChapters.add(num);
    results.push({
      title: c.attributes.title ? `Chapter ${num} — ${c.attributes.title}` : `Chapter ${num}`,
      releaseDate: c.attributes.publishAt ?? null,
      externalId: c.id,
    });
  }
  return results;
}

// ---------------------------------------------------------------------------
// Provider registry + dispatch
// ---------------------------------------------------------------------------

export const METADATA_PROVIDERS: Record<MediaType, string[]> = Object.fromEntries(
  Object.values(MEDIA_TYPES).map((t) => [t.key, t.metadataProviders])
);

/** Each type's preferred provider — usually metadataProviders[0], but not always (Manga's is
 * "mangadex" even though "anilist" is listed first, since AniList has no per-chapter listing and a
 * manga matched through it would sit at "0 total" chapters forever; see MEDIA_TYPES). Exposed
 * separately from METADATA_PROVIDERS (below) so the client's initial-provider-selection logic can
 * use the real default instead of just guessing index 0. */
export const METADATA_DEFAULT_PROVIDERS: Record<MediaType, string | null> = Object.fromEntries(
  Object.values(MEDIA_TYPES).map((t) => [t.key, t.defaultProvider])
);

const SEARCH_FNS: Record<string, (query: string) => Promise<MetadataSearchResult[]>> = {
  omdb: searchMoviesOmdb,
  tvdb: searchSeriesTvdb,
  tvmaze: searchSeriesTvmaze,
  anilist: searchSeriesAnilist,
  musicbrainz: searchArtistsMusicbrainz,
  deezer: searchArtistsDeezer,
  discogs: searchArtistsDiscogs,
  lastfm: searchArtistsLastfm,
  openlibrary: searchAuthorsOpenlibrary,
  googlebooks: searchAuthorsGoogleBooks,
  itunes: searchAuthorsItunes,
  hardcover: searchAuthorsHardcover,
  goodreads: searchAuthorsGoodreads,
  audible: searchAuthorsAudible,
  audnexus: searchAuthorsAudnexus,
  comicvine: searchComicsComicVine,
  rawg: searchRomsRawg,
  igdb: searchRomsIgdb,
  screenscraper: searchRomsScreenscraper,
  thegamesdb: searchRomsTheGamesDb,
  youtube: searchVideosYoutube,
  vimeo: searchVideosVimeo,
  theporndb: searchAdultThePornDb,
  mangadex: searchMangaMangadex,
};

// A few providers (TMDB, Trakt) search differently depending on media type despite being offered
// for more than one — this overrides SEARCH_FNS above for those (type, provider) combinations.
const TYPE_SPECIFIC_SEARCH_FNS: Record<string, Record<string, (query: string) => Promise<MetadataSearchResult[]>>> = {
  tmdb: { movie: searchMoviesTmdb, ppv: searchMoviesTmdb, series: searchSeriesTmdb, anime: searchSeriesTmdb },
  // "sports" lists trakt as a valid provider (services/mediaTypes.ts) but had no entry here until
  // now — selecting Trakt for that type hit the same "No search implementation" error this ppv
  // addition was caught by live-testing below.
  trakt: { movie: searchMoviesTrakt, ppv: searchMoviesTrakt, series: searchSeriesTrakt, sports: searchSeriesTrakt },
  anilist: { series: searchSeriesAnilist, anime: searchSeriesAnilist, manga: searchMangaAnilist },
  itunes: { author: searchAuthorsItunes, podcast: searchPodcastsItunes },
};

function defaultProviderFor(type: MediaType): string | null {
  const capitalized = type.charAt(0).toUpperCase() + type.slice(1);
  return getSetting(`default${capitalized}Provider`) ?? getMediaTypeConfig(type).defaultProvider;
}

export async function searchMetadata(
  type: MediaType,
  query: string,
  provider?: string,
  year?: number | null
): Promise<MetadataSearchResult[]> {
  const chosen = provider || defaultProviderFor(type);
  if (!chosen) {
    throw new Error(`"${getMediaTypeConfig(type).label}" has no metadata search provider — add this item manually.`);
  }
  if (!METADATA_PROVIDERS[type]?.includes(chosen)) {
    throw new Error(`"${chosen}" is not a valid metadata provider for ${type}`);
  }
  const fn = TYPE_SPECIFIC_SEARCH_FNS[chosen]?.[type] ?? SEARCH_FNS[chosen];
  if (!fn) throw new Error(`No search implementation for provider "${chosen}"`);
  let results = await fn(query);

  // Radarr/Sonarr-style year-assisted matching: a title search alone is ambiguous for remakes,
  // long-running franchises, and generically-titled shows/movies ("It", "Dune", "Twins"...) —
  // rather than adding a year param to every individual provider function (each has its own query
  // string shape), re-rank the same result set so an exact year match sorts first. Never filters
  // anything out, since a provider's year can legitimately be off by one (festival vs. wide
  // release, a premiere date recorded differently than expected) — a wrong exact-match bias is
  // better than hiding the right result entirely.
  if (year) {
    results = [...results].sort((a, b) => {
      const aExact = a.year === year ? 0 : 1;
      const bExact = b.year === year ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      const aDist = a.year != null ? Math.abs(a.year - year) : Infinity;
      const bDist = b.year != null ? Math.abs(b.year - year) : Infinity;
      return aDist - bDist;
    });
  }

  // MusicBrainz — the default artist provider, kept as the default for its authoritative id (every
  // downstream album/track lookup keys off it) — has no artist artwork of its own; its own search
  // results always come back with posterUrl: null (see searchArtistsMusicbrainz above). Deezer's
  // public search API needs no key and reliably has artist photos, so opportunistically backfill
  // from it by name match rather than every scan-imported/refreshed artist staying posterless
  // forever regardless of which of Discogs/Last.fm/Fanart.tv keys the user has configured.
  if (type === "artist" && chosen === "musicbrainz" && results.some((r) => !r.posterUrl)) {
    try {
      const deezerResults = await searchArtistsDeezer(query);
      const postersByName = new Map<string, string>();
      for (const d of deezerResults) {
        if (d.posterUrl) postersByName.set(d.title.toLowerCase(), d.posterUrl);
      }
      for (const r of results) {
        if (!r.posterUrl) r.posterUrl = postersByName.get(r.title.toLowerCase()) ?? null;
      }
    } catch {
      // best-effort enrichment only — a Deezer hiccup shouldn't break the MusicBrainz search itself
    }
  }

  return results;
}

/**
 * Radarr/Sonarr-style "match by ID" — resolves a single, unambiguous result directly from a
 * provider's own id, instead of a fuzzy title search that can return the wrong remake/franchise
 * entry or miss a generically-titled release entirely. Complements searchMetadata() (title search)
 * rather than replacing it; the "provider" values line up with the same keys used in
 * externalIds/METADATA_PROVIDERS throughout this file. Every branch is a direct key-value lookup
 * (no fuzzy matching), so a hit here is exactly as trustworthy as a search result the user already
 * clicked.
 */
export async function fetchByExternalId(type: MediaType, provider: string, id: string): Promise<MetadataSearchResult> {
  switch (provider) {
    case "tmdb": {
      if (type === "movie" || type === "ppv") return fetchMovieByTmdbId(id);
      if (type === "series" || type === "anime") return fetchSeriesByTmdbId(id);
      throw new Error(`TMDB id lookup isn't available for "${type}"`);
    }

    case "imdb": {
      // TMDB's "find by external id" endpoint covers both movies and TV under one imdb id, so this
      // works regardless of which of the two the id turns out to be.
      const key = requireSetting("tmdbApiKey", "TMDB API key");
      const res = await fetch(`https://api.themoviedb.org/3/find/${encodeURIComponent(id)}?api_key=${key}&external_source=imdb_id`);
      if (!res.ok) throw new Error(`TMDB find-by-IMDb-id failed: HTTP ${res.status}`);
      const body: any = await res.json();
      const movie = body.movie_results?.[0];
      const tv = body.tv_results?.[0];
      if (movie) return fetchMovieByTmdbId(String(movie.id));
      if (tv) return fetchSeriesByTmdbId(String(tv.id));
      throw new Error(`No TMDB match found for IMDb id "${id}"`);
    }

    case "tvdb": {
      const body = await tvdbFetch(`/v4/series/${encodeURIComponent(id)}/extended`);
      const s = body?.data;
      if (!s) throw new Error(`No TVDB series found for id "${id}"`);
      // The overview in the metadata language, from TheTVDB's translation of the series (its name is
      // left alone: it is what the item is matched by). Without a translation the default stays. The
      // default is in the series' original language, so English asks for "eng" when that isn't English.
      const language = tvdbLanguageFor(s.originalLanguage);
      const translated = language
        ? await tvdbFetch(`/v4/series/${encodeURIComponent(id)}/translations/${language}`).catch(() => null)
        : null;
      return {
        title: s.name,
        year: s.year ? Number(s.year) : null,
        overview: preferLocalized(s.overview, translated?.data?.overview),
        posterUrl: s.image || null,
        externalIds: { tvdb: String(s.id) },
        status: s.status?.name || null,
      };
    }

    case "tvmaze": {
      const res = await fetch(`https://api.tvmaze.com/shows/${encodeURIComponent(id)}`);
      if (!res.ok) throw new Error(res.status === 404 ? `No TVMaze show found for id "${id}"` : `TVMaze lookup failed: HTTP ${res.status}`);
      const s: any = await res.json();
      return {
        title: s.name,
        year: s.premiered ? Number(s.premiered.slice(0, 4)) : null,
        overview: s.summary ? s.summary.replace(/<[^>]+>/g, "") : null,
        posterUrl: s.image?.medium || null,
        externalIds: tvmazeExternalIds(s),
        status: s.status || null,
      };
    }

    case "trakt": {
      const clientId = requireSetting("traktClientId", "Trakt Client ID");
      // Trakt's movie and show ids are separate numbering spaces: a movie's id looked up under
      // /shows/ returns whatever unrelated show shares the number, and Refresh then overwrote the
      // movie's overview/year with that show's.
      if (type === "movie" || type === "ppv") {
        const res = await traktFetch(`https://api.trakt.tv/movies/${encodeURIComponent(id)}?extended=full`, clientId);
        if (!res.ok) throw new Error(res.status === 404 ? `No Trakt movie found for id "${id}"` : `Trakt lookup failed: HTTP ${res.status}`);
        const m: any = await res.json();
        if (!m) throw new Error(`No Trakt movie found for id "${id}"`);
        return {
          title: m.title,
          year: m.year ?? null,
          overview: preferLocalized(m.overview, await traktTranslatedOverview("movies", id, clientId)),
          posterUrl: null, // Trakt hosts no images
          externalIds: { trakt: String(m.ids.trakt), ...(m.ids.imdb ? { imdb: m.ids.imdb } : {}) },
          releaseDate: m.released || null,
          runtimeMinutes: typeof m.runtime === "number" && m.runtime > 0 ? m.runtime : null,
          contentRating: normalizeContentRating(m.certification),
        };
      }
      const res = await traktFetch(`https://api.trakt.tv/shows/${encodeURIComponent(id)}?extended=full`, clientId);
      if (!res.ok) throw new Error(res.status === 404 ? `No Trakt show found for id "${id}"` : `Trakt lookup failed: HTTP ${res.status}`);
      const s: any = await res.json();
      if (!s) throw new Error(`No Trakt show found for id "${id}"`);
      return {
        title: s.title,
        year: s.year ?? null,
        overview: preferLocalized(s.overview, await traktTranslatedOverview("shows", id, clientId)),
        // Trakt's API doesn't host poster images at all — same gap searchSeriesTrakt already has.
        posterUrl: null,
        externalIds: { trakt: String(s.ids.trakt) },
      };
    }

    case "anilist": {
      const anilistType = type === "manga" ? "MANGA" : "ANIME";
      const gql = `
        query ($id: Int) {
          Media(id: $id, type: ${anilistType}) {
            id
            title { romaji english }
            startDate { year }
            description(asHtml: false)
            coverImage { medium }
            bannerImage
            averageScore
            duration
          }
        }
      `;
      const res = await fetch("https://graphql.anilist.co", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: gql, variables: { id: Number(id) } }),
      });
      if (!res.ok) throw new Error(`AniList lookup failed: HTTP ${res.status}`);
      const body: any = await res.json();
      const m = body?.data?.Media;
      if (!m) throw new Error(`No AniList entry found for id "${id}"`);
      return {
        title: m.title.english || m.title.romaji,
        year: m.startDate?.year ?? null,
        overview: m.description || null,
        posterUrl: m.coverImage?.medium || null,
        externalIds: { anilist: String(m.id) },
        backdropUrl: m.bannerImage || null,
        rating: typeof m.averageScore === "number" && m.averageScore > 0 ? m.averageScore / 10 : null,
        runtimeMinutes: type === "anime" && typeof m.duration === "number" && m.duration > 0 ? m.duration : null,
      };
    }

    case "igdb": {
      const clientId = requireSetting("igdbClientId", "IGDB Client ID");
      const token = await getIgdbToken();
      const res = await fetch("https://api.igdb.com/v4/games", {
        method: "POST",
        headers: { "Client-ID": clientId, Authorization: `Bearer ${token}`, "Content-Type": "text/plain" },
        body: `fields name,first_release_date,cover.url,total_rating,screenshots.url; where id = ${Number(id)};`,
      });
      if (!res.ok) throw new Error(`IGDB lookup failed: HTTP ${res.status}`);
      const body: any = await res.json();
      const g = body?.[0];
      if (!g) throw new Error(`No IGDB game found for id "${id}"`);
      return {
        title: g.name,
        year: g.first_release_date ? new Date(g.first_release_date * 1000).getUTCFullYear() : null,
        overview: null,
        posterUrl: g.cover?.url ? `https:${String(g.cover.url).replace("t_thumb", "t_cover_big")}` : null,
        externalIds: { igdb: String(g.id) },
        rating: typeof g.total_rating === "number" && g.total_rating > 0 ? g.total_rating / 10 : null,
        backdropUrl: g.screenshots?.[0]?.url ? `https:${String(g.screenshots[0].url).replace("t_thumb", "t_screenshot_big")}` : null,
      };
    }

    case "rawg": {
      const key = requireSetting("rawgApiKey", "RAWG API key");
      const res = await fetch(`https://api.rawg.io/api/games/${encodeURIComponent(id)}?key=${key}`);
      if (!res.ok) throw new Error(res.status === 404 ? `No RAWG game found for id "${id}"` : `RAWG lookup failed: HTTP ${res.status}`);
      const g: any = await res.json();
      return {
        title: g.name,
        year: g.released ? Number(String(g.released).slice(0, 4)) : null,
        overview: g.description_raw || null,
        posterUrl: g.background_image || null,
        externalIds: { rawg: String(g.id) },
        rating: typeof g.metacritic === "number" && g.metacritic > 0 ? g.metacritic / 10 : null,
        backdropUrl: g.short_screenshots?.[1]?.image || null,
        genres: Array.isArray(g.genres) ? g.genres.map((genre: any) => genre.name).filter(Boolean) : [],
      };
    }

    // ISBN doesn't identify an author (AoNarr's top-level "author" media type) — it identifies one
    // specific book. Best-effort: resolve to that book's listed author, since "I have this book,
    // who's the author" is the realistic reason to search by ISBN here; falls back to the book's
    // own title if Open Library's record has no author listed, clearly labeled as such in overview
    // so the mismatch isn't silently invisible.
    case "isbn": {
      const digits = id.replace(/[\s-]/g, "");
      const res = await fetch(`https://openlibrary.org/api/books?bibkeys=ISBN:${digits}&format=json&jscmd=data`);
      if (!res.ok) throw new Error(`Open Library ISBN lookup failed: HTTP ${res.status}`);
      const body: any = await res.json();
      const entry = body?.[`ISBN:${digits}`];
      if (!entry) throw new Error(`No Open Library record found for ISBN "${digits}"`);
      const authorName = entry.authors?.[0]?.name;
      // The author's own Open Library id (OL...A) is what makes the result an author that can be added (Readarr's lookup).
      const authorKey = openLibraryAuthorKey(entry.authors?.[0]);
      return {
        title: authorName ?? entry.title,
        year: entry.publish_date ? Number(String(entry.publish_date).slice(-4)) || null : null,
        overview: authorName ? `Matched via ISBN ${digits}: "${entry.title}"` : `No author listed for ISBN ${digits} — showing the book itself.`,
        posterUrl: entry.cover?.medium ?? entry.cover?.large ?? null,
        externalIds: authorKey ? { openlibrary: authorKey } : {},
      };
    }

    // The foreign ids of Lidarr's and Readarr's lookups (the Starr layer's /artist/lookup and /author/lookup): an artist's
    // MusicBrainz id and an author's Open Library id.
    case "musicbrainz": {
      if (type !== "artist") throw new Error(`MusicBrainz id lookup isn't available for "${type}"`);
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error(`"${id}" is not a MusicBrainz id`);
      const res = await musicbrainzFetch(`https://musicbrainz.org/ws/2/artist/${id.toLowerCase()}?fmt=json`);
      if (!res.ok) throw new Error(res.status === 404 ? `No MusicBrainz artist found for id "${id}"` : `MusicBrainz lookup failed: HTTP ${res.status}`);
      const a: any = await res.json();
      if (!a?.id || !a?.name) throw new Error(`No MusicBrainz artist found for id "${id}"`);
      // MusicBrainz has no artist artwork of its own; Deezer's public search does, by name (as searchMetadata does for a search).
      // A poster is not worth a stalled add: after POSTER_WAIT_MS the artist is answered without one.
      let posterUrl: string | null = null;
      let posterTimer: NodeJS.Timeout | undefined;
      try {
        const found = await Promise.race([
          searchArtistsDeezer(a.name),
          new Promise<MetadataSearchResult[]>((resolve) => {
            posterTimer = setTimeout(() => resolve([]), POSTER_WAIT_MS);
          }),
        ]);
        posterUrl = found.find((d) => d.posterUrl && d.title.toLowerCase() === String(a.name).toLowerCase())?.posterUrl ?? null;
      } catch {
        // best-effort enrichment only
      } finally {
        if (posterTimer) clearTimeout(posterTimer);
      }
      return {
        title: a.name,
        year: a["life-span"]?.begin ? Number(String(a["life-span"].begin).slice(0, 4)) || null : null,
        overview: a.disambiguation || null,
        posterUrl,
        externalIds: { musicbrainz: a.id },
        status: a["life-span"]?.ended ? "Ended" : "Active",
      };
    }

    case "openlibrary": {
      if (type !== "author") throw new Error(`Open Library id lookup isn't available for "${type}"`);
      if (!/^OL\d+A$/i.test(id)) throw new Error(`"${id}" is not an Open Library author id`);
      const key = id.toUpperCase();
      const res = await fetchWithTimeout(`https://openlibrary.org/authors/${key}.json`);
      if (!res.ok) throw new Error(res.status === 404 ? `No Open Library author found for id "${id}"` : `Open Library lookup failed: HTTP ${res.status}`);
      const a: any = await res.json();
      if (!a?.name) throw new Error(`No Open Library author found for id "${id}"`);
      return {
        title: a.name,
        year: a.birth_date ? Number(String(a.birth_date).slice(-4)) || null : null,
        overview: openLibraryText(a.bio),
        posterUrl: `https://covers.openlibrary.org/a/olid/${key}-M.jpg`,
        externalIds: { openlibrary: key },
      };
    }

    case "youtubePlaylist":
      return fetchPlaylistByIdYoutube(id);

    default:
      throw new Error(`ID lookup isn't supported for provider "${provider}"`);
  }
}

/** Recognized provider detail-page URL shapes → {provider, id}, for pasting a link instead of
 * typing a bare id. Only covers providers whose URLs actually embed a stable numeric/string id
 * (IGDB and RAWG use slugs in their URLs, not the ids their own APIs need, so those aren't
 * resolvable from a URL alone — id-only entry still works for them). */
export function parseProviderUrl(url: string): { provider: string; id: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  const host = parsed.hostname.replace(/^www\./, "");
  const path = parsed.pathname;

  let m: RegExpMatchArray | null;
  if (host === "themoviedb.org" && (m = path.match(/\/(?:movie|tv)\/(\d+)/))) return { provider: "tmdb", id: m[1] };
  if (host === "imdb.com" && (m = path.match(/\/title\/(tt\d+)/))) return { provider: "imdb", id: m[1] };
  if ((host === "youtube.com" || host === "m.youtube.com") && parsed.searchParams.get("list")) {
    return { provider: "youtubePlaylist", id: parsed.searchParams.get("list")! };
  }
  if (host === "thetvdb.com") {
    if ((m = path.match(/\/series\/[\w-]+\/?$/))) return null; // slug, not resolvable without a search
    const idParam = parsed.searchParams.get("id");
    if (idParam) return { provider: "tvdb", id: idParam };
  }
  if (host === "anilist.co" && (m = path.match(/\/(?:anime|manga)\/(\d+)/))) return { provider: "anilist", id: m[1] };
  // \d{13} must come first: JS regex alternation takes the first branch that matches at a given
  // position rather than the longest one, so a real 13-digit ISBN-13 would otherwise always be
  // truncated to its first 10 digits by the \d{9}[\dXx] branch matching first.
  if ((host === "isbnsearch.org" || host === "openlibrary.org") && (m = url.match(/(\d{13}|\d{9}[\dXx])/))) {
    return { provider: "isbn", id: m[1] };
  }
  return null;
}

/** Every provider capable of listing a series' episodes, keyed the same as `external_ids`/
 * `metadataProviders` — the single source of truth both `fetchSeriesEpisodesFor`'s priority
 * dispatch and `fetchSeriesEpisodesForProvider`'s explicit-provider lookup are built from, so a
 * new provider only needs adding here once. */
const SERIES_EPISODE_FETCHERS: Record<string, (id: string) => Promise<MetadataEpisode[]>> = {
  tmdb: fetchSeriesEpisodesTmdb,
  tvdb: fetchSeriesEpisodesTvdb,
  tvmaze: fetchSeriesEpisodesTvmaze,
  trakt: fetchSeriesEpisodesTrakt,
  anilist: fetchSeriesEpisodesAnilist,
};

/** Dispatches to the right episode-fetch implementation based on which provider's id is present,
 * preferring tmdb > tvdb > tvmaze > trakt > anilist when an item has more than one. */
export async function fetchSeriesEpisodesFor(externalIds: Record<string, string>): Promise<MetadataEpisode[]> {
  // Ids that start with tvmaze are a show added through TVMaze, whose result carries the show's TVDB id too
  // (tvmazeExternalIds). That id is no reason to list the show from TVDB: its seasons may be split differently
  // from the rows the show has, and it needs an API key TVMaze does not.
  const tvmazeOwn = Object.keys(externalIds)[0] === "tvmaze";
  for (const provider of ["tmdb", "tvdb", "tvmaze", "trakt", "anilist"]) {
    if (provider === "tvdb" && tvmazeOwn) continue;
    if (externalIds[provider]) return SERIES_EPISODE_FETCHERS[provider](externalIds[provider]);
  }
  return [];
}

/** Fetches episodes from one specific provider rather than letting the priority order in
 * `fetchSeriesEpisodesFor` pick — used to pull a *second* provider's episode list as a supplement
 * (e.g. TVDB's Season 0 specials for a show whose primary match is TMDB, which excludes them) so a
 * multi-provider merge isn't limited to whichever provider happens to win the dispatch. Returns an
 * empty list for a provider with no episode-fetch implementation at all (e.g. one that only
 * supplies show-level metadata) rather than throwing. */
export async function fetchSeriesEpisodesForProvider(provider: string, id: string): Promise<MetadataEpisode[]> {
  return SERIES_EPISODE_FETCHERS[provider]?.(id) ?? [];
}

/** Dispatches to the right album-list implementation; also reports which provider was used so it can be stored per-album (needed to later fetch tracks from the right API). */
export async function fetchArtistAlbumsFor(
  externalIds: Record<string, string>,
  profile: MetadataProfile | null = null
): Promise<{ provider: string; albums: MetadataSubItem[] } | null> {
  if (externalIds.musicbrainz) {
    return { provider: "musicbrainz", albums: filterAlbumsByProfile(await fetchArtistAlbumsMusicbrainz(externalIds.musicbrainz, profile), profile) };
  }
  // The other providers report no release types, so a profile cannot sort their albums.
  if (externalIds.deezer) return { provider: "deezer", albums: await fetchArtistAlbumsDeezer(externalIds.deezer) };
  if (externalIds.discogs) return { provider: "discogs", albums: await fetchArtistAlbumsDiscogs(externalIds.discogs) };
  if (externalIds.lastfm) return { provider: "lastfm", albums: await fetchArtistAlbumsLastfm(externalIds.lastfm) };
  return null;
}

/**
 * Dispatches to the right child-list implementation for every "collection, single-file-per-child"
 * type — Books, Comics, and Online Videos (Courses has no provider, so its externalIds never
 * match any of these and it correctly falls through to an empty list / manual-only entry).
 */
export async function fetchCollectionChildrenFor(
  externalIds: Record<string, string>,
  profile: MetadataProfile | null = null
): Promise<{ provider: string | null; children: MetadataSubItem[] }> {
  const listed = await fetchCollectionChildrenUnfiltered(externalIds);
  // A profile's book rules are for books; a comic, a manga chapter or a video is never dropped by them.
  const isBookProvider = ["openlibrary", "googlebooks", "itunes", "hardcover", "goodreads", "audible"].includes(String(listed.provider));
  return isBookProvider ? { ...listed, children: filterBooksByProfile(listed.children, profile) } : listed;
}

async function fetchCollectionChildrenUnfiltered(
  externalIds: Record<string, string>
): Promise<{ provider: string | null; children: MetadataSubItem[] }> {
  if (externalIds.openlibrary) return { provider: "openlibrary", children: await fetchAuthorBooksOpenlibrary(externalIds.openlibrary) };
  if (externalIds.googlebooks) return { provider: "googlebooks", children: await fetchAuthorBooksGoogleBooks(externalIds.googlebooks) };
  if (externalIds.itunes) return { provider: "itunes", children: await fetchAuthorBooksItunes(externalIds.itunes) };
  if (externalIds.hardcover) return { provider: "hardcover", children: await fetchAuthorBooksHardcover(externalIds.hardcover) };
  if (externalIds.goodreads) return { provider: "goodreads", children: await fetchAuthorBooksGoodreads(externalIds.goodreads) };
  if (externalIds.audible) return { provider: "audible", children: await fetchAuthorBooksAudible(externalIds.audible) };
  if (externalIds.comicvine) return { provider: "comicvine", children: await fetchComicIssuesComicVine(externalIds.comicvine) };
  if (externalIds.mangadex) return { provider: "mangadex", children: await fetchMangaChaptersMangadex(externalIds.mangadex) };
  if (externalIds.youtube) return { provider: "youtube", children: await fetchChannelVideosYoutube(externalIds.youtube) };
  if (externalIds.youtubePlaylist)
    return { provider: "youtube", children: await fetchPlaylistVideosYoutube(externalIds.youtubePlaylist) };
  if (externalIds.vimeo) return { provider: "vimeo", children: await fetchChannelVideosVimeo(externalIds.vimeo) };
  if (externalIds.podcastFeed) return { provider: "rss", children: await fetchPodcastEpisodesRss(externalIds.podcastFeed) };
  return { provider: null, children: [] };
}

/** Fetches an album's track list; the provider must be known (stored alongside the album at import time). */
export async function fetchAlbumTracksFor(provider: string, externalId: string): Promise<MetadataTrack[]> {
  if (provider === "musicbrainz") return fetchAlbumTracksMusicbrainz(externalId);
  if (provider === "deezer") return fetchAlbumTracksDeezer(externalId);
  throw new Error(`Track listings aren't available from ${provider}`);
}

// ---------------------------------------------------------------------------
// Artwork: Fanart.tv (lookup-by-id only, no title search — used to enrich an
// already-added item's poster, not to find new media)
// ---------------------------------------------------------------------------

export interface ArtworkOptions {
  posters: string[];
  backgrounds: string[];
  logos: string[];
}

async function fetchArtworkFanart(kind: "movies" | "tv" | "music", id: string): Promise<ArtworkOptions> {
  const key = requireSetting("fanartApiKey", "Fanart.tv API key");
  const res = await fetch(`https://webservice.fanart.tv/v3/${kind}/${id}?api_key=${key}`);
  if (res.status === 404) return { posters: [], backgrounds: [], logos: [] };
  if (!res.ok) throw new Error(`Fanart.tv lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();

  // Fanart.tv tags each image with its language: the ones in the metadata language are offered first
  // (the picker lists every image either way; English keeps fanart.tv's own order).
  const wanted = tmdbLanguage() ? baseLanguage(metadataLanguage()) : null;
  const urls = (arr: any[] | undefined) => {
    const images = (arr ?? []).filter((x) => x.url);
    const inLanguage = wanted ? images.filter((x) => x.lang === wanted) : [];
    return [...inLanguage, ...images.filter((x) => !inLanguage.includes(x))].map((x) => x.url);
  };

  if (kind === "movies") {
    return {
      posters: urls(body.movieposter),
      backgrounds: urls(body.moviebackground),
      logos: urls(body.hdmovielogo ?? body.movielogo),
    };
  }
  if (kind === "tv") {
    return {
      posters: urls(body.tvposter),
      backgrounds: urls(body.showbackground),
      logos: urls(body.hdtvlogo ?? body.clearlogo),
    };
  }
  return {
    posters: urls(body.artistthumb),
    backgrounds: urls(body.artistbackground),
    logos: urls(body.hdmusiclogo ?? body.musiclogo),
  };
}

/** RAWG's screenshots endpoint is a separate per-game call (not in the search/list response) —
 * real distinct images, unlike a provider that only offers size variants of one poster. */
async function fetchArtworkRawg(id: string): Promise<ArtworkOptions> {
  const key = requireSetting("rawgApiKey", "RAWG API key");
  const res = await fetch(`https://api.rawg.io/api/games/${id}/screenshots?key=${key}`);
  if (!res.ok) throw new Error(`RAWG screenshots lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();
  return { posters: (body.results ?? []).map((s: any) => s.image).filter(Boolean), backgrounds: [], logos: [] };
}

/** IGDB's cover/artworks/screenshots are all separate array fields on the same game — cover +
 * artworks are genuinely different poster-shaped images, screenshots go in backgrounds. */
async function fetchArtworkIgdb(id: string): Promise<ArtworkOptions> {
  const clientId = requireSetting("igdbClientId", "IGDB Client ID");
  const token = await getIgdbToken();
  const res = await fetch("https://api.igdb.com/v4/games", {
    method: "POST",
    headers: { "Client-ID": clientId, Authorization: `Bearer ${token}`, "Content-Type": "text/plain" },
    body: `fields cover.url,artworks.url,screenshots.url; where id = ${Number(id)};`,
  });
  if (!res.ok) throw new Error(`IGDB artwork lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();
  const g = body?.[0];
  if (!g) return { posters: [], backgrounds: [], logos: [] };
  const posters = [g.cover, ...(g.artworks ?? [])].map((x: any) => igdbImageUrl(x?.url, "t_cover_big")).filter((u): u is string => !!u);
  const backgrounds = (g.screenshots ?? [])
    .map((s: any) => igdbImageUrl(s?.url, "t_screenshot_huge"))
    .filter((u: string | null): u is string => !!u);
  return { posters, backgrounds, logos: [] };
}

async function fetchArtworkRom(externalIds: Record<string, string>): Promise<ArtworkOptions> {
  if (externalIds.rawg) return fetchArtworkRawg(externalIds.rawg);
  if (externalIds.igdb) return fetchArtworkIgdb(externalIds.igdb);
  if (externalIds.screenscraper) return fetchArtworkScreenscraper(externalIds.screenscraper);
  if (externalIds.thegamesdb) return fetchArtworkTheGamesDb(externalIds.thegamesdb);
  return { posters: [], backgrounds: [], logos: [] };
}

/** MangaDex's /cover endpoint returns every cover a manga has (often several — per-volume or
 * per-locale reprints), genuinely distinct images unlike a size-variant-only provider. AniList's
 * bannerImage is a second, different piece of art (not a resized coverImage), so it's a real
 * background candidate rather than a duplicate. */
async function fetchArtworkManga(externalIds: Record<string, string>): Promise<ArtworkOptions> {
  const posters: string[] = [];
  const backgrounds: string[] = [];

  if (externalIds.mangadex) {
    const res = await fetch(`https://api.mangadex.org/cover?manga[]=${encodeURIComponent(externalIds.mangadex)}&limit=100`);
    if (res.ok) {
      const body: any = await res.json();
      for (const c of body.data ?? []) {
        const fileName = c.attributes?.fileName;
        if (fileName) posters.push(`https://uploads.mangadex.org/covers/${externalIds.mangadex}/${fileName}`);
      }
    }
  }

  if (externalIds.anilist) {
    const query = `query($id:Int){Media(id:$id,type:MANGA){coverImage{extraLarge} bannerImage}}`;
    const res = await fetch("https://graphql.anilist.co", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables: { id: Number(externalIds.anilist) } }),
    });
    if (res.ok) {
      const body: any = await res.json();
      const media = body?.data?.Media;
      if (media?.coverImage?.extraLarge) posters.push(media.coverImage.extraLarge);
      if (media?.bannerImage) backgrounds.push(media.bannerImage);
    }
  }

  return { posters, backgrounds, logos: [] };
}

/** ComicVine's `image` object on a volume is only size variants of the same single cover — real
 * "choices" in the sense of different resolutions to pick from, not distinct artwork the way
 * RAWG/MangaDex offer, but still more useful than the one medium_url search already stored. */
async function fetchArtworkComicComicVine(volumeId: string): Promise<ArtworkOptions> {
  const key = requireSetting("comicVineApiKey", "Comic Vine API key");
  const url = new URL("https://comicvine.gamespot.com/api/volumes/");
  url.searchParams.set("api_key", key);
  url.searchParams.set("format", "json");
  url.searchParams.set("filter", `id:${volumeId}`);
  url.searchParams.set("field_list", "image");
  const res = await fetch(url.toString(), { headers: { "User-Agent": COMICVINE_USER_AGENT } });
  if (!res.ok) throw new Error(`Comic Vine volume lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();
  const image = body.results?.[0]?.image;
  const posters = [image?.super_url, image?.original_url, image?.screen_large_url, image?.medium_url].filter(Boolean);
  return { posters, backgrounds: [], logos: [] };
}

/** A channel's own uploaded-video thumbnails aren't "artwork" for the channel itself — the
 * closest YouTube has is its branding banner (a real second image, not a thumbnail size variant)
 * plus the channel thumbnail's own size steps as poster choices. */
async function fetchArtworkVideoYoutube(channelId: string): Promise<ArtworkOptions> {
  const key = requireSetting("youtubeApiKey", "YouTube Data API key");
  const res = await fetch(
    `https://www.googleapis.com/youtube/v3/channels?part=snippet,brandingSettings&id=${encodeURIComponent(channelId)}&key=${key}`
  );
  if (!res.ok) throw new Error(`YouTube channel lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();
  const channel = body.items?.[0];
  if (!channel) return { posters: [], backgrounds: [], logos: [] };
  const thumbs = channel.snippet?.thumbnails ?? {};
  const posters = [thumbs.high?.url, thumbs.medium?.url, thumbs.default?.url].filter(Boolean);
  const banner = channel.brandingSettings?.image?.bannerExternalUrl;
  return { posters, backgrounds: banner ? [`${banner}=w1707`] : [], logos: [] };
}

/** ThePornDB's scene detail carries a full `posters` array plus a separate `background` image —
 * the search response only ever surfaced posters[0], so this is genuinely more than what's
 * already stored, not a duplicate lookup. */
async function fetchArtworkAdultThePornDb(sceneId: string): Promise<ArtworkOptions> {
  const key = requireSetting("thePornDbApiKey", "ThePornDB API key");
  const res = await fetch(`https://api.theporndb.net/scenes/${sceneId}`, {
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`ThePornDB scene lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();
  const s = body.data ?? body;
  const posters: string[] = (s.posters ?? []).map((p: any) => p.url).filter(Boolean);
  if (posters.length === 0 && s.image) posters.push(s.image);
  const backgrounds: string[] = [s.background?.large, s.background?.url].filter(Boolean);
  return { posters, backgrounds, logos: [] };
}

/**
 * Fanart.tv only supports lookup by an already-known TMDB (movies), TVDB (series), or
 * MusicBrainz (artists) id — there's no search-by-title, so this enriches an item already in the
 * library rather than being offered as an Add Media search provider. Every other type's artwork
 * comes from that type's own metadata provider instead of Fanart.tv, which has no coverage
 * outside movies/TV/music — see the individual fetchArtwork* functions above for what each
 * provider genuinely offers beyond the one poster already stored from search.
 */
export async function fetchArtworkFor(type: MediaType, externalIds: Record<string, string>): Promise<ArtworkOptions> {
  if ((type === "movie" || type === "ppv") && externalIds.tmdb) return fetchArtworkFanart("movies", externalIds.tmdb);
  if ((type === "series" || type === "sports") && externalIds.tvdb) return fetchArtworkFanart("tv", externalIds.tvdb);
  if (type === "artist" && externalIds.musicbrainz) return fetchArtworkFanart("music", externalIds.musicbrainz);
  if (type === "rom") return fetchArtworkRom(externalIds);
  if (type === "manga") return fetchArtworkManga(externalIds);
  if (type === "comic" && externalIds.comicvine) return fetchArtworkComicComicVine(externalIds.comicvine);
  if (type === "video" && externalIds.youtube) return fetchArtworkVideoYoutube(externalIds.youtube);
  if (type === "video" && externalIds.vimeo) return fetchArtworkVideoVimeo(externalIds.vimeo);
  if (type === "adult" && externalIds.theporndb) return fetchArtworkAdultThePornDb(externalIds.theporndb);
  throw new Error(
    "Artwork lookup isn't available for this item — either this library type has no artwork source, or this item is missing the id it needs"
  );
}

// ---------------------------------------------------------------------------
// Cast/crew (TMDB) — movies and TV shows only, since that's the only library
// shape TMDB has a credits concept for.
// ---------------------------------------------------------------------------

export interface CastMember {
  personId: number;
  name: string;
  character: string | null;
  photoUrl: string | null;
}

async function fetchCreditsTmdb(kind: "movie" | "tv", tmdbId: string): Promise<CastMember[]> {
  const key = requireSetting("tmdbApiKey", "TMDB API key");
  const url = new URL(`https://api.themoviedb.org/3/${kind}/${tmdbId}/credits`);
  url.searchParams.set("api_key", key);
  const [res, localized] = await Promise.all([fetch(url.toString()), fetchTmdbLocalized(url)]);
  if (!res.ok) throw new Error(`TMDB credits lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();
  // Only the character's name follows the language (TMDB translates some, mostly for voice roles); a person's name stays.
  const characters = new Map<string, string>((localized?.cast ?? []).map((c: any): [string, string] => [c.credit_id, c.character]));
  return (body.cast ?? []).slice(0, 20).map((c: any) => ({
    personId: c.id,
    name: c.name,
    character: preferLocalized(c.character, characters.get(c.credit_id)),
    photoUrl: c.profile_path ? `${TMDB_IMAGE_BASE}${c.profile_path}` : null,
  }));
}

/** Cast list for a media item already in the library — needs its TMDB id, same as artwork lookup. */
export async function fetchCastFor(type: MediaType, externalIds: Record<string, string>): Promise<CastMember[]> {
  if (!externalIds.tmdb) throw new Error("Cast lookup needs a TMDB id — this item doesn't have one");
  if (type === "movie" || type === "ppv") return fetchCreditsTmdb("movie", externalIds.tmdb);
  if (type === "series" || type === "anime") return fetchCreditsTmdb("tv", externalIds.tmdb);
  throw new Error(`Cast lookup isn't available for "${type}"`);
}

/** Radarr/Sonarr-style "Alternate Titles" — every other title TMDB knows a movie/show by (foreign
 * releases, regional retitles), deduped and sorted. Same on-demand pattern as fetchCastFor/
 * fetchTrailerFor rather than something stored on the item, since it's rarely looked at. */
export async function fetchAlternateTitlesFor(type: MediaType, externalIds: Record<string, string>): Promise<string[]> {
  if ((type === "anime" || type === "manga") && externalIds.anilist) {
    const anilistType = type === "anime" ? "ANIME" : "MANGA";
    const gql = `query ($id: Int) { Media(id: $id, type: ${anilistType}) { title { romaji english native } synonyms } }`;
    const res = await fetch("https://graphql.anilist.co", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: gql, variables: { id: Number(externalIds.anilist) } }),
    });
    if (!res.ok) throw new Error(`AniList alternate titles lookup failed: HTTP ${res.status}`);
    const body: any = await res.json();
    const m = body?.data?.Media;
    if (!m) throw new Error("AniList has no record for this id");
    const titles = Array.from(new Set([m.title?.romaji, m.title?.english, m.title?.native, ...(m.synonyms ?? [])].filter(Boolean)));
    titles.sort((a, b) => a.localeCompare(b));
    return titles;
  }

  if (!externalIds.tmdb) throw new Error("Alternate titles lookup needs a TMDB id — this item doesn't have one");
  const key = requireSetting("tmdbApiKey", "TMDB API key");
  const kind = type === "movie" || type === "ppv" ? "movie" : type === "series" || type === "anime" ? "tv" : null;
  if (!kind) throw new Error(`Alternate titles aren't available for "${type}"`);

  const res = await fetch(`https://api.themoviedb.org/3/${kind}/${externalIds.tmdb}/alternative_titles?api_key=${key}`);
  if (!res.ok) throw new Error(`TMDB alternative titles lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();
  const raw: { title: string }[] = kind === "movie" ? (body.titles ?? []) : (body.results ?? []);
  const titles = Array.from(new Set(raw.map((t) => t.title).filter(Boolean)));
  titles.sort((a, b) => a.localeCompare(b));
  return titles;
}

/** The names a work is released under, and where it was made. */
export interface AliasLookup {
  /** Every other title the provider knows the work by, most useful first: its alternative titles,
   * the title in its original language, then its translations (German, French... first, since
   * scene names transliterate those most). */
  titles: string[];
  /** ISO 3166 codes of the countries it comes from ("US", "GB", "JP"), when the provider says. */
  originCountry: string[] | null;
}

/** At most this many titles are kept from TMDB's lookup: a film is translated into 40 languages and
 * each title is a row the IRC matcher reads. */
const MAX_ALIAS_TITLES = 40;
const TRANSLATION_LANGUAGE_PRIORITY = ["de", "fr", "es", "it", "nl", "pt", "sv", "da", "no", "nb", "fi", "pl", "ru", "ja", "ko", "zh"];

/** TMDB's alternative titles, original-language title and translations in one request, with the
 * work's origin country; AniList's titles and synonyms for an anime that has an AniList id. */
export async function fetchAliasDataFor(type: MediaType, externalIds: Record<string, string>): Promise<AliasLookup> {
  if ((type === "anime" || type === "manga") && externalIds.anilist) {
    const anilistType = type === "anime" ? "ANIME" : "MANGA";
    const gql = `query ($id: Int) { Media(id: $id, type: ${anilistType}) { title { romaji english native } synonyms countryOfOrigin } }`;
    const res = await fetch("https://graphql.anilist.co", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: gql, variables: { id: Number(externalIds.anilist) } }),
    });
    if (!res.ok) throw new Error(`AniList alternate titles lookup failed: HTTP ${res.status}`);
    const body: any = await res.json();
    const m = body?.data?.Media;
    if (!m) throw new Error("AniList has no record for this id");
    // The names a fansub release is filed under come first (romaji, English, the synonyms) and the
    // native script, which no release carries, last: releaseAliases.rankedSearchTitles picks queries
    // from this order.
    const titles = Array.from(new Set([m.title?.romaji, m.title?.english, ...(m.synonyms ?? []), m.title?.native].filter(Boolean))) as string[];
    return { titles, originCountry: m.countryOfOrigin ? [String(m.countryOfOrigin)] : null };
  }

  if (!externalIds.tmdb) throw new Error("Alternate titles lookup needs a TMDB id — this item doesn't have one");
  const key = requireSetting("tmdbApiKey", "TMDB API key");
  const kind = type === "movie" || type === "ppv" ? "movie" : type === "series" || type === "anime" ? "tv" : null;
  if (!kind) throw new Error(`Alternate titles aren't available for "${type}"`);

  const res = await fetch(`https://api.themoviedb.org/3/${kind}/${externalIds.tmdb}?api_key=${key}&append_to_response=alternative_titles,translations`);
  if (!res.ok) throw new Error(`TMDB alternative titles lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();
  const alternatives: { title: string; iso_3166_1?: string }[] = kind === "movie" ? (body.alternative_titles?.titles ?? []) : (body.alternative_titles?.results ?? []);
  const original: string | undefined = (kind === "movie" ? body.original_title : body.original_name) || undefined;
  const translations: { iso_639_1?: string; data?: { title?: string; name?: string } }[] = body.translations?.translations ?? [];
  const translated = translations
    .map((t) => ({ language: t.iso_639_1 ?? "", title: (kind === "movie" ? t.data?.title : t.data?.name) ?? "" }))
    .filter((t) => t.title.trim())
    .sort((a, b) => {
      const pa = TRANSLATION_LANGUAGE_PRIORITY.indexOf(a.language);
      const pb = TRANSLATION_LANGUAGE_PRIORITY.indexOf(b.language);
      return (pa < 0 ? 99 : pa) - (pb < 0 ? 99 : pb) || a.title.localeCompare(b.title);
    })
    .map((t) => t.title);
  // English-speaking regions' titles first, then the rest in TMDB's own order: alphabetical order put
  // an abbreviation like "AoT" ahead of the names releases are filed under.
  const englishRegions = new Set(["US", "GB", "CA", "AU", "NZ", "IE"]);
  const alternates = Array.from(
    new Set(
      alternatives
        .map((t, index) => ({ title: t.title, index, english: englishRegions.has(String(t.iso_3166_1 ?? "").toUpperCase()) ? 0 : 1 }))
        .filter((t) => t.title)
        .sort((a, b) => a.english - b.english || a.index - b.index)
        .map((t) => t.title)
    )
  );
  // The original-language title leads and is kept whatever else is cut: the alternative titles give way first.
  const titles = Array.from(new Set([...(original ? [original] : []), ...alternates.slice(0, MAX_ALIAS_TITLES - 15), ...translated])).slice(0, MAX_ALIAS_TITLES);
  const countries: string[] = Array.isArray(body.origin_country)
    ? body.origin_country
    : Array.isArray(body.production_countries)
      ? body.production_countries.map((c: any) => c?.iso_3166_1).filter(Boolean)
      : [];
  return { titles, originCountry: countries.length > 0 ? countries.map(String) : null };
}

// ---------------------------------------------------------------------------
// TMDB collections (movie franchises, e.g. "The Lord of the Rings Collection") — a movie's own
// /movie/{id} details response carries its collection membership (search results don't), so this
// is a separate lookup from the search/add flow, same shape as cast/artwork.
// ---------------------------------------------------------------------------

export interface TmdbCollectionPart {
  tmdbId: number;
  title: string;
  year: number | null;
  overview: string | null;
  posterUrl: string | null;
  releaseDate: string | null;
}

export interface TmdbCollection {
  id: number;
  name: string;
  overview: string | null;
  posterUrl: string | null;
  parts: TmdbCollectionPart[];
}

/** Null when the movie isn't part of a TMDB collection at all (most movies aren't) — not an error. */
export async function fetchTmdbCollectionFor(externalIds: Record<string, string>): Promise<TmdbCollection | null> {
  if (!externalIds.tmdb) throw new Error("Collection lookup needs a TMDB id — this item doesn't have one");
  const key = requireSetting("tmdbApiKey", "TMDB API key");

  const detailRes = await fetch(`https://api.themoviedb.org/3/movie/${externalIds.tmdb}?api_key=${key}`);
  if (!detailRes.ok) throw new Error(`TMDB movie lookup failed: HTTP ${detailRes.status}`);
  const detail: any = await detailRes.json();
  const collectionId = detail.belongs_to_collection?.id;
  if (!collectionId) return null;

  const collectionRes = await fetch(`https://api.themoviedb.org/3/collection/${collectionId}?api_key=${key}`);
  if (!collectionRes.ok) throw new Error(`TMDB collection lookup failed: HTTP ${collectionRes.status}`);
  const collection: any = await collectionRes.json();

  return {
    id: collection.id,
    name: collection.name,
    overview: collection.overview || null,
    posterUrl: collection.poster_path ? `${TMDB_IMAGE_BASE}${collection.poster_path}` : null,
    parts: (collection.parts ?? [])
      .map((p: any) => ({
        tmdbId: p.id,
        title: p.title,
        year: p.release_date ? Number(p.release_date.slice(0, 4)) : null,
        overview: p.overview || null,
        posterUrl: p.poster_path ? `${TMDB_IMAGE_BASE}${p.poster_path}` : null,
        releaseDate: p.release_date || null,
      }))
      .sort((a: TmdbCollectionPart, b: TmdbCollectionPart) => (a.releaseDate ?? "9999").localeCompare(b.releaseDate ?? "9999")),
  };
}

export interface PersonCredit {
  tmdbId: number;
  title: string;
  year: number | null;
  character: string | null;
  posterUrl: string | null;
  mediaType: "movie" | "series";
}

export interface PersonDetails {
  name: string;
  biography: string | null;
  photoUrl: string | null;
  credits: PersonCredit[];
}

/** A TMDB person's bio + combined movie/TV credit list, for the actor/cast browsing page. Credits
 * are sorted newest-first and deduped by (mediaType, tmdbId) — TMDB's combined_credits sometimes
 * lists the same title twice under different department entries (e.g. cast + a "creator" crew
 * credit on their own show). */
export async function fetchPersonDetails(tmdbPersonId: string): Promise<PersonDetails> {
  const key = requireSetting("tmdbApiKey", "TMDB API key");
  const res = await fetch(
    `https://api.themoviedb.org/3/person/${tmdbPersonId}?api_key=${key}&append_to_response=combined_credits`
  );
  if (!res.ok) throw new Error(`TMDB person lookup failed: HTTP ${res.status}`);
  const body: any = await res.json();

  const seen = new Set<string>();
  const credits: PersonCredit[] = [];
  for (const c of body.combined_credits?.cast ?? []) {
    if (c.media_type !== "movie" && c.media_type !== "tv") continue;
    const key2 = `${c.media_type}-${c.id}`;
    if (seen.has(key2)) continue;
    seen.add(key2);
    const dateStr = c.release_date || c.first_air_date;
    credits.push({
      tmdbId: c.id,
      title: c.title ?? c.name ?? "Unknown",
      year: dateStr ? Number(String(dateStr).slice(0, 4)) : null,
      character: c.character || null,
      posterUrl: c.poster_path ? `${TMDB_IMAGE_BASE}${c.poster_path}` : null,
      mediaType: c.media_type === "movie" ? "movie" : "series",
    });
  }
  credits.sort((a, b) => (b.year ?? 0) - (a.year ?? 0));

  return {
    name: body.name ?? "Unknown",
    biography: body.biography || null,
    photoUrl: body.profile_path ? `${TMDB_IMAGE_BASE}${body.profile_path}` : null,
    credits,
  };
}
