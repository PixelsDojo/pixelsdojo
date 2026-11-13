// tests/llm-brain.test.js — the language-model side of Pixin, tested against FAKE providers.
//
// A small fake server pretends to be four providers (three OpenAI-style, one Gemini-style)
// with invented model ids. Nothing here talks to a real provider, and no real model name
// appears anywhere in the code under test or in this file.

var test = require('node:test');
var assert = require('node:assert');
var http = require('node:http');
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');

var ROOT = path.resolve(__dirname, '..');
var KEYS = { FAKE_A_KEY: 'sk-fake-a-SECRET-1', FAKE_B_KEY: 'sk-fake-b-SECRET-2', FAKE_OR_KEY: 'sk-fake-or-SECRET-3', FAKE_G_KEY: 'sk-fake-g-SECRET-4' };
var DEBUG_KEY = 'dbg-test-key-9';

// ── environment must be set before the companion code is loaded ──
process.env.DATABASE_PATH = ':memory:';
process.env.PIXELS_SERVER = 'http://127.0.0.1:9';
process.env.LLM_PROBE_TIMEOUT_MS = '1500';
process.env.LLM_PROBE_MAX_PER_PROVIDER = '12';
process.env.DEBUG_KEY = DEBUG_KEY;
Object.keys(KEYS).forEach(function(k) { process.env[k] = KEYS[k]; });
['GROQ_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'NVIDIA_API_KEY', 'LLM_PROVIDER'].forEach(function(k) { delete process.env[k]; });

// capture everything the code logs, to prove no key ever reaches a log
var logged = [];
['log', 'warn', 'error'].forEach(function(level) {
  var orig = console[level];
  console[level] = function() { logged.push(Array.prototype.slice.call(arguments).join(' ')); orig.apply(console, arguments); };
});

// ── the fake providers ──
var fake = {
  calls: {},                 // chat calls per model
  behavior: {},              // model id -> 'good' | 'wrong' | 'empty' | 'slow' | 'limited' | 'invent' | 'refuse'
  latency: { 'alpha-fast': 40, 'zeta-good': 150, 'quick-b': 80, 'org/free-a:free': 100, 'gem-one': 120 },
  hangAll: false,            // chat requests are never answered
  limitedPrefix: {},         // '/fa' -> true: every chat call gets 429
  override: null,            // when set, every good model returns this behavior instead
  sockets: []
};

var MODELS = {
  '/fa': [
    { id: 'alpha-fast' }, { id: 'beta-wrong' }, { id: 'gamma-slow' }, { id: 'delta-empty' },
    { id: 'text-embed-1' }, { id: 'zeta-good' }, { id: 'eps-limited' }
  ],
  '/fb': [{ id: 'quick-b' }],
  '/or': [
    { id: 'org/free-a:free', pricing: { prompt: '0', completion: '0' }, architecture: { input_modalities: ['text'], output_modalities: ['text'] }, context_length: 32000 },
    { id: 'org/paid-b', pricing: { prompt: '0.001', completion: '0.002' }, context_length: 32000 },
    { id: 'org/sneaky:free', pricing: { prompt: '0.0001', completion: '0' }, context_length: 32000 },
    { id: 'org/free-c', pricing: { prompt: '0', completion: '0' }, context_length: 32000 }
  ]
};
var FAKE_BEHAVIOR = { 'beta-wrong': 'wrong', 'gamma-slow': 'slow', 'delta-empty': 'empty', 'eps-limited': 'limited' };
var PREFIX_KEY = { '/fa': KEYS.FAKE_A_KEY, '/fb': KEYS.FAKE_B_KEY, '/or': KEYS.FAKE_OR_KEY, '/fg': KEYS.FAKE_G_KEY };

function goodReply(prompt) {
  if (prompt.indexOf('Zorblax') !== -1) return 'Zorblax Pot is crafted at the Fizzwick Table and needs 3 Quibble Stones and 2 Mazz Nuts. It requires level 7.';
  if (prompt.indexOf('Wibble Axe') !== -1) return 'Buy the Wibble Axe first: it costs 120 coins and needs level 5, which suits new players, while the Grommet Axe needs level 12.';
  var i = prompt.indexOf('Knowledge base:\n');
  if (i === -1) return 'ok.';
  var facts = prompt.slice(i + 16).split('\n---')[0];
  var body = facts.split('\n').slice(1).join(' ').replace(/\s+/g, ' ').trim();
  return body.split(/(?<=[.!?])\s+/)[0] || 'ok.';
}

function replyFor(model, prompt) {
  var b = fake.override || FAKE_BEHAVIOR[model] || fake.behavior[model] || 'good';
  if (b === 'wrong') return prompt.indexOf('Zorblax') !== -1 ? 'Zorblax Pot is crafted at the Fizzwick Table, needs 3 Quibble Stones and 2 Mazz Nuts, and requires level 9.' : goodReply(prompt);
  if (b === 'invent') return 'It has 42 tiers and unlocks the Floopy Cape for everyone.';
  if (b === 'refuse') return "I'm not sure about that one — try asking in-game or check the wiki: https://www.pixelsdojo.xyz";
  if (b === 'empty') return '';
  return goodReply(prompt);
}

function readBody(req) {
  return new Promise(function(resolve) { var d = ''; req.on('data', function(c) { d += c; }); req.on('end', function() { resolve(d); }); });
}

var server = http.createServer(async function(req, res) {
  var url = req.url.split('?')[0];
  var prefix = url.slice(0, 3);
  var key = PREFIX_KEY[prefix];
  var auth = req.headers['authorization'] === 'Bearer ' + key || req.headers['x-goog-api-key'] === key;
  if (!key || !auth) { res.writeHead(401); res.end('{"error":"bad key"}'); return; }

  if (req.method === 'GET' && prefix === '/fg') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ models: [
      { name: 'models/gem-one', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 8000 },
      { name: 'models/gem-embed', supportedGenerationMethods: ['embedContent'], inputTokenLimit: 2000 }
    ] }));
    return;
  }
  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: MODELS[prefix] || [] }));
    return;
  }

  var raw = await readBody(req);
  var model, prompt;
  if (prefix === '/fg') {
    model = decodeURIComponent(url.split('/models/')[1].split(':')[0]);
    var gb = JSON.parse(raw);
    prompt = gb.contents[0].parts[0].text;
  } else {
    var ob = JSON.parse(raw);
    model = ob.model;
    prompt = ob.messages[0].content;
  }
  fake.calls[model] = (fake.calls[model] || 0) + 1;
  if (fake.hangAll) return;                                           // never answer
  if (fake.limitedPrefix[prefix] || (fake.override || FAKE_BEHAVIOR[model] || fake.behavior[model]) === 'limited') {
    res.writeHead(429, { 'Content-Type': 'application/json' }); res.end('{"error":"slow down"}'); return;
  }
  var wait = (FAKE_BEHAVIOR[model] === 'slow' || fake.behavior[model] === 'slow') ? 3500 : (fake.latency[model] || 60);
  await new Promise(function(r) { setTimeout(r, wait); });
  var text = replyFor(model, prompt);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  if (prefix === '/fg') res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: text }] } }] }));
  else res.end(JSON.stringify({ choices: [{ message: { content: text } }] }));
});
server.on('connection', function(s) { fake.sockets.push(s); });

