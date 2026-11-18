// tests/pixin-admin.test.js — the admin "Pixin" tab: every box works behind Railway's proxy and the custom domain, and still refuses other sites and visitors.

var test = require('node:test');
var assert = require('node:assert');
var http = require('node:http');
var spawn = require('node:child_process').spawn;
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');

var ROOT = path.resolve(__dirname, '..');
var sqlite3 = require(path.join(ROOT, 'node_modules', 'sqlite3'));
var sameSite = require(path.join(ROOT, 'routes', 'same-site.js'));
var PORT = 24600 + Math.floor(Math.random() * 300);
function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

// ── unit: the same-site rule ──────────────────────────────────
function req(headers, hostname) { return { headers: headers, hostname: hostname || String(headers.host || '').replace(/:\d+$/, '') }; }
var ENV = {};

test('same-site: the live setups are accepted', function() {
  // custom domain, Host as the browser sent it
  assert.ok(sameSite.isSameSite(req({ host: 'www.pixelsdojo.xyz', origin: 'https://www.pixelsdojo.xyz' }), ENV));
  // behind Railway's proxy: Host is the railway.app address, the browser's address arrives in X-Forwarded-Host
  assert.ok(sameSite.isSameSite(req({ host: 'pixelsdojo-production.up.railway.app', 'x-forwarded-host': 'www.pixelsdojo.xyz', origin: 'https://www.pixelsdojo.xyz' }), ENV));
  // Host is internal and nothing is forwarded: the site's own public address still counts
  assert.ok(sameSite.isSameSite(req({ host: '10.0.0.5:3000', origin: 'https://www.pixelsdojo.xyz' }), ENV));
  // www and non-www are the same site; ports are ignored
  assert.ok(sameSite.isSameSite(req({ host: 'pixelsdojo.xyz', origin: 'https://www.pixelsdojo.xyz' }), ENV));
  assert.ok(sameSite.isSameSite(req({ host: 'localhost:3000', origin: 'http://localhost:3000' }), ENV));
  // browsers that send no Origin on a form post: Referer, or nothing
  assert.ok(sameSite.isSameSite(req({ host: 'www.pixelsdojo.xyz', referer: 'https://www.pixelsdojo.xyz/admin/pixin' }), ENV));
  assert.ok(sameSite.isSameSite(req({ host: 'www.pixelsdojo.xyz' }), ENV));
  // the browser itself says it is our own page, whatever Host the proxy shows
  assert.ok(sameSite.isSameSite(req({ host: 'internal', origin: 'https://something.else', 'sec-fetch-site': 'same-origin' }), ENV));
  assert.ok(sameSite.isSameSite(req({ host: 'internal', 'sec-fetch-site': 'same-site' }), ENV));
});

test('same-site: other sites are refused', function() {
  assert.ok(!sameSite.isSameSite(req({ host: 'www.pixelsdojo.xyz', origin: 'https://evil.example' }), ENV));
  assert.ok(!sameSite.isSameSite(req({ host: 'www.pixelsdojo.xyz', origin: 'https://www.pixelsdojo.xyz.evil.example' }), ENV));
  assert.ok(!sameSite.isSameSite(req({ host: 'www.pixelsdojo.xyz', referer: 'https://evil.example/x' }), ENV));
  assert.ok(!sameSite.isSameSite(req({ host: 'www.pixelsdojo.xyz', origin: 'null' }), ENV));
  assert.ok(!sameSite.isSameSite(req({ host: 'www.pixelsdojo.xyz', origin: 'https://www.pixelsdojo.xyz', 'sec-fetch-site': 'cross-site' }), ENV));
});

// ── integration: a real server, requests shaped like Railway's proxy ─────────────
var srv = { child: null, dir: null, log: '', exited: null };
function startServer() {
  srv.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pixin-admin-test-'));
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
  await sleep(1500);
}
async function stopServer() {
  if (srv.child && srv.exited === null) {
    await new Promise(function(resolve) { srv.child.on('exit', resolve); srv.child.kill('SIGTERM'); });
  }
  try { fs.rmSync(srv.dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}
function dbAll(sql, params) {
  return new Promise(function(resolve, reject) {
    var d = new sqlite3.Database(path.join(srv.dir, 'pixels-dojo.db'));
    d.all(sql, params || [], function(err, rows) { d.close(); if (err) reject(err); else resolve(rows); });
  });
}
function dbRun(sql, params) {
  return new Promise(function(resolve, reject) {
    var d = new sqlite3.Database(path.join(srv.dir, 'pixels-dojo.db'));
    d.run(sql, params || [], function(err) { d.close(); if (err) reject(err); else resolve(); });
  });
}
// node's fetch cannot set Host, so this uses http.request: the headers are exactly what Railway's edge and the browser send
function post(p, form, headers) {
  var body = Object.keys(form).map(function(k) { return encodeURIComponent(k) + '=' + encodeURIComponent(form[k]); }).join('&');
  return new Promise(function(resolve, reject) {
    var h = Object.assign({ 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) }, headers || {});
    var r = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'POST', headers: h }, function(res) {
      var chunks = [];
      res.on('data', function(c) { chunks.push(c); });
      res.on('end', function() { resolve({ status: res.statusCode, location: res.headers.location || '', body: Buffer.concat(chunks).toString() }); });
    });
    r.on('error', reject);
    r.end(body);
  });
}
var cookie = '';
var PROXY = { 'Host': 'pixelsdojo-production.up.railway.app', 'X-Forwarded-Host': 'www.pixelsdojo.xyz', 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '203.0.113.9' };

