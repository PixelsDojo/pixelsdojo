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
var DOOR_TOKEN = 'article-test-door-token-0123456789abcdef0123';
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
    env: { PATH: process.env.PATH, HOME: process.env.HOME || srv.dir, PORT: String(PORT), NEWS_FEED_URL: 'http://127.0.0.1:9/feed', PIXIN_WIKI_TOKEN: DOOR_TOKEN }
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
  await dbRun("INSERT INTO pixin_state (key, value) VALUES ('amas_waiting', ?)", [JSON.stringify([{ n: 7, title: 'Pixels AMA test', stream: 'Mon 16 Nov 2026, 17:00 SAST', link: '' }, { n: 8, title: 'Closed AMA test', stream: 'Mon 16 Nov 2026', link: '', status: 'got', date: '2026-11-16' }])]);
});

var BOXES = [
  { name: 'voice', path: '/admin/pixin/voice', form: { voice: 'first post of mine here\n\nsecond post of mine here' }, kind: 'voice' },
  { name: 'creators', path: '/admin/pixin/creators', form: { creators: '@FarmQueen\nBuilderBob' }, kind: 'creators' },
  { name: 'note', path: '/admin/pixin/note', form: { q: '1', answer: '12 December' }, kind: 'note' },
  { name: 'transcript', path: '/admin/pixin-transcript', form: { ama: '7', transcript: 'Luke: welcome. '.repeat(30) }, kind: 'transcript' },
  { name: 'ama-date', path: '/admin/pixin-ama-date', form: { ama: '7', ama_date: '2026-11-18' }, kind: 'ama_date' }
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
    assert.strictEqual(visitor.status, 401);
    assert.strictEqual((await dbAll('SELECT kind FROM pixin_inbox')).length, 0);
  });
});

// ── "My article": text or a Word file, plus pictures (multipart), then Pixin collects them through the door ─────────────────────────────
function multipart(parts) {
  var boundary = '----pdtest' + Math.random().toString(16).slice(2);
  var chunks = [];
  parts.forEach(function(p) {
    var head = '--' + boundary + '\r\nContent-Disposition: form-data; name="' + p.name + '"' + (p.filename ? '; filename="' + p.filename + '"' : '') + '\r\n' +
      (p.type ? 'Content-Type: ' + p.type + '\r\n' : '') + '\r\n';
    chunks.push(Buffer.from(head), Buffer.isBuffer(p.value) ? p.value : Buffer.from(String(p.value)), Buffer.from('\r\n'));
  });
  chunks.push(Buffer.from('--' + boundary + '--\r\n'));
  return { type: 'multipart/form-data; boundary=' + boundary, body: Buffer.concat(chunks) };
}
function postRaw(p, m, headers) {
  return new Promise(function(resolve, reject) {
    var h = Object.assign({ 'Content-Type': m.type, 'Content-Length': m.body.length }, headers || {});
    var r = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'POST', headers: h }, function(res) {
      var chunks = [];
      res.on('data', function(c) { chunks.push(c); });
      res.on('end', function() { resolve({ status: res.statusCode, location: res.headers.location || '', body: Buffer.concat(chunks).toString() }); });
    });
    r.on('error', reject);
    r.end(m.body);
  });
}
function door(p, opts) {
  return new Promise(function(resolve, reject) {
    var r = http.request({ host: '127.0.0.1', port: PORT, path: '/api/pixin' + p, method: (opts && opts.method) || 'GET',
      headers: Object.assign({ Authorization: 'Bearer ' + DOOR_TOKEN }, (opts && opts.body) ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(opts.body) } : {}) }, function(res) {
      var chunks = [];
      res.on('data', function(c) { chunks.push(c); });
      res.on('end', function() { resolve({ status: res.statusCode, type: res.headers['content-type'] || '', buf: Buffer.concat(chunks) }); });
    });
    r.on('error', reject);
    r.end((opts && opts.body) || undefined);
  });
}
var PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.from('fake png body for the test '.repeat(5))]);
var JPG = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.from('fake jpg body for the test '.repeat(5))]);
var DOCX_LIKE = Buffer.concat([Buffer.from([0x50, 0x4B, 0x03, 0x04]), Buffer.from('not a real docx but starts like a zip '.repeat(5))]);
var BROWSER = Object.assign({ Origin: 'https://www.pixelsdojo.xyz', Referer: 'https://www.pixelsdojo.xyz/admin/pixin', 'Sec-Fetch-Site': 'same-origin' }, PROXY);
var ARTICLE_TEXT = 'My guide to farming in Pixels. '.repeat(20);

