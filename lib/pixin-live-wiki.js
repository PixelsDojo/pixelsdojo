// Live published wiki index for Pixin. Reads the site SQLite database (sqlite3),
// never the companion pixels-assistant.db. Drafts are never indexed.
// Site rules: no template literals, no optional chaining, hasOwnProperty for keys.

'use strict';

var cheerio = require('cheerio');

var STATIC_PAGES = [
  {
    slug: 'planting-guide',
    title: 'Planting Guide',
    url: '/wiki/planting-guide',
    category: 'farming',
    summary: 'Full reference for all crops: grow times, seed sources, harvest XP, and land-type requirements.',
    text: 'Planting Guide. Full reference for all crops: grow times, seed sources, harvest XP, and land-type requirements. Covers planting, farming, seeds, harvest, watermint, muckchuck, magnoot, and astracactus.'
  },
  {
    slug: 'recipes',
    title: 'Recipes',
    url: '/wiki/recipes',
    category: 'crafting',
    summary: 'Searchable recipe database: all craftable items, their ingredients, stations, and skill levels.',
    text: 'Recipes. Searchable recipe database: all craftable items, their ingredients, stations, and skill levels. Covers crafting, cooking, woodwork, metalwork, stoneshaping, planks, and construction powder.'
  },
  {
    slug: 'unlock-guide',
    title: 'Unlock Guide',
    url: '/wiki/unlock-guide',
    category: 'skills',
    summary: 'What each skill unlocks at each level — what you can craft, plant, or mine as you progress.',
    text: 'Unlock Guide. What each skill unlocks at each level — what you can craft, plant, or mine as you progress. Covers unlocks, skill levels, and level requirements.'
  }
];

var dbRef = null;
var cache = { fingerprint: '', docs: [], builtAt: 0 };
var CHECK_MS = 1500;

function htmlToText(html) {
  var $ = cheerio.load('<div id="pxroot">' + String(html || '') + '</div>');
  $('script,style,noscript').remove();
  return $('#pxroot').text().replace(/\s+/g, ' ').trim();
}

function clip(s, max) {
  var t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : t.slice(0, max).trim();
}

function dbAll(sql, params) {
  return new Promise(function(resolve, reject) {
    if (!dbRef) return resolve([]);
    dbRef.all(sql, params || [], function(err, rows) {
      if (err) reject(err);
      else resolve(rows || []);
    });
  });
}

function dbGet(sql, params) {
  return new Promise(function(resolve, reject) {
    if (!dbRef) return resolve(null);
    dbRef.get(sql, params || [], function(err, row) {
      if (err) reject(err);
      else resolve(row || null);
    });
  });
}

function pageUrl(row) {
  var cat = String(row.category || '').toLowerCase();
  if (cat === 'amas') return '/pages/' + row.slug;
  if (cat === 'events') return '/pages/' + row.slug;
  return '/pages/' + row.slug;
}

function toDoc(row) {
  var text = clip(htmlToText(row.content), 4000);
  var summary = clip(row.summary || '', 400);
  if (summary && text.indexOf(summary) === -1) text = summary + ' ' + text;
  return {
    slug: String(row.slug || ''),
    title: String(row.title || ''),
    text: text,
    url: pageUrl(row),
    category: String(row.category || ''),
    summary: summary,
    updatedAt: String(row.updated_at || ''),
    expiresOn: String(row.expires_on || ''),
    eventLocation: String(row.event_location || '')
  };
}

function staticDocs() {
  return STATIC_PAGES.map(function(p) {
    return {
      slug: p.slug,
      title: p.title,
      text: p.text,
      url: p.url,
      category: p.category,
      summary: p.summary,
      updatedAt: 'static',
      expiresOn: '',
      eventLocation: ''
    };
  });
}

function readFingerprint() {
  return dbGet(
    "SELECT COUNT(*) AS n, COALESCE(MAX(updated_at), '') AS m, " +
    "COALESCE(SUM(LENGTH(COALESCE(content, ''))), 0) AS c, " +
    "COALESCE(SUM(LENGTH(COALESCE(title, ''))), 0) AS t, " +
    "COALESCE(SUM(LENGTH(COALESCE(summary, ''))), 0) AS s, " +
    "COALESCE(SUM(LENGTH(COALESCE(expires_on, ''))), 0) AS e " +
    "FROM pages WHERE (status = 'published' OR status IS NULL)",
    []
  ).then(function(row) {
    var n = row && row.n ? row.n : 0;
    var m = row && row.m ? row.m : '';
    var c = row && row.c ? row.c : 0;
    var t = row && row.t ? row.t : 0;
    var s = row && row.s ? row.s : 0;
    var e = row && row.e ? row.e : 0;
    return String(n) + ':' + String(m) + ':' + String(c) + ':' + String(t) + ':' + String(s) + ':' + String(e);
  }).catch(function() {
    return cache.fingerprint || 'err';
  });
}

function rebuild() {
  return dbAll(
    "SELECT slug, title, COALESCE(summary, '') AS summary, COALESCE(category, '') AS category, " +
    "content, COALESCE(updated_at, '') AS updated_at, COALESCE(expires_on, '') AS expires_on, " +
    "COALESCE(event_location, '') AS event_location FROM pages " +
    "WHERE (status = 'published' OR status IS NULL) " +
    "ORDER BY updated_at DESC",
    []
  ).then(function(rows) {
    var docs = staticDocs();
    for (var i = 0; i < rows.length; i++) {
      var d = toDoc(rows[i]);
      if (d.slug && d.title && d.text) docs.push(d);
    }
    cache.docs = docs;
    cache.builtAt = Date.now();
    return docs;
  }).catch(function(err) {
    console.warn('[pixin-live-wiki] rebuild failed:', err && err.message ? err.message : err);
    if (!cache.docs.length) cache.docs = staticDocs();
    return cache.docs;
  });
}

function refreshIfNeeded(force) {
  if (!dbRef) {
    cache.docs = staticDocs();
    return Promise.resolve(cache.docs);
  }
  var now = Date.now();
  if (!force && cache.docs.length && (now - cache.builtAt) < 200) {
    return Promise.resolve(cache.docs);
  }
  return readFingerprint().then(function(fp) {
    if (!force && fp === cache.fingerprint && cache.docs.length) {
      cache.builtAt = Date.now();
      return cache.docs;
    }
    cache.fingerprint = fp;
    return rebuild();
  });
}

function start(db) {
  dbRef = db;
  cache = { fingerprint: '', docs: staticDocs(), builtAt: 0 };
  return refreshIfNeeded(true);
}

function invalidate() {
  cache.fingerprint = '';
  cache.builtAt = 0;
  return refreshIfNeeded(true);
}

function getDocs() {
  // Synchronous snapshot for the companion search path. A background refresh
  // keeps it current; fingerprint checks also run on the timer below.
  if (dbRef && (Date.now() - cache.builtAt) >= CHECK_MS) {
    refreshIfNeeded(false);
  }
  return cache.docs.slice();
}

function getDocsAsync() {
  return refreshIfNeeded(false);
}

var timer = setInterval(function() {
  if (dbRef) refreshIfNeeded(false);
}, 5000);
if (timer.unref) timer.unref();

module.exports = {
  start: start,
  invalidate: invalidate,
  getDocs: getDocs,
  getDocsAsync: getDocsAsync,
  htmlToText: htmlToText
};
