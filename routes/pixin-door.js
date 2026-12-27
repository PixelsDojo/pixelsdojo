// ─────────────────────────────────────────────────────────────
// routes/pixin-door.js — the Pixin wiki door  (/api/pixin/*)
// ─────────────────────────────────────────────────────────────
// Lets Pixin (the Pixels Dojo AI wiki assistant, a separate Railway service) read the wiki and the game
// knowledge, create wiki DRAFTS, and publish his own drafts when the owner allows it.
//
//   READ   GET  /wiki/search   published pages only (empty q = list them)
//          GET  /wiki/page/:slug   one published page as plain text + headings + links
//          GET  /game/lookup?q=    the site's own game-knowledge engine, code-written answers only (no language
//                                  model), with named sources
//   WRITE  POST /wiki/drafts   create a draft. The server forces status='draft' and the author (the "Pixin" user,
//                              is_admin=0). Any "status"/"author" field is refused. PUT/PATCH/DELETE stay blocked.
//          GET  /wiki/drafts   Pixin's own pages and their status (so he can see what was approved)
//          GET  /settings      publish_mode (off | approval | auto), daily_publish_limit, published_today
//          POST /wiki/drafts/:id/publish   publish ONE of Pixin's own drafts, gated by publish_mode and the daily cap.
//                              Never publishes or changes a page authored by anyone else.
//   EDITS  POST /wiki/suggestions   a SUGGESTED edit to an existing page (exact-text replace / insert / summary). Stored as pending; nothing on the page changes until the owner
//          approves it in /admin/suggestions. GET /wiki/suggestions lists Pixin's own with their status. At most 5 a day, 2 pending per page.
//   IMAGES POST /images   a picture for an article draft (checked, renamed, stored in the page-image folder); drafts use it in an img block
//   INBOX  POST /inbox/amas  POST /inbox/state  GET /inbox/pending  GET /inbox/file/:id  POST /inbox/ack   what the owner sends from /admin (transcripts, voice examples,
//          creators, answers, articles with files); nothing here can touch the wiki
//   PICKS  GET  /picks   recent Dojo Picks (so Pixin does not nominate a duplicate)
//          POST /picks   feature one X post after the same pixin_publish_mode gate as wiki publishing
//   CODES  GET  /creator-codes   active verified creators and their in-game codes (read-only)
//
// Auth: Authorization: Bearer <PIXIN_WIKI_TOKEN>. Off (not mounted) unless the token is set and at least 32 chars.
// Constant-time compare, stray spaces/quotes tolerated, bad-token limiter, request limiter, audit table.
// PIXIN_DOOR_PRIVATE_ONLY=1 also refuses anything that came through the public edge (Railway private network only).
//
// Site rules for this file: no template literals, no optional chaining, hasOwnProperty for key checks,
// no DROP, CREATE TABLE IF NOT EXISTS only (the table lives in database.js).

'use strict';

var crypto = require('crypto');
var fs = require('fs');
var path = require('path');
var express = require('express');
var cheerio = require('cheerio');
var suggestions = require('./page-suggestions');
var bcrypt = require('bcrypt');

var PIXIN_EMAIL = 'pixin@bot.invalid';
var PIXIN_USERNAMES = ['pixin', 'pixin-bot', 'pixin-wiki-bot'];
var DEFAULT_SITE_BASE = 'https://www.pixelsdojo.xyz';
var MIN_TOKEN_CHARS = 32;
var IMG_SRC_RE = /^\/images\/pages\/pixin-[0-9a-f]{16}\.(jpg|png|webp|gif)$/;
var MAX_IMAGES_PER_DRAFT = 12;
var YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
var MAX_VIDEOS_PER_DRAFT = 3;
var PUBLISH_MODES = ['off', 'approval', 'auto'];
var PUBLISH_MODE_KEY = 'pixin_publish_mode';
var APPROVED_BY = ['telegram', 'auto'];

var RESERVED_SLUGS = ['terravilla-map-guide', 'start-here', 'planting-guide', 'recipes', 'unlock-guide', 'home', 'index'];
var RESERVED_SLUG_PREFIXES = ['ama-'];

var DIFFICULTIES = ['Beginner', 'Intermediate', 'Advanced'];
var ALLOWED_DRAFT_KEYS = ['title', 'summary', 'category', 'difficulty', 'keywords', 'blocks', 'sources', 'idempotency_key'];
// fields that would let a caller publish, impersonate or overwrite: refused by name with a clear message
var FORBIDDEN_DRAFT_KEYS = ['status', 'author', 'author_id', 'authorId', 'user', 'user_id', 'is_admin', 'published', 'publish',
  'id', 'slug', 'created_at', 'updated_at', 'views', 'upvotes', 'downvotes', 'screenshots', 'content', 'pro_tips', 'html'];

function has(obj, key) { return Object.prototype.hasOwnProperty.call(obj, key); }

// ── token ──────────────────────────────────────────────────────────────────────────────────────────────────
function cleanToken(value) {
  var v = String(value === undefined || value === null ? '' : value).trim();
  while (v.length >= 2 && ((v.charAt(0) === '"' && v.charAt(v.length - 1) === '"') || (v.charAt(0) === "'" && v.charAt(v.length - 1) === "'"))) {
    v = v.slice(1, -1).trim();
  }
  return v;
}

// compare digests, so the length of the secret never shows in the timing
function safeEqual(a, b) {
  var ha = crypto.createHash('sha256').update(String(a)).digest();
  var hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function bearerFrom(req) {
  var h = req.headers.authorization;
  if (typeof h !== 'string') return null;
  var m = /^\s*Bearer\s+(.+)$/i.exec(h);
  return m ? cleanToken(m[1]) : null;
}

// ── small fixed-window counters ────────────────────────────────────────────────────────────────────────────────
function makeCounter(max, windowMs) {
  var map = new Map();
  var timer = setInterval(function() {
    var now = Date.now();
    map.forEach(function(v, k) { if (now > v.resetAt) map.delete(k); });
  }, windowMs);
  if (timer.unref) timer.unref();
  return {
    hit: function(key) {
      var now = Date.now();
      var e = map.get(key);
      if (!e || now > e.resetAt) { e = { n: 0, resetAt: now + windowMs }; map.set(key, e); }
      e.n++;
      return e.n <= max;
    },
    over: function(key) {
      var e = map.get(key);
      return !!(e && Date.now() <= e.resetAt && e.n >= max);
    },
    retryAfter: function(key) {
      var e = map.get(key);
      return e ? Math.max(1, Math.ceil((e.resetAt - Date.now()) / 1000)) : 1;
    }
  };
}

// ── text helpers ─────────────────────────────────────────────────────────────────────────────────────────────
function stripControl(s) { return String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ''); }

function escHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function htmlToText(html) {
  var $ = cheerio.load('<div id="pxroot">' + String(html || '') + '</div>');
  $('script,style,noscript').remove();
  return $('#pxroot').text().replace(/\s+/g, ' ').trim();
}

function headingsOf(html) {
  var $ = cheerio.load('<div id="pxroot">' + String(html || '') + '</div>');
  var out = [];
  $('#pxroot h1, #pxroot h2, #pxroot h3, #pxroot h4').each(function() {
    var t = $(this).text().replace(/\s+/g, ' ').trim();
    if (t) out.push({ level: Number(this.name.charAt(1)), text: t.slice(0, 160) });
  });
  return out.slice(0, 60);
}

function linksOf(html) {
  var $ = cheerio.load('<div id="pxroot">' + String(html || '') + '</div>');
  var out = [];
  $('#pxroot a[href]').each(function() {
    var href = String($(this).attr('href') || '').trim();
    if (href) out.push({ href: href.slice(0, 300), text: $(this).text().replace(/\s+/g, ' ').trim().slice(0, 100) });
  });
  return out.slice(0, 80);
}

function wordCount(text) { return text ? text.split(/\s+/).filter(Boolean).length : 0; }

function snippetFor(text, terms) {
  var low = text.toLowerCase();
  var at = -1;
  for (var i = 0; i < terms.length; i++) {
    var p = low.indexOf(terms[i]);
    if (p !== -1 && (at === -1 || p < at)) at = p;
  }
  var start = at === -1 ? 0 : Math.max(0, at - 50);
  var out = text.slice(start, start + 180).trim();
  return (start > 0 ? '... ' : '') + out + (start + 180 < text.length ? ' ...' : '');
}