var llm, probe, providers, crawler, websiteAsk, dbm, tmpDir, base;

function reset() { fake.calls = {}; fake.behavior = {}; fake.hangAll = false; fake.limitedPrefix = {}; fake.override = null; llm._clearBreakersForTests(); }
function chatCount() { return Object.keys(fake.calls).reduce(function(n, k) { return n + fake.calls[k]; }, 0); }
function passedModels() {
  return probe.getProbeStatus().providers.reduce(function(a, p) { return a.concat(p.results.filter(function(r) { return r.easyOk; }).map(function(r) { return r.model; })); }, []).sort();
}

test('set up: fake providers, providers file, companion data', async function() {
  await new Promise(function(r) { server.listen(0, '127.0.0.1', r); });
  base = 'http://127.0.0.1:' + server.address().port;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-llm-test-'));
  var file = path.join(tmpDir, 'providers.json');
  fs.writeFileSync(file, JSON.stringify({ providers: [
    { name: 'fakea', kind: 'openai', baseUrl: base + '/fa/v1', keyEnv: 'FAKE_A_KEY' },
    { name: 'fakeb', kind: 'openai', baseUrl: base + '/fb/v1', keyEnv: 'FAKE_B_KEY' },
    { name: 'fakeor', kind: 'openai', baseUrl: base + '/or/v1', keyEnv: 'FAKE_OR_KEY', freeOnly: true },
    { name: 'fakegem', kind: 'gemini', baseUrl: base + '/fg/v1beta', keyEnv: 'FAKE_G_KEY' },
    { name: 'nokey', kind: 'openai', baseUrl: base + '/nk/v1', keyEnv: 'FAKE_MISSING_KEY' },
    { name: '', kind: 'openai', baseUrl: 'not a url', keyEnv: '' }
  ] }));
  process.env.LLM_PROVIDERS_FILE = file;
  // The fake server routes by the first 3 characters of the path ("/fa", "/fb" …); mount the Gemini one under /fg
  var D = path.join(ROOT, 'companion', 'dist');
  llm = require(path.join(D, 'services', 'llm'));
  probe = require(path.join(D, 'services', 'llmProbe'));
  providers = require(path.join(D, 'services', 'llmProviders'));
  crawler = require(path.join(D, 'services', 'crawler'));
  websiteAsk = require(path.join(D, 'routes', 'websiteAsk'));
  dbm = require(path.join(D, 'db', 'database'));
  var lib = require(path.join(D, 'services', 'gameLibrary'));
  var cat = require(path.join(D, 'services', 'gameCatalog'));
  var seed = require(path.join(D, 'db', 'seed'));
  lib.seedLocaleFromFile(); dbm.loadStaticData(); seed.runSeed();
  await cat.rebuildCatalogIfNeeded(true);
  assert.ok(dbm.countCatalogRows() > 1000);
});