test('set up: server and an admin', async function() {
  startServer();
  await waitForServer();
  var r = await fetch('http://127.0.0.1:' + PORT + '/register', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'username=adminuser&email=adminuser%40example.com&password=Passw0rd!x&display_name=adminuser' });
  assert.ok(r.status === 200 || r.status === 302);
  await dbRun("UPDATE users SET is_admin = 1 WHERE username = 'adminuser'");
  var l = await fetch('http://127.0.0.1:' + PORT + '/login', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'username=adminuser&password=Passw0rd!x' });
  assert.strictEqual(l.status, 302);
  cookie = l.headers.getSetCookie().map(function(c) { return c.split(';')[0]; }).join('; ');
  await dbRun("INSERT INTO pixin_state (key, value) VALUES ('amas_waiting', ?)", [JSON.stringify([{ n: 7, title: 'Pixels AMA test', stream: 'Mon 16 Nov 2026, 17:00 SAST', link: '' }])]);
});

var BOXES = [
  { name: 'voice', path: '/admin/pixin/voice', form: { voice: 'first post of mine here\n\nsecond post of mine here' }, kind: 'voice' },
  { name: 'creators', path: '/admin/pixin/creators', form: { creators: '@FarmQueen\nBuilderBob' }, kind: 'creators' },
  { name: 'note', path: '/admin/pixin/note', form: { q: '1', answer: '12 December' }, kind: 'note' },
  { name: 'transcript', path: '/admin/pixin-transcript', form: { ama: '7', transcript: 'Luke: welcome. '.repeat(30) }, kind: 'transcript' }
];

BOXES.forEach(function(box) {
  test('every box works like the live site: ' + box.name + ' behind the proxy, with the browser\'s own headers', async function() {
    await dbRun('DELETE FROM pixin_inbox');
    // what a current browser sends from https://www.pixelsdojo.xyz/admin/pixin, through Railway's edge
    var r = await post(box.path, box.form, Object.assign({ Cookie: cookie, Origin: 'https://www.pixelsdojo.xyz', Referer: 'https://www.pixelsdojo.xyz/admin/pixin',
      'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'navigate' }, PROXY));
    assert.strictEqual(r.status, 302, box.name + ' → ' + r.status + ' ' + r.body.slice(0, 120));
    assert.ok(r.location.indexOf('/admin/pixin') === 0, r.location);
    assert.strictEqual((await dbAll('SELECT kind FROM pixin_inbox')).map(function(x) { return x.kind; }).join(','), box.kind);
  });

  test('every box works: ' + box.name + ' for an older browser (Origin only, no Sec-Fetch headers) and with no Origin at all', async function() {
    await dbRun('DELETE FROM pixin_inbox');
    var a = await post(box.path, box.form, Object.assign({ Cookie: cookie, Origin: 'https://www.pixelsdojo.xyz' }, PROXY));
    assert.strictEqual(a.status, 302, 'Origin only → ' + a.status);
    var b = await post(box.path, box.form, Object.assign({ Cookie: cookie }, PROXY));
    assert.strictEqual(b.status, 302, 'no Origin → ' + b.status);
    var c = await post(box.path, box.form, { Cookie: cookie, Origin: 'https://pixelsdojo.xyz', Host: 'pixelsdojo.xyz' });                // the non-www address:
    assert.strictEqual(c.status, 301, 'non-www → ' + c.status);                                                                        // the site sends it to www before any form handler (unit test above: same site)
  });

  test('every box still refuses another site and visitors: ' + box.name, async function() {
    await dbRun('DELETE FROM pixin_inbox');
    var evil = await post(box.path, box.form, Object.assign({ Cookie: cookie, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }, PROXY));
    assert.strictEqual(evil.status, 403);
    var evilOld = await post(box.path, box.form, Object.assign({ Cookie: cookie, Origin: 'https://evil.example' }, PROXY));
    assert.strictEqual(evilOld.status, 403);
    var visitor = await post(box.path, box.form, Object.assign({ Origin: 'https://www.pixelsdojo.xyz', 'Sec-Fetch-Site': 'same-origin' }, PROXY));
    assert.strictEqual(visitor.status, 403);
    assert.strictEqual((await dbAll('SELECT kind FROM pixin_inbox')).length, 0);
  });
});

test('tear down', async function() { await stopServer(); });
