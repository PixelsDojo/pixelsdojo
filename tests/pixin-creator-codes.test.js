// tests/pixin-creator-codes.test.js — Creator Codes directory on /admin/pixin,
// @handle normalization, duplicate handles, write auth, and GET /api/pixin/creator-codes.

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
var PORT = 28100 + Math.floor(Math.random() * 80);
var TOKEN = 'creator-codes-door-token-0123456789abcdef';
function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

test('normalizeXHandle strips @, trims, and lowercases', function() {
  assert.strictEqual(door.normalizeXHandle('  @PixelsDojo  '), 'pixelsdojo');
  assert.strictEqual(door.normalizeXHandle('@@FarmQueen'), 'farmqueen');
  assert.strictEqual(door.normalizeXHandle('BuilderBob'), 'builderbob');
  assert.strictEqual(door.normalizeXHandle(''), '');
  assert.ok(door.isValidXHandle('pixelsdojo'));
  assert.ok(!door.isValidXHandle('bad handle'));
  assert.ok(!door.isValidXHandle('no-hyphen'));
});

test('parseCreatorCodeInput normalizes the handle and rejects bad rows', function() {
  var ok = door.parseCreatorCodeInput({
    x_handle: ' @PixelsDojo ',
    display_name: 'Pixels Dojo',
    creator_code: 'PIXELSDOJO',
    platform: '',
    notes: '  site owner  '
  });
  assert.ok(ok.value);
  assert.strictEqual(ok.value.x_handle, 'pixelsdojo');
  assert.strictEqual(ok.value.platform, 'x');
  assert.strictEqual(ok.value.notes, 'site owner');
  assert.strictEqual(ok.value.active, 1);
  var missing = door.parseCreatorCodeInput({ x_handle: '@x', display_name: '', creator_code: 'CODE' });
  assert.ok(missing.errors && missing.errors.length);
  var badCode = door.parseCreatorCodeInput({ x_handle: 'okhandle', display_name: 'Ok', creator_code: 'bad code!' });
  assert.ok(badCode.errors && badCode.errors[0].indexOf('Creator code') !== -1);
});

