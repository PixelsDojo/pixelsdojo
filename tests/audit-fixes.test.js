// tests/audit-fixes.test.js — guards for the audited merch, fallback, favicon and error-view bugs.
// Each test is written so it would have failed on the pre-fix code.

var test = require('node:test');
var assert = require('node:assert');
var http = require('node:http');
var spawn = require('node:child_process').spawn;
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');

var ROOT = path.resolve(__dirname, '..');
var sqlite3 = require(path.join(ROOT, 'node_modules', 'sqlite3'));
var PORT = 27100 + Math.floor(Math.random() * 80);
var PRINTFUL_PORT = 0;
var srv = { child: null, dir: null, log: '', exited: null };
var printful = { server: null, listCalls: 0, delayMs: 0, crashDebug: false };
var adminCookie = '';
var userCookie = '';

function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

function productDetail(id, name) {
  return {
    result: {
      sync_product: { name: name, description: 'test', product: { id: 71 } },
      sync_variants: [{
        id: 9000 + id,
        variant_id: 4011,
        retail_price: '25.00',
        name: name + ' / Black / M',
        product: {
          id: 71,
          image: 'http://127.0.0.1/img.png',
          options: [
            { id: 'color', value: 'Black', colors: ['#000000'] },
            { id: 'size', value: 'M' }
          ]
        },
        files: [{ type: 'preview', preview_url: 'http://127.0.0.1/preview.png' }]
      }]
    }
  };
}

function startFakePrintful() {
  return new Promise(function(resolve) {
    printful.server = http.createServer(async function(req, res) {
      var url = req.url.split('?')[0];
      if (printful.delayMs) await sleep(printful.delayMs);
      res.setHeader('Content-Type', 'application/json');
      if (url === '/store/products') {
        printful.listCalls++;
        res.end(JSON.stringify({ result: [
          { id: 101, name: 'Pixels Hoodie', thumbnail_url: 'http://127.0.0.1/h.png', synced: 1 },
          { id: 202, name: 'NFT Classic Tee', thumbnail_url: 'http://127.0.0.1/t.png', synced: 1 }
        ] }));
        return;
      }
      var storeMatch = url.match(/^\/store\/products\/(\d+)$/);
      if (storeMatch) {
        var sid = parseInt(storeMatch[1], 10);
        res.end(JSON.stringify(productDetail(sid, sid === 202 ? 'NFT Classic Tee' : 'Pixels Hoodie')));
        return;
      }
      if (url.indexOf('/mockup-generator/printfiles/') === 0) {
        // Empty result used to crash the debug route on JSON.stringify(...).slice
        res.end(JSON.stringify({ result: printful.crashDebug ? {} : { printfiles: [], placements: {}, variant_printfiles: [] } }));
        return;
      }
      if (url.indexOf('/products/') === 0) {
        res.end(JSON.stringify({ result: { product: { image: 'http://127.0.0.1/catalog.png' }, variants: [{ id: 1 }, { id: 2 }] } }));
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not found' }));
    });
    printful.server.listen(0, '127.0.0.1', function() {
      PRINTFUL_PORT = printful.server.address().port;
      resolve();
    });
  });
}

async function startServer() {
  srv.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-audit-test-'));
  srv.child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: srv.dir,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME || srv.dir,
      PORT: String(PORT),
      NODE_ENV: 'development',
      SESSION_SECRET: 'audit-test-session-secret',
      NEWS_FEED_URL: 'http://127.0.0.1:9/feed',
      COMPANION_ENABLED: 'false',
      PRINTFUL_API_BASE: 'http://127.0.0.1:' + PRINTFUL_PORT,
      PRINTFUL_API_KEY: 'test-printful-key',
      MERCH_CACHE_TTL_MS: '400'
    }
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
}

