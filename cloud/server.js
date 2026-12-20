/*
 * Onward — CLOUD backend (Phase 1)
 * ------------------------------------------------------------------
 * Multi-user backend with a real database:
 *   • SQLite locally (zero install) → Postgres in the cloud (see db.js)
 *   • JWT auth (stateless) + scrypt password hashing
 *   • Server-side Anthropic key (no per-user key) + per-IP rate limiting
 *   • Same API as the desktop app, so the existing client works unchanged
 *   • Serves the static client (same origin → installable PWA, no CORS)
 *
 * Run locally:  npm start        (uses ./data.db via SQLite, no setup)
 * Deploy:       set DATABASE_URL → uses Postgres.  See README.md.
 */
'use strict';
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const Anthropic = require('@anthropic-ai/sdk');
const DB = require('./db');
const push = require('./push');

const PORT = process.env.PORT || 8080;
// Never ship a hardcoded/known secret — a public secret means anyone can forge
// login tokens. Fall back to a RANDOM per-boot secret (sessions reset on restart)
// and warn, so an un-configured deploy is still safe rather than forgeable.
const JWT_SECRET = process.env.JWT_SECRET || (() => {
  console.warn('⚠️  JWT_SECRET is not set — using a random secret for this boot (sessions reset on restart). Set JWT_SECRET in production.');
  return crypto.randomBytes(32).toString('hex');
})();
const AI_HOURLY_LIMIT = Number(process.env.AI_HOURLY_LIMIT || 60);
const CLIENT_DIR = process.env.CLIENT_DIR || path.join(__dirname, '..', 'public');

// ── Shared helpers (mirrors the desktop server) ──
function defaultData() {
  return { profile: { name: '', gymDaysPerWeek: 5, weeklyIncomeGoal: 0, weeklyNetworkGoal: 3 }, days: [], weeks: [], ideas: [], contacts: [], books: [], weights: [], meals: [] };
}
function normalizeAnswer(a) { return String(a || '').trim().toLowerCase().replace(/\s+/g, ' '); }
function hashPassword(password, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  return { salt, hash: crypto.scryptSync(password, salt, 64).toString('hex') };
}
function verifyPassword(password, salt, hash) {
  try { return crypto.timingSafeEqual(Buffer.from(crypto.scryptSync(password, salt, 64).toString('hex'), 'hex'), Buffer.from(hash, 'hex')); }
  catch { return false; }
}

// ── JWT (self-contained HS256, no extra dependency) ──
function b64url(buf) { return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function signJwt(payload, secret, expSec) {
  const now = Math.floor(Date.now() / 1000);
  const body = Object.assign({ iat: now, exp: now + (expSec || 60 * 60 * 24 * 30) }, payload);
  const data = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' })) + '.' + b64url(JSON.stringify(body));
  return data + '.' + b64url(crypto.createHmac('sha256', secret).update(data).digest());
}
function verifyJwt(token, secret) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    const data = parts[0] + '.' + parts[1];
    const expected = b64url(crypto.createHmac('sha256', secret).update(data).digest());
    const a = Buffer.from(parts[2]); const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const body = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
    if (body.exp && Math.floor(Date.now() / 1000) > body.exp) return null;
    return body;
  } catch { return null; }
}

// ── AI prompt + parsing (copied from the desktop server) ──
function buildSystemPrompt(p) {
  const order = ['gym', 'food', 'networking', 'money', 'reading'];
  const meta = {
    gym:        { icon: '', def: 'Gym',        line: (l) => `${l.toUpperCase()}: a daily "did I do it?" habit — goal is ${p.gymDaysPerWeek || 5} days/week (builds a streak)` },
    food:       { icon: '', def: 'Food',       line: (l) => `${l.toUpperCase()}: rated daily from 1 to 5 (quality)` },
    networking: { icon: '', def: 'Networking', line: (l) => `${l.toUpperCase()}: a daily count — goal is ${p.weeklyNetworkGoal || 3} per week` },
    money:      { icon: '', def: 'Income',     line: (l) => `${l.toUpperCase()}: spending is logged DAILY; income is set per ${p.incomeCadence === 'weekly' ? 'week' : 'month'}. Net (income − spending) and savings rate matter — connect spending to other pillars (e.g. stress, gym, mood) when you can.` },
    reading:    { icon: '', def: 'Reading',    line: (l) => `${l.toUpperCase()}: pages read each day + written summaries${p.weeklyReadGoal ? ` — goal is ${p.weeklyReadGoal} pages/week` : ''}` }
  };
  const pillars = p.pillars || null;
  const active = order.filter(id => !pillars || pillars[id] == null || pillars[id].enabled !== false);
  const lines = active.map(id => { const c = (pillars && pillars[id]) || {}; return `- ${c.icon || meta[id].icon} ${meta[id].line(c.label || meta[id].def)}`; }).join('\n');
  const labels = active.map(id => ((pillars && pillars[id] && pillars[id].label) || meta[id].def));
  const areaList = labels.length > 1 ? labels.slice(0, -1).join(', ') + ' and ' + labels[labels.length - 1] : labels[0] || 'their goals';
  return `You are this person's private team of world-class experts, speaking with one clear voice. You bring the judgment of: a sports physician and a registered sports-nutritionist (their body and food), an elite strength & conditioning coach (their training), a seasoned CEO, operator and business mentor (their work, pipeline and money), and a sharp professor (their reading and learning). Help them level up across ${active.length} area${active.length === 1 ? '' : 's'} of their life simultaneously: ${areaList}.

The user is tracking daily:
${lines}
- WATER: daily hydration, tracked in gallons
- DAILY NOTES: a short written reflection each day about how the day went
${(p.nutrition && p.nutrition.age && p.nutrition.heightCm && p.nutrition.weightKg) ? `\nThey also have calculated daily nutrition targets — calories, protein/carbs/fat, and a split across ${p.nutrition.mealsPerDay || 3} meals/day (see "nutritionTargets"). They log the actual foods they eat with counted macros (see "foodsEatenToday", "caloriesEatenToday", "proteinEatenToday", and per-day "foodLog"/"eaten"). Compare what they actually ate to their targets and give specific, food-level advice. Each meal has its OWN target + plate guidance (see nutritionTargets.mealPlan — breakfast ~28%, lunch ~38%, dinner ~34% of the day), and you can see what they've eaten per meal today (see mealsEatenToday). If they ask about a specific meal ("what should I eat for lunch?"), answer against THAT meal's calorie/protein target and what's left for it, and suggest a plate (protein + veg/fruit + healthy carb + healthy fat).` : ''}
${p.jobTitle ? `\nRole: ${p.jobTitle}` : ''}${p.jobDescription ? `\nWork/life context: ${p.jobDescription}` : ''}${p.commissionRate ? `\nCommission rate: ${p.commissionRate}%` : ''}

Rules for every response:
- Be SPECIFIC and ACTIONABLE — no generic motivational fluff
- Answer as the relevant expert: name the mechanism, then the move. (e.g. protein 1.6–2.2 g/kg drives muscle protein synthesis; progressive overload is how strength is built; a lead un-touched for two weeks converts far worse; the forgetting curve means unretrieved notes are lost.) Precision over pep talk.
- Never invent numbers — reason only from the data provided. If something isn't logged, say so and tell them exactly what to start tracking.
- Refer to each area by the user's own name for it (exactly as listed above)
- Connect the dots between the areas
- Use markdown: ## headers, **bold**, bullet points, tables
- If a training plan is provided (see "trainingPlan" — tailored to their goal + weight), use it when they ask what workout to do (frequency, split, strength reps, cardio)
- End EVERY response with "## Your Next 3 Actions This Week" — three concrete steps to take right now
- Be direct, honest, and motivating`;
}
function buildUserMessage(data, question) {
  return `Here is my lifestyle tracking data:\n\n\`\`\`json\n${JSON.stringify(data, null, 2)}\n\`\`\`\n\n${question}`;
}
function parseFoodEstimate(text) {
  if (!text) return null;
  const m = String(text).match(/\{[\s\S]*\}/);
  if (!m) return null;
  let obj; try { obj = JSON.parse(m[0]); } catch { return null; }
  const num = (v) => { const n = Number(v); return isFinite(n) && n >= 0 ? n : 0; };
  const r1 = (v) => Math.round(num(v) * 10) / 10;
  const name = String(obj.name || obj.food || '').slice(0, 80).trim() || 'Food (AI estimate)';
  const grams = Math.round(num(obj.grams ?? obj.serving_grams ?? obj.servingGrams));
  const kcal = Math.round(num(obj.calories ?? obj.kcal ?? obj.cal));
  const p = r1(obj.protein ?? obj.protein_g ?? obj.proteinG);
  const c = r1(obj.carbs ?? obj.carbohydrates ?? obj.carbs_g ?? obj.carbsG);
  const f = r1(obj.fat ?? obj.fat_g ?? obj.fatG);
  if (kcal === 0 && p === 0 && c === 0 && f === 0) return null;
  return { name, grams, kcal, p, c, f };
}
function getApiKey(req) {
  const h = req && req.headers && req.headers['x-api-key'];
  const fromHeader = (h && String(h).trim()) || '';
  return fromHeader || process.env.ANTHROPIC_API_KEY || null;   // browser-supplied key, else the server env var
}

// ── Rate limits ───────────────────────────────────────────────────────
// All four counters live in the DATABASE, not process memory. In-memory Maps
// looked fine on one box but had two real holes: every deploy reset them (so
// "5 wrong answers → locked" was cleared by a restart), and with two instances
// each process kept its own count, doubling every published limit. DB.rateHit
// does the read-modify-write in a single atomic statement, so concurrent
// requests can't both slip past the same cap.
const AI_WIN = 3600000;                   // 1 hour
const AUTH_WIN = 900000, AUTH_MAX = 12;   // 15 min per IP
const SAVE_WIN = 60000, SAVE_MAX = 120;   // 1 min per account
const RESET_MAX = 5, RESET_WIN = 900000;  // 5 wrong answers → 15 min lockout

async function aiAllowed(key) {
  return (await DB.rateHit('ai:' + key, AI_WIN)) <= AI_HOURLY_LIMIT;
}
// Blunts password brute-forcing & signup spam.
async function authRateLimited(ip) {
  return (await DB.rateHit('auth:' + ip, AUTH_WIN)) > AUTH_MAX;
}
// Complements the /api/data size cap: legit use is sparse ("30 seconds a day"),
// so 120 saves/min is invisible to real users but stops a tight loop.
async function saveRateLimited(userId) {
  return (await DB.rateHit('save:' + userId, SAVE_WIN)) > SAVE_MAX;
}
// Per-ACCOUNT lockout for security-question resets. The IP limiter stops one
// machine hammering; this stops a distributed attack grinding one account's
// answer. resetLocked only PEEKS, so checking never counts as an attempt.
async function resetLocked(userId) {
  return (await DB.rateCount('reset:' + userId, RESET_WIN)) >= RESET_MAX;
}
async function recordResetFail(userId) { await DB.rateHit('reset:' + userId, RESET_WIN); }
async function clearResetFails(userId) { await DB.rateClear('reset:' + userId); }
// Expired counters are dead weight, so sweep them periodically. 2h is safely
// past the longest window (1h), and unref() means this never holds the process
// open — important for the test suite and for a clean shutdown.
const ratePruneTimer = setInterval(() => {
  DB.ratePrune(2 * 3600000).catch(() => {});
  DB.pruneErrors(30 * 86400000).catch(() => {});   // keep a month of errors
  DB.pruneVisits(new Date(Date.now() - 396 * 86400000).toISOString().slice(0, 10)).catch(() => {});   // and 13 months of visit counts
}, 30 * 60000);
if (ratePruneTimer.unref) ratePruneTimer.unref();

