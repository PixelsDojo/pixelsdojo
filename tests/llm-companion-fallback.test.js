// tests/llm-companion-fallback.test.js
//
// Reproduces the in-game Pixin fallback: a burst of normal questions exhausts the
// top model (429), then every remaining free model fails — empty reasoning
// completions, a context window smaller than the prompt, or another 429 — and
// the companion answers with the code-written "big brain is offline" line.
//
// Fake providers only. No real keys, no real model names.

var test = require('node:test');
var assert = require('node:assert');
var http = require('node:http');
var fs = require('node:fs');
var os = require('node:os');
var path = require('node:path');

var ROOT = path.resolve(__dirname, '..');
var KEYS = {
  FAKE_TOP_KEY: 'sk-fake-top-SECRET-A',
  FAKE_SMALL_KEY: 'sk-fake-small-SECRET-B',
  FAKE_REASON_KEY: 'sk-fake-reason-SECRET-C',
  FAKE_LIMIT_KEY: 'sk-fake-limit-SECRET-D'
};

process.env.DATABASE_PATH = ':memory:';
process.env.PIXELS_SERVER = 'http://127.0.0.1:9';
process.env.LLM_PROBE_TIMEOUT_MS = '2000';
process.env.LLM_PROBE_MAX_PER_PROVIDER = '8';
process.env.LLM_PROBE_RETRY_MS = '600000';
Object.keys(KEYS).forEach(function(k) { process.env[k] = KEYS[k]; });
['GROQ_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'NVIDIA_API_KEY', 'LLM_PROVIDER'].forEach(function(k) {
  delete process.env[k];
});

var logged = [];
['log', 'warn', 'error'].forEach(function(level) {
  var orig = console[level];
  console[level] = function() { logged.push(Array.prototype.slice.call(arguments).join(' ')); orig.apply(console, arguments); };
});

var fake = {
  calls: {},
  lastBody: {},
  sockets: [],
  topLimited: false,
  burstMode: false,
  hangAll: false
};

var MODELS = {
  '/tp': [{ id: 'top-tier', created: 900, context_window: 131072 }],
  '/sm': [{ id: 'tiny-window', created: 800, context_window: 4096 }],
  '/rs': [{ id: 'reasoner-a', created: 700, context_window: 131072 }],
  '/lm': [{ id: 'always-limited', created: 600, context_window: 131072 }]
};
var PREFIX_KEY = {
  '/tp': KEYS.FAKE_TOP_KEY,
  '/sm': KEYS.FAKE_SMALL_KEY,
  '/rs': KEYS.FAKE_REASON_KEY,
  '/lm': KEYS.FAKE_LIMIT_KEY
};

function goodReply(prompt) {
  if (prompt.indexOf('Zorblax') !== -1) {
    return 'Zorblax Pot is crafted at the Fizzwick Table and needs 3 Quibble Stones and 2 Mazz Nuts. It requires level 7.';
  }
  if (prompt.indexOf('Wibble Axe') !== -1) {
    return 'Buy the Wibble Axe first: it costs 120 coins and needs level 5, which suits new players, while the Grommet Axe needs level 12.';
  }
  return 'Craft the next tool your current skills already allow.';
}

function readBody(req) {
  return new Promise(function(resolve) {
    var d = '';
    req.on('data', function(c) { d += c; });
    req.on('end', function() { resolve(d); });
  });
}

function estimateTokens(text) {
  return Math.ceil(String(text || '').length / 4);
}

