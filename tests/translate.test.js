// tests/translate.test.js — POST /api/translate cache, batching, fallback, and input checks.
// Also checks the header dropdown replaced the old Google Translate outbound link.

var test = require('node:test');
var assert = require('node:assert');
var http = require('node:http');
var spawn = require('node:child_process').spawn;
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');
var sqlite3 = require('sqlite3');

var ROOT = path.resolve(__dirname, '..');
var translate = require(path.join(ROOT, 'routes', 'translate.js'));
var T = translate._test;
var PORT = 27200 + Math.floor(Math.random() * 80);

function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

test('validateBody: allowed languages pass; bad lang, empty, oversized and non-array texts fail', function() {
  assert.ok(T.validateBody({ lang: 'es', texts: ['Home', 'Dojo Picks'] }).value);
  assert.ok(T.validateBody({ lang: 'EN', texts: ['Home'] }).value.lang === 'en');
  assert.ok(T.validateBody({ lang: 'de', texts: ['Home'] }).errors);
  assert.ok(T.validateBody({ lang: 'es', texts: [] }).errors);
  assert.ok(T.validateBody({ lang: 'es', texts: 'Home' }).errors);
  assert.ok(T.validateBody({ lang: 'es', texts: [1] }).errors);
  assert.ok(T.validateBody({ lang: 'es', texts: ['x'.repeat(501)] }).errors);
  var many = [];
  for (var i = 0; i < 81; i++) many.push('t' + i);
  assert.ok(T.validateBody({ lang: 'es', texts: many }).errors);
  assert.ok(T.validateBody(null).errors);
  assert.ok(T.allowedLang('ja') && !T.allowedLang('xx'));
  assert.strictEqual(T.parseJsonArray('["Hola","Mundo"]', 2)[0], 'Hola');
  assert.strictEqual(T.parseJsonArray('nope', 1), null);
});

test('header and CSS: in-page dropdown is present, Google outbound link and leftover widget CSS are gone', function() {
  var header = fs.readFileSync(path.join(ROOT, 'views', 'partials', 'header.ejs'), 'utf8');
  assert.ok(header.indexOf('id="translate-lang"') !== -1);
  assert.ok(header.indexOf('Filipino (Tagalog)') !== -1);
  assert.ok(header.indexOf('Bahasa Indonesia') !== -1);
  assert.ok(header.indexOf('/js/translate.js') !== -1);
  assert.ok(header.indexOf('translate.google.com') === -1);
  assert.ok(header.indexOf('translate-link') === -1);
  var css = fs.readFileSync(path.join(ROOT, 'public', 'css', 'style.css'), 'utf8');
  assert.ok(css.indexOf('#google_translate_element') === -1);
  assert.ok(css.indexOf('.goog-te-gadget-simple') === -1);
  assert.ok(css.indexOf('.translate-select') !== -1);
  var js = fs.readFileSync(path.join(ROOT, 'public', 'js', 'translate.js'), 'utf8');
  assert.ok(js.indexOf('/api/translate') !== -1);
  assert.ok(js.indexOf('localStorage') !== -1);
  assert.ok(js.indexOf('data-no-translate') !== -1);
  assert.ok(js.indexOf('AbortController') !== -1);
  assert.ok(js.indexOf('BATCH_SIZE = 25') !== -1);
  assert.ok(js.indexOf('sel.disabled = !!on') === -1);
  var route = fs.readFileSync(path.join(ROOT, 'routes', 'translate.js'), 'utf8');
  assert.ok(route.indexOf("tier: 'fast'") === -1);
  assert.ok(route.indexOf('TRANSLATE_TIER') !== -1);
  assert.ok(route.indexOf('`') === -1, 'route file must not use template literals');
  assert.ok(route.indexOf('?.') === -1, 'route file must not use optional chaining');
});

function startFakeTranslator() {
  var calls = [];
  var server = http.createServer(function(req, res) {
    var chunks = [];
    req.on('data', function(c) { chunks.push(c); });
    req.on('end', function() {
      var body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch (e) { body = {}; }
      var prompt = '';
      if (body.messages && body.messages[0] && typeof body.messages[0].content === 'string') prompt = body.messages[0].content;
      calls.push(prompt);
      var texts = [];
      var at = prompt.indexOf('TEXTS:');
      if (at !== -1) {
        try { texts = JSON.parse(prompt.slice(at + 6)); } catch (e) { texts = []; }
      }
      var translated = texts.map(function(t) { return 'ES:' + t; });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: JSON.stringify(translated) } }] }));
    });
  });
  return new Promise(function(resolve) {
    server.listen(0, '127.0.0.1', function() {
      resolve({ server: server, port: server.address().port, calls: calls });
    });
  });
}

