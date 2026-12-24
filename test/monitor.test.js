const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sushiroad-test-'));
process.env.SUSHIROAD_DB = path.join(testDir, 'db.json');

const { app, monitors, sessions, sessionStorageKey, targetTimestamp, monitorStoreCache, checkAndNotify, restorePersistedMonitors, summarizeDiningHours } = require('../server');

let server;
let port;
let originalFetch;

function request(method, route, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ method, port, path: route, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null }));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function futureTarget(minutes = 60) {
  const date = new Date(Date.now() + minutes * 60000);
  return {
    targetDate: date.toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' }),
    targetTime: date.toLocaleTimeString('en-GB', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hour12: false }),
  };
}

// Full slots spanning whole days, so targets at any time of day pass the dining-hours check.
function openAllDay() {
  return [0, 1, 2, 3].flatMap(offset => {
    const date = new Date(Date.now() + offset * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' }).replace(/-/g, '');
    return ['000000', '235900'].map(start => ({ date, start, availability: 'UNAVAILABLE' }));
  });
}

function mockExternalFetch(ntfyStatus = 200, store = { id: 123, name: '測試店', wait: 0, storeStatus: 'CLOSED' }) {
  const ntfyPayloads = [];
  monitorStoreCache.stores = null;
  monitorStoreCache.fetchedAt = 0;
  monitorStoreCache.inFlight = null;
  global.fetch = async (url, options = {}) => {
    if (url === 'https://ntfy.sh') {
      ntfyPayloads.push(JSON.parse(options.body));
      return new Response('', { status: ntfyStatus });
    }
    if (String(url).includes('/info/storelist')) {
      return new Response(JSON.stringify([store]), { status: 200 });
    }
    if (String(url).includes('/info/reservationtimeslots')) {
      return new Response(JSON.stringify(openAllDay()), { status: 200 });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };
  return ntfyPayloads;
}

function addSession(sessionId, email) {
  sessions.set(sessionStorageKey(sessionId), {
    basicAuth: 'test',
    email,
    expiresAt: Date.now() + 60000,
  });
}

// Other tests leave active records in the database, so stop every timer before restoring over them.
function restoreMonitors() {
  for (const monitor of monitors.values()) clearInterval(monitor.intervalId);
  monitors.clear();
  restorePersistedMonitors();
}

async function removeMonitor(monitorId) {
  const monitor = monitors.get(monitorId);
  if (monitor?.intervalId) clearInterval(monitor.intervalId);
  monitors.delete(monitorId);
  await new Promise(resolve => setTimeout(resolve, 20));
}

before(async () => {
  originalFetch = global.fetch;
  server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  port = server.address().port;
});

after(async () => {
  for (const monitor of monitors.values()) clearInterval(monitor.intervalId);
  global.fetch = originalFetch;
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(testDir, { recursive: true, force: true });
});

test('monitor creation sends a start notification and exposes its topic', { concurrency: false }, async () => {
  const payloads = mockExternalFetch(200);
  addSession('session-success', 'success@example.com');
  const target = futureTarget();

  const created = await request('POST', '/api/monitor', {
    sessionId: 'session-success',
    storeid: 123,
    storeName: '測試店',
    ...target,
    ntfyTopic: 'success-sushiroad',
  });

  assert.equal(created.status, 200);
  assert.equal(created.body.ntfyTopic, 'success-sushiroad');
  assert.equal(created.body.startNotificationSent, true);
  assert.equal(payloads[0].topic, 'success-sushiroad');
  assert.equal(payloads[0].click, 'shortcuts://run-shortcut?name=Open%20Sushiro');
  assert.match(payloads[0].title, /測試店.*監控已啟動/);
  assert.match(payloads[0].message, new RegExp(created.body.monitorId));

  const listed = await request('GET', '/api/monitors?sessionId=session-success');
  assert.equal(listed.status, 200);
  assert.equal(listed.body[0].ntfyTopic, 'success-sushiroad');

  addSession('session-other', 'other@example.com');
  const otherAccount = await request('GET', '/api/monitors?sessionId=session-other');
  assert.deepEqual(otherAccount.body, []);

  await removeMonitor(created.body.monitorId);
  sessions.delete(sessionStorageKey('session-success'));
  sessions.delete(sessionStorageKey('session-other'));
});

test('ntfy HTTP errors are reported while monitoring continues', { concurrency: false }, async () => {
  const payloads = mockExternalFetch(503);
  addSession('session-failure', 'failure@example.com');
  const target = futureTarget();

  const created = await request('POST', '/api/monitor', {
    sessionId: 'session-failure',
    storeid: 123,
    storeName: '測試店',
    ...target,
    ntfyTopic: 'failure-sushiroad',
  });

  assert.equal(created.status, 200);
  assert.equal(created.body.startNotificationSent, false);
  assert.equal(payloads.length, 1);
  assert.equal(monitors.has(created.body.monitorId), true);
  assert.match(monitors.get(created.body.monitorId).logs[0], /啟動通知發送失敗: ntfy HTTP 503/);

  await removeMonitor(created.body.monitorId);
  sessions.delete(sessionStorageKey('session-failure'));
});

test('guest token can create, list, inspect, and cancel only its own monitor', { concurrency: false }, async () => {
  mockExternalFetch(200);
  const guestToken = 'A'.repeat(43);
  const otherToken = 'B'.repeat(43);
  const auth = { Authorization: `Bearer ${guestToken}` };
  const target = futureTarget();

  const created = await request('POST', '/api/monitor', {
    storeid: 123,
    storeName: '訪客測試店',
    adult: 3,
    child: 1,
    ...target,
    ntfyTopic: 'guest-topic',
  }, auth);

  assert.equal(created.status, 200);
  assert.match(created.body.monitorId, /^[A-Za-z0-9_-]{22}$/);

  const listed = await request('GET', '/api/monitors', null, auth);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.length, 1);
  assert.equal(listed.body[0].adult, 3);
  assert.equal(listed.body[0].ownerId, undefined);
  assert.equal(listed.body[0].ownerType, undefined);

  const inspected = await request('GET', `/api/monitor/${created.body.monitorId}`, null, auth);
  assert.equal(inspected.status, 200);

  const hidden = await request('GET', `/api/monitor/${created.body.monitorId}`, null, { Authorization: `Bearer ${otherToken}` });
  assert.equal(hidden.status, 404);
  const forbiddenDelete = await request('DELETE', `/api/monitor/${created.body.monitorId}`, null, { Authorization: `Bearer ${otherToken}` });
  assert.equal(forbiddenDelete.status, 404);
  assert.equal(monitors.has(created.body.monitorId), true);

  const rawDb = fs.readFileSync(process.env.SUSHIROAD_DB, 'utf8');
  assert.equal(rawDb.includes(guestToken), false);
  assert.equal(rawDb.includes('guest-monitor:v1'), false);

  const cancelled = await request('DELETE', `/api/monitor/${created.body.monitorId}`, null, auth);
  assert.equal(cancelled.status, 200);
  assert.equal(monitors.has(created.body.monitorId), false);
});

test('monitor credentials and guest input are validated', { concurrency: false }, async () => {
  mockExternalFetch(200);
  const token = 'C'.repeat(43);

  assert.equal((await request('GET', '/api/monitors')).status, 401);
  assert.equal((await request('GET', '/api/monitors', null, { Authorization: 'Bearer short' })).status, 401);

  addSession('both-session', 'both@example.com');
  const target = futureTarget();
  const both = await request('POST', '/api/monitor', {
    sessionId: 'both-session',
    storeid: 123,
    storeName: '測試店',
    adult: 2,
    child: 0,
    ...target,
    ntfyTopic: 'both-topic',
  }, { Authorization: `Bearer ${token}` });
  assert.equal(both.status, 400);
  sessions.delete(sessionStorageKey('both-session'));

  const invalid = await request('POST', '/api/monitor', {
    storeid: 123,
    storeName: '測試店',
    adult: 0,
    child: 0,
    targetDate: '2026-02-30',
    targetTime: '99:99',
    ntfyTopic: 'guest-topic',
  }, { Authorization: `Bearer ${token}` });
  assert.equal(invalid.status, 400);
});

test('explicit dates prevent silent next-day rollover and impossible wait targets', { concurrency: false }, async () => {
  const token = 'D'.repeat(43);
  const auth = { Authorization: `Bearer ${token}` };
  const payloads = mockExternalFetch(200, { id: 123, name: '測試店', wait: 130, storeStatus: 'OPEN' });

  const past = futureTarget(-60);
  const rejectedPast = await request('POST', '/api/monitor', {
    storeid: 123, storeName: '測試店', adult: 2, child: 0,
    ...past, ntfyTopic: 'date-test-topic',
  }, auth);
  assert.equal(rejectedPast.status, 400);
  assert.match(rejectedPast.body.error, /已經過/);

  const tooSoon = futureTarget(30);
  const rejectedWait = await request('POST', '/api/monitor', {
    storeid: 123, storeName: '測試店', adult: 2, child: 0,
    ...tooSoon, ntfyTopic: 'date-test-topic',
  }, auth);
  assert.equal(rejectedWait.status, 400);
  assert.match(rejectedWait.body.error, /目前等候約 130 分鐘/);
  assert.equal(payloads.length, 0);

  const tomorrow = futureTarget(24 * 60);
  const created = await request('POST', '/api/monitor', {
    storeid: 123, storeName: '測試店', adult: 2, child: 0,
    ...tomorrow, ntfyTopic: 'date-test-topic',
  }, auth);
  assert.equal(created.status, 200);
  const monitor = monitors.get(created.body.monitorId);
  assert.equal(monitor.targetDate, tomorrow.targetDate);
  assert.equal(monitor.targetAt, targetTimestamp(tomorrow.targetDate, tomorrow.targetTime));
  await removeMonitor(created.body.monitorId);
});

test('dining hours come from the slot grid and cover elapsed slots of today', () => {
  const slot = (date, start) => ({ date, start, availability: 'UNAVAILABLE' });
  const slots = [
    slot('20261225', '210000'), slot('20261225', '103000'),
    slot('20261227', '110000'), slot('20261227', '203000'),
  ];
  const evening = summarizeDiningHours(slots, '2026-12-24');
  assert.deepEqual(evening['2026-12-25'], { first: '10:30', last: '21:00' });
  assert.equal(evening['2026-12-26'], undefined);
  assert.deepEqual(evening['2026-12-24'], { first: '10:30', last: '21:00' });

  const afternoon = summarizeDiningHours([slot('20261224', '150000'), slot('20261224', '200000'), ...slots], '2026-12-24');
  assert.deepEqual(afternoon['2026-12-24'], { first: '10:30', last: '20:00' });
});

test('monitors are rejected outside the dining hours of the store', { concurrency: false }, async () => {
  mockExternalFetch(200);
  const baseFetch = global.fetch;
  const day = offset => new Date(Date.now() + offset * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' });
  let slots = ['110000', '210000'].map(start => ({ date: day(1).replace(/-/g, ''), start, availability: 'UNAVAILABLE' }));
  global.fetch = async (url, options) => String(url).includes('/info/reservationtimeslots')
    ? new Response(JSON.stringify(slots), { status: 200 })
    : baseFetch(url, options);
  const create = (targetDate, targetTime) => request('POST', '/api/monitor', {
    sessionId: 'hours', storeid: 123, storeName: '測試店', targetDate, targetTime, ntfyTopic: 'hours-test',
  });
  addSession('hours', 'hours@example.com');

  for (const time of ['10:59', '21:01']) {
    const rejected = await create(day(1), time);
    assert.equal(rejected.status, 400);
    assert.match(rejected.body.error, /11:00～21:00/);
  }
  const closedDay = await create(day(2), '12:00');
  assert.equal(closedDay.status, 400);
  assert.match(closedDay.body.error, /沒有開放/);

  for (const time of ['11:00', '21:00']) {
    const accepted = await create(day(1), time);
    assert.equal(accepted.status, 200);
    await removeMonitor(accepted.body.monitorId);
  }

  slots = [];
  assert.equal((await create(day(1), '12:00')).status, 500);
});

test('Taipei target timestamps validate calendar dates and cross midnight explicitly', () => {
  assert.equal(targetTimestamp('2026-02-30', '12:00'), null);
  assert.equal(targetTimestamp('2028-02-29', '12:00'), Date.parse('2028-02-29T12:00:00+08:00'));
  const beforeMidnight = Date.parse('2026-12-31T23:58:00+08:00');
  const afterMidnight = targetTimestamp('2027-01-01', '00:10');
  assert.equal((afterMidnight - beforeMidnight) / 60000, 12);
});

// 15-minute-aligned target, matching the slot grid of the upstream API.
function slotTarget() {
  const targetAt = Math.ceil((Date.now() + 24 * 3600000) / 900000) * 900000;
  const local = offset => new Date(targetAt + offset * 60000 + 8 * 3600000).toISOString();
  const slot = (offset, availability = 'AVAILABLE') => ({
    storeId: '123',
    date: local(offset).slice(0, 10).replace(/-/g, ''),
    start: `${local(offset).slice(11, 16).replace(':', '')}00`,
    end: `${local(offset + 15).slice(11, 16).replace(':', '')}00`,
    availability,
  });
  return { target: { targetDate: local(0).slice(0, 10), targetTime: local(0).slice(11, 16) }, slot };
}

function mockReservationApi({ slots, reserve }) {
  const payloads = mockExternalFetch(200);
  const baseFetch = global.fetch;
  const api = { payloads, posts: [], open: [] };
  global.fetch = async (url, options = {}) => {
    const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
    if (String(url).includes('/info/reservationtimeslots')) return json([...openAllDay(), ...slots]);
    if (String(url).includes('/remote_auth/opentickets')) return json({ RESERVATIONS: api.open });
    if (String(url).includes('/remote_auth/newreservation')) {
      const body = JSON.parse(options.body);
      api.posts.push({ ...body, authorization: options.headers.Authorization });
      const book = () => api.open.push({
        TICKET_DETAIL: { ticketId: 987654, number: 42, storeId: String(body.storeid), queueDate: body.date, start: body.time },
        STORE_INFO: { name: '測試店' },
      });
      const { data, status } = reserve(book);
      return json(data, status);
    }
    return baseFetch(url, options);
  };
  return api;
}

async function createAutoMonitor(sessionId, target, extra = {}) {
  addSession(sessionId, `${sessionId}@example.com`);
  const created = await request('POST', '/api/monitor', {
    sessionId, storeid: 123, storeName: '測試店', ...target, ntfyTopic: 'auto-test', autoReserve: true, ...extra,
  });
  assert.equal(created.status, 200);
  await settle();
  return created.body.monitorId;
}

const settle = () => new Promise(resolve => setTimeout(resolve, 50));
const e010 = { data: { code: 'E010' }, status: 500 };

test('auto-reserve books the closest slot inside the window even while the store is closed', { concurrency: false }, async () => {
  const { target, slot } = slotTarget();
  const api = mockReservationApi({
    slots: [slot(-30), slot(-15), slot(0, 'UNAVAILABLE'), slot(15), slot(30)],
    reserve: book => { book(); return e010; },
  });
  const id = await createAutoMonitor('auto-ok', target, { earlyWindow: 10, lateWindow: 15 });
  const monitor = monitors.get(id);

  assert.equal(api.posts.length, 1);
  assert.equal(api.posts[0].time, slot(15).start);
  assert.equal(api.posts[0].authorization, 'Basic test');
  assert.equal(monitor.status, 'reserved');
  assert.equal(monitor.reservation.checkinCode, '7654');
  assert.match(api.payloads.at(-1).title, /自動訂位成功/);
  await removeMonitor(id);
});

test('auto-reserve ignores declined and out-of-window slots', { concurrency: false }, async () => {
  const { target, slot } = slotTarget();
  const api = mockReservationApi({ slots: [slot(-15), slot(15)], reserve: () => e010 });
  const id = await createAutoMonitor('auto-skip', target, { earlyWindow: 10, lateWindow: 15, declinedSlots: [slot(15).start] });
  assert.equal(api.posts.length, 0);
  assert.equal(monitors.get(id).autoReserve, true);
  await removeMonitor(id);
});

test('auto-reserve stops on an existing reservation and can be switched back on', { concurrency: false }, async () => {
  const { target, slot } = slotTarget();
  let blocked = true;
  const api = mockReservationApi({
    slots: [slot(0)],
    reserve: book => {
      if (blocked) return { data: { code: 'E052' }, status: 500 };
      book();
      return e010;
    },
  });
  const id = await createAutoMonitor('auto-blocked', target);
  assert.equal(monitors.get(id).autoReserve, false);
  assert.equal(monitors.get(id).status, 'waiting');
  assert.match(api.payloads.at(-1).title, /自動訂位已停止/);

  blocked = false;
  const patched = await request('PATCH', `/api/monitor/${id}`, { sessionId: 'auto-blocked', autoReserve: true });
  assert.equal(patched.status, 200);
  await settle();
  assert.equal(monitors.get(id).status, 'reserved');
  await removeMonitor(id);
});

test('a booking whose response was lost is recovered without booking twice', { concurrency: false }, async () => {
  const { target, slot } = slotTarget();
  const slots = [slot(0)];
  const api = mockReservationApi({
    slots,
    reserve: book => { book(); slots[0].availability = 'UNAVAILABLE'; throw new Error('timeout'); },
  });
  const id = await createAutoMonitor('auto-lost', target);
  assert.equal(monitors.get(id).status, 'waiting');

  await request('PATCH', `/api/monitor/${id}`, { sessionId: 'auto-lost', autoReserve: true });
  await settle();
  assert.equal(api.posts.length, 1);
  assert.equal(monitors.get(id).status, 'reserved');
  await removeMonitor(id);
});

test('only consecutive booking rejections switch auto-reserve off', { concurrency: false }, async () => {
  const { target, slot } = slotTarget();
  const slots = [slot(0)];
  const api = mockReservationApi({ slots, reserve: () => ({ data: { code: 'E999' }, status: 500 }) });
  const id = await createAutoMonitor('auto-reject', target);
  const monitor = monitors.get(id);
  await checkAndNotify(id);
  assert.equal(monitor.reserveRejections, 2);

  slots[0].availability = 'UNAVAILABLE';
  await checkAndNotify(id);
  assert.equal(monitor.reserveRejections, 0);

  slots[0].availability = 'AVAILABLE';
  await checkAndNotify(id);
  await checkAndNotify(id);
  assert.equal(monitor.autoReserve, true);
  await checkAndNotify(id);
  assert.equal(monitor.autoReserve, false);
  assert.equal(api.posts.length, 5);
  await removeMonitor(id);
});

async function createPlainMonitor(sessionId, store) {
  const payloads = mockExternalFetch(200, store);
  addSession(sessionId, `${sessionId}@example.com`);
  const created = await request('POST', '/api/monitor', {
    sessionId, storeid: 123, storeName: '測試店', ...futureTarget(), ntfyTopic: 'fail-test', lateWindow: 15,
  });
  assert.equal(created.status, 200);
  await settle();
  const failures = () => payloads.filter(p => /監控失敗/.test(p.title));
  return { id: created.body.monitorId, monitor: monitors.get(created.body.monitorId), failures };
}

test('a monitor fails with one notification only after its late window ends', { concurrency: false }, async () => {
  const { id, monitor, failures } = await createPlainMonitor('fail-open', { id: 123, name: '測試店', wait: 40, storeStatus: 'OPEN' });
  monitor.targetAt = Date.now() - 10 * 60000;
  await checkAndNotify(id);
  assert.equal(monitor.status, 'monitoring');
  assert.equal(failures().length, 0);

  monitor.targetAt = Date.now() - 16 * 60000;
  await checkAndNotify(id);
  await checkAndNotify(id);
  assert.equal(monitor.status, 'failed');
  assert.equal(failures().length, 1);
  assert.match(failures()[0].message, /40 分鐘/);
  await removeMonitor(id);
});

test('an expired monitor fails with a notification even when the store list is unavailable', { concurrency: false }, async () => {
  const { id, monitor, failures } = await createPlainMonitor('fail-down');
  const baseFetch = global.fetch;
  global.fetch = async (url, options) => {
    if (String(url).includes('/info/storelist')) throw new Error('offline');
    return baseFetch(url, options);
  };
  monitorStoreCache.stores = null;
  monitorStoreCache.fetchedAt = 0;
  monitor.targetAt = Date.now() - 31 * 60000;
  await checkAndNotify(id);
  assert.equal(monitor.status, 'failed');
  assert.equal(failures().length, 1);
  await removeMonitor(id);
});

test('a monitor that expired while the service was down still sends its failure notification', { concurrency: false }, async () => {
  const { id, monitor, failures } = await createPlainMonitor('fail-restart');
  monitor.targetAt = Date.now() - 29 * 60000;
  await checkAndNotify(id);
  clearInterval(monitor.intervalId);
  monitors.delete(id);

  restoreMonitors();
  const restored = monitors.get(id);
  assert.notEqual(restored.status, 'failed');
  restored.targetAt -= 2 * 60000;
  await checkAndNotify(id);
  assert.equal(restored.status, 'failed');
  assert.equal(failures().length, 1);
  await removeMonitor(id);
});

test('guest monitors cannot enable auto-reserve', { concurrency: false }, async () => {
  mockExternalFetch(200);
  const created = await request('POST', '/api/monitor', {
    storeid: 123, storeName: '測試店', ...futureTarget(), ntfyTopic: 'guest-test', autoReserve: true,
  }, { Authorization: `Bearer ${'a'.repeat(43)}` });
  assert.equal(created.status, 403);
});

// ===== Auto-ticket (立即前往 / newticket) =====
const { _setDeviceForTest } = require('../server');

function addAccountSession(sessionId, email, customerId) {
  sessions.set(sessionStorageKey(sessionId), { basicAuth: 'test', email, customerId, expiresAt: Date.now() + 60000 });
}

// Store with no queue and a near target so the "go now" branch fires immediately.
function goNowMock({ newticket, store } = {}) {
  const base = { id: 777, name: '抽號店', wait: 0, storeStatus: 'OPEN', ...(store || {}) };
  monitorStoreCache.stores = null; monitorStoreCache.fetchedAt = 0; monitorStoreCache.inFlight = null;
  const api = { payloads: [], posts: [], open: [], cancels: [] };
  global.fetch = async (url, options = {}) => {
    const u = String(url);
    const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s });
    if (u === 'https://ntfy.sh') { api.payloads.push(JSON.parse(options.body)); return new Response('', { status: 200 }); }
    if (u.includes('/info/storelist')) return json([base]);
    if (u.includes('/info/reservationtimeslots')) return json(openAllDay());
    if (u.includes('/remote/newticket')) {
      const body = JSON.parse(options.body); api.posts.push(body);
      const r = (newticket || (() => ({ data: { ticketId: 563829370, number: '496', queueDate: '20261224', queueTime: '202407', wait: 50, status: 'WAITING' } })))(body, api);
      return json(r.data, r.status || 200);
    }
    if (u.includes('/remote/opentickets')) {
      const guid = new URL(u).searchParams.get('guid');
      return json({ TICKETS: api.open.filter(t => t._guid === guid).map(t => ({ TICKET_DETAIL: t })) });
    }
    if (u.includes('/remote/cancel')) { api.cancels.push(JSON.parse(options.body)); return json({ status: 'SUCCESS' }); }
    throw new Error('Unexpected fetch: ' + u);
  };
  return api;
}

