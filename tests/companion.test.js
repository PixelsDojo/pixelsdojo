// tests/companion.test.js — merged companion backend inside the site server.
//
// Run with:  npm test   (builds companion/dist first via "pretest")
//
// Each test starts the real server.js in a throw-away temp folder (so the
// site's local ./pixels-dojo.db lands there, not in the repo), with outbound
// game-server calls pointed at a dead local port and no AI keys.

var test = require('node:test');
var assert = require('node:assert');
var spawn = require('node:child_process').spawn;
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');

var ROOT = path.resolve(__dirname, '..');
var nextPort = 21000 + Math.floor(Math.random() * 500); // below the OS ephemeral range (32768+), own range per test file

function startServer(extraEnv) {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-companion-test-'));
  var port = nextPort++;
  var env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME || dir,
    PORT: String(port),
    PIXELS_SERVER: 'http://127.0.0.1:9',
    PIXELS_SERVER_URL: 'http://127.0.0.1:9',
    DATABASE_PATH: path.join(dir, 'pixels-assistant.db')
  };
  Object.keys(extraEnv || {}).forEach(function(k) { env[k] = extraEnv[k]; });
  var child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: dir, env: env });
  var srv = { child: child, port: port, dir: dir, log: '', exited: null };
  child.stdout.on('data', function(d) { srv.log += d.toString(); });
  child.stderr.on('data', function(d) { srv.log += d.toString(); });
  child.on('exit', function(code) { srv.exited = code === null ? 'signal' : code; });
  return srv;
}

