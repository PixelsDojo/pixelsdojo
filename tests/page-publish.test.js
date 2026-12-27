// tests/page-publish.test.js — /admin can publish and unpublish ANY page (including Pixin's drafts with pictures); Pixin's door still cannot;
// the editor opens from /admin?edit=ID; a picture line can be moved; the article form carries each picture's "where" and caption to Pixin.

var test = require('node:test');
var assert = require('node:assert');
var http = require('node:http');
var vm = require('node:vm');
var spawn = require('node:child_process').spawn;
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');

var ROOT = path.resolve(__dirname, '..');
var sqlite3 = require(path.join(ROOT, 'node_modules', 'sqlite3'));
var PORT = 25300 + Math.floor(Math.random() * 90);
var TOKEN = 'publish-test-door-token-0123456789abcdef012';
function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

var ADMIN_EJS = fs.readFileSync(path.join(ROOT, 'views', 'admin.ejs'), 'utf8');

// ── the pure "move a line" function from the editor ────────────────────────────────────────────
function mover() {
  var a = ADMIN_EJS.indexOf('// QUILL-MOVE-START');
  var b = ADMIN_EJS.indexOf('// QUILL-MOVE-END');
  assert.ok(a > 0 && b > a);
  var ctx = {};
  vm.createContext(ctx);
  vm.runInContext(ADMIN_EJS.slice(a, b), ctx);
  return ctx.quillMoveLine;
}
function rowOf(html) {                                                                                 // the table row of the draft, and only that row
  var chunk = html.split('<tr data-title=').filter(function(r) { return r.indexOf('pixin draft with a picture') !== -1; })[0];
  return chunk ? chunk.slice(0, chunk.indexOf('</tr>')) : '';
}
function texts(ops) { return ops.map(function(o) { return typeof o.insert === 'string' ? o.insert : '[img]'; }).join(''); }
var DOC = [{ insert: 'Backpack' }, { insert: '\n', attributes: { header: 2 } }, { insert: 'text one\n' }, { insert: { image: 'a.png' } }, { insert: '\n' }, { insert: 'bold ', attributes: { bold: true } }, { insert: 'two\n' }];

test('editor: a picture line moves up and down, keeping headings and formatting', function() {
  var move = mover();
  var imageIndex = 'Backpack\n'.length + 'text one\n'.length;                                       // the cursor on the image
  var up = move(DOC, imageIndex, 'up');
  assert.strictEqual(texts(up.ops), 'Backpack\n[img]\ntext one\nbold two\n');
  assert.strictEqual(up.index, 'Backpack\n'.length);                                                  // the cursor follows the line
  assert.strictEqual(JSON.stringify(up.ops[1]), JSON.stringify({ insert: '\n', attributes: { header: 2 } }));                    // the heading kept its format
  var down = move(DOC, imageIndex, 'down');
  assert.strictEqual(texts(down.ops), 'Backpack\ntext one\nbold two\n[img]\n');
  assert.strictEqual(JSON.stringify(down.ops.filter(function(o) { return o.attributes && o.attributes.bold; })[0]), JSON.stringify({ insert: 'bold ', attributes: { bold: true } }));
  assert.strictEqual(move(DOC, 0, 'up'), null);                                                       // already the first line
  assert.strictEqual(move(DOC, 9999, 'down'), null);                                                  // already the last
  var twice = move(move(DOC, imageIndex, 'up').ops, move(DOC, imageIndex, 'up').index, 'up');
  assert.strictEqual(texts(twice.ops), '[img]\nBackpack\ntext one\nbold two\n');
});

// ── a real server ─────────────────────────────────────────────
var srv = { child: null, dir: null, log: '', exited: null };
async function startServer() {
  srv.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-publish-test-'));
  srv.child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: srv.dir,
    env: { PATH: process.env.PATH, HOME: process.env.HOME || srv.dir, PORT: String(PORT), NEWS_FEED_URL: 'http://127.0.0.1:9/feed', PIXIN_WIKI_TOKEN: TOKEN, PIXIN_PAGE_IMAGES_DIR: path.join(srv.dir, 'imgs') }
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
var DOOR = { Authorization: 'Bearer ' + TOKEN };
var PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.from('png body for the publish test '.repeat(10))]);
var BROWSER = { Origin: 'https://www.pixelsdojo.xyz', 'Sec-Fetch-Site': 'same-origin', 'X-Forwarded-Host': 'www.pixelsdojo.xyz', 'X-Forwarded-Proto': 'https' };
var cookie = '';
var draft = { id: 0, slug: '' };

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