test('providers are data: file + key variables; bad entries skipped; LLM_PROVIDER limits the list', function() {
  var list = providers.loadProviders();
  assert.deepStrictEqual(list.map(function(p) { return p.name; }), ['fakea', 'fakeb', 'fakeor', 'fakegem', 'nokey']);
  process.env.LLM_PROVIDER = 'fakeb,fakegem';
  assert.deepStrictEqual(providers.loadProviders().map(function(p) { return p.name; }), ['fakeb', 'fakegem']);
  delete process.env.LLM_PROVIDER;
  assert.strictEqual(providers.providerKey(list[4]), undefined, 'a provider without a key variable is not configured');
});

test('the probe lists each provider\'s models, tests them, and keeps ONLY the ones that answered correctly', async function() {
  reset();
  await probe.runProbe();
  var st = probe.getProbeStatus();
  var byName = {};
  st.providers.forEach(function(p) { byName[p.name] = p; });

  assert.deepStrictEqual(passedModels(), ['alpha-fast', 'gem-one', 'org/free-a:free', 'quick-b', 'zeta-good']);

  var a = {}; byName.fakea.results.forEach(function(r) { a[r.model] = r; });
  assert.ok(a['alpha-fast'].easyOk && a['alpha-fast'].hardOk && a['alpha-fast'].fast && a['alpha-fast'].strong);
  assert.strictEqual(a['beta-wrong'].easyOk, false);   assert.strictEqual(a['beta-wrong'].error, 'wrong-answer');
  assert.strictEqual(a['gamma-slow'].easyOk, false);   assert.strictEqual(a['gamma-slow'].error, 'timeout');
  assert.strictEqual(a['delta-empty'].easyOk, false);  assert.strictEqual(a['delta-empty'].error, 'empty');
  assert.strictEqual(a['eps-limited'].error, 'http-429');
  assert.strictEqual(byName.fakea.error, 'http-429', 'a rate-limited provider is noted, not hammered');
  assert.strictEqual(fake.calls['text-embed-1'], undefined, 'embedding models are never called');
  assert.strictEqual(byName.nokey.configured, false);
  assert.strictEqual(byName.nokey.tested, 0);
});

test('OpenRouter-style provider: only :free ids with a zero price are tested', function() {
  var tested = probe.getProbeStatus().providers.filter(function(p) { return p.name === 'fakeor'; })[0].results.map(function(r) { return r.model; });
  assert.deepStrictEqual(tested, ['org/free-a:free']);
  ['org/paid-b', 'org/sneaky:free', 'org/free-c'].forEach(function(m) { assert.strictEqual(fake.calls[m], undefined, m + ' must not be called'); });
});

test('Gemini-style provider works too (list, filter by generateContent, key in a header)', function() {
  var g = probe.getProbeStatus().providers.filter(function(p) { return p.name === 'fakegem'; })[0];
  assert.deepStrictEqual(g.results.map(function(r) { return r.model; }), ['gem-one']);
  assert.ok(g.results[0].easyOk && g.results[0].strong);
});

test('tiers: fast is ordered by speed and contains only passers; strong only models that passed the hard test', function() {
  var t = probe.getTiers();
  var fastIds = t.fast.map(function(e) { return e.model; });
  assert.strictEqual(fastIds[0], 'alpha-fast', 'the quickest passer comes first');
  fastIds.forEach(function(m) { assert.ok(['alpha-fast', 'gem-one', 'org/free-a:free', 'quick-b', 'zeta-good'].indexOf(m) !== -1, m + ' should not be in a tier'); });
  assert.ok(t.strong.length >= 4);
});

