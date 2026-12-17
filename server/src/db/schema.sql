-- AoNarr unified schema. Every media type (movie/series/artist/author) shares media_items;
-- season/episode and album/book granularity live in the sub_items / episodes tables below.

-- media_type/type are intentionally unconstrained here (not a fixed CHECK list): the valid set of
-- library types lives in services/mediaTypes.ts and is validated at the application layer, so
-- adding a new library type never requires a schema migration.
CREATE TABLE IF NOT EXISTS root_folders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  path TEXT NOT NULL UNIQUE,
  media_type TEXT NOT NULL,
  name TEXT
);

CREATE TABLE IF NOT EXISTS quality_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  allowed_qualities TEXT NOT NULL, -- JSON array, worst -> best
  cutoff TEXT NOT NULL,
  min_format_score INTEGER NOT NULL DEFAULT 0,
  max_size_gb REAL,
  prefer_cutoff_quality INTEGER NOT NULL DEFAULT 1, -- 1: never pick a quality above the cutoff while one at or below it is on offer; 0: best allowed quality, as Sonarr/Radarr
  upgrade_allowed INTEGER NOT NULL DEFAULT 1, -- 0: a file already on disk is never replaced by a better release
  cutoff_format_score INTEGER NOT NULL DEFAULT 0, -- above 0: a file scoring less keeps being upgraded even at the quality cutoff (custom formats)
  min_upgrade_format_score INTEGER NOT NULL DEFAULT 1, -- the least a same-quality release must add to the file's format score to replace it
  quality_groups TEXT NOT NULL DEFAULT '[]', -- JSON list of lists of quality names the profile treats as one tier
  quality_order TEXT -- JSON list of quality names, worst -> best, this profile ranks by; NULL = the global ladder order
);

-- Lidarr/Readarr-style metadata profile: which of an artist's release groups, or an author's works,
-- AoNarr lists at all. A music profile keeps the release groups whose primary type is listed in
-- primary_types and drops those carrying a secondary type listed in excluded_secondary_types; a book
-- profile can skip works without a date and box sets. An item uses its own profile, else its root
-- folder's default, else the setting defaultMetadataProfileId, else none: the global musicAlbumTypes
-- setting, as before profiles existed.
CREATE TABLE IF NOT EXISTS metadata_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  primary_types TEXT NOT NULL DEFAULT '["album"]', -- JSON list: album, ep, single, broadcast, other
  excluded_secondary_types TEXT NOT NULL DEFAULT '[]', -- JSON list: live, compilation, soundtrack, remix, dj-mix, demo, ...
  skip_missing_date INTEGER NOT NULL DEFAULT 0, -- books: drop a work with no publication date
  skip_sets INTEGER NOT NULL DEFAULT 0 -- books: drop box sets, omnibuses and collections
);

CREATE TABLE IF NOT EXISTS media_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  sort_title TEXT NOT NULL,
  year INTEGER,
  overview TEXT,
  poster_url TEXT,
  external_ids TEXT,
  path TEXT,
  root_folder_id INTEGER REFERENCES root_folders(id) ON DELETE SET NULL,
  quality_profile_id INTEGER REFERENCES quality_profiles(id) ON DELETE SET NULL,
  monitored INTEGER NOT NULL DEFAULT 1,
  has_file INTEGER NOT NULL DEFAULT 0,
  quality TEXT,
  protected INTEGER NOT NULL DEFAULT 0, -- excluded from watch-status auto-archival
  status TEXT NOT NULL DEFAULT 'unknown',
  added_at TEXT NOT NULL DEFAULT (datetime('now')),
  release_date TEXT, -- single/collection-shape items' own release date (movies from TMDB, etc.) — episodes/sub_items already have air_date/release_date of their own; this is what the Calendar shows single-shape items by
  backdrop_url TEXT, -- fanart/background image (distinct from poster_url) shown behind the media detail header, Radarr-style
  rating REAL, -- provider vote average (e.g. TMDB's 0-10 score) shown alongside quality/status badges
  runtime_minutes INTEGER,
  size_bytes INTEGER, -- imported file size, for the Library page's "Size on disk" column/sort (single-shape items only — episodic/collection parents don't roll this up from their children)
  studio TEXT, -- movies only; TMDB's first-listed production company, Radarr's "Studio" field
  auto_search_misses INTEGER NOT NULL DEFAULT 0, -- automatic searches in a row that grabbed nothing — see services/searchBackoff.ts
  last_auto_searched_at TEXT -- single-shape items only (movies/ROMs/adult); when runAutoSearch last actually searched this item, NULL if never — see scheduler.ts's per-cycle cap/fair-ordering
);

CREATE INDEX IF NOT EXISTS idx_media_items_type ON media_items(type);
-- Every one of these backs a routine, frequent lookup that previously ran as a full table scan:
-- status/monitored/has_file/root_folder_id are all WHERE-clause targets in buildMediaQuery.ts and
-- the scheduler's own monitored-items scan (runAutoSearch); sort_title is the Library page's
-- default sort column.
CREATE INDEX IF NOT EXISTS idx_media_items_status ON media_items(status);
CREATE INDEX IF NOT EXISTS idx_media_items_monitored ON media_items(monitored);
CREATE INDEX IF NOT EXISTS idx_media_items_has_file ON media_items(has_file);
CREATE INDEX IF NOT EXISTS idx_media_items_root_folder_id ON media_items(root_folder_id);
CREATE INDEX IF NOT EXISTS idx_media_items_sort_title ON media_items(sort_title);

-- The titles a release may name an item by (services/releaseAliases.ts): the item's own title
-- ('primary'), a provider's alternate titles ('tmdb_alt'), AniList synonyms ('anilist_synonym'),
-- scene aliases ('xem_alias'), the title an item was scanned in under before a rematch and titles
-- the admin adds ('user'). clean_title is the lookup key (services/releaseAliases.ts cleanTitle:
-- lowercase, accents folded, common words and punctuation dropped). season_number/episode_offset
-- are for Round 4's "Part 2"/"Final Season" anime mappings and are unused until then.
CREATE TABLE IF NOT EXISTS media_item_titles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  clean_title TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('primary', 'original', 'tmdb_alt', 'anilist_synonym', 'xem_alias', 'user')),
  year INTEGER,
  season_number INTEGER,
  episode_offset INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (media_item_id, clean_title)
);
CREATE INDEX IF NOT EXISTS idx_media_item_titles_clean_title ON media_item_titles(clean_title);