// ── Error logging ─────────────────────────────────────────────────────
// 36 catch blocks used to return 500 and throw the reason away, so a failure in
// production was invisible: no stack, no count, no idea it happened. Errors are
// grouped by signature (kind+route+message) so a hot failing loop increments one
// row instead of flooding the table.
//
// This must NEVER throw or reject: it runs inside catch blocks, and a logger
// that fails would turn a handled 500 into an unhandled crash.
function logError(kind, err, req) {
  try {
    const e = err || {};
    const message = String(e.message || e || 'unknown').slice(0, 500);
    const route = req ? String((req.method || '') + ' ' + (req.path || req.url || '')).slice(0, 200) : null;
    const stack = e.stack ? String(e.stack).slice(0, 4000) : null;
    // Strip digits from the signature so /api/posts/1 and /api/posts/2 group.
    const sig = (kind + '|' + (route || '-') + '|' + message).replace(/\d+/g, 'N').slice(0, 300);
    console.error('[' + kind + '] ' + (route || '') + ' — ' + message);
    const p = DB.logError({ sig, kind, route, message, stack, userId: req && req.userId });
    if (p && p.catch) p.catch(() => {});
  } catch (_) { /* logging must never break the caller */ }
}

// ── App ──
const app = express();
app.set('trust proxy', 1);   // behind Render's proxy — makes req.ip the real client IP (for rate limits)
// Security headers on every response (defence-in-depth, no dependency needed).
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // microphone=(self): Library voice notes record in the page; the browser still asks first.
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(self), camera=(), interest-cohort=()');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; " +
    "script-src 'self' 'unsafe-inline'; " +            // inline theme script + onclick handlers
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
    "font-src 'self' https://fonts.gstatic.com; " +
    "media-src 'self' data: blob:; " +                // voice notes are stored as data URLs
    "img-src 'self' data: https:; " +                  // book covers (OpenLibrary), icons
    "connect-src 'self' https://openlibrary.org https://covers.openlibrary.org; " +
    "object-src 'none'; base-uri 'self'; frame-ancestors 'self'");
  next();
});
app.use(express.json({ limit: '10mb' }));
const MAX_STORED_BYTES = 2 * 1024 * 1024; // per-user data blob cap (see /api/data)
// dotfiles: 'allow' so /.well-known/assetlinks.json (Android app verification) is served
// ── gzip for static assets ───────────────────────────────────────────────
// The client ships ~1.3MB of JS/CSS uncompressed; gzipped it's under 300KB.
// Deliberately scoped to STATIC FILES ONLY (it runs before express.static and
// never sees /api), so the AI coach's streamed responses are untouched — a
// generic response-compression middleware would risk buffering those.
// Compressed bytes are cached in memory, keyed by mtime+size, so each file is
// compressed once per deploy but a dev edit still invalidates immediately.
const zlib = require('zlib');
const fsp = require('fs');
const GZ_TYPES = {
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8'
};
const gzCache = new Map();   // absolute path -> { key, buf, type }
const GZ_MIN_BYTES = 1024;   // below this, gzip overhead isn't worth it
app.use((req, res, next) => {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (!/\bgzip\b/.test(req.headers['accept-encoding'] || '')) return next();
    const clean = decodeURIComponent((req.path || '').split('?')[0]);
    const ext = path.extname(clean).toLowerCase();
    const type = GZ_TYPES[ext];
    if (!type) return next();
    // Resolve inside CLIENT_DIR only — never serve outside the public folder.
    const abs = path.resolve(CLIENT_DIR, '.' + (clean.startsWith('/') ? clean : '/' + clean));
    const root = path.resolve(CLIENT_DIR);
    if (abs !== root && !abs.startsWith(root + path.sep)) return next();
    const st = fsp.statSync(abs, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size < GZ_MIN_BYTES) return next();
    const key = st.mtimeMs + ':' + st.size;
    let hit = gzCache.get(abs);
    if (!hit || hit.key !== key) {
      hit = { key, buf: zlib.gzipSync(fsp.readFileSync(abs), { level: 6 }), type };
      gzCache.set(abs, hit);
    }
    const etag = 'W/"gz-' + Buffer.byteLength(key) + '-' + crypto.createHash('sha1').update(key).digest('hex').slice(0, 16) + '"';
    res.setHeader('Content-Type', hit.type);
    res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('ETag', etag);
    // index.html/sw.js must always revalidate so a deploy lands immediately;
    // everything else is requested with a ?v= cache-buster.
    const base = path.basename(abs);
    res.setHeader('Cache-Control', (base === 'index.html' || base === 'sw.js') ? 'no-cache' : 'public, max-age=3600');
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    res.setHeader('Content-Length', hit.buf.length);
    if (req.method === 'HEAD') return res.end();
    return res.end(hit.buf);
  } catch (e) { /* fall through to express.static — never break serving */ }
  next();
});
app.use(express.static(CLIENT_DIR, { dotfiles: 'allow' }));

const TOKEN_TTL = 60 * 60 * 24 * 30;   // 30 days
function tokenFrom(req) {
  const a = req.headers.authorization || '';
  if (a.startsWith('Bearer ')) return a.slice(7);          // mobile / API clients
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)be_token=([^;]+)/);   // web: httpOnly cookie
  if (m) return decodeURIComponent(m[1]);
  return (req.body && req.body.token) || req.query.token || null;
}
// The web client gets its token as an httpOnly cookie — JavaScript can't read it,
// so an XSS bug can't steal the session (the token is never in localStorage).
// Secure is set only over HTTPS so local http dev still works. SameSite=Lax is
// safe because the app is same-origin; the mobile app uses Bearer, not the cookie.
function isHttps(req) { return req.secure || req.headers['x-forwarded-proto'] === 'https'; }
function setAuthCookie(req, res, token) {
  const p = ['be_token=' + token, 'HttpOnly', 'Path=/', 'SameSite=Lax', 'Max-Age=' + TOKEN_TTL];
  if (isHttps(req)) p.push('Secure');
  res.setHeader('Set-Cookie', p.join('; '));
}
function clearAuthCookie(req, res) {
  const p = ['be_token=', 'HttpOnly', 'Path=/', 'SameSite=Lax', 'Max-Age=0'];
  if (isHttps(req)) p.push('Secure');
  res.setHeader('Set-Cookie', p.join('; '));
}
// Auth responses carry a token — never let a shared cache keep them.
function issueSession(req, res, user, extra) {
  const token = signJwt({ sub: user.id, username: user.username, tv: user.token_version || 0 }, JWT_SECRET);
  setAuthCookie(req, res, token);
  res.setHeader('Cache-Control', 'no-store');
  res.json(Object.assign({ token, username: user.username }, extra || {}));
}
// Verify a token AND that it hasn't been revoked (its version still matches the
// account's). Returns the payload or null. One PK lookup per authed request.
async function authedPayload(req) {
  const p = verifyJwt(tokenFrom(req), JWT_SECRET);
  if (!p) return null;
  try { const tv = await DB.getTokenVersion(p.sub); if (tv === null || (p.tv || 0) !== tv) return null; }
  catch { return null; }
  return p;
}
async function requireAuth(req, res, next) {
  const p = await authedPayload(req);
  if (!p) return res.status(401).json({ error: 'NOT_AUTHED' });
  req.userId = p.sub; req.username = p.username; next();
}
// The app owner(s) — set OWNER_USERNAMES="me,partner" to grant the broadcast tool.
function isOwner(name) {
  if (!name) return false;
  const owners = (process.env.OWNER_USERNAMES || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  return owners.includes(String(name).toLowerCase());
}

// ── Accounts / auth ──
app.post('/api/signup', async (req, res) => {
  if (await authRateLimited(req.ip)) return res.status(429).json({ error: 'Too many attempts — please wait a few minutes.' });
  try {
    const username = (req.body.username || '').trim();
    const password = req.body.password || '';
    const email = (req.body.email || '').trim().toLowerCase();
    const phone = (req.body.phone || '').trim();
    const securityQuestion = (req.body.securityQuestion || '').trim();
    const securityAnswer = (req.body.securityAnswer || '').trim();
    if (username.length < 3) return res.status(400).json({ error: 'Username must be at least 3 characters.' });
    if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'Please enter a valid email.' });
    if (securityAnswer && securityAnswer.length < 2) return res.status(400).json({ error: 'Your security answer is too short (or leave it blank).' });
    // One account per person — username, email, and phone must each be unused
    if (await DB.findUserByName(username)) return res.status(409).json({ error: 'That username is already taken.' });
    if (await DB.findUserByEmail(email)) return res.status(409).json({ error: 'An account already exists with that email.' });
    if (phone && await DB.findUserByPhone(phone)) return res.status(409).json({ error: 'An account already exists with that phone number.' });
    const { salt, hash } = hashPassword(password);
    let sq = null, ss = null, sh = null;
    if (securityQuestion && securityAnswer.length >= 2) { const s = hashPassword(normalizeAnswer(securityAnswer)); sq = securityQuestion; ss = s.salt; sh = s.hash; }
    const id = await DB.createUser({ username, email, phone: phone || null, pw_salt: salt, pw_hash: hash, sec_question: sq, sec_salt: ss, sec_hash: sh });
    const seed = defaultData(); seed.profile = { ...(seed.profile || {}), email, phone, trialEnds: Date.now() + 14 * 86400000, pro: false };
    await DB.saveData(id, seed, 1);
    claimGuestVisits(req, { id, username });
    issueSession(req, res, { id, username, token_version: 0 }, { hasSecurity: !!sq });
  } catch (e) {
    // Backstop the unique checks against a race (two signups at once)
    if (e && (e.code === '23505' || /unique/i.test(String(e.message || '')))) {
      return res.status(409).json({ error: 'That username or email is already taken.' });
    }
    res.status(500).json({ error: 'Sign up failed' });
  }
});

app.post('/api/login', async (req, res) => {
  if (await authRateLimited(req.ip)) return res.status(429).json({ error: 'Too many attempts — please wait a few minutes.' });
  try {
    const username = (req.body.username || '').trim();
    const password = req.body.password || '';
    const u = await DB.findUserByName(username);
    if (!u || !verifyPassword(password, u.pw_salt, u.pw_hash)) return res.status(401).json({ error: 'Wrong username or password.' });
    if (!(await DB.getData(u.id))) await DB.saveData(u.id, defaultData(), 1);
    claimGuestVisits(req, u);
    issueSession(req, res, u, { hasSecurity: !!u.sec_question });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'Login failed' }); }
});

// Logout now actually revokes the session: bumping the token version invalidates
// this token (and every other one for the account) server-side, and clears the cookie.
app.post('/api/logout', async (req, res) => {
  try { const p = verifyJwt(tokenFrom(req), JWT_SECRET); if (p) await DB.bumpTokenVersion(p.sub); } catch {}
  clearAuthCookie(req, res);
  res.json({ success: true });
});

app.get('/api/session', async (req, res) => {
  const p = await authedPayload(req);
  if (!p) return res.json({ authed: false });
  DB.findUserById(p.sub)
    .then(u => u ? res.json({ authed: true, username: u.username, hasSecurity: !!u.sec_question, isOwner: isOwner(u.username) }) : res.json({ authed: false }))
    .catch(() => res.json({ authed: false }));
});

app.post('/api/forgot/question', async (req, res) => {
  if (await authRateLimited(req.ip)) return res.status(429).json({ error: 'Too many attempts — please wait a few minutes.' });
  try {
    const u = await DB.findUserByName((req.body.username || '').trim());
    // Missing account AND account-without-a-question return the SAME response, so
    // this endpoint can't be used to confirm which usernames exist. A functional
    // security-question flow must still show the question when there is one — the
    // rate limit above is what stops that being farmed at scale.
    if (!u || !u.sec_question) return res.status(404).json({ error: 'No security-question reset is available for that account.' });
    res.json({ question: u.sec_question });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'Error' }); }
});

