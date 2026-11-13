// tests/news.test.js — Pixels News page (/news).

var test = require('node:test');
var assert = require('node:assert');
var http = require('node:http');
var spawn = require('node:child_process').spawn;
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');

var ROOT = path.resolve(__dirname, '..');
var news = require(path.join(ROOT, 'routes', 'news.js'))._internal;
var nextPort = 22000 + Math.floor(Math.random() * 500); // below the OS ephemeral range (32768+), own range per test file

var LONG_HTML = '<p>Big <b>QOL</b> update &amp; more! ' + new Array(60).join('Lots of new things to try. ') + '</p>';
var FEED_XML =
  '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>' +
  '<title><![CDATA[The Pixels Post]]></title>' +
  '<item><title><![CDATA[MASSIVE QOL UPDATE 🎉]]></title><link>https://pixelspost.substack.com/p/massive-qol-update</link>' +
  '<pubDate>Tue, 27 Oct 2026 22:54:10 GMT</pubDate><description><![CDATA[' + LONG_HTML + ']]></description>' +
  '<content:encoded><![CDATA[<p>FULL BODY SHOULD NEVER BE COPIED</p>]]></content:encoded></item>' +
  '<item><title><![CDATA[Feed the Deep]]></title><link>https://pixelspost.substack.com/p/feed-the-deep</link>' +
  '<pubDate>Fri, 23 Oct 2026 19:26:04 GMT</pubDate><description><![CDATA[]]></description>' +
  '<content:encoded><![CDATA[<h2>New event</h2><p>Feed the <i>Deep</i> starts now.</p>]]></content:encoded></item>' +
  '<item><title><![CDATA[Bad link]]></title><link>javascript:alert(1)</link><pubDate>x</pubDate></item>' +
  '</channel></rss>';

test('parseFeed: plain-text excerpts, max 200 chars, no full content, unsafe links dropped', function() {
  var posts = news.parseFeed(FEED_XML);
  assert.strictEqual(posts.length, 2, 'javascript: link dropped');
  assert.strictEqual(posts[0].title, 'MASSIVE QOL UPDATE 🎉');
  assert.strictEqual(posts[0].date, '27 Oct 2026');
  assert.ok(posts[0].excerpt.length <= 200, 'excerpt length ' + posts[0].excerpt.length);
  assert.ok(posts[0].excerpt.indexOf('<') === -1, 'HTML stripped');
  assert.ok(posts[0].excerpt.indexOf('Big QOL update & more!') === 0, posts[0].excerpt);
  assert.ok(posts[0].excerpt.indexOf('FULL BODY') === -1, 'uses subtitle, not full body');
  assert.strictEqual(posts[1].excerpt, 'New event Feed the Deep starts now.', 'falls back to body start when no subtitle');
});

function startServer(extraEnv) {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-news-test-'));
  var port = nextPort++;
  var env = { PATH: process.env.PATH, HOME: process.env.HOME || dir, PORT: String(port) };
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
  }).then(function() { try { fs.rmSync(srv.dir, { recursive: true, force: true }); } catch (e) { /* ignore */ } });
}
function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }
async function waitForHttp(srv) {
  var deadline = Date.now() + 30000;
  while (srv.log.indexOf('Server running on port') === -1) {
    if (srv.exited !== null) throw new Error('server exited\n' + srv.log);
    if (Date.now() > deadline) throw new Error('timeout\n' + srv.log);
    await sleep(100);
  }
}
function get(srv, p) { return fetch('http://127.0.0.1:' + srv.port + p); }