-- Season-level artwork (TV/anime only) — episodes don't carry a poster of their own, and a show's
-- own poster_url is the SHOW's poster, not any one season's. Not every provider exposes season
-- artwork (see fetchSeriesSeasonsFor in metadata.ts), so a season simply has no row here until one
-- is found — the season tile view falls back to the show's own poster when that happens.
CREATE TABLE IF NOT EXISTS seasons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  season_number INTEGER NOT NULL,
  poster_url TEXT,
  UNIQUE(media_item_id, season_number)
);

-- TV episodes (series only)
CREATE TABLE IF NOT EXISTS episodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  season_number INTEGER NOT NULL,
  episode_number INTEGER NOT NULL,
  title TEXT,
  air_date TEXT,
  overview TEXT,
  monitored INTEGER NOT NULL DEFAULT 1,
  has_file INTEGER NOT NULL DEFAULT 0,
  quality TEXT,
  file_path TEXT,
  auto_search_misses INTEGER NOT NULL DEFAULT 0, -- see services/searchBackoff.ts
  last_auto_searched_at TEXT, -- when runAutoSearch last actually searched this episode, NULL if never — see scheduler.ts's per-cycle cap/fair-ordering
  UNIQUE(media_item_id, season_number, episode_number)
);
-- The UNIQUE constraint above already gives media_item_id its own usable index (leftmost column
-- of a composite index/constraint), but the scheduler's hot "what's still missing for this show"
-- query filters on has_file too — a dedicated composite index serves that WHERE clause directly
-- instead of falling back to a per-row filter after the media_item_id lookup.
CREATE INDEX IF NOT EXISTS idx_episodes_media_item_has_file ON episodes(media_item_id, has_file);

-- Albums (artist) / Books (author) - generic sub-item table
CREATE TABLE IF NOT EXISTS sub_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  release_date TEXT,
  external_id TEXT, -- provider-specific album/book id; used to lazily fetch the track list
  external_provider TEXT, -- which metadata provider external_id belongs to (e.g. musicbrainz, deezer)
  monitored INTEGER NOT NULL DEFAULT 1,
  has_file INTEGER NOT NULL DEFAULT 0,
  quality TEXT,
  file_path TEXT,
  series_name TEXT, -- admin-tagged (no provider populates this today); links books across the
                     -- same or different parent authors that belong to one series
  series_position REAL, -- non-integer allowed (e.g. 2.5) for a novella/interstitial between two mainline books
  narrator TEXT, -- Audiobooks only; who reads this edition, distinct from the author/parent
  auto_search_misses INTEGER NOT NULL DEFAULT 0, -- see services/searchBackoff.ts
  last_auto_searched_at TEXT -- when runAutoSearch last actually searched this sub-item, NULL if never — see scheduler.ts's per-cycle cap/fair-ordering
);
-- Unlike episodes, sub_items has no UNIQUE constraint touching media_item_id at all — every
-- "this artist/author's albums/books" or "what's still missing" lookup was a bare, unindexed FK
-- scan before this.
CREATE INDEX IF NOT EXISTS idx_sub_items_media_item_has_file ON sub_items(media_item_id, has_file);

-- protocol/type are intentionally unconstrained (not a fixed CHECK list) — same reasoning as
-- media_items.type: the valid set lives in services/indexerClient.ts and services/downloadClient.ts
-- and is validated at the application layer, so adding a new protocol/client type never requires
-- a schema migration.
CREATE TABLE IF NOT EXISTS indexers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  protocol TEXT NOT NULL,
  url TEXT NOT NULL,
  api_key TEXT,
  categories TEXT NOT NULL DEFAULT '',
  media_types TEXT NOT NULL DEFAULT 'movie,series,anime,sports,ppv,artist,author,audiobook,comic,manga,rom,course,adult',
  enabled INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 25,
  minimum_seeders INTEGER NOT NULL DEFAULT 0, -- torrents with fewer seeders are rejected (0 = no minimum)
  config TEXT -- JSON blob, protocol-specific (e.g. DDL's JSON-field mapping); unused by torznab/newznab/rss
);

