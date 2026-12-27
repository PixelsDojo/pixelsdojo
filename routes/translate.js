// routes/translate.js — in-page site translation (POST /api/translate)
//
// Accepts { lang, texts: string[] }. Each unique English chunk is translated
// once, stored in SQLite (page_translations), and served from that cache after.
// Cache misses go through the site's free LLM provider chain. If no provider
// is configured or every provider fails, the original English is returned with
// { ok: false, fallback: true } so the page never breaks.
//
// Site rules: no template literals, no optional chaining, hasOwnProperty for keys.

'use strict';

var crypto = require('crypto');
var express = require('express');
var rateLimit = require('express-rate-limit');

var LANGS = {
  en: 'English',
  tl: 'Filipino (Tagalog)',
  es: 'Spanish',
  pt: 'Portuguese',
  id: 'Indonesian',
  fr: 'French',
  vi: 'Vietnamese',
  zh: 'Chinese',
  ja: 'Japanese',
  ko: 'Korean'
};

var MAX_TEXTS = 80;
var MAX_TEXT_LEN = 500;
var MAX_TOTAL_CHARS = 12000;
var PROPER_NOUNS = 'Pixels, Pixels Dojo, Pixin, $PIXEL, TerraVilla, PIXEL, Ronin';
var CACHE_PREFIX = 'v2:';
var TRANSLATE_TIER = 'strong';

function has(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }

function hashText(text) {
  return crypto.createHash('sha256').update(CACHE_PREFIX + String(text), 'utf8').digest('hex');
}

