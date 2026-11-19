// tests/ads.test.js — A-Ads on published wiki pages only, switched by AADS_UNIT_ID: placement, no layout jump, the CSP, ads.txt, and where it must NOT appear.

var test = require('node:test');
var assert = require('node:assert');
var http = require('node:http');
var spawn = require('node:child_process').spawn;
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');

var ROOT = path.resolve(__dirname, '..');
var sqlite3 = require(path.join(ROOT, 'node_modules', 'sqlite3'));
var ads = require(path.join(ROOT, 'routes', 'ads.js'));
function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

// ── unit ─────────────────────────────────────────────────────
test('unit id: only a number counts; anything else switches ads off', function() {
  assert.strictEqual(ads.unitFrom('2462621'), '2462621');
  assert.strictEqual(ads.unitFrom('  2462621 '), '2462621');
  ['', '   ', 'abc', '24626<script>', '12', '12345678901', '2462621; drop', '"2462621"', undefined, null].forEach(function(v) { assert.strictEqual(ads.unitFrom(v), '', String(v)); });
  assert.deepStrictEqual(ads.config({ AADS_UNIT_ID: '2462621', AADS_UNIT_ID_2: '999999' }), { unit: '2462621', unit2: '999999' });
  assert.deepStrictEqual(ads.config({ AADS_UNIT_ID_2: '999999' }), { unit: '', unit2: '' });                  // no first unit: nothing at all
  assert.deepStrictEqual(ads.config({}), { unit: '', unit2: '' });
  assert.strictEqual(ads.slotHtml('', 'in-article'), '');
});

test('slot: A-Ads\' own iframe, https, a fixed-height box, built only from the number', function() {
  var h = ads.slotHtml('2462621', 'in-article');
  assert.ok(h.indexOf('<iframe data-aa="2462621" src="https://acceptable.a-ads.com/2462621/?size=Adaptive"') !== -1);
  assert.ok(h.indexOf('min-height:' + ads.RESERVED_HEIGHT + 'px') !== -1 && h.indexOf('height:' + ads.RESERVED_HEIGHT + 'px') !== -1);     // the space is reserved
  assert.ok(h.indexOf('<script') === -1 && h.indexOf('loading="lazy"') !== -1);
});

test('placement: after the TL;DR, else after the 2nd section, else after the 2nd paragraph, else nowhere', function() {
  var S = '<!--AD-->';
  var withTldr = '<p><strong>TL;DR:</strong> Short.</p>\n<h2>One</h2><p>a</p><h2>Two</h2><p>b</p><h2>Three</h2><p>c</p>';
  assert.strictEqual(ads.insertInArticle(withTldr, S).indexOf(S), '<p><strong>TL;DR:</strong> Short.</p>\n'.length);
  var noTldr = '<h2>One</h2><p>a</p><h2>Two</h2><p>b</p><h2>Three</h2><p>c</p>';
  var out = ads.insertInArticle(noTldr, S);
  assert.strictEqual(out, '<h2>One</h2><p>a</p><h2>Two</h2><p>b</p>' + S + '<h2>Three</h2><p>c</p>');
  var twoParas = '<p>one</p><p>two</p><p>three</p>';
  assert.strictEqual(ads.insertInArticle(twoParas, S), '<p>one</p><p>two</p>\n' + S + '<p>three</p>');
  assert.strictEqual(ads.insertInArticle('<p>only one</p>', S), '<p>only one</p>');                          // too short: no ad
  assert.strictEqual(ads.insertInArticle('', S), '');
  assert.strictEqual(ads.insertInArticle(null, S), null);
  assert.strictEqual(ads.insertInArticle(withTldr, ''), withTldr);
});

test('ads.txt text comes from ADS_TXT with \\n for line breaks; empty = none', function() {
  assert.strictEqual(ads.adsTxt({ ADS_TXT: 'a-ads.com, 123, DIRECT\\nexample.com, 9, RESELLER' }), 'a-ads.com, 123, DIRECT\nexample.com, 9, RESELLER');
  assert.strictEqual(ads.adsTxt({}), '');
});

