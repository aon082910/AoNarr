import fs from "node:fs";
import path from "node:path";
import { Router } from "express";
import multer from "multer";
import { log } from "../services/logger.js";
import { db } from "../db/index.js";
import { nowExpr } from "../db/asyncDb.js";
import {
  downloadClientFromRow,
  episodeFromRow,
  historyEventFromRow,
  mediaItemFromRow,
  queueItemFromRow,
  seasonFromRow,
  subItemFromRow,
  tagFromRow,
  trackFromRow,
} from "../db/mappers.js";
import { asyncHandler, HttpError } from "../middleware/errorHandler.js";
import { requireAdmin } from "../middleware/auth.js";
import { effectiveShape, getMediaTypeConfig, isPlaceholderParent, isProbeableFile, isValidMediaType } from "../services/mediaTypes.js";
import { attachChildCounts } from "../services/childCounts.js";
import { notifyQueueChanged } from "../services/realtime.js";
import { buildMediaQuery, clampLimit, clampOffset, MEDIA_SORT_COLUMNS, getTmdbLibraryIndex } from "../services/mediaQuery.js";
import { syncSceneNumbering } from "../services/sceneNumbering.js";
import { aliasRowsFor, clearAliasesOnRematch, deleteAlias, storeAliases, syncPrimaryTitle } from "../services/releaseAliases.js";
import { ALIAS_STATE_KEYS, refreshProviderAliases } from "../services/aliasBackfill.js";
import { getDownloadClientAdapter } from "../services/downloadClient.js";
import { findPossibleDuplicates } from "../services/duplicateCheck.js";
import { isBackgroundJobRunning } from "../services/backgroundJobs.js";
import { getAudioTagSettings, getLastLibraryRetag, retagTitleAfterEdit, startTitleRetag, subItemTagSourceChanged, tagSourceChanged } from "../services/audioRetag.js";
import { TAGGABLE_EXTENSIONS } from "../services/audioTagCommon.js";
import { isJobBusy, runJobNow } from "../services/jobRegistry.js";
import { autoSelectRootFolderId } from "../services/rootFolderSelect.js";
import { CONTENT_RATING_ORDER, isRatingBlocked } from "../services/contentRatings.js";
import {
  fetchAlternateTitlesFor,
  fetchCastFor,
  fetchOmdbRatings,
  fetchSeriesEpisodesForProvider,
  fetchTmdbCollectionFor,
  fetchTrailerFor,
  proxyScreenscraperArtwork,
  searchBooks,
  searchMetadata,
  BOOK_SEARCH_PROVIDERS,
  type MetadataEpisode,
} from "../services/metadata.js";
import { pushWatchState } from "../services/mediaServer.js";
import {
  scanAndImportLibrary,
  scanAndImportOneMediaItem,
  refreshLibraryMetadata,
  refreshOneMediaItem,
  logScanResult,
  matchAdditionalProviders,
  matchProvidersForLibrary,
  mergeEpisodesIntoItem,
  convertLibraryToEpisodic,
  pickVerifiedProviderHit,
  mergedProviderIds,
  ADDITIONAL_PROVIDER_IDS_KEY,
} from "../services/libraryScan.js";
import { notifyAdded, notifyDeleted, notifyGrabbed } from "../services/notifications.js";
import { recycleBinProblem, recycleFile } from "../services/recycleBin.js";
import {
  buildCalibreOpf,
  buildJson,
  buildNfo,
  buildPlexMatch,
  fetchPosterBuffer,
  isAonarrShapedNfo,
  safeFileName,
  writeNfoSidecar,
  type ExportableItem,
} from "../services/metadataExport.js";
import { corruptReason, handleCorrupt, type CorruptAction } from "../services/corruptMediaCheck.js";
import { writeMetadataFilesForItem } from "../services/metadataFiles.js";
import { auditActor, logAuditEvent } from "../services/audit.js";
import { getSetting } from "../services/settingsStore.js";
import { ImportSkippedError, isOrganizeRunning, moveItemFolder, renameLibraryFiles, renameOneMediaItem } from "../services/importer.js";
import { extractIsbnFromBookFile, fetchBookByIsbn } from "../services/bookIsbnScan.js";
import { sendEmailWithAttachment } from "../services/smtp.js";
import { convertSubItemToM4b, M4bConversionInProgressError } from "../services/audiobookConvert.js";
import { CONTENT_TYPES } from "../services/rangeStream.js";
import { resetSearchBackoff, wakeLeaf } from "../services/searchBackoff.js";
import { deleteLibraryFile, removeLeftoverFolders, rollUpParentMissing } from "../services/fileDeletion.js";
import { queueScanAfterAdd } from "../services/scanOnAdd.js";
import { checkTitleMove, isTitleMoving, moveTitleToRootFolder, startTitleMoveJob } from "../services/titleMove.js";
import { isNewItemMode } from "../services/monitorModes.js";
import { applyRootFolderDefaults } from "../services/rootFolderDefaults.js";
import { addTagsToItem, checkedTagIdsColumn, tagIdsOfItem } from "../services/tagScope.js";
import { evaluateRulesForItem, releaseAutoOwnership } from "../services/autoTag.js";
import { mediaFromRow } from "../services/notificationPayloads.js";
import { kindleSmtpConfig } from "../services/notificationConnections.js";
import type { MediaType } from "../types/index.js";

export const mediaRouter = Router();
const csvUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

/** Restricted users only see the library types an admin has granted them; admins see everything. */
function allowedTypesFor(req: import("express").Request): string[] | null {
  if (req.auth?.isAdmin) return null;
  return req.auth?.user?.allowedTypes ?? [];
}

/** The same library/content-rating gate GET /:id applies, for the child routes (episode, sub-item,
 * track, watch-state) that would otherwise hand a restricted household account another item's
 * file paths by id. Returns the parent row for the caller's own use. */
async function loadVisibleParent(req: import("express").Request, mediaItemId: string): Promise<any> {
  const parentRow = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(mediaItemId)) as any;
  if (!parentRow) throw new HttpError(404, "Media item not found");
  const allowedTypes = allowedTypesFor(req);
  if (allowedTypes && !allowedTypes.includes(parentRow.type)) {
    throw new HttpError(403, "You don't have access to this library");
  }
  if (req.auth?.user?.maxContentRating && isRatingBlocked(parentRow.content_rating ?? null, req.auth.user.maxContentRating)) {
    throw new HttpError(403, "You don't have access to this item");
  }
  return parentRow;
}

async function getTagsForMediaItem(mediaItemId: number) {
  const rows = (await db
    .prepare(
      `SELECT t.* FROM tags t
       JOIN media_item_tags mit ON mit.tag_id = t.id
       WHERE mit.media_item_id = ?
       ORDER BY t.name`
    )
    .all(mediaItemId)) as any[];
  return rows.map(tagFromRow);
}

mediaRouter.post(
  "/bulk/monitor",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { mediaItemIds, monitored } = req.body ?? {};
    if (!Array.isArray(mediaItemIds) || mediaItemIds.length === 0) {
      throw new HttpError(400, "mediaItemIds is required");
    }
    const result = await db
      .prepare(`UPDATE media_items SET monitored = ? WHERE id IN (${mediaItemIds.map(() => "?").join(",")})`)
      .run(monitored ? 1 : 0, ...mediaItemIds);
    await resetSearchBackoff(mediaItemIds);
    res.json({ updated: result.changes });
  })
);

/** Radarr/Sonarr's "Edit" bulk action — change quality profile and/or root folder across a
 * multi-select, in one call. Either field can be omitted to leave it untouched (so a caller that
 * only wants to change one doesn't have to know/resend the other). */
mediaRouter.post(
  "/bulk/edit",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { mediaItemIds, qualityProfileId, rootFolderId } = req.body ?? {};
    if (!Array.isArray(mediaItemIds) || mediaItemIds.length === 0) {
      throw new HttpError(400, "mediaItemIds is required");
    }
    if (qualityProfileId === undefined && rootFolderId === undefined) {
      throw new HttpError(400, "qualityProfileId and/or rootFolderId is required");
    }
    const sets: string[] = [];
    const values: any[] = [];
    if (qualityProfileId !== undefined) {
      sets.push("quality_profile_id = ?");
      values.push(qualityProfileId);
    }
    if (rootFolderId !== undefined) {
      sets.push("root_folder_id = ?");
      values.push(rootFolderId);
    }
    const result = await db
      .prepare(`UPDATE media_items SET ${sets.join(", ")} WHERE id IN (${mediaItemIds.map(() => "?").join(",")})`)
      .run(...values, ...mediaItemIds);
    await resetSearchBackoff(mediaItemIds);
    res.json({ updated: result.changes });
  })
);

mediaRouter.post(
  "/bulk/tag",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { mediaItemIds, tagId } = req.body ?? {};
    if (!Array.isArray(mediaItemIds) || mediaItemIds.length === 0 || !tagId) {
      throw new HttpError(400, "mediaItemIds and tagId are required");
    }
    const valuesSql = mediaItemIds.map(() => "(?, ?)").join(",");
    const insertSql =
      db.dialect === "postgres"
        ? `INSERT INTO media_item_tags (media_item_id, tag_id) VALUES ${valuesSql} ON CONFLICT DO NOTHING`
        : `INSERT OR IGNORE INTO media_item_tags (media_item_id, tag_id) VALUES ${valuesSql}`;
    const result = await db.prepare(insertSql).run(...mediaItemIds.flatMap((id: number) => [id, tagId]));
    // A tag set by hand is the admin's from now on, even where an auto tagging rule had added it first.
    await releaseAutoOwnership(mediaItemIds, tagId);
    res.json({ tagged: result.changes });
  })
);

/** Bulk remove — the multi-select toolbar's "Remove" action. Same untrack-only-by-default /
 * ?deleteFiles=1-to-also-recycle-files behavior as the single-item DELETE /:id route below, just
 * looped over a whole selection; a missing/already-deleted id is skipped rather than failing the
 * whole batch, since a stale selection (another admin deleted it moments earlier) shouldn't block
 * removing the rest. */
mediaRouter.post(
  "/bulk/delete",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { mediaItemIds, deleteFiles, addExclusion } = req.body ?? {};
    if (!Array.isArray(mediaItemIds) || mediaItemIds.length === 0) {
      throw new HttpError(400, "mediaItemIds is required");
    }

    // Wrapped in one transaction (previously it wasn't, unlike this codebase's usual convention
    // for a multi-row loop — see duplicateCheck.ts's mergeMediaItems) so a failure partway through
    // a multi-item delete can't leave some rows removed and others not; reuses the same cascade
    // helper the single-item DELETE /:id route already uses instead of duplicating its recycle/
    // exclusion/delete logic a second time.
    //
    // The files are recycled only after COMMIT: a cross-device recycle can take minutes, and on
    // SQLite an open BEGIN on the one shared connection makes every other request's
    // db.transaction() throw for that whole time (and a rollback can't un-move a file). By then the
    // rows are gone, so the recycle_bin entries get a null media_item_id — what ON DELETE SET NULL
    // leaves them with anyway.
    // Asked before any row is removed: a recycle bin that cannot take the files (read-only, no space)
    // refuses the batch, rather than deleting the rows and leaving the files for the next scan to re-add.
    if (deleteFiles) {
      const wanted: string[] = [];
      for (const id of mediaItemIds) {
        const row = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(id)) as any;
        if (row) wanted.push(...(await filesOfItem(row)));
      }
      const problem = await recycleBinProblem(wanted);
      if (problem) throw new HttpError(409, `Nothing was removed: ${problem}`);
    }
    let deleted = 0;
    const toRecycle: { row: any; files: string[] }[] = [];
    await db.transaction(async () => {
      for (const id of mediaItemIds) {
        const row = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(id)) as any;
        if (!row) continue;
        const files = await deleteMediaItemCascade(row, !!deleteFiles, !!addExclusion, { deferRecycle: true });
        if (deleteFiles) toRecycle.push({ row, files });
        deleted++;
      }
    });
    // The rows are gone by now, so a file the recycle bin couldn't take (full or read-only bin disk)
    // is reported rather than silently left behind.
    const notRecycled: string[] = [];
    const cleanupWarnings: string[] = [];
    for (const { row, files } of toRecycle) {
      let recycledAll = true;
      for (const file of files) {
        if (!(await recycleFile(file, row.type, row.title, null))) {
          notRecycled.push(file);
          recycledAll = false;
        }
      }
      if (recycledAll) cleanupWarnings.push(...folderWarnings(await removeLeftoverFolders(row, files)));
    }
    if (notRecycled.length > 0) {
      log.warn(`[media] bulk remove: ${notRecycled.length} file(s) could not be moved to the recycle bin and were left in place; first: ${notRecycled[0]}`);
    }

    if (deleted > 0) {
      const actor = auditActor(req);
      logAuditEvent(
        actor.userId,
        actor.username,
        "media_deleted",
        `${deleted} item(s) via bulk remove${deleteFiles ? (notRecycled.length > 0 ? ` — files recycled, ${notRecycled.length} left in place` : " — files recycled") : ""}`
      );
    }
    res.json({
      deleted,
      skipped: mediaItemIds.length - deleted,
      ...(notRecycled.length > 0 ? { notRecycled: notRecycled.slice(0, 20), notRecycledCount: notRecycled.length } : {}),
      ...(cleanupWarnings.length > 0 ? { warnings: cleanupWarnings.slice(0, 20) } : {}),
    });
  })
);

/**
 * Server-side paginated/sorted/filtered list — the main Library page fetch. Returns
 * `{ items, total }` rather than a bare array so the page can show real pagination controls and
 * accurate counts without ever pulling a whole (possibly thousands-of-items) library type into the
 * browser just to filter/sort/paginate it client-side.
 */
mediaRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const { type, tagId, groupId, systemGroupId, sort, status, contentRating, genre, q } = req.query as {
      type?: MediaType;
      tagId?: string;
      groupId?: string;
      systemGroupId?: string;
      sort?: string;
      status?: string;
      contentRating?: string;
      genre?: string;
      q?: string;
    };
    const allowedTypes = allowedTypesFor(req);
    if (allowedTypes && type && !allowedTypes.includes(type)) {
      res.json({ items: [], total: 0 });
      return;
    }

    const { where, params, fromClause } = await buildMediaQuery({
      type,
      tagId,
      groupId,
      systemGroupId,
      status,
      contentRating,
      genre,
      allowedTypes,
      maxContentRating: req.auth?.user?.maxContentRating,
      q,
    });
    if (where === null) {
      res.json({ items: [], total: 0 });
      return;
    }

    const limit = clampLimit(req.query.limit);
    const offset = clampOffset(req.query.offset);
    const orderBy = MEDIA_SORT_COLUMNS[sort ?? "added"] ?? MEDIA_SORT_COLUMNS.added;

    const countRow = (await db.prepare(`SELECT COUNT(*) AS total FROM ${fromClause} WHERE ${where}`).get(...params)) as {
      total: number | string;
    };
    const rows = (await db
      .prepare(`SELECT m.* FROM ${fromClause} WHERE ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
      .all(...params, limit, offset)) as any[];

    const items = rows.map(mediaItemFromRow);
    await attachChildCounts(items);
    res.json({ items, total: Number(countRow.total) });
  })
);

/**
 * Structural-scope aggregate stats (total/have/missing item counts, child-level episode/album
 * download totals, and the set of content ratings present) for the Library page's header badges —
 * independent of the current page/sort/status-filter so they stay correct no matter which page of
 * a paginated library the user is looking at. Deliberately NOT scoped by `status`/`contentRating`
 * (those are per-view filters) to match the pre-pagination behavior, where the header always
 * summed the type's full unfiltered item set. Registered before "/:id" for the same reason
 * export.csv/export-bulk.zip are.
 */
mediaRouter.get(
  "/stats",
  asyncHandler(async (req, res) => {
    const { type, tagId, groupId, systemGroupId } = req.query as { type?: MediaType; tagId?: string; groupId?: string; systemGroupId?: string };
    const allowedTypes = allowedTypesFor(req);
    if (allowedTypes && type && !allowedTypes.includes(type)) {
      res.json({ total: 0, haveCount: 0, missingCount: 0, childCount: 0, childHaveCount: 0, contentRatings: [], genres: [], legacyCount: 0 });
      return;
    }

    const { where, params, fromClause } = await buildMediaQuery({
      type,
      tagId,
      groupId,
      systemGroupId,
      allowedTypes,
      maxContentRating: req.auth?.user?.maxContentRating,
    });
    if (where === null) {
      res.json({ total: 0, haveCount: 0, missingCount: 0, childCount: 0, childHaveCount: 0, contentRatings: [], genres: [], legacyCount: 0 });
      return;
    }

    const totalsRow = (await db
      .prepare(`SELECT COUNT(*) AS total, SUM(m.has_file) AS have FROM ${fromClause} WHERE ${where}`)
      .get(...params)) as { total: number | string; have: number | string | null };
    const ratingRows = (await db
      .prepare(`SELECT DISTINCT m.content_rating AS rating FROM ${fromClause} WHERE ${where} AND m.content_rating IS NOT NULL ORDER BY m.content_rating`)
      .all(...params)) as { rating: string }[];
    // genres is a JSON-array column, not a scalar — SELECT DISTINCT would return whole
    // combinations ("Action,Comedy" as one row) instead of individual facets, so this fetches
    // every matching row's own array and flattens/dedupes it in application code instead.
    const genreRows = (await db.prepare(`SELECT m.genres AS genres FROM ${fromClause} WHERE ${where} AND m.genres IS NOT NULL`).all(...params)) as {
      genres: string;
    }[];
    const genreSet = new Set<string>();
    for (const row of genreRows) {
      try {
        const parsed = JSON.parse(row.genres);
        if (Array.isArray(parsed)) parsed.forEach((g) => typeof g === "string" && genreSet.add(g));
      } catch {
        // malformed JSON on some pre-existing row — skip rather than fail the whole stats request
      }
    }
    const genres = Array.from(genreSet).sort();

    let childCount = 0;
    let childHaveCount = 0;
    if (type) {
      const shape = getMediaTypeConfig(type).shape;
      if (shape === "episodic" || shape === "collection") {
        const table = shape === "episodic" ? "episodes" : "sub_items";
        const childRow = (await db
          .prepare(
            `SELECT COUNT(*) AS total, SUM(c.has_file) AS have FROM ${table} c
             WHERE c.media_item_id IN (SELECT m.id FROM ${fromClause} WHERE ${where})`
          )
          .get(...params)) as { total: number | string; have: number | string | null };
        childCount = Number(childRow?.total ?? 0);
        childHaveCount = Number(childRow?.have ?? 0);
      }
    }

    // A structural stat like total/childCount above, not scoped by the view's own status/content
    // rating filters — (type === "course" || "adult") is the only case where this is ever nonzero,
    // since legacy_shape is only ever stamped on those two types' rows (see media_items.legacy_shape).
    let legacyCount = 0;
    if (type === "course" || type === "adult") {
      const legacyRow = (await db
        .prepare("SELECT COUNT(*) AS c FROM media_items WHERE type = ? AND legacy_shape IS NOT NULL")
        .get(type)) as { c: number | string };
      legacyCount = Number(legacyRow.c);
    }

    res.json({
      total: Number(totalsRow.total),
      haveCount: Number(totalsRow.have ?? 0),
      missingCount: Number(totalsRow.total) - Number(totalsRow.have ?? 0),
      childCount,
      childHaveCount,
      contentRatings: ratingRows.map((r) => r.rating),
      genres,
      legacyCount,
    });
  })
);

/**
 * Every {id, title} matching the current filters, in title order, with NO row cap — powers the
 * Library page's A-Z jump sidebar, which structurally needs "every matching item" to know which
 * letters actually have content and where each one sits in the sorted list. The main "/" route's
 * `clampLimit()` (max 500) is a deliberate safety cap for the paginated list and is wrong to reuse
 * here: a library over 500 items would silently truncate the jump index to whatever the
 * alphabetically-first 500 items are, permanently graying out every later letter. This route skips
 * the full row shape (poster/overview/external ids/child counts) entirely, so even an uncapped scan
 * stays cheap. Registered before "/:id" for the same reason "/stats" already is.
 */
mediaRouter.get(
  "/title-index",
  asyncHandler(async (req, res) => {
    const { type, tagId, groupId, systemGroupId, status, contentRating, genre, q } = req.query as {
      type?: MediaType;
      tagId?: string;
      groupId?: string;
      systemGroupId?: string;
      status?: string;
      contentRating?: string;
      genre?: string;
      q?: string;
    };
    const allowedTypes = allowedTypesFor(req);
    if (allowedTypes && type && !allowedTypes.includes(type)) {
      res.json({ items: [] });
      return;
    }

    const { where, params, fromClause } = await buildMediaQuery({
      type,
      tagId,
      groupId,
      systemGroupId,
      status,
      contentRating,
      genre,
      allowedTypes,
      maxContentRating: req.auth?.user?.maxContentRating,
      q,
    });
    if (where === null) {
      res.json({ items: [] });
      return;
    }

    const rows = (await db.prepare(`SELECT m.id, m.title FROM ${fromClause} WHERE ${where} ORDER BY m.sort_title ASC`).all(...params)) as {
      id: number;
      title: string;
    }[];
    res.json({ items: rows });
  })
);

function csvEscape(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Minimal RFC 4180 CSV parser (quoted fields, escaped `""`, embedded commas/newlines) — no
 * external dependency needed for the handful of columns this bulk-edit endpoint round-trips. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        inQuotes = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += c;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.length > 1 || r[0] !== "");
}

const CSV_FLAG_VALUES = new Map<string, number>([
  ["1", 1],
  ["true", 1],
  ["yes", 1],
  ["0", 0],
  ["false", 0],
  ["no", 0],
]);

/** GET /api/media/export.csv — a flat CSV of the whole library (or one type), for spreadsheet
 * tracking/archival outside the app. Registered before "/:id" so it isn't shadowed by that route. */
mediaRouter.get(
  "/export.csv",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { type } = req.query as { type?: MediaType };
    const rows = type
      ? ((await db.prepare("SELECT * FROM media_items WHERE type = ? ORDER BY sort_title").all(type)) as any[])
      : ((await db.prepare("SELECT * FROM media_items ORDER BY type, sort_title").all()) as any[]);
    const items = rows.map(mediaItemFromRow);

    const header = ["id", "type", "title", "year", "monitored", "qualityProfileId", "hasFile", "quality", "status", "path"];
    const lines = [header.join(",")];
    for (const item of items) {
      lines.push(
        header
          .map((key) => csvEscape((item as any)[key]))
          .join(",")
      );
    }

    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", `attachment; filename="aonarr-library${type ? `-${type}` : ""}.csv"`);
    res.send(lines.join("\n"));
  })
);

/**
 * POST /api/media/bulk-import.csv — the inverse of export.csv: upload an edited version of that
 * same file to bulk-update `monitored`/`qualityProfileId` across many items at once by `id`.
 * Every other column is ignored (title/type/etc. aren't editable this way, only the two fields
 * that make sense to batch-edit from a spreadsheet). Registered before "/:id" for the same reason
 * export.csv is. Rows with an unrecognized `id` are skipped and counted, not treated as an error
 * for the whole upload.
 */
mediaRouter.post(
  "/bulk-import.csv",
  requireAdmin,
  csvUpload.single("file"),
  asyncHandler(async (req, res) => {
    if (!req.file) throw new HttpError(400, "file is required (multipart form field \"file\")");
    const rows = parseCsv(req.file.buffer.toString("utf-8"));
    if (rows.length === 0) throw new HttpError(400, "CSV file is empty");

    const header = rows[0].map((h) => h.trim());
    const idIdx = header.indexOf("id");
    const monitoredIdx = header.indexOf("monitored");
    const qualityProfileIdx = header.indexOf("qualityProfileId");
    if (idIdx === -1) throw new HttpError(400, 'CSV must have an "id" column');

    let updated = 0;
    let skipped = 0;
    const update = db.prepare("UPDATE media_items SET monitored = COALESCE(?, monitored), quality_profile_id = COALESCE(?, quality_profile_id) WHERE id = ?");
    const qualityProfileIds = new Set(
      ((await db.prepare("SELECT id FROM quality_profiles").all()) as { id: number | string }[]).map((r) => Number(r.id))
    );
    const cell = (row: string[], idx: number) => (idx === -1 ? "" : (row[idx] ?? "").trim());

    for (const row of rows.slice(1)) {
      const id = Number(row[idIdx]);
      // Postgres rejects a fractional or out-of-range value for the INTEGER id outright.
      if (!Number.isInteger(id) || id <= 0 || id > 2147483647 || !(await db.prepare("SELECT id FROM media_items WHERE id = ?").get(id))) {
        skipped++;
        continue;
      }
      // A spreadsheet re-saves 1/0 as TRUE/FALSE; anything unreadable skips the row rather than
      // binding NaN, which SQLite stores as NULL and Postgres rejects outright.
      const monitoredCell = cell(row, monitoredIdx);
      const monitored = monitoredCell === "" ? null : (CSV_FLAG_VALUES.get(monitoredCell.toLowerCase()) ?? NaN);
      const qualityProfileCell = cell(row, qualityProfileIdx);
      const qualityProfileId = qualityProfileCell === "" ? null : Number(qualityProfileCell);
      if (Number.isNaN(monitored) || (qualityProfileId !== null && !qualityProfileIds.has(qualityProfileId))) {
        skipped++;
        continue;
      }
      await update.run(monitored, qualityProfileId, id);
      updated++;
    }

    res.json({ updated, skipped });
  })
);

/**
 * Scans a library type's root folder(s) for files not already tracked and imports them — matches
 * an existing "missing" item by filename-guessed title where possible, else creates a new item
 * outright. Same underlying function the scheduled "Library Scan & Import" job runs for every
 * type; this is the per-library, on-demand version for the button on each Library page.
 *
 * Fire-and-forget rather than awaited: this probes every matched/created file with ffprobe (up to
 * a 30s timeout each — see services/ffprobe.ts), so a library with even a handful of slow or
 * unreadable files can easily take the whole request past any reasonable HTTP/gateway timeout,
 * surfacing as a 504 to the browser even though the scan itself is still working fine in the
 * background. Same pattern services/jobRegistry.ts's runJobNow already uses for exactly this
 * reason — the result is logged (visible on the Logs page) rather than returned in the response.
 */
mediaRouter.post(
  "/scan-import",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const type = req.query.type as string | undefined;
    if (!type || !isValidMediaType(type)) throw new HttpError(400, "A valid type is required");
    if (isBackgroundJobRunning("scan", type)) {
      res.json({ started: false, reason: "already-running" });
      return;
    }
    scanAndImportLibrary(type)
      .then((result) => {
        if (result.unsupported) {
          log.info(`[scan-import] "${type}": ${result.unsupported}`);
        } else {
          logScanResult(type, result);
        }
      })
      .catch((err) => log.warn(`[scan-import] "${type}" failed:`, (err as Error).message));
    res.json({ started: true });
  })
);

/** Re-pulls overview/poster/year for every item of a type from its metadata provider. Same
 * underlying function the scheduled "Library Refresh" job runs for every type; this is the
 * per-library, on-demand version for the button on each Library page. Fire-and-forget for the
 * same reason as scan-import above — one metadata-provider request per item adds up. */
mediaRouter.post(
  "/refresh",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const type = req.query.type as string | undefined;
    if (!type || !isValidMediaType(type)) throw new HttpError(400, "A valid type is required");
    if (isBackgroundJobRunning("refresh", type)) {
      res.json({ started: false, reason: "already-running" });
      return;
    }
    // An optional `mediaItemIds` in the body (the Library page's "selected items" bulk action)
    // narrows this to just those items instead of the whole type.
    const mediaItemIds = Array.isArray(req.body?.mediaItemIds) ? req.body.mediaItemIds.map(Number) : undefined;
    refreshLibraryMetadata(type, undefined, mediaItemIds)
      .then((result) =>
        result.alreadyRunning
          ? log.info(`[refresh] "${type}": already running - skipped`)
          : log.info(`[refresh] "${type}": updated ${result.updated}, failed ${result.failed}, episodes/children added ${result.childrenAdded}`)
      )
      .catch((err) => log.warn(`[refresh] "${type}" failed:`, (err as Error).message));
    res.json({ started: true });
  })
);

/** One-time bulk backfill of matchAdditionalProviders (see services/libraryScan.ts) across every
 * already-imported item of a type — for shows/items added before this feature existed, or that
 * only ever matched one provider. Fire-and-forget for the same reason as scan-import/refresh above
 * (this hits every OTHER configured provider for every item in the type, sequentially). */
mediaRouter.post(
  "/match-providers",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const type = req.query.type as string | undefined;
    if (!type || !isValidMediaType(type)) throw new HttpError(400, "A valid type is required");
    if (isBackgroundJobRunning("matchProviders", type)) {
      res.json({ started: false, reason: "already-running" });
      return;
    }
    // An optional `mediaItemIds` in the body (the Library page's "selected items" bulk action)
    // narrows this to just those items instead of the whole type.
    const mediaItemIds = Array.isArray(req.body?.mediaItemIds) ? req.body.mediaItemIds.map(Number) : undefined;
    matchProvidersForLibrary(type, mediaItemIds)
      .then((result) => log.info(`[match-providers] "${type}": matched ${result.providersMatched} provider(s) across ${result.itemsMatched} item(s)`))
      .catch((err) => log.warn(`[match-providers] "${type}" failed:`, (err as Error).message));
    res.json({ started: true });
  })
);

/** One-time, admin-triggered restructuring of a course/adult library's existing pre-episodic rows
 * (see media_items.legacy_shape) into the real folder-as-show/file-as-episode structure. Unlike
 * scan-import/refresh/match-providers above, this is pure local DB restructuring, not a slow
 * external-API call per item, so it's awaited directly rather than fire-and-forget — the admin
 * clicking the button wants to know it actually finished, and how many rows it touched. */
mediaRouter.post(
  "/convert-to-episodic",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const type = req.query.type as string | undefined;
    if (type !== "course" && type !== "adult") throw new HttpError(400, 'type must be "course" or "adult"');
    const result = await convertLibraryToEpisodic(type);
    res.json(result);
  })
);

/**
 * Rewrites the tags inside every music and audiobook file (MP3, FLAC, M4A/M4B, OGG, Opus) to what AoNarr knows, as Lidarr's
 * "retag" does. It runs as the "Retag Audio Files" job (the Jobs page, the progress widget), one file at a time, and never
 * touches a read-only root folder. The result of the last run is in /retag/status.
 */
mediaRouter.post(
  "/retag",
  requireAdmin,
  asyncHandler(async (_req, res) => {
    const outcome = runJobNow("audioRetag");
    if (outcome === "already-running") {
      res.json({ started: false, reason: "already-running" });
      return;
    }
    if (outcome !== "started") throw new HttpError(503, "Jobs are stopped right now (a restore or shutdown is in progress)");
    res.json({ started: true });
  })
);

/** The write-tags settings in force, whether a library retag is running, and the counts of the last one (this process's). */
mediaRouter.get(
  "/retag/status",
  requireAdmin,
  asyncHandler(async (_req, res) => {
    res.json({ ...getAudioTagSettings(), running: isJobBusy("audioRetag"), formats: TAGGABLE_EXTENSIONS, last: getLastLibraryRetag() });
  })
);

/** Per-item versions of the two buttons above — scoped to just this media item's own folder/title
 * instead of the whole library, same as Radarr/Sonarr's own per-item "Search"/"Refresh" actions.
 * Awaited rather than fire-and-forget: a single item is fast enough not to risk a gateway timeout,
 * and the caller (the media page) wants to know the actual result to show/refresh immediately. */
mediaRouter.post(
  "/:id/scan-import",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const row = (await db.prepare("SELECT id, type FROM media_items WHERE id = ?").get(req.params.id)) as { id: number; type: string } | undefined;
    if (!row) throw new HttpError(404, "Media item not found");
    const result = await scanAndImportOneMediaItem(Number(req.params.id));
    // Same logging the whole-library scan already gets — without this, a per-item Scan & Import
    // that skips every file had nothing in the container logs pointing at why.
    logScanResult(row.type, result);
    res.json(result);
  })
);

/** Retags this music or audiobook title's files; a tracked background job, answers at once (see POST /retag). */
mediaRouter.post(
  "/:id/retag",
  requireAdmin,
  asyncHandler(async (req, res) => {
    res.json(await startTitleRetag(Number(req.params.id)));
  })
);

mediaRouter.post(
  "/:id/refresh",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const row = await db.prepare("SELECT id FROM media_items WHERE id = ?").get(req.params.id);
    if (!row) throw new HttpError(404, "Media item not found");
    const result = await refreshOneMediaItem(Number(req.params.id));
    res.json(result);
  })
);

/** Season-scoped versions of Scan & Import/Refresh, for the season toolbar on a show's page —
 * same underlying functions as the whole-item buttons above, just with a season number threaded
 * through so only that season's files/episodes are touched. */
mediaRouter.post(
  "/:id/season/:seasonNumber/scan-import",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const row = (await db.prepare("SELECT id, type FROM media_items WHERE id = ?").get(req.params.id)) as { id: number; type: string } | undefined;
    if (!row) throw new HttpError(404, "Media item not found");
    const result = await scanAndImportOneMediaItem(Number(req.params.id), undefined, Number(req.params.seasonNumber));
    logScanResult(row.type, result);
    res.json(result);
  })
);

mediaRouter.post(
  "/:id/season/:seasonNumber/refresh",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const row = await db.prepare("SELECT id FROM media_items WHERE id = ?").get(req.params.id);
    if (!row) throw new HttpError(404, "Media item not found");
    const result = await refreshOneMediaItem(Number(req.params.id), Number(req.params.seasonNumber));
    res.json(result);
  })
);

/** Bulk metadata export: a .zip of one file per item, scoped by ?type=. Registered before the
 * "/:id" route below so "export-bulk.zip" isn't swallowed as an :id value. */
mediaRouter.get(
  "/export-bulk.zip",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { type, format } = req.query as { type?: string; format?: string };
    if (!type) throw new HttpError(400, "type is required");
    const fmt = format === "json" ? "json" : format === "plexmatch" ? "plexmatch" : "nfo";

    const rows = (await db.prepare("SELECT * FROM media_items WHERE type = ?").all(type)) as any[];
    const names = uniqueExportNames(rows);
    res.setHeader("Content-Disposition", `attachment; filename="aonarr-${type}-metadata.zip"`);
    res.setHeader("Content-Type", "application/zip");
    await streamZipExport(res, rows, (row, i, poster) => {
      const item = toExportable(row);
      const name = names[i];
      if (fmt === "plexmatch") {
        // Must be named exactly ".plexmatch" inside the item's own folder — never per-title-named
        // like .nfo/.json, since that's not a filename Plex looks for.
        const entries: ZipEntry[] = [[`${name}/.plexmatch`, Buffer.from(buildPlexMatch(item), "utf-8")]];
        if (poster) entries.push([`${name}/poster.jpg`, poster]);
        return entries;
      }
      const body = fmt === "json" ? buildJson(item) : buildNfo(item);
      const entries: ZipEntry[] = [[`${name}.${fmt}`, Buffer.from(body, "utf-8")]];
      if (poster) entries.push([`${name}-poster.jpg`, poster]);
      return entries;
    });
  })
);

/** Calibre-compatible bulk export (.opf per item) — for the book-shaped libraries. Same
 * before-":id" registration note as above. */
mediaRouter.get(
  "/export-calibre.zip",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { type } = req.query as { type?: string };
    if (!type) throw new HttpError(400, "type is required");

    const rows = (await db.prepare("SELECT * FROM media_items WHERE type = ?").all(type)) as any[];
    const names = uniqueExportNames(rows);
    res.setHeader("Content-Disposition", `attachment; filename="aonarr-${type}-calibre.zip"`);
    res.setHeader("Content-Type", "application/zip");
    await streamZipExport(res, rows, (row, i, cover) => {
      const entries: ZipEntry[] = [[`${names[i]}/metadata.opf`, Buffer.from(buildCalibreOpf(toExportable(row)), "utf-8")]];
      if (cover) entries.push([`${names[i]}/cover.jpg`, cover]);
      return entries;
    });
  })
);

type ZipEntry = [name: string, data: Buffer];

// How many items' posters are fetched ahead of the one being written, and how long one may take.
const EXPORT_POSTER_PREFETCH = 8;
const EXPORT_POSTER_TIMEOUT_MS = 15_000;

function fetchExportPoster(row: any): Promise<Buffer | null> {
  return fetchPosterBuffer(row.poster_url, row.local_poster_path, AbortSignal.timeout(EXPORT_POSTER_TIMEOUT_MS)).catch(() => null);
}

/** Writes a bulk export's zip to the response as it goes. Building it in memory first meant one
 * sequential poster fetch per item before a single byte was sent — a few thousand items outlived
 * nginx's 300 s proxy timeout, so the download always failed while the server kept every poster in
 * memory and then compressed them all synchronously. Posters are fetched a few items ahead with a
 * per-poster timeout, and the work stops as soon as the client goes away. */
async function streamZipExport(
  res: import("express").Response,
  rows: any[],
  entriesFor: (row: any, index: number, poster: Buffer | null) => ZipEntry[]
): Promise<void> {
  const zip = new ZipResponseWriter(res);
  const posters: (Promise<Buffer | null> | undefined)[] = [];
  const prefetch = (i: number) => {
    if (i < rows.length) posters[i] = fetchExportPoster(rows[i]);
  };
  for (let i = 0; i < EXPORT_POSTER_PREFETCH; i++) prefetch(i);
  try {
    for (const [i, row] of rows.entries()) {
      const poster = await posters[i];
      posters[i] = undefined;
      prefetch(i + EXPORT_POSTER_PREFETCH);
      for (const [name, data] of entriesFor(row, i, poster ?? null)) await zip.add(name, data);
    }
    await zip.finish();
  } catch (err) {
    if (!res.headersSent) throw err;
    log.warn("[media] bulk export aborted:", (err as Error).message);
    res.destroy();
  }
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC32_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Minimal streaming ZIP writer: STORED entries (posters are already-compressed JPEGs and the
 * sidecars are tiny), UTF-8 names, ZIP64 records only once the entry count or offsets outgrow the
 * classic format. Waits on the socket's backpressure and rejects once the client disconnects. */
class ZipResponseWriter {
  private offset = 0;
  private count = 0;
  private closed = false;
  private wake: (() => void) | null = null;
  private readonly central: Buffer[] = [];
  private readonly dosTime: number;
  private readonly dosDate: number;

  constructor(private readonly res: import("express").Response) {
    const now = new Date();
    this.dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2);
    this.dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    res.on("close", () => {
      this.closed = true;
      this.wake?.();
    });
    res.on("drain", () => this.wake?.());
  }

  private async write(chunk: Buffer): Promise<void> {
    if (this.closed || this.res.destroyed) throw new Error("client disconnected");
    this.offset += chunk.length;
    if (this.res.write(chunk)) return;
    await new Promise<void>((resolve) => {
      this.wake = resolve;
    });
    this.wake = null;
    if (this.closed) throw new Error("client disconnected");
  }

  async add(name: string, data: Buffer): Promise<void> {
    const nameBuf = Buffer.from(name, "utf-8");
    const crc = crc32(data);
    const localOffset = this.offset;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // names are UTF-8
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt16LE(this.dosTime, 10);
    local.writeUInt16LE(this.dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    const offset64 = localOffset >= 0xffffffff;
    const extra = Buffer.alloc(offset64 ? 12 : 0);
    if (offset64) {
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(8, 2);
      extra.writeBigUInt64LE(BigInt(localOffset), 4);
    }
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(offset64 ? 45 : 20, 4);
    entry.writeUInt16LE(offset64 ? 45 : 20, 6);
    entry.writeUInt16LE(0x0800, 8);
    entry.writeUInt16LE(0, 10);
    entry.writeUInt16LE(this.dosTime, 12);
    entry.writeUInt16LE(this.dosDate, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBuf.length, 28);
    entry.writeUInt16LE(extra.length, 30);
    entry.writeUInt32LE(offset64 ? 0xffffffff : localOffset, 42);
    this.central.push(entry, nameBuf, extra);
    this.count++;

    await this.write(Buffer.concat([local, nameBuf, data]));
  }

  async finish(): Promise<void> {
    const cdOffset = this.offset;
    const directory = Buffer.concat(this.central);
    await this.write(directory);
    const cdSize = directory.length;

    const tail: Buffer[] = [];
    if (this.count >= 0xffff || cdOffset >= 0xffffffff || cdSize >= 0xffffffff) {
      const record = Buffer.alloc(56);
      record.writeUInt32LE(0x06064b50, 0);
      record.writeBigUInt64LE(44n, 4);
      record.writeUInt16LE(45, 12);
      record.writeUInt16LE(45, 14);
      record.writeBigUInt64LE(BigInt(this.count), 24);
      record.writeBigUInt64LE(BigInt(this.count), 32);
      record.writeBigUInt64LE(BigInt(cdSize), 40);
      record.writeBigUInt64LE(BigInt(cdOffset), 48);
      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(0x07064b50, 0);
      locator.writeBigUInt64LE(BigInt(this.offset), 8);
      locator.writeUInt32LE(1, 16);
      tail.push(record, locator);
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(Math.min(this.count, 0xffff), 8);
    end.writeUInt16LE(Math.min(this.count, 0xffff), 10);
    end.writeUInt32LE(Math.min(cdSize, 0xffffffff), 12);
    end.writeUInt32LE(Math.min(cdOffset, 0xffffffff), 16);
    tail.push(end);
    await this.write(Buffer.concat(tail));
    this.res.end();
  }
}

mediaRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const row = await db.prepare("SELECT * FROM media_items WHERE id = ?").get(req.params.id);
    if (!row) throw new HttpError(404, "Media item not found");

    const item = mediaItemFromRow(row);
    const allowedTypes = allowedTypesFor(req);
    if (allowedTypes && !allowedTypes.includes(item.type)) {
      throw new HttpError(403, "You don't have access to this library");
    }
    if (req.auth?.user?.maxContentRating && isRatingBlocked(item.contentRating, req.auth.user.maxContentRating)) {
      throw new HttpError(403, "You don't have access to this item");
    }
    // A course/adult row that predates its type's switch to episodic still keeps its children in
    // its old shape's table until "Convert to Episodic" runs for its library.
    const shape = effectiveShape(item);
    let children: unknown[] = [];
    let seasons: unknown[] = [];
    if (shape === "episodic") {
      children = ((await db
        .prepare("SELECT * FROM episodes WHERE media_item_id = ? ORDER BY season_number, episode_number")
        .all(item.id)) as any[]).map(episodeFromRow);
      seasons = ((await db.prepare("SELECT * FROM seasons WHERE media_item_id = ?").all(item.id)) as any[]).map(seasonFromRow);
    } else if (shape === "collection") {
      children = ((await db
        .prepare("SELECT * FROM sub_items WHERE media_item_id = ? ORDER BY release_date")
        .all(item.id)) as any[]).map(subItemFromRow);
    }

    res.json({ ...item, children, seasons, tags: await getTagsForMediaItem(item.id) });
  })
);

function toExportable(row: any): ExportableItem {
  let externalIds: Record<string, string> = {};
  try {
    externalIds = row.external_ids ? JSON.parse(row.external_ids) : {};
  } catch {
    // malformed external_ids on an old row — export without ids rather than fail the whole export
  }
  return {
    type: row.type,
    title: row.title,
    year: row.year,
    overview: row.overview,
    posterUrl: row.poster_url,
    externalIds,
  };
}

/** One zip entry base name per row for the bulk exports. Two entries of the same name overwrite
 * each other on extraction, so same-titled items ("Dune" 1984 and 2021) used to collapse into one
 * sidecar/poster: a shared title gets its year, and a still-shared name gets the id.
 * Compared case-insensitively since the zip is usually extracted onto a case-insensitive disk. */
function uniqueExportNames(rows: any[]): string[] {
  const titleCounts = new Map<string, number>();
  for (const row of rows) {
    const key = safeFileName(row.title).toLowerCase();
    titleCounts.set(key, (titleCounts.get(key) ?? 0) + 1);
  }
  const used = new Set<string>();
  return rows.map((row) => {
    const base = safeFileName(row.title);
    let name = (titleCounts.get(base.toLowerCase()) ?? 0) > 1 && row.year ? `${base} (${row.year})` : base;
    if (used.has(name.toLowerCase())) name = `${name} [${row.id}]`;
    used.add(name.toLowerCase());
    return name;
  });
}

/** Individual metadata export — ?format=nfo (default, Kodi/Jellyfin/Emby-compatible sidecar,
 * round-trips through Add Media's "Load NFO"), ?format=json, or ?format=plexmatch (Plex's own
 * match-override file; unlike the other two, it must be renamed to exactly ".plexmatch" and
 * placed directly in the item's own folder for Plex to pick it up — the download itself is still
 * a single file since there's no other way to hand back one file over HTTP). */
mediaRouter.get(
  "/:id/export",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const row = await db.prepare("SELECT * FROM media_items WHERE id = ?").get(req.params.id);
    if (!row) throw new HttpError(404, "Media item not found");
    const item = toExportable(row);
    const format = req.query.format === "json" ? "json" : req.query.format === "plexmatch" ? "plexmatch" : "nfo";
    const body = format === "json" ? buildJson(item) : format === "plexmatch" ? buildPlexMatch(item) : buildNfo(item);
    const filename = format === "plexmatch" ? ".plexmatch" : `${safeFileName(item.title)}.${format}`;
    // res.attachment adds an RFC 5987 filename* — a raw non-Latin-1 title (a CJK artist name) in a
    // plain filename="..." makes setHeader throw ERR_INVALID_CHAR.
    res.attachment(filename);
    res.setHeader("Content-Type", format === "json" ? "application/json" : "text/plain");
    res.send(body);
  })
);

/** Cast list (movies/series only, needs a TMDB id) for the media detail page's Cast section. */
mediaRouter.get(
  "/:id/cast",
  asyncHandler(async (req, res) => {
    const row = await db.prepare("SELECT * FROM media_items WHERE id = ?").get(req.params.id);
    if (!row) throw new HttpError(404, "Media item not found");
    const item = mediaItemFromRow(row);
    const allowedTypes = allowedTypesFor(req);
    if (allowedTypes && !allowedTypes.includes(item.type)) {
      throw new HttpError(403, "You don't have access to this library");
    }
    if (req.auth?.user?.maxContentRating && isRatingBlocked(item.contentRating, req.auth.user.maxContentRating)) {
      throw new HttpError(403, "You don't have access to this item");
    }

    const externalIds = item.externalIds ? JSON.parse(item.externalIds) : {};
    try {
      const cast = await fetchCastFor(item.type, externalIds);
      res.json(cast);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
  })
);

/** Alternate titles (movies/series only, needs a TMDB id) for the media detail page — Radarr-style. */
mediaRouter.get(
  "/:id/alternate-titles",
  asyncHandler(async (req, res) => {
    const row = await db.prepare("SELECT * FROM media_items WHERE id = ?").get(req.params.id);
    if (!row) throw new HttpError(404, "Media item not found");
    const item = mediaItemFromRow(row);
    const allowedTypes = allowedTypesFor(req);
    if (allowedTypes && !allowedTypes.includes(item.type)) {
      throw new HttpError(403, "You don't have access to this library");
    }
    if (req.auth?.user?.maxContentRating && isRatingBlocked(item.contentRating, req.auth.user.maxContentRating)) {
      throw new HttpError(403, "You don't have access to this item");
    }

    const externalIds = item.externalIds ? JSON.parse(item.externalIds) : {};
    try {
      const titles = await fetchAlternateTitlesFor(item.type, externalIds);
      res.json(titles);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
  })
);

/** The titles the identity gate accepts for this item besides its own (services/releaseAliases.ts):
 * provider alternate titles, the title it was scanned in under before a rematch, and the admin's. */
mediaRouter.get(
  "/:id/aliases",
  asyncHandler(async (req, res) => {
    const row = await db.prepare("SELECT id FROM media_items WHERE id = ?").get(req.params.id);
    if (!row) throw new HttpError(404, "Media item not found");
    res.json(await aliasRowsFor(Number(req.params.id)));
  })
);

/** Adds a title the admin knows releases use for this item (Sonarr's scene mapping / Radarr's
 * alternative title). Body: { title }. Returns the item's alias rows. */
mediaRouter.post(
  "/:id/aliases",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const row = (await db.prepare("SELECT id, title FROM media_items WHERE id = ?").get(req.params.id)) as { id: number; title: string } | undefined;
    if (!row) throw new HttpError(404, "Media item not found");
    const title = typeof req.body?.title === "string" ? req.body.title.trim() : "";
    if (!title) throw new HttpError(400, "title is required");
    const added = await storeAliases(row.id, [title], "user");
    if (added > 0) {
      // A name releases use makes the item findable: its searches start over.
      await resetSearchBackoff(row.id);
      const actor = auditActor(req);
      logAuditEvent(actor.userId, actor.username, "media_alias_added", `"${row.title}" ← "${title}"`);
    }
    res.status(201).json(await aliasRowsFor(row.id));
  })
);

mediaRouter.delete(
  "/:id/aliases/:aliasId",
  requireAdmin,
  asyncHandler(async (req, res) => {
    if (!(await deleteAlias(Number(req.params.id), Number(req.params.aliasId)))) throw new HttpError(404, "Alias not found");
    await resetSearchBackoff(Number(req.params.id));
    res.status(204).send();
  })
);

/** IMDb/Rotten Tomatoes/Metacritic scores via OMDb (needs an IMDb id and an OMDb API key
 * configured) — alongside the item's own TMDB vote average, Radarr-style. */
mediaRouter.get(
  "/:id/ratings",
  asyncHandler(async (req, res) => {
    const row = await db.prepare("SELECT * FROM media_items WHERE id = ?").get(req.params.id);
    if (!row) throw new HttpError(404, "Media item not found");
    const item = mediaItemFromRow(row);
    const allowedTypes = allowedTypesFor(req);
    if (allowedTypes && !allowedTypes.includes(item.type)) {
      throw new HttpError(403, "You don't have access to this library");
    }
    if (req.auth?.user?.maxContentRating && isRatingBlocked(item.contentRating, req.auth.user.maxContentRating)) {
      throw new HttpError(403, "You don't have access to this item");
    }

    const externalIds = item.externalIds ? JSON.parse(item.externalIds) : {};
    if (!externalIds.imdb) {
      res.json({ imdbRating: null, rottenTomatoesScore: null, metacriticScore: null });
      return;
    }
    try {
      const ratings = await fetchOmdbRatings(externalIds.imdb);
      res.json(ratings);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
  })
);

/**
 * A movie's TMDB franchise/collection (e.g. "The Lord of the Rings Collection"), if it belongs to
 * one, with each part cross-referenced against the library by TMDB id so the detail page can show
 * "already have it" vs offer a one-click add — the same add path Recommendations already uses.
 */
mediaRouter.get(
  "/:id/collection",
  asyncHandler(async (req, res) => {
    const row = await db.prepare("SELECT * FROM media_items WHERE id = ?").get(req.params.id);
    if (!row) throw new HttpError(404, "Media item not found");
    const item = mediaItemFromRow(row);
    const allowedTypes = allowedTypesFor(req);
    if (allowedTypes && !allowedTypes.includes(item.type)) {
      throw new HttpError(403, "You don't have access to this library");
    }
    if (req.auth?.user?.maxContentRating && isRatingBlocked(item.contentRating, req.auth.user.maxContentRating)) {
      throw new HttpError(403, "You don't have access to this item");
    }
    if (item.type !== "movie") throw new HttpError(400, "Collections are only available for movies");

    const externalIds = item.externalIds ? JSON.parse(item.externalIds) : {};
    let collection;
    try {
      collection = await fetchTmdbCollectionFor(externalIds);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    if (!collection) {
      res.json(null);
      return;
    }

    // Same shared, cached index discover.ts/people.ts use — a per-request full movie-table scan
    // + JSON.parse here fired on every single movie detail page that belongs to a collection.
    const maxContentRating = req.auth?.user?.maxContentRating ?? null;
    const tmdbIndex = await getTmdbLibraryIndex();
    const byTmdbId = new Map<string, number>();
    for (const [key, entry] of tmdbIndex) {
      if (entry.type !== "movie") continue;
      // Same gate as discover.ts/people.ts: a part above the viewer's rating cap must not come back
      // with its library id, which reveals an item that account can't open.
      if (maxContentRating && isRatingBlocked(entry.contentRating, maxContentRating)) continue;
      byTmdbId.set(key.slice("movie:".length), entry.mediaItemId);
    }

    res.json({
      ...collection,
      parts: collection.parts.map((p) => ({
        ...p,
        libraryItemId: byTmdbId.get(String(p.tmdbId)) ?? null,
      })),
    });
  })
);

/** Trailer link (movies/series/anime, needs a TMDB id and API key configured) for the media
 * detail page. Returns { url: null } rather than 404 when unavailable, since "no trailer" is a
 * normal outcome, not an error. */
mediaRouter.get(
  "/:id/trailer",
  asyncHandler(async (req, res) => {
    const row = await db.prepare("SELECT * FROM media_items WHERE id = ?").get(req.params.id);
    if (!row) throw new HttpError(404, "Media item not found");
    const item = mediaItemFromRow(row);
    const allowedTypes = allowedTypesFor(req);
    if (allowedTypes && !allowedTypes.includes(item.type)) {
      throw new HttpError(403, "You don't have access to this library");
    }
    if (req.auth?.user?.maxContentRating && isRatingBlocked(item.contentRating, req.auth.user.maxContentRating)) {
      throw new HttpError(403, "You don't have access to this item");
    }

    const externalIds = item.externalIds ? JSON.parse(item.externalIds) : {};
    const url = await fetchTrailerFor(item.type, externalIds).catch(() => null);
    res.json({ url });
  })
);

/** Radarr/Sonarr-style per-item History tab — every grab/import/failure event recorded against
 * this media item, newest first. Reuses the same `history` table the global Activity feed reads
 * from (routes/activity.ts's GET /history), just scoped to one item instead of the whole library. */
mediaRouter.get(
  "/:id/history",
  asyncHandler(async (req, res) => {
    const row = (await db.prepare("SELECT type, content_rating FROM media_items WHERE id = ?").get(req.params.id)) as
      | { type: string; content_rating: string | null }
      | undefined;
    if (!row) throw new HttpError(404, "Media item not found");
    const allowedTypes = allowedTypesFor(req);
    if (allowedTypes && !allowedTypes.includes(row.type)) {
      throw new HttpError(403, "You don't have access to this library");
    }
    if (req.auth?.user?.maxContentRating && isRatingBlocked(row.content_rating, req.auth.user.maxContentRating)) {
      throw new HttpError(403, "You don't have access to this item");
    }
    const rows = await db
      .prepare("SELECT * FROM history WHERE media_item_id = ? ORDER BY created_at DESC LIMIT 200")
      .all(req.params.id);
    const events = rows.map(historyEventFromRow);
    res.json(req.auth?.isAdmin ? events : events.map((e) => ({ ...e, data: redactHistoryData(e.data) })));
  })
);

/** Facts of a download or a file that only the admin needs: where it was on the server, which client and indexer, and the library paths of a rename. */
const HOUSEHOLD_HIDDEN_HISTORY_KEYS = new Set(["sourcePath", "downloadId", "clientId", "indexerId", "from", "to", "path"]);

/** A 'grabbed' event's data is the whole release object, whose downloadUrl carries the indexer's
 * API key (Newznab/Prowlarr ?apikey=, Jackett's jackett_apikey=) or a private tracker's passkey —
 * fine for the admin-only Activity page, but this per-item route is also open to household
 * accounts, so every URL-ish field is dropped for them. Unparseable data is dropped outright
 * rather than passed through unchecked. */
export function redactHistoryData(data: string | null): string | null {
  if (!data) return data;
  const isUrl = (v: unknown) => typeof v === "string" && /^(https?|magnet|ftp):/i.test(v);
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.filter((v) => !isUrl(v)).map(strip);
    if (!value || typeof value !== "object") return value;
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      // URLs and keys of the release, and where it came from or went on the server's disks, are for the admin.
      if (/url|link|magnet|guid/i.test(key) || isUrl(v) || HOUSEHOLD_HIDDEN_HISTORY_KEYS.has(key)) continue;
      out[key] = strip(v);
    }
    return out;
  };
  try {
    const parsed: unknown = JSON.parse(data);
    return isUrl(parsed) ? null : JSON.stringify(strip(parsed));
  } catch {
    return null;
  }
}

/** Why a flagged file was left where it is; null when it was recycled or queued as asked. */
const CORRUPT_ACTION_MESSAGES: Record<CorruptAction, string | null> = {
  recycled: null,
  queued: null,
  unavailable: "The file's storage is offline — nothing was moved",
  stale: "The file changed since it was checked — nothing was moved",
  failed: "Couldn't move the file to the recycle bin — it was left as is",
};

/** On-demand corrupt-file check for a "single" shape item (movie/rom/adult) — the full library
 * scan lives in the scheduled Corrupt Media Check job; this is for checking just this one item
 * right now instead of waiting for the next scheduled run. */
mediaRouter.post(
  "/:id/check-corrupt",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const row = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(req.params.id)) as any;
    if (!row) throw new HttpError(404, "Media item not found");
    if (!row.has_file || !row.path) {
      res.json({ corrupt: false, checked: false, reason: "No file on record for this item" });
      return;
    }

    if (!isProbeableFile(row.path)) {
      res.json({ corrupt: false, checked: false, reason: "This file type isn't something ffprobe can validate" });
      return;
    }

    const reason = await corruptReason(row.path, row.type);
    if (reason === null) {
      res.json({ corrupt: false, checked: true });
      return;
    }

    // Same detection/handling the scheduled Corrupt Media Check job uses — including honoring
    // "Hold for review" if the admin has it on, rather than always recycling immediately.
    const action = await handleCorrupt("media_items", row.id, row.path, row.type, row.title, row.id, reason);
    res.json({ corrupt: true, checked: true, action, queuedForReview: action === "queued", reason, message: CORRUPT_ACTION_MESSAGES[action] });
  })
);

/**
 * Pulls a second (or third...) opinion from another configured metadata provider for this item's
 * type, without touching the item's primary title/overview/poster — stored separately in
 * extra_metadata keyed by provider so the admin can compare sources before deciding (via the
 * ordinary PATCH endpoint) whether to promote one's overview/poster to primary. Matches by title
 * search rather than a shared external id, since providers rarely share id schemes.
 *
 * `query` in the body overrides the auto-built "title year" search text — some providers' own
 * search doesn't handle an "&", an apostrophe, or other punctuation in the title well, so the
 * admin can retype it as whatever text that provider's search actually resolves correctly. Only
 * changes what's sent to the provider; the verification below still checks a hit against this
 * item's own recorded title/year, same as an unedited query would.
 *
 * When the hit is verifiably this item (title and year, an exact year first — or the item's own
 * id, for a provider it already has one at), an
 * episodic item ALSO gets any Season 0 special the fetched provider lists that it doesn't have yet
 * (e.g. TVDB/TVMaze's specials for a show whose primary match is TMDB, which excludes them), added
 * unmonitored via the same non-destructive mergeEpisodesIntoItem, and the found provider id is
 * folded into external_ids (never overwriting one the item already has) — the same benefit a later
 * duplicate check gets from the automatic all-providers match on import. Neither happens for an
 * AniList-numbered anime, whose numbering the other providers don't share.
 */
mediaRouter.post(
  "/:id/metadata/fetch",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const row = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(req.params.id)) as any;
    if (!row) throw new HttpError(404, "Media item not found");
    if (isPlaceholderParent(row)) {
      throw new HttpError(400, `"${row.title}" only holds files AoNarr couldn't identify — there's nothing to look up for it at a metadata provider`);
    }
    const item = mediaItemFromRow(row);

    const provider = req.body?.provider;
    if (!provider) throw new HttpError(400, "provider is required");
    const typeConfig = getMediaTypeConfig(item.type);
    if (!typeConfig.metadataProviders.includes(provider)) {
      throw new HttpError(400, `"${provider}" is not a metadata provider for "${item.type}"`);
    }

    // The title+year default fails on some providers for a title with an "&", an apostrophe, or
    // other punctuation their own search doesn't handle well — the admin can override it with
    // whatever query text actually finds the right result there instead of being stuck with this
    // one auto-built guess.
    const customQuery = typeof req.body?.query === "string" ? req.body.query.trim() : "";
    const query = customQuery || (item.year ? `${item.title} ${item.year}` : item.title);
    const results = await searchMetadata(item.type, query, provider);
    if (results.length === 0) throw new HttpError(404, `No "${provider}" result found for "${item.title}"`);

    // mediaItemFromRow leaves externalIds as the raw JSON string (unlike extraMetadata, which it
    // already parses) — spreading it directly would fan a string out into one object key per
    // character instead of parsing it.
    const externalIds: Record<string, string> = item.externalIds ? JSON.parse(item.externalIds) : {};

    // The same safeguards matchAdditionalProviders applies. A fuzzy search's top hit can be another
    // show (a remake, a spin-off), and AniList numbers every cour as season 1 — merging such a
    // hit's id (which then outranks anilist on every Refresh) or its full episode list queued
    // another show's seasons as wanted. An unverified top hit is still staged for side-by-side
    // review, which only changes the item when an admin applies a field from it.
    // A same-titled show a year apart ("Queer as Folk" UK 1999 vs US 2000) passes the title/year
    // check, so an exact-year hit wins over an earlier ±1 one. matchAdditionalProviders never asks
    // a provider the item already has an id at, but this route can: such an item is verified by
    // that id alone.
    const itemYear = item.year != null ? Number(item.year) : null;
    const ownProviderId = externalIds[provider];
    const verified = ownProviderId
      ? results.find((r) => r.externalIds?.[provider] != null && String(r.externalIds[provider]) === String(ownProviderId))
      : pickVerifiedProviderHit(results, item.title, itemYear);
    const best = verified ?? results[0];
    const shape = effectiveShape(item);
    const anilistNumbered =
      shape === "episodic" && !!externalIds.anilist && !["tmdb", "tvdb", "tvmaze", "trakt"].some((p) => externalIds[p]);

    const newIds: Record<string, string> = {};
    let episodes: MetadataEpisode[] = [];
    if (verified && !anilistNumbered) {
      for (const [key, value] of Object.entries(verified.externalIds ?? {})) {
        if (!externalIds[key]) newIds[key] = value;
      }
      const providerId = verified.externalIds?.[provider];
      if (shape === "episodic" && providerId) {
        episodes = await fetchSeriesEpisodesForProvider(provider, providerId).catch(() => []);
      }
    }

    const current = (await db.prepare("SELECT extra_metadata FROM media_items WHERE id = ?").get(req.params.id)) as
      | { extra_metadata: string | null }
      | undefined;
    if (!current) throw new HttpError(404, "Media item not found");
    const storedExtra: Record<string, any> = (current.extra_metadata ? JSON.parse(current.extra_metadata) : null) ?? {};
    // Same key matchAdditionalProviders records its merged ids under. Refresh picks the provider it
    // looks the item and its episodes/books up from by which ids are present, TMDB/Open Library
    // first, so an unrecorded merged-in id moved a TVDB show onto TMDB's numbering (or a Google
    // Books author onto Open Library's list). Without a record, the merged ids are inferred from
    // the staged provider results — read before this result replaces one, and written out every
    // time, since this result can be for the item's own provider and would then pass for a merge.
    const mergedBefore = mergedProviderIds(externalIds, storedExtra);
    const extra: Record<string, any> = { ...storedExtra, [provider]: best };
    extra[ADDITIONAL_PROVIDER_IDS_KEY] = { ...mergedBefore, ...newIds };
    // The provider round-trips above are slow and rate-limited: a Different Match made meanwhile
    // must not get the old match's ids written back over it, or the old show's specials merged in.
    const write = await db
      .prepare("UPDATE media_items SET extra_metadata = ?, external_ids = ? WHERE id = ? AND COALESCE(external_ids, '') = ?")
      .run(JSON.stringify(extra), JSON.stringify({ ...externalIds, ...newIds }), req.params.id, row.external_ids ?? "");
    if (write.changes === 0) {
      throw new HttpError(409, `"${item.title}" was changed while fetching from "${provider}" — try again`);
    }

    // Only the specials the primary provider leaves out, unmonitored like Sonarr's own specials,
    // so the fetch never queues anything as wanted.
    const episodesAdded = episodes.length > 0 ? await mergeEpisodesIntoItem(Number(req.params.id), episodes, 0, false) : 0;

    const updated = await db.prepare("SELECT * FROM media_items WHERE id = ?").get(req.params.id);
    res.json({ ...mediaItemFromRow(updated), episodesAdded });
  })
);

mediaRouter.post(
  "/:id/tags",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const tagId = req.body?.tagId;
    if (!tagId) throw new HttpError(400, "tagId is required");
    const insertSql =
      db.dialect === "postgres"
        ? "INSERT INTO media_item_tags (media_item_id, tag_id) VALUES (?, ?) ON CONFLICT DO NOTHING"
        : "INSERT OR IGNORE INTO media_item_tags (media_item_id, tag_id) VALUES (?, ?)";
    await db.prepare(insertSql).run(req.params.id, tagId);
    await releaseAutoOwnership([req.params.id], tagId);
    res.status(201).json(await getTagsForMediaItem(Number(req.params.id)));
  })
);

mediaRouter.delete(
  "/:id/tags/:tagId",
  requireAdmin,
  asyncHandler(async (req, res) => {
    await db.prepare("DELETE FROM media_item_tags WHERE media_item_id = ? AND tag_id = ?").run(
      req.params.id,
      req.params.tagId
    );
    await releaseAutoOwnership([req.params.id], req.params.tagId);
    res.status(204).send();
  })
);

/** A provider poster/backdrop that a browser can't load directly (ScreenScraper's, which needs the
 * admin's credentials) as the local-artwork proxy's url/path/token; null to store the value as-is. */
function proxiedProviderArtwork(value: unknown): { url: string; localPath: string; token: string } | null {
  return typeof value === "string" ? proxyScreenscraperArtwork(value) : null;
}

mediaRouter.post(
  "/",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const b = req.body ?? {};
    if (!b.type || !b.title) throw new HttpError(400, "type and title are required");
    if (!isValidMediaType(b.type)) throw new HttpError(400, `Unknown media type "${b.type}"`);

    if (!b.confirmDuplicate) {
      const duplicates = await findPossibleDuplicates(b.type, b.title, b.year ?? null, b.externalIds);
      if (duplicates.length > 0) {
        res.status(409).json({ duplicates });
        return;
      }
    }

    const rootFolderId = b.rootFolderId ?? (await autoSelectRootFolderId(b.type));
    // Checked before the title is inserted: a refused request must not leave a half-added title behind.
    let requestedTags: string | null;
    try {
      requestedTags = (await checkedTagIdsColumn(b.tagIds)) ?? null;
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    const poster = proxiedProviderArtwork(b.posterUrl);
    const backdrop = proxiedProviderArtwork(b.backdropUrl);
    const result = await db
      .prepare(
        `INSERT INTO media_items
         (type, title, sort_title, year, overview, poster_url, local_poster_path, local_poster_token, external_ids, path, root_folder_id, quality_profile_id, monitored, status, group_id, release_date, minimum_availability, series_type, backdrop_url, local_backdrop_path, local_backdrop_token, rating, runtime_minutes, studio, content_rating)
         VALUES (@type, @title, @sortTitle, @year, @overview, @posterUrl, @localPosterPath, @localPosterToken, @externalIds, @path, @rootFolderId, @qualityProfileId, @monitored, @status, @groupId, @releaseDate, @minimumAvailability, @seriesType, @backdropUrl, @localBackdropPath, @localBackdropToken, @rating, @runtimeMinutes, @studio, @contentRating)`
      )
      .run({
        type: b.type,
        title: b.title,
        sortTitle: (b.sortTitle ?? b.title).toLowerCase(),
        year: b.year ?? null,
        overview: b.overview ?? null,
        posterUrl: poster?.url ?? b.posterUrl ?? null,
        localPosterPath: poster?.localPath ?? null,
        localPosterToken: poster?.token ?? null,
        externalIds: b.externalIds ? JSON.stringify(b.externalIds) : null,
        path: b.path ?? null,
        rootFolderId,
        qualityProfileId: b.qualityProfileId ?? null,
        // better-sqlite3 (like Postgres) rejects binding a raw JS boolean — coerce to 1/0, while
        // keeping the original ?? 1 default for null/undefined intact.
        monitored: (b.monitored ?? 1) ? 1 : 0,
        status: b.status ?? "unknown",
        groupId: b.groupId ?? null,
        releaseDate: b.releaseDate ?? null,
        minimumAvailability: b.minimumAvailability ?? getSetting("defaultMinimumAvailability") ?? "announced",
        seriesType: b.seriesType ?? null,
        backdropUrl: backdrop?.url ?? b.backdropUrl ?? null,
        localBackdropPath: backdrop?.localPath ?? null,
        localBackdropToken: backdrop?.token ?? null,
        rating: b.rating ?? null,
        runtimeMinutes: b.runtimeMinutes ?? null,
        studio: b.studio ?? null,
        contentRating: b.contentRating ?? null,
      });

    // The tags the request names, then the root folder's default tags and quality profile for what it left empty.
    if (requestedTags) await addTagsToItem(result.lastInsertRowid, JSON.parse(requestedTags));
    await applyRootFolderDefaults(result.lastInsertRowid);
    await evaluateRulesForItem(result.lastInsertRowid);
    notifyAdded(String(b.title), String(b.type), { mediaItemId: Number(result.lastInsertRowid) }).catch(() => undefined);
    const row = await db.prepare("SELECT * FROM media_items WHERE id = ?").get(result.lastInsertRowid);
    await syncPrimaryTitle(Number(result.lastInsertRowid));
    // Provider alternate titles, best effort in the background (no TMDB key or id: none stored).
    refreshProviderAliases(Number(result.lastInsertRowid)).catch(() => undefined);
    const actor = auditActor(req);
    logAuditEvent(actor.userId, actor.username, "media_added", `${b.title} (${b.type})`);
    log.info(`[media] added "${b.title}"${b.year ? ` (${b.year})` : ""} to the library (${b.type})`);
    queueScanAfterAdd(result.lastInsertRowid);
    res.status(201).json(mediaItemFromRow(row));
  })
);

/**
 * Bulk "Rename Files" — retroactively re-renames every already-imported file whose naming
 * template has changed since it was imported, across the whole library or one type at a time.
 * Optional `?type=` scopes it; omitting it runs across everything. An optional `mediaItemIds` in
 * the body (the Library page's "selected items" bulk action) narrows it further to just those
 * items — see renameLibraryFiles. Progress shows live in the Background Jobs widget for any
 * non-preview run; a run already in progress for the same scope is rejected rather than starting
 * a second, overlapping one that could race the first over the same files.
 */
mediaRouter.post(
  "/rename-files",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const type = typeof req.query.type === "string" ? (req.query.type as MediaType) : undefined;
    if (type && !isValidMediaType(type)) throw new HttpError(400, `Unknown media type "${type}"`);
    const preview = req.query.preview === "1";
    const mediaItemIds = Array.isArray(req.body?.mediaItemIds) ? req.body.mediaItemIds.map(Number) : undefined;
    if (!preview && isOrganizeRunning(type)) {
      throw new HttpError(409, "An Organize & Rename run is already in progress for this library — wait for it to finish.");
    }
    const result = await renameLibraryFiles(type, preview, mediaItemIds);
    res.json(result);
  })
);

/** Per-item version of the bulk rename above, for the "Organize & Rename" button on a single
 * media page — scoped to just this item's own file(s) instead of a whole library. `?preview=1`
 * computes and returns the same from/to paths without touching the filesystem/database, for the
 * Radarr-style rename-preview confirmation dialog. */
mediaRouter.post(
  "/:id/rename-files",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const row = await db.prepare("SELECT id FROM media_items WHERE id = ?").get(req.params.id);
    if (!row) throw new HttpError(404, "Media item not found");
    const result = await renameOneMediaItem(Number(req.params.id), undefined, req.query.preview === "1");
    res.json(result);
  })
);

/** Season-scoped version, for the season toolbar's "Organize & Rename" button. */
mediaRouter.post(
  "/:id/season/:seasonNumber/rename-files",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const row = await db.prepare("SELECT id FROM media_items WHERE id = ?").get(req.params.id);
    if (!row) throw new HttpError(404, "Media item not found");
    const result = await renameOneMediaItem(Number(req.params.id), Number(req.params.seasonNumber), req.query.preview === "1");
    res.json(result);
  })
);

/** Rewrites an item's "<basename>.nfo" after a metadata edit or rematch — only when the admin opted
 * into AoNarr-written NFOs, and never over one another tool wrote: a tinyMediaManager/Kodi/Radarr
 * NFO's cast, genres, ratings and fileinfo were replaced by AoNarr's six-field stub with no backup.
 * A new "<basename>.nfo" isn't created beside such a movie.nfo either, since it would shadow it for
 * Kodi and for AoNarr's own Refresh (findMovieSidecar prefers the basename one). */
function refreshNfoSidecar(row: any, externalIds: Record<string, string>): void {
  if (getSetting("writeNfoOnImport") !== "1" || !row.path) return;
  const dir = path.dirname(row.path);
  const own = path.join(dir, `${path.basename(row.path, path.extname(row.path))}.nfo`);
  for (const candidate of [own, path.join(dir, "movie.nfo")]) {
    let content: string;
    try {
      content = fs.readFileSync(candidate, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      return;
    }
    if (!isAonarrShapedNfo(content)) return;
    if (candidate === own) break;
  }
  writeNfoSidecar(row.path, { type: row.type, title: row.title, year: row.year, overview: row.overview, posterUrl: row.poster_url, externalIds });
}

/** Writes the NFO and picture files that are switched on under Settings, Metadata Files, for a title that already has files. */
mediaRouter.post(
  "/:id/write-metadata-files",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const itemId = Number(req.params.id);
    if (!Number.isInteger(itemId) || !(await db.prepare("SELECT id FROM media_items WHERE id = ?").get(itemId))) throw new HttpError(404, "Media item not found");
    const report = await writeMetadataFilesForItem(itemId);
    if (report.code === "not-enabled") throw new HttpError(400, report.reason ?? "No metadata files are switched on");
    if (report.code === "busy") throw new HttpError(409, report.reason ?? "This title is busy");
    const actor = auditActor(req);
    logAuditEvent(actor.userId, actor.username, "media_metadata_files", `"${report.title}": ${report.written} written, ${report.skipped} skipped, ${report.failed} failed`);
    log.info(`[metadataFiles] "${report.title}": ${report.written} file(s) written, ${report.skipped} already there, ${report.failed} failed${report.reason ? ` (${report.reason})` : ""}`);
    res.json(report);
  })
);

mediaRouter.patch(
  "/:id",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const existing = await db.prepare("SELECT * FROM media_items WHERE id = ?").get(req.params.id);
    if (!existing) throw new HttpError(404, "Media item not found");

    const b = req.body ?? {};
    if (b.contentRating !== undefined && b.contentRating !== null && !CONTENT_RATING_ORDER.includes(b.contentRating)) {
      throw new HttpError(400, `Unknown content rating "${b.contentRating}"`);
    }
    if (b.monitorNewItems !== undefined && b.monitorNewItems !== null && !isNewItemMode(b.monitorNewItems)) {
      throw new HttpError(400, "monitorNewItems must be all, none or new");
    }
    if (b.metadataProfileId != null && !(await db.prepare("SELECT 1 AS ok FROM metadata_profiles WHERE id = ?").get(Number(b.metadataProfileId)))) {
      throw new HttpError(400, "Metadata profile not found");
    }
    // With moveFiles the title's root folder changes when its files have moved (a tracked background job, below), so a
    // bad destination is refused before anything else in this request is saved.
    const movesFiles = !!b.moveFiles && b.rootFolderId !== undefined && Number(b.rootFolderId) !== Number((existing as any).root_folder_id);
    if (movesFiles) {
      await checkTitleMove(Number(req.params.id), Number(b.rootFolderId));
      // Refused here, before any column below is saved, so a refused move never leaves the edit half applied.
      if (isTitleMoving(Number(req.params.id))) throw new HttpError(409, `"${(existing as any).title}" is already being moved`);
    }
    // The record of which external ids were merged in from other providers is written only by the
    // server, often in the background after the page loaded. Taken from a client's copy, it was lost
    // and those ids then counted as the item's own, moving it onto another provider's numbering on
    // the next Refresh. An older item has no record, only the staged provider results it is
    // inferred from — which Apply Merge drops — so the inferred ids are written out as the record.
    let extraMetadataJson: string | undefined;
    if (b.extraMetadata !== undefined) {
      const next: Record<string, unknown> =
        b.extraMetadata && typeof b.extraMetadata === "object" && !Array.isArray(b.extraMetadata) ? { ...b.extraMetadata } : {};
      delete next[ADDITIONAL_PROVIDER_IDS_KEY];
      const storedExtra: Record<string, any> = mediaItemFromRow(existing).extraMetadata ?? {};
      let storedIds: Record<string, string> = {};
      try {
        storedIds = JSON.parse((existing as any).external_ids || "{}") ?? {};
      } catch {
        // malformed external_ids on an old row — nothing to infer merged ids from
      }
      const merged = mergedProviderIds(storedIds, storedExtra);
      if (storedExtra[ADDITIONAL_PROVIDER_IDS_KEY] || Object.keys(merged).length > 0) next[ADDITIONAL_PROVIDER_IDS_KEY] = merged;
      extraMetadataJson = JSON.stringify(next);
    }
    const poster = proxiedProviderArtwork(b.posterUrl);
    const backdrop = proxiedProviderArtwork(b.backdropUrl);
    // A different poster/backdrop replaces any local or proxied one, whose path exports read
    // ahead of the URL. The current URL echoed back (Apply Merge keeping "current") keeps it.
    const posterReplaced = b.posterUrl !== undefined && b.posterUrl !== (existing as any).poster_url;
    const backdropReplaced = b.backdropUrl !== undefined && b.backdropUrl !== (existing as any).backdrop_url;
    const fields: Record<string, unknown> = {
      title: b.title,
      sort_title: b.title !== undefined ? String(b.title).toLowerCase() : undefined,
      year: b.year,
      overview: b.overview,
      poster_url: poster?.url ?? b.posterUrl,
      local_poster_path: poster ? poster.localPath : posterReplaced ? null : undefined,
      local_poster_token: poster ? poster.token : posterReplaced ? null : undefined,
      backdrop_url: backdrop?.url ?? b.backdropUrl,
      local_backdrop_path: backdrop ? backdrop.localPath : backdropReplaced ? null : undefined,
      local_backdrop_token: backdrop ? backdrop.token : backdropReplaced ? null : undefined,
      monitored: b.monitored,
      protected: b.protected,
      quality_profile_id: b.qualityProfileId,
      root_folder_id: movesFiles ? undefined : b.rootFolderId,
      path: b.path,
      status: b.status,
      content_rating: b.contentRating,
      group_id: b.groupId,
      minimum_availability: b.minimumAvailability,
      series_type: b.seriesType,
      monitor_new_items: b.monitorNewItems,
      metadata_profile_id: b.metadataProfileId,
      // Lets the "Apply merge" button (MediaDetail.tsx) clear the supplemental-provider scratch
      // data (usually to {}) once it's been folded into the item's own fields, so the merge table
      // doesn't keep showing stale fetched data forever after being applied.
      extra_metadata: extraMetadataJson,
    };
    const sets: string[] = [];
    const values: any[] = [];
    for (const [col, val] of Object.entries(fields)) {
      if (val !== undefined) {
        sets.push(`${col} = ?`);
        // better-sqlite3 (like Postgres) rejects binding a raw JS boolean — coerce to 1/0. The
        // frontend always sends monitored/protected as 0/1 already, so this only matters for an
        // external API caller (an MCP tool, a script) sending idiomatic JSON true/false.
        values.push(typeof val === "boolean" ? (val ? 1 : 0) : val);
      }
    }
    if (sets.length > 0) {
      values.push(req.params.id);
      await db.prepare(`UPDATE media_items SET ${sets.join(", ")} WHERE id = ?`).run(...values);
    }
    // The item's names live in media_item_titles too: a renamed item keeps its old title as an
    // alias (releases named the way it used to be keep matching) and gets the new one as its
    // primary row, so an alias added next is checked against the right title.
    if (typeof b.title === "string" && b.title !== (existing as any).title) await syncPrimaryTitle(Number(req.params.id));
    // An edit may be why a search that kept finding nothing would now find something: it starts over.
    if (sets.length > 0) await resetSearchBackoff(Number(req.params.id));
    // Re-pointing an item at another root folder only changes where its next import goes; `moveFiles` also moves
    // the files it already has (Sonarr asks the same when a series' path is edited). That runs as a tracked background
    // job and the title is pointed at the new root folder when it has finished.
    let moveJob: { id: string } | undefined;
    if (movesFiles) moveJob = { id: (await startTitleMoveJob(Number(req.params.id), Number(b.rootFolderId))).jobId };

    const row = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(req.params.id)) as any;
    // Keeps a synced .nfo sidecar current when the actual metadata (not just monitored/protected/
    // etc.) changed and this is a single-file item with somewhere to put it — episodic/collection
    // parents don't have a `path` of their own (only their children do), so there's no single
    // sidecar location to write for those from here.
    const metadataFieldsChanged = ["title", "year", "overview", "posterUrl"].some((k) => b[k] !== undefined);
    if (metadataFieldsChanged && row.path) {
      let externalIds: Record<string, string> = {};
      try {
        externalIds = row.external_ids ? JSON.parse(row.external_ids) : {};
      } catch {
        // malformed external_ids on an old row — write the sidecar without unique ids rather than fail the edit
      }
      refreshNfoSidecar(row, externalIds);
    }
    // Write-tags mode "sync": the files follow an edit that changes what they are tagged with (a PATCH that sends the same name
    // again changes nothing and queues nothing).
    if (tagSourceChanged(existing, row)) retagTitleAfterEdit(Number(req.params.id), row.type);
    res.json(moveJob ? { ...mediaItemFromRow(row), moveJob } : mediaItemFromRow(row));
  })
);

/**
 * Re-points an existing item at a different metadata match — Radarr/Sonarr-style "interactive
 * search," for when the original title guess (typically from a Scan & Import, or an old import
 * before a parser bug was fixed) was close enough to create the item but wrong enough that further
 * metadata lookups (the "Fetch from X" buttons, Library Refresh) can't find anything under it.
 * Overwrites title/year/overview/poster/externalIds with the chosen search result; deliberately
 * leaves episodes/sub-items alone rather than trying to reconcile them against the new match's own
 * season/episode list, since that's real data (file paths, has_file flags) that shouldn't be
 * silently discarded on a title fix.
 */
mediaRouter.post(
  "/:id/rematch",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const existing = await db.prepare("SELECT * FROM media_items WHERE id = ?").get(req.params.id);
    if (!existing) throw new HttpError(404, "Media item not found");

    const b = req.body ?? {};
    if (!b.title) throw new HttpError(400, "title is required");
    // The old match's content rating/genres describe a different title — keeping them left the
    // household rating gate and the genre facets judging this item by what it used to be matched to.
    // Search results rarely carry either, so they're usually cleared and the refresh kicked off
    // below fills them in from the new match's by-id lookup.
    const contentRating = typeof b.contentRating === "string" && CONTENT_RATING_ORDER.includes(b.contentRating) ? b.contentRating : null;
    const genres = Array.isArray(b.genres) ? b.genres.filter((g: unknown) => typeof g === "string") : [];
    // Every id of the new match is the item's own. Left recorded as merged-in, one that happens to
    // equal an id of the old match's (rematching a TVDB show to its TMDB entry) was skipped by
    // Refresh, which kept looking the item up by the provider the admin just moved it off. An empty
    // record rather than none: without one, merged ids are inferred from the old match's staged
    // provider results, which stay behind. (An older PATCH could store extra_metadata as null.)
    const extraMetadata: Record<string, any> = { ...(mediaItemFromRow(existing).extraMetadata ?? {}) };
    extraMetadata[ADDITIONAL_PROVIDER_IDS_KEY] = {};
    // What the old match told the alias lookup (when it last asked, where the work was made) is no
    // statement about the new one.
    for (const key of ALIAS_STATE_KEYS) delete extraMetadata[key];
    const poster = proxiedProviderArtwork(b.posterUrl);
    const backdrop = proxiedProviderArtwork(b.backdropUrl);

    await db
      .prepare(
        // A wholesale re-match's poster/backdrop is real, new metadata — whichever local_*_path/
        // token this item may have had (services/localArtwork.ts) is now stale, orphaned against
        // an old match, so it's replaced here rather than left pointing at a file the new match's
        // own poster_url no longer references.
        "UPDATE media_items SET title = ?, sort_title = ?, year = ?, overview = ?, poster_url = ?, local_poster_path = ?, local_poster_token = ?, external_ids = ?, release_date = ?, backdrop_url = ?, local_backdrop_path = ?, local_backdrop_token = ?, rating = ?, runtime_minutes = ?, studio = ?, content_rating = ?, genres = ?, extra_metadata = ? WHERE id = ?"
      )
      .run(
        b.title,
        b.title.toLowerCase(),
        b.year ?? null,
        b.overview ?? null,
        poster?.url ?? b.posterUrl ?? null,
        poster?.localPath ?? null,
        poster?.token ?? null,
        b.externalIds ? JSON.stringify(b.externalIds) : null,
        b.releaseDate ?? null,
        backdrop?.url ?? b.backdropUrl ?? null,
        backdrop?.localPath ?? null,
        backdrop?.token ?? null,
        b.rating ?? null,
        b.runtimeMinutes ?? null,
        b.studio ?? null,
        contentRating,
        genres.length > 0 ? JSON.stringify(genres) : null,
        JSON.stringify(extraMetadata),
        req.params.id
      );

    const row = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(req.params.id)) as any;
    if (row.path) refreshNfoSidecar(row, b.externalIds ?? {});
    if (tagSourceChanged(existing, row)) retagTitleAfterEdit(Number(req.params.id), row.type);
    // A rematch fixes an item matched to the wrong entry, so the title it carried until now is
    // usually another work's ("Extraction 2" for "Extraction"); as an alias it would make that
    // work's releases match this item for good. It is kept only when the admin says it was one of
    // this item's own names (the folder's or the scene's). The alternate titles the old match
    // brought are dropped for the same reason; the follow-up refresh fetches the new match's.
    const keepOldTitle = b.keepOldTitleAsAlias === true;
    // Names the old match left behind go too: "original" rows (the title an earlier refresh or a
    // duplicate merge replaced) are another work's names as often as this one's. Only the admin's own
    // aliases survive a rematch.
    await clearAliasesOnRematch(row.id);
    if (keepOldTitle) await storeAliases(row.id, [(existing as any).title], "original");
    await syncPrimaryTitle(row.id, { keepOldTitle });
    // A new match is a new name to search for: what the old one found nothing for starts over.
    await resetSearchBackoff(row.id);
    const actor = auditActor(req);
    logAuditEvent(actor.userId, actor.username, "media_rematched", `"${(existing as any).title}" → "${b.title}"`);
    refreshOneMediaItem(row.id, undefined, { firstMatch: true }).catch((err) =>
      log.warn(`[rematch] follow-up refresh of item ${row.id} failed:`, (err as Error).message)
    );
    res.json(mediaItemFromRow(row));
  })
);

/**
 * Splits a set of this series' episodes off into a brand new series — the fix for two different
 * shows (two different folders on disk) that Scan & Import matched together into one media_items
 * row (see titlesMatch in services/libraryScan.ts). Only reassigns the chosen episodes'
 * media_item_id to a freshly-created row; doesn't touch the files on disk at all, since the
 * episodes already point at their real file_path regardless of which folder they came from.
 */
mediaRouter.post(
  "/:id/split",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const existing = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(req.params.id)) as any;
    if (!existing) throw new HttpError(404, "Media item not found");
    if (getMediaTypeConfig(existing.type).shape !== "episodic") throw new HttpError(400, "Only TV-shaped libraries can be split");

    const b = req.body ?? {};
    const episodeIds: number[] = Array.isArray(b.episodeIds) ? b.episodeIds.map(Number).filter((n: number) => Number.isFinite(n)) : [];
    if (episodeIds.length === 0) throw new HttpError(400, "episodeIds is required");
    const title = typeof b.title === "string" ? b.title.trim() : "";
    if (!title) throw new HttpError(400, "title is required");

    const placeholders = episodeIds.map(() => "?").join(",");
    const owned = (await db
      .prepare(`SELECT id FROM episodes WHERE media_item_id = ? AND id IN (${placeholders})`)
      .all(existing.id, ...episodeIds)) as { id: number }[];
    if (owned.length !== episodeIds.length) throw new HttpError(400, "One or more episodes don't belong to this series");

    let newId = 0;
    await db.transaction(async () => {
      const insertResult = await db
        .prepare(
          `INSERT INTO media_items (type, title, sort_title, root_folder_id, quality_profile_id, monitored, has_file, status)
           VALUES (?, ?, ?, ?, ?, 1, 0, 'unknown')`
        )
        .run(existing.type, title, title.toLowerCase(), existing.root_folder_id, existing.quality_profile_id);
      newId = Number(insertResult.lastInsertRowid);

      await db.prepare(`UPDATE episodes SET media_item_id = ? WHERE media_item_id = ? AND id IN (${placeholders})`).run(newId, existing.id, ...episodeIds);
      // Everything else tied to a moved episode follows it. A download still in the queue is
      // imported under queue.media_item_id's title and folder, so one left on the old series put
      // the new series' episode inside the old show's folder.
      for (const table of ["queue", "watch_events", "iptv_playlist_items"]) {
        await db.prepare(`UPDATE ${table} SET media_item_id = ? WHERE episode_id IN (${placeholders})`).run(newId, ...episodeIds);
      }

      // Same has_file rollup scanAndImportLibrary does after an episode import — both the donor
      // series (which may have lost every file it had) and the new one need it recomputed from
      // their remaining/gained episodes.
      for (const id of [existing.id, newId]) {
        const hasAny = (await db.prepare("SELECT 1 FROM episodes WHERE media_item_id = ? AND has_file = 1 LIMIT 1").get(id)) as
          | unknown
          | undefined;
        await db.prepare("UPDATE media_items SET has_file = ? WHERE id = ?").run(hasAny ? 1 : 0, id);
      }
    });

    const newRow = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(newId)) as any;
    const actor = auditActor(req);
    logAuditEvent(actor.userId, actor.username, "media_split", `${episodeIds.length} episode(s) split from "${existing.title}" into "${title}"`);
    res.status(201).json(mediaItemFromRow(newRow));
  })
);

/**
 * Manual "mark watched"/"mark unwatched" — watch state normally only ever flows in from the
 * configured media server (the webhook, or the periodic fetchWatchedFiles poll behind
 * auto-archival); this is the other direction, for setting it from AoNarr itself and having it
 * reflected back on the media server too. The media-server push is best-effort: no media server
 * configured, or a path that doesn't resolve to anything there, still leaves AoNarr's own
 * watch_events row in place — that failure is reported in the response but doesn't roll it back.
 */
mediaRouter.get(
  "/:id/watch-state",
  asyncHandler(async (req, res) => {
    await loadVisibleParent(req, req.params.id);
    const row = (await db
      .prepare(
        "SELECT watched_at FROM watch_events WHERE media_item_id = ? AND episode_id IS NULL AND sub_item_id IS NULL ORDER BY watched_at DESC LIMIT 1"
      )
      .get(req.params.id)) as { watched_at: string } | undefined;
    res.json({ watched: !!row, watchedAt: row?.watched_at ?? null });
  })
);

mediaRouter.patch(
  "/:id/watch-state",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const row = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(req.params.id)) as any;
    if (!row) throw new HttpError(404, "Media item not found");
    const watched = !!req.body?.watched;

    if (watched) {
      await db.prepare(`INSERT INTO watch_events (media_item_id, watched_at) VALUES (?, ${nowExpr(db)})`).run(row.id);
    } else {
      await db.prepare("DELETE FROM watch_events WHERE media_item_id = ? AND episode_id IS NULL AND sub_item_id IS NULL").run(row.id);
    }

    let mediaServerError: string | null = null;
    if (row.path) {
      try {
        await pushWatchState(row.path, watched);
      } catch (err) {
        mediaServerError = (err as Error).message;
      }
    }

    res.json({ watched, mediaServerError });
  })
);

/** Radarr/Sonarr-style "Add List Exclusion" on delete — without this, an active Import List that
 * still has the title on its source list just re-adds it on the next sync, undoing the delete. */
async function addImportExclusion(row: any): Promise<void> {
  let externalId: string | null = null;
  let externalProvider: string | null = null;
  try {
    const ids = row.external_ids ? JSON.parse(row.external_ids) : {};
    const [provider, id] = Object.entries(ids)[0] ?? [];
    if (provider && id) {
      externalProvider = provider as string;
      externalId = id as string;
    }
  } catch {
    // malformed external_ids on this row — exclude by title/year alone rather than skip it
  }
  await db
    .prepare(
      `INSERT INTO import_exclusions (type, title, year, external_id, external_provider, reason)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(row.type, row.title, row.year ?? null, externalId, externalProvider, "Excluded on delete");
}

/** What to tell the admin about the folders a delete with files left in place: a folder still there with media in it
 * is a title the next library scan adds back, which a line in the log alone did not tell anyone. */
function folderWarnings(cleanup: { kept: { folder: string; reason: string }[]; unresponsive: string[] }): string[] {
  return [
    ...cleanup.unresponsive.map((folder) => `The storage holding "${folder}" did not answer, so that folder was left in place; remove it by hand if it should go`),
    ...cleanup.kept.filter((k) => !cleanup.unresponsive.includes(k.folder)).map((k) => `The folder "${k.folder}" was left in place: ${k.reason}`),
  ];
}

/** Shared by the single-item DELETE route below, the bulk remove above and the root-folder
 * cascade-delete option (routes/rootFolders.ts) — same "untrack only by default, ?deleteFiles=1
 * also recycles the file(s)" behavior either way. With `deferRecycle`, nothing on disk is touched:
 * the file paths that should be recycled are returned instead, for a caller running inside a DB
 * transaction to recycle once it has committed. */
export async function deleteMediaItemCascade(
  row: any,
  deleteFiles: boolean,
  addExclusion = false,
  options: { deferRecycle?: boolean; warnings?: string[] } = {}
): Promise<string[]> {
  const files = deleteFiles ? await filesOfItem(row) : [];
  if (!options.deferRecycle && files.length > 0) {
    // Asked first, so a bin that cannot take the files refuses the delete before the first file moves.
    const problem = await recycleBinProblem(files);
    if (problem) throw new HttpError(409, `"${row.title}" was not removed: ${problem}`);
    // A file the bin still couldn't take stays where it is, so the item stays too: dropping the row
    // would leave an untracked file for the next library scan to re-import.
    const stuck: string[] = [];
    for (const file of files) if (!(await recycleFile(file, row.type, row.title, row.id))) stuck.push(file);
    if (stuck.length > 0) {
      throw new HttpError(
        409,
        `Couldn't move ${stuck.length} file(s) to the recycle bin (is it full or read-only?), so "${row.title}" was not removed. First file: ${stuck[0]}`
      );
    }
  }
  // After the files: a delete that was refused above leaves no exclusion behind for an item that still exists.
  if (addExclusion) await addImportExclusion(row);
  // The title's tags go with its row, and a tagged notification connection still hears of the delete: asked before.
  const tagIds = await tagIdsOfItem(row.id);
  await db.prepare("DELETE FROM media_items WHERE id = ?").run(row.id);
  notifyDeleted(String(row.title), String(row.type), deleteFiles, { tagIds, media: mediaFromRow(row) }).catch(() => undefined);
  // The title's folder goes with its files (artwork, NFO, subtitles, extras), once the row no longer claims anything in it.
  if (deleteFiles && !options.deferRecycle) options.warnings?.push(...folderWarnings(await removeLeftoverFolders(row, files)));
  return options.deferRecycle ? files : [];
}

/** The library files an item owns, its own and its episodes' and sub-items': what "delete with files" recycles. */
async function filesOfItem(row: any): Promise<string[]> {
  const files: string[] = [];
  if (row.path) files.push(row.path);
  const children = (
    (await db.prepare("SELECT file_path FROM episodes WHERE media_item_id = ? AND file_path IS NOT NULL").all(row.id)) as any[]
  ).concat(
    (await db.prepare("SELECT file_path FROM sub_items WHERE media_item_id = ? AND file_path IS NOT NULL").all(row.id)) as any[]
  );
  for (const child of children) files.push(child.file_path);
  return files;
}

mediaRouter.delete(
  "/:id",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const row = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(req.params.id)) as any;
    if (!row) throw new HttpError(404, "Media item not found");

    // Default behavior stays "untrack only, leave files on disk" — opt in with ?deleteFiles=1 to
    // also recycle the item's file(s) (CASCADE drops episodes/sub_items too, so their
    // file_paths need collecting before the row goes). ?addExclusion=1 also adds it to the Import
    // Exclusions list so an active import list doesn't just re-add it on its next sync.
    const warnings: string[] = [];
    await deleteMediaItemCascade(row, req.query.deleteFiles === "1", req.query.addExclusion === "1", { warnings });
    const actor = auditActor(req);
    logAuditEvent(
      actor.userId,
      actor.username,
      "media_deleted",
      `${row.title} (${row.type})${req.query.deleteFiles === "1" ? " — files recycled" : ""}`
    );
    // Removed, and its files recycled; only its folder was left in place. Said instead of a bare 204.
    if (warnings.length > 0) {
      res.json({ deleted: true, warnings });
      return;
    }
    res.status(204).send();
  })
);

