// tests/youtube.test.js — YouTube videos on wiki pages: stored as just the video ID, rendered as a lazy 16:9 youtube-nocookie embed,
// allowed by the CSP (that host only), offered to the wiki door as a "youtube" block, and described to Google as a VideoObject.

var test = require('node:test');
var assert = require('node:assert');
var http = require('node:http');
var vm = require('node:vm');
var spawn = require('node:child_process').spawn;
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');

var ROOT = path.resolve(__dirname, '..');
var sqlite3 = require(path.join(ROOT, 'node_modules', 'sqlite3'));
var yt = require(path.join(ROOT, 'routes', 'youtube.js'));
var door = require(path.join(ROOT, 'routes', 'pixin-door.js'));
var PORT = 25100 + Math.floor(Math.random() * 90);
var TOKEN = 'youtube-test-door-token-0123456789abcdef01';
var ID = 'dQw4w9WgXcQ';
function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

// ── the link parser: the server's and the admin editor's must agree ─────────────────────────────
var GOOD = [
  'https://www.youtube.com/watch?v=' + ID, 'http://youtube.com/watch?v=' + ID + '&t=42s&list=PL123', 'https://m.youtube.com/watch?v=' + ID,
  'https://youtu.be/' + ID, 'https://youtu.be/' + ID + '?si=abc', 'youtu.be/' + ID, 'www.youtube.com/watch?v=' + ID,
  'https://www.youtube.com/shorts/' + ID, 'https://youtube.com/shorts/' + ID + '?feature=share',
  'https://www.youtube.com/live/' + ID + '?feature=share', 'https://www.youtube.com/embed/' + ID, 'https://www.youtube-nocookie.com/embed/' + ID, '  https://youtu.be/' + ID + '  '
];
var BAD = [
  '', '   ', ID, 'hello', 'https://evil.example/watch?v=' + ID, 'https://youtube.com.evil.example/watch?v=' + ID, 'https://notyoutube.com/watch?v=' + ID,
  'https://evil.example/https://youtu.be/' + ID, 'javascript:alert(1)', 'data:text/html,<script>alert(1)</script>', 'ftp://youtu.be/' + ID,
  'https://www.youtube.com/watch?v=short', 'https://www.youtube.com/watch?v=' + ID + 'X', 'https://www.youtube.com/watch', 'https://www.youtube.com/channel/UC1234567890123456789012',
  'https://www.youtube.com/shorts/', 'https://vimeo.com/123456789', 'https://www.youtube.com/watch?v=%3Cscript%3E123', 'https://youtu.be/' + ID.slice(0, 10) + '<', null, undefined
];

function clientParser() {
  var html = fs.readFileSync(path.join(ROOT, 'views', 'admin.ejs'), 'utf8');
  var a = html.indexOf('// YOUTUBE-LINK-PARSER-START');
  var b = html.indexOf('// YOUTUBE-LINK-PARSER-END');
  assert.ok(a > 0 && b > a, 'the parser markers are in admin.ejs');
  var ctx = { URL: URL };
  vm.createContext(ctx);
  vm.runInContext(html.slice(a, b), ctx);
  return ctx.youtubeIdFromLink;
}

test('link parser: only YouTube links give an ID, on the server and in the admin editor', function() {
  var client = clientParser();
  GOOD.forEach(function(l) {
    assert.strictEqual(yt.parseLink(l), ID, 'server: ' + l);
    assert.strictEqual(client(l), ID, 'editor: ' + l);
  });
  BAD.forEach(function(l) {
    assert.strictEqual(yt.parseLink(l), null, 'server: ' + l);
    assert.strictEqual(client(l), null, 'editor: ' + l);
  });
});

