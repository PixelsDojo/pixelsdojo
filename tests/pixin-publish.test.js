// tests/pixin-publish.test.js — Pixin site publishing: GET /api/pixin/settings, POST /api/pixin/wiki/drafts/:id/publish
// across off / approval / auto, ownership, the daily cap, and the owner toggle on /admin/pixin.

var test = require('node:test');
var assert = require('node:assert');
var http = require('node:http');
var spawn = require('node:child_process').spawn;
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');

var ROOT = path.resolve(__dirname, '..');
var sqlite3 = require(path.join(ROOT, 'node_modules', 'sqlite3'));
var door = require(path.join(ROOT, 'routes', 'pixin-door.js'));
var PORT = 26100 + Math.floor(Math.random() * 80);
var TOKEN = 'publish-mode-door-token-0123456789abcdef01';
function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

test('publish mode helpers: unknown values fall back to approval; the daily limit defaults to 10', function() {
  assert.strictEqual(door.normalizePublishMode('off'), 'off');
  assert.strictEqual(door.normalizePublishMode('AUTO'), 'auto');
  assert.strictEqual(door.normalizePublishMode('approval'), 'approval');
  assert.strictEqual(door.normalizePublishMode(''), 'approval');
  assert.strictEqual(door.normalizePublishMode('nope'), 'approval');
  assert.strictEqual(door.dailyPublishLimitFrom({}), 10);
  assert.strictEqual(door.dailyPublishLimitFrom({ PIXIN_DAILY_PUBLISH_LIMIT: '3' }), 3);
  assert.strictEqual(door.dailyPublishLimitFrom({ PIXIN_DAILY_PUBLISH_LIMIT: '0' }), 10);
});

