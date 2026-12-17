import { db } from "../db/index.js";
import { CONTENT_RATING_ORDER, contentRatingRank } from "./contentRatings.js";
import { groupedRank, isUnderCutoff, rankingFromRow } from "./quality.js";
import { typeKeysByShape } from "./mediaTypes.js";

/** Shared WHERE-clause builder for GET /api/media and GET /api/media/stats — both need the exact
 * same row-selection scope (type/tagId/groupId/status/contentRating/household restrictions), just
 * one returns paginated rows and the other returns aggregates over the same set. Building this in
 * one place keeps the two routes from silently drifting apart on what counts as "in scope". */
export interface MediaQueryFilters {
  type?: string;
  tagId?: string;
  groupId?: string;
  /** A top-level (e.g. ROM "system") library_groups id — matches every item grouped directly under
   * it OR under any of its descendant groups (e.g. every Maker under that System), unlike `groupId`
   * above which only ever matches an exact group_id. Mutually exclusive with `groupId` in practice
   * (the frontend only ever sends one or the other). */
  systemGroupId?: string;
  status?: string;
  contentRating?: string;
  /** Exact-name membership check against the genres JSON array column (a plain LIKE substring
   * match — see the WHERE-clause builder below for why). */
  genre?: string;
  allowedTypes: string[] | null;
  maxContentRating?: string | null;
  /** Free-text title search, scoped to whatever other filters already narrowed this query to. On
   * SQLite this also matches episode/child (album/book/...) titles via the library_search_fts
   * index (see schema.sql); Postgres has no FTS5, so it falls back to a plain `title ILIKE`
   * against the item's own title only. */
  q?: string;
}

/** Every library_groups id nested under (and including) `groupId`, via the same recursive
 * parent_group_id walk routes/libraryGroups.ts's groupCounts() already uses to roll up counts —
 * reused here so "filter by System" matches every item actually grouped at the Maker level
 * beneath it, not just an item directly attached to the System group itself (which essentially
 * never happens — items are grouped at the deepest level). */
async function resolveGroupAndDescendants(groupId: string): Promise<number[]> {
  const rows = (await db
    .prepare(
      `WITH RECURSIVE desc_groups(id) AS (
         SELECT id FROM library_groups WHERE id = ?
         UNION ALL
         SELECT lg.id FROM desc_groups JOIN library_groups lg ON lg.parent_group_id = desc_groups.id
       )
       SELECT id FROM desc_groups`
    )
    .all(groupId)) as { id: number }[];
  return rows.map((r) => r.id);
}

export interface MediaQuery {
  /** null means "no rows can match" (e.g. a household account with an empty allowedTypes list) —
   * callers should short-circuit rather than run a query that can only return zero rows. */
  where: string | null;
  params: unknown[];
  fromClause: string;
}

/** Turns free-typed user input into an FTS5 query string: each whitespace-separated token is
 * phrase-quoted (escaping any literal `"` by doubling it, FTS5's own escape convention) so
 * special MATCH-syntax characters in the input (`-`, `*`, `AND`/`OR`/`NOT` as bare words, etc.)
 * are never interpreted as query syntax, then suffixed with `*` for prefix matching — searching
 * "aveng" finds "Avengers". Multiple tokens are implicitly AND'd (FTS5's default), same as typing
 * more words into a search box should narrow results, not broaden them. */
export function toFts5Query(q: string): string {
  return q
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => `"${token.replace(/"/g, '""')}"*`)
    .join(" ");
}

const TITLE_MATCH_STOPWORDS = new Set(["the", "and", "of", "a", "an", "in", "on", "to", "for"]);

/** Lowercased, punctuation/extension-stripped significant words (len > 2, stopwords dropped) —
 * used to compare a title against a filename with basic word overlap rather than an exact string
 * match, since real filenames carry release-group tags, resolution, year, and separators a title
 * never has. */
function significantWords(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/\.[a-z0-9]{2,4}$/, "")
    .replace(/[._\-]+/g, " ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !TITLE_MATCH_STOPWORDS.has(w));
}

function basename(p: string): string {
  return p.split(/[\\/]/).pop() ?? p;
}

/** True when fewer than half of a title's significant words show up anywhere in the file's name —
 * a rough but effective signal for "this file probably isn't actually this item" (a bad indexer
 * match, a manual import into the wrong item, a renamed/moved file that predates being tracked).
 * Titles with no significant words of their own (all stopwords, or very short) never flag — there's
 * nothing meaningful to compare. */