function startSite(extraEnv) {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-translate-test-'));
  var env = {
    PATH: process.env.PATH, HOME: process.env.HOME || dir, PORT: String(PORT), NODE_ENV: 'development',
    SESSION_SECRET: 'test-session-secret', COMPANION_ENABLED: 'false',
    NEWS_FEED_URL: 'http://127.0.0.1:9/feed', DATABASE_PATH: path.join(dir, 'pixels-assistant.db')
  };
  Object.keys(extraEnv || {}).forEach(function(k) {
    if (extraEnv[k] === null) delete env[k]; else env[k] = extraEnv[k];
  });
  var site = { dir: dir, port: PORT, log: '', exited: null, base: 'http://127.0.0.1:' + PORT };
  site.child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: dir, env: env });
  site.child.stdout.on('data', function(d) { site.log += d.toString(); });
  site.child.stderr.on('data', function(d) { site.log += d.toString(); });
  site.child.on('exit', function(code) { site.exited = code === null ? 'signal' : code; });
  return site;
}

async function ready(site) {
  var deadline = Date.now() + 30000;
  while (site.log.indexOf('Server running on port') === -1) {
    if (site.exited !== null) throw new Error('site exited\n' + site.log);
    if (Date.now() > deadline) throw new Error('timeout\n' + site.log);
    await sleep(100);
  }
  site.sql = new sqlite3.Database(path.join(site.dir, 'pixels-dojo.db'));
  for (var i = 0; i < 80; i++) {
    var rows = await q(site, "SELECT name FROM sqlite_master WHERE name = 'page_translations'");
    if (rows.length) break;
    await sleep(100);
  }
}

