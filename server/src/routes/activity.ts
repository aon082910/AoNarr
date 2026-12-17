import { Router } from "express";
import { requireAdmin } from "../middleware/auth.js";
import { db } from "../db/index.js";
import { nowExpr } from "../db/asyncDb.js";
import { downloadClientFromRow, mediaItemFromRow, queueItemFromRow } from "../db/mappers.js";
import { asyncHandler, HttpError } from "../middleware/errorHandler.js";
import { getDownloadClientAdapter, removeQueueItemDownloadOrThrow, withQueueImportLock } from "../services/downloadClient.js";
import { importQueueItem, listDownloadedFileCandidates, previewQueueManualImport, withImportStrategy } from "../services/importer.js";
import { importModeOf } from "./import.js";
import { isJobRunning, listJobs } from "../services/jobRegistry.js";
import { clampLimit, clampOffset } from "../services/mediaQuery.js";
import { addToBlocklist } from "../services/blocklist.js";
import { notifyQueueChanged, registerQueueStreamClient, unregisterQueueStreamClient } from "../services/realtime.js";
import { DISCOGRAPHY_SEARCH_KEY, loadDelayProfiles, markQueueImportFailed, markQueueImportStarted, pickDelayProfile, queueClientNote, tagIdsForMediaItem } from "../services/scheduler.js";
import { queueTargetIds } from "../services/discography.js";
import { COLLECTION_SEARCH_KEY } from "../services/bookCollections.js";
import { delayMinutesFor } from "../services/delayHold.js";
import { forgetPending, loadPending, PENDING_MAX_AGE_DAYS, removePending } from "../services/pendingStore.js";
import { parseReleaseTitle } from "../services/releaseParser.js";
import { ageMinutesOf } from "../services/releaseDecision.js";
import { manualGrab } from "./search.js";
import { getSetting } from "../services/settingsStore.js";
import { wakeLeaf, wakeSeason } from "../services/searchBackoff.js";
import { log } from "../services/logger.js";
import { queueHistoryFields } from "../services/queueHistory.js";
import { getRssDecision, listRssDecisions, updateRssDecision } from "../services/rssDecisions.js";
import { judgeMappedRelease } from "../services/rssSync.js";
import { cleanTitle, storeAliases } from "../services/releaseAliases.js";
import { resetSearchBackoff } from "../services/searchBackoff.js";
import { auditActor, logAuditEvent } from "../services/audit.js";
import { parsePayload } from "../services/throttlearr/gate.js";
import { identityTargetFor } from "../services/releaseAliases.js";
import { identityModeFor, releaseIdentifiesTarget } from "../services/releaseIdentity.js";
import { usesQualityTiers } from "../services/quality.js";
import { moveHeldToTop, releaseHeldNow, resetHeldPriority } from "../services/throttlearr/actions.js";

export const activityRouter = Router();

/** The fewest letters a release name needs to be taught as a title's alias from the RSS decisions list. */
const ALIAS_MIN_LETTERS = 3;
activityRouter.use(requireAdmin);

/** Ids per IN list: far below SQLite's variable limit, so the number of queries stays one for any realistic number of rows. */
const IN_LIST_CHUNK = 500;

/** The rows of a table with the given ids, in one query per chunk of ids. */
async function rowsById<T extends { id: number }>(table: string, columns: string, column: string, ids: number[]): Promise<Map<number, T>> {
  const unique = [...new Set(ids)];
  const found = new Map<number, T>();
  for (let i = 0; i < unique.length; i += IN_LIST_CHUNK) {
    const chunk = unique.slice(i, i + IN_LIST_CHUNK);
    const rows = (await db.prepare(`SELECT ${columns} FROM ${table} WHERE ${column} IN (${chunk.map(() => "?").join(", ")})`).all(...chunk)) as T[];
    for (const row of rows) found.set(Number(row.id), row);
  }
  return found;
}

/** The tag ids of each of the given titles. */
async function tagIdsByMediaItem(mediaItemIds: number[]): Promise<Map<number, number[]>> {
  const unique = [...new Set(mediaItemIds)];
  const byItem = new Map<number, number[]>();
  for (let i = 0; i < unique.length; i += IN_LIST_CHUNK) {
    const chunk = unique.slice(i, i + IN_LIST_CHUNK);
    const rows = (await db
      .prepare(`SELECT media_item_id, tag_id FROM media_item_tags WHERE media_item_id IN (${chunk.map(() => "?").join(", ")})`)
      .all(...chunk)) as { media_item_id: number; tag_id: number }[];
    for (const row of rows) byItem.set(Number(row.media_item_id), [...(byItem.get(Number(row.media_item_id)) ?? []), Number(row.tag_id)]);
  }
  return byItem;
}