async function createTicketMonitor(sessionId, api, extra = {}) {
  addAccountSession(sessionId, `${sessionId}@example.com`, '5577963');
  _setDeviceForTest({ deviceId: 'dev-test', fcmToken: 'tok-test', updatedAt: null });
  const d = new Date(Date.now() + 3 * 60000);
  const created = await request('POST', '/api/monitor', {
    sessionId, storeid: 777, storeName: '抽號店',
    targetDate: d.toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' }),
    targetTime: d.toLocaleTimeString('en-GB', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hour12: false }),
    ntfyTopic: 'tk-test', autoReserve: false, autoTicket: true, ...extra,
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.autoTicket, true);
  await new Promise(r => setTimeout(r, 60));
  return created.body.monitorId;
}

test('auto-ticket takes a go-now ticket at the optimal moment and sends the check-in code', { concurrency: false }, async () => {
  const api = goNowMock();
  const id = await createTicketMonitor('tk-ok', api);
  const m = monitors.get(id);
  assert.equal(api.posts.length, 1);
  assert.equal(api.posts[0].googleregistrationid, 'tok-test');
  assert.equal(api.posts[0].deviceId, 'dev-test');
  assert.equal(api.posts[0].customerid, '5577963');
  assert.equal(api.posts[0].storeid, 777);
  assert.equal(m.status, 'ticketed');
  assert.equal(m.ticket.ticketNo, '496');
  assert.equal(m.ticket.checkinCode, '9370');
  assert.match(api.payloads.at(-1).title, /已自動抽號/);
  assert.match(api.payloads.at(-1).message, /9370/);
  await removeMonitor(id);
});