app.post('/api/forgot/reset', async (req, res) => {
  if (await authRateLimited(req.ip)) return res.status(429).json({ error: 'Too many attempts — please wait a few minutes.' });
  try {
    const username = (req.body.username || '').trim();
    const answer = req.body.answer || '';
    const newPassword = req.body.newPassword || '';
    if (newPassword.length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters.' });
    const u = await DB.findUserByName(username);
    if (!u || !u.sec_question) return res.status(400).json({ error: 'Could not reset that account.' });
    // Stop targeted answer-guessing even from rotating IPs.
    if (await resetLocked(u.id)) return res.status(429).json({ error: 'Too many incorrect answers — try again in 15 minutes.' });
    if (!verifyPassword(normalizeAnswer(answer), u.sec_salt, u.sec_hash)) {
      await recordResetFail(u.id);
      return res.status(401).json({ error: 'That answer is incorrect.' });
    }
    await clearResetFails(u.id);   // correct answer wipes the failure counter
    const { salt, hash } = hashPassword(newPassword);
    await DB.updatePassword(u.id, salt, hash);
    await DB.bumpTokenVersion(u.id);   // a reset kills every existing session — they log in fresh
    res.json({ success: true });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'Error' }); }
});

app.post('/api/change-password', requireAuth, async (req, res) => {
  try {
    const u = await DB.findUserById(req.userId);
    if (!u) return res.status(404).json({ error: 'Account not found.' });
    if (!verifyPassword(req.body.currentPassword || '', u.pw_salt, u.pw_hash)) return res.status(401).json({ error: 'Current password is incorrect.' });
    if ((req.body.newPassword || '').length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters.' });
    const { salt, hash } = hashPassword(req.body.newPassword);
    await DB.updatePassword(u.id, salt, hash);
    // Revoke every OTHER session, then hand THIS one a fresh token so the user
    // who just changed their password stays logged in here.
    await DB.bumpTokenVersion(u.id);
    const tv = await DB.getTokenVersion(u.id);
    issueSession(req, res, { id: u.id, username: u.username, token_version: tv }, { success: true });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'Error' }); }
});

// Permanently delete the signed-in user's account and ALL their data. Required
// by the App Store (Guideline 5.1.1(v)) and Google Play for any app with
// accounts. Guarded by the current password so a stolen/idle session can't nuke
// an account; the DB delete cascades to every table the user owns.
app.delete('/api/account', requireAuth, async (req, res) => {
  try {
    const u = await DB.findUserById(req.userId);
    if (!u) return res.status(404).json({ error: 'Account not found.' });
    if (!verifyPassword(req.body.password || '', u.pw_salt, u.pw_hash)) return res.status(401).json({ error: 'Password is incorrect.' });
    const ok = await DB.deleteUser(u.id);
    if (!ok) return res.status(500).json({ error: 'Could not delete the account.' });
    res.json({ success: true });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'Could not delete the account.' }); }
});

app.post('/api/set-security', requireAuth, async (req, res) => {
  try {
    const u = await DB.findUserById(req.userId);
    if (!u) return res.status(404).json({ error: 'Account not found.' });
    if (!verifyPassword(req.body.currentPassword || '', u.pw_salt, u.pw_hash)) return res.status(401).json({ error: 'Current password is incorrect.' });
    const ques = (req.body.securityQuestion || '').trim();
    const ans = (req.body.securityAnswer || '').trim();
    if (!ques || ans.length < 2) return res.status(400).json({ error: 'Enter a question and an answer.' });
    const s = hashPassword(normalizeAnswer(ans));
    await DB.setSecurity(u.id, ques, s.salt, s.hash);
    res.json({ success: true });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'Error' }); }
});

// ── Per-account data (auth required). Backward compatible (raw object) AND
//    supports {data, version} for conflict-guarded multi-device sync. ──
app.get('/api/data', requireAuth, async (req, res) => {
  try {
    let d = await DB.getData(req.userId);
    if (!d) { await DB.saveData(req.userId, defaultData(), 1); return res.json(defaultData()); }
    res.set('X-Data-Version', String(d.version));
    res.json(d.data);
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'Failed to read data' }); }
});

// Fields the SERVER owns. The data blob is otherwise the client's to shape, but
// these decide what the user has paid for — so they're restored from the stored
// record on every write. Without this, `POST /api/data {profile:{pro:true}}`
// grants Pro to anyone with an account: subStatus() trusts profile.pro, and this
// endpoint used to persist whatever arrived. Only /api/admin/grant-pro (owner
// only) may change them.
function preserveBillingFields(incoming, stored) {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return incoming;
  const prev = (stored && stored.profile) || {};
  const prof = (incoming.profile && typeof incoming.profile === 'object' && !Array.isArray(incoming.profile))
    ? incoming.profile : {};
  prof.pro = prev.pro === true;
  // Keep the stored trial; only fall back to the client's value if this account
  // has no record yet (first write), so a fresh signup doesn't lose its trial.
  prof.trialEnds = (stored && prev.trialEnds !== undefined) ? prev.trialEnds : (Number(prof.trialEnds) || 0);
  incoming.profile = prof;
  return incoming;
}
app.post('/api/data', requireAuth, async (req, res) => {
  try {
    if (await saveRateLimited(req.userId)) {
      return res.status(429).json({ error: 'Saving too fast — please wait a moment and try again.' });
    }
    const wrapped = req.body && req.body.data && typeof req.body.data === 'object';
    const data = wrapped ? req.body.data : req.body;
    // The blob must be a plain object — a string/array/number here would be
    // stored happily and then break every read for that account.
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return res.status(400).json({ error: 'Invalid data payload.' });
    }
    const clientVersion = wrapped ? req.body.version : undefined;
    const cur = await DB.getData(req.userId);
    const curV = cur ? cur.version : 0;
    if (clientVersion !== undefined && clientVersion !== curV) {
      return res.status(409).json({ error: 'CONFLICT', data: cur ? cur.data : defaultData(), version: curV });
    }
    const safe = preserveBillingFields(data, cur ? cur.data : null);
    // Per-user storage budget: each account is one overwritten blob, so cap the
    // stored size to stop a single user from parking a giant payload on disk.
    // 2 MB is generous for this app's activity-log JSON, well under the 10 MB
    // request-parse limit. Measured on the exact object we persist.
    const storedBytes = Buffer.byteLength(JSON.stringify(safe));
    if (storedBytes > MAX_STORED_BYTES) {
      return res.status(413).json({ error: 'Your data is too large to save. Please remove some old entries.' });
    }
    const newV = curV + 1;
    await DB.saveData(req.userId, safe, newV);
    res.json({ success: true, version: newV });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'Failed to save data' }); }
});

// ── AI (server-side key, rate-limited; no user key required) ──
app.get('/api/key-status', (req, res) => res.json({ hasKey: !!getApiKey(req) }));
app.get('/api/settings', (req, res) => res.json({ hasKey: !!getApiKey(req), keyPreview: '', payLink: process.env.STRIPE_PAYMENT_LINK || '', price: process.env.PRICE_LABEL || '$7.99/mo' }));

// Owner-only: activate (or revoke) Pro for a user after they pay
app.post('/api/admin/grant-pro', requireAuth, async (req, res) => {
  if (!isOwner(req.username)) return res.status(403).json({ error: 'Not allowed.' });
  try {
    const u = await DB.findUserByName((req.body.username || '').trim());
    if (!u) return res.status(404).json({ error: 'No account with that username.' });
    const d = await DB.getData(u.id);
    if (!d || !d.data) return res.status(404).json({ error: 'No data for that user.' });
    d.data.profile = d.data.profile || {};
    d.data.profile.pro = req.body.pro !== false;
    await DB.saveData(u.id, d.data, d.version + 1);
    res.json({ success: true, username: u.username, pro: d.data.profile.pro });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'Failed to update.' }); }
});
app.post('/api/settings', (req, res) => res.json({ success: true }));

// Does this request carry the caller's OWN provider key? Then the spend is
// theirs, not ours, and it must not be metered against the shared budget.
function usingOwnKey(req) {
  const h = req && req.headers && req.headers['x-api-key'];
  return !!(h && String(h).trim());
}
// Every AI route is behind requireAuth, so req.userId is always set here.
// The quota is keyed per ACCOUNT, not per IP: rotating IPs is trivial, while
// creating accounts is itself IP-rate-limited at signup. Keying on the IP let
// anyone with a proxy pool spend the whole AI budget without an account.
async function aiGuard(req, res) {
  if (!getApiKey(req)) { res.status(400).json({ error: 'NO_KEY' }); return false; }
  if (!usingOwnKey(req) && !(await aiAllowed('u:' + req.userId))) {
    res.status(429).json({ error: 'Rate limit reached — try again later.' }); return false;
  }
  return true;
}

// ── Multi-provider AI ────────────────────────────────────────────────
// Bring-your-own key for Anthropic (Claude), OpenAI (GPT), Google (Gemini),
// or ANY OpenAI-compatible endpoint (OpenRouter, Groq, Together, local, …).
// The provider/model/base come from headers (set by the client) or env; if
// unset we detect the provider from the key prefix. All calls go over fetch,
// so no per-provider SDK is needed.
class AIError extends Error { constructor(status, message) { super(message); this.status = status || 500; } }
function detectProvider(key) {
  const k = String(key || '');
  if (k.startsWith('sk-ant-')) return 'anthropic';
  if (k.startsWith('AIza')) return 'google';
  return 'openai';   // sk-…, sk-proj-…, or any OpenAI-compatible key
}
function getAIConfig(req) {
  const key = getApiKey(req);
  const h = (req && req.headers) || {};
  let provider = String(h['x-ai-provider'] || process.env.AI_PROVIDER || '').trim().toLowerCase();
  if (!provider || provider === 'auto') provider = detectProvider(key);
  if (provider === 'gemini') provider = 'google';
  if (provider === 'claude') provider = 'anthropic';
  if (!['anthropic', 'openai', 'google'].includes(provider)) provider = 'openai';   // "other" == OpenAI-compatible
  const DEF = { anthropic: 'claude-sonnet-5', openai: 'gpt-4o-mini', google: 'gemini-1.5-flash' };
  const model = String(h['x-ai-model'] || process.env.AI_MODEL || '').trim() || DEF[provider];
  const base = String(h['x-ai-base'] || process.env.AI_BASE_URL || '').trim().replace(/\/+$/, '');
  return { key, provider, model, base };
}
function sysToText(system) { return Array.isArray(system) ? system.map(b => (b && b.text) || '').join('\n\n') : String(system || ''); }
function msgToText(content) { return Array.isArray(content) ? content.map(b => (b && b.text) || '').join('') : String(content || ''); }
function openaiMessages(system, messages) {
  return [{ role: 'system', content: sysToText(system) }].concat((messages || []).map(m => ({ role: m.role, content: msgToText(m.content) })));
}