/** The library item a queue row is for, in words: the title, its year, and the part of it the grab covers. */
interface LibraryMatch {
  mediaItemId: number;
  title: string;
  year: number | null;
  type: string;
  /** The episode ("S02E05 · Title"), the album or book, or the season a pack covers; null when the grab is for the whole title. */
  label: string | null;
  /** Why the release's own name does not name this library item (judged by the name alone, whatever an indexer's id said), or
   * null when it does, or when the type is not judged by name. A wrong film or show grabbed on an indexer's say-so shows here. */
  nameMismatch: string | null;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** The library item (and part of it) of each queue row, by queue id, in three queries per page. */
async function libraryMatchesFor(rows: any[]): Promise<Map<number, LibraryMatch>> {
  const items = await rowsById<{ id: number; title: string; year: number | null; type: string; external_ids: string | null }>(
    "media_items",
    "id, title, year, type, external_ids",
    "id",
    rows.map((r) => Number(r.media_item_id))
  );
  const episodes = await rowsById<{ id: number; season_number: number; episode_number: number; title: string | null }>(
    "episodes",
    "id, season_number, episode_number, title",
    "id",
    rows.filter((r) => r.episode_id != null).map((r) => Number(r.episode_id))
  );
  const parts = await rowsById<{ id: number; title: string | null }>(
    "sub_items",
    "id, title",
    "id",
    rows.filter((r) => r.sub_item_id != null).map((r) => Number(r.sub_item_id))
  );
  const out = new Map<number, LibraryMatch>();
  // The identity target of each library item is built once, however many queue rows are for it.
  const targets = new Map<number, Awaited<ReturnType<typeof identityTargetFor>> | null>();
  const nameMismatchOf = async (row: any, item: { id: number; title: string; year: number | null; type: string; external_ids: string | null }): Promise<string | null> => {
    if (!usesQualityTiers(item.type) || identityModeFor(item.type) === "off") return null;
    try {
      let target = targets.get(Number(item.id));
      if (target === undefined) {
        target = await identityTargetFor({ id: Number(item.id), type: item.type, title: item.title, year: item.year == null ? null : Number(item.year), externalIds: item.external_ids });
        targets.set(Number(item.id), target);
      }
      if (!target) return null;
      const verdict = releaseIdentifiesTarget({ title: String(row.title) }, parseReleaseTitle(String(row.title)), target);
      return verdict.ok ? null : verdict.detail;
    } catch {
      return null; // a row that cannot be judged is shown without a flag
    }
  };
  for (const row of rows) {
    const item = items.get(Number(row.media_item_id));
    if (!item) continue;
    let label: string | null = null;
    if (row.episode_id != null) {
      const ep = episodes.get(Number(row.episode_id));
      if (ep) label = `S${pad2(Number(ep.season_number))}E${pad2(Number(ep.episode_number))}${ep.title ? ` · ${ep.title}` : ""}`;
    } else if (row.sub_item_id != null) {
      label = parts.get(Number(row.sub_item_id))?.title ?? null;
    } else if (row.season_number != null) {
      label = `Season ${Number(row.season_number)}`;
    }
    out.set(Number(row.id), {
      mediaItemId: Number(item.id),
      title: item.title,
      year: item.year == null ? null : Number(item.year),
      type: item.type,
      label,
      nameMismatch: await nameMismatchOf(row, item),
    });
  }
  return out;
}

/** What the page needs to show a grab Throttlearr holds (or is sending): why, since when, how important. Nothing for any other row. */
function gateFieldsOf(row: any): Record<string, unknown> {
  if (row.gate_state !== "held" && row.gate_state !== "releasing") return {};
  return {
    gateState: row.gate_state,
    gateReason: row.gate_reason ?? null,
    gateHeldAt: row.gate_held_at ?? null,
    gatePriority: Number(row.gate_priority ?? 0),
    gateClass: parsePayload(row.gate_payload)?.priorityClass ?? null,
  };
}

activityRouter.get(
  "/queue",
  asyncHandler(async (req, res) => {
    const limit = clampLimit(req.query.limit, 60, 500);
    const offset = clampOffset(req.query.offset);
    const total = ((await db.prepare("SELECT COUNT(*) AS c FROM queue").get()) as { c: number }).c;
    // id breaks added_at ties (one-second resolution, so a bulk search adds many rows per second):
    // Postgres orders tied rows differently from one page request to the next.
    const rows = await db.prepare("SELECT * FROM queue ORDER BY added_at DESC, id DESC LIMIT ? OFFSET ?").all(limit, offset);
    // The albums a queued discography (or the books a queued collection) is for, by queue row.
    const ids = rows.map((row) => Number((row as { id: number }).id));
    const libraryByQueue = await libraryMatchesFor(rows as any[]);
    const albumsByQueue = new Map<number, { id: number; title: string }[]>();
    if (ids.length > 0) {
      const links = (await db
        .prepare(
          `SELECT qt.queue_id, s.id, s.title FROM queue_targets qt JOIN sub_items s ON s.id = qt.sub_item_id WHERE qt.queue_id IN (${ids.map(() => "?").join(", ")}) ORDER BY s.release_date, s.id`
        )
        .all(...ids)) as { queue_id: number; id: number; title: string }[];
      for (const link of links) albumsByQueue.set(Number(link.queue_id), [...(albumsByQueue.get(Number(link.queue_id)) ?? []), { id: Number(link.id), title: link.title }]);
    }
    // What those children are called: books for an author's collection, albums otherwise.
    const typeById = albumsByQueue.size > 0 ? await rowsById<{ id: number; type: string }>("media_items", "id, type", "id", rows.filter((row) => albumsByQueue.has(Number((row as { id: number }).id))).map((row) => Number((row as { media_item_id: number }).media_item_id))) : new Map<number, { id: number; type: string }>();
    // clientNote: what the download client says beyond the progress (paused, waiting its turn, or a warning
    // such as a full download folder), when it says anything.
    res.json({
      items: rows.map((row) => {
        const queueId = Number((row as { id: number }).id);
        const albums = albumsByQueue.get(queueId);
        const targetKind = albums && typeById.get(Number((row as { media_item_id: number }).media_item_id))?.type === "author" ? "book" : "album";
        return { ...queueItemFromRow(row), clientNote: queueClientNote(queueId), ...(albums ? { albums, targetKind } : {}), ...gateFieldsOf(row), library: libraryByQueue.get(queueId) ?? null };
      }),
      total: Number(total),
    });
  })
);

/**
 * Releases a delay profile is holding back (Sonarr's pending queue items): each with its target, why it is
 * held, and when the delay ends. They are grabbed by themselves when it does; `grab` takes one now and
 * `delete` forgets it. Never returns a release's download link, which can carry an indexer key.
 */
activityRouter.get(
  "/pending",
  asyncHandler(async (_req, res) => {
    const rows = await loadPending();
    const delayProfiles = await loadDelayProfiles();
    const now = Date.now();
    const items: unknown[] = [];
    // Everything the rows refer to is read in one query per table, whatever the number of rows.
    const mediaById = await rowsById<{ id: number; title: string; type: string }>("media_items", "id, title, type", "id", rows.map((r) => r.mediaItemId));
    const episodesById = await rowsById<{ id: number; season_number: number; episode_number: number; title: string | null }>(
      "episodes",
      "id, season_number, episode_number, title",
      "id",
      rows.filter((r) => r.leafTable === "episodes").map((r) => r.leafId)
    );
    const subItemsById = await rowsById<{ id: number; title: string }>("sub_items", "id, title", "id", rows.filter((r) => r.leafTable === "sub_items").map((r) => r.leafId));
    const tagsByItem = await tagIdsByMediaItem(rows.map((r) => r.mediaItemId));
    for (const row of rows) {
      const media = mediaById.get(row.mediaItemId);
      if (!media) continue;
      let target: string | null = null;
      if (row.leafTable === "episodes") {
        const ep = episodesById.get(row.leafId);
        if (ep) target = `S${String(ep.season_number).padStart(2, "0")}E${String(ep.episode_number).padStart(2, "0")}${ep.title ? ` ${ep.title}` : ""}`;
      } else if (row.leafTable === "sub_items") {
        target = subItemsById.get(row.leafId)?.title ?? null;
      }
      const profile = pickDelayProfile(delayProfiles, tagsByItem.get(row.mediaItemId) ?? []);
      const protocol = row.release.protocol;
      const delay = profile && (protocol === "torrent" || protocol === "usenet") ? delayMinutesFor(profile, protocol) : 0;
      const age = ageMinutesOf(row.release.publishDate, now);
      const firstSeen = Date.parse(row.firstSeenAt.includes("T") ? row.firstSeenAt : `${row.firstSeenAt.replace(" ", "T")}Z`);
      items.push({
        id: row.id,
        mediaItemId: row.mediaItemId,
        mediaTitle: media.title,
        mediaType: media.type,
        target,
        reason: "delay",
        delayMinutes: delay,
        readyInMinutes: delay > 0 && age != null ? Math.max(0, delay - age) : null,
        firstSeenAt: row.firstSeenAt,
        expiresAt: Number.isFinite(firstSeen) ? new Date(firstSeen + PENDING_MAX_AGE_DAYS * 86_400_000).toISOString() : null,
        release: {
          title: row.release.title,
          size: Number.isFinite(row.release.size) ? row.release.size : null,
          protocol,
          indexerName: row.release.indexerName,
          publishDate: row.release.publishDate,
          seeders: row.release.seeders,
          quality: parseReleaseTitle(row.release.title).quality,
        },
      });
    }
    res.json({ items, total: items.length });
  })
);

activityRouter.post(
  "/pending/:id/grab",
  asyncHandler(async (req, res) => {
    const row = (await loadPending()).find((p) => p.id === Number(req.params.id));
    if (!row) throw new HttpError(404, "That release is not waiting any more");
    // The target can be gone since the release was held (a refresh drops an episode): nothing to grab it for.
    if (row.leafTable === "episodes" || row.leafTable === "sub_items") {
      const leaf = await db.prepare(`SELECT id FROM ${row.leafTable} WHERE id = ?`).get(row.leafId);
      if (!leaf) {
        await removePending(row.id);
        throw new HttpError(404, "What this release was held for no longer exists, so it was forgotten");
      }
    }
    const queued = await manualGrab(row.mediaItemId, {
      ...row.release,
      episodeId: row.leafTable === "episodes" ? row.leafId : undefined,
      subItemId: row.leafTable === "sub_items" ? row.leafId : undefined,
    });
    await removePending(row.id);
    res.status(201).json(queued);
  })
);

activityRouter.delete(
  "/pending/:id",
  asyncHandler(async (req, res) => {
    const row = (await loadPending()).find((p) => p.id === Number(req.params.id));
    if (!row) throw new HttpError(404, "That release is not waiting any more");
    // Remembered for as long as the delay would have held it (plus a day), or the next search or RSS sync would hold it again.
    const profile = pickDelayProfile(await loadDelayProfiles(), await tagIdsForMediaItem(row.mediaItemId));
    const protocol = row.release.protocol;
    const delay = profile && (protocol === "torrent" || protocol === "usenet") ? delayMinutesFor(profile, protocol) : 0;
    await forgetPending(row, delay);
    res.status(204).send();
  })
);

const RSS_OUTCOMES = ["grabbed", "held", "rejected", "unmatched", "skipped"];

/**
 * The newest releases the RSS sync judged, with what it decided and why (Starr's release list with no search behind
 * it). Query: limit, offset, outcome (one of grabbed, held, rejected, unmatched, skipped). Never returns a release's
 * download link, which can carry an indexer key.
 */
activityRouter.get(
  "/rss-decisions",
  asyncHandler(async (req, res) => {
    const outcome = typeof req.query.outcome === "string" && RSS_OUTCOMES.includes(req.query.outcome) ? req.query.outcome : null;
    res.json(await listRssDecisions({ limit: clampLimit(req.query.limit, 50, 200), offset: clampOffset(req.query.offset), outcome }));
  })
);

/**
 * The "map to" step for a release the RSS sync could not place (Starr's override of what a release maps to). Body:
 * { mediaItemId, episodeId?, subItemId? }. The name the release goes by is taught to that title as an alias, so the
 * feeds' next releases of it are placed by themselves, and this one release is judged again at once, as a sync would
 * (grabbed when it passes, else the reason it does not); an episode or sub-item holds the release to that target
 * whatever its numbering says. Answers the release's new row.
 */
activityRouter.post(
  "/rss-decisions/:id/map",
  asyncHandler(async (req, res) => {
    const found = await getRssDecision(Number(req.params.id));
    if (!found) throw new HttpError(404, "That release is not in the list any more");
    if (!found.release) throw new HttpError(409, "That release was not kept, so it cannot be judged again");
    const mediaItemId = Number(req.body?.mediaItemId);
    const item = Number.isInteger(mediaItemId) ? ((await db.prepare("SELECT id, title FROM media_items WHERE id = ?").get(mediaItemId)) as { id: number; title: string } | undefined) : undefined;
    if (!item) throw new HttpError(404, "Media item not found");
    const episodeId = req.body?.episodeId == null ? null : Number(req.body.episodeId);
    const subItemId = req.body?.subItemId == null ? null : Number(req.body.subItemId);
    if (episodeId != null && subItemId != null) throw new HttpError(400, "Give an episode or a sub-item, not both");
    if (episodeId != null && !(await db.prepare("SELECT id FROM episodes WHERE id = ? AND media_item_id = ?").get(episodeId, item.id))) throw new HttpError(404, "Episode not found for that title");
    if (subItemId != null && !(await db.prepare("SELECT id FROM sub_items WHERE id = ? AND media_item_id = ?").get(subItemId, item.id))) throw new HttpError(404, "Sub-item not found for that title");

    const parsed = parseReleaseTitle(found.release.title);
    if (parsed.rejected || !parsed.title) throw new HttpError(400, "The release name has no title to teach");
    // The name comes from an indexer's release, so it is checked before it is taught: a name of one short word, or
    // one that another title of the library already goes by, would make later releases of that title match this one.
    const aliasKey = cleanTitle(parsed.title);
    if ([...aliasKey].length < ALIAS_MIN_LETTERS) {
      throw new HttpError(409, `The release name "${parsed.title}" is shorter than ${ALIAS_MIN_LETTERS} letters, so it is too generic to teach as a name for "${item.title}"`);
    }
    const sameName = (await db
      .prepare(
        `SELECT m.id, m.title FROM media_item_titles t JOIN media_items m ON m.id = t.media_item_id WHERE t.clean_title = ? AND t.media_item_id <> ? LIMIT 1`
      )
      .get(aliasKey, item.id)) as { id: number; title: string } | undefined;
    const otherTitles = sameName ? [] : ((await db.prepare("SELECT id, title FROM media_items WHERE id <> ?").all(item.id)) as { id: number; title: string }[]);
    const clash = sameName ?? otherTitles.find((o) => cleanTitle(o.title) === aliasKey);
    if (clash) {
      throw new HttpError(409, `The release name "${parsed.title}" is already the name of "${clash.title}" (item ${clash.id}), so it cannot also be taught as a name for "${item.title}"`);
    }
    const added = await storeAliases(item.id, [parsed.title], "user");
    if (added > 0) {
      await resetSearchBackoff(item.id);
      const actor = auditActor(req);
      logAuditEvent(actor.userId, actor.username, "media_alias_added", `"${item.title}" ← "${parsed.title}" (mapped from a feed release)`);
    }
    const judged = await judgeMappedRelease(found.release, { mediaItemId: item.id, episodeId, subItemId });
    await updateRssDecision(found.row.id, judged);
    const updated = await getRssDecision(found.row.id);
    res.json({ ...updated!.row, aliasAdded: added > 0, alias: parsed.title });
  })
);

/**
 * Server-Sent Events channel for live queue updates (see services/realtime.ts) — the Activity page
 * opens this once and re-fetches GET /queue whenever a "queue" event arrives, instead of polling on
 * a fixed timer. Auth goes through the same requireAuth middleware as every other /api route — an
 * EventSource can't set the X-Api-Key/X-Session-Token headers, so the browser opens it with a
 * single-use `?ticket=` from POST /api/auth/stream-ticket, and requireAuth drops the connection once
 * the credential behind it is revoked (see middleware/auth.ts).
 */
activityRouter.get("/stream", (req, res) => {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    // An nginx-based reverse proxy of the user's own (SWAG, Nginx Proxy Manager) buffers the stream otherwise.
    "X-Accel-Buffering": "no",
  });
  res.write(": connected\n\n");
  registerQueueStreamClient(res);