// ── real servers: ads on, ads off ─────────────────────────────
function startServer(port, env) {
  var srv = { child: null, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'pd-ads-test-')), log: '', exited: null, port: port };
  srv.child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: srv.dir,
    env: Object.assign({ PATH: process.env.PATH, HOME: process.env.HOME || srv.dir, PORT: String(port), NEWS_FEED_URL: 'http://127.0.0.1:9/feed' }, env)
  });
  srv.child.stdout.on('data', function(d) { srv.log += d.toString(); });
  srv.child.stderr.on('data', function(d) { srv.log += d.toString(); });
  srv.child.on('exit', function(code) { srv.exited = code === null ? 'signal' : code; });
  return srv;
}
async function waitFor(srv) {
  var deadline = Date.now() + 30000;
  while (srv.log.indexOf('Server running on port') === -1) {
    if (srv.exited !== null) throw new Error('server exited\n' + srv.log);
    if (Date.now() > deadline) throw new Error('timeout\n' + srv.log);
    await sleep(100);
  }
  await sleep(1500);
}
async function stop(srv) {
  if (srv.child && srv.exited === null) await new Promise(function(resolve) { srv.child.on('exit', resolve); srv.child.kill('SIGTERM'); });
  try { fs.rmSync(srv.dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}
function dbRun(srv, sql, params) {
  return new Promise(function(resolve, reject) {
    var d = new sqlite3.Database(path.join(srv.dir, 'pixels-dojo.db'));
    d.run(sql, params || [], function(err) { d.close(); if (err) reject(err); else resolve(); });
  });
}
function get(port, p, headers) {
  return new Promise(function(resolve, reject) {
    http.get({ host: '127.0.0.1', port: port, path: p, headers: headers || {} }, function(res) {
      var chunks = [];
      res.on('data', function(c) { chunks.push(c); });
      res.on('end', function() { resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }); });
    }).on('error', reject);
  });
}
function frameSrc(r) { return (r.headers['content-security-policy'] || '').split(';').map(function(d) { return d.trim(); }).filter(function(d) { return d.indexOf('frame-src') === 0; })[0] || ''; }
var AD = 'https://acceptable.a-ads.com/2462621/?size=Adaptive';
var PAGE = '<p><strong>TL;DR:</strong> Plant every slot.</p><h2>The layout</h2><p>Plant every slot of the farm and water the crops every day. This is how the owner farms in Pixels, and it works well for steady progress.</p><h2>Boots</h2><p>Speed boots cost coins in the shop and are worth it.</p><h2>More</h2><p>The last section of the page.</p>';
var onSrv, offSrv, adminCookie = '';

async function seed(srv) {
  await dbRun(srv, "INSERT INTO pages (slug, title, content, category, difficulty, summary, author_id, status, created_at, updated_at) VALUES ('farm-guide', 'Farm guide', ?, 'Farming', 'Beginner', 'A page about farming in Pixels for the test.', 1, 'published', datetime('now'), datetime('now'))", [PAGE]);
  await dbRun(srv, "INSERT INTO pages (slug, title, content, category, difficulty, summary, author_id, status, created_at, updated_at) VALUES ('draft-guide', 'Draft guide', ?, 'Farming', 'Beginner', 'A draft page about farming in Pixels for the test.', 1, 'draft', datetime('now'), datetime('now'))", [PAGE]);
}

test('set up: one server with ads on (two units, ads.txt), one with the variable empty', async function() {
  onSrv = startServer(25500 + Math.floor(Math.random() * 40), { AADS_UNIT_ID: '2462621', AADS_UNIT_ID_2: '1234567', ADS_TXT: 'a-ads.com, 2462621, DIRECT' });
  offSrv = startServer(25560 + Math.floor(Math.random() * 40), { AADS_UNIT_ID: '' });
  await waitFor(onSrv);
  await waitFor(offSrv);
  await seed(onSrv);
  await seed(offSrv);
  assert.ok(onSrv.log.indexOf('[ads] A-Ads unit 2462621 is ON') !== -1);
});

