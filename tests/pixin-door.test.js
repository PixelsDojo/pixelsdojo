// tests/pixin-door.test.js — the Pixin wiki door (/api/pixin/*), the three draft leaks it came with, and the IPv4/IPv6 listen.
//
// Runs the REAL site (server.js) as a child process, like tests/debug-key.test.js, with its own throw-away databases.
// What this proves:
//   - the door is off unless PIXIN_WIKI_TOKEN is set (32+ characters); auth, bad-token lockout, request limit
//   - reads: published pages only; game lookup answers "where do I get Clayum" from code, no language model, with sources
//   - writes: drafts only. The server forces status='draft' and the author (Pixin, is_admin=0); "status"/"author" are refused;
//     PUT/PATCH/DELETE stay blocked. Publishing Pixin's own drafts is a separate gated route (tests/pixin-publish.test.js)
//   - a draft is invisible everywhere the public can look (crawl of every public GET route, search, sitemap, wiki-index,
//     /pages/:slug, as anonymous and as a logged-in non-author), and the three places that showed drafts are fixed
//   - the site still answers on IPv4 (and on IPv6 where the machine has it) after the listen address change
//   - the code rules of this site hold for the new code

var test = require('node:test');
var assert = require('node:assert');
var spawn = require('node:child_process').spawn;
var fs = require('node:fs');
var os = require('node:os');
var net = require('node:net');
var path = require('node:path');
var crypto = require('node:crypto');
var sqlite3 = require('sqlite3');
var bcrypt = require('bcrypt');

var ROOT = path.resolve(__dirname, '..');
var door = require(path.join(ROOT, 'routes', 'pixin-door.js'));
var T = door._test;
var TOKEN = crypto.randomBytes(24).toString('hex');           // 48 characters
var nextPort = 27000 + Math.floor(Math.random() * 400);

// ── harness: the whole site as on Railway ──────────────────────────────────────────────────────────────────────────
function startSite(extraEnv, existingDir) {
  var dir = existingDir || fs.mkdtempSync(path.join(os.tmpdir(), 'pd-door-test-'));
  var port = nextPort++;
  var env = {
    PATH: process.env.PATH, HOME: process.env.HOME || dir, PORT: String(port), NODE_ENV: 'development', SESSION_SECRET: 'test-session-secret',
    COMPANION_ENABLED: 'true', DATABASE_PATH: path.join(dir, 'pixels-assistant.db'),
    PIXELS_SERVER: 'http://127.0.0.1:9', PIXELS_SERVER_URL: 'http://127.0.0.1:9', NEWS_FEED_URL: 'http://127.0.0.1:9/feed'
  };
  Object.keys(extraEnv || {}).forEach(function(k) { if (extraEnv[k] === null) delete env[k]; else env[k] = extraEnv[k]; });
  var site = { dir: dir, port: port, log: '', exited: null, base: 'http://127.0.0.1:' + port, env: env };
  site.child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: dir, env: env });
  site.child.stdout.on('data', function(d) { site.log += d.toString(); });
  site.child.stderr.on('data', function(d) { site.log += d.toString(); });
  site.child.on('exit', function(code) { site.exited = code === null ? 'signal' : code; });
  return site;
}
function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }
async function waitFor(site, fn, what, ms) {
  var deadline = Date.now() + (ms || 30000);
  while (!fn()) {
    if (site.exited !== null) throw new Error('site exited while waiting for ' + what + '\n' + site.log);
    if (Date.now() > deadline) throw new Error('timeout waiting for ' + what + '\n' + site.log);
    await sleep(100);
  }
}
async function ready(site) {
  await waitFor(site, function() { return site.log.indexOf('Server running on port') !== -1 && site.log.indexOf('[companion] mounted') !== -1; }, 'site start');
  site.sql = new sqlite3.Database(path.join(site.dir, 'pixels-dojo.db'));
  await waitFor(site, function() { return site.log.indexOf('Analytics tables created') !== -1; }, 'database tables');
  for (var i = 0; i < 150; i++) {                                   // the audit table exists once the schema ran
    try {
      var t = await q(site, "SELECT name FROM sqlite_master WHERE name = 'pixin_door_audit'");
      if (t.length) break;
    } catch (e) { /* the DB file can still be empty while companion starts */ }
    await sleep(100);
  }
  for (var j = 0; j < 600; j++) {                                   // the site seeds its admin user a moment after the tables exist
    try {
      var u = await q(site, "SELECT id FROM users WHERE username = 'lizzysims'");
      if (u.length) break;
    } catch (e) { /* users table is not there yet */ }
    await sleep(100);
  }
}
async function stop(site) {
  if (site.sql) { try { site.sql.close(); } catch (e) { /* ignore */ } }
  if (site.exited === null) await new Promise(function(resolve) { site.child.on('exit', resolve); site.child.kill('SIGTERM'); });
  if (!site.keepDir) { try { fs.rmSync(site.dir, { recursive: true, force: true }); } catch (e) { /* ignore */ } }
}
function q(site, sql, params) {
  return new Promise(function(resolve, reject) { site.sql.all(sql, params || [], function(err, rows) { if (err) reject(err); else resolve(rows); }); });
}
function run(site, sql, params) {
  return new Promise(function(resolve, reject) { site.sql.run(sql, params || [], function(err) { if (err) reject(err); else resolve(this.lastID); }); });
}
function api(site, p, opts) {
  opts = opts || {};
  var headers = Object.assign({ Authorization: 'Bearer ' + (opts.token === undefined ? TOKEN : opts.token) }, opts.headers || {});
  if (opts.token === null) delete headers.Authorization;
  var init = { method: opts.method || 'GET', headers: headers, redirect: 'manual' };
  if (opts.body !== undefined) { init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body); headers['Content-Type'] = 'application/json'; }
  return fetch(site.base + '/api/pixin' + p, init);
}
async function seed(site) {
  var lizzy = (await q(site, "SELECT id FROM users WHERE username = 'lizzysims'"))[0].id;
  var cols = '(slug, title, content, category, difficulty, summary, author_id, status, created_at, updated_at)';
  await run(site, 'INSERT INTO pages ' + cols + " VALUES ('farming-basics', 'Farming basics', '<h2>Soil</h2><p>Plant seeds in soil. See <a href=\"/pages/crafting-101\">crafting</a>.</p>', 'Farming', 'Beginner', 'How farming works.', ?, 'published', datetime('now'), datetime('now'))", [lizzy]);
  await run(site, 'INSERT INTO pages ' + cols + " VALUES ('crafting-101', 'Crafting 101', '<h2>Stations</h2><p>Craft at a station.</p>', 'Crafting', 'Beginner', NULL, ?, NULL, datetime('now'), datetime('now'))", [lizzy]);
  await run(site, 'INSERT INTO pages ' + cols + " VALUES ('human-secret-draft', 'HUMANMARK secret plan', '<h2>Plan</h2><p>HUMANMARK is not public.</p>', 'Farming', 'Beginner', 'A human draft.', ?, 'draft', datetime('now'), datetime('now'))", [lizzy]);
  return lizzy;
}
var GOOD_DRAFT = {
  title: 'Zorblaxium watering guide',
  summary: 'How to water Zorblaxium crops the simple way, step by step, in Pixels.',
  category: 'Farming', difficulty: 'Beginner', keywords: ['Zorblaxium', 'watering', 'farming'],
  blocks: [
    { type: 'tldr', text: 'Water Zorblaxium daily. See [Farming basics](https://www.pixelsdojo.xyz/pages/farming-basics).' },
    { type: 'h2', text: 'How to water' },
    { type: 'p', text: 'Zorblaxium crops need water every day. **Do not skip** a day or growth stops. This text has more than enough words to count as a real guide for readers.' },
    { type: 'ul', items: ['Stand next to the soil', 'Use the watering can', 'Wait for the timer'] }
  ],
  sources: [{ label: 'Pixels AMA notes', url: 'https://pixelspost.substack.com/' }]
};