function filenameLooksMismatched(title: string, filePath: string): boolean {
  const titleWords = significantWords(title);
  if (titleWords.length === 0) return false;
  const fileWords = new Set(significantWords(basename(filePath)));
  const matchedCount = titleWords.filter((w) => fileWords.has(w)).length;
  return matchedCount / titleWords.length < 0.5;
}

/** Scoped to `media_items.path` only — the single file a movie (or other single-file library type)
 * owns directly. Series/music/book-style items spread their files across episodes/sub_items
 * instead, each with its own title to compare against; surfacing those would need a different UI
 * (an episode/track list, not the library grid this filter lives on), so that's left for later. */
async function findFilenameMismatchIds(): Promise<number[]> {
  const rows = (await db
    .prepare(`SELECT id, title, path FROM media_items WHERE has_file = 1 AND path IS NOT NULL`)
    .all()) as { id: number; title: string; path: string }[];
  return rows.filter((r) => filenameLooksMismatched(r.title, r.path)).map((r) => r.id);
}

/** Radarr/Sonarr-style "cutoff unmet" — every downloaded item whose current quality ranks below
 * its own quality profile's cutoff, i.e. still eligible for an automatic upgrade search. Resolved
 * as a plain id set (rather than a SQL join + CASE expression) since quality-name-to-rank is
 * already an in-memory lookup (services/quality.ts) built for exactly this comparison — reusing it
 * here keeps this in sync with the same ranking every search/grab decision already uses. */
async function findCutoffUnmetIds(): Promise<number[]> {
  const rows = (await db
    .prepare(
      `SELECT m.id AS id, m.quality AS quality, qp.cutoff AS cutoff, qp.quality_groups AS quality_groups, qp.quality_order AS quality_order
       FROM media_items m JOIN quality_profiles qp ON qp.id = m.quality_profile_id
       WHERE m.has_file = 1 AND m.quality IS NOT NULL`
    )
    .all()) as { id: number; quality: string | null; cutoff: string; quality_groups: string | null; quality_order: string | null }[];
  return rows
    .filter((r) => {
      const ranking = rankingFromRow(r);
      return groupedRank(r.quality, ranking) < groupedRank(r.cutoff, ranking) || isUnderCutoff(r.quality, r.cutoff, ranking);
    })
    .map((r) => r.id);
}

/** For episodic (series/anime/sports/...) and collection (music/books/comics/...) shapes, a media
 * item's own `has_file` only means "at least one episode/track has a file" (see
 * services/childCounts.ts) — filtering "downloaded"/"missing" on that flag alone showed a series
 * with 1 of 10 episodes under "Downloaded" and hid it from "Missing". This instead treats
 * "downloaded" as fully complete (every episode/track present) and "missing" as its exact
 * complement (nothing, or only some, present) for those two shapes, while single-file shapes
 * (movies, ROMs, ...) keep the plain has_file check they always had.
 *
 * `legacy_shape` (see media_items.legacy_shape) takes priority over a row's TYPE-based shape: an
 * adult item stamped `legacy_shape = 'single'` still uses the plain has_file check even though
 * `adult` is now an episodic-shaped type, and a course item stamped `legacy_shape = 'collection'`
 * still uses the sub_items completeness check — exactly the shape each still actually has on disk
 * until an admin runs Convert to Episodic for that library. */
function downloadStatusCondition(kind: "downloaded" | "missing"): { sql: string; params: unknown[] } {
  const episodicTypes = typeKeysByShape("episodic");
  const collectionTypes = typeKeysByShape("collection");
  const params: unknown[] = [];

  function inList(keys: string[]): string {
    params.push(...keys);
    return keys.map(() => "?").join(",");
  }

  const singleClause = `(m.legacy_shape = 'single' OR (m.legacy_shape IS NULL AND m.type NOT IN (${inList([
    ...episodicTypes,
    ...collectionTypes,
  ])}))) AND m.has_file = ${kind === "downloaded" ? 1 : 0}`;

  const episodicComplete = `NOT EXISTS (SELECT 1 FROM episodes e WHERE e.media_item_id = m.id AND e.has_file = 0) AND EXISTS (SELECT 1 FROM episodes e2 WHERE e2.media_item_id = m.id)`;
  const episodicClause =
    episodicTypes.length === 0
      ? "1=0"
      : `m.legacy_shape IS NULL AND m.type IN (${inList(episodicTypes)}) AND ${kind === "downloaded" ? episodicComplete : `NOT (${episodicComplete})`}`;

  const collectionComplete = `NOT EXISTS (SELECT 1 FROM sub_items s WHERE s.media_item_id = m.id AND s.has_file = 0) AND EXISTS (SELECT 1 FROM sub_items s2 WHERE s2.media_item_id = m.id)`;
  // Unlike episodicClause, this can't just short-circuit to "1=0" when collectionTypes is empty —
  // a course row stamped legacy_shape = 'collection' still needs this branch even though "course"
  // itself no longer appears in collectionTypes (its type is "episodic" now).
  const collectionTypeMatch = collectionTypes.length > 0 ? ` OR (m.legacy_shape IS NULL AND m.type IN (${inList(collectionTypes)}))` : "";
  const collectionClause = `(m.legacy_shape = 'collection'${collectionTypeMatch}) AND ${
    kind === "downloaded" ? collectionComplete : `NOT (${collectionComplete})`
  }`;

  return { sql: `((${singleClause}) OR (${episodicClause}) OR (${collectionClause}))`, params };
}