/** A JSON true/false or 1/0 as the 1/0 an INTEGER flag column takes — neither driver binds a JS boolean. */
function toFlag(value: unknown): 0 | 1 {
  return Number(value) > 0 ? 1 : 0;
}

/** `?unmonitor=1` / `0` on a file delete; absent means the `unmonitorDeletedFiles` setting decides. */
function unmonitorParam(value: unknown): boolean | undefined {
  return value === "1" || value === "true" ? true : value === "0" || value === "false" ? false : undefined;
}

/** Moves the show's whole folder to the name its current title gives (or `{ name }`), and points its episodes there. */
mediaRouter.post(
  "/:id/move-folder",
  requireAdmin,
  asyncHandler(async (req, res) => {
    try {
      res.json(await moveItemFolder(Number(req.params.id), typeof req.body?.name === "string" ? req.body.name : undefined));
    } catch (err) {
      if (err instanceof ImportSkippedError) throw new HttpError(409, err.message);
      throw err;
    }
  })
);

/**
 * Moves a title's own folder (or, for a title without one, its files and the files named for them) to another root
 * folder of the same type, as a tracked background job; answers with the job's id at once. `?preview=1` answers with
 * what would move and changes nothing.
 */
mediaRouter.post(
  "/:id/move-files",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const destinationId = Number(req.body?.rootFolderId);
    if (!Number.isInteger(destinationId)) throw new HttpError(400, "rootFolderId is required");
    if (req.query.preview === "1") {
      res.json(await moveTitleToRootFolder(Number(req.params.id), destinationId, { dryRun: true }));
      return;
    }
    const started = await startTitleMoveJob(Number(req.params.id), destinationId);
    res.status(202).json({ started: true, jobId: started.jobId });
  })
);