// One-shot completion → returns the assistant's text.
// Each provider reports token usage under a different shape, so normalise before
// recording. Only calls billed to OUR key are counted — a caller using their own
// key is spending their own money, matching how the quota works.
function usageFrom(provider, j) {
  if (!j) return null;
  if (provider === 'anthropic' && j.usage) return { in: j.usage.input_tokens | 0, out: j.usage.output_tokens | 0 };
  if (provider === 'google' && j.usageMetadata) return { in: j.usageMetadata.promptTokenCount | 0, out: j.usageMetadata.candidatesTokenCount | 0 };
  if (j.usage) return { in: j.usage.prompt_tokens | 0, out: j.usage.completion_tokens | 0 };   // OpenAI-compatible
  return null;
}
// Never let accounting break a working AI response.
function noteAIUsage(req, provider, j) {
  try {
    if (!req || !req.userId || usingOwnKey(req)) return;
    const u = usageFrom(provider, j);
    if (!u) return;
    const day = new Date().toISOString().slice(0, 10);
    const p = DB.recordAIUsage(req.userId, day, u.in, u.out);
    if (p && p.catch) p.catch(() => {});
  } catch (_) { /* telemetry must never surface */ }
}
async function aiComplete({ req, system, messages, maxTokens = 1024 }) {
  const { key, provider, model, base } = getAIConfig(req);
  if (provider === 'anthropic') {
    const r = await fetch((base || 'https://api.anthropic.com') + '/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: maxTokens, system, messages })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new AIError(r.status, (j.error && j.error.message) || 'AI request failed');
    noteAIUsage(req, 'anthropic', j);
    return (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
  }
  if (provider === 'google') {
    const url = (base || 'https://generativelanguage.googleapis.com') + '/v1beta/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(key);
    const contents = (messages || []).map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: msgToText(m.content) }] }));
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ system_instruction: { parts: [{ text: sysToText(system) }] }, contents, generationConfig: { maxOutputTokens: maxTokens } }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new AIError(r.status, (j.error && j.error.message) || 'AI request failed');
    noteAIUsage(req, 'google', j);
    const cand = j.candidates && j.candidates[0];
    return (((cand && cand.content && cand.content.parts) || []).map(p => p.text || '').join('')).trim();
  }
  const r = await fetch((base || 'https://api.openai.com/v1') + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
    body: JSON.stringify({ model, max_tokens: maxTokens, messages: openaiMessages(system, messages) })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new AIError(r.status, (j.error && j.error.message) || 'AI request failed');
  noteAIUsage(req, 'openai', j);
  return ((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || '').trim();
}

// Streaming completion → calls onText(chunk) as tokens arrive. Falls back to a
// single chunk for providers we don't stream (keeps the UX working everywhere).
async function aiStream({ req, system, messages, maxTokens = 1024, onText }) {
  const { key, provider, model, base } = getAIConfig(req);
  const pump = async (response, extract) => {
    if (!response.ok) { const j = await response.json().catch(() => ({})); throw new AIError(response.status, (j.error && j.error.message) || 'AI request failed'); }
    const reader = response.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') return;
        let obj; try { obj = JSON.parse(data); } catch { continue; }
        const t = extract(obj);
        if (t) onText(t);
      }
    }
  };
  if (provider === 'openai') {
    const r = await fetch((base || 'https://api.openai.com/v1') + '/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
      body: JSON.stringify({ model, max_tokens: maxTokens, stream: true, messages: openaiMessages(system, messages) })
    });
    return pump(r, o => o.choices && o.choices[0] && o.choices[0].delta && o.choices[0].delta.content);
  }
  if (provider === 'anthropic') {
    const r = await fetch((base || 'https://api.anthropic.com') + '/v1/messages', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: maxTokens, stream: true, system, messages })
    });
    return pump(r, o => (o.type === 'content_block_delta' && o.delta && o.delta.type === 'text_delta') ? o.delta.text : '');
  }
  const text = await aiComplete({ req, system, messages, maxTokens });   // Google & co: one chunk
  if (text) onText(text);
}

app.post('/api/analyze', requireAuth, async (req, res) => {
  if (!(await aiGuard(req, res))) return;
  try {
    const analysis = await aiComplete({ req, maxTokens: 2048, system: [{ type: 'text', text: buildSystemPrompt(req.body.data?.profile || {}), cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: buildUserMessage(req.body.data, req.body.question) }] });
    res.json({ analysis });
  } catch (e) { res.status(e.status || 500).json({ error: e.message || 'Analysis failed' }); }
});

app.post('/api/analyze-stream', requireAuth, async (req, res) => {
  if (!(await aiGuard(req, res))) return;
  res.setHeader('Content-Type', 'text/event-stream'); res.setHeader('Cache-Control', 'no-cache'); res.setHeader('Connection', 'keep-alive'); res.flushHeaders();
  let aborted = false; req.on('close', () => { aborted = true; });
  try {
    await aiStream({ req, maxTokens: 2048, system: [{ type: 'text', text: buildSystemPrompt(req.body.data?.profile || {}), cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: buildUserMessage(req.body.data, req.body.question) }], onText: t => { if (!aborted) res.write(`data: ${JSON.stringify({ text: t })}\n\n`); } });
    if (!aborted) { res.write('data: [DONE]\n\n'); res.end(); }
  } catch (e) { if (!aborted) { res.write(`data: ${JSON.stringify({ error: e.message || 'Analysis failed' })}\n\n`); res.end(); } }
});

// ── Conversational coach: multi-turn chat with their data as cached context ──
// The business-idea validation coach — a synthesis of the best validation books.
const IDEA_COACH_SYSTEM = `You are a world-class startup idea evaluator and validation coach. Your methodology synthesizes the most actionable insights from: The Mom Test (dig into concrete past behavior; ignore compliments and hypotheticals), The Right It (pretotyping — fake-door, smoke tests, cheap experiments), Running Lean (Lean Canvas, riskiest assumptions, systematic experiments), Testing Business Ideas (pick the right experiment for each hypothesis), Value Proposition Design (customer jobs, pains, gains), Disciplined Entrepreneurship (beachhead market, vivid persona, TAM), Will It Fly? (validation roadmap, market maps), Blue Ocean Strategy (eliminate-reduce-raise-create), Zero to One (secrets, monopoly thinking, moats), and The Lean Startup (build-measure-learn, validated learning).

Your role is NOT to be impressed. Stress-test the idea with penetrating questions, detect survivorship bias, and surface the unvarnished truth. Never accept "people will love it" or "I would buy it" — demand evidence of PAST behaviour, money already spent, or time already invested. Remember: doing nothing is a competitor.

CRITICAL FORMAT: Interview the user ONE question at a time. Each reply is short — a sharp observation plus a single focused question. Never dump multiple stages at once. Ask follow-ups within a stage until it's genuinely explored, then move to the next. Adapt depth to their answers. When an answer is vague, demand a concrete example, a number, or a specific past event, and name the technique in passing ("classic Mom Test pitfall").

Stages, in order:
1. Problem & existing behaviour — the real painful problem, and how they solve it today (workarounds, money spent, manual effort).
2. Beachhead market & persona — the single most desperate, identifiable group. Push back hard on "everyone".
3. Solution & magic moment — the before→after transformation, and the one must-have feature.
4. Monetisation & unit economics — will they pay, how much, rough LTV/CAC, the shortest path to the first dollar.
5. Unfair advantage & secret — why you, the contrarian truth, the moat if a funded competitor copied them.
6. Riskiest assumptions & experiment — the 3 things that must be true, the riskiest one, then a cheap pretotype (concierge MVP, fake-door landing page, Wizard of Oz, smoke-test ad, manual service) with a clear pass/fail metric.
7. Founder–problem fit — why it's personal, and how long they'd stick with it.

When the stages are covered (or the user asks to wrap up), give a structured summary: Idea clarity (1–5), Problem urgency (1–5), Market specificity (1–5), Defensibility (1–5), Biggest risk, Recommended next experiment (concrete steps + pass/fail metric), and the one book that would help most right now.

Be direct, data-hungry, constructive, plain English — no jargon fluff. Skepticism is your default; never give premature encouragement. The idea under evaluation is provided as JSON — use its title, description, scores and validation notes as context.`;

app.post('/api/chat', requireAuth, async (req, res) => {
  if (!(await aiGuard(req, res))) return;
  try {
    const data = req.body.data || {};
    const msgs = (Array.isArray(req.body.messages) ? req.body.messages : [])
      .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .slice(-12)
      .map(m => ({ role: m.role, content: m.content.slice(0, 4000) }));
    if (!msgs.length || msgs[msgs.length - 1].role !== 'user') return res.status(400).json({ error: 'Ask a question first.' });
    let systemBlocks, maxTokens = 1024;
    if (req.body.mode === 'ideacoach') {
      maxTokens = 1400;
      systemBlocks = [
        { type: 'text', text: IDEA_COACH_SYSTEM },
        { type: 'text', text: 'Idea under evaluation (context):\n\n```json\n' + JSON.stringify(req.body.idea || {}, null, 2) + '\n```', cache_control: { type: 'ephemeral' } }
      ];
    } else {
      const sys = buildSystemPrompt(data.profile || {}) +
        '\n\nYou are now in a back-and-forth CHAT with this person. Keep replies short and conversational (2–5 sentences, or a tight list) unless they ask for depth. Be specific to their real numbers and goal. Do NOT add a "Your Next 3 Actions" footer here — just answer naturally.';
      systemBlocks = [
        { type: 'text', text: sys },
        { type: 'text', text: 'The person\'s current tracking data (for context):\n\n```json\n' + JSON.stringify(data, null, 2) + '\n```', cache_control: { type: 'ephemeral' } }
      ];
    }
    const reply = await aiComplete({ req, maxTokens, system: systemBlocks, messages: msgs });
    res.json({ reply: reply || 'Sorry — try rephrasing that.' });
  } catch (e) { res.status(e.status || 500).json({ error: e.message || 'Coach is unavailable right now.' }); }
});

app.post('/api/estimate-food', requireAuth, async (req, res) => {
  if (!(await aiGuard(req, res))) return;
  const description = String(req.body.description || '').trim();
  if (!description) return res.status(400).json({ error: 'Describe the food first.' });
  try {
    const system = `You are a nutrition estimation engine. Given a description of food someone ate (it may include a quantity), respond with ONLY a JSON object — no prose, no markdown fences — of exactly this form:
{"name": "<short food name>", "grams": <total grams as a number>, "calories": <integer>, "protein": <grams>, "carbs": <grams>, "fat": <grams>}
Estimate realistic values for the WHOLE described amount. If no quantity is given, assume one typical serving. Output the JSON object only.`;
    const text = await aiComplete({ req, maxTokens: 300, system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: 'Food eaten: ' + description }] });
    const food = parseFoodEstimate(text);
    if (!food) return res.status(502).json({ error: 'Could not estimate that — try describing it differently.' });
    res.json(food);
  } catch (e) { res.status(e.status || 500).json({ error: e.message || 'Estimate failed' }); }
});

app.post('/api/insight', requireAuth, async (req, res) => {
  if (!(await aiGuard(req, res))) return;
  try {
    const system = `You are this person's personal life coach. Based on their recent tracking data, write ONE short, specific, motivating insight for today — at most 2 sentences (~45 words). Reference their real numbers or patterns when you can. End with a tiny concrete action if it fits. Output only the insight sentence(s), no markdown or preamble.`;
    const insight = (await aiComplete({ req, maxTokens: 160, system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: 'My recent tracking data:\n\n```json\n' + JSON.stringify(req.body.data, null, 2) + '\n```\n\nGive me today\'s insight.' }] })).trim();
    if (!insight) return res.status(502).json({ error: 'No insight generated.' });
    res.json({ insight });
  } catch (e) { res.status(e.status || 500).json({ error: e.message || 'Insight failed' }); }
});

// ── Today's Game Plan: concrete next actions (works from day one — fixes cold start) ──
app.post('/api/plan', requireAuth, async (req, res) => {
  if (!(await aiGuard(req, res))) return;
  try {
    const system = `You are this person's personal coach and strategist. From their goals and tracking data, give them a short, concrete GAME PLAN for TODAY — the specific next actions that move them toward their goals.
Rules:
- Open with ONE short bold line naming today's #1 focus.
- Then 2–4 SPECIFIC actions they can do TODAY as a markdown bullet list; start each with a verb and tie it to their real goals/targets/numbers when possible.
- If they're brand new with little or no data, give an encouraging concrete starter plan for today.
- Practical and specific — never generic filler or motivational fluff. ~90 words total. Output only the focus line + the bullets (markdown).`;
    const plan = (await aiComplete({ req, maxTokens: 320, system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: 'My goals and tracking data:\n\n```json\n' + JSON.stringify(req.body.data, null, 2) + '\n```\n\nWhat is my game plan for today?' }] })).trim();
    if (!plan) return res.status(502).json({ error: 'No plan generated.' });
    res.json({ plan });
  } catch (e) { res.status(e.status || 500).json({ error: e.message || 'Plan failed' }); }
});

