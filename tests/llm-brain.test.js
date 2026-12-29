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
var KEYS = { FAKE_A_KEY: 'sk-fake-a-SECRET-1', FAKE_B_KEY: 'sk-fake-b-SECRET-2', FAKE_OR_KEY: 'sk-fake-or-SECRET-3', FAKE_G_KEY: 'sk-fake-g-SECRET-4',
  FAKE_C_KEY: 'sk-fake-c-SECRET-5', FAKE_D_KEY: 'sk-fake-d-SECRET-6', FAKE_E_KEY: 'sk-fake-e-SECRET-7' };
var DEBUG_KEY = 'dbg-test-key-9';

// ── environment must be set before the companion code is loaded ──
process.env.DATABASE_PATH = ':memory:';
process.env.PIXELS_SERVER = 'http://127.0.0.1:9';
process.env.LLM_PROBE_TIMEOUT_MS = '1500';
process.env.LLM_PROBE_MAX_PER_PROVIDER = '8';
process.env.LLM_PROBE_RETRY_MS = '600000';   // a rate-limited provider is retried in 10 minutes; one test shortens this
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
  // wide gaps on purpose: the order of the tiers is decided by measured speed, and a busy test machine adds jitter
  latency: { 'alpha-fast': 5, 'quick-b': 220, 'org/free-a:free': 300, 'gem-one': 380, 'zeta-good': 460, 'five-mid': 540, 'four-weak': 540 },
  hangAll: false,            // chat requests are never answered
  limitedPrefix: {},         // '/fa' -> true: every chat call gets 429
  override: null,            // when set, every good model returns this behavior instead
  authFail: {},              // '/fd' -> { status, message }: every chat call is refused with that message
  sockets: []
};

var NOW = Math.floor(Date.now() / 1000);
var MONTH = 30 * 24 * 3600;
var T0 = Math.floor(NOW / MONTH) * MONTH;           // start of the current 30-day bucket
var MODELS = {
  '/fa': [
    { id: 'alpha-fast' }, { id: 'beta-wrong' }, { id: 'gamma-slow' }, { id: 'delta-empty' },
    { id: 'text-embed-1' }, { id: 'acme-orpheus-tts' }, { id: 'acme-starcoder-2' }, { id: 'acme-fuyu-8b' },
    { id: 'acme-whisper-large' }, { id: 'acme-guard-1' }, { id: 'acme-llava-vision-7b' },
    { id: 'zeta-good' }, { id: 'five-mid' }, { id: 'four-weak' }, { id: 'eps-limited' }
  ],
  '/fb': [{ id: 'quick-b' }],
  '/or': [
    { id: 'org/free-a:free', pricing: { prompt: '0', completion: '0' }, architecture: { input_modalities: ['text'], output_modalities: ['text'] }, context_length: 32000 },
    { id: 'org/paid-b', pricing: { prompt: '0.001', completion: '0.002' }, context_length: 32000 },
    { id: 'org/sneaky:free', pricing: { prompt: '0.0001', completion: '0' }, context_length: 32000 },
    { id: 'org/free-c', pricing: { prompt: '0', completion: '0' }, context_length: 32000 }
  ],
  // ranking: newest month first, then largest; never alphabetical. Eleven chat models + two non-chat.
  '/fc': [
    { id: 'aa-newest-8b', created: T0 + 1000 },        { id: 'zz-newest-70b', created: T0 + 500 },
    { id: 'cc-prev-3b', created: T0 - MONTH + 200 },   { id: 'bb-prev-405b', created: T0 - MONTH + 100 },
    { id: 'ee-older-9b', created: T0 - 2 * MONTH + 300 }, { id: 'dd-older-32b', created: T0 - 2 * MONTH + 400 },
    { id: 'gg-oldest-1b', created: T0 - 3 * MONTH + 50 }, { id: 'ff-oldest-13b', created: T0 - 3 * MONTH + 60 },
    { id: 'ii-ancient-7b', created: T0 - 4 * MONTH }, { id: 'hh-ancient-70b', created: T0 - 4 * MONTH + 10 }, { id: 'jj-ancient-3b', created: T0 - 5 * MONTH },
    { id: 'kk-newest-audio-9b', created: T0 + 2000 }, { id: 'll-newest-orpheus-3b', created: T0 + 3000 }
  ],
  // OpenRouter-style: free-only, newest first by exact date (size ignored)
  '/fd': [
    { id: 'org/a:free', created: 300, pricing: { prompt: '0', completion: '0' }, context_length: 32000 },
    { id: 'org/b-7b:free', created: 500, pricing: { prompt: '0', completion: '0' }, context_length: 32000 },
    { id: 'org/c-405b:free', created: 100, pricing: { prompt: '0', completion: '0' }, context_length: 32000 },
    { id: 'org/d:free', created: 400, pricing: { prompt: '0', completion: '0' }, context_length: 32000 },
    { id: 'org/e-paid', created: 900, pricing: { prompt: '0.5', completion: '0.5' }, context_length: 32000 }
  ]
};
// Gemini-style providers: /fg (plain) and /fe (small call budget)
var GEMINI_MODELS = {
  '/fg': [{ name: 'models/gem-one', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 8000 }, { name: 'models/gem-embed', supportedGenerationMethods: ['embedContent'], inputTokenLimit: 2000 }],
  '/fe': [{ name: 'models/cap-one', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 8000 }, { name: 'models/cap-two', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 8000 },
          { name: 'models/cap-three', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 8000 }, { name: 'models/cap-four', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 8000 }]
};
var FAKE_BEHAVIOR = { 'beta-wrong': 'wrong', 'gamma-slow': 'slow', 'delta-empty': 'empty', 'eps-limited': 'limited', 'five-mid': 'five', 'four-weak': 'four' };
var PREFIX_KEY = { '/fa': KEYS.FAKE_A_KEY, '/fb': KEYS.FAKE_B_KEY, '/or': KEYS.FAKE_OR_KEY, '/fg': KEYS.FAKE_G_KEY, '/fc': KEYS.FAKE_C_KEY, '/fd': KEYS.FAKE_D_KEY, '/fe': KEYS.FAKE_E_KEY };
var IS_GEMINI = { '/fg': true, '/fe': true };

