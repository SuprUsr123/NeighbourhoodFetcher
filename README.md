# NeighbourhoodFetcher

Archive and community tooling for [rekindle.ink](https://rekindle.ink/) —
a social platform for Kindle e-ink devices.

**Live app:** https://neighbourhoodfetcher.onrender.com

## What it does

- **Directory** — every rekindle.ink profile we know about, with usernames
  resolved from the RTDB (`user_cards` + `users_public`, cards win on
  conflicts) and auto-generated default names filtered out. The full dumps
  are imported automatically every sync cycle and after each userscript
  token upload (`POST /admin/fullsync` to force).
- **Gallery** — per-day avatar archive (`avatar_versions`), including pfps
  recovered from `users_public.customAvatar` grayscale grids (rendered
  server-side into PNGs by `graypng.js` — no canvas needed).
- **Help Wanted** — 16x16 pixel editor; community members draw missing pfps,
  3 votes publish a drawing (one vote per person, no self-votes).
- **Helper Script** (Tampermonkey) — uploads pfps, users, DM contact UIDs
  (never message content) and auth tokens while you browse rekindle.ink.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/` | collector API: `[{user_id, username}]` -> `{"users_added": N}` |
| POST | `/avatars` | collector API: `[{username, avatar}]` (new/changed only) |
| GET | `/users`, `/avatars`, `/avatars?asof=DATE`, `/avatar-dates` | data reads |
| GET | `/missing-avatars`, `/submissions` | Help Wanted reads |
| POST | `/submissions`, `/submissions/:id/vote` | Help Wanted writes |
| POST | `/dms` | DM participant UIDs from the userscript |
| POST | `/auth` | scraper token intake (optional `X-Auth-Secret`) |
| POST | `/admin/sync` | force RTDB username repair |
| POST | `/admin/fullsync` | import full `user_cards.json` + `users_public.json` |
| GET | `/admin/fullsync` | last import status |
| GET | `/api/search?q=` | server-side directory search (username or UID) |
| GET | `/export/users.csv`, `/export/avatars.csv` | backups |

## Deploy (Render + Neon)

1. Neon Postgres -> set `DATABASE_URL` (pooled connection string).
2. Env: `REKINDLE_EMAIL` + `REKINDLE_PASSWORD` (public service account) or
   `REKINDLE_MAIN_REFRESH` / `REKINDLE_SOCIAL_REFRESH`; optional
   `AUTH_SECRET`, `RTDB_SYNC_HOURS` (default 6), `AVATAR_VOTE_THRESHOLD`
   (default 3).
3. `rekindle-config.json` carries the Firebase keys; RTDB reads spoof
   `rekindle.ink` headers (the API keys are referrer-restricted).
