# DDL API integration plan

**Status**: Draft — waiting for the owner's review
**Created**: 2026-12-23
**Scope**: an AoNarr indexer protocol for DDL API servers, plus three download
client adapters (JDownloader, Haul, pyLoad) so that the links a DDL server
resolves can be handed to a downloader AoNarr drives itself.

This document is the design for the AoNarr side of the DDL API integration.
The server contract it implements is fixed by the indexer project and lives
there: `specs/004-ddl-api-indexer/contracts/ddl-api-server.md`. **That document
is the authority.** Where this one and that one disagree, that one wins.

## Why

AoNarr talks Torznab/Newznab, RSS and a generic JSON search adapter today
(`indexer.protocol === "ddl"` — a URL template with a `{query}` placeholder plus
dot-path field mapping). None of that speaks the DDL API v1: that protocol
searches by `imdb_id`, `season` and `episode`, identifies releases by an opaque
id, and hands the download to the client rather than to the server.

The indexer project wants to offer the DDL API v1 as a server. The interesting half for an
*arr is the search and the handover of the resolved links; the file transfer is
the *arr's own job, because the *arr already owns a download client. So the
integration has two parts:

1. **AoNarr as a DDL API client** — search, then fetch the resolved links.
2. **AoNarr as a download client host** — JDownloader, Haul and pyLoad take a
   list of links plus a password, which is exactly what a DDL release is.

Sonarr and Radarr do not have DDL API support yet — the corresponding upstream
changes are proposed but not released — so AoNarr is the first client to implement
it.

**Why not the generic JSON adapter?** It gives one URL per result, and a DDL
release is N links plus a password. The only single-URL handover the indexer
project has today is the NZB (`/api/download?payload=…`), and neither JDownloader nor
Haul reads an NZB — that is exactly why its bridge exists in the first place. So the
handover needs new code in AoNarr either way; the generic adapter does not save
it. It stays as it is, for servers that offer nothing but a simple JSON search.

## Part 1 — the `ddl-api` indexer protocol

### Discovery

```
GET {base}/api/v1/            → { api, api_version, server, capabilities, extensions }
GET {base}/api/v1/categories  → { search: [...], download: [...] }
GET {base}/api/v1/sources     → { items: [...] }          (extension)
```

The base URL is the indexer's `url` plus the fixed path `/api/v1` — the same shape
the *arr apps use (their API path field ships prefilled with `/api/v1`). The API key
goes in `Authorization: Bearer <key>`, which is what the existing `ddl` adapter
already does.

AoNarr must **read `capabilities`** rather than assume. In the indexer project's case that
means `capabilities.downloads.create` is `false`: the server does not download,
it searches and hands over links. AoNarr therefore never calls `POST /downloads`
on a DDL API server — it goes straight to the `links` extension.

### Search

```
GET {base}/api/v1/releases?category=5000&imdb_id=tt1234567&season=1&episode=2
```

| AoNarr parameter | DDL API parameter |
| --- | --- |
| media type → category | `category` (2000 movies, 5000 TV, 5070 TV/Anime, 7010 ebook, 3000 audio, 3030 audiobook) |
| `imdb_id` | `imdb_id` |
| season / episode | `season`, `episode` |
| free text (books, audio) | `q` |
| paging | `offset`, `limit` |

The response items map onto AoNarr's `IndexerSearchResult`:

| DDL API field | AoNarr field |
| --- | --- |
| `id` | the release id — carried through to the handover, not a URL |
| `title` | `title` |
| `size_bytes` | `size` (null when unknown) |
| `published_at` | `publishDate` |
| `source.key` | the source's short key (no hostnames are ever returned) |

AoNarr's `SearchResult` carries a `downloadUrl`, and the `ddl` protocol's
`downloadUrl` is what a download client is handed. For a DDL release the download
URL is **not a URL**: it is the DDL server's release id, and the client fetches
the actual links itself. `protocol` becomes a new value (`"ddl"`) so the grab
path knows to take the DDL branch instead of handing the string to a download
client.

### Part 2 — the link handover

```
GET {base}/api/v1/releases/{release_id}/links   → 200 { links, password, size_bytes, title }
```

The handover costs the account's daily download quota — the fetch **is** the
download, and the DDL API is not a free pass around the account's limits. AoNarr
should treat a quota error as a quota error, not as a failed release.

The server resolves links **in advance** (its pipeline leaves them resolved
in the database), so every release that comes out of the search already has
usable links and the handover always succeeds. The extension can still answer
`409 links_not_ready` for a release fetched by id directly — AoNarr then waits
and asks again.

The links are handed to the **real** download client — the one the admin picked
for this release. The DDL server is a link provider; JDownloader, Haul or pyLoad
does the transfer. The resulting files land in that client's download folder, and
AoNarr imports them from there like any other download.

**AoNarr keeps its own state.** The server tracks no download, so there is
nothing to report back: the queue row, the progress and the failure reason come
from the download client, exactly as they do for qBittorrent or SABnzbd.

### The adapter interface needs one new optional method

`DownloadClientAdapter.addDownload(client, downloadUrl, category, releaseTitle?,
protocol?, options?)` takes **one** URL. A DDL release is **N** links plus an
archive password. So the interface grows:

```ts
addLinks?(
  client: DownloadClient,
  links: string[],
  category: string | null,
  releaseTitle?: string,
  options?: AddLinksOptions
): Promise<GrabResult>;
```

`addLinks` is optional, so every existing adapter keeps working untouched.
`AddLinksOptions` carries `password` (the archive password) and `targetDir` (where
the client should put the package) — both are meaningless for a torrent client,
which is why they live in a separate options type rather than in `AddOptions`.