async function stopServer() {
  if (srv.child && srv.exited === null) {
    await new Promise(function(resolve) { srv.child.on('exit', resolve); srv.child.kill('SIGTERM'); });
  }
  try { fs.rmSync(srv.dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  if (printful.server) await new Promise(function(resolve) { printful.server.close(resolve); });
}

function dbRun(sql, params) {
  return new Promise(function(resolve, reject) {
    var d = new sqlite3.Database(path.join(srv.dir, 'pixels-dojo.db'));
    d.run(sql, params || [], function(err) { d.close(); if (err) reject(err); else resolve(); });
  });
}

async function register(username) {
  var r = await fetch('http://127.0.0.1:' + PORT + '/register', {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'username=' + username + '&email=' + username + '%40example.com&password=Passw0rd!x&display_name=' + username
  });
  assert.ok(r.status === 200 || r.status === 302);
}

async function login(username) {
  var r = await fetch('http://127.0.0.1:' + PORT + '/login', {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'username=' + username + '&password=Passw0rd!x'
  });
  assert.strictEqual(r.status, 302);
  return r.headers.getSetCookie().map(function(c) { return c.split(';')[0]; }).join('; ');
}

async function get(p, cookie, accept) {
  var headers = { Accept: accept || 'application/json' };
  if (cookie) headers.Cookie = cookie;
  var r = await fetch('http://127.0.0.1:' + PORT + p, { headers: headers, redirect: 'manual' });
  var buf = Buffer.from(await r.arrayBuffer());
  return { status: r.status, headers: r.headers, body: buf.toString(), buf: buf };
}

test('set up fake Printful and the site', async function() {
  await startFakePrintful();
  await startServer();
  await register('auditadmin');
  await dbRun("UPDATE users SET is_admin = 1 WHERE username = 'auditadmin'");
  await register('audituser');
  adminCookie = await login('auditadmin');
  userCookie = await login('audituser');
});

test('BUG: /merch/api/debug-product is admin-only and no longer crashes on missing printfiles', async function() {
  var anon = await get('/merch/api/debug-product/71');
  assert.strictEqual(anon.status, 403, 'anonymous visitors must not reach the Printful debug route');
  assert.ok(anon.body.indexOf('Admin only') !== -1);

  var plain = await get('/merch/api/debug-product/71', userCookie);
  assert.strictEqual(plain.status, 403, 'a logged-in non-admin must not reach the debug route');

  printful.crashDebug = true;
  var admin = await get('/merch/api/debug-product/71', adminCookie);
  printful.crashDebug = false;
  assert.strictEqual(admin.status, 200, 'admin debug lookup must succeed even when Printful omits printfiles: ' + admin.body);
  var data = JSON.parse(admin.body);
  assert.strictEqual(data.success, true);
  assert.ok(Array.isArray(data.variants_sample));
});

test('BUG: merch product cache uses single-flight and stale-while-revalidate', async function() {
  printful.listCalls = 0;
  printful.delayMs = 350;
  var started = Date.now();
  var cold = await Promise.all([
    get('/merch/api/products'),
    get('/merch/api/products'),
    get('/merch/api/products'),
    get('/merch/api/products'),
    get('/merch/api/products')
  ]);
  var coldMs = Date.now() - started;
  cold.forEach(function(r) {
    assert.strictEqual(r.status, 200);
    var data = JSON.parse(r.body);
    assert.ok(data.products && data.products.length >= 1);
  });
  assert.strictEqual(printful.listCalls, 1, 'concurrent cold loads must share one Printful list fetch, got ' + printful.listCalls);
  assert.ok(coldMs < 2000, 'cold load should finish without serial stampede, took ' + coldMs + 'ms');

  await sleep(500); // TTL is 400ms in this test
  printful.delayMs = 800;
  var staleStarted = Date.now();
  var stale = await get('/merch/api/products');
  var staleMs = Date.now() - staleStarted;
  assert.strictEqual(stale.status, 200);
  assert.ok(JSON.parse(stale.body).products.length >= 1);
  assert.ok(staleMs < 400, 'stale cache must be served immediately, took ' + staleMs + 'ms');
  await sleep(1000); // let the background merch refresh finish before counting NFT fetches

  printful.listCalls = 0;
  printful.delayMs = 350;
  var nftStarted = Date.now();
  var nft = await Promise.all([
    get('/merch/api/nft-products'),
    get('/merch/api/nft-products'),
    get('/merch/api/nft-products')
  ]);
  nft.forEach(function(r) {
    assert.strictEqual(r.status, 200, r.body);
    assert.ok(JSON.parse(r.body).products.length >= 1);
  });
  assert.strictEqual(printful.listCalls, 1, 'concurrent NFT product loads must share one Printful fetch, got ' + printful.listCalls);
  assert.ok(Date.now() - nftStarted < 2000);
  printful.delayMs = 0;
});

test('BUG: NPC fallback image path points at the real default file', async function() {
  ['views/admin.ejs', 'views/npcs.ejs', 'views/npcs-map.ejs'].forEach(function(rel) {
    var src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(src.indexOf('/images/nps/default-npc.png') !== -1, rel + ' must use the real fallback');
    assert.ok(src.indexOf('/images/npcs/default-npc.png') === -1, rel + ' still has the broken fallback');
  });
  var real = await get('/images/nps/default-npc.png');
  assert.strictEqual(real.status, 200);
  var broken = await get('/images/npcs/default-npc.png');
  assert.strictEqual(broken.status, 404);
});

test('BUG: /favicon.ico is served and error views render instead of crashing', async function() {
  var fav = await get('/favicon.ico');
  assert.strictEqual(fav.status, 200, 'browsers request /favicon.ico on every visit');
  assert.ok(fav.buf.length > 100);

  assert.ok(fs.existsSync(path.join(ROOT, 'views', 'error-403.ejs')));
  assert.ok(fs.existsSync(path.join(ROOT, 'views', 'error.ejs')));
  var serverSrc = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.ok(serverSrc.indexOf("render('error-403'") !== -1);
  assert.ok(serverSrc.indexOf("render('403'") === -1);
  assert.ok(serverSrc.indexOf("render('error'") !== -1);

  var ejs = require(path.join(ROOT, 'node_modules', 'ejs'));
  var locals = { message: 'boom', error: {}, user: null, announcement: null };
  var html403 = await ejs.renderFile(path.join(ROOT, 'views', 'error-403.ejs'), locals, { views: [path.join(ROOT, 'views')] });
  assert.ok(html403.indexOf('Access Denied') !== -1);
  var htmlErr = await ejs.renderFile(path.join(ROOT, 'views', 'error.ejs'), locals, { views: [path.join(ROOT, 'views')] });
  assert.ok(htmlErr.indexOf('Something went wrong') !== -1);
  assert.ok(htmlErr.indexOf('boom') !== -1);

  // HTML error path: invalid JSON is treated as an API request, so hit a missing
  // view name through the handler's fallback by requesting a browser error if one occurs.
  var missing = await get('/this-route-does-not-exist-audit', null, 'text/html');
  assert.ok(missing.status === 404 || missing.status === 200 || missing.status === 500);
  assert.ok(missing.body.indexOf('Failed to lookup view') === -1);
});

test('cleanup: unused AMA scheduler lives in archive, not the repo root', function() {
  assert.ok(!fs.existsSync(path.join(ROOT, 'schedule-ama-scraper.js')));
  assert.ok(fs.existsSync(path.join(ROOT, 'archive', 'schedule-ama-scraper.js')));
});

test('tear down', async function() {
  await stopServer();
});
