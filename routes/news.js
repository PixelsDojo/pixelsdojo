// ─────────────────────────────────────────────────────────────
// routes/news.js — Pixels News (latest posts from The Pixels Post)
// ─────────────────────────────────────────────────────────────
// GET /news lists the newest posts from the Pixels Post Substack RSS feed:
// title, date, a short plain-text excerpt (max 200 characters, HTML
// stripped) and a link to read the full post on The Pixels Post.
// Full post content is never copied onto the site.
//
// The feed is cached in memory for 1 hour and warmed when the server starts.
// A visitor never waits on the feed when any cached copy exists (an old copy is
// shown while a refresh runs in the background). With nothing cached, the wait
// is capped by a hard 8-second deadline, then "News is taking a break" shows.
// One [news] log line per request says which of these happened.
// The Monday AMA scraper (ama-scraper-rss.js) reads the same feed separately
// and is not touched by this file.
// ─────────────────────────────────────────────────────────────

var express = require('express');
var axios   = require('axios');
var cheerio = require('cheerio');
var router  = express.Router();

// NEWS_FEED_URL overrides the feed address (tests only); normally unset.
var FEED_URL        = process.env.NEWS_FEED_URL || 'https://pixelspost.substack.com/feed';
var CACHE_MS        = 60 * 60 * 1000; // 1 hour
var FETCH_TIMEOUT   = 8000;
var MAX_POSTS       = 20;
var EXCERPT_MAX     = 200;
var MONTHS          = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

var cache = { posts: null, fetchedAt: 0 };
var inFlight = null;
// After a failed fetch, wait this long before trying the feed again, so a feed
// that is down or blocking us never slows visitors down.
var FAIL_RETRY_MS = 2 * 60 * 1000;
var lastFail = { at: 0, reason: '' };

// HTML → plain text, whitespace collapsed
function toPlainText(html) {
  if (!html) return '';
  var text = '';
  // Put a space at block-level tag edges so "<h2>A</h2><p>B</p>" reads "A B"
  var spaced = String(html).replace(/<\/?(p|div|h[1-6]|li|ul|ol|br|hr|blockquote|figure|figcaption|tr|td|th|table|section)\b/gi, ' $&');
  try {
    text = cheerio.load('<div id="x">' + spaced + '</div>')('#x').text();
  } catch (e) {
    text = String(html).split('<').join(' <').replace(/<[^>]*>/g, ' ');
  }
  return text.replace(/\s+/g, ' ').trim();
}

// Max 200 characters including the ellipsis, cut at a word boundary
function makeExcerpt(text) {
  if (text.length <= EXCERPT_MAX) return text;
  var cut = text.slice(0, EXCERPT_MAX - 1);
  var lastSpace = cut.lastIndexOf(' ');
  if (lastSpace > EXCERPT_MAX * 0.6) cut = cut.slice(0, lastSpace);
  return cut.replace(/[\s.,;:!?-]+$/, '') + '…';
}

function formatDate(d) {
  return d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear();
}

function isHttpUrl(u) {
  return /^https?:\/\/[^\s"'<>]+$/i.test(u || '');
}

function parseFeed(xml) {
  var $ = cheerio.load(xml, { xmlMode: true });
  var posts = [];
  $('item').each(function(i, el) {
    if (posts.length >= MAX_POSTS) return false;
    var $item = $(el);
    var title = toPlainText($item.find('title').first().text());
    var link  = $item.find('link').first().text().trim();
    if (!title || !isHttpUrl(link)) return;

    var pub  = new Date($item.find('pubDate').first().text().trim());
    var hasDate = !isNaN(pub.getTime());

    // Prefer the post subtitle (<description>); fall back to the start of the body
    var excerptSource = toPlainText($item.find('description').first().text());
    if (!excerptSource) {
      excerptSource = toPlainText($item.find('content\\:encoded, encoded').first().text());
    }

    posts.push({
      title:   title,
      link:    link,
      date:    hasDate ? formatDate(pub) : '',
      isoDate: hasDate ? pub.toISOString() : '',
      excerpt: makeExcerpt(excerptSource)
    });
  });
  return posts;
}

// One feed download with a HARD deadline. The axios timeout option only fires when
// the connection goes quiet, so a feed that connects and then stalls or drips
// data slowly could hang for ever. The AbortController + the race below end the
// attempt after FETCH_TIMEOUT no matter what the other side does.
function fetchFeed() {
  var controller = new AbortController();
  var timer = null;

  var deadline = new Promise(function(resolve, reject) {
    timer = setTimeout(function() {
      try { controller.abort(); } catch (e) { /* ignore */ }
      reject(new Error('timed out after ' + (FETCH_TIMEOUT / 1000) + 's'));
    }, FETCH_TIMEOUT);
  });

  var request = axios.get(FEED_URL, {
    timeout: FETCH_TIMEOUT,
    signal: controller.signal,
    responseType: 'text',
    maxRedirects: 3,
    maxContentLength: 5 * 1024 * 1024,
    // Browser-style headers (same idea as ama-scraper-rss.js, which reads this
    // feed fine): Substack can refuse or slow down obvious bot user agents.
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      'Accept': 'application/rss+xml, application/xml;q=0.9, text/xml;q=0.8, */*;q=0.5',
      'Accept-Language': 'en-US,en;q=0.9'
    }
  }).then(function(resp) {
    var posts = parseFeed(resp.data);
    if (!posts.length) throw new Error('feed returned no posts');
    return posts;
  });
  // If the deadline wins, the aborted request rejects later; swallow that.
  request.catch(function() {});

  return Promise.race([request, deadline]).then(function(posts) {
    clearTimeout(timer);
    return posts;
  }, function(err) {
    clearTimeout(timer);
    throw err;
  });
}