-- Rolling per-indexer search-attempt log (pruned to the most recent 50 rows per indexer by the
-- code that inserts into it — see recordIndexerHealth() in services/indexerClient.ts) — every real
-- search attempt through searchIndexer(), whether triggered manually, by auto-search, or by the
-- wanted-list cycle, plus the Indexers page's "Test" button. Powers the Indexers page's per-indexer
-- success-rate/response-time display and the health-check page's "indexer failing repeatedly" flag.
CREATE TABLE IF NOT EXISTS indexer_health (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  indexer_id INTEGER NOT NULL REFERENCES indexers(id) ON DELETE CASCADE,
  success INTEGER NOT NULL,
  response_time_ms INTEGER,
  error TEXT,
  checked_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_indexer_health_indexer_id ON indexer_health(indexer_id);

CREATE TABLE IF NOT EXISTS download_clients (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  host TEXT,
  port INTEGER,
  use_ssl INTEGER NOT NULL DEFAULT 0,
  username TEXT,
  password TEXT,
  api_key TEXT,
  category TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  audio_only INTEGER NOT NULL DEFAULT 0,
  download_types TEXT
);

-- A download client that failed is left alone for a while, longer each time it fails again (Sonarr's escalating
-- back-off: 1 minute up to 24 hours). Kept across a restart so a dead client is not tried again at full cost.
CREATE TABLE IF NOT EXISTS download_client_status (
  client_id INTEGER PRIMARY KEY REFERENCES download_clients(id) ON DELETE CASCADE,
  escalation_level INTEGER NOT NULL DEFAULT 0,
  initial_failure_at TEXT,
  most_recent_failure_at TEXT,
  disabled_till TEXT,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  episode_id INTEGER REFERENCES episodes(id) ON DELETE CASCADE,
  sub_item_id INTEGER REFERENCES sub_items(id) ON DELETE CASCADE,
  season_number INTEGER,
  title TEXT NOT NULL,
  indexer_id INTEGER REFERENCES indexers(id) ON DELETE SET NULL,
  download_client_id INTEGER REFERENCES download_clients(id) ON DELETE SET NULL,
  download_id TEXT,
  size INTEGER,
  quality TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  progress REAL NOT NULL DEFAULT 0,
  added_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_progress_at TEXT,
  download_path TEXT,
  -- Set while the row's import runs, so a restart mid-import is told apart from a skipped import
  -- (import_skipped_reason). import_resume_state: 0 = never resumed, 1 = waiting for the queue
  -- poller to retry it after a restart, 2 = that one automatic retry has been used, 3 = the import
  -- running is a Manual import, which a restart leaves for the admin to run again.
  import_started_at TEXT,
  import_skipped_reason TEXT,
  import_resume_state INTEGER NOT NULL DEFAULT 0,
  -- How the release was confirmed to be this item (services/releaseIdentity.ts: 'id', 'title',
  -- 'alias', 'title-main', 'title-noyear', 'none') and what grabbed it ('auto', 'interactive',
  -- 'irc', 'retry'). NULL on rows from before the identity gate, or for types it doesn't judge.
  match_type TEXT,
  grab_source TEXT,
  -- What the release was, kept so "Remove and Blocklist" can block that release and not just its name.
  protocol TEXT,
  publish_date TEXT,
  info_hash TEXT,
  -- Throttlearr (services/throttlearr): a grab held back until its download client has room. gate_state is NULL for a
  -- row that was never gated, else 'held' (waiting, no download_id yet), 'releasing' (being sent) or 'released'. A held
  -- row keeps status 'queued' so every query that counts queued rows still sees the target as covered.
  -- gate_payload is the JSON that addDownload needs later; gate_priority orders the release (higher first).
  gate_state TEXT,
  gate_held_at TEXT,
  gate_reason TEXT,
  gate_payload TEXT,
  gate_priority INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_queue_media_item_id ON queue(media_item_id);
CREATE INDEX IF NOT EXISTS idx_queue_status ON queue(status);
CREATE INDEX IF NOT EXISTS idx_queue_episode_id ON queue(episode_id);
CREATE INDEX IF NOT EXISTS idx_queue_sub_item_id ON queue(sub_item_id);

-- The albums one queued discography is for (services/discography.ts). Such a row has no sub_item_id of its
-- own; every other queue row has no entries here. Deleting the queue row or an album removes its link.
CREATE TABLE IF NOT EXISTS queue_targets (
  queue_id INTEGER NOT NULL REFERENCES queue(id) ON DELETE CASCADE,
  sub_item_id INTEGER NOT NULL REFERENCES sub_items(id) ON DELETE CASCADE,
  PRIMARY KEY (queue_id, sub_item_id)
);
CREATE INDEX IF NOT EXISTS idx_queue_targets_sub_item_id ON queue_targets(sub_item_id);

CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  data TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  episode_id INTEGER, -- what a grab was for; no foreign key, a history row outlives the episode
  sub_item_id INTEGER,
  season_number INTEGER
);
CREATE INDEX IF NOT EXISTS idx_history_media_item_id ON history(media_item_id);
CREATE INDEX IF NOT EXISTS idx_history_created_at ON history(created_at);

CREATE TABLE IF NOT EXISTS subtitle_providers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'opensubtitles',
  api_key TEXT,
  languages TEXT NOT NULL DEFAULT 'eng',
  enabled INTEGER NOT NULL DEFAULT 1
);

-- AI provider instances for AI-assisted matching features (e.g. a scanned-book vision fallback) —
-- type is unconstrained (not a fixed CHECK list) for the same reason indexers.protocol/
-- download_clients.type are: the valid set ("local"/"cloud") lives at the application layer.
-- Custom IPTV-style playlists (M3U feeds a media server like Plex/Jellyfin subscribes to as a
-- live-TV/tuner source) — an item is either an AoNarr library reference (media_item_id/episode_id,
-- streamed from its own downloaded file) or a raw external stream URL, so a playlist can mix
-- AoNarr content with actual live IPTV feeds. filler_url is always a plain URL the admin supplies
-- themselves (their own legally-hosted bumper/promo content) — AoNarr never sources or scrapes
-- "free" commercial content from anywhere, deliberately, for the same reason the DDL indexer and
-- Custom subtitle provider never ship scrapers: it would mean bypassing someone else's terms of
-- service (or, here, actual copyright) on AoNarr's behalf.
CREATE TABLE IF NOT EXISTS iptv_playlists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  insert_after_minutes INTEGER,
  insert_after_each_item INTEGER NOT NULL DEFAULT 0,
  filler_url TEXT
);

CREATE TABLE IF NOT EXISTS iptv_playlist_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  playlist_id INTEGER NOT NULL REFERENCES iptv_playlists(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  external_url TEXT,
  media_item_id INTEGER REFERENCES media_items(id) ON DELETE CASCADE,
  episode_id INTEGER REFERENCES episodes(id) ON DELETE CASCADE,
  duration_seconds INTEGER
);
CREATE INDEX IF NOT EXISTS idx_iptv_playlist_items_media_item_id ON iptv_playlist_items(media_item_id);
CREATE INDEX IF NOT EXISTS idx_iptv_playlist_items_episode_id ON iptv_playlist_items(episode_id);

-- A reusable library of filler clips (always an admin-supplied URL — see iptv_playlists' own
-- comment on why) that any number of playlists can attach and rotate through, instead of each
-- playlist only ever pointing at one single fixed filler_url.
CREATE TABLE IF NOT EXISTS iptv_filler_clips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  category TEXT,
  enabled INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS iptv_playlist_fillers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  playlist_id INTEGER NOT NULL REFERENCES iptv_playlists(id) ON DELETE CASCADE,
  filler_clip_id INTEGER NOT NULL REFERENCES iptv_filler_clips(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ai_providers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL, -- 'local' (e.g. Ollama) or 'cloud' (any OpenAI-compatible chat completions endpoint)
  base_url TEXT NOT NULL,
  api_key TEXT, -- required for 'cloud', optional for 'local' (some setups still gate on a key)
  model TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  is_default INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS custom_columns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  media_type TEXT, -- NULL = shown for every library type
  label TEXT NOT NULL,
  path TEXT NOT NULL, -- dot-path into the item, e.g. "mediaInfo.videoCodec" or "extraMetadata.tmdb.overview"
  position INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Ranked quality ladder; profiles pick a subset via allowed_qualities/cutoff. Seeded on first
-- boot with AoNarr's default resolution/source ladder, editable (rename, reorder, size limits).
CREATE TABLE IF NOT EXISTS qualities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  rank INTEGER NOT NULL UNIQUE,
  min_size_mb INTEGER,
  max_size_mb INTEGER,
  preferred_size_mb INTEGER
);

CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS media_item_tags (
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (media_item_id, tag_id)
);

