import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { api, downloadFile, getApiKey, setApiKey } from "../api/client.js";
import { absoluteUrl } from "../utils/urlBase.js";
import FolderPicker from "../components/FolderPicker.js";
import NamingSetupModal from "../components/NamingSetupModal.js";
import SettingsProviderTiles, { type SettingsProviderDef } from "../components/SettingsProviderTiles.js";
import NotificationConnections, { NotificationTemplates } from "../components/NotificationConnections.js";
import SettingsSectionTiles from "../components/SettingsSectionTiles.js";
import MetadataProfilesEditor from "../components/MetadataProfilesEditor.js";
import MetadataFilesSettings from "../components/MetadataFilesSettings.js";
import AudioTagsEditor from "../components/AudioTagsEditor.js";
import AutoTagRules from "../components/AutoTagRules.js";
import { useMediaTypes } from "../hooks/useMediaTypes.js";
import { useBackgroundJobs } from "../context/BackgroundJobsContext.js";
import type {
  BlocklistEntry,
  CustomFormat,
  DelayProfile,
  ImportExclusion,
  Indexer,
  MediaType,
  MediaTypeInfo,
  MetadataProfile,
  Quality,
  QualityProfile,
  ReleaseProfile,
  RootFolder,
  StarrQualityProfilePreview,
  Tag,
} from "../types.js";
import { formatBytes } from "../utils/format.js";
import { formatDateTime, supportedTimeZones, UI_DATE_FORMATS } from "../utils/dateFormat.js";
import { loadDisplayPreferences } from "../context/AuthContext.js";
import { useSortableTable } from "../hooks/useSortableTable.js";
import { TrashIcon, FolderIcon, ArrowUpIcon, ArrowDownIcon } from "../components/ActionIcons.js";
import QualityOrderEditor from "../components/QualityOrderEditor.js";
import TotpQrCode from "../components/TotpQrCode.js";
import { isOffByDefault, profileLadder, qualityNote } from "../utils/qualityOrder.js";
import { notify } from "../utils/notify.js";
import { confirmDialog } from "../utils/confirmDialog.js";

interface FormatScore extends CustomFormat {
  score: number;
}

/** Extracted so `useSortableTable` is a real component-level hook call — `SettingsSectionTiles`
 * invokes each section's `render()` as a plain function, and only the currently-open section's
 * `render()` runs, so a hook called directly inside one of those callbacks would violate the rules
 * of hooks (same bug class fixed in Round 215's Users.tsx). Returning a mounted component sidesteps
 * that: React owns this component's own render and hook order. */