test('a go-now ticket whose response was lost is recovered without taking a second', { concurrency: false }, async () => {
  const api = goNowMock({ newticket: (body, a) => {
    a.open.push({ _guid: body.guid, ticketId: 111222333, number: '77', queueDate: '20261224', queueTime: '120000', wait: 30, status: 'WAITING', storeId: '777' });
    throw new Error('timeout');
  }});
  const id = await createTicketMonitor('tk-lost', api);
  assert.equal(monitors.get(id).status, 'monitoring');
  // next poll recovers via opentickets(guid)
  await request('PATCH', `/api/monitor/${id}`, { sessionId: 'tk-lost', autoTicket: true });
  await new Promise(r => setTimeout(r, 60));
  const m = monitors.get(id);
  assert.equal(m.status, 'ticketed');
  assert.equal(m.ticket.checkinCode, '2333');
  assert.equal(api.posts.length, 1);
  await removeMonitor(id);
});

for (const booked of [true, false]) {
  test(`auto-ticket waits for an unconfirmed booking that ${booked ? 'succeeded' : 'failed'}`, { concurrency: false }, async () => {
    const api = goNowMock();
    const baseFetch = global.fetch;
    let lookupDown = true;
    let bookings = 0;
    let wanted;
    global.fetch = async (url, options = {}) => {
      const u = String(url);
      const json = (d, s = 200) => new Response(JSON.stringify(d), { status: s });
      if (u.includes('/info/reservationtimeslots')) {
        const monitor = [...monitors.values()].find(m => m.storeid === 777);
        if (bookings || !monitor) return json(openAllDay());
        const local = new Date(monitor.targetAt + 8 * 3600000).toISOString();
        return json([{ availability: 'AVAILABLE', date: local.slice(0, 10).replace(/-/g, ''), start: `${local.slice(11, 16).replace(':', '')}00` }]);
      }
      if (u.includes('/remote_auth/newreservation')) {
        bookings++;
        wanted = JSON.parse(options.body);
        throw new Error('timeout');
      }
      if (u.includes('/remote_auth/opentickets')) {
        if (lookupDown) return json({}, 503);
        return json({ RESERVATIONS: booked ? [{ TICKET_DETAIL: { ticketId: 987654, number: 42, storeId: '777', queueDate: wanted.date, start: wanted.time } }] : [] });
      }
      return baseFetch(url, options);
    };

    const id = await createTicketMonitor(`tk-hold-${booked}`, api, { autoReserve: true });
    const m = monitors.get(id);
    await checkAndNotify(id);
    assert.equal(bookings, 1);
    assert.equal(api.posts.length, 0);
    assert.equal(m.status, 'monitoring');
    assert.equal(api.payloads.filter(p => /訂位結果待確認/.test(p.title)).length, 1);

    lookupDown = false;
    await checkAndNotify(id);
    assert.equal(m.status, booked ? 'reserved' : 'ticketed');
    assert.equal(api.posts.length, booked ? 0 : 1);
    await removeMonitor(id);
  });
}