function goodReply(prompt) {
  if (prompt.indexOf('Zorblax') !== -1) return 'Zorblax Pot is crafted at the Fizzwick Table and needs 3 Quibble Stones and 2 Mazz Nuts. It requires level 7.';
  if (prompt.indexOf('Wibble Axe') !== -1) return 'Buy the Wibble Axe first: it costs 120 coins and needs level 5, which suits new players, while the Grommet Axe needs level 12.';
  var i = prompt.indexOf('Knowledge base:\n');
  if (i === -1) return 'ok.';
  var facts = prompt.slice(i + 16).split('\n---')[0];
  var body = facts.split('\n').slice(1).join(' ').replace(/\s+/g, ' ').trim();
  return body.split(/(?<=[.!?])\s+/)[0] || 'ok.';
}

function hardReplyScoring(b) {
  if (b === 'five') return 'Buy the Wibble Axe first: it costs 120 coins and needs level 5.';                       // no mention of the other axe: 5/6
  return '* Buy the Wibble Axe first. It costs 120 coins and needs level 5.';                                        // no other axe, markdown: 4/6
}

function replyFor(model, prompt) {
  var b = fake.override || FAKE_BEHAVIOR[model] || fake.behavior[model] || 'good';
  if (b === 'wrong') return prompt.indexOf('Zorblax') !== -1 ? 'Zorblax Pot is crafted at the Fizzwick Table, needs 3 Quibble Stones and 2 Mazz Nuts, and requires level 9.' : goodReply(prompt);
  if (b === 'invent') return 'It has 42 tiers and unlocks the Floopy Cape for everyone.';
  if ((b === 'five' || b === 'four') && prompt.indexOf('Wibble Axe') !== -1) return hardReplyScoring(b);
  if (b === 'five' || b === 'four') return goodReply(prompt);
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

  if (req.method === 'GET' && IS_GEMINI[prefix]) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ models: GEMINI_MODELS[prefix] }));
    return;
  }
  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: MODELS[prefix] || [] }));
    return;
  }

  var raw = await readBody(req);
  var model, prompt;
  if (IS_GEMINI[prefix]) {
    model = decodeURIComponent(url.split('/models/')[1].split(':')[0]);
    var gb = JSON.parse(raw);
    prompt = gb.contents[0].parts[0].text;
  } else {
    var ob = JSON.parse(raw);
    model = ob.model;
    prompt = ob.messages[0].content;
  }
  fake.calls[model] = (fake.calls[model] || 0) + 1;
  if (fake.hangAll) return;
  if (fake.authFail[prefix]) { res.writeHead(fake.authFail[prefix].status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: fake.authFail[prefix].message } })); return; }                                           // never answer
  if (fake.limitedPrefix[prefix] || (fake.override || FAKE_BEHAVIOR[model] || fake.behavior[model]) === 'limited') {
    res.writeHead(429, { 'Content-Type': 'application/json' }); res.end('{"error":"slow down"}'); return;
  }
  var wait = (FAKE_BEHAVIOR[model] === 'slow' || fake.behavior[model] === 'slow') ? 3500 : (fake.latency[model] || 60);
  await new Promise(function(r) { setTimeout(r, wait); });
  var text = replyFor(model, prompt);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  if (IS_GEMINI[prefix]) res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: text }] } }] }));
  else res.end(JSON.stringify({ choices: [{ message: { content: text } }] }));
});
server.on('connection', function(s) { fake.sockets.push(s); });