var srv = { child: null, dir: null, log: '', exited: null };
async function startServer(extraEnv) {
  srv.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pixin-publish-test-'));
  srv.log = '';
  srv.exited = null;
  var env = {
    PATH: process.env.PATH, HOME: process.env.HOME || srv.dir, PORT: String(PORT),
    NEWS_FEED_URL: 'http://127.0.0.1:9/feed', PIXIN_WIKI_TOKEN: TOKEN,
    PIXIN_DOOR_RATE_PER_MIN: '1000', PIXIN_PAGE_IMAGES_DIR: path.join(srv.dir, 'imgs')
  };
  Object.keys(extraEnv || {}).forEach(function(k) { env[k] = extraEnv[k]; });
  srv.child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: srv.dir, env: env });
  srv.child.stdout.on('data', function(d) { srv.log += d.toString(); });
  srv.child.stderr.on('data', function(d) { srv.log += d.toString(); });
  srv.child.on('exit', function(code) { srv.exited = code === null ? 'signal' : code; });
  var deadline = Date.now() + 30000;
  while (srv.log.indexOf('Server running on port') === -1) {
    if (srv.exited !== null) throw new Error('server exited\n' + srv.log);
    if (Date.now() > deadline) throw new Error('timeout\n' + srv.log);
    await sleep(100);
  }
  for (var i = 0; i < 80; i++) {
    try {
      var row = await dbGet("SELECT value FROM site_settings WHERE key = 'pixin_publish_mode'");
      var user = await dbGet("SELECT id FROM users WHERE username = 'lizzysims'");
      if (row && user) break;
    } catch (e) { /* tables are still being created */ }
    await sleep(100);
  }
  await sleep(400);
}
async function stopServer() {
  if (srv.child && srv.exited === null) await new Promise(function(resolve) { srv.child.on('exit', resolve); srv.child.kill('SIGTERM'); });
  try { fs.rmSync(srv.dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}
function dbAll(sql, params) {
  return new Promise(function(resolve, reject) {
    var d = new sqlite3.Database(path.join(srv.dir, 'pixels-dojo.db'));
    d.all(sql, params || [], function(err, rows) { d.close(); if (err) reject(err); else resolve(rows); });
  });
}
function dbGet(sql, params) {
  return new Promise(function(resolve, reject) {
    var d = new sqlite3.Database(path.join(srv.dir, 'pixels-dojo.db'));
    d.get(sql, params || [], function(err, row) { d.close(); if (err) reject(err); else resolve(row); });
  });
}
function dbRun(sql, params) {
  return new Promise(function(resolve, reject) {
    var d = new sqlite3.Database(path.join(srv.dir, 'pixels-dojo.db'));
    d.run(sql, params || [], function(err) { d.close(); if (err) reject(err); else resolve(); });
  });
}
function request(method, p, body, headers) {
  return new Promise(function(resolve, reject) {
    var h = Object.assign({}, headers || {});
    if (body) h['Content-Length'] = Buffer.byteLength(body);
    var r = http.request({ host: '127.0.0.1', port: PORT, path: p, method: method, headers: h }, function(res) {
      var chunks = [];
      res.on('data', function(c) { chunks.push(c); });
      res.on('end', function() { resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }); });
    });
    r.on('error', reject);
    r.end(body);
  });
}
function doorCall(method, p, obj) {
  var body = obj === undefined ? undefined : Buffer.from(JSON.stringify(obj));
  var headers = { Authorization: 'Bearer ' + TOKEN };
  if (body) headers['Content-Type'] = 'application/json';
  return request(method, '/api/pixin' + p, body, headers);
}
var GOOD_DRAFT = {
  title: 'Zorblaxium watering guide',
  summary: 'How to water Zorblaxium crops the simple way, step by step, in Pixels.',
  category: 'Farming', difficulty: 'Beginner', keywords: ['Zorblaxium', 'watering'],
  blocks: [
    { type: 'tldr', text: 'Water Zorblaxium daily. See [Farming basics](https://www.pixelsdojo.xyz/pages/farming-basics).' },
    { type: 'h2', text: 'How to water' },
    { type: 'p', text: 'Zorblaxium crops need water every day. Do not skip a day or growth stops. This text has more than enough words to count as a real guide for readers.' }
  ]
};
async function makeDraft(title) {
  var body = Object.assign({}, GOOD_DRAFT, { title: title || GOOD_DRAFT.title });
  var r = await doorCall('POST', '/wiki/drafts', body);
  assert.strictEqual(r.status, 201, r.body);
  return JSON.parse(r.body);
}
async function setMode(mode) {
  await dbRun("INSERT INTO site_settings (key, value, updated_at) VALUES ('pixin_publish_mode', ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP", [mode]);
}
async function register(username) {
  var r = await fetch('http://127.0.0.1:' + PORT + '/register', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'username=' + username + '&email=' + username + '%40example.com&password=Passw0rd!x&display_name=' + username });
  assert.ok(r.status === 200 || r.status === 302);
}
async function login(username) {
  var l = await fetch('http://127.0.0.1:' + PORT + '/login', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'username=' + username + '&password=Passw0rd!x' });
  assert.strictEqual(l.status, 302);
  return l.headers.getSetCookie().map(function(c) { return c.split(';')[0]; }).join('; ');
}
var BROWSER = { Origin: 'https://www.pixelsdojo.xyz', 'Sec-Fetch-Site': 'same-origin', 'X-Forwarded-Host': 'www.pixelsdojo.xyz', 'X-Forwarded-Proto': 'https' };
var cookie = '';
var lizzyDraftId = 0;
var lizzyLiveId = 0;

test('set up: default publish_mode is approval, a human draft, and a published human page', async function() {
  await startServer();
  var seeded = await dbGet("SELECT value FROM site_settings WHERE key = 'pixin_publish_mode'");
  assert.ok(seeded && seeded.value === 'approval', 'seeded default is approval');
  await dbRun("INSERT INTO pages (slug, title, content, category, difficulty, summary, author_id, status, created_at, updated_at) VALUES ('farming-basics', 'Farming basics', '<h2>Soil</h2><p>Plant seeds in soil.</p>', 'Farming', 'Beginner', 'How farming works in Pixels for new players.', 1, 'published', datetime('now'), datetime('now'))");
  lizzyLiveId = (await dbGet("SELECT id FROM pages WHERE slug = 'farming-basics'")).id;
  await dbRun("INSERT INTO pages (slug, title, content, category, difficulty, summary, author_id, status, created_at, updated_at) VALUES ('human-secret-draft', 'Human secret draft', '<h2>Plan</h2><p>Not public.</p>', 'Farming', 'Beginner', 'A human draft.', 1, 'draft', datetime('now'), datetime('now'))");
  lizzyDraftId = (await dbGet("SELECT id FROM pages WHERE slug = 'human-secret-draft'")).id;
  await register('adminuser');
  await dbRun("UPDATE users SET is_admin = 1 WHERE username = 'adminuser'");
  cookie = await login('adminuser');
});