async function stop(site) {
  if (site.sql) { try { site.sql.close(); } catch (e) { /* ignore */ } }
  if (site.exited === null) await new Promise(function(resolve) { site.child.on('exit', resolve); site.child.kill('SIGTERM'); });
  try { fs.rmSync(site.dir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
}

function q(site, sql, params) {
  return new Promise(function(resolve, reject) {
    site.sql.all(sql, params || [], function(err, rows) { if (err) reject(err); else resolve(rows); });
  });
}

function postTranslate(site, body) {
  return fetch(site.base + '/api/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

test('homepage renders the in-page Translate dropdown', async function() {
  var site = startSite();
  try {
    await ready(site);
    var html = await (await fetch(site.base + '/')).text();
    assert.ok(html.indexOf('id="translate-lang"') !== -1, 'dropdown is on the homepage');
    assert.ok(html.indexOf('Filipino (Tagalog)') !== -1);
    assert.ok(html.indexOf('translate.google.com/translate') === -1);
    assert.ok(html.indexOf('/js/translate.js') !== -1);
  } finally { await stop(site); }
});

test('invalid language and input are rejected; GET is not allowed', async function() {
  var site = startSite();
  try {
    await ready(site);
    var badLang = await postTranslate(site, { lang: 'de', texts: ['Home'] });
    assert.strictEqual(badLang.status, 400);
    var badTexts = await postTranslate(site, { lang: 'es', texts: 'Home' });
    assert.strictEqual(badTexts.status, 400);
    var empty = await postTranslate(site, { lang: 'es', texts: [] });
    assert.strictEqual(empty.status, 400);
    var get = await fetch(site.base + '/api/translate');
    assert.strictEqual(get.status, 405);
  } finally { await stop(site); }
});

test('no LLM provider: fallback returns the original English and does not break', async function() {
  var site = startSite({
    GROQ_API_KEY: null, NVIDIA_API_KEY: null, OPENROUTER_API_KEY: null, GEMINI_API_KEY: null,
    TRANSLATE_OPENAI_BASE: null, TRANSLATE_OPENAI_KEY: null
  });
  try {
    await ready(site);
    var r = await postTranslate(site, { lang: 'es', texts: ['Home', 'Dojo Picks'] });
    assert.strictEqual(r.status, 200);
    var j = await r.json();
    assert.strictEqual(j.ok, false);
    assert.strictEqual(j.fallback, true);
    assert.deepStrictEqual(j.translations, ['Home', 'Dojo Picks']);
  } finally { await stop(site); }
});

test('cache miss calls the provider once; the next identical request is a cache hit; batches keep order', async function() {
  var fake = await startFakeTranslator();
  var site = startSite({
    COMPANION_ENABLED: 'false',
    TRANSLATE_OPENAI_BASE: 'http://127.0.0.1:' + fake.port + '/v1',
    TRANSLATE_OPENAI_KEY: 'test-translate-key',
    TRANSLATE_OPENAI_MODEL: 'translate-test',
    GROQ_API_KEY: null, NVIDIA_API_KEY: null, OPENROUTER_API_KEY: null, GEMINI_API_KEY: null
  });
  try {
    await ready(site);
    var first = await postTranslate(site, { lang: 'es', texts: ['Home', 'Dojo Picks', 'Home'] });
    assert.strictEqual(first.status, 200);
    var a = await first.json();
    assert.strictEqual(a.ok, true);
    assert.deepStrictEqual(a.translations, ['ES:Home', 'ES:Dojo Picks', 'ES:Home']);
    assert.strictEqual(fake.calls.length, 1, 'one provider call for the unique miss batch');
    assert.ok(fake.calls[0].indexOf('Pixels Dojo') !== -1, 'prompt asks to keep game names');

    var second = await postTranslate(site, { lang: 'es', texts: ['Dojo Picks', 'Home'] });
    var b = await second.json();
    assert.strictEqual(b.ok, true);
    assert.deepStrictEqual(b.translations, ['ES:Dojo Picks', 'ES:Home']);
    assert.strictEqual(fake.calls.length, 1, 'cache hit does not call the provider again');

    var cached = await q(site, 'SELECT hash, lang, translated_text FROM page_translations WHERE lang = ?', ['es']);
    assert.ok(cached.length >= 2);

    var mixed = await postTranslate(site, { lang: 'es', texts: ['Home', 'Companion'] });
    var c = await mixed.json();
    assert.deepStrictEqual(c.translations, ['ES:Home', 'ES:Companion']);
    assert.strictEqual(fake.calls.length, 2, 'only the new chunk is sent');

    var english = await postTranslate(site, { lang: 'en', texts: ['Home'] });
    var d = await english.json();
    assert.strictEqual(d.ok, true);
    assert.deepStrictEqual(d.translations, ['Home']);
    assert.strictEqual(fake.calls.length, 2, 'English never calls the provider');
  } finally {
    await stop(site);
    fake.server.close();
  }
});

test('model selection skips allam-2-7b and other narrow tiny models; strong multilingual defaults are used', function() {
  assert.strictEqual(T.TRANSLATE_TIER, 'strong');
  assert.ok(T.isNarrowTranslateModel('groq/allam-2-7b'));
  assert.ok(T.isNarrowTranslateModel('allam-2-7b'));
  assert.ok(T.isNarrowTranslateModel('core42/jais-30b'));
  assert.ok(!T.isNarrowTranslateModel('llama-3.3-70b-versatile'));
  assert.ok(!T.isNarrowTranslateModel('qwen/qwen-2.5-72b-instruct:free'));
  assert.ok(!T.isNarrowTranslateModel('meta/llama-3.3-70b-instruct'));
  var providers = T.configuredProviders({
    GROQ_API_KEY: 'g', NVIDIA_API_KEY: 'n', OPENROUTER_API_KEY: 'o', GEMINI_API_KEY: 'gem'
  });
  var models = providers.map(function(p) { return p.model; });
  assert.ok(models.indexOf('llama-3.3-70b-versatile') !== -1);
  assert.ok(models.indexOf('meta/llama-3.3-70b-instruct') !== -1);
  assert.ok(models.indexOf('qwen/qwen-2.5-72b-instruct:free') !== -1);
  models.forEach(function(m) { assert.ok(!T.isNarrowTranslateModel(m), m + ' must be allowed'); });
  var banned = T.configuredProviders({ GROQ_API_KEY: 'g', TRANSLATE_GROQ_MODEL: 'allam-2-7b' });
  assert.strictEqual(banned.length, 0, 'an explicit allam override is still refused');
});

function openTranslateDb() {
  return new Promise(function(resolve, reject) {
    var db = new sqlite3.Database(':memory:');
    db.run(
      'CREATE TABLE page_translations (hash TEXT NOT NULL, lang TEXT NOT NULL, translated_text TEXT NOT NULL, ' +
      'updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (hash, lang))',
      function(err) { if (err) reject(err); else resolve(db); }
    );
  });
}

function startTranslateApp(db, extra) {
  extra = extra || {};
  var express = require('express');
  var app = express();
  var env = {
    TRANSLATE_RATE_PER_MIN: '1000',
    GROQ_API_KEY: '', NVIDIA_API_KEY: '', OPENROUTER_API_KEY: '', GEMINI_API_KEY: '',
    TRANSLATE_OPENAI_BASE: extra.TRANSLATE_OPENAI_BASE || '',
    TRANSLATE_OPENAI_KEY: extra.TRANSLATE_OPENAI_KEY || '',
    TRANSLATE_OPENAI_MODEL: extra.TRANSLATE_OPENAI_MODEL || 'translate-test'
  };
  app.use('/api/translate', translate.createTranslateRouter({ db: db, env: env, llm: extra.llm || null }));
  return new Promise(function(resolve) {
    var server = app.listen(0, '127.0.0.1', function() {
      resolve({ server: server, base: 'http://127.0.0.1:' + server.address().port });
    });
  });
}

function dbGet(db, sql, params) {
  return new Promise(function(resolve, reject) {
    db.get(sql, params || [], function(err, row) { if (err) reject(err); else resolve(row); });
  });
}

function dbRun(db, sql, params) {
  return new Promise(function(resolve, reject) {
    db.run(sql, params || [], function(err) { if (err) reject(err); else resolve(); });
  });
}

test('companion translation asks the strong tier and ignores a narrow allam-2-7b answer', async function() {
  var db = await openTranslateDb();
  var calls = [];
  var llm = {
    askLLM: function(prompt, opts) {
      calls.push({ prompt: prompt, opts: opts || {} });
      if (opts && opts.tier === 'fast') {
        return Promise.resolve({ text: '["Mga Tungkulin","Mga Tahanan","Bahay"]', model: 'groq/allam-2-7b', durationMs: 10 });
      }
      return Promise.resolve({ text: '["Mga Gabay","Mga Kaganapan","Tahanan"]', model: 'groq/allam-2-7b', durationMs: 10 });
    }
  };
  var app = await startTranslateApp(db, { llm: llm });
  try {
    var r = await fetch(app.base + '/api/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lang: 'tl', texts: ['Guides', 'Events', 'Home'] })
    });
    var j = await r.json();
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].opts.tier, 'strong', 'site translation must not use the fast tier');
    assert.strictEqual(j.fallback, true, 'narrow allam output is discarded');
    assert.deepStrictEqual(j.translations, ['Guides', 'Events', 'Home']);
  } finally {
    app.server.close();
    db.close();
  }
});

test('strong multilingual companion model is accepted for Tagalog', async function() {
  var db = await openTranslateDb();
  var calls = [];
  var llm = {
    askLLM: function(prompt, opts) {
      calls.push(opts || {});
      return Promise.resolve({
        text: '["Mga Gabay","Mga Kaganapan","Tahanan"]',
        model: 'groq/llama-3.3-70b-versatile',
        durationMs: 12
      });
    }
  };
  var app = await startTranslateApp(db, { llm: llm });
  try {
    var r = await fetch(app.base + '/api/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lang: 'tl', texts: ['Guides', 'Events', 'Home'] })
    });
    var j = await r.json();
    assert.strictEqual(calls[0].tier, 'strong');
    assert.strictEqual(j.ok, true);
    assert.deepStrictEqual(j.translations, ['Mga Gabay', 'Mga Kaganapan', 'Tahanan']);
  } finally {
    app.server.close();
    db.close();
  }
});