  // Keeps the connection from being silently dropped by an idle-timeout proxy between the browser
  // and this server (nginx in the :web/:combined images, or a reverse proxy on Unraid).
  const heartbeat = setInterval(() => {
    try {
      res.write(": ping\n\n");
    } catch {
      clearInterval(heartbeat);
    }
  }, 30_000);

  req.on("close", () => {
    clearInterval(heartbeat);
    unregisterQueueStreamClient(res);
  });
});

interface QueueRowTiming {
  status: string;
  updated_at: string;
  /** The database's own clock, read in the same query as updated_at. */
  db_now: string;
}

const POLL_TIMESTAMP_MARGIN_MS = 2000;

function parseDbTimestamp(value: string): number {
  const iso = value.includes("T") ? value : value.replace(" ", "T");
  return Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(iso) ? iso : `${iso}Z`);
}

/**
 * The queue poller marks a row completed and imports it inline in the same run (or marks it failed
 * and grabs a replacement) without taking the per-row import lock, so a row it moved during its
 * current run may still be in its hands. Rows it hasn't touched this run are idle, however long the
 * run takes. Compared on the database's clock (how long ago the row changed vs. how long the run has
 * been going), since a Postgres server's clock needn't match this process's; the margin covers
 * updated_at's one-second resolution.
 */
