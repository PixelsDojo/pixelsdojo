// tests/land-finder-retired.test.js — Companion land reports and land search are retired.
// Older extensions may still POST land reports; those requests must succeed without storing.

var test = require('node:test');
var assert = require('node:assert');
var spawn = require('node:child_process').spawn;
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');
var Database = require('better-sqlite3');

var ROOT = path.resolve(__dirname, '..');
var nextPort = 22100 + Math.floor(Math.random() * 80);

function startServer() {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-land-retired-'));
  var port = nextPort++;
  var dbPath = path.join(dir, 'pixels-assistant.db');
  var env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME || dir,
    PORT: String(port),
    PIXELS_SERVER: 'http://127.0.0.1:9',
    PIXELS_SERVER_URL: 'http://127.0.0.1:9',
    DATABASE_PATH: dbPath,
    COMPANION_ENABLED: 'true'
  };
  var child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: dir, env: env });
  var srv = { child: child, port: port, dir: dir, dbPath: dbPath, log: '', exited: null };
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

function waitForHttp(srv) {
  var deadline = Date.now() + 30000;
  return (function poll() {
    if (srv.log.indexOf('Server running on port') !== -1) return Promise.resolve();
    if (srv.exited !== null) {
      return Promise.reject(new Error('server exited (' + srv.exited + ')\n' + srv.log));
    }
    if (Date.now() > deadline) return Promise.reject(new Error('timeout waiting for listen\n' + srv.log));
    return sleep(100).then(poll);
  })();
}

function req(srv, p, opts) {
  return fetch('http://127.0.0.1:' + srv.port + p, opts || {});
}

function jsonReq(srv, p, method, body) {
  return req(srv, p, {
    method: method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

function landReportCount(dbPath) {
  var db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    var row = db.prepare('SELECT COUNT(*) AS n FROM land_reports').get();
    return row.n;
  } finally {
    db.close();
  }
}

test('retired land finder: old POSTs are ignored, search is gone, Pixin features still work', async function() {
  var srv = startServer();
  try {
    await waitForHttp(srv);
    var healthReady = false;
    for (var i = 0; i < 100; i++) {
      try {
        var h = await req(srv, '/api/companion/health');
        if (h.status === 200) { healthReady = true; break; }
      } catch (e) { /* still starting */ }
      await sleep(100);
    }
    assert.ok(healthReady, 'companion health came up\n' + srv.log);

    var report = await jsonReq(srv, '/api/companion/api/land-report', 'POST', {
      landId: 'pixelsNFTFarm-486',
      observedAt: Date.now(),
      permissions: { use: ['public'] },
      industries: [{ entityTypeId: 'ent_farm_soil_04' }],
      soilTiers: { '4': 62 }
    });
    assert.ok(report.status >= 200 && report.status < 300, 'legacy land-report POST status ' + report.status);
    var reportBody = await report.json();
    assert.strictEqual(reportBody.ok, true);

    var junk = await jsonReq(srv, '/api/companion/api/land-report', 'POST', { nope: true });
    assert.ok(junk.status >= 200 && junk.status < 300, 'malformed land-report POST status ' + junk.status);

    var empty = await req(srv, '/api/companion/api/land-report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.ok(empty.status >= 200 && empty.status < 300, 'empty land-report POST status ' + empty.status);

    assert.strictEqual(landReportCount(srv.dbPath), 0, 'land reports must not be stored');

    var search = await req(srv, '/api/companion/api/lands/search?landType=water');
    assert.strictEqual(search.status, 410);
    var ready = await req(srv, '/api/companion/api/lands/ready?industry=mine');
    assert.strictEqual(ready.status, 410);

    var health = await req(srv, '/api/companion/health');
    assert.strictEqual(health.status, 200);

    var playerId = 'land-retired-player';
    var chest = await jsonReq(srv, '/api/companion/api/player-storage/chest', 'POST', {
      playerId: playerId,
      mid: 'chest-1',
      items: [{ itemId: 'itm_cloverFruit', qty: 3 }],
      size: 12,
      storageName: 'Speck outside'
    });
    assert.strictEqual(chest.status, 200);
    var stored = await (await req(srv, '/api/companion/api/player-storage?playerId=' + playerId)).json();
    assert.ok(stored['chest-1'], 'chest stored');
    assert.strictEqual(stored['chest-1'].items[0].qty, 3);

    var goal = await jsonReq(srv, '/api/companion/api/goals', 'POST', {
      playerId: playerId,
      text: 'reach mining 10'
    });
    assert.strictEqual(goal.status, 201);
    var notebook = await (await req(srv, '/api/companion/api/notebook?playerId=' + playerId)).json();
    assert.ok(Array.isArray(notebook.goals) && notebook.goals.length === 1, 'notebook goal saved');

    var diary = await req(srv, '/api/companion/api/diary?playerId=' + playerId);
    assert.strictEqual(diary.status, 200);

    var prices = await jsonReq(srv, '/api/companion/api/market/prices', 'POST', {
      items: [{ itemId: 'itm_popberryFruit', minPrice: 12, avgPrice: 14, volume: 5 }]
    });
    assert.strictEqual(prices.status, 200);

    var ask = await jsonReq(srv, '/api/companion/ask', 'POST', {
      question: 'where can I mine tier 3 on water land',
      context: { player: { playerId: playerId } }
    });
    assert.strictEqual(ask.status, 200);
    var askBody = await ask.json();
    assert.ok(/land finder/i.test(askBody.answer), askBody.answer);
    assert.ok(!/\bLand \d+\b/.test(askBody.answer), 'must not list stored land numbers: ' + askBody.answer);

    var landing = await (await req(srv, '/companion')).text();
    assert.ok(landing.indexOf('find public lands') === -1, 'landing page must not advertise Companion land search');
    assert.ok(landing.indexOf('and a land finder') === -1, 'landing screenshot alt must not advertise the old land finder');
    assert.ok(landing.indexOf('coins and land') === -1, 'landing meta must not advertise land finding');
    assert.ok(landing.indexOf('land finder built into Pixels') !== -1, 'landing page points players to the in-game land finder');

    var chat = await jsonReq(srv, '/api/chat', 'POST', {
      question: 'how do I plant popberry'
    });
    assert.strictEqual(chat.status, 200);
    var chatBody = await chat.json();
    assert.ok(typeof chatBody.answer === 'string' && chatBody.answer.length > 0, 'site chat still answers');

    assert.strictEqual(srv.exited, null, 'server stayed up');
    assert.strictEqual(landReportCount(srv.dbPath), 0, 'later requests still did not store land reports');
  } finally {
    await stopServer(srv);
  }
});