export async function buildMediaQuery(filters: MediaQueryFilters): Promise<MediaQuery> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  let joinTags = false;

  const systemGroupIds = filters.systemGroupId ? await resolveGroupAndDescendants(filters.systemGroupId) : null;
  // The System group itself (or its id) doesn't exist — no item can possibly match.
  if (systemGroupIds && systemGroupIds.length === 0) return { where: null, params: [], fromClause: "" };
  const systemGroupClause = systemGroupIds ? `m.group_id IN (${systemGroupIds.map(() => "?").join(",")})` : null;

  if (filters.tagId) {
    joinTags = true;
    conditions.push("mit.tag_id = ?");
    params.push(filters.tagId);
    if (filters.type) {
      conditions.push("m.type = ?");
      params.push(filters.type);
    }
    if (systemGroupClause) {
      conditions.push(systemGroupClause);
      params.push(...systemGroupIds!);
    } else if (filters.groupId === "none") {
      conditions.push("m.group_id IS NULL");
    } else if (filters.groupId) {
      conditions.push("m.group_id = ?");
      params.push(filters.groupId);
    }
  } else if (systemGroupClause && filters.type) {
    conditions.push("m.type = ?", systemGroupClause);
    params.push(filters.type, ...systemGroupIds!);
  } else if (systemGroupClause) {
    conditions.push(systemGroupClause);
    params.push(...systemGroupIds!);
  } else if (filters.groupId === "none" && filters.type) {
    conditions.push("m.type = ?", "m.group_id IS NULL");
    params.push(filters.type);
  } else if (filters.groupId) {
    conditions.push("m.group_id = ?");
    params.push(filters.groupId);
  } else if (filters.type) {
    conditions.push("m.type = ?");
    params.push(filters.type);
  }

  // Same blanket restriction the old row-filtering approach applied to every branch above — only
  // needed when `type` itself wasn't already given (a given `type` is validated against
  // allowedTypes by the caller before this ever runs).
  if (!filters.type && filters.allowedTypes) {
    if (filters.allowedTypes.length === 0) return { where: null, params: [], fromClause: "" };
    conditions.push(`m.type IN (${filters.allowedTypes.map(() => "?").join(",")})`);
    params.push(...filters.allowedTypes);
  }

  if (filters.status === "monitored") conditions.push("m.monitored = 1");
  else if (filters.status === "unmonitored") conditions.push("m.monitored = 0");
  else if (filters.status === "missing" || filters.status === "downloaded") {
    const { sql, params: statusParams } = downloadStatusCondition(filters.status);
    conditions.push(sql);
    params.push(...statusParams);
  } else if (filters.status === "unmatched") {
    conditions.push("(m.external_ids IS NULL OR m.external_ids = '' OR m.external_ids = '{}')");
  } else if (filters.status === "cutoffUnmet") {
    const ids = await findCutoffUnmetIds();
    if (ids.length === 0) return { where: null, params: [], fromClause: "" };
    conditions.push(`m.id IN (${ids.map(() => "?").join(",")})`);
    params.push(...ids);
  } else if (filters.status === "filenameMismatch") {
    const ids = await findFilenameMismatchIds();
    if (ids.length === 0) return { where: null, params: [], fromClause: "" };
    conditions.push(`m.id IN (${ids.map(() => "?").join(",")})`);
    params.push(...ids);
  }

  if (filters.contentRating && filters.contentRating !== "all") {
    conditions.push("m.content_rating = ?");
    params.push(filters.contentRating);
  }

  const maxRank = contentRatingRank(filters.maxContentRating ?? null);
  if (maxRank !== null) {
    const blocked = CONTENT_RATING_ORDER.filter((_, idx) => idx > maxRank);
    if (blocked.length > 0) {
      conditions.push(`(m.content_rating IS NULL OR m.content_rating NOT IN (${blocked.map(() => "?").join(",")}))`);
      params.push(...blocked);
    }
  }

  // Plain substring match against the JSON-array text rather than a dialect-specific JSON
  // containment operator (SQLite has none without the JSON1 extension's json_each; Postgres's
  // @>/? operators would need a second, dialect-branched code path for no real benefit here) —
  // genre names never contain a literal `"`, so `%"Action"%` can only match a real array element.
  if (filters.genre && filters.genre !== "all") {
    conditions.push("m.genres LIKE ?");
    params.push(`%"${filters.genre}"%`);
  }

  if (filters.q?.trim()) {
    const q = filters.q.trim();
    if (db.dialect === "postgres") {
      conditions.push("(m.title ILIKE ? OR m.genres ILIKE ?)");
      params.push(`%${q}%`, `%${q}%`);
    } else {
      const ftsQuery = toFts5Query(filters.q);
      if (ftsQuery) {
        conditions.push("(m.id IN (SELECT media_item_id FROM library_search_fts WHERE library_search_fts MATCH ?) OR m.genres LIKE ?)");
        params.push(ftsQuery, `%${q}%`);
      }
    }
  }

  return {
    where: conditions.length > 0 ? conditions.join(" AND ") : "1=1",
    params,
    fromClause: joinTags ? "media_items m JOIN media_item_tags mit ON mit.media_item_id = m.id" : "media_items m",
  };
}