function pollerMayOwnQueueRow(row: QueueRowTiming): boolean {
  if (row.status !== "completed" && row.status !== "failed") return false;
  if (!isJobRunning("queuePoll")) return false;
  const startedAt = listJobs().find((job) => job.key === "queuePoll")?.startedAt;
  const runningForMs = startedAt ? Date.now() - Date.parse(startedAt) : NaN;
  const sinceUpdateMs = parseDbTimestamp(row.db_now) - parseDbTimestamp(row.updated_at);
  if (!Number.isFinite(runningForMs) || !Number.isFinite(sinceUpdateMs)) return true;
  return sinceUpdateMs <= runningForMs + POLL_TIMESTAMP_MARGIN_MS;
}

const POLLER_BUSY_MESSAGE = "The queue poller is handling this download — try again in a moment";

/**
 * Radarr/Sonarr-style "Remove and Blocklist" — pass `?blocklist=1` to add the release to this
 * media item's blocklist (see routes/blocklist.ts) in the same call, instead of removing from the
 * queue and blocklisting separately by hand across two pages. Like Radarr/Sonarr, the download is
 * also removed from its client unless `?removeFromClient=0`: left there, it would keep downloading
 * and seeding with nothing left to import or clean it up. Refused (409) while the row is being
 * imported, since the client would delete the files the import is still copying. When the client
 * refuses or cannot be reached the row still goes, and the answer is 200 with `warnings` instead of
 * 204: the download is still running there and nothing tracks it any more.
 */