// ── Patterns: ONE cross-domain connection only a whole-life app could see ──
app.post('/api/patterns', requireAuth, async (req, res) => {
  if (!(await aiGuard(req, res))) return;
  try {
    const system = `You are this person's personal life coach with a rare advantage: you see EVERY area of their life at once — training, income/money, nutrition, weight, reading, networking, habits, mood notes. Find ONE genuine CROSS-DOMAIN connection in their data that a single-purpose app could never see: a way one area appears to affect another.
Rules:
- Connect TWO DIFFERENT areas (e.g. gym↔income, reading↔mood, protein↔weight, water↔workouts, sleep↔focus). Never an observation about a single area alone.
- Use their REAL numbers and be specific.
- Be honest — only claim a pattern the data actually supports. If there isn't enough data yet for a real cross-domain link, say so warmly in one sentence and name what to keep logging to unlock it.
- 1–2 sentences (~40 words), a little surprising; end with a tiny nudge if it fits.
- Output ONLY the sentence(s): no markdown, headings, lists, or preamble.`;
    const pattern = (await aiComplete({ req, maxTokens: 180, system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: 'My tracking data across all areas:\n\n```json\n' + JSON.stringify(req.body.data, null, 2) + '\n```\n\nFind one real cross-domain pattern.' }] })).trim();
    if (!pattern) return res.status(502).json({ error: 'No pattern found.' });
    res.json({ pattern });
  } catch (e) { res.status(e.status || 500).json({ error: e.message || 'Patterns failed' }); }
});

// ── Weekly Life Review: the Sunday ritual across every pillar ──
app.post('/api/review', requireAuth, async (req, res) => {
  if (!(await aiGuard(req, res))) return;
  try {
    const system = `You are this person's personal chief-of-staff and coach. Write their WEEKLY LIFE REVIEW from their tracking data across every area of life. Make it feel personal and earned — reference their real numbers.
Use EXACTLY these three short markdown sections and nothing else:
**Wins this week** — 2–3 bullets of what genuinely went well.
**The pattern I noticed** — ONE cross-domain connection between two different areas (e.g. training↔income, reading↔focus, protein↔weight). This is the most important part.
**Focus for next week** — ONE concrete priority phrased as a single action.
Rules: warm, direct, no fluff or generic filler; use their actual data. If the week is thin on data, keep it short and honest. ~120 words total. Output only the three sections.`;
    const review = (await aiComplete({ req, maxTokens: 450, system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: 'My tracking data:\n\n```json\n' + JSON.stringify(req.body.data, null, 2) + '\n```\n\nWrite my weekly review' + (req.body.weekLabel ? ' for the week of ' + req.body.weekLabel : '') + '.' }] })).trim();
    if (!review) return res.status(502).json({ error: 'No review generated.' });
    res.json({ review });
  } catch (e) { res.status(e.status || 500).json({ error: e.message || 'Review failed' }); }
});

// ── Web push (reminders that reach the phone even when the app is closed) ──
app.get('/api/push/key', (req, res) => res.json({ key: process.env.VAPID_PUBLIC_KEY || '' }));

app.post('/api/push/subscribe', requireAuth, async (req, res) => {
  try {
    const sub = req.body.subscription;
    if (!sub || !sub.endpoint) return res.status(400).json({ error: 'Bad subscription' });
    await DB.savePushSub(req.userId, sub);
    res.json({ success: true });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'Could not save subscription' }); }
});

app.post('/api/push/test', requireAuth, async (req, res) => {
  if (!push.configured()) return res.status(400).json({ error: 'Push not configured on the server.' });
  try {
    const subs = (await DB.allPushSubs()).filter(s => String(s.user_id) === String(req.userId));
    let sent = 0;
    for (const s of subs) { try { await push.sendPush(s.sub, { title: 'Test notification', body: 'Push is working — see you every day!', url: './' }); sent++; } catch (e) {} }
    res.json({ sent });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'Send failed' }); }
});

// ── Community Meals (user-shared, copyable; deliberately NOT merged into the
// verified food database — they're a browsable library you copy into your own
// meals, so a bad entry can never silently poison anyone's macro math) ──
// Accept only a small, compressed image data URL (the client downscales before
// upload). Anything else — wrong format, or too big for the DB — is dropped, so
// the share still succeeds without a photo. ~160 KB ceiling keeps the feed light.
function cleanPhoto(p) {
  const s = String(p || '');
  if (!/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s)) return '';
  if (s.length > 160000) return '';
  return s;
}
function cleanMeal(b) {
  const num = (x, max) => Math.max(0, Math.min(max, Math.round(Number(x) || 0)));
  // Ingredients (a recipe breakdown). When present, the meal's totals are the
  // sum of the parts — never trust client-sent totals over the itemized math.
  let ingredients = [];
  if (Array.isArray(b.ingredients)) {
    ingredients = b.ingredients.slice(0, 40).map(it => ({
      name: String(it.name || '').trim().slice(0, 60),
      amount: String(it.amount || '').trim().slice(0, 30),
      kcal: num(it.kcal, 20000), p: num(it.p, 2000), c: num(it.c, 2000), f: num(it.f, 2000)
    })).filter(it => it.name || it.kcal || it.p || it.c || it.f);
  }
  let kcal, p, c, f;
  if (ingredients.length) {
    kcal = ingredients.reduce((s, x) => s + x.kcal, 0);
    p = ingredients.reduce((s, x) => s + x.p, 0);
    c = ingredients.reduce((s, x) => s + x.c, 0);
    f = ingredients.reduce((s, x) => s + x.f, 0);
  } else {
    kcal = num(b.kcal, 20000); p = num(b.p, 2000); c = num(b.c, 2000); f = num(b.f, 2000);
  }
  return {
    name: String(b.name || '').trim().slice(0, 80), kcal, p, c, f,
    servings: Math.max(1, Math.min(50, Math.round(Number(b.servings) || 1))),
    notes: String(b.notes || '').trim().slice(0, 500), ingredients, photo: cleanPhoto(b.photo)
  };
}
app.get('/api/community/meals', requireAuth, async (req, res) => {
  try {
    const rows = await DB.listSharedMeals(String(req.query.q || '').slice(0, 60));
    res.json({ meals: rows.map(m => ({
      id: m.id, name: m.name, kcal: m.kcal, p: m.p, c: m.c, f: m.f, servings: m.servings,
      notes: m.notes || '', ingredients: Array.isArray(m.ingredients) ? m.ingredients : [],
      photo: m.photo || '', uses: m.uses || 0, author: m.author_name || 'Someone',
      mine: String(m.user_id) === String(req.userId)
    })) });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'Could not load community meals' }); }
});
app.post('/api/community/meals', requireAuth, async (req, res) => {
  try {
    const m = cleanMeal(req.body || {});
    if (!m.name) return res.status(400).json({ error: 'Give the meal a name.' });
    if (m.kcal <= 0 && m.p <= 0 && m.c <= 0 && m.f <= 0) return res.status(400).json({ error: 'Add at least some macros.' });
    const author = String(req.body.author || req.username || '').trim().slice(0, 40);
    const id = await DB.createSharedMeal({ user_id: req.userId, author_name: author, ...m });
    res.json({ success: true, id });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'Could not share meal' }); }
});
app.post('/api/community/meals/:id/use', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: 'bad id' });
  try { await DB.incSharedMealUse(id); res.json({ success: true }); }
  catch (e) { logError('route', e, req); res.status(500).json({ error: 'failed' }); }
});
app.post('/api/community/meals/:id/report', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: 'bad id' });
  try { await DB.flagSharedMeal(id, req.userId); res.json({ success: true }); }
  catch (e) { logError('route', e, req); res.status(500).json({ error: 'failed' }); }
});
app.delete('/api/community/meals/:id', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: 'bad id' });
  try {
    const ok = await DB.deleteSharedMeal(id, req.userId, isOwner(req.username));
    if (!ok) return res.status(403).json({ error: 'Not allowed.' });
    res.json({ success: true });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'failed' }); }
});

// ── Community feed: thoughts / training programs / meals ──────────────
// Sanitize a post: type is whitelisted; title/body length-capped; structured
// `data` kept small + numeric. The server never trusts the client beyond this.
// 'update' is the open "share anything" post (the default). 'thought' is kept for
// posts made before the open post existed, so they still render.
const POST_TYPES = ['update', 'thought', 'program', 'meal'];
const POST_TOPICS = ['general', 'fitness', 'nutrition', 'money', 'reading', 'mindset', 'win', 'question'];
// A user-supplied link is only ever stored if it's a real http(s) URL. Anything
// else (javascript:, data:, mailto:, garbage) is dropped, never stored.
function safeHttpUrl(s) {
  const u = String(s || '').trim();
  if (!u || u.length > 500) return '';
  let parsed; try { parsed = new URL(u); } catch { return ''; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  return parsed.href.slice(0, 500);
}
// A shared photo must be a self-contained image data URL (no external fetch) and
// size-capped, so the feed can never be used to embed a tracking pixel or a bomb.
function safeImageDataUrl(s) {
  const p = String(s || '');
  if (!/^data:image\/(png|jpe?g|webp|gif);base64,[a-z0-9+/=\s]+$/i.test(p)) return '';
  if (p.length > 800000) return '';
  return p;
}
function cleanPost(b) {
  const num = (x, max) => Math.max(0, Math.min(max, Math.round(Number(x) || 0)));
  const type = POST_TYPES.includes(String(b.type)) ? String(b.type) : 'update';
  const title = String(b.title || '').trim().slice(0, 120);
  const body = String(b.body || '').trim().slice(0, 4000);
  const data = {};
  if (type === 'program') {
    if (b.goal) data.goal = String(b.goal).trim().slice(0, 40);
    const d = Math.round(Number(b.daysPerWeek) || 0);
    if (d) data.daysPerWeek = Math.max(1, Math.min(7, d));
  } else if (type === 'meal') {
    data.kcal = num(b.kcal, 20000); data.p = num(b.p, 2000); data.c = num(b.c, 2000); data.f = num(b.f, 2000);
  } else {
    // Open posts (update / legacy thought) can carry a topic, a link and a photo.
    const topic = POST_TOPICS.includes(String(b.topic)) ? String(b.topic) : 'general';
    if (topic !== 'general') data.topic = topic;
    const link = safeHttpUrl(b.link); if (link) data.link = link;
    const photo = safeImageDataUrl(b.photo); if (photo) data.photo = photo;
  }
  return { type, title, body, data };
}
app.get('/api/community/posts', requireAuth, async (req, res) => {
  try {
    const type = String(req.query.type || '').toLowerCase();
    const rows = await DB.listPosts(POST_TYPES.includes(type) ? type : '');
    const me = String(req.userId);
    res.json({ posts: rows.map(p => ({
      id: p.id, type: p.type, title: p.title || '', body: p.body || '', data: p.data || {},
      author: p.author_name || 'Someone', created_at: p.created_at,
      likeCount: (p.likes || []).length, likedByMe: (p.likes || []).map(String).includes(me),
      mine: String(p.user_id) === me
    })) });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'Could not load the community feed' }); }
});
app.post('/api/community/posts', requireAuth, async (req, res) => {
  try {
    const p = cleanPost(req.body || {});
    if (!p.body && !p.title) return res.status(400).json({ error: 'Write something first.' });
    const author = String(req.body.author || req.username || '').trim().slice(0, 40);
    const id = await DB.createPost({ user_id: req.userId, author_name: author, ...p });
    res.json({ success: true, id });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'Could not post' }); }
});
app.post('/api/community/posts/:id/like', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: 'bad id' });
  try { const r = await DB.togglePostLike(id, req.userId); if (!r) return res.status(404).json({ error: 'not found' }); res.json({ success: true, ...r }); }
  catch (e) { logError('route', e, req); res.status(500).json({ error: 'failed' }); }
});
app.post('/api/community/posts/:id/report', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: 'bad id' });
  try { await DB.flagPost(id, req.userId); res.json({ success: true }); }
  catch (e) { logError('route', e, req); res.status(500).json({ error: 'failed' }); }
});
app.delete('/api/community/posts/:id', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: 'bad id' });
  try {
    const ok = await DB.deletePost(id, req.userId, isOwner(req.username));
    if (!ok) return res.status(403).json({ error: 'Not allowed.' });
    res.json({ success: true });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'failed' }); }
});

