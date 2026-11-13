// tests/rentals-removed.test.js — rentals are off the live site (Nov 2026).
// The rental code lives on the archive/rentals-2026-11 branch. The rental_*
// database tables are deliberately left in place and never dropped.

var test = require('node:test');
var assert = require('node:assert');
var spawn = require('node:child_process').spawn;
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');

var ROOT = path.resolve(__dirname, '..');
var PORT = 23000 + Math.floor(Math.random() * 500); // below the OS ephemeral range (32768+), own range per test file

function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }

test('rental files are gone and nothing in the site code points at /rental', function() {
  ['routes/rental.js', 'views/rental.ejs', 'views/rental-delegate.ejs', 'views/rental-demo.ejs',
   'views/partials/sandbox-banner.ejs'].forEach(function(f) {
    assert.ok(!fs.existsSync(path.join(ROOT, f)), f + ' should not exist');
  });
  var files = ['server.js', 'discord-bot.js'];
  ['views', 'views/partials', 'routes', 'public/js'].forEach(function(dir) {
    fs.readdirSync(path.join(ROOT, dir)).forEach(function(f) {
      if (/\.(ejs|js)$/.test(f)) files.push(dir + '/' + f);
    });
  });
  files.forEach(function(f) {
    var src = read(f);
    assert.ok(src.indexOf('/rental') === -1, f + ' still mentions /rental');
    assert.ok(src.indexOf('sandbox-banner') === -1, f + ' still mentions sandbox-banner');
  });
  assert.ok(read('server.js').toUpperCase().indexOf('DROP TABLE') === -1, 'server.js never drops tables');
});

test('profile keeps Overview + Wallets (wallet connect) and has no rental parts', function() {
  var src = read('views/profile.ejs');
  assert.ok(src.indexOf("switchTab('overview'") !== -1 && src.indexOf("switchTab('wallets'") !== -1);
  assert.ok(src.indexOf("linkWallet('ronin')") !== -1 && src.indexOf("linkWallet('metamask')") !== -1);
  assert.ok(src.indexOf("include('partials/footer')") !== -1, 'footer include restored');
  assert.ok(!/rent|earnings|termsModal|acceptTerms/i.test(src), 'no rental/terms code left');
  assert.ok(src.indexOf('?.') === -1, 'no optional chaining in EJS');
});

test('discord bot links to pixelsdojo.xyz, not a railway.app address', function() {
  var src = read('discord-bot.js');
  assert.ok(src.indexOf('railway.app') === -1);
  assert.ok(src.indexOf('https://www.pixelsdojo.xyz') !== -1);
});

test('live server: /rental is 404, pages have no rental links, default avatar is served', async function() {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-rentals-removed-'));
  var log = '';
  var exited = null;
  var child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: process.env.HOME || dir, PORT: String(PORT), NEWS_FEED_URL: 'http://127.0.0.1:9/feed' }
  });
  child.stdout.on('data', function(d) { log += d.toString(); });
  child.stderr.on('data', function(d) { log += d.toString(); });
  child.on('exit', function(code) { exited = code === null ? 'signal' : code; });
  var base = 'http://127.0.0.1:' + PORT;
  try {
    var deadline = Date.now() + 30000;
    while (log.indexOf('Server running on port') === -1) {
      if (exited !== null) throw new Error('server exited\n' + log);
      if (Date.now() > deadline) throw new Error('timeout\n' + log);
      await new Promise(function(r) { setTimeout(r, 100); });
    }
    var gone = ['/rental', '/rental/delegate', '/rental/api/listings', '/rental/api/stats'];
    for (var i = 0; i < gone.length; i++) {
      var r = await fetch(base + gone[i], { redirect: 'manual' });
      assert.strictEqual(r.status, 404, gone[i]);
    }
    var pages = ['/', '/login', '/merch', '/news', '/amas', '/tweets', '/companion'];
    for (var j = 0; j < pages.length; j++) {
      var p = await fetch(base + pages[j]);
      assert.strictEqual(p.status, 200, pages[j]);
      var html = await p.text();
      assert.ok(html.indexOf('href="/rental') === -1, pages[j] + ' has a rental link');
      assert.ok(html.indexOf('>Rentals<') === -1, pages[j] + ' shows Rentals in the menu');
    }
    var prof = await fetch(base + '/profile', { redirect: 'manual' });
    assert.strictEqual(prof.status, 302, '/profile still asks visitors to log in');
    var avatar = await fetch(base + '/images/default-avatar.png');
    assert.strictEqual(avatar.status, 200);
    assert.ok((avatar.headers.get('content-type') || '').indexOf('image/') === 0);
    assert.ok(log.indexOf('rental') === -1, 'no rental start-up work in the log');
  } finally {
    if (exited === null) {
      await new Promise(function(resolve) { child.on('exit', resolve); child.kill('SIGTERM'); });
    }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
});