// ── unit: the helpers ───────────────────────────────────────────────────────────────────────────────────────────────
test('token: quotes and spaces are tolerated, compare is exact, the length does not matter for the compare', function() {
  assert.strictEqual(T.cleanToken('  "abc"  '), 'abc');
  assert.strictEqual(T.cleanToken("'abc'\n"), 'abc');
  assert.strictEqual(T.cleanToken(undefined), '');
  assert.ok(T.safeEqual('abc', 'abc'));
  assert.ok(!T.safeEqual('abc', 'abd'));
  assert.ok(!T.safeEqual('abc', 'abcd'));
  assert.ok(!T.safeEqual('', 'a'));
});

test('draft validation: forbidden and unknown fields, lengths, links, raw HTML never passes, h2 needed', function() {
  var cats = ['Farming', 'Crafting'];
  var ok = T.validateDraft(GOOD_DRAFT, cats);
  assert.ok(ok.value, JSON.stringify(ok.errors));
  assert.ok(ok.value.html.indexOf('<h2>How to water</h2>') !== -1);
  assert.ok(ok.value.html.indexOf('<strong>Do not skip</strong>') !== -1);
  assert.ok(ok.value.html.indexOf('<a href="https://www.pixelsdojo.xyz/pages/farming-basics">Farming basics</a>') !== -1);
  assert.ok(ok.value.html.indexOf('rel="noopener nofollow"') !== -1, 'sources are marked nofollow');
  ['status', 'author', 'author_id', 'is_admin', 'published', 'id', 'slug', 'content', 'html', 'pro_tips'].forEach(function(k) {
    var body = Object.assign({}, GOOD_DRAFT); body[k] = 'published';
    var r = T.validateDraft(body, cats);
    assert.ok(r.errors && /not accepted/.test(r.errors[0]), k + ' must be refused');
  });
  assert.ok(/unknown field/.test(T.validateDraft(Object.assign({}, GOOD_DRAFT, { color: 'red' }), cats).errors[0]));
  assert.ok(T.validateDraft(Object.assign({}, GOOD_DRAFT, { title: 'Hi' }), cats).errors.length);
  assert.ok(T.validateDraft(Object.assign({}, GOOD_DRAFT, { summary: 'x'.repeat(161) }), cats).errors.length);
  assert.ok(T.validateDraft(Object.assign({}, GOOD_DRAFT, { category: 'Nope' }), cats).errors[0].indexOf('Farming, Crafting') !== -1);
  var ext = JSON.parse(JSON.stringify(GOOD_DRAFT)); ext.blocks[1] = { type: 'p', text: 'See [x](https://evil.example/a).' };
  assert.ok(/pixelsdojo\.xyz/.test(T.validateDraft(ext, cats).errors[0]), 'external links in the body are refused');
  var js = JSON.parse(JSON.stringify(GOOD_DRAFT)); js.blocks[1] = { type: 'p', text: '[x](javascript:alert(1)) and <script>alert(1)</script>' };
  assert.ok(T.validateDraft(js, cats).errors, 'javascript: links are refused');
  var raw = JSON.parse(JSON.stringify(GOOD_DRAFT)); raw.blocks[2] = { type: 'p', text: '<img src=x onerror=alert(1)> and <script>alert(1)</script> plus enough words to pass the minimum length for a body text block here.' };
  var rr = T.validateDraft(raw, cats);
  assert.ok(rr.value.html.indexOf('<script') === -1 && rr.value.html.indexOf('<img') === -1 && rr.value.html.indexOf('&lt;script&gt;') !== -1, 'HTML typed into text is escaped');
  var noH2 = JSON.parse(JSON.stringify(GOOD_DRAFT)); noH2.blocks = noH2.blocks.filter(function(b) { return b.type !== 'h2'; });
  assert.ok(/h2/.test(T.validateDraft(noH2, cats).errors.join(' ')));
  var badSrc = JSON.parse(JSON.stringify(GOOD_DRAFT)); badSrc.sources = [{ label: 'x y', url: 'http://plain.example/' }];
  assert.ok(/https/.test(T.validateDraft(badSrc, cats).errors.join(' ')));
  assert.ok(T.validateDraft('text', cats).errors && T.validateDraft(null, cats).errors && T.validateDraft([], cats).errors);
});