test('guest monitors cannot enable auto-ticket', { concurrency: false }, async () => {
  mockExternalFetch(200);
  const created = await request('POST', '/api/monitor', {
    storeid: 123, storeName: '測試店', ...futureTarget(), ntfyTopic: 'g-tk', autoTicket: true,
  }, { Authorization: `Bearer ${'b'.repeat(43)}` });
  assert.equal(created.status, 403);
});

const minutesFromNow = minutes => Date.now() + minutes * 60000;
const ticketBody = (body, extra = {}) => ({ ticketId: 700001, number: '12', wait: 20, status: 'WAITING', storeId: String(body.storeid), _guid: body.guid, ...extra });

test('a rejected auto-ticket is retried and the user is told to act after three rejections', { concurrency: false }, async () => {
  const api = goNowMock({ newticket: () => ({ data: { code: 'E999' }, status: 500 }) });
  const id = await createTicketMonitor('tk-retry', api);
  const m = monitors.get(id);
  assert.equal(m.status, 'monitoring');
  await checkAndNotify(id);
  assert.equal(m.status, 'monitoring');
  assert.equal(m.ticketRejections, 2);
  await checkAndNotify(id);
  assert.equal(m.status, 'notified');
  assert.equal(api.posts.length, 3);
  assert.match(api.payloads.at(-1).message, /自動抽號未成功：E999/);
  await removeMonitor(id);
});