test('set up: an admin and a Pixin draft with a picture (made through the door, like Pixin does)', async function() {
  await startServer();
  await register('adminuser');
  await dbRun("UPDATE users SET is_admin = 1 WHERE username = 'adminuser'");
  cookie = await login('adminuser');
  await dbRun("INSERT INTO pages (slug, title, content, category, difficulty, summary, author_id, status, created_at, updated_at) VALUES ('farming-basics', 'Farming basics', '<h2>Soil</h2><p>x</p>', 'Farming', 'Beginner', 'How farming works in Pixels for new players.', 1, 'published', datetime('now'), datetime('now'))");
  var up = await request('POST', '/api/pixin/images', PNG, Object.assign({ 'Content-Type': 'image/png' }, DOOR));
  assert.strictEqual(up.status, 201);
  var url = JSON.parse(up.body).url;
  var body = Buffer.from(JSON.stringify({ title: 'Pixin draft with a picture', summary: 'A draft written by Pixin with a picture, to be published by the owner.', category: 'Farming', difficulty: 'Intermediate', keywords: ['farming'],
    blocks: [{ type: 'tldr', text: 'Plant every slot.' }, { type: 'h2', text: 'The layout' }, { type: 'img', src: url, alt: 'The farm layout', caption: 'The layout' },
      { type: 'p', text: 'Plant every slot of the farm, water the crops every day and sell what you do not need. This is how the owner farms in Pixels, with the layout shown in the screenshot above.' }] }));
  var d = await request('POST', '/api/pixin/wiki/drafts', body, Object.assign({ 'Content-Type': 'application/json' }, DOOR));
  assert.strictEqual(d.status, 201, d.body);
  var j = JSON.parse(d.body);
  draft = { id: j.id, slug: j.slug, url: url };
  assert.strictEqual(j.admin_edit_path, '/admin?edit=' + j.id);                                       // a link that opens the editor (the old one was raw JSON)
  assert.strictEqual(j.preview_path, '/pages/' + j.slug);
});

test('REGRESSION: the Publish button is there for the admin on a Pixin draft with a picture, in the list and in the editor', async function() {
  var page = await request('GET', '/admin', null, { Cookie: cookie });
  assert.strictEqual(page.status, 200);
  var row = rowOf(page.body);
  assert.ok(row, 'the draft is in the pages list');
  assert.ok(row.indexOf("setPageStatus(" + draft.id + ", 'publish')") !== -1 && row.indexOf('✅ Publish') !== -1, 'a Publish button in the row');
  assert.ok(row.indexOf('Unpublish') === -1);
  assert.ok(row.indexOf('📝 Draft') !== -1);
  // the editor modal: Save & Publish / Save & Unpublish and the status line, filled in when a page opens
  assert.ok(page.body.indexOf('id="editPublishBtn"') !== -1 && page.body.indexOf('id="editUnpublishBtn"') !== -1);
  assert.ok(page.body.indexOf("showEditStatus(page.status || 'published')") !== -1);
  assert.ok(page.body.indexOf('function publishFromEditor(') !== -1 && page.body.indexOf("location.search") !== -1);
  // the page the editor loads: still a draft, the picture in its content
  var json = JSON.parse((await request('GET', '/admin/pages/' + draft.id + '/edit', null, { Cookie: cookie })).body);
  assert.strictEqual(json.status, 'draft');
  assert.ok(json.content.indexOf(draft.url) !== -1);
});

test('the admin publishes and unpublishes it; visitors only ever see it while it is published', async function() {
  var pub = await request('POST', '/admin/pages/' + draft.id + '/publish', null, Object.assign({ Cookie: cookie }, BROWSER));
  assert.strictEqual(pub.status, 200, pub.body);
  assert.deepStrictEqual(JSON.parse(pub.body), { success: true, status: 'published' });
  assert.strictEqual((await dbGet('SELECT status FROM pages WHERE id = ?', [draft.id])).status, 'published');
  var visitor = await request('GET', '/pages/' + draft.slug);
  assert.strictEqual(visitor.status, 200);
  assert.ok(visitor.body.indexOf(draft.url) !== -1);                                                  // the picture is on the public page
  var list = await request('GET', '/admin', null, { Cookie: cookie });
  var row = rowOf(list.body);
  assert.ok(row.indexOf("setPageStatus(" + draft.id + ", 'unpublish')") !== -1 && row.indexOf("'publish')") === -1);
  var unpub = await request('POST', '/admin/pages/' + draft.id + '/unpublish', null, Object.assign({ Cookie: cookie }, BROWSER));
  assert.deepStrictEqual(JSON.parse(unpub.body), { success: true, status: 'draft' });
  assert.strictEqual((await request('GET', '/pages/' + draft.slug)).status, 404);
  assert.strictEqual((await request('GET', '/pages/' + draft.slug, null, { Cookie: cookie })).status, 200);       // the admin still sees the draft
  assert.strictEqual((await request('POST', '/admin/pages/99999/publish', null, Object.assign({ Cookie: cookie }, BROWSER))).status, 404);
});