test('GET /api/pixin/settings returns the default mode, the daily limit, and today\'s count', async function() {
  var r = await doorCall('GET', '/settings');
  assert.strictEqual(r.status, 200, r.body);
  var j = JSON.parse(r.body);
  assert.strictEqual(j.publish_mode, 'approval');
  assert.strictEqual(j.daily_publish_limit, 10);
  assert.strictEqual(j.published_today, 0);
  assert.strictEqual((await request('GET', '/api/pixin/settings', null, {})).status, 401);
  assert.strictEqual((await doorCall('POST', '/settings', {})).status, 405);
});

test('approval mode: approved_by telegram publishes a Pixin draft; auto or missing is refused', async function() {
  await setMode('approval');
  var draft = await makeDraft('Approval mode watering guide');
  var missing = await doorCall('POST', '/wiki/drafts/' + draft.id + '/publish', {});
  assert.strictEqual(missing.status, 403);
  assert.strictEqual(JSON.parse(missing.body).error, 'approval_required');
  var asAuto = await doorCall('POST', '/wiki/drafts/' + draft.id + '/publish', { approved_by: 'auto' });
  assert.strictEqual(asAuto.status, 403);
  assert.strictEqual(JSON.parse(asAuto.body).error, 'approval_required');
  assert.strictEqual((await dbGet('SELECT status FROM pages WHERE id = ?', [draft.id])).status, 'draft');
  var ok = await doorCall('POST', '/wiki/drafts/' + draft.id + '/publish', { approved_by: 'telegram' });
  assert.strictEqual(ok.status, 200, ok.body);
  var body = JSON.parse(ok.body);
  assert.deepStrictEqual(body, { ok: true, id: draft.id, slug: draft.slug, url: 'https://www.pixelsdojo.xyz/pages/' + draft.slug, status: 'published' });
  assert.strictEqual((await dbGet('SELECT status FROM pages WHERE id = ?', [draft.id])).status, 'published');
  var live = await request('GET', '/pages/' + draft.slug);
  assert.strictEqual(live.status, 200);
  var audit = await dbAll("SELECT detail FROM pixin_door_audit WHERE action = 'draft_publish' AND ok = 1");
  assert.ok(audit.some(function(r) { return r.detail.indexOf(String(draft.id) + ':') === 0 && r.detail.indexOf(':telegram') !== -1; }), JSON.stringify(audit));
  var again = await doorCall('POST', '/wiki/drafts/' + draft.id + '/publish', { approved_by: 'telegram' });
  assert.strictEqual(again.status, 403);
  assert.strictEqual(JSON.parse(again.body).error, 'not_a_draft');
});

test('off mode: publishing is disabled even with telegram approval', async function() {
  await setMode('off');
  var draft = await makeDraft('Off mode watering guide xx');
  var r = await doorCall('POST', '/wiki/drafts/' + draft.id + '/publish', { approved_by: 'telegram' });
  assert.strictEqual(r.status, 403);
  assert.strictEqual(JSON.parse(r.body).error, 'publishing_disabled');
  assert.strictEqual((await dbGet('SELECT status FROM pages WHERE id = ?', [draft.id])).status, 'draft');
  var settings = JSON.parse((await doorCall('GET', '/settings')).body);
  assert.strictEqual(settings.publish_mode, 'off');
});