/** Recycles the one file of a movie (or any single-file item) and leaves the item as missing. */
mediaRouter.delete(
  "/:id/file",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const result = await deleteLibraryFile({ itemId: Number(req.params.id), kind: "item", unmonitor: unmonitorParam(req.query.unmonitor) });
    const actor = auditActor(req);
    logAuditEvent(actor.userId, actor.username, "media_file_deleted", result.path);
    res.json(result);
  })
);

mediaRouter.delete(
  "/:id/episodes/:episodeId/file",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const result = await deleteLibraryFile({
      itemId: Number(req.params.id),
      kind: "episode",
      leafId: Number(req.params.episodeId),
      unmonitor: unmonitorParam(req.query.unmonitor),
    });
    const actor = auditActor(req);
    logAuditEvent(actor.userId, actor.username, "media_file_deleted", result.path);
    res.json(result);
  })
);

mediaRouter.delete(
  "/:id/subitems/:subItemId/file",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const result = await deleteLibraryFile({
      itemId: Number(req.params.id),
      kind: "subItem",
      leafId: Number(req.params.subItemId),
      unmonitor: unmonitorParam(req.query.unmonitor),
    });
    const actor = auditActor(req);
    logAuditEvent(actor.userId, actor.username, "media_file_deleted", result.path);
    res.json(result);
  })
);