test('askLLM: the fast tier answers from a verified model, and says which', async function() {
  reset();
  var r = await llm.askLLM('Say hello.', { tier: 'fast', budgetMs: 4000 });
  assert.ok(/^fake(a|b|or|gem)\//.test(r.model), r.model);
  assert.strictEqual(r.text, 'ok.');
  assert.strictEqual(llm.getLastUsedModel(), r.model);
});

test('a provider that answers 429 is skipped at once, the next one answers, and it stays skipped', async function() {
  reset();
  fake.limitedPrefix['/fa'] = true;
  var started = Date.now();
  var r = await llm.askLLM('Say hello.', { tier: 'fast', budgetMs: 4000 });
  assert.ok(r.model.indexOf('fakea/') !== 0, 'answered by ' + r.model);
  assert.ok(Date.now() - started < 1500, 'failover was quick');
  var after1 = (fake.calls['alpha-fast'] || 0) + (fake.calls['zeta-good'] || 0);
  assert.ok(after1 >= 1, 'the limited provider was tried once');
  await llm.askLLM('Say hello again.', { tier: 'fast', budgetMs: 4000 });
  assert.strictEqual((fake.calls['alpha-fast'] || 0) + (fake.calls['zeta-good'] || 0), after1, 'and then not again');
  assert.ok(llm.getBreakers().some(function(b) { return b.key === 'fakea' && b.why === 'http-429'; }));
});

test('when every provider hangs, the call ends inside its time budget (no waiting for ever)', async function() {
  reset();
  fake.hangAll = true;
  var started = Date.now();
  await assert.rejects(llm.askLLM('Say hello.', { tier: 'strong', budgetMs: 1500 }), /LLM unavailable/);
  var took = Date.now() - started;
  assert.ok(took < 2200, 'took ' + took + 'ms');
});

test('website chat: with every provider hanging, the visitor still gets a code-written answer in under 5 seconds', async function() {
  reset(); websiteAsk._resetWebsiteAskForTests();
  fake.hangAll = true;
  var r = await websiteAsk.handleWebsiteQuestionDetailed('what is VIP and is it worth it');
  assert.ok(r.ms < 5000, 'took ' + r.ms + 'ms');
  assert.strictEqual(r.mode, 'code');
  assert.ok(/VIP/.test(r.answer) && !/cannot think/i.test(r.answer), r.answer.slice(0, 120));
  fake.hangAll = false;
});

test('repeat questions come from the cache: no second call to any provider', async function() {
  reset(); websiteAsk._resetWebsiteAskForTests();
  var first = await websiteAsk.handleWebsiteQuestionDetailed('what is VIP and is it worth it');
  assert.strictEqual(first.mode, 'llm', first.mode + ': ' + first.answer.slice(0, 80));
  assert.ok(/^fake/.test(first.model));
  var callsAfterFirst = chatCount();
  var second = await websiteAsk.handleWebsiteQuestionDetailed('What is VIP, and is it worth it?');
  assert.strictEqual(second.mode, 'cache');
  assert.strictEqual(second.answer, first.answer);
  assert.strictEqual(chatCount(), callsAfterFirst, 'the cache made no provider call');
});

test('facts-only check: a reply that invents numbers or names is thrown away and the code-written answer is used (and not cached)', async function() {
  reset(); websiteAsk._resetWebsiteAskForTests();
  fake.override = 'invent';
  var r = await websiteAsk.handleWebsiteQuestionDetailed('how does energy work');
  assert.strictEqual(r.mode, 'code');
  assert.ok(!/42|Floopy/.test(r.answer), r.answer);
  assert.ok(/energy/i.test(r.answer));
  assert.ok(websiteAsk.websiteAskStats().llmRejected >= 1);
  fake.override = null; llm._clearBreakersForTests();
  var again = await websiteAsk.handleWebsiteQuestionDetailed('how does energy work');
  assert.strictEqual(again.mode, 'llm', 'the rejected answer was not cached');
});

test('facts-only check: "I\'m not sure" is rejected when the code has a confident match', async function() {
  reset(); websiteAsk._resetWebsiteAskForTests();
  fake.override = 'refuse';
  var r = await websiteAsk.handleWebsiteQuestionDetailed('what is the taskboard');
  assert.strictEqual(r.mode, 'code');
  assert.ok(/Taskboard/.test(r.answer) && !/not sure/i.test(r.answer), r.answer);
  fake.override = null;
});

test('simple questions use the fast tier, judgement questions the strong tier', async function() {
  reset(); websiteAsk._resetWebsiteAskForTests();
  var seen = [];
  var orig = llm.askLLM;
  llm.askLLM = function(prompt, opts) { seen.push(opts && opts.tier); return orig.apply(llm, arguments); };
  try {
    await websiteAsk.handleWebsiteQuestionDetailed('how does the taskboard work');
    await websiteAsk.handleWebsiteQuestionDetailed('is VIP worth it or should I save my money');
  } finally { llm.askLLM = orig; }
  assert.deepStrictEqual(seen, ['fast', 'strong']);
});

test('status page: closed without the key; with it, shows model names, results and times — and never a key', async function() {
  var app = require(path.join(ROOT, 'companion', 'dist', 'app')).createApp();
  var srv = await new Promise(function(r) { var s = app.listen(0, '127.0.0.1', function() { r(s); }); });
  try {
    var u = 'http://127.0.0.1:' + srv.address().port;
    assert.strictEqual((await fetch(u + '/api/debug/llm')).status, 403);
    assert.strictEqual((await fetch(u + '/api/debug/llm?key=wrong')).status, 403);
    assert.strictEqual((await fetch(u + '/api/debug/llm-health')).status, 403);
    var page = await fetch(u + '/api/debug/llm?key=' + DEBUG_KEY);
    assert.strictEqual(page.status, 200);
    var html = await page.text();
    ['alpha-fast', 'org/free-a:free', 'gem-one', 'beta-wrong', 'wrong-answer', 'timeout', 'passed', 'fakea', 'FAKE_A_KEY'].forEach(function(s) {
      assert.ok(html.indexOf(s) !== -1, 'status page is missing: ' + s);
    });
    var json = await (await fetch(u + '/api/debug/llm-health?key=' + DEBUG_KEY)).text();
    assert.ok(JSON.parse(json).tiers.fast.length > 0);
    Object.keys(KEYS).forEach(function(k) {
      assert.ok(html.indexOf(KEYS[k]) === -1 && json.indexOf(KEYS[k]) === -1, 'a key value is on the status page');
    });
  } finally { srv.close(); }
});

test('no key value ever reached a log line', function() {
  var all = logged.join('\n');
  Object.keys(KEYS).forEach(function(k) { assert.ok(all.indexOf(KEYS[k]) === -1, k + ' value was logged'); });
  assert.ok(all.indexOf('[llm] probe done') !== -1, 'the probe logs its result');
});

test('Ollama is gone: no file, no mention, no local model in the chain', function() {
  assert.ok(!fs.existsSync(path.join(ROOT, 'companion', 'src', 'services', 'ollama.ts')));
  ['llm.ts', 'llmProbe.ts', 'llmProviders.ts'].forEach(function(f) {
    assert.ok(!/ollama|local model/i.test(fs.readFileSync(path.join(ROOT, 'companion', 'src', 'services', f), 'utf8')), f + ' mentions Ollama');
  });
});

test('no model name is typed into the code or the providers file', function() {
  var banned = /gpt-|llama|qwen|gemini-\d|mixtral|mistral-|claude|deepseek|gemma|nemotron|phi-\d/i;
  ['llm.ts', 'llmProbe.ts', 'llmProviders.ts'].forEach(function(f) {
    var src = fs.readFileSync(path.join(ROOT, 'companion', 'src', 'services', f), 'utf8');
    assert.ok(!banned.test(src), f + ' contains a model name: ' + (src.match(banned) || [])[0]);
  });
  assert.ok(!banned.test(fs.readFileSync(path.join(ROOT, 'companion', 'static', 'providers.json'), 'utf8')));
});

test('land crawler is OFF unless COMPANION_CRAWLER=true', function() {
  delete process.env.COMPANION_CRAWLER;
  assert.strictEqual(crawler.crawlerEnabled(), false);
  ['', 'false', 'yes', '1', 'on'].forEach(function(v) { process.env.COMPANION_CRAWLER = v; assert.strictEqual(crawler.crawlerEnabled(), false, 'value "' + v + '"'); });
  delete process.env.COMPANION_CRAWLER;
  var before = logged.length;
  crawler.startCrawler();
  var lines = logged.slice(before).join('\n');
  assert.ok(lines.indexOf('[crawler] disabled') !== -1, lines);
  assert.ok(lines.indexOf('scheduled') === -1, 'it must not schedule a crawl');
  process.env.COMPANION_CRAWLER = 'true';
  assert.strictEqual(crawler.crawlerEnabled(), true);
  delete process.env.COMPANION_CRAWLER;
});

test('tear down', function() {
  fake.sockets.forEach(function(s) { try { s.destroy(); } catch (e) { /* ignore */ } });
  server.close();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});