The DDL grab path calls `adapter.addLinks(...)` when the adapter has it. A client
without `addLinks` cannot take a DDL release and says so in the UI rather than
failing at the grab.

### Part 3 — the three adapters

| Adapter | Add | Status | Remove | Auth |
| --- | --- | --- | --- | --- |
| **JDownloader (cloud)** | `linkgrabberv2/addLinks` with `links`, `packageName`, `extractPassword`, `destinationFolder`, `autostart` | `downloadsV2/queryPackages` | `linkgrabberv2/abort` | E-Mail, Passwort, App-Key; die Abrufe sind HMAC-signiert |
| **JDownloader (local)** | lokale JDownloader-API | Paketliste | Paket löschen | API-Key der Instanz |
| **Haul** | `POST /api/links` mit `links`, `packageName`, `targetDir`, `password`, `start: true` | `GET /api/packages?view=queue` | `DELETE /api/packages/{id}` | `Authorization: Bearer <API-Token>` |
| **pyLoad** | `POST /api/add_package` mit `name`, `links`, `dest: 1` | `GET /api/get_queue` | `delete_packages` | API-Key `pl_…` **oder** Session + `X-CSRFToken` über `/json/add_package` |

Both JDownloader bindings are selectable — the cloud device API works headless on
a server, the local API needs a desktop instance on the same host. The admin picks
one per client entry; the type distinguishes them.

**pyLoad's authentication has to be verified against a running instance before
this ships.** pyLoad-ng offers two ways in: the core API (`/api/add_package`,
which the core documents with `name`, `links` and `dest`) and the web UI's own
route (`/json/add_package`, multipart with `add_name`, `add_links`, `add_dest`,
plus session cookie and `X-CSRFToken`). The documentation does not say which one
accepts a machine client without a browser session, and the two differ in their
field names and their destination encoding (`dest: 1` is the queue in the core
API, `add_dest: 1` likewise in the JSON route). The implementation tries the
documented public API key first and falls back to the session route; the result
of that check belongs in the pull request description.

## Mapping to AoNarr's own vocabulary

| AoNarr concept | DDL API concept |
| --- | --- |
| `Indexer` with `protocol: "ddl-api"` | a DDL API server |
| `IndexerSearchResult.title` | `title` |
| `SearchResult.protocol: "ddl"` | marks the DDL branch of the grab |
| `QueueItem.downloadId` | the **download client's** id, as with every other client |
| `QueueStatusUpdate.progress` | the download client's own progress — AoNarr's truth |
| `QueueStatusUpdate.outputPath` | the path the client reports, mapped through the remote path mapping |

The remote path mapping (`applyRemotePathMapping`) applies here as it does for
qBittorrent: the client reports the path in **its own** filesystem, and AoNarr maps
it for the import. This is the same problem the indexer project's bridge solved with the
"Remote Path Mapping" in the *arr apps, and the same trap: a mapping that only
exists in one of the two systems leaves the finished download unimported.

## Tests

| File | What it proves |
| --- | --- |
| `server/tests/ddlApiIndexer.test.ts` | discovery, categories, search mapping, the handover |
| `server/tests/jdownloaderAdapter.test.ts` | link handover, status mapping, removal — against a stubbed device API |
| `server/tests/haulAdapter.test.ts` | the same against a stubbed Haul |
| `server/tests/pyloadAdapter.test.ts` | the same against a stubbed pyLoad |

The server suite runs on SQLite **and** PostgreSQL 16 in CI, and the typecheck is
a separate gate. Both are part of `.github/workflows/server-tests.yml`.

## Risks

| Risk | Effect | Mitigation |
| --- | --- | --- |
| pyLoad rejects the session-less API call | the adapter does not work | verify against a running instance first; the session route is the fallback |
| The DDL server's `max_limit` is smaller than AoNarr's page size | pages come back short | read `capabilities.max_limit` and clamp the request |
| The release id is not a URL | the generic download path cannot hand it over | a separate branch, marked by `protocol: "ddl"` |
| A server offers `capabilities.downloads.create = true` and downloads itself | the handover is not the way that server works | read `capabilities`; a server that downloads is used through its own download endpoints, not through `links` |

## Order of work

1. **Issue upstream** (AoNarr house rule: anything that adds a dependency, a
   database table or a setting needs an agreed issue first) — filed as
   [#100](https://github.com/aon082910/AoNarr/issues/100).
2. `ddl-api` indexer protocol + the DDL branch of the grab.
3. `addLinks` on the adapter interface.
4. The three adapters.
5. The handover: fetch the links, hand them to the download client, import from
   there.

## Appendix — upstream issue

AoNarr's house rule (see `CONTRIBUTING.md`) requires an agreed issue before
anything that adds a dependency, a database table or a setting. This integration
needs one: it adds an indexer protocol, a link handover and three download client
adapters.

Filed as [#100 — Feature request: Support for DDL API indexers (beta indexer with test access available)](https://github.com/aon082910/AoNarr/issues/100).

The issue deliberately does not name the server side. The indexer is reachable for
testing, and the credentials are handed over in a private message, not in public.

## References

- DDL API v1 — the protocol this integration targets; the source specification is
  deliberately not linked here
- Server contract: `specs/004-ddl-api-indexer/contracts/ddl-api-server.md` in the
  indexer project's repository (deliberately not linked here)
- Haul API: https://firsttris.github.io/haul/development.html
- pyLoad: https://github.com/pyload/pyload
