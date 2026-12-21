import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { Link, useLocation, useNavigate, useNavigationType, useParams, useSearchParams } from "react-router-dom";
import { api, downloadFile, uploadFormFile } from "../api/client.js";
import { useAuth } from "../context/AuthContext.js";
import { useBackgroundJobs } from "../context/BackgroundJobsContext.js";
import { mediaTypesLoaded, useMediaTypes } from "../hooks/useMediaTypes.js";
import type { CustomColumn, LibraryGroup, MediaItem, QualityProfile, RootFolder, SavedLibraryView, Tag } from "../types.js";
import { formatBytes, formatDuration } from "../utils/format.js";
import { formatCalendarDate, formatDate } from "../utils/dateFormat.js";
import DropdownMenu from "../components/DropdownMenu.js";
import Modal from "../components/Modal.js";
import MonitorToggle from "../components/MonitorToggle.js";
import RenamePreviewModal from "../components/RenamePreviewModal.js";
import { PlusCircleIcon, CheckSquareIcon, SlashIcon, ZapIcon, RotateCcwIcon, SearchIcon, DownloadIcon, GlobeIcon } from "../components/NavIcons.js";
import { PencilIcon, XIcon, CheckIcon, SaveIcon, TrashIcon, FolderIcon, ChevronLeftIcon, ChevronRightIcon, GridIcon, RowsIcon, TableIcon, FilterIcon } from "../components/ActionIcons.js";
import { PageToolbar, ToolbarButton, ToolbarSeparator } from "../components/PageToolbar.js";
import { notify } from "../utils/notify.js";
import { confirmDialog } from "../utils/confirmDialog.js";
import { deleteFilesLabel } from "../utils/deleteFilesLabel.js";
import { promptDialog } from "../utils/promptDialog.js";

type SortKey = "title" | "year" | "added" | "status" | "monitored" | "quality" | "contentRating" | "releaseDate" | "path" | "sizeOnDisk";
type ViewMode = "poster" | "overview" | "list";
type PosterSize = "xsmall" | "small" | "medium" | "large" | "xlarge";
type StatusFilter = "all" | "monitored" | "unmonitored" | "missing" | "downloaded" | "unmatched" | "cutoffUnmet" | "filenameMismatch";

/** Page size options for the server-side-paginated library grid/list, and the default when a type
 * has no saved preference yet — the "unmatched" status filter and every other sort/filter option
 * are applied server-side too (see server/src/services/mediaQuery.ts) so this only bounds how many
 * rows come down per request, not what's considered a match. */
const PAGE_SIZE_OPTIONS = [30, 60, 100, 250] as const;
const DEFAULT_PAGE_SIZE = 60;
/** Mirrors POST /search/bulk's per-request target cap (server/src/routes/search.ts). */
const BULK_SEARCH_MAX_TARGETS = 100;
const ALPHABET_LETTERS = ["#", ..."ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("")];

interface LibraryStats {
  total: number;
  haveCount: number;
  missingCount: number;
  childCount: number;
  childHaveCount: number;
  contentRatings: string[];
  genres: string[];
  /** How many items of this type still have their old, pre-episodic data structure (see
   * MediaItem.legacyShape) — only ever nonzero for course/adult. Drives the "Convert to Episodic"
   * toolbar button. */
  legacyCount: number;
}
const EMPTY_STATS: LibraryStats = {
  total: 0,
  haveCount: 0,
  missingCount: 0,
  childCount: 0,
  childHaveCount: 0,
  contentRatings: [],
  genres: [],
  legacyCount: 0,
};

const POSTER_SIZE_PX: Record<PosterSize, number> = { xsmall: 90, small: 120, medium: 160, large: 220, xlarge: 300 };

// "Title" is always shown (the primary column/label) — everything here is optional and
// user-toggleable, for both the list view's columns and the extra info line under each poster.
// Widened to a plain string (rather than a fixed union) so admin-defined custom columns (Settings
// → Configuration → Custom Columns) can slot in alongside the built-ins as "custom:<id>" keys.
type ExtraField = string;
const EXTRA_FIELD_LABELS: Record<string, string> = {
  year: "Year",
  status: "Status",
  monitored: "Monitored",
  quality: "Quality",
  contentRating: "Content rating",
  added: "Added",
  releaseDate: "Release date",
  path: "Path",
  sizeOnDisk: "Size on disk",
  studio: "Studio",
  duration: "Duration",
};
const DEFAULT_LIST_COLUMNS: ExtraField[] = ["year", "status", "monitored", "duration"];
const DEFAULT_POSTER_FIELDS: ExtraField[] = ["year", "status", "monitored", "duration"];

/** These three only ever have a value on a "single"-shape item (movie/rom/video/course/adult) —
 * `media_items.quality`/`.path`/`.size_bytes` are populated by importer.ts only when a file is
 * placed directly against the parent row (see schema.sql's comment on size_bytes), which for
 * "episodic" (series/anime/sports/ppv) and "collection" (music/books/comics/...) shapes never
 * happens — a file always belongs to a child episode/sub-item instead, and there's no per-child
 * size/quality/path tracking to roll up from. Offering these as togglable Poster info/Overview
 * info/Columns/Sort options on those library types looked like a real setting but silently did
 * nothing, since fieldValue() always returns "" for them there. */
const SINGLE_SHAPE_ONLY_FIELDS = new Set(["quality", "path", "sizeOnDisk"]);

/** `media_items.studio` is only ever populated for movies (TMDB's first-listed production company)
 * and adult (ThePornDB's site name) — server/src/services/libraryScan.ts's refresh path gates its
 * studio-fetch on `type === "movie"` specifically, and no other type's search/refresh path ever
 * writes it (ppv can pick one up via a manual TMDB-id paste, but never through normal search or the
 * refresh button, so it's excluded here too — same "never reliably populated" bar as the others).
 * Same class of bug as SINGLE_SHAPE_ONLY_FIELDS above: offering "Studio" as a toggle on every other
 * type looked like a real option but always rendered empty. PPV is included too — it can pick up a
 * studio via a manual TMDB-id paste even though normal search/refresh never sets one, so hiding the
 * option there would bury real data on the rare item that has it, worse than an occasionally-empty
 * toggle. */
const STUDIO_FIELD_TYPES = new Set(["movie", "adult", "ppv"]);

/** `media_items.runtimeMinutes` only means "this row's own duration" for movie/ppv — a single file
 * per item, one runtime. series/anime are "episodic" (one row per SHOW, not per episode) and do get
 * a runtimeMinutes value from TMDB/AniList too, but it's a typical single-EPISODE length, not the
 * show's own duration — showing a 22-minute sitcom's row as "Duration: 22m" would misrepresent a
 * 5-season show as shorter than a 2-hour movie. rom is "single"-shape like movie/ppv but no game
 * metadata provider (rawg/igdb/screenscraper/thegamesdb) supplies a runtime at all — games don't
 * have one — so it would always render empty. Every other type's duration (music tracks, audiobook/
 * podcast/video episodes) lives on a CHILD row (tracks/episodes/sub_items), not the parent row this
 * table shows one line per — no rollup for those exists today (see the comment on
 * SINGLE_SHAPE_ONLY_FIELDS above for the same "shape says single, but this field is never actually
 * populated" trap this list avoids repeating). */
const DURATION_FIELD_TYPES = new Set(["movie", "ppv"]);

/** item.releaseDate is a date-only string ("2026-09-20") — new Date(str) parses that as UTC
 * midnight, which shifts the Unreleased/Missing boundary by the viewer's UTC offset (the same
 * class of bug already fixed in Calendar.tsx/Dashboard.tsx). Compares local calendar days instead. */
function isAfterToday(dateOnly: string): boolean {
  const [y, m, d] = dateOnly.split("-").map(Number);
  if (!y || !m || !d) return false;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return new Date(y, m - 1, d).getTime() > today.getTime();
}

/** Radarr-style bottom-of-poster status strip — computed client-side from fields already on the
 * item (no extra API call), same signal the "Status" field/badge already shows, just presented as
 * a colored banner instead of text so it reads at a glance across a dense poster grid.
 *
 * For episodic (TV/anime/sports) and collection (music/books/comics/...) shapes, `item.hasFile`
 * only means "at least one episode/track has a file" (see server/src/services/childCounts.ts) —
 * checking it alone showed "Downloaded" for a series with 1 of 10 episodes. Uses the already-
 * fetched `childCount`/`childHaveCount` instead when present, so a partially-downloaded item shows
 * "Partial" (matching the childHaveCount/childCount progress bar rendered right below it) instead
 * of contradicting it. */
function posterBanner(item: MediaItem): { label: string; cls: string } {
  if (typeof item.childCount === "number" && item.childCount > 0) {
    const have = item.childHaveCount ?? 0;
    if (have >= item.childCount) return { label: "Downloaded", cls: "downloaded" };
    if (have > 0) return { label: "Partial", cls: "partial" };
  } else if (item.hasFile) {
    return { label: "Downloaded", cls: "downloaded" };
  }
  if (!item.monitored) return { label: "Unmonitored", cls: "unmonitored" };
  if (item.releaseDate && isAfterToday(item.releaseDate)) {
    return { label: "Unreleased", cls: "unreleased" };
  }
  return { label: "Missing", cls: "missing" };
}

function loadFieldSet(key: string, fallback: ExtraField[]): Set<ExtraField> {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return new Set(fallback);
    const parsed = JSON.parse(raw);
    // A saved empty array is a deliberate "no extra fields" choice, not "nothing saved yet" —
    // only fall back to the default set when there's no stored value at all.
    return Array.isArray(parsed) ? new Set(parsed) : new Set(fallback);
  } catch {
    return new Set(fallback);
  }
}

/** Resolves a dot-path (e.g. "mediaInfo.videoCodec") against an arbitrary object — used for
 * admin-defined custom columns, which point at any field in an item's metadata. */
function getByPath(obj: any, path: string): unknown {
  return path.split(".").reduce((acc: any, key) => (acc == null ? undefined : acc[key]), obj);
}

// "status" and "monitored" are never passed here — every caller (Poster/Overview's field list,
// Table's column renderer) special-cases both to a styled badge/MonitorToggle before reaching this
// function, since a plain-text rendering of either would just duplicate what that badge/icon
// already shows.
function fieldValue(item: MediaItem, field: ExtraField, customColumns: CustomColumn[]): string {
  if (field === "year") return item.year ? String(item.year) : "";
  if (field === "quality") return item.quality ?? "";
  if (field === "contentRating") return item.contentRating ?? "";
  if (field === "added") return formatDate(item.addedAt);
  if (field === "releaseDate") return formatCalendarDate(item.releaseDate);
  if (field === "path") return item.path ?? "";
  if (field === "sizeOnDisk") return typeof item.sizeBytes === "number" ? formatBytes(item.sizeBytes) : "";
  if (field === "studio") return item.studio ?? "";
  if (field === "duration") return formatDuration(item.runtimeMinutes);
  if (field.startsWith("custom:")) {
    const col = customColumns.find((c) => c.id === Number(field.slice(7)));
    if (!col) return "";
    const val = getByPath(item, col.path);
    if (val === null || val === undefined) return "";
    return typeof val === "object" ? JSON.stringify(val) : String(val);
  }
  return "";
}

interface GroupDetail {
  group: LibraryGroup;
  breadcrumb: LibraryGroup[];
  isDeepestLevel: boolean;
  nextKind: string | null;
}

const KIND_LABEL: Record<string, string> = {
  system: "System",
  maker: "Maker",
  site: "Site",
  creator: "Creator",
  series: "Series",
};

/** Shown for a library type in the URL that is not in the list: unknown, or not one this account may see. */
export function LibraryNotFound() {
  return (
    <p className="empty">
      Library not found. <Link to="/">Back to the dashboard</Link>
    </p>
  );
}

/**
 * Handles both the flat library types (no groupLevels — behaves exactly like the old single-level
 * page) and the nested ones (ROMs/Adult/Online Videos/Courses): at any level short of the deepest
 * group kind, this renders a browse-groups grid instead of items; once at (or for flat types,
 * always at) the deepest level it renders the item grid with the usual sort/filter/view controls.
 */