// Episodes (series)
mediaRouter.post(
  "/:id/episodes",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const b = req.body ?? {};
    // better-sqlite3 (like Postgres) rejects binding a raw JS boolean — coerce to 1/0, while
    // keeping the original ?? 1 default for null/undefined intact.
    const result = await db
      .prepare(
        `INSERT INTO episodes (media_item_id, season_number, episode_number, title, air_date, monitored)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(req.params.id, b.seasonNumber, b.episodeNumber, b.title ?? null, b.airDate ?? null, (b.monitored ?? 1) ? 1 : 0);
    const row = await db.prepare("SELECT * FROM episodes WHERE id = ?").get(result.lastInsertRowid);
    res.status(201).json(episodeFromRow(row));
  })
);

/** Single episode's full data plus its parent show's title/type, for the episode detail page. */
mediaRouter.get(
  "/:id/episodes/:episodeId",
  asyncHandler(async (req, res) => {
    const parentRow = await loadVisibleParent(req, req.params.id);
    const row = await db
      .prepare("SELECT * FROM episodes WHERE id = ? AND media_item_id = ?")
      .get(req.params.episodeId, req.params.id);
    if (!row) throw new HttpError(404, "Episode not found");
    res.json({ ...episodeFromRow(row), parent: { id: parentRow.id, title: parentRow.title, type: parentRow.type } });
  })
);

mediaRouter.patch(
  "/:id/episodes/:episodeId",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const b = req.body ?? {};
    const sets: string[] = [];
    const values: any[] = [];
    if (b.monitored !== undefined) {
      sets.push("monitored = ?");
      values.push(toFlag(b.monitored));
    }
    const fileCleared = b.hasFile !== undefined && toFlag(b.hasFile) === 0;
    if (b.hasFile !== undefined) {
      sets.push("has_file = ?");
      values.push(toFlag(b.hasFile));
      if (fileCleared) sets.push("size_bytes = NULL", "media_info = NULL");
    }
    if (b.filePath !== undefined) {
      sets.push("file_path = ?");
      values.push(b.filePath);
    }
    if (b.quality !== undefined) {
      sets.push("quality = ?");
      values.push(b.quality);
    }
    // Scoped to the show in the URL, since that is the parent the missing-file rollup below updates.
    if (!(await db.prepare("SELECT id FROM episodes WHERE id = ? AND media_item_id = ?").get(req.params.episodeId, req.params.id))) {
      throw new HttpError(404, "Episode not found");
    }
    if (sets.length > 0) {
      values.push(req.params.episodeId, req.params.id);
      await db.prepare(`UPDATE episodes SET ${sets.join(", ")} WHERE id = ? AND media_item_id = ?`).run(...values);
      await wakeLeaf("episodes", Number(req.params.episodeId));
    }
    if (fileCleared) await rollUpParentMissing(req.params.id);
    const row = await db.prepare("SELECT * FROM episodes WHERE id = ?").get(req.params.episodeId);
    if (!row) throw new HttpError(404, "Episode not found");
    res.json(episodeFromRow(row));
  })
);

/** Monitor/unmonitor every episode in one season at once, instead of clicking through each one. */
mediaRouter.patch(
  "/:id/season/:seasonNumber/monitor",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const monitored = req.body?.monitored ? 1 : 0;
    const result = await db
      .prepare("UPDATE episodes SET monitored = ? WHERE media_item_id = ? AND season_number = ?")
      .run(monitored, req.params.id, req.params.seasonNumber);
    if (result.changes === 0) throw new HttpError(404, "No episodes found for that season");
    await resetSearchBackoff(Number(req.params.id));
    const rows = await db
      .prepare("SELECT * FROM episodes WHERE media_item_id = ? AND season_number = ? ORDER BY episode_number")
      .all(req.params.id, req.params.seasonNumber);
    res.json(rows.map(episodeFromRow));
  })
);

/** Manual re-sync of TheXEM scene-numbering mapping for one series — same call the scheduler's
 * own weekly job and the add-time enrichment make, exposed here for "I just know thexem updated
 * this show's mapping, don't want to wait for the weekly job." */
mediaRouter.post(
  "/:id/sync-scene-numbering",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const result = await syncSceneNumbering(Number(req.params.id));
    if ("error" in result) throw new HttpError(400, result.error);
    res.json(result);
  })
);

/** Single sub-item's full data plus its parent's title/type, for the album/book/issue detail page.
 * Also resolves "series" siblings — other sub_items tagged with the same series_name (admin-set,
 * no provider populates this today), regardless of which media_item/author they belong to, so a
 * series can span one author's own bibliography (the common case) or a shared-universe anthology
 * across different authors. The equivalent of Movies' TMDB Collection widget, one level down. */
mediaRouter.get(
  "/:id/subitems/:subItemId",
  asyncHandler(async (req, res) => {
    const parentRow = await loadVisibleParent(req, req.params.id);
    const row = (await db
      .prepare("SELECT * FROM sub_items WHERE id = ? AND media_item_id = ?")
      .get(req.params.subItemId, req.params.id)) as any;
    if (!row) throw new HttpError(404, "Sub-item not found");

    // A series/narrator tag can span sub_items under different-type or differently-rated parents
    // (the whole point of this widget), so siblings need the same library-visibility gate the
    // parent item itself already went through — otherwise a sibling's title/poster/hasFile leaks
    // across a type or content-rating boundary the requesting user can't otherwise see.
    const allowedTypes = allowedTypesFor(req);
    const maxContentRating = req.auth?.user?.maxContentRating ?? null;
    const siblingVisible = (s: { type: string; content_rating: string | null }) =>
      (!allowedTypes || allowedTypes.includes(s.type)) && !(maxContentRating && isRatingBlocked(s.content_rating, maxContentRating));

    let series: any[] = [];
    if (row.series_name) {
      const siblingRows = (await db
        .prepare(
          `SELECT s.id, s.media_item_id, s.title, s.series_position, s.poster_url, s.has_file, m.title AS parent_title, m.type, m.content_rating
           FROM sub_items s JOIN media_items m ON m.id = s.media_item_id
           WHERE LOWER(s.series_name) = LOWER(?) AND s.id != ?
           ORDER BY s.series_position ASC, s.title ASC`
        )
        .all(row.series_name, row.id)) as any[];
      series = siblingRows.filter(siblingVisible).map((s) => ({
        id: s.id,
        mediaItemId: s.media_item_id,
        title: s.title,
        seriesPosition: s.series_position,
        posterUrl: s.poster_url,
        hasFile: s.has_file,
        parentTitle: s.parent_title,
      }));
    }

    let byNarrator: any[] = [];
    if (row.narrator) {
      const narratorRows = (await db
        .prepare(
          `SELECT s.id, s.media_item_id, s.title, s.poster_url, s.has_file, m.title AS parent_title, m.type, m.content_rating
           FROM sub_items s JOIN media_items m ON m.id = s.media_item_id
           WHERE LOWER(s.narrator) = LOWER(?) AND s.id != ?
           ORDER BY s.title ASC`
        )
        .all(row.narrator, row.id)) as any[];
      byNarrator = narratorRows.filter(siblingVisible).map((s) => ({
        id: s.id,
        mediaItemId: s.media_item_id,
        title: s.title,
        posterUrl: s.poster_url,
        hasFile: s.has_file,
        parentTitle: s.parent_title,
      }));
    }

    res.json({
      ...subItemFromRow(row),
      parent: parentRow ? { id: parentRow.id, title: parentRow.title, type: parentRow.type } : null,
      series,
      byNarrator,
    });
  })
);

/**
 * Merges every downloaded track of an audiobook sub-item into one chapterized M4B via ffmpeg (see
 * services/audiobookConvert.ts) — replaces the individual track files/rows with a single merged
 * file + track row on success.
 */
mediaRouter.post(
  "/:id/subitems/:subItemId/convert-to-m4b",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const sub = (await db.prepare("SELECT * FROM sub_items WHERE id = ? AND media_item_id = ?").get(req.params.subItemId, req.params.id)) as any;
    if (!sub) throw new HttpError(404, "Sub-item not found");
    try {
      const result = await convertSubItemToM4b(Number(req.params.subItemId));
      res.json({ converted: true, path: result.path });
    } catch (err) {
      if (err instanceof M4bConversionInProgressError) throw new HttpError(409, err.message);
      throw new HttpError(400, (err as Error).message);
    }
  })
);

/** Single track's full data plus its parent album's and artist's title, for the track detail page. */
mediaRouter.get(
  "/:id/subitems/:subItemId/tracks/:trackId",
  asyncHandler(async (req, res) => {
    const parentRow = await loadVisibleParent(req, req.params.id);
    const row = await db
      .prepare("SELECT * FROM tracks WHERE id = ? AND sub_item_id = ?")
      .get(req.params.trackId, req.params.subItemId);
    if (!row) throw new HttpError(404, "Track not found");
    const subItemRow = (await db
      .prepare("SELECT id, title FROM sub_items WHERE id = ? AND media_item_id = ?")
      .get(req.params.subItemId, req.params.id)) as any;
    if (!subItemRow) throw new HttpError(404, "Sub-item not found");
    res.json({
      ...trackFromRow(row),
      subItem: { id: subItemRow.id, title: subItemRow.title },
      parent: { id: parentRow.id, title: parentRow.title, type: parentRow.type },
    });
  })
);

/** An album's/audiobook's track list, for the sub-item detail page — the only way a household
 * account can reach the track route above, so it gets the same parent visibility gate rather than
 * tracksRouter's blanket admin-only one. */
mediaRouter.get(
  "/subitems/:subItemId/tracks",
  asyncHandler(async (req, res) => {
    const subItemRow = (await db.prepare("SELECT media_item_id FROM sub_items WHERE id = ?").get(req.params.subItemId)) as
      | { media_item_id: number }
      | undefined;
    if (!subItemRow) throw new HttpError(404, "Sub-item not found");
    await loadVisibleParent(req, String(subItemRow.media_item_id));
    const rows = await db.prepare("SELECT * FROM tracks WHERE sub_item_id = ? ORDER BY track_number").all(req.params.subItemId);
    res.json(rows.map(trackFromRow));
  })
);

// Sub-items (albums / books)
mediaRouter.post(
  "/:id/subitems",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const b = req.body ?? {};
    if (!b.title) throw new HttpError(400, "title is required");
    // better-sqlite3 (like Postgres) rejects binding a raw JS boolean — coerce to 1/0, while
    // keeping the original ?? 1 default for null/undefined intact.
    const result = await db
      .prepare(
        `INSERT INTO sub_items (media_item_id, title, release_date, monitored)
         VALUES (?, ?, ?, ?)`
      )
      .run(req.params.id, b.title, b.releaseDate ?? null, (b.monitored ?? 1) ? 1 : 0);
    const row = await db.prepare("SELECT * FROM sub_items WHERE id = ?").get(result.lastInsertRowid);
    res.status(201).json(subItemFromRow(row));
  })
);

/**
 * Direct download for an Online Videos sub-item (e.g. a YouTube upload) — bypasses indexer
 * search entirely since these aren't found on Torznab/Newznab, and grabs straight from the
 * source URL via a configured "ytdlp" download client, going through the same queue/import
 * pipeline as any other grab.
 */
mediaRouter.post(
  "/subitems/:subItemId/download",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const sub = (await db.prepare("SELECT * FROM sub_items WHERE id = ?").get(req.params.subItemId)) as any;
    if (!sub) throw new HttpError(404, "Sub-item not found");
    if (!sub.external_id) throw new HttpError(400, "This item has no source video id to download from");

    const mediaItem = (await db.prepare("SELECT * FROM media_items WHERE id = ?").get(sub.media_item_id)) as any;
    if (!mediaItem) throw new HttpError(404, "Media item not found");

    const clientRow = await db.prepare("SELECT * FROM download_clients WHERE type = 'ytdlp' AND enabled = 1 LIMIT 1").get();
    if (!clientRow) throw new HttpError(400, "No enabled yt-dlp download client configured — add one in Download Clients");
    // Mapped like scheduler.ts's checkVideoChannels: the adapter reads `audioOnly`, which the raw
    // row only carries as `audio_only`, so a manual download ignored the audio-only setting.
    const client = downloadClientFromRow(clientRow);

    const sourceUrl =
      sub.external_provider === "youtube"
        ? `https://www.youtube.com/watch?v=${sub.external_id}`
        : sub.external_id;

    const adapter = getDownloadClientAdapter(client.type);
    const grab = await adapter.addDownload(client, sourceUrl, client.category, sub.title);

    const result = await db
      .prepare(
        `INSERT INTO queue (media_item_id, episode_id, sub_item_id, title, indexer_id, download_client_id, download_id, size, quality, status)
         VALUES (?, NULL, ?, ?, NULL, ?, ?, 0, NULL, 'queued')`
      )
      .run(sub.media_item_id, sub.id, sub.title, client.id, grab.downloadId);

    await db.prepare(`INSERT INTO history (media_item_id, event_type, data) VALUES (?, 'grabbed', ?)`).run(
      sub.media_item_id,
      JSON.stringify({ title: sub.title, source: sourceUrl })
    );
    notifyGrabbed(mediaItem.title, sub.title, { mediaItemId: mediaItem.id }).catch((err) => log.warn("[media] notification failed:", err.message));
    notifyQueueChanged();

    const queueRow = await db.prepare("SELECT * FROM queue WHERE id = ?").get(result.lastInsertRowid);
    res.status(201).json(queueItemFromRow(queueRow));
  })
);

