/**
 * Postgres (Neon) layer.
 *
 * Tables (created automatically):
 *   rekindle_users       (user_id PK, username, created_at)
 *   rekindle_avatars     (username PK, avatar)   -- CURRENT pfp per user
 *   avatar_versions      (history: one row per distinct pfp, md5-deduped)
 *   avatar_submissions   (community drawings: pending -> published)
 *   avatar_votes         (one vote per (submission, voter))
 *   dm_contacts          (DM participant UIDs harvested by the userscript)
 *
 * Avatar behavior: the current row only updates when the incoming data
 * DIFFERS; every new/changed pfp also gets a version row with its capture
 * date. Identical data never stores twice (userscript fingerprint + unique
 * (username, avatar_hash) index). Username renames carry both tables along.
 */

const crypto = require('crypto');
const { Pool } = require('pg');
const rtdb = require('./rtdb');
const { renderGrayPng } = require('./graypng');

const USERS_CHUNK = 500;
const AVATARS_CHUNK = 100;

let pool = null;

function md5(s) {
  return crypto.createHash('md5').update(s).digest('hex');
}

function sslFor(url) {
  if (/sslmode=disable/i.test(url)) return false;
  if (!/sslmode=require/i.test(url) && /(^|@)(localhost|127\.0\.0\.1)(:|$)/.test(url)) return false;
  return { rejectUnauthorized: false };
}

function getPool() {
  if (pool) return pool;
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      'DATABASE_URL is not set. Add your Neon connection string ' +
      '(postgresql://user:pass@ep-xxxx.neon.tech/neondb?sslmode=require).'
    );
  }
  pool = new Pool({
    connectionString: url,
    ssl: sslFor(url),
    max: 10,
    connectionTimeoutMillis: 10000,
    idleTimeoutMillis: 60000,
  });
  pool.on('error', (err) => console.error('[db] idle client error:', err.message));
  return pool;
}

function isConnectionError(err) {
  if (!err) return false;
  const codes = ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ECONNREFUSED', '57P01', '57P02', '57P03'];
  if (err.code && codes.includes(err.code)) return true;
  const msg = String(err.message || '');
  return /connection terminated|connection ended|socket has ended|server closed|terminating connection/i.test(msg);
}

async function withRetry(fn, attempts = 3) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isConnectionError(err)) throw err;
      await new Promise((r) => setTimeout(r, 250 * (i + 1)));
    }
  }
  throw lastErr;
}

