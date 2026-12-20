/*
 * Database layer for the cloud backend.
 *   • No DATABASE_URL  → SQLite (built-in node:sqlite, a real local .db file, zero install)
 *   • DATABASE_URL set → Postgres (managed cloud DB)
 * Both expose the same small repository API, so server.js doesn't care which is used.
 */
'use strict';
const path = require('path');
const ENC = require('./crypto');   // at-rest encryption of the user data blob

let impl = null;
// Parse a JSON array column safely (ingredients); always returns an array.
function safeJsonArray(s) {
  if (Array.isArray(s)) return s;
  try { const v = JSON.parse(s); return Array.isArray(v) ? v : []; } catch { return []; }
}
// Parse a JSON object column safely (post `data`); always returns an object.
function safeJsonObject(s) {
  if (s && typeof s === 'object' && !Array.isArray(s)) return s;
  try { const v = JSON.parse(s); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
}

async function init() {
  if (impl) return impl;
  impl = process.env.DATABASE_URL ? pgImpl() : sqliteImpl();
  await impl.ensureSchema();
  return impl;
}

// ── SQLite (local, zero dependencies — requires Node 22.5+) ──
function sqliteImpl() {
  // node:sqlite only exists on Node 22.5+. Without this guard a hosted deploy
  // that is missing DATABASE_URL dies with a bare "Cannot find module
  // 'node:sqlite'" — which says nothing about the actual problem (no database
  // configured) and reads like the code is broken. Name the real cause.
  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); }
  catch (e) {
    throw new Error(
      'No DATABASE_URL is set, so the server tried to fall back to local SQLite — but this ' +
      'Node build has no node:sqlite (needs 22.5+, running ' + process.version + ').\n' +
      '  • Deploying? Set DATABASE_URL to your Postgres connection string (DEPLOY.md step 2). ' +
      'A hosted deploy should always use Postgres — the SQLite fallback is for local dev and ' +
      'its file does not survive a redeploy.\n' +
      '  • Running locally? Upgrade Node to 22.5 or newer.'
    );
  }
  const file = process.env.SQLITE_FILE || path.join(__dirname, 'data.db');
  const db = new DatabaseSync(file);
  try { db.exec('PRAGMA journal_mode = WAL;'); } catch {}
  // SQLite ignores FK constraints unless this is on. The schema declares
  // ON DELETE CASCADE everywhere (so deleting a user removes all their rows) —
  // this makes those declarations actually fire, matching Postgres.
  try { db.exec('PRAGMA foreign_keys = ON;'); } catch {}
  return {
    kind: 'sqlite',
    async ensureSchema() {
      db.exec(`CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT UNIQUE NOT NULL,
        email TEXT UNIQUE,
        phone TEXT,
        pw_salt TEXT NOT NULL, pw_hash TEXT NOT NULL,
        sec_question TEXT, sec_salt TEXT, sec_hash TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      )`);
      try { db.exec('ALTER TABLE users ADD COLUMN phone TEXT'); } catch {} // migrate older DBs
      try { db.exec('ALTER TABLE users ADD COLUMN token_version INTEGER DEFAULT 0'); } catch {} // session-revocation counter
      db.exec(`CREATE TABLE IF NOT EXISTS user_data (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        data TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT DEFAULT (datetime('now'))
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS push_subscriptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        endpoint TEXT UNIQUE NOT NULL,
        sub TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now'))
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS shared_meals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        author_name TEXT, name TEXT NOT NULL,
        kcal REAL DEFAULT 0, p REAL DEFAULT 0, c REAL DEFAULT 0, f REAL DEFAULT 0,
        servings INTEGER DEFAULT 1, notes TEXT, ingredients TEXT, photo TEXT,
        uses INTEGER DEFAULT 0, flags INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now'))
      )`);
      try { db.exec('ALTER TABLE shared_meals ADD COLUMN ingredients TEXT'); } catch {} // migrate older DBs
      try { db.exec('ALTER TABLE shared_meals ADD COLUMN photo TEXT'); } catch {}
      try { db.exec("ALTER TABLE shared_meals ADD COLUMN flaggers TEXT DEFAULT '[]'"); } catch {} // per-user report de-dup
      db.exec(`CREATE TABLE IF NOT EXISTS community_posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        author_name TEXT, type TEXT NOT NULL, title TEXT, body TEXT,
        data TEXT DEFAULT '{}', likes TEXT DEFAULT '[]', flags INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now'))
      )`);
      try { db.exec("ALTER TABLE community_posts ADD COLUMN flaggers TEXT DEFAULT '[]'"); } catch {} // per-user report de-dup
      // Rate limits live in the DB, not process memory, so they survive a deploy
      // and still hold when more than one instance is running.
      db.exec(`CREATE TABLE IF NOT EXISTS rate_limits (
        key TEXT PRIMARY KEY, count INTEGER NOT NULL, window_start INTEGER NOT NULL
      )`);
      // Errors, GROUPED by signature rather than one row per occurrence — a
      // failing loop would otherwise flood the table and bury everything else.
      db.exec(`CREATE TABLE IF NOT EXISTS error_log (
        sig TEXT PRIMARY KEY, kind TEXT NOT NULL, route TEXT, message TEXT,
        stack TEXT, user_id INTEGER, count INTEGER NOT NULL DEFAULT 1,
        first_at INTEGER NOT NULL, last_at INTEGER NOT NULL
      )`);
      // AI spend per user per day. Rolled up rather than one row per call, so it
      // stays small; per-day so a sudden spike is visible rather than averaged away.
      db.exec(`CREATE TABLE IF NOT EXISTS ai_usage (
        user_id INTEGER NOT NULL, day TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0,
        in_tokens INTEGER NOT NULL DEFAULT 0, out_tokens INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, day)
      )`);
      // One row per person per day. vkey is an account or a day-scoped hash, never an IP.
      db.exec(`CREATE TABLE IF NOT EXISTS visits (
        day TEXT NOT NULL, vkey TEXT NOT NULL, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        count INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (day, vkey)
      )`);
      // ── Collective-knowledge social layer (groups, notes, likes, replies, flags, notifications) ──
      db.exec(`CREATE TABLE IF NOT EXISTS reading_groups (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
        owner_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        invite_code TEXT UNIQUE, created_at TEXT DEFAULT (datetime('now'))
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS group_members (
        group_id INTEGER REFERENCES reading_groups(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL DEFAULT 'member', notify_enabled INTEGER NOT NULL DEFAULT 1,
        joined_at TEXT DEFAULT (datetime('now')), PRIMARY KEY (group_id, user_id)
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE, author_name TEXT,
        group_id INTEGER REFERENCES reading_groups(id) ON DELETE CASCADE, book_id INTEGER,
        page INTEGER, quote TEXT, body TEXT NOT NULL,
        confusion_count INTEGER NOT NULL DEFAULT 0, needs_clarification INTEGER NOT NULL DEFAULT 0,
        upvote_count INTEGER NOT NULL DEFAULT 0, created_at TEXT DEFAULT (datetime('now'))
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS note_likes (
        note_id INTEGER REFERENCES notes(id) ON DELETE CASCADE, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT DEFAULT (datetime('now')), PRIMARY KEY (note_id, user_id)
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS note_replies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        note_id INTEGER REFERENCES notes(id) ON DELETE CASCADE,
        parent_id INTEGER REFERENCES note_replies(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE, author_name TEXT, body TEXT NOT NULL,
        created_at TEXT DEFAULT (datetime('now'))
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS note_confusions (
        note_id INTEGER REFERENCES notes(id) ON DELETE CASCADE, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT DEFAULT (datetime('now')), PRIMARY KEY (note_id, user_id)
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
        type TEXT NOT NULL, title TEXT NOT NULL, body TEXT, link TEXT, group_id INTEGER,
        read_at TEXT, created_at TEXT DEFAULT (datetime('now'))
      )`);
      db.exec('CREATE INDEX IF NOT EXISTS idx_notes_group ON notes(group_id)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_replies_note ON note_replies(note_id)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, read_at)');
    },
    async createUser(u) {
      const r = db.prepare('INSERT INTO users(username,email,phone,pw_salt,pw_hash,sec_question,sec_salt,sec_hash) VALUES(?,?,?,?,?,?,?,?)')
        .run(u.username, u.email || null, u.phone || null, u.pw_salt, u.pw_hash, u.sec_question, u.sec_salt, u.sec_hash);
      return Number(r.lastInsertRowid);
    },
    async findUserByName(name) { return db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(name) || null; },
    async findUserByEmail(email) { return email ? (db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE').get(email) || null) : null; },
    async findUserByPhone(phone) { return phone ? (db.prepare('SELECT * FROM users WHERE phone = ?').get(phone) || null) : null; },
    async findUserById(id) { return db.prepare('SELECT * FROM users WHERE id = ?').get(id) || null; },
    // Permanently delete a user and everything they own (cascades via FKs — see
    // PRAGMA foreign_keys above). Required for App Store / Play Store compliance.
    async deleteUser(id) { const r = db.prepare('DELETE FROM users WHERE id=?').run(id); return r.changes > 0; },
    // Session revocation: the token carries a version; bumping it invalidates every
    // token issued before (logout, password change/reset). null = user is gone.
    async getTokenVersion(id) { const r = db.prepare('SELECT token_version AS tv FROM users WHERE id=?').get(id); return r ? (r.tv || 0) : null; },
    async bumpTokenVersion(id) { db.prepare('UPDATE users SET token_version = COALESCE(token_version,0) + 1 WHERE id=?').run(id); },
    // ── Rate limiting (fixed window, atomic) ──
    // One statement does the whole read-modify-write, so two concurrent requests
    // can't both read "59" and both be allowed through a 60/hour cap.
    async rateHit(key, windowMs, now) {
      const t = now || Date.now(), cutoff = t - windowMs;
      const r = db.prepare(`INSERT INTO rate_limits(key,count,window_start) VALUES(?,1,?)
        ON CONFLICT(key) DO UPDATE SET
          count = CASE WHEN rate_limits.window_start <= ? THEN 1 ELSE rate_limits.count + 1 END,
          window_start = CASE WHEN rate_limits.window_start <= ? THEN ? ELSE rate_limits.window_start END
        RETURNING count`).get(String(key), t, cutoff, cutoff, t);
      return (r && r.count) | 0;
    },
    async rateCount(key, windowMs, now) {   // peek: never increments
      const t = now || Date.now();
      const r = db.prepare('SELECT count, window_start FROM rate_limits WHERE key=?').get(String(key));
      if (!r || r.window_start <= t - windowMs) return 0;
      return r.count | 0;
    },
    async rateClear(key) { db.prepare('DELETE FROM rate_limits WHERE key=?').run(String(key)); },
    async ratePrune(olderThanMs, now) {
      db.prepare('DELETE FROM rate_limits WHERE window_start < ?').run((now || Date.now()) - olderThanMs);
    },
    // ── Error log (grouped by signature) ──
    async logError(e) {
      const t = e.at || Date.now();
      db.prepare(`INSERT INTO error_log(sig,kind,route,message,stack,user_id,count,first_at,last_at)
        VALUES(?,?,?,?,?,?,1,?,?)
        ON CONFLICT(sig) DO UPDATE SET
          count = error_log.count + 1, last_at = ?, stack = COALESCE(excluded.stack, error_log.stack)`)
        .run(e.sig, e.kind, e.route || null, e.message || null, e.stack || null,
             e.userId != null ? Number(e.userId) : null, t, t, t);
    },
    async listErrors(limit) {
      return db.prepare('SELECT * FROM error_log ORDER BY last_at DESC LIMIT ?').all(Math.min(200, limit || 50));
    },
    async errorCount() { return db.prepare('SELECT COUNT(*) AS n FROM error_log').get().n | 0; },
    async clearErrors() { db.prepare('DELETE FROM error_log').run(); },
    async pruneErrors(olderThanMs, now) {
      db.prepare('DELETE FROM error_log WHERE last_at < ?').run((now || Date.now()) - olderThanMs);
    },
    // ── AI usage (per user, per day) ──
    async recordAIUsage(userId, day, inTok, outTok) {
      db.prepare(`INSERT INTO ai_usage(user_id,day,calls,in_tokens,out_tokens) VALUES(?,?,1,?,?)
        ON CONFLICT(user_id,day) DO UPDATE SET
          calls = ai_usage.calls + 1,
          in_tokens = ai_usage.in_tokens + ?, out_tokens = ai_usage.out_tokens + ?`)
        .run(Number(userId), String(day), inTok | 0, outTok | 0, inTok | 0, outTok | 0);
    },
    async aiUsageTotals(sinceDay) {
      return db.prepare(`SELECT COALESCE(SUM(calls),0) AS calls, COALESCE(SUM(in_tokens),0) AS in_tokens,
        COALESCE(SUM(out_tokens),0) AS out_tokens, COUNT(DISTINCT user_id) AS users
        FROM ai_usage WHERE day >= ?`).get(String(sinceDay || ''));
    },
    async aiTopUsers(sinceDay, limit) {
      return db.prepare(`SELECT u.username, a.user_id, SUM(a.calls) AS calls,
        SUM(a.in_tokens) AS in_tokens, SUM(a.out_tokens) AS out_tokens
        FROM ai_usage a LEFT JOIN users u ON u.id = a.user_id
        WHERE a.day >= ? GROUP BY a.user_id, u.username
        ORDER BY (SUM(a.in_tokens) + SUM(a.out_tokens)) DESC LIMIT ?`)
        .all(String(sinceDay || ''), Math.min(50, limit || 10));
    },
    // ── Visits (per person, per day) ──
    async recordVisit(day, vkey, userId, n) {
      db.prepare(`INSERT INTO visits(day,vkey,user_id,count) VALUES(?,?,?,?)
        ON CONFLICT(day,vkey) DO UPDATE SET count = visits.count + excluded.count`)
        .run(String(day), String(vkey), userId != null ? Number(userId) : null, n || 1);
    },
    // Move a guest's visits onto their account; a null userId just drops them.
    async claimVisit(day, guestKey, userId) {
      const row = db.prepare('DELETE FROM visits WHERE day=? AND vkey=? RETURNING count').get(String(day), String(guestKey));
      if (row && userId != null) await this.recordVisit(day, 'u:' + userId, userId, Number(row.count));
    },
    async visitsSince(day) { return db.prepare('SELECT day, user_id, count FROM visits WHERE day >= ?').all(String(day)); },
    async firstVisitDay() { return db.prepare('SELECT MIN(day) AS d FROM visits').get().d || null; },
    async pruneVisits(beforeDay) { db.prepare('DELETE FROM visits WHERE day < ?').run(String(beforeDay)); },
    async updatePassword(id, salt, hash) { db.prepare('UPDATE users SET pw_salt=?, pw_hash=? WHERE id=?').run(salt, hash, id); },
    async setSecurity(id, q, salt, hash) { db.prepare('UPDATE users SET sec_question=?, sec_salt=?, sec_hash=? WHERE id=?').run(q, salt, hash, id); },
    async getData(userId) { const row = db.prepare('SELECT data, version FROM user_data WHERE user_id=?').get(userId); return row ? { data: ENC.decryptData(JSON.parse(row.data)), version: row.version } : null; },
    async saveData(userId, dataObj, version) {
      db.prepare(`INSERT INTO user_data(user_id,data,version,updated_at) VALUES(?,?,?,datetime('now'))
                  ON CONFLICT(user_id) DO UPDATE SET data=excluded.data, version=excluded.version, updated_at=datetime('now')`)
        .run(userId, JSON.stringify(ENC.encryptData(dataObj)), version);
    },
    // Server-side metadata write (e.g. cron _lastNudge): update only if the version
    // is unchanged, and do NOT bump it — so it never clobbers a client save or
    // invalidates a client's version. Returns true if it wrote.
    async saveDataMeta(userId, dataObj, expectedVersion) {
      const r = db.prepare(`UPDATE user_data SET data=?, updated_at=datetime('now') WHERE user_id=? AND version=?`)
        .run(JSON.stringify(ENC.encryptData(dataObj)), userId, expectedVersion);
      return r.changes > 0;
    },
    async savePushSub(userId, sub) {
      db.prepare(`INSERT INTO push_subscriptions(user_id,endpoint,sub) VALUES(?,?,?)
                  ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id, sub=excluded.sub`)
        .run(userId, sub.endpoint, JSON.stringify(sub));
    },
    async deletePushSub(endpoint) { db.prepare('DELETE FROM push_subscriptions WHERE endpoint=?').run(endpoint); },
    async allPushSubs() { return db.prepare('SELECT user_id, sub FROM push_subscriptions').all().map(r => ({ user_id: r.user_id, sub: JSON.parse(r.sub) })); },
    async allUsers() { return db.prepare('SELECT id, username, created_at FROM users').all(); },
    async allUserData() { return db.prepare('SELECT user_id, data FROM user_data').all().map(r => ({ user_id: r.user_id, data: ENC.decryptData(JSON.parse(r.data)) })); },
    // Paged variant. allUserData() decrypts EVERY blob into one array, so admin
    // stats held the whole database in memory at once; this keeps peak memory to
    // one page. Ordered by user_id so paging is stable while rows change.
    async userDataPage(limit, offset) {
      return db.prepare('SELECT user_id, data FROM user_data ORDER BY user_id LIMIT ? OFFSET ?')
        .all(Math.max(1, limit | 0), Math.max(0, offset | 0))
        .map(r => ({ user_id: r.user_id, data: ENC.decryptData(JSON.parse(r.data)) }));
    },
    // ── Community meals ──
    async createSharedMeal(m) {
      const r = db.prepare('INSERT INTO shared_meals(user_id,author_name,name,kcal,p,c,f,servings,notes,ingredients,photo) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
        .run(m.user_id, m.author_name || null, m.name, m.kcal || 0, m.p || 0, m.c || 0, m.f || 0, m.servings || 1, m.notes || null, JSON.stringify(m.ingredients || []), m.photo || null);
      return Number(r.lastInsertRowid);
    },
    async listSharedMeals(qstr) {
      const ql = (qstr || '').toLowerCase();
      return db.prepare(`SELECT id,user_id,author_name,name,kcal,p,c,f,servings,notes,ingredients,photo,uses,flags,created_at
        FROM shared_meals WHERE flags < 5 AND (? = '' OR lower(name) LIKE ?)
        ORDER BY uses DESC, id DESC LIMIT 120`).all(ql, '%' + ql + '%')
        .map(r => ({ ...r, ingredients: safeJsonArray(r.ingredients) }));
    },
    async incSharedMealUse(id) { db.prepare('UPDATE shared_meals SET uses = uses + 1 WHERE id=?').run(id); },
    async flagSharedMeal(id, userId) {
      const row = db.prepare('SELECT flaggers FROM shared_meals WHERE id=?').get(id);
      if (!row) return { count: 0 };
      const f = safeJsonArray(row.flaggers).map(String);
      if (f.indexOf(String(userId)) < 0) f.push(String(userId));   // one report per user
      db.prepare('UPDATE shared_meals SET flaggers=?, flags=? WHERE id=?').run(JSON.stringify(f), f.length, id);
      return { count: f.length };
    },
    async deleteSharedMeal(id, userId, force) {
      const r = force ? db.prepare('DELETE FROM shared_meals WHERE id=?').run(id)
                      : db.prepare('DELETE FROM shared_meals WHERE id=? AND user_id=?').run(id, userId);
      return r.changes > 0;
    },
    // ── Community posts (thoughts / training programs / meals) ──
    async createPost(p) {
      const r = db.prepare('INSERT INTO community_posts(user_id,author_name,type,title,body,data,likes) VALUES(?,?,?,?,?,?,?)')
        .run(p.user_id, p.author_name || null, p.type, p.title || null, p.body || null, JSON.stringify(p.data || {}), '[]');
      return Number(r.lastInsertRowid);
    },
    async listPosts(type) {
      const t = (type || '').toLowerCase();
      return db.prepare(`SELECT id,user_id,author_name,type,title,body,data,likes,flags,created_at
        FROM community_posts WHERE flags < 5 AND (? = '' OR type = ?)
        ORDER BY id DESC LIMIT 100`).all(t, t)
        .map(r => ({ ...r, data: safeJsonObject(r.data), likes: safeJsonArray(r.likes) }));
    },
    async togglePostLike(id, userId) {
      const row = db.prepare('SELECT likes FROM community_posts WHERE id=?').get(id);
      if (!row) return null;
      const uid = String(userId);
      const likes = safeJsonArray(row.likes).map(String);
      const i = likes.indexOf(uid);
      if (i >= 0) likes.splice(i, 1); else likes.push(uid);
      db.prepare('UPDATE community_posts SET likes=? WHERE id=?').run(JSON.stringify(likes), id);
      return { liked: i < 0, count: likes.length };
    },
    async flagPost(id, userId) {
      const row = db.prepare('SELECT flaggers FROM community_posts WHERE id=?').get(id);
      if (!row) return { count: 0 };
      const f = safeJsonArray(row.flaggers).map(String);
      if (f.indexOf(String(userId)) < 0) f.push(String(userId));   // one report per user
      db.prepare('UPDATE community_posts SET flaggers=?, flags=? WHERE id=?').run(JSON.stringify(f), f.length, id);
      return { count: f.length };
    },
    async deletePost(id, userId, force) {
      const r = force ? db.prepare('DELETE FROM community_posts WHERE id=?').run(id)
                      : db.prepare('DELETE FROM community_posts WHERE id=? AND user_id=?').run(id, userId);
      return r.changes > 0;
    },
    // ── Groups + collective notes (social layer) ──
    async createGroup(g) {
      db.exec('BEGIN');
      try {
        const r = db.prepare('INSERT INTO reading_groups(name,owner_id,invite_code) VALUES(?,?,?)').run(g.name, g.owner_id, g.invite_code || null);
        const id = Number(r.lastInsertRowid);
        db.prepare("INSERT OR IGNORE INTO group_members(group_id,user_id,role) VALUES(?,?, 'owner')").run(id, g.owner_id);
        db.exec('COMMIT');
        return id;
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    async addGroupMember(groupId, userId, role) { db.prepare('INSERT OR IGNORE INTO group_members(group_id,user_id,role) VALUES(?,?,?)').run(groupId, userId, role || 'member'); },
    // Look a group up by its invite code. The code is what makes a group private:
    // without checking it, sequential group ids let anyone self-join.
    async getGroup(id) { return db.prepare('SELECT id,name,owner_id,invite_code,created_at FROM reading_groups WHERE id=?').get(id) || null; },
    async getMembership(groupId, userId) { return db.prepare('SELECT group_id,user_id,role,notify_enabled FROM group_members WHERE group_id=? AND user_id=?').get(groupId, userId) || null; },
    async groupMembers(groupId) { return db.prepare('SELECT user_id, role, notify_enabled FROM group_members WHERE group_id=?').all(groupId); },
    async setNotifyEnabled(groupId, userId, enabled) { db.prepare('UPDATE group_members SET notify_enabled=? WHERE group_id=? AND user_id=?').run(enabled ? 1 : 0, groupId, userId); },
    async createNote(n) {
      const r = db.prepare('INSERT INTO notes(user_id,author_name,group_id,book_id,page,quote,body) VALUES(?,?,?,?,?,?,?)')
        .run(n.user_id, n.author_name || null, n.group_id || null, n.book_id || null, n.page ?? null, n.quote || null, n.body);
      return Number(r.lastInsertRowid);
    },
    async getNote(id) { return db.prepare('SELECT * FROM notes WHERE id=?').get(id) || null; },
    async listGroupNotes(groupId) {
      return db.prepare(`SELECT id,user_id,author_name,book_id,page,quote,body,upvote_count,confusion_count,needs_clarification,created_at
        FROM notes WHERE group_id=? ORDER BY id DESC LIMIT 200`).all(groupId);
    },
    async toggleNoteLike(noteId, userId) {
      db.exec('BEGIN');
      try {
        const exists = db.prepare('SELECT 1 FROM note_likes WHERE note_id=? AND user_id=?').get(noteId, userId);
        if (exists) db.prepare('DELETE FROM note_likes WHERE note_id=? AND user_id=?').run(noteId, userId);
        else db.prepare('INSERT INTO note_likes(note_id,user_id) VALUES(?,?)').run(noteId, userId);
        const count = db.prepare('SELECT count(*) AS n FROM note_likes WHERE note_id=?').get(noteId).n;
        db.prepare('UPDATE notes SET upvote_count=? WHERE id=?').run(count, noteId);
        db.exec('COMMIT');
        return { liked: !exists, count };
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    async createReply(r0) {
      const r = db.prepare('INSERT INTO note_replies(note_id,parent_id,user_id,author_name,body) VALUES(?,?,?,?,?)')
        .run(r0.note_id, r0.parent_id || null, r0.user_id, r0.author_name || null, r0.body);
      return Number(r.lastInsertRowid);
    },
    async listReplies(noteId) { return db.prepare('SELECT id,note_id,parent_id,user_id,author_name,body,created_at FROM note_replies WHERE note_id=? ORDER BY id ASC').all(noteId); },
    // Idempotent confusion flag → distinct-user count → trip needs_clarification once at 3.
    async confuseNote(noteId, userId) {
      db.exec('BEGIN');
      try {
        db.prepare('INSERT OR IGNORE INTO note_confusions(note_id,user_id) VALUES(?,?)').run(noteId, userId);
        const count = db.prepare('SELECT count(*) AS n FROM note_confusions WHERE note_id=?').get(noteId).n;
        const cur = db.prepare('SELECT needs_clarification, group_id FROM notes WHERE id=?').get(noteId);
        if (!cur) { db.exec('ROLLBACK'); return null; }
        let tripped = false;
        if (count >= 3 && !cur.needs_clarification) { db.prepare('UPDATE notes SET confusion_count=?, needs_clarification=1 WHERE id=?').run(count, noteId); tripped = true; }
        else { db.prepare('UPDATE notes SET confusion_count=? WHERE id=?').run(count, noteId); }
        db.exec('COMMIT');
        return { count, tripped, groupId: cur.group_id };
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
    async createNotifications(rows) {
      const stmt = db.prepare('INSERT INTO notifications(user_id,type,title,body,link,group_id) VALUES(?,?,?,?,?,?)');
      for (const n of rows) stmt.run(n.user_id, n.type, n.title, n.body || null, n.link || null, n.group_id || null);
    },
    async listNotifications(userId, limit) {
      return db.prepare(`SELECT id,type,title,body,link,group_id,read_at,created_at FROM notifications
        WHERE user_id=? ORDER BY (read_at IS NULL) DESC, id DESC LIMIT ?`).all(userId, limit || 30);
    },
    async unreadCount(userId) { return db.prepare('SELECT count(*) AS n FROM notifications WHERE user_id=? AND read_at IS NULL').get(userId).n; },
    async markNotificationsRead(userId, ids) {
      if (ids && ids.length) db.prepare(`UPDATE notifications SET read_at=datetime('now') WHERE user_id=? AND id IN (${ids.map(() => '?').join(',')})`).run(userId, ...ids);
      else db.prepare("UPDATE notifications SET read_at=datetime('now') WHERE user_id=? AND read_at IS NULL").run(userId);
    }
  };
}

// ── Postgres (managed cloud DB) ──
function pgImpl() {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: false } });
  const q = (t, p) => pool.query(t, p);
  return {
    kind: 'postgres',
    async ensureSchema() {
      await q(`CREATE TABLE IF NOT EXISTS users (id BIGSERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL, email TEXT UNIQUE, phone TEXT,
               pw_salt TEXT NOT NULL, pw_hash TEXT NOT NULL, sec_question TEXT, sec_salt TEXT, sec_hash TEXT, created_at TIMESTAMPTZ DEFAULT now())`);
      await q('ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT'); // migrate older DBs
      await q('ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER DEFAULT 0'); // session-revocation counter
      await q(`CREATE TABLE IF NOT EXISTS user_data (user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
               data JSONB NOT NULL, version INTEGER NOT NULL DEFAULT 1, updated_at TIMESTAMPTZ DEFAULT now())`);
      await q(`CREATE TABLE IF NOT EXISTS push_subscriptions (id BIGSERIAL PRIMARY KEY, user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
               endpoint TEXT UNIQUE NOT NULL, sub JSONB NOT NULL, created_at TIMESTAMPTZ DEFAULT now())`);
      await q(`CREATE TABLE IF NOT EXISTS shared_meals (id BIGSERIAL PRIMARY KEY, user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
               author_name TEXT, name TEXT NOT NULL, kcal REAL DEFAULT 0, p REAL DEFAULT 0, c REAL DEFAULT 0, f REAL DEFAULT 0,
               servings INTEGER DEFAULT 1, notes TEXT, ingredients TEXT, photo TEXT, uses INTEGER DEFAULT 0, flags INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT now())`);
      await q('ALTER TABLE shared_meals ADD COLUMN IF NOT EXISTS ingredients TEXT'); // migrate older DBs
      await q('ALTER TABLE shared_meals ADD COLUMN IF NOT EXISTS photo TEXT');
      await q("ALTER TABLE shared_meals ADD COLUMN IF NOT EXISTS flaggers TEXT DEFAULT '[]'"); // per-user report de-dup
      await q(`CREATE TABLE IF NOT EXISTS community_posts (id BIGSERIAL PRIMARY KEY, user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
               author_name TEXT, type TEXT NOT NULL, title TEXT, body TEXT, data TEXT DEFAULT '{}', likes TEXT DEFAULT '[]', flags INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT now())`);
      await q("ALTER TABLE community_posts ADD COLUMN IF NOT EXISTS flaggers TEXT DEFAULT '[]'"); // per-user report de-dup (after its CREATE)
      // Rate limits live in the DB, not process memory, so they survive a deploy
      // and still hold when more than one instance is running.
      await q(`CREATE TABLE IF NOT EXISTS rate_limits (
               key TEXT PRIMARY KEY, count INTEGER NOT NULL, window_start BIGINT NOT NULL)`);
      // Errors, GROUPED by signature rather than one row per occurrence — a
      // failing loop would otherwise flood the table and bury everything else.
      await q(`CREATE TABLE IF NOT EXISTS error_log (
               sig TEXT PRIMARY KEY, kind TEXT NOT NULL, route TEXT, message TEXT,
               stack TEXT, user_id BIGINT, count INTEGER NOT NULL DEFAULT 1,
               first_at BIGINT NOT NULL, last_at BIGINT NOT NULL)`);
      // AI spend per user per day. Rolled up rather than one row per call, so it
      // stays small; per-day so a sudden spike is visible rather than averaged away.
      await q(`CREATE TABLE IF NOT EXISTS ai_usage (
               user_id BIGINT NOT NULL, day TEXT NOT NULL, calls INTEGER NOT NULL DEFAULT 0,
               in_tokens INTEGER NOT NULL DEFAULT 0, out_tokens INTEGER NOT NULL DEFAULT 0,
               PRIMARY KEY (user_id, day))`);
      // One row per person per day. vkey is an account or a day-scoped hash, never an IP.
      await q(`CREATE TABLE IF NOT EXISTS visits (
               day TEXT NOT NULL, vkey TEXT NOT NULL, user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
               count INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (day, vkey))`);
      // ── Collective-knowledge social layer ──
      await q(`CREATE TABLE IF NOT EXISTS reading_groups (id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL,
               owner_id BIGINT REFERENCES users(id) ON DELETE CASCADE, invite_code TEXT UNIQUE, created_at TIMESTAMPTZ DEFAULT now())`);
      await q(`CREATE TABLE IF NOT EXISTS group_members (group_id BIGINT REFERENCES reading_groups(id) ON DELETE CASCADE,
               user_id BIGINT REFERENCES users(id) ON DELETE CASCADE, role TEXT NOT NULL DEFAULT 'member',
               notify_enabled BOOLEAN NOT NULL DEFAULT TRUE, joined_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY (group_id, user_id))`);
      await q(`CREATE TABLE IF NOT EXISTS notes (id BIGSERIAL PRIMARY KEY, user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
               author_name TEXT, group_id BIGINT REFERENCES reading_groups(id) ON DELETE CASCADE, book_id BIGINT,
               page INTEGER, quote TEXT, body TEXT NOT NULL, confusion_count INTEGER NOT NULL DEFAULT 0,
               needs_clarification BOOLEAN NOT NULL DEFAULT FALSE, upvote_count INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMPTZ DEFAULT now())`);
      await q(`CREATE TABLE IF NOT EXISTS note_likes (note_id BIGINT REFERENCES notes(id) ON DELETE CASCADE,
               user_id BIGINT REFERENCES users(id) ON DELETE CASCADE, created_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY (note_id, user_id))`);
      await q(`CREATE TABLE IF NOT EXISTS note_replies (id BIGSERIAL PRIMARY KEY, note_id BIGINT REFERENCES notes(id) ON DELETE CASCADE,
               parent_id BIGINT REFERENCES note_replies(id) ON DELETE CASCADE, user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
               author_name TEXT, body TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT now())`);
      await q(`CREATE TABLE IF NOT EXISTS note_confusions (note_id BIGINT REFERENCES notes(id) ON DELETE CASCADE,
               user_id BIGINT REFERENCES users(id) ON DELETE CASCADE, created_at TIMESTAMPTZ DEFAULT now(), PRIMARY KEY (note_id, user_id))`);
      await q(`CREATE TABLE IF NOT EXISTS notifications (id BIGSERIAL PRIMARY KEY, user_id BIGINT REFERENCES users(id) ON DELETE CASCADE,
               type TEXT NOT NULL, title TEXT NOT NULL, body TEXT, link TEXT, group_id BIGINT, read_at TIMESTAMPTZ, created_at TIMESTAMPTZ DEFAULT now())`);
      await q('CREATE INDEX IF NOT EXISTS idx_notes_group ON notes(group_id)');
      await q('CREATE INDEX IF NOT EXISTS idx_replies_note ON note_replies(note_id)');
      await q('CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, read_at)');
    },
    async createUser(u) {
      const r = await q('INSERT INTO users(username,email,phone,pw_salt,pw_hash,sec_question,sec_salt,sec_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
        [u.username, u.email || null, u.phone || null, u.pw_salt, u.pw_hash, u.sec_question, u.sec_salt, u.sec_hash]);
      return r.rows[0].id;
    },
    async findUserByName(name) { const r = await q('SELECT * FROM users WHERE lower(username)=lower($1)', [name]); return r.rows[0] || null; },
    async findUserByEmail(email) { if (!email) return null; const r = await q('SELECT * FROM users WHERE lower(email)=lower($1)', [email]); return r.rows[0] || null; },
    async findUserByPhone(phone) { if (!phone) return null; const r = await q('SELECT * FROM users WHERE phone=$1', [phone]); return r.rows[0] || null; },
    async findUserById(id) { const r = await q('SELECT * FROM users WHERE id=$1', [id]); return r.rows[0] || null; },
    async deleteUser(id) { const r = await q('DELETE FROM users WHERE id=$1', [id]); return r.rowCount > 0; },   // cascades via FKs
    async getTokenVersion(id) { const r = await q('SELECT token_version AS tv FROM users WHERE id=$1', [id]); return r.rows[0] ? (r.rows[0].tv || 0) : null; },
    async bumpTokenVersion(id) { await q('UPDATE users SET token_version = COALESCE(token_version,0) + 1 WHERE id=$1', [id]); },
    // ── Rate limiting (fixed window, atomic) ──
    // One statement does the whole read-modify-write, so two concurrent requests
    // can't both read "59" and both be allowed through a 60/hour cap.
    async rateHit(key, windowMs, now) {
      const t = now || Date.now(), cutoff = t - windowMs;
      const r = await q(`INSERT INTO rate_limits(key,count,window_start) VALUES($1,1,$2)
        ON CONFLICT (key) DO UPDATE SET
          count = CASE WHEN rate_limits.window_start <= $3 THEN 1 ELSE rate_limits.count + 1 END,
          window_start = CASE WHEN rate_limits.window_start <= $3 THEN $2 ELSE rate_limits.window_start END
        RETURNING count`, [String(key), t, cutoff]);
      return r.rows[0] ? (r.rows[0].count | 0) : 0;
    },
    async rateCount(key, windowMs, now) {   // peek: never increments
      const t = now || Date.now();
      const r = await q('SELECT count, window_start FROM rate_limits WHERE key=$1', [String(key)]);
      if (!r.rowCount || Number(r.rows[0].window_start) <= t - windowMs) return 0;
      return r.rows[0].count | 0;
    },
    async rateClear(key) { await q('DELETE FROM rate_limits WHERE key=$1', [String(key)]); },
    async ratePrune(olderThanMs, now) {
      await q('DELETE FROM rate_limits WHERE window_start < $1', [(now || Date.now()) - olderThanMs]);
    },
    // ── Error log (grouped by signature) ──
    async logError(e) {
      const t = e.at || Date.now();
      await q(`INSERT INTO error_log(sig,kind,route,message,stack,user_id,count,first_at,last_at)
        VALUES($1,$2,$3,$4,$5,$6,1,$7,$7)
        ON CONFLICT (sig) DO UPDATE SET
          count = error_log.count + 1, last_at = $7, stack = COALESCE(EXCLUDED.stack, error_log.stack)`,
        [e.sig, e.kind, e.route || null, e.message || null, e.stack || null,
         e.userId != null ? Number(e.userId) : null, t]);
    },
    async listErrors(limit) {
      const r = await q('SELECT * FROM error_log ORDER BY last_at DESC LIMIT $1', [Math.min(200, limit || 50)]);
      return r.rows;
    },
    async errorCount() { const r = await q('SELECT COUNT(*) AS n FROM error_log'); return Number(r.rows[0].n) | 0; },
    async clearErrors() { await q('DELETE FROM error_log'); },
    async pruneErrors(olderThanMs, now) {
      await q('DELETE FROM error_log WHERE last_at < $1', [(now || Date.now()) - olderThanMs]);
    },
    // ── AI usage (per user, per day) ──
    async recordAIUsage(userId, day, inTok, outTok) {
      await q(`INSERT INTO ai_usage(user_id,day,calls,in_tokens,out_tokens) VALUES($1,$2,1,$3,$4)
        ON CONFLICT (user_id,day) DO UPDATE SET
          calls = ai_usage.calls + 1,
          in_tokens = ai_usage.in_tokens + $3, out_tokens = ai_usage.out_tokens + $4`,
        [Number(userId), String(day), inTok | 0, outTok | 0]);
    },
    async aiUsageTotals(sinceDay) {
      const r = await q(`SELECT COALESCE(SUM(calls),0) AS calls, COALESCE(SUM(in_tokens),0) AS in_tokens,
        COALESCE(SUM(out_tokens),0) AS out_tokens, COUNT(DISTINCT user_id) AS users
        FROM ai_usage WHERE day >= $1`, [String(sinceDay || '')]);
      const x = r.rows[0] || {};
      return { calls: Number(x.calls) || 0, in_tokens: Number(x.in_tokens) || 0, out_tokens: Number(x.out_tokens) || 0, users: Number(x.users) || 0 };
    },
    async aiTopUsers(sinceDay, limit) {
      const r = await q(`SELECT u.username, a.user_id, SUM(a.calls) AS calls,
        SUM(a.in_tokens) AS in_tokens, SUM(a.out_tokens) AS out_tokens
        FROM ai_usage a LEFT JOIN users u ON u.id = a.user_id
        WHERE a.day >= $1 GROUP BY a.user_id, u.username
        ORDER BY (SUM(a.in_tokens) + SUM(a.out_tokens)) DESC LIMIT $2`,
        [String(sinceDay || ''), Math.min(50, limit || 10)]);
      return r.rows.map(x => ({ username: x.username, user_id: x.user_id, calls: Number(x.calls) || 0, in_tokens: Number(x.in_tokens) || 0, out_tokens: Number(x.out_tokens) || 0 }));
    },
    // ── Visits (per person, per day) ──
    async recordVisit(day, vkey, userId, n) {
      await q(`INSERT INTO visits(day,vkey,user_id,count) VALUES($1,$2,$3,$4)
        ON CONFLICT (day,vkey) DO UPDATE SET count = visits.count + EXCLUDED.count`,
        [String(day), String(vkey), userId != null ? Number(userId) : null, n || 1]);
    },
    // Move a guest's visits onto their account; a null userId just drops them.
    async claimVisit(day, guestKey, userId) {
      const r = await q('DELETE FROM visits WHERE day=$1 AND vkey=$2 RETURNING count', [String(day), String(guestKey)]);
      if (r.rows[0] && userId != null) await this.recordVisit(day, 'u:' + userId, userId, Number(r.rows[0].count));
    },
    async visitsSince(day) { return (await q('SELECT day, user_id, count FROM visits WHERE day >= $1', [String(day)])).rows; },
    async firstVisitDay() { return (await q('SELECT MIN(day) AS d FROM visits')).rows[0].d || null; },
    async pruneVisits(beforeDay) { await q('DELETE FROM visits WHERE day < $1', [String(beforeDay)]); },
    async updatePassword(id, salt, hash) { await q('UPDATE users SET pw_salt=$1, pw_hash=$2 WHERE id=$3', [salt, hash, id]); },
    async setSecurity(id, ques, salt, hash) { await q('UPDATE users SET sec_question=$1, sec_salt=$2, sec_hash=$3 WHERE id=$4', [ques, salt, hash, id]); },
    async getData(userId) { const r = await q('SELECT data, version FROM user_data WHERE user_id=$1', [userId]); return r.rowCount ? { data: ENC.decryptData(r.rows[0].data), version: r.rows[0].version } : null; },
    async saveData(userId, dataObj, version) {
      await q(`INSERT INTO user_data(user_id,data,version,updated_at) VALUES($1,$2,$3,now())
               ON CONFLICT(user_id) DO UPDATE SET data=$2, version=$3, updated_at=now()`, [userId, JSON.stringify(ENC.encryptData(dataObj)), version]);
    },
    async saveDataMeta(userId, dataObj, expectedVersion) {
      const r = await q('UPDATE user_data SET data=$1, updated_at=now() WHERE user_id=$2 AND version=$3', [JSON.stringify(ENC.encryptData(dataObj)), userId, expectedVersion]);
      return r.rowCount > 0;
    },
    async savePushSub(userId, sub) {
      await q(`INSERT INTO push_subscriptions(user_id,endpoint,sub) VALUES($1,$2,$3)
               ON CONFLICT(endpoint) DO UPDATE SET user_id=$1, sub=$3`, [userId, sub.endpoint, JSON.stringify(sub)]);
    },
    async deletePushSub(endpoint) { await q('DELETE FROM push_subscriptions WHERE endpoint=$1', [endpoint]); },
    async allPushSubs() { const r = await q('SELECT user_id, sub FROM push_subscriptions', []); return r.rows.map(x => ({ user_id: x.user_id, sub: x.sub })); },
    async allUsers() { const r = await q('SELECT id, username, created_at FROM users', []); return r.rows; },
    async allUserData() { const r = await q('SELECT user_id, data FROM user_data', []); return r.rows.map(x => ({ user_id: x.user_id, data: ENC.decryptData(x.data) })); },
    // Paged variant. allUserData() decrypts EVERY blob into one array, so admin
    // stats held the whole database in memory at once; this keeps peak memory to
    // one page. Ordered by user_id so paging is stable while rows change.
    async userDataPage(limit, offset) {
      const r = await q('SELECT user_id, data FROM user_data ORDER BY user_id LIMIT $1 OFFSET $2',
        [Math.max(1, limit | 0), Math.max(0, offset | 0)]);
      return r.rows.map(x => ({ user_id: x.user_id, data: ENC.decryptData(x.data) }));
    },
    // ── Community meals ──
    async createSharedMeal(m) {
      const r = await q('INSERT INTO shared_meals(user_id,author_name,name,kcal,p,c,f,servings,notes,ingredients,photo) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id',
        [m.user_id, m.author_name || null, m.name, m.kcal || 0, m.p || 0, m.c || 0, m.f || 0, m.servings || 1, m.notes || null, JSON.stringify(m.ingredients || []), m.photo || null]);
      return r.rows[0].id;
    },
    async listSharedMeals(qstr) {
      const ql = (qstr || '').toLowerCase();
      const r = await q(`SELECT id,user_id,author_name,name,kcal,p,c,f,servings,notes,ingredients,photo,uses,flags,created_at
        FROM shared_meals WHERE flags < 5 AND ($1 = '' OR lower(name) LIKE $2)
        ORDER BY uses DESC, id DESC LIMIT 120`, [ql, '%' + ql + '%']);
      return r.rows.map(x => ({ ...x, ingredients: safeJsonArray(x.ingredients) }));
    },
    async incSharedMealUse(id) { await q('UPDATE shared_meals SET uses = uses + 1 WHERE id=$1', [id]); },
    async flagSharedMeal(id, userId) {
      const r0 = await q('SELECT flaggers FROM shared_meals WHERE id=$1', [id]);
      if (!r0.rowCount) return { count: 0 };
      const f = safeJsonArray(r0.rows[0].flaggers).map(String);
      if (f.indexOf(String(userId)) < 0) f.push(String(userId));   // one report per user
      await q('UPDATE shared_meals SET flaggers=$1, flags=$2 WHERE id=$3', [JSON.stringify(f), f.length, id]);
      return { count: f.length };
    },
    async deleteSharedMeal(id, userId, force) {
      const r = force ? await q('DELETE FROM shared_meals WHERE id=$1', [id])
                      : await q('DELETE FROM shared_meals WHERE id=$1 AND user_id=$2', [id, userId]);
      return r.rowCount > 0;
    },
    // ── Community posts (thoughts / training programs / meals) ──
    async createPost(p) {
      const r = await q('INSERT INTO community_posts(user_id,author_name,type,title,body,data,likes) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id',
        [p.user_id, p.author_name || null, p.type, p.title || null, p.body || null, JSON.stringify(p.data || {}), '[]']);
      return r.rows[0].id;
    },
    async listPosts(type) {
      const t = (type || '').toLowerCase();
      const r = await q(`SELECT id,user_id,author_name,type,title,body,data,likes,flags,created_at
        FROM community_posts WHERE flags < 5 AND ($1 = '' OR type = $1)
        ORDER BY id DESC LIMIT 100`, [t]);
      return r.rows.map(x => ({ ...x, data: safeJsonObject(x.data), likes: safeJsonArray(x.likes) }));
    },
    async togglePostLike(id, userId) {
      const r0 = await q('SELECT likes FROM community_posts WHERE id=$1', [id]);
      if (!r0.rowCount) return null;
      const uid = String(userId);
      const likes = safeJsonArray(r0.rows[0].likes).map(String);
      const i = likes.indexOf(uid);
      if (i >= 0) likes.splice(i, 1); else likes.push(uid);
      await q('UPDATE community_posts SET likes=$1 WHERE id=$2', [JSON.stringify(likes), id]);
      return { liked: i < 0, count: likes.length };
    },
    async flagPost(id, userId) {
      const r0 = await q('SELECT flaggers FROM community_posts WHERE id=$1', [id]);
      if (!r0.rowCount) return { count: 0 };
      const f = safeJsonArray(r0.rows[0].flaggers).map(String);
      if (f.indexOf(String(userId)) < 0) f.push(String(userId));   // one report per user
      await q('UPDATE community_posts SET flaggers=$1, flags=$2 WHERE id=$3', [JSON.stringify(f), f.length, id]);
      return { count: f.length };
    },
    async deletePost(id, userId, force) {
      const r = force ? await q('DELETE FROM community_posts WHERE id=$1', [id])
                      : await q('DELETE FROM community_posts WHERE id=$1 AND user_id=$2', [id, userId]);
      return r.rowCount > 0;
    },
    // ── Groups + collective notes (social layer) ──
    async createGroup(g) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const r = await client.query('INSERT INTO reading_groups(name,owner_id,invite_code) VALUES($1,$2,$3) RETURNING id', [g.name, g.owner_id, g.invite_code || null]);
        const id = r.rows[0].id;
        await client.query("INSERT INTO group_members(group_id,user_id,role) VALUES($1,$2,'owner') ON CONFLICT DO NOTHING", [id, g.owner_id]);
        await client.query('COMMIT');
        return id;
      } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    },
    async addGroupMember(groupId, userId, role) { await q("INSERT INTO group_members(group_id,user_id,role) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [groupId, userId, role || 'member']); },
    // Look a group up by its invite code. The code is what makes a group private:
    // without checking it, sequential group ids let anyone self-join.
    async getGroup(id) { const r = await q('SELECT id,name,owner_id,invite_code,created_at FROM reading_groups WHERE id=$1', [id]); return r.rows[0] || null; },
    async getMembership(groupId, userId) { const r = await q('SELECT group_id,user_id,role,notify_enabled FROM group_members WHERE group_id=$1 AND user_id=$2', [groupId, userId]); return r.rows[0] || null; },
    async groupMembers(groupId) { const r = await q('SELECT user_id, role, notify_enabled FROM group_members WHERE group_id=$1', [groupId]); return r.rows; },
    async setNotifyEnabled(groupId, userId, enabled) { await q('UPDATE group_members SET notify_enabled=$1 WHERE group_id=$2 AND user_id=$3', [!!enabled, groupId, userId]); },
    async createNote(n) {
      const r = await q('INSERT INTO notes(user_id,author_name,group_id,book_id,page,quote,body) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id',
        [n.user_id, n.author_name || null, n.group_id || null, n.book_id || null, n.page ?? null, n.quote || null, n.body]);
      return r.rows[0].id;
    },
    async getNote(id) { const r = await q('SELECT * FROM notes WHERE id=$1', [id]); return r.rows[0] || null; },
    async listGroupNotes(groupId) {
      const r = await q(`SELECT id,user_id,author_name,book_id,page,quote,body,upvote_count,confusion_count,needs_clarification,created_at
        FROM notes WHERE group_id=$1 ORDER BY id DESC LIMIT 200`, [groupId]);
      return r.rows;
    },
    async toggleNoteLike(noteId, userId) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const ex = await client.query('SELECT 1 FROM note_likes WHERE note_id=$1 AND user_id=$2', [noteId, userId]);
        if (ex.rowCount) await client.query('DELETE FROM note_likes WHERE note_id=$1 AND user_id=$2', [noteId, userId]);
        else await client.query('INSERT INTO note_likes(note_id,user_id) VALUES($1,$2)', [noteId, userId]);
        const c = await client.query('SELECT count(*)::int AS n FROM note_likes WHERE note_id=$1', [noteId]);
        await client.query('UPDATE notes SET upvote_count=$1 WHERE id=$2', [c.rows[0].n, noteId]);
        await client.query('COMMIT');
        return { liked: !ex.rowCount, count: c.rows[0].n };
      } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    },
    async createReply(r0) {
      const r = await q('INSERT INTO note_replies(note_id,parent_id,user_id,author_name,body) VALUES($1,$2,$3,$4,$5) RETURNING id',
        [r0.note_id, r0.parent_id || null, r0.user_id, r0.author_name || null, r0.body]);
      return r.rows[0].id;
    },
    async listReplies(noteId) { const r = await q('SELECT id,note_id,parent_id,user_id,author_name,body,created_at FROM note_replies WHERE note_id=$1 ORDER BY id ASC', [noteId]); return r.rows; },
    async confuseNote(noteId, userId) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('INSERT INTO note_confusions(note_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [noteId, userId]);
        const c = await client.query('SELECT count(*)::int AS n FROM note_confusions WHERE note_id=$1', [noteId]);
        const cur = await client.query('SELECT needs_clarification, group_id FROM notes WHERE id=$1', [noteId]);
        if (!cur.rowCount) { await client.query('ROLLBACK'); return null; }
        const count = c.rows[0].n; let tripped = false;
        if (count >= 3 && !cur.rows[0].needs_clarification) { await client.query('UPDATE notes SET confusion_count=$1, needs_clarification=TRUE WHERE id=$2', [count, noteId]); tripped = true; }
        else { await client.query('UPDATE notes SET confusion_count=$1 WHERE id=$2', [count, noteId]); }
        await client.query('COMMIT');
        return { count, tripped, groupId: cur.rows[0].group_id };
      } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
    },
    async createNotifications(rows) {
      for (const n of rows) await q('INSERT INTO notifications(user_id,type,title,body,link,group_id) VALUES($1,$2,$3,$4,$5,$6)', [n.user_id, n.type, n.title, n.body || null, n.link || null, n.group_id || null]);
    },
    async listNotifications(userId, limit) {
      const r = await q(`SELECT id,type,title,body,link,group_id,read_at,created_at FROM notifications
        WHERE user_id=$1 ORDER BY (read_at IS NULL) DESC, id DESC LIMIT $2`, [userId, limit || 30]);
      return r.rows;
    },
    async unreadCount(userId) { const r = await q('SELECT count(*)::int AS n FROM notifications WHERE user_id=$1 AND read_at IS NULL', [userId]); return r.rows[0].n; },
    async markNotificationsRead(userId, ids) {
      if (ids && ids.length) await q('UPDATE notifications SET read_at=now() WHERE user_id=$1 AND id = ANY($2::bigint[])', [userId, ids]);
      else await q('UPDATE notifications SET read_at=now() WHERE user_id=$1 AND read_at IS NULL', [userId]);
    }
  };
}

module.exports = {
  init,
  kind: () => (impl ? impl.kind : 'uninitialized'),
  createUser: (u) => impl.createUser(u),
  findUserByName: (n) => impl.findUserByName(n),
  findUserByEmail: (e) => impl.findUserByEmail(e),
  findUserByPhone: (p) => impl.findUserByPhone(p),
  findUserById: (i) => impl.findUserById(i),
  deleteUser: (i) => impl.deleteUser(i),
  getTokenVersion: (i) => impl.getTokenVersion(i),
  bumpTokenVersion: (i) => impl.bumpTokenVersion(i),
  updatePassword: (i, s, h) => impl.updatePassword(i, s, h),
  setSecurity: (i, q, s, h) => impl.setSecurity(i, q, s, h),
  getData: (i) => impl.getData(i),
  saveData: (i, d, v) => impl.saveData(i, d, v),
  saveDataMeta: (i, d, v) => impl.saveDataMeta(i, d, v),
  savePushSub: (i, s) => impl.savePushSub(i, s),
  deletePushSub: (e) => impl.deletePushSub(e),
  allPushSubs: () => impl.allPushSubs(),
  allUsers: () => impl.allUsers(),
  allUserData: () => impl.allUserData(),
  userDataPage: (l, o) => impl.userDataPage(l, o),
  createSharedMeal: (m) => impl.createSharedMeal(m),
  listSharedMeals: (q) => impl.listSharedMeals(q),
  incSharedMealUse: (i) => impl.incSharedMealUse(i),
  rateHit: (k, w, n) => impl.rateHit(k, w, n),
  rateCount: (k, w, n) => impl.rateCount(k, w, n),
  rateClear: (k) => impl.rateClear(k),
  ratePrune: (ms, n) => impl.ratePrune(ms, n),
  logError: (e) => impl.logError(e),
  listErrors: (l) => impl.listErrors(l),
  errorCount: () => impl.errorCount(),
  clearErrors: () => impl.clearErrors(),
  pruneErrors: (ms, n) => impl.pruneErrors(ms, n),
  recordAIUsage: (u, d, i, o) => impl.recordAIUsage(u, d, i, o),
  aiUsageTotals: (s) => impl.aiUsageTotals(s),
  aiTopUsers: (s, l) => impl.aiTopUsers(s, l),
  recordVisit: (d, k, u, n) => impl.recordVisit(d, k, u, n),
  claimVisit: (d, k, u) => impl.claimVisit(d, k, u),
  visitsSince: (d) => impl.visitsSince(d),
  firstVisitDay: () => impl.firstVisitDay(),
  pruneVisits: (d) => impl.pruneVisits(d),
  flagSharedMeal: (i, u) => impl.flagSharedMeal(i, u),
  deleteSharedMeal: (i, u, f) => impl.deleteSharedMeal(i, u, f),
  createPost: (p) => impl.createPost(p),
  listPosts: (t) => impl.listPosts(t),
  togglePostLike: (i, u) => impl.togglePostLike(i, u),
  flagPost: (i, u) => impl.flagPost(i, u),
  deletePost: (i, u, f) => impl.deletePost(i, u, f),
  // ── Groups + collective notes (social layer) ──
  createGroup: (g) => impl.createGroup(g),
  addGroupMember: (g, u, r) => impl.addGroupMember(g, u, r),
  getGroup: (i) => impl.getGroup(i),
  getMembership: (g, u) => impl.getMembership(g, u),
  groupMembers: (g) => impl.groupMembers(g),
  setNotifyEnabled: (g, u, e) => impl.setNotifyEnabled(g, u, e),
  createNote: (n) => impl.createNote(n),
  getNote: (i) => impl.getNote(i),
  listGroupNotes: (g) => impl.listGroupNotes(g),
  toggleNoteLike: (i, u) => impl.toggleNoteLike(i, u),
  createReply: (r) => impl.createReply(r),
  listReplies: (i) => impl.listReplies(i),
  confuseNote: (i, u) => impl.confuseNote(i, u),
  createNotifications: (rows) => impl.createNotifications(rows),
  listNotifications: (u, l) => impl.listNotifications(u, l),
  unreadCount: (u) => impl.unreadCount(u),
  markNotificationsRead: (u, ids) => impl.markNotificationsRead(u, ids)
};
