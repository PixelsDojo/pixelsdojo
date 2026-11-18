// tests/pixin-images.test.js — the door's picture upload (POST /api/pixin/images) and the img block of a draft:
// the owner's article pictures get onto the site, safely, and only pictures that came through the door can be placed in a draft.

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
var PORT = 24900 + Math.floor(Math.random() * 90);
var TOKEN = 'image-test-door-token-0123456789abcdef0123';
function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

// ── unit: the img block ───────────────────────────────────────
var T = door._test;
test('img block: only an address from the door, with alt text, becomes a picture', function() {
  var good = '/images/pages/pixin-0123456789abcdef.png';
  var ok = function(src) { return src === good; };
  var errs = [];
  var built = T.buildBody([{ type: 'h2', text: 'Farming' }, { type: 'img', src: good, alt: 'The farm after the update', caption: 'My farm, see [guide](/pages/farming-basics)' }], [], errs, ok);
  assert.deepStrictEqual(errs, []);
  assert.ok(built.html.indexOf('<p><img src="' + good + '" alt="The farm after the update" loading="lazy"></p>') !== -1);
  assert.ok(built.html.indexOf('<em>My farm, see <a href="/pages/farming-basics">guide</a></em>') !== -1);
  function bad(block) { var e = []; T.buildBody([{ type: 'h2', text: 'Farming' }, block], [], e, ok); return e.join(' | '); }
  assert.match(bad({ type: 'img', src: '/images/pages/../../etc/passwd', alt: 'xxx' }), /image upload/);
  assert.match(bad({ type: 'img', src: 'https://evil.example/a.png', alt: 'xxx' }), /image upload/);
  assert.match(bad({ type: 'img', src: '/images/pages/pixin-ffffffffffffffff.png', alt: 'xxx' }), /not a picture uploaded/);   // right shape, not on the site
  assert.match(bad({ type: 'img', src: good }), /alt/);
  assert.match(bad({ type: 'img', src: good, alt: '<script>alert(1)</script>' }), /^$/);                                     // escaped, not refused
  var e2 = [];
  var html = T.buildBody([{ type: 'h2', text: 'Farming' }, { type: 'img', src: good, alt: '<script>alert(1)</script>' }], [], e2, ok).html;
  assert.ok(html.indexOf('<script>') === -1 && html.indexOf('&lt;script&gt;') !== -1);
  assert.match(bad({ type: 'video', src: 'x' }), /img/);
});

// ── integration: a real server ────────────────────────────────
var srv = { child: null, dir: null, imgdir: null, log: '', exited: null };
async function startServer() {
  srv.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pixin-images-test-'));
  srv.imgdir = path.join(srv.dir, 'page-images');
  srv.child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: srv.dir,
    env: { PATH: process.env.PATH, HOME: process.env.HOME || srv.dir, PORT: String(PORT), NEWS_FEED_URL: 'http://127.0.0.1:9/feed', PIXIN_WIKI_TOKEN: TOKEN, PIXIN_PAGE_IMAGES_DIR: srv.imgdir }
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
  await sleep(1500);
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
function req(method, p, body, headers) {
  return new Promise(function(resolve, reject) {
    var h = Object.assign({ Authorization: 'Bearer ' + TOKEN }, headers || {});
    if (body) h['Content-Length'] = body.length;
    var r = http.request({ host: '127.0.0.1', port: PORT, path: p, method: method, headers: h }, function(res) {
      var chunks = [];
      res.on('data', function(c) { chunks.push(c); });
      res.on('end', function() { resolve({ status: res.statusCode, type: res.headers['content-type'] || '', buf: Buffer.concat(chunks) }); });
    });
    r.on('error', reject);
    r.end(body);
  });
}
var PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.from('png body for the picture test '.repeat(10))]);
var JPG = Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.from('jpg body for the picture test '.repeat(10))]);
var uploaded = '';

test('set up: server with a page (so a category exists)', async function() {
  await startServer();
  await dbRun("INSERT INTO pages (slug, title, content, category, difficulty, summary, author_id, status, created_at, updated_at) VALUES ('farming-basics', 'Farming basics', '<h2>Soil</h2><p>x</p>', 'Farming', 'Beginner', 'How farming works in Pixels for new players.', 1, 'published', datetime('now'), datetime('now'))");
});