activityRouter.delete(
  "/queue/:id",
  asyncHandler(async (req, res) => {
    const queueRow = (await db
      .prepare(`SELECT *, ${nowExpr(db)} AS db_now FROM queue WHERE id = ?`)
      .get(req.params.id)) as any;
    if (!queueRow) throw new HttpError(404, "Queue item not found");
    if (pollerMayOwnQueueRow(queueRow)) throw new HttpError(409, POLLER_BUSY_MESSAGE);

    let rowChanged = false;
    let clientWarning: string | null = null;
    // A discography's albums, read while the row is there to be read: deleting the row deletes the list.
    const discographyTargets = await queueTargetIds(Number(queueRow.id));
    const ran = await withQueueImportLock(Number(queueRow.id), async () => {
      // The row goes first, and only if the poller hasn't moved it since it was read: a row the
      // poller has just marked completed is being imported inline, and once the row is gone the
      // poller's import of it stops before copying anything the client is about to delete.
      const deleted = await db.prepare("DELETE FROM queue WHERE id = ? AND status = ?").run(queueRow.id, queueRow.status);
      if (deleted.changes === 0) {
        rowChanged = true;
        return;
      }

      if (req.query.blocklist === "1") {
        await addToBlocklist({
          mediaItemId: queueRow.media_item_id,
          releaseTitle: queueRow.title,
          indexerId: queueRow.indexer_id,
          reason: "Removed from queue by admin",
          protocol: queueRow.protocol,
          size: queueRow.size,
          publishDate: queueRow.publish_date,
          infoHash: queueRow.info_hash,
        });
        // Sonarr's Remove & Blocklist searches for a replacement (its "skip redownload" turns that off): the target's
        // search wait is dropped, so the next scheduled search looks at once.
        if (req.query.skipRedownload !== "1") {
          // Only this target: the rest of the show keeps its own wait.
          if (queueRow.episode_id) await wakeLeaf("episodes", Number(queueRow.episode_id));
          else if (queueRow.sub_item_id) await wakeLeaf("sub_items", Number(queueRow.sub_item_id));
          else if (discographyTargets.length > 0) {
            for (const id of discographyTargets) await wakeLeaf("sub_items", id);
            await wakeSeason(Number(queueRow.media_item_id), DISCOGRAPHY_SEARCH_KEY);
            await wakeSeason(Number(queueRow.media_item_id), COLLECTION_SEARCH_KEY);
          }
          else if (queueRow.season_number != null) await wakeSeason(Number(queueRow.media_item_id), Number(queueRow.season_number));
          else await wakeLeaf("media_items", Number(queueRow.media_item_id));
        }
      }
      if (req.query.removeFromClient !== "0" && queueRow.download_client_id && queueRow.download_id) {
        // Another row can point at the same download (one season pack grabbed for two targets); it
        // still needs that data.
        const sharing = (await db
          .prepare("SELECT COUNT(*) AS c FROM queue WHERE download_client_id = ? AND download_id = ? AND id <> ?")
          .get(queueRow.download_client_id, queueRow.download_id, queueRow.id)) as { c: number | string };
        // Symlinked library files point into the client's data, and files already imported can be
        // links into this very download (the same pack re-added for another target), so only the
        // torrent/job itself goes.
        const deleteData = getSetting("importStrategy") !== "symlink";
        if (Number(sharing.c) === 0) {
          try {
            await removeQueueItemDownloadOrThrow(queueItemFromRow(queueRow), deleteData);
          } catch (err) {
            log.warn(`[activity] "${queueRow.title}" left the queue but not its download client:`, (err as Error).message);
            clientWarning = `"${queueRow.title}" was removed from the queue, but not from its download client, where it may still be running (${(err as Error).message}). Remove it there by hand.`;
          }
        }
      }

      // Written after the client was asked, so it only says the download left the client when it did.
      await db.prepare("INSERT INTO history (media_item_id, event_type, data, episode_id, sub_item_id, season_number) VALUES (?, 'removed', ?, ?, ?, ?)").run(
        queueRow.media_item_id,
        JSON.stringify({
          ...queueHistoryFields(queueItemFromRow(queueRow)),
          reason: req.query.blocklist === "1" ? "Removed from the queue and blocklisted by an admin" : "Removed from the queue by an admin",
          blocklisted: req.query.blocklist === "1",
          removedFromClient: req.query.removeFromClient !== "0" && !clientWarning,
        }),
        queueRow.episode_id ?? null,
        queueRow.sub_item_id ?? null,
        queueRow.season_number ?? null
      );
    });
    if (!ran) throw new HttpError(409, "This download is being imported — try again once that finishes");
    if (rowChanged) throw new HttpError(409, "This download changed while it was being removed — refresh and try again");
    notifyQueueChanged();
    if (clientWarning) {
      res.json({ deleted: true, warnings: [clientWarning] });
      return;
    }
    res.status(204).send();
  })
);