-- Sonarr/Radarr-style delay profiles: withhold an *automatic* grab (scheduler auto-search and bulk
-- "search selected" — never a manual single-release grab, which is already an explicit choice) for
-- N minutes per protocol, to give a preferred protocol (e.g. Usenet) a window to show up before
-- settling for the other one. tag_id NULL is the default profile, applied to any item whose tags
-- (if any) don't match a more specific profile; profiles are tried in order_index order. Age is
-- measured from the release's own publish date (when the indexer reports one), not from when
-- AoNarr first saw it, so no extra "first seen" tracking state is needed — a release simply becomes
-- eligible once it's aged past the delay, re-checked on the next scheduled search pass.
CREATE TABLE IF NOT EXISTS delay_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tag_id INTEGER REFERENCES tags(id) ON DELETE CASCADE,
  enable_usenet INTEGER NOT NULL DEFAULT 1,
  enable_torrent INTEGER NOT NULL DEFAULT 1,
  usenet_delay_minutes INTEGER NOT NULL DEFAULT 0,
  torrent_delay_minutes INTEGER NOT NULL DEFAULT 0,
  bypass_if_highest_quality INTEGER NOT NULL DEFAULT 0,
  order_index INTEGER NOT NULL DEFAULT 0,
  preferred_protocol TEXT NOT NULL DEFAULT 'none', -- 'none' | 'usenet' | 'torrent': ranks equal releases, and the delay bypass needs it
  bypass_if_above_format_score INTEGER NOT NULL DEFAULT 0, -- 1: a release whose custom-format score reaches minimum_bypass_format_score is not delayed
  minimum_bypass_format_score INTEGER NOT NULL DEFAULT 0
);

-- Releases a delay profile held back, kept against their target so they are grabbed when the delay
-- ends (services/pendingStore.ts, pendingReleases.ts). pending_key makes a release unique per target.
CREATE TABLE IF NOT EXISTS pending_releases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  leaf_table TEXT NOT NULL,
  leaf_id INTEGER NOT NULL,
  release TEXT NOT NULL,
  pending_key TEXT NOT NULL UNIQUE,
  first_seen_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_pending_releases_leaf ON pending_releases(leaf_table, leaf_id);

-- Releases the admin told AoNarr to forget while a delay profile still held them (Activity, "Forget"): not held
-- again by a search or an RSS sync until expires_at (the delay window plus a day). The key is a hash of the
-- release link, which can carry an indexer key. Pruned by the pending-release job.
CREATE TABLE IF NOT EXISTS forgotten_releases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  leaf_table TEXT NOT NULL,
  leaf_id INTEGER NOT NULL,
  forgotten_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_forgotten_releases_expires ON forgotten_releases(expires_at);

-- User-defined release-title patterns (regex) that score releases up/down during grabbing,
-- similar to Sonarr/Radarr custom formats (e.g. prefer REMUX, avoid a bad release group).
CREATE TABLE IF NOT EXISTS custom_formats (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  patterns TEXT NOT NULL, -- JSON array of ConditionGroup objects (see services/customFormatScoring.ts)
  media_types TEXT, -- JSON array of media_type keys this format applies to; NULL/empty = every type (unrestricted, the pre-scoping default)
  trash_id TEXT, -- TRaSH-Guides format id, set only for formats pulled in via /custom-formats/trash-sync; lets a re-sync update rather than duplicate
  trash_scores TEXT -- JSON object of TRaSH score sets for this format ({"default": 1950, "anime-radarr": 975}); read when a TRaSH quality profile is imported
);

-- Per-profile score for a custom format; a format with no row for a given profile scores 0.
CREATE TABLE IF NOT EXISTS quality_profile_format_scores (
  quality_profile_id INTEGER NOT NULL REFERENCES quality_profiles(id) ON DELETE CASCADE,
  custom_format_id INTEGER NOT NULL REFERENCES custom_formats(id) ON DELETE CASCADE,
  score INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (quality_profile_id, custom_format_id)
);

-- Radarr/Sonarr-style Release Profiles: plain-text (non-regex) term lists checked against a
-- release's raw title, simpler and less precise than Custom Formats' condition groups — must-not-
-- contain rejects a release outright, must-contain requires at least one term to appear (skipped
-- entirely when empty, i.e. no requirement), and preferred terms each add their own score when
-- present (negative scores work as "downrank", same as Radarr's). Scoped by media_types the same
-- way custom_formats are; NULL/empty applies to every library type. See
-- services/customFormatScoring.ts's evaluateReleaseProfiles for how these combine with formats.
CREATE TABLE IF NOT EXISTS release_profiles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  must_contain TEXT NOT NULL DEFAULT '[]', -- JSON array of terms, OR'd (at least one must appear; empty = no requirement)
  must_not_contain TEXT NOT NULL DEFAULT '[]', -- JSON array of terms; any match rejects the release
  preferred TEXT NOT NULL DEFAULT '[]', -- JSON array of {term, score}
  media_types TEXT, -- JSON array of media_type keys; NULL/empty = every type
  indexer_ids TEXT, -- JSON array of indexer ids; NULL/empty = every indexer
  tag_ids TEXT -- JSON array of tag ids; NULL/empty = every tag
);

-- Individual tracks within an album (sub_items row for an artist). Fetched lazily from
-- MusicBrainz on demand rather than eagerly for every album (would blow through their rate limit).
CREATE TABLE IF NOT EXISTS tracks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sub_item_id INTEGER NOT NULL REFERENCES sub_items(id) ON DELETE CASCADE,
  track_number INTEGER NOT NULL,
  title TEXT NOT NULL,
  duration_seconds INTEGER,
  has_file INTEGER NOT NULL DEFAULT 0,
  file_path TEXT,
  UNIQUE(sub_item_id, track_number)
);

-- Optional, user-created groupings that can span media types (e.g. a movie, its comic source,
-- and its soundtrack album in one collection) — nothing requires an item to belong to one.
CREATE TABLE IF NOT EXISTS collections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT
);

CREATE TABLE IF NOT EXISTS collection_items (
  collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (collection_id, media_item_id)
);