function hashTextV1(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function stripControl(s) {
  return String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

function allowedLang(lang) {
  return typeof lang === 'string' && has(LANGS, lang);
}

function isNarrowTranslateModel(model) {
  var id = String(model || '').toLowerCase();
  if (!id || id === 'none') return false;
  if (id.indexOf('allam') !== -1) return true;
  if (id.indexOf('jais') !== -1) return true;
  var m = id.match(/(\d+(?:\.\d+)?)b/);
  var size = m ? parseFloat(m[1]) : 0;
  if (size > 0 && size < 8) {
    var multilingual = id.indexOf('llama') !== -1 || id.indexOf('qwen') !== -1 ||
      id.indexOf('gemma') !== -1 || id.indexOf('mistral') !== -1 || id.indexOf('phi') !== -1;
    if (!multilingual) return true;
  }
  return false;
}

function validateBody(body) {
  var errors = [];
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { errors: ['the body must be a JSON object'] };
  }
  var lang = typeof body.lang === 'string' ? body.lang.trim().toLowerCase() : '';
  if (!allowedLang(lang)) errors.push('lang must be one of: ' + Object.keys(LANGS).join(', '));
  if (!Array.isArray(body.texts)) errors.push('texts must be a list of strings');
  var texts = [];
  if (Array.isArray(body.texts)) {
    if (body.texts.length === 0) errors.push('texts must not be empty');
    if (body.texts.length > MAX_TEXTS) errors.push('at most ' + MAX_TEXTS + ' texts');
    var total = 0;
    body.texts.slice(0, MAX_TEXTS + 1).forEach(function(t, i) {
      if (typeof t !== 'string') { errors.push('texts[' + i + '] must be text'); return; }
      var s = stripControl(t);
      if (s.length > MAX_TEXT_LEN) errors.push('texts[' + i + '] is too long');
      total += s.length;
      texts.push(s);
    });
    if (total > MAX_TOTAL_CHARS) errors.push('texts are too long together');
  }
  if (errors.length) return { errors: errors };
  return { value: { lang: lang, texts: texts } };
}

function dbAll(db, sql, params) {
  return new Promise(function(resolve, reject) {
    db.all(sql, params || [], function(err, rows) { if (err) reject(err); else resolve(rows || []); });
  });
}
function dbRun(db, sql, params) {
  return new Promise(function(resolve, reject) {
    db.run(sql, params || [], function(err) { if (err) reject(err); else resolve({ lastID: this.lastID, changes: this.changes }); });
  });
}

function lookupCache(db, lang, texts) {
  var unique = [];
  var seen = {};
  texts.forEach(function(t) {
    var h = hashText(t);
    if (!has(seen, h)) { seen[h] = true; unique.push({ hash: h, text: t }); }
  });
  if (!unique.length) return Promise.resolve({});
  var marks = unique.map(function() { return '?'; }).join(',');
  var params = [lang].concat(unique.map(function(u) { return u.hash; }));
  return dbAll(db, 'SELECT hash, translated_text FROM page_translations WHERE lang = ? AND hash IN (' + marks + ')', params).then(function(rows) {
    var map = {};
    rows.forEach(function(r) { map[r.hash] = r.translated_text; });
    return map;
  });
}

function saveCache(db, lang, pairs) {
  var chain = Promise.resolve();
  pairs.forEach(function(p) {
    chain = chain.then(function() {
      return dbRun(db,
        'INSERT INTO page_translations (hash, lang, translated_text, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP) ' +
        'ON CONFLICT(hash, lang) DO UPDATE SET translated_text = excluded.translated_text, updated_at = CURRENT_TIMESTAMP',
        [p.hash, lang, p.translated]);
    });
  });
  return chain;
}

function parseJsonArray(raw, expectLen) {
  var s = String(raw || '').trim();
  var start = s.indexOf('[');
  var end = s.lastIndexOf(']');
  if (start === -1 || end <= start) return null;
  var parsed;
  try { parsed = JSON.parse(s.slice(start, end + 1)); } catch (e) { return null; }
  if (!Array.isArray(parsed) || parsed.length !== expectLen) return null;
  var out = [];
  for (var i = 0; i < parsed.length; i++) {
    if (typeof parsed[i] !== 'string') return null;
    out.push(stripControl(parsed[i]).slice(0, MAX_TEXT_LEN + 80));
  }
  return out;
}

function buildPrompt(lang, texts) {
  return 'Translate each English string in the JSON array below into ' + LANGS[lang] + ' (' + lang + '). ' +
    'Keep these names unchanged: ' + PROPER_NOUNS + ', and keep Pixels game item names and NPC names unchanged. ' +
    'Keep translations natural and concise. Return ONLY a JSON array of strings, same length and order, no extra text.\n' +
    'TEXTS:' + JSON.stringify(texts);
}

function httpJson(url, headers, body, timeoutMs) {
  var ac = typeof AbortController === 'function' ? new AbortController() : null;
  var timer = setTimeout(function() { if (ac) ac.abort(); }, timeoutMs);
  var opts = { method: 'POST', headers: headers, body: JSON.stringify(body) };
  if (ac) opts.signal = ac.signal;
  return fetch(url, opts).then(function(resp) {
    return resp.text().then(function(text) {
      clearTimeout(timer);
      var json = null;
      try { json = JSON.parse(text); } catch (e) { json = null; }
      return { ok: resp.ok, status: resp.status, json: json, text: text };
    });
  }).catch(function(err) {
    clearTimeout(timer);
    throw err;
  });
}

function openaiChat(baseUrl, key, model, prompt, timeoutMs) {
  var url = String(baseUrl).replace(/\/+$/, '') + '/chat/completions';
  return httpJson(url, { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, {
    model: model,
    temperature: 0.2,
    max_tokens: 2500,
    messages: [{ role: 'user', content: prompt }]
  }, timeoutMs).then(function(r) {
    if (!r.ok || !r.json) throw new Error('provider http ' + r.status);
    var content = r.json.choices && r.json.choices[0] && r.json.choices[0].message ? r.json.choices[0].message.content : '';
    if (typeof content !== 'string' || !content.trim()) throw new Error('empty');
    return content;
  });
}

function geminiChat(baseUrl, key, model, prompt, timeoutMs) {
  var url = String(baseUrl).replace(/\/+$/, '') + '/models/' + encodeURIComponent(model) + ':generateContent';
  return httpJson(url, { 'x-goog-api-key': key, 'Content-Type': 'application/json' }, {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { maxOutputTokens: 2500, temperature: 0.2 }
  }, timeoutMs).then(function(r) {
    if (!r.ok || !r.json) throw new Error('provider http ' + r.status);
    var parts = r.json.candidates && r.json.candidates[0] && r.json.candidates[0].content ? r.json.candidates[0].content.parts : [];
    var text = '';
    (parts || []).forEach(function(p) { if (p && typeof p.text === 'string') text += p.text; });
    if (!text.trim()) throw new Error('empty');
    return text;
  });
}

function envKey(env, name) {
  var v = env[name];
  return v && String(v).trim() ? String(v).trim() : '';
}

function configuredProviders(env) {
  var list = [];
  var testBase = envKey(env, 'TRANSLATE_OPENAI_BASE');
  var testKey = envKey(env, 'TRANSLATE_OPENAI_KEY');
  if (testBase && testKey) {
    list.push({ name: 'test', kind: 'openai', baseUrl: testBase, key: testKey, model: envKey(env, 'TRANSLATE_OPENAI_MODEL') || 'translate-test' });
  }
  if (envKey(env, 'GROQ_API_KEY')) {
    list.push({ name: 'groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1', key: envKey(env, 'GROQ_API_KEY'), model: envKey(env, 'TRANSLATE_GROQ_MODEL') || 'llama-3.3-70b-versatile' });
  }
  if (envKey(env, 'NVIDIA_API_KEY')) {
    list.push({ name: 'nvidia', kind: 'openai', baseUrl: 'https://integrate.api.nvidia.com/v1', key: envKey(env, 'NVIDIA_API_KEY'), model: envKey(env, 'TRANSLATE_NVIDIA_MODEL') || 'meta/llama-3.3-70b-instruct' });
  }
  if (envKey(env, 'OPENROUTER_API_KEY')) {
    list.push({ name: 'openrouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', key: envKey(env, 'OPENROUTER_API_KEY'), model: envKey(env, 'TRANSLATE_OPENROUTER_MODEL') || 'qwen/qwen-2.5-72b-instruct:free' });
  }
  if (envKey(env, 'GEMINI_API_KEY')) {
    list.push({ name: 'gemini', kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', key: envKey(env, 'GEMINI_API_KEY'), model: envKey(env, 'TRANSLATE_GEMINI_MODEL') || 'gemini-2.0-flash' });
  }
  return list.filter(function(p) { return !isNarrowTranslateModel(p.model); });
}

function loadCompanionLlm(override) {
  if (override) return override;
  try {
    return require('../companion/dist/services/llm');
  } catch (e) {
    return null;
  }
}

function tryCompanion(prompt, llmOverride) {
  try {
    var llm = loadCompanionLlm(llmOverride);
    if (!llm || typeof llm.askLLM !== 'function') return Promise.resolve(null);
    return llm.askLLM(prompt, { tier: TRANSLATE_TIER, budgetMs: 14000, numPredict: 2500 }).then(function(r) {
      if (!r || !r.text) return null;
      if (isNarrowTranslateModel(r.model)) return null;
      return r.text;
    }).catch(function() { return null; });
  } catch (e) {
    return Promise.resolve(null);
  }
}

function translateMisses(env, lang, texts, llmOverride) {
  if (!texts.length) return Promise.resolve([]);
  var prompt = buildPrompt(lang, texts);
  var timeoutMs = parseInt(env.TRANSLATE_TIMEOUT_MS, 10) > 0 ? parseInt(env.TRANSLATE_TIMEOUT_MS, 10) : 12000;

  function tryProviders(i, providers) {
    if (i >= providers.length) return Promise.resolve(null);
    var p = providers[i];
    if (isNarrowTranslateModel(p.model)) return tryProviders(i + 1, providers);
    var call = p.kind === 'gemini'
      ? geminiChat(p.baseUrl, p.key, p.model, prompt, timeoutMs)
      : openaiChat(p.baseUrl, p.key, p.model, prompt, timeoutMs);
    return call.then(function(raw) {
      var parsed = parseJsonArray(raw, texts.length);
      if (parsed) return parsed;
      return tryProviders(i + 1, providers);
    }).catch(function() { return tryProviders(i + 1, providers); });
  }

  return tryCompanion(prompt, llmOverride).then(function(raw) {
    var parsed = raw ? parseJsonArray(raw, texts.length) : null;
    if (parsed) return parsed;
    return tryProviders(0, configuredProviders(env));
  });
}

function createTranslateRouter(opts) {
  opts = opts || {};
  var db = opts.db;
  var env = opts.env || process.env;
  var llmOverride = opts.llm || null;
  var router = express.Router();
  var limiter = rateLimit({
    windowMs: 60 * 1000,
    max: parseInt(env.TRANSLATE_RATE_PER_MIN, 10) > 0 ? parseInt(env.TRANSLATE_RATE_PER_MIN, 10) : 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { ok: false, error: 'too many translation requests; please slow down' }
  });

  router.use(limiter);
  router.use(express.json({ limit: '32kb' }));

  router.post('/', function(req, res) {
    var v = validateBody(req.body);
    if (v.errors) return res.status(400).json({ ok: false, error: v.errors[0], problems: v.errors });
    var lang = v.value.lang;
    var texts = v.value.texts;

    if (lang === 'en') {
      return res.json({ ok: true, lang: lang, translations: texts, cached: texts.length, misses: 0 });
    }

    lookupCache(db, lang, texts).then(function(cached) {
      var missTexts = [];
      var missIndex = {};
      texts.forEach(function(t) {
        var h = hashText(t);
        if (!has(cached, h) && !has(missIndex, h)) {
          missIndex[h] = missTexts.length;
          missTexts.push(t);
        }
      });

      function reply(map, fallback) {
        var translations = texts.map(function(t) {
          var h = hashText(t);
          return has(map, h) ? map[h] : t;
        });
        if (fallback) return res.json({ ok: false, fallback: true, lang: lang, translations: translations });
        res.json({ ok: true, lang: lang, translations: translations, cached: texts.length - missTexts.length, misses: missTexts.length });
      }

      if (!missTexts.length) return reply(cached, false);

      return translateMisses(env, lang, missTexts, llmOverride).then(function(translated) {
        if (!translated) return reply(cached, true);
        var pairs = [];
        missTexts.forEach(function(t, i) {
          var out = translated[i];
          if (typeof out !== 'string' || !out.trim()) out = t;
          cached[hashText(t)] = out;
          pairs.push({ hash: hashText(t), translated: out });
        });
        return saveCache(db, lang, pairs).then(function() { reply(cached, false); }).catch(function() { reply(cached, false); });
      });
    }).catch(function(err) {
      console.error('[translate] failed:', err && err.message ? err.message : err);
      res.json({ ok: false, fallback: true, lang: lang, translations: texts });
    });
  });

  router.all('/', function(req, res) {
    res.set('Allow', 'POST');
    res.status(405).json({ ok: false, error: 'method not allowed' });
  });

  return router;
}

module.exports = {
  createTranslateRouter: createTranslateRouter,
  LANGS: LANGS,
  _test: {
    validateBody: validateBody,
    hashText: hashText,
    hashTextV1: hashTextV1,
    parseJsonArray: parseJsonArray,
    allowedLang: allowedLang,
    configuredProviders: configuredProviders,
    isNarrowTranslateModel: isNarrowTranslateModel,
    CACHE_PREFIX: CACHE_PREFIX,
    TRANSLATE_TIER: TRANSLATE_TIER
  }
};