// ── render ────────────────────────────────────────────────────────
test('render: a video line becomes a lazy 16:9 youtube-nocookie embed with a title; a caption goes under it', function() {
  var html = yt.render('<p>Intro</p><p>[[youtube:' + ID + '|The &amp; farm tour]]</p><p>After</p>');
  assert.ok(html.indexOf('<p>Intro</p>') === 0 && html.indexOf('<p>After</p>') !== -1);
  assert.ok(html.indexOf('src="https://www.youtube-nocookie.com/embed/' + ID + '"') !== -1);
  assert.ok(html.indexOf('loading="lazy"') !== -1 && html.indexOf('padding-top:56.25%') !== -1 && html.indexOf('allowfullscreen') !== -1);
  assert.ok(html.indexOf('title="YouTube video: The   farm tour"') !== -1, html);
  assert.ok(html.indexOf('<figcaption') !== -1 && html.indexOf('The &amp; farm tour</figcaption>') !== -1);
  assert.strictEqual(html.indexOf('[[youtube'), -1);
  assert.strictEqual(html.indexOf('<p><figure'), -1);                                                // the wrapping paragraph is gone
  var plain = yt.render('<p>[[youtube:' + ID + ']]</p>');
  assert.ok(plain.indexOf('title="YouTube video player"') !== -1 && plain.indexOf('<figcaption') === -1);
});

test('render: nothing but a valid ID becomes an embed; markup in a caption cannot get through; other content is untouched', function() {
  var cases = ['<p>[[youtube:short]]</p>', '<p>[[youtube:' + ID + 'X]]</p>', '<p>[[youtube:' + ID + '|<img src=x onerror=alert(1)>]]</p>', '<p>[[youtube:"><script>alert(1)</script>]]</p>', '<p>[[youtube:../../etc/passwd]]</p>'];
  cases.forEach(function(c) {
    assert.strictEqual(yt.render(c), c, c);                                                           // left exactly as the plain text it is
    assert.strictEqual(yt.videosIn(c).length, 0);
  });
  assert.strictEqual(yt.render('<p>no video here</p>'), '<p>no video here</p>');
  assert.strictEqual(yt.render(null), null);
  assert.strictEqual(yt.render('[]'), '[]');
  var two = yt.render('<p>[[youtube:' + ID + ']]</p><p>[[youtube:abcdefghijk|Two]]</p>');
  assert.strictEqual((two.match(/<iframe/g) || []).length, 2);
  assert.deepStrictEqual(yt.videosIn('<p>[[youtube:' + ID + ']]</p><p>[[youtube:abcdefghijk|Two]]</p>'), [{ id: ID, caption: '' }, { id: 'abcdefghijk', caption: 'Two' }]);
});

test('structured data: a VideoObject that cannot break out of its script tag', function() {
  var ld = yt.videoLd({ title: 'Farming </script><script>alert(1)', summary: 'A & B', created_at: '2026-11-16 10:00:00' }, { id: ID, caption: '' });
  assert.strictEqual(ld.indexOf('<'), -1);
  var j = JSON.parse(ld);
  assert.strictEqual(j['@type'], 'VideoObject');
  assert.strictEqual(j.embedUrl, 'https://www.youtube.com/embed/' + ID);
  assert.strictEqual(j.thumbnailUrl[0], 'https://i.ytimg.com/vi/' + ID + '/hqdefault.jpg');
  assert.strictEqual(j.uploadDate, '2026-11-16T10:00:00.000Z');
  assert.ok(j.name.indexOf('Farming') === 0);
});