test('cache version v2 ignores old v1 gibberish rows and retranslates', async function() {
  var db = await openTranslateDb();
  var fake = await startFakeTranslator();
  await dbRun(db,
    'INSERT INTO page_translations (hash, lang, translated_text) VALUES (?, ?, ?)',
    [T.hashTextV1('Guides'), 'tl', 'Mga Tungkulin']
  );
  var old = await dbGet(db, 'SELECT translated_text FROM page_translations WHERE hash = ? AND lang = ?', [T.hashTextV1('Guides'), 'tl']);
  assert.strictEqual(old.translated_text, 'Mga Tungkulin');
  assert.notStrictEqual(T.hashText('Guides'), T.hashTextV1('Guides'));
  assert.ok(T.CACHE_PREFIX === 'v2:');

  var llm = {
    askLLM: function() {
      return Promise.resolve({ text: '["Mga Gabay"]', model: 'groq/llama-3.3-70b-versatile', durationMs: 8 });
    }
  };
  var app = await startTranslateApp(db, {
    llm: llm,
    TRANSLATE_OPENAI_BASE: 'http://127.0.0.1:' + fake.port + '/v1',
    TRANSLATE_OPENAI_KEY: 'test-translate-key'
  });
  try {
    var r = await fetch(app.base + '/api/translate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lang: 'tl', texts: ['Guides'] })
    });
    var j = await r.json();
    assert.strictEqual(j.ok, true);
    assert.deepStrictEqual(j.translations, ['Mga Gabay']);
    assert.notDeepStrictEqual(j.translations, ['Mga Tungkulin']);
    var fresh = await dbGet(db, 'SELECT translated_text FROM page_translations WHERE hash = ? AND lang = ?', [T.hashText('Guides'), 'tl']);
    assert.ok(fresh && fresh.translated_text === 'Mga Gabay');
  } finally {
    app.server.close();
    fake.server.close();
    db.close();
  }
});
