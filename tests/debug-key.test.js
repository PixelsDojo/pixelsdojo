// tests/debug-key.test.js — the DEBUG_KEY check behind the status page and every other debug page.
//
// Real-life failure this guards against: the key saved in Railway had a stray space or newline
// (or quotes) around it, so the page answered "Forbidden" even for the right key.

var test = require('node:test');
var assert = require('node:assert');
var spawn = require('node:child_process').spawn;
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');

var ROOT = path.resolve(__dirname, '..');
var KEY = 'Zk3Qm8Lp2Vx7Rt5Yb9Nc4Hd';                 // letters and digits, like a real one
var STATUS = '/api/companion/api/debug/llm';
var PORT = 26000 + Math.floor(Math.random() * 400);   // own range, below the OS ephemeral range
var nextPort = PORT;

// ── unit: the check itself ──
var auth = require(path.join(ROOT, 'companion', 'dist', 'services', 'debugAuth'));
function fakeReq(query) { return { query: query }; }
function withEnv(value, fn) {
  var old = process.env.DEBUG_KEY;
  if (value === undefined) delete process.env.DEBUG_KEY; else process.env.DEBUG_KEY = value;
  try { return fn(); } finally { if (old === undefined) delete process.env.DEBUG_KEY; else process.env.DEBUG_KEY = old; }
}

test('key check: exact, stray whitespace, newline and quotes all match; wrong, missing, empty and repeated do not', function() {
  var good = [KEY, KEY + ' ', ' ' + KEY, KEY + '\n', KEY + '\r\n', '"' + KEY + '"', "'" + KEY + "'", ' "' + KEY + '" '];
  good.forEach(function(envValue) {
    assert.strictEqual(withEnv(envValue, function() { return auth.debugKeyState(fakeReq({ key: KEY })); }), 'ok', 'env value ' + JSON.stringify(envValue.length) + ' chars');
  });
  assert.strictEqual(withEnv(KEY, function() { return auth.debugKeyState(fakeReq({ key: ' ' + KEY + ' ' })); }), 'ok', 'spaces in the address');
  assert.strictEqual(withEnv(KEY, function() { return auth.debugKeyState(fakeReq({ key: '"' + KEY + '"' })); }), 'ok', 'quotes in the address');
  assert.strictEqual(withEnv(KEY, function() { return auth.debugKeyState(fakeReq({ key: KEY.slice(0, -1) + 'x' })); }), 'wrong');
  assert.strictEqual(withEnv(KEY, function() { return auth.debugKeyState(fakeReq({ key: KEY + 'x' })); }), 'wrong');
  assert.strictEqual(withEnv(KEY, function() { return auth.debugKeyState(fakeReq({ key: '' })); }), 'wrong');
  assert.strictEqual(withEnv(KEY, function() { return auth.debugKeyState(fakeReq({})); }), 'missing');
  assert.strictEqual(withEnv(KEY, function() { return auth.debugKeyState(fakeReq({ key: [KEY, 'other'] })); }), 'wrong', 'a repeated ?key= is refused');
  assert.strictEqual(withEnv(undefined, function() { return auth.debugKeyState(fakeReq({ key: KEY })); }), 'unset');
  assert.strictEqual(withEnv('   ', function() { return auth.debugKeyState(fakeReq({ key: '' })); }), 'unset', 'a blank DEBUG_KEY counts as unset');
});

test('key check: the messages say what is wrong without revealing the key', function() {
  ['unset', 'missing', 'wrong'].forEach(function(s) {
    var m = auth.debugKeyMessage(s);
    assert.ok(m.length > 10 && m.indexOf(KEY) === -1);
  });
  assert.ok(/not set/i.test(auth.debugKeyMessage('unset')));
  assert.ok(/\?key=/.test(auth.debugKeyMessage('missing')));
  assert.ok(/does not match/i.test(auth.debugKeyMessage('wrong')));
});