test('ads on: a published wiki page has the ad after the TL;DR and the second one below the article; the space is reserved', async function() {
  var r = await get(onSrv.port, '/pages/farm-guide');
  assert.strictEqual(r.status, 200);
  var iframes = r.body.match(/<iframe data-aa="\d+" src="https:\/\/acceptable\.a-ads\.com\/\d+\/\?size=Adaptive"/g) || [];
  assert.deepStrictEqual(iframes.map(function(f) { return f.match(/data-aa="(\d+)"/)[1]; }), ['2462621', '1234567']);
  var body = r.body.slice(r.body.indexOf('class="content-body"'));
  assert.ok(body.indexOf('TL;DR:</strong> Plant every slot.</p>\n<!-- A-ADS unit 2462621 -->') !== -1, 'right after the TL;DR');
  assert.ok(body.indexOf('aads-below') > body.indexOf('The last section of the page.'), 'the second one is below the article');
  assert.strictEqual((r.body.match(/min-height:150px/g) || []).length, 2);
});

test('ads on: the CSP allows the A-Ads frame and nothing else new', async function() {
  var on = frameSrc(await get(onSrv.port, '/pages/farm-guide'));
  var off = frameSrc(await get(offSrv.port, '/pages/farm-guide'));
  assert.ok(on.indexOf('https://acceptable.a-ads.com') !== -1);
  assert.strictEqual(on.replace(' https://acceptable.a-ads.com', ''), off);                              // that one host is the ONLY difference
  assert.strictEqual(off.indexOf('a-ads'), -1);
  ['https://www.youtube-nocookie.com', 'https://platform.twitter.com', 'https://embed.hel.io'].forEach(function(h) { assert.ok(on.indexOf(h) !== -1 && off.indexOf(h) !== -1, h); });
});

test('ads on: the homepage has exactly ONE ad, in the same box as the wiki ad, between the recent-articles list and Browse by topic', async function() {
  var r = await get(onSrv.port, '/');
  assert.strictEqual(r.status, 200);
  assert.strictEqual((r.body.match(/<iframe[^>]*a-ads\.com/g) || []).length, 1, 'one A-Ads frame');
  assert.strictEqual((r.body.match(/A-ADS unit/g) || []).length, 1);
  assert.ok(r.body.indexOf('data-aa="2462621"') !== -1 && r.body.indexOf('https://acceptable.a-ads.com/2462621/?size=Adaptive') !== -1);
  assert.strictEqual((r.body.match(/min-height:150px/g) || []).length, 1);                              // same reserved box as the wiki ad: no jump when it loads
  var hero = r.body.indexOf('<div class="home-search-hero">'), wrapper = r.body.indexOf('<div class="main-wrapper">');
  var list = r.body.indexOf('<ul class="home-recent-list">'), ad = r.body.indexOf('aads-home'), topics = r.body.indexOf('Browse by topic</div>');
  assert.ok(hero !== -1 && wrapper > hero, 'the search hero comes first');
  assert.ok(list > wrapper && ad > list && topics > ad, 'order: recent articles, then the ad, then Browse by topic');
  var listHtml = r.body.slice(list, r.body.indexOf('</ul>', list));
  assert.ok((listHtml.match(/<li>/g) || []).length >= 1 && (listHtml.match(/<li>/g) || []).length <= 5, 'at most the latest 5');
  assert.strictEqual(listHtml.indexOf('<img'), -1, 'no thumbnails in the list');
  assert.ok(r.body.indexOf('All articles') > list && r.body.indexOf('All articles') < ad, '"All articles" link closes the list');
  var off = await get(offSrv.port, '/');
  assert.strictEqual(off.status, 200);
  assert.strictEqual(off.body.indexOf('a-ads'), -1, 'AADS_UNIT_ID empty: nothing on the homepage');
  assert.strictEqual(off.body.indexOf('aads-'), -1);
  assert.ok(off.body.indexOf('<ul class="home-recent-list">') !== -1, 'the list is there with ads off too');
});