var srv = { child: null, dir: null, log: '', exited: null };
async function startServer() {
  srv.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pixin-codes-test-'));
  srv.log = '';
  srv.exited = null;
  var env = {
    PATH: process.env.PATH, HOME: process.env.HOME || srv.dir, PORT: String(PORT),
    NEWS_FEED_URL: 'http://127.0.0.1:9/feed', PIXIN_WIKI_TOKEN: TOKEN,
    PIXIN_DOOR_RATE_PER_MIN: '1000', COMPANION_ENABLED: 'false',
    PIXIN_PAGE_IMAGES_DIR: path.join(srv.dir, 'imgs')
  };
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
      var cols = await dbAll('PRAGMA table_info(creator_codes)');
      if (cols && cols.length) break;
    } catch (e) { /* table still coming up */ }
    await sleep(100);
  }
  await sleep(300);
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
function formBody(obj) {
  return Buffer.from(Object.keys(obj).map(function(k) { return encodeURIComponent(k) + '=' + encodeURIComponent(obj[k]); }).join('&'));
}
function doorCall(method, p) {
  return request(method, '/api/pixin' + p, null, { Authorization: 'Bearer ' + TOKEN });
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
var BROWSER = { Origin: 'https://www.pixelsdojo.xyz', 'Sec-Fetch-Site': 'same-origin', 'X-Forwarded-Host': 'www.pixelsdojo.xyz', 'X-Forwarded-Proto': 'https', 'Content-Type': 'application/x-www-form-urlencoded' };
var cookie = '';
var createdId = 0;

var NEW_CODE = {
  x_handle: '@PixelsDojo',
  display_name: 'Pixels Dojo',
  creator_code: 'PIXELSDOJO',
  platform: 'x',
  notes: 'site owner',
  active: '1'
};

test('set up the creator codes server and an admin', async function() {
  await startServer();
  var cols = await dbAll('PRAGMA table_info(creator_codes)');
  var names = cols.map(function(c) { return c.name; });
  ['id', 'x_handle', 'display_name', 'creator_code', 'platform', 'notes', 'active', 'created_at', 'updated_at'].forEach(function(n) {
    assert.ok(names.indexOf(n) !== -1, 'missing column ' + n);
  });
  await register('adminuser');
  await dbRun("UPDATE users SET is_admin = 1 WHERE username = 'adminuser'");
  cookie = await login('adminuser');
});

test('GET /api/pixin/creator-codes needs the token, like /picks', async function() {
  assert.strictEqual((await fetch('http://127.0.0.1:' + PORT + '/api/pixin/creator-codes')).status, 401);
  var empty = await doorCall('GET', '/creator-codes');
  assert.strictEqual(empty.status, 200);
  var j = JSON.parse(empty.body);
  assert.strictEqual(j.ok, true);
  assert.ok(Array.isArray(j.creators));
  assert.strictEqual(j.creators.length, 0);
  assert.strictEqual((await doorCall('POST', '/creator-codes')).status, 405);
});

test('admin writes are refused for visitors and other sites', async function() {
  var visitor = await request('POST', '/admin/pixin/creator-codes', formBody(NEW_CODE), BROWSER);
  assert.strictEqual(visitor.status, 401);
  var evil = await request('POST', '/admin/pixin/creator-codes', formBody(NEW_CODE), Object.assign({ Cookie: cookie, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site', 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-Host': 'www.pixelsdojo.xyz' }));
  assert.strictEqual(evil.status, 403);
  assert.strictEqual((await dbGet('SELECT COUNT(*) AS n FROM creator_codes')).n, 0);
  var page = await request('GET', '/admin/pixin', null, {});
  assert.strictEqual(page.status, 302);
});

test('admin can add a creator code and the handle is normalized', async function() {
  var page = await request('GET', '/admin/pixin', null, { Cookie: cookie });
  assert.strictEqual(page.status, 200, page.body.slice(0, 200));
  assert.ok(page.body.indexOf('Creator Codes') !== -1);
  assert.ok(page.body.indexOf('action="/admin/pixin/creator-codes"') !== -1);

  var bad = await request('POST', '/admin/pixin/creator-codes', formBody({ x_handle: 'bad handle', display_name: 'Nope', creator_code: 'NOPE', active: '1' }), Object.assign({ Cookie: cookie }, BROWSER));
  assert.strictEqual(bad.status, 200);
  assert.ok(bad.body.indexOf('X handle must be') !== -1);

  var add = await request('POST', '/admin/pixin/creator-codes', formBody(NEW_CODE), Object.assign({ Cookie: cookie }, BROWSER));
  assert.strictEqual(add.status, 302, add.body.slice(0, 200));
  assert.ok(String(add.headers.location || '').indexOf('/admin/pixin?saved=') === 0);
  var row = await dbGet('SELECT * FROM creator_codes WHERE x_handle = ?', ['pixelsdojo']);
  assert.ok(row);
  createdId = row.id;
  assert.strictEqual(row.x_handle, 'pixelsdojo');
  assert.strictEqual(row.display_name, 'Pixels Dojo');
  assert.strictEqual(row.creator_code, 'PIXELSDOJO');
  assert.strictEqual(row.platform, 'x');
  assert.strictEqual(row.notes, 'site owner');
  assert.strictEqual(row.active, 1);

  var listed = JSON.parse((await doorCall('GET', '/creator-codes')).body);
  assert.strictEqual(listed.ok, true);
  assert.strictEqual(listed.creators.length, 1);
  assert.deepStrictEqual(listed.creators[0], {
    x_handle: 'pixelsdojo',
    display_name: 'Pixels Dojo',
    creator_code: 'PIXELSDOJO',
    platform: 'x',
    notes: 'site owner'
  });
  var admin = await request('GET', '/admin/pixin', null, { Cookie: cookie });
  assert.ok(admin.body.indexOf('@pixelsdojo') !== -1);
  assert.ok(admin.body.indexOf('PIXELSDOJO') !== -1);
});

test('duplicate handles are refused after normalization', async function() {
  var dup = await request('POST', '/admin/pixin/creator-codes', formBody({
    x_handle: '@@PIXELSDOJO',
    display_name: 'Someone else',
    creator_code: 'OTHERCODE',
    active: '1'
  }), Object.assign({ Cookie: cookie }, BROWSER));
  assert.strictEqual(dup.status, 200);
  assert.ok(dup.body.indexOf('already in the creator codes directory') !== -1);
  assert.strictEqual((await dbGet('SELECT COUNT(*) AS n FROM creator_codes')).n, 1);
});

test('admin can edit, deactivate, and the API hides inactive rows', async function() {
  var editPage = await request('GET', '/admin/pixin?edit_code=' + createdId, null, { Cookie: cookie });
  assert.strictEqual(editPage.status, 200);
  assert.ok(editPage.body.indexOf('Edit creator code') !== -1);
  assert.ok(editPage.body.indexOf('action="/admin/pixin/creator-codes/' + createdId + '"') !== -1);

  var save = await request('POST', '/admin/pixin/creator-codes/' + createdId, formBody({
    x_handle: '@PixelsDojo',
    display_name: 'Pixels Dojo Wiki',
    creator_code: 'DOJOCODE',
    platform: 'x',
    notes: 'updated',
    active: '1'
  }), Object.assign({ Cookie: cookie }, BROWSER));
  assert.strictEqual(save.status, 302, save.body.slice(0, 200));
  var updated = await dbGet('SELECT * FROM creator_codes WHERE id = ?', [createdId]);
  assert.strictEqual(updated.display_name, 'Pixels Dojo Wiki');
  assert.strictEqual(updated.creator_code, 'DOJOCODE');
  assert.strictEqual(updated.notes, 'updated');

  var off = await request('POST', '/admin/pixin/creator-codes/' + createdId + '/active', formBody({ active: '0' }), Object.assign({ Cookie: cookie }, BROWSER));
  assert.strictEqual(off.status, 302);
  assert.strictEqual((await dbGet('SELECT active FROM creator_codes WHERE id = ?', [createdId])).active, 0);
  var hidden = JSON.parse((await doorCall('GET', '/creator-codes')).body);
  assert.strictEqual(hidden.creators.length, 0);

  var visitorToggle = await request('POST', '/admin/pixin/creator-codes/' + createdId + '/active', formBody({ active: '1' }), BROWSER);
  assert.strictEqual(visitorToggle.status, 401);

  var on = await request('POST', '/admin/pixin/creator-codes/' + createdId + '/active', formBody({ active: '1' }), Object.assign({ Cookie: cookie }, BROWSER));
  assert.strictEqual(on.status, 302);
  var shown = JSON.parse((await doorCall('GET', '/creator-codes')).body);
  assert.strictEqual(shown.creators.length, 1);
  assert.strictEqual(shown.creators[0].creator_code, 'DOJOCODE');
});

test('admin can delete a creator code; visitors cannot', async function() {
  var visitor = await request('POST', '/admin/pixin/creator-codes/' + createdId + '/delete', formBody({}), BROWSER);
  assert.strictEqual(visitor.status, 401);
  assert.strictEqual((await dbGet('SELECT COUNT(*) AS n FROM creator_codes')).n, 1);
  var del = await request('POST', '/admin/pixin/creator-codes/' + createdId + '/delete', formBody({}), Object.assign({ Cookie: cookie }, BROWSER));
  assert.strictEqual(del.status, 302);
  assert.strictEqual((await dbGet('SELECT COUNT(*) AS n FROM creator_codes')).n, 0);
  var listed = JSON.parse((await doorCall('GET', '/creator-codes')).body);
  assert.strictEqual(listed.creators.length, 0);
});

test('tear down the creator codes server', async function() { await stopServer(); });
