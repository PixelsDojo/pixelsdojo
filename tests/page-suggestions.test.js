// tests/page-suggestions.test.js — suggested edits to existing pages: Pixin proposes through the door, nothing changes until the owner approves in /admin/suggestions.

var test = require('node:test');
var assert = require('node:assert');
var http = require('node:http');
var spawn = require('node:child_process').spawn;
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');

var ROOT = path.resolve(__dirname, '..');
var sqlite3 = require(path.join(ROOT, 'node_modules', 'sqlite3'));
var ps = require(path.join(ROOT, 'routes', 'page-suggestions.js'));
var PORT = 25100 + Math.floor(Math.random() * 300);
var DOOR_TOKEN = 'suggest-test-door-token-0123456789abcdef0123';
function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

// ── unit ──
test('validate: only the three kinds, plain text, sizes, no unknown fields', function() {
  var ok = ps.validate({ slug: 'honey', kind: 'replace', find: 'old text', replace: 'new text', reason: 'a clear reason here' });
  assert.ok(ok.value);
  assert.ok(ps.validate({ slug: 'honey', kind: 'delete', reason: 'a clear reason here' }).errors);
  assert.ok(ps.validate({ slug: 'Bad Slug', kind: 'summary', summary: 'x'.repeat(50), reason: 'a clear reason here' }).errors);
  assert.ok(ps.validate({ slug: 'honey', kind: 'summary', summary: 'too short', reason: 'a clear reason here' }).errors);
  assert.ok(ps.validate({ slug: 'honey', kind: 'replace', find: '<b>x</b>', replace: 'y', reason: 'a clear reason here' }).errors);
  assert.ok(ps.validate({ slug: 'honey', kind: 'replace', find: 'abc', replace: 'abd', reason: 'a clear reason here', status: 'published' }).errors);
  assert.ok(ps.validate({ slug: 'honey', kind: 'replace', find: 'abc', replace: 'abc', reason: 'a clear reason here' }).errors);
});

test('apply: exactly-once text, escaped insert, never inside a tag', function() {
  var page = { content: '<h2>Hi</h2><p class="abc">Honey &amp; more: 5 bees</p><p>Honey twice. Honey twice.</p>', summary: '' };
  var r = ps.apply(page, { kind: 'replace', find: 'Honey & more', replace: 'Honey and more' });
  assert.strictEqual(r.html, '<h2>Hi</h2><p class="abc">Honey and more: 5 bees</p><p>Honey twice. Honey twice.</p>');
  assert.ok(ps.apply(page, { kind: 'replace', find: 'Honey twice', replace: 'x' }).error);          // twice: refused
  assert.ok(ps.apply(page, { kind: 'replace', find: 'class="abc"', replace: 'x' }).error);          // inside a tag: refused
  assert.ok(ps.apply(page, { kind: 'replace', find: 'not there', replace: 'x' }).error);
  var ins = ps.apply(page, { kind: 'insert', anchor: '5 bees', text: 'A new <script>x</script> paragraph' });
  assert.ok(ins.html.indexOf('</p><p>A new &lt;script&gt;x&lt;/script&gt; paragraph</p><p>Honey twice') !== -1, ins.html);
  var sum = ps.apply(page, { kind: 'summary', summary: 'A good summary that is long enough for the door.' });
  assert.strictEqual(sum.summary, 'A good summary that is long enough for the door.');
  assert.strictEqual(sum.html, page.content);
});