/**
 * Not every download client backend has a real queue to reorder — the in-process http/ytdlp
 * adapters have none (the scheduler just caps how many direct downloads run at once, see
 * MAX_ACTIVE_DIRECT_DOWNLOADS in services/scheduler.ts) — so this 400s cleanly instead of
 * silently no-op'ing when the underlying client type doesn't implement `setPriority`.
 */
activityRouter.post(
  "/queue/:id/priority",
  asyncHandler(async (req, res) => {
    const priority = req.body?.priority === "top" ? "top" : "normal";
    const queueRow = (await db.prepare("SELECT * FROM queue WHERE id = ?").get(req.params.id)) as any;
    if (!queueRow) throw new HttpError(404, "Queue item not found");
    // A grab Throttlearr is holding has no download at the client yet: "top" puts it first in line to be sent.
    if (queueRow.gate_state === "held") {
      const done = priority === "top" ? await moveHeldToTop(Number(queueRow.id)) : await resetHeldPriority(Number(queueRow.id));
      if (done === "not-held") throw new HttpError(409, "This grab has just been sent or removed");
      notifyQueueChanged();
      res.json({ ok: true });
      return;
    }
    if (queueRow.gate_state === "releasing") throw new HttpError(409, "This grab is being sent to its download client");
    if (!queueRow.download_client_id || !queueRow.download_id) {
      throw new HttpError(400, "This queue item has no associated download client");
    }
    const clientRow = await db.prepare("SELECT * FROM download_clients WHERE id = ?").get(queueRow.download_client_id);
    if (!clientRow) throw new HttpError(404, "Download client not found");
    const client = downloadClientFromRow(clientRow) as any;

    const adapter = getDownloadClientAdapter(client.type);
    if (!adapter.setPriority) {
      throw new HttpError(400, `Reordering isn't supported for "${client.type}" download clients`);
    }
    await adapter.setPriority(client, queueRow.download_id, priority);
    notifyQueueChanged();
    res.json({ ok: true });
  })
);

/**
 * Sends a grab Throttlearr is holding now, whatever its client's limits say. A client that is down keeps the grab
 * held (503); a release the client refuses is failed, blocklisted and searched for again like any refused grab.
 */
activityRouter.post(
  "/queue/:id/release-now",
  asyncHandler(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) throw new HttpError(404, "Queue item not found");
    const outcome = await releaseHeldNow(id);
    if (outcome === "not-held") throw new HttpError(409, "This grab is not being held");
    if (outcome === "client-off") throw new HttpError(409, "Its download client is switched off or gone");
    if (outcome === "client-down") throw new HttpError(503, "The download client did not answer; the grab stays held");
    if (outcome === "failed") throw new HttpError(422, "The download client refused this release; it was blocklisted and another is searched for");
    res.json({ ok: true, released: outcome === "released" });
  })
);

