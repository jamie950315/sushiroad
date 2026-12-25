const express = require('express');
const { v4: uuidv4 } = require('uuid');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const app = express();
const PORT = process.env.PORT || 3737;

const API_BASE = 'https://crm-tw.akindo-sushiro.co.jp/api/2.0';
const REGION = 'TW';
const SUSHIRO_SHORTCUT_URL = 'shortcuts://run-shortcut?name=Open%20Sushiro';
const UA = 'Dart/3.6 (dart:io)';
const FETCH_TIMEOUT_MS = 12000;
const NTFY_TIMEOUT_MS = 10000;
const SESSION_TTL_MS = 365 * 24 * 60 * 60 * 1000;
const MAX_MONITORS_PER_SESSION = 3;
const MAX_MONITOR_LOGS = 100;
const MAX_RESERVE_REJECTIONS = 3;
const DONE_MONITOR_STATUSES = ['notified', 'reserved', 'ticketed', 'failed', 'cancelled'];
const MAX_TICKET_REJECTIONS = 3;
const FINISHED_MONITOR_TTL_MS = 12 * 3600 * 1000;
// Monitors of one account this close together are for the same meal.
const SAME_MEAL_MS = 3 * 3600 * 1000;
const CLOSED_TICKET_STATUSES = ['CANCELLED', 'SEATED'];
// Firebase config for the Sushiro TW app, from its decompiled strings.xml.
// Used only to obtain an FCM registration id that /remote/newticket requires.
const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyB9ozYrFRDa4z69FYSsTbV6AAHN85dleKw',
  appId: '1:1097003596703:android:80830642f01880a2',
  projectId: 'taiwan-sushipass-sushiro',
};
const MONITOR_STORE_CACHE_MS = 30000;
const DB_PATH = process.env.SUSHIROAD_DB || path.join(__dirname, 'data', 'sushiroad.db.json');

// cloudflared connects locally; trust forwarded client IPs only from loopback.
app.set('trust proxy', 'loopback');
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  lastModified: false,
  setHeaders: (res) => {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.set('Pragma', 'no-cache');
  },
}));

// --- Simple per-IP rate limiter ---
const loginAttempts = new Map();
const guestMonitorAttempts = new Map();
function checkLoginRate(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip) || { count: 0, resetAt: now + 60000 };
  if (now > entry.resetAt) { entry.count = 0; entry.resetAt = now + 60000; }
  entry.count++;
  loginAttempts.set(ip, entry);
  return entry.count <= 5; // 5 attempts per minute
}

function checkGuestMonitorRate(ip) {
  const now = Date.now();
  const entry = guestMonitorAttempts.get(ip) || { count: 0, resetAt: now + 60000 };
  if (now > entry.resetAt) { entry.count = 0; entry.resetAt = now + 60000; }
  entry.count++;
  guestMonitorAttempts.set(ip, entry);
  return entry.count <= 10;
}

// --- In-memory state ---
const sessions = new Map();
const monitors = new Map();
const monitorStoreCache = {
  stores: null,
  fetchedAt: 0,
  inFlight: null,
};

// --- Lightweight file DB ---
function createEmptyDb() {
  return { version: 3, sessions: {}, monitors: {}, reservations: {}, tickets: {}, settings: {}, device: null };
}

function loadDb() {
  try {
    if (!fs.existsSync(DB_PATH)) return createEmptyDb();
    const parsed = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
    return {
      version: 3,
      sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
      monitors: parsed.monitors && typeof parsed.monitors === 'object' ? parsed.monitors : {},
      reservations: parsed.reservations && typeof parsed.reservations === 'object' ? parsed.reservations : {},
      tickets: parsed.tickets && typeof parsed.tickets === 'object' ? parsed.tickets : {},
      settings: parsed.settings && typeof parsed.settings === 'object' ? parsed.settings : {},
      device: parsed.device && typeof parsed.device === 'object' ? parsed.device : null,
    };
  } catch (err) {
    // Starting empty would overwrite every login, monitor, and setting on the next save.
    throw new Error(`Refusing to start: ${DB_PATH} is unreadable and was left untouched (${err.message})`);
  }
}

let db = loadDb();

function saveDb() {
  const dbDir = path.dirname(DB_PATH);
  fs.mkdirSync(dbDir, { recursive: true, mode: 0o700 });
  const tmpPath = `${DB_PATH}.tmp`;
  // Flush before the rename so a power loss cannot leave a truncated database behind.
  fs.writeFileSync(tmpPath, JSON.stringify(db, null, 2), { mode: 0o600, flush: true });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, DB_PATH);
  fs.chmodSync(DB_PATH, 0o600);
}

function loadSessionEncryptionKey() {
  if (process.env.SUSHIROAD_SESSION_SECRET) {
    return crypto.createHash('sha256').update(process.env.SUSHIROAD_SESSION_SECRET).digest();
  }

  if (process.env.CREDENTIALS_DIRECTORY) {
    const credentialPath = path.join(process.env.CREDENTIALS_DIRECTORY, 'sushiroad_session_key');
    const credential = fs.readFileSync(credentialPath);
    if (credential.length < 32) throw new Error('sushiroad_session_key must contain at least 32 bytes');
    return crypto.createHash('sha256').update(credential).digest();
  }

  const keyPath = process.env.SUSHIROAD_SESSION_KEY_FILE || `${DB_PATH}.session-key`;
  if (!fs.existsSync(keyPath)) {
    if (Object.keys(db.sessions).length > 0) {
      throw new Error(`Session key missing at ${keyPath}; refusing to discard persisted sessions`);
    }
    fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(keyPath, crypto.randomBytes(32), { mode: 0o600, flag: 'wx' });
  }
  fs.chmodSync(keyPath, 0o600);
  const key = fs.readFileSync(keyPath);
  if (key.length !== 32) throw new Error(`Session key at ${keyPath} must be exactly 32 bytes`);
  return key;
}

const sessionEncryptionKey = loadSessionEncryptionKey();

function sessionStorageKey(sessionId) {
  return crypto.createHash('sha256').update(String(sessionId || '')).digest('hex');
}