/** Write-tags mode "sync": an album or book edit is followed by a retag of its title's files. */
async function retagParentAfterEdit(mediaItemId: string): Promise<void> {
  const parent = (await db.prepare("SELECT type FROM media_items WHERE id = ?").get(mediaItemId)) as { type: string } | undefined;
  if (parent) retagTitleAfterEdit(Number(mediaItemId), parent.type);
}

mediaRouter.patch(
  "/:id/subitems/:subItemId",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const b = req.body ?? {};
    const sets: string[] = [];
    const values: any[] = [];
    if (b.monitored !== undefined) {
      sets.push("monitored = ?");
      values.push(toFlag(b.monitored));
    }
    const fileCleared = b.hasFile !== undefined && toFlag(b.hasFile) === 0;
    if (b.hasFile !== undefined) {
      sets.push("has_file = ?");
      values.push(toFlag(b.hasFile));
      if (fileCleared) sets.push("size_bytes = NULL", "media_info = NULL");
    }
    if (b.filePath !== undefined) {
      sets.push("file_path = ?");
      values.push(b.filePath);
    }
    if (b.quality !== undefined) {
      sets.push("quality = ?");
      values.push(b.quality);
    }
    if (b.posterUrl !== undefined) {
      sets.push("poster_url = ?");
      values.push(b.posterUrl);
    }
    if (b.seriesName !== undefined) {
      sets.push("series_name = ?");
      values.push(b.seriesName || null);
    }
    if (b.seriesPosition !== undefined) {
      sets.push("series_position = ?");
      values.push(b.seriesPosition === null || b.seriesPosition === "" ? null : Number(b.seriesPosition));
    }
    if (b.narrator !== undefined) {
      sets.push("narrator = ?");
      values.push(b.narrator || null);
    }
    // Scoped to the item in the URL, since that is the parent the missing-file rollup below updates.
    const subBefore = await db.prepare("SELECT * FROM sub_items WHERE id = ? AND media_item_id = ?").get(req.params.subItemId, req.params.id);
    if (!subBefore) throw new HttpError(404, "Sub-item not found");
    if (sets.length > 0) {
      values.push(req.params.subItemId, req.params.id);
      await db.prepare(`UPDATE sub_items SET ${sets.join(", ")} WHERE id = ? AND media_item_id = ?`).run(...values);
      await wakeLeaf("sub_items", Number(req.params.subItemId));
    }
    if (fileCleared) await rollUpParentMissing(req.params.id);
    const row = await db.prepare("SELECT * FROM sub_items WHERE id = ?").get(req.params.subItemId);
    if (!row) throw new HttpError(404, "Sub-item not found");
    // Write-tags mode "sync": an audiobook's narrator and series are in its files' tags (only when the edit changed one of them).
    if (subItemTagSourceChanged(subBefore, row)) await retagParentAfterEdit(req.params.id);
    res.json(subItemFromRow(row));
  })
);

