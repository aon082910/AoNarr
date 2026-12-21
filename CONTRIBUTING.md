# Contributing to AoNarr

Pull requests from a fork are welcome.

## Before you start

- **Small fixes:** go straight to a pull request.
- **Anything that adds a dependency, a database table or a setting:** open an issue first, so the approach can be agreed before you write it.

## What makes a pull request easy to merge

- One topic per pull request.
- Tests for server changes.
- A note in the description if it overlaps another open pull request.

## Running it locally

You need Node.js 20 or newer.

```sh
cd server && npm install && npm run dev   # API on http://localhost:8989
cd web && npm install && npm run dev      # web app on http://localhost:5173
```

- The web dev server sends `/api` requests to `localhost:8989`, so start the server first.
- A dev server keeps its database and settings in `data/config` at the top of the repository, and expects downloads in `data/downloads`. Set `AONARR_CONFIG_DIR` and `AONARR_DOWNLOADS_DIR` to use other folders, for example a throwaway one.
- On its first start the server prints an API key to the terminal. Use it on the sign-in screen.
- Port 8989 is also Sonarr's default. Set `PORT` if Sonarr runs on the same machine, and change the proxy target in `web/vite.config.ts` to match while you work.

## Tests and checks

```sh
cd server && npm test            # the whole server suite, on SQLite
cd server && npx vitest run tests/auth.test.ts   # one file
cd server && npm run typecheck
cd web && npx tsc --noEmit -p .
```

- Each test file gets its own temporary database, so tests never touch `data/config`.
- CI runs the server suite twice, on SQLite and on PostgreSQL 16. To run it on PostgreSQL yourself, set `AONARR_DATABASE_DRIVER=postgres` and `AONARR_DATABASE_URL=postgres://user:password@host:5432/dbname`. Point it at a database made for the tests: every test file empties it. `DATABASE_MIGRATION.md` has more on the two drivers.
- The web app has no unit tests. `web-e2e/` holds a Playwright suite that compares screenshots of every page; its `README.md` explains how to run it.
