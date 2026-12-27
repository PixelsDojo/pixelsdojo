// tests/pixin-picks.test.js — GET/POST /api/pixin/picks across publish modes,
// duplicate URLs, and language / english_summary persistence on /tweets.

var test = require('node:test');
var assert = require('node:assert');
var spawn = require('node:child_process').spawn;
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');
var sqlite3 = require('sqlite3');

var ROOT = path.resolve(__dirname, '..');
var door = require(path.join(ROOT, 'routes', 'pixin-door.js'));
var TOKEN = 'picks-mode-door-token-0123456789abcdef012345';
var PORT = 27300 + Math.floor(Math.random() * 80);

function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

test('parseTweetUrl accepts x.com and twitter.com status links and rejects others', function() {
  var a = door._test.parseTweetUrl('https://x.com/pixelsdojo/status/1234567890');
  assert.ok(a && a.id === '1234567890' && a.username === 'pixelsdojo');
  var b = door._test.parseTweetUrl('https://twitter.com/foo/status/99?s=20');
  assert.ok(b && b.id === '99');
  assert.strictEqual(door._test.parseTweetUrl('https://example.com/foo/status/1'), null);
  assert.strictEqual(door._test.parseTweetUrl('https://x.com/pixelsdojo'), null);
});

var srv = { child: null, dir: null, log: '', exited: null, sql: null };
async function startServer() {
  srv.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-pixin-picks-test-'));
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
  srv.sql = new sqlite3.Database(path.join(srv.dir, 'pixels-dojo.db'));
  for (var i = 0; i < 80; i++) {
    try {
      var cols = await dbAll('PRAGMA table_info(featured_tweets)');
      var names = cols.map(function(c) { return c.name; });
      var mode = await dbGet("SELECT value FROM site_settings WHERE key = 'pixin_publish_mode'");
      if (names.indexOf('language') !== -1 && names.indexOf('english_summary') !== -1 && mode) break;
    } catch (e) { /* tables still coming up */ }
    await sleep(100);
  }
  await sleep(300);
}
async function stopServer() {
  if (srv.sql) { try { srv.sql.close(); } catch (e) { /* ignore */ } }
  if (srv.child && srv.exited === null) await new Promise(function(resolve) { srv.child.on('exit', resolve); srv.child.kill('SIGTERM'); });
  try { fs.rmSync(srv.dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}
function dbAll(sql, params) {
  return new Promise(function(resolve, reject) {
    srv.sql.all(sql, params || [], function(err, rows) { if (err) reject(err); else resolve(rows); });
  });
}
function dbGet(sql, params) {
  return new Promise(function(resolve, reject) {
    srv.sql.get(sql, params || [], function(err, row) { if (err) reject(err); else resolve(row); });
  });
}
function dbRun(sql, params) {
  return new Promise(function(resolve, reject) {
    srv.sql.run(sql, params || [], function(err) { if (err) reject(err); else resolve(); });
  });
}
function doorCall(method, p, obj, token) {
  var headers = { Authorization: 'Bearer ' + (token === undefined ? TOKEN : token) };
  var init = { method: method, headers: headers };
  if (obj !== undefined) { headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(obj); }
  return fetch('http://127.0.0.1:' + PORT + '/api/pixin' + p, init);
}
async function setMode(mode) {
  await dbRun("INSERT INTO site_settings (key, value, updated_at) VALUES ('pixin_publish_mode', ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP", [mode]);
}

var PICK = {
  tweet_url: 'https://x.com/creatorone/status/1111111111',
  tweet_username: 'creatorone',
  tweet_snippet: 'A farming tip from the community.',
  language: 'es',
  english_summary: 'A short English summary of the Spanish post.',
  week_number: 4,
  week_dates: '22-28 Dec 2026',
  is_winner: false
};

test('set up the picks server', async function() {
  await startServer();
  var cols = await dbAll('PRAGMA table_info(featured_tweets)');
  var names = cols.map(function(c) { return c.name; });
  assert.ok(names.indexOf('language') !== -1);
  assert.ok(names.indexOf('english_summary') !== -1);
});

test('GET /api/pixin/picks needs the token and lists featured tweets', async function() {
  assert.strictEqual((await fetch('http://127.0.0.1:' + PORT + '/api/pixin/picks')).status, 401);
  var empty = await doorCall('GET', '/picks');
  assert.strictEqual(empty.status, 200);
  var j = await empty.json();
  assert.strictEqual(j.ok, true);
  assert.ok(Array.isArray(j.picks));
});

test('POST /picks is refused when publishing is off', async function() {
  await setMode('off');
  var r = await doorCall('POST', '/picks', Object.assign({}, PICK, { approved_by: 'telegram' }));
  assert.strictEqual(r.status, 403);
  assert.strictEqual((await r.json()).error, 'publishing_disabled');
  assert.strictEqual((await dbGet('SELECT COUNT(*) AS n FROM featured_tweets')) .n, 0);
});

test('approval mode: telegram can add a pick; auto or missing approved_by cannot', async function() {
  await setMode('approval');
  var missing = await doorCall('POST', '/picks', PICK);
  assert.strictEqual(missing.status, 403);
  assert.strictEqual((await missing.json()).error, 'approval_required');
  var asAuto = await doorCall('POST', '/picks', Object.assign({}, PICK, { approved_by: 'auto' }));
  assert.strictEqual(asAuto.status, 403);
  assert.strictEqual((await asAuto.json()).error, 'approval_required');
  var badUrl = await doorCall('POST', '/picks', Object.assign({}, PICK, { tweet_url: 'https://example.com/x', approved_by: 'telegram' }));
  assert.strictEqual(badUrl.status, 400);
  var ok = await doorCall('POST', '/picks', Object.assign({}, PICK, { approved_by: 'telegram' }));
  assert.strictEqual(ok.status, 201, await ok.clone().text());
  var body = await ok.json();
  assert.strictEqual(body.ok, true);
  assert.ok(body.id);
  assert.strictEqual(body.url, 'https://www.pixelsdojo.xyz/tweets');
  var row = await dbGet('SELECT * FROM featured_tweets WHERE id = ?', [body.id]);
  assert.strictEqual(row.language, 'es');
  assert.strictEqual(row.english_summary, 'A short English summary of the Spanish post.');
  assert.strictEqual(row.tweet_username, 'creatorone');
  var listed = await (await doorCall('GET', '/picks')).json();
  assert.ok(listed.picks.some(function(p) { return p.tweet_url.indexOf('1111111111') !== -1 && p.language === 'es'; }));
  var page = await (await fetch('http://127.0.0.1:' + PORT + '/tweets')).text();
  assert.ok(page.indexOf('tweet-lang-badge') !== -1);
  assert.ok(page.indexOf('A short English summary of the Spanish post.') !== -1);
  var audit = await dbAll("SELECT action, detail FROM pixin_door_audit WHERE action = 'picks_create' AND ok = 1");
  assert.ok(audit.length >= 1);
});

test('duplicate tweet_url is reported cleanly and does not insert a second row', async function() {
  await setMode('approval');
  var dup = await doorCall('POST', '/picks', Object.assign({}, PICK, {
    tweet_url: 'https://twitter.com/creatorone/status/1111111111',
    approved_by: 'telegram'
  }));
  assert.strictEqual(dup.status, 200);
  var body = await dup.json();
  assert.strictEqual(body.ok, true);
  assert.strictEqual(body.duplicate, true);
  assert.strictEqual((await dbGet('SELECT COUNT(*) AS n FROM featured_tweets')).n, 1);
});

test('auto mode: approved_by auto or telegram can add a pick', async function() {
  await setMode('auto');
  var missing = await doorCall('POST', '/picks', {
    tweet_url: 'https://x.com/creatortwo/status/2222222222',
    tweet_username: 'creatortwo',
    tweet_snippet: 'Another pick'
  });
  assert.strictEqual(missing.status, 403);
  var okAuto = await doorCall('POST', '/picks', {
    tweet_url: 'https://x.com/creatortwo/status/2222222222',
    tweet_username: 'creatortwo',
    tweet_snippet: 'Another pick',
    language: 'ja',
    english_summary: 'Japanese creator tip.',
    approved_by: 'auto'
  });
  assert.strictEqual(okAuto.status, 201, await okAuto.clone().text());
  var okTg = await doorCall('POST', '/picks', {
    tweet_url: 'https://twitter.com/creatorthree/status/3333333333',
    tweet_username: 'creatorthree',
    tweet_snippet: 'Third pick',
    approved_by: 'telegram'
  });
  assert.strictEqual(okTg.status, 201);
  var ja = await dbGet("SELECT language, english_summary FROM featured_tweets WHERE tweet_username = 'creatortwo'");
  assert.strictEqual(ja.language, 'ja');
  assert.strictEqual(ja.english_summary, 'Japanese creator tip.');
});

test('tear down the picks server', async function() { await stopServer(); });