export default function LibraryType() {
  const { type = "", groupId } = useParams<{ type: string; groupId?: string }>();
  const navigate = useNavigate();
  const { auth } = useAuth();
  const mediaTypes = useMediaTypes();
  const typeInfo = mediaTypes.find((t) => t.key === type);
  const groupLevels = typeInfo?.groupLevels ?? [];
  const isGrouped = groupLevels.length > 0;

  const [groupDetail, setGroupDetail] = useState<GroupDetail | null>(null);
  const [childGroups, setChildGroups] = useState<LibraryGroup[]>([]);
  const [ungroupedCount, setUngroupedCount] = useState(0);
  const [editingOverview, setEditingOverview] = useState(false);
  const [overviewDraft, setOverviewDraft] = useState("");
  const [logoUrlDraft, setLogoUrlDraft] = useState("");
  // Dismissible per page-view, not persisted — reset whenever the library type itself changes so a
  // dismissal on one library (say, ROMs) doesn't silently follow the admin to another (Adult).
  const [ungroupedBannerDismissed, setUngroupedBannerDismissed] = useState(false);
  useEffect(() => setUngroupedBannerDismissed(false), [type]);

  const currentKind = groupDetail ? groupDetail.group.kind : groupLevels[0];
  const nextKind = groupDetail ? groupDetail.nextKind : groupLevels[1] ?? (groupLevels.length === 1 ? null : groupLevels[0]);
  const atGroupBrowseLevel = isGrouped && (!groupId || !groupDetail?.isDeepestLevel);

  useEffect(() => {
    if (!isGrouped) {
      // Without this, switching from a grouped type (Online Videos, ROMs, ...) to a flat one
      // (Music, Movies, ...) left the previous type's groupDetail/childGroups sitting in state —
      // LibraryItemGrid below renders groupDetail.breadcrumb whenever it's non-null, so the flat
      // type's page kept showing the old type's group name in its breadcrumb (e.g. "Music /
      // Youtube" after visiting Online Videos → Youtube and then navigating to Music).
      setGroupDetail(null);
      setChildGroups([]);
      return;
    }
    if (groupId) {
      api.get<GroupDetail>(`/library-groups/${groupId}`).then((detail) => {
        setGroupDetail(detail);
        if (!detail.isDeepestLevel) {
          api.get<LibraryGroup[]>(`/library-groups?mediaType=${type}&parentId=${groupId}`).then(setChildGroups);
        }
      });
    } else {
      setGroupDetail(null);
      api.get<LibraryGroup[]>(`/library-groups?mediaType=${type}`).then(setChildGroups);
      api.get<{ total: number }>(`/media/stats?type=${type}&groupId=none`).then((stats) => setUngroupedCount(stats.total));
    }
  }, [isGrouped, type, groupId]);

  async function saveOverview() {
    if (!groupDetail) return;
    const updated = await api.patch<LibraryGroup>(`/library-groups/${groupDetail.group.id}`, {
      name: groupDetail.group.name,
      overview: overviewDraft.trim() || null,
      logoUrl: logoUrlDraft.trim() || null,
    });
    setGroupDetail({ ...groupDetail, group: { ...groupDetail.group, overview: updated.overview, logoUrl: updated.logoUrl } });
    setEditingOverview(false);
  }

  async function addGroup() {
    const kind = groupId ? groupDetail?.nextKind ?? groupLevels[0] : groupLevels[0];
    const name = await promptDialog({ title: "New group", label: `New ${KIND_LABEL[kind ?? ""] ?? kind}:`, confirmLabel: "Create" });
    if (!name?.trim()) return;
    try {
      await api.post("/library-groups", { mediaType: type, kind, name: name.trim(), parentGroupId: groupId ?? null });
    } catch (e) {
      notify.error((e as Error).message);
      return;
    }
    if (groupId) {
      api.get<LibraryGroup[]>(`/library-groups?mediaType=${type}&parentId=${groupId}`).then(setChildGroups);
    } else {
      api.get<LibraryGroup[]>(`/library-groups?mediaType=${type}`).then(setChildGroups);
    }
  }

  async function deleteGroup(g: LibraryGroup, e: MouseEvent) {
    e.stopPropagation();
    if (
      !(await confirmDialog({
        title: "Delete group",
        message: `Delete "${g.name}"? Items directly inside will become ungrouped, not deleted.`,
        danger: true,
      }))
    )
      return;
    try {
      await api.del(`/library-groups/${g.id}`);
    } catch (err) {
      notify.error((err as Error).message);
      return;
    }
    setChildGroups((prev) => prev.filter((c) => c.id !== g.id));
  }

  if (!typeInfo) return mediaTypesLoaded() ? <LibraryNotFound /> : <p className="empty">Loading...</p>;

  if (atGroupBrowseLevel) {
    return (
      <div>
        <h1>{typeInfo.label}</h1>
        {auth.isAdmin && !groupId && !ungroupedBannerDismissed && ungroupedCount > 0 && (
          <div className="form-panel" style={{ borderColor: "var(--accent)", marginBottom: 16, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
            <span>
              <strong>{ungroupedCount}</strong> item(s) haven't been matched to a {KIND_LABEL[groupLevels[0] ?? ""] ?? "group"} yet —{" "}
              <Link to={`/library/${type}/ungrouped`}>view them</Link>, then use Refresh or Match All Providers there to organize them automatically.
            </span>
            <button
              type="button"
              className="icon-button"
              onClick={() => setUngroupedBannerDismissed(true)}
              title="Dismiss"
              aria-label="Dismiss"
            >
              <XIcon />
            </button>
          </div>
        )}
        {groupDetail && (
          <p style={{ color: "var(--muted)" }}>
            <Link to={`/library/${type}`}>{typeInfo.label}</Link>
            {groupDetail.breadcrumb.map((b) => (
              <span key={b.id}>
                {" / "}
                <Link to={`/library/${type}/g/${b.id}`}>{b.name}</Link>
              </span>
            ))}
          </p>
        )}
        <p style={{ color: "var(--muted)" }}>
          {KIND_LABEL[currentKind ?? ""] ?? currentKind}{groupDetail ? ` — browse by ${KIND_LABEL[nextKind ?? ""] ?? nextKind}` : ""}
        </p>
        {groupDetail && (groupDetail.group.itemCount ?? 0) > 0 && (
          <p style={{ color: "var(--muted)" }}>
            <span className="badge ok">{groupDetail.group.haveCount} have</span>{" "}
            <span className={`badge ${(groupDetail.group.missingCount ?? 0) > 0 ? "danger" : ""}`}>
              {groupDetail.group.missingCount} missing
            </span>{" "}
            <span className="badge">{groupDetail.group.itemCount} total</span>
          </p>
        )}

        {groupDetail && !editingOverview && (
          <div style={{ marginBottom: 12 }}>
            {groupDetail.group.logoUrl && (
              <img src={groupDetail.group.logoUrl} alt="" style={{ width: 48, height: 48, objectFit: "contain", marginBottom: 8 }} />
            )}
            {groupDetail.group.overview ? (
              <p>{groupDetail.group.overview}</p>
            ) : (
              auth.isAdmin && <p className="empty">No description yet.</p>
            )}
            {auth.isAdmin && (
              <button
                type="button"
                className="icon-button"
                title={groupDetail.group.overview ? "Edit description" : "Add description"}
                aria-label={groupDetail.group.overview ? "Edit description" : "Add description"}
                onClick={() => {
                  setOverviewDraft(groupDetail.group.overview ?? "");
                  setLogoUrlDraft(groupDetail.group.logoUrl ?? "");
                  setEditingOverview(true);
                }}
              >
                <PencilIcon />
              </button>
            )}
          </div>
        )}
        {groupDetail && editingOverview && (
          <div className="form-panel" style={{ marginBottom: 12 }}>
            <textarea
              value={overviewDraft}
              onChange={(e) => setOverviewDraft(e.target.value)}
              rows={3}
              style={{ width: "100%", maxWidth: 480 }}
              placeholder={`What is "${groupDetail.group.name}"?`}
            />
            <label htmlFor="librarytype-logo-url-shown-on-this-group-s-tile-auto-1">Logo URL (shown on this group's tile — auto-fetched when available, override here)</label>
            <input id="librarytype-logo-url-shown-on-this-group-s-tile-auto-1"
              value={logoUrlDraft}
              onChange={(e) => setLogoUrlDraft(e.target.value)}
              style={{ width: "100%", maxWidth: 480 }}
              placeholder="https://..."
            />
            <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
              <button type="button" onClick={saveOverview}>
                Save
              </button>
              <button type="button" className="secondary" onClick={() => setEditingOverview(false)}>
                Cancel
              </button>
            </div>
          </div>
        )}

        {auth.isAdmin && (
          <PageToolbar
            left={
              <ToolbarButton
                icon={<PlusCircleIcon />}
                label="Add"
                onClick={addGroup}
                title={`Add ${KIND_LABEL[(groupId ? groupDetail?.nextKind : groupLevels[0]) ?? ""] ?? "group"}`}
              />
            }
          />
        )}

        <div className="grid" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))" }}>
          {childGroups.map((g) => (
            <div
              key={g.id}
              className="card"
              onClick={() => navigate(`/library/${type}/g/${g.id}`)}
              style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: 20, cursor: "pointer", position: "relative" }}
            >
              {g.logoUrl && (
                <img
                  src={g.logoUrl}
                  alt=""
                  style={{ width: 40, height: 40, objectFit: "contain", marginBottom: 8 }}
                  onError={(e) => {
                    (e.target as HTMLImageElement).style.display = "none";
                  }}
                />
              )}
              <div style={{ fontWeight: 600 }}>{g.name}</div>
              <div style={{ fontSize: "0.75rem", color: "var(--muted)", marginTop: 4 }}>
                {(g.itemCount ?? 0) > 0 ? `${g.haveCount}/${g.itemCount}` : "empty"}
              </div>
              {auth.isAdmin && (
                <button
                  type="button"
                  className="icon-button danger"
                  aria-label={`Delete ${g.name}`}
                  title={`Delete ${g.name}`}
                  style={{ position: "absolute", top: 4, right: 4, width: 22, height: 22 }}
                  onClick={(e) => deleteGroup(g, e)}
                >
                  <XIcon />
                </button>
              )}
            </div>
          ))}
        </div>
        {childGroups.length === 0 && <p className="empty">Nothing here yet.</p>}

        {!groupId && ungroupedCount > 0 && (
          <p style={{ marginTop: 16 }}>
            <Link to={`/library/${type}/ungrouped`}>{ungroupedCount} ungrouped item(s) →</Link>
          </p>
        )}
        {/* Tile browsing (System -> Maker) narrows to one group at a time — there's nowhere in that
         * flow to filter "every ROM under System X across all its Makers", so this is the one entry
         * point into a flat, filterable view of the whole library instead. */}
        {!groupId && type === "rom" && (
          <p style={{ marginTop: ungroupedCount > 0 ? 4 : 16 }}>
            <Link to={`/library/${type}/all`}>Browse all ROMs →</Link>
          </p>
        )}
      </div>
    );
  }

  // Keyed by type so Movies -> Series -> browser Back mounts a fresh grid, like returning from an
  // item does. A reused instance saw the type change as a filter change and reset the page, which
  // replaced the back-navigated ?page=N URL (and its saved scroll position) with page 1.
  return <LibraryItemGrid key={type} type={type} typeLabel={typeInfo.label} groupId={groupId} groupDetail={groupDetail} />;
}