test('my article: text and two pictures go through the proxy-shaped request and Pixin collects them with the files', async function() {
  await dbRun('DELETE FROM pixin_files'); await dbRun('DELETE FROM pixin_inbox');
  var m = multipart([{ name: 'title', value: 'Farming guide' }, { name: 'level', value: 'Beginner' }, { name: 'text', value: ARTICLE_TEXT },
    { name: 'pictures', filename: 'shot one.png', type: 'image/png', value: PNG }, { name: 'pictures', filename: 'two.jpg', type: 'image/jpeg', value: JPG }]);
  var r = await postRaw('/admin/pixin/article', m, Object.assign({ Cookie: cookie }, BROWSER));
  assert.strictEqual(r.status, 302, r.body.slice(0, 200));
  assert.ok(r.location.indexOf('sent=') !== -1 && r.location.indexOf('2%20pictures') !== -1, r.location);
  var p = await door('/inbox/pending');
  var j = JSON.parse(p.buf.toString());
  var it = j.items[0];
  assert.strictEqual(it.kind, 'article');
  assert.strictEqual(it.title, 'Farming guide');
  assert.strictEqual(it.ref, 'Beginner');                                                       // the level chosen on the form travels with the article
  assert.strictEqual(it.text, ARTICLE_TEXT.trim());
  assert.deepStrictEqual(it.files.map(function(f) { return f.mime; }), ['image/png', 'image/jpeg']);
  assert.strictEqual(it.files[0].name, 'shot one.png');
  var f1 = await door('/inbox/file/' + it.files[0].id);
  assert.strictEqual(f1.status, 200);
  assert.strictEqual(f1.type, 'image/png');
  assert.ok(f1.buf.equals(PNG));
  var ack = await door('/inbox/ack', { method: 'POST', body: JSON.stringify({ ids: [it.id] }) });
  assert.strictEqual(ack.status, 200);
  assert.strictEqual((await dbAll('SELECT id FROM pixin_files')).length, 0);                 // the files go with the item
  assert.strictEqual((await door('/inbox/file/' + it.files[0].id)).status, 404);
  assert.strictEqual(JSON.parse((await door('/inbox/pending')).buf.toString()).items.length, 0);
});