var server = http.createServer(async function(req, res) {
  var url = req.url.split('?')[0];
  var prefix = url.slice(0, 3);
  var key = PREFIX_KEY[prefix];
  var auth = req.headers['authorization'] === 'Bearer ' + key;
  if (!key || !auth) { res.writeHead(401); res.end('{"error":"bad key"}'); return; }

  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: MODELS[prefix] || [] }));
    return;
  }

  var raw = await readBody(req);
  var body = JSON.parse(raw);
  var model = body.model;
  var prompt = body.messages[0].content;
  var maxTok = body.max_tokens || body.max_completion_tokens || 0;
  fake.calls[model] = (fake.calls[model] || 0) + 1;
  fake.lastBody[model] = {
    max_tokens: maxTok,
    reasoning_effort: body.reasoning_effort || null,
    promptTokens: estimateTokens(prompt)
  };

  if (fake.hangAll) return;

  if ((prefix === '/tp' && fake.topLimited) || prefix === '/lm') {
    // Probe canaries still need to pass so the model is verified; live questions 429.
    if (prompt.indexOf('Zorblax') === -1 && prompt.indexOf('Wibble Axe') === -1) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end('{"error":{"message":"Rate limit reached"}}');
      return;
    }
  }

  // Small-window model: 4k context, same failure as a 4,144-token prompt + 300 completion.
  if (prefix === '/sm') {
    var window = 4096;
    if (estimateTokens(prompt) + maxTok > window) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        error: {
          message: 'Please reduce the length of the messages or completion. Current length is ' +
            (estimateTokens(prompt) + maxTok) + ' while limit is ' + window,
          code: 'context_length_exceeded'
        }
      }));
      return;
    }
  }

  // Reasoning model: short canaries can finish inside 300 tokens (so the probe keeps it),
  // but a real companion prompt spends the whole budget on thinking and returns empty
  // unless given headroom or low effort — the production empty-completion path.
  if (prefix === '/rs') {
    var effort = typeof body.reasoning_effort === 'string' ? body.reasoning_effort : '';
    var canary = prompt.indexOf('Zorblax') !== -1 || prompt.indexOf('Wibble Axe') !== -1;
    if (!canary && maxTok <= 300 && effort !== 'low' && effort !== 'none' && effort !== 'minimal') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: '', reasoning: 'I should think about tools first.' }, finish_reason: 'length' }],
        usage: { completion_tokens: maxTok, completion_tokens_details: { reasoning_tokens: maxTok } }
      }));
      return;
    }
  }

  var text = goodReply(prompt);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: 'stop' }] }));
});
server.on('connection', function(s) { fake.sockets.push(s); });

var llm, probe, providers, askRoute, tmpDir, base;

function reset() {
  fake.calls = {};
  fake.lastBody = {};
  fake.topLimited = false;
  fake.hangAll = false;
  llm._clearBreakersForTests();
}

test('set up: fake providers that match the production failure modes', async function() {
  await new Promise(function(r) { server.listen(0, '127.0.0.1', r); });
  base = 'http://127.0.0.1:' + server.address().port;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-llm-fallback-'));
  var file = path.join(tmpDir, 'providers.json');
  fs.writeFileSync(file, JSON.stringify({ providers: [
    { name: 'top', kind: 'openai', baseUrl: base + '/tp/v1', keyEnv: 'FAKE_TOP_KEY' },
    { name: 'small', kind: 'openai', baseUrl: base + '/sm/v1', keyEnv: 'FAKE_SMALL_KEY' },
    { name: 'reason', kind: 'openai', baseUrl: base + '/rs/v1', keyEnv: 'FAKE_REASON_KEY' },
    { name: 'limited', kind: 'openai', baseUrl: base + '/lm/v1', keyEnv: 'FAKE_LIMIT_KEY' }
  ] }));
  process.env.LLM_PROVIDERS_FILE = file;

  var D = path.join(ROOT, 'companion', 'dist');
  llm = require(path.join(D, 'services', 'llm'));
  probe = require(path.join(D, 'services', 'llmProbe'));
  providers = require(path.join(D, 'services', 'llmProviders'));
  askRoute = require(path.join(D, 'routes', 'ask'));
  var dbm = require(path.join(D, 'db', 'database'));
  var lib = require(path.join(D, 'services', 'gameLibrary'));
  var cat = require(path.join(D, 'services', 'gameCatalog'));
  var seed = require(path.join(D, 'db', 'seed'));
  lib.seedLocaleFromFile(); dbm.loadStaticData(); seed.runSeed();
  await cat.rebuildCatalogIfNeeded(true);

  await probe.runProbe();
  var tiers = probe.getTiers();
  var ids = tiers.fast.concat(tiers.strong).map(function(e) { return e.provider + '/' + e.model; });
  assert.ok(ids.indexOf('top/top-tier') !== -1, 'top model verified: ' + ids.join(','));
  assert.ok(ids.indexOf('reason/reasoner-a') !== -1, 'reasoning model verified on the short canary: ' + ids.join(','));
  assert.ok(ids.indexOf('small/tiny-window') !== -1, 'small-window model verified on the short canary: ' + ids.join(','));
  assert.ok(ids.indexOf('limited/always-limited') !== -1, 'limited model verified on the short canary: ' + ids.join(','));
});