// ── integration ──
var srv = { child: null, dir: null, log: '', exited: null };
function startServer() {
  srv.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-suggest-test-'));
  srv.child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: srv.dir, env: { PATH: process.env.PATH, HOME: process.env.HOME || srv.dir, PORT: String(PORT), NEWS_FEED_URL: 'http://127.0.0.1:9/feed', PIXIN_WIKI_TOKEN: DOOR_TOKEN }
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
function call(method, p, headers, body, extra) {
  return new Promise(function(resolve, reject) {
    var r = http.request({ host: '127.0.0.1', port: PORT, path: p, method: method, headers: Object.assign({}, headers || {}, body ? { 'Content-Length': Buffer.byteLength(body) } : {}) }, function(res) {
      var chunks = [];
      res.on('data', function(c) { chunks.push(c); });
      res.on('end', function() { resolve({ status: res.statusCode, location: res.headers.location || '', body: Buffer.concat(chunks).toString() }); });
    });
    r.on('error', reject);
    r.end(body || undefined);
  });
}
function door(method, p, obj) {
  return call(method, '/api/pixin' + p, Object.assign({ Authorization: 'Bearer ' + DOOR_TOKEN }, obj ? { 'Content-Type': 'application/json' } : {}), obj ? JSON.stringify(obj) : undefined);
}
var cookie = '';
var PROXY = { 'Host': 'pixelsdojo-production.up.railway.app', 'X-Forwarded-Host': 'www.pixelsdojo.xyz', 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '203.0.113.9' };
var BROWSER = Object.assign({ Origin: 'https://www.pixelsdojo.xyz', 'Sec-Fetch-Site': 'same-origin' }, PROXY);
var CONTENT = '<h2>Honey</h2><p>Honey comes from bees. Each hive makes 5 jars a day.</p><p>Second paragraph about hives.</p>';

test('set up: server, an admin and a published page', async function() {
  startServer();
  await waitForServer();
  var r = await fetch('http://127.0.0.1:' + PORT + '/register', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'username=adminuser&email=adminuser%40example.com&password=Passw0rd!x&display_name=adminuser' });
  assert.ok(r.status === 200 || r.status === 302);
  await dbRun("UPDATE users SET is_admin = 1 WHERE username = 'adminuser'");
  var l = await fetch('http://127.0.0.1:' + PORT + '/login', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'username=adminuser&password=Passw0rd!x' });
  cookie = l.headers.getSetCookie().map(function(c) { return c.split(';')[0]; }).join('; ');
  await dbRun("INSERT INTO pages (slug, title, content, category, difficulty, summary, status) VALUES ('honey', 'Honey', ?, 'Guides', 'Beginner', '', 'published')", [CONTENT]);
});

test('door: a suggestion is stored as pending and the page does not change; bad ones are refused', async function() {
  var good = { slug: 'honey', kind: 'replace', find: 'Each hive makes 5 jars a day', replace: 'Each hive makes 5 jars of honey a day', reason: 'Says what the jars hold.', idempotency_key: 'sugg-test-0001' };
  var r = await door('POST', '/wiki/suggestions', good);
  assert.strictEqual(r.status, 201, r.body);
  assert.strictEqual(JSON.parse(r.body).status, 'pending');
  assert.strictEqual((await dbAll("SELECT content FROM pages WHERE slug = 'honey'"))[0].content, CONTENT);
  var dup = await door('POST', '/wiki/suggestions', good);
  assert.strictEqual(JSON.parse(dup.body).duplicate, true);
  assert.strictEqual((await door('POST', '/wiki/suggestions', { slug: 'honey', kind: 'replace', find: 'text that is not there', replace: 'x', reason: 'a clear reason here' })).status, 400);
  assert.strictEqual((await door('POST', '/wiki/suggestions', { slug: 'nope', kind: 'summary', summary: 'x'.repeat(60), reason: 'a clear reason here' })).status, 404);
  assert.strictEqual((await door('POST', '/wiki/suggestions', { slug: 'honey', kind: 'replace', find: 'abc', replace: 'abd', reason: 'a clear reason here', status: 'published' })).status, 400);
  assert.strictEqual((await door('DELETE', '/wiki/suggestions')).status, 405);
  assert.strictEqual((await call('POST', '/api/pixin/wiki/suggestions', { 'Content-Type': 'application/json' }, '{}')).status, 401);
  var list = JSON.parse((await door('GET', '/wiki/suggestions')).body);
  assert.strictEqual(list.suggestions.length, 1);
});