-- Generic nested grouping above a media_item, for library types whose real-world organization
-- goes deeper than "one item, optionally with children" — e.g. ROMs (System -> Maker -> Game),
-- Adult (Site -> Maker -> Series -> Video), Online Videos and Courses (Site -> Creator -> item).
-- This is a manual, admin-curated browsing layer *on top of* however a type's items are actually
-- scanned/organized on disk (Adult/Courses folder-scan into shows/episodes independently of this
-- table — see media_items.legacy_shape and services/mediaTypes.ts's groupLevels doc comment) — an
-- item's group here is orthogonal to, and optional relative to, its own folder location. One table
-- serves every type rather than bespoke tables per hierarchy: `kind` names the level
-- (e.g. "system", "maker", "site"), `media_type` scopes it to one MEDIA_TYPES key, and
-- `parent_group_id` nests groups arbitrarily deep. A media_item's `group_id` (see below) points at
-- its immediate parent group — walk `parent_group_id` up from there for the full breadcrumb.
CREATE TABLE IF NOT EXISTS library_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  media_type TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  sort_name TEXT NOT NULL,
  overview TEXT, -- optional user-entered description for this group's own page (e.g. what a System/Company/Site/Creator is)
  logo_url TEXT, -- auto-fetched (site favicon / IGDB platform logo) or manually set; shown over the group's tile
  parent_group_id INTEGER REFERENCES library_groups(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Files moved here instead of straight-deleted (by archival's permanent-delete path and the
-- media Remove action) so they're recoverable until the scheduled cleanup job purges them.
-- recycle_path preserves the type/relative-path structure under the recycle bin root so browsing
-- it mirrors each library's own folder layout.
CREATE TABLE IF NOT EXISTS recycle_bin (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  media_item_id INTEGER REFERENCES media_items(id) ON DELETE SET NULL,
  media_type TEXT NOT NULL,
  title TEXT NOT NULL,
  original_path TEXT NOT NULL,
  recycle_path TEXT NOT NULL,
  size_bytes INTEGER,
  deleted_at TEXT NOT NULL DEFAULT (datetime('now')),
  restoring INTEGER NOT NULL DEFAULT 0, -- 1 while an async restore is in flight (large files move off the request thread)
  restore_error TEXT -- set if the last restore attempt failed, cleared on the next attempt
);
CREATE INDEX IF NOT EXISTS idx_recycle_bin_media_item_id ON recycle_bin(media_item_id);

-- Files the corrupt-media check (services/corruptMediaCheck.ts) flagged as failing validation,
-- held here instead of being recycled immediately when "review before recycling" is enabled in
-- Settings — an admin confirms (recycle it) or dismisses (false positive, leave the file alone)
-- each one. table_name/row_id identify the actual media_items/episodes/sub_items row so approving
-- can run the exact same recycle-and-mark-missing logic the automatic path already uses.
-- One row per duplicate group the scheduled duplicate-check job has already notified about — gates
-- notifyDuplicatesFound() so the same still-unmerged group doesn't renotify on every scan (see
-- runScheduledDuplicateCheck() in services/duplicateCheck.ts). Keyed on the same
-- (type, normalized-title, year) identity findDuplicateGroups() already groups by, not on the
-- member media_item ids, since a group's membership can change (a new duplicate joining) while its
-- identity stays the same.
CREATE TABLE IF NOT EXISTS duplicate_group_seen (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  normalized_key TEXT NOT NULL,
  first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(type, normalized_key)
);

CREATE TABLE IF NOT EXISTS corrupt_media_review (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  table_name TEXT NOT NULL, -- 'media_items' | 'episodes' | 'sub_items'
  row_id INTEGER NOT NULL,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  media_type TEXT NOT NULL,
  file_path TEXT NOT NULL,
  title TEXT NOT NULL,
  reason TEXT NOT NULL,
  detected_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_corrupt_media_review_media_item_id ON corrupt_media_review(media_item_id);

-- A public, unauthenticated read-only link to one media item's overview/poster — for sharing
-- outside the household without handing out a login. Revocable; optionally expiring.
CREATE TABLE IF NOT EXISTS share_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL UNIQUE,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_share_links_media_item_id ON share_links(media_item_id);

-- Recurring "auto-add anything new here" sources, checked on the same schedule as auto-search.
-- Distinct from watchlist_import (one-time CSV upload): these are re-fetched every cycle.
CREATE TABLE IF NOT EXISTS import_lists (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  url TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  quality_profile_id INTEGER REFERENCES quality_profiles(id) ON DELETE SET NULL,
  last_synced_at TEXT,
  last_added_count INTEGER,
  last_error TEXT,
  min_rating REAL,
  min_votes INTEGER,
  exclude_genres TEXT,
  root_folder_id INTEGER REFERENCES root_folders(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- What each import list held at its last sync, as the keys itemListKeys() (services/importLists.ts) reads off a
-- title: "<type>:tmdb:<id>", "<type>:imdb:<id>" or "artist:name:<name>". A list's clean-up leaves alone a title
-- that another enabled list still holds, and refuses to act on a list that has shrunk to less than half.
CREATE TABLE IF NOT EXISTS import_list_entries (
  list_id INTEGER NOT NULL REFERENCES import_lists(id) ON DELETE CASCADE,
  entry_key TEXT NOT NULL,
  PRIMARY KEY (list_id, entry_key)
);

-- A title that Watchlist Import or an Import List's recurring sync couldn't confidently match to
-- a metadata provider result — previously such a title was just silently dropped with no record
-- anywhere. `source` is either 'watchlist' or the import list's own name at the time it was queued
-- (kept as a snapshot, not a live join, so it still reads sensibly if the list is later renamed or
-- deleted); `import_list_id` is set only for the recurring-list case, null for a one-time watchlist
-- upload. Deduped by (source, import_list_id, type, title, year) regardless of status so a
-- dismissed item doesn't get silently re-queued on every subsequent sync.
CREATE TABLE IF NOT EXISTS import_review_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  import_list_id INTEGER REFERENCES import_lists(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  year INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolved', 'dismissed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT
);

-- User accounts. 'admin' rows are created once via the first-run setup wizard (or promoted);
-- the instance-wide API key (settings.apiKey) remains valid in parallel for automation/scripts.
-- 'user' rows are household members with limited, per-library access.
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL, -- "scrypt$salt$hash", see services/auth.ts
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  totp_secret TEXT,
  totp_enabled INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS user_library_access (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  media_type TEXT NOT NULL,
  PRIMARY KEY (user_id, media_type)
);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);

-- Passkeys (WebAuthn credentials): an extra way to sign in to an account, next to its password. credential_id and
-- public_key are base64url text. origin and rp_id are the address the passkey was added at: a sign-in with it is only
-- accepted from that same address. counter is the authenticator's signature counter (32 bits unsigned, hence BIGINT).
CREATE TABLE IF NOT EXISTS passkeys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,
  counter BIGINT NOT NULL DEFAULT 0,
  transports TEXT, -- JSON array of transport names
  name TEXT NOT NULL,
  origin TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT
);

-- A one-time, token-gated signup link an admin pre-configures (allowed libraries, content rating,
-- role) and shares — the recipient picks their own username/password at /invite/:token instead of
-- the admin typing it in for them (Wizarr's core idea, scoped to AoNarr's own household accounts
-- rather than a cross-server orchestrator). used_at is set the moment it's redeemed so a token
-- can't be reused; expires_at is optional (NULL = never expires).
CREATE TABLE IF NOT EXISTS user_invites (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT NOT NULL UNIQUE,
  allowed_types TEXT, -- JSON array of media_type keys
  max_content_rating TEXT,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT,
  used_at TEXT,
  used_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL
);

-- Autobrr's core idea: an IRC announce channel monitored in real time instead of waiting on
-- scheduled RSS/Torznab polling — a release can be grabbed within seconds of being posted rather
-- than up to searchIntervalMinutes later. announce_regex must have named capture groups
-- `title` and `url` (JS regex named groups, e.g. "New: (?<title>.+) - (?<url>https?://\S+)");
-- everything else about parsing an announce line is tracker-specific and left to that regex
-- rather than AoNarr shipping per-tracker definitions the way autobrr does for hundreds of sites.
CREATE TABLE IF NOT EXISTS irc_feeds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  port INTEGER NOT NULL DEFAULT 6697,
  use_ssl INTEGER NOT NULL DEFAULT 1,
  nickname TEXT NOT NULL,
  sasl_user TEXT,
  sasl_pass TEXT,
  channel TEXT NOT NULL,
  announce_regex TEXT NOT NULL,
  protocol TEXT NOT NULL DEFAULT 'torrent' CHECK (protocol IN ('torrent', 'usenet')),
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- Nicks (comma/space separated) whose lines are acted on; NULL accepts any sender in the channel.
  announcers TEXT
);

-- Requests submitted by restricted users; an admin approves (which adds the media item to the
-- library the normal way) or rejects.
CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  year INTEGER,
  overview TEXT,
  poster_url TEXT,
  external_ids TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  media_item_id INTEGER REFERENCES media_items(id) ON DELETE SET NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_requests_media_item_id ON requests(media_item_id);

-- Releases the scheduler/manual search should never grab again for a given media item — e.g. a
-- grab that turned out to be fake/corrupt/mislabeled.
CREATE TABLE IF NOT EXISTS blocklist (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  release_title TEXT NOT NULL,
  indexer_id INTEGER REFERENCES indexers(id) ON DELETE SET NULL,
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  protocol TEXT,
  size INTEGER,
  publish_date TEXT,
  info_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_blocklist_media_item_id ON blocklist(media_item_id);

-- Instant "this was just watched" signal from a Plex/Jellyfin/Emby webhook, distinct from the
-- polling-based fetchWatchedFiles() used by auto-archival — lets the dashboard's Recently
-- Watched widget update immediately instead of waiting for the next scheduled poll.
CREATE TABLE IF NOT EXISTS watch_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  media_item_id INTEGER REFERENCES media_items(id) ON DELETE CASCADE,
  episode_id INTEGER REFERENCES episodes(id) ON DELETE CASCADE,
  sub_item_id INTEGER REFERENCES sub_items(id) ON DELETE CASCADE,
  watched_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- This table has no natural cap on growth (one row per playback) and services/duplicateCheck.ts's
-- mergeMediaItems re-points every one of a loser's rows here on every single duplicate merge — an
-- un-indexed UPDATE ... WHERE media_item_id = ? against a few hundred thousand rows is a full table
-- scan, and since better-sqlite3 runs synchronously on the main thread, that scan blocks the entire
-- app (every request, from every user) for as long as it takes, not just the merge itself. Confirmed
-- live: a user working through the Duplicates page ("merging the dups") froze the whole server solid
-- (100%+ CPU, health checks timing out completely) with 659,897 rows and no index here.
CREATE INDEX IF NOT EXISTS idx_watch_events_media_item_id ON watch_events(media_item_id);
CREATE INDEX IF NOT EXISTS idx_watch_events_episode_id ON watch_events(episode_id);
CREATE INDEX IF NOT EXISTS idx_watch_events_sub_item_id ON watch_events(sub_item_id);
-- The Dashboard recently-watched list reads ORDER BY watched_at DESC LIMIT 50 every minute, and without this
-- it scans and sorts every row (124 ms per call at 660,000 rows).
CREATE INDEX IF NOT EXISTS idx_watch_events_watched_at ON watch_events(watched_at);

-- Per-release-group grab outcome history — a group that keeps producing releases that fail to
-- import (fake/mislabeled/corrupt) or get blocklisted is a weak tiebreaker signal against one
-- that consistently succeeds, used only when quality and custom-format score are already tied.
CREATE TABLE IF NOT EXISTS release_group_stats (
  release_group TEXT PRIMARY KEY,
  successes INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0
);

-- Another AoNarr instance's API this one can browse read-only — for a household running separate
-- instances per location, without duplicating the whole app's auth model for cross-instance access.
CREATE TABLE IF NOT EXISTS remote_instances (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  api_key TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- A friend's own Plex/Jellyfin/Emby server, shared with this user (not the media server AoNarr
-- manages its own library against, in the mediaServer* settings) — read-only, just for comparing
-- their library against this one to see what they have that's missing here.
CREATE TABLE IF NOT EXISTS friend_libraries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('plex', 'jellyfin', 'emby')),
  url TEXT NOT NULL,
  token TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- "Never suggest/add this again" — a title (optionally tied to an external id) that search
-- results, recommendations, and Trakt sync should all skip, distinct from the blocklist above
-- (which excludes a specific *release* for something already in the library, not a title from
-- ever being added at all).
CREATE TABLE IF NOT EXISTS import_exclusions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  year INTEGER,
  external_id TEXT,
  external_provider TEXT,
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Who did what, when — logins, requests, and admin actions on restricted-user accounts, for the
-- admin-only audit log.
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  username TEXT NOT NULL,
  event_type TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Periodic free/total-space samples per root folder, used to forecast days-until-full.
CREATE TABLE IF NOT EXISTS disk_usage_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  root_folder_id INTEGER NOT NULL REFERENCES root_folders(id) ON DELETE CASCADE,
  free_bytes INTEGER NOT NULL,
  total_bytes INTEGER NOT NULL,
  sampled_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Web Push subscriptions, one row per browser/device that opted in.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- User-added calendar entries not tied to any media item — a release-day watch party, a reminder,
-- anything worth marking on the same Calendar page the library's own upcoming episodes/albums/
-- movies show on.
CREATE TABLE IF NOT EXISTS custom_calendar_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  date TEXT NOT NULL, -- YYYY-MM-DD
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Radarr/Sonarr-style remote path mappings: when a download client runs on a different host/
-- container than AoNarr and doesn't share an identical filesystem layout, the client reports a
-- completed download's location in its OWN path namespace (qBittorrent's save_path/content_path,
-- SABnzbd's history "storage" field) which AoNarr can't read directly. Each mapping rewrites a
-- remote_path prefix that client reports to the local_path prefix AoNarr actually sees (e.g. an
-- NFS/SMB share mounted at different paths on each side). Applied in services/downloadClient.ts's
-- applyRemotePathMapping(); scoped per download_client_id since two clients could use different
-- mount layouts even for the same underlying storage.
CREATE TABLE IF NOT EXISTS remote_path_mappings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  download_client_id INTEGER NOT NULL REFERENCES download_clients(id) ON DELETE CASCADE,
  remote_path TEXT NOT NULL,
  local_path TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Named, reusable combinations of a library page's sort/filter/view/column settings — the
-- lightweight per-browser localStorage state (Round 64) remembers your LAST choice; this is for
-- explicitly saving a particular combination (e.g. "Missing 4K remuxes") to switch back to later,
-- shared instance-wide the same way quality profiles/custom formats are rather than per-user.
CREATE TABLE IF NOT EXISTS saved_library_views (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  media_type TEXT NOT NULL,
  name TEXT NOT NULL,
  config TEXT NOT NULL, -- JSON: {sortKey, statusFilter, tagFilter, contentRatingFilter, viewMode, posterSize, listColumns, posterFields}
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(media_type, name)
);

-- Global-search acceleration (SQLite only — Postgres has no FTS5; routes/librarySearch.ts falls
-- back to its original LIKE/ILIKE UNION ALL query there instead). One row per searchable title
-- anywhere in the library: the item's own title ('title' rows), plus every episode ('episode')
-- and sub_item ('child') title, so a leading-wildcard `LIKE '%x%'` full scan of three tables
-- becomes a single indexed MATCH. Kept in sync entirely by the triggers below — nothing in the
-- application layer needs to know this index exists or update it directly. `source_id` is the
-- originating row's own primary key (media_items.id / episodes.id / sub_items.id), used together
-- with match_type to address one specific row for UPDATE/DELETE (match_type alone isn't unique —
-- a show has many episode rows). Existing installs get a one-time backfill in db/client.ts, since
-- triggers only ever fire on rows changed *after* this table exists.
CREATE VIRTUAL TABLE IF NOT EXISTS library_search_fts USING fts5(
  media_item_id UNINDEXED,
  match_type UNINDEXED,
  source_id UNINDEXED,
  match_detail UNINDEXED,
  title
);

-- FTS5 virtual tables can't take a normal CREATE INDEX, so match_type/source_id above are
-- UNINDEXED and any UPDATE/DELETE trigger that filters on them (instead of on `rowid`, the one
-- access path an FTS5 table always indexes) does a full scan of the whole virtual table — fine
-- for a rare single-row lookup, ruinous once it fires per-row inside a bulk operation: merging two
-- large duplicate TV shows (thousands of episodes re-parented) fired the episodes UPDATE trigger
-- once per moved episode, each one scanning the library's full 160k+-row search index, and froze
-- the app solid (Round 360). This table maps (match_type, source_id) to the matching
-- FTS row's own rowid — a real, indexed lookup — so the triggers below can resolve straight to
-- `WHERE rowid = ...` instead of scanning by the unindexed columns. Existing installs get a
-- one-time backfill plus a trigger-definition upgrade in db/client.ts, since CREATE TRIGGER IF NOT
-- EXISTS never replaces a trigger that already exists under the old definition.
CREATE TABLE IF NOT EXISTS library_search_fts_lookup (
  match_type TEXT NOT NULL,
  source_id INTEGER NOT NULL,
  fts_rowid INTEGER NOT NULL,
  PRIMARY KEY (match_type, source_id)
) WITHOUT ROWID;

CREATE TRIGGER IF NOT EXISTS trg_fts_media_items_ai AFTER INSERT ON media_items BEGIN
  INSERT INTO library_search_fts(media_item_id, match_type, source_id, match_detail, title)
  VALUES (new.id, 'title', new.id, NULL, new.title);
  INSERT INTO library_search_fts_lookup(match_type, source_id, fts_rowid) VALUES ('title', new.id, last_insert_rowid());
END;
CREATE TRIGGER IF NOT EXISTS trg_fts_media_items_au AFTER UPDATE OF title ON media_items BEGIN
  UPDATE library_search_fts SET title = new.title
  WHERE rowid = (SELECT fts_rowid FROM library_search_fts_lookup WHERE match_type = 'title' AND source_id = new.id);
END;
CREATE TRIGGER IF NOT EXISTS trg_fts_media_items_ad AFTER DELETE ON media_items BEGIN
  DELETE FROM library_search_fts
  WHERE rowid = (SELECT fts_rowid FROM library_search_fts_lookup WHERE match_type = 'title' AND source_id = old.id);
  DELETE FROM library_search_fts_lookup WHERE match_type = 'title' AND source_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_fts_episodes_ai AFTER INSERT ON episodes BEGIN
  INSERT INTO library_search_fts(media_item_id, match_type, source_id, match_detail, title)
  VALUES (new.media_item_id, 'episode', new.id, new.title, new.title);
  INSERT INTO library_search_fts_lookup(match_type, source_id, fts_rowid) VALUES ('episode', new.id, last_insert_rowid());
END;
-- The episode/sub_item update triggers also fire on media_item_id so a re-parented row (duplicate
-- merge, series split) stays searchable under its new item. db/client.ts replaces older title-only
-- and pre-lookup-table versions of these triggers on existing databases.
CREATE TRIGGER IF NOT EXISTS trg_fts_episodes_au AFTER UPDATE OF title, media_item_id ON episodes BEGIN
  UPDATE library_search_fts SET title = new.title, match_detail = new.title, media_item_id = new.media_item_id
  WHERE rowid = (SELECT fts_rowid FROM library_search_fts_lookup WHERE match_type = 'episode' AND source_id = old.id);
END;
CREATE TRIGGER IF NOT EXISTS trg_fts_episodes_ad AFTER DELETE ON episodes BEGIN
  DELETE FROM library_search_fts
  WHERE rowid = (SELECT fts_rowid FROM library_search_fts_lookup WHERE match_type = 'episode' AND source_id = old.id);
  DELETE FROM library_search_fts_lookup WHERE match_type = 'episode' AND source_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_fts_sub_items_ai AFTER INSERT ON sub_items BEGIN
  INSERT INTO library_search_fts(media_item_id, match_type, source_id, match_detail, title)
  VALUES (new.media_item_id, 'child', new.id, new.title, new.title);
  INSERT INTO library_search_fts_lookup(match_type, source_id, fts_rowid) VALUES ('child', new.id, last_insert_rowid());
END;
CREATE TRIGGER IF NOT EXISTS trg_fts_sub_items_au AFTER UPDATE OF title, media_item_id ON sub_items BEGIN
  UPDATE library_search_fts SET title = new.title, match_detail = new.title, media_item_id = new.media_item_id
  WHERE rowid = (SELECT fts_rowid FROM library_search_fts_lookup WHERE match_type = 'child' AND source_id = old.id);
END;
CREATE TRIGGER IF NOT EXISTS trg_fts_sub_items_ad AFTER DELETE ON sub_items BEGIN
  DELETE FROM library_search_fts
  WHERE rowid = (SELECT fts_rowid FROM library_search_fts_lookup WHERE match_type = 'child' AND source_id = old.id);
  DELETE FROM library_search_fts_lookup WHERE match_type = 'child' AND source_id = old.id;
END;

-- How long ago automatic searches stopped finding anything, per target and season (services/searchBackoff.ts).
-- A target the last few searches found nothing for is searched less often, until something may have changed.
CREATE TABLE IF NOT EXISTS season_searches (
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  season_number INTEGER NOT NULL,
  misses INTEGER NOT NULL DEFAULT 0,
  last_searched_at TEXT,
  PRIMARY KEY (media_item_id, season_number)
);

-- Where the RSS sync (services/rssSync.ts) left off in each indexer's recent-releases feed: the newest
-- release it had seen, so the next run reads only what is newer.
CREATE TABLE IF NOT EXISTS rss_sync_state (
  indexer_id INTEGER NOT NULL REFERENCES indexers(id) ON DELETE CASCADE,
  feed_key TEXT NOT NULL,
  last_seen_url TEXT,
  last_seen_at TEXT,
  last_run_at TEXT,
  PRIMARY KEY (indexer_id, feed_key)
);

-- The newest releases the RSS sync judged and what it decided about each (services/rssDecisions.ts), kept
-- for the "Recent RSS releases" list on Activity. Trimmed to the newest few hundred on every run.
CREATE TABLE IF NOT EXISTS rss_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  indexer_id INTEGER REFERENCES indexers(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  protocol TEXT,
  outcome TEXT NOT NULL, -- grabbed | held | rejected | unmatched | skipped
  reason TEXT,
  media_item_id INTEGER REFERENCES media_items(id) ON DELETE SET NULL,
  episode_id INTEGER REFERENCES episodes(id) ON DELETE SET NULL,
  sub_item_id INTEGER REFERENCES sub_items(id) ON DELETE SET NULL,
  release TEXT -- the release as the feed listed it (JSON), so one mapped by hand can be judged again
);

-- One row per run of a scheduled job, so the Jobs page keeps its last result across a restart, a run
-- missed while the app was down can be caught up, and a job that keeps failing shows in Health.
-- Trimmed to 30 days by the housekeeping job.
CREATE TABLE IF NOT EXISTS job_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_key TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  error TEXT,
  duration_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_job_runs_job_key_started_at ON job_runs(job_key, started_at);

-- An indexer's failure backoff, kept across a restart (it used to start from zero, so after every
-- restart each dead indexer was tried again at full cost). Written by services/indexerClient.ts.
CREATE TABLE IF NOT EXISTS indexer_status (
  indexer_id INTEGER PRIMARY KEY REFERENCES indexers(id) ON DELETE CASCADE,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  backoff_until TEXT,
  backoff_reason TEXT,
  backoff_set_at TEXT
);