function likeEscape(s) { return s.replace(/[\\%_]/g, function(c) { return '\\' + c; }); }

function searchTerms(q) {
  var words = String(q || '').toLowerCase().split(/[^a-z0-9']+/).filter(function(w) { return w.length >= 2; });
  return words.slice(0, 6);
}

// ── slugs ──────────────────────────────────────────────────────────────────────────────────────────────────────
function slugify(title) {
  var s = String(title || '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  s = s.slice(0, 70).replace(/-+$/g, '');
  return s || 'pixin-draft';
}

function normalizePublishMode(value) {
  var s = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  return PUBLISH_MODES.indexOf(s) !== -1 ? s : 'approval';
}

// X handle: strip every leading @, trim, lowercase. Stored without @.
function normalizeXHandle(raw) {
  var s = String(raw === undefined || raw === null ? '' : raw).trim();
  while (s.charAt(0) === '@') s = s.slice(1).trim();
  return s.toLowerCase();
}

function isValidXHandle(handle) {
  return /^[a-z0-9_]{1,50}$/.test(String(handle || ''));
}

function cleanCreatorField(raw, max) {
  return stripControl(String(raw === undefined || raw === null ? '' : raw)).replace(/\s+/g, ' ').trim().slice(0, max);
}

function parseCreatorCodeInput(body) {
  var errors = [];
  var src = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  var handle = normalizeXHandle(has(src, 'x_handle') ? src.x_handle : '');
  if (!handle) errors.push('X handle is required');
  else if (!isValidXHandle(handle)) errors.push('X handle must be 1 to 50 letters, digits or underscores');
  var displayName = cleanCreatorField(has(src, 'display_name') ? src.display_name : '', 80);
  if (!displayName) errors.push('Display name is required');
  var creatorCode = cleanCreatorField(has(src, 'creator_code') ? src.creator_code : '', 40);
  if (!creatorCode) errors.push('Creator code is required');
  else if (!/^[A-Za-z0-9_-]{1,40}$/.test(creatorCode)) errors.push('Creator code must be 1 to 40 letters, digits, hyphens or underscores');
  var platform = cleanCreatorField(has(src, 'platform') ? src.platform : 'x', 20).toLowerCase() || 'x';
  if (!/^[a-z0-9_-]{1,20}$/.test(platform)) errors.push('Platform must be 1 to 20 letters, digits, hyphens or underscores');
  var notes = cleanCreatorField(has(src, 'notes') ? src.notes : '', 400);
  var active = 1;
  if (has(src, 'active')) {
    var a = String(src.active).trim().toLowerCase();
    active = (a === '0' || a === 'false' || a === 'off' || a === '') ? 0 : 1;
  }
  if (errors.length) return { errors: errors };
  return { value: { x_handle: handle, display_name: displayName, creator_code: creatorCode, platform: platform, notes: notes, active: active } };
}

function dailyPublishLimitFrom(env) {
  var n = parseInt((env || {}).PIXIN_DAILY_PUBLISH_LIMIT, 10);
  return n > 0 ? n : 10;
}

function isReservedSlug(slug) {
  if (RESERVED_SLUGS.indexOf(slug) !== -1) return true;
  for (var i = 0; i < RESERVED_SLUG_PREFIXES.length; i++) {
    if (slug.indexOf(RESERVED_SLUG_PREFIXES[i]) === 0) return true;
  }
  return false;
}

// ── draft body: structured blocks in, safe HTML out. Raw HTML is never accepted. ─────────────────────────────────
var LINK_RE = /\[([^\]\n]{1,100})\]\(([^)\s]{1,300})\)/g;

function isInternalUrl(u) {
  if (u.indexOf('//') === 0) return false;
  if (u.charAt(0) === '/') return true;
  return /^https:\/\/(www\.)?pixelsdojo\.xyz(\/|$)/i.test(u);
}

// text with [label](url) links to pixelsdojo.xyz and **bold**; everything else is escaped
function inlineHtml(text, errors, where) {
  var out = '';
  var last = 0;
  var m;
  LINK_RE.lastIndex = 0;
  while ((m = LINK_RE.exec(text)) !== null) {
    out += boldHtml(escHtml(text.slice(last, m.index)));
    if (isInternalUrl(m[2])) {
      out += '<a href="' + escHtml(m[2]) + '">' + escHtml(m[1]) + '</a>';
    } else {
      errors.push(where + ': links in the body must point to pixelsdojo.xyz pages (put outside links in "sources")');
      out += escHtml(m[1]);
    }
    last = m.index + m[0].length;
  }
  out += boldHtml(escHtml(text.slice(last)));
  return out;
}

function boldHtml(escaped) { return escaped.replace(/\*\*([^*]{1,100})\*\*/g, '<strong>$1</strong>'); }

function strField(v, min, max, name, errors) {
  if (typeof v !== 'string') { errors.push(name + ' must be text'); return ''; }
  var s = stripControl(v).trim();
  if (s.length < min) errors.push(name + ' must be at least ' + min + ' characters');
  if (s.length > max) errors.push(name + ' must be at most ' + max + ' characters');
  return s;
}

function buildBody(blocks, sources, errors, imgOk) {
  var html = '';
  var imgCount = 0;
  var videoCount = 0;
  var plain = '';
  var hasH2 = false;
  if (!Array.isArray(blocks) || blocks.length === 0) { errors.push('blocks must be a non-empty list'); return { html: '', plain: '' }; }
  if (blocks.length > 80) errors.push('at most 80 blocks');
  blocks.slice(0, 80).forEach(function(b, i) {
    var where = 'blocks[' + i + ']';
    if (!b || typeof b !== 'object' || Array.isArray(b)) { errors.push(where + ' must be an object'); return; }
    var type = b.type;
    if (type === 'h2' || type === 'h3') {
      var h = strField(b.text, 3, 120, where + '.text', errors);
      if (type === 'h2') hasH2 = true;
      html += '<' + type + '>' + escHtml(h) + '</' + type + '>\n';
      plain += h + '\n';
    } else if (type === 'p' || type === 'tldr') {
      var t = strField(b.text, 1, 1500, where + '.text', errors);
      var inner = inlineHtml(t, errors, where);
      html += type === 'tldr' ? '<p><strong>TL;DR:</strong> ' + inner + '</p>\n' : '<p>' + inner + '</p>\n';
      plain += t + '\n';
    } else if (type === 'ul' || type === 'ol') {
      if (!Array.isArray(b.items) || b.items.length === 0 || b.items.length > 30) { errors.push(where + '.items must be 1 to 30 lines'); return; }
      html += '<' + type + '>\n';
      b.items.forEach(function(it, j) {
        var li = strField(it, 1, 300, where + '.items[' + j + ']', errors);
        html += '  <li>' + inlineHtml(li, errors, where + '.items[' + j + ']') + '</li>\n';
        plain += li + '\n';
      });
      html += '</' + type + '>\n';
    } else if (type === 'img') {
      // a picture that came through POST /images (the file must exist on the site): the owner's own screenshots, placed in the article
      var src = typeof b.src === 'string' ? b.src : '';
      if (!IMG_SRC_RE.test(src)) { errors.push(where + '.src must be an address returned by the door\'s image upload'); return; }
      if (typeof imgOk !== 'function' || !imgOk(src)) { errors.push(where + '.src is not a picture uploaded through the door'); return; }
      if (++imgCount > MAX_IMAGES_PER_DRAFT) { errors.push('at most ' + MAX_IMAGES_PER_DRAFT + ' pictures in one draft'); return; }
      var alt = strField(b.alt, 3, 160, where + '.alt', errors);
      var cap = b.caption === undefined || b.caption === null || b.caption === '' ? '' : strField(b.caption, 1, 200, where + '.caption', errors);
      html += '<p><img src="' + src + '" alt="' + escHtml(alt) + '" loading="lazy"></p>\n';
      if (cap) html += '<p><em>' + inlineHtml(cap, errors, where + '.caption') + '</em></p>\n';
      plain += alt + '\n';
    } else if (type === 'youtube') {
      // a YouTube video: ONLY the 11-character video ID is accepted and stored (as the plain line [[youtube:ID|caption]]); the page view builds the embed
      if (typeof b.id !== 'string' || !YOUTUBE_ID_RE.test(b.id)) { errors.push(where + '.id must be the 11-character YouTube video ID (letters, digits, - and _)'); return; }
      if (++videoCount > MAX_VIDEOS_PER_DRAFT) { errors.push('at most ' + MAX_VIDEOS_PER_DRAFT + ' videos in one draft'); return; }
      var vcap = b.caption === undefined || b.caption === null || b.caption === '' ? '' : strField(b.caption, 1, 200, where + '.caption', errors);
      if (/[\[\]|<>]/.test(vcap)) { errors.push(where + '.caption cannot contain [ ] | < >'); return; }
      html += '<p>[[youtube:' + b.id + (vcap ? '|' + escHtml(vcap) : '') + ']]</p>\n';
      plain += (vcap || 'video') + '\n';
    } else {
      errors.push(where + '.type must be one of h2, h3, p, tldr, ul, ol, img, youtube');
    }
  });
  if (!hasH2) errors.push('blocks must contain at least one h2 heading');
  if (Array.isArray(sources) && sources.length) {
    html += '<h2>Sources</h2>\n<ul>\n';
    sources.forEach(function(s) {
      html += '  <li><a href="' + escHtml(s.url) + '" target="_blank" rel="noopener nofollow">' + escHtml(s.label) + '</a></li>\n';
    });
    html += '</ul>\n';
  }
  return { html: html, plain: plain };
}

function validateDraft(body, categories, imgOk) {
  var errors = [];
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { errors: ['the body must be a JSON object'] };
  Object.keys(body).forEach(function(k) {
    if (FORBIDDEN_DRAFT_KEYS.indexOf(k) !== -1) errors.push('"' + k + '" is not accepted: Pixin can only create drafts, and the server sets the status and the author');
    else if (ALLOWED_DRAFT_KEYS.indexOf(k) === -1) errors.push('unknown field "' + k + '"');
  });
  if (errors.length) return { errors: errors };

  var title = strField(body.title, 6, 120, 'title', errors);
  var summary = strField(body.summary, 40, 160, 'summary (it becomes the meta description)', errors);
  var category = typeof body.category === 'string' ? stripControl(body.category).trim() : '';
  if (categories.indexOf(category) === -1) errors.push('category must be one of: ' + categories.join(', '));
  var difficulty = body.difficulty === undefined ? 'Beginner' : body.difficulty;
  if (DIFFICULTIES.indexOf(difficulty) === -1) errors.push('difficulty must be one of: ' + DIFFICULTIES.join(', '));

  var keywords = [];
  if (body.keywords !== undefined) {
    if (!Array.isArray(body.keywords) || body.keywords.length > 12) errors.push('keywords must be a list of at most 12');
    else body.keywords.forEach(function(k, i) {
      var kw = typeof k === 'string' ? stripControl(k).trim() : '';
      if (kw.length < 2 || kw.length > 40 || !/^[A-Za-z0-9][A-Za-z0-9 '&-]*$/.test(kw)) errors.push('keywords[' + i + '] must be 2 to 40 plain characters');
      else keywords.push(kw);
    });
  }

  var sources = [];
  if (body.sources !== undefined) {
    if (!Array.isArray(body.sources) || body.sources.length > 10) errors.push('sources must be a list of at most 10');
    else body.sources.forEach(function(s, i) {
      var label = s && typeof s.label === 'string' ? stripControl(s.label).trim() : '';
      var url = s && typeof s.url === 'string' ? s.url.trim() : '';
      if (label.length < 2 || label.length > 80) errors.push('sources[' + i + '].label must be 2 to 80 characters');
      else if (!/^https:\/\/[A-Za-z0-9.-]+(\/[^\s"'<>]*)?$/.test(url) || url.length > 300) errors.push('sources[' + i + '].url must be an https link');
      else sources.push({ label: label, url: url });
    });
  }

  var idem = '';
  if (body.idempotency_key !== undefined) {
    if (typeof body.idempotency_key !== 'string' || !/^[A-Za-z0-9_.:-]{4,80}$/.test(body.idempotency_key)) errors.push('idempotency_key must be 4 to 80 letters, digits or _ . : -');
    else idem = body.idempotency_key;
  }

  var built = buildBody(body.blocks, sources, errors, imgOk);
  if (!errors.length) {
    if (built.plain.replace(/\s+/g, ' ').trim().length < 150) errors.push('the body is too short (at least 150 characters of text)');
    if (built.html.length > 60000) errors.push('the body is too long (60,000 characters of HTML at most)');
  }
  if (errors.length) return { errors: errors };
  return { value: { title: title, summary: summary, category: category, difficulty: difficulty, keywords: keywords.join(', '),
    html: built.html, idem: idem } };
}

// ── the door ─────────────────────────────────────────────────────────────────────────────────────────────────────────
function createPixinDoor(opts) {
  var env = opts.env || process.env;
  var db = opts.db;
  var siteBase = String(env.PIXIN_SITE_BASE_URL || DEFAULT_SITE_BASE).replace(/\/+$/, '');
  var token = cleanToken(env.PIXIN_WIKI_TOKEN);
  var out = { enabled: false, reason: '', router: null, _internals: { cleanToken: cleanToken, safeEqual: safeEqual, slugify: slugify, validateDraft: validateDraft } };

  if (!token) { out.reason = 'PIXIN_WIKI_TOKEN is not set'; return out; }
  if (token.length < MIN_TOKEN_CHARS) { out.reason = 'PIXIN_WIKI_TOKEN is shorter than ' + MIN_TOKEN_CHARS + ' characters'; return out; }

  var privateOnly = String(env.PIXIN_DOOR_PRIVATE_ONLY || '').trim() === '1';
  var perMinute = parseInt(env.PIXIN_DOOR_RATE_PER_MIN, 10) > 0 ? parseInt(env.PIXIN_DOOR_RATE_PER_MIN, 10) : 60;
  var dailyDrafts = parseInt(env.PIXIN_DOOR_DAILY_DRAFTS, 10) > 0 ? parseInt(env.PIXIN_DOOR_DAILY_DRAFTS, 10) : 20;
  var requestCounter = makeCounter(perMinute, 60 * 1000);
  var badTokenCounter = makeCounter(10, 15 * 60 * 1000);
  var pixinUserId = null;
  var imageDir = String(opts.imageDir || env.PIXIN_PAGE_IMAGES_DIR || '/app/data/images/pages');
  var dailyImages = parseInt(env.PIXIN_DOOR_DAILY_IMAGES, 10) > 0 ? parseInt(env.PIXIN_DOOR_DAILY_IMAGES, 10) : 60;
  var dailyPublishes = dailyPublishLimitFrom(env);
  try { fs.mkdirSync(imageDir, { recursive: true }); } catch (e) { /* the upload then answers with an error */ }
  function imgOk(src) {
    if (!IMG_SRC_RE.test(src)) return false;
    try { return fs.statSync(path.join(imageDir, path.basename(src))).isFile(); } catch (e) { return false; }
  }

  function dbAll(sql, params) {
    return new Promise(function(resolve, reject) { db.all(sql, params || [], function(err, rows) { if (err) reject(err); else resolve(rows || []); }); });
  }
  function dbGet(sql, params) {
    return new Promise(function(resolve, reject) { db.get(sql, params || [], function(err, row) { if (err) reject(err); else resolve(row || null); }); });
  }
  function dbRun(sql, params) {
    return new Promise(function(resolve, reject) { db.run(sql, params || [], function(err) { if (err) reject(err); else resolve({ lastID: this.lastID, changes: this.changes }); }); });
  }

  function audit(action, detail, ip, ok, idem) {
    db.run('INSERT INTO pixin_door_audit (action, detail, ip, ok, idem) VALUES (?, ?, ?, ?, ?)',
      [action, String(detail || '').slice(0, 200), String(ip || '').slice(0, 64), ok ? 1 : 0, idem || null], function() { /* best effort */ });
  }

  // keep the audit table small: rows older than 90 days go
  function prune() { db.run("DELETE FROM pixin_door_audit WHERE ts < datetime('now', '-90 days')", [], function() { /* best effort */ }); }
  setTimeout(prune, 15000).unref();
  setInterval(prune, 24 * 60 * 60 * 1000).unref();

  function getPixinUserId() {
    if (pixinUserId) return Promise.resolve(pixinUserId);
    return dbGet('SELECT id, is_admin FROM users WHERE email = ?', [PIXIN_EMAIL]).then(function(u) {
      if (u) {
        if (u.is_admin) throw new Error('the Pixin user has admin rights; refusing to write as it');
        pixinUserId = u.id;
        return pixinUserId;
      }
      return pickUsername(0).then(function(username) {
        var secret = crypto.randomBytes(48).toString('hex');   // never stored anywhere: nobody can log in as Pixin
        return bcrypt.hash(secret, 10).then(function(hash) {
          return dbRun('INSERT OR IGNORE INTO users (username, email, password, display_name, bio, is_admin) VALUES (?, ?, ?, ?, ?, 0)',
            [username, PIXIN_EMAIL, hash, 'Pixin', "Pixels Dojo's bunny ninja wiki assistant. Writes drafts only; every draft is reviewed before it goes live."]);
        });
      }).then(function() {
        return dbGet('SELECT id, is_admin FROM users WHERE email = ?', [PIXIN_EMAIL]);
      }).then(function(u2) {
        if (!u2 || u2.is_admin) throw new Error('could not create the Pixin user');
        pixinUserId = u2.id;
        return pixinUserId;
      });
    });
  }

  function pickUsername(i) {
    if (i >= PIXIN_USERNAMES.length) return Promise.reject(new Error('no free username for the Pixin user'));
    return dbGet('SELECT id FROM users WHERE username = ?', [PIXIN_USERNAMES[i]]).then(function(row) {
      return row ? pickUsername(i + 1) : PIXIN_USERNAMES[i];
    });
  }

  function categoriesList() {
    return dbAll("SELECT DISTINCT category FROM pages WHERE category IS NOT NULL AND category != '' ORDER BY category", []).then(function(rows) {
      return rows.map(function(r) { return r.category; });
    });
  }

  function readPublishMode() {
    return dbGet('SELECT value FROM site_settings WHERE key = ?', [PUBLISH_MODE_KEY]).then(function(row) {
      return normalizePublishMode(row && row.value);
    }).catch(function() { return 'approval'; });
  }

  function publishedToday() {
    return dbGet("SELECT COUNT(*) AS n FROM pixin_door_audit WHERE action = 'draft_publish' AND ok = 1 AND ts > datetime('now', '-1 day')", []).then(function(r) {
      return r && r.n ? r.n : 0;
    });
  }

  function uniqueSlug(base) {
    var root = isReservedSlug(base) ? base + '-pixin' : base;
    function tryN(n) {
      var candidate = n === 1 ? root : root.slice(0, 66) + '-' + n;
      if (isReservedSlug(candidate)) return tryN(n + 1);
      return dbGet('SELECT id FROM pages WHERE slug = ?', [candidate]).then(function(row) {
        if (!row) return candidate;
        if (n >= 30) throw new Error('could not find a free slug');
        return tryN(n + 1);
      });
    }
    return tryN(1);
  }

  var router = express.Router();

  router.use(function(req, res, next) {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    next();
  });

  // private-network-only mode: anything that came through the public edge is refused as if the door did not exist
  router.use(function(req, res, next) {
    if (!privateOnly) return next();
    var viaEdge = false;
    Object.keys(req.headers).forEach(function(h) {
      if (h === 'x-forwarded-for' || h === 'x-real-ip' || h === 'x-forwarded-host' || h.indexOf('x-railway-') === 0) viaEdge = true;
    });
    if (viaEdge) { audit('refused_public', req.path, req.ip, false); return res.status(404).json({ error: 'not found' }); }
    next();
  });

  router.use(function(req, res, next) {
    var ip = req.ip || 'unknown';
    if (badTokenCounter.over(ip)) {
      res.set('Retry-After', String(badTokenCounter.retryAfter(ip)));
      return res.status(429).json({ error: 'too many wrong tokens; try again later' });
    }
    var given = bearerFrom(req);
    if (given === null || !safeEqual(given, token)) {
      badTokenCounter.hit(ip);
      audit('bad_token', req.method + ' ' + req.path, ip, false);
      res.set('WWW-Authenticate', 'Bearer');
      return res.status(401).json({ error: 'unauthorized' });
    }
    if (!requestCounter.hit('door')) {
      res.set('Retry-After', String(requestCounter.retryAfter('door')));
      return res.status(429).json({ error: 'slow down: at most ' + perMinute + ' calls a minute' });
    }
    next();
  });

  // ── INBOX (the owner's transcripts): placed before the 128 KB parser, because a transcript is big. Authenticated above like every door call.
  //    POST /inbox/amas   Pixin publishes the AMAs waiting for a transcript (the /admin page lists them)
  //    GET  /inbox/pending   transcripts pasted in /admin, not collected yet (at most 3 at a time)
  //    POST /inbox/ack   Pixin confirms it has the ones with these ids: they are deleted here
  // ── IMAGES: POST /images  the picture as the request body, Content-Type image/png|jpeg|webp|gif, at most 5 MB. The server checks the first bytes, names the file itself
  //    (pixin-<random>.<ext>) in the site's page-image folder and returns its address; a draft can then use it in an {"type":"img","src":...,"alt":...} block.
  var IMAGE_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };
  function imageKind(buf) {
    if (buf.length > 12 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
    if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
    if (buf.length > 12 && buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp';
    if (buf.length > 6 && buf.slice(0, 4).toString() === 'GIF8') return 'image/gif';
    return '';
  }
  router.all('/images', onlyMethods(['POST']), express.raw({ type: Object.keys(IMAGE_TYPES), limit: '5mb' }), function(req, res) {
    var body = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0) return res.status(415).json({ error: 'send the picture as the request body with Content-Type image/png, image/jpeg, image/webp or image/gif' });
    var kind = imageKind(body);
    var declared = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!kind || kind !== declared) return res.status(400).json({ error: 'the file is not a ' + declared + ' picture' });
    dbGet("SELECT COUNT(*) AS n FROM pixin_door_audit WHERE action = 'image_upload' AND ok = 1 AND ts > datetime('now', '-1 day')").then(function(r) {
      if (r && r.n >= dailyImages) return res.status(429).json({ error: 'daily picture limit reached (' + dailyImages + '); try tomorrow' });
      var name = 'pixin-' + crypto.randomBytes(8).toString('hex') + '.' + IMAGE_TYPES[kind];
      return new Promise(function(resolve, reject) {
        fs.writeFile(path.join(imageDir, name), body, { flag: 'wx' }, function(err) { if (err) reject(err); else resolve(); });
      }).then(function() {
        audit('image_upload', name + ':' + body.length, req.ip, true);
        res.status(201).json({ ok: true, url: '/images/pages/' + name, bytes: body.length });
      });
    }).catch(function(err) { fail(res, err, 'image_upload', req.ip); });
  });

  var inboxJson = express.json({ limit: '128kb' });
  router.all('/inbox/amas', onlyMethods(['POST']), inboxJson, function(req, res) {
    var list = req.body && Array.isArray(req.body.amas) ? req.body.amas : null;
    if (!list || list.length > 50) return res.status(400).json({ error: 'amas must be a list of at most 50 items' });
    var clean = [];
    for (var i = 0; i < list.length; i++) {
      var a = list[i] || {};
      var n = parseInt(a.n, 10);
      if (!(n > 0)) return res.status(400).json({ error: 'every AMA needs a number n' });
      clean.push({ n: n, title: stripControl(String(a.title || '')).slice(0, 200), stream: stripControl(String(a.stream || '')).slice(0, 60), link: stripControl(String(a.link || '')).slice(0, 300),
        status: ['waiting', 'got', 'done', 'skipped'].indexOf(a.status) !== -1 ? a.status : 'waiting', date: /^\d{4}-\d{2}-\d{2}$/.test(String(a.date || '')) ? String(a.date) : '' });
    }
    dbRun("INSERT INTO pixin_state (key, value, updated) VALUES ('amas_waiting', ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = CURRENT_TIMESTAMP",
      [JSON.stringify(clean)]).then(function() {
      audit('inbox_amas', String(clean.length), req.ip, true);
      res.json({ ok: true, count: clean.length });
    }).catch(function(err) { fail(res, err, 'inbox_amas', req.ip); });
  });
  // POST /inbox/state  Pixin publishes small facts for the admin page: the open questions, the creator list (replaces the stored value for that key)
  var STATE_KEYS = ['amas_waiting', 'open_questions', 'creators', 'ready_posts', 'community_requests'];
  // community_requests: the approved snapshot behind the public /community-requests page. Only fields made by CODE are kept (no model-written text, nothing about who
  // wrote a request): a meta line {kind:'meta', as_of, open_total} and requests {kind:'request', section, title, votes, comments, date}. Anything else is dropped.
  var COMMUNITY_SECTIONS = ['top', 'new', 'progress', 'funded'];
  function cleanCommunity(value) {
    if (value.length > 60) return { error: 'community_requests: at most 60 items' };
    var out = [];
    var metas = 0;
    for (var i = 0; i < value.length; i++) {
      var it = value[i] || {};
      if (it.kind === 'meta') {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(it.as_of || ''))) return { error: 'community_requests: the meta line needs as_of as YYYY-MM-DD' };
        if (++metas > 1) return { error: 'community_requests: only one meta line' };
        out.push({ kind: 'meta', as_of: String(it.as_of), open_total: Math.max(0, Math.min(1000000, parseInt(it.open_total, 10) || 0)) });
      } else if (it.kind === 'request') {
        if (COMMUNITY_SECTIONS.indexOf(it.section) === -1) return { error: 'community_requests: section must be one of ' + COMMUNITY_SECTIONS.join(', ') };
        var title = stripControl(String(it.title || '')).replace(/\s+/g, ' ').trim().slice(0, 140);
        if (!title) return { error: 'community_requests: every request needs a title' };
        out.push({ kind: 'request', section: it.section, title: title,
          votes: Math.max(0, Math.min(1000000, parseInt(it.votes, 10) || 0)), comments: Math.max(0, Math.min(1000000, parseInt(it.comments, 10) || 0)),
          date: /^\d{4}-\d{2}-\d{2}$/.test(String(it.date || '')) ? String(it.date) : '' });
      } else {
        return { error: 'community_requests: every item needs kind meta or request' };
      }
    }
    return { value: out };
  }
  router.all('/inbox/state', onlyMethods(['POST']), express.json({ limit: '512kb' }), function(req, res) {
    var key = req.body && typeof req.body.key === 'string' ? req.body.key : '';
    if (STATE_KEYS.indexOf(key) === -1) return res.status(400).json({ error: 'key must be one of ' + STATE_KEYS.join(', ') });
    var value = req.body.value;
    if (!Array.isArray(value) || value.length > 200) return res.status(400).json({ error: 'value must be a list of at most 200 items' });
    if (key === 'community_requests') {
      var cleaned = cleanCommunity(value);
      if (cleaned.error) return res.status(400).json({ error: cleaned.error });
      value = cleaned.value;
    }
    var text = JSON.stringify(value);
    if (text.length > 200000) return res.status(400).json({ error: 'value is too large' });
    dbRun("INSERT INTO pixin_state (key, value, updated) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = CURRENT_TIMESTAMP", [key, text]).then(function() {
      audit('inbox_state', key + ':' + value.length, req.ip, true);
      res.json({ ok: true, key: key, count: value.length });
    }).catch(function(err) { fail(res, err, 'inbox_state', req.ip); });
  });
  router.all('/inbox/pending', onlyMethods(['GET']), function(req, res) {
    dbAll("SELECT id, created, kind, ref, title, body FROM pixin_inbox ORDER BY id LIMIT 3").then(function(rows) {
      if (!rows.length) return res.json({ ok: true, items: [] });
      var ids = rows.map(function(r) { return r.id; });
      return dbAll('SELECT id, inbox_id, name, mime, size, where_text, caption FROM pixin_files WHERE inbox_id IN (' + ids.map(function() { return '?'; }).join(',') + ') ORDER BY id', ids).then(function(files) {
        res.json({ ok: true, items: rows.map(function(r) {
          return { id: r.id, created: r.created, kind: r.kind, ref: r.ref, title: r.title, text: r.body,
            files: files.filter(function(f) { return f.inbox_id === r.id; }).map(function(f) { return { id: f.id, name: f.name, mime: f.mime, size: f.size, where: f.where_text || '', caption: f.caption || '' }; }) };
        }) });
      });
    }).catch(function(err) { fail(res, err, 'inbox_pending', req.ip); });
  });
  // one file that came with an item (a Word article, a picture), as the bytes
  router.all('/inbox/file/:id', onlyMethods(['GET']), function(req, res) {
    var id = parseInt(req.params.id, 10);
    if (!(id > 0)) return res.status(400).json({ error: 'bad id' });
    dbGet('SELECT name, mime, data FROM pixin_files WHERE id = ?', [id]).then(function(f) {
      if (!f) return res.status(404).json({ error: 'not found' });
      res.set('Content-Type', f.mime || 'application/octet-stream');
      res.set('Content-Disposition', 'attachment');
      res.send(f.data);
    }).catch(function(err) { fail(res, err, 'inbox_file', req.ip); });
  });
  router.all('/inbox/ack', onlyMethods(['POST']), inboxJson, function(req, res) {
    var ids = req.body && Array.isArray(req.body.ids) ? req.body.ids.map(function(x) { return parseInt(x, 10); }).filter(function(x) { return x > 0; }) : [];
    if (!ids.length || ids.length > 20) return res.status(400).json({ error: 'ids must be a list of 1 to 20 numbers' });
    var marks = ids.map(function() { return '?'; }).join(',');
    dbRun('DELETE FROM pixin_files WHERE inbox_id IN (' + marks + ')', ids).then(function() {
      return dbRun('DELETE FROM pixin_inbox WHERE id IN (' + marks + ')', ids);
    }).then(function(r) {
      audit('inbox_ack', String(ids.length), req.ip, true);
      res.json({ ok: true, deleted: r.changes });
    }).catch(function(err) { fail(res, err, 'inbox_ack', req.ip); });
  });

  router.use(express.json({ limit: '128kb' }));

  function fail(res, err, action, ip) {
    console.error('[pixin-door] ' + action + ' failed:', err && err.message ? err.message : err);
    audit(action, 'error', ip, false);
    return res.status(500).json({ error: 'internal error' });
  }

  function onlyMethods(allowed) {
    return function(req, res, next) {
      if (allowed.indexOf(req.method) !== -1 || (req.method === 'HEAD' && allowed.indexOf('GET') !== -1)) return next();
      res.set('Allow', allowed.join(', '));
      var msg = req.method === 'DELETE' || req.method === 'PUT' || req.method === 'PATCH'
        ? 'drafts cannot be edited or deleted through this door'
        : 'method not allowed';
      return res.status(405).json({ error: msg });
    };
  }

  router.get('/health', function(req, res) {
    var companion = typeof opts.loadCompanion === 'function' ? opts.loadCompanion() : null;
    // the commit this site is running (Railway sets it for a deploy from GitHub): Pixin shows it next to his own so Lizzy can see what is live; 'unknown' when it is not set
    var sha = String(process.env.RAILWAY_GIT_COMMIT_SHA || '').replace(/[^0-9a-f]/gi, '').toLowerCase().slice(0, 7);
    res.json({ ok: true, door: 'pixin', version: 1, game_lookup: !!companion, private_only: privateOnly, daily_draft_limit: dailyDrafts, commit: sha || 'unknown' });
  });

  // ── READ: wiki search / list ──
  router.all('/wiki/search', onlyMethods(['GET']), function(req, res) {
    var q = typeof req.query.q === 'string' ? req.query.q.slice(0, 120) : '';
    var limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);
    var offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    var terms = searchTerms(q);
    var where = "(status = 'published' OR status IS NULL)";
    var params = [];
    terms.forEach(function(t) {
      var like = '%' + likeEscape(t) + '%';
      where += " AND (LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(summary, '')) LIKE ? ESCAPE '\\' OR LOWER(content) LIKE ? ESCAPE '\\')";
      params.push(like, like, like);
    });
    var sql = 'SELECT slug, title, COALESCE(summary, \'\') AS summary, COALESCE(category, \'\') AS category, ' +
      'COALESCE(difficulty, \'Beginner\') AS difficulty, updated_at, content FROM pages WHERE ' + where +
      ' ORDER BY updated_at DESC LIMIT ? OFFSET ?';
    var countSql = 'SELECT COUNT(*) AS n FROM pages WHERE ' + where;
    Promise.all([dbAll(sql, params.concat([limit, offset])), dbGet(countSql, params)]).then(function(r) {
      audit('search', q, req.ip, true);
      res.json({
        query: q, total: r[1] ? r[1].n : 0, limit: limit, offset: offset,
        results: r[0].map(function(p) {
          var text = htmlToText(p.content);
          return { slug: p.slug, title: p.title, summary: p.summary, category: p.category, difficulty: p.difficulty,
            updated_at: p.updated_at, url: siteBase + '/pages/' + p.slug, words: wordCount(text),
            snippet: terms.length ? snippetFor(text, terms) : text.slice(0, 160) };
        })
      });
    }).catch(function(err) { fail(res, err, 'search', req.ip); });
  });

  // ── READ: one published page ──
  router.all('/wiki/page/:slug', onlyMethods(['GET']), function(req, res) {
    var slug = String(req.params.slug || '');
    if (!/^[a-z0-9][a-z0-9-]{0,118}$/.test(slug)) return res.status(404).json({ error: 'not found' });
    dbGet("SELECT slug, title, summary, category, difficulty, content, keywords, created_at, updated_at FROM pages " +
      "WHERE slug = ? AND (status = 'published' OR status IS NULL)", [slug]).then(function(p) {
      audit('page', slug, req.ip, !!p);
      if (!p) return res.status(404).json({ error: 'not found' });
      var text = htmlToText(p.content);
      res.json({
        slug: p.slug, title: p.title, summary: p.summary || '', category: p.category || '', difficulty: p.difficulty || 'Beginner',
        keywords: p.keywords || '', created_at: p.created_at, updated_at: p.updated_at, url: siteBase + '/pages/' + p.slug,
        words: wordCount(text), headings: headingsOf(p.content), links: linksOf(p.content),
        text: text.slice(0, 12000), truncated: text.length > 12000
      });
    }).catch(function(err) { fail(res, err, 'page', req.ip); });
  });

  // ── READ: what the site's own language-model probe found (names and pass/fail only) ──
  // Pixin uses the same provider keys as the website. The website already tests those models every 6 hours; Pixin reuses
  // the result instead of spending the free quota again, and only tests what is specific to him (tool calls). Never a key,
  // never a URL or host, never a key variable name, never text a provider returned: error CLASSES only.
  function errClass(v) { return typeof v === 'string' && /^[a-z0-9-]{1,30}$/.test(v) ? v : null; }
  function isoOrNull(ms) { return ms ? new Date(ms).toISOString() : null; }
  router.all('/llm/probe', onlyMethods(['GET']), function(req, res) {
    var probe = typeof opts.loadProbe === 'function' ? opts.loadProbe() : null;
    audit('llm_probe', '', req.ip, !!(probe && typeof probe.getProbeStatus === 'function'));
    if (!probe || typeof probe.getProbeStatus !== 'function') {
      return res.json({ available: false, reason: 'the site language-model probe is not running on this server', providers: [] });
    }
    var st = probe.getProbeStatus() || {};
    var finished = Number(st.finishedAt) || 0;
    // Which key did the site use for each provider? A keyed fingerprint (HMAC of the key with the door token, cut to 12 hex characters):
    // Pixin recomputes it for his own key and reuses these results only when the two match. It reveals nothing without the token.
    var fps = {};
    try {
      var lp = typeof opts.loadProviders === 'function' ? opts.loadProviders() : null;
      if (lp) lp.loadProviders().forEach(function(p) {
        var k = lp.providerKey(p);
        fps[p.name] = k ? crypto.createHmac('sha256', token).update(k).digest('hex').slice(0, 12) : null;
      });
    } catch (e) { fps = {}; }
    res.json({
      available: true,
      running: !!st.running,
      finished_at: isoOrNull(finished),
      age_s: finished ? Math.max(0, Math.round((Date.now() - finished) / 1000)) : null,
      providers: (Array.isArray(st.providers) ? st.providers : []).slice(0, 12).map(function(p) {
        return {
          name: String(p.name || '').slice(0, 40),
          configured: !!p.configured,
          key_fp: Object.prototype.hasOwnProperty.call(fps, p.name) ? fps[p.name] : null,
          listed: p.listed | 0,
          tested: p.tested | 0,
          error: errClass(p.error),
          retry_at: isoOrNull(Number(p.retryAt) || 0),
          results: (Array.isArray(p.results) ? p.results : []).slice(0, 40).map(function(r) {
            return {
              model: String(r.model || '').slice(0, 120),
              easy_ok: !!r.easyOk, easy_ms: r.easyMs | 0,
              hard_tested: !!r.hardTested, hard_score: r.hardScore | 0, hard_ok: !!r.hardOk, hard_full: !!r.hardFull, hard_ms: r.hardMs | 0,
              error: errClass(r.error), carried: !!r.carried
            };
          })
        };
      })
    });
  });

  // ── READ: the site's own game-knowledge engine, code-written answers only ──
  router.all('/game/lookup', onlyMethods(['GET']), function(req, res) {
    var q = typeof req.query.q === 'string' ? stripControl(req.query.q).trim().slice(0, 300) : '';
    if (q.length < 2) return res.status(400).json({ error: 'q is required' });
    var ws = typeof opts.loadCompanion === 'function' ? opts.loadCompanion() : null;
    if (!ws || typeof ws.handleWebsiteQuestionDetailed !== 'function') return res.status(503).json({ error: 'game knowledge is not available on this server' });
    var timer;
    var timeout = new Promise(function(resolve, reject) { timer = setTimeout(function() { reject(new Error('game lookup timed out')); }, 10000); });
    Promise.race([ws.handleWebsiteQuestionDetailed(q, { codeOnly: true, budgetMs: 8000 }), timeout]).then(function(r) {
      clearTimeout(timer);
      audit('lookup', q, req.ip, true);
      if (r.mode === 'warming') return res.status(503).json({ error: 'the game catalog is still loading; try again in a minute' });
      res.json({ question: q, found: r.mode === 'code', mode: r.mode, answer: String(r.answer || '').slice(0, 2500), sources: r.sources || [] });
    }).catch(function(err) { clearTimeout(timer); fail(res, err, 'lookup', req.ip); });
  });

  // ── WRITE: create a draft / list Pixin's own pages ──
  router.all('/wiki/drafts', onlyMethods(['GET', 'POST']), function(req, res) {
    var ip = req.ip;
    if (req.method === 'GET') {
      return dbGet('SELECT id FROM users WHERE email = ?', [PIXIN_EMAIL]).then(function(u) {
        if (!u) return { rows: [] };
        return dbAll('SELECT id, slug, title, COALESCE(summary, \'\') AS summary, COALESCE(category, \'\') AS category, ' +
          "COALESCE(status, 'published') AS status, created_at, updated_at FROM pages WHERE author_id = ? ORDER BY id DESC LIMIT 100", [u.id])
          .then(function(rows) { return { rows: rows }; });
      }).then(function(r) {
        audit('list_drafts', '', ip, true);
        res.json({ drafts: r.rows.map(function(p) {
          return { id: p.id, slug: p.slug, title: p.title, summary: p.summary, category: p.category, status: p.status,
            created_at: p.created_at, updated_at: p.updated_at, admin_edit_path: '/admin?edit=' + p.id, preview_path: '/pages/' + p.slug,
            public_url: p.status === 'published' ? siteBase + '/pages/' + p.slug : null };
        }) });
      }).catch(function(err) { fail(res, err, 'list_drafts', ip); });
    }

    // POST: create a draft
    categoriesList().then(function(categories) {
      var v = validateDraft(req.body, categories, imgOk);
      if (v.errors) { audit('draft_refused', v.errors[0], ip, false); return res.status(400).json({ error: 'invalid draft', problems: v.errors }); }
      var d = v.value;
      var chain = Promise.resolve(null);
      if (d.idem) {
        chain = dbGet("SELECT detail FROM pixin_door_audit WHERE action = 'draft_create' AND ok = 1 AND idem = ? ORDER BY id DESC LIMIT 1", [d.idem]);
      }
      return chain.then(function(prev) {
        if (prev) {
          var id = parseInt(String(prev.detail).split(':')[0], 10);
          return dbGet('SELECT id, slug, COALESCE(status, \'published\') AS status FROM pages WHERE id = ?', [id]).then(function(p) {
            if (p) return res.json({ ok: true, duplicate: true, id: p.id, slug: p.slug, status: p.status,
              note: 'this idempotency_key was already used; nothing new was created' });
            return create(d, categories);
          });
        }
        return create(d, categories);
      });
    }).catch(function(err) { fail(res, err, 'draft_create', ip); });

    function create(d) {
      return dbGet("SELECT COUNT(*) AS n FROM pixin_door_audit WHERE action = 'draft_create' AND ok = 1 AND ts > datetime('now', '-1 day')", []).then(function(c) {
        if (c && c.n >= dailyDrafts) {
          audit('draft_refused', 'daily limit', ip, false);
          return res.status(429).json({ error: 'daily draft limit reached (' + dailyDrafts + '); try tomorrow' });
        }
        return Promise.all([getPixinUserId(), uniqueSlug(slugify(d.title))]).then(function(r) {
          // status is a literal in the SQL, not a parameter: the server decides, nobody else
          return dbRun("INSERT INTO pages (slug, title, content, category, difficulty, screenshots, summary, author_id, status, keywords, created_at, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, '[]', ?, ?, 'draft', ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)",
            [r[1], d.title, d.html, d.category, d.difficulty, d.summary, r[0], d.keywords || null]).then(function(ins) {
            audit('draft_create', ins.lastID + ':' + r[1], ip, true, d.idem || null);
            res.status(201).json({ ok: true, id: ins.lastID, slug: r[1], status: 'draft', admin_edit_path: '/admin?edit=' + ins.lastID, preview_path: '/pages/' + r[1],
              note: 'Saved as a draft. It is not public until it is published under the site publishing mode.' });
          });
        });
      });
    }
  });

  // ── READ: publishing mode and today's publish count (Pixin checks this before asking for a 1-tap approval) ──
  router.all('/settings', onlyMethods(['GET']), function(req, res) {
    Promise.all([readPublishMode(), publishedToday()]).then(function(r) {
      audit('settings', r[0], req.ip, true);
      res.json({ publish_mode: r[0], daily_publish_limit: dailyPublishes, published_today: r[1] });
    }).catch(function(err) { fail(res, err, 'settings', req.ip); });
  });

  // ── WRITE: publish ONE of Pixin's own drafts. Never a page authored by anyone else. PUT/PATCH/DELETE stay blocked. ──
  router.all('/wiki/drafts/:id/publish', onlyMethods(['POST']), function(req, res) {
    var ip = req.ip;
    var id = parseInt(req.params.id, 10);
    if (!(id > 0)) { audit('publish_refused', 'bad id', ip, false); return res.status(404).json({ error: 'not found' }); }
    var approvedBy = req.body && typeof req.body.approved_by === 'string' ? req.body.approved_by : '';
    if (approvedBy && APPROVED_BY.indexOf(approvedBy) === -1) approvedBy = '';

    dbGet('SELECT id FROM users WHERE email = ?', [PIXIN_EMAIL]).then(function(pixin) {
      return dbGet('SELECT id, slug, status, author_id FROM pages WHERE id = ?', [id]).then(function(page) {
        if (!page) { audit('publish_refused', 'no such page', ip, false); return res.status(404).json({ error: 'not found' }); }
        if (!pixin || page.author_id !== pixin.id) { audit('publish_refused', 'not pixin page ' + id, ip, false); return res.status(403).json({ error: 'not_pixin_page' }); }
        if (page.status !== 'draft') { audit('publish_refused', 'not a draft ' + id, ip, false); return res.status(403).json({ error: 'not_a_draft' }); }
        return Promise.all([readPublishMode(), publishedToday()]).then(function(st) {
          var mode = st[0];
          var today = st[1];
          if (mode === 'off') { audit('publish_refused', 'publishing_disabled', ip, false); return res.status(403).json({ error: 'publishing_disabled' }); }
          if (mode === 'approval' && approvedBy !== 'telegram') { audit('publish_refused', 'approval_required', ip, false); return res.status(403).json({ error: 'approval_required' }); }
          if (mode === 'auto' && approvedBy !== 'telegram' && approvedBy !== 'auto') { audit('publish_refused', 'approval_required', ip, false); return res.status(403).json({ error: 'approval_required' }); }
          if (today >= dailyPublishes) { audit('publish_refused', 'daily limit', ip, false); return res.status(429).json({ error: 'daily publish limit reached (' + dailyPublishes + '); try tomorrow' }); }
          return dbRun("UPDATE pages SET status = 'published', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'draft' AND author_id = ?", [id, pixin.id]).then(function(upd) {
            if (!upd.changes) { audit('publish_refused', 'race ' + id, ip, false); return res.status(403).json({ error: 'not_a_draft' }); }
            audit('draft_publish', id + ':' + page.slug + ':' + approvedBy, ip, true);
            if (typeof opts.onWikiChanged === 'function') { try { opts.onWikiChanged(); } catch (e) { /* index refresh must never undo a publish */ } }
            res.json({ ok: true, id: page.id, slug: page.slug, url: siteBase + '/pages/' + page.slug, status: 'published' });
          });
        });
      });
    }).catch(function(err) { fail(res, err, 'draft_publish', ip); });
  });

  // ── Creator codes: active verified creators Pixin credits on multi-creator event wikis ──
  router.all('/creator-codes', onlyMethods(['GET']), function(req, res) {
    var ip = req.ip;
    dbAll('SELECT x_handle, display_name, creator_code, platform, notes FROM creator_codes WHERE active = 1 ORDER BY x_handle ASC', []).then(function(rows) {
      audit('creator_codes_list', String(rows.length), ip, true);
      res.json({
        ok: true,
        creators: rows.map(function(r) {
          return {
            x_handle: r.x_handle || '',
            display_name: r.display_name || '',
            creator_code: r.creator_code || '',
            platform: r.platform || 'x',
            notes: r.notes || ''
          };
        })
      });
    }).catch(function(err) { fail(res, err, 'creator_codes_list', ip); });
  });

  // ── Dojo Picks: list recent featured tweets, and add one after the publish-mode gate ──
  var PICK_LANGS = ['en', 'tl', 'es', 'pt', 'id', 'fr', 'vi', 'zh', 'ja', 'ko'];
  function parseTweetUrl(raw) {
    var s = String(raw || '').trim();
    var m = /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,50})\/status\/([0-9]{1,25})(?:[/?#].*)?$/i.exec(s);
    if (!m) return null;
    return { username: m[1], id: m[2], url: s.replace(/\?.*$/, '').replace(/#.*$/, '') };
  }
  function findPickByStatus(statusId) {
    return dbAll('SELECT id, tweet_url, tweet_username, week_number, is_winner, language, english_summary FROM featured_tweets', []).then(function(rows) {
      for (var i = 0; i < rows.length; i++) {
        var parsed = parseTweetUrl(rows[i].tweet_url);
        if (parsed && parsed.id === statusId) return rows[i];
      }
      return null;
    });
  }
  router.all('/picks', onlyMethods(['GET', 'POST']), function(req, res) {
    var ip = req.ip;
    if (req.method === 'GET') {
      return dbAll('SELECT id, tweet_url, tweet_username, tweet_snippet, week_number, week_dates, is_winner, language, english_summary, created_at FROM featured_tweets ORDER BY week_number DESC, id DESC LIMIT 100', []).then(function(rows) {
        audit('picks_list', String(rows.length), ip, true);
        res.json({ ok: true, picks: rows.map(function(r) {
          return {
            id: r.id,
            tweet_url: r.tweet_url,
            tweet_username: r.tweet_username || '',
            tweet_snippet: r.tweet_snippet || '',
            week_number: r.week_number,
            week_dates: r.week_dates || '',
            is_winner: !!r.is_winner,
            language: r.language || 'en',
            english_summary: r.english_summary || '',
            created_at: r.created_at
          };
        }) });
      }).catch(function(err) { fail(res, err, 'picks_list', ip); });
    }

    var body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
    if (!body) { audit('picks_refused', 'bad body', ip, false); return res.status(400).json({ error: 'invalid pick' }); }
    var parsed = parseTweetUrl(body.tweet_url);
    if (!parsed) { audit('picks_refused', 'bad tweet_url', ip, false); return res.status(400).json({ error: 'tweet_url must be a valid x.com or twitter.com status URL' }); }
    var username = typeof body.tweet_username === 'string' ? stripControl(body.tweet_username).trim().replace(/^@/, '').slice(0, 50) : parsed.username;
    var snippet = typeof body.tweet_snippet === 'string' ? stripControl(body.tweet_snippet).trim().slice(0, 280) : '';
    var language = typeof body.language === 'string' ? body.language.trim().toLowerCase() : 'en';
    if (PICK_LANGS.indexOf(language) === -1) { audit('picks_refused', 'bad language', ip, false); return res.status(400).json({ error: 'language must be one of ' + PICK_LANGS.join(', ') }); }
    var englishSummary = typeof body.english_summary === 'string' ? stripControl(body.english_summary).trim().slice(0, 400) : '';
    var weekNumber = parseInt(body.week_number, 10);
    var weekDates = typeof body.week_dates === 'string' ? stripControl(body.week_dates).trim().slice(0, 80) : '';
    var isWinner = body.is_winner ? 1 : 0;
    var approvedBy = typeof body.approved_by === 'string' ? body.approved_by : '';
    if (approvedBy && APPROVED_BY.indexOf(approvedBy) === -1) approvedBy = '';

    readPublishMode().then(function(mode) {
      if (mode === 'off') { audit('picks_refused', 'publishing_disabled', ip, false); return res.status(403).json({ error: 'publishing_disabled' }); }
      if (mode === 'approval' && approvedBy !== 'telegram') { audit('picks_refused', 'approval_required', ip, false); return res.status(403).json({ error: 'approval_required' }); }
      if (mode === 'auto' && approvedBy !== 'telegram' && approvedBy !== 'auto') { audit('picks_refused', 'approval_required', ip, false); return res.status(403).json({ error: 'approval_required' }); }
      return findPickByStatus(parsed.id).then(function(dup) {
        if (dup) {
          audit('picks_duplicate', String(dup.id), ip, true);
          return res.json({ ok: true, duplicate: true, id: dup.id, url: siteBase + '/tweets' });
        }
        var weekChain = weekNumber > 0 ? Promise.resolve(weekNumber) : dbGet('SELECT MAX(week_number) AS latest FROM featured_tweets', []).then(function(row) {
          return row && row.latest ? row.latest : 1;
        });
        return weekChain.then(function(week) {
          var datesChain = weekDates ? Promise.resolve(weekDates) : dbGet('SELECT week_dates FROM featured_tweets WHERE week_number = ? ORDER BY id DESC LIMIT 1', [week]).then(function(row) {
            return row && row.week_dates ? row.week_dates : ('Week ' + week);
          });
          return datesChain.then(function(dates) {
            return dbGet('SELECT MAX(display_order) AS m FROM featured_tweets WHERE week_number = ?', [week]).then(function(ord) {
              var display = ord && ord.m ? ord.m + 1 : 0;
              return dbRun('INSERT INTO featured_tweets (week_number, week_dates, tweet_url, tweet_username, tweet_snippet, is_winner, display_order, language, english_summary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [week, dates, parsed.url, username, snippet, isWinner, display, language, englishSummary]).then(function(ins) {
                audit('picks_create', ins.lastID + ':' + parsed.id + ':' + approvedBy, ip, true);
                res.status(201).json({ ok: true, id: ins.lastID, url: siteBase + '/tweets' });
              });
            });
          });
        });
      });
    }).catch(function(err) { fail(res, err, 'picks_create', ip); });
  });

  // ── SUGGESTED EDITS to existing pages: stored as pending, applied only by the owner in /admin/suggestions ──
  var dailySuggestions = parseInt(env.PIXIN_DOOR_DAILY_SUGGESTIONS, 10) > 0 ? parseInt(env.PIXIN_DOOR_DAILY_SUGGESTIONS, 10) : 5;
  router.all('/wiki/suggestions', onlyMethods(['GET', 'POST']), function(req, res) {
    var ip = req.ip;
    if (req.method === 'GET') {
      return dbAll("SELECT id, slug, kind, reason, status, created_at, decided_at FROM page_suggestions ORDER BY id DESC LIMIT 100", []).then(function(rows) {
        audit('list_suggestions', '', ip, true);
        res.json({ suggestions: rows });
      }).catch(function(err) { fail(res, err, 'list_suggestions', ip); });
    }
    var v = suggestions.validate(req.body);
    if (v.errors) { audit('suggestion_refused', v.errors[0], ip, false); return res.status(400).json({ error: 'invalid suggestion', problems: v.errors }); }
    var d = v.value;
    dbGet("SELECT id, slug, title, content, summary FROM pages WHERE slug = ? AND (status = 'published' OR status IS NULL)", [d.slug]).then(function(page) {
      if (!page) { audit('suggestion_refused', 'no such page', ip, false); return res.status(404).json({ error: 'no published page with that address' }); }
      var test = suggestions.apply(page, d);
      if (test.error) { audit('suggestion_refused', test.error, ip, false); return res.status(400).json({ error: 'invalid suggestion', problems: [test.error] }); }
      return Promise.all([
        dbGet("SELECT COUNT(*) AS n FROM page_suggestions WHERE created_at > datetime('now', '-1 day')", []),
        dbGet("SELECT COUNT(*) AS n FROM page_suggestions WHERE page_id = ? AND status = 'pending'", [page.id]),
        d.idem ? dbGet('SELECT id FROM page_suggestions WHERE idem = ?', [d.idem]) : Promise.resolve(null)
      ]).then(function(r) {
        if (r[2]) return res.json({ ok: true, duplicate: true, id: r[2].id, note: 'this idempotency_key was already used; nothing new was created' });
        if (r[0] && r[0].n >= dailySuggestions) { audit('suggestion_refused', 'daily limit', ip, false); return res.status(429).json({ error: 'daily suggestion limit reached (' + dailySuggestions + '); try tomorrow' }); }
        if (r[1] && r[1].n >= 2) { audit('suggestion_refused', 'pending limit', ip, false); return res.status(429).json({ error: 'that page already has 2 suggestions waiting for the owner' }); }
        return dbRun("INSERT INTO page_suggestions (page_id, slug, kind, find_text, replace_text, anchor_text, new_text, new_summary, reason, status, idem) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
          [page.id, page.slug, d.kind, d.find, d.replace, d.anchor, d.text, d.summary, d.reason, d.idem || null]).then(function(ins) {
          audit('suggestion_create', ins.lastID + ':' + page.slug, ip, true, d.idem || null);
          res.status(201).json({ ok: true, id: ins.lastID, slug: page.slug, status: 'pending', admin_path: '/admin/suggestions',
            note: 'Saved as a suggestion. Nothing on the page changes until the owner approves it in /admin/suggestions.' });
        });
      });
    }).catch(function(err) { fail(res, err, 'suggestion_create', ip); });
  });

  router.use(function(req, res) { res.status(404).json({ error: 'not found' }); });
  router.use(function(err, req, res, next) {
    if (res.headersSent) return next(err);
    var status = err && (err.status || err.statusCode) ? (err.status || err.statusCode) : 500;
    if (status >= 500) console.error('[pixin-door] error:', err && err.message ? err.message : err);
    res.status(status).json({ error: status >= 500 ? 'internal error' : 'bad request' });
  });

  out.enabled = true;
  out.router = router;
  return out;
}

module.exports = { createPixinDoor: createPixinDoor, RESERVED_SLUGS: RESERVED_SLUGS, PUBLISH_MODES: PUBLISH_MODES, PUBLISH_MODE_KEY: PUBLISH_MODE_KEY,
  normalizePublishMode: normalizePublishMode, dailyPublishLimitFrom: dailyPublishLimitFrom,
  normalizeXHandle: normalizeXHandle, isValidXHandle: isValidXHandle, parseCreatorCodeInput: parseCreatorCodeInput,
  _test: { cleanToken: cleanToken, safeEqual: safeEqual, slugify: slugify, validateDraft: validateDraft,
  htmlToText: htmlToText, inlineHtml: inlineHtml, buildBody: buildBody, IMG_SRC_RE: IMG_SRC_RE, isReservedSlug: isReservedSlug,
  normalizePublishMode: normalizePublishMode, dailyPublishLimitFrom: dailyPublishLimitFrom,
  normalizeXHandle: normalizeXHandle, isValidXHandle: isValidXHandle, parseCreatorCodeInput: parseCreatorCodeInput,
  parseTweetUrl: function(raw) {
    var s = String(raw || '').trim();
    var m = /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,50})\/status\/([0-9]{1,25})(?:[/?#].*)?$/i.exec(s);
    if (!m) return null;
    return { username: m[1], id: m[2], url: s.replace(/\?.*$/, '').replace(/#.*$/, '') };
  } } };