function BlocklistTable({ entries, onRemove }: { entries: BlocklistEntry[]; onRemove: (id: number) => void }) {
  const { sortRows, sortableHeader } = useSortableTable<BlocklistEntry, "media" | "release" | "date">("date", "desc");
  const sorted = sortRows(entries, (a, b, key) => {
    if (key === "media") return a.mediaTitle.localeCompare(b.mediaTitle);
    if (key === "release") return a.releaseTitle.localeCompare(b.releaseTitle);
    return a.createdAt.localeCompare(b.createdAt);
  });
  return (
    <table>
      <thead>
        <tr>
          {sortableHeader("media", "Media item")}
          {sortableHeader("release", "Release")}
          {sortableHeader("date", "Blocklisted")}
          <th></th>
        </tr>
      </thead>
      <tbody>
        {sorted.map((b) => (
          <tr key={b.id}>
            <td>{b.mediaTitle}</td>
            <td>{b.releaseTitle}</td>
            <td>{formatDateTime(b.createdAt)}</td>
            <td>
              <button type="button" className="icon-button danger" onClick={() => onRemove(b.id)} title="Remove" aria-label="Remove">
                <TrashIcon />
              </button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function TagsTable({
  tags,
  onUpdateRetention,
  onRemove,
}: {
  tags: Tag[];
  onUpdateRetention: (id: number, value: string) => void;
  onRemove: (id: number) => void;
}) {
  const { sortRows, sortableHeader } = useSortableTable<Tag, "name" | "retention">("name");
  const sorted = sortRows(tags, (a, b, key) => {
    if (key === "name") return a.name.localeCompare(b.name);
    return (a.retentionDays ?? 0) - (b.retentionDays ?? 0);
  });
  return (
    <table>
      <thead>
        <tr>
          {sortableHeader("name", "Name")}
          {sortableHeader("retention", "Archival retention (days)")}
          <th></th>
        </tr>
      </thead>
      <tbody>
        {sorted.map((t) => (
          <tr key={t.id}>
            <td>{t.name}</td>
            <td>
              <select
                value={t.retentionDays === null ? "" : t.retentionDays === -1 ? "never" : "custom"}
                onChange={(e) => {
                  if (e.target.value === "") onUpdateRetention(t.id, "");
                  else if (e.target.value === "never") onUpdateRetention(t.id, "-1");
                  else if (e.target.value === "custom") onUpdateRetention(t.id, "30");
                }}
                style={{ display: "inline-block", width: "auto", marginRight: 6 }}
              >
                <option value="">Use default</option>
                <option value="custom">Custom days...</option>
                <option value="never">Never archive</option>
              </select>
              {t.retentionDays !== null && t.retentionDays !== -1 && (
                <input
                  type="number"
                  key={`${t.id}-retention-${t.retentionDays}`}
                  style={{ width: 80, display: "inline-block" }}
                  defaultValue={t.retentionDays}
                  onBlur={(e) => onUpdateRetention(t.id, e.target.value)}
                />
              )}
            </td>
            <td>
              <button type="button" className="icon-button danger" onClick={() => onRemove(t.id)} title="Delete" aria-label="Delete">
                <TrashIcon />
              </button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function FormatScoresTable({
  profileId,
  scores,
  onSaveScore,
}: {
  profileId: number | "";
  scores: FormatScore[];
  onSaveScore: (id: number, score: number) => void;
}) {
  const { sortRows, sortableHeader } = useSortableTable<FormatScore, "format" | "score">("format");
  const sorted = sortRows(scores, (a, b, key) => (key === "format" ? a.name.localeCompare(b.name) : a.score - b.score));
  return (
    <table>
      <thead>
        <tr>
          {sortableHeader("format", "Format")}
          {sortableHeader("score", "Score")}
        </tr>
      </thead>
      <tbody>
        {sorted.map((f) => (
          <tr key={f.id}>
            <td>{f.name}</td>
            <td>
              {/* Keyed on the profile and the loaded score: every profile lists the same format ids, so
                  an input keyed only on the id would keep showing (and re-save) the previous profile's value. */}
              <input
                key={`${profileId}-${f.id}-${f.score}`}
                type="number"
                defaultValue={f.score}
                style={{ width: 80 }}
                onBlur={(e) => {
                  const score = Number(e.target.value);
                  if (score !== f.score) onSaveScore(f.id, score);
                }}
              />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function ImportExclusionsTable({
  exclusions,
  mediaTypes,
  onRemove,
}: {
  exclusions: ImportExclusion[];
  mediaTypes: MediaTypeInfo[];
  onRemove: (id: number) => void;
}) {
  const { sortRows, sortableHeader } = useSortableTable<ImportExclusion, "title" | "type" | "reason">("title");
  const typeLabel = (t: MediaType) => mediaTypes.find((mt) => mt.key === t)?.label ?? t;
  const sorted = sortRows(exclusions, (a, b, key) => {
    if (key === "title") return a.title.localeCompare(b.title);
    if (key === "type") return typeLabel(a.type).localeCompare(typeLabel(b.type));
    return (a.reason ?? "").localeCompare(b.reason ?? "");
  });
  return (
    <table>
      <thead>
        <tr>
          {sortableHeader("title", "Title")}
          {sortableHeader("type", "Type")}
          {sortableHeader("reason", "Reason")}
          <th></th>
        </tr>
      </thead>
      <tbody>
        {sorted.map((ex) => (
          <tr key={ex.id}>
            <td>
              {ex.title}
              {ex.year ? ` (${ex.year})` : ""}
            </td>
            <td>{typeLabel(ex.type)}</td>
            <td>{ex.reason ?? "-"}</td>
            <td>
              <button type="button" className="icon-button danger" onClick={() => onRemove(ex.id)} title="Remove" aria-label="Remove">
                <TrashIcon />
              </button>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

type TrashSyncApp = "radarr" | "sonarr";

interface TrashSyncOutcome {
  app: TrashSyncApp;
  finishedAt: string;
  added: number;
  updated: number;
  unsupported: string[];
  partiallyUnsupported: { name: string; skipped: string[] }[];
  failed: { name: string; error: string }[];
  staleStored: string[];
  error: string | null;
}

type TrashSyncStatus = Record<TrashSyncApp, TrashSyncOutcome | null> & { running?: Partial<Record<TrashSyncApp, boolean>> };

const TRASH_SYNC_POLL_MS = 3000;
const TRASH_SYNC_MAX_POLLS = 60;
/** A name list longer than this starts collapsed. */
const TRASH_SYNC_LIST_OPEN_MAX = 5;

function TrashSyncNameList({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  if (count === 0) return null;
  return (
    <details open={count <= TRASH_SYNC_LIST_OPEN_MAX} style={{ marginTop: 4 }}>
      <summary style={{ cursor: "pointer" }}>
        {title} ({count})
      </summary>
      <ul style={{ margin: "4px 0 0", paddingLeft: 20, maxHeight: 220, overflowY: "auto" }}>{children}</ul>
    </details>
  );
}

function TrashSyncResultSummary({ label, result }: { label: string; result: TrashSyncOutcome | null }) {
  if (!result) {
    return <p style={{ color: "var(--muted)", fontSize: "0.85rem", margin: "8px 0 0" }}>{label}: not synced yet.</p>;
  }
  const counted = result.added + result.updated + result.unsupported.length + result.failed.length;
  return (
    <div style={{ fontSize: "0.85rem", marginTop: 8 }}>
      <div>
        <strong>{label}</strong> — last synced {formatDateTime(result.finishedAt)}
      </div>
      {(!result.error || counted > 0) && (
        <div style={{ color: "var(--muted)" }}>
          {result.added} added · {result.updated} updated · {result.unsupported.length} unsupported ·{" "}
          {result.partiallyUnsupported.length} partially unsupported · {result.failed.length} failed
        </div>
      )}
      {result.error && <div style={{ color: "var(--danger)" }}>{result.error}</div>}
      <TrashSyncNameList title="Failed (not synced)" count={result.failed.length}>
        {result.failed.map((f, i) => (
          <li key={i}>
            <strong>{f.name}</strong>: {f.error}
          </li>
        ))}
      </TrashSyncNameList>
      <TrashSyncNameList title="Unsupported (none of their conditions translate, not synced)" count={result.unsupported.length}>
        {result.unsupported.map((name, i) => (
          <li key={i}>{name}</li>
        ))}
      </TrashSyncNameList>
      <TrashSyncNameList title="Partially unsupported (not synced: these condition types can't be matched)" count={result.partiallyUnsupported.length}>
        {result.partiallyUnsupported.map((p, i) => (
          <li key={i}>
            {p.name}: {p.skipped.join(", ")}
          </li>
        ))}
      </TrashSyncNameList>
      <TrashSyncNameList title="Stored copy cannot match (a pattern does not compile here; left as it is, edit or delete it)" count={result.staleStored.length}>
        {result.staleStored.map((name, i) => (
          <li key={i}>{name}</li>
        ))}
      </TrashSyncNameList>
    </div>
  );
}

interface SubtitleProvider {
  id: number;
  name: string;
  type: string;
  languages: string;
  enabled: 0 | 1;
}

/** MusicBrainz/Open Library/Deezer/TVmaze need no key so aren't listed here — Add Media can
 * always fall back to them regardless of what's configured on this page. */
const METADATA_PROVIDERS: SettingsProviderDef[] = [
  {
    key: "tmdb",
    label: "TMDB",
    description: "Movies & TV series",
    fields: [{ key: "tmdbApiKey", label: "API key", placeholder: "themoviedb.org/settings/api" }],
    isConfigured: (s) => !!s.tmdbApiKey,
  },
  {
    key: "omdb",
    label: "OMDb",
    description: "Movies",
    fields: [{ key: "omdbApiKey", label: "API key", placeholder: "omdbapi.com/apikey.aspx" }],
    isConfigured: (s) => !!s.omdbApiKey,
  },
  {
    key: "tvdb",
    label: "TVDB",
    description: "Series",
    fields: [{ key: "tvdbApiKey", label: "API key", placeholder: "thetvdb.com/api-information" }],
    isConfigured: (s) => !!s.tvdbApiKey,
  },
  {
    key: "trakt",
    label: "Trakt",
    description: "Movies & TV series",
    fields: [{ key: "traktClientId", label: "Client ID", placeholder: "trakt.tv/oauth/applications" }],
    isConfigured: (s) => !!s.traktClientId,
  },
  {
    key: "discogs",
    label: "Discogs",
    description: "Artists",
    fields: [{ key: "discogsToken", label: "Personal access token", placeholder: "discogs.com/settings/developers" }],
    isConfigured: (s) => !!s.discogsToken,
  },
  {
    key: "googleBooks",
    label: "Google Books",
    description: "Authors, optional — works without one at low volume",
    fields: [{ key: "googleBooksApiKey", label: "API key" }],
    isConfigured: (s) => !!s.googleBooksApiKey,
  },
  {
    key: "hardcover",
    label: "Hardcover",
    description: "Authors, alternative to Open Library/Google Books",
    fields: [{ key: "hardcoverApiToken", label: "API token", placeholder: "hardcover.app/account/api" }],
    isConfigured: (s) => !!s.hardcoverApiToken,
  },
  {
    key: "lastfm",
    label: "Last.fm",
    description: "Artists",
    fields: [{ key: "lastfmApiKey", label: "API key", placeholder: "last.fm/api/account/create" }],
    isConfigured: (s) => !!s.lastfmApiKey,
  },
  {
    key: "fanart",
    label: "Fanart.tv",
    description: "Artwork — not a search provider, powers a media item's own \"Artwork\" picker for extra posters/backgrounds",
    fields: [{ key: "fanartApiKey", label: "API key", placeholder: "fanart.tv/get-an-api-key" }],
    isConfigured: (s) => !!s.fanartApiKey,
  },
  {
    key: "comicvine",
    label: "Comic Vine",
    description: "Comics",
    fields: [{ key: "comicVineApiKey", label: "API key", placeholder: "comicvine.gamespot.com/api/" }],
    isConfigured: (s) => !!s.comicVineApiKey,
  },
  {
    key: "rawg",
    label: "RAWG",
    description: "ROMs",
    fields: [{ key: "rawgApiKey", label: "API key", placeholder: "rawg.io/apidocs" }],
    isConfigured: (s) => !!s.rawgApiKey,
  },
  {
    key: "igdb",
    label: "IGDB",
    description: "ROMs, alternative to RAWG",
    fields: [
      { key: "igdbClientId", label: "Client ID", placeholder: "dev.twitch.tv/console/apps (IGDB uses Twitch auth)" },
      { key: "igdbClientSecret", label: "Client Secret" },
    ],
    isConfigured: (s) => !!s.igdbClientId && !!s.igdbClientSecret,
  },
  {
    key: "screenscraper",
    label: "ScreenScraper",
    description: "ROMs, retro/emulation-focused — better older-system coverage than RAWG/IGDB",
    fields: [
      { key: "screenscraperDevId", label: "Dev ID", placeholder: "screenscraper.fr — register a dev account for these" },
      { key: "screenscraperDevPassword", label: "Dev Password" },
      { key: "screenscraperUserId", label: "Your account username (optional, raises rate limits)" },
      { key: "screenscraperUserPassword", label: "Your account password (optional)" },
    ],
    isConfigured: (s) => !!s.screenscraperDevId && !!s.screenscraperDevPassword,
  },
  {
    key: "thegamesdb",
    label: "TheGamesDB",
    description: "ROMs, retro/emulation-focused",
    fields: [{ key: "theGamesDbApiKey", label: "API key", placeholder: "forums.thegamesdb.net — request an API key" }],
    isConfigured: (s) => !!s.theGamesDbApiKey,
  },
  {
    key: "youtube",
    label: "YouTube Data API",
    description: "Online videos",
    fields: [{ key: "youtubeApiKey", label: "API key", placeholder: "console.cloud.google.com — enable YouTube Data API v3" }],
    isConfigured: (s) => !!s.youtubeApiKey,
  },
  {
    key: "vimeo",
    label: "Vimeo",
    description: "Online videos, alternative to YouTube",
    fields: [{ key: "vimeoAccessToken", label: "Access token", placeholder: "developer.vimeo.com/apps — create an app, generate a personal access token" }],
    isConfigured: (s) => !!s.vimeoAccessToken,
  },
  {
    key: "theporndb",
    label: "ThePornDB",
    description: "Adult",
    fields: [{ key: "thePornDbApiKey", label: "API key", placeholder: "theporndb.net/dashboard/api-keys" }],
    isConfigured: (s) => !!s.thePornDbApiKey,
  },
];

/** Positions of the commas that separate regex patterns in a custom-format condition line. A comma
 * that is escaped (`\,`), inside a [...] class, inside (...) or part of a {m,n} quantifier belongs
 * to the regex itself — splitting there turned e.g. `\bS\d{1,2}\b` into two broken patterns. */
function topLevelCommaIndexes(text: string): number[] {
  const indexes: number[] = [];
  let depth = 0;
  let inClass = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
      continue;
    }
    if (c === "[") inClass = true;
    else if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === "{") {
      const quantifier = /^\{\d*,\d*\}/.exec(text.slice(i));
      if (quantifier) i += quantifier[0].length - 1;
    } else if (c === "," && depth === 0) indexes.push(i);
  }
  return indexes;
}

function splitPatternList(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (const i of topLevelCommaIndexes(text)) {
    parts.push(text.slice(start, i));
    start = i + 1;
  }
  parts.push(text.slice(start));
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** Inverse of splitPatternList: a pattern's own top-level comma is written as `\,` (the same regex
 * in non-unicode mode), so rendering then re-parsing a format never changes its patterns. */
function joinPatternList(patterns: string[]): string {
  return patterns
    .map((p) =>
      topLevelCommaIndexes(p)
        .reverse()
        .reduce((out, i) => `${out.slice(0, i)}\\${out.slice(i)}`, p)
    )
    .join(", ");
}

/** Release-profile Must (Not) Contain list: plain terms split on every comma, but a `/regex/flags`
 * term keeps its own commas (e.g. `/\d{2,3}p/i`). */
function splitTermList(text: string): string[] {
  const terms: string[] = [];
  let rest = text.trim();
  while (rest) {
    const regexTerm = /^\/(?:\\.|[^\\])*?\/[a-zA-Z]*(?=\s*(?:,|$))/.exec(rest);
    const comma = rest.indexOf(",");
    const term = regexTerm ? regexTerm[0] : comma === -1 ? rest : rest.slice(0, comma);
    if (term.trim()) terms.push(term.trim());
    rest = rest.slice(term.length).replace(/^\s*,/, "").trim();
  }
  return terms;
}

/** Release-profile Preferred line `term: score`. The score is split off at the LAST colon, and only
 * when it is numeric — a regex term such as `/(?:x265|hevc)/i` has colons of its own. */
function parsePreferredLine(line: string): { term: string; score: number } {
  const m = /^(.*):\s*([-+]?\d+(?:\.\d+)?)?\s*$/.exec(line);
  if (!m) return { term: line.trim(), score: 0 };
  return { term: m[1].trim(), score: m[2] ? Number(m[2]) : 0 };
}

export default function Settings() {
  const mediaTypes = useMediaTypes();
  const [rootFolders, setRootFolders] = useState<RootFolder[]>([]);
  const [profiles, setProfiles] = useState<QualityProfile[]>([]);
  const [metadataProfiles, setMetadataProfiles] = useState<MetadataProfile[]>([]);
  const [providers, setProviders] = useState<SubtitleProvider[]>([]);
  const [tags, setTags] = useState<Tag[]>([]);
  const { startJob } = useBackgroundJobs();
  const [settings, setSettings] = useState<Record<string, string>>({});
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const templateInputRef = useRef<HTMLInputElement>(null);
  const [totpSetup, setTotpSetup] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [totpCode, setTotpCode] = useState("");
  const [totpDisableCode, setTotpDisableCode] = useState("");
  const [tab, setTab] = useState("general");
  const [opdsUrl, setOpdsUrl] = useState<string | null>(null);

  const [folderPath, setFolderPath] = useState("");
  const [folderReadOnly, setFolderReadOnly] = useState(false);
  const [showFolderPicker, setShowFolderPicker] = useState(false);
  const [namingModalType, setNamingModalType] = useState<MediaType | null>(null);
  const [folderType, setFolderType] = useState<MediaType>("movie");

  const [metadataProviders, setMetadataProviders] = useState<Record<MediaType, string[]>>({
    movie: ["tmdb"],
    series: ["tmdb"],
    artist: ["musicbrainz"],
    author: ["openlibrary"],
  });
  const [defaultMetadataProviders, setDefaultMetadataProviders] = useState<Partial<Record<MediaType, string | null>>>({});
  const [qualities, setQualities] = useState<Quality[]>([]);
  const [profileName, setProfileName] = useState("");
  const [profileCutoff, setProfileCutoff] = useState("WEBDL-1080p");
  const [profileQualities, setProfileQualities] = useState<Set<string>>(new Set());

  const [subType, setSubType] = useState<"opensubtitles" | "custom">("opensubtitles");
  const [subName, setSubName] = useState("OpenSubtitles");
  const [subApiKey, setSubApiKey] = useState("");
  const [subLanguages, setSubLanguages] = useState("eng");
  const [subSearchUrlTemplate, setSubSearchUrlTemplate] = useState("");
  const [subResultsPath, setSubResultsPath] = useState("");
  const [subDownloadUrlField, setSubDownloadUrlField] = useState("downloadUrl");
  const [subLanguageField, setSubLanguageField] = useState("language");
  const [subReleaseField, setSubReleaseField] = useState("release");
  const [subHearingImpaired, setSubHearingImpaired] = useState("");
  const [subForeignPartsOnly, setSubForeignPartsOnly] = useState("");

  const [tagName, setTagName] = useState("");

  const [blocklist, setBlocklist] = useState<BlocklistEntry[]>([]);
  const [blocklistTotal, setBlocklistTotal] = useState(0);
  const [exclusions, setExclusions] = useState<ImportExclusion[]>([]);
  const [webhookUrl, setWebhookUrl] = useState<string | null>(null);
  const [overseerrWebhookUrl, setOverseerrWebhookUrl] = useState<string | null>(null);
  const [registeringDiscordCommand, setRegisteringDiscordCommand] = useState(false);
  const [plexAuthUrl, setPlexAuthUrl] = useState<string | null>(null);
  const [plexSigningIn, setPlexSigningIn] = useState(false);
  const [plexSignInStatus, setPlexSignInStatus] = useState<"waiting" | "claimed" | null>(null);
  const [mediaServerTesting, setMediaServerTesting] = useState(false);
  const [mediaServerTestResult, setMediaServerTestResult] = useState<{ ok: boolean; error?: string; fileCount?: number } | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [customFormats, setCustomFormats] = useState<CustomFormat[]>([]);
  const [formatName, setFormatName] = useState("");
  const [formatPatterns, setFormatPatterns] = useState("");
  const [formatMediaTypes, setFormatMediaTypes] = useState<Set<MediaType>>(new Set());
  const [trashJson, setTrashJson] = useState("");
  const [trashError, setTrashError] = useState<string | null>(null);
  const [trashSyncing, setTrashSyncing] = useState<TrashSyncApp | null>(null);
  const [trashSyncStatus, setTrashSyncStatus] = useState<TrashSyncStatus>({ radarr: null, sonarr: null });
  const [trashProfileApp, setTrashProfileApp] = useState<TrashSyncApp>("radarr");
  const [trashProfiles, setTrashProfiles] = useState<{ file: string; name: string; description: string | null; scoreSet: string }[] | null>(null);
  const [trashProfileBusy, setTrashProfileBusy] = useState<string | null>(null);
  const [starrFormatApp, setStarrFormatApp] = useState<"radarr" | "sonarr" | "whisparr">("radarr");
  const [starrFormatUrl, setStarrFormatUrl] = useState("");
  const [starrFormatApiKey, setStarrFormatApiKey] = useState("");
  const [starrFormatPreview, setStarrFormatPreview] = useState<{ sourceId: number; name: string; translatable: boolean; skipped: string[] }[] | null>(null);
  // Source ids are per-instance, so an import must go to the instance the preview came from, not to
  // whatever URL/key is typed into the form by then.
  const [starrFormatSource, setStarrFormatSource] = useState<{ url: string; apiKey: string; app: "radarr" | "sonarr" | "whisparr" } | null>(null);
  const [starrFormatSelected, setStarrFormatSelected] = useState<Set<number>>(new Set());
  const [starrFormatBusy, setStarrFormatBusy] = useState(false);
  const [starrFormatError, setStarrFormatError] = useState<string | null>(null);
  const [starrProfileApp, setStarrProfileApp] = useState<"radarr" | "sonarr" | "whisparr">("radarr");
  const [starrProfileUrl, setStarrProfileUrl] = useState("");
  const [starrProfileApiKey, setStarrProfileApiKey] = useState("");
  const [starrProfilePreview, setStarrProfilePreview] = useState<StarrQualityProfilePreview[] | null>(null);
  const [starrProfileSource, setStarrProfileSource] = useState<{ url: string; apiKey: string; app: "radarr" | "sonarr" | "whisparr" } | null>(null);
  const [starrProfileSelected, setStarrProfileSelected] = useState<Set<number>>(new Set());
  const [starrProfileBusy, setStarrProfileBusy] = useState(false);
  const [starrProfileError, setStarrProfileError] = useState<string | null>(null);
  const [testReleaseTitle, setTestReleaseTitle] = useState("");
  const [testReleaseSizeMb, setTestReleaseSizeMb] = useState("");
  const [testQualityProfileId, setTestQualityProfileId] = useState("");
  const [testingFormat, setTestingFormat] = useState(false);
  const [testResult, setTestResult] = useState<{
    totalScore: number;
    matches: { id: number; name: string; score: number }[];
    rejected?: boolean;
    rejectReason?: string;
    parsed?: {
      seasonNumber: number | null;
      episodeNumbers: number[] | null;
      isFullSeason: boolean;
      episodeRange?: [number, number] | null;
      year: number | null;
      quality: string;
      source: string | null;
      resolution: string | null;
      flags: string[];
      languages: string[];
      releaseGroup: string | null;
      airDate: string | null;
    };
  } | null>(
    null
  );
  const [scoreProfileId, setScoreProfileId] = useState<number | "">("");
  const [formatScores, setFormatScores] = useState<FormatScore[]>([]);
  const [delayProfiles, setDelayProfiles] = useState<DelayProfile[]>([]);
  const [newDelayProfileTagId, setNewDelayProfileTagId] = useState<string>("");
  const [releaseProfiles, setReleaseProfiles] = useState<ReleaseProfile[]>([]);
  const [newReleaseProfileName, setNewReleaseProfileName] = useState("");
  const [indexers, setIndexers] = useState<Indexer[]>([]);

  function load() {
    api.get<RootFolder[]>("/root-folders").then(setRootFolders);
    api.get<Indexer[]>("/indexers").then(setIndexers);
    api.get<QualityProfile[]>("/quality-profiles").then((p) => {
      setProfiles(p);
      // A selected profile that was just deleted must not linger: the select would show another
      // profile's name while scores/tests still target the deleted id.
      setScoreProfileId((cur) => (cur !== "" && p.some((x) => x.id === cur) ? cur : (p[0]?.id ?? "")));
      setTestQualityProfileId((cur) => (cur === "" || p.some((x) => String(x.id) === cur) ? cur : ""));
    });
    api.get<SubtitleProvider[]>("/subtitles/providers").then(setProviders);
    api.get<Tag[]>("/tags").then(setTags);
    api.get<MetadataProfile[]>("/metadata-profiles").then(setMetadataProfiles).catch(() => {});
    api.get<CustomFormat[]>("/custom-formats").then(setCustomFormats);
    api.get<TrashSyncStatus>("/custom-formats/trash-sync/status").then(setTrashSyncStatus);
    // /blocklist now returns a paginated { items, total } page instead of a bare array (see
    // Blocklist.tsx's own dedicated, paginated page) — this Settings tile shows the newest max-size
    // page plus the real total, and links to that page for anything beyond it.
    api.get<{ items: BlocklistEntry[]; total: number }>("/blocklist?limit=500").then((r) => {
      setBlocklist(r.items);
      setBlocklistTotal(Number(r.total) || r.items.length);
    });
    api.get<ImportExclusion[]>("/import-exclusions").then(setExclusions);
    api.get<Quality[]>("/qualities").then((q) => {
      setQualities(q);
      setProfileQualities((prev) => (prev.size === 0 ? new Set(q.map((x) => x.name)) : prev));
    });
    api.get<Record<string, string>>("/settings").then(setSettings);
    api.get<Record<MediaType, string[]>>("/metadata/providers").then(setMetadataProviders);
    api.get<Record<MediaType, string | null>>("/metadata/default-providers").then(setDefaultMetadataProviders);
    api.get<DelayProfile[]>("/delay-profiles").then(setDelayProfiles);
    api.get<ReleaseProfile[]>("/release-profiles").then(setReleaseProfiles);
  }
  useEffect(load, []);

  async function addDelayProfile() {
    await api.post("/delay-profiles", { tagId: newDelayProfileTagId === "" ? null : Number(newDelayProfileTagId) });
    setNewDelayProfileTagId("");
    load();
  }

  async function updateDelayProfile(id: number, patch: Partial<DelayProfile>) {
    await api.patch(`/delay-profiles/${id}`, patch);
    load();
  }

  async function removeDelayProfile(id: number) {
    const tagId = delayProfiles.find((d) => d.id === id)?.tagId;
    const which = tagId == null ? "the default delay profile" : `the delay profile for the tag "${tags.find((t) => t.id === tagId)?.name ?? "unknown tag"}"`;
    if (!(await confirmDialog({ title: "Delete delay profile", message: `Delete ${which}?`, danger: true }))) return;
    try {
      await api.del(`/delay-profiles/${id}`);
    } catch (err) {
      notify.error((err as Error).message);
      return;
    }
    load();
  }

  async function addReleaseProfile() {
    if (!newReleaseProfileName.trim()) return;
    await api.post("/release-profiles", { name: newReleaseProfileName.trim() });
    setNewReleaseProfileName("");
    load();
  }

  async function updateReleaseProfile(id: number, patch: Partial<ReleaseProfile>) {
    await api.patch(`/release-profiles/${id}`, patch);
    load();
  }

  async function removeReleaseProfile(id: number) {
    const name = releaseProfiles.find((rp) => rp.id === id)?.name ?? "";
    if (!(await confirmDialog({ title: "Delete release profile", message: `Delete the release profile "${name}"?`, danger: true }))) return;
    try {
      await api.del(`/release-profiles/${id}`);
    } catch (err) {
      notify.error((err as Error).message);
      return;
    }
    load();
  }

  /** Applied locally before the PATCH so a second checkbox click, made before the save + reload
   * round-trip finishes, builds its full array on top of the first click instead of dropping it. */
  function patchReleaseProfileOptimistically(id: number, patch: Partial<ReleaseProfile>) {
    setReleaseProfiles((prev) => prev.map((x) => (x.id === id ? { ...x, ...patch } : x)));
    updateReleaseProfile(id, patch).catch((e) => {
      notify.error((e as Error).message);
      load();
    });
  }

  function toggleReleaseProfileIndexer(rp: ReleaseProfile, indexerId: number) {
    const next = rp.indexerIds.includes(indexerId) ? rp.indexerIds.filter((id) => id !== indexerId) : [...rp.indexerIds, indexerId];
    patchReleaseProfileOptimistically(rp.id, { indexerIds: next });
  }

  function toggleReleaseProfileTag(rp: ReleaseProfile, tagId: number) {
    const next = rp.tagIds.includes(tagId) ? rp.tagIds.filter((id) => id !== tagId) : [...rp.tagIds, tagId];
    patchReleaseProfileOptimistically(rp.id, { tagIds: next });
  }

  async function saveQualitySize(id: number, field: "minSizeMb" | "maxSizeMb" | "preferredSizeMb", value: string) {
    await api.patch(`/qualities/${id}`, { [field]: value === "" ? null : Number(value) });
    load();
  }

  async function moveQuality(index: number, direction: -1 | 1) {
    const target = index + direction;
    if (target < 0 || target >= qualities.length) return;
    const reordered = [...qualities];
    [reordered[index], reordered[target]] = [reordered[target], reordered[index]];
    await api.post("/qualities/reorder", { orderedIds: reordered.map((q) => q.id) });
    load();
  }

  async function removeQuality(id: number) {
    const name = qualities.find((q) => q.id === id)?.name ?? "";
    if (!(await confirmDialog({ title: "Delete quality", message: `Delete the quality "${name}"?`, danger: true }))) return;
    try {
      await api.del(`/qualities/${id}`);
    } catch (err) {
      notify.error((err as Error).message);
      return;
    }
    load();
  }

  function toggleProfileQuality(name: string) {
    setProfileQualities((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  // Guards against rapidly switching the quality-profile dropdown letting an older profile's
  // scores resolve after a newer selection and briefly show under the wrong profile's name.
  const formatScoresRequestRef = useRef(0);
  useEffect(() => {
    if (scoreProfileId === "") return;
    const requestId = ++formatScoresRequestRef.current;
    api.get<FormatScore[]>(`/custom-formats/scores/${scoreProfileId}`).then((scores) => {
      if (formatScoresRequestRef.current === requestId) setFormatScores(scores);
    });
  }, [scoreProfileId, customFormats]);

  /**
   * One condition group per line: comma-separated patterns are OR'd within the group (only
   * top-level commas separate regex patterns — see splitPatternList); a line
   * starting with "NOT " negates the group. Special prefixes switch the condition type:
   *   SIZE: min-max        release size in MB (either bound optional, e.g. "SIZE: 2000-")
   *   LANG: french, multi  any of these detected language tags
   *   GROUP: RARBG, EVO    regex against the parsed release-group tag
   *   INDEXERFLAG: freeleech, halfleech   Torznab's freeleech/halfleech status
   *   EDITION: directors cut, criterion   regex against the parsed free-text edition phrase
   *   QUALITYMODIFIER: regional, screener, rawhd, brdisk
   *   RELEASETYPE: single, multi, seasonPack
   * Anything else is a title regex condition. All lines/groups are AND'd together. E.g.:
   *   REMUX, BluRay
   *   NOT x265
   *   SIZE: 4000-15000
   *   NOT LANG: french
   * means "(REMUX or BluRay) and not x265 and 4000-15000 MB and not French".
   */
  function parseConditionGroups(text: string) {
    return text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const negate = /^NOT\s+/i.test(line);
        const rest = negate ? line.replace(/^NOT\s+/i, "") : line;

        const sizeMatch = rest.match(/^SIZE:\s*(\d+)?\s*-\s*(\d+)?$/i);
        if (sizeMatch) {
          const minMb = sizeMatch[1] ? Number(sizeMatch[1]) : null;
          const maxMb = sizeMatch[2] ? Number(sizeMatch[2]) : null;
          return { type: "size" as const, minMb, maxMb, negate };
        }

        const langMatch = rest.match(/^LANG:\s*(.+)$/i);
        if (langMatch) {
          const languages = langMatch[1].split(",").map((l) => l.trim().toLowerCase()).filter(Boolean);
          return { type: "language" as const, languages, negate };
        }

        const groupMatch = rest.match(/^GROUP:\s*(.+)$/i);
        if (groupMatch) {
          const patterns = splitPatternList(groupMatch[1]);
          return { type: "releaseGroup" as const, patterns, negate };
        }

        const sourceMatch = rest.match(/^SOURCE:\s*(.+)$/i);
        if (sourceMatch) {
          const sources = sourceMatch[1].split(",").map((s) => s.trim()).filter(Boolean);
          return { type: "source" as const, sources, negate };
        }

        const resolutionMatch = rest.match(/^RESOLUTION:\s*(.+)$/i);
        if (resolutionMatch) {
          const resolutions = resolutionMatch[1].split(",").map((r) => r.trim().toLowerCase()).filter(Boolean);
          return { type: "resolution" as const, resolutions, negate };
        }

        const yearMatch = rest.match(/^YEAR:\s*(\d+)?\s*-\s*(\d+)?$/i);
        if (yearMatch) {
          const minYear = yearMatch[1] ? Number(yearMatch[1]) : null;
          const maxYear = yearMatch[2] ? Number(yearMatch[2]) : null;
          return { type: "year" as const, minYear, maxYear, negate };
        }

        const flagsMatch = rest.match(/^FLAGS:\s*(.+)$/i);
        if (flagsMatch) {
          const flags = flagsMatch[1].split(",").map((f) => f.trim().toLowerCase()).filter(Boolean);
          return { type: "releaseFlags" as const, flags, negate };
        }

        const indexerFlagMatch = rest.match(/^INDEXERFLAG:\s*(.+)$/i);
        if (indexerFlagMatch) {
          const indexerFlags = indexerFlagMatch[1].split(",").map((f) => f.trim().toLowerCase()).filter(Boolean);
          return { type: "indexerFlag" as const, indexerFlags, negate };
        }

        const editionMatch = rest.match(/^EDITION:\s*(.+)$/i);
        if (editionMatch) {
          const patterns = splitPatternList(editionMatch[1]);
          return { type: "edition" as const, patterns, negate };
        }

        const qualityModifierMatch = rest.match(/^QUALITYMODIFIER:\s*(.+)$/i);
        if (qualityModifierMatch) {
          const qualityModifiers = qualityModifierMatch[1].split(",").map((f) => f.trim().toLowerCase()).filter(Boolean);
          return { type: "qualityModifier" as const, qualityModifiers, negate };
        }

        const releaseTypeMatch = rest.match(/^RELEASETYPE:\s*(.+)$/i);
        if (releaseTypeMatch) {
          const releaseTypes = releaseTypeMatch[1].split(",").map((t) => t.trim()).filter(Boolean);
          return { type: "releaseType" as const, releaseTypes, negate };
        }

        const patterns = splitPatternList(rest);
        return { type: "title" as const, patterns, negate };
      })
      .filter((g) => {
        if (g.type === "size") return g.minMb != null || g.maxMb != null;
        if (g.type === "year") return g.minYear != null || g.maxYear != null;
        if (g.type === "language") return g.languages.length > 0;
        if (g.type === "source") return g.sources.length > 0;
        if (g.type === "resolution") return g.resolutions.length > 0;
        if (g.type === "releaseFlags") return g.flags.length > 0;
        if (g.type === "indexerFlag") return g.indexerFlags.length > 0;
        if (g.type === "edition") return g.patterns.length > 0;
        if (g.type === "qualityModifier") return g.qualityModifiers.length > 0;
        if (g.type === "releaseType") return g.releaseTypes.length > 0;
        return g.patterns.length > 0;
      });
  }

  /** Inverse of parseConditionGroups — renders a format's stored conditionGroups back into the
   * same "SIZE: 4000-15000" DSL text the Add form's textarea and its placeholder/example already
   * document, so an existing format's conditions can be edited as text and re-parsed on save
   * rather than needing a whole structured per-condition-type editor. */
  function conditionGroupsToText(groups: CustomFormat["conditionGroups"]): string {
    return groups
      .map((g) => {
        const prefix = g.negate ? "NOT " : "";
        if (g.type === "size") return `${prefix}SIZE: ${g.minMb ?? ""}-${g.maxMb ?? ""}`;
        if (g.type === "year") return `${prefix}YEAR: ${g.minYear ?? ""}-${g.maxYear ?? ""}`;
        if (g.type === "language") return `${prefix}LANG: ${(g.languages ?? []).join(", ")}`;
        if (g.type === "releaseGroup") return `${prefix}GROUP: ${joinPatternList(g.patterns ?? [])}`;
        if (g.type === "source") return `${prefix}SOURCE: ${(g.sources ?? []).join(", ")}`;
        if (g.type === "resolution") return `${prefix}RESOLUTION: ${(g.resolutions ?? []).join(", ")}`;
        if (g.type === "releaseFlags") return `${prefix}FLAGS: ${(g.flags ?? []).join(", ")}`;
        if (g.type === "indexerFlag") return `${prefix}INDEXERFLAG: ${(g.indexerFlags ?? []).join(", ")}`;
        if (g.type === "edition") return `${prefix}EDITION: ${joinPatternList(g.patterns ?? [])}`;
        if (g.type === "qualityModifier") return `${prefix}QUALITYMODIFIER: ${(g.qualityModifiers ?? []).join(", ")}`;
        if (g.type === "releaseType") return `${prefix}RELEASETYPE: ${(g.releaseTypes ?? []).join(", ")}`;
        return `${prefix}${joinPatternList(g.patterns ?? [])}`;
      })
      .join("\n");
  }

  async function saveCustomFormatName(id: number, name: string) {
    if (!name.trim()) return;
    await api.patch(`/custom-formats/${id}`, { name: name.trim() });
    load();
  }

  async function saveCustomFormatConditions(id: number, text: string) {
    const conditionGroups = parseConditionGroups(text);
    if (conditionGroups.length === 0) return;
    await api.patch(`/custom-formats/${id}`, { conditionGroups });
    load();
  }

  async function addCustomFormat(e: FormEvent) {
    e.preventDefault();
    const conditionGroups = parseConditionGroups(formatPatterns);
    if (!formatName.trim() || conditionGroups.length === 0) return;
    await api.post("/custom-formats", {
      name: formatName.trim(),
      conditionGroups,
      mediaTypes: Array.from(formatMediaTypes),
    });
    setFormatName("");
    setFormatPatterns("");
    setFormatMediaTypes(new Set());
    load();
  }

  function toggleFormatMediaType(type: MediaType) {
    setFormatMediaTypes((prev) => {
      const next = new Set(prev);
      if (next.has(type)) next.delete(type);
      else next.add(type);
      return next;
    });
  }

  async function removeCustomFormat(id: number) {
    await api.del(`/custom-formats/${id}`);
    load();
  }

  async function saveCustomFormatMediaTypes(id: number, mediaTypes: MediaType[]) {
    // Local first, so a quick second checkbox click builds on this one instead of the pre-save list.
    setCustomFormats((prev) => prev.map((f) => (f.id === id ? { ...f, mediaTypes } : f)));
    try {
      await api.patch(`/custom-formats/${id}`, { mediaTypes });
    } catch (e) {
      notify.error((e as Error).message);
    }
    load();
  }

  async function importTrashFormat() {
    if (!trashJson.trim()) return;
    setTrashError(null);
    try {
      const result = await api.post<{ format: CustomFormat; skipped: string[] }>("/custom-formats/import-trash", {
        json: trashJson,
      });
      setTrashJson("");
      if (result.skipped.length > 0) {
        notify.info(`Imported "${result.format.name}" — skipped unsupported condition type(s): ${result.skipped.join(", ")}`);
      }
      load();
    } catch (e) {
      setTrashError((e as Error).message);
    }
  }

  /** The sync runs in the background on the server, so this polls its stored result until one
   * newer than the result from before the click shows up. */
  async function syncTrashFormats(app: TrashSyncApp) {
    const label = app === "radarr" ? "Radarr" : "Sonarr";
    setTrashSyncing(app);
    try {
      const before = (await api.get<TrashSyncStatus>("/custom-formats/trash-sync/status"))[app]?.finishedAt ?? null;
      await api.post("/custom-formats/trash-sync", { app });
      notify.info(
        `Syncing ${label} formats from TRaSH-Guides in the background — this can take a minute for 100+ formats. The result will show under the sync buttons when it finishes.`,
        7000
      );
      for (let attempt = 0; attempt < TRASH_SYNC_MAX_POLLS; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, TRASH_SYNC_POLL_MS));
        if (!mountedRef.current) return;
        const status = await api.get<TrashSyncStatus>("/custom-formats/trash-sync/status").catch(() => null);
        if (!status || !mountedRef.current) continue;
        setTrashSyncStatus(status);
        const latest = status[app];
        if (latest && latest.finishedAt !== before) {
          api.get<CustomFormat[]>("/custom-formats").then(setCustomFormats);
          if (latest.error) {
            notify.error(latest.error);
          } else {
            notify.success(
              `${label} sync finished: ${latest.added} added, ${latest.updated} updated, ${latest.unsupported.length} unsupported, ${latest.failed.length} failed.`
            );
          }
          return;
        }
      }
      notify.info(`The ${label} sync is still running — reload this page shortly to see its result under the sync buttons.`, 7000);
    } catch (e) {
      notify.error((e as Error).message);
    } finally {
      setTrashSyncing(null);
    }
  }

  async function loadTrashProfiles(app: TrashSyncApp) {
    setTrashProfileApp(app);
    setTrashProfileBusy("list");
    try {
      setTrashProfiles(await api.get(`/custom-formats/trash-profiles?app=${app}`));
    } catch (e) {
      setTrashProfiles(null);
      notify.error((e as Error).message);
    } finally {
      setTrashProfileBusy(null);
    }
  }

  async function importTrashProfile(file: string) {
    setTrashProfileBusy(file);
    try {
      const result = await api.post<{
        name: string;
        created: boolean;
        scoresApplied: number;
        missingFormats: string[];
        unscoredFormats: string[];
        unmappedQualities: string[];
        language: string | null;
        languageNamed: boolean;
        languageNote: string | null;
      }>("/custom-formats/trash-profiles/import", { app: trashProfileApp, file });
      const notes: string[] = [];
      if (result.languageNamed && result.language) notes.push(`the profile language is set to ${result.language}, as TRaSH asks`);
      if (result.languageNote) notes.push(result.languageNote);
      if (result.missingFormats.length > 0) notes.push(`${result.missingFormats.length} format(s) are not synced yet (${result.missingFormats.slice(0, 4).join(", ")}${result.missingFormats.length > 4 ? ", ..." : ""}); sync the formats, then import again`);
      if (result.unscoredFormats.length > 0) notes.push(`${result.unscoredFormats.length} synced format(s) have no TRaSH score stored; sync the formats again`);
      if (result.unmappedQualities.length > 0) notes.push(`no AoNarr tier for ${result.unmappedQualities.join(", ")}`);
      notify.success(
        `${result.created ? "Created" : "Updated"} the quality profile "${result.name}" with ${result.scoresApplied} format score(s).${notes.length ? " " + notes.join("; ") + "." : ""}`,
        notes.length ? 12000 : undefined
      );
      api.get<QualityProfile[]>("/quality-profiles").then(setProfiles).catch(() => {});
    } catch (e) {
      notify.error((e as Error).message);
    } finally {
      setTrashProfileBusy(null);
    }
  }

  async function fetchStarrFormatPreview() {
    if (!starrFormatUrl.trim() || !starrFormatApiKey.trim()) return;
    setStarrFormatBusy(true);
    setStarrFormatError(null);
    setStarrFormatPreview(null);
    try {
      const source = { url: starrFormatUrl.trim(), apiKey: starrFormatApiKey.trim(), app: starrFormatApp };
      const preview = await api.post<{ sourceId: number; name: string; translatable: boolean; skipped: string[] }[]>(
        "/starr-import/custom-formats/preview",
        source
      );
      setStarrFormatPreview(preview);
      setStarrFormatSource(source);
      setStarrFormatSelected(new Set(preview.filter((p) => p.translatable).map((p) => p.sourceId)));
    } catch (e) {
      setStarrFormatError((e as Error).message);
    } finally {
      setStarrFormatBusy(false);
    }
  }

  function toggleStarrFormatSelected(sourceId: number) {
    setStarrFormatSelected((prev) => {
      const next = new Set(prev);
      if (next.has(sourceId)) next.delete(sourceId);
      else next.add(sourceId);
      return next;
    });
  }

  async function importSelectedStarrFormats() {
    if (starrFormatSelected.size === 0 || !starrFormatSource) return;
    setStarrFormatBusy(true);
    setStarrFormatError(null);
    try {
      const result = await api.post<{ added: number; skipped: { name: string; reason: string }[] }>("/starr-import/custom-formats", {
        ...starrFormatSource,
        sourceIds: [...starrFormatSelected],
      });
      notify.info(
        result.skipped.length > 0
          ? `Imported ${result.added} format(s) — skipped: ${result.skipped.map((s) => s.name).join(", ")}`
          : `Imported ${result.added} format(s)`
      );
      setStarrFormatPreview(null);
      setStarrFormatSelected(new Set());
      load();
    } catch (e) {
      setStarrFormatError((e as Error).message);
    } finally {
      setStarrFormatBusy(false);
    }
  }

  async function fetchStarrProfilePreview() {
    if (!starrProfileUrl.trim() || !starrProfileApiKey.trim()) return;
    setStarrProfileBusy(true);
    setStarrProfileError(null);
    setStarrProfilePreview(null);
    try {
      const source = { url: starrProfileUrl.trim(), apiKey: starrProfileApiKey.trim(), app: starrProfileApp };
      const preview = await api.post<StarrQualityProfilePreview[]>("/starr-import/quality-profiles/preview", source);
      setStarrProfilePreview(preview);
      setStarrProfileSource(source);
      setStarrProfileSelected(new Set(preview.filter((p) => p.mappedQualities.length > 0 && p.cutoff).map((p) => p.sourceId)));
    } catch (e) {
      setStarrProfileError((e as Error).message);
    } finally {
      setStarrProfileBusy(false);
    }
  }

  function toggleStarrProfileSelected(sourceId: number) {
    setStarrProfileSelected((prev) => {
      const next = new Set(prev);
      if (next.has(sourceId)) next.delete(sourceId);
      else next.add(sourceId);
      return next;
    });
  }

  async function importSelectedStarrProfiles() {
    if (starrProfileSelected.size === 0 || !starrProfileSource) return;
    setStarrProfileBusy(true);
    setStarrProfileError(null);
    try {
      const result = await api.post<{ added: number; skipped: { name: string; reason: string }[] }>("/starr-import/quality-profiles", {
        ...starrProfileSource,
        sourceIds: [...starrProfileSelected],
      });
      notify.info(
        result.skipped.length > 0
          ? `Imported ${result.added} profile(s) — skipped: ${result.skipped.map((s) => s.name).join(", ")}`
          : `Imported ${result.added} profile(s)`
      );
      setStarrProfilePreview(null);
      setStarrProfileSelected(new Set());
      load();
    } catch (e) {
      setStarrProfileError((e as Error).message);
    } finally {
      setStarrProfileBusy(false);
    }
  }

  async function runCustomFormatTest() {
    if (!testReleaseTitle.trim()) return;
    setTestingFormat(true);
    try {
      const result = await api.post<{ totalScore: number; matches: { id: number; name: string; score: number }[] }>(
        "/custom-formats/test",
        {
          releaseTitle: testReleaseTitle.trim(),
          sizeMb: testReleaseSizeMb ? Number(testReleaseSizeMb) : null,
          qualityProfileId: testQualityProfileId ? Number(testQualityProfileId) : null,
        }
      );
      setTestResult(result);
    } catch (e) {
      notify.error((e as Error).message);
    } finally {
      setTestingFormat(false);
    }
  }

  async function removeBlocklistEntry(id: number) {
    await api.del(`/blocklist/${id}`);
    load();
  }

  async function clearBlocklist() {
    if (!(await confirmDialog({ title: "Clear blocklist", message: "Clear the entire blocklist? This can't be undone.", danger: true }))) return;
    await api.del("/blocklist");
    load();
  }

  async function removeExclusion(id: number) {
    const title = exclusions.find((x) => x.id === id)?.title ?? "";
    if (!(await confirmDialog({ title: "Remove import exclusion", message: `Remove the import exclusion for "${title}"?`, danger: true }))) return;
    try {
      await api.del(`/import-exclusions/${id}`);
    } catch (err) {
      notify.error((err as Error).message);
      return;
    }
    load();
  }

  async function testMediaServerConnection() {
    setMediaServerTesting(true);
    setMediaServerTestResult(null);
    try {
      const result = await api.post<{ ok: boolean; error?: string; fileCount?: number }>("/settings/media-server/test", {});
      setMediaServerTestResult(result);
    } catch (e) {
      setMediaServerTestResult({ ok: false, error: (e as Error).message });
    } finally {
      setMediaServerTesting(false);
    }
  }

  async function showWebhookUrl() {
    const result = await api.get<{ token: string }>("/settings/media-server-webhook-token");
    setWebhookUrl(absoluteUrl(`/api/webhooks/media-server?token=${result.token}`));
  }

  async function regenerateWebhookToken() {
    if (
      !(await confirmDialog({
        title: "Regenerate webhook URL",
        message: "Regenerate the webhook URL? Your media server's webhook config will need updating with the new URL.",
        danger: true,
      }))
    )
      return;
    const result = await api.post<{ token: string }>("/settings/media-server-webhook-token/regenerate", {});
    setWebhookUrl(absoluteUrl(`/api/webhooks/media-server?token=${result.token}`));
  }

  async function showOverseerrWebhookUrl() {
    const result = await api.get<{ token: string }>("/settings/overseerr-webhook-token");
    setOverseerrWebhookUrl(absoluteUrl(`/api/webhooks/overseerr?token=${result.token}`));
  }

  async function regenerateOverseerrWebhookToken() {
    if (
      !(await confirmDialog({
        title: "Regenerate webhook URL",
        message: "Regenerate the Overseerr/Jellyseerr webhook URL? Its webhook config will need updating with the new URL.",
        danger: true,
      }))
    )
      return;
    const result = await api.post<{ token: string }>("/settings/overseerr-webhook-token/regenerate", {});
    setOverseerrWebhookUrl(absoluteUrl(`/api/webhooks/overseerr?token=${result.token}`));
  }

  async function startPlexSignIn() {
    setPlexSigningIn(true);
    setPlexSignInStatus(null);
    try {
      const pin = await api.post<{ pinId: number; code: string; clientId: string; authUrl: string }>("/settings/plex-auth/pin", {});
      setPlexAuthUrl(pin.authUrl);
      setPlexSignInStatus("waiting");
      window.open(pin.authUrl, "_blank", "noopener,noreferrer");

      // Plex PINs expire after ~15 minutes; stop polling then (or when this page unmounts) and
      // keep polling through a transient network error instead of silently dying on it.
      const deadline = Date.now() + 15 * 60 * 1000;
      const poll = async () => {
        if (!mountedRef.current) return;
        if (Date.now() > deadline) {
          setPlexSignInStatus(null);
          setPlexAuthUrl(null);
          return;
        }
        try {
          const result = await api.get<{ claimed: boolean }>(`/settings/plex-auth/pin/${pin.pinId}`);
          if (result.claimed) {
            if (!mountedRef.current) return;
            setPlexSignInStatus("claimed");
            const fresh = await api.get<Record<string, string>>("/settings");
            if (!mountedRef.current) return;
            setSettings(fresh);
            setPlexAuthUrl(null);
            return;
          }
        } catch {
          // transient — try again on the next tick
        }
        setTimeout(poll, 2000);
      };
      setTimeout(poll, 2000);
    } catch (e) {
      notify.error((e as Error).message);
    } finally {
      setPlexSigningIn(false);
    }
  }

  async function registerDiscordCommand() {
    setRegisteringDiscordCommand(true);
    try {
      const result = await api.post<{ registered: boolean; scope: "guild" | "global" }>("/settings/discord-command/register", {});
      notify.success(`/request registered (${result.scope} scope)${result.scope === "global" ? " — can take up to an hour to show up." : ""}`);
    } catch (e) {
      notify.error((e as Error).message);
    } finally {
      setRegisteringDiscordCommand(false);
    }
  }

  async function saveFormatScore(formatId: number, score: number) {
    if (scoreProfileId === "") return;
    await api.put(`/custom-formats/scores/${scoreProfileId}/${formatId}`, { score });
    setFormatScores((prev) => prev.map((f) => (f.id === formatId ? { ...f, score } : f)));
  }

  async function saveProfileUpgrade(profileId: number, patch: { upgradeAllowed?: boolean; cutoffFormatScore?: number; minUpgradeFormatScore?: number }) {
    await api.patch(`/quality-profiles/${profileId}`, patch);
    setProfiles((prev) => prev.map((p) => (p.id === profileId ? { ...p, ...patch } : p)));
  }

  async function saveProfileGroups(profileId: number, text: string) {
    const qualityGroups = text
      .split("\n")
      .map((line) => line.split(",").map((name) => name.trim()).filter(Boolean))
      .filter((group) => group.length > 0);
    await api.patch(`/quality-profiles/${profileId}`, { qualityGroups });
    setProfiles((prev) => prev.map((p) => (p.id === profileId ? { ...p, qualityGroups } : p)));
  }

  async function saveProfileLanguage(profileId: number, language: string) {
    try {
      await api.patch(`/quality-profiles/${profileId}`, { language: language || null });
      setProfiles((prev) => prev.map((p) => (p.id === profileId ? { ...p, language: language || null } : p)));
    } catch (err) {
      notify.error((err as Error).message);
    }
  }

  async function saveProfilePreferCutoff(profileId: number, preferCutoffQuality: boolean) {
    await api.patch(`/quality-profiles/${profileId}`, { preferCutoffQuality });
    setProfiles((prev) => prev.map((p) => (p.id === profileId ? { ...p, preferCutoffQuality } : p)));
  }

  async function saveMinFormatScore(profileId: number, minFormatScore: number) {
    await api.patch(`/quality-profiles/${profileId}`, { minFormatScore });
    setProfiles((prev) => prev.map((p) => (p.id === profileId ? { ...p, minFormatScore } : p)));
  }

  async function saveMaxSizeGb(profileId: number, value: string) {
    const maxSizeGb = value.trim() === "" ? null : Number(value);
    await api.patch(`/quality-profiles/${profileId}`, { maxSizeGb });
    setProfiles((prev) => prev.map((p) => (p.id === profileId ? { ...p, maxSizeGb } : p)));
  }

  async function saveProfileName(profileId: number, name: string) {
    if (!name.trim()) return;
    await api.patch(`/quality-profiles/${profileId}`, { name: name.trim() });
    setProfiles((prev) => prev.map((p) => (p.id === profileId ? { ...p, name: name.trim() } : p)));
  }

  /** A cutoff outside the allowed set can never be reached, leaving every item "cutoff unmet" and
   * auto-search hunting upgrades forever. Moves down to the best allowed tier below it (else the
   * lowest allowed), like the server's quality-delete route; an unknown name gets the best allowed. */
  function cutoffWithinAllowed(allowed: string[], cutoff: string, profile?: QualityProfile): string {
    if (allowed.includes(cutoff)) return cutoff;
    // Worst → best, as the profile ranks the ladder (its own order when it has one).
    const ladder = profile ? profileLadder(profile, qualities) : qualities.map((q) => q.name);
    const allowedRanked = ladder.filter((name) => allowed.includes(name));
    const cutoffRank = ladder.indexOf(cutoff);
    if (cutoffRank === -1) return allowedRanked[allowedRanked.length - 1] ?? cutoff;
    const below = allowedRanked.filter((name) => ladder.indexOf(name) < cutoffRank);
    return below[below.length - 1] ?? allowedRanked[0] ?? cutoff;
  }

  async function toggleProfileAllowedQuality(profile: QualityProfile, qualityName: string) {
    const allowedQualities = profile.allowedQualities.includes(qualityName)
      ? profile.allowedQualities.filter((q) => q !== qualityName)
      : [...profile.allowedQualities, qualityName];
    if (allowedQualities.length === 0) return; // a profile must always allow at least one quality
    const patch: Partial<QualityProfile> =
      qualityName === profile.cutoff && !allowedQualities.includes(qualityName)
        ? { allowedQualities, cutoff: cutoffWithinAllowed(allowedQualities, profile.cutoff, profile) }
        : { allowedQualities };
    // Local first, so a quick second checkbox click builds on this one instead of the pre-save list.
    setProfiles((prev) => prev.map((p) => (p.id === profile.id ? { ...p, ...patch } : p)));
    try {
      const saved = await api.patch<QualityProfile>(`/quality-profiles/${profile.id}`, patch);
      // A profile with an order of its own puts what is newly allowed in it: the server says where.
      if (profile.qualityOrder) setProfiles((prev) => prev.map((p) => (p.id === profile.id ? { ...p, qualityOrder: saved.qualityOrder } : p)));
    } catch (e) {
      notify.error((e as Error).message);
      load();
    }
  }

  async function saveProfileOrder(profileId: number, qualityOrder: string[] | null) {
    setProfiles((prev) => prev.map((p) => (p.id === profileId ? { ...p, qualityOrder } : p)));
    try {
      await api.patch(`/quality-profiles/${profileId}`, { qualityOrder });
    } catch (e) {
      notify.error((e as Error).message);
      load();
    }
  }

  async function saveProfileCutoff(profileId: number, cutoff: string) {
    await api.patch(`/quality-profiles/${profileId}`, { cutoff });
    setProfiles((prev) => prev.map((p) => (p.id === profileId ? { ...p, cutoff } : p)));
  }

  /** The unit of the quality size limits: a new install reads them per minute of video. */
  const sizeUnit = settings.sizeLimitMode === "perMinute" ? "MB per minute" : "MB";

  async function addTag(e: FormEvent) {
    e.preventDefault();
    if (!tagName.trim()) return;
    await api.post("/tags", { name: tagName.trim() });
    setTagName("");
    load();
  }

  async function removeTag(id: number) {
    try {
      await api.del(`/tags/${id}`);
    } catch (e) {
      // The server refuses a tag that a delay profile, a release profile or a retention period uses.
      notify.error((e as Error).message);
      return;
    }
    load();
  }

  async function updateTagRetention(id: number, value: string) {
    const retentionDays = value === "" ? null : Number(value);
    await api.patch(`/tags/${id}`, { retentionDays });
    load();
  }

  async function regenerateApiKey() {
    if (
      !(await confirmDialog({
        title: "Regenerate API key",
        message: "Regenerate the API key? Anything else using the old key will stop working.",
        danger: true,
      }))
    )
      return;
    const result = await api.post<{ key: string; value: string }>("/settings/api-key/regenerate");
    // Only an API-key login has to switch to the new key; setApiKey would also drop a
    // username/password session token that is still valid, leaving the admin with no user identity.
    if (getApiKey() !== null) setApiKey(result.value);
    setSettings((prev) => ({ ...prev, apiKey: result.value }));
  }

  async function showOpdsUrl() {
    const result = await api.get<{ token: string }>("/settings/opds-token");
    setOpdsUrl(absoluteUrl(`/api/opds?token=${result.token}`));
  }

  async function regenerateOpdsToken() {
    if (
      !(await confirmDialog({
        title: "Regenerate OPDS URL",
        message: "Regenerate the OPDS catalog URL? Any e-reader app already connected will stop working until you reconnect with the new URL.",
        danger: true,
      }))
    )
      return;
    const result = await api.post<{ token: string }>("/settings/opds-token/regenerate", {});
    setOpdsUrl(absoluteUrl(`/api/opds?token=${result.token}`));
  }

  async function startTotpSetup() {
    const result = await api.post<{ secret: string; otpauthUrl: string }>("/settings/totp/setup", {});
    setTotpSetup(result);
    setTotpCode("");
  }

  async function confirmTotpSetup() {
    try {
      await api.post("/settings/totp/verify", { code: totpCode });
      notify.success("Two-factor authentication enabled.");
      setTotpSetup(null);
      setTotpCode("");
      load();
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  async function disableTotp() {
    try {
      await api.post("/settings/totp/disable", { code: totpDisableCode });
      notify.success("Two-factor authentication disabled.");
      setTotpDisableCode("");
      load();
    } catch (e) {
      notify.error((e as Error).message);
    }
  }

  async function exportTemplate() {
    await downloadFile("/settings/template/export", "aonarr-template.json");
  }

  async function importTemplate(file: File) {
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const result = await api.post<{
        qualitiesImported: number;
        profilesImported: number;
        formatsImported: number;
        scoresImported: number;
        namingImported: number;
        tagsImported?: number;
        delayProfilesImported?: number;
        releaseProfilesImported?: number;
      }>("/settings/template/import", parsed);
      notify.success(
        `Imported: ${result.qualitiesImported} qualities, ${result.profilesImported} profiles, ` +
          `${result.formatsImported} custom formats, ${result.scoresImported} format scores, ${result.namingImported} naming templates, ` +
          `${result.tagsImported ?? 0} tags, ${result.delayProfilesImported ?? 0} delay profiles, ${result.releaseProfilesImported ?? 0} release profiles.`
      );
      load();
    } catch (e) {
      notify.error((e as Error).message);
    } finally {
      if (templateInputRef.current) templateInputRef.current.value = "";
    }
  }

  /** Rejects on failure, for a caller that reports the error itself (a modal that must stay open). */
  async function saveSettingOrThrow(key: string, value: string) {
    setSavingKey(key);
    try {
      await api.put(`/settings/${key}`, { value });
      setSettings((prev) => ({ ...prev, [key]: value }));
      notify.success("Saved.", 1500);
    } finally {
      setSavingKey(null);
    }
  }

  /** Most callers are blur/change handlers that don't await, so a failed save is shown here. */
  async function saveSetting(key: string, value: string) {
    try {
      await saveSettingOrThrow(key, value);
    } catch (err) {
      notify.error((err as Error).message);
    }
  }

  /** A date or time preference: saved like any setting, then applied to this session so the dates on screen change at once. */
  async function saveDisplaySetting(key: string, value: string) {
    await saveSetting(key, value);
    await loadDisplayPreferences();
    setSettings((prev) => ({ ...prev }));
  }

  /** The server treats an unset time/chmod field as "feature off", so turning a feature on also
   * persists the values shown next to it that were never saved (they only save on blur). It reads
   * what each input holds right now, because a value typed just before toggling may still be in
   * its blur save and must not be overwritten by the pre-filled default. */
  async function saveEnabledWithDefaults(
    enabledKey: string,
    value: string,
    shownFields: Record<string, { inputId: string; fallback: string }>
  ) {
    if (value === "1") {
      const unsaved = Object.entries(shownFields)
        .filter(([key]) => settings[key] == null)
        .map(([key, { inputId, fallback }]): [string, string] => {
          const current = (document.getElementById(inputId) as HTMLInputElement | null)?.value.trim();
          return [key, current || fallback];
        });
      try {
        for (const [key, shownValue] of unsaved) await api.put(`/settings/${key}`, { value: shownValue });
      } catch (err) {
        notify.error((err as Error).message);
        return;
      }
      if (unsaved.length > 0) setSettings((prev) => ({ ...prev, ...Object.fromEntries(unsaved) }));
    }
    await saveSetting(enabledKey, value);
  }

  async function addFolder(e: FormEvent) {
    e.preventDefault();
    if (!folderPath) return;
    await api.post("/root-folders", { path: folderPath, mediaType: folderType, readOnly: folderReadOnly });
    setFolderPath("");
    setFolderReadOnly(false);
    load();
  }

  async function removeFolder(id: number) {
    // How many titles use it: without a folder their imports are skipped until they are given another.
    const impact = await api
      .get<{ itemCount: number; itemsWithFiles: number; otherFolders?: { id: number; path: string; name: string | null }[] }>(`/root-folders/${id}/impact`)
      .catch(() => null);
    // The titles can be moved to the one other folder of the type first (the move is a background job; delete afterwards).
    if (impact && impact.itemCount > 0 && impact.otherFolders?.length === 1) {
      const target = impact.otherFolders[0];
      const moveFirst = await confirmDialog({
        title: "Move the titles first?",
        message: `${impact.itemCount} title(s) still use this root folder. Move them to "${target.name?.trim() || target.path}" first? Delete the folder once the move has finished.`,
        confirmLabel: "Move them first",
        cancelLabel: "No, continue",
      });
      if (moveFirst) {
        await startRootFolderMove(id, target.id);
        return;
      }
    } else if (impact && impact.itemCount > 0 && (impact.otherFolders?.length ?? 0) > 1) {
      notify.info("Tip: Move all files to another root folder (above) moves the titles first.", 6000);
    }
    const confirmed = await confirmDialog({
      title: "Delete root folder",
      message:
        impact && impact.itemCount > 0
          ? `Delete this root folder? ${impact.itemCount} title(s) use it (${impact.itemsWithFiles} with files). Their files stay where they are, but nothing is imported for them until each is given another root folder.`
          : "Delete this root folder?",
      danger: true,
      options: [
        {
          key: "deleteMedia",
          label: "Also remove every media item in this folder from the library (otherwise they stay, just untied from any folder)",
        },
        { key: "deleteFiles", label: "Also delete their files from disk, moved to Recycle Bin (only applies with the option above)" },
      ],
    });
    if (!confirmed) return;
    const { deleteMedia, deleteFiles } = confirmed.values;
    // The server refuses a folder that still has titles unless told how: with the titles removed, or left without a folder.
    const qs = deleteMedia ? `?deleteMedia=1${deleteFiles ? "&deleteFiles=1" : ""}` : impact && impact.itemCount > 0 ? "?force=1" : "";
    try {
      const result = await api.del<{ warnings?: string[] } | undefined>(`/root-folders/${id}${qs}`);
      for (const warning of result?.warnings ?? []) notify.error(warning, 10000);
    } catch (err) {
      notify.error((err as Error).message);
      return;
    }
    load();
  }

  /** Starts the move of every title of a root folder as a tracked background job (progress widget). */
  async function startRootFolderMove(sourceId: number, destinationId: number) {
    try {
      await startJob("move", `root-${sourceId}`, "Move root folder", `/root-folders/${sourceId}/move-to/${destinationId}`);
    } catch (err) {
      notify.error((err as Error).message);
    }
  }

  async function moveRootFolder(sourceId: number, destinationId: number) {
    if (!destinationId) return;
    if (
      !(await confirmDialog({
        title: "Move root folder",
        message: "Move every media item in this folder to the destination folder? Each title's whole folder (files, artwork, NFO, extras; for music the artist's folder) is relocated on disk, in the background.",
        danger: true,
      }))
    )
      return;
    const impact = await api.get<{ itemCount: number }>(`/root-folders/${sourceId}/impact`).catch(() => null);
    if (impact && impact.itemCount === 0) {
      notify.info("Nothing to move — this folder has no media items.");
      return;
    }
    await startRootFolderMove(sourceId, destinationId);
  }

  async function updateFolderQuota(id: number, field: "name" | "quotaPercent" | "pauseGrabsAtQuota" | "minFreeSpaceGb" | "readOnly", value: number | boolean | string | null) {
    try {
      await api.patch(`/root-folders/${id}`, { [field]: value });
      notify.success("Saved.", 1500);
    } catch (e) {
      // Making a library writable again checks the folder, and says why when it cannot be written.
      notify.error((e as Error).message);
    }
    load();
  }

  /** What is added into the folder starts from these: a quality and metadata profile, the monitor choices and tags. */
  async function updateFolderDefault(id: number, patch: Record<string, unknown>) {
    try {
      await api.patch(`/root-folders/${id}`, patch);
      notify.success("Saved.", 1500);
    } catch (err) {
      notify.error((err as Error).message);
    }
    load();
  }

  // The form's cutoff is always one of its allowed qualities, even when the remembered pick (or the
  // initial "WEBDL-1080p") was unchecked, renamed or deleted since.
  const newProfileAllowed = qualities.filter((q) => profileQualities.has(q.name)).map((q) => q.name);
  const newProfileCutoff = cutoffWithinAllowed(newProfileAllowed, profileCutoff);

  async function addProfile(e: FormEvent) {
    e.preventDefault();
    if (!profileName || newProfileAllowed.length === 0) return;
    await api.post("/quality-profiles", {
      name: profileName,
      allowedQualities: newProfileAllowed,
      cutoff: newProfileCutoff,
    });
    setProfileName("");
    load();
  }

  async function removeProfile(profile: QualityProfile) {
    if (!(await confirmDialog({ title: "Delete quality profile", message: `Delete the quality profile "${profile.name}"?`, danger: true }))) return;
    try {
      await api.del(`/quality-profiles/${profile.id}`);
    } catch (err) {
      notify.error((err as Error).message);
      return;
    }
    load();
  }

  async function addProvider(e: FormEvent) {
    e.preventDefault();
    if (subType === "opensubtitles") {
      if (!subApiKey) return;
      await api.post("/subtitles/providers", {
        name: subName,
        type: subType,
        apiKey: subApiKey,
        languages: subLanguages,
        config: {
          ...(subHearingImpaired ? { hearingImpaired: subHearingImpaired } : {}),
          ...(subForeignPartsOnly ? { foreignPartsOnly: subForeignPartsOnly } : {}),
        },
      });
    } else {
      if (!subSearchUrlTemplate || !subDownloadUrlField) return;
      await api.post("/subtitles/providers", {
        name: subName,
        type: subType,
        apiKey: subApiKey || null,
        languages: subLanguages,
        config: {
          searchUrlTemplate: subSearchUrlTemplate,
          resultsPath: subResultsPath || undefined,
          downloadUrlField: subDownloadUrlField,
          languageField: subLanguageField || undefined,
          releaseField: subReleaseField || undefined,
        },
      });
    }
    setSubApiKey("");
    setSubSearchUrlTemplate("");
    setSubResultsPath("");
    load();
  }

  async function removeProvider(id: number) {
    const name = providers.find((p) => p.id === id)?.name ?? "";
    if (!(await confirmDialog({ title: "Delete subtitle provider", message: `Delete the subtitle provider "${name}"?`, danger: true }))) return;
    try {
      await api.del(`/subtitles/providers/${id}`);
    } catch (err) {
      notify.error((err as Error).message);
      return;
    }
    load();
  }

  async function saveProviderField(id: number, field: "name" | "languages", value: string) {
    if (!value.trim()) return;
    await api.patch(`/subtitles/providers/${id}`, { [field]: value.trim() });
    load();
  }

  return (
    <div>
      <h1>Settings</h1>

      <div className="settings-tabs" style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 16 }}>
        {[
          ["general", "General"],
          ["metadata", "Metadata Providers"],
          ["notifications", "Notifications"],
          ["media", "Media Management"],
          ["indexers", "Indexer Options"],
          ["library", "Library Sync"],
          ["quality", "Quality"],
          ["subtitles", "Import & Subtitles"],
        ].map(([key, label]) => (
          <button
            key={key}
            type="button"
            className={tab === key ? "" : "secondary"}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </div>
      <div style={{ display: tab === "general" ? undefined : "none" }}>
      <h2>General</h2>
      <div className="form-panel">
        <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
          Used when AoNarr needs to build a link back to itself from somewhere other than your
          browser — e.g. share links, if the URL your browser is on doesn't match your actual
          public URL (common behind a reverse proxy). Leave blank to just use the browser's URL.
        </p>
        <label htmlFor="settings-external-url-1">External URL</label>
        <input id="settings-external-url-1"
          key={settings.externalUrl ?? "external-url-empty"}
          defaultValue={settings.externalUrl ?? ""}
          placeholder="https://aonarr.example.com"
          onBlur={(e) => saveSetting("externalUrl", e.target.value.replace(/\/+$/, ""))}
        />
      </div>

      <h2>Dates and times</h2>
      <div className="form-panel">
        <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
          How every page writes dates and times, for everyone who uses this instance. A field left on its default keeps
          your browser's own formatting. Someone with AoNarr already open sees a change after reloading the page.
        </p>
        <label htmlFor="settings-ui-week-start">First day of the week</label>
        <select id="settings-ui-week-start" value={settings.uiWeekStart ?? ""} onChange={(e) => saveDisplaySetting("uiWeekStart", e.target.value)}>
          <option value="">Sunday (default)</option>
          <option value="monday">Monday</option>
          <option value="saturday">Saturday</option>
        </select>
        <p style={{ color: "var(--muted)", fontSize: "0.8rem" }}>
          The first column of the Calendar's month grid, and the range of days the Calendar asks for. The calendar feed
          you subscribe to from another app (.ics) is not affected.
        </p>

        <label htmlFor="settings-ui-date-format">Date format</label>
        <select id="settings-ui-date-format" value={settings.uiDateFormat ?? ""} onChange={(e) => saveDisplaySetting("uiDateFormat", e.target.value)}>
          <option value="">Browser default</option>
          {UI_DATE_FORMATS.map((format) => (
            <option key={format} value={format}>
              {format}
            </option>
          ))}
        </select>

        <label htmlFor="settings-ui-time-format">Time format</label>
        <select id="settings-ui-time-format" value={settings.uiTimeFormat ?? ""} onChange={(e) => saveDisplaySetting("uiTimeFormat", e.target.value)}>
          <option value="">Browser default</option>
          <option value="12h">12-hour clock (3:05 PM)</option>
          <option value="24h">24-hour clock (15:05)</option>
        </select>

        <label htmlFor="settings-ui-time-zone">Time zone</label>
        {supportedTimeZones().length > 0 ? (
          <select id="settings-ui-time-zone" value={settings.uiTimeZone ?? ""} onChange={(e) => saveDisplaySetting("uiTimeZone", e.target.value)}>
            <option value="">Browser time zone</option>
            {/* a zone saved from another browser stays visible even when this one lacks it */}
            {[...new Set([...(settings.uiTimeZone ? [settings.uiTimeZone] : []), ...supportedTimeZones()])].map((zone) => (
              <option key={zone} value={zone}>
                {zone}
              </option>
            ))}
          </select>
        ) : (
          <input id="settings-ui-time-zone" key={settings.uiTimeZone ?? "ui-time-zone-empty"} defaultValue={settings.uiTimeZone ?? ""} placeholder="Europe/Berlin" onBlur={(e) => saveDisplaySetting("uiTimeZone", e.target.value.trim())} />
        )}
        <p style={{ color: "var(--muted)", fontSize: "0.8rem" }}>
          The time zone times are shown in (an IANA name such as Europe/Berlin). A date with no time, such as a release
          date or an air date, is the same day everywhere and is never moved by it.
        </p>

        <label htmlFor="settings-ui-relative-dates">Relative dates</label>
        <select id="settings-ui-relative-dates" value={settings.uiRelativeDates === "1" ? "1" : "0"} onChange={(e) => saveDisplaySetting("uiRelativeDates", e.target.value)}>
          <option value="0">Off (default)</option>
          <option value="1">On</option>
        </select>
        <p style={{ color: "var(--muted)", fontSize: "0.8rem" }}>
          Shows Today, Yesterday or Tomorrow in place of the date when it is that close.
        </p>
      </div>

      <h2>Custom Theme</h2>
      <div className="form-panel">
        <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
          Raw CSS, loaded after AoNarr's own stylesheet for everyone (no login required to load
          it, same as the stylesheet itself) — so it can override anything, including the color
          variables the built-in dark/light themes use:
          <br />
          <code>{"--bg --panel --border --text --muted --accent --accent-dim --danger --ok --input-bg"}</code>
          <br />
          e.g. <code>{":root { --accent: #ff6b35; }"}</code> to change the accent color instance-wide.
          Takes effect on next page load for everyone, no restart needed.
        </p>
        <textarea
          key={settings.customThemeCss ?? "theme-css-empty"}
          defaultValue={settings.customThemeCss ?? ""}
          rows={6}
          placeholder={":root {\n  --accent: #ff6b35;\n}"}
          onBlur={(e) => saveSetting("customThemeCss", e.target.value)}
        />
      </div>

      <h2>Security</h2>
      <div className="form-panel">
        <label htmlFor="settings-api-key-2">API key</label>
        <input id="settings-api-key-2" value={settings.apiKey ?? ""} readOnly />
        <p style={{ color: "var(--muted)", fontSize: "0.8rem" }}>
          Required by every request to this instance's API. The web UI already stores it after you
          logged in with it.
        </p>
        <p style={{ color: "var(--muted)", fontSize: "0.8rem" }}>
          Tools that talk to Sonarr, Radarr, Lidarr or Readarr (Prowlarr, Overseerr, Jellyseerr, Bazarr, Homepage,
          Unpackerr) can use this instance as one: give the tool this address with the URL base <code>/sonarr</code>,{" "}
          <code>/radarr</code>, <code>/lidarr</code> or <code>/readarr</code> and this API key. Send the key as a header where the tool offers it: a key in the URL is written to your reverse proxy's log.
        </p>
        <button type="button" className="danger" onClick={regenerateApiKey}>
          Regenerate
        </button>

        <label htmlFor="settings-authentication-3">Authentication</label>
        <select id="settings-authentication-3"
          value={settings.authRequired === "0" ? "0" : settings.authRequired === "local" ? "local" : "1"}
          onChange={(e) => saveSetting("authRequired", e.target.value)}
        >
          <option value="1">Enabled (default)</option>
          <option value="local">Disabled for local addresses</option>
          <option value="0">Disabled — trusted network only</option>
        </select>
        <p style={{ color: "var(--muted)", fontSize: "0.8rem" }}>
          "Disabled for local addresses" lets a device on your home network in without a login while a request from
          outside still needs one. A request that a reverse proxy forwarded from a public address counts as outside, so
          a proxy in front of AoNarr must send <code>X-Forwarded-For</code>; a proxy that hides the visitor's address
          makes the whole internet look local. A valid login keeps its own role, but the login screen does not appear on
          the home network, so a restricted household account needs this mode off.
          When fully disabled, every request is treated as an authenticated admin — no API key, session
          login, or 2FA required. Only turn this off if AoNarr sits on a network you fully trust
          (e.g. behind your own VPN) and is never exposed directly to the internet.
        </p>

        <label htmlFor="settings-local-networks">Local networks</label>
        <input id="settings-local-networks"
          key={settings.localNetworks ?? "local-networks-empty"}
          defaultValue={settings.localNetworks ?? ""}
          placeholder="empty — every private address counts (10.x, 172.16–31.x, 192.168.x, fd00::/8)"
          onBlur={(e) => saveSetting("localNetworks", e.target.value)}
        />
        <p style={{ color: "var(--muted)", fontSize: "0.8rem" }}>
          Which addresses "Disabled for local addresses" lets in without a login: addresses and ranges such as{" "}
          <code>192.168.1.0/24, fd12:3456::/48</code>, separated by commas. Set it when a reverse proxy runs on your
          network, so that only your own devices skip the login. A list here replaces the built-in private ranges, so
          add every network your devices use, and <code>127.0.0.1</code> if you open AoNarr on the server itself. The
          proxy in front of AoNarr does not need to be on the list. A range larger than a /8 is refused.
        </p>

        <label htmlFor="settings-trusted-proxies">Trusted proxies</label>
        <input id="settings-trusted-proxies"
          key={settings.trustedProxies ?? "trusted-proxies-empty"}
          defaultValue={settings.trustedProxies ?? ""}
          placeholder="empty — any private address may name the visitor (10.x, 172.16–31.x, 192.168.x, fd00::/8)"
          onBlur={(e) => saveSetting("trustedProxies", e.target.value)}
        />
        <p style={{ color: "var(--muted)", fontSize: "0.8rem" }}>
          Which proxies AoNarr believes when they say who the visitor is (<code>X-Forwarded-For</code>,{" "}
          <code>X-Real-IP</code>): addresses and ranges such as <code>192.168.1.2, 172.18.0.0/16</code>, separated by
          commas. That address is what a login lockout counts against. Left empty, any device on a private network is
          believed. Set it when the API port can be reached without going through your proxy, or when a second reverse
          proxy sits in front of AoNarr: list it and each visitor gets their own lockout instead of sharing the proxy's.
          The server itself (<code>127.0.0.1</code>) is always trusted. With separate web and server containers, list
          the web container's address or its Docker network too, or its headers are ignored; Health says so when that
          happens. A range larger than a /8 is refused.
        </p>

        <label htmlFor="settings-allowed-host-names">Allowed host names</label>
        <input id="settings-allowed-host-names"
          key={settings.allowedHosts ?? "allowed-hosts-empty"}
          defaultValue={settings.allowedHosts ?? ""}
          placeholder="aonarr.example.com, *.home.example.com"
          onBlur={(e) => saveSetting("allowedHosts", e.target.value)}
        />
        <p style={{ color: "var(--muted)", fontSize: "0.8rem" }}>
          A visit without a login (either "Disabled" mode) is accepted only under the server's address, a short or LAN name
          (<code>unraid</code>, <code>aonarr.lan</code>), the External URL, the allowed CORS origins or a name listed here.
          This stops a web page on another site from reaching AoNarr through your browser under its own domain name (DNS
          rebinding). A visit with an API key or a login is not affected. A port is ignored. A wildcard must stand for
          whole labels in front of a domain you own (<code>*.home.example.com</code>); <code>*.com</code> and domains
          anyone can register a name under (<code>*.duckdns.org</code>) are refused. Behind a proxy that rewrites the
          Host header to an address, this check sees the address, not your name.
        </p>

        <label htmlFor="settings-metrics-token">Metrics token</label>
        <input id="settings-metrics-token"
          type="password"
          key={settings.metricsToken ? "metrics-token-set" : "metrics-token-empty"}
          defaultValue={settings.metricsToken ?? ""}
          placeholder="unset — /api/metrics is open"
          onBlur={(e) => saveSetting("metricsToken", e.target.value)}
        />
        <p style={{ color: "var(--muted)", fontSize: "0.8rem" }}>
          The Prometheus page lists library counts, queue state and root-folder names, and is open by default. Set a token
          to require it as <code>Authorization: Bearer &lt;token&gt;</code> (or <code>?token=</code>) from your scraper.
        </p>

        <label htmlFor="settings-allowed-cors-origins-4">Allowed CORS origins</label>
        <input id="settings-allowed-cors-origins-4"
          key={settings.corsAllowedOrigins ?? "cors-empty"}
          defaultValue={settings.corsAllowedOrigins ?? ""}
          placeholder="unset — this instance's own web UI only (default)"
          onBlur={(e) => saveSetting("corsAllowedOrigins", e.target.value)}
        />
        <p style={{ color: "var(--muted)", fontSize: "0.8rem" }}>
          Comma-separated extra origins (e.g. <code>https://dashboard.example.com</code>) whose pages
          may call this API from a browser and read its responses. This instance's own web UI never
          needs to be listed, behind any reverse proxy. Leave blank for the default: without an
          entry, other sites can't read responses, and form or plain-text posts from them are
          refused with "Cross-origin request from … refused". The{" "}
          <code>AONARR_CORS_ALLOWED_ORIGINS</code> environment variable (comma-separated) adds
          origins too, and applies without going through this page. <code>*</code> allows every
          origin (not recommended).
        </p>
      </div>

      <h2>MCP Server</h2>
      <div className="form-panel">
        <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
          Lets an MCP client (Claude, or any other MCP-speaking agent) search, add, monitor,
          grab releases for, and manage AoNarr directly through natural language. No separate
          token — it authenticates with the API key above, the same way any other automation
          already does, so it can do anything that key can do.
        </p>
        <label htmlFor="settings-endpoint-url-5">Endpoint URL</label>
        <input id="settings-endpoint-url-5" value={absoluteUrl("/api/mcp")} readOnly onFocus={(e) => e.target.select()} />
        <p style={{ color: "var(--muted)", fontSize: "0.8rem" }}>
          Connect with an <code>X-Api-Key</code> header set to the API key above (Streamable HTTP
          transport).
        </p>
      </div>

      <h2>Two-Factor Authentication</h2>
      <div className="form-panel">
        <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
          Adds a second step to the admin web login (an authenticator-app code, after the API
          key). This only gates the web UI's login screen — the API key itself is still the
          credential every API request uses, the same way a real Starr app works; there's no
          per-request 2FA check.
        </p>
        {settings.totpEnabled === "1" ? (
          <>
            <p>
              <span className="badge ok">Enabled</span>
            </p>
            <label htmlFor="settings-enter-a-current-code-to-disable-6">Enter a current code to disable</label>
            <input id="settings-enter-a-current-code-to-disable-6" autoComplete="one-time-code" value={totpDisableCode} onChange={(e) => setTotpDisableCode(e.target.value)} maxLength={6} />
            <button type="button" className="danger" onClick={disableTotp}>
              Disable 2FA
            </button>
          </>
        ) : totpSetup ? (
          <>
            <p style={{ fontSize: "0.85rem" }}>
              Scan this with an authenticator app (Google Authenticator, Authy, 1Password, etc.),
              or enter the secret manually as a "time-based" key:
            </p>
            <TotpQrCode otpauthUrl={totpSetup.otpauthUrl} />
            <label htmlFor="settings-secret-7">Secret</label>
            <input id="settings-secret-7" value={totpSetup.secret} readOnly />
            <label htmlFor="settings-otpauth-url-some-apps-accept-pasting-thi-8">otpauth URL (some apps accept pasting this directly)</label>
            <input id="settings-otpauth-url-some-apps-accept-pasting-thi-8" value={totpSetup.otpauthUrl} readOnly />
            <label htmlFor="settings-enter-the-6-digit-code-from-your-app-to--9">Enter the 6-digit code from your app to confirm</label>
            <input id="settings-enter-the-6-digit-code-from-your-app-to--9" autoComplete="one-time-code" value={totpCode} onChange={(e) => setTotpCode(e.target.value)} maxLength={6} autoFocus />
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" onClick={confirmTotpSetup}>
                Confirm &amp; enable
              </button>
              <button type="button" className="secondary" onClick={() => setTotpSetup(null)}>
                Cancel
              </button>
            </div>
          </>
        ) : (
          <button type="button" onClick={startTotpSetup}>
            Set up 2FA
          </button>
        )}
      </div>

      <h2>OPDS Catalog</h2>
      <div className="form-panel">
        <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
          Exposes Books/Authors, Audiobooks, Comics, and Manga as an OPDS feed — point an e-reader
          app that speaks OPDS (KOReader, Moon+ Reader, Marvin, etc.) at the URL below to browse
          and download straight from your library.
        </p>
        {opdsUrl ? (
          <>
            <label htmlFor="settings-catalog-url-10">Catalog URL</label>
            <input id="settings-catalog-url-10" value={opdsUrl} readOnly onFocus={(e) => e.target.select()} />
            <p style={{ color: "var(--muted)", fontSize: "0.8rem" }}>
              Includes a dedicated token, not your API key — anyone with this URL can browse and
              download from these libraries, nothing else.
            </p>
            <button type="button" className="danger" onClick={regenerateOpdsToken}>
              Regenerate URL
            </button>
          </>
        ) : (
          <button type="button" onClick={showOpdsUrl}>
            Show catalog URL...
          </button>
        )}
      </div>

      <h2>Send to Kindle</h2>
      <div className="form-panel">
        <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
          Lets you email a book/comic/audiobook file to a Kindle "Send to Kindle" address (found in
          your Amazon account's Content &amp; Devices settings) straight from its detail page.
          Reuses the mail server of your Email connection under Notifications — set your Kindle address as an
          approved sender on Amazon's side first, since Amazon only accepts mail from addresses you
          allow.
        </p>
        <label htmlFor="settings-kindle-email-address-11">Kindle email address</label>
        <input id="settings-kindle-email-address-11"
          key={settings.kindleEmailAddress ?? "kindle-email-empty"}
          defaultValue={settings.kindleEmailAddress ?? ""}
          placeholder="yourname@kindle.com"
          onBlur={(e) => saveSetting("kindleEmailAddress", e.target.value)}
        />
      </div>

      <h2>Recycle Bin</h2>
      <div className="form-panel">
        <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
          Files removed with "delete files" go here instead of being deleted outright, until the
          scheduled cleanup job (Jobs page) purges them. See the Recycle Bin page to restore or
          permanently delete an entry early.
        </p>
        <label htmlFor="settings-recycle-bin-12">Recycle bin</label>
        <select id="settings-recycle-bin-12"
          key={settings.recycleBinEnabled ?? "recycle-enabled-empty"}
          defaultValue={settings.recycleBinEnabled ?? "1"}
          onChange={(e) => saveSetting("recycleBinEnabled", e.target.value)}
        >
          <option value="1">Enabled</option>
          <option value="0">Disabled (delete files outright)</option>
        </select>
        <label htmlFor="settings-retention-days-13">Retention (days, 0 = keep until emptied by hand)</label>
        <input id="settings-retention-days-13"
          type="number"
          style={{ maxWidth: 120 }}
          key={settings.recycleBinRetentionDays ?? "recycle-days-empty"}
          defaultValue={settings.recycleBinRetentionDays ?? "30"}
          onBlur={(e) => saveSetting("recycleBinRetentionDays", e.target.value)}
        />
        <label htmlFor="settings-recycle-bin-directory-blank-config-dir-s-14">Recycle bin directory (blank = config dir's recycle-bin/ folder)</label>
        <input id="settings-recycle-bin-directory-blank-config-dir-s-14"
          key={settings.recycleBinDir ?? "recycle-dir-empty"}
          defaultValue={settings.recycleBinDir ?? ""}
          placeholder="/config/recycle-bin"
          onBlur={(e) => saveSetting("recycleBinDir", e.target.value)}
        />
        <label htmlFor="settings-corrupt-media-15">Corrupt media</label>
        <select id="settings-corrupt-media-15"
          key={settings.corruptMediaReviewEnabled ?? "corrupt-review-empty"}
          defaultValue={settings.corruptMediaReviewEnabled ?? "0"}
          onChange={(e) => saveSetting("corruptMediaReviewEnabled", e.target.value)}
        >
          <option value="0">Recycle automatically when the corrupt-media check flags a file</option>
          <option value="1">Hold for review on the Recycle Bin page before recycling</option>
        </select>
      </div>

      <h2>Config Template</h2>
      <div className="form-panel">
        <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
          A portable bundle of the quality ladder, quality profiles, custom formats + their
          per-profile scores, and naming templates — everything about "how releases get picked
          and organized," with nothing instance-specific (no API keys, indexers, download
          clients, root folders, or users). Useful for sharing a setup or reusing it on another
          AoNarr instance. Re-importing updates existing entries by name rather than duplicating
          them. For a full instance backup, use System → Backup &amp; Restore instead.
        </p>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" className="secondary" onClick={exportTemplate}>
            Export template
          </button>
          <button type="button" className="secondary" onClick={() => templateInputRef.current?.click()}>
            Import template...
          </button>
          <input
            ref={templateInputRef}
            type="file"
            accept=".json"
            style={{ display: "none" }}
            onChange={(e) => e.target.files?.[0] && importTemplate(e.target.files[0])}
          />
        </div>
      </div>

      </div>
      <div style={{ display: tab === "metadata" ? undefined : "none" }}>
      <h2>Metadata Providers</h2>
      <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
        MusicBrainz, Open Library, Deezer, TVmaze, iTunes, Goodreads, and Audible need no key. Add
        keys/tokens below for the rest as you need them — Add Media lets you pick a provider per
        search regardless of the default set here. Goodreads has no public API anymore, so that one
        reads its still-public pages instead of calling an API — more fragile than everything else
        on this page, since it can break without notice if Goodreads changes their site. Audible
        similarly has no official API; it uses the same unofficial endpoint several established
        open-source audiobook tools already rely on.
      </p>
      <SettingsProviderTiles providers={METADATA_PROVIDERS} settings={settings} saveSetting={saveSetting} />
      <div className="form-panel" style={{ marginTop: 16 }}>
        <h3 style={{ marginTop: 0, marginBottom: 4 }}>Metadata language</h3>
        <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
          The language descriptions are fetched in: overviews, episode overviews, posters and trailers, from TMDB,
          TheTVDB, Trakt, MangaDex, ScreenScraper and fanart.tv. Whatever a provider has no translation for stays in
          English (on TheTVDB, in the show's original language). Titles, episode titles and alternate titles are never
          translated, because matching releases, finding duplicates and naming files depend on them; the exception is
          an English install's TheTVDB shows first made in another language, whose episode titles are read in English. Use a language code with an optional region, such as{" "}
          <code>en</code>, <code>de</code>, <code>fr</code>, <code>pt-BR</code> or <code>zh-CN</code>; blank is English.
          Changing it does not re-fetch your library: run Refresh on a title, or on the whole library, to pull its
          descriptions again in the new language.
        </p>
        <label htmlFor="settings-metadata-language">Metadata language</label>
        <input id="settings-metadata-language"
          key={settings.metadataLanguage ?? "metadata-language-empty"}
          defaultValue={settings.metadataLanguage ?? ""}
          placeholder="en"
          style={{ maxWidth: 160 }}
          onBlur={(e) => saveSetting("metadataLanguage", e.target.value.trim())}
        />
      </div>
      <div className="form-panel" style={{ marginTop: 16 }}>
        <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
          Courses has no metadata search provider — public course catalogs (Udemy, Coursera, etc.)
          don't offer an open search API, so Courses is always added manually.
        </p>

        <h3 style={{ marginBottom: 4 }}>Default provider per type</h3>
        {mediaTypes
          .filter((t) => t.hasMetadataSearch)
          .map((t) => {
            const key = `default${t.key.charAt(0).toUpperCase()}${t.key.slice(1)}Provider`;
            return (
              <div key={t.key}>
                <label htmlFor={`settings-default-provider-${t.key}`}>{t.label}</label>
                <select id={`settings-default-provider-${t.key}`}
                  value={settings[key] ?? defaultMetadataProviders[t.key] ?? metadataProviders[t.key]?.[0] ?? ""}
                  onChange={(e) => saveSetting(key, e.target.value)}
                >
                  {(metadataProviders[t.key] ?? []).map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </div>
            );
          })}
      </div>

      </div>
      <div style={{ display: tab === "notifications" ? undefined : "none" }}>
      <h2>Notification Connections</h2>
      <NotificationConnections />

      <h2>Notification Message Templates</h2>
      <NotificationTemplates settings={settings} saveSetting={saveSetting} />

      </div>
      <div style={{ display: tab === "media" ? undefined : "none" }}>
      <SettingsSectionTiles
        sections={[
          {
            key: "naming",
            label: "Naming",
            description: "File & folder naming templates per library type",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Click "Config" for a library type to open a picker with the tokens available for
                  that type, its current template, a live preview, and the option to turn renaming
                  off entirely (keep files as downloaded — the folder structure still applies so
                  things stay organized, only the filename itself is left alone).
                </p>
                {mediaTypes.map((t) => (
                  <div key={t.key} className="toolbar" style={{ justifyContent: "space-between", gap: 12 }}>
                    <strong>{t.label}</strong>
                    <button type="button" className="secondary" onClick={() => setNamingModalType(t.key)}>
                      Config
                    </button>
                  </div>
                ))}
                <div style={{ marginTop: 12, paddingTop: 12, borderTop: "1px solid var(--border)" }}>
                  <label htmlFor="settings-naming-artist-track-template">
                    Music track filename (tokens: {"{trackNumber}"}, {"{trackTitle}"}, {"{parentTitle}"}, {"{childTitle}"}, {"{providerId}"}, {"{providerKey}"}, {"{musicbrainzId}"}, ...)
                  </label>
                  <p style={{ color: "var(--muted)", fontSize: "0.78rem", marginTop: 0 }}>
                    The Music config above only templates the album folder — individual track files
                    were always kept exactly as downloaded, with no way to rename them to match a
                    template the way every other library type's files already are. This fills that
                    gap: applies to a track only once it's matched to a known track number (an
                    unmatched file keeps its original name, same as naming disabled) — respects the
                    same enable/disable toggle as Music's own naming config above.
                  </p>
                  <input
                    id="settings-naming-artist-track-template"
                    key={settings.namingArtistTrackTemplate ?? "naming-artist-track-empty"}
                    defaultValue={settings.namingArtistTrackTemplate ?? "{trackNumber:00} - {trackTitle}"}
                    onBlur={(e) => saveSetting("namingArtistTrackTemplate", e.target.value)}
                  />
                </div>
              </div>
            ),
          },
          {
            key: "releaseDecisions",
            label: "Release Decisions",
            description: "Size limits, usenet limits, free space, season packs and rejected releases",
            render: () => {
              const onOff: [string, string][] = [
                ["rejectMultiSeasonPacks", "Reject packs of several seasons"],
                ["rejectRawDiscs", "Reject raw Blu-ray / DVD discs"],
                ["rejectSamples", "Reject samples (under 70 MB)"],
                ["rejectHardcodedSubs", "Reject films with burned-in subtitles"],
                ["seasonPackGuards", "Check a season pack before grabbing it for one episode (aired, monitored, enough of the season wanted)"],
                ["searchBackoff", "Search a target less often after searches that found nothing"],
                ["grabFreeSpaceCheck", "Don't grab a release bigger than the free space on its root folder"],
              ];
              const numbers: [string, string, string, string][] = [
                ["seasonPackShare", "Season pack: least percentage of its season to fill or upgrade", "50", "0 for none"],
                ["minimumFreeSpaceMb", "Free space to keep (MB)", "100", ""],
                ["usenetRetentionDays", "Usenet retention (days, 0 = no limit)", "0", ""],
                ["usenetMinimumAgeMinutes", "Usenet minimum age (minutes, 0 = none)", "0", ""],
              ];
              return (
                <div>
                  <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                    These rules apply to automatic searches, the RSS sync and IRC announces. Your own manual grab from Interactive Search is never blocked by them.
                  </p>
                  <label htmlFor="settings-release-identity">Release identity check (does a release name the movie, show, album or book wanted?)</label>
                  <select
                    id="settings-release-identity"
                    key={settings.strictReleaseIdentity ?? "release-identity-empty"}
                    defaultValue={settings.strictReleaseIdentity || "enforce"}
                    onChange={(e) => saveSetting("strictReleaseIdentity", e.target.value)}
                  >
                    <option value="enforce">Enforce: refuse a release that does not name the title wanted</option>
                    <option value="log">Log only: note what would be refused in the log, refuse nothing</option>
                    <option value="off">Off: no check</option>
                  </select>
                  <label htmlFor="settings-propers-mode">PROPER, REPACK and v2 releases</label>
                  <select
                    id="settings-propers-mode"
                    key={settings.downloadPropersAndRepacks ?? "propers-mode-empty"}
                    defaultValue={settings.downloadPropersAndRepacks ?? "preferAndUpgrade"}
                    onChange={(e) => saveSetting("downloadPropersAndRepacks", e.target.value)}
                  >
                    <option value="preferAndUpgrade">Prefer them, and let them replace a file (a REPACK only from the file's own group)</option>
                    <option value="doNotUpgrade">Prefer them for missing items, but never replace a file</option>
                    <option value="doNotPrefer">Treat them like any other release</option>
                  </select>
                  <label htmlFor="settings-size-limit-mode">Quality size limits are</label>
                  <select
                    id="settings-size-limit-mode"
                    key={settings.sizeLimitMode ?? "size-limit-mode-empty"}
                    defaultValue={settings.sizeLimitMode ?? "absolute"}
                    onChange={(e) => saveSetting("sizeLimitMode", e.target.value)}
                  >
                    <option value="absolute">Megabytes per release</option>
                    <option value="perMinute">Megabytes per minute of video (scaled by runtime or episode count)</option>
                  </select>
                  {onOff.map(([key, label]) => (
                    <label key={key} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <input
                        type="checkbox"
                        style={{ width: "auto" }}
                        checked={settings[key] !== "0"}
                        onChange={(e) => saveSetting(key, e.target.checked ? "1" : "0")}
                      />
                      {label}
                    </label>
                  ))}
                  <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <input
                      type="checkbox"
                      style={{ width: "auto" }}
                      checked={settings.nonVideoUpgrades === "1"}
                      onChange={(e) => saveSetting("nonVideoUpgrades", e.target.checked ? "1" : "0")}
                    />
                    Replace an album, book, audiobook or comic with a better format of it (lossless over lossy, epub over pdf, cbz over cbr) when auto-upgrade is on. The old files go to the recycle bin.
                  </label>
                  {numbers.map(([key, label, fallback, placeholder]) => (
                    <div key={key}>
                      <label htmlFor={`settings-${key}`}>{label}</label>
                      <input
                        id={`settings-${key}`}
                        type="number"
                        min={0}
                        style={{ maxWidth: 140 }}
                        placeholder={placeholder}
                        key={settings[key] ?? `${key}-empty`}
                        defaultValue={settings[key] ?? fallback}
                        onBlur={(e) => saveSetting(key, e.target.value)}
                      />
                    </div>
                  ))}
                </div>
              );
            },
          },
          {
            key: "minimumAvailability",
            label: "Minimum Availability",
            description: "Delay auto-search until a movie actually releases",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Applies to single-file libraries (Movies, ROMs, Adult) — set per item on its own
                  page, defaulting to whatever's chosen here when added. "Announced" searches as
                  soon as it's added, same as always. "In cinemas" waits until the release date
                  AoNarr has on file has passed. "Released" waits release date plus the delay below
                  — an approximation of a digital/home-release window, since AoNarr only tracks one
                  release date per item rather than separate theatrical/digital/physical dates.
                  This only gates the scheduled auto-search; a manual search is never blocked.
                </p>
                <label htmlFor="settings-default-for-newly-added-movies-20">Default for newly-added movies</label>
                <select id="settings-default-for-newly-added-movies-20"
                  key={settings.defaultMinimumAvailability ?? "min-avail-empty"}
                  defaultValue={settings.defaultMinimumAvailability ?? "announced"}
                  onChange={(e) => saveSetting("defaultMinimumAvailability", e.target.value)}
                >
                  <option value="announced">Announced — search immediately</option>
                  <option value="inCinemas">In cinemas — wait for the release date</option>
                  <option value="released">Released — wait release date + delay below</option>
                </select>
                <label htmlFor="settings-released-delay-days-after-release-date-21">"Released" delay (days after release date)</label>
                <input id="settings-released-delay-days-after-release-date-21"
                  type="number"
                  min={0}
                  style={{ maxWidth: 120 }}
                  key={settings.minimumAvailabilityReleasedDelayDays ?? "min-avail-delay-empty"}
                  defaultValue={settings.minimumAvailabilityReleasedDelayDays ?? "90"}
                  onBlur={(e) => saveSetting("minimumAvailabilityReleasedDelayDays", e.target.value)}
                />
              </div>
            ),
          },
          {
            key: "mediaServerSync",
            label: "Media Server Sync",
            description: "Watch-status sync, library scans, and auto-archival",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Connect a media server to enable any of the sync options below — each is independent, so
                  you can use watch-status sync (e.g. to feed the Dashboard's "Recently Watched" widget)
                  without also wanting files auto-archived, or vice versa.
                </p>

                <label htmlFor="settings-watch-status-sync-22">Watch-status sync</label>
                <select id="settings-watch-status-sync-22"
                  key={settings.watchStatusSyncEnabled ?? "watch-status-sync-empty"}
                  defaultValue={settings.watchStatusSyncEnabled ?? "0"}
                  onChange={(e) => saveSetting("watchStatusSyncEnabled", e.target.value)}
                >
                  <option value="0">Disabled</option>
                  <option value="1">Enabled — poll the media server for newly-watched items every 30 minutes</option>
                </select>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Independent of auto-archival below — just keeps AoNarr's own record of what's been
                  watched up to date (webhook events, if configured further down, already do this in
                  real time; this is the periodic fallback/complement for when a webhook isn't set up).
                </p>

                <label htmlFor="settings-library-scan-sync-23">Library scan sync</label>
                <select id="settings-library-scan-sync-23"
                  key={settings.mediaServerScanSyncEnabled ?? "media-server-scan-sync-empty"}
                  defaultValue={settings.mediaServerScanSyncEnabled ?? "0"}
                  onChange={(e) => saveSetting("mediaServerScanSyncEnabled", e.target.value)}
                >
                  <option value="0">Disabled</option>
                  <option value="1">Enabled — trigger a full media server library scan every 6 hours</option>
                </select>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Separate from "Refresh media server library after each import" below, which does a
                  lighter targeted refresh right when a file is imported — this is a periodic full scan on
                  top of that, useful if files sometimes land outside AoNarr's own import path.
                </p>

                <label htmlFor="settings-plex-watchlist-sync-24">Plex watchlist sync</label>
                <select id="settings-plex-watchlist-sync-24"
                  key={settings.plexWatchlistSyncEnabled ?? "plex-watchlist-sync-empty"}
                  defaultValue={settings.plexWatchlistSyncEnabled ?? "0"}
                  onChange={(e) => saveSetting("plexWatchlistSyncEnabled", e.target.value)}
                >
                  <option value="0">Disabled</option>
                  <option value="1">Enabled — add anything new in this account's Plex watchlist every 12 hours</option>
                </select>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Only available with Plex (uses the same server token set below, which belongs to a
                  specific Plex account) — adds anything new in that account's watchlist as a
                  monitored library item, the same "auto-add, never remove" pattern as Trakt List
                  Sync under Library Sync. Can also be triggered on demand from System.
                </p>

                <h3 style={{ marginBottom: 4 }}>Watch-status Auto-Archival</h3>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Once something has been watched and stays untouched past the retention window, its file
                  is moved to an archive folder (reversible) — or, if you explicitly opt in below, deleted
                  outright. Items marked <code>protected</code> on their detail page are always skipped.
                  Runs every 6 hours; you can also trigger a run from the System page.
                </p>
                <label htmlFor="settings-enable-auto-archival-25">Enable auto-archival</label>
                <select id="settings-enable-auto-archival-25"
                  key={settings.archiveEnabled ?? "archive-enabled-empty"}
                  defaultValue={settings.archiveEnabled ?? "0"}
                  onChange={(e) => saveSetting("archiveEnabled", e.target.value)}
                >
                  <option value="0">Disabled</option>
                  <option value="1">Enabled</option>
                </select>
                <label htmlFor="settings-media-server-26">Media server</label>
                {/* No pre-selected fallback: the server ignores URL/token until a type is actually
                    saved, and re-picking an option that is already shown fires no change event. */}
                <select id="settings-media-server-26"
                  value={settings.mediaServerType ?? ""}
                  onChange={(e) => saveSetting("mediaServerType", e.target.value)}
                >
                  <option value="" disabled>
                    Choose a media server...
                  </option>
                  <option value="plex">Plex</option>
                  <option value="jellyfin">Jellyfin</option>
                  <option value="emby">Emby</option>
                </select>
                <label htmlFor="settings-media-server-url-27">Media server URL</label>
                <input id="settings-media-server-url-27"
                  key={settings.mediaServerUrl ?? "media-server-url-empty"}
                  defaultValue={settings.mediaServerUrl ?? ""}
                  placeholder="http://plex:32400"
                  onBlur={(e) => saveSetting("mediaServerUrl", e.target.value)}
                />
                <label htmlFor="settings-media-server-token-api-key-28">Media server token / API key</label>
                <input id="settings-media-server-token-api-key-28"
                  key={settings.mediaServerToken ?? "media-server-token-empty"}
                  defaultValue={settings.mediaServerToken ?? ""}
                  onBlur={(e) => saveSetting("mediaServerToken", e.target.value)}
                />
                {(settings.mediaServerType ?? "plex") === "plex" && (
                  <div style={{ marginTop: 4, marginBottom: 8 }}>
                    {!plexAuthUrl && (
                      <button type="button" className="secondary" onClick={startPlexSignIn} disabled={plexSigningIn}>
                        {plexSigningIn ? "Starting..." : "Sign in with Plex..."}
                      </button>
                    )}
                    {plexAuthUrl && (
                      <p style={{ fontSize: "0.85rem" }}>
                        <a href={plexAuthUrl} target="_blank" rel="noreferrer">
                          Click here to sign in on plex.tv
                        </a>
                        {plexSignInStatus === "waiting" && " — waiting for you to finish signing in..."}
                        {plexSignInStatus === "claimed" && " — signed in! Token saved above."}
                      </p>
                    )}
                    <p style={{ color: "var(--muted)", fontSize: "0.78rem", marginTop: 0 }}>
                      Uses Plex's real sign-in flow instead of digging a token out of Plex's own XML
                      responses by hand (those are frequently temporary) — opens plex.tv in a new tab;
                      once you sign in there, a durable token is saved here automatically.
                    </p>
                  </div>
                )}
                <div className="toolbar" style={{ justifyContent: "flex-start", gap: 12, marginBottom: 8 }}>
                  <button type="button" className="secondary" onClick={testMediaServerConnection} disabled={mediaServerTesting}>
                    {mediaServerTesting ? "Testing..." : "Test connection"}
                  </button>
                  {mediaServerTestResult && (
                    <span className={mediaServerTestResult.ok ? "badge ok" : "badge danger"}>
                      {mediaServerTestResult.ok ? `Connection OK (${mediaServerTestResult.fileCount} file(s) seen)` : mediaServerTestResult.error ?? "Test failed"}
                    </span>
                  )}
                </div>
                <label htmlFor="settings-refresh-media-server-library-after-each--29">Refresh media server library after each import</label>
                <select id="settings-refresh-media-server-library-after-each--29"
                  key={settings.mediaServerRefreshOnImport ?? "media-server-refresh-empty"}
                  defaultValue={settings.mediaServerRefreshOnImport ?? "0"}
                  onChange={(e) => saveSetting("mediaServerRefreshOnImport", e.target.value)}
                >
                  <option value="0">Disabled — rely on the media server's own scan schedule</option>
                  <option value="1">Enabled — tell it about new files right away</option>
                </select>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Plex gets a targeted refresh scoped to just the new file's folder; Jellyfin/Emby have no
                  equivalent lightweight endpoint, so they get a full library refresh instead — still
                  faster than waiting for their own scan interval, but heavier on a large library.
                </p>

                <p style={{ color: "var(--muted)", fontSize: "0.8rem" }}>
                  Optional: paste this URL into Plex's Settings → Webhooks (or Jellyfin/Emby's Webhook
                  plugin) so a "recently watched" item shows up on the Dashboard immediately instead of
                  waiting for the next scheduled poll. A Jellyfin playback stop (the plugin sends no file
                  path) is matched to a file by looking its item up through the media server URL and
                  token above; a Jellyfin/Emby stop only counts as watched when the payload says it
                  played to completion, so a Jellyfin webhook
                  template must include <code>{'"ItemId": "{{ItemId}}"'}</code> and{" "}
                  <code>{'"PlayedToCompletion": "{{PlayedToCompletion}}"'}</code> (or have "Send All
                  Properties" enabled) — without them, Jellyfin stops are never recorded as watched.
                </p>
                <button type="button" className="secondary" onClick={showWebhookUrl}>
                  Show webhook URL...
                </button>
                {webhookUrl && (
                  <>
                    <input value={webhookUrl} readOnly onFocus={(e) => e.target.select()} style={{ marginTop: 8 }} />
                    <button type="button" className="danger" onClick={regenerateWebhookToken} style={{ marginTop: 8 }}>
                      Regenerate URL
                    </button>
                  </>
                )}

                <label htmlFor="settings-archive-after-days-watched-amp-untouched-30">Archive after (days watched &amp; untouched)</label>
                <input id="settings-archive-after-days-watched-amp-untouched-30"
                  type="number"
                  key={settings.archiveAfterDays ?? "archive-days-empty"}
                  defaultValue={settings.archiveAfterDays ?? "30"}
                  style={{ width: 100 }}
                  onBlur={(e) => saveSetting("archiveAfterDays", e.target.value)}
                />
                <label htmlFor="settings-archive-folder-files-are-moved-here-not--31">Archive folder (files are moved here, not deleted)</label>
                <input id="settings-archive-folder-files-are-moved-here-not--31"
                  key={settings.archiveFolder ?? "archive-folder-empty"}
                  defaultValue={settings.archiveFolder ?? ""}
                  placeholder="/media/archive"
                  onBlur={(e) => saveSetting("archiveFolder", e.target.value)}
                />
                <label htmlFor="settings-permanently-delete-instead-of-archiving-32">Permanently delete instead of archiving</label>
                <select id="settings-permanently-delete-instead-of-archiving-32"
                  key={settings.archivePermanentDelete ?? "archive-delete-empty"}
                  defaultValue={settings.archivePermanentDelete ?? "0"}
                  onChange={(e) => saveSetting("archivePermanentDelete", e.target.value)}
                >
                  <option value="0">No — move to archive folder (recommended)</option>
                  <option value="1">Yes — delete permanently</option>
                </select>
              </div>
            ),
          },
          {
            key: "overseerrWebhook",
            label: "Overseerr / Jellyseerr",
            description: "Fulfill requests approved in an external Overseerr/Jellyseerr instance",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  If you run Overseerr or Jellyseerr as your household's request UI instead of
                  AoNarr's own built-in Requests page, point its webhook notification at this URL
                  (Settings → Notifications → Webhook in Overseerr/Jellyseerr) — an approved
                  request is added to AoNarr's library and picked up by auto-search the same as
                  anything else, without needing to be Radarr/Sonarr-API-compatible.
                </p>
                <button type="button" className="secondary" onClick={showOverseerrWebhookUrl}>
                  Show webhook URL...
                </button>
                {overseerrWebhookUrl && (
                  <>
                    <input value={overseerrWebhookUrl} readOnly onFocus={(e) => e.target.select()} style={{ marginTop: 8 }} />
                    <button type="button" className="danger" onClick={regenerateOverseerrWebhookToken} style={{ marginTop: 8 }}>
                      Regenerate URL
                    </button>
                  </>
                )}
              </div>
            ),
          },
          {
            key: "discordRequests",
            label: "Discord Requests",
            description: "A /request slash command that adds media straight from Discord",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Lets anyone in your Discord server run <code>/request type:Movie title:...</code>{" "}
                  to add a movie or TV show, the same idea as Doplarr. Create an application at{" "}
                  <a href="https://discord.com/developers/applications" target="_blank" rel="noreferrer">
                    discord.com/developers/applications
                  </a>
                  , add a bot to it, and set the interactions endpoint URL below in that
                  application's "General Information" page. A guild ID scopes the command to one
                  server (usable within seconds) — leave it blank to register globally (can take
                  up to an hour to propagate everywhere the bot is added).
                </p>
                <label htmlFor="settings-interactions-endpoint-url-paste-into-dis-33">Interactions Endpoint URL (paste into Discord's application settings)</label>
                <input id="settings-interactions-endpoint-url-paste-into-dis-33" value={absoluteUrl("/api/discord/interactions")} readOnly onFocus={(e) => e.target.select()} />
                <label htmlFor="settings-bot-token-34">Bot token</label>
                <input id="settings-bot-token-34"
                  type="password"
                  key={settings.discordBotToken ?? "discord-bot-token-empty"}
                  defaultValue={settings.discordBotToken ?? ""}
                  onBlur={(e) => saveSetting("discordBotToken", e.target.value)}
                />
                <label htmlFor="settings-application-id-35">Application ID</label>
                <input id="settings-application-id-35"
                  key={settings.discordApplicationId ?? "discord-app-id-empty"}
                  defaultValue={settings.discordApplicationId ?? ""}
                  onBlur={(e) => saveSetting("discordApplicationId", e.target.value)}
                />
                <label htmlFor="settings-public-key-36">Public key</label>
                <input id="settings-public-key-36"
                  key={settings.discordPublicKey ?? "discord-public-key-empty"}
                  defaultValue={settings.discordPublicKey ?? ""}
                  onBlur={(e) => saveSetting("discordPublicKey", e.target.value)}
                />
                <label htmlFor="settings-guild-id-optional-blank-registers-global-37">Guild ID (optional — blank registers globally)</label>
                <input id="settings-guild-id-optional-blank-registers-global-37"
                  key={settings.discordGuildId ?? "discord-guild-id-empty"}
                  defaultValue={settings.discordGuildId ?? ""}
                  onBlur={(e) => saveSetting("discordGuildId", e.target.value)}
                />
                <button type="button" onClick={registerDiscordCommand} disabled={registeringDiscordCommand} style={{ marginTop: 8 }}>
                  {registeringDiscordCommand ? "Registering..." : "Register /request command"}
                </button>
              </div>
            ),
          },
          {
            key: "blocklist",
            label: "Blocklist",
            description: "Releases never auto-grabbed again for their item",
            badge: `${blocklistTotal} entr${blocklistTotal === 1 ? "y" : "ies"}`,
            badgeOk: blocklistTotal > 0,
            maxWidth: 720,
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.85rem", marginTop: 0 }}>
                  Releases blocklisted from a media item's search results — never auto-grabbed or shown as
                  grabbable again for that item. Add entries from a media item's search results page.
                </p>
                {blocklist.length === 0 && <p className="empty">Nothing blocklisted yet.</p>}
                {blocklist.length > 0 && (
                  <>
                    <button type="button" className="danger" onClick={clearBlocklist} style={{ marginBottom: 8 }}>
                      Clear all
                    </button>
                    {blocklistTotal > blocklist.length && (
                      <p style={{ color: "var(--muted)", fontSize: "0.85rem", marginTop: 0 }}>
                        Showing the newest {blocklist.length} of {blocklistTotal} — see the <Link to="/blocklist">Blocklist</Link> page
                        for the full list.
                      </p>
                    )}
                    <BlocklistTable entries={blocklist} onRemove={removeBlocklistEntry} />
                  </>
                )}
              </div>
            ),
          },
        ]}
      />
      {namingModalType &&
        (() => {
          const t = mediaTypes.find((mt) => mt.key === namingModalType)!;
          const templateKey = `naming${t.key.charAt(0).toUpperCase()}${t.key.slice(1)}Template`;
          const enabledKey = `namingEnabled${t.key.charAt(0).toUpperCase()}${t.key.slice(1)}`;
          // Must match the server's DEFAULT_SHAPE_TEMPLATES (services/naming.ts): it is shown when no
          // override is saved and is what "Reset to default" loads, so a mismatch gets saved as one.
          const shapeDefault =
            t.shape === "single"
              ? "{title} ({year})/{title} ({year})"
              : t.shape === "episodic"
              ? "{parentTitle}/Season {season:00}/{parentTitle} - S{season:00}E{episode:00} - {episodeTitle}"
              : "{parentTitle}/{childTitle}";
          const initialTemplate = settings[templateKey] ?? shapeDefault;
          return (
            <NamingSetupModal
              typeLabel={t.label}
              shape={t.shape}
              metadataProviders={t.metadataProviders}
              defaultTemplate={shapeDefault}
              initialTemplate={initialTemplate}
              initialEnabled={settings[enabledKey] !== "0"}
              onClose={() => setNamingModalType(null)}
              onSave={async (template, enabled) => {
                if (template !== initialTemplate) await saveSettingOrThrow(templateKey, template);
                await saveSettingOrThrow(enabledKey, enabled ? "1" : "0");
              }}
            />
          );
        })()}

      </div>
      <div style={{ display: tab === "indexers" ? undefined : "none" }}>
      <SettingsSectionTiles
        sections={[
          {
            key: "prowlarrSync",
            label: "Prowlarr Sync",
            description: "Mirror Prowlarr's indexer list into AoNarr",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Mirrors your Prowlarr instance's indexer list into AoNarr — searches go through
                  Prowlarr's own per-indexer proxy, so indexer credentials stay managed there. Runs on a
                  schedule (see Jobs), or sync immediately from the Indexers page.
                </p>
                <label htmlFor="settings-prowlarr-url-38">Prowlarr URL</label>
                <input id="settings-prowlarr-url-38"
                  key={settings.prowlarrUrl ?? "prowlarr-url-empty"}
                  defaultValue={settings.prowlarrUrl ?? ""}
                  placeholder="http://prowlarr:9696"
                  onBlur={(e) => saveSetting("prowlarrUrl", e.target.value)}
                />
                <label htmlFor="settings-prowlarr-api-key-39">Prowlarr API key</label>
                <input id="settings-prowlarr-api-key-39"
                  key={settings.prowlarrApiKey ?? "prowlarr-key-empty"}
                  defaultValue={settings.prowlarrApiKey ?? ""}
                  onBlur={(e) => saveSetting("prowlarrApiKey", e.target.value)}
                />
              </div>
            ),
          },
          {
            key: "jackettSync",
            label: "Jackett Sync",
            description: "Mirror Jackett's indexer list into AoNarr",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Mirrors your Jackett instance's configured indexer list into AoNarr — searches go through
                  Jackett's own per-indexer Torznab proxy, so indexer credentials stay managed there.
                  Jackett is torrent-only (no Usenet indexers). Runs on a schedule (see Jobs), or sync
                  immediately from the Indexers page.
                </p>
                <label htmlFor="settings-jackett-url-40">Jackett URL</label>
                <input id="settings-jackett-url-40"
                  key={settings.jackettUrl ?? "jackett-url-empty"}
                  defaultValue={settings.jackettUrl ?? ""}
                  placeholder="http://jackett:9117"
                  onBlur={(e) => saveSetting("jackettUrl", e.target.value)}
                />
                <label htmlFor="settings-jackett-api-key-41">Jackett API key</label>
                <input id="settings-jackett-api-key-41"
                  key={settings.jackettApiKey ?? "jackett-key-empty"}
                  defaultValue={settings.jackettApiKey ?? ""}
                  onBlur={(e) => saveSetting("jackettApiKey", e.target.value)}
                />
              </div>
            ),
          },
          {
            key: "flaresolverr",
            label: "FlareSolverr",
            description: "Bypass Cloudflare/bot-detection for specific indexers",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  For indexers behind Cloudflare or other bot-detection that block plain requests, point
                  this at a running{" "}
                  <a href="https://github.com/FlareSolverr/FlareSolverr" target="_blank" rel="noreferrer">
                    FlareSolverr
                  </a>{" "}
                  instance; then enable "Route requests through FlareSolverr" on the specific indexers that
                  need it. Indexers without it enabled are unaffected.
                </p>
                <label htmlFor="settings-flaresolverr-url-42">FlareSolverr URL</label>
                <input id="settings-flaresolverr-url-42"
                  key={settings.flaresolverrUrl ?? "flaresolverr-url-empty"}
                  defaultValue={settings.flaresolverrUrl ?? ""}
                  placeholder="http://flaresolverr:8191"
                  onBlur={(e) => saveSetting("flaresolverrUrl", e.target.value)}
                />
              </div>
            ),
          },
          {
            key: "socks5",
            label: "Proxy",
            description: "Route outbound requests through a SOCKS or HTTP proxy",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Routes the requests AoNarr makes to the internet (indexers, metadata providers,
                  notifications) through a SOCKS5, SOCKS4 or HTTP proxy. Leave blank to disable. Takes
                  effect immediately, no restart needed. Hosts on your own network (a download client, a
                  media server, Prowlarr) go straight out unless you turn that off below.
                </p>
                <label htmlFor="settings-proxy-url-43">Proxy URL</label>
                <input id="settings-proxy-url-43"
                  key={settings.socks5ProxyUrl ?? "socks5-empty"}
                  defaultValue={settings.socks5ProxyUrl ?? ""}
                  placeholder="socks5://user:pass@host:1080 or http://host:3128"
                  onBlur={(e) => saveSetting("socks5ProxyUrl", e.target.value)}
                />
                <label htmlFor="settings-proxy-bypass-local">Bypass proxy for local addresses</label>
                <select id="settings-proxy-bypass-local"
                  key={settings.proxyBypassLocal ?? "proxy-bypass-local-empty"}
                  defaultValue={settings.proxyBypassLocal ?? "1"}
                  onChange={(e) => saveSetting("proxyBypassLocal", e.target.value)}
                >
                  <option value="1">Yes (default): private and shared (100.64.x.x) addresses, localhost, single-word names and .local / .lan / .internal names</option>
                  <option value="0">No: send everything through the proxy</option>
                </select>
                <label htmlFor="settings-proxy-bypass-filter">Bypass list</label>
                <input id="settings-proxy-bypass-filter"
                  key={settings.proxyBypassFilter ?? "proxy-bypass-filter-empty"}
                  defaultValue={settings.proxyBypassFilter ?? ""}
                  placeholder="nas.example.com, *.corp.example, 192.0.2.0/24"
                  onBlur={(e) => saveSetting("proxyBypassFilter", e.target.value)}
                />
                <p style={{ color: "var(--muted)", fontSize: "0.8rem" }}>
                  Comma-separated host names, wildcards (*.example.com) and IPv4 ranges (192.0.2.0/24)
                  that also skip the proxy.
                </p>
              </div>
            ),
          },
          {
            key: "certificateValidation",
            label: "Certificate Validation",
            description: "Whether outbound HTTPS requests verify the server's TLS certificate",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Enabled by default (the safe setting). If a service on your own network uses a
                  self-signed certificate, choose "Disabled for local addresses": the check is skipped
                  only for private and shared (100.64.x.x) addresses, localhost, single-word names and .local / .lan / .internal names, and stays on for
                  the internet. "Disabled" skips it for every outbound request, so leave it enabled
                  unless you actually need it. Applies through the proxy above as well.
                </p>
                <label htmlFor="settings-certificate-validation-44">Certificate validation</label>
                <select id="settings-certificate-validation-44"
                  key={settings.tlsRejectUnauthorized ?? "tls-reject-empty"}
                  defaultValue={settings.tlsRejectUnauthorized ?? "1"}
                  onChange={(e) => saveSetting("tlsRejectUnauthorized", e.target.value)}
                >
                  <option value="1">Enabled (default)</option>
                  <option value="local">Disabled for local addresses</option>
                  <option value="0">Disabled</option>
                </select>
              </div>
            ),
          },
          {
            key: "quietHours",
            label: "Quiet Hours",
            description: "Pause the auto-search cycle during a daily window",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Skip the auto-search cycle during a daily time window — e.g. to avoid ISP throttling
                  overnight or grabbing while someone's actively streaming. Manual searches and grabs
                  still work normally; this only pauses the scheduled auto-search.
                </p>
                <label htmlFor="settings-enable-quiet-hours-45">Enable quiet hours</label>
                <select id="settings-enable-quiet-hours-45"
                  key={settings.quietHoursEnabled ?? "quiet-hours-enabled-empty"}
                  defaultValue={settings.quietHoursEnabled ?? "0"}
                  onChange={(e) => saveEnabledWithDefaults("quietHoursEnabled", e.target.value, {
                    quietHoursStart: { inputId: "settings-start-24h-local-time-46", fallback: "22:00" },
                    quietHoursEnd: { inputId: "settings-end-24h-local-time-47", fallback: "06:00" },
                  })}
                >
                  <option value="0">Disabled</option>
                  <option value="1">Enabled</option>
                </select>
                <label htmlFor="settings-start-24h-local-time-46">Start (24h, local time)</label>
                <input id="settings-start-24h-local-time-46"
                  type="time"
                  key={settings.quietHoursStart ?? "quiet-hours-start-empty"}
                  defaultValue={settings.quietHoursStart ?? "22:00"}
                  onBlur={(e) => saveSetting("quietHoursStart", e.target.value)}
                />
                <label htmlFor="settings-end-24h-local-time-47">End (24h, local time)</label>
                <input id="settings-end-24h-local-time-47"
                  type="time"
                  key={settings.quietHoursEnd ?? "quiet-hours-end-empty"}
                  defaultValue={settings.quietHoursEnd ?? "06:00"}
                  onBlur={(e) => saveSetting("quietHoursEnd", e.target.value)}
                />
              </div>
            ),
          },
          {
            key: "searchWindow",
            label: "Search Window",
            description: "Restrict auto-search to a daily window",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Beyond quiet hours (which just pauses inside a window), this restricts auto-search to
                  only run inside a daily window — e.g. "only between 2am and 6am" — instead of every
                  interval around the clock. Manual searches are unaffected. Independent of Quiet Hours;
                  configuring both is redundant but harmless.
                </p>
                <label htmlFor="settings-enable-search-window-48">Enable search window</label>
                <select id="settings-enable-search-window-48"
                  key={settings.searchWindowEnabled ?? "search-window-enabled-empty"}
                  defaultValue={settings.searchWindowEnabled ?? "0"}
                  onChange={(e) => saveEnabledWithDefaults("searchWindowEnabled", e.target.value, {
                    searchWindowStart: { inputId: "settings-start-24h-local-time-49", fallback: "02:00" },
                    searchWindowEnd: { inputId: "settings-end-24h-local-time-50", fallback: "06:00" },
                  })}
                >
                  <option value="0">Disabled</option>
                  <option value="1">Enabled</option>
                </select>
                <label htmlFor="settings-start-24h-local-time-49">Start (24h, local time)</label>
                <input id="settings-start-24h-local-time-49"
                  type="time"
                  key={settings.searchWindowStart ?? "search-window-start-empty"}
                  defaultValue={settings.searchWindowStart ?? "02:00"}
                  onBlur={(e) => saveSetting("searchWindowStart", e.target.value)}
                />
                <label htmlFor="settings-end-24h-local-time-50">End (24h, local time)</label>
                <input id="settings-end-24h-local-time-50"
                  type="time"
                  key={settings.searchWindowEnd ?? "search-window-end-empty"}
                  defaultValue={settings.searchWindowEnd ?? "06:00"}
                  onBlur={(e) => saveSetting("searchWindowEnd", e.target.value)}
                />
              </div>
            ),
          },
          {
            key: "autoUpgrade",
            label: "Auto Upgrade",
            description: "Automatically re-search items below their quality cutoff",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Each quality profile's cutoff normally only matters going forward — anything already
                  downloaded below it just stays as-is unless someone notices and re-searches by hand.
                  Turning this on runs that re-search automatically on a schedule (Jobs page), stopping
                  at each item's cutoff. Off by default since it uses the same indexer/download-client
                  capacity as any other search.
                </p>
                <label htmlFor="settings-enable-auto-upgrade-51">Enable auto upgrade</label>
                <select id="settings-enable-auto-upgrade-51"
                  key={settings.autoUpgradeEnabled ?? "auto-upgrade-enabled-empty"}
                  defaultValue={settings.autoUpgradeEnabled ?? "0"}
                  onChange={(e) => saveSetting("autoUpgradeEnabled", e.target.value)}
                >
                  <option value="0">Disabled</option>
                  <option value="1">Enabled</option>
                </select>
              </div>
            ),
          },
          {
            key: "failedDownloadHandling",
            label: "Failed Download Handling",
            description: "What happens after a grab fails or can't be imported",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  <strong>Blocklist and search again</strong> (default) automatically tries the
                  next-best release, up to the retry limit below, before giving up and notifying.{" "}
                  <strong>Blocklist only</strong> just blocklists the failed release and notifies —
                  no automatic retry, the next scheduled auto-search (or a manual search) picks it
                  up instead.
                </p>
                <label htmlFor="settings-behavior-52">Behavior</label>
                <select id="settings-behavior-52"
                  key={settings.failedDownloadBehavior ?? "failed-behavior-empty"}
                  defaultValue={settings.failedDownloadBehavior ?? "blocklistAndSearch"}
                  onChange={(e) => saveSetting("failedDownloadBehavior", e.target.value)}
                >
                  <option value="blocklistAndSearch">Blocklist and search again (default)</option>
                  <option value="blocklistOnly">Blocklist only</option>
                </select>
                <label htmlFor="settings-max-automatic-retries-53">Max automatic retries</label>
                <input id="settings-max-automatic-retries-53"
                  type="number"
                  min={0}
                  key={settings.maxAutoRetries ?? "max-retries-empty"}
                  defaultValue={settings.maxAutoRetries ?? "2"}
                  onBlur={(e) => saveSetting("maxAutoRetries", e.target.value)}
                />
              </div>
            ),
          },
          {
            key: "importStrategy",
            label: "Import Strategy",
            description: "Move, hardlink, or symlink files into the library",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  <strong>Auto</strong> decides per download, as Sonarr's Auto mode does: a torrent is
                  hardlinked (a copy where a hardlink is not possible) so it keeps seeding until its seed
                  goal, and a usenet or direct download is moved. Set the seed goals under Seed Goal
                  Cleanup and on each indexer.{" "}
                  <strong>Move</strong> (default) renames the downloaded file into place — the
                  usual behavior, and the source file is gone from the downloads folder afterward.{" "}
                  <strong>Hardlink</strong> is Sonarr/Radarr's real "Use Hard links instead of
                  Copy" option: the library file and the still-seeding torrent file share the same
                  disk data (no duplicate space), falling back to a copy (source left alone, still
                  seedable) if they're on different filesystems, since a hardlink can't cross
                  filesystems. <strong>Symlink</strong> is what makes a debrid/rclone-mounted setup
                  (Zurg, Decypharr, Riven, etc.) actually usable — the "download" is really a
                  remote-mounted virtual file, and the library entry just points at it instead of
                  physically copying a multi-GB file that was never local to begin with.
                </p>
                <label htmlFor="settings-strategy-54">Strategy</label>
                <select id="settings-strategy-54"
                  key={settings.importStrategy ?? "import-strategy-empty"}
                  defaultValue={settings.importStrategy ?? "move"}
                  onChange={(e) => saveSetting("importStrategy", e.target.value)}
                >
                  <option value="move">Move</option>
                  <option value="auto">Auto — hardlink torrents, move the rest</option>
                  <option value="hardlink">Hardlink</option>
                  <option value="symlink">Symlink</option>
                </select>
              </div>
            ),
          },
          {
            key: "downloadCleanup",
            label: "Download Cleanup",
            description: "Remove finished downloads from the client and downloads folder",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Once a download is done with — imported successfully, or failed at the download
                  client itself with nothing worth keeping — AoNarr removes it from the download
                  client (qBittorrent, SABnzbd, NZBGet, Transmission, Deluge, slskd, a
                  debrid account and a watch folder's output; yt-dlp and direct downloads have nothing to remove) and deletes its now-unneeded release folder from the downloads directory.
                  Both skipped automatically when Import Strategy above is Hardlink or Symlink,
                  since those need the original download to keep existing. A download that failed{" "}
                  <em>after</em> completing (an import error, not a client-side failure) is never
                  touched — its file is left in place for Manual import....
                </p>
                <label htmlFor="settings-remove-completed-downloads-55">Remove completed downloads</label>
                <select id="settings-remove-completed-downloads-55"
                  key={settings.removeCompletedDownloads ?? "remove-completed-empty"}
                  defaultValue={settings.removeCompletedDownloads ?? "1"}
                  onChange={(e) => saveSetting("removeCompletedDownloads", e.target.value)}
                >
                  <option value="1">Enabled</option>
                  <option value="0">Disabled</option>
                </select>
                <label htmlFor="settings-debrid-cleanup">Remove finished downloads from a debrid account</label>
                <select id="settings-debrid-cleanup"
                  key={settings.debridCleanup ?? "debrid-cleanup-empty"}
                  defaultValue={settings.debridCleanup ?? "1"}
                  onChange={(e) => saveSetting("debridCleanup", e.target.value)}
                >
                  <option value="1">Enabled</option>
                  <option value="0">Disabled</option>
                </select>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Removes the entry AoNarr's grab created. If your account already held the same torrent, a
                  provider may answer with that entry, and it is removed too — turn this off if you keep
                  things in the account that AoNarr may also grab.
                </p>
                <label htmlFor="settings-redownload-interactive">Redownload a failed release that was picked by hand</label>
                <select id="settings-redownload-interactive"
                  key={settings.redownloadFailedInteractive ?? "redownload-interactive-empty"}
                  defaultValue={settings.redownloadFailedInteractive ?? "1"}
                  onChange={(e) => saveSetting("redownloadFailedInteractive", e.target.value)}
                >
                  <option value="1">Yes — search for another release</option>
                  <option value="0">No — only tell me it failed</option>
                </select>
                <label htmlFor="settings-remove-failed-downloads-56">Remove failed downloads</label>
                <select id="settings-remove-failed-downloads-56"
                  key={settings.removeFailedDownloads ?? "remove-failed-empty"}
                  defaultValue={settings.removeFailedDownloads ?? "1"}
                  onChange={(e) => saveSetting("removeFailedDownloads", e.target.value)}
                >
                  <option value="1">Enabled</option>
                  <option value="0">Disabled</option>
                </select>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Removes the failed download from the client's queue. NZBGet deletes the half-downloaded
                  files only if its own DeleteCleanupDisk setting says so.
                </p>
              </div>
            ),
          },
          {
            key: "seedGoalCleanup",
            label: "Seed Goal Cleanup",
            description: "Remove a torrent from the client once it's met a seed ratio/time goal",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Runs hourly against every qBittorrent and Transmission client (Deluge has no seed goal
                  cleanup). Only removes the torrent from the client's own queue — never touches the file
                  AoNarr already imported into the library. Leave either field blank to not gate
                  on it; leave both blank to disable this entirely (the default).
                </p>
                <label htmlFor="settings-seed-ratio-goal-57">Seed ratio goal</label>
                <input id="settings-seed-ratio-goal-57"
                  type="number"
                  step="0.1"
                  key={settings.torrentSeedRatioGoal ?? "seed-ratio-empty"}
                  defaultValue={settings.torrentSeedRatioGoal ?? ""}
                  placeholder="e.g. 1.0"
                  onBlur={(e) => saveSetting("torrentSeedRatioGoal", e.target.value)}
                />
                <label htmlFor="settings-seed-time-goal-hours-58">Seed time goal (hours)</label>
                <input id="settings-seed-time-goal-hours-58"
                  type="number"
                  key={settings.torrentSeedTimeGoalHours ?? "seed-time-empty"}
                  defaultValue={settings.torrentSeedTimeGoalHours ?? ""}
                  placeholder="e.g. 72"
                  onBlur={(e) => saveSetting("torrentSeedTimeGoalHours", e.target.value)}
                />
              </div>
            ),
          },
          {
            key: "writeAudioTagsOnImport",
            label: "Write Audio Tags",
            description: "Lidarr-style retagging — writes tags into music and audiobook files (MP3, FLAC, M4A/M4B, OGG, Opus)",
            render: () => <AudioTagsEditor settings={settings} saveSetting={saveSetting} />,
          },
          {
            key: "musicAlbumTypes",
            label: "Music Album Types",
            description: "Which MusicBrainz release-group types to fetch for an artist",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Comma-separated: <code>album</code>, <code>ep</code>, <code>single</code>,{" "}
                  <code>broadcast</code>, <code>other</code>. Defaults to <code>album</code> only
                  (AoNarr's previous, hardcoded behavior) — add more to also pull an artist's
                  EPs/singles/live broadcasts. Applies the next time an artist's albums are fetched
                  (add, or a re-fetch), not retroactively to already-added artists.
                </p>
                <label htmlFor="settings-album-types-60">Album types</label>
                <input id="settings-album-types-60"
                  key={settings.musicAlbumTypes ?? "album-types-empty"}
                  defaultValue={settings.musicAlbumTypes ?? "album"}
                  placeholder="album"
                  onBlur={(e) => saveSetting("musicAlbumTypes", e.target.value)}
                />
              </div>
            ),
          },
          {
            key: "metadataProfiles",
            label: "Metadata Profiles",
            description: "Which releases an artist or author lists: release types, left-out extras, box sets",
            render: () => <MetadataProfilesEditor />,
          },
          {
            key: "ytdlpExtras",
            label: "YouTube Downloads (yt-dlp)",
            description: "Download archive, SponsorBlock, and subtitle options for yt-dlp clients",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Applies to every yt-dlp download client configured under Download Clients.
                </p>
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="checkbox"
                    style={{ width: "auto" }}
                    checked={settings.ytdlpDownloadArchiveEnabled === "1"}
                    onChange={(e) => saveSetting("ytdlpDownloadArchiveEnabled", e.target.checked ? "1" : "0")}
                  />
                  Use a download archive (never re-download a video already grabbed once, even
                  across restarts)
                </label>
                <label htmlFor="settings-sponsorblock-categories-to-remove-comma--61">SponsorBlock categories to remove (comma-separated; blank = disabled)</label>
                <input id="settings-sponsorblock-categories-to-remove-comma--61"
                  key={settings.ytdlpSponsorBlockCategories ?? "sponsorblock-empty"}
                  defaultValue={settings.ytdlpSponsorBlockCategories ?? ""}
                  placeholder="sponsor,selfpromo,interaction"
                  onBlur={(e) => saveSetting("ytdlpSponsorBlockCategories", e.target.value)}
                />
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="checkbox"
                    style={{ width: "auto" }}
                    checked={settings.ytdlpEmbedSubtitles === "1"}
                    onChange={(e) => saveSetting("ytdlpEmbedSubtitles", e.target.checked ? "1" : "0")}
                  />
                  Fetch and embed subtitles (including auto-generated) via yt-dlp itself
                </label>
                <label htmlFor="settings-subtitle-languages-62">Subtitle languages</label>
                <input id="settings-subtitle-languages-62"
                  key={settings.ytdlpSubtitleLangs ?? "sub-langs-empty"}
                  defaultValue={settings.ytdlpSubtitleLangs ?? "en"}
                  placeholder="en"
                  onBlur={(e) => saveSetting("ytdlpSubtitleLangs", e.target.value)}
                />
              </div>
            ),
          },
          {
            key: "writeNfoOnImport",
            label: "Metadata Files (NFO and pictures)",
            description: "Kodi/Jellyfin/Emby/Plex files beside the media: NFO files, posters, fanart, season posters, episode and album pictures",
            render: () => <MetadataFilesSettings settings={settings} saveSetting={saveSetting} />,
          },
          {
            key: "skipFreeSpaceCheck",
            label: "Skip Free Space Check",
            description: "Whether an import is allowed to fill the destination drive to zero",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  On by default, the check runs: an import that would leave the destination
                  filesystem with less free space than the file being placed is refused (the file
                  stays queued instead). Turn this off only if the check is giving false positives
                  for your setup (e.g. a filesystem that misreports free space).
                </p>
                <label htmlFor="settings-free-space-check-64">Free space check</label>
                <select id="settings-free-space-check-64"
                  key={settings.skipFreeSpaceCheck ?? "skip-free-space-empty"}
                  defaultValue={settings.skipFreeSpaceCheck ?? "0"}
                  onChange={(e) => saveSetting("skipFreeSpaceCheck", e.target.value)}
                >
                  <option value="0">Run the check (default)</option>
                  <option value="1">Skip the check</option>
                </select>
              </div>
            ),
          },
          {
            key: "createEmptyFoldersOnAdd",
            label: "Create Empty Folders",
            description: "Create a library folder as soon as an item is added, not on first import",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Off by default. When on, adding a new monitored item creates its top-level
                  library folder immediately — useful if you (or another tool) want to see/drop
                  into the folder before anything's actually been downloaded yet. Only the item's
                  own top-level folder is created, not season/episode subfolders.
                </p>
                <label htmlFor="settings-create-empty-folders-65">Create empty folders</label>
                <select id="settings-create-empty-folders-65"
                  key={settings.createEmptyFoldersOnAdd ?? "create-empty-folders-empty"}
                  defaultValue={settings.createEmptyFoldersOnAdd ?? "0"}
                  onChange={(e) => saveSetting("createEmptyFoldersOnAdd", e.target.value)}
                >
                  <option value="0">Disabled</option>
                  <option value="1">Enabled</option>
                </select>
              </div>
            ),
          },
          {
            key: "fileHandling",
            label: "File Handling",
            description: "Scan on add, folders on delete, file dates, extra files, rejected files, media info, import script, episode titles, naming style",
            render: () => {
              const choice = (key: string, label: string, fallback: string, options: [string, string][]) => (
                <>
                  <label htmlFor={`settings-fh-${key}`}>{label}</label>
                  <select id={`settings-fh-${key}`} key={settings[key] ?? `${key}-empty`} defaultValue={settings[key] ?? fallback} onChange={(e) => saveSetting(key, e.target.value)}>
                    {options.map(([value, text]) => (
                      <option key={value} value={value}>
                        {text}
                      </option>
                    ))}
                  </select>
                </>
              );
              const text = (key: string, label: string, placeholder: string) => (
                <>
                  <label htmlFor={`settings-fh-${key}`}>{label}</label>
                  <input id={`settings-fh-${key}`} key={settings[key] ?? `${key}-empty`} defaultValue={settings[key] ?? ""} placeholder={placeholder} onBlur={(e) => saveSetting(key, e.target.value)} />
                </>
              );
              const help = (note: string) => <p style={{ color: "var(--muted)", fontSize: "0.75rem", margin: "0.15rem 0 0.6rem" }}>{note}</p>;
              return (
                <div>
                  <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                    How AoNarr treats files around an import, after Sonarr and Radarr. Nothing here changes a file that is already in the library.
                  </p>
                  {choice("scanOnAdd", "Scan the disk when a title is added", "1", [["1", "On: link files that are already there (default)"], ["0", "Off"]])}
                  {choice("discographyGrabs", "Download an artist's discography", "1", [["1", "On: when two or more albums are missing, one discography fills them (default)"], ["0", "Off: albums are searched one by one"]])}
                  {choice("discographyFallbackSingle", "Look for a discography when one album is missing", "0", [["0", "Off (default)"], ["1", "On: when one album is missing and its own search found nothing, also look for a discography"]])}
                  {help("Automatic search only, and only after the album's own search found no usable release. The discography is looked for once per wait of the artist's search backoff, one that holds an album that is not out yet is never taken, and a discography that covers more than 15 albums is not taken this way. RSS feeds and IRC announces take a discography whenever the setting above is on, with two or more albums missing.")}
                  {choice("collectionGrabs", "Download an author's complete collection", "1", [["1", "On: when three or more books are missing, one collection (\"Complete Works\", \"Books 1-12\") fills them (default)"], ["0", "Off: books are searched one by one"]])}
                  {help("A collection is taken automatically only when it names the author, holds an ebook format, and would add at least three missing books that are at least 30% of the books it covers. A collection picked by hand has no minimum. Files in it are matched to your books by name; any that do not match one book stay in the download.")}
                  {choice("removeFolderOnDelete", "Delete with files also takes the title's folder", "1", [["1", "On: the folder and everything in it, files that are not in the library included (default)"], ["0", "Off: only the files in the library"]])}
                  {choice("deleteEmptyFolders", "Remove folders left empty by deleting one file", "0", [["0", "Off (default)"], ["1", "On"]])}
                  {choice("fileDate", "Date imported files by", "none", [["none", "The download time (default)"], ["localAirDate", "The air date (local time)"], ["utcAirDate", "The air date (UTC)"]])}
                  {choice("importExtraFiles", "Import subtitles that came with the release", "0", [["0", "Off (default)"], ["1", "On"]])}
                  {text("importExtraFileExtensions", "Extra file extensions (comma separated)", "srt")}
                  {choice("rejectDangerousFiles", "Leave downloads that hold a program or script", "1", [["1", "On: .exe, .bat, .scr ... (default)"], ["0", "Off"]])}
                  {text("rejectedFileExtensions", "Also reject these extensions", "e.g. xyz, ass")}
                  {text("scanPathAllowList", "Folders a scan command may read (comma separated)", "e.g. /data/torrents, /mnt/user/downloads")}
                  {help("The Downloaded Episodes, Movies, Albums and Books Scan commands of the Sonarr, Radarr, Lidarr and Readarr API import a path they are given. A path is taken only inside the downloads folder, the local side of a remote path mapping, or a folder listed here (absolute paths; empty by default). It must exist, hold no .., and not be inside a library root folder; links are never followed.")}
                  {choice("importProbeChecks", "Leave a sample or a file with no audio", "1", [["1", "On: probe the file first (default)"], ["0", "Off"]])}
                  {choice("enableMediaInfo", "Analyse video files", "1", [["1", "On: read each file with ffprobe on import and scan (default)"], ["0", "Off"]])}
                  {help(
                    "Off skips ffprobe on import and library scan, which helps on a slow network share. The media info shown for a file stays empty, the sample and no-audio checks above then rely on the file name alone, and a release with no quality in its name is judged by the name only. The corrupt-media check, Re-analyse and the other tools you start yourself still read files."
                  )}
                  {choice("useScriptImport", "Use a custom import script", "0", [["0", "Off (default)"], ["1", "On: the script places each video file"]])}
                  {text("scriptImportPath", "Import script (path inside the container)", "/config/scripts/import.sh")}
                  {help(
                    "Runs in place of the move, copy or hardlink, with the source path and the destination AoNarr would use as its two arguments, and the title, ids, quality, release group and episodes as AONARR_* environment variables (Sonarr_* and Radarr_* names too). It must exit 0 and print [MoveStatus] MoveComplete (the default), DeferMove (AoNarr moves the file as usual) or RenameRequested (AoNarr renames the file to the destination), and may print [MediaFile] <path> when it put the file somewhere other than the destination. Any other exit code, or more than five minutes, fails the import and the download stays put. The file must be executable (chmod +x) and inside the container. The script must finish its work before it exits and must not leave anything running in the background: when it is stopped, everything it started is stopped with it. Applies to movies, shows and anime, not to music or books."
                  )}
                  {choice("episodeTitleRequired", "Wait for an episode's title", "never", [["never", "Never: import at once (default)"], ["bulkSeasonReleases", "Only for bulk season releases"], ["always", "Always"]])}
                  {help(
                    "When the naming format has {Episode Title} in it, a download whose episode aired in the last two days and has no title yet (empty, TBA, or Episode N) waits instead of being named after the placeholder. It is tried again every ten minutes, and goes ahead once the title is known or two days have passed since the air date. Bulk season releases means four or more episodes of the season dated the same day as the file's first episode. Under Always, an episode with no air date and no title waits until it has a title or this setting is switched off. Manual imports never wait. Sonarr's own default is Always."
                  )}
                  {choice("namingMultiEpisodeStyle", "Multi-episode file names", "range", [["range", "01-02 (default)"], ["prefixedRange", "01-E02"], ["extend", "01-02-03"], ["repeat", "01E02E03"]])}
                  {choice("namingColonReplacement", "A colon in a title becomes", "spaceDashSpace", [["spaceDashSpace", "space dash space (default)"], ["smart", "smart"], ["dash", "dash"], ["spaceDash", "space dash"], ["delete", "nothing"]])}
                  {choice("namingReplaceIllegalChars", "Characters a Windows share can't hold", "1", [["1", "Remove them (default)"], ["0", "Keep them (Linux file systems only)"]])}
                </div>
              );
            },
          },
          {
            key: "unmonitorDeletedFiles",
            label: "Unmonitor Deleted Files",
            description: "Whether a file that vanished from disk also gets unmonitored",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  A nightly check now notices when a file AoNarr had on record has disappeared
                  from disk (deleted outside AoNarr, a bad mount, etc.) and corrects its "has file"
                  status either way. This setting only controls whether it's also unmonitored — off
                  by default, left monitored, so it gets auto-re-searched and redownloaded like any
                  other missing item, versus unmonitored, so AoNarr won't automatically try to get
                  it back.
                </p>
                <label htmlFor="settings-unmonitor-on-delete-66">Unmonitor on delete</label>
                <select id="settings-unmonitor-on-delete-66"
                  key={settings.unmonitorDeletedFiles ?? "unmonitor-deleted-empty"}
                  defaultValue={settings.unmonitorDeletedFiles ?? "0"}
                  onChange={(e) => saveSetting("unmonitorDeletedFiles", e.target.value)}
                >
                  <option value="0">Stay monitored (default)</option>
                  <option value="1">Unmonitor</option>
                </select>
              </div>
            ),
          },
          {
            key: "filePermissions",
            label: "File Permissions",
            description: "chmod/chown newly imported files and folders",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Applies to every file/folder AoNarr creates on import or rename — useful when
                  another app (Plex, Jellyfin, a file browser) reads the library under a different
                  user/group than AoNarr runs as. Chown only takes effect if the AoNarr container
                  itself is running as root; a permission-denied chown/chmod is logged and skipped
                  rather than failing the import.
                </p>
                <label htmlFor="settings-enable-67">Enable</label>
                <select id="settings-enable-67"
                  key={settings.setPermissionsEnabled ?? "set-perms-enabled-empty"}
                  defaultValue={settings.setPermissionsEnabled ?? "0"}
                  onChange={(e) => saveEnabledWithDefaults("setPermissionsEnabled", e.target.value, {
                    fileChmod: { inputId: "settings-file-chmod-octal-e-g-644-68", fallback: "644" },
                    folderChmod: { inputId: "settings-folder-chmod-octal-e-g-755-69", fallback: "755" },
                  })}
                >
                  <option value="0">Disabled</option>
                  <option value="1">Enabled</option>
                </select>
                <label htmlFor="settings-file-chmod-octal-e-g-644-68">File chmod (octal, e.g. 644)</label>
                <input id="settings-file-chmod-octal-e-g-644-68"
                  key={settings.fileChmod ?? "file-chmod-empty"}
                  defaultValue={settings.fileChmod ?? "644"}
                  placeholder="644"
                  style={{ maxWidth: 120 }}
                  onBlur={(e) => saveSetting("fileChmod", e.target.value.trim())}
                />
                <label htmlFor="settings-folder-chmod-octal-e-g-755-69">Folder chmod (octal, e.g. 755)</label>
                <input id="settings-folder-chmod-octal-e-g-755-69"
                  key={settings.folderChmod ?? "folder-chmod-empty"}
                  defaultValue={settings.folderChmod ?? "755"}
                  placeholder="755"
                  style={{ maxWidth: 120 }}
                  onBlur={(e) => saveSetting("folderChmod", e.target.value.trim())}
                />
                <label htmlFor="settings-chown-uid-blank-don-t-chown-70">Chown UID (blank = don't chown)</label>
                <input id="settings-chown-uid-blank-don-t-chown-70"
                  key={settings.chownUid ?? "chown-uid-empty"}
                  defaultValue={settings.chownUid ?? ""}
                  placeholder="1000"
                  style={{ maxWidth: 120 }}
                  onBlur={(e) => saveSetting("chownUid", e.target.value.trim())}
                />
                <label htmlFor="settings-chown-gid-blank-don-t-chown-71">Chown GID (blank = don't chown)</label>
                <input id="settings-chown-gid-blank-don-t-chown-71"
                  key={settings.chownGid ?? "chown-gid-empty"}
                  defaultValue={settings.chownGid ?? ""}
                  placeholder="1000"
                  style={{ maxWidth: 120 }}
                  onBlur={(e) => saveSetting("chownGid", e.target.value.trim())}
                />
              </div>
            ),
          },
          {
            key: "comicImageConvert",
            label: "Comic Image Re-encoding",
            description: "Shrink CBZ page images on import (WebP/JPEG)",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Re-encodes every page image inside a newly-imported CBZ, usually shrinking
                  library size substantially at little to no visible quality loss. CBZ only — CBR
                  (RAR) archives are left alone, since RAR has no free/open writer to rewrite one
                  with. Applies to Comics and Manga; a failed re-encode (a corrupt page image) is
                  logged and skipped rather than failing the import.
                </p>
                <label htmlFor="settings-enable-72">Enable</label>
                <select id="settings-enable-72"
                  key={settings.comicImageConvertEnabled ?? "comic-convert-enabled-empty"}
                  defaultValue={settings.comicImageConvertEnabled ?? "0"}
                  onChange={(e) => saveSetting("comicImageConvertEnabled", e.target.value)}
                >
                  <option value="0">Disabled</option>
                  <option value="1">Enabled</option>
                </select>
                <label htmlFor="settings-format-73">Format</label>
                <select id="settings-format-73"
                  key={settings.comicImageFormat ?? "comic-format-empty"}
                  defaultValue={settings.comicImageFormat ?? "webp"}
                  onChange={(e) => saveSetting("comicImageFormat", e.target.value)}
                >
                  <option value="webp">WebP (smaller, needs a WebP-aware reader)</option>
                  <option value="jpeg">JPEG (safer compatibility, less savings)</option>
                </select>
                <label htmlFor="settings-quality-1-100-74">Quality (1-100)</label>
                <input id="settings-quality-1-100-74"
                  type="number"
                  min={1}
                  max={100}
                  style={{ maxWidth: 120 }}
                  key={settings.comicImageQuality ?? "comic-quality-empty"}
                  defaultValue={settings.comicImageQuality ?? "82"}
                  onBlur={(e) => saveSetting("comicImageQuality", e.target.value)}
                />
              </div>
            ),
          },
          {
            key: "autoRequestFromWatchHistory",
            label: "Auto-Request from Watch History",
            description: "Automatically add movies/shows similar to what's actually been watched",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  The Recommendations page already suggests titles similar to what's actually been
                  watched (via your configured media server's watch history, not just what's been
                  added) — this closes the loop by automatically adding the top few every run,
                  instead of requiring someone to browse and click "Add" by hand. Deliberately only
                  acts on the watch-history basis, never "because you added X" — what's in the
                  library says nothing about whether anyone wanted it.
                </p>
                <label htmlFor="settings-enable-75">Enable</label>
                <select id="settings-enable-75"
                  key={settings.autoRequestFromWatchHistoryEnabled ?? "auto-request-enabled-empty"}
                  defaultValue={settings.autoRequestFromWatchHistoryEnabled ?? "0"}
                  onChange={(e) => saveSetting("autoRequestFromWatchHistoryEnabled", e.target.value)}
                >
                  <option value="0">Disabled</option>
                  <option value="1">Enabled</option>
                </select>
                <label htmlFor="settings-max-additions-per-run-76">Max additions per run</label>
                <input id="settings-max-additions-per-run-76"
                  type="number"
                  min={1}
                  style={{ maxWidth: 120 }}
                  key={settings.autoRequestFromWatchHistoryLimit ?? "auto-request-limit-empty"}
                  defaultValue={settings.autoRequestFromWatchHistoryLimit ?? "3"}
                  onBlur={(e) => saveSetting("autoRequestFromWatchHistoryLimit", e.target.value)}
                />
              </div>
            ),
          },
          {
            key: "stalledDownloads",
            label: "Stalled Downloads",
            description: "Drop and retry downloads stuck with no progress",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  A download with no progress for longer than this gets dropped from the queue and
                  retried with the next-best release (same as a failed grab) — schedule for the cleanup
                  job itself is on the Jobs page.
                </p>
                <label htmlFor="settings-stalled-after-hours-77">Stalled after (hours)</label>
                <input id="settings-stalled-after-hours-77"
                  type="number"
                  style={{ maxWidth: 120 }}
                  key={settings.stalledDownloadHours ?? "stalled-hours-empty"}
                  defaultValue={settings.stalledDownloadHours ?? "6"}
                  onBlur={(e) => saveSetting("stalledDownloadHours", e.target.value)}
                />
                <label htmlFor="settings-blackhole-gives-up-after-hours-78" style={{ marginTop: 12 }}>Blackhole gives up after (hours)</label>
                <input id="settings-blackhole-gives-up-after-hours-78"
                  type="number"
                  min={1}
                  style={{ maxWidth: 120 }}
                  key={settings.blackholeTimeoutHours ?? "blackhole-hours-empty"}
                  defaultValue={settings.blackholeTimeoutHours ?? "168"}
                  onBlur={(e) => saveSetting("blackholeTimeoutHours", e.target.value)}
                />
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginBottom: 0 }}>
                  How long a release dropped in a Blackhole watch folder may wait for its output to appear in the downloads folder. After that
                  it is marked failed for you to import by hand (nothing is blocklisted). Output that is still being written is never given up on.
                </p>
              </div>
            ),
          },
        ]}
      />
      </div>
      <div style={{ display: tab === "library" ? undefined : "none" }}>
      <SettingsSectionTiles
        sections={[
          {
            key: "traktListSync",
            label: "Trakt List Sync",
            description: "Auto-add anything new in a public Trakt list",
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Point this at a public Trakt list or watchlist URL (e.g.{" "}
                  <code>https://trakt.tv/users/you/lists/to-watch</code> or{" "}
                  <code>https://trakt.tv/users/you/watchlist</code>) and AoNarr adds anything new in it as
                  a monitored movie or TV show — reuses the Trakt Client ID set under Metadata
                  Providers. Runs every 12 hours; never removes items the list no longer has.
                </p>
                <label htmlFor="settings-enable-trakt-sync-78">Enable Trakt sync</label>
                <select id="settings-enable-trakt-sync-78"
                  key={settings.traktSyncEnabled ?? "trakt-sync-enabled-empty"}
                  defaultValue={settings.traktSyncEnabled ?? "0"}
                  onChange={(e) => saveSetting("traktSyncEnabled", e.target.value)}
                >
                  <option value="0">Disabled</option>
                  <option value="1">Enabled</option>
                </select>
                <label htmlFor="settings-list-url-79">List URL</label>
                <input id="settings-list-url-79"
                  key={settings.traktSyncUrl ?? "trakt-sync-url-empty"}
                  defaultValue={settings.traktSyncUrl ?? ""}
                  placeholder="https://trakt.tv/users/you/lists/to-watch"
                  onBlur={(e) => saveSetting("traktSyncUrl", e.target.value)}
                />
              </div>
            ),
          },
          ...rootFolders.map((f) => ({
            key: `rootFolder-${f.id}`,
            label: f.name?.trim() || f.path,
            description: mediaTypes.find((t) => t.key === f.mediaType)?.label ?? f.mediaType,
            badge:
              typeof f.percentUsed === "number" && f.quotaPercent != null && f.percentUsed >= f.quotaPercent
                ? `${Math.round(f.percentUsed)}% used — over quota`
                : typeof f.freeBytes === "number"
                  ? `${formatBytes(f.freeBytes)} free`
                  : undefined,
            badgeOk: !(typeof f.percentUsed === "number" && f.quotaPercent != null && f.percentUsed >= f.quotaPercent),
            maxWidth: 480,
            render: () => (
              <div className="form-panel">
                <label htmlFor="settings-name-optional-shown-on-this-tile-instead-80">Name (optional — shown on this tile instead of the path)</label>
                <input id="settings-name-optional-shown-on-this-tile-instead-80"
                  key={f.name ?? `root-folder-name-empty-${f.id}`}
                  defaultValue={f.name ?? ""}
                  placeholder={f.path}
                  onBlur={(e) => updateFolderQuota(f.id, "name", e.target.value)}
                />
                <label htmlFor="settings-path-81">Path</label>
                <input id="settings-path-81" value={f.path} disabled />
                <label htmlFor="settings-media-type-82">Media type</label>
                <input id="settings-media-type-82" value={mediaTypes.find((t) => t.key === f.mediaType)?.label ?? f.mediaType} disabled />
                <label htmlFor="settings-free-space-83">Free space</label>
                <input id="settings-free-space-83" value={typeof f.freeBytes === "number" ? formatBytes(f.freeBytes) : "unknown"} disabled />
                <label htmlFor="settings-quota-pause-warn-when-used-space-reaches-84">Quota % (pause/warn when used space reaches this)</label>
                <input id="settings-quota-pause-warn-when-used-space-reaches-84"
                  type="number"
                  defaultValue={f.quotaPercent ?? ""}
                  placeholder="off"
                  onBlur={(e) => updateFolderQuota(f.id, "quotaPercent", e.target.value === "" ? null : Number(e.target.value))}
                />
                <label htmlFor="settings-minimum-free-space-gb-health-warning-bel-85">Minimum free space (GB) — grabs pause and a health warning shows below this, independent of quota %</label>
                <input id="settings-minimum-free-space-gb-health-warning-bel-85"
                  type="number"
                  defaultValue={f.minFreeSpaceGb ?? ""}
                  placeholder="off"
                  onBlur={(e) => updateFolderQuota(f.id, "minFreeSpaceGb", e.target.value === "" ? null : Number(e.target.value))}
                />
                <label className="toolbar" style={{ gap: 8 }}>
                  <input
                    type="checkbox"
                    checked={!!f.readOnly}
                    onChange={(e) => updateFolderQuota(f.id, "readOnly", e.target.checked)}
                    style={{ width: "auto" }}
                  />
                  Read-only library (scanned and served; nothing is downloaded for it, imported into it, renamed or moved)
                </label>
                <label className="toolbar" style={{ gap: 8 }}>
                  <input
                    type="checkbox"
                    checked={!!f.pauseGrabsAtQuota}
                    onChange={(e) => updateFolderQuota(f.id, "pauseGrabsAtQuota", e.target.checked)}
                    style={{ width: "auto" }}
                  />
                  Pause grabs at quota
                </label>
                <h4 style={{ margin: "12px 0 4px" }}>Defaults for what is added into this folder</h4>
                <label htmlFor={`settings-folder-default-profile-${f.id}`}>Quality profile</label>
                <select id={`settings-folder-default-profile-${f.id}`}
                  value={f.defaultQualityProfileId ?? ""}
                  onChange={(e) => updateFolderDefault(f.id, { defaultQualityProfileId: e.target.value ? Number(e.target.value) : null })}
                >
                  <option value="">None — the adder chooses</option>
                  {profiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
                {(f.mediaType === "artist" || f.mediaType === "author") && metadataProfiles.length > 0 && (
                  <>
                    <label htmlFor={`settings-folder-default-metadata-${f.id}`}>Metadata profile</label>
                    <select id={`settings-folder-default-metadata-${f.id}`}
                      value={f.defaultMetadataProfileId ?? ""}
                      onChange={(e) => updateFolderDefault(f.id, { defaultMetadataProfileId: e.target.value ? Number(e.target.value) : null })}
                    >
                      <option value="">None — the instance default</option>
                      {metadataProfiles.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </>
                )}
                <label htmlFor={`settings-folder-default-new-items-${f.id}`}>Monitor new items</label>
                <select id={`settings-folder-default-new-items-${f.id}`}
                  value={f.defaultMonitorNewItems ?? ""}
                  onChange={(e) => updateFolderDefault(f.id, { defaultMonitorNewItems: e.target.value || null })}
                >
                  <option value="">Not set</option>
                  <option value="all">Monitor all new items</option>
                  <option value="new">Only items newer than what exists</option>
                  <option value="none">Do not monitor new items</option>
                </select>
                {tags.length > 0 && (
                  <fieldset style={{ border: "none", padding: 0, margin: "8px 0" }}>
                    <legend style={{ fontSize: "0.85rem", color: "var(--muted)" }}>Tags</legend>
                    {tags.map((tag) => {
                      const chosen = f.defaultTagIds ?? [];
                      return (
                        <label key={tag.id} style={{ display: "inline-flex", alignItems: "center", gap: 4, marginRight: 12 }}>
                          <input
                            type="checkbox"
                            checked={chosen.includes(tag.id)}
                            onChange={(e) => updateFolderDefault(f.id, { defaultTagIds: e.target.checked ? [...chosen, tag.id] : chosen.filter((id) => id !== tag.id) })}
                            style={{ width: "auto" }}
                          />
                          {tag.name}
                        </label>
                      );
                    })}
                  </fieldset>
                )}
                {rootFolders.filter((other) => other.mediaType === f.mediaType && other.id !== f.id).length > 0 && (
                  <>
                    <label htmlFor={`settings-move-root-folder-${f.id}`}>Move all files to another root folder</label>
                    <div className="toolbar" style={{ gap: 8 }}>
                      <select
                        id={`settings-move-root-folder-${f.id}`}
                        defaultValue=""
                        onChange={(e) => {
                          const destId = Number(e.target.value);
                          if (destId) moveRootFolder(f.id, destId);
                          e.target.value = "";
                        }}
                        style={{ flex: 1 }}
                      >
                        <option value="" disabled>
                          Choose destination...
                        </option>
                        {rootFolders
                          .filter((other) => other.mediaType === f.mediaType && other.id !== f.id)
                          .map((other) => (
                            <option key={other.id} value={other.id}>
                              {other.name?.trim() || other.path}
                            </option>
                          ))}
                      </select>
                    </div>
                  </>
                )}
                <button className="danger" onClick={() => removeFolder(f.id)} style={{ marginTop: 8 }}>
                  Delete root folder
                </button>
              </div>
            ),
          })),
          {
            key: "addRootFolder",
            label: "+ Add Root Folder",
            description: "Configure a new root folder",
            maxWidth: 480,
            render: () => (
              <form className="form-panel" onSubmit={addFolder}>
                <label htmlFor="settings-add-root-folder-path">Path</label>
                <div className="toolbar">
                  <input id="settings-add-root-folder-path" value={folderPath} onChange={(e) => setFolderPath(e.target.value)} placeholder="/media/movies" required style={{ flex: 1 }} />
                  <button type="button" className="icon-button" onClick={() => setShowFolderPicker(true)} title="Browse..." aria-label="Browse for a folder">
                    <FolderIcon />
                  </button>
                </div>
                {showFolderPicker && (
                  <FolderPicker
                    initialPath={folderPath || "/media"}
                    onClose={() => setShowFolderPicker(false)}
                    onSelect={(p) => {
                      setFolderPath(p);
                      setShowFolderPicker(false);
                    }}
                  />
                )}
                <label htmlFor="settings-media-type-86">Media type</label>
                <select id="settings-media-type-86" value={folderType} onChange={(e) => setFolderType(e.target.value as MediaType)}>
                  {mediaTypes.map((t) => (
                    <option key={t.key} value={t.key}>
                      {t.label}
                    </option>
                  ))}
                </select>
                <label className="toolbar" style={{ gap: 8 }}>
                  <input type="checkbox" checked={folderReadOnly} onChange={(e) => setFolderReadOnly(e.target.checked)} style={{ width: "auto" }} />
                  Read-only library (the folder may be a read-only mount; it is scanned and served, nothing is downloaded for it, imported into it, renamed or moved)
                </label>
                <button type="submit">Add root folder</button>
              </form>
            ),
          },
          {
            key: "tags",
            label: "Tags",
            description: "Per-tag archival retention overrides and auto tagging rules",
            badge: `${tags.length} tag${tags.length === 1 ? "" : "s"}`,
            badgeOk: tags.length > 0,
            maxWidth: 760,
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.85rem", marginTop: 0 }}>
                  A tag's archival retention overrides the instance-wide default (Watch-status
                  Auto-Archival, under Media Management → Media Server Sync) for every item it's
                  applied to. Leave blank to use the default, enter a
                  number of days to keep items longer/shorter, or "never" to exempt tagged items entirely.
                  When an item has multiple overrides (from tags or collections), the most protective one
                  wins.
                </p>
                <form className="form-panel" onSubmit={addTag}>
                  <label htmlFor="settings-name-87">Name</label>
                  <input id="settings-name-87" value={tagName} onChange={(e) => setTagName(e.target.value)} required />
                  <button type="submit">Add tag</button>
                </form>
                <TagsTable tags={tags} onUpdateRetention={updateTagRetention} onRemove={removeTag} />
                {tags.length === 0 && <p className="empty">No tags yet.</p>}
                <h3 style={{ marginTop: 28, marginBottom: 4 }}>Auto tagging</h3>
                <AutoTagRules tags={tags} />
              </div>
            ),
          },
        ]}
      />
      </div>
      <div style={{ display: tab === "quality" ? undefined : "none" }}>
      <SettingsSectionTiles
        sections={[
          ...qualities.map((q, idx) => ({
            key: `quality-${q.id}`,
            label: q.name,
            description: `Rank ${idx + 1} of ${qualities.length} (worst to best)${isOffByDefault(q.name) ? " · off by default" : ""}`,
            maxWidth: 420,
            render: () => (
              <div className="form-panel">
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Reorder to change how releases rank against each other. Min/max size ({sizeUnit}) is optional
                  and rejects releases parsed as this quality whose size falls outside it.
                  {settings.sizeLimitMode === "perMinute"
                    ? " Sizes are read per minute of video: a 110-minute film is held to the limits times 110, an episode to the limits times its runtime."
                    : ""}{" "}
                  Preferred size is a soft target only, used to break ties between otherwise-equal releases at this
                  quality.
                </p>
                {qualityNote(q.name) && <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>{qualityNote(q.name)}</p>}
                <label htmlFor="settings-name-88">Name</label>
                <input id="settings-name-88" value={q.name} readOnly title="Quality names are fixed — they must match what the release parser detects" />
                <label htmlFor="settings-min-size-mb-89">Min size ({sizeUnit})</label>
                <input id="settings-min-size-mb-89"
                  type="number"
                  defaultValue={q.minSizeMb ?? ""}
                  onBlur={(e) => saveQualitySize(q.id, "minSizeMb", e.target.value)}
                />
                <label htmlFor="settings-max-size-mb-90">Max size ({sizeUnit})</label>
                <input id="settings-max-size-mb-90"
                  type="number"
                  defaultValue={q.maxSizeMb ?? ""}
                  onBlur={(e) => saveQualitySize(q.id, "maxSizeMb", e.target.value)}
                />
                <label htmlFor="settings-preferred-size-mb-91">Preferred size ({sizeUnit})</label>
                <input id="settings-preferred-size-mb-91"
                  type="number"
                  defaultValue={q.preferredSizeMb ?? ""}
                  onBlur={(e) => saveQualitySize(q.id, "preferredSizeMb", e.target.value)}
                />
                <div className="toolbar">
                  <button type="button" className="icon-button" disabled={idx === 0} onClick={() => moveQuality(idx, -1)} title="Move up" aria-label="Move up">
                    <ArrowUpIcon />
                  </button>
                  <button type="button" className="icon-button" disabled={idx === qualities.length - 1} onClick={() => moveQuality(idx, 1)} title="Move down" aria-label="Move down">
                    <ArrowDownIcon />
                  </button>
                </div>
                <button
                  className="danger"
                  style={{ marginTop: 8 }}
                  disabled={qualities.length <= 1}
                  onClick={() => removeQuality(q.id)}
                  title={qualities.length <= 1 ? "Can't delete the last remaining quality" : undefined}
                >
                  Delete quality
                </button>
              </div>
            ),
          })),
          ...profiles.map((p) => ({
            key: `profile-${p.id}`,
            label: p.name,
            description: `Cutoff: ${p.cutoff}`,
            maxWidth: 480,
            render: () => (
              <div className="form-panel">
                <label htmlFor="settings-name-92">Name</label>
                <input id="settings-name-92" key={`profile-name-${p.id}-${p.name}`} defaultValue={p.name} onBlur={(e) => saveProfileName(p.id, e.target.value)} />
                <label id={`settings-allowed-qualities-93-${p.id}`}>Allowed qualities</label>
                <div role="group" aria-labelledby={`settings-allowed-qualities-93-${p.id}`} style={{ display: "flex", flexWrap: "wrap", gap: "4px 14px", marginBottom: 8 }}>
                  {qualities.map((q) => (
                    <label key={q.id} style={{ display: "flex", alignItems: "center", gap: 4, fontSize: "0.85rem", margin: 0 }}>
                      <input
                        type="checkbox"
                        checked={p.allowedQualities.includes(q.name)}
                        onChange={() => toggleProfileAllowedQuality(p, q.name)}
                        style={{ width: "auto" }}
                      />
                      {q.name}
                    </label>
                  ))}
                </div>
                <label htmlFor="settings-cutoff-stop-upgrading-at-94">Cutoff (stop upgrading at)</label>
                <select id="settings-cutoff-stop-upgrading-at-94" value={p.cutoff} onChange={(e) => saveProfileCutoff(p.id, e.target.value)}>
                  {profileLadder(p, qualities)
                    .filter((name) => p.allowedQualities.includes(name) || name === p.cutoff)
                    .map((name) => (
                      <option key={name} value={name}>
                        {name}
                        {p.allowedQualities.includes(name) ? "" : " (not allowed)"}
                      </option>
                    ))}
                </select>
                <QualityOrderEditor profile={p} qualities={qualities} onSave={(order) => saveProfileOrder(p.id, order)} />
                <label htmlFor="settings-min-format-score-95">Min format score</label>
                <input id="settings-min-format-score-95"
                  type="number"
                  defaultValue={p.minFormatScore}
                  onBlur={(e) => saveMinFormatScore(p.id, Number(e.target.value))}
                />
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="checkbox"
                    style={{ width: "auto" }}
                    checked={p.preferCutoffQuality !== false}
                    onChange={(e) => saveProfilePreferCutoff(p.id, e.target.checked)}
                  />
                  Stop at the cutoff quality (don't grab a higher quality while one at or below it is available)
                </label>
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="checkbox"
                    style={{ width: "auto" }}
                    checked={p.upgradeAllowed !== false}
                    onChange={(e) => saveProfileUpgrade(p.id, { upgradeAllowed: e.target.checked })}
                  />
                  Allow upgrades (replace a file on disk with a better release)
                </label>
                <label htmlFor={`settings-profile-language-${p.id}`}>Language a release must be in (a name with no language tag counts as English)</label>
                <select id={`settings-profile-language-${p.id}`}
                  value={p.language ?? ""}
                  onChange={(e) => saveProfileLanguage(p.id, e.target.value)}
                  style={{ maxWidth: 220 }}
                >
                  <option value="">Any language</option>
                  {["english", "french", "german", "italian", "spanish", "dutch", "russian", "korean", "japanese", "danish", "swedish", "norwegian", "polish", "portuguese", "hindi", "chinese"].map((l) => (
                    <option key={l} value={l}>
                      {l[0].toUpperCase() + l.slice(1)}
                    </option>
                  ))}
                </select>
                <label htmlFor={`settings-cutoff-format-score-${p.id}`}>Format score cutoff (0 = off): keep upgrading a file whose custom-format score is lower</label>
                <input
                  id={`settings-cutoff-format-score-${p.id}`}
                  type="number"
                  style={{ maxWidth: 140 }}
                  defaultValue={p.cutoffFormatScore ?? 0}
                  onBlur={(e) => saveProfileUpgrade(p.id, { cutoffFormatScore: Number(e.target.value) || 0 })}
                />
                <label htmlFor={`settings-min-upgrade-format-score-${p.id}`}>Least score gain that replaces a file of the same quality</label>
                <input
                  id={`settings-min-upgrade-format-score-${p.id}`}
                  type="number"
                  style={{ maxWidth: 140 }}
                  defaultValue={p.minUpgradeFormatScore ?? 1}
                  onBlur={(e) => saveProfileUpgrade(p.id, { minUpgradeFormatScore: Number(e.target.value) || 1 })}
                />
                <label htmlFor={`settings-quality-groups-${p.id}`}>
                  Qualities treated as one tier — one group per line, names separated by commas (e.g. WEBDL-1080p, WEBRip-1080p). None of a group is an upgrade over another; the custom-format score decides.
                </label>
                <textarea
                  id={`settings-quality-groups-${p.id}`}
                  rows={2}
                  style={{ maxWidth: 420 }}
                  placeholder="WEBDL-1080p, WEBRip-1080p"
                  defaultValue={(p.qualityGroups ?? []).map((group) => group.join(", ")).join("\n")}
                  onBlur={(e) => saveProfileGroups(p.id, e.target.value)}
                />
                <label htmlFor="settings-maximum-size-gb-reject-any-release-over--96">Maximum size (GB) — reject any release over this, regardless of quality</label>
                <input id="settings-maximum-size-gb-reject-any-release-over--96"
                  key={p.maxSizeGb ?? `profile-max-size-empty-${p.id}`}
                  type="number"
                  step="0.1"
                  min="0"
                  defaultValue={p.maxSizeGb ?? ""}
                  placeholder="No limit"
                  onBlur={(e) => saveMaxSizeGb(p.id, e.target.value)}
                />
                <button className="danger" onClick={() => removeProfile(p)}>
                  Delete quality profile
                </button>
              </div>
            ),
          })),
          {
            key: "addQualityProfile",
            label: "+ Add Quality Profile",
            description: "Create a named allowed-quality set with a cutoff",
            maxWidth: 480,
            render: () => (
              <form className="form-panel" onSubmit={addProfile}>
                <label htmlFor="settings-name-97">Name</label>
                <input id="settings-name-97" value={profileName} onChange={(e) => setProfileName(e.target.value)} required />
                <label id="settings-allowed-qualities-label">Allowed qualities</label>
                <div role="group" aria-labelledby="settings-allowed-qualities-label" style={{ display: "flex", flexWrap: "wrap", gap: "4px 14px", marginBottom: 8 }}>
                  {qualities.map((q) => (
                    <label key={q.id} style={{ display: "flex", alignItems: "center", gap: 4, fontSize: "0.85rem", margin: 0 }}>
                      <input
                        type="checkbox"
                        checked={profileQualities.has(q.name)}
                        onChange={() => toggleProfileQuality(q.name)}
                        style={{ width: "auto" }}
                      />
                      {q.name}
                    </label>
                  ))}
                </div>
                <label htmlFor="settings-cutoff-stop-upgrading-at-98">Cutoff (stop upgrading at)</label>
                <select
                  id="settings-cutoff-stop-upgrading-at-98"
                  value={newProfileCutoff}
                  onChange={(e) => setProfileCutoff(e.target.value)}
                >
                  {newProfileAllowed.map((name) => (
                    <option key={name} value={name}>
                      {name}
                    </option>
                  ))}
                </select>
                <button type="submit">Add quality profile</button>
              </form>
            ),
          },
          {
            key: "importStarrQualityProfiles",
            label: "Import from Radarr/Sonarr/Whisparr",
            description: "Pull already-configured quality profiles from a live instance",
            maxWidth: 520,
            render: () => (
              <div className="form-panel">
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Pulls quality profiles from a running Radarr/Sonarr/Whisparr instance and maps each
                  one's allowed qualities/cutoff onto AoNarr's own quality list by name. A quality with
                  no AoNarr equivalent (e.g. a resolution/source tier AoNarr doesn't model) is left out
                  of that profile rather than failing the whole import — reported below so you know
                  what didn't carry over. Lidarr and Readarr aren't offered here for the same reason as
                  Custom Formats: their quality tiers don't map onto AoNarr's model at all.
                </p>
                <label htmlFor="settings-starr-profile-app">App</label>
                <select
                  id="settings-starr-profile-app"
                  value={starrProfileApp}
                  onChange={(e) => {
                    setStarrProfileApp(e.target.value as typeof starrProfileApp);
                    setStarrProfilePreview(null);
                  }}
                >
                  <option value="radarr">Radarr</option>
                  <option value="sonarr">Sonarr</option>
                  <option value="whisparr">Whisparr</option>
                </select>
                <label htmlFor="settings-starr-profile-url">URL</label>
                <input
                  id="settings-starr-profile-url"
                  value={starrProfileUrl}
                  onChange={(e) => {
                    setStarrProfileUrl(e.target.value);
                    setStarrProfilePreview(null);
                  }}
                  placeholder="http://localhost:7878"
                />
                <label htmlFor="settings-starr-profile-key">API key</label>
                <input
                  id="settings-starr-profile-key"
                  value={starrProfileApiKey}
                  onChange={(e) => {
                    setStarrProfileApiKey(e.target.value);
                    setStarrProfilePreview(null);
                  }}
                  type="password"
                />
                {starrProfileError && <p style={{ color: "var(--danger)" }}>{starrProfileError}</p>}
                <button type="button" onClick={fetchStarrProfilePreview} disabled={starrProfileBusy || !starrProfileUrl.trim() || !starrProfileApiKey.trim()}>
                  {starrProfileBusy && !starrProfilePreview ? "Fetching..." : "Fetch profiles"}
                </button>

                {starrProfilePreview && (
                  <>
                    {starrProfilePreview.length === 0 ? (
                      <p style={{ color: "var(--muted)" }}>This instance has no quality profiles configured.</p>
                    ) : (
                      <div role="group" aria-label="Profiles to import" style={{ maxHeight: 260, overflowY: "auto", margin: "8px 0" }}>
                        {starrProfilePreview.map((p) => {
                          const importable = p.mappedQualities.length > 0 && !!p.cutoff;
                          return (
                            <label key={p.sourceId} style={{ display: "flex", alignItems: "flex-start", gap: 6, fontSize: "0.85rem", margin: "4px 0" }}>
                              <input
                                type="checkbox"
                                checked={starrProfileSelected.has(p.sourceId)}
                                onChange={() => toggleStarrProfileSelected(p.sourceId)}
                                disabled={!importable}
                                style={{ width: "auto", marginTop: 2 }}
                              />
                              <span>
                                {p.name}
                                {!importable && <span style={{ color: "var(--muted)" }}> — none of its qualities have an AoNarr equivalent</span>}
                                {importable && <span style={{ color: "var(--muted)" }}> — cutoff: {p.cutoff}</span>}
                                {p.unmappedQualities.length > 0 && (
                                  <span style={{ color: "var(--muted)" }}> — skips: {p.unmappedQualities.join(", ")}</span>
                                )}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                    <button type="button" onClick={importSelectedStarrProfiles} disabled={starrProfileBusy || starrProfileSelected.size === 0}>
                      {starrProfileBusy ? "Importing..." : `Import ${starrProfileSelected.size} selected`}
                    </button>
                  </>
                )}
              </div>
            ),
          },
          ...delayProfiles.map((d) => ({
            key: `delayProfile-${d.id}`,
            label: d.tagId == null ? "Delay Profile: Default" : `Delay Profile: ${tags.find((t) => t.id === d.tagId)?.name ?? "unknown tag"}`,
            description: `Usenet ${d.usenetDelayMinutes}m / Torrent ${d.torrentDelayMinutes}m`,
            maxWidth: 480,
            render: () => (
              <div className="form-panel">
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Holds back an automatic grab (scheduled auto-search and bulk "search selected" — never
                  a manual single-release grab) until a release is at least this old, giving a preferred
                  protocol time to show up before settling for the other one. Age comes from the
                  release's own publish date; a release with no publish date is never held back.
                </p>
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="checkbox"
                    style={{ width: "auto" }}
                    checked={d.enableUsenet}
                    onChange={(e) => updateDelayProfile(d.id, { enableUsenet: e.target.checked })}
                  />
                  Allow Usenet
                </label>
                <label htmlFor="settings-usenet-delay-minutes-99">Usenet delay (minutes)</label>
                <input id="settings-usenet-delay-minutes-99"
                  type="number"
                  defaultValue={d.usenetDelayMinutes}
                  onBlur={(e) => updateDelayProfile(d.id, { usenetDelayMinutes: Number(e.target.value) || 0 })}
                />
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="checkbox"
                    style={{ width: "auto" }}
                    checked={d.enableTorrent}
                    onChange={(e) => updateDelayProfile(d.id, { enableTorrent: e.target.checked })}
                  />
                  Allow Torrent
                </label>
                <label htmlFor="settings-torrent-delay-minutes-100">Torrent delay (minutes)</label>
                <input id="settings-torrent-delay-minutes-100"
                  type="number"
                  defaultValue={d.torrentDelayMinutes}
                  onBlur={(e) => updateDelayProfile(d.id, { torrentDelayMinutes: Number(e.target.value) || 0 })}
                />
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="checkbox"
                    style={{ width: "auto" }}
                    checked={d.bypassIfHighestQuality}
                    onChange={(e) => updateDelayProfile(d.id, { bypassIfHighestQuality: e.target.checked })}
                  />
                  Bypass delay if release is already the profile's cutoff quality
                </label>
                <label htmlFor={`settings-delay-preferred-protocol-${d.id}`}>Preferred protocol</label>
                <select
                  id={`settings-delay-preferred-protocol-${d.id}`}
                  value={d.preferredProtocol ?? "none"}
                  onChange={(e) => updateDelayProfile(d.id, { preferredProtocol: e.target.value as DelayProfile["preferredProtocol"] })}
                >
                  <option value="none">No preference</option>
                  <option value="usenet">Usenet</option>
                  <option value="torrent">Torrent</option>
                </select>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", margin: "2px 0 8px" }}>
                  Between releases that are otherwise equal this protocol wins, and only it can bypass the delay by quality.
                </p>
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="checkbox"
                    style={{ width: "auto" }}
                    checked={!!d.bypassIfAboveFormatScore}
                    onChange={(e) => updateDelayProfile(d.id, { bypassIfAboveFormatScore: e.target.checked })}
                  />
                  Bypass delay if the release's custom-format score is at least
                </label>
                <input
                  type="number"
                  aria-label="Minimum custom-format score to bypass the delay"
                  style={{ maxWidth: 120 }}
                  defaultValue={d.minimumBypassFormatScore ?? 0}
                  onBlur={(e) => updateDelayProfile(d.id, { minimumBypassFormatScore: Number(e.target.value) || 0 })}
                />
                <button className="danger" onClick={() => removeDelayProfile(d.id)}>
                  Delete delay profile
                </button>
              </div>
            ),
          })),
          {
            key: "addDelayProfile",
            label: "+ Add Delay Profile",
            description: "Wait for a preferred protocol before auto-grabbing, per tag (or a default)",
            maxWidth: 420,
            render: () => (
              <div className="form-panel">
                <label htmlFor="settings-applies-to-101">Applies to</label>
                <select id="settings-applies-to-101" value={newDelayProfileTagId} onChange={(e) => setNewDelayProfileTagId(e.target.value)}>
                  <option value="">Default (untagged / no more specific match)</option>
                  {tags.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
                <button type="button" onClick={addDelayProfile} style={{ marginTop: 8 }}>
                  Add delay profile
                </button>
              </div>
            ),
          },
          ...releaseProfiles.map((rp) => ({
            key: `releaseProfile-${rp.id}`,
            label: rp.name,
            description: rp.enabled ? "Enabled" : "Disabled",
            maxWidth: 480,
            render: () => (
              <div className="form-panel">
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Plain-text term matching against a release's raw title — wrap a term as
                  "/pattern/flags" for regex, same auto-detection Radarr/Sonarr/Lidarr use (flags:
                  i/m/s, always case-insensitive even without "i"). Must Not Contain rejects the
                  release outright if any term appears. Must Contain requires at least one term to
                  appear (leave empty for no requirement). Preferred terms each add their own score
                  (negative to downrank) when present — the real apps moved this to Custom Formats
                  entirely, but it stays here too since nothing about it needs to move. Leave
                  Indexers/Tags unchecked for "applies to everything" (every app's own default).
                </p>
                <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <input
                    type="checkbox"
                    style={{ width: "auto" }}
                    checked={rp.enabled}
                    onChange={(e) => updateReleaseProfile(rp.id, { enabled: e.target.checked })}
                  />
                  Enabled
                </label>
                <label htmlFor="settings-name-102">Name</label>
                <input id="settings-name-102" defaultValue={rp.name} onBlur={(e) => e.target.value !== rp.name && updateReleaseProfile(rp.id, { name: e.target.value })} />
                <label htmlFor="settings-must-contain-comma-separated-103">Must Contain (comma-separated)</label>
                <input id="settings-must-contain-comma-separated-103"
                  key={`rp-must-contain-${rp.id}-${JSON.stringify(rp.mustContain)}`}
                  defaultValue={rp.mustContain.join(", ")}
                  onBlur={(e) => {
                    const mustContain = splitTermList(e.target.value);
                    if (JSON.stringify(mustContain) !== JSON.stringify(rp.mustContain)) updateReleaseProfile(rp.id, { mustContain });
                  }}
                />
                <label htmlFor="settings-must-not-contain-comma-separated-104">Must Not Contain (comma-separated)</label>
                <input id="settings-must-not-contain-comma-separated-104"
                  key={`rp-must-not-contain-${rp.id}-${JSON.stringify(rp.mustNotContain)}`}
                  defaultValue={rp.mustNotContain.join(", ")}
                  onBlur={(e) => {
                    const mustNotContain = splitTermList(e.target.value);
                    if (JSON.stringify(mustNotContain) !== JSON.stringify(rp.mustNotContain)) updateReleaseProfile(rp.id, { mustNotContain });
                  }}
                />
                <p style={{ color: "var(--muted)", fontSize: "0.78rem", marginTop: 0 }}>
                  Commas inside a <code>/regex/</code> term (e.g. <code>/\d{"{2,3}"}p/i</code>) stay part of that term.
                </p>
                <label htmlFor="settings-preferred-one-term-score-per-line-105">Preferred (one "term: score" per line)</label>
                <textarea id="settings-preferred-one-term-score-per-line-105"
                  key={`rp-preferred-${rp.id}-${JSON.stringify(rp.preferred)}`}
                  rows={4}
                  defaultValue={rp.preferred.map((p) => `${p.term}: ${p.score}`).join("\n")}
                  onBlur={(e) => {
                    const preferred = e.target.value
                      .split("\n")
                      .map(parsePreferredLine)
                      .filter((p) => p.term.length > 0);
                    if (JSON.stringify(preferred) !== JSON.stringify(rp.preferred)) updateReleaseProfile(rp.id, { preferred });
                  }}
                />
                <label id={`settings-release-profile-indexers-${rp.id}`}>Indexers (blank = all)</label>
                <div
                  role="group"
                  aria-labelledby={`settings-release-profile-indexers-${rp.id}`}
                  style={{ display: "flex", flexWrap: "wrap", gap: "4px 14px", marginBottom: 8 }}
                >
                  {indexers.length === 0 && <span style={{ color: "var(--muted)", fontSize: "0.85rem" }}>No indexers configured.</span>}
                  {indexers.map((ix) => (
                    <label key={ix.id} style={{ display: "flex", alignItems: "center", gap: 4, fontSize: "0.85rem", margin: 0 }}>
                      <input
                        type="checkbox"
                        checked={rp.indexerIds.includes(ix.id)}
                        onChange={() => toggleReleaseProfileIndexer(rp, ix.id)}
                        style={{ width: "auto" }}
                      />
                      {ix.name}
                    </label>
                  ))}
                </div>
                <label id={`settings-release-profile-tags-${rp.id}`}>Tags (blank = all)</label>
                <div
                  role="group"
                  aria-labelledby={`settings-release-profile-tags-${rp.id}`}
                  style={{ display: "flex", flexWrap: "wrap", gap: "4px 14px", marginBottom: 8 }}
                >
                  {tags.length === 0 && <span style={{ color: "var(--muted)", fontSize: "0.85rem" }}>No tags yet.</span>}
                  {tags.map((t) => (
                    <label key={t.id} style={{ display: "flex", alignItems: "center", gap: 4, fontSize: "0.85rem", margin: 0 }}>
                      <input
                        type="checkbox"
                        checked={rp.tagIds.includes(t.id)}
                        onChange={() => toggleReleaseProfileTag(rp, t.id)}
                        style={{ width: "auto" }}
                      />
                      {t.name}
                    </label>
                  ))}
                </div>
                <button className="danger" onClick={() => removeReleaseProfile(rp.id)}>
                  Delete release profile
                </button>
              </div>
            ),
          })),
          {
            key: "addReleaseProfile",
            label: "+ Add Release Profile",
            description: "Must contain / must not contain / preferred-term scoring",
            maxWidth: 420,
            render: () => (
              <div className="form-panel">
                <label htmlFor="settings-name-106">Name</label>
                <input id="settings-name-106" value={newReleaseProfileName} onChange={(e) => setNewReleaseProfileName(e.target.value)} placeholder="e.g. Prefer HDR" />
                <button type="button" onClick={addReleaseProfile} style={{ marginTop: 8 }}>
                  Add release profile
                </button>
              </div>
            ),
          },
          ...customFormats.map((f) => ({
            key: `customFormat-${f.id}`,
            label: f.name,
            description: f.mediaTypes.length === 0 ? "Applies to all libraries" : f.mediaTypes.join(", "),
            maxWidth: 560,
            render: () => (
              <div className="form-panel">
                <label htmlFor="settings-name-107">Name</label>
                <input
                  id="settings-name-107"
                  key={`format-name-${f.id}-${f.name}`}
                  defaultValue={f.name}
                  onBlur={(e) => saveCustomFormatName(f.id, e.target.value)}
                />
                <label htmlFor="settings-conditions-108">Conditions (one group per line — same syntax as Add Custom Format below)</label>
                <textarea
                  id="settings-conditions-108"
                  rows={4}
                  key={`format-conditions-${f.id}-${conditionGroupsToText(f.conditionGroups)}`}
                  defaultValue={conditionGroupsToText(f.conditionGroups)}
                  onBlur={(e) => {
                    if (e.target.value !== conditionGroupsToText(f.conditionGroups)) saveCustomFormatConditions(f.id, e.target.value);
                  }}
                />
                <label id="settings-release-profile-applies-to-label">Applies to (leave all unchecked for every library)</label>
                <div role="group" aria-labelledby="settings-release-profile-applies-to-label" style={{ display: "flex", flexWrap: "wrap", gap: "4px 14px", marginBottom: 8 }}>
                  {mediaTypes.map((t) => (
                    <label key={t.key} style={{ display: "flex", alignItems: "center", gap: 4, fontSize: "0.85rem", margin: 0 }}>
                      <input
                        type="checkbox"
                        checked={f.mediaTypes.includes(t.key)}
                        onChange={(e) => {
                          const next = e.target.checked ? [...f.mediaTypes, t.key] : f.mediaTypes.filter((k) => k !== t.key);
                          saveCustomFormatMediaTypes(f.id, next);
                        }}
                        style={{ width: "auto" }}
                      />
                      {t.label}
                    </label>
                  ))}
                </div>
                <button className="danger" onClick={() => removeCustomFormat(f.id)}>
                  Delete custom format
                </button>
              </div>
            ),
          })),
          {
            key: "addCustomFormat",
            label: "+ Add Custom Format",
            description: "Score releases up/down by matching conditions",
            maxWidth: 880,
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.85rem", marginTop: 0 }}>
                  Score releases up or down by matching each release against title regex, size, language,
                  release-group, source, resolution, year, release-flag, edition, quality-modifier, or
                  release-type conditions — the same set Radarr/Sonarr/Lidarr/Readarr/Whisparr's own Custom
                  Formats collectively support. One condition per line; comma-separated patterns on a line
                  are OR'd, all lines are AND'd, and a line starting with <code>NOT</code> negates it. A
                  comma inside a regex's <code>( )</code>, <code>[ ]</code> or <code>{"{m,n}"}</code> (e.g.{" "}
                  <code>\bS\d{"{1,2}"}\b</code>) stays part of that pattern; write <code>\,</code> for any
                  other literal comma.
                  Prefixes switch the condition type —{" "}
                  <code>SIZE: 4000-15000</code> (either bound optional), <code>LANG: french, multi</code>{" "}
                  (detected language tags), <code>GROUP: RARBG, EVO</code> (regex against the parsed
                  release-group tag),{" "}
                  <code>SOURCE: Remux, Bluray, WEBDL, WEBRip, HDTV, DVD, Cam, Telesync, Telecine, Workprint</code>,{" "}
                  <code>RESOLUTION: 2160p, 1080p, 720p, 576p, 480p</code>, <code>YEAR: 2020-2024</code>{" "}
                  (either bound optional), <code>FLAGS: proper, repack, extended, unrated, directorscut, imax</code>,{" "}
                  <code>INDEXERFLAG: freeleech, halfleech</code>, <code>EDITION: directors cut, criterion</code>{" "}
                  (regex against the parsed free-text edition phrase), <code>QUALITYMODIFIER: regional, screener, rawhd, brdisk</code>,{" "}
                  <code>RELEASETYPE: single, multi, seasonPack</code> — anything else is a title regex. Example:
                  <br />
                  <code>SOURCE: Remux, Bluray</code>
                  <br />
                  <code>NOT x265</code>
                  <br />
                  <code>RESOLUTION: 2160p</code>
                  <br />
                  <code>NOT LANG: french</code>
                  <br />
                  means "(Remux or Bluray source) and not x265 and 2160p and not French". Assign scores per
                  quality profile from the Format Scores tile.
                </p>
                <form className="form-panel" onSubmit={addCustomFormat}>
                  <label htmlFor="settings-name-109">Name</label>
                  <input id="settings-name-109" value={formatName} onChange={(e) => setFormatName(e.target.value)} required />
                  <label htmlFor="settings-conditions-one-group-per-line-110">Conditions (one group per line)</label>
                  <textarea id="settings-conditions-one-group-per-line-110"
                    value={formatPatterns}
                    onChange={(e) => setFormatPatterns(e.target.value)}
                    placeholder={"SOURCE: Remux, Bluray\nNOT x265\nRESOLUTION: 2160p\nNOT LANG: french"}
                    rows={5}
                    required
                  />
                  <label id="settings-custom-format-applies-to-label">Applies to (leave all unchecked for every library)</label>
                  <div role="group" aria-labelledby="settings-custom-format-applies-to-label" style={{ display: "flex", flexWrap: "wrap", gap: "4px 14px", marginBottom: 8 }}>
                    {mediaTypes.map((t) => (
                      <label key={t.key} style={{ display: "flex", alignItems: "center", gap: 4, fontSize: "0.85rem", margin: 0 }}>
                        <input
                          type="checkbox"
                          checked={formatMediaTypes.has(t.key)}
                          onChange={() => toggleFormatMediaType(t.key)}
                          style={{ width: "auto" }}
                        />
                        {t.label}
                      </label>
                    ))}
                  </div>
                  <button type="submit">Add custom format</button>
                </form>

                <div className="form-panel">
                  <label>Sync from TRaSH-Guides</label>
                  <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                    Pulls every custom format TRaSH-Guides publishes for Radarr or Sonarr straight from their
                    GitHub repo — unlike the one-off paste below, this is repeatable: re-running updates
                    formats already synced in (matched by TRaSH's own stable id) instead of duplicating them,
                    so it stays current as TRaSH's guides change. Newly-synced formats are scored 0 on every
                    quality profile until you set a score for them in the Format Scores tile.
                  </p>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button type="button" onClick={() => syncTrashFormats("radarr")} disabled={trashSyncing !== null || !!trashSyncStatus.running?.radarr}>
                      {trashSyncing === "radarr" || trashSyncStatus.running?.radarr ? "Syncing..." : "Sync Radarr formats"}
                    </button>
                    <button type="button" onClick={() => syncTrashFormats("sonarr")} disabled={trashSyncing !== null || !!trashSyncStatus.running?.sonarr}>
                      {trashSyncing === "sonarr" || trashSyncStatus.running?.sonarr ? "Syncing..." : "Sync Sonarr formats"}
                    </button>
                  </div>
                  <TrashSyncResultSummary label="Radarr" result={trashSyncStatus.radarr} />
                  <TrashSyncResultSummary label="Sonarr" result={trashSyncStatus.sonarr} />
                </div>

                <div className="form-panel">
                  <label>Import a TRaSH-Guides quality profile</label>
                  <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                    Creates a quality profile from one TRaSH publishes (its allowed qualities, groups, cutoff and upgrade
                    settings) and scores the custom formats it lists. Sync the formats above first: only synced formats
                    get a score, and the result names the ones that did not. Importing a profile with the same name as one
                    you already have replaces its qualities and the scores of the formats the TRaSH profile lists.
                  </p>
                  <div style={{ display: "flex", gap: 8 }}>
                    <button type="button" onClick={() => loadTrashProfiles("radarr")} disabled={trashProfileBusy !== null}>
                      {trashProfileBusy === "list" && trashProfileApp === "radarr" ? "Loading..." : "List Radarr profiles"}
                    </button>
                    <button type="button" onClick={() => loadTrashProfiles("sonarr")} disabled={trashProfileBusy !== null}>
                      {trashProfileBusy === "list" && trashProfileApp === "sonarr" ? "Loading..." : "List Sonarr profiles"}
                    </button>
                  </div>
                  {trashProfiles && trashProfiles.length === 0 && <p className="empty">TRaSH-Guides lists no profiles.</p>}
                  {trashProfiles && trashProfiles.length > 0 && (
                    <ul style={{ listStyle: "none", padding: 0 }}>
                      {trashProfiles.map((p) => (
                        <li key={p.file} style={{ display: "flex", gap: 8, alignItems: "baseline", margin: "6px 0" }}>
                          <button type="button" onClick={() => importTrashProfile(p.file)} disabled={trashProfileBusy !== null}>
                            {trashProfileBusy === p.file ? "Importing..." : "Import"}
                          </button>
                          <span>
                            <strong>{p.name}</strong>
                            {p.description && <span style={{ color: "var(--muted)", fontSize: "0.8rem" }}> — {p.description}</span>}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="form-panel">
                  <label>Import from a live Radarr/Sonarr/Whisparr instance</label>
                  <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                    Pulls the custom formats already configured on a running Radarr/Sonarr/Whisparr
                    instance directly, so you don't have to export/paste each one by hand. Lidarr and
                    Readarr aren't offered here — their quality tiers are audio/ebook format names, not
                    the video resolution/source tiers AoNarr's own custom formats are built around.
                  </p>
                  <label htmlFor="settings-starr-format-app">App</label>
                  <select
                    id="settings-starr-format-app"
                    value={starrFormatApp}
                    onChange={(e) => {
                      setStarrFormatApp(e.target.value as typeof starrFormatApp);
                      setStarrFormatPreview(null);
                    }}
                  >
                    <option value="radarr">Radarr</option>
                    <option value="sonarr">Sonarr</option>
                    <option value="whisparr">Whisparr</option>
                  </select>
                  <label htmlFor="settings-starr-format-url">URL</label>
                  <input
                    id="settings-starr-format-url"
                    value={starrFormatUrl}
                    onChange={(e) => {
                      setStarrFormatUrl(e.target.value);
                      setStarrFormatPreview(null);
                    }}
                    placeholder="http://localhost:7878"
                  />
                  <label htmlFor="settings-starr-format-key">API key</label>
                  <input
                    id="settings-starr-format-key"
                    value={starrFormatApiKey}
                    onChange={(e) => {
                      setStarrFormatApiKey(e.target.value);
                      setStarrFormatPreview(null);
                    }}
                    type="password"
                  />
                  {starrFormatError && <p style={{ color: "var(--danger)" }}>{starrFormatError}</p>}
                  <button type="button" onClick={fetchStarrFormatPreview} disabled={starrFormatBusy || !starrFormatUrl.trim() || !starrFormatApiKey.trim()}>
                    {starrFormatBusy && !starrFormatPreview ? "Fetching..." : "Fetch formats"}
                  </button>

                  {starrFormatPreview && (
                    <>
                      {starrFormatPreview.length === 0 ? (
                        <p style={{ color: "var(--muted)" }}>This instance has no custom formats configured.</p>
                      ) : (
                        <div role="group" aria-label="Formats to import" style={{ maxHeight: 260, overflowY: "auto", margin: "8px 0" }}>
                          {starrFormatPreview.map((p) => (
                            <label key={p.sourceId} style={{ display: "flex", alignItems: "flex-start", gap: 6, fontSize: "0.85rem", margin: "4px 0" }}>
                              <input
                                type="checkbox"
                                checked={starrFormatSelected.has(p.sourceId)}
                                onChange={() => toggleStarrFormatSelected(p.sourceId)}
                                disabled={!p.translatable}
                                style={{ width: "auto", marginTop: 2 }}
                              />
                              <span>
                                {p.name}
                                {!p.translatable && <span style={{ color: "var(--muted)" }}> — none of its conditions are supported</span>}
                                {p.translatable && p.skipped.length > 0 && (
                                  <span style={{ color: "var(--muted)" }}> — skips: {p.skipped.join(", ")}</span>
                                )}
                              </span>
                            </label>
                          ))}
                        </div>
                      )}
                      <button type="button" onClick={importSelectedStarrFormats} disabled={starrFormatBusy || starrFormatSelected.size === 0}>
                        {starrFormatBusy ? "Importing..." : `Import ${starrFormatSelected.size} selected`}
                      </button>
                    </>
                  )}
                </div>

                <div className="form-panel">
                  <label htmlFor="settings-trash-import-json">Import from TRaSH-Guides (or a Radarr/Sonarr custom format export)</label>
                  <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                    Paste the format's JSON (from TRaSH-Guides' GitHub repo, or Radarr/Sonarr's own "Export"
                    on a custom format). Title/release-group/size conditions translate directly; language
                    and other condition types aren't supported and get skipped (reported after import) since
                    they use Radarr/Sonarr's own internal ids.
                  </p>
                  <textarea id="settings-trash-import-json" value={trashJson} onChange={(e) => setTrashJson(e.target.value)} rows={6} placeholder='{"name": "...", "specifications": [...]}' />
                  {trashError && <p style={{ color: "var(--danger)" }}>{trashError}</p>}
                  <button type="button" onClick={importTrashFormat}>
                    Import
                  </button>
                </div>
              </div>
            ),
          },
          {
            key: "testCustomFormats",
            label: "Test Custom Formats",
            description: "Check which formats a sample release title would match",
            maxWidth: 620,
            render: () => (
              <div className="form-panel">
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  Paste a release title (real or hypothetical) to see which custom formats match it and what
                  score each contributes for a given quality profile — the same scoring the search/grab
                  pipeline uses, without needing a real search result.
                </p>
                <label htmlFor="settings-release-title-111">Release title</label>
                <input id="settings-release-title-111"
                  value={testReleaseTitle}
                  onChange={(e) => setTestReleaseTitle(e.target.value)}
                  placeholder="Movie.Name.2024.2160p.UHD.BluRay.REMUX.HDR.DTS-HD.MA.5.1-GROUP"
                />
                <label htmlFor="settings-size-mb-optional-needed-for-size-based-c-112">Size (MB, optional — needed for size-based conditions)</label>
                <input id="settings-size-mb-optional-needed-for-size-based-c-112" value={testReleaseSizeMb} onChange={(e) => setTestReleaseSizeMb(e.target.value)} type="number" style={{ maxWidth: 160 }} />
                <label htmlFor="settings-quality-profile-optional-scores-are-per--113">Quality profile (optional — scores are per-profile)</label>
                <select id="settings-quality-profile-optional-scores-are-per--113" value={testQualityProfileId} onChange={(e) => setTestQualityProfileId(e.target.value)}>
                  <option value="">No profile (show matches only, no scores)</option>
                  {profiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
                <button type="button" onClick={runCustomFormatTest} disabled={!testReleaseTitle.trim() || testingFormat} style={{ marginTop: 8 }}>
                  {testingFormat ? "Testing..." : "Test"}
                </button>
                {testResult && (
                  <div style={{ marginTop: 10 }}>
                    {testResult.parsed && (
                      <div style={{ marginBottom: 10 }}>
                        <strong>Parsed fields</strong>
                        <p style={{ color: "var(--muted)", fontSize: "0.82rem", margin: "4px 0" }}>
                          Quality: <code>{testResult.parsed.quality}</code>
                          {testResult.parsed.source ? ` (${testResult.parsed.source})` : ""} · Season:{" "}
                          <code>{testResult.parsed.seasonNumber ?? "-"}</code> · Episode(s):{" "}
                          <code>{testResult.parsed.episodeNumbers?.join(", ") ??
                            (testResult.parsed.isFullSeason
                              ? testResult.parsed.episodeRange
                                ? `batch ${testResult.parsed.episodeRange[0]}–${testResult.parsed.episodeRange[1]}`
                                : "full season"
                              : "-")}</code>{" "}
                          · Year: <code>{testResult.parsed.year ?? "-"}</code> · Group:{" "}
                          <code>{testResult.parsed.releaseGroup ?? "-"}</code>
                          {testResult.parsed.languages.length > 0 && <> · Languages: <code>{testResult.parsed.languages.join(", ")}</code></>}
                          {testResult.parsed.flags.length > 0 && <> · Flags: <code>{testResult.parsed.flags.join(", ")}</code></>}
                          {testResult.parsed.airDate && <> · Air date: <code>{testResult.parsed.airDate}</code></>}
                        </p>
                      </div>
                    )}
                    {testResult.rejected && <p style={{ color: "var(--danger)" }}>Rejected: {testResult.rejectReason}</p>}
                    <p>
                      <strong>Total score: {testResult.totalScore}</strong>
                    </p>
                    {testResult.matches.length === 0 ? (
                      <p className="empty">No custom formats matched.</p>
                    ) : (
                      <table>
                        <thead>
                          <tr>
                            <th>Format</th>
                            <th>Score</th>
                          </tr>
                        </thead>
                        <tbody>
                          {testResult.matches.map((m) => (
                            <tr key={m.id}>
                              <td>{m.name}</td>
                              <td>{m.score}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                )}
              </div>
            ),
          },
          {
            key: "formatScores",
            label: "Format Scores",
            description: "Per-quality-profile score for each custom format",
            maxWidth: 620,
            render: () => (
              <div>
                {(customFormats.length === 0 || profiles.length === 0) && (
                  <p className="empty">Add at least one custom format and one quality profile first.</p>
                )}
                {customFormats.length > 0 && profiles.length > 0 && (
                  <>
                    <label htmlFor="settings-quality-profile-114">Quality profile</label>
                    <select id="settings-quality-profile-114"
                      value={scoreProfileId}
                      onChange={(e) => setScoreProfileId(e.target.value ? Number(e.target.value) : "")}
                      style={{ maxWidth: 260, marginBottom: 12 }}
                    >
                      {profiles.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                    <FormatScoresTable profileId={scoreProfileId} scores={formatScores} onSaveScore={saveFormatScore} />
                  </>
                )}
              </div>
            ),
          },
        ]}
      />
      </div>
      <div style={{ display: tab === "subtitles" ? undefined : "none" }}>
      <SettingsSectionTiles
        sections={[
          {
            key: "importExclusions",
            label: "Import Exclusions",
            description: "Titles never auto-added or re-suggested",
            badge: `${exclusions.length} excluded`,
            badgeOk: exclusions.length > 0,
            maxWidth: 680,
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.85rem", marginTop: 0 }}>
                  Titles that should never be auto-added or re-suggested — search results show them dimmed,
                  and Trakt sync / Recommendations skip them silently. Add entries from Add Media's search
                  results or Recommendations' "Not interested" button.
                </p>
                {exclusions.length === 0 && <p className="empty">Nothing excluded yet.</p>}
                {exclusions.length > 0 && (
                  <ImportExclusionsTable exclusions={exclusions} mediaTypes={mediaTypes} onRemove={removeExclusion} />
                )}
              </div>
            ),
          },
          {
            key: "subtitleSync",
            label: "Subtitle Timing Sync",
            description: "Re-align subtitle timing after download",
            render: () => (
              <div>
                <label htmlFor="settings-sync-subtitle-timing-after-download-115">Sync subtitle timing after download</label>
                <select id="settings-sync-subtitle-timing-after-download-115"
                  key={settings.subtitleSyncEnabled ?? "sub-sync-empty"}
                  defaultValue={settings.subtitleSyncEnabled ?? "1"}
                  onChange={(e) => saveSetting("subtitleSyncEnabled", e.target.value)}
                >
                  <option value="1">Enabled — re-align timing (ffsubsync) for anything not an exact hash match</option>
                  <option value="0">Disabled</option>
                </select>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem" }}>
                  Uses the video's own audio track to re-align a downloaded subtitle's timestamps —
                  entirely local, no external API. Skipped for an OpenSubtitles exact moviehash
                  match (already trustworthy); applies to everything else, including Custom
                  provider results, which carry no confidence signal to check.
                </p>
              </div>
            ),
          },
          ...providers.map((p) => ({
            key: `subtitleProvider-${p.id}`,
            label: p.name,
            description: p.type === "custom" ? "Custom (JSON API)" : "OpenSubtitles",
            badge: p.languages || undefined,
            maxWidth: 420,
            render: () => (
              <div className="form-panel">
                <label htmlFor="settings-name-116">Name</label>
                <input
                  id="settings-name-116"
                  key={`subtitle-provider-name-${p.id}-${p.name}`}
                  defaultValue={p.name}
                  onBlur={(e) => saveProviderField(p.id, "name", e.target.value)}
                />
                <label htmlFor="settings-type-117">Type</label>
                <input id="settings-type-117" value={p.type === "custom" ? "Custom (JSON API)" : "OpenSubtitles"} disabled />
                <label htmlFor="settings-languages-118">Languages</label>
                <input
                  id="settings-languages-118"
                  key={`subtitle-provider-languages-${p.id}-${p.languages}`}
                  defaultValue={p.languages}
                  onBlur={(e) => saveProviderField(p.id, "languages", e.target.value)}
                />
                <button className="danger" onClick={() => removeProvider(p.id)}>
                  Delete subtitle provider
                </button>
              </div>
            ),
          })),
          {
            key: "addSubtitleProvider",
            label: "+ Add Subtitle Provider",
            description: "OpenSubtitles or a custom JSON search API",
            maxWidth: 680,
            render: () => (
              <div>
                <p style={{ color: "var(--muted)", fontSize: "0.8rem", marginTop: 0 }}>
                  OpenSubtitles is a hosted API and needs an API key. "Custom" points at any subtitle search
                  API you have access to that returns JSON and a directly-downloadable file URL per result —
                  useful for a legitimate provider with its own public API. AoNarr doesn't ship scrapers for
                  sites without a public API (e.g. Subscene/Addic7ed), since that would mean bypassing their
                  terms of service; use Custom instead if your provider has an API of its own.
                </p>
                <form className="form-panel" onSubmit={addProvider}>
                  <label htmlFor="settings-provider-type-119">Provider type</label>
                  <select id="settings-provider-type-119" value={subType} onChange={(e) => setSubType(e.target.value as "opensubtitles" | "custom")}>
                    <option value="opensubtitles">OpenSubtitles</option>
                    <option value="custom">Custom (JSON API)</option>
                  </select>
                  <label htmlFor="settings-name-120">Name</label>
                  <input id="settings-name-120" value={subName} onChange={(e) => setSubName(e.target.value)} />

                  {subType === "opensubtitles" ? (
                    <>
                      <label htmlFor="settings-opensubtitles-api-key-121">OpenSubtitles API key</label>
                      <input id="settings-opensubtitles-api-key-121" value={subApiKey} onChange={(e) => setSubApiKey(e.target.value)} required />
                      <label htmlFor="settings-hearing-impaired-subtitles-122">Hearing-impaired subtitles</label>
                      <select id="settings-hearing-impaired-subtitles-122" value={subHearingImpaired} onChange={(e) => setSubHearingImpaired(e.target.value)}>
                        <option value="">No preference (either)</option>
                        <option value="exclude">Exclude</option>
                        <option value="only">Require</option>
                      </select>
                      <label htmlFor="settings-forced-subtitles-foreign-dialogue-only-123">Forced subtitles (foreign-dialogue-only)</label>
                      <select id="settings-forced-subtitles-foreign-dialogue-only-123" value={subForeignPartsOnly} onChange={(e) => setSubForeignPartsOnly(e.target.value)}>
                        <option value="">No preference (either)</option>
                        <option value="exclude">Exclude</option>
                        <option value="only">Require</option>
                      </select>
                    </>
                  ) : (
                    <>
                      <label htmlFor="settings-api-key-sent-as-a-bearer-token-if-your-p-124">API key (sent as a Bearer token, if your provider needs one)</label>
                      <input id="settings-api-key-sent-as-a-bearer-token-if-your-p-124" value={subApiKey} onChange={(e) => setSubApiKey(e.target.value)} />
                      <label htmlFor="settings-search-url-template-query-and-languages--125">Search URL template ({"{query}"} and {"{languages}"} get substituted)</label>
                      <input id="settings-search-url-template-query-and-languages--125"
                        value={subSearchUrlTemplate}
                        onChange={(e) => setSubSearchUrlTemplate(e.target.value)}
                        placeholder="https://example.com/api/search?q={query}&lang={languages}"
                        required
                      />
                      <label htmlFor="settings-results-array-path-dot-path-blank-if-the-126">Results array path (dot path; blank if the response itself is the array)</label>
                      <input id="settings-results-array-path-dot-path-blank-if-the-126" value={subResultsPath} onChange={(e) => setSubResultsPath(e.target.value)} placeholder="data.results" />
                      <label htmlFor="settings-download-url-field-dot-path-within-each--127">Download URL field (dot path within each result)</label>
                      <input id="settings-download-url-field-dot-path-within-each--127" value={subDownloadUrlField} onChange={(e) => setSubDownloadUrlField(e.target.value)} required />
                      <label htmlFor="settings-language-field-128">Language field</label>
                      <input id="settings-language-field-128" value={subLanguageField} onChange={(e) => setSubLanguageField(e.target.value)} />
                      <label htmlFor="settings-release-name-field-129">Release name field</label>
                      <input id="settings-release-name-field-129" value={subReleaseField} onChange={(e) => setSubReleaseField(e.target.value)} />
                    </>
                  )}

                  <label htmlFor="settings-languages-comma-separated-iso-codes-130">Languages (comma-separated ISO codes)</label>
                  <input id="settings-languages-comma-separated-iso-codes-130" value={subLanguages} onChange={(e) => setSubLanguages(e.target.value)} />
                  <button type="submit">Add subtitle provider</button>
                </form>
              </div>
            ),
          },
        ]}
      />
      </div>
    </div>
  );
}
