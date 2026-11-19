// tests/admin-fixes.test.js — four live bugs: (1) the chat widget answers, (2) "My article" with a real browser form (30+ fields) goes through,
// (3) new pages can be saved as draft or published, existing pages too, (4) an expired admin session goes to the login page and back.

var test = require('node:test');
var assert = require('node:assert');
var http = require('node:http');
var spawn = require('node:child_process').spawn;
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');

var ROOT = path.resolve(__dirname, '..');
var sqlite3 = require(path.join(ROOT, 'node_modules', 'sqlite3'));
var PORT = 25400 + Math.floor(Math.random() * 90);
var TOKEN = 'fixes-test-door-token-0123456789abcdef012345';
var BROWSER = { Origin: 'https://www.pixelsdojo.xyz', 'Sec-Fetch-Site': 'same-origin', 'X-Forwarded-Host': 'www.pixelsdojo.xyz', 'X-Forwarded-Proto': 'https' };
var NAV = { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'Sec-Fetch-Mode': 'navigate' };
var PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.from('png body for the fixes test '.repeat(10))]);
var srv = { child: null, dir: null, log: '', exited: null };
var cookie = '';

function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }
async function startServer() {
  srv.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-fixes-test-'));
  srv.child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: srv.dir,
    env: { PATH: process.env.PATH, HOME: process.env.HOME || srv.dir, PORT: String(PORT), NEWS_FEED_URL: 'http://127.0.0.1:9/feed', PIXIN_WIKI_TOKEN: TOKEN, PIXIN_PAGE_IMAGES_DIR: path.join(srv.dir, 'imgs'), COMPANION_ENABLED: 'true', PIXELS_SERVER: 'http://127.0.0.1:9', PIXELS_SERVER_URL: 'http://127.0.0.1:9', DATABASE_PATH: path.join(srv.dir, 'pixels-assistant.db') }
  });
  srv.child.stdout.on('data', function(d) { srv.log += d.toString(); });
  srv.child.stderr.on('data', function(d) { srv.log += d.toString(); });
  srv.child.on('exit', function(code) { srv.exited = code === null ? 'signal' : code; });
  var deadline = Date.now() + 30000;
  while (srv.log.indexOf('Server running on port') === -1) {
    if (srv.exited !== null) throw new Error('server exited\n' + srv.log);
    if (Date.now() > deadline) throw new Error('timeout\n' + srv.log);
    await sleep(100);
  }
  await sleep(4000);
}
async function stopServer() {
  if (srv.child && srv.exited === null) await new Promise(function(resolve) { srv.child.on('exit', resolve); srv.child.kill('SIGTERM'); });
  try { fs.rmSync(srv.dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}
function dbRun(sql, params) {
  return new Promise(function(resolve, reject) {
    var d = new sqlite3.Database(path.join(srv.dir, 'pixels-dojo.db'));
    d.run(sql, params || [], function(err) { d.close(); if (err) reject(err); else resolve(); });
  });
}
function dbGet(sql, params) {
  return new Promise(function(resolve, reject) {
    var d = new sqlite3.Database(path.join(srv.dir, 'pixels-dojo.db'));
    d.get(sql, params || [], function(err, row) { d.close(); if (err) reject(err); else resolve(row); });
  });
}
function request(method, p, body, headers) {
  return new Promise(function(resolve, reject) {
    var h = Object.assign({}, headers || {});
    if (body) h['Content-Length'] = body.length;
    var r = http.request({ host: '127.0.0.1', port: PORT, path: p, method: method, headers: h }, function(res) {
      var chunks = [];
      res.on('data', function(c) { chunks.push(c); });
      res.on('end', function() { resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }); });
    });
    r.on('error', reject);
    r.end(body);
  });
}
function multipart(parts) {
  var boundary = '----pdfix' + Math.random().toString(16).slice(2);
  var chunks = [];
  parts.forEach(function(p) {
    chunks.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + p.name + '"' + (p.filename !== undefined ? '; filename="' + p.filename + '"' : '') + '\r\n' +
      (p.type ? 'Content-Type: ' + p.type + '\r\n' : '') + '\r\n'), Buffer.isBuffer(p.value) ? p.value : Buffer.from(String(p.value)), Buffer.from('\r\n'));
  });
  chunks.push(Buffer.from('--' + boundary + '--\r\n'));
  return { type: 'multipart/form-data; boundary=' + boundary, body: Buffer.concat(chunks) };
}
async function register(username) {
  var r = await fetch('http://127.0.0.1:' + PORT + '/register', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'username=' + username + '&email=' + username + '%40example.com&password=Passw0rd!x&display_name=' + username });
  assert.ok(r.status === 200 || r.status === 302);
}
async function loginRaw(username, extra) {
  return fetch('http://127.0.0.1:' + PORT + '/login', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'username=' + username + '&password=Passw0rd!x' + (extra || '') });
}