test('my article: YouTube links keep only the video ID, with their own where and caption, and bad links are refused', async function() {
  await dbRun('DELETE FROM pixin_files'); await dbRun('DELETE FROM pixin_inbox');
  var m = multipart([{ name: 'text', value: ARTICLE_TEXT },
    { name: 'yt_1', value: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=30s' }, { name: 'ytwhere_1', value: 'under:  The new   floating backpack' }, { name: 'ytcap_1', value: 'The [backpack] | tour <b>' },
    { name: 'yt_2', value: 'youtu.be/abcdefghijk' }, { name: 'ytwhere_2', value: '' }, { name: 'ytcap_2', value: '' },
    { name: 'yt_3', value: '' }, { name: 'pic_1', filename: 'shot.png', type: 'image/png', value: PNG }]);
  var r = await postRaw('/admin/pixin/article', m, Object.assign({ Cookie: cookie }, BROWSER));
  assert.strictEqual(r.status, 302, r.body.slice(0, 200));
  assert.ok(r.location.indexOf('2%20videos') !== -1 && r.location.indexOf('1%20picture') !== -1, r.location);
  var files = JSON.parse((await door('/inbox/pending')).buf.toString()).items[0].files;
  var vids = files.filter(function(f) { return f.mime === 'video/youtube'; });
  assert.deepStrictEqual(vids.map(function(f) { return f.name; }), ['dQw4w9WgXcQ', 'abcdefghijk']);                 // only the 11-character IDs
  assert.deepStrictEqual(vids.map(function(f) { return f.where; }), ['under: The new floating backpack', '']);
  assert.deepStrictEqual(vids.map(function(f) { return f.caption; }), ['The backpack tour b', '']);                      // [ ] | < > never reach the caption
  assert.ok(files.some(function(f) { return f.mime === 'image/png'; }));
  var v = await door('/inbox/file/' + vids[0].id);
  assert.strictEqual(v.buf.length, 0);                                                                              // no bytes: a video is only its ID
  var item = JSON.parse((await door('/inbox/pending')).buf.toString()).items[0];
  await door('/inbox/ack', { method: 'POST', body: JSON.stringify({ ids: [item.id] }) });
  assert.strictEqual((await dbAll('SELECT id FROM pixin_files')).length, 0);
  // a link that is not YouTube is refused with a clear message, nothing is stored
  var bad = multipart([{ name: 'text', value: ARTICLE_TEXT }, { name: 'yt_2', value: 'https://vimeo.com/123456789' }]);
  var rb = await postRaw('/admin/pixin/article', bad, Object.assign({ Cookie: cookie }, BROWSER));
  assert.strictEqual(rb.status, 200);
  assert.ok(rb.body.indexOf('YouTube link 2 is not a YouTube link') !== -1);
  var evil = multipart([{ name: 'text', value: ARTICLE_TEXT }, { name: 'yt_1', value: 'https://youtube.com.evil.example/watch?v=dQw4w9WgXcQ' }]);
  assert.ok((await postRaw('/admin/pixin/article', evil, Object.assign({ Cookie: cookie }, BROWSER))).body.indexOf('is not a YouTube link') !== -1);
  assert.strictEqual((await dbAll('SELECT id FROM pixin_inbox')).length, 0);
  var page = await new Promise(function(resolve, reject) { http.get({ host: '127.0.0.1', port: PORT, path: '/admin/pixin', headers: { Cookie: cookie } }, function(res) { var c = []; res.on('data', function(d) { c.push(d); }); res.on('end', function() { resolve(Buffer.concat(c).toString()); }); }).on('error', reject); });
  assert.ok(page.indexOf('name="yt_3"') !== -1 && page.indexOf('name="ytwhere_1"') !== -1 && page.indexOf('name="ytcap_2"') !== -1);
});

test('Mark all as posted: the page lists what waits, the button is admin-only and queues one inbox item for Pixin', async function() {
  await dbRun('DELETE FROM pixin_files'); await dbRun('DELETE FROM pixin_inbox');
  var state = await door('/inbox/state', { method: 'POST', body: JSON.stringify({ key: 'ready_posts', value: [{ id: 14, kind: 'Thread', topic: 'AMA recap', day: '2026-11-18' }, { id: 15, kind: 'Facebook post', topic: 'article facebook', day: '2026-11-19' }] }) });
  assert.strictEqual(state.status, 200);
  var page = await new Promise(function(resolve, reject) { http.get({ host: '127.0.0.1', port: PORT, path: '/admin/pixin', headers: { Cookie: cookie } }, function(res) { var c = []; res.on('data', function(d) { c.push(d); }); res.on('end', function() { resolve(Buffer.concat(c).toString()); }); }).on('error', reject); });
  assert.ok(page.indexOf('#14 · Thread · AMA recap') !== -1 && page.indexOf('#15 · Facebook post') !== -1 && page.indexOf('Mark all as posted') !== -1 && page.indexOf('/admin/pixin/posted-all') !== -1);
  assert.strictEqual((await post('/admin/pixin/posted-all', {}, {})).status, 401);                                           // a visitor
  assert.strictEqual((await post('/admin/pixin/posted-all', {}, Object.assign({ Cookie: cookie, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }, PROXY))).status, 403);
  var r = await post('/admin/pixin/posted-all', {}, Object.assign({ Cookie: cookie, Origin: 'https://www.pixelsdojo.xyz', 'Sec-Fetch-Site': 'same-origin' }, PROXY));
  assert.strictEqual(r.status, 302);
  var it = JSON.parse((await door('/inbox/pending')).buf.toString()).items[0];
  assert.deepStrictEqual([it.kind, it.ref], ['posted', 'all']);
  await door('/inbox/ack', { method: 'POST', body: JSON.stringify({ ids: [it.id] }) });
  await door('/inbox/state', { method: 'POST', body: JSON.stringify({ key: 'ready_posts', value: [] }) });
  var empty = await new Promise(function(resolve, reject) { http.get({ host: '127.0.0.1', port: PORT, path: '/admin/pixin', headers: { Cookie: cookie } }, function(res) { var c = []; res.on('data', function(d) { c.push(d); }); res.on('end', function() { resolve(Buffer.concat(c).toString()); }); }).on('error', reject); });
  assert.ok(empty.indexOf('Nothing is waiting in "Ready to post"') !== -1 && empty.indexOf('/admin/pixin/posted-all') === -1);
});

test('my article: an unknown level is ignored (Pixin decides)', async function() {
  await dbRun('DELETE FROM pixin_files'); await dbRun('DELETE FROM pixin_inbox');
  var m = multipart([{ name: 'level', value: 'Expert<script>' }, { name: 'text', value: ARTICLE_TEXT }]);
  assert.strictEqual((await postRaw('/admin/pixin/article', m, Object.assign({ Cookie: cookie }, BROWSER))).status, 302);
  assert.strictEqual(JSON.parse((await door('/inbox/pending')).buf.toString()).items[0].ref, '');
});

test('my article: a Word file instead of typed text; the door hands it out as bytes', async function() {
  await dbRun('DELETE FROM pixin_files'); await dbRun('DELETE FROM pixin_inbox');
  var m = multipart([{ name: 'doc', filename: 'guide.docx', type: 'application/octet-stream', value: DOCX_LIKE }]);
  var r = await postRaw('/admin/pixin/article', m, Object.assign({ Cookie: cookie }, BROWSER));
  assert.strictEqual(r.status, 302, r.body.slice(0, 200));
  var it = JSON.parse((await door('/inbox/pending')).buf.toString()).items[0];
  assert.strictEqual(it.files[0].mime, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  assert.ok((await door('/inbox/file/' + it.files[0].id)).buf.equals(DOCX_LIKE));
  // a .txt file is read as the text itself
  await dbRun('DELETE FROM pixin_files'); await dbRun('DELETE FROM pixin_inbox');
  var t = multipart([{ name: 'doc', filename: 'a.txt', type: 'text/plain', value: ARTICLE_TEXT }]);
  assert.strictEqual((await postRaw('/admin/pixin/article', t, Object.assign({ Cookie: cookie }, BROWSER))).status, 302);
  assert.strictEqual(JSON.parse((await door('/inbox/pending')).buf.toString()).items[0].text, ARTICLE_TEXT.trim());
});

test('my article: bad input is refused with a clear message, other sites and visitors are refused', async function() {
  await dbRun('DELETE FROM pixin_files'); await dbRun('DELETE FROM pixin_inbox');
  var headers = Object.assign({ Cookie: cookie }, BROWSER);
  var short = await postRaw('/admin/pixin/article', multipart([{ name: 'text', value: 'too short' }]), headers);
  assert.strictEqual(short.status, 200);
  assert.ok(short.body.indexOf('Paste your article text') !== -1);
  var notImage = await postRaw('/admin/pixin/article', multipart([{ name: 'text', value: ARTICLE_TEXT }, { name: 'pictures', filename: 'x.png', type: 'image/png', value: 'this is text, not a png' }]), headers);
  assert.ok(notImage.body.indexOf('is not a JPG, PNG, WebP or GIF image') !== -1);
  var notDocx = await postRaw('/admin/pixin/article', multipart([{ name: 'doc', filename: 'x.docx', value: 'plain text pretending' }]), headers);
  assert.ok(notDocx.body.indexOf('does not look like a Word') !== -1);
  var wrongType = await postRaw('/admin/pixin/article', multipart([{ name: 'doc', filename: 'x.pdf', value: 'x' }]), headers);
  assert.ok(wrongType.body.indexOf('Use a Word .docx') !== -1);
  var big = await postRaw('/admin/pixin/article', multipart([{ name: 'text', value: ARTICLE_TEXT }, { name: 'pictures', filename: 'big.png', type: 'image/png', value: Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024)]) }]), headers);
  assert.ok(big.body.indexOf('over 5 MB') !== -1);
  var evil = await postRaw('/admin/pixin/article', multipart([{ name: 'text', value: ARTICLE_TEXT }]), Object.assign({ Cookie: cookie }, PROXY, { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }));
  assert.strictEqual(evil.status, 403);
  var visitor = await postRaw('/admin/pixin/article', multipart([{ name: 'text', value: ARTICLE_TEXT }]), BROWSER);
  assert.strictEqual(visitor.status, 401);
  assert.strictEqual((await dbAll('SELECT id FROM pixin_inbox')).length, 0);
});