test('ads on: NOT on drafts, login, merch, the companion, admin, other pages', async function() {
  var paths = ['/login', '/register', '/community-requests', '/merch', '/merch/nft-merch', '/checkout', '/cart', '/companion', '/admin', '/news', '/amas', '/topics', '/search?q=farm', '/terms', '/privacy'];
  for (var i = 0; i < paths.length; i++) {
    var r = await get(onSrv.port, paths[i]);
    assert.strictEqual(r.body.indexOf('a-ads.com'), -1, 'no ad on ' + paths[i] + ' (' + r.status + ')');
  }
  assert.strictEqual((await get(onSrv.port, '/pages/draft-guide')).status, 404);                           // a visitor cannot even see the draft
  var cat = await get(onSrv.port, '/category/farming');
  assert.strictEqual(cat.body.indexOf('a-ads.com'), -1);
});

test('ads off (variable empty): no ad, no CSP change, no ads.txt, the page is as before', async function() {
  var r = await get(offSrv.port, '/pages/farm-guide');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.indexOf('a-ads'), -1);
  assert.strictEqual(r.body.indexOf('aads-'), -1);
  assert.ok(r.body.indexOf('The last section of the page.') !== -1);
  assert.strictEqual((await get(offSrv.port, '/ads.txt')).status, 404);
});

test('ads.txt: served as plain text when ADS_TXT is set', async function() {
  var r = await get(onSrv.port, '/ads.txt');
  assert.strictEqual(r.status, 200);
  assert.ok(r.headers['content-type'].indexOf('text/plain') === 0);
  assert.strictEqual(r.body, 'a-ads.com, 2462621, DIRECT\n');
});

test('an admin previewing a draft sees no ad; a wrong variable switches ads off and says so', async function() {
  // register + make admin on the "on" server and open the draft
  var base = 'http://127.0.0.1:' + onSrv.port;
  await fetch(base + '/register', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'username=adminuser&email=adminuser%40example.com&password=Passw0rd!x&display_name=adminuser' });
  await dbRun(onSrv, "UPDATE users SET is_admin = 1 WHERE username = 'adminuser'");
  var l = await fetch(base + '/login', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'username=adminuser&password=Passw0rd!x' });
  var cookie = l.headers.getSetCookie().map(function(c) { return c.split(';')[0]; }).join('; ');
  var draft = await get(onSrv.port, '/pages/draft-guide', { Cookie: cookie });
  assert.strictEqual(draft.status, 200);
  assert.strictEqual(draft.body.indexOf('a-ads.com'), -1);
  var admin = await get(onSrv.port, '/admin', { Cookie: cookie });
  assert.strictEqual(admin.body.indexOf('acceptable.a-ads.com'), -1);
  var bad = startServer(25610 + Math.floor(Math.random() * 40), { AADS_UNIT_ID: '2462621; <script>' });
  try {
    await waitFor(bad);
    assert.ok(bad.log.indexOf('AADS_UNIT_ID is not a number') !== -1);
    await seed(bad);
    assert.strictEqual((await get(bad.port, '/pages/farm-guide')).body.indexOf('a-ads'), -1);
  } finally { await stop(bad); }
});

test('the rejected Coinzilla verification tag is gone from every view', function() {
  var bad = [];
  (function walk(d) { fs.readdirSync(d, { withFileTypes: true }).forEach(function(e) { var f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (/coinzilla/i.test(fs.readFileSync(f, 'utf8'))) bad.push(f); }); })(path.join(ROOT, 'views'));
  assert.deepStrictEqual(bad, []);
});

test('tear down', async function() { await stop(onSrv); await stop(offSrv); });