function stopServer(srv) {
  return new Promise(function(resolve) {
    if (srv.exited !== null) return resolve();
    srv.child.on('exit', function() { resolve(); });
    srv.child.kill('SIGTERM');
  }).then(function() {
    try { fs.rmSync(srv.dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  });
}

function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

function waitFor(srv, predicate, label, timeoutMs) {
  var deadline = Date.now() + (timeoutMs || 30000);
  return (function poll() {
    if (predicate()) return Promise.resolve();
    if (srv.exited !== null) {
      return Promise.reject(new Error('server exited (' + srv.exited + ') while waiting for ' + label + '\n' + srv.log));
    }
    if (Date.now() > deadline) return Promise.reject(new Error('timeout waiting for ' + label + '\n' + srv.log));
    return sleep(100).then(poll);
  })();
}

function waitForHttp(srv) {
  return waitFor(srv, function() { return srv.log.indexOf('Server running on port') !== -1; }, 'listen');
}

function get(srv, p, opts) {
  return fetch('http://127.0.0.1:' + srv.port + p, opts || {});
}

test('COMPANION_ENABLED unset: not mounted, no jobs, site uses content-hq as before', async function() {
  var srv = startServer({});
  try {
    await waitForHttp(srv);
    var home = await get(srv, '/');
    assert.strictEqual(home.status, 200);
    var health = await get(srv, '/api/companion/health');
    assert.notStrictEqual(health.status, 200, 'companion must not be mounted');
    var page = await (await get(srv, '/wiki/recipes')).text();
    assert.ok(page.indexOf("var API = 'https://content-hq-production.up.railway.app';") !== -1, 'wiki page keeps content-hq');
    assert.ok(String(home.headers.get('content-security-policy')).indexOf('content-hq-production.up.railway.app') !== -1, 'CSP keeps content-hq');
    assert.ok(srv.log.indexOf('[companion] starting background jobs') === -1, 'no companion jobs');
  } finally { await stopServer(srv); }
});

test('crash guard: a throwing companion job is logged and the server stays up', async function() {
  var srv = startServer({ COMPANION_ENABLED: 'true', COMPANION_CRASH_TEST: '1' });
  try {
    await waitForHttp(srv);
    await waitFor(srv, function() {
      return srv.log.indexOf("[companion] job 'crash-test:sync' failed") !== -1 &&
             srv.log.indexOf("[companion] job 'crash-test:async' failed") !== -1;
    }, 'both crash-test jobs to throw and be logged');
    await sleep(300);
    assert.strictEqual(srv.exited, null, 'server process must still be running');
    assert.ok(srv.log.indexOf('CRASH! Uncaught Exception') === -1, 'no uncaught exception');

    var health = await get(srv, '/api/companion/health');
    assert.strictEqual(health.status, 200);
    assert.deepStrictEqual(await health.json(), { status: 'ok' });
    var home = await get(srv, '/');
    assert.strictEqual(home.status, 200, 'site still serves pages');
  } finally { await stopServer(srv); }
});

test('COMPANION_ENABLED=true: mounted above site middleware, CORS + local URLs', async function() {
  var srv = startServer({ COMPANION_ENABLED: 'true' });
  try {
    await waitForHttp(srv);
    await waitFor(srv, function() { return srv.log.indexOf('[companion] catalog startup check took') !== -1; }, 'catalog start-up', 60000);

    var pre = await get(srv, '/api/companion/api/timers/1', {
      method: 'OPTIONS',
      headers: { 'Origin': 'https://play.pixels.xyz', 'Access-Control-Request-Method': 'DELETE' }
    });
    assert.strictEqual(pre.status, 204);
    var methods = String(pre.headers.get('access-control-allow-methods'));
    assert.ok(methods.indexOf('PATCH') !== -1 && methods.indexOf('DELETE') !== -1, 'methods: ' + methods);

    var health = await get(srv, '/api/companion/health');
    assert.strictEqual(health.status, 200);
    assert.strictEqual(health.headers.get('content-security-policy'), null, 'helmet must not touch companion responses');
    assert.strictEqual(health.headers.get('ratelimit-limit'), null, 'site rate limiter must not touch companion responses');
    assert.ok(!/connect\.sid/.test(String(health.headers.get('set-cookie'))), 'no session cookie');

    var cat = await get(srv, '/api/companion/catalog.json');
    assert.strictEqual(cat.status, 200);
    var rows = await cat.json();
    assert.ok(Array.isArray(rows.items || rows) || typeof rows === 'object', 'catalog.json is JSON');

    var page = await (await get(srv, '/wiki/recipes')).text();
    assert.ok(page.indexOf("var API = '/api/companion';") !== -1, 'wiki page uses local companion');
    var csp = String((await get(srv, '/')).headers.get('content-security-policy'));
    assert.ok(csp.indexOf('content-hq-production.up.railway.app') === -1, 'CSP drops content-hq when local');

    var bad = await get(srv, '/api/companion/health', { headers: { 'Origin': 'https://evil.example' } });
    assert.strictEqual(bad.status, 403);
  } finally { await stopServer(srv); }
});

test('site chat calls the local companion and keeps the limit per visitor IP', async function() {
  var srv = startServer({ COMPANION_ENABLED: 'true' });
  try {
    await waitForHttp(srv);
    function ask(ip) {
      return get(srv, '/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
        body: JSON.stringify({ question: 'how do I plant popberry' })
      }).then(function(r) { return r.json(); });
    }
    var last = null;
    for (var i = 0; i < 21; i++) last = await ask('203.0.113.7');
    assert.ok(/needs a rest/i.test(last.answer), '21st question from one visitor is rate-limited: ' + last.answer);
    var other = await ask('198.51.100.9');
    assert.ok(!/needs a rest/i.test(other.answer), 'a different visitor is not limited: ' + other.answer);
  } finally { await stopServer(srv); }
});

test('companion refuses to open the site database file; site keeps running', async function() {
  var srv = startServer({ COMPANION_ENABLED: 'true', DATABASE_PATH: '/tmp/should-not-exist/pixels-dojo.db' });
  try {
    await waitForHttp(srv);
    assert.ok(srv.log.indexOf('[companion] failed to load') !== -1, 'load failure logged');
    var home = await get(srv, '/');
    assert.strictEqual(home.status, 200);
    var health = await get(srv, '/api/companion/health');
    assert.notStrictEqual(health.status, 200);
  } finally { await stopServer(srv); }
});