test('upload: a picture is checked, renamed by the server, stored, and served at /images/pages/', async function() {
  var r = await req('POST', '/api/pixin/images', PNG, { 'Content-Type': 'image/png' });
  assert.strictEqual(r.status, 201, r.buf.toString());
  var j = JSON.parse(r.buf.toString());
  assert.match(j.url, /^\/images\/pages\/pixin-[0-9a-f]{16}\.png$/);
  uploaded = j.url;
  assert.ok(fs.readFileSync(path.join(srv.imgdir, path.basename(j.url))).equals(PNG));
  var served = await req('GET', j.url, null, {});
  assert.strictEqual(served.status, 200);
  assert.ok(served.buf.equals(PNG));
  var jpg = await req('POST', '/api/pixin/images', JPG, { 'Content-Type': 'image/jpeg' });
  assert.match(JSON.parse(jpg.buf.toString()).url, /\.jpg$/);
});

test('upload: wrong bytes, wrong type, too big, no token, wrong method are refused', async function() {
  assert.strictEqual((await req('POST', '/api/pixin/images', Buffer.from('this is text, not a picture at all'), { 'Content-Type': 'image/png' })).status, 400);
  assert.strictEqual((await req('POST', '/api/pixin/images', JPG, { 'Content-Type': 'image/png' })).status, 400);             // a jpg declared as png
  assert.strictEqual((await req('POST', '/api/pixin/images', PNG, { 'Content-Type': 'text/plain' })).status, 415);
  assert.strictEqual((await req('POST', '/api/pixin/images', Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024)]), { 'Content-Type': 'image/png' })).status, 413);
  assert.strictEqual((await req('POST', '/api/pixin/images', PNG, { 'Content-Type': 'image/png', Authorization: 'Bearer wrong' })).status, 401);
  assert.strictEqual((await req('GET', '/api/pixin/images')).status, 405);
  assert.strictEqual((await req('PUT', '/api/pixin/images', PNG, { 'Content-Type': 'image/png' })).status, 405);
  assert.strictEqual(fs.readdirSync(srv.imgdir).length, 2);                                                                    // only the two good pictures
});

var DRAFT = { title: 'My farming guide with pictures', summary: 'How the owner farms in Pixels, with screenshots of the farm layout.', category: 'Farming', difficulty: 'Intermediate',
  keywords: ['farming', 'pixels'] };

test('a draft with an img block: the picture is in the draft; an address that was not uploaded is refused', async function() {
  var good = Object.assign({}, DRAFT, { blocks: [{ type: 'tldr', text: 'Plant every slot.' }, { type: 'h2', text: 'The layout' }, { type: 'img', src: uploaded, alt: 'My farm layout', caption: 'The layout I use' }, { type: 'p', text: 'Plant every slot of the farm, water the crops every day and sell what you do not need. This is how the owner farms in Pixels, with the layout shown in the screenshot above, and it works well.' }] });
  var r = await req('POST', '/api/pixin/wiki/drafts', Buffer.from(JSON.stringify(good)), { 'Content-Type': 'application/json' });
  assert.strictEqual(r.status, 201, r.buf.toString());
  var row = await dbGet("SELECT status, content FROM pages WHERE id = ?", [JSON.parse(r.buf.toString()).id]);
  assert.strictEqual(row.status, 'draft');
  assert.ok(row.content.indexOf('<img src="' + uploaded + '" alt="My farm layout" loading="lazy">') !== -1, row.content);
  var fake = Object.assign({}, DRAFT, { blocks: [{ type: 'h2', text: 'The layout' }, { type: 'img', src: '/images/pages/pixin-ffffffffffffffff.png', alt: 'My farm layout' }] });
  var r2 = await req('POST', '/api/pixin/wiki/drafts', Buffer.from(JSON.stringify(fake)), { 'Content-Type': 'application/json' });
  assert.strictEqual(r2.status, 400);
  assert.match(r2.buf.toString(), /not a picture uploaded through the door/);
});

test('tear down', async function() { await stopServer(); });
