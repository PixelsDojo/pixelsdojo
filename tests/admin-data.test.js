// tests/admin-data.test.js — /admin/analytics-data and /admin/users-data
// (the Analytics and Users tabs of the admin dashboard)

var test = require('node:test');
var assert = require('node:assert');
var spawn = require('node:child_process').spawn;
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');

var ROOT = path.resolve(__dirname, '..');
var sqlite3 = require(path.join(ROOT, 'node_modules', 'sqlite3'));
var helpers = require(path.join(ROOT, 'routes', 'admin-data.js'))._internal;
// own port range, so it never clashes with the other test files that start servers
var PORT = 40100 + Math.floor(Math.random() * 90);
var BASE = 'http://127.0.0.1:' + PORT;
var DAY_MS = 24 * 60 * 60 * 1000;

function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }
function isoDay(d) { return d.toISOString().slice(0, 10); }

// ── unit: helpers ─────────────────────────────────────────────
test('referrerSite: reduces referrers to a site name and drops our own pages', function() {
  assert.strictEqual(helpers.referrerSite(''), 'Direct / none');
  assert.strictEqual(helpers.referrerSite('https://www.google.com/search?q=secret'), 'google.com');
  assert.strictEqual(helpers.referrerSite('https://t.co/abc?x=1'), 't.co');
  assert.strictEqual(helpers.referrerSite('https://www.pixelsdojo.xyz/news'), null);
  assert.strictEqual(helpers.referrerSite('https://pixelsdojo-production.up.railway.app/'), null);
  assert.strictEqual(helpers.referrerSite('javascript:alert(1)'), 'Other');
  assert.strictEqual(helpers.referrerSite('not a url <b>'), 'Other');
});

test('fillDays: always 30 ascending UTC days, zero where nothing happened', function() {
  var now = new Date();
  var out = helpers.fillDays([{ date: isoDay(new Date(now.getTime() - 2 * DAY_MS)), page_views: 5, visitors: 2 }], 30, now);
  assert.strictEqual(out.length, 30);
  assert.strictEqual(out[29].date, isoDay(now));
  assert.strictEqual(out[0].date, isoDay(new Date(now.getTime() - 29 * DAY_MS)));
  assert.deepStrictEqual(out[27], { date: isoDay(new Date(now.getTime() - 2 * DAY_MS)), page_views: 5, visitors: 2 });
  assert.deepStrictEqual(out[28], { date: isoDay(new Date(now.getTime() - 1 * DAY_MS)), page_views: 0, visitors: 0 });
});

// ── integration: a real server in a temp dir ──────────────────
var srv = { child: null, dir: null, log: '', exited: null };