test('a rejected auto-ticket notifies at once when the next poll would miss the window', { concurrency: false }, async () => {
  const api = goNowMock({ store: { wait: 0 }, newticket: () => ({ data: { code: 'E999' }, status: 500 }) });
  const id = await createTicketMonitor('tk-last', api, { lateWindow: 0, pollInterval: 300 });
  assert.equal(api.posts.length, 1);
  assert.equal(monitors.get(id).status, 'notified');
  await removeMonitor(id);
});

test('early and late windows bound the estimated seating time', { concurrency: false }, async () => {
  const api = goNowMock({ store: { wait: 40 } });
  const id = await createTicketMonitor('tk-window', api, { ...futureTarget(120), earlyWindow: 20, lateWindow: 5 });
  const m = monitors.get(id);
  m.targetAt = minutesFromNow(61);
  await checkAndNotify(id);
  assert.equal(api.posts.length, 0);
  m.targetAt = minutesFromNow(59);
  await checkAndNotify(id);
  assert.equal(api.posts.length, 1);
  assert.equal(m.status, 'ticketed');
  await removeMonitor(id);
});

test('a queue that is already too long sends one warning and keeps monitoring', { concurrency: false }, async () => {
  const api = goNowMock({ store: { wait: 60 } });
  const id = await createTicketMonitor('tk-late', api, { ...futureTarget(120), earlyWindow: 10, lateWindow: 5 });
  const m = monitors.get(id);
  m.targetAt = minutesFromNow(50);
  await checkAndNotify(id);
  await checkAndNotify(id);
  const warnings = api.payloads.filter(p => /可能趕不上/.test(p.title));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /晚 10 分鐘/);
  assert.equal(m.status, 'monitoring');
  assert.equal(api.posts.length, 0);
  await removeMonitor(id);
});