test('a reasoning model that spends a 300-token cap on thinking still returns an answer', async function() {
  reset();
  fake.topLimited = true;
  // Leave only the reasoning model unblocked by using a prompt the small window cannot take,
  // and by making the steady provider look unused until later tests. Here we call the
  // reasoning provider through askLLM after blocking the others via 429 / skip.
  // Direct chat() shows the empty completion the router currently treats as a hard fail.
  var cfg = providers.loadProviders().filter(function(p) { return p.name === 'reason'; })[0];
  var threw = null;
  var text = '';
  try {
    text = await providers.chat(cfg, 'reasoner-a', 'Say hello in one short sentence.', {
      maxTokens: 300, temperature: 0.3, timeoutMs: 2000
    });
  } catch (err) {
    threw = err;
  }
  assert.ok(!threw, 'reasoning model should not fail empty: ' + (threw && (threw.cls || threw.message)));
  assert.ok(text && text.length > 0, 'reasoning model returned text');
});

test('a 4k-window model is skipped for a ~4k-token prompt, and another free model answers', async function() {
  reset();
  var cfg = providers.loadProviders().filter(function(p) { return p.name === 'small'; })[0];
  var longPrompt = 'Facts: ' + new Array(4200).join('craft ');
  assert.ok(estimateTokens(longPrompt) > 4000, 'prompt is over the small window');
  var threw = null;
  try {
    await providers.chat(cfg, 'tiny-window', longPrompt, { maxTokens: 300, temperature: 0.3, timeoutMs: 2000 });
  } catch (err) {
    threw = err;
  }
  assert.ok(threw, 'calling the small-window model directly still 400s');
  assert.strictEqual(threw.cls, 'http-4xx');

  // After the fix, askLLM must skip that model for this prompt and use a larger-window one
  // that can actually answer (the reasoning model, once it is given room to reply).
  reset();
  fake.topLimited = true;
  var r = await llm.askLLM(longPrompt, { numPredict: 300, budgetMs: 8000 });
  assert.ok(r.text && r.text.length > 0, r.text);
  assert.notStrictEqual(r.model, 'small/tiny-window', 'small-window model must be skipped for an oversize prompt, used ' + r.model);
  assert.strictEqual(fake.calls['tiny-window'] || 0, 0, 'oversize prompt must not be sent to the 4k-window model');
});

test('burst: after the top model 429s, another working free model still answers', async function() {
  reset();
  // Two healthy answers first, matching the live burst that used up the top model's TPM.
  var warm = 'Player question: whats good strategy for earning. ' + new Array(3800).join('fact ');
  var first = await llm.askLLM(warm, { numPredict: 300, budgetMs: 8000 });
  assert.ok(first.text);
  var second = await llm.askLLM(warm + ' again', { numPredict: 300, budgetMs: 8000 });
  assert.ok(second.text);

  fake.topLimited = true;
  var longish = 'Player question: what should i craft first. ' + new Array(3800).join('fact ');
  var answered = null;
  var failed = null;
  try {
    answered = await llm.askLLM(longish, { numPredict: 300, budgetMs: 12000 });
  } catch (err) {
    failed = err;
  }

  assert.ok(answered && answered.text, 'burst should get an AI answer, not ' + (failed && failed.message));
  assert.ok(!/big brain is offline/i.test(answered.text));
});

test('wiki keywords ignore generic question words so "should" no longer matches unrelated pages', async function() {
  reset();
  var before = logged.length;
  fake.topLimited = false;
  var asked = await askRoute.dispatchAskInProcessDetailed('what should i craft first', {
    player: { skills: { farming: { level: 4 }, mining: { level: 3 }, forestry: { level: 5 } } }
  });
  var lines = logged.slice(before).join('\n');
  assert.ok(/keywords: \[craft\]/.test(lines), lines);
  assert.ok(!/big brain is offline/i.test(asked.answer), asked.answer);
});

test('in-game /ask: when every model is truly down, the code-written fallback stays', async function() {
  reset();
  fake.hangAll = true;
  var asked = await askRoute.dispatchAskInProcessDetailed('what should i craft first', {
    player: { skills: { farming: { level: 4 }, mining: { level: 3 }, forestry: { level: 5 } } }
  });
  fake.hangAll = false;
  llm._clearBreakersForTests();
  assert.ok(/big brain is offline/i.test(asked.answer), asked.answer);
  assert.ok(asked.debug && asked.debug.llmOffline, JSON.stringify(asked.debug));
});

test('no key value ever reached a log line', function() {
  var all = logged.join('\n');
  Object.keys(KEYS).forEach(function(k) { assert.ok(all.indexOf(KEYS[k]) === -1, k + ' value was logged'); });
});

test('tear down', function() {
  fake.sockets.forEach(function(s) { try { s.destroy(); } catch (e) { /* ignore */ } });
  server.close();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
});