test('auto mode: approved_by auto or telegram can publish', async function() {
  await setMode('auto');
  var a = await makeDraft('Auto mode first watering guide');
  var b = await makeDraft('Auto mode second watering guide');
  var missing = await doorCall('POST', '/wiki/drafts/' + a.id + '/publish', {});
  assert.strictEqual(missing.status, 403);
  var okAuto = await doorCall('POST', '/wiki/drafts/' + a.id + '/publish', { approved_by: 'auto' });
  assert.strictEqual(okAuto.status, 200, okAuto.body);
  assert.strictEqual(JSON.parse(okAuto.body).status, 'published');
  var okTg = await doorCall('POST', '/wiki/drafts/' + b.id + '/publish', { approved_by: 'telegram' });
  assert.strictEqual(okTg.status, 200, okTg.body);
  var audit = await dbAll("SELECT detail FROM pixin_door_audit WHERE action = 'draft_publish' AND ok = 1 AND detail LIKE ?", [a.id + ':%']);
  assert.ok(audit[0] && audit[0].detail.indexOf(':auto') !== -1);
});

test('never publishes a page authored by Lizzy or anyone else; PUT/PATCH/DELETE stay blocked', async function() {
  await setMode('auto');
  await makeDraft('Pixin user exists before ownership checks');
  var humanDraft = await doorCall('POST', '/wiki/drafts/' + lizzyDraftId + '/publish', { approved_by: 'auto' });
  assert.strictEqual(humanDraft.status, 403);
  assert.strictEqual(JSON.parse(humanDraft.body).error, 'not_pixin_page');
  assert.strictEqual((await dbGet('SELECT status FROM pages WHERE id = ?', [lizzyDraftId])).status, 'draft');
  var humanLive = await doorCall('POST', '/wiki/drafts/' + lizzyLiveId + '/publish', { approved_by: 'telegram' });
  assert.strictEqual(humanLive.status, 403);
  assert.strictEqual((await dbGet('SELECT status, title FROM pages WHERE id = ?', [lizzyLiveId])).title, 'Farming basics');
  assert.strictEqual((await doorCall('POST', '/wiki/drafts/999999/publish', { approved_by: 'auto' })).status, 404);
  var pixinDraft = await makeDraft('Still a draft after blocked verbs');
  assert.strictEqual((await doorCall('PUT', '/wiki/drafts', { title: 'nope' })).status, 405);
  assert.strictEqual((await doorCall('PATCH', '/wiki/drafts', { title: 'nope' })).status, 405);
  assert.strictEqual((await doorCall('DELETE', '/wiki/drafts')).status, 405);
  assert.strictEqual((await doorCall('PUT', '/wiki/drafts/' + pixinDraft.id + '/publish', { approved_by: 'auto' })).status, 405);
  assert.strictEqual((await doorCall('DELETE', '/wiki/drafts/' + pixinDraft.id + '/publish')).status, 405);
  assert.strictEqual((await dbGet('SELECT status FROM pages WHERE id = ?', [pixinDraft.id])).status, 'draft');
  var created = JSON.parse((await doorCall('POST', '/wiki/drafts', Object.assign({}, GOOD_DRAFT, { title: 'Create still makes a draft' }))).body);
  assert.strictEqual(created.status, 'draft');
});