test('a ticket stops same-meal monitors of the account but not other meals or accounts', { concurrency: false }, async () => {
  const api = goNowMock({ store: { wait: 60 } });
  const far = futureTarget(180);
  const ids = [];
  for (const [session, extra] of [['tk-same', {}], ['tk-same', {}], ['tk-same', {}], ['tk-other', {}]]) {
    ids.push(await createTicketMonitor(session, api, { ...far, ...extra }));
  }
  const [first, sameMeal, otherMeal, otherAccount] = ids.map(id => monitors.get(id));
  first.targetAt = sameMeal.targetAt = otherAccount.targetAt = minutesFromNow(60);
  otherMeal.targetAt = minutesFromNow(60 + 4 * 60);
  await Promise.all([checkAndNotify(first.monitorId), checkAndNotify(sameMeal.monitorId)]);
  assert.equal(api.posts.length, 1);
  assert.deepEqual([first.status, sameMeal.status].sort(), ['cancelled', 'ticketed']);
  assert.ok(['waiting', 'monitoring'].includes(otherMeal.status));
  assert.ok(['waiting', 'monitoring'].includes(otherAccount.status));
  assert.match(api.payloads.at(-1).message, /已停止同時段的其他監控/);
  for (const id of ids) await removeMonitor(id);
});