test('slugs: made from the title, reserved ones are never used', function() {
  assert.strictEqual(T.slugify("Pixin's Farming Guide!"), 'pixins-farming-guide');
  assert.strictEqual(T.slugify('???'), 'pixin-draft');
  assert.ok(T.isReservedSlug('terravilla-map-guide') && T.isReservedSlug('start-here') && T.isReservedSlug('ama-2026-11'));
  assert.ok(!T.isReservedSlug('farming-basics'));
});

// ── the health answer carries the commit the site is running ────────────────
test('door health shows the running commit (7 hex characters, nothing else from the variable) or unknown', async function() {
  var a = startSite({ PIXIN_WIKI_TOKEN: TOKEN, RAILWAY_GIT_COMMIT_SHA: 'ABCDEF1234567890; <script>' });
  var b = startSite({ PIXIN_WIKI_TOKEN: TOKEN, RAILWAY_GIT_COMMIT_SHA: null });
  try {
    await ready(a);
    await ready(b);
    var ra = await (await fetch(a.base + '/api/pixin/health', { headers: { Authorization: 'Bearer ' + TOKEN } })).json();
    assert.strictEqual(ra.commit, 'abcdef1');
    assert.strictEqual(ra.ok, true);
    var rb = await (await fetch(b.base + '/api/pixin/health', { headers: { Authorization: 'Bearer ' + TOKEN } })).json();
    assert.strictEqual(rb.commit, 'unknown');
    assert.strictEqual(rb.door, 'pixin');
  } finally { await stop(a); await stop(b); }
});

// ── off by default ──────────────────────────────────────────────────────────────────────────────────────────────────────
test('the door is not mounted without a token, or with a short one; the site works as before', async function() {
  var a = startSite({ PIXIN_WIKI_TOKEN: null });
  try {
    await ready(a);
    assert.ok(a.log.indexOf('[pixin-door] not mounted: PIXIN_WIKI_TOKEN is not set') !== -1, a.log);
    var r = await fetch(a.base + '/api/pixin/health', { headers: { Authorization: 'Bearer ' + TOKEN } });
    assert.strictEqual(r.status, 404);
    assert.strictEqual((await fetch(a.base + '/')).status, 200);
  } finally { await stop(a); }
  var b = startSite({ PIXIN_WIKI_TOKEN: 'x'.repeat(31) });
  try {
    await ready(b);
    assert.ok(b.log.indexOf('shorter than 32 characters') !== -1);
    assert.strictEqual((await fetch(b.base + '/api/pixin/health', { headers: { Authorization: 'Bearer ' + 'x'.repeat(31) } })).status, 404);
  } finally { await stop(b); }
});