// ── the door's youtube block ─────────────────────────────────
test('door: a youtube block takes the video ID only', function() {
  function build(block) { var e = []; var out = door._test.buildBody([{ type: 'h2', text: 'Videos' }, block], [], e); return { errors: e.join(' | '), html: out.html }; }
  var ok = build({ type: 'youtube', id: ID, caption: 'Farm tour' });
  assert.strictEqual(ok.errors, '');
  assert.ok(ok.html.indexOf('<p>[[youtube:' + ID + '|Farm tour]]</p>') !== -1);
  assert.strictEqual(build({ type: 'youtube', id: ID }).errors, '');
  assert.match(build({ type: 'youtube', id: 'https://youtu.be/' + ID }).errors, /11-character/);
  assert.match(build({ type: 'youtube', id: 'short' }).errors, /11-character/);
  assert.match(build({ type: 'youtube' }).errors, /11-character/);
  assert.match(build({ type: 'youtube', id: ID, caption: 'a [b] c' }).errors, /cannot contain/);
  assert.match(build({ type: 'youtube', id: ID, caption: '<b>x</b>' }).errors, /cannot contain/);
  assert.match(build({ type: 'youtube', id: ID, html: '<iframe>' }).errors, /^$/);                      // an extra field is ignored, never stored
  var e = [];
  door._test.buildBody([{ type: 'h2', text: 'Videos' }, { type: 'youtube', id: ID }, { type: 'youtube', id: ID }, { type: 'youtube', id: ID }, { type: 'youtube', id: ID }], [], e);
  assert.ok(e.join(' ').indexOf('at most 3 videos') !== -1);
});

// ── a real server ─────────────────────────────────────────────
var srv = { child: null, dir: null, log: '', exited: null };
async function startServer() {
  srv.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-youtube-test-'));
  srv.child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: srv.dir,
    env: { PATH: process.env.PATH, HOME: process.env.HOME || srv.dir, PORT: String(PORT), NEWS_FEED_URL: 'http://127.0.0.1:9/feed', PIXIN_WIKI_TOKEN: TOKEN, PIXIN_PAGE_IMAGES_DIR: path.join(srv.dir, 'imgs') }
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
  await sleep(1500);
}
async function stopServer() {
  if (srv.child && srv.exited === null) await new Promise(function(resolve) { srv.child.on('exit', resolve); srv.child.kill('SIGTERM'); });
  try { fs.rmSync(srv.dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}
function dbRun(sql, params) {
  return new Promise(function(resolve, reject) {
    var d = new sqlite3.Database(path.join(srv.dir, 'pixels-dojo.db'));
    d.run(sql, params || [], function(err) { d.close(); if (err) reject(err); else resolve(); });
  });
}
function dbGet(sql, params) {
  return new Promise(function(resolve, reject) {
    var d = new sqlite3.Database(path.join(srv.dir, 'pixels-dojo.db'));
    d.get(sql, params || [], function(err, row) { d.close(); if (err) reject(err); else resolve(row); });
  });
}
function get(p, headers) {
  return new Promise(function(resolve, reject) {
    http.get({ host: '127.0.0.1', port: PORT, path: p, headers: headers || {} }, function(res) {
      var chunks = [];
      res.on('data', function(c) { chunks.push(c); });
      res.on('end', function() { resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }); });
    }).on('error', reject);
  });
}
function doorPost(p, obj) {
  var body = Buffer.from(JSON.stringify(obj));
  return new Promise(function(resolve, reject) {
    var r = http.request({ host: '127.0.0.1', port: PORT, path: '/api/pixin' + p, method: 'POST',
      headers: { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json', 'Content-Length': body.length } }, function(res) {
      var chunks = [];
      res.on('data', function(c) { chunks.push(c); });
      res.on('end', function() { resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString() || '{}') }); });
    });
    r.on('error', reject);
    r.end(body);
  });
}
function addPage(slug, title, content, status) {
  return dbRun("INSERT INTO pages (slug, title, content, category, difficulty, summary, author_id, status, created_at, updated_at) VALUES (?, ?, ?, 'Farming', 'Beginner', 'A page about farming in Pixels for the test.', 1, ?, '2026-11-16 10:00:00', '2026-11-16 10:00:00')", [slug, title, content, status || 'published']);
}

test('set up: a server with a page that has a video, one without, and one with a broken line', async function() {
  await startServer();
  await addPage('with-video', 'Farm tour page', '<h2>Tour</h2><p>Watch the tour.</p><p>[[youtube:' + ID + '|The farm tour]]</p><p>That was it.</p>');
  await addPage('no-video', 'Plain page', '<h2>Plain</h2><p>No video here at all, only text about farming in the game.</p>');
  await addPage('broken-line', 'Broken line page', '<h2>Broken</h2><p>[[youtube:nope]]</p>');
});