/**
 * "Different Match" for a single book, the sub-item equivalent of GET /metadata/search for an
 * author/media_items row — every provider function everywhere else in this file searches/lists by
 * AUTHOR, never by a specific book's own title, so a wrongly-matched or never-matched book had
 * nothing to search against directly (see services/metadata.ts's searchBooks doc comment for why
 * only two providers are offered here).
 */
mediaRouter.get(
  "/:id/subitems/:subItemId/search",
  asyncHandler(async (req, res) => {
    const sub = (await db.prepare("SELECT id FROM sub_items WHERE id = ? AND media_item_id = ?").get(req.params.subItemId, req.params.id)) as any;
    if (!sub) throw new HttpError(404, "Sub-item not found");

    const query = req.query.query as string | undefined;
    const provider = (req.query.provider as string | undefined) || BOOK_SEARCH_PROVIDERS[0];
    const yearRaw = req.query.year as string | undefined;
    const year = yearRaw ? parseInt(yearRaw, 10) : null;
    if (!query) throw new HttpError(400, "query is required");

    try {
      let results = await searchBooks(query, provider);
      // Same year-assisted re-ranking searchMetadata does for every other type — an exact-year hit
      // sorts first without filtering anything else out, since a provider's year can legitimately
      // be off by one (a reprint/reissue date recorded instead of the original).
      if (Number.isFinite(year) && year) {
        results = [...results].sort((a, b) => {
          const aExact = a.year === year ? 0 : 1;
          const bExact = b.year === year ? 0 : 1;
          if (aExact !== bExact) return aExact - bExact;
          const aDist = a.year != null ? Math.abs(a.year - year) : Infinity;
          const bDist = b.year != null ? Math.abs(b.year - year) : Infinity;
          return aDist - bDist;
        });
      }
      res.json(results);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
  })
);

/** Applies a book search result (see the /search route above) to this sub-item — title, overview,
 * cover, release date, and the one external id the picked provider returned. Deliberately simpler
 * than media_items' own /:id/rematch (no content rating/genres/backdrop/NFO sidecar/follow-up
 * refresh — a book's own metadata surface is smaller, and nothing downstream keys off a sub-item's
 * external id the way Refresh keys a whole show off its media_items one). */
mediaRouter.post(
  "/:id/subitems/:subItemId/rematch",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const sub = (await db.prepare("SELECT * FROM sub_items WHERE id = ? AND media_item_id = ?").get(req.params.subItemId, req.params.id)) as any;
    if (!sub) throw new HttpError(404, "Sub-item not found");

    const b = req.body ?? {};
    if (!b.title) throw new HttpError(400, "title is required");
    const externalIds: Record<string, string> = b.externalIds ?? {};
    const [externalProvider, externalId] = Object.entries(externalIds)[0] ?? [null, null];

    await db
      .prepare("UPDATE sub_items SET title = ?, overview = ?, poster_url = ?, release_date = ?, external_id = ?, external_provider = ? WHERE id = ?")
      .run(b.title, b.overview ?? null, b.posterUrl ?? null, b.releaseDate ?? null, externalId, externalProvider, req.params.subItemId);
    await wakeLeaf("sub_items", Number(req.params.subItemId));

    const actor = auditActor(req);
    logAuditEvent(actor.userId, actor.username, "subitem_rematched", `"${b.title}"`);
    const row = await db.prepare("SELECT * FROM sub_items WHERE id = ?").get(req.params.subItemId);
    if (subItemTagSourceChanged(sub, row)) await retagParentAfterEdit(req.params.id);
    res.json(subItemFromRow(row));
  })
);