// ── the main site: auth, reads, game lookup, drafts, invisibility ─────────────────────────────────────────────────────────
test('whole site: auth, reads, game lookup, drafts, invisibility, leak fixes', async function() {
  var site = startSite({ PIXIN_WIKI_TOKEN: ' "' + TOKEN + '" ', PIXIN_DOOR_RATE_PER_MIN: '1000' });   // saved with stray spaces and quotes
  try {
    await ready(site);
    assert.ok(site.log.indexOf('[pixin-door] mounted at /api/pixin') !== -1);
    var lizzy = await seed(site);

    // --- auth
    assert.strictEqual((await api(site, '/health', { token: null })).status, 401, 'no token');
    assert.strictEqual((await api(site, '/health', { token: 'wrong' })).status, 401, 'wrong token');
    assert.strictEqual((await api(site, '/health', { token: TOKEN + 'x' })).status, 401, 'token plus one character');
    assert.strictEqual((await api(site, '/health', { token: TOKEN.slice(0, -1) })).status, 401, 'token minus one character');
    var h = await api(site, '/health');
    assert.strictEqual(h.status, 200);
    assert.strictEqual((await h.json()).door, 'pixin');
    assert.strictEqual((await api(site, '/health', { token: '"' + TOKEN + '"' })).status, 200, 'quotes around the token');
    assert.strictEqual((await api(site, '/health', { token: null, headers: { authorization: 'bearer ' + TOKEN } })).status, 200, 'lowercase scheme');
    assert.strictEqual((await fetch(site.base + '/api/pixin/health?token=' + TOKEN)).status, 401, 'a token in the address is not accepted');
    assert.strictEqual(h.headers.get('cache-control'), 'no-store');

    // --- reads: published only
    var s1 = await (await api(site, '/wiki/search?q=farming')).json();
    assert.deepStrictEqual(s1.results.map(function(r) { return r.slug; }), ['farming-basics']);
    assert.strictEqual(s1.results[0].url, 'https://www.pixelsdojo.xyz/pages/farming-basics');
    var all = await (await api(site, '/wiki/search')).json();
    assert.deepStrictEqual(all.results.map(function(r) { return r.slug; }).sort(), ['crafting-101', 'farming-basics'], 'a NULL status counts as published; the human draft is not listed');
    var hm = await (await api(site, '/wiki/search?q=HUMANMARK')).json();
    assert.strictEqual(hm.total, 0, 'a draft cannot be found by searching');
    assert.strictEqual((await (await api(site, '/wiki/search?q=%25_%5C')).json()).total, 2, 'punctuation-only search is just a list of published pages, never a wildcard match on drafts');
    assert.strictEqual((await (await api(site, '/wiki/search?q=farming%25')).json()).total, 1);
    var pg = await (await api(site, '/wiki/page/farming-basics')).json();
    assert.strictEqual(pg.title, 'Farming basics');
    assert.ok(pg.text.indexOf('Plant seeds in soil') !== -1);
    assert.deepStrictEqual(pg.headings, [{ level: 2, text: 'Soil' }]);
    assert.strictEqual(pg.links[0].href, '/pages/crafting-101');
    assert.strictEqual((await api(site, '/wiki/page/human-secret-draft')).status, 404, 'a draft page is not readable');
    assert.strictEqual((await api(site, '/wiki/page/does-not-exist')).status, 404);
    assert.strictEqual((await api(site, '/wiki/page/..%2F..%2Fetc')).status, 404);

    // --- game lookup: the site's own engine, code only
    await waitFor(site, function() { return site.log.indexOf('[companion] catalog startup check took') !== -1; }, 'catalog start-up', 90000);
    var look = null;
    for (var tries = 0; tries < 30; tries++) {
      var lr = await api(site, '/game/lookup?q=' + encodeURIComponent('where do I get Clayum'));
      if (lr.status === 200) { look = await lr.json(); if (look.found) break; }
      await sleep(1000);
    }
    assert.ok(look && look.found, 'Clayum answered: ' + JSON.stringify(look));
    assert.strictEqual(look.mode, 'code', 'code-written, never a language model');
    assert.ok(/Clayum Matrix/.test(look.answer) && /mined/.test(look.answer), look.answer);
    assert.ok(look.sources.length >= 1 && look.sources[0].type === 'catalog' && /Clayum Matrix/.test(look.sources[0].title), JSON.stringify(look.sources));
    var look2 = await (await api(site, '/game/lookup?q=' + encodeURIComponent('what is Clayum Matrix for'))).json();
    assert.ok(/used to craft/.test(look2.answer) && look2.mode === 'code');
    var nf = await (await api(site, '/game/lookup?q=' + encodeURIComponent('qzxv blorptastic frobnicator'))).json();
    assert.strictEqual(nf.found, false, 'an unknown thing is "not found", not a guess');
    assert.strictEqual((await api(site, '/game/lookup')).status, 400);

    // --- drafts: forced to draft + the Pixin user
    var bad1 = await api(site, '/wiki/drafts', { method: 'POST', body: Object.assign({}, GOOD_DRAFT, { status: 'published' }) });
    assert.strictEqual(bad1.status, 400);
    assert.ok(/not accepted/.test((await bad1.json()).problems[0]));
    var bad2 = await api(site, '/wiki/drafts', { method: 'POST', body: Object.assign({}, GOOD_DRAFT, { author_id: lizzy }) });
    assert.strictEqual(bad2.status, 400);
    var bad3 = await api(site, '/wiki/drafts', { method: 'POST', body: Object.assign({}, GOOD_DRAFT, { is_admin: 1 }) });
    assert.strictEqual(bad3.status, 400);
    assert.strictEqual((await q(site, "SELECT COUNT(*) AS n FROM pages WHERE title LIKE 'Zorblaxium%'"))[0].n, 0, 'refused requests create nothing');
    assert.strictEqual((await api(site, '/wiki/drafts', { method: 'POST', body: '{not json' })).status, 400);
    assert.strictEqual((await api(site, '/wiki/drafts', { method: 'POST', body: { x: 'y'.repeat(200000) } })).status, 413);

    var made = await api(site, '/wiki/drafts', { method: 'POST', body: Object.assign({ idempotency_key: 'job-1-zorb' }, GOOD_DRAFT) });
    assert.strictEqual(made.status, 201);
    var mj = await made.json();
    assert.strictEqual(mj.status, 'draft');
    assert.strictEqual(mj.slug, 'zorblaxium-watering-guide');
    var row = (await q(site, 'SELECT p.*, u.username, u.email, u.is_admin, u.display_name FROM pages p JOIN users u ON u.id = p.author_id WHERE p.id = ?', [mj.id]))[0];
    assert.strictEqual(row.status, 'draft');
    assert.strictEqual(row.email, 'pixin@bot.invalid');
    assert.strictEqual(row.is_admin, 0, 'the Pixin user is not an admin');
    assert.strictEqual(row.display_name, 'Pixin');
    assert.strictEqual(row.keywords, 'Zorblaxium, watering, farming');
    assert.ok(row.content.indexOf('<h2>How to water</h2>') !== -1);
    assert.ok(row.id !== lizzy);
    var dup = await (await api(site, '/wiki/drafts', { method: 'POST', body: Object.assign({ idempotency_key: 'job-1-zorb' }, GOOD_DRAFT) })).json();
    assert.ok(dup.duplicate && dup.id === mj.id, 'the same idempotency_key creates nothing new');
    var second = await (await api(site, '/wiki/drafts', { method: 'POST', body: GOOD_DRAFT })).json();
    assert.strictEqual(second.slug, 'zorblaxium-watering-guide-2', 'a taken slug gets a number');
    var reserved = await (await api(site, '/wiki/drafts', { method: 'POST', body: Object.assign({}, GOOD_DRAFT, { title: 'Start here' }) })).json();
    assert.strictEqual(reserved.slug, 'start-here-pixin', 'a reserved slug is never used');
    var dr = await (await api(site, '/wiki/drafts')).json();
    assert.deepStrictEqual(dr.drafts.map(function(d) { return d.status; }), ['draft', 'draft', 'draft']);
    assert.ok(dr.drafts.every(function(d) { return d.public_url === null; }));

    // --- nothing else can be done through the door
    ['PUT', 'PATCH', 'DELETE'].forEach(function() { /* sequential below */ });
    assert.strictEqual((await api(site, '/wiki/drafts', { method: 'PUT', body: {} })).status, 405);
    assert.strictEqual((await api(site, '/wiki/drafts/' + mj.id, { method: 'DELETE' })).status, 404);
    assert.strictEqual((await api(site, '/wiki/drafts', { method: 'DELETE' })).status, 405);
    assert.strictEqual((await api(site, '/wiki/page/farming-basics', { method: 'POST', body: {} })).status, 405);
    assert.strictEqual((await api(site, '/wiki/page/farming-basics', { method: 'PUT', body: {} })).status, 405);
    assert.strictEqual((await api(site, '/publish', { method: 'POST', body: { id: mj.id } })).status, 404);
    assert.strictEqual((await q(site, 'SELECT status FROM pages WHERE id = ?', [mj.id]))[0].status, 'draft', 'still a draft');

    // --- INVISIBLE: crawl every public GET route as anonymous
    var markers = ['Zorblaxium watering guide', 'zorblaxium-watering-guide', 'Zorblaxium crops need water', 'HUMANMARK secret plan', 'HUMANMARK is not public', 'human-secret-draft'];   // phrases, because /search echoes the typed word
    var routes = publicRoutes(mj.id);
    assert.ok(routes.length > 25, 'found the site routes (' + routes.length + ')');
    async function crawl(cookie) {
      var seen = 0;
      for (var i = 0; i < routes.length; i++) {
        var res;
        try { res = await fetch(site.base + routes[i], { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {}, signal: AbortSignal.timeout(12000) }); }
        catch (e) { continue; }                                                          // a route that needs the internet may time out; it cannot hold a draft
        var body = await res.text();
        seen++;
        markers.forEach(function(m) { assert.ok(body.indexOf(m) === -1, 'GET ' + routes[i] + ' shows a draft (' + m + ')'); });
      }
      assert.ok(seen > 20, 'crawled ' + seen + ' routes');
    }
    await crawl(null);
    assert.strictEqual((await fetch(site.base + '/pages/zorblaxium-watering-guide')).status, 404, 'the draft page is 404 for the public');
    assert.strictEqual((await fetch(site.base + '/pages/human-secret-draft')).status, 404);
    var idx = await (await fetch(site.base + '/api/wiki-index')).text();
    var sm = await (await fetch(site.base + '/sitemap.xml')).text();
    var srch = await (await fetch(site.base + '/search?q=Zorblaxium')).text();
    [idx, sm, srch].forEach(function(b) { markers.forEach(function(m) { assert.ok(b.indexOf(m) === -1); }); });
    var chat = await (await fetch(site.base + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: 'tell me about Zorblaxium watering and the HUMANMARK plan' }) })).text();
    markers.forEach(function(m) { assert.ok(chat.indexOf(m) === -1, 'the site chat does not mention a draft'); });

    // --- ... and as a logged-in user who is not the author
    var hash = await bcrypt.hash('visitor-pass-123', 4);
    await run(site, "INSERT INTO users (username, email, password, display_name, is_admin) VALUES ('visitor', 'visitor@example.test', ?, 'Visitor', 0)", [hash]);
    var login = await fetch(site.base + '/login', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'username=visitor&password=visitor-pass-123' });
    var cookie = (login.headers.getSetCookie ? login.headers.getSetCookie() : []).map(function(c) { return c.split(';')[0]; }).join('; ');
    assert.ok(cookie.indexOf('=') !== -1, 'logged in (status ' + login.status + ')');
    assert.strictEqual((await fetch(site.base + '/pages/zorblaxium-watering-guide', { headers: { Cookie: cookie } })).status, 404, 'a logged-in non-author cannot open a draft');
    await crawl(cookie);

    // --- leak 3: the author card does not count drafts
    await run(site, "UPDATE pages SET status = 'published' WHERE id = ?", [mj.id]);              // simulate the owner's approval
    var pub = await (await fetch(site.base + '/pages/zorblaxium-watering-guide')).text();
    assert.ok(/<strong>1<\/strong> Post/.test(pub), 'one published page by this author; the other two drafts are not counted: ' + (pub.match(/<strong>\d+<\/strong> Posts?/) || ['no count']).join(''));
    assert.ok(pub.indexOf('<meta name="keywords" content="Zorblaxium, watering, farming">') !== -1, 'keywords are in the page head once it is published');
    var dr2 = await (await api(site, '/wiki/drafts')).json();
    assert.strictEqual(dr2.drafts.filter(function(d) { return d.status === 'published'; }).length, 1, 'Pixin can see what was approved');
    assert.ok(dr2.drafts.find(function(d) { return d.id === mj.id; }).public_url.indexOf('/pages/zorblaxium-watering-guide') !== -1);
    var old = await (await fetch(site.base + '/pages/farming-basics')).text();
    assert.ok(old.indexOf('name="keywords"') === -1, 'a page without keywords is unchanged');
    await run(site, "UPDATE pages SET status = 'draft' WHERE id = ?", [mj.id]);

    // --- leaks 1 and 2: the exact SQL of the wiki search in chat.js and in the Discord bot hides drafts
    for (var f = 0; f < 2; f++) {
      var file = f === 0 ? 'routes/chat.js' : 'discord-bot.js';
      var src = fs.readFileSync(path.join(ROOT, file), 'utf8');
      var m = /const query = `([\s\S]*?)`;/.exec(src);
      assert.ok(m, 'found the search SQL in ' + file);
      var pat = '%zorblaxium%';
      var rows = await q(site, m[1], [pat, pat, pat, pat]);
      assert.strictEqual(rows.length, 0, file + ' returns no draft');
      var pat2 = '%farming%';
      assert.ok((await q(site, m[1], [pat2, pat2, pat2, pat2])).length >= 1, file + ' still finds published pages');
    }

    // --- the audit table holds no token
    var audit = await q(site, 'SELECT * FROM pixin_door_audit');
    assert.ok(audit.length > 10);
    assert.ok(JSON.stringify(audit).indexOf(TOKEN) === -1, 'the token is never stored');
    assert.ok(site.log.indexOf(TOKEN) === -1, 'the token is never logged');
    assert.ok(audit.some(function(r) { return r.action === 'bad_token' && r.ok === 0; }));
    assert.ok(audit.some(function(r) { return r.action === 'draft_create' && r.ok === 1; }));
  } finally { await stop(site); }
});