test('AMA date: the form lists every AMA (also one that already got its transcript), the date goes to Pixin as its own inbox item', async function() {
  await dbRun('DELETE FROM pixin_inbox');
  var page = await fetch('http://127.0.0.1:' + PORT + '/admin/pixin', { headers: { Cookie: cookie } }).then(function(r) { return r.text(); });
  assert.ok(page.indexOf('action="/admin/pixin-ama-date"') !== -1);
  var dateForm = page.slice(page.indexOf('action="/admin/pixin-ama-date"'));
  assert.ok(dateForm.indexOf('Closed AMA test') !== -1 && dateForm.indexOf('(got)') !== -1, 'the closed AMA can be chosen for a date change');
  var transcriptForm = page.slice(page.indexOf('action="/admin/pixin-transcript"'), page.indexOf('action="/admin/pixin-ama-date"'));
  assert.ok(transcriptForm.indexOf('Pixels AMA test') !== -1 && transcriptForm.indexOf('Closed AMA test') === -1, 'the transcript box still lists only AMAs that wait for a transcript');
  assert.ok(transcriptForm.indexOf('name="ama_date"') !== -1, 'a date field sits next to the transcript box');
  var headers = Object.assign({ Cookie: cookie, Origin: 'https://www.pixelsdojo.xyz' }, PROXY);
  var r = await post('/admin/pixin-ama-date', { ama: '8', ama_date: '2026-11-18' }, headers);
  assert.strictEqual(r.status, 302);
  var rows = await dbAll('SELECT kind, ref, body FROM pixin_inbox');
  assert.deepStrictEqual(rows, [{ kind: 'ama_date', ref: '8', body: '2026-11-18' }]);
  await dbRun('DELETE FROM pixin_inbox');
  for (var bad of [{ ama: '8', ama_date: '18/11/2026' }, { ama: '8', ama_date: '2026-02-30' }, { ama: '8', ama_date: '2031-01-01' }, { ama: '8', ama_date: '2020-01-01' }, { ama: '99', ama_date: '2026-11-18' }, { ama: '8', ama_date: '' }]) {
    var b = await post('/admin/pixin-ama-date', bad, headers);
    assert.strictEqual(b.status, 200, JSON.stringify(bad));
    assert.ok(b.body.indexOf('class="err"') !== -1, JSON.stringify(bad));
  }
  assert.strictEqual((await dbAll('SELECT kind FROM pixin_inbox')).length, 0);
  assert.strictEqual((await post('/admin/pixin-ama-date', { ama: '8', ama_date: '2026-11-18' }, { Origin: 'https://evil.example', Host: 'www.pixelsdojo.xyz' })).status, 401);          // a visitor
  var evil = await post('/admin/pixin-ama-date', { ama: '8', ama_date: '2026-11-18' }, Object.assign({ Cookie: cookie, Origin: 'https://evil.example' }, PROXY));
  assert.strictEqual(evil.status, 403);
  assert.strictEqual((await dbAll('SELECT kind FROM pixin_inbox')).length, 0);
});

