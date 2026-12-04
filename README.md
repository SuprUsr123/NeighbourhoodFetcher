# NeighbourhoodFetcher

Archive and data collector for [rekindle.ink](https://rekindle.ink) — the Kindle
e-ink social platform. Scrapes usernames and hand-drawn profile pictures from
the site, stores them in Postgres, and serves a Kindle-compatible directory /
gallery / community avatar app.

```
userscript (Tampermonkey, desktop)
   │  POST /  + POST /avatars  + POST /auth (tokens)
   ▼
Node server (Render: neighbourhoodfetcher.onrender.com)
   │  pg
   ▼
Neon Postgres  ◄──  Firebase RTDB (usernames + customAvatar pfps)
```

## Collector API (stable, unchanged)

| Endpoint | Body | Response |
| --- | --- | --- |
| `POST /` | `[{"user_id": "...", "username": "..."}]` | `{"status":"ok","users_added":N}` |
| `POST /avatars` | `[{"username": "...", "avatar": "data:image/png;base64,..."}]` | `{"status":"ok","avatars_added":N}` (new/changed only) |

Default-name rule: a username that contains the first 8 characters of its UID
(`id.substr(0, 8)`, the C++ client fallback) is treated as an auto-generated
default. Such rows are replaced by the RTDB's real username when one exists,
and skipped otherwise.

## App + data endpoints

| Endpoint | Purpose |
| --- | --- |
| `GET /` | Directory / Gallery / Help Wanted app (System 7 look) |
| `GET /users`, `GET /avatars` | JSON lists |
| `GET /avatars?asof=YYYY-MM-DD` | pfps as archived by end of that day |
| `GET /avatar-dates` | capture days + counts (gallery dropdown) |
| `GET /missing-avatars` | users without pfps (Help Wanted) |
| `GET/POST /submissions`, `POST /submissions/:id/vote` | community drawings; DB-level one-vote-per-voter, no self-votes, threshold 3 publishes |
| `GET /export/users.csv`, `/export/avatars.csv` | old-format backups |
| `GET /health` | 200 OK |

### RTDB import + search (new)

| Endpoint | Purpose |
| --- | --- |
| `POST /import/rtdb` | Parse a raw `user_cards.json` / `users_public.json` dump (or `{"user_cards":…,"users_public":…}`). Imports users + renders their `customAvatar` grids into 16x16 PNG pfps server-side. The Gallery drop zone accepts these files too. |
| `GET /search/users?q=PREFIX&limit=8` | Server-side proxy of kindlechat's DM-picker query (no client auth needed). |
| `POST /auth` | Userscript submits its Firebase ID/refresh tokens (`X-Auth-Secret` header required when `AUTH_SECRET` is set). |
| `POST /admin/sync` | Force a sync now. |

Background sync: `RTDB_SYNC_HOURS` (default 6) — re-checks every stored
username against the RTDB and imports any `customAvatar` pfps.

## Firebase RTDB node map

Two projects, verified against the kindlechat frontend:

**Main project** — `rekindle-dd1fa-default-rtdb.firebaseio.com`
(readable with a MAIN token; auth chain: `signInWithPassword` → optional
refresh-token exchange. The API key is referrer-restricted to rekindle.ink, so
requests must carry `Origin: https://rekindle.ink` / `Referer: https://rekindle.ink/`.)

| Node | Shape | Used by |
| --- | --- | --- |
| `user_cards` | `uid → {username, customAvatar:{0..255: 0..1}, avatarSeed, …}` | username index + profile lookups. `.indexOn: ["username"]`. DM picker: `orderByChild('username').startAt(q).endAt(q+'\uf8ff').limitToFirst(8)`; profile: `.equalTo(username)` |
| `users_private/<uid>/accepted_rules/kindlechat` | number | rules-ack version |
| `moderators/<uid>`, `timeouts/<uid>` | flag / timestamp | moderation |
| `mod_actions` | push log | moderation audit |

**Social project** — `rekindle-socials-default-rtdb.firebaseio.com`
(readable with a SOCIAL token, minted via the `getSocialToken` callable on the
main project then `signInWithCustomToken`.)

| Node | Shape | Used by |
| --- | --- | --- |
| `users_public` | `uid → {username, customAvatar, avatarSeed, …}` | social usernames + pfps (`user_cards` wins on conflicts) |
| `kindlechat/dm_user_threads/<uid>/<threadId>` | `{otherUid, requestedBy, status: pending\|accepted\|declined\|blocked, blockedBy?, lastMessageAt, lastMessageUid}` + client-written `lastReadAt` | DM inbox, `orderByChild('lastMessageAt')` |
| `kindlechat/dm_messages/<threadId>` | push keys → `{senderUid, text, timestamp, lang?}` | DM history, `orderByChild('timestamp')`, paginated with `endAt(oldest-1)` |
| `kindlechat/dm_prefs/<uid>/allowRequests` | boolean | DM opt-in toggle |
| `kindlechat/config/dm_enabled` (`dm_beta_enabled` on the beta host) | boolean | DM feature flag |
| `kindlechat/messages` | push keys → message objects | general chat, `orderByChild('timestamp')` |
| `kindlechat/art_index` | push keys → `{timestamp, …}` | art gallery |
| `kindlechat/translations_by_lang/<lang>/<msgId>` | string | per-language translation cache |
| `timeouts/<uid>` | payload | social-side moderation |

**Who writes what:** the client only *reads* the DM nodes (plus writes its own
`lastReadAt` and `dm_prefs`). All DM mutations — `dm_request`, `dm_message`,
`dm_accept`, `dm_decline`, `dm_block`, `dm_unblock` — go through the
moderation worker (`POST`, `Authorization: Bearer <social idToken>`,
`{type, threadId|toUid, text, lang?}`), which validates thread state and writes
to both `dm_user_threads/<uid>/<threadId>` rows atomically. Thread IDs are
worker-assigned.

## Setup

```bash
npm install
DATABASE_URL="postgresql://…neon.tech/neondb?sslmode=require" npm start
```

Env vars:

| Var | Purpose |
| --- | --- |
| `DATABASE_URL` | Neon Postgres connection string (required) |
| `AUTH_SECRET` | optional shared secret for `/auth` + `/admin/sync` |
| `REKINDLE_EMAIL` / `REKINDLE_PASSWORD` | standing account (`ilovekindle@rekindle.ink`) for RTDB auth |
| `REKINDLE_MAIN_REFRESH` / `REKINDLE_SOCIAL_REFRESH` | refresh tokens instead of the password |
| `REKINDLE_CONFIG` | path to `rekindle-config.json` (auto-detected by default) |
| `RTDB_SYNC_HOURS` | sync interval, `0` disables (default 6) |
| `RTDB_ORIGIN` | Origin/Referer to spoof (default `https://rekindle.ink`) |
| `RTDB_CARDS_PATH` / `RTDB_PUBLIC_PATH` | node names (default `user_cards` / `users_public`) |
| `RTDB_USERNAME_FIELD` | username field (default `username`) |
| `RTDB_DISABLE` | set `1` to disable all RTDB features |
| `AVATAR_VOTE_THRESHOLD` | votes to publish a submission (default 3) |

`rekindle-config.json` holds the public Firebase web config extracted from
rekindle.ink's own frontend (referrer-restricted API keys — the same values
every visitor's browser receives). Private credentials live in env vars only.

## Userscript

`ReKindle Auto-Scraper & Auto-Scroll (Minimizable UI)-1.9.user.js` —
Tampermonkey userscript for a desktop browser. Scrapes profile canvases
(directory, chat, gallery, profile popups, DM picker/sidebar/message bubbles),
hunts missing pfps via profile-view capture, dedupes by djb2 fingerprint,
uploads to this server, and submits its Firebase tokens so the server can read
the RTDB itself. Kindle's Chromium 75 can't run userscripts — the app remains
fully usable from the Kindle browser.

## Tests

```bash
node ../scripts/test_rtdb_parsing.js   # gridpng + parseNodeDump unit tests
```