function failReason(err) {
  if (err && err.response && err.response.status) return 'HTTP ' + err.response.status + ' from feed';
  if (err && err.code && err.message) return err.code + ' ' + err.message;
  return (err && err.message) ? err.message : String(err);
}

// Starts one feed download (shared by everyone waiting). Never rejects:
// resolves true when the cache was updated, false when the attempt failed.
function refresh() {
  if (inFlight) return inFlight;
  var started = Date.now();
  inFlight = fetchFeed().then(function(posts) {
    cache.posts = posts;
    cache.fetchedAt = Date.now();
    lastFail.at = 0;
    lastFail.reason = '';
    console.log('[news] feed fetched: ' + posts.length + ' posts in ' + (Date.now() - started) + 'ms');
    return true;
  }, function(err) {
    lastFail.at = Date.now();
    lastFail.reason = failReason(err);
    console.error('[news] feed fetch failed after ' + (Date.now() - started) + 'ms: ' + lastFail.reason);
    return false;
  }).then(function(ok) {
    inFlight = null;
    return ok;
  });
  return inFlight;
}

function ageText(ms) {
  var mins = Math.round(ms / 60000);
  return mins < 1 ? 'under 1 min' : (mins + ' min');
}

// Returns { posts, stale, how } — never rejects, never waits longer than
// FETCH_TIMEOUT, and never waits at all when any cached copy exists.
function getPosts() {
  var now = Date.now();
  var age = now - cache.fetchedAt;
  var recentlyFailed = lastFail.at && (now - lastFail.at) < FAIL_RETRY_MS;

  if (cache.posts && age < CACHE_MS) {
    return Promise.resolve({ posts: cache.posts, stale: false, how: 'served from cache (age ' + ageText(age) + ')' });
  }

  if (cache.posts) {
    // Old copy: show it now, refresh behind the scenes for the next visitor.
    if (!recentlyFailed) refresh();
    return Promise.resolve({
      posts: cache.posts, stale: true,
      how: 'served from cache (old copy, age ' + ageText(age) + (recentlyFailed ? ', last refresh failed: ' + lastFail.reason : ', refreshing in background') + ')'
    });
  }

  if (recentlyFailed) {
    // Nothing cached and the feed just failed: do not make this visitor wait.
    return Promise.resolve({
      posts: [], stale: true,
      how: 'fallback page, no fetch (last attempt failed ' + Math.round((now - lastFail.at) / 1000) + 's ago: ' + lastFail.reason + ')'
    });
  }

  return refresh().then(function(ok) {
    if (ok) return { posts: cache.posts, stale: false, how: 'feed fetched for this request' };
    return { posts: [], stale: true, how: 'fallback page (feed failed or timed out: ' + lastFail.reason + ')' };
  });
}

// ── GET /news ─────────────────────────────────────────────────
router.get('/', function(req, res) {
  getPosts().then(function(result) {
    console.log('[news] GET /news: ' + result.how);
    res.render('news', {
      title: 'Pixels News — Pixels Dojo',
      posts: result.posts,
      stale: result.stale,
      user:  (req.session && req.session.user) ? req.session.user : null
    });
  }).catch(function(err) {
    console.error('[news] render failed:', (err && err.message) ? err.message : err);
    if (!res.headersSent) res.status(500).send('News is taking a break');
  });
});

// Fill the cache shortly after the server starts, so the first visitor does
// not have to wait for the feed. unref(): never keeps the process alive.
// (Skipped when this file is loaded directly by the test runner.)
if (!process.env.NODE_TEST_CONTEXT) {
  var warmTimer = setTimeout(function() { refresh(); }, 3000);
  if (warmTimer && warmTimer.unref) warmTimer.unref();
}

module.exports = router;
// Exposed for tests only
module.exports._internal = { parseFeed: parseFeed, makeExcerpt: makeExcerpt, toPlainText: toPlainText, cache: cache };