var llm, probe, providers, crawler, websiteAsk, dbm, tmpDir, base, mainProvidersFile;

function reset() { fake.calls = {}; fake.behavior = {}; fake.hangAll = false; fake.limitedPrefix = {}; fake.override = null; fake.authFail = {}; llm._clearBreakersForTests(); }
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
  mainProvidersFile = file;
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

  assert.deepStrictEqual(passedModels(), ['alpha-fast', 'five-mid', 'four-weak', 'gem-one', 'org/free-a:free', 'quick-b', 'zeta-good']);

  var a = {}; byName.fakea.results.forEach(function(r) { a[r.model] = r; });
  assert.ok(a['alpha-fast'].easyOk && a['alpha-fast'].hardOk && a['alpha-fast'].fast && a['alpha-fast'].strong);
  assert.strictEqual(a['beta-wrong'].easyOk, false);   assert.strictEqual(a['beta-wrong'].error, 'wrong-answer');
  assert.strictEqual(a['gamma-slow'].easyOk, false);   assert.strictEqual(a['gamma-slow'].error, 'timeout');
  assert.strictEqual(a['delta-empty'].easyOk, false);  assert.strictEqual(a['delta-empty'].error, 'empty');
  assert.strictEqual(a['eps-limited'], undefined, 'a rate-limit answer does NOT mark the model as failed');
  assert.strictEqual(byName.fakea.error, 'http-429', 'a rate-limited provider is noted, not hammered');
  assert.ok(byName.fakea.retryAt > Date.now() - 1000, 'and a retry is scheduled');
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

test('the probe never calls non-chat models: audio, speech, code-only, vision, guard, embedding', function() {
  ['acme-orpheus-tts', 'acme-starcoder-2', 'acme-fuyu-8b', 'acme-whisper-large', 'acme-guard-1', 'acme-llava-vision-7b', 'text-embed-1'].forEach(function(m) {
    assert.strictEqual(fake.calls[m], undefined, m + ' must not be called');
  });
  var fa = probe.getProbeStatus().providers.filter(function(p) { return p.name === 'fakea'; })[0];
  assert.ok(fa.results.length > 0 && fa.results.every(function(r) { return !/orpheus|starcoder|fuyu|whisper|guard|llava|embed/.test(r.model); }));
});

test('tiers: fast is ordered by speed and contains only passers; strong only models that passed the hard test', function() {
  var t = probe.getTiers();
  var fastIds = t.fast.map(function(e) { return e.model; });
  assert.strictEqual(fastIds[0], 'alpha-fast', 'the quickest passer comes first');
  fastIds.forEach(function(m) { assert.ok(['alpha-fast', 'five-mid', 'gem-one', 'org/free-a:free', 'quick-b', 'zeta-good'].indexOf(m) !== -1, m + ' should not be in the fast tier'); });
  assert.ok(t.strong.length >= 4);
});