test('AMA date next to the transcript: both reach Pixin, the date FIRST; a bad date stops both', async function() {
  await dbRun('DELETE FROM pixin_inbox');
  var headers = Object.assign({ Cookie: cookie, Origin: 'https://www.pixelsdojo.xyz' }, PROXY);
  var r = await post('/admin/pixin-transcript', { ama: '7', ama_date: '2026-11-18', transcript: 'Luke: welcome. '.repeat(30) }, headers);
  assert.strictEqual(r.status, 302);
  var rows = await dbAll('SELECT kind, ref, body FROM pixin_inbox ORDER BY id');
  assert.deepStrictEqual(rows.map(function(x) { return x.kind; }), ['ama_date', 'transcript']);
  assert.strictEqual(rows[0].body, '2026-11-18');
  await dbRun('DELETE FROM pixin_inbox');
  var bad = await post('/admin/pixin-transcript', { ama: '7', ama_date: 'tomorrow', transcript: 'Luke: welcome. '.repeat(30) }, headers);
  assert.strictEqual(bad.status, 200);
  assert.ok(bad.body.indexOf('air date must be a real day') !== -1);
  assert.strictEqual((await dbAll('SELECT kind FROM pixin_inbox')).length, 0);
  var empty = await post('/admin/pixin-transcript', { ama: '7', ama_date: '', transcript: 'Luke: welcome. '.repeat(30) }, headers);          // no date typed: the transcript alone, as before
  assert.strictEqual(empty.status, 302);
  assert.deepStrictEqual((await dbAll('SELECT kind FROM pixin_inbox')).map(function(x) { return x.kind; }), ['transcript']);
});