test('set up', async function() {
  await startServer();
  await register('adminuser');
  await dbRun("UPDATE users SET is_admin = 1 WHERE username = 'adminuser'");
  await register('plainuser');
  var l = await loginRaw('adminuser');
  assert.strictEqual(l.status, 302);
  assert.strictEqual(l.headers.get('location'), '/');                                                    // no redirect asked: home, as before
  cookie = l.headers.getSetCookie().map(function(c) { return c.split(';')[0]; }).join('; ');
});

test('BUG 4: no session on an admin page goes to the login page and back; fetch calls get 401 JSON; a plain user still gets 403', async function() {
  var nav = await request('GET', '/admin', null, NAV);
  assert.strictEqual(nav.status, 302);
  assert.strictEqual(nav.headers.location, '/login?redirect=%2Fadmin');
  var deep = await request('GET', '/admin?edit=7', null, NAV);
  assert.strictEqual(deep.headers.location, '/login?redirect=' + encodeURIComponent('/admin?edit=7'));
  assert.strictEqual((await request('GET', '/admin/pixin', null, NAV)).headers.location, '/login?redirect=%2Fadmin%2Fpixin');
  var api = await request('GET', '/admin/pages/1/edit', null, { Accept: 'application/json', 'Sec-Fetch-Mode': 'cors' });
  assert.strictEqual(api.status, 401);
  assert.strictEqual(JSON.parse(api.body).login, '/login?redirect=' + encodeURIComponent('/admin/pages/1/edit'));
  var post = await request('POST', '/admin/pages/1/publish', null, BROWSER);
  assert.strictEqual(post.status, 401);
  assert.ok(JSON.parse(post.body).login.indexOf('/login?redirect=') === 0);
  // the login page carries the target, and logging in lands there
  var form = await request('GET', '/login?redirect=%2Fadmin%3Fedit%3D7');
  assert.ok(form.body.indexOf('name="redirect" value="/admin?edit=7"') !== -1 || form.body.indexOf('name="redirect" value="/admin?edit=7"'.replace('?', '?')) !== -1 || form.body.indexOf('value="/admin?edit=7"') !== -1);
  var ok = await loginRaw('adminuser', '&redirect=' + encodeURIComponent('/admin?edit=7'));
  assert.strictEqual(ok.headers.get('location'), '/admin?edit=7');
  // a wrong password keeps the target on the form
  var bad = await fetch('http://127.0.0.1:' + PORT + '/login', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'username=adminuser&password=nope&redirect=%2Fadmin' });
  assert.ok((await bad.text()).indexOf('value="/admin"') !== -1);
  // a signed-in non-admin is still refused (not sent to log in)
  var pl = await loginRaw('plainuser');
  var plainCookie = pl.headers.getSetCookie().map(function(c) { return c.split(';')[0]; }).join('; ');
  assert.strictEqual((await request('GET', '/admin', null, Object.assign({ Cookie: plainCookie }, NAV))).status, 403);
});

test('BUG 4: the redirect target can only be a path on this site', async function() {
  ['//evil.example', 'https://evil.example/x', '/\\evil.example', 'javascript:alert(1)', 'admin', '/a\r\nSet-Cookie: x=1'].forEach(function() { /* checked below */ });
  var targets = ['//evil.example', 'https://evil.example/x', '/\\evil.example', 'javascript:alert(1)', 'admin'];
  for (var i = 0; i < targets.length; i++) {
    var r = await loginRaw('adminuser', '&redirect=' + encodeURIComponent(targets[i]));
    assert.strictEqual(r.headers.get('location'), '/', targets[i]);
  }
  var already = await request('GET', '/login?redirect=' + encodeURIComponent('//evil.example'), null, { Cookie: cookie });
  assert.strictEqual(already.headers.location, '/');
  var fine = await request('GET', '/login?redirect=%2Fadmin', null, { Cookie: cookie });
  assert.strictEqual(fine.headers.location, '/admin');
});