test('strong tier needs 6/6 on the hard test; fast tier accepts 5/6; weaker models are in neither', function() {
  var fa = probe.getProbeStatus().providers.filter(function(p) { return p.name === 'fakea'; })[0];
  var r = {}; fa.results.forEach(function(x) { r[x.model] = x; });
  assert.strictEqual(r['alpha-fast'].hardScore, 6);
  assert.ok(r['alpha-fast'].hardFull && r['alpha-fast'].strong && r['alpha-fast'].fast);
  assert.strictEqual(r['five-mid'].hardScore, 5);
  assert.ok(r['five-mid'].hardOk && !r['five-mid'].hardFull);
  assert.ok(r['five-mid'].fast, '5/6 stays in the fast tier');
  assert.ok(!r['five-mid'].strong, '5/6 is not strong');
  assert.strictEqual(r['four-weak'].hardScore, 4);
  assert.ok(!r['four-weak'].fast && !r['four-weak'].strong, '4/6 is in neither tier');
  probe.getTiers().strong.forEach(function(e) { assert.ok(e.model !== 'five-mid' && e.model !== 'four-weak'); });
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
  var fakeaModels = ['alpha-fast', 'zeta-good', 'five-mid'];
  var tried = fakeaModels.filter(function(m) { return (fake.calls[m] || 0) > 0; });
  assert.ok(tried.length >= 1, 'the limited provider was tried once');
  var after1 = {};
  tried.forEach(function(m) { after1[m] = fake.calls[m]; });
  var r2 = await llm.askLLM('Say hello again.', { tier: 'fast', budgetMs: 4000 });
  assert.ok(r2.model.indexOf('fakea/') !== 0, 'second answer came from ' + r2.model);
  tried.forEach(function(m) {
    assert.strictEqual(fake.calls[m], after1[m], m + ' already 429d and must not be retried');
  });
  assert.ok(llm.getBreakers().some(function(b) { return b.key.indexOf('fakea/') === 0 && b.why === 'http-429'; }));
});

test('when every provider hangs, the call ends inside its time budget (no waiting for ever)', async function() {
  reset();
  fake.hangAll = true;
  var started = Date.now();
  await assert.rejects(llm.askLLM('Say hello.', { tier: 'strong', budgetMs: 1500 }), /LLM unavailable/);
  var took = Date.now() - started;
  assert.ok(took < 2200, 'took ' + took + 'ms');
});

