import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { api, ApiError, downloadFile } from "../api/client.js";
import { linkOnOrigin } from "../utils/urlBase.js";
import GroupPicker from "../components/GroupPicker.js";
import Modal from "../components/Modal.js";
import MonitorToggle from "../components/MonitorToggle.js";
import SearchMatchModal, { type MetadataSearchResult } from "../components/SearchMatchModal.js";
import RenamePreviewModal from "../components/RenamePreviewModal.js";
import type { LibraryGroup } from "../types.js";
import { useAuth } from "../context/AuthContext.js";
import { useBackgroundJobs } from "../context/BackgroundJobsContext.js";
import ItemProfileControls from "../components/ItemProfileControls.js";
import { useMediaTypes } from "../hooks/useMediaTypes.js";
import { useSortableTable } from "../hooks/useSortableTable.js";
import {
  ShareIcon,
  AutoSearchIcon,
  SearchIcon,
  InboxIcon,
  ZapIcon,
  RotateCcwIcon,
  ClockIcon,
  AlertTriangleIcon,
  DownloadIcon,
  LayersIcon,
  ColumnsIcon,
  FilmIcon,
  ListIcon,
  ShieldIcon,
  PlusCircleIcon,
  SlashIcon,
  CpuIcon,
  CalendarIcon,
  StarIcon,
  BriefcaseIcon,
  UsersIcon,
  HardDriveIcon,
  GlobeIcon,
  SlidersIcon,
} from "../components/NavIcons.js";
import { TrashIcon, PencilIcon, FolderIcon, EyeIcon, ArrowLeftIcon, ArrowUpIcon, GridIcon, ChevronsDownIcon, ChevronsUpIcon } from "../components/ActionIcons.js";
import { ProviderIcon } from "../components/ProviderIcons.js";
import { PageToolbar, ToolbarButton, ToolbarSeparator } from "../components/PageToolbar.js";
import type { Collection, HistoryEvent, MediaInfo, MediaItem, QualityProfile, RootFolder, SearchDetail, SearchResult, Tag } from "../types.js";
import { formatBytes, formatMediaInfo } from "../utils/format.js";
import { formatCalendarDate, formatDate, formatDateTime, formatIsoDate } from "../utils/dateFormat.js";
import { displayableImageUrl } from "../utils/artwork.js";
import { useContentRatings } from "../hooks/useContentRatings.js";
import { notify } from "../utils/notify.js";
import { confirmDialog } from "../utils/confirmDialog.js";
import { deleteFilesLabel } from "../utils/deleteFilesLabel.js";
import { promptDialog } from "../utils/promptDialog.js";

/** Maps a recognized external-id provider key to a link builder — unrecognized providers still
 * show as plain text, this is just a convenience for the common ones. */
const EXTERNAL_ID_LINKS: Record<string, (id: string, type: string) => string> = {
  tmdb: (id, type) => `https://www.themoviedb.org/${type === "series" || type === "anime" || type === "sports" ? "tv" : "movie"}/${id}`,
  imdb: (id) => `https://www.imdb.com/title/${id}/`,
  tvdb: (id) => `https://thetvdb.com/?id=${id}&tab=series`,
  tvmaze: (id) => `https://www.tvmaze.com/shows/${id}`,
  anilist: (id) => `https://anilist.co/anime/${id}`,
  musicbrainz: (id) => `https://musicbrainz.org/artist/${id}`,
  discogs: (id) => `https://www.discogs.com/artist/${id}`,
  openlibrary: (id) => `https://openlibrary.org${id.startsWith("/") ? id : `/${id}`}`,
  comicvine: (id) => `https://comicvine.gamespot.com/-/${id}/`,
  igdb: (id) => `https://www.igdb.com/games/${id}`,
  trakt: (id, type) => `https://trakt.tv/${type === "series" || type === "anime" || type === "sports" ? "shows" : "movies"}/${id}`,
};

interface CastMember {
  personId: number;
  name: string;
  character: string | null;
  photoUrl: string | null;
}

interface TmdbCollectionPart {
  tmdbId: number;
  title: string;
  year: number | null;
  overview: string | null;
  posterUrl: string | null;
  releaseDate: string | null;
  libraryItemId: number | null;
}

interface TmdbCollection {
  id: number;
  name: string;
  overview: string | null;
  posterUrl: string | null;
  parts: TmdbCollectionPart[];
}

export interface Episode {
  id: number;
  seasonNumber: number;
  episodeNumber: number;
  title: string | null;
  airDate: string | null;
  overview: string | null;
  monitored: 0 | 1;
  hasFile: 0 | 1;
  quality: string | null;
  filePath: string | null;
  mediaInfo: MediaInfo | null;
  sizeBytes: number | null;
  sceneSeasonNumber: number | null;
  sceneEpisodeNumber: number | null;
}

interface SubItem {
  id: number;
  title: string;
  releaseDate: string | null;
  externalId: string | null;
  externalProvider: string | null;
  monitored: 0 | 1;
  hasFile: 0 | 1;
  quality: string | null;
  mediaInfo: MediaInfo | null;
  posterUrl: string | null;
}

interface SeasonInfo {
  id: number;
  mediaItemId: number;
  seasonNumber: number;
  posterUrl: string | null;
}

type MediaDetailResponse = MediaItem & { children: Episode[] | SubItem[]; seasons: SeasonInfo[]; tags: Tag[] };

interface ScanImportResult {
  matched: number;
  created: number;
  skipped: number;
  skippedFiles?: { path: string; reason: string }[];
  unsupported?: string;
  /** A whole-library scan of this type is running or queued; it covers this item's files instead. */
  alreadyRunning?: boolean;
}

const SCAN_ALREADY_RUNNING_MESSAGE = "A library scan is already running; it will pick up this item's files.";

/** A bare "matched 0, created 0, skipped N" told an admin nothing about WHY — usually a title
 * guessed from the folder/filename not matching this item closely enough, or an unrecognized
 * season/episode naming pattern. Surfaces the first few actual reasons right in the result alert
 * instead of making them go dig through the container logs (which this same scan now also writes
 * to via logScanResult on the server, for anyone who wants the full list). */
function scanImportSummary(result: ScanImportResult): string {
  let msg = `Scan & Import complete — matched ${result.matched}, created ${result.created}, skipped ${result.skipped}.`;
  if (result.skipped > 0 && result.skippedFiles && result.skippedFiles.length > 0) {
    const shown = result.skippedFiles.slice(0, 5);
    msg += `\n\nWhy some files were skipped:\n${shown.map((f) => `- ${f.path.split(/[\\/]/).pop()}: ${f.reason}`).join("\n")}`;
    if (result.skippedFiles.length > shown.length) msg += `\n...and ${result.skippedFiles.length - shown.length} more (see container logs for the full list).`;
  }
  return msg;
}

type SearchTarget = { episodeId?: number; subItemId?: number; seasonNumber?: number; label: string } | null;

interface BrowseEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  isMediaFile: boolean;
  size: number | null;
}

interface BrowseResponse {
  path: string;
  anyFolder?: boolean;
  parent?: string | null;
  entries: BrowseEntry[];
}

interface ArtworkOptions {
  posters: string[];
  backgrounds: string[];
  logos: string[];
}

/** Formats a MediaInfo audio/subtitle stream list into a short human-readable summary for one
 * cell of the Files table below (e.g. "AAC 5.1 (en)", "en, fr, de") — the full per-track detail
 * this used to show in a separate expandable "File details" panel now lives directly in that
 * table's own columns instead. */
function summarizeAudio(mediaInfo: MediaInfo): string {
  if (mediaInfo.audioStreams && mediaInfo.audioStreams.length > 0) {
    return mediaInfo.audioStreams
      .map((a) => [a.codec, a.channelLayout ?? (a.channels ? `${a.channels}ch` : null), a.language && a.language !== "und" ? `(${a.language})` : null].filter(Boolean).join(" "))
      .join(", ");
  }
  if (mediaInfo.audioCodec) {
    return [mediaInfo.audioCodec, mediaInfo.audioChannels ? `${mediaInfo.audioChannels}ch` : null].filter(Boolean).join(" ");
  }
  return "-";
}

function summarizeSubtitles(mediaInfo: MediaInfo): string {
  if (!mediaInfo.subtitleStreams || mediaInfo.subtitleStreams.length === 0) return "-";
  return mediaInfo.subtitleStreams.map((s) => s.language ?? "und").join(", ");
}

/** A release's age as one short figure for the search list: 40m, 5h, 12d, 7mo, 2y; "-" when the indexer gave no date. */
function formatReleaseAge(minutes: number | null | undefined): string {
  if (minutes == null) return "-";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  const days = Math.floor(minutes / 1440);
  if (days < 60) return `${days}d`;
  if (days < 730) return `${Math.floor(days / 30)}mo`;
  return `${Math.floor(days / 365)}y`;
}

/** Null when the value isn't a usable date, so the header falls back to the year. */
function formatReleaseDate(value: string | null | undefined): string | null {
  return formatCalendarDate(value, { year: "numeric", month: "short", day: "numeric" }) || null;
}