/**
 * Runs an admin-triggered import of a queue row, refusing (409) while anything else may be importing
 * the same row: a second concurrent import races the first on the same source files, and whichever
 * finishes first deletes the row and the client's data while the other is still copying. A queued or
 * downloading row still belongs to the poller, which imports it itself the moment its client reports
 * it complete. The import is marked on the row while it runs, so one a restart cuts off is retried
 * by the poller like its own, except a `manual` one (a file and quality the admin chose), which is
 * left for the admin (see resumeInterruptedImports in services/scheduler.ts).
 */
async function runAdminImport(queueId: number, importFn: () => Promise<void>, manual = false): Promise<void> {
  const queueRow = Number.isInteger(queueId)
    ? ((await db
        .prepare(`SELECT status, updated_at, ${nowExpr(db)} AS db_now FROM queue WHERE id = ?`)
        .get(queueId)) as QueueRowTiming | undefined)
    : undefined;
  if (!queueRow) throw new HttpError(404, "Queue item not found");
  if (queueRow.status === "queued" || queueRow.status === "downloading") {
    throw new HttpError(409, "This download hasn't finished yet");
  }
  if (pollerMayOwnQueueRow(queueRow)) throw new HttpError(409, POLLER_BUSY_MESSAGE);
  let ran: boolean;
  try {
    ran = await withQueueImportLock(queueId, async () => {
      await markQueueImportStarted(queueId, manual);
      try {
        await importFn();
      } catch (err) {
        await markQueueImportFailed(queueId, err);
        throw err;
      }
    });
  } catch (err) {
    throw new HttpError(422, (err as Error).message);
  }
  if (!ran) throw new HttpError(409, "This download is already being imported");
}

/** Re-runs the automatic importer against a queue item — for a "completed" or "failed" row whose
 * file wasn't found or matched the first time (e.g. it finished extracting/repairing moments after
 * AoNarr gave up, or a transient filesystem hiccup) but should resolve cleanly now without needing
 * the admin to pick a file by hand. */
activityRouter.post(
  "/queue/:id/retry-import",
  asyncHandler(async (req, res) => {
    const queueId = Number(req.params.id);
    await runAdminImport(queueId, () => importQueueItem(queueId));
    res.json({ ok: true });
  })
);

/** Lists files in the downloads directory that could plausibly be this queue item's download, for
 * the Activity page's "Manual import..." picker — same extension universe the automatic matcher
 * searches, just without its fuzzy-match score cutoff, since the admin is choosing by eye. */
activityRouter.get(
  "/queue/:id/import-candidates",
  asyncHandler(async (req, res) => {
    const queueRow = (await db.prepare("SELECT * FROM queue WHERE id = ?").get(req.params.id)) as any;
    if (!queueRow) throw new HttpError(404, "Queue item not found");
    const mediaRow = await db.prepare("SELECT * FROM media_items WHERE id = ?").get(queueRow.media_item_id);
    if (!mediaRow) throw new HttpError(404, "Media item not found");
    const item = mediaItemFromRow(mediaRow);
    res.json(listDownloadedFileCandidates(item.type));
  })
);

/** Imports a queue item using an explicit file path the admin picked, bypassing the automatic
 * fuzzy title match entirely — the escape hatch for when it can't find or misidentifies the file
 * on its own. For a collection of books, `importAll: true` imports everything matched in the file's folder. */
activityRouter.post(
  "/queue/:id/manual-import",
  asyncHandler(async (req, res) => {
    const sourceFile = req.body?.sourceFile;
    if (!sourceFile || typeof sourceFile !== "string") throw new HttpError(400, "sourceFile is required");
    const overrideQuality = typeof req.body?.quality === "string" && req.body.quality ? req.body.quality : undefined;
    const queueId = Number(req.params.id);
    // `mode`: "move", "copy", "hardlink" or "symlink" for this import alone, as on the other manual import; without it the
    // import strategy setting decides. An unknown mode is a 400, not a silent move.
    const mode = importModeOf(req.body?.mode);
    if (req.body?.preview === true) {
      // What would be placed where, and the warnings, without moving anything or taking the row's import lock.
      const queueRow = Number.isInteger(queueId) ? await db.prepare("SELECT id FROM queue WHERE id = ?").get(queueId) : undefined;
      if (!queueRow) throw new HttpError(404, "Queue item not found");
      try {
        const preview = await withImportStrategy(mode, () => previewQueueManualImport(queueId, sourceFile, overrideQuality));
        res.json({ preview: true, ...preview });
      } catch (err) {
        throw new HttpError(422, (err as Error).message);
      }
      return;
    }
    // `importAll`: for a collection of books, the file picked stands for its whole folder, and every book of it that matches is
    // imported, not just the one file (a torrent's folder is often not named like its release, so the pick is what trusts it).
    const importAll = req.body?.importAll === true;
    await runAdminImport(queueId, () => withImportStrategy(mode, () => (importAll ? importQueueItem(queueId, sourceFile, overrideQuality, true) : importQueueItem(queueId, sourceFile, overrideQuality))), true);
    res.json({ ok: true });
  })
);