// Same "downloaded means fully complete for episodic/collection shapes" definition
// downloadStatusCondition() uses for the Downloaded/Missing FILTER — built once at module load
// from the fixed, code-defined type registry (not user input, so safe to inline as SQL literals)
// so the Status SORT agrees with it instead of falling back to the plain (and, for a
// multi-episode/track item, misleading) has_file flag.
function sqlInList(keys: string[]): string {
  return keys.length > 0 ? keys.map((k) => `'${k}'`).join(",") : "NULL";
}
// legacy_shape (see media_items.legacy_shape) is checked first and takes priority over the
// type-based branches below, same reasoning/precedence as downloadStatusCondition() above.
const STATUS_SORT_EXPR = `CASE
  WHEN m.legacy_shape = 'single' THEN m.has_file
  WHEN m.legacy_shape = 'collection' THEN
    CASE WHEN EXISTS (SELECT 1 FROM sub_items s2 WHERE s2.media_item_id = m.id)
              AND NOT EXISTS (SELECT 1 FROM sub_items s WHERE s.media_item_id = m.id AND s.has_file = 0)
         THEN 1 ELSE 0 END
  WHEN m.type IN (${sqlInList(typeKeysByShape("episodic"))}) THEN
    CASE WHEN EXISTS (SELECT 1 FROM episodes e2 WHERE e2.media_item_id = m.id)
              AND NOT EXISTS (SELECT 1 FROM episodes e WHERE e.media_item_id = m.id AND e.has_file = 0)
         THEN 1 ELSE 0 END
  WHEN m.type IN (${sqlInList(typeKeysByShape("collection"))}) THEN
    CASE WHEN EXISTS (SELECT 1 FROM sub_items s2 WHERE s2.media_item_id = m.id)
              AND NOT EXISTS (SELECT 1 FROM sub_items s WHERE s.media_item_id = m.id AND s.has_file = 0)
         THEN 1 ELSE 0 END
  ELSE m.has_file
END`;

// Same CONTENT_RATING_ORDER severity scale used for the maxContentRating restriction above,
// instead of an alphabetical string sort (which puts e.g. NC-17 second, right after G).
const CONTENT_RATING_SORT_EXPR = `CASE m.content_rating ${CONTENT_RATING_ORDER.map((r, idx) => `WHEN '${r}' THEN ${idx}`).join(" ")} ELSE -1 END`;

// The Library page fetches with LIMIT/OFFSET, so every sort ends in a unique tiebreaker — Postgres
// returns tied rows in no fixed order, which let consecutive pages repeat some items and skip others.
// NULL placement is spelled out because the dialects default to opposite ends (SQLite treats NULL as
// the smallest value; that ordering is kept on both).
const SORT_TIEBREAKER = "m.sort_title ASC, m.id ASC";