test('admin: the list shows before and after; visitors and other sites cannot decide', async function() {
  var page = await call('GET', '/admin/suggestions', { Cookie: cookie });
  assert.strictEqual(page.status, 200);
  assert.ok(page.body.indexOf('Each hive makes 5 jars of honey a day') !== -1 && page.body.indexOf('Before') !== -1 && page.body.indexOf('Approve') !== -1);
  assert.notStrictEqual((await call('GET', '/admin/suggestions')).status, 200);   // a visitor is sent to log in
  var id = (await dbAll('SELECT id FROM page_suggestions'))[0].id;
  assert.strictEqual((await call('POST', '/admin/suggestions/' + id + '/approve', PROXY)).status, 401);
  assert.strictEqual((await call('POST', '/admin/suggestions/' + id + '/approve', Object.assign({ Cookie: cookie, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }, PROXY))).status, 403);
  assert.strictEqual((await dbAll("SELECT content FROM pages WHERE slug = 'honey'"))[0].content, CONTENT);
});

test('admin: Approve applies it once; a stale one is refused; Reject changes nothing', async function() {
  var id = (await dbAll('SELECT id FROM page_suggestions'))[0].id;
  var a = await call('POST', '/admin/suggestions/' + id + '/approve', Object.assign({ Cookie: cookie }, BROWSER));
  assert.strictEqual(a.status, 302);
  var row = (await dbAll("SELECT content FROM pages WHERE slug = 'honey'"))[0];
  assert.ok(row.content.indexOf('Each hive makes 5 jars of honey a day') !== -1 && row.content.indexOf('<h2>Honey</h2>') === 0);
  assert.strictEqual((await dbAll('SELECT status FROM page_suggestions WHERE id = ?', [id]))[0].status, 'approved');
  var again = await call('POST', '/admin/suggestions/' + id + '/approve', Object.assign({ Cookie: cookie }, BROWSER));
  assert.ok(decodeURIComponent(again.location).indexOf('not waiting') !== -1);
  // summary suggestion, then reject
  var s = await door('POST', '/wiki/suggestions', { slug: 'honey', kind: 'summary', summary: 'How honey works in Pixels: where it comes from and what a hive makes.', reason: 'The page has no summary.' });
  assert.strictEqual(s.status, 201, s.body);
  var sid = JSON.parse(s.body).id;
  var rj = await call('POST', '/admin/suggestions/' + sid + '/reject', Object.assign({ Cookie: cookie }, BROWSER));
  assert.strictEqual(rj.status, 302);
  assert.strictEqual((await dbAll("SELECT summary FROM pages WHERE slug = 'honey'"))[0].summary, '');
  // a suggestion that went stale (the page changed under it) cannot be approved
  var t = await door('POST', '/wiki/suggestions', { slug: 'honey', kind: 'insert', anchor: 'Second paragraph about hives', text: 'Hives need a flower nearby to produce honey.', reason: 'Adds a missing fact.' });
  assert.strictEqual(t.status, 201, t.body);
  await dbRun("UPDATE pages SET content = '<p>Totally new text.</p>' WHERE slug = 'honey'");
  var tid = JSON.parse(t.body).id;
  var st = await call('POST', '/admin/suggestions/' + tid + '/approve', Object.assign({ Cookie: cookie }, BROWSER));
  assert.ok(decodeURIComponent(st.location).indexOf('Not applied') !== -1);
  assert.strictEqual((await dbAll("SELECT COUNT(*) AS n FROM pages"))[0].n, 1);                       // no page was ever deleted
});

test('tear down', async function() {
  if (srv.child && srv.exited === null) await new Promise(function(resolve) { srv.child.on('exit', resolve); srv.child.kill('SIGTERM'); });
  try { fs.rmSync(srv.dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});