function startServer() {
  srv.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-admin-data-test-'));
  srv.child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: srv.dir,
    env: { PATH: process.env.PATH, HOME: process.env.HOME || srv.dir, PORT: String(PORT), NEWS_FEED_URL: 'http://127.0.0.1:9/feed' }
  });
  srv.child.stdout.on('data', function(d) { srv.log += d.toString(); });
  srv.child.stderr.on('data', function(d) { srv.log += d.toString(); });
  srv.child.on('exit', function(code) { srv.exited = code === null ? 'signal' : code; });
}
async function waitForServer() {
  var deadline = Date.now() + 30000;
  while (srv.log.indexOf('Server running on port') === -1) {
    if (srv.exited !== null) throw new Error('server exited\n' + srv.log);
    if (Date.now() > deadline) throw new Error('timeout\n' + srv.log);
    await sleep(100);
  }
  await sleep(1500); // let the table set-up queries finish
}
async function stopServer() {
  if (srv.child && srv.exited === null) {
    await new Promise(function(resolve) { srv.child.on('exit', resolve); srv.child.kill('SIGTERM'); });
  }
  try { fs.rmSync(srv.dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

function dbRun(sql, params) {
  return new Promise(function(resolve, reject) {
    var d = new sqlite3.Database(path.join(srv.dir, 'pixels-dojo.db'));
    d.run(sql, params || [], function(err) { d.close(); if (err) reject(err); else resolve(); });
  });
}
function dbGet(sql) {
  return new Promise(function(resolve, reject) {
    var d = new sqlite3.Database(path.join(srv.dir, 'pixels-dojo.db'));
    d.get(sql, [], function(err, row) { d.close(); if (err) reject(err); else resolve(row); });
  });
}

async function register(username) {
  var r = await fetch(BASE + '/register', {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'username=' + username + '&email=' + username + '%40example.com&password=Passw0rd!x&display_name=' + username
  });
  assert.ok(r.status === 200 || r.status === 302, 'register ' + username + ' → ' + r.status);
}
async function login(username) {
  var r = await fetch(BASE + '/login', {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'username=' + username + '&password=Passw0rd!x'
  });
  assert.strictEqual(r.status, 302, 'login ' + username);
  return r.headers.getSetCookie().map(function(c) { return c.split(';')[0]; }).join('; ');
}
function getJson(p, cookie) {
  return fetch(BASE + p, { headers: cookie ? { Cookie: cookie } : {} });
}

var adminCookie = '';
var plainCookie = '';
var HOSTILE_PATH = '<img src=x onerror=alert(1)>';

test('set up: server, two accounts, and known visit data', async function() {
  startServer();
  await waitForServer();
  await register('plainuser');
  await register('adminuser');
  await dbRun("UPDATE users SET is_admin = 1 WHERE username = 'adminuser'");
  adminCookie = await login('adminuser');
  plainCookie = await login('plainuser');

  var seed = [
    ['v_a', '/',              'https://www.google.com/search?q=pixels', "datetime('now')", '127.0.0.1', 'ua'],
    ['v_a', '/news',          '',                                      "datetime('now')", '127.0.0.1', 'ua'],
    ['v_b', '/',              'https://t.co/abc?x=1',                  "datetime('now')", '127.0.0.1', 'ua'],
    ['v_c', '/',              'https://www.pixelsdojo.xyz/news',       "datetime('now', '-3 days')", '127.0.0.1', 'ua'],
    ['v_c', '/wiki/recipes',  'https://www.google.com/',               "datetime('now', '-3 days')", '127.0.0.1', 'ua'],
    ['v_d', '/old',           'https://old.example.com/',              "datetime('now', '-40 days')", '127.0.0.1', 'ua'],
    ['v_e', HOSTILE_PATH,     'javascript:alert(1)',                   "datetime('now')", '127.0.0.1', 'ua'],
    ['v_a', '/with-ip',       'https://www.google.com/',               "datetime('now')", '203.0.113.77', 'SecretAgent/9']
  ];
  for (var i = 0; i < seed.length; i++) {
    var s = seed[i];
    await dbRun('INSERT INTO analytics (visitor_id, page_path, referrer, user_agent, ip_address, created_at) VALUES (?, ?, ?, ?, ?, ' + s[3] + ')',
      [s[0], s[1], s[2], s[5], s[4]]);
  }
  // one real recorded visit, with a referrer
  var v = await fetch(BASE + '/news', { headers: { Cookie: 'visitor_id=v_http', Referer: 'https://news.ycombinator.com/item?id=1' } });
  assert.strictEqual(v.status, 200);
  await sleep(500);
});

test('refused when logged out and when logged in as a normal user (both endpoints)', async function() {
  var paths = ['/admin/analytics-data', '/admin/users-data'];
  for (var i = 0; i < paths.length; i++) {
    var anon = await getJson(paths[i]);
    assert.strictEqual(anon.status, 403, 'logged out ' + paths[i]);
    var plain = await getJson(paths[i], plainCookie);
    assert.strictEqual(plain.status, 403, 'normal user ' + paths[i]);
    var body = await plain.text();
    assert.ok(body.indexOf('visitors') === -1 && body.indexOf('adminuser') === -1, 'no data in the refusal');
  }
});

test('/admin/analytics-data: right shape and right numbers for an admin', async function() {
  var before = await dbGet('SELECT COUNT(*) AS n FROM analytics');
  var r = await getJson('/admin/analytics-data', adminCookie);
  assert.strictEqual(r.status, 200);
  assert.ok((r.headers.get('content-type') || '').indexOf('application/json') === 0);
  assert.strictEqual(r.headers.get('cache-control'), 'no-store');
  var d = await r.json();

  // totals since tracking began match the table; the admin's own visit adds nothing
  assert.strictEqual(d.overallStats.totalPageViews, before.n);
  var after = await dbGet('SELECT COUNT(*) AS n FROM analytics');
  assert.strictEqual(after.n, before.n, 'admin requests are not recorded');
  assert.ok(d.overallStats.totalUniqueVisitors >= 6 && d.overallStats.totalUniqueVisitors <= d.overallStats.totalPageViews);

  // today / week / month / 30 days: right keys, sensible order
  assert.ok(d.todayStats.todayPageViews >= 5, 'today has the seeded visits');
  assert.ok(d.weeklyStats.weeklyPageViews >= d.todayStats.todayPageViews + 2, 'week includes the -3 day visits');
  assert.ok(d.monthlyStats.monthlyPageViews >= d.todayStats.todayPageViews);
  assert.ok(d.todayStats.todayVisitors <= d.todayStats.todayPageViews);
  assert.strictEqual(d.last30Stats.last30PageViews, d.overallStats.totalPageViews - 1, 'the 40-day-old visit is outside 30 days');
  assert.ok(d.last30Stats.last30Visitors > 0);

  // tracking began on the oldest visit
  assert.strictEqual(d.trackingSince.slice(0, 10), isoDay(new Date(Date.now() - 40 * DAY_MS)));
  assert.ok(/Z$/.test(d.trackingSince) && /Z$/.test(d.lastRecorded));
  assert.strictEqual(d.timezone, 'UTC');

  // top pages
  assert.ok(Array.isArray(d.popularPages) && d.popularPages.length > 0);
  var root = d.popularPages.filter(function(p) { return p.page_path === '/'; })[0];
  assert.ok(root && root.views >= 3, '/ is counted');
  for (var i = 1; i < d.popularPages.length; i++) assert.ok(d.popularPages[i - 1].views >= d.popularPages[i].views, 'sorted by views');
  assert.ok(d.popularPages.some(function(p) { return p.page_path === HOSTILE_PATH; }), 'raw value returned (the page escapes it)');

  // top referrers (last 30 days, grouped by site)
  var refs = {};
  d.topReferrers.forEach(function(x) { refs[x.referrer] = x.visits; });
  assert.strictEqual(refs['google.com'], 3);
  assert.strictEqual(refs['t.co'], 1);
  assert.strictEqual(refs['news.ycombinator.com'], 1);
  assert.strictEqual(refs['Other'], 1);
  assert.ok(refs['Direct / none'] >= 2);
  assert.ok(!refs.hasOwnProperty('pixelsdojo.xyz') && !refs.hasOwnProperty('www.pixelsdojo.xyz'), 'own site is not a referrer');
  assert.ok(!refs.hasOwnProperty('old.example.com'), 'outside the 30 days');
  assert.ok(d.topReferrers.length <= 10);

  // daily chart: 30 UTC days, ascending, zero-filled
  assert.strictEqual(d.dailyStats.length, 30);
  assert.strictEqual(d.dailyStats[29].date, isoDay(new Date()));
  assert.strictEqual(d.dailyStats[0].date, isoDay(new Date(Date.now() - 29 * DAY_MS)));
  var threeAgo = d.dailyStats.filter(function(x) { return x.date === isoDay(new Date(Date.now() - 3 * DAY_MS)); })[0];
  assert.deepStrictEqual({ page_views: threeAgo.page_views, visitors: threeAgo.visitors }, { page_views: 2, visitors: 1 });
  assert.strictEqual(d.dailyStats[10].page_views, 0);

  // recent activity: newest first, ISO time, only path + time
  assert.ok(d.recentActivity.length > 0 && d.recentActivity.length <= 20);
  d.recentActivity.forEach(function(a) {
    assert.deepStrictEqual(Object.keys(a).sort(), ['created_at', 'page_path']);
    assert.ok(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(a.created_at), a.created_at);
  });
});

test('/admin/analytics-data never contains IPs, user agents, visitor ids or full referrer URLs', async function() {
  var text = await (await getJson('/admin/analytics-data', adminCookie)).text();
  ['203.0.113.77', '127.0.0.1', 'SecretAgent', 'ip_address', 'user_agent', 'visitor_id', 'v_a', 'v_http',
   'q=pixels', 'x=1', 'item?id=1', '/search', 'https://www.google.com', 'password', 'nonce'].forEach(function(bad) {
    assert.ok(text.indexOf(bad) === -1, 'response leaks: ' + bad);
  });
});

test('/admin/users-data: right shape for an admin, and no secrets', async function() {
  var r = await getJson('/admin/users-data', adminCookie);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers.get('cache-control'), 'no-store');
  var text = await r.text();
  var d = JSON.parse(text);
  assert.ok(Array.isArray(d.users) && d.users.length >= 2);
  assert.ok(d.total >= d.users.length);
  d.users.forEach(function(u) {
    assert.deepStrictEqual(Object.keys(u).sort(), ['created_at', 'display_name', 'email', 'id', 'is_admin', 'is_contributor', 'username']);
    assert.strictEqual(typeof u.id, 'number');
    assert.ok(u.is_admin === 0 || u.is_admin === 1);
    assert.ok(u.is_contributor === 0 || u.is_contributor === 1);
  });
  var a = d.users.filter(function(u) { return u.username === 'adminuser'; })[0];
  var p = d.users.filter(function(u) { return u.username === 'plainuser'; })[0];
  assert.ok(a && a.is_admin === 1 && a.email === 'adminuser@example.com');
  assert.ok(p && p.is_admin === 0 && p.is_contributor === 0);
  ['password', '$2b$', '$2a$', 'nonce', 'session', 'ronin_wallet', 'metamask_wallet', 'Passw0rd'].forEach(function(bad) {
    assert.ok(text.indexOf(bad) === -1, 'response leaks: ' + bad);
  });
});

test('admin page: a hostile page title cannot break out of the delete button', async function() {
  var evil = 'x"><img src=x onerror=alert(7)>\');alert(8);//';
  await dbRun("INSERT INTO pages (slug, title, content, category, status) VALUES ('evil-title', ?, 'c', 'startup', 'published')", [evil]);
  var html = await (await getJson('/admin', adminCookie)).text();
  assert.ok(html.indexOf('<img src=x onerror=alert(7)>') === -1, 'raw tag from the title is in the page');
  var start = html.indexOf('onclick="deletePage(');
  assert.ok(start !== -1);
  var rows = html.split('onclick="deletePage(').slice(1).filter(function(r) { return r.indexOf('&lt;img src=x onerror=alert(7)&gt;') !== -1; });
  assert.strictEqual(rows.length, 1, 'the title is shown HTML-escaped inside the attribute');
});

test('tear down', async function() {
  await stopServer();
  assert.ok(srv.log.indexOf('[admin-data]') === -1, 'no errors logged by the data routes\n' + srv.log.slice(-500));
});