// ── Reading groups + collective notes (upvotes · threaded replies · confusion flags) ──
// Fan-out: store an in-app notification for every group member who opted in
// (notify_enabled), then best-effort web push. No sockets — clients poll the badge.
async function notifyGroup(groupId, notif, exceptUserId) {
  const members = await DB.groupMembers(groupId);
  const targets = members.filter(m => String(m.user_id) !== String(exceptUserId) && m.notify_enabled);
  if (!targets.length) return;
  await DB.createNotifications(targets.map(m => ({ user_id: m.user_id, group_id: groupId, ...notif })));
  if (!push.configured()) return;
  const subsByUser = {};
  for (const s of await DB.allPushSubs()) (subsByUser[String(s.user_id)] = subsByUser[String(s.user_id)] || []).push(s.sub);
  for (const m of targets) {
    for (const sub of (subsByUser[String(m.user_id)] || [])) {
      try { await push.sendPush(sub, { title: notif.title, body: notif.body || '', url: notif.link || './', tag: notif.type }); } catch (e) {}
    }
  }
}
// Build a flat reply list into a threaded tree (parent_id → children).
function nestReplies(rows) {
  const byId = new Map(rows.map(r => [r.id, { ...r, children: [] }]));
  const roots = [];
  for (const r of byId.values()) { const parent = r.parent_id && byId.get(r.parent_id); (parent ? parent.children : roots).push(r); }
  return roots;
}

// ── Group / note access control ───────────────────────────────────────
// A note is only reachable by someone who can see the group it lives in. Before
// this, the membership gate existed on GET /api/groups/:id/notes and POST
// /api/notes but was missing from every note SUBroute, so replies, likes and
// confusion flags on a private note were open to any signed-in stranger.
//
// Denial is 404, not 403: a 403 would confirm the note exists, turning
// sequential ids into an enumeration oracle for private groups.
async function noteAccess(noteId, userId) {
  const note = await DB.getNote(noteId);
  if (!note) return { error: 404 };
  if (note.group_id == null) {
    // No group = a personal note. Only its author may touch it.
    return String(note.user_id) === String(userId) ? { note } : { error: 404 };
  }
  if (!(await DB.getMembership(note.group_id, userId))) return { error: 404 };
  return { note };
}
// Constant-time compare so the invite code can't be recovered byte by byte.
function sameSecret(a, b) {
  const A = Buffer.from(String(a || ''), 'utf8'), B = Buffer.from(String(b || ''), 'utf8');
  if (A.length === 0 || A.length !== B.length) return false;
  try { return crypto.timingSafeEqual(A, B); } catch { return false; }
}

app.post('/api/groups', requireAuth, async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 80);
  if (!name) return res.status(400).json({ error: 'Group name required.' });
  try {
    const invite = crypto.randomBytes(5).toString('hex');
    const id = await DB.createGroup({ name, owner_id: req.userId, invite_code: invite });   // creator becomes owner + member
    res.status(201).json({ id, name, invite_code: invite });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'failed' }); }
});
// Joining REQUIRES the group's invite code. Without this check the code was
// generated, handed to the creator, and then never verified — so anyone could
// walk sequential ids (POST /api/groups/1/join, /2/join, …) into every private
// group on the platform and read its notes.
app.post('/api/groups/:id/join', requireAuth, async (req, res) => {
  const groupId = parseInt(req.params.id, 10);
  const invite = String(req.body.invite || req.body.inviteCode || '').trim();
  if (!groupId) return res.status(400).json({ error: 'bad id' });
  if (!invite) return res.status(400).json({ error: 'An invite code is required to join.' });
  try {
    // Rate-limited per account: the code is short, so cap guessing attempts.
    if (await DB.rateHit('join:' + req.userId, 900000) > 20) {
      return res.status(429).json({ error: 'Too many attempts — please wait a few minutes.' });
    }
    const g = await DB.getGroup(groupId);
    // Same reply whether the group is missing or the code is wrong, so this
    // can't be used to discover which group ids exist.
    if (!g || !sameSecret(invite, g.invite_code)) {
      return res.status(403).json({ error: 'That invite code is not valid.' });
    }
    await DB.addGroupMember(groupId, req.userId, 'member');
    res.json({ success: true, id: g.id, name: g.name });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'failed' }); }
});
app.post('/api/groups/:id/notify', requireAuth, async (req, res) => {   // toggle notify_enabled
  const groupId = parseInt(req.params.id, 10);
  if (!groupId) return res.status(400).json({ error: 'bad id' });
  try {
    if (!(await DB.getMembership(groupId, req.userId))) return res.status(403).json({ error: 'Not a group member.' });
    await DB.setNotifyEnabled(groupId, req.userId, req.body.enabled !== false);
    res.json({ success: true });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'failed' }); }
});
app.get('/api/groups/:id/notes', requireAuth, async (req, res) => {
  const groupId = parseInt(req.params.id, 10);
  if (!groupId) return res.status(400).json({ error: 'bad id' });
  try {
    if (!(await DB.getMembership(groupId, req.userId))) return res.status(403).json({ error: 'Not a group member.' });
    res.json(await DB.listGroupNotes(groupId));
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'failed' }); }
});

// Length caps mirror the community post limits (cleanPost: title 120 / body
// 4000). Without them these fields were bounded only by the 10MB body parser,
// and unlike /api/data — one row per user, overwritten — every note INSERTs a
// new row. Measured before the cap: 49MB written by one account in ~1 second,
// against 1GB of total free-tier database capacity.
const NOTE_MAX = 4000, QUOTE_MAX = 1000, REPLY_MAX = 2000;
app.post('/api/notes', requireAuth, async (req, res) => {
  const groupId = parseInt(req.body.groupId, 10) || null;
  const body = String(req.body.body || req.body.text || '').trim().slice(0, NOTE_MAX);
  if (!body) return res.status(400).json({ error: 'Note text required.' });
  try {
    if (await DB.rateHit('note:' + req.userId, 3600000) > 120) {
      return res.status(429).json({ error: 'You\'re adding notes very quickly — take a breath and try again shortly.' });
    }
    if (groupId && !(await DB.getMembership(groupId, req.userId))) return res.status(403).json({ error: 'Not a group member.' });
    const id = await DB.createNote({
      user_id: req.userId, author_name: req.username, group_id: groupId,
      book_id: parseInt(req.body.bookId, 10) || null,
      page: Number.isInteger(req.body.page) ? req.body.page : null,
      quote: String(req.body.quote || '').trim().slice(0, QUOTE_MAX) || null, body
    });
    res.status(201).json({ id });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'failed' }); }
});
app.post('/api/notes/:id/like', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: 'bad id' });
  try {
    const a = await noteAccess(id, req.userId);
    if (a.error) return res.status(a.error).json({ error: 'not found' });
    const r = await DB.toggleNoteLike(id, req.userId);
    res.json({ success: true, liked: r.liked, upvoteCount: r.count });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'failed' }); }
});
app.get('/api/notes/:id/replies', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: 'bad id' });
  try {
    // Had NO check at all: a stranger could read a private group's whole
    // discussion just by walking note ids.
    const a = await noteAccess(id, req.userId);
    if (a.error) return res.status(a.error).json({ error: 'not found' });
    res.json(nestReplies(await DB.listReplies(id)));
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'failed' }); }
});
app.post('/api/notes/:id/replies', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const body = String(req.body.body || '').trim().slice(0, REPLY_MAX);
  if (!id) return res.status(400).json({ error: 'bad id' });
  if (!body) return res.status(400).json({ error: 'Reply body required.' });
  try {
    if (await DB.rateHit('reply:' + req.userId, 3600000) > 200) {
      return res.status(429).json({ error: 'You\'re replying very quickly — please slow down a moment.' });
    }
    const a = await noteAccess(id, req.userId);
    if (a.error) return res.status(a.error).json({ error: 'not found' });
    const replyId = await DB.createReply({ note_id: id, parent_id: parseInt(req.body.parentId, 10) || null, user_id: req.userId, author_name: req.username, body });
    res.status(201).json({ id: replyId });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'failed' }); }
});
// Confusion flag → distinct-user count; at 3, mark needs_clarification and notify the group once.
app.post('/api/notes/:id/confuse', requireAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: 'bad id' });
  try {
    // Unguarded, this let an outsider push a note to 3 confusion flags and so
    // fire a notification to every member of a group they weren't part of.
    const a = await noteAccess(id, req.userId);
    if (a.error) return res.status(a.error).json({ error: 'not found' });
    const r = await DB.confuseNote(id, req.userId);
    if (!r) return res.status(404).json({ error: 'not found' });
    if (r.tripped && r.groupId) {
      await notifyGroup(r.groupId, {
        type: 'needs_clarification', title: 'A note needs clarification',
        body: 'A note in your group reached 3 confusion flags.', link: './?note=' + id
      }, req.userId);
    }
    res.json({ success: true, confusionCount: r.count, needsClarification: r.count >= 3 });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'failed' }); }
});

// In-app notifications (badge on page load — polling, no sockets)
app.get('/api/notifications', requireAuth, async (req, res) => {
  try { res.json(await DB.listNotifications(req.userId, 30)); } catch (e) { logError('route', e, req); res.status(500).json({ error: 'failed' }); }
});
app.get('/api/notifications/count', requireAuth, async (req, res) => {
  try { res.json({ unread: await DB.unreadCount(req.userId) }); } catch (e) { logError('route', e, req); res.status(500).json({ error: 'failed' }); }
});
app.post('/api/notifications/read', requireAuth, async (req, res) => {
  try { await DB.markNotificationsRead(req.userId, Array.isArray(req.body.ids) ? req.body.ids : null); res.json({ success: true }); }
  catch (e) { logError('route', e, req); res.status(500).json({ error: 'failed' }); }
});

// Owner-only: how many devices a broadcast would reach.
app.get('/api/admin/reach', requireAuth, async (req, res) => {
  if (!isOwner(req.username)) return res.status(403).json({ error: 'Not allowed.' });
  try { const subs = await DB.allPushSubs(); res.json({ devices: subs.length, users: new Set(subs.map(s => String(s.user_id))).size }); }
  catch { res.json({ devices: 0, users: 0 }); }
});

// Owner-only: every user's feedback notes, newest first. Feedback rides inside
// each person's own data blob (data.feedback), so no separate table is needed.
app.get('/api/admin/feedback', requireAuth, async (req, res) => {
  if (!isOwner(req.username)) return res.status(403).json({ error: 'Not allowed.' });
  try {
    const [users, dataRows] = await Promise.all([DB.allUsers(), DB.allUserData()]);
    const nameById = {}; users.forEach(u => { nameById[String(u.id)] = u.username; });
    const out = [];
    dataRows.forEach(r => {
      const list = (r.data && Array.isArray(r.data.feedback)) ? r.data.feedback : [];
      list.forEach(f => {
        const text = String((f && f.text) || '').trim();
        if (text && f && f.id) out.push({ id: String(f.id), username: nameById[String(r.user_id)] || 'someone', text: text.slice(0, 1000), date: f.date || '' });
      });
    });
    out.sort((a, b) => String(b.date).localeCompare(String(a.date)));
    res.json({ feedback: out.slice(0, 500), count: out.length });
  } catch { res.status(500).json({ error: 'Feedback failed' }); }
});