test('an auto-ticket is listed for its account and only reported cancelled when it is', { concurrency: false }, async () => {
  let refuse = true;
  const api = goNowMock({ newticket: (body, a) => {
    const ticket = ticketBody(body);
    a.open.push(ticket);
    return { data: ticket };
  } });
  const baseFetch = global.fetch;
  global.fetch = async (url, options) => {
    if (!String(url).includes('/remote/cancel')) return baseFetch(url, options);
    api.cancels.push(JSON.parse(options.body));
    if (refuse) return new Response(JSON.stringify({ code: 'E777' }), { status: 500 });
    api.open.length = 0;
    return new Response(JSON.stringify({ status: 'SUCCESS' }), { status: 200 });
  };
  const id = await createTicketMonitor('tk-cancel', api);
  addAccountSession('tk-stranger', 'stranger@example.com', '1');

  const listed = await request('GET', '/api/tickets?sessionId=tk-cancel');
  assert.equal(listed.body.length, 1);
  assert.equal(listed.body[0].checkinCode, '0001');
  assert.equal(listed.body[0].storeName, '抽號店');
  assert.equal(listed.body[0].accountKey, undefined);
  assert.deepEqual((await request('GET', '/api/tickets?sessionId=tk-stranger')).body, []);
  assert.equal((await request('GET', '/api/tickets?sessionId=missing')).status, 401);

  const cancel = sessionId => request('POST', '/api/ticket/cancel', { sessionId, ticketId: '700001', storeid: '777' });
  assert.equal((await cancel('tk-stranger')).status, 404);
  assert.equal((await cancel('missing')).status, 401);
  assert.equal(api.cancels.length, 0);

  const refused = await cancel('tk-cancel');
  assert.equal(refused.status, 502);
  assert.match(refused.body.error, /E777/);
  assert.equal(monitors.get(id).status, 'ticketed');

  refuse = false;
  const done = await cancel('tk-cancel');
  assert.equal(done.status, 200);
  assert.equal(api.cancels.at(-1).ticketId, 700001);
  assert.ok(api.cancels.at(-1).guid);
  assert.equal(monitors.get(id).status, 'cancelled');
  assert.deepEqual((await request('GET', '/api/tickets?sessionId=tk-cancel')).body, []);
  await removeMonitor(id);
});