/** Radarr/Sonarr-style global History page — every grab/import/failure event across the whole
 * library, newest first, filterable by event type/media type/date range. Joins media_items for
 * title/type so the page doesn't need a second round-trip per row; still returns the raw history
 * columns (mediaItemFromRow-style mapping isn't needed here since only title/type are used). */
activityRouter.get(
  "/history",
  asyncHandler(async (req, res) => {
    const { eventType, mediaType, since } = req.query as { eventType?: string; mediaType?: string; since?: string };
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (eventType) {
      conditions.push("h.event_type = ?");
      params.push(eventType);
    }
    if (mediaType) {
      conditions.push("m.type = ?");
      params.push(mediaType);
    }
    if (since) {
      conditions.push("h.created_at >= ?");
      params.push(since);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = clampLimit(req.query.limit, 60, 500);
    const offset = clampOffset(req.query.offset);

    // Same filter conditions as the main query below — a plain COUNT(*) of the unfiltered table
    // would always report the whole history size regardless of eventType/mediaType/since, so the
    // Pagination control's "Page X of Y (N total)" would be wrong the moment any filter is active.
    const total = (
      (await db
        .prepare(`SELECT COUNT(*) AS c FROM history h JOIN media_items m ON m.id = h.media_item_id ${where}`)
        .get(...params)) as { c: number }
    ).c;

    const rows = (await db
      .prepare(
        `SELECT h.id, h.media_item_id AS "mediaItemId", h.event_type AS "eventType", h.data, h.created_at AS "createdAt",
                m.title AS "mediaTitle", m.type AS "mediaType"
         FROM history h JOIN media_items m ON m.id = h.media_item_id
         ${where}
         ORDER BY h.created_at DESC LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset)) as any[];
    res.json({ items: rows, total: Number(total) });
  })
);

interface TimelineEntry {
  timestamp: string;
  type: string;
  title: string;
  detail: string | null;
  /** For a grab: how it came about ("interactive" is a release picked by hand). */
  source?: string | null;
  /** For a grab: the admin grabbed a release the list had rejected. */
  forced?: boolean;
}

/**
 * One merged, chronological feed across everything that happens in the library — grabs,
 * imports, failures, auto-archival, and request submissions/approvals/rejections — instead of
 * checking Activity, Requests, and System separately to piece together "what happened recently."
 *
 * `history` and `requests` are two different tables with no shared sort key, so real offset
 * pagination over their merge fetches the top `offset + limit` rows from EACH source (each already
 * sorted DESC by its own timestamp — that's enough to guarantee the true top `offset + limit` of the
 * merged set), merges + re-sorts just that window, then slices out the requested page. `requests`
 * is ordered by `COALESCE(resolved_at, created_at)`, not just `created_at` — a request contributes
 * a second timeline entry timestamped by the separate, later `resolved_at` column once it's
 * approved/rejected, so an old request resolved moments ago still needs to sort near the top for
 * that entry to make it into the fetched window. `total` is a
 * simple sum of both tables' raw row counts rather than the true merged-entry count (a resolved
 * request contributes two entries — "requested" and "approved"/"rejected" — for one row), which is
 * an accepted approximation rather than a precise count.
 */
activityRouter.get(
  "/timeline",
  asyncHandler(async (req, res) => {
    const limit = clampLimit(req.query.limit, 60, 500);
    const offset = clampOffset(req.query.offset);
    const fetchCount = offset + limit;

    const historyRows = (await db
      .prepare(
        `SELECT h.event_type AS "eventType", h.data, h.created_at AS "createdAt", m.title AS "mediaTitle"
         FROM history h JOIN media_items m ON m.id = h.media_item_id
         ORDER BY h.created_at DESC LIMIT ?`
      )
      .all(fetchCount)) as { eventType: string; data: string | null; createdAt: string; mediaTitle: string }[];

    const entries: TimelineEntry[] = historyRows.map((row) => {
      let detail: string | null = null;
      let source: string | null = null;
      let forced = false;
      try {
        const parsed = row.data ? JSON.parse(row.data) : null;
        detail = parsed?.title ?? parsed?.fileName ?? parsed?.reason ?? null;
        if (row.eventType === "grabbed" && typeof parsed?.grabSource === "string") source = parsed.grabSource;
        forced = parsed?.forced === true;
      } catch {
        detail = null;
      }
      return { timestamp: row.createdAt, type: row.eventType, title: row.mediaTitle, detail, ...(source ? { source } : {}), ...(forced ? { forced } : {}) };
    });

    const requestRows = (await db
      .prepare(`SELECT * FROM requests ORDER BY COALESCE(resolved_at, created_at) DESC LIMIT ?`)
      .all(fetchCount)) as any[];
    for (const r of requestRows) {
      entries.push({ timestamp: r.created_at, type: "requested", title: r.title, detail: null });
      if (r.resolved_at && r.status !== "pending") {
        entries.push({
          timestamp: r.resolved_at,
          type: r.status === "approved" ? "request_approved" : "request_rejected",
          title: r.title,
          detail: null,
        });
      }
    }

    entries.sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));

    const historyTotal = ((await db.prepare("SELECT COUNT(*) AS c FROM history").get()) as { c: number }).c;
    const requestsTotal = ((await db.prepare("SELECT COUNT(*) AS c FROM requests").get()) as { c: number }).c;
    const total = Number(historyTotal) + Number(requestsTotal);

    res.json({ items: entries.slice(offset, offset + limit), total });
  })
);
