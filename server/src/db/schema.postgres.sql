-- AoNarr unified schema. Every media type (movie/series/artist/author) shares media_items;
-- season/episode and album/book granularity live in the sub_items / episodes tables below.

-- media_type/type are intentionally unconstrained here (not a fixed CHECK list): the valid set of
-- library types lives in services/mediaTypes.ts and is validated at the application layer, so
-- adding a new library type never requires a schema migration.
CREATE TABLE IF NOT EXISTS root_folders (
  id SERIAL PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  media_type TEXT NOT NULL,
  name TEXT
);

CREATE TABLE IF NOT EXISTS quality_profiles (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  allowed_qualities TEXT NOT NULL, -- JSON array, worst -> best
  cutoff TEXT NOT NULL,
  min_format_score INTEGER NOT NULL DEFAULT 0,
  max_size_gb REAL,
  prefer_cutoff_quality INTEGER NOT NULL DEFAULT 1,
  upgrade_allowed INTEGER NOT NULL DEFAULT 1,
  cutoff_format_score INTEGER NOT NULL DEFAULT 0,
  min_upgrade_format_score INTEGER NOT NULL DEFAULT 1,
  quality_groups TEXT NOT NULL DEFAULT '[]',
  quality_order TEXT
);

CREATE TABLE IF NOT EXISTS metadata_profiles (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  primary_types TEXT NOT NULL DEFAULT '["album"]',
  excluded_secondary_types TEXT NOT NULL DEFAULT '[]',
  skip_missing_date INTEGER NOT NULL DEFAULT 0,
  skip_sets INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS media_items (
  id SERIAL PRIMARY KEY,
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
  added_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  release_date TEXT, -- single/collection-shape items' own release date (movies from TMDB, etc.) — episodes/sub_items already have air_date/release_date of their own; this is what the Calendar shows single-shape items by
  backdrop_url TEXT,
  rating REAL,
  runtime_minutes INTEGER,
  size_bytes BIGINT,
  studio TEXT,
  auto_search_misses INTEGER NOT NULL DEFAULT 0,
  last_auto_searched_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_media_items_type ON media_items(type);
CREATE INDEX IF NOT EXISTS idx_media_items_status ON media_items(status);
CREATE INDEX IF NOT EXISTS idx_media_items_monitored ON media_items(monitored);
CREATE INDEX IF NOT EXISTS idx_media_items_has_file ON media_items(has_file);
CREATE INDEX IF NOT EXISTS idx_media_items_root_folder_id ON media_items(root_folder_id);
CREATE INDEX IF NOT EXISTS idx_media_items_sort_title ON media_items(sort_title);

-- See schema.sql.
CREATE TABLE IF NOT EXISTS media_item_titles (
  id SERIAL PRIMARY KEY,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  clean_title TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('primary', 'original', 'tmdb_alt', 'anilist_synonym', 'xem_alias', 'user')),
  year INTEGER,
  season_number INTEGER,
  episode_offset INTEGER,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  UNIQUE (media_item_id, clean_title)
);
CREATE INDEX IF NOT EXISTS idx_media_item_titles_clean_title ON media_item_titles(clean_title);

-- Season-level artwork (TV/anime only) — episodes don't carry a poster of their own, and a show's
-- own poster_url is the SHOW's poster, not any one season's. Not every provider exposes season
-- artwork (see fetchSeriesSeasonsFor in metadata.ts), so a season simply has no row here until one
-- is found — the season tile view falls back to the show's own poster when that happens.
CREATE TABLE IF NOT EXISTS seasons (
  id SERIAL PRIMARY KEY,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  season_number INTEGER NOT NULL,
  poster_url TEXT,
  UNIQUE(media_item_id, season_number)
);

-- TV episodes (series only)
CREATE TABLE IF NOT EXISTS episodes (
  id SERIAL PRIMARY KEY,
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
  auto_search_misses INTEGER NOT NULL DEFAULT 0,
  last_auto_searched_at TEXT,
  UNIQUE(media_item_id, season_number, episode_number)
);
CREATE INDEX IF NOT EXISTS idx_episodes_media_item_has_file ON episodes(media_item_id, has_file);

-- Albums (artist) / Books (author) - generic sub-item table
CREATE TABLE IF NOT EXISTS sub_items (
  id SERIAL PRIMARY KEY,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  release_date TEXT,
  external_id TEXT, -- provider-specific album/book id; used to lazily fetch the track list
  external_provider TEXT, -- which metadata provider external_id belongs to (e.g. musicbrainz, deezer)
  monitored INTEGER NOT NULL DEFAULT 1,
  has_file INTEGER NOT NULL DEFAULT 0,
  quality TEXT,
  file_path TEXT,
  series_name TEXT,
  series_position REAL,
  narrator TEXT,
  auto_search_misses INTEGER NOT NULL DEFAULT 0,
  last_auto_searched_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sub_items_media_item_has_file ON sub_items(media_item_id, has_file);

-- protocol/type are intentionally unconstrained (not a fixed CHECK list) — same reasoning as
-- media_items.type: the valid set lives in services/indexerClient.ts and services/downloadClient.ts
-- and is validated at the application layer, so adding a new protocol/client type never requires
-- a schema migration.
CREATE TABLE IF NOT EXISTS indexers (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  protocol TEXT NOT NULL,
  url TEXT NOT NULL,
  api_key TEXT,
  categories TEXT NOT NULL DEFAULT '',
  media_types TEXT NOT NULL DEFAULT 'movie,series,anime,sports,ppv,artist,author,audiobook,comic,manga,rom,course,adult',
  enabled INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 25,
  minimum_seeders INTEGER NOT NULL DEFAULT 0,
  config TEXT -- JSON blob, protocol-specific (e.g. DDL's JSON-field mapping); unused by torznab/newznab/rss
);

-- Rolling per-indexer search-attempt log (pruned to the most recent 50 rows per indexer by the
-- code that inserts into it — see recordIndexerHealth() in services/indexerClient.ts) — every real
-- search attempt through searchIndexer(), whether triggered manually, by auto-search, or by the
-- wanted-list cycle, plus the Indexers page's "Test" button. Powers the Indexers page's per-indexer
-- success-rate/response-time display and the health-check page's "indexer failing repeatedly" flag.
CREATE TABLE IF NOT EXISTS indexer_health (
  id SERIAL PRIMARY KEY,
  indexer_id INTEGER NOT NULL REFERENCES indexers(id) ON DELETE CASCADE,
  success INTEGER NOT NULL,
  response_time_ms INTEGER,
  error TEXT,
  checked_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);
CREATE INDEX IF NOT EXISTS idx_indexer_health_indexer_id ON indexer_health(indexer_id);

CREATE TABLE IF NOT EXISTS download_clients (
  id SERIAL PRIMARY KEY,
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
  id SERIAL PRIMARY KEY,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  episode_id INTEGER REFERENCES episodes(id) ON DELETE CASCADE,
  sub_item_id INTEGER REFERENCES sub_items(id) ON DELETE CASCADE,
  season_number INTEGER,
  title TEXT NOT NULL,
  indexer_id INTEGER REFERENCES indexers(id) ON DELETE SET NULL,
  download_client_id INTEGER REFERENCES download_clients(id) ON DELETE SET NULL,
  download_id TEXT,
  size BIGINT,
  quality TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  -- Not REAL: that is float4 here (unlike SQLite's 8-byte REAL), so a client's full-precision
  -- progress never compares equal to its stored value and stalled downloads are never detected.
  progress DOUBLE PRECISION NOT NULL DEFAULT 0,
  added_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  updated_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  last_progress_at TEXT,
  download_path TEXT,
  -- See schema.sql.
  import_started_at TEXT,
  import_skipped_reason TEXT,
  import_resume_state INTEGER NOT NULL DEFAULT 0,
  match_type TEXT,
  grab_source TEXT,
  protocol TEXT,
  publish_date TEXT,
  info_hash TEXT,
  -- Throttlearr, see schema.sql.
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
  id SERIAL PRIMARY KEY,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  data TEXT,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  episode_id INTEGER, -- what a grab was for; no foreign key, a history row outlives the episode
  sub_item_id INTEGER,
  season_number INTEGER
);
CREATE INDEX IF NOT EXISTS idx_history_media_item_id ON history(media_item_id);
CREATE INDEX IF NOT EXISTS idx_history_created_at ON history(created_at);

CREATE TABLE IF NOT EXISTS subtitle_providers (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'opensubtitles',
  api_key TEXT,
  languages TEXT NOT NULL DEFAULT 'eng',
  enabled INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS iptv_playlists (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  insert_after_minutes INTEGER,
  insert_after_each_item INTEGER NOT NULL DEFAULT 0,
  filler_url TEXT
);

CREATE TABLE IF NOT EXISTS iptv_playlist_items (
  id SERIAL PRIMARY KEY,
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

CREATE TABLE IF NOT EXISTS iptv_filler_clips (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  category TEXT,
  enabled INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS iptv_playlist_fillers (
  id SERIAL PRIMARY KEY,
  playlist_id INTEGER NOT NULL REFERENCES iptv_playlists(id) ON DELETE CASCADE,
  filler_clip_id INTEGER NOT NULL REFERENCES iptv_filler_clips(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ai_providers (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api_key TEXT,
  model TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  is_default INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS custom_columns (
  id SERIAL PRIMARY KEY,
  media_type TEXT,
  label TEXT NOT NULL,
  path TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Ranked quality ladder; profiles pick a subset via allowed_qualities/cutoff. Seeded on first
-- boot with AoNarr's default resolution/source ladder, editable (rename, reorder, size limits).
CREATE TABLE IF NOT EXISTS qualities (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  rank INTEGER NOT NULL UNIQUE,
  min_size_mb INTEGER,
  max_size_mb INTEGER,
  preferred_size_mb INTEGER
);

CREATE TABLE IF NOT EXISTS tags (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS media_item_tags (
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (media_item_id, tag_id)
);

-- Sonarr/Radarr-style delay profiles — see schema.sql's copy of this comment for the full rationale.
CREATE TABLE IF NOT EXISTS delay_profiles (
  id SERIAL PRIMARY KEY,
  tag_id INTEGER REFERENCES tags(id) ON DELETE CASCADE,
  enable_usenet INTEGER NOT NULL DEFAULT 1,
  enable_torrent INTEGER NOT NULL DEFAULT 1,
  usenet_delay_minutes INTEGER NOT NULL DEFAULT 0,
  torrent_delay_minutes INTEGER NOT NULL DEFAULT 0,
  bypass_if_highest_quality INTEGER NOT NULL DEFAULT 0,
  order_index INTEGER NOT NULL DEFAULT 0,
  preferred_protocol TEXT NOT NULL DEFAULT 'none',
  bypass_if_above_format_score INTEGER NOT NULL DEFAULT 0,
  minimum_bypass_format_score INTEGER NOT NULL DEFAULT 0
);

-- Releases a delay profile held back — see schema.sql's copy of this comment.
CREATE TABLE IF NOT EXISTS pending_releases (
  id SERIAL PRIMARY KEY,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  leaf_table TEXT NOT NULL,
  leaf_id INTEGER NOT NULL,
  release TEXT NOT NULL,
  pending_key TEXT NOT NULL UNIQUE,
  first_seen_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);
CREATE INDEX IF NOT EXISTS idx_pending_releases_leaf ON pending_releases(leaf_table, leaf_id);

-- Releases the admin told AoNarr to forget — see schema.sql's copy of this comment.
CREATE TABLE IF NOT EXISTS forgotten_releases (
  id SERIAL PRIMARY KEY,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  leaf_table TEXT NOT NULL,
  leaf_id INTEGER NOT NULL,
  forgotten_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_forgotten_releases_expires ON forgotten_releases(expires_at);

-- User-defined release-title patterns (regex) that score releases up/down during grabbing,
-- similar to Sonarr/Radarr custom formats (e.g. prefer REMUX, avoid a bad release group).
CREATE TABLE IF NOT EXISTS custom_formats (
  id SERIAL PRIMARY KEY,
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

-- Radarr/Sonarr-style Release Profiles — see schema.sql's copy of this table for the full note.
CREATE TABLE IF NOT EXISTS release_profiles (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  must_contain TEXT NOT NULL DEFAULT '[]',
  must_not_contain TEXT NOT NULL DEFAULT '[]',
  preferred TEXT NOT NULL DEFAULT '[]',
  media_types TEXT,
  indexer_ids TEXT,
  tag_ids TEXT
);

-- Individual tracks within an album (sub_items row for an artist). Fetched lazily from
-- MusicBrainz on demand rather than eagerly for every album (would blow through their rate limit).
CREATE TABLE IF NOT EXISTS tracks (
  id SERIAL PRIMARY KEY,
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
  id SERIAL PRIMARY KEY,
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
  id SERIAL PRIMARY KEY,
  media_type TEXT NOT NULL,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  sort_name TEXT NOT NULL,
  overview TEXT, -- optional user-entered description for this group's own page (e.g. what a System/Company/Site/Creator is)
  logo_url TEXT, -- auto-fetched (site favicon / IGDB platform logo) or manually set; shown over the group's tile
  parent_group_id INTEGER REFERENCES library_groups(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

-- Files moved here instead of straight-deleted (by archival's permanent-delete path and the
-- media Remove action) so they're recoverable until the scheduled cleanup job purges them.
-- recycle_path preserves the type/relative-path structure under the recycle bin root so browsing
-- it mirrors each library's own folder layout.
CREATE TABLE IF NOT EXISTS recycle_bin (
  id SERIAL PRIMARY KEY,
  media_item_id INTEGER REFERENCES media_items(id) ON DELETE SET NULL,
  media_type TEXT NOT NULL,
  title TEXT NOT NULL,
  original_path TEXT NOT NULL,
  recycle_path TEXT NOT NULL,
  size_bytes BIGINT,
  deleted_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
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
  id SERIAL PRIMARY KEY,
  type TEXT NOT NULL,
  normalized_key TEXT NOT NULL,
  first_seen_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  UNIQUE(type, normalized_key)
);

CREATE TABLE IF NOT EXISTS corrupt_media_review (
  id SERIAL PRIMARY KEY,
  table_name TEXT NOT NULL, -- 'media_items' | 'episodes' | 'sub_items'
  row_id INTEGER NOT NULL,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  media_type TEXT NOT NULL,
  file_path TEXT NOT NULL,
  title TEXT NOT NULL,
  reason TEXT NOT NULL,
  detected_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);
CREATE INDEX IF NOT EXISTS idx_corrupt_media_review_media_item_id ON corrupt_media_review(media_item_id);

-- A public, unauthenticated read-only link to one media item's overview/poster — for sharing
-- outside the household without handing out a login. Revocable; optionally expiring.
CREATE TABLE IF NOT EXISTS share_links (
  id SERIAL PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  expires_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_share_links_media_item_id ON share_links(media_item_id);

-- Recurring "auto-add anything new here" sources, checked on the same schedule as auto-search.
-- Distinct from watchlist_import (one-time CSV upload): these are re-fetched every cycle.
CREATE TABLE IF NOT EXISTS import_lists (
  id SERIAL PRIMARY KEY,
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
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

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
  id SERIAL PRIMARY KEY,
  source TEXT NOT NULL,
  import_list_id INTEGER REFERENCES import_lists(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  year INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolved', 'dismissed')),
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  resolved_at TEXT
);

-- User accounts. 'admin' rows are created once via the first-run setup wizard (or promoted);
-- the instance-wide API key (settings.apiKey) remains valid in parallel for automation/scripts.
-- 'user' rows are household members with limited, per-library access.
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL, -- "scrypt$salt$hash", see services/auth.ts
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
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
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS passkeys (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,
  counter BIGINT NOT NULL DEFAULT 0,
  transports TEXT,
  name TEXT NOT NULL,
  origin TEXT NOT NULL,
  rp_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  last_used_at TEXT
);

CREATE TABLE IF NOT EXISTS user_invites (
  id SERIAL PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  allowed_types TEXT,
  max_content_rating TEXT,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  expires_at TEXT,
  used_at TEXT,
  used_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS irc_feeds (
  id SERIAL PRIMARY KEY,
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
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  -- Nicks (comma/space separated) whose lines are acted on; NULL accepts any sender in the channel.
  announcers TEXT
);

-- Requests submitted by restricted users; an admin approves (which adds the media item to the
-- library the normal way) or rejects.
CREATE TABLE IF NOT EXISTS requests (
  id SERIAL PRIMARY KEY,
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
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_requests_media_item_id ON requests(media_item_id);

-- Releases the scheduler/manual search should never grab again for a given media item — e.g. a
-- grab that turned out to be fake/corrupt/mislabeled.
CREATE TABLE IF NOT EXISTS blocklist (
  id SERIAL PRIMARY KEY,
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  release_title TEXT NOT NULL,
  indexer_id INTEGER REFERENCES indexers(id) ON DELETE SET NULL,
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  protocol TEXT,
  size BIGINT,
  publish_date TEXT,
  info_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_blocklist_media_item_id ON blocklist(media_item_id);

-- Instant "this was just watched" signal from a Plex/Jellyfin/Emby webhook, distinct from the
-- polling-based fetchWatchedFiles() used by auto-archival — lets the dashboard's Recently
-- Watched widget update immediately instead of waiting for the next scheduled poll.
CREATE TABLE IF NOT EXISTS watch_events (
  id SERIAL PRIMARY KEY,
  media_item_id INTEGER REFERENCES media_items(id) ON DELETE CASCADE,
  episode_id INTEGER REFERENCES episodes(id) ON DELETE CASCADE,
  sub_item_id INTEGER REFERENCES sub_items(id) ON DELETE CASCADE,
  watched_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);
-- See schema.sql's copy of this table for why these matter: mergeMediaItems re-points every one of
-- a loser's rows here on every duplicate merge, and this table has no natural cap on growth.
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
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  api_key TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

-- A friend's own Plex/Jellyfin/Emby server, shared with this user (not the media server AoNarr
-- manages its own library against, in the mediaServer* settings) — read-only, just for comparing
-- their library against this one to see what they have that's missing here.
CREATE TABLE IF NOT EXISTS friend_libraries (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('plex', 'jellyfin', 'emby')),
  url TEXT NOT NULL,
  token TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

-- "Never suggest/add this again" — a title (optionally tied to an external id) that search
-- results, recommendations, and Trakt sync should all skip, distinct from the blocklist above
-- (which excludes a specific *release* for something already in the library, not a title from
-- ever being added at all).
CREATE TABLE IF NOT EXISTS import_exclusions (
  id SERIAL PRIMARY KEY,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  year INTEGER,
  external_id TEXT,
  external_provider TEXT,
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

-- Who did what, when — logins, requests, and admin actions on restricted-user accounts, for the
-- admin-only audit log.
CREATE TABLE IF NOT EXISTS audit_log (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  username TEXT NOT NULL,
  event_type TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

-- Periodic free/total-space samples per root folder, used to forecast days-until-full.
CREATE TABLE IF NOT EXISTS disk_usage_samples (
  id SERIAL PRIMARY KEY,
  root_folder_id INTEGER NOT NULL REFERENCES root_folders(id) ON DELETE CASCADE,
  free_bytes BIGINT NOT NULL,
  total_bytes BIGINT NOT NULL,
  sampled_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

-- Web Push subscriptions, one row per browser/device that opted in.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id SERIAL PRIMARY KEY,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

-- User-added calendar entries not tied to any media item — a release-day watch party, a reminder,
-- anything worth marking on the same Calendar page the library's own upcoming episodes/albums/
-- movies show on.
CREATE TABLE IF NOT EXISTS custom_calendar_events (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  date TEXT NOT NULL, -- YYYY-MM-DD
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

-- See schema.sql's copy of this table for the full explanation (remote_path -> local_path
-- rewriting for download clients that don't share AoNarr's filesystem layout).
CREATE TABLE IF NOT EXISTS remote_path_mappings (
  id SERIAL PRIMARY KEY,
  download_client_id INTEGER NOT NULL REFERENCES download_clients(id) ON DELETE CASCADE,
  remote_path TEXT NOT NULL,
  local_path TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

-- Named, reusable combinations of a library page's sort/filter/view/column settings — the
-- lightweight per-browser localStorage state (Round 64) remembers your LAST choice; this is for
-- explicitly saving a particular combination (e.g. "Missing 4K remuxes") to switch back to later,
-- shared instance-wide the same way quality profiles/custom formats are rather than per-user.
CREATE TABLE IF NOT EXISTS saved_library_views (
  id SERIAL PRIMARY KEY,
  media_type TEXT NOT NULL,
  name TEXT NOT NULL,
  config TEXT NOT NULL, -- JSON: {sortKey, statusFilter, tagFilter, contentRatingFilter, viewMode, posterSize, listColumns, posterFields}
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  UNIQUE(media_type, name)
);

-- How long ago automatic searches stopped finding anything, per season (services/searchBackoff.ts).
CREATE TABLE IF NOT EXISTS season_searches (
  media_item_id INTEGER NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
  season_number INTEGER NOT NULL,
  misses INTEGER NOT NULL DEFAULT 0,
  last_searched_at TEXT,
  PRIMARY KEY (media_item_id, season_number)
);

-- Where the RSS sync (services/rssSync.ts) left off in each indexer's recent-releases feed.
CREATE TABLE IF NOT EXISTS rss_sync_state (
  indexer_id INTEGER NOT NULL REFERENCES indexers(id) ON DELETE CASCADE,
  feed_key TEXT NOT NULL,
  last_seen_url TEXT,
  last_seen_at TEXT,
  last_run_at TEXT,
  PRIMARY KEY (indexer_id, feed_key)
);

-- The newest releases the RSS sync judged and what it decided about each (services/rssDecisions.ts).
CREATE TABLE IF NOT EXISTS rss_decisions (
  id SERIAL PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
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
  id SERIAL PRIMARY KEY,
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
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '{}',
  events TEXT,
  tag_ids TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  updated_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
);

-- Auto tagging (Sonarr's "Auto Tagging", services/autoTag.ts): a rule gives the titles that meet its conditions its tags.
-- Conditions are library types, genres and import lists (JSON lists; an empty one is no condition), joined by match_mode
-- ('any' = one condition is enough, 'all' = every condition with values must hold). remove_when_unmatched takes the tags
-- a rule added back off a title that stops matching; a tag the admin set by hand is never removed.
CREATE TABLE IF NOT EXISTS auto_tag_rules (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  match_mode TEXT NOT NULL DEFAULT 'any',
  library_types TEXT,
  genres TEXT,
  list_ids TEXT,
  tag_ids TEXT NOT NULL DEFAULT '[]',
  remove_when_unmatched INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')),
  updated_at TEXT NOT NULL DEFAULT (to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS'))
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