/**
 * Scans a downloaded book's own file for an ISBN (its first/last 15 pages for a PDF, its OPF
 * metadata for an EPUB — see bookIsbnScan.ts) and, if found, looks it up directly via Open
 * Library's ISBN endpoint and applies the match (title/release date/poster/external id) without a
 * separate confirmation step, the same trust level a subtitle's exact moviehash match gets — a
 * checksum-valid ISBN resolved through a direct key lookup isn't a fuzzy guess.
 */
mediaRouter.post(
  "/:id/subitems/:subItemId/scan-isbn",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const sub = (await db.prepare("SELECT * FROM sub_items WHERE id = ? AND media_item_id = ?").get(req.params.subItemId, req.params.id)) as any;
    if (!sub) throw new HttpError(404, "Sub-item not found");
    if (!sub.file_path) throw new HttpError(400, "This book has no downloaded file to scan yet");

    const isbn = await extractIsbnFromBookFile(sub.file_path);
    if (!isbn) {
      res.json({ found: false });
      return;
    }

    let match;
    try {
      match = await fetchBookByIsbn(isbn);
    } catch (err) {
      throw new HttpError(502, (err as Error).message);
    }
    if (!match) {
      res.json({ found: true, isbn, matched: false });
      return;
    }

    await db
      .prepare("UPDATE sub_items SET title = ?, release_date = ?, poster_url = ?, external_id = ?, external_provider = ? WHERE id = ?")
      .run(match.title, match.releaseDate, match.posterUrl, match.externalId, match.externalProvider, sub.id);

    const row = await db.prepare("SELECT * FROM sub_items WHERE id = ?").get(sub.id);
    res.json({ found: true, isbn, matched: true, subItem: subItemFromRow(row) });
  })
);

// Amazon's own Send-to-Kindle attachment cap — reject up front rather than let the SMTP send fail
// partway through (or silently be dropped by the receiving side) on an oversized file.
const KINDLE_MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

/**
 * Emails a sub-item's downloaded file to the configured Kindle "Send to Kindle" address as an
 * attachment, reusing the mail server of the Email notification connection (Settings →
 * Notifications) with the Kindle address as the recipient.
 */
mediaRouter.post(
  "/:id/subitems/:subItemId/send-to-kindle",
  requireAdmin,
  asyncHandler(async (req, res) => {
    const sub = (await db.prepare("SELECT * FROM sub_items WHERE id = ? AND media_item_id = ?").get(req.params.subItemId, req.params.id)) as any;
    if (!sub) throw new HttpError(404, "Sub-item not found");
    if (!sub.file_path) throw new HttpError(400, "This item has no downloaded file to send yet");

    const kindleAddress = getSetting("kindleEmailAddress");
    if (!kindleAddress) throw new HttpError(400, "No Kindle email address set — add one in Settings → General");

    const smtp = await kindleSmtpConfig(kindleAddress);
    if (!smtp) throw new HttpError(400, "SMTP isn't configured — add an Email connection in Settings → Notifications first");

    let stat: fs.Stats;
    try {
      stat = fs.statSync(sub.file_path);
    } catch {
      throw new HttpError(404, "File not found on disk");
    }
    if (stat.size > KINDLE_MAX_ATTACHMENT_BYTES) {
      throw new HttpError(400, `File is too large to email (${(stat.size / 1024 / 1024).toFixed(1)} MB, Kindle's limit is 50 MB)`);
    }

    const ext = path.extname(sub.file_path).toLowerCase();
    // Both go into mail headers verbatim: a double quote ended the attachment's filename="..."
    // parameter early (so Send to Kindle saw an extension-less name and rejected it), a backslash
    // is an escape there, and CR/LF would start a header of their own.
    const headerSafeTitle =
      String(sub.title ?? "")
        .replace(/[\u0000-\u001f\u007f]+/g, " ")
        .replace(/"/g, "'")
        .replace(/\s+/g, " ")
        .trim() || "Untitled";
    // Non-ASCII stays: sendEmailWithAttachment RFC 2047-encodes the subject and sends the name as an
    // ASCII fallback plus an RFC 2231 filename*, so "進撃の巨人" isn't delivered as "Untitled".
    const filename = `${headerSafeTitle.replace(/[/\\]/g, "_")}${ext.replace(/[^A-Za-z0-9.]+/g, "")}`;

    await sendEmailWithAttachment(
      smtp,
      headerSafeTitle,
      `Sent from AoNarr: ${sub.title}`,
      { filename, content: fs.readFileSync(sub.file_path), contentType: CONTENT_TYPES[ext] ?? "application/octet-stream" }
    );

    res.json({ sent: true });
  })
);
