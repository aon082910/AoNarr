# AoNarr

AoNarr is one self-hosted app that does the job of Sonarr, Radarr, Lidarr, Readarr, Prowlarr, Bazarr and Whisparr, plus ROMs, comics, online videos and courses. You get ten libraries, one place for indexers and download clients, and one scheduler that searches, grabs and imports for all of them. It's built for Unraid.

What makes it worth running instead of a pile of separate containers:

- **One app, ten libraries.** Movies, TV, Anime, Music, Books, Comics, ROMs, Online Videos, Courses and Adult.
- **Quality control you can tune.** Reorder quality profiles and score releases with custom formats.
- **Household accounts.** Give family members read access to the libraries they should see, with a request queue you approve.
- **Health at a glance.** A dashboard that tells you what's stuck, unreachable or about to fill the disk.

## Install on Unraid

Search for **AoNarr** in Community Applications. If it isn't listed yet, go to Apps → Settings → Template Repositories, add `https://github.com/aon082910/AoNarr`, and pick the `aonarr` template.

Or run it with Docker:

```bash
docker run -d --name aonarr \
  -p 9876:9876 \
  -v /mnt/user/appdata/aonarr/config:/config \
  -v /mnt/user/media:/media \
  -v /mnt/user/downloads:/downloads \
  -e PUID=99 -e PGID=100 \
  allornothing/aonarr:combined
```

Then open `http://<unraid-ip>:9876` and create your admin account.

**Volumes**

| Path | What it's for |
|---|---|
| `/config` | Database and settings |
| `/media` | Your media library |
| `/downloads` | Must be the same folder your download client saves finished files to |

The `docker-compose.yml` in this repo runs the same thing as two containers (server and web) if you'd rather split them.

## First setup

1. In **Settings**, add a root folder for each library you'll use, plus any metadata API keys you want.
2. Add your Torznab/Newznab indexers.
3. Add qBittorrent or SABnzbd as a download client.
4. Use **Add Media**, and AoNarr takes it from there: search, grab, import.

## Optional settings

Environment variables for the container. None is required.

| Variable | Default | What it does |
|---|---|---|
| `PUID`, `PGID` | `99`, `100` | The user and group AoNarr runs as, and so who owns the files it writes |
| `URL_BASE` | none | Serves AoNarr under a sub-path such as `/aonarr` behind a reverse proxy |
| `AONARR_CORS_ALLOWED_ORIGINS` | none | Comma-separated origins of other sites whose pages may call the API (a dashboard widget, say) |
| `AONARR_BIND_ADDRESS` | every interface | The address the API listens on |
| `AONARR_DATABASE_DRIVER` | `sqlite` | `postgres` to use PostgreSQL; see `DATABASE_MIGRATION.md` |
| `AONARR_DATABASE_URL` | none | The PostgreSQL connection string, required with the `postgres` driver |
| `AONARR_SEARCH_INTERVAL_MINUTES` | `30` | How often missing items are searched for |
| `AONARR_AUTO_SEARCH_MAX_PER_CYCLE` | `500` | The most items one of those searches covers; `0` for no limit |
| `AONARR_RSS_SYNC_INTERVAL_MINUTES` | `15` | How often each indexer's newest releases are read; `0` turns it off |
| `AONARR_QUEUE_POLL_SECONDS` | `20` | How often download clients are asked for progress |
| `AONARR_INDEXER_REQUEST_SPACING_MS` | `1000` | The pause between two requests to the same indexer |
| `AONARR_SEARCH_ON_ADD` | on | `0` stops the search that follows adding a title |
| `AONARR_SCAN_ON_ADD` | on | `0` stops the disk scan that follows adding a title |
| `AONARR_ALLOW_MULTIPLE_INSTANCES` | off | `1` lets a second AoNarr start on the same `/config`, which normally refuses |

A server run outside the container also reads `PORT` (default `8989`), `AONARR_CONFIG_DIR` and `AONARR_DOWNLOADS_DIR`; see `CONTRIBUTING.md`.

## Help and development

Questions or bugs: [open an issue](https://github.com/aon082910/AoNarr/issues). The full change history is in `CHANGELOG.md`. To work on the code, see `CONTRIBUTING.md`.

See `LICENSE` for the license.