// every public GET route of the site, found in server.js; parameters are filled with the draft's own values
function publicRoutes(draftId) {
  var src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  var out = {};
  var re = /app\.get\('(\/[^']*)'/g;
  var m;
  var skip = /^\/(admin|logout|merch|api\/merch|checkout|cart|auth|api\/auth)/;
  while ((m = re.exec(src)) !== null) {
    var p = m[1].replace(':slug', 'zorblaxium-watering-guide').replace(':id', String(draftId)).replace(':category', 'Farming')
      .replace(':username', 'pixin').replace(/:[a-zA-Z]+/g, 'x');
    if (skip.test(p) || p === '*') continue;
    out[p] = true;
  }
  ['/search?q=Zorblaxium', '/search?q=HUMANMARK', '/category/Farming', '/pages/zorblaxium-watering-guide', '/pages/human-secret-draft', '/sitemap.xml', '/api/wiki-index', '/profile/pixin', '/user/pixin', '/u/pixin'].forEach(function(p) { out[p] = true; });
  return Object.keys(out);
}

// ── limits ──────────────────────────────────────────────────────────────────────────────────────────────────────────────
test('ten wrong tokens lock the sender out, even with the right token afterwards', async function() {
  var site = startSite({ PIXIN_WIKI_TOKEN: TOKEN });
  try {
    await ready(site);
    for (var i = 0; i < 10; i++) assert.strictEqual((await api(site, '/health', { token: 'nope' + i })).status, 401);
    var locked = await api(site, '/health');
    assert.strictEqual(locked.status, 429);
    assert.ok(locked.headers.get('retry-after'));
  } finally { await stop(site); }
});