test('website chat: with every provider hanging, the visitor still gets a code-written answer inside the website budget', async function() {
  reset(); websiteAsk._resetWebsiteAskForTests();
  fake.hangAll = true;
  var r = await websiteAsk.handleWebsiteQuestionDetailed('what is VIP and is it worth it');
  assert.ok(r.ms < 22000, 'took ' + r.ms + 'ms');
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

test('general gameplay question ("how do I level up quickly"): no guide matches, but the model IS asked, and the status page says why for every fallback', async function() {
  reset(); websiteAsk._resetWebsiteAskForTests();
  var r = await websiteAsk.handleWebsiteQuestionDetailed('how do I level up quickly');
  assert.ok(chatCount() > 0, 'the model was asked');
  assert.strictEqual(r.mode, 'llm', r.mode + ': ' + r.answer.slice(0, 120));
  assert.ok(r.answer && !/I'm not sure about that one/i.test(r.answer), r.answer);
  assert.ok(r.sources === undefined);                                                                   // sources are for the code-only door
  var st = websiteAsk.websiteAskStats();
  assert.strictEqual(st.llmAnswers, 1);
  assert.strictEqual(st.fallbacks, 0);
  // with the model failing, it is a fallback, and the reason is recorded (counts + last questions), with no key in it
  reset(); websiteAsk._resetWebsiteAskForTests();
  fake.override = 'empty';
  var bad = await websiteAsk.handleWebsiteQuestionDetailed('how do I level up quickly');
  assert.strictEqual(bad.mode, 'fallback');
  st = websiteAsk.websiteAskStats();
  assert.strictEqual(st.fallbacks, 1);
  assert.ok(Object.keys(st.fallbackReasons).length === 1 && /model reply rejected|unavailable|failed/.test(Object.keys(st.fallbackReasons)[0]), JSON.stringify(st.fallbackReasons));
  assert.strictEqual(st.recentFallbacks.length, 1);
  assert.ok(/level up quickly/.test(st.recentFallbacks[0].q));
  assert.ok(!/SECRET/.test(JSON.stringify(st)));
  // a question that is not about the game at all still gets the honest fallback, with its reason, and never reaches a model
  reset(); websiteAsk._resetWebsiteAskForTests();
  var off = await websiteAsk.handleWebsiteQuestionDetailed('zzz qqq');
  assert.strictEqual(off.mode, 'fallback');
  assert.strictEqual(chatCount(), 0);
  assert.ok(/nothing matches/.test(Object.keys(websiteAsk.websiteAskStats().fallbackReasons)[0]));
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
    // The list of things to SKIP (speech, vision, code-only … families) may name them; nothing may name a model to USE.
    src = src.replace(/const NOT_CHAT_RE = new RegExp\(\[[\s\S]*?\]\.join/, 'const NOT_CHAT_RE = new RegExp([].join');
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

function useProviders(list) {
  var f = path.join(tmpDir, 'p-' + Math.random().toString(36).slice(2) + '.json');
  fs.writeFileSync(f, JSON.stringify({ providers: list }));
  process.env.LLM_PROVIDERS_FILE = f;
  llm._resetLlmForTests();
  reset();
}
function status(name) { return probe.getProbeStatus().providers.filter(function(p) { return p.name === name; })[0]; }
function sleep(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

test('candidates are ranked newest and largest first (never alphabetical) and at most 8 are tested', async function() {
  useProviders([{ name: 'rank', kind: 'openai', baseUrl: base + '/fc/v1', keyEnv: 'FAKE_C_KEY' }]);
  await probe.runProbe();
  var tested = status('rank').results.map(function(r) { return r.model; });
  assert.deepStrictEqual(tested, ['zz-newest-70b', 'aa-newest-8b', 'bb-prev-405b', 'cc-prev-3b', 'dd-older-32b', 'ee-older-9b', 'ff-oldest-13b', 'gg-oldest-1b']);
  ['hh-ancient-70b', 'ii-ancient-7b', 'jj-ancient-3b'].forEach(function(m) { assert.strictEqual(fake.calls[m], undefined, m + ' is beyond the 8 best'); });
  ['kk-newest-audio-9b', 'll-newest-orpheus-3b'].forEach(function(m) { assert.strictEqual(fake.calls[m], undefined, m + ' is not a chat model, however new'); });
});

test('free-only provider (OpenRouter style): only :free models, most recent date first', async function() {
  useProviders([{ name: 'orx', kind: 'openai', baseUrl: base + '/fd/v1', keyEnv: 'FAKE_D_KEY', freeOnly: true }]);
  await probe.runProbe();
  assert.deepStrictEqual(status('orx').results.map(function(r) { return r.model; }), ['org/b-7b:free', 'org/d:free', 'org/a:free', 'org/c-405b:free']);
  assert.strictEqual(fake.calls['org/e-paid'], undefined);
});

test('after an auth/privacy error the status page shows the provider\'s own message — with every key removed', async function() {
  useProviders([{ name: 'orx', kind: 'openai', baseUrl: base + '/fd/v1', keyEnv: 'FAKE_D_KEY', freeOnly: true }]);
  fake.authFail['/fd'] = { status: 401, message: 'Invalid credentials for sk-fake-d-SECRET-6 (key sk-fake-d-SECRET-6). User not found.' };
  await probe.runProbe();
  var st = status('orx');
  assert.strictEqual(st.error, 'http-auth');
  assert.ok(/User not found/.test(st.detail), st.detail);
  assert.ok(st.detail.indexOf('SECRET') === -1 && st.detail.indexOf('***') !== -1, st.detail);
  assert.strictEqual(st.results.length, 1, 'a refused key stops the probe after one call');
  assert.ok(/User not found/.test(st.results[0].detail));

  // a privacy-setting style refusal (404) is shown too
  fake.authFail['/fd'] = { status: 404, message: 'No endpoints found matching your data policy. Adjust it at https://openrouter.ai/settings/privacy' };
  llm._resetLlmForTests();
  await probe.runProbe();
  var r0 = status('orx').results[0];
  assert.strictEqual(r0.error, 'http-4xx');
  assert.ok(/data policy/.test(r0.detail), r0.detail);

  // …and it reaches the status page, escaped, without the key
  var app = require(path.join(ROOT, 'companion', 'dist', 'app')).createApp();
  var srv = await new Promise(function(r) { var x = app.listen(0, '127.0.0.1', function() { r(x); }); });
  try {
    var html = await (await fetch('http://127.0.0.1:' + srv.address().port + '/api/debug/llm?key=' + DEBUG_KEY)).text();
    assert.ok(html.indexOf('data policy') !== -1, 'the provider message is on the page');
    Object.keys(KEYS).forEach(function(k) { assert.ok(html.indexOf(KEYS[k]) === -1, 'key on the page'); });
  } finally { srv.close(); }
});

test('Gemini-style provider with a 3-call budget: never more than 3 test calls per probe, and it carries on next time', async function() {
  useProviders([{ name: 'capg', kind: 'gemini', baseUrl: base + '/fe/v1beta', keyEnv: 'FAKE_E_KEY', maxTestCalls: 3 }]);
  var total = function() { return ['cap-one', 'cap-two', 'cap-three', 'cap-four'].reduce(function(n, m) { return n + (fake.calls[m] || 0); }, 0); };
  await probe.runProbe();
  assert.strictEqual(total(), 3, 'first probe');
  var st = status('capg');
  assert.strictEqual(st.calls, 3);
  assert.ok(/call limit/.test(st.note), st.note);
  assert.ok(st.results[0].hardTested && st.results[0].strong);
  assert.ok(st.results[1].easyOk && !st.results[1].hardTested);
  assert.ok(probe.getTiers().fast.length === 2, 'an untested-hard model is usable in the fast tier');
  assert.ok(probe.getTiers().strong.length === 1);

  await probe.runProbe();
  assert.strictEqual(total(), 6, 'second probe spends 3 more');
  var names = status('capg').results.map(function(r) { return r.model; }).sort();
  assert.deepStrictEqual(names, ['cap-four', 'cap-one', 'cap-three', 'cap-two']);
  assert.strictEqual(status('capg').results.filter(function(r) { return r.carried; }).length, 2, 'the first two were kept from the earlier probe');
});

test('a 429 during the probe stops it, marks NO model failed, keeps earlier results and retries later', async function() {
  useProviders([{ name: 'capg', kind: 'gemini', baseUrl: base + '/fe/v1beta', keyEnv: 'FAKE_E_KEY', maxTestCalls: 3 }]);
  await probe.runProbe();                                    // two models known
  var before = status('capg').results.map(function(r) { return r.model; }).sort();
  process.env.LLM_PROBE_RETRY_MS = '300';                    // for this test only: retry quickly
  fake.limitedPrefix['/fe'] = true;
  await probe.runProbe();                                    // limited
  var st = status('capg');
  assert.strictEqual(st.error, 'http-429');
  assert.ok(st.retryAt > Date.now() - 1000);
  assert.ok(st.results.every(function(r) { return r.error !== 'http-429'; }), 'no model is marked failed because of a 429');
  assert.deepStrictEqual(st.results.map(function(r) { return r.model; }).sort(), before, 'earlier results are kept');
  assert.ok(probe.getTiers().fast.length >= 1, 'the tiers still work from the kept results');

  fake.limitedPrefix['/fe'] = false;                         // the limit lifts; the scheduled retry (retry delay shortened to 300 ms for this test) runs by itself
  await sleep(1500);
  process.env.LLM_PROBE_RETRY_MS = '600000';
  var later = status('capg');
  assert.strictEqual(later.error, undefined, 'the retry cleared the problem');
  assert.ok(later.results.length >= 3, 'and tested more models');
});

test('repeated 429s back off instead of retrying every 10 minutes forever', async function() {
  useProviders([{ name: 'backoff', kind: 'openai', baseUrl: base + '/fa/v1', keyEnv: 'FAKE_A_KEY' }]);
  process.env.LLM_PROBE_RETRY_MS = '100';
  fake.limitedPrefix['/fa'] = true;
  probe._resetProbeForTests();
  var delays = [];
  for (var i = 0; i < 3; i++) {
    await probe.runProbe();
    var st = status('backoff');
    assert.strictEqual(st.error, 'http-429');
    delays.push(st.retryAt - Date.now());
  }
  assert.ok(delays[0] > 50 && delays[0] < 180, 'first 429 waits about the base delay, got ' + delays[0]);
  assert.ok(delays[1] > 220 && delays[1] < 420, 'second 429 waits about 3x, got ' + delays[1]);
  assert.ok(delays[2] > 480 && delays[2] < 780, 'third 429 waits about 6x, got ' + delays[2]);
  fake.limitedPrefix['/fa'] = false;
  process.env.LLM_PROBE_RETRY_MS = '600000';
});

test('discord bot uses the clientReady event', function() {
  var src = fs.readFileSync(path.join(ROOT, 'discord-bot.js'), 'utf8');
  assert.ok(src.indexOf("client.once('clientReady'") !== -1);
  assert.ok(src.indexOf("'ready'") === -1);
});

test('restore the main providers for later tests', function() {
  process.env.LLM_PROVIDERS_FILE = mainProvidersFile;
  llm._resetLlmForTests();
});

test('tear down', function() {
  fake.sockets.forEach(function(s) { try { s.destroy(); } catch (e) { /* ignore */ } });
  server.close();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});