test('the door keeps each AMA\'s status and date and drops anything else', async function() {
  var r = await fetch('http://127.0.0.1:' + PORT + '/api/pixin/inbox/amas', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + DOOR_TOKEN },
    body: JSON.stringify({ amas: [{ n: 1, title: 'A', stream: 'x', link: '', status: 'got', date: '2026-11-18', secret: 'no' }, { n: 2, title: 'B', stream: 'y', status: 'weird', date: 'nope' }] }) });
  assert.strictEqual(r.status, 200);
  var stored = JSON.parse((await dbAll("SELECT value FROM pixin_state WHERE key = 'amas_waiting'"))[0].value);
  assert.deepStrictEqual(stored, [{ n: 1, title: 'A', stream: 'x', link: '', status: 'got', date: '2026-11-18' }, { n: 2, title: 'B', stream: 'y', link: '', status: 'waiting', date: '' }]);
  await dbRun("UPDATE pixin_state SET value = ? WHERE key = 'amas_waiting'", [JSON.stringify([{ n: 7, title: 'Pixels AMA test', stream: 'Mon 16 Nov 2026, 17:00 SAST', link: '' }, { n: 8, title: 'Closed AMA test', stream: 'Mon 16 Nov 2026', link: '', status: 'got', date: '2026-11-16' }])]);
});

test('the door files are token-only', async function() {
  var r = await new Promise(function(resolve) { http.get({ host: '127.0.0.1', port: PORT, path: '/api/pixin/inbox/file/1' }, function(res) { res.resume(); resolve(res.statusCode); }); });
  assert.strictEqual(r, 401);
});

test('tear down', async function() { await stopServer(); });