function encryptSessionAuth(storageKey, basicAuth) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', sessionEncryptionKey, iv);
  cipher.setAAD(Buffer.from(storageKey));
  const ciphertext = Buffer.concat([cipher.update(basicAuth, 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

function decryptSessionAuth(storageKey, encryptedAuth) {
  if (!encryptedAuth?.iv || !encryptedAuth?.tag || !encryptedAuth?.ciphertext) {
    throw new Error('invalid encrypted session');
  }
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    sessionEncryptionKey,
    Buffer.from(encryptedAuth.iv, 'base64'),
  );
  decipher.setAAD(Buffer.from(storageKey));
  decipher.setAuthTag(Buffer.from(encryptedAuth.tag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(encryptedAuth.ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

function persistSession(storageKey, session) {
  db.sessions[storageKey] = {
    email: session.email,
    customerId: session.customerId,
    expiresAt: session.expiresAt,
    encryptedAuth: encryptSessionAuth(storageKey, session.basicAuth),
  };
  saveDb();
}

function deleteSessionByStorageKey(storageKey) {
  sessions.delete(storageKey);
  if (db.sessions[storageKey]) {
    delete db.sessions[storageKey];
    saveDb();
  }
}

function restorePersistedSessions() {
  const now = Date.now();
  let changed = false;
  for (const [storageKey, record] of Object.entries(db.sessions)) {
    if (!/^[a-f0-9]{64}$/.test(storageKey) || !record?.email || !Number.isFinite(record.expiresAt) || record.expiresAt <= now) {
      delete db.sessions[storageKey];
      changed = true;
      continue;
    }
    try {
      sessions.set(storageKey, {
        basicAuth: decryptSessionAuth(storageKey, record.encryptedAuth),
        email: record.email,
        customerId: record.customerId,
        expiresAt: record.expiresAt,
      });
    } catch (err) {
      throw new Error(`Unable to decrypt persisted sessions; check the configured session key (${err.message})`);
    }
  }
  if (changed) saveDb();
}

restorePersistedSessions();

function accountKey(email) {
  return String(email || '').trim().toLowerCase();
}

function guestOwnerId(token) {
  return crypto.createHash('sha256').update('guest-monitor:v1\0').update(token).digest('hex');
}

function persistMonitor(m) {
  if (DONE_MONITOR_STATUSES.includes(m.status)) m.finishedAt ??= new Date().toISOString();
  const fields = [
    'monitorId', 'storeid', 'storeName', 'adult', 'child', 'targetDate', 'targetTime', 'ntfyTopic',
    'ownerType', 'ownerId', 'earlyWindow', 'lateWindow', 'pollInterval', 'targetAt',
    'status', 'lastWait', 'createdAt', 'finishedAt', 'lateWarned', 'logs',
    'autoReserve', 'declinedSlots', 'pendingReservation', 'reserveRejections', 'reservation',
    'autoTicket', 'pendingTicket', 'ticket', 'ticketRejections',
  ];
  db.monitors[m.monitorId] = Object.fromEntries(fields.map(field => [field, m[field]]));
  saveDb();
}

function deletePersistedMonitor(id) {
  if (db.monitors[id]) {
    delete db.monitors[id];
    saveDb();
  }
}

function persistReservation(account, ticket) {
  if (!account || !ticket?.ticketId) return;
  const id = String(ticket.ticketId);
  db.reservations[id] = {
    ...ticket,
    accountKey: account,
    updatedAt: new Date().toISOString(),
  };
  saveDb();
}

function persistTicket(m, ticket) {
  db.tickets[String(ticket.ticketId)] = {
    ...ticket,
    storeName: m.storeName,
    adult: m.adult,
    child: m.child,
    accountKey: m.ownerId,
  };
  saveDb();
}

function markReservationCancelled(account, ticketId) {
  if (!ticketId) return;
  const id = String(ticketId);
  const existing = db.reservations[id];
  if (!existing || existing.accountKey !== account) return;
  existing.status = 'cancelled';
  existing.updatedAt = new Date().toISOString();
  saveDb();
}

function validTimeValue(v) {
  return typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
}

function validDateValue(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const timestamp = Date.parse(`${v}T12:00:00+08:00`);
  return Number.isFinite(timestamp) && new Date(timestamp + 8 * 3600000).toISOString().slice(0, 10) === v;
}

function targetTimestamp(targetDate, targetTime) {
  if (!validDateValue(targetDate) || !validTimeValue(targetTime)) return null;
  const timestamp = Date.parse(`${targetDate}T${targetTime}:00+08:00`);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function taipeiDateFromTimestamp(timestamp) {
  return new Date(timestamp).toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' });
}

function defaultAccountSettings(email) {
  return {
    ntfyTopic: makeNtfyTopic(email),
    ntfyTopicAuto: true,
    storePoll: 60,
    schedulePoll: 60,
    earlyWindow: 10,
    lateWindow: 5,
    reservationAdult: 2,
    reservationChild: 0,
    pinnedStoreIds: [],
    userLat: null,
    userLon: null,
  };
}

function sanitizeSettings(input = {}, defaults = defaultAccountSettings('')) {
  const out = {};
  if (validNtfyTopic(input.ntfyTopic)) out.ntfyTopic = input.ntfyTopic;
  if (typeof input.ntfyTopicAuto === 'boolean') out.ntfyTopicAuto = input.ntfyTopicAuto;

  const storePoll = validInt(input.storePoll);
  if (storePoll !== null && [0, 60, 120, 300].includes(storePoll)) out.storePoll = storePoll;

  const schedulePoll = validInt(input.schedulePoll);
  if (schedulePoll !== null) out.schedulePoll = Math.max(30, Math.min(300, schedulePoll));

  const earlyWindow = validInt(input.earlyWindow);
  if (earlyWindow !== null) out.earlyWindow = Math.max(0, Math.min(30, earlyWindow));

  const lateWindow = validInt(input.lateWindow);
  if (lateWindow !== null) out.lateWindow = Math.max(0, Math.min(30, lateWindow));

  const adult = validInt(input.reservationAdult);
  if (adult !== null) out.reservationAdult = Math.max(1, Math.min(18, adult));

  const child = validInt(input.reservationChild);
  if (child !== null) out.reservationChild = Math.max(0, Math.min(17, child));

  if (Array.isArray(input.pinnedStoreIds)) {
    out.pinnedStoreIds = [...new Set(input.pinnedStoreIds.map(String).filter(id => validInt(id) !== null))].slice(0, 100);
  }

  if (input.userLat === null) out.userLat = null;
  else {
    const lat = Number(input.userLat);
    if (Number.isFinite(lat) && lat >= -90 && lat <= 90) out.userLat = lat;
  }

  if (input.userLon === null) out.userLon = null;
  else {
    const lon = Number(input.userLon);
    if (Number.isFinite(lon) && lon >= -180 && lon <= 180) out.userLon = lon;
  }

  return { ...defaults, ...out };
}

function getAccountSettings(account, email) {
  const defaults = defaultAccountSettings(email);
  const existing = db.settings[account];
  return {
    settings: sanitizeSettings(existing || {}, defaults),
    exists: Boolean(existing),
  };
}

function saveAccountSettings(account, email, incoming) {
  const current = getAccountSettings(account, email).settings;
  const settings = sanitizeSettings({ ...current, ...(incoming || {}) }, defaultAccountSettings(email));
  db.settings[account] = {
    ...settings,
    updatedAt: new Date().toISOString(),
  };
  saveDb();
  return settings;
}

// --- Validation helpers ---
function validInt(v) { if (!/^\d+$/.test(String(v))) return null; const n = Number(v); return Number.isInteger(n) ? n : null; }
function validNtfyTopic(t) { return typeof t === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(t); }
function formatNtfyTopic(raw, maxLen = 64) {
  let topic = String(raw || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^[-_]+|[-_]+$/g, '');
  if (topic.length > maxLen) topic = topic.slice(0, maxLen).replace(/^[-_]+|[-_]+$/g, '');
  return topic;
}
function makeNtfyTopic(email) {
  const suffix = '-sushiroad';
  const rawPrefix = String(email || '').split('@')[0] || 'user';
  const prefix = formatNtfyTopic(rawPrefix, 8) || `user-${uuidv4().slice(0, 6)}`;
  return `${prefix}${suffix}`;
}

async function sendNtfyNotification(topic, notification) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), NTFY_TIMEOUT_MS);
  try {
    const response = await fetch('https://ntfy.sh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic, ...notification, click: SUSHIRO_SHORTCUT_URL }),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`ntfy HTTP ${response.status}`);
  } finally {
    clearTimeout(timeout);
  }
}

// --- Helper: fetch from Sushiro API with timeout ---
async function sushiroFetch(urlPath, options = {}) {
  const url = urlPath.startsWith('http') ? urlPath : `${API_BASE}${urlPath}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        'User-Agent': UA,
        'Accept-Encoding': 'gzip',
        ...(options.headers || {}),
      },
    });
    const text = await res.text();
    try {
      return { status: res.status, data: JSON.parse(text) };
    } catch {
      return { status: res.status, data: text };
    }
  } finally {
    clearTimeout(timeout);
  }
}

// --- Auth ---
function makeBasicAuth(email, password) {
  return Buffer.from(`${email}@${REGION}:${password}`).toString('base64');
}

function getAuthHeaders(sessionId) {
  const storageKey = sessionStorageKey(sessionId);
  const session = sessions.get(storageKey);
  if (!session) return null;
  if (session.expiresAt < Date.now()) {
    deleteSessionByStorageKey(storageKey);
    return null;
  }
  return { headers: { 'Authorization': `Basic ${session.basicAuth}` }, session };
}

function getSessionAuth(sessionId) {
  const auth = getAuthHeaders(sessionId);
  if (!auth) return null;
  return { ...auth, accountKey: accountKey(auth.session.email) };
}

function getMonitorOwner(req, sessionId) {
  const authorization = req.get('authorization') || '';
  const hasBearer = authorization.startsWith('Bearer ');
  if (sessionId && hasBearer) return { error: 400, message: 'choose either account session or guest token' };
  if (sessionId) {
    const auth = getSessionAuth(sessionId);
    if (!auth) return { error: 401, message: 'session expired' };
    return { ownerType: 'account', ownerId: auth.accountKey, auth };
  }
  if (!hasBearer) return { error: 401, message: 'monitor credentials required' };
  const token = authorization.slice(7);
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return { error: 401, message: 'invalid guest token' };
  return { ownerType: 'guest', ownerId: guestOwnerId(token) };
}

function monitorBelongsTo(monitor, owner) {
  return monitor.ownerType === owner.ownerType && monitor.ownerId === owner.ownerId;
}

// --- Auth Routes ---

app.post('/api/auth/login', async (req, res) => {
  try {
    const ip = req.ip;
    if (!checkLoginRate(ip)) return res.status(429).json({ error: '登入嘗試過於頻繁，請稍後再試' });

    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ error: 'email and password required' });

    const result = await sushiroFetch('/remote/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
      body: `email=${encodeURIComponent(email)}&password=${encodeURIComponent(password)}&region=${REGION}`,
    });

    if (result.status === 200 && result.data?.status === 'SUCCESS') {
      const sessionId = crypto.randomBytes(32).toString('base64url');
      const storageKey = sessionStorageKey(sessionId);
      const key = accountKey(email);
      const accountSettings = getAccountSettings(key, email);
      const session = {
        basicAuth: makeBasicAuth(email, password),
        email,
        customerId: result.data.customerid,
        expiresAt: Date.now() + SESSION_TTL_MS,
      };
      sessions.set(storageKey, session);
      try {
        persistSession(storageKey, session);
      } catch (err) {
        sessions.delete(storageKey);
        throw err;
      }
      res.json({
        sessionId,
        email,
        ntfyTopic: accountSettings.settings.ntfyTopic,
        settings: accountSettings.settings,
        settingsExists: accountSettings.exists,
        success: true,
      });
    } else {
      res.status(401).json({ success: false, error: '帳號或密碼錯誤' });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/auth/session/:sessionId', (req, res) => {
  const auth = getSessionAuth(req.params.sessionId);
  if (!auth) return res.status(401).json({ valid: false });
  const { session } = auth;
  const accountSettings = getAccountSettings(accountKey(session.email), session.email);
  res.json({
    valid: true,
    email: session.email,
    ntfyTopic: accountSettings.settings.ntfyTopic,
    settings: accountSettings.settings,
    settingsExists: accountSettings.exists,
  });
});

app.delete('/api/auth/session/:sessionId', (req, res) => {
  deleteSessionByStorageKey(sessionStorageKey(req.params.sessionId));
  res.json({ success: true });
});

// --- Account settings ---

app.get('/api/settings', (req, res) => {
  const auth = getSessionAuth(req.query.sessionId);
  if (!auth) return res.status(401).json({ error: 'Session expired' });
  const accountSettings = getAccountSettings(auth.accountKey, auth.session.email);
  res.json(accountSettings);
});

app.patch('/api/settings', (req, res) => {
  const auth = getSessionAuth(req.body?.sessionId);
  if (!auth) return res.status(401).json({ error: 'Session expired' });
  const settings = saveAccountSettings(auth.accountKey, auth.session.email, req.body?.settings || {});
  res.json({ success: true, settings });
});

// --- Store Routes ---

app.get('/api/stores', async (_req, res) => {
  try {
    const qs = new URLSearchParams({ guid: uuidv4(), region: REGION });
    const result = await sushiroFetch(`/info/storelist?${qs}`);
    res.json(result.data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/stores/:id', async (req, res) => {
  try {
    const id = validInt(req.params.id);
    if (id === null) return res.status(400).json({ error: 'invalid storeid' });
    const qs = new URLSearchParams({ storeid: String(id), region: REGION });
    const result = await sushiroFetch(`/info/store?${qs}`);
    res.json(result.data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/stores/:id/queue', async (req, res) => {
  try {
    const id = validInt(req.params.id);
    if (id === null) return res.status(400).json({ error: 'invalid storeid' });
    const qs = new URLSearchParams({ storeid: String(id), region: REGION });
    const result = await sushiroFetch(`/remote/storequeue?${qs}`);
    res.json(result.data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/stores/:id/groupqueues', async (req, res) => {
  try {
    const id = validInt(req.params.id);
    if (id === null) return res.status(400).json({ error: 'invalid storeid' });
    const qs = new URLSearchParams({ storeid: String(id), region: REGION });
    const result = await sushiroFetch(`/remote/groupqueues?${qs}`);
    res.json(result.data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/stores/:id/seatconfig', async (req, res) => {
  try {
    const id = validInt(req.params.id);
    if (id === null) return res.status(400).json({ error: 'invalid storeid' });
    const now = new Date();
    const date = req.query.date || now.toISOString().slice(0, 10).replace(/-/g, '');
    const qs = new URLSearchParams({ storeid: String(id), date, region: REGION });
    const result = await sushiroFetch(`/info/seatconfig?${qs}`);
    res.json(result.data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/stores/:id/timeslots', async (req, res) => {
  try {
    const id = validInt(req.params.id);
    if (id === null) return res.status(400).json({ error: 'invalid storeid' });
    const numpersons = validInt(req.query.numpersons) || 2;
    const tabletype = req.query.tabletype === 'C' ? 'C' : 'T';
    const qs = new URLSearchParams({ storeid: String(id), numpersons: String(numpersons), guid: uuidv4(), tabletype, region: REGION });
    const result = await sushiroFetch(`/info/reservationtimeslots?${qs}`);
    res.json(result.data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Sushiro publishes no opening hours, but its slot grid lists every bookable start
// time per day, including full ones, so its range is the store's dining hours.
function summarizeDiningHours(slots, today) {
  const hours = {};
  for (const { date, start } of slots) {
    const day = date.replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3');
    const time = `${start.slice(0, 2)}:${start.slice(2, 4)}`;
    const range = hours[day] ||= { first: time, last: time };
    if (time < range.first) range.first = time;
    if (time > range.last) range.last = time;
  }
  // Today's elapsed slots are not listed, so the missing bounds come from the other days.
  const days = Object.values(hours);
  hours[today] = {
    first: days.map(d => d.first).sort()[0],
    last: hours[today]?.last ?? days.map(d => d.last).sort().at(-1),
  };
  return hours;
}

async function getDiningHours(storeid) {
  const qs = new URLSearchParams({ storeid: String(storeid), numpersons: '2', guid: uuidv4(), tabletype: 'T', region: REGION });
  const result = await sushiroFetch(`/info/reservationtimeslots?${qs}`);
  if (!Array.isArray(result.data) || result.data.length === 0) throw new Error(`無法取得店鋪可用餐時段 (HTTP ${result.status})`);
  return summarizeDiningHours(result.data, taipeiDateFromTimestamp(Date.now()));
}

app.get('/api/stores/:id/hours', async (req, res) => {
  try {
    const id = validInt(req.params.id);
    if (id === null) return res.status(400).json({ error: 'invalid storeid' });
    res.json(await getDiningHours(id));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Reservation ---

async function findOpenReservation(auth, { storeid, date, time }) {
  const check = await sushiroFetch(`/remote_auth/opentickets?region=${REGION}`, { headers: auth.headers });
  if (check.status !== 200) throw new Error(`無法確認預約結果 (HTTP ${check.status})`);
  const match = (check.data?.RESERVATIONS || []).find(r =>
    r.TICKET_DETAIL?.storeId === String(storeid) &&
    r.TICKET_DETAIL?.queueDate === date &&
    r.TICKET_DETAIL?.start === time
  );
  if (!match) return null;
  const detail = match.TICKET_DETAIL;
  return {
    success: true,
    ticketId: detail.ticketId,
    ticketNo: detail.number,
    checkinCode: String(detail.ticketId).slice(-4),
    waitTime: detail.wait,
    storeName: match.STORE_INFO?.name,
    storeid,
    date: detail.queueDate,
    time: detail.start,
  };
}

// Returns the confirmed reservation, or null with the upstream response explaining why.
async function submitReservation(auth, { storeid, adult, child, tabletype, date, time, end }) {
  const guid = uuidv4();
  const body = { storeid, adult, child, tabletype, guid, region: REGION, date, time };
  if (end) body.end = end;

  const result = await sushiroFetch('/remote_auth/newreservation', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth.headers },
    body: JSON.stringify(body),
  });

  let reservation = null;
  // Sushiro server bug: E010 even on success. Verify via opentickets.
  if (result.data?.code === 'E010') {
    const created = await findOpenReservation(auth, { storeid, date, time });
    if (created) reservation = { ...created, guid };
  } else if (result.data?.ticketId || result.data?.TICKET_DETAIL?.ticketId) {
    const detail = result.data.TICKET_DETAIL || result.data;
    reservation = {
      success: true,
      ticketId: detail.ticketId,
      ticketNo: detail.number || detail.ticketNo,
      checkinCode: String(detail.ticketId).slice(-4),
      waitTime: detail.wait,
      storeName: result.data.STORE_INFO?.name,
      storeid,
      date: detail.queueDate || date,
      time: detail.start || time,
      guid,
    };
  }
  if (reservation) persistReservation(auth.accountKey, reservation);
  return { status: result.status, data: result.data, guid, reservation };
}

app.post('/api/reservation', async (req, res) => {
  try {
    const { sessionId, storeid, adult = 2, child = 0, tabletype = 'T', date, time, end } = req.body;
    if (!sessionId) return res.status(401).json({ error: 'login required' });
    const sid = validInt(storeid);
    if (sid === null || !date || !time) return res.status(400).json({ error: 'storeid, date, time required' });

    const auth = getSessionAuth(sessionId);
    if (!auth) return res.status(401).json({ error: 'Session expired' });

    const result = await submitReservation(auth, { storeid: sid, adult, child, tabletype, date, time, end });
    if (result.reservation) return res.json(result.reservation);
    if (result.data?.code === 'E052') return res.json({ error: '已有預約，請先取消', code: 'E052' });
    res.json({ ...result.data, guid: result.guid });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Ticket status / cancel ---

app.get('/api/ticket/status', async (req, res) => {
  try {
    const { guid, sessionId } = req.query;
    let result;
    if (sessionId) {
      const auth = getAuthHeaders(sessionId);
      if (auth) result = await sushiroFetch(`/remote_auth/opentickets?region=${REGION}`, { headers: auth.headers });
    }
    if (!result || result.status !== 200) {
      if (!guid) return res.status(400).json({ error: 'guid required' });
      const qs = new URLSearchParams({ guid, region: REGION });
      result = await sushiroFetch(`/remote/opentickets?${qs}`);
    }
    res.json(result.data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function normalizeOpenReservation(item) {
  const detail = item?.TICKET_DETAIL || item || {};
  const store = item?.STORE_INFO || {};
  const ticketId = detail.ticketId || detail.ticketID || detail.id;
  return {
    ticketId,
    ticketNo: detail.number || detail.ticketNo || detail.ticketNumber || '',
    checkinCode: ticketId ? String(ticketId).slice(-4) : '',
    waitTime: detail.wait,
    storeName: store.name || detail.storeName || '',
    storeid: detail.storeId || detail.storeid || '',
    date: detail.queueDate || detail.date || '',
    time: detail.start || detail.time || '',
    status: 'active',
  };
}

app.get('/api/reservations', async (req, res) => {
  try {
    const auth = getSessionAuth(req.query.sessionId);
    if (!auth) return res.status(401).json({ error: 'Session expired' });

    const result = await sushiroFetch(`/remote_auth/opentickets?region=${REGION}`, { headers: auth.headers });
    const remoteReservations = Array.isArray(result.data?.RESERVATIONS)
      ? result.data.RESERVATIONS.map(normalizeOpenReservation).filter(r => r.ticketId)
      : [];

    for (const reservation of remoteReservations) persistReservation(auth.accountKey, reservation);

    const remoteIds = new Set(remoteReservations.map(r => String(r.ticketId)));
    for (const reservation of Object.values(db.reservations)) {
      if (reservation.accountKey !== auth.accountKey || reservation.status === 'cancelled') continue;
      if (reservation.ticketId && !remoteIds.has(String(reservation.ticketId))) {
        reservation.status = 'closed';
        reservation.updatedAt = new Date().toISOString();
      }
    }
    saveDb();

    res.json(remoteReservations);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Go-now tickets taken by auto-ticket. Finished ones are dropped once Sushiro no longer lists them.
app.get('/api/tickets', async (req, res) => {
  const auth = getSessionAuth(req.query.sessionId);
  if (!auth) return res.status(401).json({ error: 'Session expired' });
  const owned = Object.values(db.tickets).filter(t => t.accountKey === auth.accountKey);
  const tickets = await Promise.all(owned.map(async ({ accountKey: _owner, ...ticket }) => {
    try {
      const live = await findGoNowTicket(ticket.guid, ticket.storeid);
      if (live) return { ...ticket, wait: live.wait, status: live.status };
      delete db.tickets[String(ticket.ticketId)];
      return null;
    } catch {
      // Keep showing the check-in code while Sushiro is unreachable.
      return { ...ticket, unverified: true };
    }
  }));
  if (tickets.includes(null)) saveDb();
  res.json(tickets.filter(Boolean));
});

async function isReservationOpen(auth, ticketId) {
  const check = await sushiroFetch(`/remote_auth/opentickets?region=${REGION}`, { headers: auth.headers });
  if (check.status !== 200 || !Array.isArray(check.data?.RESERVATIONS)) throw new Error(`無法確認取消結果 (HTTP ${check.status})`);
  return check.data.RESERVATIONS.some(r => String(r.TICKET_DETAIL?.ticketId) === String(ticketId)
    && !CLOSED_TICKET_STATUSES.includes(r.TICKET_DETAIL?.status));
}

app.post('/api/ticket/cancel', async (req, res) => {
  try {
    const { ticketId, storeid, sessionId } = req.body || {};
    const auth = getSessionAuth(sessionId);
    if (!auth) return res.status(401).json({ error: '登入已過期，請重新登入' });
    if (!ticketId) return res.status(400).json({ error: 'ticketId required' });

    const ticket = db.tickets[String(ticketId)];
    if (ticket && ticket.accountKey !== auth.accountKey) return res.status(404).json({ error: 'Not found' });
    const result = ticket
      ? await sushiroFetch('/remote/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ticketId: ticket.ticketId, guid: ticket.guid, storeid: ticket.storeid, region: REGION }),
      })
      : await sushiroFetch('/remote_auth/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth.headers },
        body: JSON.stringify({ region: REGION, ticketId, ...(storeid ? { storeid } : {}) }),
      });

    // Anything but an explicit success is checked against the live list before it is reported.
    if (result.data?.status !== 'SUCCESS') {
      const stillOpen = ticket
        ? await findGoNowTicket(ticket.guid, ticket.storeid)
        : await isReservationOpen(auth, ticketId);
      if (stillOpen) {
        const reason = result.data?.message || result.data?.code || `HTTP ${result.status}`;
        return res.status(502).json({ error: `壽司郎沒有接受取消 (${reason})` });
      }
    }

    if (ticket) {
      delete db.tickets[String(ticketId)];
      saveDb();
    } else {
      markReservationCancelled(auth.accountKey, ticketId);
    }
    for (const m of monitors.values()) {
      if (m.ownerId !== auth.accountKey || String((m.ticket || m.reservation)?.ticketId) !== String(ticketId)) continue;
      m.status = 'cancelled';
      monitorLog(m, ticket ? '號碼已取消' : '預約已取消');
      persistMonitor(m);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --- Monitor (wait-time ntfy notification) ---

app.post('/api/monitor', async (req, res) => {
  try {
    const { storeid, storeName, adult = 2, child = 0, targetDate, targetTime, ntfyTopic, pollInterval = 60, earlyWindow = 10, lateWindow = 5, autoReserve = false, declinedSlots = [], autoTicket = false, sessionId } = req.body;
    const owner = getMonitorOwner(req, sessionId);
    if (owner.error) return res.status(owner.error).json({ error: owner.message });
    if (owner.ownerType === 'guest' && !checkGuestMonitorRate(req.ip)) {
      return res.status(429).json({ error: '建立監控過於頻繁，請稍後再試' });
    }

    const sid = validInt(storeid);
    const adultCount = validInt(adult);
    const childCount = validInt(child);
    const targetAt = targetTimestamp(targetDate, targetTime);
    if (sid === null || targetAt === null) return res.status(400).json({ error: '請選擇有效的用餐日期與時間' });
    const now = Date.now();
    if (targetAt <= now) return res.status(400).json({ error: '選擇的用餐日期時間已經過了，請重新選擇' });
    const maxTargetDate = taipeiDateFromTimestamp(now + 30 * 86400000);
    if (targetDate > maxTargetDate) return res.status(400).json({ error: '用餐日期最多可選擇未來 30 天內' });
    if (adultCount === null || adultCount < 1 || adultCount > 18 || childCount === null || childCount < 0 || childCount > 17) {
      return res.status(400).json({ error: 'invalid party size' });
    }
    if (typeof storeName !== 'string' || storeName.length > 100) return res.status(400).json({ error: 'invalid storeName' });
    if (!validNtfyTopic(ntfyTopic)) return res.status(400).json({ error: 'invalid ntfyTopic (letters, numbers, underscore, hyphen; 1-64 chars)' });

    if (typeof autoReserve !== 'boolean') return res.status(400).json({ error: 'invalid autoReserve' });
    if (autoReserve && owner.ownerType !== 'account') return res.status(403).json({ error: '自動訂位需要登入壽司郎帳號' });
    if (typeof autoTicket !== 'boolean') return res.status(400).json({ error: 'invalid autoTicket' });
    if (autoTicket && owner.ownerType !== 'account') return res.status(403).json({ error: '自動抽號需要登入壽司郎帳號' });
    if (!Array.isArray(declinedSlots) || declinedSlots.length > 10 || !declinedSlots.every(t => typeof t === 'string' && /^\d{6}$/.test(t))) {
      return res.status(400).json({ error: 'invalid declinedSlots' });
    }

    // Account monitors share a quota across devices; guest monitors share it per device token.
    let ownerMonitors = 0;
    for (const [, m] of monitors) {
      if (monitorBelongsTo(m, owner) && (m.status === 'waiting' || m.status === 'monitoring')) ownerMonitors++;
    }
    if (ownerMonitors >= MAX_MONITORS_PER_SESSION) {
      return res.status(429).json({ error: `最多同時 ${MAX_MONITORS_PER_SESSION} 個監控` });
    }

    const stores = await getMonitorStores();
    const selectedStore = stores.find(store => Number(store.id) === sid);
    if (!selectedStore) return res.status(400).json({ error: '找不到選擇的店鋪' });
    const range = (await getDiningHours(sid))[targetDate];
    if (!range) return res.status(400).json({ error: `這家店 ${targetDate} 沒有開放用餐，請選擇其他日期` });
    if (targetTime < range.first || targetTime > range.last) {
      return res.status(400).json({ error: `這家店 ${targetDate} 可選擇的用餐時間為 ${range.first}～${range.last}，請重新選擇` });
    }
    const currentWait = validInt(selectedStore.wait) ?? 0;
    const minutesUntilTarget = (targetAt - now) / 60000;
    if (selectedStore.storeStatus !== 'CLOSED' && currentWait > 0 && minutesUntilTarget < currentWait) {
      return res.status(400).json({
        error: `目前等候約 ${currentWait} 分鐘，但距離所選時間只剩 ${Math.max(0, Math.floor(minutesUntilTarget))} 分鐘，已來不及排隊，請選擇更晚的時間`,
      });
    }

    const monitorId = crypto.randomBytes(16).toString('base64url');
    const pi = validInt(pollInterval);
    const pollSec = pi == null ? 60 : Math.max(30, Math.min(300, pi));
    const intervalMs = pollSec * 1000;

    const early = Math.max(0, Math.min(30, validInt(earlyWindow) ?? 10));
    const late = Math.max(0, Math.min(30, validInt(lateWindow) ?? 5));

    const monitor = {
      monitorId, storeid: sid, storeName, adult: adultCount, child: childCount, targetDate, targetTime, ntfyTopic,
      ownerType: owner.ownerType,
      ownerId: owner.ownerId,
      earlyWindow: early,
      lateWindow: late,
      pollInterval: pollSec,
      targetAt,
      status: 'waiting',
      lastWait: null,
      autoReserve,
      declinedSlots,
      pendingReservation: null,
      reserveRejections: 0,
      reservation: null,
      autoTicket,
      pendingTicket: null,
      ticket: null,
      ticketRejections: 0,
      isRunning: false,
      createdAt: new Date().toISOString(),
      logs: [],
    };

    monitor.intervalId = setInterval(() => checkAndNotify(monitorId), intervalMs);
    monitors.set(monitorId, monitor);
    persistMonitor(monitor);

    let startNotificationSent = false;
    try {
      await sendNtfyNotification(monitor.ntfyTopic, {
        title: `壽司郎 ${monitor.storeName || `店號 ${monitor.storeid}`} - 監控已啟動`,
        message: `📡 監控已成功啟動\n⏱️ 目標時間 ${monitor.targetDate} ${monitor.targetTime}\n${monitor.autoReserve ? '🤖 自動訂位：開啟\n' : ''}${monitor.autoTicket ? '🎟️ 自動抽號(立即前往)：開啟\n' : ''}🆔 監控 ID ${monitor.monitorId}\n🔔 Topic: ${monitor.ntfyTopic}`,
        priority: 3,
        tags: ['sushi', 'satellite'],
      });
      startNotificationSent = true;
      monitor.logs.push(`[${new Date().toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Taipei' })}] 已發送監控啟動通知至 ${monitor.ntfyTopic}`);
    } catch (err) {
      monitor.logs.push(`[${new Date().toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Taipei' })}] 監控已啟動，但啟動通知發送失敗: ${err.message}`);
    }
    persistMonitor(monitor);
    checkAndNotify(monitorId);

    res.json({ monitorId, status: 'waiting', ntfyTopic: monitor.ntfyTopic, startNotificationSent, autoReserve: monitor.autoReserve, autoTicket: monitor.autoTicket });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function safeMonitor(m) {
  const { intervalId, isRunning, sessionId, accountKey, accountEmail, ownerType, ownerId, ...safe } = m;
  return safe;
}

app.get('/api/monitor/:id', (req, res) => {
  const m = monitors.get(req.params.id);
  if (!m) return res.status(404).json({ error: 'Not found' });
  const owner = getMonitorOwner(req, req.query.sessionId);
  if (owner.error) return res.status(owner.error).json({ error: owner.message });
  if (!monitorBelongsTo(m, owner)) return res.status(404).json({ error: 'Not found' });
  res.json(safeMonitor(m));
});

app.patch('/api/monitor/:id', (req, res) => {
  const m = monitors.get(req.params.id);
  if (!m) return res.status(404).json({ error: 'Not found' });
  const owner = getMonitorOwner(req, req.body?.sessionId);
  if (owner.error) return res.status(owner.error).json({ error: owner.message });
  if (!monitorBelongsTo(m, owner)) return res.status(404).json({ error: 'Not found' });
  const autoReserve = req.body?.autoReserve;
  const autoTicket = req.body?.autoTicket;
  if (autoReserve === undefined && autoTicket === undefined) return res.status(400).json({ error: 'autoReserve or autoTicket required' });
  if (autoReserve !== undefined && typeof autoReserve !== 'boolean') return res.status(400).json({ error: 'invalid autoReserve' });
  if (autoTicket !== undefined && typeof autoTicket !== 'boolean') return res.status(400).json({ error: 'invalid autoTicket' });
  if (((autoReserve === true) || (autoTicket === true)) && owner.ownerType !== 'account') return res.status(403).json({ error: '自動功能需要登入壽司郎帳號' });
  if (DONE_MONITOR_STATUSES.includes(m.status)) return res.status(409).json({ error: '監控已結束' });
  if (autoReserve !== undefined) { m.autoReserve = autoReserve; m.reserveRejections = 0; monitorLog(m, autoReserve ? '已開啟自動訂位' : '已關閉自動訂位'); }
  if (autoTicket !== undefined) { m.autoTicket = autoTicket; m.ticketRejections = 0; monitorLog(m, autoTicket ? '已開啟自動抽號' : '已關閉自動抽號'); }
  persistMonitor(m);
  if (m.autoReserve || m.autoTicket) checkAndNotify(m.monitorId);
  res.json(safeMonitor(m));
});

app.delete('/api/monitor/:id', (req, res) => {
  const m = monitors.get(req.params.id);
  if (!m) return res.status(404).json({ error: 'Not found' });
  const { sessionId } = req.body || req.query;
  const owner = getMonitorOwner(req, sessionId);
  if (owner.error) return res.status(owner.error).json({ error: owner.message });
  if (!monitorBelongsTo(m, owner)) return res.status(404).json({ error: 'Not found' });
  clearInterval(m.intervalId);
  m.status = 'cancelled';
  monitors.delete(req.params.id);
  deletePersistedMonitor(req.params.id);
  res.json(safeMonitor(m));
});

app.get('/api/monitors', (req, res) => {
  const owner = getMonitorOwner(req, req.query.sessionId);
  if (owner.error) return res.status(owner.error).json({ error: owner.message });
  const list = [];
  for (const [, m] of monitors) {
    if (!monitorBelongsTo(m, owner)) continue;
    list.push(safeMonitor(m));
  }
  res.json(list);
});

async function getMonitorStores() {
  const now = Date.now();
  if (Array.isArray(monitorStoreCache.stores) && now - monitorStoreCache.fetchedAt < MONITOR_STORE_CACHE_MS) {
    return monitorStoreCache.stores;
  }

  if (monitorStoreCache.inFlight) return monitorStoreCache.inFlight;

  monitorStoreCache.inFlight = (async () => {
    try {
      const qs = new URLSearchParams({ guid: uuidv4(), region: REGION });
      const storeResult = await sushiroFetch(`/info/storelist?${qs}`);
      if (!Array.isArray(storeResult.data)) throw new Error('invalid storelist response');
      monitorStoreCache.stores = storeResult.data;
      monitorStoreCache.fetchedAt = Date.now();
      return monitorStoreCache.stores;
    } finally {
      monitorStoreCache.inFlight = null;
    }
  })();

  return monitorStoreCache.inFlight;
}

function monitorLog(m, message) {
  const ts = new Date().toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Taipei' });
  m.logs.push(`[${ts}] ${message}`);
  if (m.logs.length > MAX_MONITOR_LOGS) m.logs.shift();
}

// Uses the most recent login, which holds the account's latest password.
function getAccountAuth(ownerId) {
  let latest = null;
  for (const session of sessions.values()) {
    if (session.expiresAt <= Date.now() || accountKey(session.email) !== ownerId) continue;
    if (!latest || session.expiresAt > latest.expiresAt) latest = session;
  }
  return latest && { headers: { 'Authorization': `Basic ${latest.basicAuth}` }, session: latest, accountKey: ownerId };
}

function pickReservableSlot(m, slots) {
  const now = Date.now();
  return slots
    .filter(s => s?.availability === 'AVAILABLE' && /^\d{8}$/.test(s.date) && /^\d{6}$/.test(s.start))
    .map(s => ({
      ...s,
      startAt: targetTimestamp(s.date.replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3'), `${s.start.slice(0, 2)}:${s.start.slice(2, 4)}`),
    }))
    .filter(s => s.startAt !== null && s.startAt > now
      && s.startAt >= m.targetAt - m.earlyWindow * 60000
      && s.startAt <= m.targetAt + m.lateWindow * 60000
      && !m.declinedSlots?.includes(s.start))
    .sort((a, b) => Math.abs(a.startAt - m.targetAt) - Math.abs(b.startAt - m.targetAt))[0] || null;
}

function sameMealMonitors(m) {
  return [...monitors.values()].filter(other => other !== m
    && other.ownerType === m.ownerType && other.ownerId === m.ownerId
    && !DONE_MONITOR_STATUSES.includes(other.status)
    && Math.abs(other.targetAt - m.targetAt) <= SAME_MEAL_MS);
}

// Callers set their own pending marker in the same tick, so two monitors never book at once.
function sameMealBookingPending(m) {
  const blocked = sameMealMonitors(m).some(other => other.pendingReservation || other.pendingTicket);
  if (blocked) monitorLog(m, '同時段的另一筆監控正在訂位或抽號，這一輪先等待');
  return blocked;
}

// Returns a notification line naming the monitors that were stopped.
function stopSameMealMonitors(m) {
  const stopped = sameMealMonitors(m);
  for (const other of stopped) {
    clearInterval(other.intervalId);
    other.status = 'cancelled';
    monitorLog(other, `${m.storeName} 已訂到位或抽到號，自動停止這筆監控`);
    persistMonitor(other);
  }
  return stopped.length ? `\n🛑 已停止同時段的其他監控：${stopped.map(o => `${o.storeName} ${o.targetTime}`).join('、')}` : '';
}

async function notifyMonitor(m, notification) {
  try {
    await sendNtfyNotification(m.ntfyTopic, notification);
  } catch (err) {
    monitorLog(m, `ntfy 通知失敗: ${err.message}`);
  }
}

async function completeAutoReserve(m, reservation) {
  clearInterval(m.intervalId);
  m.status = 'reserved';
  m.reservation = reservation;
  m.pendingReservation = null;
  const time = `${reservation.time.slice(0, 2)}:${reservation.time.slice(2, 4)}`;
  const date = reservation.date.replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3');
  monitorLog(m, `自動訂位成功：${date} ${time}，報到代碼 ${reservation.checkinCode}`);
  // Save before notifying so a restart can never book twice.
  if (monitors.has(m.monitorId)) persistMonitor(m);
  const stopped = stopSameMealMonitors(m);
  await notifyMonitor(m, {
    title: `壽司郎 ${m.storeName} - 自動訂位成功！`,
    message: `🎉 ${m.storeName}\n📅 ${date} ${time}\n👥 ${m.adult}大${m.child}小\n🎫 號碼牌 ${reservation.ticketNo ?? '---'}\n🔑 報到代碼 ${reservation.checkinCode}${stopped}`,
    priority: 5,
    tags: ['sushi', 'tada'],
  });
}

async function stopAutoReserve(m, reason) {
  m.autoReserve = false;
  monitorLog(m, `自動訂位已停止：${reason}`);
  await notifyMonitor(m, {
    title: `壽司郎 ${m.storeName} - 自動訂位已停止`,
    message: `⚠️ ${reason}\n📡 等候時間監控仍會繼續。排除問題後，可在監控頁重新開啟自動訂位。`,
    priority: 4,
    tags: ['sushi', 'warning'],
  });
}

// Returns true once the monitor holds a confirmed reservation.
async function tryAutoReserve(m) {
  if (!m.autoReserve && !m.pendingReservation) return false;
  const auth = getAccountAuth(m.ownerId);
  if (!auth) {
    if (m.autoReserve) await stopAutoReserve(m, '帳號已登出，請重新登入');
    return false;
  }

  // The previous attempt may have succeeded even though its response was lost.
  if (m.pendingReservation) {
    const existing = await findOpenReservation(auth, m.pendingReservation);
    if (existing) {
      persistReservation(auth.accountKey, existing);
      await completeAutoReserve(m, existing);
      return true;
    }
    m.pendingReservation = null;
    if (!m.autoReserve) return false;
  }

  const qs = new URLSearchParams({ storeid: String(m.storeid), numpersons: String(m.adult + m.child), guid: uuidv4(), tabletype: 'T', region: REGION });
  const slots = await sushiroFetch(`/info/reservationtimeslots?${qs}`);
  if (!Array.isArray(slots.data)) throw new Error(`無法取得預約時段 (HTTP ${slots.status})`);
  const slot = pickReservableSlot(m, slots.data);
  if (!slot) {
    // Only rejections on back-to-back polls count toward the limit.
    m.reserveRejections = 0;
    return false;
  }

  // The monitor may have been cancelled or switched off while slots were loading.
  if (!monitors.has(m.monitorId) || !m.autoReserve || DONE_MONITOR_STATUSES.includes(m.status)) return false;
  if (sameMealBookingPending(m)) return false;

  const wanted = { storeid: m.storeid, date: slot.date, time: slot.start };
  m.pendingReservation = wanted;
  persistMonitor(m);
  monitorLog(m, `發現可預約時段 ${slot.start.slice(0, 2)}:${slot.start.slice(2, 4)}，自動訂位中`);
  const result = await submitReservation(auth, { ...wanted, adult: m.adult, child: m.child, tabletype: 'T', end: slot.end });
  const reservation = result.reservation
    || (result.data?.code === 'E052' ? await findOpenReservation(auth, wanted) : null);
  if (reservation) {
    await completeAutoReserve(m, reservation);
    return true;
  }

  if (result.data?.code === 'E052') {
    m.pendingReservation = null;
    await stopAutoReserve(m, '帳號已有其他預約，請先取消');
  } else if (result.status === 401) {
    m.pendingReservation = null;
    await stopAutoReserve(m, '帳號驗證失敗，請重新登入');
  } else {
    m.reserveRejections = (m.reserveRejections || 0) + 1;
    const reason = result.data?.message || result.data?.code || `HTTP ${result.status}`;
    monitorLog(m, `訂位未成功: ${reason}`);
    if (m.reserveRejections >= MAX_RESERVE_REJECTIONS) await stopAutoReserve(m, `連續 ${MAX_RESERVE_REJECTIONS} 次訂位失敗 (${reason})`);
  }
  return false;
}


// --- Go-now ticket (立即前往 / /remote/newticket) ---
// The app sends a persistent deviceId plus an FCM registration id. There is no
// separate device-registration endpoint and no Play Integrity/App Check, so one
// server-side FCM token (obtained without the app) is accepted by newticket.
let deviceCredentialPromise = null;
async function getDeviceCredential(forceToken = false) {
  if (!db.device?.deviceId) {
    db.device = { deviceId: uuidv4(), fcmToken: null, updatedAt: null };
    saveDb();
  }
  if (db.device.fcmToken && !forceToken) return { deviceId: db.device.deviceId, fcmToken: db.device.fcmToken };
  if (!deviceCredentialPromise) {
    deviceCredentialPromise = (async () => {
      const { register } = await import('fcm-push-receiver');
      const cred = await register({ firebase: FIREBASE_CONFIG, vapidKey: '' });
      if (!cred?.fcm?.token) throw new Error('FCM registration returned no token');
      db.device.fcmToken = cred.fcm.token;
      db.device.updatedAt = new Date().toISOString();
      saveDb();
      return { deviceId: db.device.deviceId, fcmToken: db.device.fcmToken };
    })().finally(() => { deviceCredentialPromise = null; });
  }
  return deviceCredentialPromise;
}

function normalizeGoNowTicket(detail, guid, storeid) {
  if (!detail?.ticketId) return null;
  return {
    ticketId: detail.ticketId,
    ticketNo: detail.number ?? detail.ticketNo ?? '',
    checkinCode: String(detail.ticketId).slice(-4),
    wait: detail.wait,
    status: detail.status || 'WAITING',
    storeid,
    date: detail.queueDate || '',
    time: detail.queueTime || detail.start || '',
    guid,
  };
}

async function findGoNowTicket(guid, storeid) {
  const ot = await sushiroFetch(`/remote/opentickets?guid=${guid}&region=${REGION}`);
  if (ot.status !== 200) throw new Error(`無法確認號碼狀態 (HTTP ${ot.status})`);
  const list = Array.isArray(ot.data?.TICKETS) ? ot.data.TICKETS : [];
  const found = list.map(x => x.TICKET_DETAIL || x)
    .find(x => String(x.storeId || x.storeid) === String(storeid) && !CLOSED_TICKET_STATUSES.includes(x.status));
  return found ? normalizeGoNowTicket(found, guid, storeid) : null;
}

async function completeAutoTicket(m, ticket) {
  clearInterval(m.intervalId);
  m.status = 'ticketed';
  m.ticket = ticket;
  m.pendingTicket = null;
  monitorLog(m, `自動抽號成功：號碼 ${ticket.ticketNo}，報到代碼 ${ticket.checkinCode}，等候約 ${ticket.wait ?? '?'} 分`);
  // Save before notifying so a restart can never take a second ticket.
  if (monitors.has(m.monitorId)) persistMonitor(m);
  persistTicket(m, ticket);
  const stopped = stopSameMealMonitors(m);
  await notifyMonitor(m, {
    title: `壽司郎 ${m.storeName} - 已自動抽號！`,
    message: `🎟️ ${m.storeName}\n🔢 號碼 ${ticket.ticketNo}\n🔑 報到代碼 ${ticket.checkinCode}\n⏱️ 預估等候 ${ticket.wait ?? '?'} 分\n👥 ${m.adult}大${m.child}小\n\n叫號前請抵達店內帶位台輸入報到代碼。如不前往，請到「監控」或「紀錄」頁按「取消號碼」。${stopped}`,
    priority: 5,
    tags: ['sushi', 'ticket'],
  });
}

function stopAutoTicket(m, reason) {
  m.autoTicket = false;
  monitorLog(m, `自動抽號已停止：${reason}`);
}

// Warns once per unconfirmed booking; the flag is persisted with the pending marker.
async function holdAutoTicket(m, waitMinutes) {
  const pending = m.pendingReservation || m.pendingTicket;
  const action = m.pendingReservation ? '訂位' : '抽號';
  monitorLog(m, `${action}結果尚未確認，暫緩自動抽號`);
  if (pending.holdNotified) return;
  pending.holdNotified = true;
  await notifyMonitor(m, {
    title: `壽司郎 ${m.storeName} - ${action}結果待確認`,
    message: `⚠️ 剛才的${action}可能已成功，但暫時無法確認，已先暫緩自動抽號以免重複。\n⏱️ 目前等候 ${waitMinutes} 分鐘\n📡 系統會繼續確認。請同時打開壽司郎 APP 查看，若沒有預約或號碼，可自行按「立即前往」抽號。`,
    priority: 5,
    tags: ['sushi', 'warning'],
  });
}

// A previous attempt may have taken a ticket even though its response was lost.
async function recoverPendingTicket(m) {
  if (!m.pendingTicket) return false;
  const existing = await findGoNowTicket(m.pendingTicket.guid, m.storeid);
  if (existing) {
    await completeAutoTicket(m, existing);
    return true;
  }
  m.pendingTicket = null;
  return false;
}

function rejectAutoTicket(m, reason) {
  m.ticketRejections = (m.ticketRejections || 0) + 1;
  monitorLog(m, `抽號未成功: ${reason}`);
  if (m.ticketRejections >= MAX_TICKET_REJECTIONS) stopAutoTicket(m, `${MAX_TICKET_REJECTIONS} 次抽號失敗 (${reason})`);
  return { done: false, reason };
}

// Takes a live-queue ticket now. `done` means this poll needs nothing further;
// otherwise `reason` explains the failure, and autoTicket turns off when retrying is pointless.
async function takeAutoTicket(m) {
  const customerid = getAccountAuth(m.ownerId)?.session?.customerId;
  if (!customerid) {
    const reason = '帳號已登出，請重新登入';
    stopAutoTicket(m, reason);
    return { done: false, reason };
  }

  let dev;
  try {
    dev = await getDeviceCredential();
  } catch (err) {
    return rejectAutoTicket(m, `取得推播憑證失敗: ${err.message}`);
  }

  // The monitor may have been cancelled or switched off while the credential was loading.
  if (!monitors.has(m.monitorId) || !m.autoTicket || DONE_MONITOR_STATUSES.includes(m.status)) return { done: true };
  if (sameMealBookingPending(m)) return { done: true };

  const guid = uuidv4();
  m.pendingTicket = { guid, storeid: m.storeid };
  persistMonitor(m);
  monitorLog(m, `最佳時機，自動抽號中 (立即前往)`);
  const result = await sushiroFetch('/remote/newticket', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      storeid: m.storeid, adult: m.adult, child: m.child, tabletype: 'T',
      guid, region: REGION, customerid, deviceId: dev.deviceId, googleregistrationid: dev.fcmToken,
    }),
  });
  const ticket = normalizeGoNowTicket(result.data?.TICKET_DETAIL || result.data, guid, m.storeid)
    || await findGoNowTicket(guid, m.storeid);
  if (ticket) {
    await completeAutoTicket(m, ticket);
    return { done: true };
  }

  m.pendingTicket = null;
  return rejectAutoTicket(m, result.data?.message || result.data?.code || `HTTP ${result.status}`);
}

// Warns once while there is still time to choose another plan.
async function warnTooLate(m, waitMinutes, minutesUntilTarget) {
  m.lateWarned = true;
  const lateBy = Math.round(waitMinutes - minutesUntilTarget);
  monitorLog(m, `目前排隊太長，預估會比目標晚 ${lateBy} 分鐘入座`);
  persistMonitor(m);
  await notifyMonitor(m, {
    title: `壽司郎 ${m.storeName} - 可能趕不上`,
    message: `⏳ 目前等候 ${waitMinutes} 分鐘，現在抽號預估會比目標晚 ${lateBy} 分鐘入座\n📅 目標 ${m.targetDate} ${m.targetTime}（最多可晚 ${m.lateWindow ?? 5} 分鐘）\n📡 監控會繼續，排隊縮短到範圍內時仍會${m.autoTicket ? '自動抽號' : '通知您'}。若可接受較晚入座，請現在自行打開壽司郎 APP 抽號，並取消這筆監控。`,
    priority: 5,
    tags: ['sushi', 'hourglass_flowing_sand'],
  });
}

async function failMonitor(m) {
  clearInterval(m.intervalId);
  m.status = 'failed';
  monitorLog(m, '目標時間已過，監控失敗');
  // Save before notifying so a restart never reports the same failure twice.
  if (monitors.has(m.monitorId)) persistMonitor(m);
  const outcome = m.pendingReservation || m.pendingTicket
    ? '⚠️ 有一筆訂位或抽號的結果未能確認，請打開壽司郎 APP 查看。'
    : m.autoReserve || m.autoTicket ? '沒有訂到位，也沒有抽到號。' : '沒有等到合適的抽號時機。';
  await notifyMonitor(m, {
    title: `壽司郎 ${m.storeName} - 監控失敗`,
    message: `❌ 目標時間已過，監控已結束\n${outcome}\n📅 ${m.targetDate} ${m.targetTime}\n👥 ${m.adult}大${m.child}小${m.lastWait == null ? '' : `\n⏱️ 最後一次查到的等候時間 ${m.lastWait} 分鐘`}`,
    priority: 5,
    tags: ['sushi', 'x'],
  });
}

async function checkAndNotify(monitorId) {
  const m = monitors.get(monitorId);
  if (!m || DONE_MONITOR_STATUSES.includes(m.status)) {
    if (m?.intervalId) clearInterval(m.intervalId);
    return;
  }
  if (m.isRunning) return;
  m.isRunning = true;

  // Slots can open while the store is closed, so this runs before the wait-time check.
  let bookingUnconfirmed = false;
  try {
    if (await recoverPendingTicket(m) || await tryAutoReserve(m)) {
      m.isRunning = false;
      if (monitors.has(monitorId)) persistMonitor(m);
      return;
    }
  } catch (err) {
    monitorLog(m, `自動訂位檢查失敗: ${err.message}`);
    bookingUnconfirmed = Boolean(m.pendingReservation || m.pendingTicket);
  }

  const now = new Date();
  const taipeiNow = new Date(now.toLocaleString('en-US', { timeZone: 'Asia/Taipei' }));
  const minutesUntilTarget = (m.targetAt - Date.now()) / 60000;
  const ts = taipeiNow.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' });

  try {
    // Re-check after await: monitor might have been cancelled
    if (!monitors.has(monitorId) || m.status === 'cancelled') return;

    // Checked before the store lookup so an outage or a closed store cannot keep an expired monitor alive.
    if (minutesUntilTarget < -30) {
      await failMonitor(m);
      return;
    }

    const stores = await getMonitorStores();
    const store = stores.find(s => s.id === m.storeid);
    // Another monitor of the same meal may have stopped this one while the list was loading.
    if (DONE_MONITOR_STATUSES.includes(m.status)) return;

    if (!store) { m.logs.push(`[${ts}] 找不到店面`); if (m.logs.length > MAX_MONITOR_LOGS) m.logs.shift(); return; }

    const waitMinutes = store.wait || 0;
    m.lastWait = waitMinutes;

    if (store.storeStatus === 'CLOSED') {
      m.status = 'waiting';
      m.logs.push(`[${ts}] ${store.name} 未營業 | 目標還有 ${Math.round(minutesUntilTarget)}分`);
      if (m.logs.length > MAX_MONITOR_LOGS) m.logs.shift();
      return;
    }

    m.status = 'monitoring';
    m.logs.push(`[${ts}] ${store.name} | 等候 ${waitMinutes}分 | 目標還有 ${Math.round(minutesUntilTarget)}分`);
    if (m.logs.length > MAX_MONITOR_LOGS) m.logs.shift();

    let shouldNotify = false;
    let notifyTitle = '';
    let notifyMessage = '';

    const earlyMin = m.earlyWindow ?? 10;
    const lateMin = m.lateWindow ?? 5;

    if (waitMinutes === 0 && minutesUntilTarget <= earlyMin && minutesUntilTarget >= -lateMin) {
      // No queue — just go eat
      shouldNotify = true;
      const arriveIn = Math.max(0, Math.round(minutesUntilTarget));
      notifyTitle = `壽司郎 ${store.name} - 現在沒人排隊！`;
      notifyMessage = `🍣 ${store.name}\n🎉 目前無需等候，直接去吃！\n👥 ${m.adult}大${m.child}小\n⏱️ 目標時間 ${m.targetDate || ''} ${m.targetTime}，約 ${arriveIn} 分鐘後`;
      m.logs.push(`[${ts}] 無人排隊，直接去吃！(目標 ${arriveIn}分後)`);
    } else if (waitMinutes > 0) {
      // Has queue — seated at now + wait, which must fall inside the early/late window
      if (minutesUntilTarget <= waitMinutes + earlyMin && minutesUntilTarget >= waitMinutes - lateMin) {
        shouldNotify = true;
        const arriveIn = Math.round(waitMinutes);
        notifyTitle = `壽司郎 ${store.name} - 現在去抽號！`;
        notifyMessage = `🍣 ${store.name}\n⏰ 目前等候 ${waitMinutes} 分鐘\n👥 ${m.adult}大${m.child}小\n⏱️ 抽號後約 ${arriveIn} 分鐘入座（目標 ${m.targetDate || ''} ${m.targetTime}）\n\n請立即打開壽司郎 APP 按「立即前往」抽號！`;
        m.logs.push(`[${ts}] 最佳時機！抽號等 ${waitMinutes}分 → 約 ${arriveIn}分後入座`);
      }
    }

    if (shouldNotify && m.autoTicket) {
      if (!monitors.has(monitorId) || m.status === 'cancelled') return;
      // The booking may exist, so hold the ticket until a later poll can confirm it.
      if (bookingUnconfirmed) {
        await holdAutoTicket(m, waitMinutes);
        return;
      }
      const attempt = await takeAutoTicket(m);
      if (attempt.done) return;
      // Retry on the next poll if it still falls inside the window; otherwise tell the user to act.
      if (m.autoTicket && minutesUntilTarget - m.pollInterval / 60 >= waitMinutes - lateMin) return;
      notifyMessage += `\n\n⚠️ 自動抽號未成功：${attempt.reason}`;
    }

    if (shouldNotify) {
      if (!monitors.has(monitorId) || m.status === 'cancelled') return;

      try {
        await sendNtfyNotification(m.ntfyTopic, {
          title: notifyTitle,
          message: notifyMessage,
          priority: 5,
          tags: ['sushi', 'bell'],
        });
        m.status = 'notified';
        m.logs.push(`[${ts}] 已發送 ntfy 通知`);
      } catch (err) {
        m.logs.push(`[${ts}] ntfy 通知失敗: ${err.message}`);
        m.status = 'failed';
      }
      clearInterval(m.intervalId);
    } else if (minutesUntilTarget < -Math.max(5, lateMin)) {
      await failMonitor(m);
    } else if (!m.lateWarned && waitMinutes > 0 && minutesUntilTarget < waitMinutes - lateMin) {
      await warnTooLate(m, waitMinutes, minutesUntilTarget);
    }
  } catch (err) {
    m.logs.push(`[${ts}] 錯誤: ${err.message}`);
    if (m.logs.length > MAX_MONITOR_LOGS) m.logs.shift();
  } finally {
    m.isRunning = false;
    if (monitors.has(monitorId)) persistMonitor(m);
  }
}

// --- Cleanup ---
const cleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [storageKey, session] of sessions) {
    if (session.expiresAt < now) deleteSessionByStorageKey(storageKey);
  }
  for (const [id, m] of monitors) {
    if (DONE_MONITOR_STATUSES.includes(m.status) && new Date(m.finishedAt ?? m.createdAt).getTime() < now - FINISHED_MONITOR_TTL_MS) {
      clearInterval(m.intervalId);
      monitors.delete(id);
      deletePersistedMonitor(id);
    }
  }
  // Clean old login attempts
  for (const [ip, entry] of loginAttempts) {
    if (now > entry.resetAt) loginAttempts.delete(ip);
  }
  for (const [ip, entry] of guestMonitorAttempts) {
    if (now > entry.resetAt) guestMonitorAttempts.delete(ip);
  }
}, 3600000);
cleanupInterval.unref();

function restorePersistedMonitors() {
  const now = Date.now();
  for (const [id, record] of Object.entries(db.monitors)) {
    if (!record || !record.monitorId) {
      delete db.monitors[id];
      continue;
    }

    const isDone = DONE_MONITOR_STATUSES.includes(record.status);
    const finishedAt = new Date(record.finishedAt ?? record.createdAt).getTime();
    if (isDone && Number.isFinite(finishedAt) && finishedAt < now - FINISHED_MONITOR_TTL_MS) {
      delete db.monitors[id];
      continue;
    }

    const pollSec = Math.max(30, Math.min(300, validInt(record.pollInterval) ?? 60));
    if (!validTimeValue(record.targetTime) || !Number.isFinite(record.targetAt)) {
      delete db.monitors[id];
      continue;
    }
    if (!validDateValue(record.targetDate)) record.targetDate = taipeiDateFromTimestamp(record.targetAt);
    if (!record.ownerType || !record.ownerId) {
      const legacyOwner = record.accountKey || accountKey(record.accountEmail);
      if (!legacyOwner) {
        delete db.monitors[id];
        continue;
      }
      record.ownerType = 'account';
      record.ownerId = legacyOwner;
    }
    delete record.sessionId;
    delete record.accountKey;
    delete record.accountEmail;
    const monitor = {
      ...record,
      pollInterval: pollSec,
      isRunning: false,
      logs: Array.isArray(record.logs) ? record.logs.slice(-MAX_MONITOR_LOGS) : [],
    };

    // Expired monitors are polled too, so the normal check fails them and sends the notification.
    if (!isDone) {
      monitor.intervalId = setInterval(() => checkAndNotify(monitor.monitorId), pollSec * 1000);
    }
    monitors.set(monitor.monitorId, monitor);
  }
  saveDb();
}

restorePersistedMonitors();

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`SushiRoad server running on http://localhost:${PORT}`);
  });
}

module.exports = {
  app, monitors, sessions, safeMonitor, sendNtfyNotification, SESSION_TTL_MS,
  sessionStorageKey, targetTimestamp, monitorStoreCache, checkAndNotify, restorePersistedMonitors, summarizeDiningHours,
  _setDeviceForTest: (device) => { db.device = device; },
};
