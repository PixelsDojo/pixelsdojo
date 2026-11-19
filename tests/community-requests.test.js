// tests/community-requests.test.js — the public /community-requests page and the door state key behind it.
// The page shows ONLY an approved snapshot that Pixin pushes through the wiki door (POST /api/pixin/inbox/state, key community_requests), made of code-built fields.
// Proves: the door keeps only the whitelisted fields (nothing about who wrote a request, no free text), refuses bad shapes; the page shows the sections, the
// "player suggestions, not a roadmap" notice and the FAQ; titles from other people are escaped (HTML and the JSON-LD block); no snapshot = noindex and not in the sitemap;
// no ad on the page.

'use strict';
var test = require('node:test');
var assert = require('node:assert');
var spawn = require('node:child_process').spawn;
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');

var ROOT = path.resolve(__dirname, '..');
var sqlite3 = require(path.join(ROOT, 'node_modules', 'sqlite3'));
var PORT = 25400 + Math.floor(Math.random() * 300);
var TOKEN = 'community-test-door-token-0123456789abcdef01';
var BASE = 'http://127.0.0.1:' + PORT;
var srv = { child: null, dir: null, log: '', exited: null };
function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

function startServer() {
  srv.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-community-test-'));
  srv.child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: srv.dir,
    env: { PATH: process.env.PATH, HOME: process.env.HOME || srv.dir, PORT: String(PORT), NEWS_FEED_URL: 'http://127.0.0.1:9/feed', PIXIN_WIKI_TOKEN: TOKEN, AADS_UNIT_ID: '2462621' }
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
function get(p) { return fetch(BASE + p).then(function(r) { return r.text().then(function(t) { return { status: r.status, body: t, headers: r.headers }; }); }); }
function pushState(value, token) {
  return fetch(BASE + '/api/pixin/inbox/state', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (token === undefined ? TOKEN : token) }, body: JSON.stringify({ key: 'community_requests', value: value }) })
    .then(function(r) { return r.json().catch(function() { return {}; }).then(function(j) { return { status: r.status, json: j }; }); });
}
function storedState() {
  return new Promise(function(resolve, reject) {
    var db = new sqlite3.Database(path.join(srv.dir, 'pixels-dojo.db'));
    db.get("SELECT value FROM pixin_state WHERE key = 'community_requests'", [], function(err, row) { db.close(); if (err) reject(err); else resolve(row ? row.value : null); });
  });
}

var GOOD = [
  { kind: 'meta', as_of: '2026-12-05', open_total: 131 },
  { kind: 'request', section: 'top', title: 'More Pet Utility', votes: 54, comments: 10, date: '2026-10-01' },
  { kind: 'request', section: 'top', title: 'UGC Market Analytics Tools', votes: 30, comments: 1, date: '' },
  { kind: 'request', section: 'new', title: 'Optional First-Person 3D Mode', votes: 4, comments: 0, date: '2026-12-02' },
  { kind: 'request', section: 'progress', title: 'A request that is in progress', votes: 12, comments: 3, date: '' },
  { kind: 'request', section: 'funded', title: 'A funded request', votes: 1, comments: 0, date: '' }
];

test('start', async function() { startServer(); await waitForServer(); });

test('no snapshot yet: the page says so, is noindex, and is not in the sitemap', async function() {
  var r = await get('/community-requests');
  assert.strictEqual(r.status, 200);
  assert.ok(r.body.indexOf('<meta name="robots" content="noindex">') !== -1);
  assert.ok(r.body.indexOf('first community requests update is coming soon') !== -1);
  assert.ok(r.body.indexOf('Player suggestions, not a roadmap') !== -1);
  assert.strictEqual((await get('/sitemap.xml')).body.indexOf('/community-requests'), -1);
});

test('the door takes the snapshot only with the token', async function() {
  assert.strictEqual((await pushState(GOOD, 'wrong')).status, 401);
  var r = await pushState(GOOD);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.count, GOOD.length);
});

test('the door keeps only the whitelisted fields: no author, no free text', async function() {
  var dirty = GOOD.concat([{ kind: 'request', section: 'top', title: 'Dirty one', votes: 5, comments: 1, date: '2026-12-01', authorUsername: 'SecretAuthorOne', note: 'model text', createdBy: 'Secret2', excerpt: 'x' }]);
  var r = await pushState(dirty);
  assert.strictEqual(r.status, 200);
  var stored = await storedState();
  ['SecretAuthorOne', 'Secret2', 'model text', 'authorUsername', 'excerpt', 'createdBy'].forEach(function(bad) { assert.strictEqual(stored.indexOf(bad), -1, bad); });
  assert.ok(stored.indexOf('Dirty one') !== -1);
  await pushState(GOOD);
});