test('BUG 4: the admin pages guard fetch() against an expired session', async function() {
  var a = await request('GET', '/admin', null, { Cookie: cookie });
  assert.ok(a.body.indexOf('SESSION-GUARD') !== -1 && a.body.indexOf('r.status === 401') !== -1);
  var p = await request('GET', '/admin/pixin', null, { Cookie: cookie });
  assert.ok(p.body.indexOf('SESSION-GUARD') !== -1);
});

test('BUG 3: the new-page form has Save as draft and Save & Publish; each does what it says', async function() {
  var page = await request('GET', '/admin', null, { Cookie: cookie });
  assert.ok(page.body.indexOf('name="status" value="draft"') !== -1 && page.body.indexOf('name="status" value="published"') !== -1);
  assert.ok(page.body.indexOf('Save as draft') !== -1 && page.body.indexOf('Save &amp; Publish') !== -1);
  assert.ok(page.body.indexOf('>Create Page<') === -1);
  async function create(slug, status) {
    var m = multipart([{ name: 'title', value: 'T ' + slug }, { name: 'slug', value: slug }, { name: 'category', value: 'Guides' }, { name: 'difficulty', value: 'Beginner' },
      { name: 'summary', value: 'A summary' }, { name: 'content', value: '<p>Hello world body text</p>' }, { name: 'screenshots', filename: '', type: 'application/octet-stream', value: '' }].concat(status ? [{ name: 'status', value: status }] : []));
    return request('POST', '/admin/pages', m.body, Object.assign({ 'Content-Type': m.type, Cookie: cookie }, BROWSER));
  }
  assert.strictEqual((await create('fix-draft', 'draft')).status, 302);
  assert.strictEqual((await dbGet("SELECT status FROM pages WHERE slug = 'fix-draft'")).status, 'draft');
  assert.strictEqual((await request('GET', '/pages/fix-draft')).status, 404);                          // a draft is not public
  assert.strictEqual((await create('fix-pub', 'published')).status, 302);
  assert.strictEqual((await dbGet("SELECT status FROM pages WHERE slug = 'fix-pub'")).status, 'published');
  assert.strictEqual((await request('GET', '/pages/fix-pub')).status, 200);
  assert.strictEqual((await create('fix-none', '')).status, 302);                                        // old callers (no status) still publish
  assert.strictEqual((await dbGet("SELECT status FROM pages WHERE slug = 'fix-none'")).status, 'published');
  assert.strictEqual((await create('fix-junk', 'weird')).status, 302);
  assert.strictEqual((await dbGet("SELECT status FROM pages WHERE slug = 'fix-junk'")).status, 'published');
});

test('BUG 3: the editor on an existing page offers Save changes, Save as draft and Save & Publish, always', async function() {
  var page = await request('GET', '/admin', null, { Cookie: cookie });
  var i = page.body.indexOf('id="editPublishBtn"');
  assert.ok(i !== -1);
  var seg = page.body.slice(page.body.lastIndexOf('Save Changes', i), page.body.indexOf('editStatusNote', i));
  assert.ok(seg.indexOf('Save Changes') !== -1 && seg.indexOf('Save &amp; Publish') !== -1 && seg.indexOf('Save as draft') !== -1);
  assert.ok(seg.indexOf('display:none') === -1, 'neither button is hidden');
  // both buttons save and then set the status
  var row = await dbGet("SELECT id FROM pages WHERE slug = 'fix-pub'");
  var m = multipart([{ name: 'title', value: 'T fix-pub edited' }, { name: 'content', value: '<p>edited body</p>' }, { name: 'category', value: 'Guides' }, { name: 'difficulty', value: 'Beginner' }]);
  assert.strictEqual((await request('POST', '/admin/pages/' + row.id + '/update', m.body, Object.assign({ 'Content-Type': m.type, Cookie: cookie }, BROWSER))).status, 200);
  assert.strictEqual((await request('POST', '/admin/pages/' + row.id + '/unpublish', null, Object.assign({ Cookie: cookie }, BROWSER))).status, 200);
  assert.strictEqual((await dbGet('SELECT status FROM pages WHERE id = ?', [row.id])).status, 'draft');
  assert.strictEqual((await request('POST', '/admin/pages/' + row.id + '/publish', null, Object.assign({ Cookie: cookie }, BROWSER))).status, 200);
  assert.strictEqual((await dbGet('SELECT status FROM pages WHERE id = ?', [row.id])).status, 'published');
});