// ── integration: the whole site, as on Railway ──
function startSite(debugKeyValue) {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-debugkey-test-'));
  var port = nextPort++;
  var env = {
    PATH: process.env.PATH, HOME: process.env.HOME || dir, PORT: String(port), NODE_ENV: 'production', SESSION_SECRET: 'test-session-secret',
    COMPANION_ENABLED: 'true', DATABASE_PATH: path.join(dir, 'pixels-assistant.db'),
    PIXELS_SERVER: 'http://127.0.0.1:9', PIXELS_SERVER_URL: 'http://127.0.0.1:9', NEWS_FEED_URL: 'http://127.0.0.1:9/feed'
  };
  if (debugKeyValue !== undefined) env.DEBUG_KEY = debugKeyValue;
  var site = { dir: dir, port: port, log: '', exited: null, base: 'http://127.0.0.1:' + port };
  site.child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: dir, env: env });
  site.child.stdout.on('data', function(d) { site.log += d.toString(); });
  site.child.stderr.on('data', function(d) { site.log += d.toString(); });
  site.child.on('exit', function(code) { site.exited = code === null ? 'signal' : code; });
  return site;
}
async function ready(site) {
  var deadline = Date.now() + 30000;
  while (site.log.indexOf('Server running on port') === -1 || site.log.indexOf('[companion] mounted') === -1) {
    if (site.exited !== null) throw new Error('site exited\n' + site.log);
    if (Date.now() > deadline) throw new Error('timeout\n' + site.log);
    await new Promise(function(r) { setTimeout(r, 100); });
  }
}
async function stop(site) {
  if (site.exited === null) await new Promise(function(resolve) { site.child.on('exit', resolve); site.child.kill('SIGTERM'); });
  try { fs.rmSync(site.dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

test('whole site: the status page loads with the right key even when the saved key has a trailing newline', async function() {
  var site = startSite(KEY + '\n');
  try {
    await ready(site);
    var r = await fetch(site.base + STATUS + '?key=' + KEY);
    assert.strictEqual(r.status, 200);
    assert.ok((r.headers.get('content-type') || '').indexOf('text/html') === 0);
    var html = await r.text();
    assert.ok(html.indexOf('Pixin language models') !== -1);
    assert.ok(html.indexOf(KEY) === -1, 'the page must not contain the key');

    var json = await fetch(site.base + '/api/companion/api/debug/llm-health?key=' + KEY);
    assert.strictEqual(json.status, 200);
    assert.ok(Array.isArray((await json.json()).providers));

    // another debug page, to show every one of them shares the fix
    var other = await fetch(site.base + '/api/companion/api/debug/prompt-config?key=' + KEY);
    assert.strictEqual(other.status, 200);

    // refusals: wrong key, no key, repeated key — and they say which
    var wrong = await fetch(site.base + STATUS + '?key=' + KEY.slice(0, -1) + 'x');
    assert.strictEqual(wrong.status, 403);
    assert.ok(/does not match/i.test((await wrong.json()).error));
    var none = await fetch(site.base + STATUS);
    assert.strictEqual(none.status, 403);
    assert.ok(/\?key=/.test((await none.json()).error));
    var twice = await fetch(site.base + STATUS + '?key=' + KEY + '&key=other');
    assert.strictEqual(twice.status, 403);
    var badOther = await fetch(site.base + '/api/companion/api/debug/prompt-config?key=nope');
    assert.strictEqual(badOther.status, 403);

    assert.ok(site.log.indexOf(KEY) === -1, 'the key must never be logged');
  } finally { await stop(site); }
});

test('whole site: a key saved with quotes around it works too', async function() {
  var site = startSite('"' + KEY + '"');
  try {
    await ready(site);
    assert.strictEqual((await fetch(site.base + STATUS + '?key=' + KEY)).status, 200);
    assert.strictEqual((await fetch(site.base + STATUS + '?key=%22' + KEY + '%22')).status, 200);
  } finally { await stop(site); }
});

test('whole site: with no DEBUG_KEY set the pages stay closed and the answer says so', async function() {
  var site = startSite(undefined);
  try {
    await ready(site);
    var r = await fetch(site.base + STATUS + '?key=' + KEY);
    assert.strictEqual(r.status, 403);
    assert.ok(/not set/i.test((await r.json()).error));
  } finally { await stop(site); }
});