export function LibraryItemGrid({
  type,
  typeLabel,
  groupId,
  groupDetail,
}: {
  type: string;
  typeLabel: string;
  groupId?: string;
  groupDetail: GroupDetail | null;
}) {
  const [items, setItems] = useState<MediaItem[]>([]);
  const [typeSize, setTypeSize] = useState<number | null>(null);
  const mediaTypes = useMediaTypes();
  const typeInfo = mediaTypes.find((t) => t.key === type);
  const hasChildren = typeInfo?.shape === "episodic" || typeInfo?.shape === "collection";
  const childLabelPlural = typeInfo?.shape === "episodic" ? "episodes" : `${(typeInfo?.childLabel ?? "item").toLowerCase()}s`;
  const [tags, setTags] = useState<Tag[]>([]);
  const [tagFilter, setTagFilter] = useState<number | "all">("all");
  // Bug fix: these two used to be stored under one global key shared by every library type — the
  // moment a user picked "Downloaded" on Movies, that leaked into Series/Music/every other library
  // they visited afterward, since they all read/wrote the same key. Namespaced per type so each
  // library remembers its own filter/sort independently.
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(
    () => (localStorage.getItem(`aonarr_library_status_${type}`) as StatusFilter) || "all"
  );
  const [sortKey, setSortKey] = useState<SortKey>(() => (localStorage.getItem(`aonarr_library_sort_${type}`) as SortKey) || "added");
  const [pageSize, setPageSize] = useState<number>(
    () => Number(localStorage.getItem(`aonarr_library_page_size_${type}`)) || DEFAULT_PAGE_SIZE
  );
  // Namespaced per type for the same reason status/sort/page-size are (see the reset effect
  // below) — these four used to be stored under one global key shared by every library type, so
  // e.g. switching Table view on for Movies silently turned it on for every other library too.
  const [viewMode, setViewMode] = useState<ViewMode>(() => (localStorage.getItem(`aonarr_library_view_${type}`) as ViewMode) || "poster");
  const [posterSize, setPosterSize] = useState<PosterSize>(
    () => (localStorage.getItem(`aonarr_library_poster_size_${type}`) as PosterSize) || "medium"
  );
  const [listColumns, setListColumns] = useState<Set<ExtraField>>(() => loadFieldSet(`aonarr_library_columns_${type}`, DEFAULT_LIST_COLUMNS));
  const [posterFields, setPosterFields] = useState<Set<ExtraField>>(() =>
    loadFieldSet(`aonarr_library_poster_fields_${type}`, DEFAULT_POSTER_FIELDS)
  );
  const [contentRatingFilter, setContentRatingFilter] = useState<string | "all">("all");
  const [genreFilter, setGenreFilter] = useState<string | "all">("all");
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  // Debounced — fires the actual (server-side, SQL-level) search 350ms after typing stops, not on
  // every keystroke.
  useEffect(() => {
    const t = setTimeout(() => setSearchQuery(searchInput.trim()), 350);
    return () => clearTimeout(t);
  }, [searchInput]);
  // Bug fix: page used to be plain useState, invisible to the URL — navigating to a media item and
  // back (a real route change/remount, unlike switching library type) reset it to page 1 every
  // time, no matter which page the user had actually scrolled to. Stored in the URL instead, so
  // browser back/forward restores it exactly like any other navigable state.
  const [searchParams, setSearchParams] = useSearchParams();
  const page = Math.max(0, Number(searchParams.get("page") ?? "1") - 1);
  function setPage(updater: number | ((prev: number) => number), replace = true) {
    setSearchParams(
      (prev) => {
        const nextPage = typeof updater === "function" ? updater(page) : updater;
        const next = new URLSearchParams(prev);
        if (nextPage <= 0) next.delete("page");
        else next.set("page", String(nextPage + 1));
        return next;
      },
      { replace }
    );
  }
  const paginationRef = useRef<HTMLDivElement>(null);

  // stats.total is the library's unfiltered item count (for the "N total" header badge, which has
  // always summed the whole type regardless of the current status/contentRating filter — see
  // loadStats() below). filteredTotal is the *current filtered view's* row count, returned by the
  // paginated list fetch itself — pagination controls must use this one, not stats.total, or a
  // filter that narrows the result set below one page would still claim "Page 1 of 2".
  const [stats, setStats] = useState<LibraryStats>(EMPTY_STATS);
  const [filteredTotal, setFilteredTotal] = useState(0);
  const [customColumns, setCustomColumns] = useState<CustomColumn[]>([]);
  const [savedViews, setSavedViews] = useState<SavedLibraryView[]>([]);
  const [activeViewId, setActiveViewId] = useState<number | "">("");
  const [loading, setLoading] = useState(true);
  // Scrolls the pagination row (at the bottom of the list) back into view once a Prev/Next click's
  // fetch has actually finished — not immediately when `page` changes, which fires before the new
  // (often differently-sized) page of rows has rendered, and *not* the instant `loading` clears
  // either: load()'s `setItems`/`setFilteredTotal` (in its .then()) and `setLoading(false)` (in its
  // .finally()) land in two separate render commits, so an effect keyed on `loading` alone still
  // sometimes measured the OLD page's (different-length) table before the new rows had actually
  // committed, computing a scroll target from a layout that was about to change out from under it.
  // A short delay lets that second commit land first.
  //
  // The pending timer is tracked in its own ref rather than returned as this effect's cleanup
  // function on purpose: a plain `return () => clearTimeout(timer)` gets invoked by React on
  // *every* re-run of this effect, including a `loading` flicker completely unrelated to this page
  // (e.g. a second, redundant fetch settling for the page that's already current) — that cancelled
  // the pending scroll out from under it before it ever fired. Managing the timer explicitly here
  // means only a genuine new page change (guarded by lastScrolledPageRef below) replaces it.
  const lastScrolledPageRef = useRef(page);
  const scrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (loading || lastScrolledPageRef.current === page) return;
    lastScrolledPageRef.current = page;
    if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
    scrollTimerRef.current = setTimeout(() => {
      scrollTimerRef.current = null;
      paginationRef.current?.scrollIntoView({ block: "end" });
    }, 80);
  }, [page, loading]);
  useEffect(() => () => {
    if (scrollTimerRef.current) clearTimeout(scrollTimerRef.current);
  }, []);
  const [mediaServerConfigured, setMediaServerConfigured] = useState(false);
  const [showMediaServerImport, setShowMediaServerImport] = useState(false);
  const [mediaServerImportFolders, setMediaServerImportFolders] = useState<RootFolder[]>([]);
  const [mediaServerImportFolderId, setMediaServerImportFolderId] = useState<number | "">("");
  const [mediaServerImporting, setMediaServerImporting] = useState(false);
  const [showStarrImport, setShowStarrImport] = useState(false);
  const [starrImportFolders, setStarrImportFolders] = useState<RootFolder[]>([]);
  const [starrImportFolderId, setStarrImportFolderId] = useState<number | "">("");
  const [starrUrl, setStarrUrl] = useState("");
  const [starrApiKey, setStarrApiKey] = useState("");
  const [starrImporting, setStarrImporting] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [tagToApply, setTagToApply] = useState<number | "">("");
  const [importingCsv, setImportingCsv] = useState(false);
  const { jobs: backgroundJobs, startJob } = useBackgroundJobs();
  const scanJob = backgroundJobs.find((j) => j.kind === "scan" && j.type === type && j.running);
  const matchJob = backgroundJobs.find((j) => j.kind === "matchProviders" && j.type === type && j.running);
  const refreshJob = backgroundJobs.find((j) => j.kind === "refresh" && j.type === type && j.running);
  const organizeJob = backgroundJobs.find((j) => j.kind === "organize" && j.type === type && j.running);
  const [metadataProviderCount, setMetadataProviderCount] = useState(0);
  const [showRenamePreview, setShowRenamePreview] = useState(false);
  // true when the open RenamePreviewModal is scoped to the current bulk selection rather than the
  // whole library — see organizeSelected() below.
  const [renameSelectedOnly, setRenameSelectedOnly] = useState(false);
  const [showExportBulk, setShowExportBulk] = useState(false);
  const [converting, setConverting] = useState(false);
  // "System" filter — only meaningful on ROM's flat "Browse all" page (groupId undefined here means
  // that page; the tile-browse Maker page already scopes to one specific groupId, and Ungrouped
  // always passes the literal "none"). A ROM only ever gets a group once actually matched (see
  // libraryScan.ts's refreshOneItem), so "unknown" genuinely means "not yet matched" here.
  const [systemGroups, setSystemGroups] = useState<LibraryGroup[]>([]);
  const [systemFilter, setSystemFilter] = useState<string>("all");
  useEffect(() => {
    if (type !== "rom" || groupId !== undefined) return;
    api.get<LibraryGroup[]>(`/library-groups?mediaType=rom`).then(setSystemGroups);
  }, [type, groupId]);
  const csvInputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const { auth } = useAuth();
  // Dismissible per page-view, not persisted — reset whenever the library type changes so a
  // dismissal on one library doesn't silently follow the admin to another.
  const [legacyBannerDismissed, setLegacyBannerDismissed] = useState(false);
  useEffect(() => setLegacyBannerDismissed(false), [type]);
  // Gates the "Match All Providers" toolbar button — meaningless (nothing left to check once the
  // one already-matched provider is excluded) for a type with 0 or 1 configured providers.
  useEffect(() => {
    if (!auth.isAdmin) return;
    api
      .get<Record<string, string[]>>("/metadata/providers")
      .then((providers) => setMetadataProviderCount(providers[type]?.length ?? 0))
      .catch(() => setMetadataProviderCount(0));
  }, [auth.isAdmin, type]);
  const location = useLocation();
  const navigationType = useNavigationType();
  const [letterIndex, setLetterIndex] = useState<{ id: number; letter: string }[]>([]);
  // Which location (pathname+search) has already had its scroll position restored — a string key
  // rather than a plain boolean, since this component instance is reused across different library
  // types/filters in one mount; a boolean that only ever latches true would let the very first
  // Back-navigation restore succeed and silently block it for every other library visited after.
  const restoredScrollRef = useRef<string | null>(null);
  const pendingLetterItemIdRef = useRef<number | null>(null);

  /** Server-driven filters/sort/pagination shared by load() and loadStats() — status/contentRating/
   * sort/page only affect which rows come back and in what order, not the structural scope
   * (type/groupId/tagId) stats are computed over, so loadStats() only needs the latter subset. */
  function scopeParams() {
    const params = new URLSearchParams();
    params.set("type", type);
    if (groupId) {
      params.set("groupId", groupId);
    } else if (type === "rom" && systemFilter === "unknown") {
      params.set("groupId", "none");
    } else if (type === "rom" && systemFilter !== "all") {
      params.set("systemGroupId", systemFilter);
    }
    if (tagFilter !== "all") params.set("tagId", String(tagFilter));
    return params;
  }

  // Monotonic request id so a slow response for a previous library/filter can't land after a
  // faster one for the current view and overwrite it (same out-of-order guard the library-sizes
  // effect below already has).
  const loadRequestRef = useRef(0);
  function load(keepSelection = false) {
    setLoading(true);
    const requestId = ++loadRequestRef.current;
    const params = scopeParams();
    if (statusFilter !== "all") params.set("status", statusFilter);
    if (contentRatingFilter !== "all") params.set("contentRating", contentRatingFilter);
    if (genreFilter !== "all") params.set("genre", genreFilter);
    if (searchQuery) params.set("q", searchQuery);
    params.set("sort", sortKey);
    params.set("limit", String(pageSize));
    params.set("offset", String(page * pageSize));
    api
      .get<{ items: MediaItem[]; total: number }>(`/media?${params.toString()}`)
      .then((data) => {
        if (requestId !== loadRequestRef.current) return;
        setItems(data.items);
        setFilteredTotal(data.total);
        if (keepSelection) setSelected((prev) => new Set(data.items.filter((i) => prev.has(i.id)).map((i) => i.id)));
        else setSelected(new Set());
      })
      .finally(() => {
        if (requestId === loadRequestRef.current) setLoading(false);
      });
  }

  const loadStatsRequestRef = useRef(0);
  function loadStats() {
    const requestId = ++loadStatsRequestRef.current;
    api.get<LibraryStats>(`/media/stats?${scopeParams().toString()}`).then((data) => {
      if (requestId === loadStatsRequestRef.current) setStats(data);
    });
  }

  useEffect(load, [type, groupId, tagFilter, statusFilter, contentRatingFilter, genreFilter, searchQuery, sortKey, page, pageSize, systemFilter]);
  // A new search narrows/changes the result set entirely — staying on page 5 of the old,
  // unfiltered results would just show an empty page. Skips the very first render (searchQuery
  // starts at "") so mounting the page doesn't force an unnecessary page reset.
  const isFirstSearchRender = useRef(true);
  useEffect(() => {
    if (isFirstSearchRender.current) {
      isFirstSearchRender.current = false;
      return;
    }
    setPage(0);
  }, [searchQuery]);
  useEffect(loadStats, [type, groupId, tagFilter, systemFilter]);

  // Remembers where the user was scrolled to on this exact URL (type/group/filters/page all live
  // in the URL already) so navigating to an item and hitting the browser Back button returns to the
  // same spot in the list instead of the top. Saved continuously — on every scroll, and immediately
  // on any click/keypress that might navigate away — never at unmount: by the time an unmount
  // cleanup runs, the next page's shorter DOM has already replaced this one (clamping
  // window.scrollY) and App's ScrollToTop has reset it, so the old unmount-time save always
  // recorded 0 or a clamped value, which the restore below then dutifully scrolled back to.
  // Saving is paused while this page is loading/restoring (it's short then, and ScrollToTop or the
  // browser's own restoration attempt would overwrite the real position) and stops for good the
  // moment this page starts unmounting — a layout-effect cleanup runs before the old DOM goes.
  const scrollKey = `aonarr_library_scroll:${location.pathname}${location.search}`;
  const scrollSaveEnabledRef = useRef(false);
  useLayoutEffect(
    () => () => {
      scrollSaveEnabledRef.current = false;
    },
    []
  );
  useEffect(() => {
    const save = () => {
      if (scrollSaveEnabledRef.current) sessionStorage.setItem(scrollKey, String(window.scrollY));
    };
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        save();
      });
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    document.addEventListener("click", save, true);
    document.addEventListener("keydown", save, true);
    return () => {
      window.removeEventListener("scroll", onScroll);
      document.removeEventListener("click", save, true);
      document.removeEventListener("keydown", save, true);
      cancelAnimationFrame(frame);
    };
  }, [scrollKey]);

  // Only restores on an actual browser Back/Forward (navigationType === "POP") — a fresh visit or
  // a filter/sort change should still land at the top like normal. Waits for loading to finish so
  // the page already has its real height, and only restores once per URL per mount. Applied
  // directly (the list is already committed when this effect runs) and once more after the next
  // frame for any late layout shift, rather than only inside requestAnimationFrame — rAF never
  // fires in a hidden/background tab.
  useEffect(() => {
    if (loading) {
      scrollSaveEnabledRef.current = false;
      return;
    }
    if (navigationType === "POP" && restoredScrollRef.current !== scrollKey) {
      restoredScrollRef.current = scrollKey;
      const saved = sessionStorage.getItem(scrollKey);
      if (saved != null) {
        const y = Number(saved);
        window.scrollTo(0, y);
        requestAnimationFrame(() => window.scrollTo(0, y));
      }
    }
    scrollSaveEnabledRef.current = true;
  }, [loading, navigationType, scrollKey]);

  // Powers the A-Z jump sidebar below — a flat {id, letter} index across every item matching the
  // current filters (not just the current page), fetched separately from the paginated `items`
  // list itself so jumping to a letter whose items live on a different page still works. Only
  // fetched when sorted by title, since the jump sidebar is meaningless (and hidden) otherwise.
  // Hits a dedicated lightweight endpoint rather than "/media" itself: "/media" caps `limit` at 500
  // (a deliberate, shared safety cap other pages rely on) which would silently truncate this index
  // to the alphabetically-first 500 items on any larger library, permanently graying out every
  // later letter — "/media/title-index" returns every matching {id, title} with no cap at all,
  // since that's structurally what this needs and it skips the full item payload to stay cheap.
  useEffect(() => {
    if (sortKey !== "title") {
      setLetterIndex([]);
      return;
    }
    let cancelled = false;
    const params = scopeParams();
    if (statusFilter !== "all") params.set("status", statusFilter);
    if (contentRatingFilter !== "all") params.set("contentRating", contentRatingFilter);
    if (genreFilter !== "all") params.set("genre", genreFilter);
    // Must mirror load()'s own filters exactly (including the search query) — a letter's page
    // offset is only meaningful against the same result set the pages are cut from.
    if (searchQuery) params.set("q", searchQuery);
    api.get<{ items: { id: number; title: string }[] }>(`/media/title-index?${params.toString()}`).then((data) => {
      if (cancelled) return;
      setLetterIndex(
        data.items.map((it) => {
          const c = (it.title || "#").trim().charAt(0).toUpperCase();
          return { id: it.id, letter: /[A-Z]/.test(c) ? c : "#" };
        })
      );
    });
    return () => {
      cancelled = true;
    };
  }, [type, groupId, tagFilter, statusFilter, contentRatingFilter, genreFilter, sortKey, searchQuery, systemFilter]);

  // Once a letter jump has moved to a different page, waits for that page's items to actually
  // arrive before scrolling — the target row doesn't exist in the DOM until then.
  useEffect(() => {
    if (pendingLetterItemIdRef.current == null || loading) return;
    const id = pendingLetterItemIdRef.current;
    if (!items.some((it) => it.id === id)) return;
    pendingLetterItemIdRef.current = null;
    requestAnimationFrame(() => {
      document.querySelector(`[data-item-id="${id}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  }, [items, loading]);

  function jumpToLetter(letter: string) {
    const idx = letterIndex.findIndex((e) => e.letter === letter);
    if (idx === -1) return;
    const targetId = letterIndex[idx].id;
    const targetPage = Math.floor(idx / pageSize);
    if (targetPage === page) {
      document.querySelector(`[data-item-id="${targetId}"]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    } else {
      pendingLetterItemIdRef.current = targetId;
      setPage(targetPage);
    }
  }
  // Any filter/sort change re-points the page at a fresh result set — staying on, say, page 5 of a
  // now-much-shorter filtered list would otherwise show a confusing "out of range" empty page.
  // Skipped on the very first render (the `hasMountedRef` guard) — this effect's own dependencies
  // are also true on initial mount, and firing there would strip a deep-linked/back-navigated
  // `?page=3` back down to page 1 before the user ever sees it, defeating the whole point of
  // storing page in the URL in the first place.
  const hasMountedRef = useRef(false);
  useEffect(() => {
    if (!hasMountedRef.current) {
      hasMountedRef.current = true;
      return;
    }
    setPage(0);
  }, [type, groupId, tagFilter, statusFilter, contentRatingFilter, genreFilter, sortKey, pageSize, systemFilter]);
  useEffect(() => {
    // Guarded against out-of-order responses: switching libraries quickly could let an earlier
    // type's slower-to-resolve request land after a later type's faster one, overwriting the
    // correct size with a stale one — the page would then keep showing whichever library's
    // request happened to finish last, not necessarily the one currently being viewed.
    let cancelled = false;
    api.get<Record<string, number>>("/dashboard/library-sizes").then((sizes) => {
      if (!cancelled) setTypeSize(sizes[type] ?? 0);
    });
    return () => {
      cancelled = true;
    };
  }, [type]);
  useEffect(() => {
    setActiveViewId("");
    api.get<SavedLibraryView[]>(`/library-views?mediaType=${type}`).then(setSavedViews);
  }, [type]);
  useEffect(() => {
    if (auth.isAdmin) api.get<CustomColumn[]>("/custom-columns").then(setCustomColumns);
  }, [auth.isAdmin]);

  const customColumnsForType = customColumns.filter((c) => !c.mediaType || c.mediaType === type);
  const allFieldKeys: ExtraField[] = [
    ...Object.keys(EXTRA_FIELD_LABELS).filter((f) => {
      if (SINGLE_SHAPE_ONLY_FIELDS.has(f) && typeInfo?.shape !== "single") return false;
      if (f === "studio" && !STUDIO_FIELD_TYPES.has(type)) return false;
      if (f === "duration" && !DURATION_FIELD_TYPES.has(type)) return false;
      return true;
    }),
    ...customColumnsForType.map((c) => `custom:${c.id}`),
  ];
  function fieldLabel(field: ExtraField): string {
    if (field.startsWith("custom:")) {
      return customColumnsForType.find((c) => c.id === Number(field.slice(7)))?.label ?? field;
    }
    return EXTRA_FIELD_LABELS[field] ?? field;
  }

  function applyView(view: SavedLibraryView) {
    const c = view.config;
    setSortKey(c.sortKey as SortKey);
    setStatusFilter(c.statusFilter as StatusFilter);
    setTagFilter(c.tagFilter);
    setContentRatingFilter(c.contentRatingFilter);
    setGenreFilter(c.genreFilter ?? "all");
    setViewMode(c.viewMode as ViewMode);
    setPosterSize(c.posterSize as PosterSize);
    setListColumns(new Set(c.listColumns as ExtraField[]));
    setPosterFields(new Set(c.posterFields as ExtraField[]));
    setActiveViewId(view.id);
  }

  async function saveCurrentAsView() {
    const name = await promptDialog({ title: "Save view", label: "Name this view:", confirmLabel: "Save" });
    if (!name?.trim()) return;
    try {
      const created = await api.post<SavedLibraryView>("/library-views", {
        mediaType: type,
        name: name.trim(),
        config: {
          sortKey,
          statusFilter,
          tagFilter,
          contentRatingFilter,
          genreFilter,
          viewMode,
          posterSize,
          listColumns: Array.from(listColumns),
          posterFields: Array.from(posterFields),
        },
      });
      setSavedViews((prev) => [...prev, created].sort((a, b) => a.name.localeCompare(b.name)));
      setActiveViewId(created.id);
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  async function deleteActiveView() {
    if (!activeViewId) return;
    const view = savedViews.find((v) => v.id === activeViewId);
    if (!view || !(await confirmDialog({ title: "Delete saved view", message: `Delete the saved view "${view.name}"?`, danger: true }))) return;
    try {
      await api.del(`/library-views/${activeViewId}`);
    } catch (e) {
      notify.error((e as Error).message);
      return;
    }
    setSavedViews((prev) => prev.filter((v) => v.id !== activeViewId));
    setActiveViewId("");
  }
  useEffect(() => {
    if (auth.isAdmin) api.get<Tag[]>("/tags").then(setTags);
  }, [auth.isAdmin]);
  const mediaServerImportable = type === "movie" || type === "series" || type === "anime" || type === "sports" || type === "ppv";
  useEffect(() => {
    if (auth.isAdmin && mediaServerImportable) {
      api.get<Record<string, string>>("/settings").then((s) => setMediaServerConfigured(!!s.mediaServerType && !!s.mediaServerUrl && !!s.mediaServerToken));
    } else {
      setMediaServerConfigured(false);
    }
  }, [auth.isAdmin, mediaServerImportable]);

  async function openMediaServerImport() {
    const folders = await api.get<RootFolder[]>("/root-folders");
    const forType = folders.filter((f) => f.mediaType === type);
    setMediaServerImportFolders(forType);
    setMediaServerImportFolderId(forType[0]?.id ?? "");
    setShowMediaServerImport(true);
  }

  async function runMediaServerImport() {
    if (!mediaServerImportFolderId) return;
    setMediaServerImporting(true);
    try {
      if (type === "movie" || type === "ppv") {
        await api.post("/media-server-import/movies", { rootFolderId: mediaServerImportFolderId, type });
      } else {
        await api.post("/media-server-import/series", { rootFolderId: mediaServerImportFolderId, type });
      }
      notify.info(
        "Import started in the background — this can take a while for a large library. Check the Logs page for the result, or come back to this list shortly.",
        7000
      );
      setShowMediaServerImport(false);
    } catch (e) {
      notify.error((e as Error).message);
    } finally {
      setMediaServerImporting(false);
    }
  }

  const starrImportable = type === "movie" || type === "series" || type === "anime" || type === "artist" || type === "author" || type === "adult";
  const starrAppName = type === "movie" ? "Radarr" : type === "artist" ? "Lidarr" : type === "author" ? "Readarr" : type === "adult" ? "Whisparr" : "Sonarr";

  async function openStarrImport() {
    const folders = await api.get<RootFolder[]>("/root-folders");
    const forType = folders.filter((f) => f.mediaType === type);
    setStarrImportFolders(forType);
    setStarrImportFolderId(forType[0]?.id ?? "");
    setShowStarrImport(true);
  }

  async function runStarrImport() {
    if (!starrImportFolderId || !starrUrl.trim() || !starrApiKey.trim()) return;
    setStarrImporting(true);
    try {
      if (type === "movie") {
        await api.post("/starr-import/movies", { url: starrUrl.trim(), apiKey: starrApiKey.trim(), rootFolderId: starrImportFolderId });
      } else if (type === "artist") {
        await api.post("/starr-import/artists", { url: starrUrl.trim(), apiKey: starrApiKey.trim(), rootFolderId: starrImportFolderId });
      } else if (type === "author") {
        await api.post("/starr-import/authors", { url: starrUrl.trim(), apiKey: starrApiKey.trim(), rootFolderId: starrImportFolderId });
      } else if (type === "adult") {
        await api.post("/starr-import/adult", { url: starrUrl.trim(), apiKey: starrApiKey.trim(), rootFolderId: starrImportFolderId });
      } else {
        await api.post("/starr-import/series", {
          url: starrUrl.trim(),
          apiKey: starrApiKey.trim(),
          rootFolderId: starrImportFolderId,
          type,
        });
      }
      notify.info(
        "Import started in the background — this can take a while for a large library. Check the Logs page for the result, or come back to this list shortly.",
        7000
      );
      setShowStarrImport(false);
      setStarrUrl("");
      setStarrApiKey("");
    } catch (e) {
      notify.error((e as Error).message);
    } finally {
      setStarrImporting(false);
    }
  }

  // `type` is deliberately NOT a dependency of any of these seven persistence effects, even
  // though each one uses it to build its storage key — this was a real, subtle bug (found via live
  // testing, not just theory): with `type` in the deps, switching type re-ran EVERY one of these
  // effects too (since they all watch `type`), each writing that OLD type's still-current-in-memory
  // value into the NEW type's key, in the same effect-flush as (but before, by declaration order)
  // the restore effect below — which then immediately read back its own just-written contamination
  // instead of that new type's real (or absent) saved value. Omitting `type` here means React only
  // re-runs a given effect when ITS OWN value actually changes (a real user edit), never merely
  // because the type changed; the closure still captures whichever `type` is current at the time it
  // does run, so the correct key is always written when a value genuinely changes.
  useEffect(() => {
    localStorage.setItem(`aonarr_library_view_${type}`, viewMode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewMode]);
  useEffect(() => {
    localStorage.setItem(`aonarr_library_poster_size_${type}`, posterSize);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [posterSize]);
  useEffect(() => {
    localStorage.setItem(`aonarr_library_sort_${type}`, sortKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sortKey]);
  useEffect(() => {
    localStorage.setItem(`aonarr_library_status_${type}`, statusFilter);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [statusFilter]);
  useEffect(() => {
    localStorage.setItem(`aonarr_library_page_size_${type}`, String(pageSize));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageSize]);
  useEffect(() => {
    localStorage.setItem(`aonarr_library_columns_${type}`, JSON.stringify(Array.from(listColumns)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listColumns]);
  useEffect(() => {
    localStorage.setItem(`aonarr_library_poster_fields_${type}`, JSON.stringify(Array.from(posterFields)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [posterFields]);
  // The component instance can be reused (not remounted) when navigating between library types on
  // the same route (LibraryAll's `/library/:type/all` and LibraryUngrouped's `/ungrouped` render it
  // unkeyed; LibraryType itself keys it by type), so the lazy useState
  // initializers above only ever run once — without this, switching type wouldn't pick up that
  // type's own remembered sort/status/page-size and would just keep showing whichever library's
  // filter was active before the switch. Runs AFTER the seven persistence effects above in every
  // sense that matters (they no longer fire at all on a bare type change, per the comment above),
  // so it always reads each key's real, uncontaminated value for the new type.
  useEffect(() => {
    setStatusFilter((localStorage.getItem(`aonarr_library_status_${type}`) as StatusFilter) || "all");
    setSortKey((localStorage.getItem(`aonarr_library_sort_${type}`) as SortKey) || "added");
    setPageSize(Number(localStorage.getItem(`aonarr_library_page_size_${type}`)) || DEFAULT_PAGE_SIZE);
    setViewMode((localStorage.getItem(`aonarr_library_view_${type}`) as ViewMode) || "poster");
    setPosterSize((localStorage.getItem(`aonarr_library_poster_size_${type}`) as PosterSize) || "medium");
    setListColumns(loadFieldSet(`aonarr_library_columns_${type}`, DEFAULT_LIST_COLUMNS));
    setPosterFields(loadFieldSet(`aonarr_library_poster_fields_${type}`, DEFAULT_POSTER_FIELDS));
    // Not persisted per-type like the filters above, so they aren't restored here — just cleared.
    // A rating filter left over from a previous type (e.g. "R") can be entirely absent from the new
    // type's own rating vocabulary, silently rendering "Nothing here yet" with the dropdown itself
    // gone (it only shows when the current type actually has ratings), with no visible way to tell
    // why the library looks empty — and a tag/system filter or search query left over from a
    // completely different type's data is just as misleading.
    setContentRatingFilter("all");
    setGenreFilter("all");
    setTagFilter("all");
    setSystemFilter("all");
    setSearchInput("");
    setSearchQuery("");
  }, [type]);

  function toggleListColumn(field: ExtraField) {
    setListColumns((prev) => {
      const next = new Set(prev);
      if (next.has(field)) next.delete(field);
      else next.add(field);
      return next;
    });
  }

  function togglePosterField(field: ExtraField) {
    setPosterFields((prev) => {
      const next = new Set(prev);
      if (next.has(field)) next.delete(field);
      else next.add(field);
      return next;
    });
  }

  function toggleSelect(id: number, e: MouseEvent) {
    e.stopPropagation();
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function bulkMonitor(monitored: boolean) {
    try {
      await api.post("/media/bulk/monitor", { mediaItemIds: Array.from(selected), monitored });
      load();
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  async function toggleItemMonitored(item: MediaItem) {
    try {
      const updated = await api.patch<MediaItem>(`/media/${item.id}`, { monitored: item.monitored ? 0 : 1 });
      // Only the flag is merged: the PATCH response is the bare row, without the list route's
      // childCount/childHaveCount that the Partial banner and progress bars are drawn from.
      setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, monitored: updated.monitored } : i)));
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  const [bulkEditProfiles, setBulkEditProfiles] = useState<QualityProfile[]>([]);
  const [bulkEditFolders, setBulkEditFolders] = useState<RootFolder[]>([]);
  const [bulkEditQualityProfileId, setBulkEditQualityProfileId] = useState<number | "">("");
  const [bulkEditRootFolderId, setBulkEditRootFolderId] = useState<number | "">("");
  useEffect(() => {
    if (!auth.isAdmin) return;
    api.get<QualityProfile[]>("/quality-profiles").then(setBulkEditProfiles);
    api.get<RootFolder[]>("/root-folders").then((folders) => setBulkEditFolders(folders.filter((f) => f.mediaType === type)));
  }, [auth.isAdmin, type]);

  async function bulkEdit() {
    if (!bulkEditQualityProfileId && !bulkEditRootFolderId) return;
    const body: Record<string, unknown> = { mediaItemIds: Array.from(selected) };
    if (bulkEditQualityProfileId) body.qualityProfileId = bulkEditQualityProfileId;
    if (bulkEditRootFolderId) body.rootFolderId = bulkEditRootFolderId;
    try {
      await api.post("/media/bulk/edit", body);
      setBulkEditQualityProfileId("");
      setBulkEditRootFolderId("");
      load();
      notify.success(`Updated ${selected.size} item(s).`);
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  async function bulkTag() {
    if (!tagToApply) return;
    await api.post("/media/bulk/tag", { mediaItemIds: Array.from(selected), tagId: tagToApply });
    setTagToApply("");
    notify.success(`Tagged ${selected.size} item(s).`);
  }

  async function bulkDelete() {
    const confirmed = await confirmDialog({
      title: "Remove items",
      message: `Remove ${selected.size} item(s) from AoNarr?`,
      danger: true,
      options: [
        { key: "deleteFiles", label: await deleteFilesLabel(true) },
        { key: "addExclusion", label: "Add to Import Exclusions (so an active import list won't just re-add them)" },
      ],
    });
    if (!confirmed) return;
    try {
      const result = await api.post<{ deleted: number; skipped: number; warnings?: string[]; notRecycled?: string[]; notRecycledCount?: number }>("/media/bulk/delete", {
        mediaItemIds: Array.from(selected),
        deleteFiles: confirmed.values.deleteFiles,
        addExclusion: confirmed.values.addExclusion,
      });
      notify.success(`Removed ${result.deleted} item(s)${result.skipped > 0 ? `, ${result.skipped} already gone` : ""}.`);
      // What the removal could not finish (a folder to clean up by hand, files left in place) is said, not dropped.
      for (const warning of result.warnings ?? []) notify.error(warning, 10000);
      if ((result.notRecycledCount ?? 0) > 0) {
        notify.error(`${result.notRecycledCount} file(s) could not be moved to the Recycle Bin and were left in place, e.g. ${result.notRecycled?.[0] ?? ""}`, 10000);
      }
    } catch (e) {
      // A failed request used to leave `selected` pointing at rows that may or may not still
      // exist, with no feedback at all — surface it instead of silently doing nothing.
      notify.error((e as Error).message);
    } finally {
      setSelected(new Set());
      load();
      loadStats();
    }
  }

  async function exportCsv() {
    await downloadFile(`/media/export.csv?type=${type}`, `aonarr-${type}.csv`);
  }

  async function exportMetadata(format: "nfo" | "json" | "plexmatch") {
    await downloadFile(`/media/export-bulk.zip?type=${type}&format=${format}`, `aonarr-${type}-metadata.zip`);
  }

  async function exportCalibre() {
    await downloadFile(`/media/export-calibre.zip?type=${type}`, `aonarr-${type}-calibre.zip`);
  }

  async function importCsv(file: File) {
    setImportingCsv(true);
    try {
      const result = await uploadFormFile<{ updated: number; skipped: number }>("/media/bulk-import.csv", file);
      notify.success(`Updated ${result.updated} item(s), skipped ${result.skipped} unrecognized row(s).`);
      load();
    } catch (e) {
      notify.error((e as Error).message);
    } finally {
      setImportingCsv(false);
      if (csvInputRef.current) csvInputRef.current.value = "";
    }
  }

  async function bulkSearch() {
    const targets = Array.from(selected).map((mediaItemId) => ({ mediaItemId }));
    const results: { grabbed: boolean; error?: string }[] = [];
    try {
      // The server rejects more than 100 targets per request, but a page can hold 250.
      for (let i = 0; i < targets.length; i += BULK_SEARCH_MAX_TARGETS) {
        const batch = targets.slice(i, i + BULK_SEARCH_MAX_TARGETS);
        results.push(...(await api.post<{ grabbed: boolean; error?: string }[]>("/search/bulk", { targets: batch })));
      }
      const grabbedCount = results.filter((r) => r.grabbed).length;
      notify.success(`Grabbed ${grabbedCount} of ${results.length} selected item(s).`);
    } catch (e) {
      const grabbedCount = results.filter((r) => r.grabbed).length;
      notify.error(`${grabbedCount > 0 ? `Grabbed ${grabbedCount} item(s) before the search failed: ` : ""}${(e as Error).message}`);
    }
    load();
  }

  // These three actions (scan-import, refresh, match-providers) all run as fire-and-forget
  // background jobs server-side — there's no completion event to wait for, so this just polls
  // load()/loadStats() a few times over the minute or so most jobs finish within, then gives up.
  // Without this, the list/stats only ever reflected pre-job state until the user manually
  // reloaded or navigated away and back, even though the job itself had long since finished.
  // Each tick calls the latest render's load()/loadStats() through refs: the click-time closures
  // hold that render's type/filters/page and, being the newest request, would overwrite whatever
  // library or filter the admin has moved on to. The job is per-type, so polling stops on a type
  // change or unmount, and ticks keep any bulk selection that's still on the page.
  const loadRef = useRef(load);
  loadRef.current = load;
  const loadStatsRef = useRef(loadStats);
  loadStatsRef.current = loadStats;
  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  function stopPolling() {
    if (pollIntervalRef.current != null) clearInterval(pollIntervalRef.current);
    pollIntervalRef.current = null;
  }
  useEffect(() => stopPolling, [type]);
  function pollAfterBackgroundJob() {
    stopPolling();
    let attempts = 0;
    pollIntervalRef.current = setInterval(() => {
      loadRef.current(true);
      loadStatsRef.current();
      attempts++;
      if (attempts >= 12) stopPolling();
    }, 5000);
  }

  async function scanAndImport() {
    try {
      // Real live progress now shows in the minimizable Background Jobs widget (bottom-left, any
      // page) instead of this "started, check the Logs page" toast — see BackgroundJobsContext.
      await startJob("scan", type, `Scan & Import — ${typeLabel}`, `/media/scan-import?type=${type}`);
      pollAfterBackgroundJob();
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  async function refreshLibrary() {
    try {
      await startJob("refresh", type, `Refresh — ${typeLabel}`, `/media/refresh?type=${type}`);
      pollAfterBackgroundJob();
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  async function matchAllProviders() {
    try {
      await startJob("matchProviders", type, `Match All Providers — ${typeLabel}`, `/media/match-providers?type=${type}`);
      pollAfterBackgroundJob();
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  // Selected-items versions of Refresh/Match All Providers above, for the bulk-selection toolbar —
  // same background job (and same "one at a time per type" slot server-side), just scoped to the
  // current `selected` ids via the body instead of running across the whole library.
  async function bulkRefresh() {
    try {
      await startJob("refresh", type, `Refresh — ${selected.size} selected item(s)`, `/media/refresh?type=${type}`, {
        mediaItemIds: Array.from(selected),
      });
      pollAfterBackgroundJob();
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  async function bulkMatchProviders() {
    try {
      await startJob("matchProviders", type, `Match All Providers — ${selected.size} selected item(s)`, `/media/match-providers?type=${type}`, {
        mediaItemIds: Array.from(selected),
      });
      pollAfterBackgroundJob();
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  /** One-time restructuring of every item in this library still on its old, pre-episodic data
   * structure (see MediaItem.legacyShape) into the folder-as-show/file-as-episode structure new
   * scans already use. Pure local DB work, not a slow external-API call per item like the buttons
   * above — awaited directly so the admin sees the actual result instead of a "started" toast. */
  async function convertToEpisodic() {
    if (
      !(await confirmDialog({
        title: "Convert to Episodic",
        message: `Restructure all ${stats.legacyCount} existing item(s) in this library into the new folder-as-show/file-as-episode structure? This can't be undone.`,
        danger: true,
      }))
    )
      return;
    setConverting(true);
    try {
      const result = await api.post<{ convertedShows: number; convertedEpisodes: number }>(`/media/convert-to-episodic?type=${type}`, {});
      notify.success(`Converted ${result.convertedShows} show(s) with ${result.convertedEpisodes} episode(s) total.`);
      load();
      loadStats();
    } catch (e) {
      notify.error((e as Error).message);
    } finally {
      setConverting(false);
    }
  }

  /** Sonarr/Radarr-style "Rename Files" — moves/renames every already-imported file in this
   * library to match the current naming template (Settings → Media Management → Naming), the
   * same function System → Rename Files calls, just pre-scoped to this one type. Shows a preview
   * (RenamePreviewModal) of the exact from/to paths before committing, instead of a blind
   * confirm()/execute/after-the-fact-alert. */
  function organizeLibrary() {
    setRenameSelectedOnly(false);
    setShowRenamePreview(true);
  }

  /** Same preview/commit flow as organizeLibrary above, scoped to just the bulk-selected items —
   * for the "Organize & Rename" button on the selection toolbar. */
  function organizeSelected() {
    setRenameSelectedOnly(true);
    setShowRenamePreview(true);
  }

  function onRenameDone(result: { renamed: { title: string; from: string; to: string }[]; errors: { title: string; error: string }[] }) {
    setShowRenamePreview(false);
    if (result.errors.length > 0) {
      notify.error(`Renamed ${result.renamed.length}, but ${result.errors.length} failed: ${result.errors.map((e) => e.error).join(", ")}`);
    } else {
      notify.success(`Renamed/organized ${result.renamed.length} file(s) to match the current naming template.`);
    }
  }

  async function quickAdd() {
    const title = await promptDialog({ title: "Add item", label: `Title for the new ${typeLabel.replace(/ — Ungrouped$/, "")} item:`, confirmLabel: "Add" });
    if (!title?.trim()) return;
    await api.post("/media", {
      type,
      title: title.trim(),
      groupId: groupId && groupId !== "none" ? Number(groupId) : null,
    });
    load();
    loadStats();
  }

  const totalPages = Math.max(1, Math.ceil(filteredTotal / pageSize));

  return (
    <div>
      <h1>{typeLabel}</h1>
      <p style={{ color: "var(--muted)" }}>
        {typeSize !== null && <>{formatBytes(typeSize)} on disk · </>}
        <span className="badge ok">{stats.haveCount} have</span>{" "}
        <span className={`badge ${stats.missingCount > 0 ? "danger" : ""}`}>{stats.missingCount} missing</span>{" "}
        <span className="badge">{stats.total} total</span>
        {hasChildren && stats.childCount > 0 && (
          <>
            {" · "}
            <span className="badge ok">{stats.childHaveCount} {childLabelPlural} downloaded</span>{" "}
            <span className={`badge ${stats.childCount - stats.childHaveCount > 0 ? "danger" : ""}`}>
              {stats.childCount - stats.childHaveCount} {childLabelPlural} missing
            </span>
          </>
        )}
      </p>
      {groupDetail && (
        <p style={{ color: "var(--muted)" }}>
          <Link to={`/library/${type}`}>{typeLabel}</Link>
          {groupDetail.breadcrumb.map((b) => (
            <span key={b.id}>
              {" / "}
              <Link to={`/library/${type}/g/${b.id}`}>{b.name}</Link>
            </span>
          ))}
        </p>
      )}
      {auth.isAdmin && !legacyBannerDismissed && stats.legacyCount > 0 && (
        <div className="form-panel" style={{ borderColor: "var(--accent)", marginBottom: 16, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <span>
            <strong>{stats.legacyCount}</strong> item(s) are still in the old format — click "Convert to Episodic" below to restructure them.
          </span>
          <button type="button" className="icon-button" onClick={() => setLegacyBannerDismissed(true)} title="Dismiss" aria-label="Dismiss">
            <XIcon />
          </button>
        </div>
      )}
      <PageToolbar
        left={
          <>
            {auth.isAdmin && groupId && (
              <ToolbarButton
                icon={<PlusCircleIcon />}
                label="Add"
                onClick={quickAdd}
                title={`Add ${typeLabel.replace(/ — Ungrouped$/, "")}`}
              />
            )}
            {auth.isAdmin && (
              <ToolbarButton
                icon={<ZapIcon />}
                label={scanJob ? "Scanning..." : "Scan & Import"}
                onClick={scanAndImport}
                disabled={!!scanJob}
                title="Scan & Import — scan this library's root folder(s) for media already on disk and import it"
              />
            )}
            {auth.isAdmin && (
              <ToolbarButton
                icon={<RotateCcwIcon />}
                label={refreshJob ? "Refreshing..." : "Refresh"}
                onClick={refreshLibrary}
                disabled={!!refreshJob}
                title="Refresh — re-pull overview/poster/year for every item in this library"
              />
            )}
            {auth.isAdmin && metadataProviderCount > 1 && (
              <ToolbarButton
                icon={<GlobeIcon />}
                label={matchJob ? "Matching..." : "Match All Providers"}
                onClick={matchAllProviders}
                disabled={!!matchJob}
                title="Match All Providers — for every item in this library, search every other configured metadata provider and merge in its id, staged metadata, and (for episodic types) any episode it lists that this item doesn't have yet"
              />
            )}
            {auth.isAdmin && (
              <ToolbarButton
                icon={<FolderIcon />}
                label={organizeJob ? "Organizing..." : "Organize & Rename"}
                onClick={organizeLibrary}
                disabled={!!organizeJob}
                title="Organize & Rename — move/rename every already-imported file in this library to match the current naming template (Settings → Media Management → Naming)"
              />
            )}
            {auth.isAdmin && (type === "course" || type === "adult") && stats.legacyCount > 0 && (
              <ToolbarButton
                icon={<RotateCcwIcon />}
                label={converting ? "Converting..." : "Convert to Episodic"}
                onClick={convertToEpisodic}
                disabled={converting}
                title={`Convert to Episodic — restructure ${stats.legacyCount} existing item(s) into the new folder-as-show/file-as-episode structure, one time`}
              />
            )}
            {auth.isAdmin && (mediaServerConfigured || starrImportable) && <ToolbarSeparator />}
            {auth.isAdmin && mediaServerConfigured && (
              <ToolbarButton
                icon={<DownloadIcon />}
                label="Import from Media Server"
                onClick={openMediaServerImport}
                title={`Import an already-organized ${typeLabel.toLowerCase()} library straight from your configured Plex/Jellyfin/Emby server, with its real title/year/poster/external-id metadata`}
              />
            )}
            {auth.isAdmin && starrImportable && (
              <ToolbarButton
                icon={<DownloadIcon />}
                label={`Import from ${starrAppName}`}
                onClick={openStarrImport}
                title={`Migrate an existing ${starrAppName} library straight into AoNarr — real title/year/poster/external-id metadata, matched against anything already here first`}
              />
            )}
            {auth.isAdmin && <ToolbarSeparator />}
            {auth.isAdmin && (
              <ToolbarButton
                icon={<CheckSquareIcon />}
                label={selectMode ? "Done selecting" : "Select"}
                onClick={() => {
                  setSelectMode((v) => !v);
                  setSelected(new Set());
                }}
              />
            )}
            {auth.isAdmin && selectMode && (
              <div className="toolbar">
                <button className="secondary" onClick={() => setSelected(new Set(items.map((i) => i.id)))} title="Selects items on this page only">
                  Select all on page
                </button>
                <button className="secondary" onClick={() => setSelected(new Set())}>
                  Select none
                </button>
              </div>
            )}
            {auth.isAdmin && <ToolbarSeparator />}
            {auth.isAdmin && (
              <ToolbarButton
                icon={<DownloadIcon />}
                label="Export & Bulk"
                onClick={() => setShowExportBulk(true)}
                title="Export this library, or bulk-edit it via CSV"
              />
            )}
            <input
              ref={csvInputRef}
              type="file"
              accept=".csv"
              style={{ display: "none" }}
              onChange={(e) => e.target.files?.[0] && importCsv(e.target.files[0])}
            />
          </>
        }
        right={
          <>
            <DropdownMenu
              label={
                <>
                  {viewMode === "poster" ? <GridIcon /> : viewMode === "overview" ? <RowsIcon /> : <TableIcon />}{" "}
                  View: {viewMode === "poster" ? "Posters" : viewMode === "overview" ? "Overview" : "Table"}
                </>
              }
            >
              <button type="button" onClick={() => setViewMode("poster")}>
                {viewMode === "poster" ? "✓ " : ""}Posters
              </button>
              <button type="button" onClick={() => setViewMode("overview")}>
                {viewMode === "overview" ? "✓ " : ""}Overview
              </button>
              <button type="button" onClick={() => setViewMode("list")}>
                {viewMode === "list" ? "✓ " : ""}Table
              </button>
            </DropdownMenu>
            <select value={sortKey} onChange={(e) => setSortKey(e.target.value as SortKey)} style={{ maxWidth: 210 }}>
              <option value="added">Sort: Recently added</option>
              <option value="title">Sort: Title</option>
              <option value="year">Sort: Year</option>
              <option value="status">Sort: Status</option>
              <option value="monitored">Sort: Monitored</option>
              {typeInfo?.shape === "single" && <option value="quality">Sort: Quality</option>}
              <option value="contentRating">Sort: Content rating</option>
              <option value="releaseDate">Sort: Release date</option>
              {typeInfo?.shape === "single" && <option value="path">Sort: Path</option>}
              {typeInfo?.shape === "single" && <option value="sizeOnDisk">Sort: Size on disk</option>}
            </select>
            {/* Every result-narrowing filter lives behind one "Filters" trigger instead of each
                being its own always-visible <select> — with View/Sort/Tags/Content
                rating/Genre/System all rendered as separate selects, this toolbar's total width
                routinely exceeded even a wide desktop window, wrapping the Save/Search group onto
                its own line below the dropdowns. Consolidating shrinks the row enough to reliably
                fit on one line, the same "reduce clutter into a popup" direction already applied
                to Export & Bulk/Customize — View/Sort/Poster size stay as direct selects since
                those are view-presentation pickers, not filters. */}
            <DropdownMenu
              label={
                <>
                  <FilterIcon /> Filters
                </>
              }
            >
              <div style={{ padding: "4px 10px 8px", display: "flex", flexDirection: "column", gap: 8, minWidth: 200 }} onClick={(e) => e.stopPropagation()}>
                <label style={{ display: "block", fontSize: "0.75rem", color: "var(--muted)" }}>
                  Status
                  <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as StatusFilter)} style={{ width: "100%", marginTop: 2 }}>
                    <option value="all">All statuses</option>
                    <option value="monitored">Monitored</option>
                    <option value="unmonitored">Unmonitored</option>
                    <option value="downloaded">Downloaded</option>
                    <option value="missing">Missing</option>
                    {/* Both computed server-side from media_items.quality/.path (mediaQuery.ts), which —
                        same as SINGLE_SHAPE_ONLY_FIELDS above — are only ever populated for "single"-shape
                        items; picking either on an episodic/collection type always returned zero results. */}
                    {typeInfo?.shape === "single" && <option value="cutoffUnmet">Cutoff unmet</option>}
                    <option value="unmatched">Unmatched (no metadata match)</option>
                    {typeInfo?.shape === "single" && <option value="filenameMismatch">Filename doesn't match title</option>}
                  </select>
                </label>
                {tags.length > 0 && (
                  <label style={{ display: "block", fontSize: "0.75rem", color: "var(--muted)" }}>
                    Tags
                    <select
                      value={tagFilter}
                      onChange={(e) => setTagFilter(e.target.value === "all" ? "all" : Number(e.target.value))}
                      style={{ width: "100%", marginTop: 2 }}
                    >
                      <option value="all">All tags</option>
                      {tags.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {stats.contentRatings.length > 0 && (
                  <label style={{ display: "block", fontSize: "0.75rem", color: "var(--muted)" }}>
                    Content rating
                    <select value={contentRatingFilter} onChange={(e) => setContentRatingFilter(e.target.value)} style={{ width: "100%", marginTop: 2 }}>
                      <option value="all">All content ratings</option>
                      {stats.contentRatings.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {stats.genres.length > 0 && (
                  <label style={{ display: "block", fontSize: "0.75rem", color: "var(--muted)" }}>
                    Genre
                    <select value={genreFilter} onChange={(e) => setGenreFilter(e.target.value)} style={{ width: "100%", marginTop: 2 }}>
                      <option value="all">All genres</option>
                      {stats.genres.map((g) => (
                        <option key={g} value={g}>
                          {g}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {type === "rom" && groupId === undefined && (
                  <label style={{ display: "block", fontSize: "0.75rem", color: "var(--muted)" }}>
                    System
                    <select value={systemFilter} onChange={(e) => setSystemFilter(e.target.value)} style={{ width: "100%", marginTop: 2 }}>
                      <option value="all">All systems</option>
                      {systemGroups.map((g) => (
                        <option key={g.id} value={g.id}>
                          {g.name}
                        </option>
                      ))}
                      <option value="unknown">Unknown system</option>
                    </select>
                  </label>
                )}
              </div>
            </DropdownMenu>
            {viewMode === "poster" && (
              <select value={posterSize} onChange={(e) => setPosterSize(e.target.value as PosterSize)} style={{ maxWidth: 190 }}>
                <option value="xsmall">X-small posters</option>
                <option value="small">Small posters</option>
                <option value="medium">Medium posters</option>
                <option value="large">Large posters</option>
                <option value="xlarge">X-large posters</option>
              </select>
            )}
            {viewMode !== "list" ? (
              <DropdownMenu label={viewMode === "poster" ? "Poster info" : "Overview info"}>
                {allFieldKeys.map((field) => (
                  <label
                    key={field}
                    style={{ display: "flex", alignItems: "center", gap: 6, padding: "4px 10px", cursor: "pointer" }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <input type="checkbox" checked={posterFields.has(field)} onChange={() => togglePosterField(field)} style={{ width: "auto" }} />
                    {fieldLabel(field)}
                  </label>
                ))}
              </DropdownMenu>
            ) : (
              <DropdownMenu label="Columns">
                {allFieldKeys.map((field) => (
                  <label
                    key={field}
                    style={{ display: "flex", alignItems: "center", gap: 6, padding: "4px 10px", cursor: "pointer" }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <input type="checkbox" checked={listColumns.has(field)} onChange={() => toggleListColumn(field)} style={{ width: "auto" }} />
                    {fieldLabel(field)}
                  </label>
                ))}
              </DropdownMenu>
            )}
            {savedViews.length > 0 && (
              <select
                value={activeViewId}
                onChange={(e) => {
                  const view = savedViews.find((v) => v.id === Number(e.target.value));
                  if (view) applyView(view);
                  else setActiveViewId("");
                }}
                style={{ maxWidth: 180 }}
                title="Saved combinations of sort/filter/columns for this library"
              >
                <option value="">Views...</option>
                {savedViews.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            )}
            {/* Grouped in one flex unit (rather than giving Save its own marginLeft:auto) so Save/
                Delete-view/Search always wrap together and land pushed to the right edge of
                whichever row they end up on — with each element's own auto-margin, a narrower
                viewport could wrap Search onto a new line by itself, left-aligned, separated from
                the Save button it's meant to sit immediately after. */}
            <span style={{ display: "flex", gap: 6, marginLeft: "auto" }}>
              {auth.isAdmin && (
                <button
                  type="button"
                  className="icon-button"
                  onClick={saveCurrentAsView}
                  title="Save the current sort/filter/columns as a reusable named view"
                  aria-label="Save view"
                >
                  <SaveIcon />
                </button>
              )}
              {auth.isAdmin && activeViewId !== "" && (
                <button type="button" className="icon-button danger" onClick={deleteActiveView} title="Delete this saved view" aria-label="Delete view">
                  <TrashIcon />
                </button>
              )}
              <input
                type="search"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder={`Search ${typeLabel.toLowerCase()}...`}
                style={{ maxWidth: 220 }}
              />
            </span>
          </>
        }
      />

      {auth.isAdmin && selectMode && selected.size > 0 && (
        <div className="form-panel toolbar">
          <strong>{selected.size} selected</strong>
          <button type="button" className="icon-button" onClick={() => bulkMonitor(true)} title="Monitor" aria-label="Monitor selected">
            <CheckSquareIcon />
          </button>
          <button type="button" className="icon-button" onClick={() => bulkMonitor(false)} title="Unmonitor" aria-label="Unmonitor selected">
            <SlashIcon />
          </button>
          <button type="button" className="icon-button" onClick={bulkSearch} title="Search selected" aria-label="Search selected">
            <SearchIcon />
          </button>
          <button
            type="button"
            className="icon-button"
            onClick={bulkRefresh}
            disabled={!!refreshJob}
            title={refreshJob ? "Refreshing..." : "Refresh selected — re-pull overview/poster/year for just these items"}
            aria-label="Refresh selected"
          >
            <RotateCcwIcon />
          </button>
          {metadataProviderCount > 1 && (
            <button
              type="button"
              className="icon-button"
              onClick={bulkMatchProviders}
              disabled={!!matchJob}
              title={matchJob ? "Matching..." : "Match All Providers — for just these items, search every other configured metadata provider and merge in its id/metadata"}
              aria-label="Match All Providers for selected"
            >
              <GlobeIcon />
            </button>
          )}
          <button
            type="button"
            className="icon-button"
            onClick={organizeSelected}
            disabled={!!organizeJob}
            title={organizeJob ? "Organizing..." : "Organize & Rename selected — move/rename just these items' already-imported files to match the current naming template"}
            aria-label="Organize & Rename selected"
          >
            <FolderIcon />
          </button>
          <button type="button" className="icon-button danger" onClick={bulkDelete} title="Remove" aria-label="Remove selected">
            <TrashIcon />
          </button>
          <select
            value={bulkEditQualityProfileId}
            onChange={(e) => setBulkEditQualityProfileId(e.target.value ? Number(e.target.value) : "")}
          >
            <option value="">Quality profile...</option>
            {bulkEditProfiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <select value={bulkEditRootFolderId} onChange={(e) => setBulkEditRootFolderId(e.target.value ? Number(e.target.value) : "")}>
            <option value="">Root folder...</option>
            {bulkEditFolders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.path}
              </option>
            ))}
          </select>
          <button type="button" className="icon-button" onClick={bulkEdit} disabled={!bulkEditQualityProfileId && !bulkEditRootFolderId} title="Apply" aria-label="Apply quality profile / root folder to selected">
            <CheckIcon />
          </button>
          {tags.length > 0 && (
            <>
              <select value={tagToApply} onChange={(e) => setTagToApply(e.target.value ? Number(e.target.value) : "")}>
                <option value="">Add tag...</option>
                {tags.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
              <button type="button" className="icon-button" onClick={bulkTag} disabled={!tagToApply} title="Apply tag" aria-label="Apply tag to selected">
                <PlusCircleIcon />
              </button>
            </>
          )}
          <button className="secondary" onClick={() => setSelected(new Set())}>
            Clear selection
          </button>
        </div>
      )}

      {loading && <p className="empty">Loading...</p>}
      {!loading && items.length === 0 && (
        <p className="empty">Nothing here yet. Add media from the "Add Media" tab.</p>
      )}

      {viewMode === "poster" ? (
        <div className="grid" style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${POSTER_SIZE_PX[posterSize]}px, 1fr))` }}>
          {items.map((item) => (
            <div key={item.id} data-item-id={item.id} className="card" onClick={() => navigate(`/media/${item.id}`)} style={{ position: "relative" }}>
              {selectMode && (
                <input
                  type="checkbox"
                  checked={selected.has(item.id)}
                  onClick={(e) => toggleSelect(item.id, e)}
                  onChange={() => {}}
                  style={{ position: "absolute", top: 8, left: 8, width: 18, height: 18, zIndex: 1 }}
                />
              )}
              <div className="poster" style={item.posterUrl ? { backgroundImage: `url(${item.posterUrl})` } : undefined}>
                {!item.posterUrl && "No poster"}
                <div
                  style={{
                    position: "absolute",
                    top: 4,
                    right: 4,
                    background: "rgba(0,0,0,0.55)",
                    borderRadius: "50%",
                    width: 24,
                    height: 24,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <MonitorToggle monitored={!!item.monitored} onToggle={() => toggleItemMonitored(item)} readOnly={!auth.isAdmin} />
                </div>
                <div className={`poster-banner ${posterBanner(item).cls}`}>{posterBanner(item).label}</div>
              </div>
              <div className="meta">
                <div className="title">{item.title}</div>
                <div className="sub">
                  {allFieldKeys
                    // "status" and "monitored" are deliberately excluded here even when selected in
                    // Poster info — the colored poster-banner already shows Downloaded/Missing/etc.
                    // at a glance, and the MonitorToggle icon overlaid on the poster already shows
                    // monitored/unmonitored regardless of this field list; repeating either as plain
                    // text underneath was pure duplication (previously only "status" got this
                    // treatment — "monitored" only blanked itself for monitored items, so an
                    // unmonitored item's plain-text "unmonitored" duplicated the same banner's
                    // "Unmonitored" label). Overview view's own badge+icon (below) need the identical
                    // exclusion for the identical reason.
                    .filter((f) => posterFields.has(f) && f !== "status" && f !== "monitored")
                    .map((f) => fieldValue(item, f, customColumnsForType))
                    .filter(Boolean)
                    .join(" · ")}
                </div>
                {typeof item.childCount === "number" && item.childCount > 0 && (
                  <div style={{ marginTop: 6 }} title={`${item.childHaveCount ?? 0}/${item.childCount} ${childLabelPlural} downloaded`}>
                    <div className="progress-bar" style={{ width: "100%" }}>
                      <div style={{ width: `${Math.round(((item.childHaveCount ?? 0) / item.childCount) * 100)}%` }} />
                    </div>
                    <div className="sub">
                      {item.childHaveCount ?? 0}/{item.childCount}
                    </div>
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      ) : viewMode === "overview" ? (
        <div>
          {items.map((item) => {
            const banner = posterBanner(item);
            return (
              <div key={item.id} data-item-id={item.id} className="overview-row" onClick={() => navigate(`/media/${item.id}`)}>
                {selectMode && (
                  <input
                    type="checkbox"
                    checked={selected.has(item.id)}
                    onClick={(e) => toggleSelect(item.id, e)}
                    onChange={() => {}}
                  />
                )}
                <MonitorToggle monitored={!!item.monitored} onToggle={() => toggleItemMonitored(item)} readOnly={!auth.isAdmin} />
                <div className="poster-thumb" style={item.posterUrl ? { backgroundImage: `url(${item.posterUrl})` } : undefined} />
                <div className="overview-main">
                  <div className="overview-title">{item.title}</div>
                  <div className="overview-fields">
                    <span className={`badge ${banner.cls === "downloaded" ? "ok" : banner.cls === "missing" ? "danger" : ""}`}>
                      {banner.label}
                    </span>
                    {allFieldKeys
                      // Same "status"/"monitored" exclusion as Poster view above — this row already
                      // has its own badge (just above) and MonitorToggle icon showing Downloaded/
                      // Missing/monitored state at a glance.
                      .filter((f) => posterFields.has(f) && f !== "status" && f !== "monitored")
                      .map((f) => fieldValue(item, f, customColumnsForType))
                      .filter(Boolean)
                      .map((v, i) => (
                        <span key={i}>{v}</span>
                      ))}
                  </div>
                </div>
                {typeof item.childCount === "number" && item.childCount > 0 && (
                  <div title={`${item.childHaveCount ?? 0}/${item.childCount} ${childLabelPlural} downloaded`}>
                    <div className="progress-bar">
                      <div style={{ width: `${Math.round(((item.childHaveCount ?? 0) / item.childCount) * 100)}%` }} />
                    </div>
                    <div className="sub">
                      {item.childHaveCount ?? 0}/{item.childCount}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <table>
          <thead>
            <tr>
              {selectMode && <th></th>}
              <th>Title</th>
              {hasChildren && <th>Progress</th>}
              {allFieldKeys
                .filter((f) => listColumns.has(f))
                .map((f) => (
                  <th key={f}>{fieldLabel(f)}</th>
                ))}
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.id} data-item-id={item.id} onClick={() => navigate(`/media/${item.id}`)} style={{ cursor: "pointer" }}>
                {selectMode && (
                  <td>
                    <input
                      type="checkbox"
                      checked={selected.has(item.id)}
                      onClick={(e) => toggleSelect(item.id, e)}
                      onChange={() => {}}
                    />
                  </td>
                )}
                <td>{item.title}</td>
                {hasChildren && (
                  <td>
                    {typeof item.childCount === "number" && item.childCount > 0 ? (
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <div className="progress-bar">
                          <div style={{ width: `${Math.round(((item.childHaveCount ?? 0) / item.childCount) * 100)}%` }} />
                        </div>
                        <span className="sub">
                          {item.childHaveCount ?? 0}/{item.childCount}
                        </span>
                      </div>
                    ) : (
                      <span className="sub">—</span>
                    )}
                  </td>
                )}
                {allFieldKeys
                  .filter((f) => listColumns.has(f))
                  .map((f) =>
                    f === "status" ? (
                      <td key={f}>
                        {(() => {
                          const banner = posterBanner(item);
                          return (
                            <span className={`badge ${banner.cls === "downloaded" ? "ok" : banner.cls === "missing" ? "danger" : ""}`}>
                              {banner.label}
                            </span>
                          );
                        })()}
                      </td>
                    ) : f === "monitored" ? (
                      <td key={f}>
                        <MonitorToggle monitored={!!item.monitored} onToggle={() => toggleItemMonitored(item)} readOnly={!auth.isAdmin} />
                      </td>
                    ) : (
                      <td key={f}>{fieldValue(item, f, customColumnsForType)}</td>
                    )
                  )}
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {filteredTotal > 0 && (
        <div ref={paginationRef} className="toolbar" style={{ justifyContent: "center", marginTop: 20 }}>
          {filteredTotal > pageSize && (
            <>
              <button
                type="button"
                className="icon-button"
                onClick={() => setPage((p) => Math.max(0, p - 1))}
                disabled={page === 0 || loading}
                title="Previous page"
                aria-label="Previous page"
              >
                <ChevronLeftIcon />
              </button>
              <span className="sub">
                Page {page + 1} of {totalPages} ({filteredTotal} total)
              </span>
              <button
                type="button"
                className="icon-button"
                onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                disabled={page >= totalPages - 1 || loading}
                title="Next page"
                aria-label="Next page"
              >
                <ChevronRightIcon />
              </button>
            </>
          )}
          <select
            value={pageSize}
            onChange={(e) => setPageSize(Number(e.target.value))}
            style={{ maxWidth: 140 }}
            title="Items per page"
          >
            {PAGE_SIZE_OPTIONS.map((n) => (
              <option key={n} value={n}>
                {n} per page
              </option>
            ))}
          </select>
        </div>
      )}

      {auth.isAdmin && showExportBulk && (
        <Modal title="Export & Bulk" onClose={() => setShowExportBulk(false)} maxWidth={420}>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <button
              type="button"
              className="secondary"
              onClick={() => {
                exportCsv();
                setShowExportBulk(false);
              }}
            >
              Export CSV
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => {
                exportMetadata("nfo");
                setShowExportBulk(false);
              }}
            >
              Export metadata (.nfo)
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => {
                exportMetadata("json");
                setShowExportBulk(false);
              }}
            >
              Export metadata (JSON)
            </button>
            {["movie", "series", "anime", "sports", "ppv"].includes(type) && (
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  exportMetadata("plexmatch");
                  setShowExportBulk(false);
                }}
                title="A .plexmatch file per item's own folder — Plex's own match-override format, since Plex doesn't read .nfo sidecars"
              >
                Export for Plex (.plexmatch)
              </button>
            )}
            {["author", "audiobook", "comic", "manga"].includes(type) && (
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  exportCalibre();
                  setShowExportBulk(false);
                }}
              >
                Export for Calibre
              </button>
            )}
            <div className="dropdown-divider" />
            <button
              type="button"
              className="secondary"
              onClick={() => {
                csvInputRef.current?.click();
                setShowExportBulk(false);
              }}
              disabled={importingCsv}
            >
              {importingCsv ? "Importing..." : "Bulk edit via CSV..."}
            </button>
          </div>
        </Modal>
      )}

      {showRenamePreview && (
        <RenamePreviewModal
          endpoint={`/media/rename-files?type=${type}`}
          itemLabel={renameSelectedOnly ? `${selected.size} selected item(s)` : typeLabel}
          body={renameSelectedOnly ? { mediaItemIds: Array.from(selected) } : undefined}
          onClose={() => setShowRenamePreview(false)}
          onDone={onRenameDone}
        />
      )}

      {showMediaServerImport && (
        <Modal title="Import from Media Server" onClose={() => setShowMediaServerImport(false)} maxWidth={480}>
          <p style={{ color: "var(--muted)", fontSize: "0.85rem", marginTop: 0 }}>
            Pulls every {type === "movie" ? "movie" : "show and its episodes"} your configured
            media server has — with real title, year, poster, and external ids{type !== "movie" && ", plus each episode's own file"} — matching against anything already in this library first
            (by path, then external id, then title/year{type !== "movie" && "/season/episode"}) and
            creating a new entry for anything genuinely new. Runs in the background; check the Logs
            page for the result.
          </p>
          {mediaServerImportFolders.length === 0 ? (
            <p className="empty">No root folder configured for this library yet — add one in Settings first.</p>
          ) : (
            <>
              <label htmlFor="librarytype-root-folder-for-newly-created-items-2">Root folder for newly-created items</label>
              <select id="librarytype-root-folder-for-newly-created-items-2"
                value={mediaServerImportFolderId}
                onChange={(e) => setMediaServerImportFolderId(e.target.value ? Number(e.target.value) : "")}
              >
                {mediaServerImportFolders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.path}
                  </option>
                ))}
              </select>
              <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                <button type="button" onClick={runMediaServerImport} disabled={mediaServerImporting || !mediaServerImportFolderId}>
                  {mediaServerImporting ? "Starting..." : "Start import"}
                </button>
                <button type="button" className="secondary" onClick={() => setShowMediaServerImport(false)}>
                  Cancel
                </button>
              </div>
            </>
          )}
        </Modal>
      )}

      {showStarrImport && (
        <Modal title={`Import from ${starrAppName}`} onClose={() => setShowStarrImport(false)} maxWidth={480}>
          <p style={{ color: "var(--muted)", fontSize: "0.85rem", marginTop: 0 }}>
            Migrates an already-organized {starrAppName}{" "}
            {type === "movie"
              ? "movie"
              : type === "artist"
                ? "artist and album"
                : type === "author"
                  ? "author and book"
                  : "show and episode"}{" "}
            library into AoNarr — pulled from {starrAppName}'s own API with real title/poster/external-id
            metadata, matching against anything already in this library first (by path, then external id, then
            title{type === "movie" || type === "series" || type === "anime" ? "/year" : ""}
            {type !== "movie" && type !== "artist" && type !== "author" && "/season/episode"}) and creating a new
            entry for anything genuinely new. Anything {starrAppName} has monitored but hasn't downloaded yet
            comes in too, as monitored+missing — AoNarr picks those up in its own wanted/missing search the same
            as anything added directly — it doesn't only import what's already on disk. The URL and API key are
            only used for this one import, not saved. Runs in the background; check the Logs page for the
            result.
          </p>
          {starrImportFolders.length === 0 ? (
            <p className="empty">No root folder configured for this library yet — add one in Settings first.</p>
          ) : (
            <>
              <label>{starrAppName} URL</label>
              <input
                type="text"
                value={starrUrl}
                onChange={(e) => setStarrUrl(e.target.value)}
                placeholder={`http://localhost:${
                  type === "movie" ? "7878" : type === "artist" ? "8686" : type === "author" ? "8787" : "8989"
                }`}
              />
              <label>{starrAppName} API key</label>
              <input type="text" value={starrApiKey} onChange={(e) => setStarrApiKey(e.target.value)} placeholder="Settings → General → Security" />
              <label htmlFor="librarytype-root-folder-for-newly-created-items-3">Root folder for newly-created items</label>
              <select id="librarytype-root-folder-for-newly-created-items-3" value={starrImportFolderId} onChange={(e) => setStarrImportFolderId(e.target.value ? Number(e.target.value) : "")}>
                {starrImportFolders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.path}
                  </option>
                ))}
              </select>
              <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                <button
                  type="button"
                  onClick={runStarrImport}
                  disabled={starrImporting || !starrImportFolderId || !starrUrl.trim() || !starrApiKey.trim()}
                >
                  {starrImporting ? "Starting..." : "Start import"}
                </button>
                <button type="button" className="secondary" onClick={() => setShowStarrImport(false)}>
                  Cancel
                </button>
              </div>
            </>
          )}
        </Modal>
      )}

      {sortKey === "title" && letterIndex.length > 0 && (
        <div
          style={{
            position: "fixed",
            right: 6,
            top: "50%",
            transform: "translateY(-50%)",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: 1,
            zIndex: 5,
            background: "var(--panel, rgba(0,0,0,0.35))",
            borderRadius: 6,
            padding: "6px 3px",
          }}
        >
          {ALPHABET_LETTERS.map((letter) => {
            const has = letterIndex.some((e) => e.letter === letter);
            return (
              <button
                key={letter}
                type="button"
                onClick={() => jumpToLetter(letter)}
                disabled={!has}
                title={has ? `Jump to ${letter}` : undefined}
                style={{
                  background: "transparent",
                  border: "none",
                  padding: "1px 4px",
                  margin: 0,
                  font: "inherit",
                  fontSize: "0.68rem",
                  lineHeight: 1.4,
                  color: has ? "var(--text)" : "var(--muted)",
                  opacity: has ? 1 : 0.35,
                  cursor: has ? "pointer" : "default",
                }}
              >
                {letter}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