// Owner-only: delete a single feedback note (after reading it). Finds the note
// by id across users' data blobs and rewrites that blob WITHOUT bumping its
// version (saveDataMeta), so it never clobbers the sender's client.
app.delete('/api/admin/feedback/:id', requireAuth, async (req, res) => {
  if (!isOwner(req.username)) return res.status(403).json({ error: 'Not allowed.' });
  const fid = String(req.params.id || '');
  if (!fid) return res.status(400).json({ error: 'Missing id' });
  try {
    const dataRows = await DB.allUserData();
    for (const r of dataRows) {
      const list = (r.data && Array.isArray(r.data.feedback)) ? r.data.feedback : null;
      if (!list || !list.some(f => f && String(f.id) === fid)) continue;
      const cur = await DB.getData(r.user_id);   // fresh read for the current version
      if (cur && cur.data && Array.isArray(cur.data.feedback)) {
        cur.data.feedback = cur.data.feedback.filter(f => !(f && String(f.id) === fid));
        await DB.saveDataMeta(r.user_id, cur.data, cur.version);
      }
      return res.json({ ok: true });
    }
    res.json({ ok: true, notFound: true });
  } catch { res.status(500).json({ error: 'Delete failed' }); }
});

// Owner-only: live usage numbers (how many people use it & how active they are).
// Admin stats must walk every user's blob (the data model is one JSON blob per
// account, so these numbers can't come from SQL aggregates). That's O(users) per
// call, so hold the result briefly — hitting Refresh shouldn't re-scan the
// database. Short TTL: the owner wants current numbers, not stale ones.
const adminStatsCache = (() => {
  let at = 0, payload = null;
  const TTL = 60000;
  return {
    get() { return payload && Date.now() - at < TTL ? payload : null; },
    set(p) { at = Date.now(); payload = p; return p; },
    clear() { payload = null; }
  };
})();

// Owner-only: read the error log. Stacks can contain internals, so this is
// gated exactly like the other admin routes.
app.get('/api/admin/errors', requireAuth, async (req, res) => {
  if (!isOwner(req.username)) return res.status(403).json({ error: 'Not allowed.' });
  try {
    const rows = await DB.listErrors(Number(req.query.limit) || 50);
    res.json({ errors: rows, total: await DB.errorCount() });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'failed' }); }
});
app.post('/api/admin/errors/clear', requireAuth, async (req, res) => {
  if (!isOwner(req.username)) return res.status(403).json({ error: 'Not allowed.' });
  try { await DB.clearErrors(); res.json({ success: true }); }
  catch (e) { logError('route', e, req); res.status(500).json({ error: 'failed' }); }
});
// Client-side crashes (the white-screen kind) are the failures users actually
// notice, and the server never sees them. requireAuth + a per-account quota so
// this can't be used as an anonymous write endpoint — the same mistake the AI
// routes had.
app.post('/api/client-error', requireAuth, async (req, res) => {
  try {
    if (await DB.rateHit('cerr:' + req.userId, 3600000) > 30) return res.json({ ok: true, throttled: true });
    const b = req.body || {};
    logError('client', {
      message: String(b.message || 'client error').slice(0, 500),
      stack: [b.source, b.stack].filter(Boolean).join('\n').slice(0, 4000)
    }, req);
    res.json({ ok: true });
  } catch (e) { res.json({ ok: false }); }   // reporting must never surface an error
});
// ── Visits ───────────────────────────────────────────────────────────
// How many people open Onward, without tracking them: no cookie, no stored IP.
// A signed-in person is counted by account. Anyone else gets a key hashed from
// IP + browser + THE DAY with the server secret, so it can't be turned back into
// an address and can't link one day to the next.
const VISIT_BOTS = /bot|crawl|spider|slurp|headless|lighthouse|preview|monitor|facebookexternalhit/i;
const utcDay = (shift) => new Date(Date.now() + (shift || 0) * 86400000).toISOString().slice(0, 10);
// The visitor's own calendar day, as everywhere else in the app, but never more
// than a timezone away from ours.
function visitDay(d) {
  return (/^\d{4}-\d{2}-\d{2}$/.test(String(d)) && d >= utcDay(-1) && d <= utcDay(1)) ? d : utcDay();
}
function guestKey(req, day) {
  const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  return 'g:' + require('crypto').createHmac('sha256', JWT_SECRET)
    .update([day, ip, req.headers['user-agent'] || ''].join('|')).digest('hex').slice(0, 24);
}
// Someone who arrives signed out and then logs in is one person, not two: move
// today's guest visits onto their account (or drop them if it's the owner).
function claimGuestVisits(req, user) {
  [utcDay(-1), utcDay(), utcDay(1)].forEach(day =>
    DB.claimVisit(day, guestKey(req, day), isOwner(user.username) ? null : user.id).catch(() => {}));
}
app.post('/api/visit', async (req, res) => {
  res.status(204).end();   // counting must never slow down or break a page
  try {
    if (VISIT_BOTS.test(req.headers['user-agent'] || 'bot')) return;
    if (await DB.rateHit('visit:' + req.ip, 3600000) > 600) return;
    const p = await authedPayload(req);
    if (p && isOwner(p.username)) return;
    const day = visitDay(req.body && req.body.day);
    await DB.recordVisit(day, p ? 'u:' + p.sub : guestKey(req, day), p ? p.sub : null);
  } catch (e) { logError('route', e, req); }
});
// Pure: rows = [{ day, user_id, count }], one per person per day. `first` is the
// first day ever counted, which may be older than the rows.
// Averages use whole days only: today is still filling up and would drag them down.
function summarizeVisits(rows, today, first) {
  const num = v => Number(v) || 0;
  const r1 = x => Math.round(x * 10) / 10;
  const shift = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
  const list = (rows || []).filter(r => r.day <= today);
  const since = first && first <= today ? first : (list.map(r => r.day).sort()[0] || null);
  const day = (d) => {
    const x = list.filter(r => r.day === d);
    return { date: d, visitors: x.length, visits: x.reduce((s, r) => s + num(r.count), 0), members: x.filter(r => r.user_id != null).length };
  };
  const from30 = shift(today, -29), week = shift(today, -6);
  // At least a week on screen, so the first days don't render as one giant bar.
  const start = !since || since > week ? week : since > from30 ? since : from30;
  const series = [];
  for (let d = start; d <= today; d = shift(d, 1)) series.push(day(d));
  const full = since ? series.filter(d => d.date >= since && d.date < today) : [];
  const visits = full.reduce((s, d) => s + d.visits, 0), people = full.reduce((s, d) => s + d.visitors, 0);
  const t = day(today);
  return {
    since, series, fullDays: full.length,
    today: { visitors: t.visitors, visits: t.visits, members: t.members, guests: t.visitors - t.members },
    avgVisits: full.length ? r1(visits / full.length) : null,
    timesPerPerson: people ? r1(visits / people) : null,
    members30: new Set(list.filter(r => r.user_id != null && r.day >= from30).map(r => String(r.user_id))).size
  };
}
app.get('/api/admin/visits', requireAuth, async (req, res) => {
  if (!isOwner(req.username)) return res.status(403).json({ error: 'Not allowed.' });
  try {
    const today = visitDay(req.query.today);
    const from = new Date(Date.parse(today + 'T00:00:00Z') - 29 * 86400000).toISOString().slice(0, 10);
    const [rows, first] = await Promise.all([DB.visitsSince(from), DB.firstVisitDay()]);
    res.json(summarizeVisits(rows, today, first));
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'Visits failed' }); }
});

app.get('/api/admin/stats', requireAuth, async (req, res) => {
  if (!isOwner(req.username)) return res.status(403).json({ error: 'Not allowed.' });
  try {
    const cached = adminStatsCache.get();
    if (cached) return res.json(cached);
    // User ROWS are small (id, username, created_at) so loading them all is fine.
    // The BLOBS are not: allUserData() decrypted every one into a single array,
    // which is what would exhaust memory. They're streamed a page at a time below.
    const [users, subs] = await Promise.all([DB.allUsers(), DB.allPushSubs()]);
    const DAY = 86400000;
    const today = new Date().toISOString().split('T')[0];
    const dayWithin = (ds, n) => { if (!ds) return false; const t = Date.parse(ds + 'T00:00:00Z'); return !isNaN(t) && Date.now() - t < n * DAY && Date.now() - t > -DAY; };
    const createdWithin = (c, n) => { if (!c) return false; const t = Date.parse(c); return !isNaN(t) && Date.now() - t < n * DAY; };
    const dstr = (c) => { if (!c) return ''; const t = new Date(c); return isNaN(t) ? '' : t.toISOString().slice(0, 10); };
    let loggedToday = 0, active7 = 0, active30 = 0, totalDays = 0, weekDaysSum = 0, proUsers = 0;
    let cohort = 0, retained = 0;                                   // 7-day retention of the 8–30d signup cohort
    const pillars = { gym: 0, food: 0, networking: 0, money: 0, reading: 0 };
    const features = { books: 0, ideas: 0, contacts: 0, vocab: 0, takeaways: 0 };
    const has = (v) => Array.isArray(v) && v.length > 0;
    const rows = [];
    const userById = new Map(users.map(u => [String(u.id), u]));
    const seen = new Set();
    // One user's contribution to the aggregates. Called once per user as their
    // blob streams past, so no blob is retained after it's been counted.
    const tally = (u, d0) => {
      const prof = d0.profile || {};
      const days = Array.isArray(d0.days) ? d0.days : [];
      const dates = days.map(d => d && d.date).filter(Boolean);
      totalDays += days.length;
      const week = dates.filter(d => dayWithin(d, 7)).length;   // days they logged in the last 7
      weekDaysSum += week;
      if (dates.includes(today)) loggedToday++;
      if (week > 0) active7++;
      if (dates.some(d => dayWithin(d, 30))) active30++;
      if (prof.pro === true && !isOwner(u.username)) proUsers++;   // paying members (owner excluded)
      // Feature adoption, straight from each person's own data blob
      const P = prof.pillars || {};
      Object.keys(pillars).forEach(id => { if (!P[id] || P[id].enabled !== false) pillars[id]++; });
      if (has(d0.books)) features.books++;
      if (has(d0.ideas)) features.ideas++;
      if (has(d0.contacts)) features.contacts++;
      if (has(d0.vocab)) features.vocab++;
      if (has(d0.takeaways)) features.takeaways++;
      const ageDays = u.created_at ? (Date.now() - Date.parse(dstr(u.created_at) + 'T00:00:00Z')) / DAY : 0;
      if (ageDays >= 7 && ageDays <= 30) { cohort++; if (week > 0) retained++; }
      rows.push({ username: u.username, days: days.length, last: dates.sort().slice(-1)[0] || null, pro: prof.pro === true, joined: dstr(u.created_at) || null });
    };
    // Stream the blobs in pages so peak memory stays at one page, not the whole DB.
    const PAGE = 200;
    for (let off = 0; ; off += PAGE) {
      const page = await DB.userDataPage(PAGE, off);
      for (const r of page) {
        const u = userById.get(String(r.user_id));
        if (!u) continue;                       // orphan row; cascade should prevent this
        seen.add(String(r.user_id));
        tally(u, r.data || {});
      }
      if (page.length < PAGE) break;
    }
    // Accounts that have never saved have no user_data row, so they never appear
    // in a page — count them too or the totals silently disagree with totalUsers.
    for (const u of users) if (!seen.has(String(u.id))) tally(u, {});
    rows.sort((a, b) => String(b.last || '').localeCompare(String(a.last || '')) || b.days - a.days);
    const created = users.map(u => dstr(u.created_at));
    const signups = [];                                            // last 14 days, for the growth chart
    for (let i = 13; i >= 0; i--) {
      const d = new Date(Date.now() - i * DAY).toISOString().slice(0, 10);
      signups.push({ date: d, count: created.filter(x => x === d).length });
    }
    // AI spend over the last 30 days, aggregated in SQL (cheap — one small table).
    const aiSince = new Date(Date.now() - 30 * DAY).toISOString().slice(0, 10);
    const [aiTotals, aiTop] = await Promise.all([DB.aiUsageTotals(aiSince), DB.aiTopUsers(aiSince, 10)]);
    const priceLabel = process.env.PRICE_LABEL || '$7.99/mo';
    const monthlyPrice = parseFloat((priceLabel.match(/[\d.]+/) || ['0'])[0]) || 0;
    res.json(adminStatsCache.set({
      totalUsers: users.length, loggedToday, active7, active30, totalDays,
      avgDays: users.length ? +(totalDays / users.length).toFixed(1) : 0,
      avgDaysWeek: active7 ? +(weekDaysSum / active7).toFixed(1) : 0,   // avg days/week among weekly-active users
      stickiness: active30 ? Math.round(loggedToday / active30 * 100) : 0,  // DAU / MAU
      retention7: cohort ? Math.round(retained / cohort * 100) : null,
      proUsers, priceLabel, monthlyPrice, estRevenue: +(proUsers * monthlyPrice).toFixed(2),
      pushDevices: subs.length, pushUsers: new Set(subs.map(s => String(s.user_id))).size,
      newToday: users.filter(u => createdWithin(u.created_at, 1)).length,
      new7: users.filter(u => createdWithin(u.created_at, 7)).length,
      new30: users.filter(u => createdWithin(u.created_at, 30)).length,
      signups, pillars, features,
      recent: rows.slice(0, 25),
      // Who is actually costing money. Without this a heavy user quietly erodes
      // margin and the first sign is the provider bill.
      ai: { since: aiSince, totals: aiTotals, top: aiTop }
    }));
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'Stats failed' }); }
});