export default function MediaDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { auth } = useAuth();
  const isAdmin = auth.isAdmin;
  const mediaTypes = useMediaTypes();
  const contentRatings = useContentRatings();
  const [item, setItem] = useState<MediaDetailResponse | null>(null);
  const [target, setTarget] = useState<SearchTarget>(null);
  const [results, setResults] = useState<SearchResult[] | null>(null);
  /** How each indexer did in the search that produced `results`: a failed one otherwise looks like "nothing exists". */
  const [indexerOutcomes, setIndexerOutcomes] = useState<SearchDetail["indexers"]>([]);
  // The list opens in the server's order, the one an automatic search would choose from; a header click sorts it.
  const { sortRows: sortSearchResults, sortableHeader: searchResultHeader } = useSortableTable<
    SearchResult,
    "server" | "title" | "quality" | "formatScore" | "indexer" | "age" | "size" | "seeders"
  >("server", "asc");
  const { sortRows: sortChildren, sortableHeader: childHeader } = useSortableTable<SubItem, "title" | "releaseDate">("title");
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [showImport, setShowImport] = useState(false);
  const [browsePath, setBrowsePath] = useState("");
  const [showMove, setShowMove] = useState(false);
  const { jobs, startJob } = useBackgroundJobs();
  const [showMoveFiles, setShowMoveFiles] = useState(false);
  const [moveFilesDestination, setMoveFilesDestination] = useState(0);
  const [moveFilesPlan, setMoveFilesPlan] = useState<{ moved: { kind: string; from: string; to: string }[]; skipped: { path: string; reason: string }[]; errors: { error: string }[] } | null>(null);
  const [openSeasons, setOpenSeasons] = useState<Set<number>>(new Set());
  const [syncingSceneNumbering, setSyncingSceneNumbering] = useState(false);
  const [seededSeasons, setSeededSeasons] = useState(false);
  const [groupBreadcrumb, setGroupBreadcrumb] = useState<string | null>(null);
  const [groupChain, setGroupChain] = useState<number[] | null>(null);
  const [pendingGroupId, setPendingGroupId] = useState<number | null>(null);
  const [metadataProviders, setMetadataProviders] = useState<Record<string, string[]>>({});
  const [fetchingProvider, setFetchingProvider] = useState<string | null>(null);
  // Which source ("current" or a provider key) is picked per field in the metadata-merge table —
  // reset whenever a fresh provider is fetched, so a stale pick from a previous item/session
  // doesn't silently carry over to a different field's actual source list.
  const [mergeChoice, setMergeChoice] = useState<{ title: string; year: string; overview: string; posterUrl: string }>({
    title: "current",
    year: "current",
    overview: "current",
    posterUrl: "current",
  });
  const [applyingMerge, setApplyingMerge] = useState(false);
  const [browseEntries, setBrowseEntries] = useState<BrowseEntry[]>([]);
  const [browseAnyFolder, setBrowseAnyFolder] = useState(false);
  const [browseParent, setBrowseParent] = useState<string | null>(null);
  const [browseError, setBrowseError] = useState<string | null>(null);
  // Downloads-relative browse paths are joined with the server host's own separator, and the
  // client can't tell a Windows "\" from a "\" inside a POSIX folder name — so Up goes back to
  // the folder each path was opened from rather than guessing a parent from the string.
  const browseOpenedFrom = useRef(new Map<string, string>());
  const [customFolderInput, setCustomFolderInput] = useState("");
  const [aiGuesses, setAiGuesses] = useState<Record<string, string>>({});
  const [aiIdentifying, setAiIdentifying] = useState<string | null>(null);
  const [importSubItemId, setImportSubItemId] = useState<number | "">("");
  const [newChildTitle, setNewChildTitle] = useState("");
  const [addingChild, setAddingChild] = useState(false);

  const [allTags, setAllTags] = useState<Tag[]>([]);
  const [rootFolders, setRootFolders] = useState<RootFolder[]>([]);
  const [qualityProfiles, setQualityProfiles] = useState<QualityProfile[]>([]);
  const [externalUrl, setExternalUrl] = useState("");
  const [tagToAdd, setTagToAdd] = useState<number | "">("");

  const [showMetadataSources, setShowMetadataSources] = useState(false);
  const [sourcesError, setSourcesError] = useState<string | null>(null);
  // Editable before any "Fetch from ..." click — some providers' own search doesn't handle an "&",
  // an apostrophe, or other punctuation in the title well, so this starts at the same "title year"
  // guess the backend used to always build unconditionally, but the admin can retype it to whatever
  // text that provider's search actually resolves correctly.
  const [sourcesQuery, setSourcesQuery] = useState("");
  const [showAllCast, setShowAllCast] = useState(false);
  const [showAllAltTitles, setShowAllAltTitles] = useState(false);
  const [showArtwork, setShowArtwork] = useState(false);
  const [artworkOptions, setArtworkOptions] = useState<ArtworkOptions | null>(null);
  const [loadingArtwork, setLoadingArtwork] = useState(false);
  const [artworkError, setArtworkError] = useState<string | null>(null);

  const [allCollections, setAllCollections] = useState<Collection[]>([]);
  const [collectionToAdd, setCollectionToAdd] = useState<number | "">("");

  const [cast, setCast] = useState<CastMember[] | null>(null);
  const [alternateTitles, setAlternateTitles] = useState<string[] | null>(null);
  const [externalRatings, setExternalRatings] = useState<{
    imdbRating: number | null;
    rottenTomatoesScore: number | null;
    metacriticScore: number | null;
  } | null>(null);
  const [tmdbCollection, setTmdbCollection] = useState<TmdbCollection | null>(null);
  const [addingCollectionPart, setAddingCollectionPart] = useState<number | null>(null);
  const [trailerUrl, setTrailerUrl] = useState<string | null>(null);
  const [watched, setWatched] = useState(false);
  const [watchStateError, setWatchStateError] = useState<string | null>(null);
  const [showSearchMatch, setShowSearchMatch] = useState(false);
  const [scanningItem, setScanningItem] = useState(false);
  const [refreshingItem, setRefreshingItem] = useState(false);
  const [writingFiles, setWritingFiles] = useState(false);
  const [showEditMetadata, setShowEditMetadata] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [history, setHistory] = useState<HistoryEvent[] | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const historyRequestRef = useRef(0);
  const [editTitle, setEditTitle] = useState("");
  const [editYear, setEditYear] = useState("");
  const [editOverview, setEditOverview] = useState("");
  const [editPosterUrl, setEditPosterUrl] = useState("");
  const [editBackdropUrl, setEditBackdropUrl] = useState("");
  const [savingMetadata, setSavingMetadata] = useState(false);
  const [showRenamePreview, setShowRenamePreview] = useState(false);
  const [importTargets, setImportTargets] = useState<Record<string, number | "">>({});
  const [importChecked, setImportChecked] = useState<Record<string, boolean>>({});
  const [importingBatch, setImportingBatch] = useState(false);
  const [importOnlyEpisodeId, setImportOnlyEpisodeId] = useState<number | null>(null);
  const [importOnlySeasonNumber, setImportOnlySeasonNumber] = useState<number | null>(null);
  const [seasonActionBusy, setSeasonActionBusy] = useState<{ seasonNumber: number; action: string } | null>(null);
  const [seasonView, setSeasonView] = useState<"list" | "tile">(() => (localStorage.getItem("aonarr_season_view") as "list" | "tile") || "list");
  const [showEpisodeFilePath, setShowEpisodeFilePath] = useState(() => localStorage.getItem("aonarr_episode_show_filepath") === "1");
  const [showSplit, setShowSplit] = useState(false);
  const [splitSelected, setSplitSelected] = useState<Set<number>>(new Set());
  const [splitTitle, setSplitTitle] = useState("");
  const [splittingItem, setSplittingItem] = useState(false);

  // Item -> item navigation (a TMDB collection part, a series sibling) reuses this mounted
  // component rather than remounting it, so a slower response for the previous id resolving after
  // a newer navigation would otherwise overwrite the new item's header/episodes with the old one's.
  // load() reads the id from a ref, not its render's closure: a handler that awaited a slow
  // mutation calls the load() it captured at click time, which would otherwise refetch the item
  // the admin has since navigated away from and win the ordering guard as the newest request.
  const loadRequestRef = useRef(0);
  const patchSeqRef = useRef(0);
  const idRef = useRef(id);
  idRef.current = id;
  const [loadError, setLoadError] = useState<string | null>(null);
  function load() {
    const requestId = ++loadRequestRef.current;
    const loadingId = idRef.current;
    const patchSeqAtStart = patchSeqRef.current;
    // Only a different item blanks the page. A post-action refetch of the same item keeps it
    // rendered: dropping to the "Loading..." line clamps the scroll to the top and remounts every
    // open modal (search results, manual import) mid-task.
    setItem((prev) => (prev && String(prev.id) === loadingId ? prev : null));
    setLoadError(null);
    api.get<MediaDetailResponse>(`/media/${loadingId}`).then(
      (data) => {
        if (loadRequestRef.current !== requestId) return;
        // The page stays clickable during that refetch, so a patchItem() (monitored, protected,
        // tags...) may have landed after this GET read the row; applying the snapshot would put
        // the old value back on screen, so fetch again instead.
        if (patchSeqRef.current !== patchSeqAtStart) load();
        else setItem(data);
      },
      (e) => {
        if (loadRequestRef.current === requestId) setLoadError((e as Error).message);
      }
    );
  }

  /** Applies a post-await update only while that same item is still the one on screen. */
  function patchItem(itemId: number, update: (prev: MediaDetailResponse) => MediaDetailResponse) {
    if (String(itemId) === idRef.current) patchSeqRef.current++;
    setItem((prev) => (prev && prev.id === itemId ? update(prev) : prev));
  }

  useEffect(load, [id]);
  // "Move files" runs as a background job: the root folder and the file paths on screen are the old ones until the item
  // is read again, so the page reloads once when this title's move job has finished.
  const reloadedForMoveJob = useRef(new Set<string>());
  const titleMoveJob = jobs.find((j) => j.kind === "move" && j.type === `title-${id}`);
  useEffect(() => {
    if (!titleMoveJob || titleMoveJob.running || titleMoveJob.finishedAt === null) return;
    const key = `${titleMoveJob.id}:${titleMoveJob.startedAt}`;
    if (reloadedForMoveJob.current.has(key)) return;
    reloadedForMoveJob.current.add(key);
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [titleMoveJob?.running, titleMoveJob?.finishedAt, titleMoveJob?.startedAt]);
  useEffect(() => {
    localStorage.setItem("aonarr_season_view", seasonView);
  }, [seasonView]);
  useEffect(() => {
    localStorage.setItem("aonarr_episode_show_filepath", showEpisodeFilePath ? "1" : "0");
  }, [showEpisodeFilePath]);
  // Each per-item fetch below drops its response once the id has moved on (the cleanup flips
  // `cancelled`): the previous item's slower cast/ratings/trailer/watch-state would otherwise land
  // after the new item's and show on its page — and toggleWatched would then write the inverse of
  // the other item's flag.
  useEffect(() => {
    let cancelled = false;
    setWatched(false);
    setWatchStateError(null);
    api
      .get<{ watched: boolean }>(`/media/${id}/watch-state`)
      .then((r) => {
        if (!cancelled) setWatched(r.watched);
      })
      .catch(() => {
        if (!cancelled) setWatched(false);
      });
    return () => {
      cancelled = true;
    };
  }, [id]);
  useEffect(() => {
    let cancelled = false;
    setCast(null);
    api
      .get<CastMember[]>(`/media/${id}/cast`)
      .then((r) => {
        if (!cancelled) setCast(r);
      })
      .catch(() => {
        if (!cancelled) setCast([]);
      });
    return () => {
      cancelled = true;
    };
  }, [id]);
  useEffect(() => {
    let cancelled = false;
    setAlternateTitles(null);
    api
      .get<string[]>(`/media/${id}/alternate-titles`)
      .then((r) => {
        if (!cancelled) setAlternateTitles(r);
      })
      .catch(() => {
        if (!cancelled) setAlternateTitles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [id]);
  useEffect(() => {
    let cancelled = false;
    setExternalRatings(null);
    api
      .get<{ imdbRating: number | null; rottenTomatoesScore: number | null; metacriticScore: number | null }>(
        `/media/${id}/ratings`
      )
      .then((r) => {
        if (!cancelled) setExternalRatings(r);
      })
      .catch(() => {
        if (!cancelled) setExternalRatings(null);
      });
    return () => {
      cancelled = true;
    };
  }, [id]);
  useEffect(() => {
    setTmdbCollection(null);
    if (item?.type !== "movie") return;
    let cancelled = false;
    api
      .get<TmdbCollection | null>(`/media/${id}/collection`)
      .then((r) => {
        if (!cancelled) setTmdbCollection(r);
      })
      .catch(() => {
        if (!cancelled) setTmdbCollection(null);
      });
    return () => {
      cancelled = true;
    };
  }, [id, item?.type]);
  useEffect(() => {
    let cancelled = false;
    setTrailerUrl(null);
    api
      .get<{ url: string | null }>(`/media/${id}/trailer`)
      .then((r) => {
        if (!cancelled) setTrailerUrl(r.url);
      })
      .catch(() => {
        if (!cancelled) setTrailerUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [id]);
  useEffect(() => {
    if (isAdmin) api.get<Tag[]>("/tags").then(setAllTags);
    if (isAdmin) api.get<Record<string, string[]>>("/metadata/providers").then(setMetadataProviders);
    if (isAdmin) api.get<RootFolder[]>("/root-folders").then(setRootFolders);
    if (isAdmin) api.get<QualityProfile[]>("/quality-profiles").then(setQualityProfiles);
    if (isAdmin) api.get<Record<string, string>>("/settings").then((s) => setExternalUrl(s.externalUrl ?? ""));
    // Smart collections compute their own membership, so the add route rejects them.
    if (isAdmin) api.get<Collection[]>("/collections").then((all) => setAllCollections(all.filter((c) => !c.smartFilter)));
  }, [isAdmin]);

  useEffect(() => {
    if (!item?.groupId) {
      setGroupBreadcrumb(null);
      setGroupChain(null);
      return;
    }
    let cancelled = false;
    api.get<{ breadcrumb: LibraryGroup[] }>(`/library-groups/${item.groupId}`).then((detail) => {
      if (cancelled) return;
      setGroupBreadcrumb(detail.breadcrumb.map((g) => g.name).join(" / "));
      setGroupChain(detail.breadcrumb.map((g) => g.id));
    });
    return () => {
      cancelled = true;
    };
  }, [item?.groupId]);

  async function addToCollection() {
    if (!item || !collectionToAdd) return;
    try {
      await api.post(`/collections/${collectionToAdd}/items`, { mediaItemId: item.id });
      setCollectionToAdd("");
      notify.success("Added to collection.");
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  async function addCollectionPart(part: TmdbCollectionPart) {
    setAddingCollectionPart(part.tmdbId);
    try {
      const created = await api.post<MediaItem>("/metadata/import", {
        type: "movie",
        title: part.title,
        year: part.year,
        overview: part.overview,
        posterUrl: part.posterUrl,
        externalIds: { tmdb: String(part.tmdbId) },
        releaseDate: part.releaseDate,
        qualityProfileId: item?.qualityProfileId ?? null,
        rootFolderId: item?.rootFolderId ?? null,
        monitored: 1,
      });
      navigate(`/media/${created.id}`);
    } catch (e) {
      notify.error((e as Error).message);
    } finally {
      setAddingCollectionPart(null);
    }
  }

  async function addTagToItem() {
    if (!item || !tagToAdd) return;
    const updatedTags = await api.post<Tag[]>(`/media/${item.id}/tags`, { tagId: tagToAdd });
    patchItem(item.id, (prev) => ({ ...prev, tags: updatedTags }));
    setTagToAdd("");
  }

  async function removeTagFromItem(tagId: number) {
    if (!item) return;
    await api.del(`/media/${item.id}/tags/${tagId}`);
    patchItem(item.id, (prev) => ({ ...prev, tags: prev.tags.filter((t) => t.id !== tagId) }));
  }

  async function toggleMonitored() {
    if (!item) return;
    try {
      const updated = await api.patch<MediaItem>(`/media/${item.id}`, { monitored: item.monitored ? 0 : 1 });
      patchItem(item.id, (prev) => ({ ...prev, monitored: updated.monitored }));
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  async function toggleProtected() {
    if (!item) return;
    const updated = await api.patch<MediaItem>(`/media/${item.id}`, { protected: item.protected ? 0 : 1 });
    patchItem(item.id, (prev) => ({ ...prev, protected: updated.protected }));
  }

  async function applyRematch(result: MetadataSearchResult) {
    if (!item) return;
    const updated = await api.post<MediaItem>(`/media/${item.id}/rematch`, {
      title: result.title,
      year: result.year,
      overview: result.overview,
      posterUrl: result.posterUrl,
      externalIds: result.externalIds,
      releaseDate: result.releaseDate,
      backdropUrl: result.backdropUrl,
      rating: result.rating,
      runtimeMinutes: result.runtimeMinutes,
      studio: result.studio,
    });
    patchItem(item.id, (prev) => ({
      ...prev,
      title: updated.title,
      year: updated.year,
      overview: updated.overview,
      posterUrl: updated.posterUrl,
      externalIds: updated.externalIds,
      backdropUrl: updated.backdropUrl,
      rating: updated.rating,
      runtimeMinutes: updated.runtimeMinutes,
      studio: updated.studio,
      contentRating: updated.contentRating,
      genres: updated.genres,
    }));
    setShowSearchMatch(false);
    // The server drops the old match's rating/genres/local artwork and refreshes from the new match
    // in the background, so refetch the full item rather than keep showing what it used to be.
    load();
  }

  async function toggleWatched() {
    if (!item) return;
    setWatchStateError(null);
    const next = !watched;
    const result = await api.patch<{ watched: boolean; mediaServerError: string | null }>(`/media/${item.id}/watch-state`, {
      watched: next,
    });
    if (String(item.id) !== idRef.current) return;
    setWatched(result.watched);
    if (result.mediaServerError) setWatchStateError(`Marked in AoNarr, but couldn't update the media server: ${result.mediaServerError}`);
  }

  async function updateContentRating(rating: string | null) {
    if (!item) return;
    const updated = await api.patch<MediaItem>(`/media/${item.id}`, { contentRating: rating });
    patchItem(item.id, (prev) => ({ ...prev, contentRating: updated.contentRating }));
  }

  // Item → item navigation (a TMDB collection part, a series sibling) reuses this mounted
  // component, so per-item panels must reset or B's page opens with A's history listed under it —
  // or worse, with A's still-open edit-metadata/artwork/move/split/import modal silently applying
  // its stale fields (e.g. A's episode ids as import targets) to B on save.
  useEffect(() => {
    historyRequestRef.current++;
    setHistory(null);
    setLoadingHistory(false);
    setShowHistory(false);
    setShowAllCast(false);
    setShowAllAltTitles(false);
    setSeededSeasons(false);
    setOpenSeasons(new Set());
    setShowEditMetadata(false);
    setShowArtwork(false);
    setArtworkOptions(null);
    setShowMove(false);
    setPendingGroupId(null);
    setShowSplit(false);
    setSplitSelected(new Set());
    setSplitTitle("");
    setResults(null);
    setTarget(null);
    setSearching(false);
    setError(null);
    setShowImport(false);
    setImportTargets({});
    setImportChecked({});
    setImportOnlyEpisodeId(null);
    setImportOnlySeasonNumber(null);
    setImportSubItemId("");
    setBrowseEntries([]);
    setBrowsePath("");
    browseOpenedFrom.current.clear();
    setBrowseAnyFolder(false);
    setBrowseParent(null);
    setBrowseError(null);
    setCustomFolderInput("");
    setAiGuesses({});
    setShowMetadataSources(false);
    setSourcesError(null);
    setMergeChoice({ title: "current", year: "current", overview: "current", posterUrl: "current" });
    setShowSearchMatch(false);
    setShowRenamePreview(false);
    setCollectionToAdd("");
  }, [id]);

  // Opens the History modal — Modal's own close button/overlay-click/Escape handles hiding it
  // again (previously this toggled an inline panel closed too). Refetches on every open: a grab,
  // import or scan since the last open adds rows a cached list would never show. Only the newest
  // request (for the item still on screen) may land.
  function openHistory() {
    if (!item) return;
    const requestId = ++historyRequestRef.current;
    setShowHistory(true);
    setLoadingHistory(true);
    api
      .get<HistoryEvent[]>(`/media/${item.id}/history`)
      .then((rows) => {
        if (historyRequestRef.current === requestId) setHistory(rows);
      })
      .catch(() => {
        if (historyRequestRef.current === requestId) setHistory([]);
      })
      .finally(() => {
        if (historyRequestRef.current === requestId) setLoadingHistory(false);
      });
  }

  function historyEventLabel(event: HistoryEvent): { label: string; detail: string | null } {
    let parsed: any = null;
    try {
      parsed = event.data ? JSON.parse(event.data) : null;
    } catch {
      parsed = null;
    }
    // A rename says from where to where; a delete or a manual removal says why.
    const detail =
      event.eventType === "renamed" && parsed?.from && parsed?.to
        ? `${String(parsed.from).split(/[\/]/).pop()} → ${String(parsed.to).split(/[\/]/).pop()}`
        : parsed?.title ?? parsed?.releaseTitle ?? parsed?.fileName ?? parsed?.reason ?? null;
    const labels: Record<string, string> = {
      grabbed: "Grabbed",
      held: "Held",
      imported: "Imported",
      failed: "Failed",
      subtitleDownloaded: "Subtitle downloaded",
      deleted: "File deleted",
      renamed: "Renamed",
      removed: "Removed from the queue",
    };
    return { label: labels[event.eventType] ?? event.eventType, detail };
  }

  // Opens the Edit Metadata modal, pre-filled from the current item — the modal's own close
  // button/overlay-click/Escape now handles hiding it (previously this toggled an inline panel).
  function openEditMetadata() {
    if (!item) return;
    setEditTitle(item.title);
    setEditYear(item.year ? String(item.year) : "");
    setEditOverview(item.overview ?? "");
    setEditPosterUrl(item.posterUrl ?? "");
    setEditBackdropUrl(item.backdropUrl ?? "");
    setShowEditMetadata(true);
  }

  async function saveMetadata(e: FormEvent) {
    e.preventDefault();
    if (!item || !editTitle.trim()) return;
    setSavingMetadata(true);
    try {
      const payload = {
        title: editTitle.trim(),
        year: editYear ? Number(editYear) : null,
        overview: editOverview || null,
        posterUrl: editPosterUrl || null,
        backdropUrl: editBackdropUrl || null,
      };
      // The server keeps a matching .nfo sidecar in sync with whatever gets saved here (if this
      // item has a file on disk) — see writeNfoSidecar in routes/media.ts, so a media server
      // picks up the correction on its next scan instead of only AoNarr knowing about it.
      const updated = await api.patch<MediaItem>(`/media/${item.id}`, payload);
      patchItem(item.id, (prev) => ({ ...prev, ...updated }));
      setShowEditMetadata(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSavingMetadata(false);
    }
  }

  function organizeItem() {
    setShowRenamePreview(true);
  }

  /** Recycles the file of a single-file item (a movie) and leaves it missing; the episode page does the same for an episode. */
  async function deleteItemFile() {
    if (!item) return;
    const confirmed = await confirmDialog({
      title: "Delete file",
      message: `Move the file of "${item.title}" to the recycle bin? It stays in the library as missing.`,
      danger: true,
      options: [{ key: "unmonitor", label: "Also stop monitoring it, so it is not searched for again" }],
    });
    if (!confirmed) return;
    try {
      await api.del(`/media/${item.id}/file${confirmed.values.unmonitor ? "?unmonitor=1" : ""}`);
      notify.success("File moved to the recycle bin.");
      load();
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  /** Moves the title's own folder (artwork, NFO, subtitles, extras and all) to another root folder of its type, as a tracked background job. */
  async function previewMoveFiles() {
    if (!item || !moveFilesDestination) return;
    try {
      setMoveFilesPlan(await api.post(`/media/${item.id}/move-files?preview=1`, { rootFolderId: moveFilesDestination }));
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  async function startMoveFiles() {
    if (!item || !moveFilesDestination) return;
    try {
      await startJob("move", `title-${item.id}`, `Move "${item.title}"`, `/media/${item.id}/move-files`, { rootFolderId: moveFilesDestination });
      setShowMoveFiles(false);
      setMoveFilesPlan(null);
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  /** A show keeps the folder of its first import when its title changes; this moves the whole folder to the title's name. */
  async function moveShowFolder() {
    if (!item) return;
    if (
      !(await confirmDialog({
        title: "Move the show's folder",
        message: `Move the whole folder of "${item.title}" (episodes, artwork, NFO) to the name its title gives it now? Media servers will see it as a new location.`,
      }))
    )
      return;
    try {
      const moved = await api.post<{ from: string; to: string; episodesUpdated: number }>(`/media/${item.id}/move-folder`, {});
      notify.success(moved.episodesUpdated > 0 ? `Moved to ${moved.to} (${moved.episodesUpdated} episode(s) updated).` : "The folder already has that name.");
      load();
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  function onRenameDone(result: { renamed: { title: string; from: string; to: string }[]; errors: { title: string; error: string }[] }) {
    setShowRenamePreview(false);
    if (result.errors.length > 0) {
      notify.error(`Rename failed: ${result.errors.map((e) => e.error).join(", ")}`);
    } else {
      notify.success(`Renamed/organized ${result.renamed.length} file(s) to match the current naming template.`);
    }
    load();
  }

  /** Best-effort grouping key for the split panel below: an episode's file folder with a trailing
   * "Season NN"/"SNN" segment stripped off, so episodes from the same show's different seasons
   * still land in one group while episodes from a genuinely different folder (the other show a
   * bad Scan & Import match merged in) show up as their own group. */
  function splitGroupKey(ep: Episode): string {
    if (!ep.filePath) return "(no file on disk)";
    const parts = ep.filePath.split(/[\\/]/).filter(Boolean);
    parts.pop();
    const last = parts[parts.length - 1] ?? "";
    if (/^(season\s*0*\d{1,3}|s0*\d{1,3})$/i.test(last)) parts.pop();
    return parts.join("/") || "(root)";
  }

  function toggleSplitEpisode(id: number) {
    setSplitSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleSplitGroup(ids: number[], checked: boolean) {
    setSplitSelected((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }

  async function splitItem() {
    if (!item || splitSelected.size === 0 || !splitTitle.trim()) return;
    setSplittingItem(true);
    try {
      const created = await api.post<MediaItem>(`/media/${item.id}/split`, {
        episodeIds: Array.from(splitSelected),
        title: splitTitle.trim(),
      });
      setShowSplit(false);
      setSplitSelected(new Set());
      setSplitTitle("");
      if (
        await confirmDialog({
          title: "Split complete",
          message: `Created "${created.title}" with ${splitSelected.size} episode(s).`,
          confirmLabel: "Go to new show",
          cancelLabel: "Stay here",
        })
      ) {
        navigate(`/media/${created.id}`);
      } else {
        load();
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSplittingItem(false);
    }
  }

  async function scanImportItem() {
    if (!item) return;
    setScanningItem(true);
    try {
      const result = await api.post<ScanImportResult>(`/media/${item.id}/scan-import`, {});
      if (result.alreadyRunning) notify.info(SCAN_ALREADY_RUNNING_MESSAGE);
      else notify.success(scanImportSummary(result));
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setScanningItem(false);
    }
  }

  async function refreshItem() {
    if (!item) return;
    setRefreshingItem(true);
    try {
      const result = await api.post<{ ok: boolean; childrenAdded: number }>(`/media/${item.id}/refresh`, {});
      if (result.ok) notify.success(`Refreshed — ${result.childrenAdded} episode(s)/child(ren) added.`);
      else notify.error("Couldn't find this item on its metadata provider — nothing was refreshed.");
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setRefreshingItem(false);
    }
  }

  /** Writes the NFO and picture files switched on under Settings, Metadata Files, for this title's existing files. */
  async function writeMetadataFiles() {
    if (!item) return;
    setWritingFiles(true);
    try {
      const result = await api.post<{ written: number; skipped: number; failed: number; reason?: string }>(`/media/${item.id}/write-metadata-files`, {});
      const counts = `${result.written} written, ${result.skipped} already there${result.failed > 0 ? `, ${result.failed} failed (see the Logs page)` : ""}`;
      if (result.failed > 0) notify.error(`Metadata files: ${counts}.`);
      else if (result.written + result.skipped === 0 && result.reason) notify.info(result.reason);
      else notify.success(`Metadata files: ${counts}${result.reason ? `. ${result.reason}` : ""}.`);
    } catch (err) {
      notify.error((err as Error).message);
    } finally {
      setWritingFiles(false);
    }
  }

  async function scanImportSeason(seasonNumber: number) {
    if (!item) return;
    setSeasonActionBusy({ seasonNumber, action: "scan" });
    try {
      const result = await api.post<ScanImportResult>(`/media/${item.id}/season/${seasonNumber}/scan-import`, {});
      if (result.alreadyRunning) notify.info(SCAN_ALREADY_RUNNING_MESSAGE);
      else notify.success(`Season ${seasonNumber} — ${scanImportSummary(result)}`);
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSeasonActionBusy(null);
    }
  }

  async function organizeSeason(seasonNumber: number) {
    if (!item) return;
    setSeasonActionBusy({ seasonNumber, action: "organize" });
    try {
      const result = await api.post<{ renamed: { from: string; to: string }[]; errors: { title: string; error: string }[] }>(
        `/media/${item.id}/season/${seasonNumber}/rename-files`,
        {}
      );
      if (result.errors.length > 0) {
        notify.error(`Rename failed: ${result.errors.map((e) => e.error).join(", ")}`);
      } else if (result.renamed.length === 0) {
        notify.info(`Season ${seasonNumber} already organized — nothing needed to move.`);
      } else {
        notify.success(`Renamed/organized ${result.renamed.length} file(s) in Season ${seasonNumber}.`);
      }
      load();
    } catch (e) {
      notify.error((e as Error).message);
    } finally {
      setSeasonActionBusy(null);
    }
  }

  async function refreshSeason(seasonNumber: number) {
    if (!item) return;
    setSeasonActionBusy({ seasonNumber, action: "refresh" });
    try {
      const result = await api.post<{ ok: boolean; childrenAdded: number }>(`/media/${item.id}/season/${seasonNumber}/refresh`, {});
      if (result.ok) notify.success(`Refreshed Season ${seasonNumber} — ${result.childrenAdded} episode(s) added.`);
      else notify.error("Couldn't find this show on its metadata provider — nothing was refreshed.");
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSeasonActionBusy(null);
    }
  }

  /** Rewrites the tags inside this music or audiobook title's files (a tracked job: the jobs panel shows the progress and the counts). */
  async function retagFiles() {
    if (!item) return;
    try {
      await startJob("retag", `title-${item.id}`, `Retag "${item.title}"`, `/media/${item.id}/retag`);
    } catch (err) {
      notify.error((err as Error).message);
    }
  }

  async function checkCorrupt() {
    if (!item) return;
    const result = await api.post<{
      corrupt: boolean;
      checked: boolean;
      queuedForReview?: boolean;
      reason?: string;
      action?: "recycled" | "queued" | "stale" | "unavailable" | "failed";
      message?: string | null;
    }>(`/media/${item.id}/check-corrupt`, {});
    const failedValidation = `This file failed validation${result.reason ? ` (${result.reason})` : ""}`;
    if (!result.checked) {
      notify.info(result.reason ?? "Nothing to check.");
    } else if (result.corrupt && result.queuedForReview) {
      notify.info(`This file failed validation (${result.reason}) — queued for review on the Recycle Bin page.`);
    } else if (result.corrupt && result.action === "unavailable") {
      notify.error(`${failedValidation}. ${result.message ?? "The file's storage is offline — nothing was moved"}.`);
    } else if (result.corrupt && result.action === "failed") {
      notify.error(`${failedValidation}. ${result.message ?? "Couldn't move the file to the Recycle Bin — it was left as is"}.`);
    } else if (result.corrupt && result.action === "stale") {
      notify.info(`${failedValidation}. ${result.message ?? "The file changed since it was checked — nothing was moved"}.`);
      // The item's file record changed while it was being checked, so what's on screen is out of date.
      load();
    } else if (result.corrupt) {
      notify.error("This file failed validation and was moved to the Recycle Bin. Marked missing — it'll be picked up by auto-search again.");
      load();
    } else {
      notify.success("File looks fine.");
    }
  }

  async function remove() {
    if (!item) return;
    const confirmed = await confirmDialog({
      title: "Remove from library",
      message: `Remove "${item.title}" from AoNarr?`,
      danger: true,
      options: [
        { key: "deleteFiles", label: await deleteFilesLabel(false) },
        { key: "addExclusion", label: "Add to Import Exclusions (so an active import list won't just re-add it)" },
      ],
    });
    if (!confirmed) return;
    const params = [confirmed.values.deleteFiles && "deleteFiles=1", confirmed.values.addExclusion && "addExclusion=1"].filter(Boolean).join("&");
    const result = await api.del<{ warnings?: string[] } | undefined>(`/media/${item.id}${params ? `?${params}` : ""}`);
    // Removed, but a folder of it was left in place (another title's files are in it, or its storage did not answer).
    for (const warning of result?.warnings ?? []) notify.error(warning, 10000);
    navigate(`/library/${item.type}`);
  }

  async function fetchSupplemental(provider: string) {
    if (!item) return;
    setFetchingProvider(provider);
    setSourcesError(null);
    try {
      const query = sourcesQuery.trim();
      const updated = await api.post<MediaDetailResponse & { episodesAdded?: number }>(`/media/${item.id}/metadata/fetch`, {
        provider,
        ...(query && { query }),
      });
      patchItem(item.id, (prev) => ({ ...prev, extraMetadata: updated.extraMetadata, externalIds: updated.externalIds }));
      // Episodes merge in immediately (non-destructive add-only, so there's no "which source wins"
      // choice to make first) — the 4-field merge table above still needs an explicit Apply, so
      // only the episode side effect gets a toast here. The fetch response is the bare item row,
      // so the newly added episodes only reach the season list/import targets via a refetch.
      if (updated.episodesAdded) {
        notify.success(`${provider}: added ${updated.episodesAdded} missing episode(s)`);
        load();
      }
    } catch (err) {
      // Shown inside the Metadata Sources modal itself (sourcesError), not the shared page-level
      // `error` banner — that banner sits in the page body, which this modal's own overlay covers,
      // so an error there was invisible behind the very popup the user was looking at.
      setSourcesError((err as Error).message);
    } finally {
      setFetchingProvider(null);
    }
  }

  /** Resolves one merge-table field's currently-picked source ("current" or a provider key) to
   * its actual value, falling back to the item's own value if the picked provider's fetch doesn't
   * have that field populated (e.g. a provider fetched before this field existed in extraMetadata). */
  function mergedValue<K extends "title" | "year" | "overview" | "posterUrl">(item: MediaDetailResponse, field: K, choice: string) {
    if (choice === "current") return item[field];
    const provided = item.extraMetadata[choice]?.[field];
    return provided ?? item[field];
  }

  async function applyMerge() {
    if (!item) return;
    setApplyingMerge(true);
    setSourcesError(null);
    try {
      const providers = metadataProviders[item.type] ?? [];
      const payload = {
        title: mergedValue(item, "title", mergeChoice.title),
        year: mergedValue(item, "year", mergeChoice.year),
        overview: mergedValue(item, "overview", mergeChoice.overview),
        posterUrl: mergedValue(item, "posterUrl", mergeChoice.posterUrl),
        // Clears the fetched-from-other-providers scratch data now that it's been folded into the
        // item's own fields — without this the merge table kept showing the same stale fetch
        // results forever, looking like "Apply" hadn't done anything. Only the provider keys go:
        // extra_metadata also holds non-provider data (an Adult item's `performers`), which has
        // no other source to be rebuilt from once erased.
        extraMetadata: Object.fromEntries(Object.entries(item.extraMetadata).filter(([key]) => !providers.includes(key))),
      };
      // The server may store a different poster URL than the one sent (a ScreenScraper reference
      // becomes a proxied local-artwork URL), so take the saved row rather than echoing the payload.
      const updated = await api.patch<MediaItem>(`/media/${item.id}`, payload);
      patchItem(item.id, (prev) => ({ ...prev, ...updated }));
      setMergeChoice({ title: "current", year: "current", overview: "current", posterUrl: "current" });
    } catch (err) {
      setSourcesError((err as Error).message);
    } finally {
      setApplyingMerge(false);
    }
  }

  async function saveGroup() {
    if (!item || !pendingGroupId) return;
    const updated = await api.patch<{ groupId: number | null }>(`/media/${item.id}`, { groupId: pendingGroupId });
    patchItem(item.id, (prev) => ({ ...prev, groupId: updated.groupId }));
    setShowMove(false);
  }

  useEffect(() => {
    if (seededSeasons || !item || item.type === "movie") return;
    const episodes = item.children as Episode[] | undefined;
    if (!episodes || episodes.length === 0) return;
    setOpenSeasons(new Set(episodes.map((ep) => ep.seasonNumber)));
    setSeededSeasons(true);
  }, [item, seededSeasons]);

  function toggleSeasonOpen(seasonNumber: number) {
    setOpenSeasons((prev) => {
      const next = new Set(prev);
      if (next.has(seasonNumber)) next.delete(seasonNumber);
      else next.add(seasonNumber);
      return next;
    });
  }

  /** Sonarr-style single toggle for every season's open/collapsed state at once, instead of
   * clicking each season header individually. */
  function toggleAllSeasons(allSeasonNumbers: number[]) {
    setOpenSeasons((prev) => (prev.size >= allSeasonNumbers.length ? new Set() : new Set(allSeasonNumbers)));
  }

  /** Clicking a season tile switches back to the list view with that season expanded and scrolled
   * into view — tiles are a browsing aid, not a replacement for the list's action toolbar/table. */
  function selectSeasonTile(seasonNumber: number) {
    setSeasonView("list");
    setOpenSeasons((prev) => new Set(prev).add(seasonNumber));
    requestAnimationFrame(() => {
      document.querySelector(`[data-season="${seasonNumber}"]`)?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  async function toggleSeasonMonitor(seasonNumber: number, monitored: boolean) {
    if (!item) return;
    try {
      const updated = await api.patch<Episode[]>(`/media/${item.id}/season/${seasonNumber}/monitor`, { monitored });
      patchItem(item.id, (prev) => ({
        ...prev,
        children: (prev.children as Episode[]).map((ep) => {
          const replacement = updated.find((u) => u.id === ep.id);
          return replacement ?? ep;
        }),
      }));
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  async function toggleEpisodeMonitored(ep: Episode) {
    if (!item) return;
    try {
      const updated = await api.patch<Episode>(`/media/${item.id}/episodes/${ep.id}`, { monitored: ep.monitored ? 0 : 1 });
      patchItem(item.id, (prev) => ({
        ...prev,
        children: (prev.children as Episode[]).map((e) => (e.id === ep.id ? updated : e)),
      }));
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  async function toggleSubItemMonitored(si: SubItem) {
    if (!item) return;
    try {
      const updated = await api.patch<SubItem>(`/media/${item.id}/subitems/${si.id}`, { monitored: si.monitored ? 0 : 1 });
      patchItem(item.id, (prev) => ({
        ...prev,
        children: (prev.children as SubItem[]).map((c) => (c.id === si.id ? updated : c)),
      }));
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  async function syncSceneNumbering() {
    if (!item) return;
    setSyncingSceneNumbering(true);
    try {
      const result = await api.post<{ updated: number }>(`/media/${item.id}/sync-scene-numbering`, {});
      if (result.updated > 0) notify.success(`Mapped scene numbering for ${result.updated} episode(s).`);
      else notify.info("No scene-numbering mapping found for this series on TheXEM.");
      load();
    } catch (e) {
      notify.error((e as Error).message);
    } finally {
      setSyncingSceneNumbering(false);
    }
  }

  // Guards against a search started for this item resolving after the admin has already navigated
  // to a different item (a TMDB collection sibling, say) — without it, a slow response could
  // populate `results`/`target` for whatever item happens to be mounted by the time it lands,
  // letting a subsequent "Grab" attach the found release to the wrong item.
  const searchRequestRef = useRef(0);
  const searchAbortRef = useRef<AbortController | null>(null);
  // Leaving the page (or moving to another item) ends the search the server is still running.
  useEffect(() => () => searchAbortRef.current?.abort(), [id]);
  async function runSearch(t: SearchTarget) {
    const requestId = ++searchRequestRef.current;
    searchAbortRef.current?.abort();
    const abort = new AbortController();
    searchAbortRef.current = abort;
    setTarget(t);
    setSearching(true);
    setError(null);
    setResults(null);
    setIndexerOutcomes([]);
    try {
      const params = new URLSearchParams();
      if (t?.episodeId) params.set("episodeId", String(t.episodeId));
      else if (t?.seasonNumber != null) params.set("seasonNumber", String(t.seasonNumber));
      if (t?.subItemId) params.set("subItemId", String(t.subItemId));
      params.set("detail", "1");
      const res = await api.get<SearchDetail>(`/search/${id}?${params.toString()}`, abort.signal);
      if (searchRequestRef.current !== requestId) return;
      setIndexerOutcomes(res.indexers);
      setResults(res.results);
    } catch (e) {
      if (searchRequestRef.current !== requestId) return;
      if ((e as Error).name === "AbortError") return;
      setError((e as Error).message);
    } finally {
      if (searchRequestRef.current === requestId) setSearching(false);
    }
  }

  /** Stops the search in progress: the server stops asking further indexers once the request is dropped. */
  function cancelSearch() {
    searchRequestRef.current++;
    searchAbortRef.current?.abort();
    setSearching(false);
  }

  // Which automatic search is running ("item", "season:2", "episode:14", "sub:9"); one at a time, each is a full search.
  const [autoSearching, setAutoSearching] = useState<string | null>(null);
  /** The search the scheduler would make, now: the server searches, picks and sends the release to the download client. */
  async function autoSearch(key: string, label: string, scope: { episodeId?: number; subItemId?: number; seasonNumber?: number } = {}) {
    setAutoSearching(key);
    try {
      const [result] = await api.post<{ grabbed: boolean; error?: string; childrenSearched?: number; childrenGrabbed?: number }[]>("/search/bulk", {
        targets: [{ mediaItemId: Number(id), ...scope }],
      });
      if (!result.grabbed) notify.info(`Nothing grabbed for ${label}: ${result.error ?? "no release fit"}.`);
      else if (result.childrenGrabbed === undefined) notify.success(`Grabbed a release for ${label}.`);
      else notify.success(`Grabbed ${result.childrenGrabbed} release(s) for ${label}${result.error ? ` (${result.error})` : ""}.`);
      load();
    } catch (e) {
      notify.error((e as Error).message);
    } finally {
      setAutoSearching(null);
    }
  }
  function autoSearchButton(key: string, label: string, title: string, scope: { episodeId?: number; subItemId?: number; seasonNumber?: number }) {
    const busy = autoSearching === key;
    return (
      <button
        type="button"
        className="icon-button"
        disabled={autoSearching !== null}
        onClick={() => autoSearch(key, label, scope)}
        title={busy ? "Searching..." : title}
        aria-label="Automatic search"
      >
        <span className={busy ? "spin" : undefined} style={{ display: "inline-flex" }}>
          <AutoSearchIcon />
        </span>
      </button>
    );
  }

  async function grab(result: SearchResult, options: { force?: boolean; overrides?: string[] } = {}) {
    // A release the list rejected: the reasons are shown before it is sent, and the server records which were overridden.
    let overrides = options.overrides;
    if (overrides === undefined && result.rejections && result.rejections.length > 0) {
      const reasons = result.rejections.map((x) => `- ${x.reason}`).join("\n");
      if (!window.confirm(`The list rejects this release:\n\n${reasons}\n\nGrab it anyway?`)) return;
      overrides = result.rejections.map((x) => x.code);
    }
    // The server picks an enabled client matching the release's protocol (usenet → SABnzbd,
    // torrent → qBittorrent/debrid) — the first client in the list isn't necessarily either.
    try {
      const queued = await api.post<{ note?: string }>(`/search/${id}/grab`, {
        downloadUrl: result.downloadUrl,
        indexerId: result.indexerId,
        title: result.title,
        size: result.size,
        protocol: result.protocol,
        publishDate: result.publishDate ?? null,
        infoHash: result.infoHash ?? null,
        imdbId: result.imdbId ?? null,
        tmdbId: result.tmdbId ?? null,
        // The same release on other indexers: tried in turn when this link is refused.
        alternates: result.alternates ?? [],
        episodeId: target?.episodeId ?? null,
        subItemId: target?.subItemId ?? null,
        seasonNumber: target?.episodeId ? null : target?.seasonNumber ?? null,
        force: options.force ?? false,
        overrides: overrides ?? [],
      });
      // A collection grabbed from a book it does not say it holds is queued for that book as well, and says so.
      notify.success(`Sent "${result.title}" to download client.${queued?.note ? ` ${queued.note}` : ""}`);
      load();
    } catch (e) {
      // The identity gate (enforcing) or the blocklist refused the release once; the admin decides. A copy already queued
      // or already at the client is final (code "duplicate"): it is just told.
      if (e instanceof ApiError && e.status === 409 && e.body?.code === "override" && !options.force) {
        if (window.confirm(`${e.message}\n\nGrab it anyway?`)) await grab(result, { force: true, overrides: overrides ?? [] });
        return;
      }
      notify.error(`Grab failed: ${(e as Error).message}`);
    }
  }

  /** Teach the item the release's title (so future releases named that way match), then grab it. */
  async function aliasAndGrab(result: SearchResult) {
    if (!result.parsedTitle) return grab(result);
    try {
      const rows = await api.post<{ title: string; source: string }[]>(`/media/${id}/aliases`, { title: result.parsedTitle });
      // The server stores nothing for a title the item already answers to; say so rather than claim an add.
      const stored = rows.some((row) => row.source === "user" && row.title === result.parsedTitle!.trim());
      notify.success(stored ? `Added "${result.parsedTitle}" as an alternate title.` : `"${result.parsedTitle}" is already a title of this item.`);
    } catch (e) {
      notify.error(`Couldn't add the alternate title: ${(e as Error).message}`);
      return;
    }
    // The alias settles the identity rejection; any other reason the list gave is still shown before the grab.
    await grab({ ...result, rejections: (result.rejections ?? []).filter((x) => x.code !== "identity") });
  }

  async function downloadVideo(sub: SubItem) {
    try {
      await api.post(`/media/subitems/${sub.id}/download`, {});
      notify.success(`Sent "${sub.title}" to yt-dlp.`);
      load();
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  async function editSubItemCover(sub: SubItem) {
    if (!item) return;
    const url = await promptDialog({
      title: "Cover art",
      label: `Cover art URL for "${sub.title}"`,
      defaultValue: sub.posterUrl ?? "",
      placeholder: "Leave blank to remove",
    });
    if (url === null) return;
    try {
      await api.patch(`/media/${item.id}/subitems/${sub.id}`, { posterUrl: url.trim() || null });
      load();
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  async function blocklistResult(result: SearchResult) {
    if (!item) return;
    if (
      !(await confirmDialog({
        title: "Blocklist release",
        message: `Blocklist "${result.title}"? It will never be auto-grabbed for this item. You can still grab it by hand with "Grab anyway".`,
        danger: true,
      }))
    )
      return;
    await api.post("/blocklist", { mediaItemId: item.id, releaseTitle: result.title, indexerId: result.indexerId });
    const reason = { code: "blocklisted", reason: "This release is blocklisted for this item", type: "permanent" as const };
    setResults((prev) =>
      prev &&
      prev.map((r) =>
        r.title === result.title
          ? { ...r, blocklisted: true, rejected: true, approved: false, rejections: (r.rejections ?? []).some((x) => x.code === "blocklisted") ? r.rejections : [reason, ...(r.rejections ?? [])] }
          : r
      )
    );
  }

  // Opens the Artwork modal and loads its options — Modal's own close button/overlay-click/
  // Escape handles hiding it (previously this toggled an inline panel closed too).
  async function openArtwork() {
    if (!item) return;
    setShowArtwork(true);
    setLoadingArtwork(true);
    setArtworkError(null);
    try {
      const options = await api.get<ArtworkOptions>(`/media/${item.id}/artwork`);
      setArtworkOptions(options);
    } catch (e) {
      setArtworkError((e as Error).message);
    } finally {
      setLoadingArtwork(false);
    }
  }

  async function selectArtwork(url: string, as: "poster" | "backdrop" = "poster") {
    if (!item) return;
    const updated = await api.post<MediaItem>(
      `/media/${item.id}/artwork/select`,
      as === "poster" ? { posterUrl: url } : { backdropUrl: url }
    );
    patchItem(item.id, (prev) => ({ ...prev, posterUrl: updated.posterUrl, backdropUrl: updated.backdropUrl }));
    setShowArtwork(false);
  }

  /** Best-effort season/episode guess straight from a filename (no folder context, unlike the
   * server's own detectSeasonEpisode) — just enough to pre-select the right target episode in the
   * manual import picker below so multi-file imports usually need zero manual selection. */
  function guessEpisodeIdForFile(name: string, episodes: Episode[]): number | "" {
    const m = name.match(/S(\d{1,2})E(\d{1,3})/i) ?? name.match(/\b(\d{1,2})x(\d{1,3})\b/i);
    if (!m) return "";
    const season = Number(m[1]);
    const episode = Number(m[2]);
    const match = episodes.find((ep) => ep.seasonNumber === season && ep.episodeNumber === episode);
    return match ? match.id : "";
  }

  /** `overrides` lets a caller that just called setImportOnlyEpisodeId/setImportSubItemId/
   * setImportOnlySeasonNumber pass the new value straight through instead of reading it back off
   * state — state updates aren't visible until the next render, so browse() would otherwise
   * pre-fill targets using the value from *before* that same click's setState call. */
  async function browse(
    nextPath: string,
    overrides?: { onlyEpisodeId?: number | null; subItemId?: number | ""; onlySeasonNumber?: number | null; anyFolder?: boolean }
  ): Promise<boolean> {
    // Same stale-closure reasoning as the other overrides below: a caller that just flipped
    // browseAnyFolder via setState can't rely on that state being visible yet this render.
    const anyFolder = overrides && "anyFolder" in overrides ? overrides.anyFolder! : browseAnyFolder;
    let res: BrowseResponse;
    try {
      res = await api.get<BrowseResponse>(`/import/browse?path=${encodeURIComponent(nextPath)}${anyFolder ? "&anyFolder=1" : ""}`);
    } catch (e) {
      // Shown inside the modal: a mistyped folder or an unmounted downloads dir otherwise just
      // leaves the previous listing in place with nothing saying the browse failed.
      setBrowseError(`Couldn't open ${nextPath || (anyFolder ? "/" : "the downloads folder")}: ${(e as Error).message}`);
      return false;
    }
    setBrowseError(null);
    setBrowsePath(res.path);
    setBrowseAnyFolder(!!res.anyFolder);
    setBrowseParent(res.parent ?? null);
    setBrowseEntries(res.entries);

    // Pre-fills each media file's target (episode auto-guessed from its filename for episodic
    // shows; the single previously-picked child otherwise) and checks it so a multi-file import
    // usually needs nothing but reviewing the list and hitting "Import checked files."
    const onlyEpisodeId = overrides && "onlyEpisodeId" in overrides ? overrides.onlyEpisodeId! : importOnlyEpisodeId;
    const subItemDefault = overrides && "subItemId" in overrides ? overrides.subItemId! : importSubItemId;
    const onlySeasonNumber = overrides && "onlySeasonNumber" in overrides ? overrides.onlySeasonNumber! : importOnlySeasonNumber;
    let episodes = shape === "episodic" ? ((item?.children as Episode[] | undefined) ?? []) : [];
    if (onlySeasonNumber != null) episodes = episodes.filter((ep) => ep.seasonNumber === onlySeasonNumber);
    const nextTargets: Record<string, number | ""> = {};
    const nextChecked: Record<string, boolean> = {};
    // A sample, or a later file guessing a target an earlier pre-checked one already has, keeps its
    // guess but isn't pre-checked: the import only takes one file per episode/child (an album or
    // audiobook takes many, so its tracks all stay checked).
    const isSample = (name: string) => /\bsample\b/i.test(name);
    const manyFilesPerChild = shape === "collection" && !!typeInfo?.multiFilePerChild;
    const takenTargets = new Set<number>();
    const candidateCount = res.entries.filter((e) => e.isMediaFile && !isSample(e.name)).length;
    for (const e of res.entries) {
      if (!e.isMediaFile) continue;
      const target =
        onlyEpisodeId != null ? onlyEpisodeId : shape === "episodic" ? guessEpisodeIdForFile(e.name, episodes) : subItemDefault;
      nextTargets[e.path] = target;
      if (isSample(e.name)) {
        nextChecked[e.path] = false;
      } else if (shape === "single") {
        // A single-file item (movie/ROM/...) has no per-row target to pick, so only a folder's
        // lone media file is pre-checked — never every unrelated file sitting beside it.
        nextChecked[e.path] = candidateCount === 1;
      } else if (target === "" || (!manyFilesPerChild && takenTargets.has(target))) {
        nextChecked[e.path] = false;
      } else {
        takenTargets.add(target);
        nextChecked[e.path] = true;
      }
    }
    setImportTargets(nextTargets);
    setImportChecked(nextChecked);
    return true;
  }

  function openBrowseFolder(entryPath: string) {
    if (!browseAnyFolder) browseOpenedFrom.current.set(entryPath, browsePath);
    browse(entryPath, { anyFolder: browseAnyFolder });
  }

  async function browseUp() {
    if (browseAnyFolder) {
      browse(browseParent ?? "/", { anyFolder: true });
      return;
    }
    const parent = browseParent ?? browseOpenedFrom.current.get(browsePath) ?? "";
    // A parent removed since it was listed would fail on every click, with no way out short of
    // closing the modal — land on the downloads root instead.
    if ((await browse(parent)) || parent === "") return;
    if (await browse("")) setBrowseError(`Couldn't open ${parent}, so went back to the downloads folder.`);
  }

  /** Whether a browsed file counts toward "Import checked files" — a single-shape item imports
   * straight onto the item itself, so it needs no episode/child target the way the others do. */
  function isImportable(path: string) {
    return !!importChecked[path] && (shape === "single" || (importTargets[path] ?? "") !== "");
  }

  /** Opens Manual Import pre-targeted at one sub-item (Album/Book/Lesson/etc.), same role
   * toggleImport(episodeId) plays for a single episode — every collection-shaped library type
   * shares this one row action since they all share the same sub_items table/panel. */
  function openImportForSubItem(subItemId: number) {
    setImportSubItemId(subItemId);
    setImportOnlyEpisodeId(null);
    setImportOnlySeasonNumber(null);
    setShowImport(true);
    browse("", { onlyEpisodeId: null, subItemId, onlySeasonNumber: null, anyFolder: false });
  }

  /** Opens Manual Import with the target dropdown limited to one season's episodes — the season
   * toolbar's "Manual Import" button. The file browser itself still shows the whole downloads
   * tree (there's no season concept on disk to restrict it by), but auto-guessed and manually
   * picked targets can only be episodes of this season. */
  function openImportForSeason(seasonNumber: number) {
    setImportOnlySeasonNumber(seasonNumber);
    setImportOnlyEpisodeId(null);
    setShowImport(true);
    browse("", { onlyEpisodeId: null, onlySeasonNumber: seasonNumber, anyFolder: false });
  }

  function toggleImport(episodeId?: number) {
    const next = episodeId != null ? true : !showImport;
    setImportOnlyEpisodeId(episodeId ?? null);
    setImportOnlySeasonNumber(null);
    setShowImport(next);
    if (next) {
      browse("", { onlyEpisodeId: episodeId ?? null, onlySeasonNumber: null, anyFolder: false });
    }
  }

  /** For a collection-shape item with no metadata provider (Courses, or any manually-managed
   * library) there's otherwise no way to get a lesson/child into the "Target ..." dropdown below
   * for Manual Import to attach a file to — a provider-backed type gets its children from a
   * fetch, Courses never has one. Lets the admin add just a title, same minimal shape Scan &
   * Import itself creates a child with when it guesses one from a filename. */
  async function addChild(e: FormEvent) {
    e.preventDefault();
    if (!item || !newChildTitle.trim()) return;
    setAddingChild(true);
    try {
      const created = await api.post<SubItem>(`/media/${item.id}/subitems`, { title: newChildTitle.trim() });
      setNewChildTitle("");
      setImportSubItemId(created.id);
      load();
    } catch (e) {
      notify.error((e as Error).message);
    } finally {
      setAddingChild(false);
    }
  }

  function setImportTarget(path: string, value: number | "") {
    setImportTargets((prev) => ({ ...prev, [path]: value }));
    setImportChecked((prev) => ({ ...prev, [path]: value !== "" }));
  }

  /** For a file the automatic filename-based matching couldn't confidently place — grabs a video
   * frame (or, for audio, the file's own embedded tags) and asks the configured AI provider to
   * suggest what it is. This only ever returns a text guess to read; it never picks a target or
   * imports anything on its own. */
  async function aiIdentifyFile(entry: BrowseEntry) {
    if (!item) return;
    setAiIdentifying(entry.path);
    try {
      const result = await api.post<{ guess: string; usedFrame: boolean; usedTags: boolean }>("/import/ai-identify", {
        sourcePath: entry.path,
        mediaType: item.type,
      });
      const source = result.usedFrame ? " (from a video frame)" : result.usedTags ? " (from embedded tags)" : "";
      setAiGuesses((prev) => ({ ...prev, [entry.path]: `${result.guess}${source}` }));
    } catch (e) {
      setAiGuesses((prev) => ({ ...prev, [entry.path]: `Error: ${(e as Error).message}` }));
    } finally {
      setAiIdentifying(null);
    }
  }

  function goToCustomFolder() {
    if (!customFolderInput.trim()) return;
    browse(customFolderInput.trim(), { anyFolder: true });
  }

  function backToDownloads() {
    setCustomFolderInput("");
    browse("", { anyFolder: false });
  }

  /** Sonarr-style bulk manual import: every checked file, each with its own target episode/child
   * (auto-guessed from the filename where possible, overridable per row), is imported in one go —
   * one bad file doesn't block the rest, and the result is reported per file. */
  async function manualImportBatch() {
    if (!item) return;
    const files = browseEntries
      .filter((e) => e.isMediaFile && isImportable(e.path))
      .map((e) => ({
        sourcePath: e.path,
        episodeId: shape === "episodic" ? (importTargets[e.path] as number) : null,
        subItemId: shape === "collection" ? (importTargets[e.path] as number) : null,
      }));
    if (files.length === 0) return;
    setImportingBatch(true);
    try {
      // The warnings an automatic import would have refused on, listed per file first; Move or Copy for the whole batch.
      const preview = await api.post<{ results: { sourcePath: string; warnings: string[] }[] }>("/import/manual/preview", { mediaItemId: item.id, files }).catch(() => null);
      const flagged = (preview?.results ?? []).filter((r) => r.warnings.length > 0);
      const confirmed = await confirmDialog({
        title: "Import these files",
        message:
          flagged.length > 0
            ? `${flagged.length} of ${files.length} file(s) have warnings:\n` + flagged.map((r) => `${r.sourcePath}: ${r.warnings.join("; ")}`).join("\n") + "\n\nImport them anyway?"
            : `Import ${files.length} file(s)?`,
        danger: flagged.length > 0,
        options: [{ key: "copy", label: "Copy them and keep the originals where they are (default: move them)" }],
      });
      if (!confirmed) {
        setImportingBatch(false);
        return;
      }
      const { results } = await api.post<{
        results: { sourcePath: string; ok: boolean; error?: string }[];
      }>("/import/manual-batch", { mediaItemId: item.id, files, ...(confirmed.values.copy ? { mode: "copy" } : {}) });
      const failed = results.filter((r) => !r.ok);
      if (failed.length === 0) {
        notify.success(`Imported ${results.length} file(s).`);
        setShowImport(false);
      } else {
        notify.error(
          `Imported ${results.length - failed.length} of ${results.length} file(s). Failed:\n` +
            failed.map((f) => `${f.sourcePath}: ${f.error}`).join("\n")
        );
      }
      load();
    } catch (e) {
      notify.error((e as Error).message);
    } finally {
      setImportingBatch(false);
    }
  }

  if (!item) return <p className="empty">{loadError ?? "Loading..."}</p>;

  const typeInfo = mediaTypes.find((t) => t.key === item.type);
  // legacyShape (see MediaItem.legacyShape) is only ever set on a not-yet-converted course/adult
  // item that predates its type's switch to "episodic" — reading it here is what makes this whole
  // page keep rendering that item with its old UI (a single video / a flat Lessons table) until an
  // admin runs Convert to Episodic, since every shape-gated section below just reads this one
  // variable rather than typeInfo.shape directly.
  const shape = item.legacyShape ?? typeInfo?.shape;
  const childLabel = typeInfo?.childLabel ?? "Item";
  // A channel's videos come from YouTube itself (their rows have Download, not a search).
  const subItemsForSearch = shape === "collection" ? ((item.children as SubItem[] | undefined) ?? []) : [];
  const allChildrenFromYoutube = item.type === "video" && subItemsForSearch.length > 0 && subItemsForSearch.every((si) => si.externalProvider === "youtube");

  const rootFolder = rootFolders.find((f) => f.id === item.rootFolderId);
  const qualityProfile = qualityProfiles.find((p) => p.id === item.qualityProfileId);
  let externalIds: Record<string, string> = {};
  try {
    externalIds = item.externalIds ? JSON.parse(item.externalIds) : {};
  } catch {
    // malformed external_ids on an old row — just don't show links rather than crash the page
  }

  return (
    <div>
      {/* Sonarr/Radarr-style page toolbar sits above the poster/backdrop hero, not after it —
          grouped by purpose with separators. MonitorToggle/Protect/Watched are per-item flag
          toggles, not page actions, so they live beside the <h1> title inside the hero instead
          (see below) rather than here. */}
      {isAdmin && (
        <PageToolbar
          left={
            <>
              <ToolbarButton
                icon={<RotateCcwIcon />}
                label={refreshingItem ? "Refreshing..." : "Refresh"}
                onClick={refreshItem}
                disabled={refreshingItem}
                spinning={refreshingItem}
                title={refreshingItem ? "Refreshing..." : "Refresh — re-pull this item's own metadata and any missing episodes/children from its metadata provider"}
              />
              {shape === "single" && (
                <ToolbarButton
                  icon={<SearchIcon />}
                  label={searching && !target ? "Searching..." : "Search now"}
                  onClick={() => runSearch(null)}
                  disabled={searching}
                  spinning={searching && !target}
                  title={searching && !target ? "Searching..." : "Search now — list the releases and pick one"}
                />
              )}
              {!allChildrenFromYoutube && (
                <ToolbarButton
                  icon={<AutoSearchIcon />}
                  label={autoSearching === "item" ? "Searching..." : shape === "single" ? "Automatic Search" : "Search Monitored"}
                  onClick={() => autoSearch("item", item.title)}
                  disabled={autoSearching !== null}
                  spinning={autoSearching === "item"}
                  title={
                    shape === "single"
                      ? "Automatic search — search the indexers and send the best release to the download client"
                      : `Automatic search — search for every monitored ${shape === "episodic" ? "episode" : childLabel.toLowerCase()} that is missing or below the cutoff, and send the best release of each to the download client`
                  }
                />
              )}
              <ToolbarButton
                icon={<ZapIcon />}
                label={scanningItem ? "Scanning..." : "Scan & Import"}
                onClick={scanImportItem}
                disabled={scanningItem}
                spinning={scanningItem}
                title={scanningItem ? "Scanning..." : "Scan this item's root folder for a file matching just this title, same as the library-wide Scan & Import but scoped to this one item"}
              />
              <ToolbarButton icon={<InboxIcon />} label="Manual Import" onClick={() => toggleImport()} title="Manual Import" />
              <ToolbarSeparator />
              <ToolbarButton
                icon={<FolderIcon />}
                label="Organize & Rename"
                onClick={organizeItem}
                title="Organize & Rename — move/rename this item's own file(s) to match the current naming template, same as System → Rename Files but scoped to just this item"
              />
              {rootFolders.some((f) => f.mediaType === item.type && f.id !== item.rootFolderId && !f.readOnly) && (
                <ToolbarButton
                  icon={<FolderIcon />}
                  label="Move Files"
                  onClick={() => {
                    setMoveFilesDestination(0);
                    setMoveFilesPlan(null);
                    setShowMoveFiles(true);
                  }}
                  title="Move this title's whole folder (files, artwork, NFO, subtitles, extras) to another root folder"
                />
              )}
              {(item.type === "artist" || item.type === "audiobook") && !!item.hasFile && (
                <ToolbarButton
                  icon={<SlidersIcon />}
                  label="Retag Files"
                  onClick={retagFiles}
                  title="Rewrite the tags inside this title's audio files (MP3, FLAC, M4A/M4B, OGG, Opus) to what AoNarr has; files that are already right are not touched"
                />
              )}
              {shape === "episodic" && (
                <ToolbarButton icon={<FolderIcon />} label="Move Folder" onClick={moveShowFolder} title="Move the show's whole folder to the name its title gives it now" />
              )}
              <ToolbarButton icon={<ClockIcon />} label="History" onClick={openHistory} title="History" />
              {shape === "single" && !!item.hasFile && (
                <ToolbarButton icon={<AlertTriangleIcon />} label="Check Corrupt" onClick={checkCorrupt} title="Check for corruption" />
              )}
              {shape === "single" && !!item.hasFile && (
                <ToolbarButton icon={<TrashIcon />} label="Delete File" onClick={deleteItemFile} danger title="Move the file to the recycle bin; the title stays as missing" />
              )}
              <ToolbarSeparator />
              <ToolbarButton icon={<PencilIcon />} label="Edit" onClick={openEditMetadata} title="Edit metadata" />
              {typeInfo && typeInfo.groupLevels.length > 0 && (
                <ToolbarButton icon={<LayersIcon />} label="Move to Group" onClick={() => setShowMove(true)} title="Move to group..." />
              )}
              {shape === "episodic" && (
                <ToolbarButton
                  icon={<ColumnsIcon />}
                  label="Split"
                  onClick={() => setShowSplit(true)}
                  title="Split — move episodes that were incorrectly matched into this show (from a different folder) out into a brand new show"
                />
              )}
              {/* Movie/series/artist go through Fanart.tv; rom/manga/comic/video/adult each pull extra
                  artwork from their own metadata provider instead (see fetchArtworkFor in metadata.ts).
                  Author/audiobook/course have no artwork source at all — Open Library/Google Books/
                  manual-only don't expose a second image to fetch, so there's nothing to offer. */}
              {["movie", "series", "sports", "ppv", "artist", "rom", "manga", "comic", "video", "adult"].includes(item.type) && (
                <ToolbarButton icon={<FilmIcon />} label="Artwork" onClick={openArtwork} title="Artwork" />
              )}
              <ToolbarSeparator />
              <ToolbarButton
                icon={<DownloadIcon />}
                label="Export .nfo"
                onClick={() => downloadFile(`/media/${item.id}/export?format=nfo`, `${item.title}.nfo`)}
                title="Export .nfo"
              />
              {!!item.hasFile && (shape === "single" || shape === "episodic" || item.type === "artist") && (
                <ToolbarButton
                  icon={<FilmIcon />}
                  label={writingFiles ? "Writing..." : "Write Files"}
                  onClick={writeMetadataFiles}
                  disabled={writingFiles}
                  spinning={writingFiles}
                  title="Write metadata files — write the NFO and picture files switched on under Settings, Media Management, Metadata Files, beside this title's files (Kodi, Jellyfin, Emby, Plex). Files that are already there are kept."
                />
              )}
              {(metadataProviders[item.type]?.length ?? 0) > 0 && (
                <ToolbarButton
                  icon={<SearchIcon />}
                  label="Different Match"
                  onClick={() => setShowSearchMatch(true)}
                  title="Search for a different match — search with a custom query and pick a different metadata match, for when the current title is wrong or garbled"
                />
              )}
              {(metadataProviders[item.type]?.length ?? 0) > 0 && (
                <ToolbarButton
                  icon={<GlobeIcon />}
                  label="Metadata Sources"
                  onClick={() => {
                    setSourcesQuery(item.year ? `${item.title} ${item.year}` : item.title);
                    setShowMetadataSources(true);
                  }}
                  title="Additional Metadata Sources — pull a second opinion from another provider, merge in missing episodes, and pick which source wins per field"
                />
              )}
              <ToolbarButton
                icon={<DownloadIcon />}
                label="Export Plex"
                onClick={() => downloadFile(`/media/${item.id}/export?format=plexmatch`, `.plexmatch`)}
                title="Export for Plex — renames this file to exactly .plexmatch and places it in this item's own folder for Plex to pick it up. Only useful if this item's own folder is inside a library Plex is scanning as a Movie or TV Show section."
              />
              <ToolbarSeparator />
              <ToolbarButton icon={<TrashIcon />} label="Remove" onClick={remove} danger title="Remove" />
            </>
          }
        />
      )}

      <div
        className="media-backdrop"
        style={
          item.backdropUrl
            ? {
                backgroundImage: `linear-gradient(to right, var(--bg) 15%, rgba(0,0,0,0.35) 60%, rgba(0,0,0,0.15)), url(${item.backdropUrl})`,
              }
            : undefined
        }
      >
        <div style={{ display: "flex", gap: 20, alignItems: "flex-start" }}>
          {item.posterUrl ? (
            <img
              src={item.posterUrl}
              alt=""
              style={{ width: 160, borderRadius: 8, flexShrink: 0, aspectRatio: "2 / 3", objectFit: "cover", boxShadow: "0 4px 16px rgba(0,0,0,0.4)" }}
            />
          ) : (
            <div className="poster" style={{ width: 160, flexShrink: 0, borderRadius: 8 }}>
              No poster
            </div>
          )}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, margin: "0 0 4px" }}>
              <h1 style={{ margin: 0 }}>{item.title}</h1>
              {/* Monitored bookmark-ribbon + per-item Protect/Watched flag toggles sit beside the
                  title (Sonarr's own convention) rather than in the page-action toolbar below. */}
              {isAdmin && <MonitorToggle monitored={!!item.monitored} onToggle={toggleMonitored} />}
              {isAdmin && (
                <button
                  type="button"
                  onClick={toggleProtected}
                  className="icon-button"
                  style={item.protected ? { color: "var(--accent)" } : undefined}
                  title={item.protected ? "Protected from watch-status auto-archival — click to unprotect" : "Protect from watch-status auto-archival"}
                  aria-label={item.protected ? "Unprotect" : "Protect from archival"}
                >
                  <ShieldIcon />
                </button>
              )}
              {isAdmin && (
                <button
                  type="button"
                  onClick={toggleWatched}
                  className="icon-button"
                  style={watched ? { color: "var(--accent)" } : undefined}
                  title={
                    watched
                      ? "Mark unwatched"
                      : "Mark watched — also pushed to your configured media server, if it recognizes this file"
                  }
                  aria-label={watched ? "Mark unwatched" : "Mark watched"}
                >
                  <EyeIcon />
                </button>
              )}
              {isAdmin && (
                <button
                  type="button"
                  className="icon-button"
                  title="Share"
                  aria-label="Share"
                  onClick={async () => {
                    const result = await api.post<{ token: string }>(`/media/${item.id}/share`, {});
                    const url = linkOnOrigin(externalUrl || window.location.origin, `/share/${result.token}`);
                    try {
                      await navigator.clipboard.writeText(url);
                      notify.success(`Share link copied to clipboard:\n${url}`);
                    } catch {
                      await promptDialog({ title: "Share link", label: "Copy this link manually:", defaultValue: url, confirmLabel: "Done" });
                    }
                  }}
                >
                  <ShareIcon />
                </button>
              )}
            </div>
            {alternateTitles && alternateTitles.length > 0 && (
              <p style={{ color: "var(--muted)", fontSize: "0.8rem", margin: "0 0 6px" }} title="Alternate titles (from TMDB)">
                AKA {(showAllAltTitles ? alternateTitles : alternateTitles.slice(0, 4)).join(" · ")}
                {alternateTitles.length > 4 && (
                  <button
                    type="button"
                    onClick={() => setShowAllAltTitles((v) => !v)}
                    style={{
                      marginLeft: 6,
                      fontSize: "0.8rem",
                      padding: 0,
                      border: "none",
                      background: "none",
                      color: "var(--link, #4a9eff)",
                      cursor: "pointer",
                      width: "auto",
                    }}
                  >
                    {showAllAltTitles ? "Show less" : `+${alternateTitles.length - 4} more`}
                  </button>
                )}
              </p>
            )}
            {shape === "single" && (
            <p>
              <span className={`badge ${item.hasFile ? "ok" : ""}`}>{item.hasFile ? "Downloaded" : "Missing"}</span>
              {item.quality && <span className="badge" style={{ marginLeft: 6 }}>{item.quality}</span>}
              {formatMediaInfo(item.mediaInfo) && (
                <span style={{ marginLeft: 8, color: "var(--muted)", fontSize: "0.85rem" }}>{formatMediaInfo(item.mediaInfo)}</span>
              )}
            </p>
          )}
          {/* A title no provider was matched to has no poster or overview, and nothing on the page says why. */}
          {isAdmin && Object.keys(externalIds).length === 0 && (metadataProviders[item.type]?.length ?? 0) > 0 && (
            <p>
              <span style={{ color: "var(--muted)" }}>Not matched to a metadata provider yet, so it has no poster or details.</span>{" "}
              <button type="button" className="secondary" onClick={() => setShowSearchMatch(true)}>
                Find a match
              </button>
            </p>
          )}
          {item.overview && <p>{item.overview}</p>}
          {trailerUrl && (
            <p>
              <a href={trailerUrl} target="_blank" rel="noreferrer">
                ▶ Watch trailer
              </a>
            </p>
          )}

          {/* Sonarr/Radarr-style facts strip — read-only icon+text pills, replacing the old inline
              badge jumble and admin metadata table. Year/type/status/runtime/rating pills are
              visible to everyone (they were, before this change too); the rest were admin-only in
              the old table and stay that way. Quality profile / root folder were already read-only
              here (no edit control existed to relocate); Minimum availability / Series type WERE
              directly-editable selects in the old table, so their actual <select> controls moved
              into the Edit Metadata modal (below) and only their current value shows here. */}
          <div className="detail-pills">
            {(() => {
              // Full month/day/year when a real release date is on file (already stored this way
              // for movies — see metadata.ts — just never surfaced beyond the bare year before
              // now); falls back to the plain year pill for anything else.
              const releaseDateLabel = formatReleaseDate(item.releaseDate);
              return releaseDateLabel ? (
                <span className="pill" title="Release date">
                  <CalendarIcon /> {releaseDateLabel}
                </span>
              ) : (
                item.year != null && (
                  <span className="pill" title="Year">
                    <CalendarIcon /> {item.year}
                  </span>
                )
              );
            })()}
            {formatReleaseDate(item.digitalReleaseDate) && (
              <span className="pill" title="Digital release date">
                <DownloadIcon /> Digital: {formatReleaseDate(item.digitalReleaseDate)}
              </span>
            )}
            {formatReleaseDate(item.physicalReleaseDate) && (
              <span className="pill" title="Physical release date">
                <HardDriveIcon /> Physical: {formatReleaseDate(item.physicalReleaseDate)}
              </span>
            )}
            <span className="pill" title="Type / status">
              {typeInfo?.label ?? item.type} · {item.status}
            </span>
            {item.contentRating && (
              <span className="pill" title="Content rating">
                {item.contentRating}
              </span>
            )}
            {item.genres && item.genres.length > 0 && (
              <span className="pill" title="Genres">
                {item.genres.join(", ")}
              </span>
            )}
            {typeof item.runtimeMinutes === "number" && item.runtimeMinutes > 0 && (
              <span className="pill" title="Runtime">
                <ClockIcon /> {item.runtimeMinutes} min
              </span>
            )}
            {typeof item.rating === "number" && item.rating > 0 && (
              <span className="pill" title="TMDB vote average">
                <StarIcon /> {item.rating.toFixed(1)}
              </span>
            )}
            {typeof externalRatings?.imdbRating === "number" && (
              <span className="pill" title="IMDb rating (via OMDb)">
                IMDb {externalRatings.imdbRating.toFixed(1)}
              </span>
            )}
            {typeof externalRatings?.rottenTomatoesScore === "number" && (
              <span className="pill" title="Rotten Tomatoes (via OMDb)">
                🍅 {externalRatings.rottenTomatoesScore}%
              </span>
            )}
            {typeof externalRatings?.metacriticScore === "number" && (
              <span className="pill" title="Metacritic (via OMDb)">
                MC {externalRatings.metacriticScore}
              </span>
            )}
            {isAdmin && (
              <span className="pill" title="Added">
                <CalendarIcon /> Added {formatDate(item.addedAt)}
              </span>
            )}
            {isAdmin && qualityProfile && (
              <span className="pill" title="Quality profile">
                <SlidersIcon /> {qualityProfile.name}
              </span>
            )}
            {isAdmin && item.studio && (
              <span className="pill" title="Studio">
                <BriefcaseIcon /> {item.studio}
              </span>
            )}
            {isAdmin && Array.isArray((item.extraMetadata as any)?.performers) && (item.extraMetadata as any).performers.length > 0 && (
              <span className="pill" title="Performers">
                <UsersIcon /> {(item.extraMetadata as any).performers.join(", ")}
              </span>
            )}
            {isAdmin && shape === "single" && (
              <span className="pill" title="Minimum availability — change it in the Edit modal">
                {item.minimumAvailability === "inCinemas" ? "In cinemas" : item.minimumAvailability === "released" ? "Released" : "Announced"}
              </span>
            )}
            {isAdmin && shape === "episodic" && (
              <span className="pill" title="Series type — change it in the Edit modal">
                {item.seriesType === "daily" ? "Daily" : "Standard"}
              </span>
            )}
            {isAdmin && rootFolder && (
              <span className="pill" title={rootFolder.path}>
                <FolderIcon /> {rootFolder.name || rootFolder.path}
              </span>
            )}
            {isAdmin &&
              Object.entries(externalIds).map(([provider, providerId]) => {
                const link = EXTERNAL_ID_LINKS[provider]?.(providerId, item.type);
                const label = `${provider}: ${providerId}`;
                return (
                  <span key={provider} className="pill" title={label} style={{ padding: "4px 8px" }}>
                    {link ? (
                      <a href={link} target="_blank" rel="noreferrer" aria-label={label} style={{ display: "flex" }}>
                        <ProviderIcon provider={provider} />
                      </a>
                    ) : (
                      <ProviderIcon provider={provider} />
                    )}
                  </span>
                );
              })}
            {isAdmin && item.tags && item.tags.length > 0 && (
              <span className="pill" title="Tags">
                {item.tags.map((t) => t.name).join(", ")}
              </span>
            )}
          </div>
        </div>
        </div>
      </div>

      {shape === "single" && (
        <>
          <h2>
            <HardDriveIcon /> Files
          </h2>
          <table style={{ marginBottom: 16 }}>
            <thead>
              <tr>
                <th>Relative Path</th>
                <th>Size</th>
                <th>Quality</th>
                <th>Video</th>
                <th>Audio</th>
                <th>Subtitles</th>
                <th>Date Added</th>
              </tr>
            </thead>
            <tbody>
              {item.hasFile && item.path ? (
                <tr>
                  <td style={{ wordBreak: "break-all" }} title={item.path}>
                    {rootFolder && item.path.startsWith(rootFolder.path)
                      ? item.path.slice(rootFolder.path.length).replace(/^[/\\]/, "")
                      : item.path}
                  </td>
                  <td>{item.sizeBytes ? formatBytes(item.sizeBytes) : "-"}</td>
                  <td>{item.quality ?? "-"}</td>
                  <td>
                    {item.mediaInfo
                      ? [
                          item.mediaInfo.videoCodec,
                          item.mediaInfo.width || item.mediaInfo.height ? `${item.mediaInfo.width ?? "?"}x${item.mediaInfo.height ?? "?"}` : null,
                          item.mediaInfo.hdrFormat && item.mediaInfo.hdrFormat !== "none" ? item.mediaInfo.hdrFormat : null,
                        ]
                          .filter(Boolean)
                          .join(" · ") || "-"
                      : "-"}
                  </td>
                  <td>{item.mediaInfo ? summarizeAudio(item.mediaInfo) : "-"}</td>
                  <td>{item.mediaInfo ? summarizeSubtitles(item.mediaInfo) : "-"}</td>
                  <td>{item.addedAt ? formatDate(item.addedAt) : "-"}</td>
                </tr>
              ) : (
                <tr>
                  <td colSpan={7} className="empty">
                    No file
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </>
      )}

      {cast && cast.length > 0 && (
        <>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <h2 style={{ margin: 0 }}>Cast</h2>
            {cast.length > 8 && (
              <button
                type="button"
                onClick={() => setShowAllCast((v) => !v)}
                style={{ fontSize: "0.8rem", padding: 0, border: "none", background: "none", color: "var(--link, #4a9eff)", cursor: "pointer", width: "auto" }}
              >
                {showAllCast ? "Show less" : `More (+${cast.length - 8})`}
              </button>
            )}
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 12, marginTop: 8, marginBottom: 12 }}>
            {(showAllCast ? cast : cast.slice(0, 8)).map((c) => (
              <div
                key={c.personId}
                style={{ flex: "0 0 90px", cursor: "pointer", textAlign: "center" }}
                onClick={() => navigate(`/people/${c.personId}`)}
              >
                <div
                  className="poster"
                  style={{
                    width: 90,
                    height: 120,
                    // The shared .card .poster rule (background-size: cover, centered) is scoped to
                    // a .card ancestor this row doesn't have, so it silently never applied here —
                    // without an explicit background-size the photo rendered at its native
                    // resolution anchored top-left, showing only a small zoomed-in corner of the
                    // person's face instead of the whole photo scaled to fit the frame.
                    ...(c.photoUrl
                      ? { backgroundImage: `url(${c.photoUrl})`, backgroundSize: "cover", backgroundPosition: "center", backgroundRepeat: "no-repeat" }
                      : {}),
                  }}
                >
                  {!c.photoUrl && "No photo"}
                </div>
                <div style={{ fontSize: "0.75rem", marginTop: 4 }}>{c.name}</div>
                {c.character && <div style={{ fontSize: "0.7rem", color: "var(--muted)" }}>{c.character}</div>}
              </div>
            ))}
          </div>
        </>
      )}

      {tmdbCollection && tmdbCollection.parts.length > 1 && (
        <>
          <h2>{tmdbCollection.name}</h2>
          {tmdbCollection.overview && (
            <p style={{ color: "var(--muted)", fontSize: "0.85rem" }}>{tmdbCollection.overview}</p>
          )}
          <div style={{ display: "flex", gap: 12, overflowX: "auto", paddingBottom: 8, marginBottom: 12 }}>
            {tmdbCollection.parts.map((p) => (
              <div key={p.tmdbId} style={{ flex: "0 0 120px", textAlign: "center" }}>
                <div
                  className="poster"
                  style={{
                    width: 120,
                    height: 180,
                    cursor: p.libraryItemId ? "pointer" : "default",
                    ...(p.posterUrl
                      ? { backgroundImage: `url(${p.posterUrl})`, backgroundSize: "cover", backgroundPosition: "center", backgroundRepeat: "no-repeat" }
                      : {}),
                  }}
                  onClick={() => p.libraryItemId && navigate(`/media/${p.libraryItemId}`)}
                >
                  {!p.posterUrl && "No poster"}
                </div>
                <div style={{ fontSize: "0.8rem", marginTop: 4 }}>
                  {p.title} {p.year ? `(${p.year})` : ""}
                </div>
                {isAdmin &&
                  (p.libraryItemId ? (
                    <span className="badge ok" style={{ marginTop: 4, display: "inline-block" }}>
                      In library
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="icon-button"
                      style={{ marginTop: 4 }}
                      disabled={addingCollectionPart === p.tmdbId}
                      title={addingCollectionPart === p.tmdbId ? "Adding..." : "Add to library"}
                      aria-label="Add to library"
                      onClick={() => addCollectionPart(p)}
                    >
                      <PlusCircleIcon />
                    </button>
                  ))}
              </div>
            ))}
          </div>
        </>
      )}

      <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", marginBottom: 8 }}>
        {item.tags.map((t) =>
          isAdmin ? (
            <span key={t.id} className="badge" style={{ cursor: "pointer" }} onClick={() => removeTagFromItem(t.id)}>
              {t.name} &times;
            </span>
          ) : (
            <span key={t.id} className="badge">
              {t.name}
            </span>
          )
        )}
        {isAdmin && allTags.length > 0 && (
          <>
            <select
              value={tagToAdd}
              onChange={(e) => setTagToAdd(e.target.value ? Number(e.target.value) : "")}
              style={{ maxWidth: 160, display: "inline-block" }}
            >
              <option value="">Add tag...</option>
              {allTags
                .filter((t) => !item.tags.some((it) => it.id === t.id))
                .map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
            </select>
            <button type="button" className="icon-button" onClick={addTagToItem} disabled={!tagToAdd} title="Add tag" aria-label="Add tag">
              <PlusCircleIcon />
            </button>
          </>
        )}
      </div>

      {/* Now shown as a pill on the backdrop above (auto-populated from metadata when available) —
          this row is just the manual override control for admins; auto-population is a default,
          not a lock, so this always stays editable regardless of where the value came from. */}
      {isAdmin && (
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
          <span style={{ color: "var(--muted)", fontSize: "0.85rem" }}>Content rating:</span>
          <select
            value={item.contentRating ?? ""}
            onChange={(e) => updateContentRating(e.target.value || null)}
            style={{ maxWidth: 160, display: "inline-block" }}
          >
            <option value="">Unrated</option>
            {contentRatings.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </div>
      )}

      {isAdmin && allCollections.length > 0 && (
        <div style={{ display: "flex", gap: 6, alignItems: "center", marginBottom: 12 }}>
          <select
            value={collectionToAdd}
            onChange={(e) => setCollectionToAdd(e.target.value ? Number(e.target.value) : "")}
            style={{ maxWidth: 200, display: "inline-block" }}
          >
            <option value="">Add to collection...</option>
            {allCollections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          <button type="button" className="icon-button" onClick={addToCollection} disabled={!collectionToAdd} title="Add to collection" aria-label="Add to collection">
            <PlusCircleIcon />
          </button>
        </div>
      )}

      {searching && (
        <p style={{ color: "var(--muted)" }}>
          Searching the indexers...{" "}
          <button type="button" onClick={cancelSearch}>
            Cancel
          </button>
        </p>
      )}
      {error && <p style={{ color: "var(--danger)" }}>{error}</p>}
      {loadError && <p style={{ color: "var(--danger)" }}>Couldn't refresh this item: {loadError}</p>}
      {watchStateError && <p style={{ color: "var(--danger)" }}>{watchStateError}</p>}

      {showEditMetadata && (
        <Modal title="Edit Metadata" onClose={() => setShowEditMetadata(false)} maxWidth={560}>
          <form className="form-panel" onSubmit={saveMetadata} style={{ padding: 0 }}>
            <label htmlFor="mediadetail-title-1">Title</label>
            <input id="mediadetail-title-1" value={editTitle} onChange={(e) => setEditTitle(e.target.value)} required />
            <label htmlFor="mediadetail-year-2">Year</label>
            <input id="mediadetail-year-2" value={editYear} onChange={(e) => setEditYear(e.target.value)} type="number" />
            <label htmlFor="mediadetail-overview-3">Overview</label>
            <textarea id="mediadetail-overview-3" value={editOverview} onChange={(e) => setEditOverview(e.target.value)} rows={4} />
            <label htmlFor="mediadetail-poster-url">Poster URL</label>
            <div style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
              <input id="mediadetail-poster-url" value={editPosterUrl} onChange={(e) => setEditPosterUrl(e.target.value)} placeholder="https://..." style={{ flex: 1 }} />
              {editPosterUrl && (
                <img src={editPosterUrl} alt="" style={{ width: 46, aspectRatio: "2 / 3", objectFit: "cover", borderRadius: 4, flexShrink: 0 }} />
              )}
            </div>
            <label htmlFor="mediadetail-backdrop-url">Backdrop URL</label>
            <div style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
              <input id="mediadetail-backdrop-url" value={editBackdropUrl} onChange={(e) => setEditBackdropUrl(e.target.value)} placeholder="https://..." style={{ flex: 1 }} />
              {editBackdropUrl && (
                <img src={editBackdropUrl} alt="" style={{ width: 80, aspectRatio: "16 / 9", objectFit: "cover", borderRadius: 4, flexShrink: 0 }} />
              )}
            </div>
            <p style={{ color: "var(--muted)", fontSize: "0.8rem" }}>
              Any direct image URL works for either field — paste one from a search result, Fanart.tv
              (via the toolbar's Artwork picker — close this dialog first), or anywhere else. Saving also updates this item's .nfo
              sidecar on disk, if it has a file, so a media server picks up the poster correction on
              its next scan.
            </p>
            {/* Relocated from the old admin metadata table (Sonarr's Edit-modal convention) — these
                two selects still PATCH instantly on change, independent of the Save button below,
                exactly as they did in the table. */}
            {shape === "single" && (
              <>
                <label htmlFor="mediadetail-min-availability">Minimum availability</label>
                <select
                  id="mediadetail-min-availability"
                  value={item.minimumAvailability ?? "announced"}
                  onChange={async (e) => {
                    const updated = await api.patch<MediaItem>(`/media/${item.id}`, { minimumAvailability: e.target.value });
                    patchItem(item.id, (prev) => ({ ...prev, minimumAvailability: updated.minimumAvailability }));
                  }}
                >
                  <option value="announced">Announced — search immediately</option>
                  <option value="inCinemas">In cinemas — wait for the release date</option>
                  <option value="released">Released — wait release date + delay</option>
                </select>
              </>
            )}
            {shape === "episodic" && (
              <>
                <label htmlFor="mediadetail-series-type">Series type</label>
                <select
                  id="mediadetail-series-type"
                  value={item.seriesType ?? "standard"}
                  onChange={async (e) => {
                    const updated = await api.patch<MediaItem>(`/media/${item.id}`, { seriesType: e.target.value });
                    patchItem(item.id, (prev) => ({ ...prev, seriesType: updated.seriesType }));
                  }}
                  title="Daily searches/matches releases by air date (e.g. talk shows, news) instead of season/episode"
                >
                  <option value="standard">Standard — season/episode</option>
                  <option value="daily">Daily — air date (talk shows, news)</option>
                </select>
              </>
            )}
            <ItemProfileControls item={item} shape={shape ?? ""} onChange={(changed) => patchItem(item.id, (prev) => ({ ...prev, ...changed }))} />
            <button type="submit" disabled={savingMetadata}>
              {savingMetadata ? "Saving..." : "Save metadata"}
            </button>
          </form>
        </Modal>
      )}

      {showHistory && (
        <Modal title="History" onClose={() => setShowHistory(false)} maxWidth={640}>
          {loadingHistory && <p className="empty">Loading...</p>}
          {!loadingHistory && history && history.length === 0 && <p className="empty">No history yet for this item.</p>}
          {!loadingHistory && history && history.length > 0 && (
            <table>
              <thead>
                <tr>
                  <th>Event</th>
                  <th>Detail</th>
                  <th>Date</th>
                </tr>
              </thead>
              <tbody>
                {history.map((h) => {
                  const { label, detail } = historyEventLabel(h);
                  return (
                    <tr key={h.id}>
                      <td>
                        <span className={`badge ${h.eventType === "failed" ? "danger" : h.eventType === "imported" ? "ok" : ""}`}>{label}</span>
                      </td>
                      <td>{detail ?? "—"}</td>
                      <td>{formatDateTime(h.createdAt)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </Modal>
      )}

      {typeInfo && typeInfo.groupLevels.length > 0 && groupBreadcrumb && !showMove && (
        <p style={{ color: "var(--muted)" }}>Location: {groupBreadcrumb}</p>
      )}

      {showMoveFiles && (
        <Modal title="Move files to another root folder" onClose={() => setShowMoveFiles(false)} maxWidth={640}>
          <p style={{ color: "var(--muted)", marginTop: 0 }}>
            Moves the title's own folder with everything in it (video files, artwork, NFO, subtitles, extras) to the same place below the chosen root folder. A title that shares its folder with others moves only its own files. It runs in the background.
          </p>
          <label htmlFor="move-files-destination">Destination root folder</label>
          <select
            id="move-files-destination"
            value={moveFilesDestination}
            onChange={(e) => {
              setMoveFilesDestination(Number(e.target.value));
              setMoveFilesPlan(null);
            }}
          >
            <option value={0} disabled>
              Choose destination...
            </option>
            {rootFolders
              .filter((f) => f.mediaType === item.type && f.id !== item.rootFolderId && !f.readOnly)
              .map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name?.trim() || f.path}
                </option>
              ))}
          </select>
          {moveFilesPlan && (
            <div style={{ marginTop: 8 }}>
              {moveFilesPlan.moved.length === 0 && moveFilesPlan.errors.length === 0 && <p className="empty">No files to move; the title is only pointed at the new folder.</p>}
              {moveFilesPlan.moved.map((m) => (
                <div key={m.from} style={{ fontSize: "0.85em" }}>
                  {m.kind === "folder" ? "Folder: " : "File: "}
                  {m.from} → {m.to}
                </div>
              ))}
              {moveFilesPlan.skipped.map((s) => (
                <div key={s.path + s.reason} style={{ fontSize: "0.85em", color: "var(--muted)" }}>
                  Left in place: {s.path} ({s.reason})
                </div>
              ))}
              {moveFilesPlan.errors.map((e) => (
                <div key={e.error} className="error" style={{ fontSize: "0.85em" }}>
                  {e.error}
                </div>
              ))}
            </div>
          )}
          <div className="toolbar" style={{ gap: 8, marginTop: 12 }}>
            <button type="button" className="secondary" onClick={previewMoveFiles} disabled={!moveFilesDestination}>
              Preview
            </button>
            <button type="button" onClick={startMoveFiles} disabled={!moveFilesDestination}>
              Move files
            </button>
          </div>
        </Modal>
      )}

      {showMove && typeInfo && (
        <Modal title="Move to Group" onClose={() => setShowMove(false)}>
          <GroupPicker type={item.type} groupLevels={typeInfo.groupLevels} initialChain={groupChain ?? undefined} onChange={setPendingGroupId} />
          <button type="button" onClick={saveGroup} disabled={!pendingGroupId} style={{ marginTop: 8 }}>
            Save location
          </button>
        </Modal>
      )}

      {showSplit &&
        item &&
        (() => {
          const episodes = (item.children as Episode[] | undefined) ?? [];
          const groups = new Map<string, Episode[]>();
          for (const ep of episodes) {
            const key = splitGroupKey(ep);
            if (!groups.has(key)) groups.set(key, []);
            groups.get(key)!.push(ep);
          }
          return (
            <Modal title="Split" onClose={() => setShowSplit(false)} maxWidth={640}>
              <p style={{ color: "var(--muted)", fontSize: "0.85rem", marginTop: 0 }}>
                Check the episodes that actually belong to a different show (grouped below by their
                on-disk folder as a guide) and give the new show a title. The checked episodes are
                moved to a brand new show — nothing on disk is touched.
              </p>
              {episodes.length === 0 && <p style={{ color: "var(--muted)" }}>No episodes yet.</p>}
              {Array.from(groups.entries()).map(([folder, eps]) => {
                const ids = eps.map((e) => e.id);
                const allChecked = ids.every((id) => splitSelected.has(id));
                return (
                  <div key={folder} style={{ marginBottom: 10 }}>
                    <label style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, cursor: "pointer" }}>
                      <input type="checkbox" checked={allChecked} onChange={(e) => toggleSplitGroup(ids, e.target.checked)} />
                      {folder} ({eps.length} episode{eps.length === 1 ? "" : "s"})
                    </label>
                    <div style={{ marginLeft: 22, display: "flex", flexDirection: "column", gap: 2 }}>
                      {eps.map((ep) => (
                        <label key={ep.id} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "0.85rem", cursor: "pointer" }}>
                          <input type="checkbox" checked={splitSelected.has(ep.id)} onChange={() => toggleSplitEpisode(ep.id)} />
                          S{ep.seasonNumber}E{ep.episodeNumber} — {ep.title ?? "Untitled"}
                        </label>
                      ))}
                    </div>
                  </div>
                );
              })}
              <input
                type="text"
                placeholder="Title for the new show"
                value={splitTitle}
                onChange={(e) => setSplitTitle(e.target.value)}
                style={{ marginTop: 4, width: "100%", maxWidth: 320 }}
              />
              <div style={{ marginTop: 8 }}>
                <button type="button" onClick={splitItem} disabled={splitSelected.size === 0 || !splitTitle.trim() || splittingItem}>
                  {splittingItem ? "Splitting..." : `Split ${splitSelected.size} episode(s) into a new show`}
                </button>
              </div>
            </Modal>
          );
        })()}

      {isAdmin && showMetadataSources && (metadataProviders[item.type]?.length ?? 0) > 0 && (
        <Modal
          title="Additional Metadata Sources"
          onClose={() => {
            setShowMetadataSources(false);
            setSourcesError(null);
          }}
          maxWidth={900}
        >
          {sourcesError && <p style={{ color: "var(--danger)" }}>{sourcesError}</p>}
          <p style={{ color: "var(--muted)", fontSize: "0.85rem" }}>
            Pull a second opinion from another provider without changing this item's primary
            fields yet — for an episodic show, any episode that provider lists but this one doesn't
            have yet (e.g. Season 0 specials) is added right away, since that's non-destructive.
            Once you've fetched from one or more, pick which source to use per field below — mixing
            and matching (e.g. this provider's poster with that one's overview) is fine — then apply
            the merged result in one go.
          </p>
          <label style={{ display: "block", marginBottom: 12 }}>
            <span style={{ display: "block", fontSize: "0.85rem", color: "var(--muted)", marginBottom: 4 }}>
              Search text (edit if a provider's own search chokes on an "&", an apostrophe, or other
              punctuation in the title)
            </span>
            <input
              type="text"
              value={sourcesQuery}
              onChange={(e) => setSourcesQuery(e.target.value)}
              style={{ width: "100%" }}
            />
          </label>
          <div className="toolbar" style={{ marginBottom: 12 }}>
            {metadataProviders[item.type].map((p) => (
              <button key={p} type="button" className="secondary" onClick={() => fetchSupplemental(p)} disabled={fetchingProvider === p}>
                {fetchingProvider === p ? "Fetching..." : `Fetch from ${p}`}
              </button>
            ))}
          </div>
          {Object.keys(item.extraMetadata).some((key) => metadataProviders[item.type].includes(key)) &&
            (() => {
              const providers = Object.entries(item.extraMetadata).filter(([key]) => metadataProviders[item.type].includes(key));
              const row = (
                field: "title" | "year" | "overview" | "posterUrl",
                label: string,
                render: (value: string | number | null) => ReactNode
              ) => (
                <tr>
                  <th style={{ whiteSpace: "nowrap", verticalAlign: "top" }}>{label}</th>
                  <td style={{ verticalAlign: "top" }}>
                    <label style={{ display: "flex", alignItems: "flex-start", gap: 6, cursor: "pointer" }}>
                      <input
                        type="radio"
                        name={`merge-${field}`}
                        checked={mergeChoice[field] === "current"}
                        onChange={() => setMergeChoice((prev) => ({ ...prev, [field]: "current" }))}
                        style={{ marginTop: 4, flexShrink: 0 }}
                      />
                      {render(item[field])}
                    </label>
                  </td>
                  {providers.map(([provider, data]) => (
                    <td key={provider} style={{ verticalAlign: "top" }}>
                      {data[field] != null && data[field] !== "" ? (
                        <label style={{ display: "flex", alignItems: "flex-start", gap: 6, cursor: "pointer" }}>
                          <input
                            type="radio"
                            name={`merge-${field}`}
                            checked={mergeChoice[field] === provider}
                            onChange={() => setMergeChoice((prev) => ({ ...prev, [field]: provider }))}
                            style={{ marginTop: 4, flexShrink: 0 }}
                          />
                          {render(data[field])}
                        </label>
                      ) : (
                        <div style={{ display: "flex", alignItems: "flex-start", gap: 6 }}>
                          <span style={{ display: "inline-block", width: 13, flexShrink: 0 }} />
                          <span style={{ color: "var(--muted)" }}>—</span>
                        </div>
                      )}
                    </td>
                  ))}
                </tr>
              );

              return (
                <>
                  <div style={{ overflowX: "auto" }}>
                    <table>
                      <thead>
                        <tr>
                          <th></th>
                          <th>Current</th>
                          {providers.map(([provider]) => (
                            <th key={provider} style={{ textTransform: "capitalize" }}>
                              {provider}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {row("posterUrl", "Poster", (v) => {
                          const src = displayableImageUrl(v as string | null);
                          return src ? (
                            <img src={src} alt="" style={{ width: 40, height: 60, objectFit: "cover", borderRadius: 3 }} />
                          ) : (
                            <span style={{ color: "var(--muted)" }}>{v ? "no preview" : "none"}</span>
                          );
                        })}
                        {row("title", "Title", (v) => <span>{v}</span>)}
                        {row("year", "Year", (v) => <span>{v ?? "-"}</span>)}
                        {row("overview", "Overview", (v) => (
                          <span style={{ fontSize: "0.85rem", display: "-webkit-box", WebkitLineClamp: 3, WebkitBoxOrient: "vertical", overflow: "hidden" }}>
                            {v}
                          </span>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <button type="button" onClick={applyMerge} disabled={applyingMerge} style={{ marginTop: 12 }}>
                    {applyingMerge ? "Applying..." : "Apply merged metadata"}
                  </button>
                </>
              );
            })()}
        </Modal>
      )}

      {showArtwork && (
        <Modal title="Artwork" onClose={() => setShowArtwork(false)} maxWidth={900}>
          {loadingArtwork && <p className="empty">Loading...</p>}
          {artworkError && <p style={{ color: "var(--danger)" }}>{artworkError}</p>}
          {artworkOptions && !loadingArtwork && (
            <>
              {artworkOptions.posters.length === 0 && artworkOptions.backgrounds.length === 0 && (
                <p className="empty">No extra artwork found for this item.</p>
              )}
              {artworkOptions.posters.length > 0 && (
                <div className="grid">
                  {artworkOptions.posters.map((url, idx) => {
                    const preview = displayableImageUrl(url);
                    return (
                      <div key={idx} className="card" onClick={() => selectArtwork(url)}>
                        <div className="poster" style={preview ? { backgroundImage: `url(${preview})` } : undefined}>
                          {!preview && "No preview"}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
              {artworkOptions.backgrounds.length > 0 && (
                <>
                  <p style={{ color: "var(--muted)", fontSize: "0.85rem", marginBottom: 8 }}>
                    Backgrounds/banners — set one as this item's backdrop (shown behind the header)
                    or, less commonly, as its poster.
                  </p>
                  <div className="grid" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))" }}>
                    {artworkOptions.backgrounds.map((url, idx) => {
                      const preview = displayableImageUrl(url);
                      return (
                        <div key={idx} className="card static" style={{ padding: 0, cursor: "default" }}>
                          {preview ? (
                            <div style={{ aspectRatio: "16/9", backgroundImage: `url(${preview})`, backgroundSize: "cover", backgroundPosition: "center", borderRadius: "6px 6px 0 0" }} />
                          ) : (
                            <div
                              style={{
                                aspectRatio: "16/9",
                                background: "var(--input-bg)",
                                borderRadius: "6px 6px 0 0",
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "center",
                                color: "var(--muted)",
                                fontSize: "0.8rem",
                              }}
                            >
                              No preview
                            </div>
                          )}
                          <div style={{ display: "flex", gap: 4, padding: 6 }}>
                            <button type="button" className="secondary" style={{ flex: 1, fontSize: "0.75rem" }} onClick={() => selectArtwork(url, "backdrop")}>
                              Set as backdrop
                            </button>
                            <button type="button" className="secondary" style={{ flex: 1, fontSize: "0.75rem" }} onClick={() => selectArtwork(url, "poster")}>
                              Set as poster
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}
            </>
          )}
        </Modal>
      )}

      {showImport && (
        <Modal
          title={`Manual Import${
            importOnlyEpisodeId != null ? " — this episode" : importOnlySeasonNumber != null ? ` — Season ${importOnlySeasonNumber}` : ""
          }`}
          onClose={() => setShowImport(false)}
          maxWidth={960}
        >
          <div className="form-panel">
            {shape === "episodic" && importOnlyEpisodeId == null && (
              <p style={{ color: "var(--muted)", fontSize: "0.82rem", marginTop: 0 }}>
                Each file below is auto-matched to an episode from its filename (SxxEyy/1x01) where
                possible — check the box and pick the right episode for anything it couldn't guess,
                then import everything checked in one go.
              </p>
            )}
            {shape === "collection" && (
              <>
                {/* Nothing to pick below until a child exists — a provider-backed type (Comics,
                    Manga, Online Videos) already gets its children from a metadata fetch, but
                    Courses has no provider at all, so this is the only way to get one at all. */}
                <form className="toolbar" onSubmit={addChild} style={{ marginBottom: 8 }}>
                  <input
                    value={newChildTitle}
                    onChange={(e) => setNewChildTitle(e.target.value)}
                    placeholder={`New ${childLabel.toLowerCase()} title`}
                    style={{ flex: 1 }}
                  />
                  <button type="submit" className="icon-button" disabled={addingChild || !newChildTitle.trim()} title={addingChild ? "Adding..." : `Add ${childLabel.toLowerCase()}`} aria-label={`Add ${childLabel.toLowerCase()}`}>
                    <PlusCircleIcon />
                  </button>
                </form>
                <label htmlFor="mediadetail-default-target-childlabel-tolowercase-ap-4">Default target {childLabel.toLowerCase()} (applies to files below with no target picked)</label>
                <select id="mediadetail-default-target-childlabel-tolowercase-ap-4"
                  value={importSubItemId}
                  onChange={(e) => setImportSubItemId(e.target.value ? Number(e.target.value) : "")}
                >
                  <option value="">Select...</option>
                  {(item.children as SubItem[]).map((si) => (
                    <option key={si.id} value={si.id}>
                      {si.title}
                    </option>
                  ))}
                </select>
              </>
            )}

            <p style={{ color: "var(--muted)", fontSize: "0.82rem", marginTop: 12, marginBottom: 4 }}>
              Browsing {browseAnyFolder ? browsePath : `downloads: /${browsePath || ""}`}
            </p>
            <div className="toolbar" style={{ marginBottom: 8, gap: 8 }}>
              {browseAnyFolder ? (
                <button type="button" className="icon-button" onClick={backToDownloads} title="Back to downloads folder" aria-label="Back to downloads folder">
                  <ArrowLeftIcon />
                </button>
              ) : (
                <>
                  <input
                    value={customFolderInput}
                    onChange={(e) => setCustomFolderInput(e.target.value)}
                    placeholder="/path/to/any/folder"
                    style={{ flex: 1, minWidth: 200 }}
                  />
                  <button type="button" className="icon-button" onClick={goToCustomFolder} disabled={!customFolderInput.trim()} title="Browse this folder" aria-label="Browse this folder">
                    <FolderIcon />
                  </button>
                </>
              )}
              {(browseAnyFolder ? browseParent != null : !!browsePath) && (
                <button
                  type="button"
                  className="icon-button"
                  onClick={browseUp}
                  title="Up one folder"
                  aria-label="Up one folder"
                >
                  <ArrowUpIcon />
                </button>
              )}
            </div>
            {browseError && <p style={{ color: "var(--danger)", marginTop: 0 }}>{browseError}</p>}
            <table>
              <thead>
                <tr>
                  <th></th>
                  <th>Name</th>
                  <th>Size</th>
                  <th>Target</th>
                  <th>AI identify</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {browseEntries.map((e) => (
                  <tr key={e.path}>
                    <td>
                      {e.isMediaFile && (
                        <input
                          type="checkbox"
                          checked={!!importChecked[e.path]}
                          onChange={(ev) => {
                            const checked = ev.target.checked;
                            // Every file for a single-file item lands on the same destination path,
                            // so a second checked file would silently overwrite the first.
                            setImportChecked((prev) =>
                              shape === "single" ? (checked ? { [e.path]: true } : {}) : { ...prev, [e.path]: checked }
                            );
                          }}
                        />
                      )}
                    </td>
                    <td>{e.isDirectory ? "📁 " : ""}{e.name}</td>
                    <td>{e.size ? `${(e.size / 1e6).toFixed(1)} MB` : "-"}</td>
                    <td>
                      {e.isMediaFile && shape === "episodic" && importOnlyEpisodeId == null && (
                        <select
                          value={importTargets[e.path] ?? ""}
                          onChange={(ev) => setImportTarget(e.path, ev.target.value ? Number(ev.target.value) : "")}
                        >
                          <option value="">Select an episode...</option>
                          {(item.children as Episode[])
                            .filter((ep) => importOnlySeasonNumber == null || ep.seasonNumber === importOnlySeasonNumber)
                            .map((ep) => (
                            <option key={ep.id} value={ep.id}>
                              S{String(ep.seasonNumber).padStart(2, "0")}E{String(ep.episodeNumber).padStart(2, "0")}
                              {ep.title ? ` - ${ep.title}` : ""}
                            </option>
                          ))}
                        </select>
                      )}
                      {e.isMediaFile && shape === "collection" && (
                        <select
                          value={importTargets[e.path] ?? ""}
                          onChange={(ev) => setImportTarget(e.path, ev.target.value ? Number(ev.target.value) : "")}
                        >
                          <option value="">Select...</option>
                          {(item.children as SubItem[]).map((si) => (
                            <option key={si.id} value={si.id}>
                              {si.title}
                            </option>
                          ))}
                        </select>
                      )}
                    </td>
                    <td style={{ maxWidth: 220 }}>
                      {e.isMediaFile && (
                        <>
                          <button
                            type="button"
                            className="icon-button"
                            disabled={aiIdentifying === e.path}
                            onClick={() => aiIdentifyFile(e)}
                            title={aiIdentifying === e.path ? "Asking..." : "AI Identify — grab a frame (video) or read embedded tags (audio) and ask the configured AI provider what this is"}
                            aria-label="AI Identify"
                          >
                            <CpuIcon />
                          </button>
                          {aiGuesses[e.path] && (
                            <div style={{ fontSize: "0.78rem", color: "var(--muted)", marginTop: 4, wordBreak: "break-word" }}>
                              {aiGuesses[e.path]}
                            </div>
                          )}
                        </>
                      )}
                    </td>
                    <td>
                      {e.isDirectory && (
                        <button type="button" className="icon-button" onClick={() => openBrowseFolder(e.path)} title="Open" aria-label="Open folder">
                          <FolderIcon />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {browseEntries.length === 0 && (
                  <tr>
                    <td colSpan={6} className="empty">
                      Empty.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            <button
              type="button"
              style={{ marginTop: 8 }}
              disabled={importingBatch || browseEntries.filter((e) => e.isMediaFile && isImportable(e.path)).length === 0}
              onClick={manualImportBatch}
            >
              {importingBatch
                ? "Importing..."
                : `Import ${browseEntries.filter((e) => e.isMediaFile && isImportable(e.path)).length} checked file(s)`}
            </button>
          </div>
        </Modal>
      )}

      {results && (
        <Modal title={`Search results${target ? ` — ${target.label}` : ""}`} onClose={() => setResults(null)} maxWidth={1000}>
          {indexerOutcomes.length > 0 && (
            <p style={{ fontSize: "0.8rem", margin: "0 0 8px" }}>
              Indexers:{" "}
              {indexerOutcomes.map((o, i) => (
                <span key={o.id} style={{ color: o.ok ? "var(--muted)" : "var(--danger)" }} title={o.error}>
                  {i > 0 ? ", " : ""}
                  {o.name} {o.ok ? o.count : `failed (${o.error ?? "no answer"})`}
                </span>
              ))}
            </p>
          )}
          {results.length === 0 && (
            <p className="empty">
              {indexerOutcomes.length > 0 && indexerOutcomes.every((o) => !o.ok)
                ? "No indexer answered, so nothing was searched. Check the indexers on the Indexers page."
                : "No results found."}
            </p>
          )}
          {results.length > 0 && (
            <table>
              <thead>
                <tr>
                  {searchResultHeader("server", "#")}
                  {searchResultHeader("title", "Title")}
                  {searchResultHeader("quality", "Quality")}
                  {searchResultHeader("formatScore", "Format score")}
                  {searchResultHeader("indexer", "Indexer")}
                  {searchResultHeader("age", "Age")}
                  {searchResultHeader("size", "Size")}
                  {searchResultHeader("seeders", "Peers")}
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {sortSearchResults(results, (a, b, key) => {
                  if (key === "server") return (a.serverRank ?? 0) - (b.serverRank ?? 0);
                  if (key === "title") return a.title.localeCompare(b.title);
                  if (key === "quality") return (a.qualityRank ?? -1) - (b.qualityRank ?? -1);
                  if (key === "formatScore") return a.formatScore - b.formatScore;
                  if (key === "indexer") return a.indexerName.localeCompare(b.indexerName);
                  if (key === "age") return (a.ageMinutes ?? Number.MAX_SAFE_INTEGER) - (b.ageMinutes ?? Number.MAX_SAFE_INTEGER);
                  if (key === "size") return a.size - b.size;
                  return (a.seeders ?? -1) - (b.seeders ?? -1);
                }).map((r) => (
                  <tr key={`${r.indexerId ?? r.indexerName}:${r.downloadUrl || `${r.title}:${r.size}`}`} style={{ opacity: r.matchesTarget && r.identityOk !== false && !r.rejected ? 1 : 0.55 }}>
                    <td>{r.serverRank ?? ""}</td>
                    <td>
                      {r.title}
                      <div style={{ fontSize: "0.75rem", color: "var(--muted)" }}>
                        {[
                          r.releaseGroup,
                          r.releaseType === "season-pack" ? `season pack${r.episodesCovered != null ? ` (${r.episodesCovered} episodes)` : ""}` : r.releaseType === "multi-episode" ? "multi-episode" : null,
                          r.discography ? `discography (${r.discography.albumsCovered} albums, ${r.discography.albumsMissing} missing)` : null,
                          r.collection ? `collection (${r.collection.booksCovered} books, ${r.collection.booksMissing} missing)` : null,
                          r.languages && r.languages.length > 0 ? r.languages.join(", ") : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </div>
                      {r.identityOk === false && (
                        <span className="badge danger" style={{ marginLeft: 6 }} title={r.identityReason ?? undefined}>
                          other title
                        </span>
                      )}
                      {r.nameOk === false && (
                        <span className="badge danger" style={{ marginLeft: 6 }} title={r.nameReason ?? undefined}>
                          other title
                        </span>
                      )}
                      {r.revisionLabel && (
                        <span className="badge" style={{ marginLeft: 6 }} title="A later revision of a release">
                          {r.revisionLabel}
                        </span>
                      )}
                      {r.upgrade && (
                        <span className={`badge ${r.upgrade === "yes" ? "ok" : ""}`} style={{ marginLeft: 6 }} title={r.upgrade === "yes" ? "Would replace the file you have" : "Would not replace the file you have"}>
                          {r.upgrade === "yes" ? "upgrade" : "no upgrade"}
                        </span>
                      )}
                      {r.blocklisted && (
                        <span className="badge danger" style={{ marginLeft: 6 }}>
                          blocklisted
                        </span>
                      )}
                      {(r.flags ?? []).map((flag) => (
                        <span key={flag} className={`badge ${flag === "freeleech" || flag === "halfleech" || flag === "doubleupload" ? "ok" : ""}`} style={{ marginLeft: 6 }}>
                          {flag}
                        </span>
                      ))}
                      {r.rejections && r.rejections.length > 0 && (
                        <details style={{ marginTop: 4 }}>
                          <summary className={`badge ${r.rejected ? "danger" : ""}`} style={{ cursor: "pointer", display: "inline-block" }}>
                            {r.rejected ? "rejected" : "waiting"} ({r.rejections.length})
                          </summary>
                          <ul style={{ margin: "4px 0 0", paddingLeft: 18, fontSize: "0.8rem" }}>
                            {r.rejections.map((x, i) => (
                              <li key={i}>
                                {x.reason}
                                {x.type === "temporary" && <span style={{ color: "var(--muted)" }}> (ends by itself)</span>}
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}
                    </td>
                    <td>
                      <span className={`badge ${r.allowedByProfile ? "ok" : "danger"}`}>{r.parsedQuality}</span>
                    </td>
                    <td title={r.formatMatches.join(", ")}>{r.formatScore}</td>
                    <td>
                      {r.indexerName}
                      <span className="badge" style={{ marginLeft: 6 }} title={r.downloadAllowed === false ? "No enabled download client takes this protocol" : undefined}>
                        {r.protocol}
                      </span>
                      {r.wouldAutoGrab && (
                        <span className="badge ok" style={{ marginLeft: 6 }} title="Automatic search would grab this release">
                          auto pick
                        </span>
                      )}
                      {r.alsoOnIndexers && r.alsoOnIndexers.length > 0 && (
                        <span className="badge" style={{ marginLeft: 6 }} title={`Also found on: ${r.alsoOnIndexers.join(", ")}`}>
                          +{r.alsoOnIndexers.length}
                        </span>
                      )}
                    </td>
                    <td>{formatReleaseAge(r.ageMinutes)}</td>
                    <td>
                      {(r.size / 1e9).toFixed(2)} GB
                      {!r.sizeAllowed && (
                        <span className="badge danger" style={{ marginLeft: 6 }} title="Outside the configured size range for this quality">
                          size?
                        </span>
                      )}
                    </td>
                    <td>{r.protocol === "usenet" ? "-" : `${r.seeders ?? "-"}${r.leechers != null ? ` / ${r.leechers}` : ""}`}</td>
                    <td style={{ display: "flex", gap: 6 }}>
                      <button type="button" className="icon-button" onClick={() => grab(r)} title={r.blocklisted ? "Grab anyway (it is blocklisted)" : r.rejected ? "Grab anyway" : "Grab"} aria-label="Grab">
                        <DownloadIcon />
                      </button>
                      {r.identityOk === false && r.identityRejection === "title" && r.parsedTitle && !r.blocklisted && (
                        <button
                          type="button"
                          className="icon-button"
                          onClick={() => aliasAndGrab(r)}
                          title={`Add "${r.parsedTitle}" as an alias of this item (releases named that way will match from now on), then grab`}
                          aria-label="Add as alias and grab"
                        >
                          <PencilIcon />
                        </button>
                      )}
                      {!r.blocklisted && (
                        <button type="button" className="icon-button danger" onClick={() => blocklistResult(r)} title="Blocklist" aria-label="Blocklist">
                          <SlashIcon />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Modal>
      )}

      {shape === "episodic" && (item.children as Episode[]).length > 0 && (
        <>
          {(() => {
            const episodes = item.children as Episode[];
            const have = episodes.filter((ep) => ep.hasFile).length;
            const missing = episodes.length - have;
            const sizeOnDisk = episodes.reduce((sum, ep) => sum + (ep.sizeBytes ?? 0), 0);
            const percentComplete = episodes.length > 0 ? Math.round((have / episodes.length) * 100) : 0;
            return (
              <p style={{ color: "var(--muted)" }}>
                <span className="badge ok">{have} have</span>{" "}
                <span className={`badge ${missing > 0 ? "danger" : ""}`}>{missing} missing</span>{" "}
                <span className="badge">{episodes.length} total</span>{" "}
                <span className="badge">{percentComplete}% complete</span>{" "}
                {sizeOnDisk > 0 && <span className="badge">{formatBytes(sizeOnDisk)} on disk</span>}
              </p>
            );
          })()}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <h2 style={{ margin: 0 }}>Episodes</h2>
            <div className="toolbar" style={{ marginBottom: 0 }}>
              {isAdmin && (
                <button
                  type="button"
                  className="icon-button"
                  disabled={syncingSceneNumbering}
                  onClick={syncSceneNumbering}
                  title={syncingSceneNumbering ? "Syncing..." : "Sync scene numbering — re-fetch TheXEM scene-numbering mapping for this series"}
                  aria-label="Sync scene numbering"
                >
                  <RotateCcwIcon />
                </button>
              )}
              <button type="button" className="icon-button" onClick={() => setSeasonView("list")} disabled={seasonView === "list"} title="List view" aria-label="List view">
                <ListIcon />
              </button>
              <button type="button" className="icon-button" onClick={() => setSeasonView("tile")} disabled={seasonView === "tile"} title="Tile view" aria-label="Tile view">
                <GridIcon />
              </button>
              {seasonView === "list" &&
                (() => {
                  const allSeasonNumbers = Array.from(new Set((item.children as Episode[]).map((ep) => ep.seasonNumber)));
                  const allOpen = openSeasons.size >= allSeasonNumbers.length;
                  return (
                    <button
                      type="button"
                      className="icon-button"
                      onClick={() => toggleAllSeasons(allSeasonNumbers)}
                      title={allOpen ? "Collapse all seasons" : "Expand all seasons"}
                      aria-label={allOpen ? "Collapse all seasons" : "Expand all seasons"}
                    >
                      {allOpen ? <ChevronsUpIcon /> : <ChevronsDownIcon />}
                    </button>
                  );
                })()}
              {seasonView === "list" && (
                <button
                  type="button"
                  className="icon-button"
                  style={showEpisodeFilePath ? { color: "var(--accent, #4a9eff)" } : undefined}
                  onClick={() => setShowEpisodeFilePath((v) => !v)}
                  title={showEpisodeFilePath ? "Hide the File Path column" : "Show the File Path column"}
                  aria-label={showEpisodeFilePath ? "Hide file path column" : "Show file path column"}
                  aria-pressed={showEpisodeFilePath}
                >
                  <EyeIcon />
                </button>
              )}
            </div>
          </div>
          {seasonView === "tile" && (
            <div className="grid" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(160px, 1fr))", marginBottom: 16 }}>
              {Array.from(new Set((item.children as Episode[]).map((ep) => ep.seasonNumber)))
                .sort((a, b) => a - b)
                .map((seasonNumber) => {
                  const seasonEpisodes = (item.children as Episode[]).filter((ep) => ep.seasonNumber === seasonNumber);
                  const seasonHave = seasonEpisodes.filter((ep) => ep.hasFile).length;
                  const seasonAllMonitored = seasonEpisodes.length > 0 && seasonEpisodes.every((ep) => ep.monitored);
                  const seasonPoster = item.seasons?.find((s) => s.seasonNumber === seasonNumber)?.posterUrl ?? item.posterUrl;
                  return (
                    <div key={seasonNumber} className="card" onClick={() => selectSeasonTile(seasonNumber)}>
                      <div className="poster" style={seasonPoster ? { backgroundImage: `url(${seasonPoster})` } : undefined}>
                        {!seasonPoster && "No poster"}
                        {isAdmin && (
                          <div
                            onClick={(e) => e.stopPropagation()}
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
                            <MonitorToggle monitored={seasonAllMonitored} onToggle={() => toggleSeasonMonitor(seasonNumber, !seasonAllMonitored)} />
                          </div>
                        )}
                      </div>
                      <div className="meta">
                        <div className="title">Season {seasonNumber}</div>
                        <div className="sub">
                          {seasonHave}/{seasonEpisodes.length} downloaded
                        </div>
                      </div>
                    </div>
                  );
                })}
            </div>
          )}
          {seasonView === "list" &&
            Array.from(new Set((item.children as Episode[]).map((ep) => ep.seasonNumber)))
            .sort((a, b) => a - b)
            .map((seasonNumber) => {
              const seasonEpisodes = (item.children as Episode[])
                .filter((ep) => ep.seasonNumber === seasonNumber)
                .sort((a, b) => a.episodeNumber - b.episodeNumber);
              const seasonHave = seasonEpisodes.filter((ep) => ep.hasFile).length;
              const seasonAllMonitored = seasonEpisodes.length > 0 && seasonEpisodes.every((ep) => ep.monitored);
              const isOpen = openSeasons.has(seasonNumber);
              return (
                <div key={seasonNumber} data-season={seasonNumber} className="form-panel" style={{ marginBottom: 12, padding: 0, maxWidth: "none" }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 10,
                      padding: "12px 16px",
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => toggleSeasonOpen(seasonNumber)}
                      aria-expanded={isOpen}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 10,
                        flex: 1,
                        background: "transparent",
                        border: "none",
                        padding: 0,
                        margin: 0,
                        color: "inherit",
                        font: "inherit",
                        cursor: "pointer",
                      }}
                    >
                      <span style={{ fontSize: "0.8rem", color: "var(--muted)" }}>{isOpen ? "▾" : "▸"}</span>
                      <h3 style={{ margin: 0 }}>Season {seasonNumber}</h3>
                    </button>
                    <span className="badge ok">{seasonHave}</span>
                    <span className="badge">{seasonEpisodes.length}</span>
                    {isAdmin && (
                      <div style={{ display: "flex", gap: 6, alignItems: "center" }} onClick={(e) => e.stopPropagation()}>
                        <MonitorToggle
                          monitored={seasonAllMonitored}
                          onToggle={() => toggleSeasonMonitor(seasonNumber, !seasonAllMonitored)}
                          title={seasonAllMonitored ? "Season monitored — click to unmonitor all episodes" : "Click to monitor all episodes in this season"}
                        />
                        {autoSearchButton(
                          `season:${seasonNumber}`,
                          `Season ${seasonNumber}`,
                          "Automatic search — search for this season's monitored episodes that are missing or below the cutoff, and send the best release of each to the download client",
                          { seasonNumber }
                        )}
                        <button
                          type="button"
                          className="icon-button"
                          disabled={searching}
                          onClick={() => runSearch({ seasonNumber, label: `Season ${seasonNumber}` })}
                          title="Interactive search — list this season's releases and pick one"
                          aria-label="Interactive search"
                        >
                          <SearchIcon />
                        </button>
                        <button
                          type="button"
                          className="icon-button"
                          disabled={seasonActionBusy?.seasonNumber === seasonNumber && seasonActionBusy.action === "scan"}
                          onClick={() => scanImportSeason(seasonNumber)}
                          title={
                            seasonActionBusy?.seasonNumber === seasonNumber && seasonActionBusy.action === "scan"
                              ? "Scanning..."
                              : "Scan & Import — scan this show's root folder for files matching just this season"
                          }
                          aria-label="Scan & Import"
                        >
                          <ZapIcon />
                        </button>
                        <button type="button" className="icon-button" onClick={() => openImportForSeason(seasonNumber)} title="Manual Import" aria-label="Manual Import">
                          <InboxIcon />
                        </button>
                        <button
                          type="button"
                          className="icon-button"
                          disabled={seasonActionBusy?.seasonNumber === seasonNumber && seasonActionBusy.action === "organize"}
                          onClick={() => organizeSeason(seasonNumber)}
                          title={
                            seasonActionBusy?.seasonNumber === seasonNumber && seasonActionBusy.action === "organize"
                              ? "Organizing..."
                              : "Organize & Rename — move/rename this season's file(s) to match the current naming template"
                          }
                          aria-label="Organize & Rename"
                        >
                          <FolderIcon />
                        </button>
                        <button
                          type="button"
                          className="icon-button"
                          disabled={seasonActionBusy?.seasonNumber === seasonNumber && seasonActionBusy.action === "refresh"}
                          onClick={() => refreshSeason(seasonNumber)}
                          title={
                            seasonActionBusy?.seasonNumber === seasonNumber && seasonActionBusy.action === "refresh"
                              ? "Refreshing..."
                              : "Refresh — re-pull this season's episode titles/air dates/artwork from the metadata provider"
                          }
                          aria-label="Refresh"
                        >
                          <RotateCcwIcon />
                        </button>
                      </div>
                    )}
                  </div>
                  {isOpen && (
                    <table className="episode-table" style={{ marginBottom: 0 }}>
                      <colgroup>
                        <col style={{ width: "8%" }} />
                        {/* The title takes what the other columns leave, now that the actions column is as wide as its three buttons. */}
                        <col />
                        <col style={{ width: showEpisodeFilePath ? "10%" : "12%" }} />
                        <col style={{ width: showEpisodeFilePath ? "9%" : "10%" }} />
                        <col style={{ width: showEpisodeFilePath ? "9%" : "10%" }} />
                        <col style={{ width: showEpisodeFilePath ? "13%" : "16%" }} />
                        {showEpisodeFilePath && <col style={{ width: "26%" }} />}
                        <col style={{ width: 120 }} />
                      </colgroup>
                      <thead>
                        <tr>
                          <th>Episode</th>
                          <th>Title</th>
                          <th>Air date</th>
                          <th>Monitored</th>
                          <th>File</th>
                          <th>Quality</th>
                          {showEpisodeFilePath && <th>File Path</th>}
                          <th></th>
                        </tr>
                      </thead>
                      <tbody>
                        {seasonEpisodes.map((ep) => (
                          <tr key={ep.id} onClick={() => navigate(`/media/${item.id}/episode/${ep.id}`)} style={{ cursor: "pointer" }}>
                            <td>{ep.episodeNumber}</td>
                            <td style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={ep.title ?? undefined}>
                              {ep.title ?? <span style={{ color: "var(--muted)", fontStyle: "italic" }}>Episode {ep.episodeNumber}</span>}
                            </td>
                            <td>{ep.airDate ? formatIsoDate(ep.airDate) : "-"}</td>
                            <td>
                              <MonitorToggle monitored={!!ep.monitored} onToggle={() => toggleEpisodeMonitored(ep)} readOnly={!isAdmin} />
                            </td>
                            <td>
                              <span className={`badge ${ep.hasFile ? "ok" : ""}`}>{ep.hasFile ? "Downloaded" : "Missing"}</span>
                            </td>
                            <td>
                              {ep.quality ?? "-"}
                              {formatMediaInfo(ep.mediaInfo) && (
                                <div style={{ color: "var(--muted)", fontSize: "0.75rem" }}>{formatMediaInfo(ep.mediaInfo)}</div>
                              )}
                            </td>
                            {showEpisodeFilePath && (
                              <td style={{ fontSize: "0.8rem", color: "var(--muted)", maxWidth: 260, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={ep.filePath ?? undefined}>
                                {ep.filePath ?? "-"}
                              </td>
                            )}
                            <td style={{ whiteSpace: "nowrap" }} onClick={(e) => e.stopPropagation()}>
                              {isAdmin &&
                                autoSearchButton(
                                  `episode:${ep.id}`,
                                  `S${String(ep.seasonNumber).padStart(2, "0")}E${String(ep.episodeNumber).padStart(2, "0")}`,
                                  "Automatic search — search for this episode and send the best release to the download client",
                                  { episodeId: ep.id }
                                )}
                              {isAdmin && (
                                <button
                                  type="button"
                                  className="icon-button"
                                  disabled={searching}
                                  onClick={() =>
                                    runSearch({
                                      episodeId: ep.id,
                                      label: `S${String(ep.seasonNumber).padStart(2, "0")}E${String(ep.episodeNumber).padStart(2, "0")}`,
                                    })
                                  }
                                  title="Interactive search — list this episode's releases and pick one"
                                  aria-label="Interactive search"
                                >
                                  <SearchIcon />
                                </button>
                              )}
                              {isAdmin && (
                                <button type="button" className="icon-button" onClick={() => toggleImport(ep.id)} title="Manual Import" aria-label="Manual Import">
                                  <InboxIcon />
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              );
            })}
        </>
      )}

      {shape === "collection" && (item.children as SubItem[]).length > 0 && (
        <>
          {(() => {
            const children = item.children as SubItem[];
            const have = children.filter((si) => si.hasFile).length;
            const missing = children.length - have;
            return (
              <p style={{ color: "var(--muted)" }}>
                <span className="badge ok">{have} have</span>{" "}
                <span className={`badge ${missing > 0 ? "danger" : ""}`}>{missing} missing</span>{" "}
                <span className="badge">{children.length} total</span>
              </p>
            );
          })()}
          <h2>{childLabel}s</h2>
          <table>
            <thead>
              <tr>
                <th></th>
                {childHeader("title", "Title")}
                {childHeader("releaseDate", "Release date")}
                <th>Monitored</th>
                <th>File</th>
                <th>Quality</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {sortChildren(item.children as SubItem[], (a, b, key) =>
                key === "title" ? a.title.localeCompare(b.title) : (a.releaseDate ?? "").localeCompare(b.releaseDate ?? "")
              ).map((si) => (
                <tr key={si.id} onClick={() => navigate(`/media/${item.id}/item/${si.id}`)} style={{ cursor: "pointer" }}>
                  <td onClick={(e) => e.stopPropagation()}>
                    <div
                      onClick={() => isAdmin && editSubItemCover(si)}
                      title={isAdmin ? "Click to add/change cover art" : undefined}
                      style={{
                        width: 36,
                        height: 36,
                        borderRadius: 4,
                        overflow: "hidden",
                        background: "var(--panel-2, rgba(255,255,255,0.06))",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        cursor: isAdmin ? "pointer" : "default",
                        flexShrink: 0,
                      }}
                    >
                      {si.posterUrl ? (
                        <img src={si.posterUrl} alt="" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                      ) : (
                        <span style={{ fontSize: "1.1rem", color: "var(--muted)" }}>♪</span>
                      )}
                    </div>
                  </td>
                  <td>{si.title}</td>
                  <td>{si.releaseDate ? formatIsoDate(si.releaseDate) : "-"}</td>
                  <td onClick={(e) => e.stopPropagation()}>
                    <MonitorToggle monitored={!!si.monitored} onToggle={() => toggleSubItemMonitored(si)} readOnly={!isAdmin} />
                  </td>
                  <td>
                    <span className={`badge ${si.hasFile ? "ok" : ""}`}>{si.hasFile ? "Downloaded" : "Missing"}</span>
                  </td>
                  <td>
                    {si.quality ?? "-"}
                    {formatMediaInfo(si.mediaInfo) && (
                      <div style={{ color: "var(--muted)", fontSize: "0.75rem" }}>{formatMediaInfo(si.mediaInfo)}</div>
                    )}
                  </td>
                  <td onClick={(e) => e.stopPropagation()}>
                    {isAdmin && item.type === "video" && si.externalProvider === "youtube" && (
                      <button type="button" className="icon-button" onClick={() => downloadVideo(si)} title="Download" aria-label="Download">
                        <DownloadIcon />
                      </button>
                    )}
                    {isAdmin &&
                      !(item.type === "video" && si.externalProvider === "youtube") &&
                      autoSearchButton(`sub:${si.id}`, si.title, `Automatic search — search for this ${childLabel.toLowerCase()} and send the best release to the download client`, { subItemId: si.id })}
                    {isAdmin && !(item.type === "video" && si.externalProvider === "youtube") && (
                      <button
                        type="button"
                        className="icon-button"
                        disabled={searching}
                        onClick={() => runSearch({ subItemId: si.id, label: si.title })}
                        title={`Interactive search — list this ${childLabel.toLowerCase()}'s releases and pick one`}
                        aria-label="Interactive search"
                      >
                        <SearchIcon />
                      </button>
                    )}
                    {isAdmin && (
                      <button type="button" className="icon-button" onClick={() => openImportForSubItem(si.id)} title="Manual Import" aria-label="Manual Import">
                        <InboxIcon />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      {showRenamePreview && (
        <RenamePreviewModal
          endpoint={`/media/${item.id}/rename-files`}
          itemLabel={item.title}
          onClose={() => setShowRenamePreview(false)}
          onDone={onRenameDone}
        />
      )}

      {showSearchMatch && (
        <SearchMatchModal
          type={item.type}
          initialQuery={item.title}
          initialYear={item.year}
          providers={metadataProviders[item.type] ?? []}
          onClose={() => setShowSearchMatch(false)}
          onSelect={applyRematch}
        />
      )}
    </div>
  );
}