test('a refused reservation cancellation is reported as a failure', { concurrency: false }, async () => {
  const api = mockReservationApi({ slots: [], reserve: () => e010 });
  const baseFetch = global.fetch;
  global.fetch = async (url, options) => String(url).includes('/remote_auth/cancel')
    ? new Response(JSON.stringify({ code: 'E888' }), { status: 500 })
    : baseFetch(url, options);
  addSession('rs-cancel', 'rs-cancel@example.com');
  api.open.push({ TICKET_DETAIL: { ticketId: 800001, storeId: '123' } });
  const cancel = () => request('POST', '/api/ticket/cancel', { sessionId: 'rs-cancel', ticketId: '800001', storeid: '123' });
  assert.equal((await cancel()).status, 502);
  api.open.length = 0;
  assert.equal((await cancel()).status, 200);
});

test('a finished monitor is kept from the time it finished, not the time it was created', { concurrency: false }, async () => {
  const api = goNowMock();
  const id = await createTicketMonitor('tk-keep', api, futureTarget(120));
  const m = monitors.get(id);
  m.createdAt = new Date(Date.now() - 15 * 3600000).toISOString();
  m.targetAt = minutesFromNow(3);
  await checkAndNotify(id);
  assert.equal(m.status, 'ticketed');
  monitors.delete(id);
  restoreMonitors();
  assert.equal(monitors.get(id).ticket.ticketNo, '496');
  await removeMonitor(id);
});

test('an unreadable database stops startup and is left untouched', () => {
  const file = path.join(testDir, 'broken.json');
  const content = '{"sessions":{"keep":1},"monitors":{tru';
  fs.writeFileSync(file, content);
  const run = require('node:child_process').spawnSync(process.execPath, ['-e', "require('./server')"], {
    cwd: path.join(__dirname, '..'), env: { ...process.env, SUSHIROAD_DB: file }, encoding: 'utf8',
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /Refusing to start/);
  assert.equal(fs.readFileSync(file, 'utf8'), content);
});