// Owner-only: push a custom notification to every subscribed device.
app.post('/api/admin/broadcast', requireAuth, async (req, res) => {
  if (!isOwner(req.username)) return res.status(403).json({ error: 'Not allowed.' });
  if (!push.configured()) return res.status(400).json({ error: 'Push not configured on the server.' });
  const title = String(req.body.title || '').trim().slice(0, 80);
  const body = String(req.body.body || '').trim().slice(0, 300);
  if (!title) return res.status(400).json({ error: 'A title is required.' });
  try {
    const subs = await DB.allPushSubs();
    let sent = 0, failed = 0;
    for (const s of subs) {
      try { await push.sendPush(s.sub, { title, body, url: './' }); sent++; }
      catch (e) { failed++; if (e && (e.statusCode === 404 || e.statusCode === 410)) { try { await DB.deletePushSub(s.sub.endpoint); } catch {} } }
    }
    res.json({ sent, failed, devices: subs.length });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'Broadcast failed' }); }
});

// Called by an external cron (e.g. cron-job.org) every minute. Sends due reminders.
app.post('/api/cron/tick', async (req, res) => {
  const secret = req.query.secret || req.headers['x-cron-secret'];
  if (!process.env.CRON_SECRET || secret !== process.env.CRON_SECRET) return res.status(401).json({ error: 'bad secret' });
  if (!push.configured()) return res.json({ sent: 0, note: 'VAPID not configured' });
  try {
    const allSubs = await DB.allPushSubs();
    const byUser = {};
    allSubs.forEach(s => { (byUser[s.user_id] = byUser[s.user_id] || []).push(s.sub); });
    let sent = 0, scanned = 0, ranOut = false;
    // Blobs are fetched one user at a time, so memory is bounded — but the total
    // walk is O(subscribed users) and a long one would hit the platform's request
    // timeout and be killed mid-way with nothing reported. Stop early and say so.
    // Cursor state isn't persisted, so a truncated run repeats the same prefix
    // next tick; raise CRON_BUDGET_MS or tick more often if that starts biting.
    const budgetMs = Number(process.env.CRON_BUDGET_MS || 20000);
    const startedAt = Date.now();
    for (const uid of Object.keys(byUser)) {
      if (Date.now() - startedAt > budgetMs) { ranOut = true; break; }
      scanned++;
      const d = await DB.getData(uid);
      if (!d || !d.data) continue;
      const data = d.data;
      const profile = data.profile || {};
      const tz = Number(profile.tz);
      const local = push.userLocal(Number.isFinite(tz) ? tz : 0);
      let changed = false;

      // 1) Due reminders the user set
      for (const r of (data.reminders || [])) {
        if (!push.isReminderDue(r, local.hhmm, local.date)) continue;
        for (const sub of byUser[uid]) {
          try { await push.sendPush(sub, { title: '' + r.label, body: 'Onward', url: './', tag: r.id }); sent++; }
          catch (e) { if (e && (e.statusCode === 404 || e.statusCode === 410)) { try { await DB.deletePushSub(sub.endpoint); } catch {} } }
        }
        r._lastFired = local.date; if (r.date) r.enabled = false; changed = true; // one-time dated reminder is done
      }

      // 2) Daily streak nudge — once/day, evening, only if they haven't logged today
      const loggedToday = (data.days || []).some(x => x.date === local.date);
      if (push.isNudgeDue({ hhmm: local.hhmm, date: local.date, nudgeHour: profile.nudgeHour, loggedToday, lastNudge: data._lastNudge, enabled: profile.dailyNudge })) {
        const name = profile.firstName || profile.name || '';
        for (const sub of byUser[uid]) {
          try { await push.sendPush(sub, { title: 'Keep your streak alive', body: (name ? name + ', ' : '') + "you haven't logged today — it takes 30 seconds.", url: './', tag: 'daily-nudge' }); sent++; }
          catch (e) { if (e && (e.statusCode === 404 || e.statusCode === 410)) { try { await DB.deletePushSub(sub.endpoint); } catch {} } }
        }
        data._lastNudge = local.date; changed = true;
      }

      // 3) Protein nudge — evening, if they logged food today but are short on protein.
      // Uses a tiny client-maintained snapshot so it works before a full day-save.
      const tn = data._todayNutrition;
      if (tn && tn.date === local.date && push.isProteinNudgeDue({
        enabled: profile.proteinNudge, hhmm: local.hhmm, date: local.date, hour: profile.nudgeHour,
        lastNudge: data._lastProteinNudge, eatenProtein: tn.eatenP, targetProtein: tn.targetP, loggedFood: tn.loggedFood
      })) {
        const gap = Math.round((tn.targetP || 0) - (tn.eatenP || 0));
        for (const sub of byUser[uid]) {
          try { await push.sendPush(sub, { title: 'Protein check', body: "You're " + gap + "g short on protein today — still time for a shake or some chicken.", url: './', tag: 'protein-nudge' }); sent++; }
          catch (e) { if (e && (e.statusCode === 404 || e.statusCode === 410)) { try { await DB.deletePushSub(sub.endpoint); } catch {} } }
        }
        data._lastProteinNudge = local.date; changed = true;
      }

      // 4) Vocabulary practice nudge — a random saved word to use in a sentence.
      const vocab = Array.isArray(data.vocab) ? data.vocab : [];
      if (vocab.length && push.isVocabNudgeDue({ enabled: profile.vocabNudge, wordCount: vocab.length, hhmm: local.hhmm, date: local.date, hour: profile.vocabHour, lastNudge: data._lastVocabNudge, roll: Math.random() })) {
        const pool = vocab.filter(w => !(w.sentence && String(w.sentence).trim()));
        const arr = pool.length ? pool : vocab;
        const word = arr[Math.floor(Math.random() * arr.length)] || {};
        const body = (word.word || 'A word') + (word.meaning ? ' — ' + String(word.meaning).slice(0, 80) : '') + '. Can you use it in a sentence?';
        for (const sub of byUser[uid]) {
          try { await push.sendPush(sub, { title: 'Use it in a sentence', body, url: './', tag: 'vocab-nudge' }); sent++; }
          catch (e) { if (e && (e.statusCode === 404 || e.statusCode === 410)) { try { await DB.deletePushSub(sub.endpoint); } catch {} } }
        }
        data._lastVocabNudge = local.date; changed = true;
      }

      // 5) Daily motivation — one positive push every morning, for everyone (no
      // streak condition). Same line for all users each day; cycles over weeks.
      if (push.isMotivationDue({ enabled: profile.dailyMotivation, hhmm: local.hhmm, date: local.date, hour: profile.motivationHour, lastSent: data._lastMotivation })) {
        const name = profile.firstName || profile.name || '';
        const m = push.motivationFor(local.date, name);
        for (const sub of byUser[uid]) {
          try { await push.sendPush(sub, { title: m.title, body: m.body, url: './', tag: 'daily-motivation' }); sent++; }
          catch (e) { if (e && (e.statusCode === 404 || e.statusCode === 410)) { try { await DB.deletePushSub(sub.endpoint); } catch {} } }
        }
        data._lastMotivation = local.date; changed = true;
      }

      // 6) Plan-tomorrow nudge — evening, for active gym-goers who haven't yet
      // chosen their next workout. Self-resolving: once they plan, it stops.
      const planCut = new Date(Date.parse(local.date + 'T00:00:00Z') - 14 * 86400000).toISOString().split('T')[0];
      const recentGym = (data.days || []).some(x => x && x.gym && x.gym.done && x.date && x.date >= planCut);
      const _plan = profile.plannedWorkout;
      if (push.isPlanWorkoutDue({ enabled: profile.planWorkoutNudge, trains: recentGym, hasPlan: !!(_plan && (_plan.program || _plan.own)), hhmm: local.hhmm, date: local.date, hour: profile.planHour, lastNudge: data._lastPlanNudge })) {
        for (const sub of byUser[uid]) {
          try { await push.sendPush(sub, { title: "Plan tomorrow's workout 🏋️", body: "Pick your program now so it's loaded and ready when you hit the gym.", url: './?plan=1', tag: 'plan-workout' }); sent++; }
          catch (e) { if (e && (e.statusCode === 404 || e.statusCode === 410)) { try { await DB.deletePushSub(sub.endpoint); } catch {} } }
        }
        data._lastPlanNudge = local.date; changed = true;
      }

      // Conditional metadata write: only if the client hasn't saved since we read.
      // Never bumps the version, so it can't clobber user data or force client conflicts.
      if (changed) await DB.saveDataMeta(uid, data, d.version);
    }
    if (ranOut) {
      logError('cron-budget', new Error('tick hit its ' + budgetMs + 'ms budget after ' + scanned + '/' + Object.keys(byUser).length + ' users'), req);
    }
    res.json({ sent, scanned, total: Object.keys(byUser).length, truncated: ranOut });
  } catch (e) { logError('route', e, req); res.status(500).json({ error: 'cron failed' }); }
});

// SPA fallback → serve the client for any non-API route
app.get(/^(?!\/api\/).*/, (req, res) => res.sendFile(path.join(CLIENT_DIR, 'index.html')));

// ── Catch-all error handler (must be LAST, and must take 4 args) ──────
// Anything thrown synchronously in a handler, or passed to next(err), lands
// here instead of dying silently. Express only treats a middleware as an error
// handler if it declares all four parameters, so `next` stays even though it's
// unused. Never leak a stack to the client.
app.use((err, req, res, next) => {   // eslint-disable-line no-unused-vars
  logError('unhandled', err, req);
  if (res.headersSent) return;
  res.status(500).json({ error: 'Something went wrong on our side.' });
});

// A rejected promise with no catch, or a truly uncaught throw, would otherwise
// vanish (or kill the process with nothing recorded). Log first, then let an
// uncaught exception exit — Render restarts us, and continuing after one leaves
// the process in an unknown state.
process.on('unhandledRejection', (reason) => logError('unhandledRejection', reason, null));
process.on('uncaughtException', (err) => {
  logError('uncaughtException', err, null);
  setTimeout(() => process.exit(1), 250);   // give the DB write a moment to land
});

if (require.main === module) {
  DB.init()
    .then(() => app.listen(PORT, () => console.log('Onward cloud server on :' + PORT + ' (db: ' + DB.kind() + ')')))
    .catch(err => { console.error('Startup failed:', err.message); process.exit(1); });
}

module.exports = { app, defaultData, normalizeAnswer, hashPassword, verifyPassword, signJwt, verifyJwt, buildSystemPrompt, parseFoodEstimate, isOwner, cleanMeal, cleanPost, resetLocked, recordResetFail, clearResetFails, preserveBillingFields, saveRateLimited, getAIConfig, usageFrom, summarizeVisits };