test('the page view: embed, caption, structured data; other pages unchanged; the CSP allows youtube-nocookie and what was allowed before', async function() {
  var r = await get('/pages/with-video');
  assert.strictEqual(r.status, 200);
  assert.ok(r.body.indexOf('<iframe src="https://www.youtube-nocookie.com/embed/' + ID + '"') !== -1);
  assert.ok(r.body.indexOf('loading="lazy"') !== -1 && r.body.indexOf('title="YouTube video: The farm tour"') !== -1);
  assert.ok(r.body.indexOf('The farm tour</figcaption>') !== -1);
  assert.strictEqual(r.body.indexOf('[[youtube'), -1);
  var lds = r.body.match(/<script type="application\/ld\+json">[^<]*<\/script>/g) || [];
  assert.strictEqual(lds.length, 2);                                                                   // the Article one and one VideoObject
  var video = JSON.parse(lds.filter(function(l) { return l.indexOf('VideoObject') !== -1; })[0].replace(/<\/?script[^>]*>/g, ''));
  assert.strictEqual(video.embedUrl, 'https://www.youtube.com/embed/' + ID);
  assert.strictEqual(video.uploadDate, '2026-11-16T10:00:00.000Z');
  var csp = r.headers['content-security-policy'];
  var frame = csp.split(';').map(function(d) { return d.trim(); }).filter(function(d) { return d.indexOf('frame-src') === 0; })[0];
  assert.ok(frame.indexOf('https://www.youtube-nocookie.com') !== -1, frame);
  ['\'self\'', 'https://platform.twitter.com', 'https://embed.hel.io', 'https://translate.google.com'].forEach(function(h) { assert.ok(frame.indexOf(h) !== -1, 'still allowed: ' + h); });
  assert.strictEqual(frame.indexOf('https://www.youtube.com'), -1);                                       // only the nocookie host
  var plain = await get('/pages/no-video');
  assert.strictEqual(plain.status, 200);
  assert.strictEqual(plain.body.indexOf('<iframe'), -1);
  assert.strictEqual((plain.body.match(/application\/ld\+json/g) || []).length, 1);
  var broken = await get('/pages/broken-line');
  assert.ok(broken.body.indexOf('[[youtube:nope]]') !== -1 && broken.body.indexOf('youtube-nocookie') === -1);
});

test('door: a draft with a youtube block is a draft, the page shows the embed to an admin, a bad ID is refused', async function() {
  var draft = { title: 'A draft with a video', summary: 'How the owner farms in Pixels, with a video of the farm tour.', category: 'Farming', difficulty: 'Intermediate', keywords: ['farming'],
    blocks: [{ type: 'tldr', text: 'Plant every slot.' }, { type: 'h2', text: 'The tour' }, { type: 'youtube', id: ID, caption: 'The farm tour' },
      { type: 'p', text: 'Plant every slot of the farm, water the crops every day and sell what you do not need. This is how the owner farms in Pixels, and the video above shows the layout.' }] };
  var r = await doorPost('/wiki/drafts', draft);
  assert.strictEqual(r.status, 201, JSON.stringify(r.json));
  var row = await dbGet('SELECT status, content FROM pages WHERE id = ?', [r.json.id]);
  assert.strictEqual(row.status, 'draft');
  assert.ok(row.content.indexOf('<p>[[youtube:' + ID + '|The farm tour]]</p>') !== -1, row.content);
  assert.strictEqual(row.content.indexOf('<iframe'), -1);                                              // only the ID is stored, never HTML
  var bad = await doorPost('/wiki/drafts', Object.assign({}, draft, { title: 'Bad id draft here', blocks: [{ type: 'h2', text: 'The tour' }, { type: 'youtube', id: 'https://youtu.be/' + ID }] }));
  assert.strictEqual(bad.status, 400);
});

test('tear down', async function() { await stopServer(); });