async function initDb() {
  const p = getPool();
  await withRetry(() => p.query(`
    CREATE TABLE IF NOT EXISTS rekindle_users (
      user_id    TEXT PRIMARY KEY,
      username   TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`));
  await withRetry(() => p.query(`
    CREATE TABLE IF NOT EXISTS rekindle_avatars (
      username   TEXT PRIMARY KEY,
      avatar     TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`));
  // NEW: avatar history — one row per distinct pfp per user
  await withRetry(() => p.query(`
    CREATE TABLE IF NOT EXISTS avatar_versions (
      id          SERIAL PRIMARY KEY,
      username    TEXT NOT NULL,
      avatar      TEXT NOT NULL,
      avatar_hash TEXT NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    )`));
  await withRetry(() => p.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS avatar_versions_uq
      ON avatar_versions (username, avatar_hash)`));
  // NEW: backfill — every current avatar gets its first version row
  // (idempotent: identical data can't insert twice)
  await withRetry(() => p.query(`
    INSERT INTO avatar_versions (username, avatar, avatar_hash)
    SELECT username, avatar, md5(avatar) FROM rekindle_avatars
    ON CONFLICT (username, avatar_hash) DO NOTHING`));
  await withRetry(() => p.query(`
    CREATE TABLE IF NOT EXISTS avatar_submissions (
      id          SERIAL PRIMARY KEY,
      user_id     TEXT NOT NULL,
      username    TEXT NOT NULL,
      image       TEXT NOT NULL,
      grid        JSONB NOT NULL,
      artist      TEXT NOT NULL DEFAULT '',
      submitter   TEXT NOT NULL DEFAULT '',
      status      TEXT NOT NULL DEFAULT 'pending',
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    )`));
  await withRetry(() => p.query(`
    CREATE TABLE IF NOT EXISTS avatar_votes (
      submission_id INTEGER NOT NULL
        REFERENCES avatar_submissions(id) ON DELETE CASCADE,
      voter        TEXT NOT NULL,
      voted_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (submission_id, voter)
    )`));
  // NEW: DM social graph — participant UIDs only, never message content
  await withRetry(() => p.query(`
    CREATE TABLE IF NOT EXISTS dm_contacts (
      owner_uid   TEXT NOT NULL,
      contact_uid TEXT NOT NULL,
      source      TEXT NOT NULL DEFAULT '',
      last_seen   TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (owner_uid, contact_uid)
    )`));
}

// ---------------------------------------------------------------------------
// Users (RTDB replacement + default-name filtering)
// ---------------------------------------------------------------------------

function buildUserUpsert(rows) {
  const values = [];
  const tuples = rows.map(([uid, name]) => {
    values.push(uid, name);
    const b = values.length;
    return `($${b - 1},$${b})`;
  }).join(',');
  const sql =
    `INSERT INTO rekindle_users (user_id, username) VALUES ${tuples} ` +
    `ON CONFLICT (user_id) DO UPDATE SET username = EXCLUDED.username`;
  return { sql, values };
}

async function insertUsers(rows) {
  const incoming = new Map(); // last-one-wins within a batch
  for (const row of rows) {
    const uid = String(row?.user_id ?? row?.id ?? '').trim();
    const name = String(row?.username ?? '').trim();
    if (uid && name) incoming.set(uid, name);
  }
  if (incoming.size === 0) {
    return { written: 0, skippedDefault: 0, replacedFromRtdb: 0 };
  }

  let rtdbMap = null;
  try {
    rtdbMap = await rtdb.getUsernames();
  } catch (err) {
    console.error('[rtdb] lookup failed, continuing without it:', err.message);
  }

  const toStore = new Map();
  let skippedDefault = 0;
  let replacedFromRtdb = 0;

  for (const [uid, name] of incoming) {
    const rtdbName = rtdbMap ? rtdbMap.get(uid) : undefined;
    if (typeof rtdbName === 'string' && !rtdb.looksLikeDefaultName(uid, rtdbName)) {
      if (rtdbName !== name) replacedFromRtdb++;
      toStore.set(uid, rtdbName);
    } else if (!rtdb.looksLikeDefaultName(uid, name)) {
      toStore.set(uid, name);
    } else {
      skippedDefault++;
    }
  }

  if (toStore.size === 0) {
    return { written: 0, skippedDefault, replacedFromRtdb };
  }
  const batch = [...toStore.entries()];

  return withRetry(async () => {
    const client = await getPool().connect();
    let written = 0;
    try {
      await client.query('BEGIN');
      const uidList = batch.map(([uid]) => uid);
      const oldRows = await client.query(
        'SELECT user_id, username FROM rekindle_users WHERE user_id = ANY($1)', [uidList]);
      const oldNames = new Map(oldRows.rows.map((r) => [r.user_id, r.username]));

      for (let i = 0; i < batch.length; i += USERS_CHUNK) {
        const chunk = batch.slice(i, i + USERS_CHUNK);
        const { sql, values } = buildUserUpsert(chunk);
        const res = await client.query(sql, values);
        written += res.rowCount ?? 0;
      }

      // username renames: current table AND version history follow along
      for (const [uid, name] of batch) {
        const old = oldNames.get(uid);
        if (old && old !== name) {
          await client.query(
            `UPDATE rekindle_avatars SET username = $1
             WHERE username = $2
               AND NOT EXISTS (SELECT 1 FROM rekindle_avatars WHERE username = $1)`,
            [name, old]);
          // NEW: history follows renames too (guard the unique index)
          await client.query(
            `UPDATE avatar_versions v SET username = $1
             WHERE v.username = $2
               AND NOT EXISTS (SELECT 1 FROM avatar_versions w
                               WHERE w.username = $1 AND w.avatar_hash = v.avatar_hash)`,
            [name, old]);
        }
      }

      await client.query('COMMIT');
      return { written, skippedDefault, replacedFromRtdb };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw err;
    } finally {
      client.release();
    }
  });
}

async function deleteUsers(uidList) {
  if (!uidList || uidList.length === 0) return 0;
  const res = await withRetry(() =>
    getPool().query('DELETE FROM rekindle_users WHERE user_id = ANY($1)', [uidList]));
  return res.rowCount ?? 0;
}

async function listUsers() {
  const { rows } = await withRetry(() =>
    getPool().query('SELECT username, user_id AS id FROM rekindle_users ORDER BY username'));
  return rows;
}

// ---------------------------------------------------------------------------
// Avatars (NEW: versioned history — identical data never stores twice)
// ---------------------------------------------------------------------------

async function insertAvatars(rows) {
  const clean = new Map(); // username -> avatar, last-wins within a batch
  for (const row of rows) {
    const username = String(row?.username ?? '').trim();
    const avatar = String(row?.avatar ?? '').trim();
    if (username && avatar) clean.set(username, avatar);
  }
  const batch = [...clean.entries()];
  if (batch.length === 0) return 0;

  return withRetry(async () => {
    const client = await getPool().connect();
    let stored = 0;
    try {
      for (let i = 0; i < batch.length; i += AVATARS_CHUNK) {
        const chunk = batch.slice(i, i + AVATARS_CHUNK);
        await client.query('BEGIN');
        for (const [username, avatar] of chunk) {
          // Update the CURRENT row only when the data differs — the WHERE
          // clause makes identical data a silent no-op.
          const res = await client.query(
            `INSERT INTO rekindle_avatars (username, avatar)
             VALUES ($1, $2)
             ON CONFLICT (username) DO UPDATE
               SET avatar = EXCLUDED.avatar, created_at = now()
               WHERE rekindle_avatars.avatar <> EXCLUDED.avatar
             RETURNING username`,
            [username, avatar]);
          if ((res.rowCount ?? 0) > 0) {
            // new or changed pfp -> record the version (md5-deduped)
            await client.query(
              `INSERT INTO avatar_versions (username, avatar, avatar_hash)
               VALUES ($1, $2, $3)
               ON CONFLICT (username, avatar_hash) DO NOTHING`,
              [username, avatar, md5(avatar)]);
            stored++;
          }
        }
        await client.query('COMMIT');
      }
      return stored;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw err;
    } finally {
      client.release();
    }
  });
}

async function listAvatars() {
  const { rows } = await withRetry(() =>
    getPool().query('SELECT username, avatar FROM rekindle_avatars ORDER BY username'));
  return rows;
}

/** NEW: distinct capture days, for the gallery dropdown. */
async function listAvatarDates() {
  const { rows } = await withRetry(() => getPool().query(
    `SELECT to_char(created_at, 'YYYY-MM-DD') AS date, COUNT(*) AS count
     FROM avatar_versions
     GROUP BY 1
     ORDER BY 1 DESC`));
  return rows.map((r) => ({ date: r.date, count: parseInt(r.count, 10) }));
}

/** NEW: each user's pfp as it stood by the end of the given day. */
async function listAvatarsAsOf(dateStr) {
  const { rows } = await withRetry(() => getPool().query(
    `SELECT DISTINCT ON (username) username, avatar
     FROM avatar_versions
     WHERE created_at < ($1::date + INTERVAL '1 day')
     ORDER BY username, created_at DESC, id DESC`,
    [dateStr]));
  return rows;
}

// ---------------------------------------------------------------------------
// Full-dump import (user_cards.json + users_public.json -> DB)
// ---------------------------------------------------------------------------

const DUMP_NAME_FIELDS = ['username', 'name', 'displayName', 'user'];
const DUMP_PFP_FIELDS = ['pfp', 'avatar', 'photo', 'profilePicture', 'pfpUrl'];

function pickString(obj, fields) {
  for (const f of fields) {
    const v = obj[f];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

/** Parse one RTDB dump node into a Map of uid -> { username, avatar }. */
function parseDumpNode(node) {
  const entries = new Map();
  if (!node || typeof node !== 'object') return entries;
  for (const [uid, value] of Object.entries(node)) {
    if (!uid || !/^[A-Za-z0-9_-]{20,40}$/.test(uid)) continue;
    if (typeof value === 'string') {
      // bare username — the shape the username indexer also accepts
      if (value.trim()) entries.set(uid, { username: value.trim(), avatar: null });
      continue;
    }
    if (!value || typeof value !== 'object') continue;
    const username = pickString(value, DUMP_NAME_FIELDS);
    let avatar = null;
    const grid = value.customAvatar ?? value.custom_avatar ?? value.avatarGrid;
    if (Array.isArray(grid)) avatar = renderGrayPng(grid);
    if (!avatar) {
      const pfp = pickString(value, DUMP_PFP_FIELDS);
      if (pfp && (pfp.startsWith('data:image') || /^https?:\/\//i.test(pfp))) {
        avatar = pfp;
      }
    }
    entries.set(uid, { username, avatar });
  }
  return entries;
}

/**
 * Merge user_cards (wins on names, like the C++ client) with users_public
 * (source of customAvatar), then write users + avatars through the normal
 * insert paths, so default-name filtering, rename carrying and avatar
 * versioning behave exactly like the collector API.
 */
async function importDumpData(cards, pub) {
  const cardEntries = parseDumpNode(cards);
  const pubEntries = parseDumpNode(pub);
  const uids = new Set([...cardEntries.keys(), ...pubEntries.keys()]);

  const userRows = [];
  const avatarRows = [];
  let skippedDefault = 0;
  let unnamed = 0;
  for (const uid of uids) {
    const c = cardEntries.get(uid);
    const p = pubEntries.get(uid);
    let name = null;
    if (c && c.username && !rtdb.looksLikeDefaultName(uid, c.username)) name = c.username;
    else if (p && p.username && !rtdb.looksLikeDefaultName(uid, p.username)) name = p.username;
    if (!name) {
      if ((c && c.username) || (p && p.username)) skippedDefault++;
      else unnamed++;
      continue;
    }
    userRows.push([uid, name]);
    const avatar = (p && p.avatar) || (c && c.avatar) || null;
    if (avatar) avatarRows.push([name, avatar]);
  }

  const written = userRows.length ? (await insertUsers(userRows)).written : 0;
  const avatarsStored = avatarRows.length ? await insertAvatars(avatarRows) : 0;

  return {
    usersSeen: uids.size,
    usersUpserted: written,
    skippedDefault,
    unnamed,
    avatarsStored,
    cardsCount: cardEntries.size,
    pubCount: pubEntries.size,
  };
}

/** Fetch both RTDB dumps and import them (users + avatars). */
async function fullSync() {
  const dumps = await rtdb.fetchFullDumps();
  const stats = await importDumpData(dumps.cards, dumps.pub);
  stats.cardsFetchFailed = Boolean(dumps.errors.cards);
  stats.pubFetchFailed = Boolean(dumps.errors.pub);
  return stats;
}

// ---------------------------------------------------------------------------
// DM contacts (who talks to whom — UIDs only, never message content)
// ---------------------------------------------------------------------------

const DM_UID_RE = /^[A-Za-z0-9_-]{20,40}$/;

async function importDmContacts(ownerUid, contactUids, source) {
  const owner = String(ownerUid || '').trim();
  if (!DM_UID_RE.test(owner)) throw new Error('invalid owner uid');
  let clean = [];
  const seen = new Set();
  for (const c of contactUids || []) {
    const uid = String(c || '').trim();
    if (uid && DM_UID_RE.test(uid) && uid !== owner && !seen.has(uid)) {
      seen.add(uid);
      clean.push(uid);
    }
  }
  clean = clean.slice(0, 5000);
  if (clean.length === 0) return { contacts: 0, upserted: 0 };

  const params = [owner];
  const tuples = clean.map((uid) => {
    params.push(uid);
    return `($1, $${params.length}, $${clean.length + 2})`;
  }).join(',');
  params.push(String(source || '').substring(0, 40));
  const res = await withRetry(() => getPool().query(
    `INSERT INTO dm_contacts (owner_uid, contact_uid, source)
     VALUES ${tuples}
     ON CONFLICT (owner_uid, contact_uid)
     DO UPDATE SET last_seen = now(), source = EXCLUDED.source`,
    params));
  return { contacts: clean.length, upserted: res.rowCount ?? 0 };
}

/** Server-side search over the full directory (username or UID substring). */
async function searchUsers(q, limit = 50) {
  const needle = String(q || '').trim().toLowerCase();
  if (!needle) return [];
  const capped = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
  const { rows } = await withRetry(() => getPool().query(
    `SELECT u.user_id AS id, u.username,
            (a.username IS NOT NULL) AS has_avatar
     FROM rekindle_users u
     LEFT JOIN rekindle_avatars a ON a.username = u.username
     WHERE LOWER(u.username) LIKE $1 OR LOWER(u.user_id) LIKE $1
     ORDER BY u.username
     LIMIT $2`,
    [`%${needle}%`, capped]));
  return rows;
}

// ---------------------------------------------------------------------------
// Background sync (RTDB -> DB)
// ---------------------------------------------------------------------------

async function syncUsernames() {
  const users = await listUsers();
  const rtdbMap = await rtdb.getUsernames(true);
  if (!rtdbMap) throw new Error('RTDB auth not available');

  const targets = [];
  let stillDefault = 0;
  for (const u of users) {
    const name = rtdbMap.get(u.id);
    const fixable = typeof name === 'string' && !rtdb.looksLikeDefaultName(u.id, name);
    const isJunk = rtdb.looksLikeDefaultName(u.id, u.username);
    if (isJunk && !fixable) stillDefault++;
    if (fixable && name !== u.username) {
      targets.push({ id: u.id, username: name });
    }
  }
  const result = targets.length ? await insertUsers(targets) : { written: 0 };
  return { users: users.length, updated: result.written, stillDefault };
}

// ---------------------------------------------------------------------------
// Community avatar submissions (HELP WANTED)
// ---------------------------------------------------------------------------

async function listMissingAvatarUsers() {
  const { rows } = await withRetry(() => getPool().query(`
    SELECT u.user_id AS id, u.username, COALESCE(p.pending, 0) AS pending
    FROM rekindle_users u
    LEFT JOIN rekindle_avatars a ON a.username = u.username
    LEFT JOIN (SELECT user_id, COUNT(*) AS pending
               FROM avatar_submissions
               WHERE status = 'pending'
               GROUP BY user_id) p ON p.user_id = u.user_id
    WHERE a.username IS NULL
    ORDER BY u.username`));
  return rows.map((r) => Object.assign(r, { pending: parseInt(r.pending, 10) }));
}

async function listSubmissions(voter) {
  const { rows } = await withRetry(() => getPool().query(
    `SELECT s.id, s.user_id AS "userId", s.username, s.image, s.artist, s.status,
            (SELECT COUNT(*) FROM avatar_votes v WHERE v.submission_id = s.id) AS votes,
            EXISTS (SELECT 1 FROM avatar_votes v
                    WHERE v.submission_id = s.id AND v.voter = $1) AS voted,
            (s.submitter = $1 AND s.submitter <> '') AS own
     FROM avatar_submissions s
     WHERE s.status = 'pending'
     ORDER BY s.created_at DESC
     LIMIT 200`, [String(voter || '')]));
  return rows.map((r) => Object.assign(r, { votes: parseInt(r.votes, 10) }));
}

async function createSubmission(userId, image, grid, artist, submitter) {
  const user = await withRetry(() =>
    getPool().query('SELECT username FROM rekindle_users WHERE user_id = $1', [userId]));
  if (!user.rowCount) return null;
  const username = user.rows[0].username;
  const res = await withRetry(() => getPool().query(
    `INSERT INTO avatar_submissions (user_id, username, image, grid, artist, submitter)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6)
     RETURNING id, username`,
    [userId, username, image, JSON.stringify(grid), artist, submitter]));
  return res.rows[0];
}

async function voteOnSubmission(id, voter, threshold) {
  if (!id || !voter) return { ok: false, message: 'missing id or voter' };
  return withRetry(async () => {
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const sub = await client.query(
        `SELECT id, username, image, status, submitter
           FROM avatar_submissions WHERE id = $1 FOR UPDATE`, [id]);
      if (sub.rowCount === 0) {
        await client.query('ROLLBACK');
        return { ok: false, code: 404, message: 'Submission not found' };
      }
      const row = sub.rows[0];
      if (row.status !== 'pending') {
        await client.query('ROLLBACK');
        return { ok: false, message: 'This submission is already published' };
      }
      if (row.submitter && row.submitter === voter) {
        await client.query('ROLLBACK');
        return { ok: false, message: 'You cannot vote for your own submission' };
      }
      const ins = await client.query(
        `INSERT INTO avatar_votes (submission_id, voter) VALUES ($1, $2)
         ON CONFLICT DO NOTHING`, [id, voter]);
      const cnt = await client.query(
        `SELECT COUNT(*) AS c FROM avatar_votes WHERE submission_id = $1`, [id]);
      const votes = parseInt(cnt.rows[0].c, 10);
      if ((ins.rowCount ?? 0) === 0) {
        await client.query('ROLLBACK');
        return { ok: true, votes: votes, changed: false, published: false,
                 message: 'You already voted for this one' };
      }

      let published = false;
      if (votes >= threshold) {
        await client.query(
          `INSERT INTO rekindle_avatars (username, avatar) VALUES ($1, $2)
           ON CONFLICT (username) DO UPDATE SET avatar = EXCLUDED.avatar, created_at = now()`,
          [row.username, row.image]);
        // community drawings join the version history too
        await client.query(
          `INSERT INTO avatar_versions (username, avatar, avatar_hash)
           VALUES ($1, $2, $3)
           ON CONFLICT (username, avatar_hash) DO NOTHING`,
          [row.username, row.image, md5(row.image)]);
        await client.query(
          `UPDATE avatar_submissions SET status = 'published' WHERE id = $1`, [id]);
        published = true;
      }

      await client.query('COMMIT');
      return { ok: true, votes: votes, changed: true, published: published };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw err;
    } finally {
      client.release();
    }
  });
}

async function end() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

module.exports = {
  initDb, insertUsers, insertAvatars, deleteUsers, syncUsernames,
  importDumpData, fullSync, importDmContacts, searchUsers,
  listMissingAvatarUsers, listSubmissions, createSubmission, voteOnSubmission,
  listUsers, listAvatars, listAvatarDates, listAvatarsAsOf, end, getPool,
};