export const MEDIA_SORT_COLUMNS: Record<string, string> = {
  title: SORT_TIEBREAKER,
  year: `m.year DESC NULLS LAST, ${SORT_TIEBREAKER}`,
  status: `${STATUS_SORT_EXPR} DESC, ${SORT_TIEBREAKER}`,
  monitored: `m.monitored DESC, ${SORT_TIEBREAKER}`,
  // Joined against the admin-configurable qualities table's own rank column instead of an
  // alphabetical string sort, matching the same ranking qualityRank() uses for every actual
  // search/grab/upgrade decision. It sorts titles of every profile together, so it is the global rank: a
  // profile's own quality order (quality_profiles.quality_order) cannot apply across profiles.
  quality: `(SELECT q.rank FROM qualities q WHERE q.name = m.quality) ASC NULLS FIRST, ${SORT_TIEBREAKER}`,
  contentRating: `${CONTENT_RATING_SORT_EXPR} ASC, ${SORT_TIEBREAKER}`,
  // No fixed severity order to sort by (unlike content rating) — sorting the raw JSON-array text
  // alphabetically still clusters items by their first-listed genre, since a JSON array's first
  // element sits immediately after the opening `["` in both dialects, with no JSON-extraction
  // function needed on either database.
  genres: `m.genres ASC NULLS FIRST, ${SORT_TIEBREAKER}`,
  added: "m.id DESC",
  releaseDate: `m.release_date DESC NULLS LAST, ${SORT_TIEBREAKER}`,
  path: `m.path ASC NULLS FIRST, ${SORT_TIEBREAKER}`,
  sizeOnDisk: `m.size_bytes DESC NULLS LAST, ${SORT_TIEBREAKER}`,
};

export function clampLimit(raw: unknown, fallback = 60, max = 500): number {
  const n = parseInt(String(raw ?? fallback), 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(n, max);
}

export function clampOffset(raw: unknown): number {
  const n = parseInt(String(raw ?? 0), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export interface TmdbLibraryEntry {
  mediaItemId: number;
  type: string;
  contentRating: string | null;
  /** Whether anything of it is on disk: the movie's file, or at least one episode of the series. */
  hasFile: boolean;
}

/** routes/discover.ts and routes/people.ts both cross-reference an external result set against
 * the library by TMDB id — each was independently loading every movie/series row (unbounded,
 * ~19,381 on a large library) and JSON.parse-ing external_ids on every single request just to
 * build this same lookup. The per-user filtering (content rating, allowed types) differs, so only
 * the expensive, user-independent part — the DB fetch + JSON.parse — is cached here; callers
 * apply their own filtering over the small in-memory Map afterward, which is cheap. */
const TMDB_INDEX_TTL_MS = 5 * 60 * 1000;
let tmdbIndexCache: { at: number; index: Map<string, TmdbLibraryEntry> } | null = null;
let tmdbIndexInFlight: Promise<Map<string, TmdbLibraryEntry>> | null = null;

async function buildTmdbLibraryIndexUncached(): Promise<Map<string, TmdbLibraryEntry>> {
  const rows = (await db
    .prepare(
      `SELECT m.id, m.type, m.external_ids, m.content_rating,
              CASE WHEN m.has_file = 1 OR EXISTS (SELECT 1 FROM episodes e WHERE e.media_item_id = m.id AND e.has_file = 1) THEN 1 ELSE 0 END AS has_any_file
       FROM media_items m WHERE m.type IN ('movie','series')`
    )
    .all()) as {
    id: number;
    type: string;
    external_ids: string | null;
    content_rating: string | null;
    has_any_file: number;
  }[];
  const index = new Map<string, TmdbLibraryEntry>();
  for (const r of rows) {
    if (!r.external_ids) continue;
    try {
      const ids = JSON.parse(r.external_ids);
      if (ids?.tmdb) index.set(`${r.type}:${ids.tmdb}`, { mediaItemId: r.id, type: r.type, contentRating: r.content_rating, hasFile: Number(r.has_any_file) === 1 });
    } catch {
      // malformed external_ids on an old row — skip it rather than fail the whole lookup
    }
  }
  return index;
}

/** Keyed `"movie:<tmdbId>"` / `"series:<tmdbId>"`. */
export function getTmdbLibraryIndex(): Promise<Map<string, TmdbLibraryEntry>> {
  if (tmdbIndexCache && Date.now() - tmdbIndexCache.at < TMDB_INDEX_TTL_MS) {
    return Promise.resolve(tmdbIndexCache.index);
  }
  tmdbIndexInFlight ??= buildTmdbLibraryIndexUncached()
    .then((index) => {
      tmdbIndexCache = { at: Date.now(), index };
      return index;
    })
    .finally(() => {
      tmdbIndexInFlight = null;
    });
  return tmdbIndexInFlight;
}