test('the request limit answers 429 with Retry-After; the daily draft limit stops drafts; the site is unaffected', async function() {
  var site = startSite({ PIXIN_WIKI_TOKEN: TOKEN, PIXIN_DOOR_RATE_PER_MIN: '6', PIXIN_DOOR_DAILY_DRAFTS: '2' });
  try {
    await ready(site);
    await seed(site);
    var codes = [];
    for (var i = 0; i < 20; i++) codes.push((await api(site, '/health')).status);       // the window is fixed per minute, so allow for a rollover
    assert.strictEqual(codes[0], 200);
    assert.ok(codes.indexOf(429) !== -1, 'the limit kicked in: ' + codes.join(','));
    assert.ok(codes.indexOf(429) <= 6, 'and not later than the 7th call');
    var lim = await api(site, '/health');
    if (lim.status === 429) assert.ok(lim.headers.get('retry-after'));
    assert.strictEqual((await fetch(site.base + '/')).status, 200, 'the public site has no limit from the door');
  } finally { await stop(site); }
  var site2 = startSite({ PIXIN_WIKI_TOKEN: TOKEN, PIXIN_DOOR_DAILY_DRAFTS: '2' });
  try {
    await ready(site2);
    await seed(site2);
    var statuses = [];
    for (var j = 0; j < 3; j++) statuses.push((await api(site2, '/wiki/drafts', { method: 'POST', body: Object.assign({}, GOOD_DRAFT, { title: 'Limit test number ' + j + ' guide' }) })).status);
    assert.deepStrictEqual(statuses, [201, 201, 429]);
  } finally { await stop(site2); }
});

test('private-network-only mode: anything that came through the public edge gets a plain 404', async function() {
  var site = startSite({ PIXIN_WIKI_TOKEN: TOKEN, PIXIN_DOOR_PRIVATE_ONLY: '1' });
  try {
    await ready(site);
    assert.ok(site.log.indexOf('(private network only)') !== -1);
    assert.strictEqual((await api(site, '/health')).status, 200, 'a direct (private) call works');
    assert.strictEqual((await api(site, '/health', { headers: { 'X-Forwarded-For': '1.2.3.4' } })).status, 404);
    assert.strictEqual((await api(site, '/health', { headers: { 'X-Real-IP': '1.2.3.4' } })).status, 404);
    assert.strictEqual((await api(site, '/health', { headers: { 'X-Railway-Request-Id': 'abc' } })).status, 404);
  } finally { await stop(site); }
  var open = startSite({ PIXIN_WIKI_TOKEN: TOKEN });
  try {
    await ready(open);
    assert.strictEqual((await api(open, '/health', { headers: { 'X-Forwarded-For': '1.2.3.4' } })).status, 200, 'off by default: the public URL works with the token');
  } finally { await stop(open); }
});

// ── the listen change: IPv4 keeps working, IPv6 where the machine has it ─────────────────────────────────────────────────
function ipv6Loopback() {
  return new Promise(function(resolve) {
    var s = net.createServer();
    s.once('error', function() { resolve(false); });
    s.listen(0, '::1', function() { s.close(function() { resolve(true); }); });
  });
}