test('the door refuses bad shapes', async function() {
  assert.strictEqual((await pushState([{ kind: 'request', section: 'secret', title: 'x', votes: 1 }])).status, 400);
  assert.strictEqual((await pushState([{ kind: 'request', section: 'top', title: '   ', votes: 1 }])).status, 400);
  assert.strictEqual((await pushState([{ kind: 'note', text: 'x' }])).status, 400);
  assert.strictEqual((await pushState([{ kind: 'meta', as_of: 'yesterday' }])).status, 400);
  assert.strictEqual((await pushState([{ kind: 'meta', as_of: '2026-12-05' }, { kind: 'meta', as_of: '2026-12-06' }])).status, 400);
  var many = []; for (var i = 0; i < 61; i++) many.push({ kind: 'request', section: 'top', title: 'r' + i, votes: 1, comments: 0, date: '' });
  assert.strictEqual((await pushState(many)).status, 400);
  assert.strictEqual((await pushState({ not: 'a list' })).status, 400);
  assert.ok((await storedState()).indexOf('More Pet Utility') !== -1);                      // a refused push changed nothing
});

test('the page shows the approved snapshot, the notice, the hub link and the FAQ', async function() {
  var r = await get('/community-requests');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.indexOf('noindex'), -1);
  ['Most voted right now', 'New this week', 'In progress on the hub', 'Funded on the hub', 'More Pet Utility', '54 votes', '10 comments', 'UGC Market Analytics Tools', '1 vote<', 'Updated 5 Dec 2026', '131 open requests',
   'Player suggestions, not a roadmap', 'not affiliated with Pixels', 'https://community.pixels.xyz', 'Does a lot of votes mean the feature is coming?', 'added 2 Dec 2026'].forEach(function(t) {
    assert.ok(r.body.indexOf(t) !== -1, t);
  });
  assert.ok(r.body.indexOf('<link rel="canonical" href="https://www.pixelsdojo.xyz/community-requests">') !== -1);
  assert.ok(r.body.indexOf('"@type":"FAQPage"') !== -1 && r.body.indexOf('"@type":"ItemList"') !== -1);
  assert.strictEqual(r.body.indexOf('a-ads'), -1, 'no ad on this page');
  assert.strictEqual(r.body.indexOf('SecretAuthor'), -1);
  assert.ok(String(r.headers.get('cache-control')).indexOf('max-age=300') !== -1);
  assert.ok((await get('/sitemap.xml')).body.indexOf('https://www.pixelsdojo.xyz/community-requests') !== -1);
});

test('titles from other people are escaped in the page and in the JSON-LD block', async function() {
  var evil = '<script>alert(1)</script> </script><img src=x onerror=alert(2)> & "quotes"';
  await pushState([{ kind: 'meta', as_of: '2026-12-05', open_total: 1 }, { kind: 'request', section: 'top', title: evil, votes: 9, comments: 0, date: '' }]);
  var r = await get('/community-requests');
  assert.strictEqual(r.body.indexOf('<script>alert(1)'), -1);
  assert.strictEqual(r.body.indexOf('<img src=x'), -1);
  assert.ok(r.body.indexOf('&lt;script&gt;alert(1)&lt;/script&gt;') !== -1);
  var ld = r.body.slice(r.body.indexOf('<script type="application/ld+json">') + 35, r.body.indexOf('</script>', r.body.indexOf('<script type="application/ld+json">')));
  assert.strictEqual(ld.indexOf('<'), -1, 'no < inside the JSON-LD block');
  var parsed = JSON.parse(ld);                                                                // still valid JSON, and the title is intact once parsed
  assert.ok(JSON.stringify(parsed).indexOf('alert(1)') !== -1);
  await pushState(GOOD);
});

test('an empty section is not shown and a snapshot with only a meta line is "no data"', async function() {
  await pushState([{ kind: 'meta', as_of: '2026-12-05', open_total: 5 }, { kind: 'request', section: 'top', title: 'Only the top one', votes: 3, comments: 0, date: '' }]);
  var r = await get('/community-requests');
  assert.ok(r.body.indexOf('Most voted right now') !== -1);
  assert.strictEqual(r.body.indexOf('New this week'), -1);
  await pushState([{ kind: 'meta', as_of: '2026-12-05', open_total: 5 }]);
  var none = await get('/community-requests');
  assert.ok(none.body.indexOf('noindex') !== -1);
  assert.strictEqual((await get('/sitemap.xml')).body.indexOf('/community-requests'), -1);
});

test('the code rules of this site hold for the new code', function() {
  var view = fs.readFileSync(path.join(ROOT, 'views', 'community-requests.ejs'), 'utf8');
  assert.strictEqual(view.indexOf('?.'), -1, 'no optional chaining in EJS');
  assert.strictEqual(view.indexOf('x.com'), -1);
  var door = fs.readFileSync(path.join(ROOT, 'routes', 'pixin-door.js'), 'utf8');
  assert.strictEqual(door.indexOf('`'), -1, 'no template literals in route files');
});

test('tear down', async function() {
  if (srv.child && srv.exited === null) await new Promise(function(resolve) { srv.child.on('exit', resolve); srv.child.kill('SIGTERM'); });
  try { fs.rmSync(srv.dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});