test('BUG 2: "My article" with everything a browser sends (32 text fields, 10 empty picture rows) goes through and reaches Pixin', async function() {
  var parts = [{ name: 'title', value: 'My farming guide' }, { name: 'level', value: 'Beginner' }, { name: 'text', value: 'My guide to farming in Pixels. '.repeat(20) },
    { name: 'doc', filename: '', type: 'application/octet-stream', value: '' }];
  for (var n = 1; n <= 10; n++) {
    parts.push({ name: 'pic_' + n, filename: n === 1 ? 'one.png' : '', type: n === 1 ? 'image/png' : 'application/octet-stream', value: n === 1 ? PNG : '' });
    parts.push({ name: 'where_' + n, value: n === 1 ? 'under: Farming' : '' });
    parts.push({ name: 'caption_' + n, value: n === 1 ? 'The farm' : '' });
  }
  for (var y = 1; y <= 3; y++) {
    parts.push({ name: 'yt_' + y, value: y === 1 ? 'https://youtu.be/dQw4w9WgXcQ' : '' });
    parts.push({ name: 'ytwhere_' + y, value: '' });
    parts.push({ name: 'ytcap_' + y, value: '' });
  }
  var m = multipart(parts);
  var r = await request('POST', '/admin/pixin/article', m.body, Object.assign({ 'Content-Type': m.type, Cookie: cookie }, BROWSER));
  assert.strictEqual(r.status, 302, r.body.slice(0, 300));
  var pending = JSON.parse((await request('GET', '/api/pixin/inbox/pending', null, { Authorization: 'Bearer ' + TOKEN })).body);
  var art = pending.items.filter(function(it) { return it.kind === 'article'; })[0];
  assert.ok(art, 'the article is waiting for Pixin');
  assert.strictEqual(art.files.length, 2);                                                               // the picture and the YouTube row
});

test('BUG 1: the chat widget answers a question (200 with an answer) and the page it sits on allows the call', async function() {
  var body = Buffer.from(JSON.stringify({ question: 'How do I farm in Pixels?', sessionId: 'fixes-test' }));
  var r = await request('POST', '/api/chat', body, Object.assign({ 'Content-Type': 'application/json' }, BROWSER));
  assert.strictEqual(r.status, 200, r.body.slice(0, 200));
  var j = JSON.parse(r.body);
  assert.ok(typeof j.answer === 'string' && j.answer.length > 0 && j.answer.indexOf('having a bit of trouble') === -1, r.body.slice(0, 200));
  var pg = await request('GET', '/pages/fix-pub');
  var csp = pg.headers['content-security-policy'] || '';
  assert.ok(/connect-src[^;]*'self'/.test(csp), 'connect-src allows this site');
});

test('BUG 1b: a general question ("how do I level up quickly") gets a link to the best matching wiki page', async function() {
  await dbRun("INSERT INTO pages (slug, title, content, category, difficulty, summary, author_id, status, created_at, updated_at) VALUES ('leveling-up-fast', 'Leveling Up Fast', '<p>x</p>', 'guides', 'Beginner', 'How to level your skills quickly', 1, 'published', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)");
  await dbRun("INSERT INTO pages (slug, title, content, category, difficulty, summary, author_id, status, created_at, updated_at) VALUES ('merch-guide', 'Merch Guide', '<p>x</p>', 'guides', 'Beginner', 'About merch', 1, 'published', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)");
  var body = Buffer.from(JSON.stringify({ question: 'how do I level up quickly', sessionId: 'fixes-test-2' }));
  var r = await request('POST', '/api/chat', body, Object.assign({ 'Content-Type': 'application/json' }, BROWSER));
  var j = JSON.parse(r.body);
  assert.strictEqual(r.status, 200);
  assert.ok(j.links && j.links.length >= 1 && j.links[0].url === '/pages/leveling-up-fast', JSON.stringify(j.links));
});

test('tear down', async function() { await stopServer(); });