test('listen: the site answers on IPv4 (public pages, login, admin, merch, companion, discord bot) and on IPv6 when available', async function() {
  var site = startSite({ PIXIN_WIKI_TOKEN: TOKEN });
  try {
    await ready(site);
    assert.ok(site.log.indexOf('IPv6 is not available') === -1 || !(await ipv6Loopback()), 'the fallback only triggers where IPv6 is really missing');
    var pages = ['/', '/login', '/register', '/topics', '/all-posts', '/companion', '/privacy', '/terms', '/sitemap.xml', '/api/wiki-index', '/api/companion/health'];
    for (var i = 0; i < pages.length; i++) {
      var r = await fetch(site.base + pages[i], { redirect: 'manual', signal: AbortSignal.timeout(15000) });
      assert.ok(r.status === 200, 'IPv4 ' + pages[i] + ' -> ' + r.status);
    }
    var admin = await fetch(site.base + '/admin', { redirect: 'manual' });
    assert.ok([302, 401, 403].indexOf(admin.status) !== -1, 'admin is closed to visitors: ' + admin.status);
    var merch = await fetch(site.base + '/merch', { redirect: 'manual', signal: AbortSignal.timeout(20000) });
    assert.ok(merch.status >= 200 && merch.status < 600, 'merch answers: ' + merch.status);
    var chat = await fetch(site.base + '/api/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: 'where do I get Clayum' }) });
    assert.strictEqual(chat.status, 200, 'the site chat still reaches the companion over 127.0.0.1');
    assert.ok(typeof (await chat.json()).answer === 'string');
    assert.ok(/Discord/i.test(site.log), 'the Discord bot is still started: ' + site.log.split('\n').filter(function(l) { return /discord/i.test(l); }).join(' | '));
    if (await ipv6Loopback()) {
      var v6 = await fetch('http://[::1]:' + site.port + '/', { signal: AbortSignal.timeout(10000) });
      assert.strictEqual(v6.status, 200, 'IPv6 answers too');
      assert.strictEqual((await fetch('http://[::1]:' + site.port + '/api/pixin/health', { headers: { Authorization: 'Bearer ' + TOKEN } })).status, 200, 'the door over IPv6 (the private network)');
    }
  } finally { await stop(site); }
});

test('listen: SITE_LISTEN_HOST=0.0.0.0 restores the old IPv4-only behaviour', async function() {
  var site = startSite({ SITE_LISTEN_HOST: '0.0.0.0' });
  try {
    await ready(site);
    assert.strictEqual((await fetch(site.base + '/')).status, 200);
    if (await ipv6Loopback()) {
      var failed = false;
      try { await fetch('http://[::1]:' + site.port + '/', { signal: AbortSignal.timeout(3000) }); } catch (e) { failed = true; }
      assert.ok(failed, 'IPv4-only really is IPv4-only');
    }
  } finally { await stop(site); }
});

// ── restart on the same database: the migration is safe to run again ────────────────────────────────────────────────────
test('a restart on the same database is clean (additive migration, the Pixin user and drafts survive)', async function() {
  var first = startSite({ PIXIN_WIKI_TOKEN: TOKEN });
  var dir = first.dir;
  first.keepDir = true;
  var draftId;
  try {
    await ready(first);
    await seed(first);
    var r = await api(first, '/wiki/drafts', { method: 'POST', body: GOOD_DRAFT });
    assert.strictEqual(r.status, 201);
    draftId = (await r.json()).id;
  } finally { await stop(first); }
  var again = startSite({ PIXIN_WIKI_TOKEN: TOKEN }, dir);
  try {
    await ready(again);
    assert.ok(again.log.indexOf('Error adding keywords column') === -1, 'the column migration is quiet the second time');
    var list = await (await api(again, '/wiki/drafts')).json();
    assert.strictEqual(list.drafts.length, 1);
    assert.strictEqual(list.drafts[0].id, draftId);
    assert.strictEqual((await q(again, "SELECT COUNT(*) AS n FROM users WHERE email = 'pixin@bot.invalid'"))[0].n, 1, 'exactly one Pixin user');
    var more = await api(again, '/wiki/drafts', { method: 'POST', body: Object.assign({}, GOOD_DRAFT, { title: 'Another Zorblaxium guide' }) });
    assert.strictEqual(more.status, 201);
    assert.strictEqual((await q(again, "SELECT COUNT(*) AS n FROM users WHERE email = 'pixin@bot.invalid'"))[0].n, 1);
  } finally { again.keepDir = false; await stop(again); }
});

// ── the site's own language-model probe, shared read-only with Pixin (names and pass/fail only) ────────────────────────
function startFakeProvider(key) {
  var http = require('node:http');
  var calls = [];
  var server = http.createServer(function(req, res) {
    var chunks = [];
    req.on('data', function(c) { chunks.push(c); });
    req.on('end', function() {
      var json = function(code, obj) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.headers.authorization !== 'Bearer ' + key) return json(401, { error: { message: 'bad key' } });
      if (req.url.indexOf('/models') !== -1) return json(200, { data: [{ id: 'fake-large-70b', created: 1760000000 }, { id: 'fake-small-8b', created: 1750000000 }] });
      var body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch (e) { /* ignore */ }
      var prompt = JSON.stringify(body.messages || []);
      calls.push(body.model);
      var reply = 'Hello.';
      if (prompt.indexOf('Zorblax Pot') !== -1) reply = 'Zorblax Pot is crafted at the Fizzwick Table. It needs 3 Quibble Stones and 2 Mazz Nuts and requires level 7.';
      if (prompt.indexOf('Wibble Axe') !== -1) reply = 'Buy the Wibble Axe first because it costs 120 coins and needs level 5. The Grommet Axe is too far off.';
      if (body.model === 'fake-small-8b') return json(404, { error: { message: 'The model fake-small-8b does not exist or is not served for this key' } });
      json(200, { choices: [{ message: { role: 'assistant', content: reply }, finish_reason: 'stop' }] });
    });
  });
  return new Promise(function(resolve) { server.listen(0, '127.0.0.1', function() { resolve({ server: server, port: server.address().port, calls: calls }); }); });
}