-- A notification connection (Sonarr/Radarr's Settings > Connect): one named destination of one kind, each with its
-- own events and tags, so two Discord channels can get different events. config is JSON; every secret field in it
-- (webhook URLs, tokens, passwords, header values) is encrypted at rest (services/notificationConnections.ts).
-- events: a comma list of event keys, NULL = the defaults (every event except the bulk ones, services/notifications.ts).
-- tag_ids: JSON list, NULL = every title; else only titles carrying one of the tags.
CREATE TABLE IF NOT EXISTS notification_connections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '{}',
  events TEXT,
  tag_ids TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Auto tagging (Sonarr's "Auto Tagging", services/autoTag.ts): a rule gives the titles that meet its conditions its tags.
-- Conditions are library types, genres and import lists (JSON lists; an empty one is no condition), joined by match_mode
-- ('any' = one condition is enough, 'all' = every condition with values must hold). remove_when_unmatched takes the tags
-- a rule added back off a title that stops matching; a tag the admin set by hand is never removed.
CREATE TABLE IF NOT EXISTS auto_tag_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  match_mode TEXT NOT NULL DEFAULT 'any',
  library_types TEXT,
  genres TEXT,
  list_ids TEXT,
  tag_ids TEXT NOT NULL DEFAULT '[]',
  remove_when_unmatched INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Which rule put a tag on a title, so a rule only ever removes what it added itself. A row here exists only for a tag
-- the rule gave the title (a tag the title already had by hand is not recorded); two rules wanting one tag both get a row.
-- media_item_tags itself is unchanged: this is a side table, and its rows go with the title, the tag or the rule.
CREATE TABLE IF NOT EXISTS media_item_auto_tags (
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  rule_id INTEGER NOT NULL REFERENCES auto_tag_rules(id) ON DELETE CASCADE,
  PRIMARY KEY (media_item_id, tag_id, rule_id)
);
CREATE INDEX IF NOT EXISTS idx_media_item_auto_tags_rule_id ON media_item_auto_tags(rule_id);