test('/news: lists feed posts; cached for an hour; "News is taking a break" when the feed fails', async function() {
  var hits = 0;
  var feedServer = http.createServer(function(req, res) {
    hits++;
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.end(FEED_XML);
  });
  await new Promise(function(r) { feedServer.listen(0, '127.0.0.1', r); });
  var feedUrl = 'http://127.0.0.1:' + feedServer.address().port + '/feed';

  var srv = startServer({ NEWS_FEED_URL: feedUrl });
  try {
    await waitForHttp(srv);
    var html = await (await get(srv, '/news')).text();
    assert.ok(html.indexOf('MASSIVE QOL UPDATE') !== -1);
    assert.ok(html.indexOf('27 Oct 2026') !== -1);
    assert.ok(html.indexOf('href="/news">Pixels News</a>') !== -1, 'Pixels News in Wiki menu');
    assert.ok(html.indexOf('Read on The Pixels Post') !== -1);
    assert.ok(html.indexOf('href="https://pixelspost.substack.com/p/massive-qol-update"') !== -1);
    assert.ok(html.indexOf('FULL BODY SHOULD NEVER BE COPIED') === -1);
    await get(srv, '/news');
    assert.strictEqual(hits, 1, 'second request served from the 1-hour cache');
    assert.ok(srv.log.indexOf('[news] feed fetched: 2 posts') !== -1, 'fetch logged');
    assert.ok(srv.log.indexOf('[news] GET /news: served from cache') !== -1, 'cache hit logged');
  } finally { await stopServer(srv); feedServer.close(); }

  var down = startServer({ NEWS_FEED_URL: 'http://127.0.0.1:9/feed' });
  try {
    await waitForHttp(down);
    var r = await get(down, '/news');
    assert.strictEqual(r.status, 200);
    assert.ok((await r.text()).indexOf('News is taking a break') !== -1);
  } finally { await stopServer(down); }
});

// A feed that accepts the connection and never answers, and one that answers
// but drips data for ever, must both end in the fallback page within 10 s.
async function expectFallbackWithin10s(feedHandler, label) {
  var sockets = [];
  var feedServer = http.createServer(feedHandler);
  feedServer.on('connection', function(s) { sockets.push(s); });
  await new Promise(function(r) { feedServer.listen(0, '127.0.0.1', r); });
  var feedUrl = 'http://127.0.0.1:' + feedServer.address().port + '/feed';

  var srv = startServer({ NEWS_FEED_URL: feedUrl });
  try {
    await waitForHttp(srv);
    var started = Date.now();
    var r = await get(srv, '/news');
    var html = await r.text();
    var took = Date.now() - started;
    assert.strictEqual(r.status, 200, label);
    assert.ok(html.indexOf('News is taking a break') !== -1, label + ': fallback page shown');
    assert.ok(took < 10000, label + ': answered in ' + took + 'ms');
    assert.ok(/\[news\] feed fetch failed after \d+ms: timed out after 8s/.test(srv.log), label + ': timeout logged\n' + srv.log.slice(-600));
    assert.ok(srv.log.indexOf('[news] GET /news: fallback page') !== -1, label + ': request logged');

    // Straight after a failure the next visitor must not wait at all
    var again = Date.now();
    var r2 = await get(srv, '/news');
    assert.ok((await r2.text()).indexOf('News is taking a break') !== -1);
    assert.ok(Date.now() - again < 2000, label + ': second request is instant');
  } finally {
    await stopServer(srv);
    sockets.forEach(function(s) { try { s.destroy(); } catch (e) { /* ignore */ } });
    feedServer.close();
  }
}

test('/news: a feed that never answers still gives the fallback page within 10 seconds', async function() {
  await expectFallbackWithin10s(function(req, res) { /* never answer */ }, 'silent feed');
});

test('/news: a feed that drips data for ever still gives the fallback page within 10 seconds', async function() {
  await expectFallbackWithin10s(function(req, res) {
    res.writeHead(200, { 'Content-Type': 'application/xml' });
    res.write('<?xml version="1.0"?><rss><channel>');
    var t = setInterval(function() { try { res.write(' '); } catch (e) { clearInterval(t); } }, 300);
    req.on('close', function() { clearInterval(t); });
  }, 'dripping feed');
});