test('admin /admin/pixin shows the publishing card and Pixin drafts; saving the mode persists', async function() {
  await setMode('approval');
  var draft = await makeDraft('Listed on the Pixin admin page');
  var page = await request('GET', '/admin/pixin', null, { Cookie: cookie });
  assert.strictEqual(page.status, 200, page.body.slice(0, 200));
  assert.ok(page.body.indexOf('Site Publishing') !== -1);
  assert.ok(page.body.indexOf('Off (manual only)') !== -1);
  assert.ok(page.body.indexOf('1-tap Telegram approval') !== -1);
  assert.ok(page.body.indexOf('Auto-publish') !== -1);
  assert.ok(page.body.indexOf('action="/admin/pixin/settings"') !== -1);
  assert.ok(page.body.indexOf('Pixin Drafts') !== -1);
  assert.ok(page.body.indexOf('Listed on the Pixin admin page') !== -1);
  assert.ok(page.body.indexOf('/admin?edit=' + draft.id) !== -1);
  assert.ok(page.body.indexOf("setPixinPageStatus(" + draft.id + ", 'publish')") !== -1);
  assert.ok(page.body.indexOf('once the picture upload is switched on') === -1);
  assert.ok(page.body.indexOf('Published today:') !== -1);

  var visitor = await request('POST', '/admin/pixin/settings', Buffer.from('publish_mode=auto'), Object.assign({ 'Content-Type': 'application/x-www-form-urlencoded' }, BROWSER));
  assert.strictEqual(visitor.status, 401);
  var evil = await request('POST', '/admin/pixin/settings', Buffer.from('publish_mode=auto'), Object.assign({ Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }, { 'X-Forwarded-Host': 'www.pixelsdojo.xyz' }));
  assert.strictEqual(evil.status, 403);
  var bad = await request('POST', '/admin/pixin/settings', Buffer.from('publish_mode=nope'), Object.assign({ Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, BROWSER));
  assert.strictEqual(bad.status, 200);
  assert.ok(bad.body.indexOf('Choose Off') !== -1);
  assert.strictEqual((await dbGet("SELECT value FROM site_settings WHERE key = 'pixin_publish_mode'")).value, 'approval');

  var save = await request('POST', '/admin/pixin/settings', Buffer.from('publish_mode=auto'), Object.assign({ Cookie: cookie, 'Content-Type': 'application/x-www-form-urlencoded' }, BROWSER));
  assert.strictEqual(save.status, 302, save.body.slice(0, 200));
  assert.ok(save.headers.location.indexOf('/admin/pixin') === 0);
  assert.strictEqual((await dbGet("SELECT value FROM site_settings WHERE key = 'pixin_publish_mode'")).value, 'auto');
  var settings = JSON.parse((await doorCall('GET', '/settings')).body);
  assert.strictEqual(settings.publish_mode, 'auto');
  var after = await request('GET', '/admin/pixin', null, { Cookie: cookie });
  assert.ok(after.body.indexOf('value="auto" selected') !== -1 || after.body.indexOf('value="auto"  selected') !== -1 || /value="auto"[^>]*selected/.test(after.body));

  var pub = await request('POST', '/admin/pages/' + draft.id + '/publish', null, Object.assign({ Cookie: cookie }, BROWSER));
  assert.strictEqual(pub.status, 200, pub.body);
  var listed = await request('GET', '/admin/pixin', null, { Cookie: cookie });
  assert.ok(listed.body.indexOf("setPixinPageStatus(" + draft.id + ", 'unpublish')") !== -1);
  var unpub = await request('POST', '/admin/pages/' + draft.id + '/unpublish', null, Object.assign({ Cookie: cookie }, BROWSER));
  assert.strictEqual(unpub.status, 200, unpub.body);
  assert.strictEqual((await dbGet('SELECT status FROM pages WHERE id = ?', [draft.id])).status, 'draft');
});

test('tear down the first server', async function() { await stopServer(); });

test('daily publish cap: the limit is enforced and reported in settings', async function() {
  await startServer({ PIXIN_DAILY_PUBLISH_LIMIT: '1' });
  await dbRun("INSERT INTO pages (slug, title, content, category, difficulty, summary, author_id, status, created_at, updated_at) VALUES ('farming-basics', 'Farming basics', '<h2>Soil</h2><p>Plant seeds in soil.</p>', 'Farming', 'Beginner', 'How farming works in Pixels for new players.', 1, 'published', datetime('now'), datetime('now'))");
  await setMode('auto');
  await sleep(200);
  var settings = JSON.parse((await doorCall('GET', '/settings')).body);
  assert.strictEqual(settings.daily_publish_limit, 1);
  var a = await makeDraft('Cap test first watering guide');
  var b = await makeDraft('Cap test second watering guide');
  var first = await doorCall('POST', '/wiki/drafts/' + a.id + '/publish', { approved_by: 'auto' });
  assert.strictEqual(first.status, 200, first.body);
  var second = await doorCall('POST', '/wiki/drafts/' + b.id + '/publish', { approved_by: 'auto' });
  assert.strictEqual(second.status, 429, second.body);
  assert.strictEqual((await dbGet('SELECT status FROM pages WHERE id = ?', [b.id])).status, 'draft');
  var after = JSON.parse((await doorCall('GET', '/settings')).body);
  assert.strictEqual(after.published_today, 1);
  assert.strictEqual(after.daily_publish_limit, 1);
});

test('tear down', async function() { await stopServer(); });