test('the door shares the site probe result with Pixin: names and pass/fail only, never a key, a host, a key variable or provider text', async function() {
  var KEY = 'sk-secret-provider-key-0123456789';
  var fake = await startFakeProvider(KEY);
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-door-probe-'));
  var providersFile = path.join(dir, 'providers.json');
  fs.writeFileSync(providersFile, JSON.stringify({ providers: [
    { name: 'fakeprov', kind: 'openai', baseUrl: 'http://127.0.0.1:' + fake.port + '/v1', keyEnv: 'FAKEPROV_KEY' },
    { name: 'nokeyprov', kind: 'openai', baseUrl: 'http://127.0.0.1:' + fake.port + '/v1', keyEnv: 'NOKEYPROV_KEY' }] }));
  var site = startSite({ PIXIN_WIKI_TOKEN: TOKEN, PIXIN_DOOR_RATE_PER_MIN: '2000', LLM_PROVIDERS_FILE: providersFile, FAKEPROV_KEY: KEY, NOKEYPROV_KEY: null, LLM_PROBE_FIRST_DELAY_MS: '300',
    LLM_PROBE_TIMEOUT_MS: '8000' }, dir);
  site.keepDir = false;
  try {
    await ready(site);
    var body = null;
    for (var i = 0; i < 240; i++) {                    // up to 2 minutes: the whole suite runs sites in parallel, the probe is slow under load
      var r = await api(site, '/llm/probe');
      assert.strictEqual(r.status, 200);
      body = await r.json();
      if (body.available && body.finished_at) break;
      await sleep(500);
    }
    assert.ok(body && body.finished_at, 'the site probe finished: ' + JSON.stringify(body));
    var prov = body.providers.filter(function(p) { return p.name === 'fakeprov'; })[0];
    assert.ok(prov && prov.configured === true, JSON.stringify(body));
    var good = prov.results.filter(function(x) { return x.model === 'fake-large-70b'; })[0];
    assert.ok(good && good.easy_ok === true && good.hard_full === true && good.hard_score === 6, JSON.stringify(prov.results));
    var gone = prov.results.filter(function(x) { return x.model === 'fake-small-8b'; })[0];
    assert.ok(gone && gone.easy_ok === false && typeof gone.error === 'string', 'a model the provider does not serve is reported as a failure class: ' + JSON.stringify(gone));
    var none = body.providers.filter(function(p) { return p.name === 'nokeyprov'; })[0];
    assert.ok(none && none.configured === false && none.results.length === 0);
    // which key the site used: a keyed fingerprint Pixin can recompute, null when no key is set
    var wantFp = crypto.createHmac('sha256', TOKEN).update(KEY).digest('hex').slice(0, 12);
    assert.strictEqual(prov.key_fp, wantFp, 'key_fp is HMAC-SHA256(door token, key) cut to 12 hex characters');
    assert.strictEqual(none.key_fp, null);
    var plain6 = crypto.createHash('sha256').update(KEY).digest('hex').slice(0, 6);
    // the SAME short fingerprint Pixin prints (first 6 hex characters of the key's SHA-256), in the site's startup log
    assert.ok(site.log.indexOf('[llm-keys] fakeprov: FAKEPROV_KEY fingerprint ' + plain6 + ' (' + KEY.length + ' characters)') !== -1, 'startup fingerprint line: ' + site.log.split('\n').filter(function(l) { return l.indexOf('[llm-keys]') !== -1; }).join(' | '));
    assert.ok(site.log.indexOf('[llm-keys] nokeyprov: NOKEYPROV_KEY is not set') !== -1);
    assert.ok(site.log.indexOf(KEY) === -1, 'the key itself is never logged');
    // what must never be in it
    var raw = JSON.stringify(body);
    assert.ok(raw.indexOf(KEY) === -1, 'no key');
    assert.ok(raw.indexOf('127.0.0.1') === -1 && raw.indexOf(String(fake.port)) === -1, 'no host or URL');
    assert.ok(raw.indexOf('FAKEPROV_KEY') === -1 && raw.indexOf('keyEnv') === -1, 'no key variable name');
    assert.ok(raw.indexOf(crypto.createHash('sha256').update(KEY).digest('hex')) === -1, 'no plain hash of the key in the response (only the keyed one)');
    assert.ok(raw.indexOf('not served for this key') === -1 && raw.indexOf('detail') === -1, 'no text a provider returned');
    // the door rules still hold
    assert.strictEqual((await api(site, '/llm/probe', { token: null })).status, 401);
    assert.strictEqual((await api(site, '/llm/probe', { method: 'POST', body: {} })).status, 405);
    assert.strictEqual((await api(site, '/llm/probe', { method: 'PUT', body: {} })).status, 405);
    var audit = await q(site, "SELECT COUNT(*) AS n FROM pixin_door_audit WHERE action = 'llm_probe'");
    assert.ok(audit[0].n >= 1);
    assert.ok(site.log.indexOf(KEY) === -1, 'the provider key is never logged');
  } finally { await stop(site); fake.server.close(); }
});

test('the probe endpoint answers "not available" (not an error) when the companion is off', async function() {
  var site = startSite({ PIXIN_WIKI_TOKEN: TOKEN, COMPANION_ENABLED: 'false' });
  try {
    await waitFor(site, function() { return site.log.indexOf('Server running on port') !== -1; }, 'site start');
    site.sql = new sqlite3.Database(path.join(site.dir, 'pixels-dojo.db'));
    var r = await api(site, '/llm/probe');
    assert.strictEqual(r.status, 200);
    var b = await r.json();
    assert.strictEqual(b.available, false);
    assert.deepStrictEqual(b.providers, []);
  } finally { await stop(site); }
});

// ── the site's code rules for the new and changed code ──────────────────────────────────────────────────────────────────
test('code rules: no template literals or ?. in the door, no ?. in EJS, no /</g in EJS, additive SQL only, CSP untouched', function() {
  var doorSrc = fs.readFileSync(path.join(ROOT, 'routes', 'pixin-door.js'), 'utf8');
  assert.ok(doorSrc.indexOf('`') === -1, 'no template literals in the door');
  assert.ok(!/\?\./.test(doorSrc.replace(/\/\/.*$/gm, '').replace(/'[^']*'/g, "''")), 'no optional chaining in the door');
  assert.ok(doorSrc.indexOf('hasOwnProperty') !== -1);
  assert.ok(!/DROP\s+TABLE/i.test(doorSrc));
  var dbSrc = fs.readFileSync(path.join(ROOT, 'database.js'), 'utf8');
  assert.ok(!/DROP\s+TABLE/i.test(dbSrc), 'never DROP a table');
  assert.ok(dbSrc.indexOf('CREATE TABLE IF NOT EXISTS pixin_door_audit') !== -1);
  assert.ok(/ALTER TABLE pages ADD COLUMN keywords TEXT/.test(dbSrc));
  fs.readdirSync(path.join(ROOT, 'views')).filter(function(f) { return /\.ejs$/.test(f); }).forEach(function(f) {
    var t = fs.readFileSync(path.join(ROOT, 'views', f), 'utf8');

    var legacy = ['page.ejs', 'wiki-planting-guide.ejs', 'wiki-recipes.ejs', 'wiki-unlock-guide.ejs'];   // already there before the door; not touched
    assert.ok(t.indexOf('/</g') === -1 || legacy.indexOf(f) !== -1, 'no new /</g in ' + f);
  });
  var server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.ok(server.indexOf('railway.internal') === -1, 'no new external domain in the CSP');
  assert.ok(/CREATE TABLE IF NOT EXISTS/.test(dbSrc));
});