test('only an admin on this site can change a status; Pixin\'s door cannot publish through the old admin path', async function() {
  assert.strictEqual((await request('POST', '/admin/pages/' + draft.id + '/publish', null, BROWSER)).status, 401);                                   // a visitor
  assert.strictEqual((await request('POST', '/admin/pages/' + draft.id + '/publish', null, Object.assign({ Cookie: cookie }, { Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }))).status, 403);
  await register('plainuser');
  var plain = await login('plainuser');
  assert.strictEqual((await request('POST', '/admin/pages/' + draft.id + '/publish', null, Object.assign({ Cookie: plain }, BROWSER))).status, 403);   // a logged-in non-admin
  assert.strictEqual((await dbGet('SELECT status FROM pages WHERE id = ?', [draft.id])).status, 'draft');
  var viaDoor = await request('POST', '/api/pixin/pages/' + draft.id + '/publish', null, DOOR);
  assert.ok(viaDoor.status === 404 || viaDoor.status === 405);
  var forced = await request('POST', '/api/pixin/wiki/drafts', Buffer.from(JSON.stringify({ title: 'Forced publish attempt', status: 'published' })), Object.assign({ 'Content-Type': 'application/json' }, DOOR));
  assert.strictEqual(forced.status, 400);
  assert.strictEqual((await dbGet('SELECT status FROM pages WHERE id = ?', [draft.id])).status, 'draft');
});

// ── the article form: where / caption per picture ───────────────────────────────────────────────
function multipart(parts) {
  var boundary = '----pdtest' + Math.random().toString(16).slice(2);
  var chunks = [];
  parts.forEach(function(p) {
    chunks.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + p.name + '"' + (p.filename ? '; filename="' + p.filename + '"' : '') + '\r\n' + (p.type ? 'Content-Type: ' + p.type + '\r\n' : '') + '\r\n'),
      Buffer.isBuffer(p.value) ? p.value : Buffer.from(String(p.value)), Buffer.from('\r\n'));
  });
  chunks.push(Buffer.from('--' + boundary + '--\r\n'));
  return { type: 'multipart/form-data; boundary=' + boundary, body: Buffer.concat(chunks) };
}

test('my article: each picture row carries its own "where" and caption; the door hands them to Pixin', async function() {
  var m = multipart([{ name: 'text', value: 'My guide to farming in Pixels. '.repeat(20) },
    { name: 'pic_1', filename: 'Floating backpack.png', type: 'image/png', value: PNG }, { name: 'where_1', value: 'under:  The new   floating backpack' }, { name: 'caption_1', value: 'The backpack in the shop' },
    { name: 'pic_2', filename: 'second.png', type: 'image/png', value: PNG }, { name: 'where_2', value: '' }, { name: 'caption_2', value: '' },
    { name: 'pic_4', filename: 'fourth.png', type: 'image/png', value: PNG }, { name: 'where_4', value: 'after: the farm paragraph' }, { name: 'caption_4', value: '' },
    { name: 'pictures', filename: 'old style.png', type: 'image/png', value: PNG }]);
  var r = await request('POST', '/admin/pixin/article', m.body, Object.assign({ 'Content-Type': m.type, Cookie: cookie }, BROWSER));
  assert.strictEqual(r.status, 302, r.body.slice(0, 200));
  var pending = JSON.parse((await request('GET', '/api/pixin/inbox/pending', null, DOOR)).body);
  var files = pending.items[0].files;
  assert.deepStrictEqual(files.map(function(f) { return f.name; }), ['Floating backpack.png', 'second.png', 'fourth.png', 'old style.png']);
  assert.deepStrictEqual(files.map(function(f) { return f.where; }), ['under: The new floating backpack', '', 'after: the farm paragraph', '']);
  assert.deepStrictEqual(files.map(function(f) { return f.caption; }), ['The backpack in the shop', '', '', '']);
  var ack = await request('POST', '/api/pixin/inbox/ack', Buffer.from(JSON.stringify({ ids: [pending.items[0].id] })), Object.assign({ 'Content-Type': 'application/json' }, DOOR));
  assert.strictEqual(ack.status, 200);
  var page = await request('GET', '/admin/pixin', null, { Cookie: cookie });
  assert.ok(page.body.indexOf('name="where_1"') !== -1 && page.body.indexOf('name="caption_10"') !== -1 && page.body.indexOf('under: The new floating backpack') !== -1);
});

test('tear down', async function() { await stopServer(); });
