// ─────────────────────────────────────────────────────────────
// routes/news.js — Pixels News (latest posts from The Pixels Post)
// ─────────────────────────────────────────────────────────────
// GET /news lists the newest posts from the Pixels Post Substack RSS feed:
// title, date, a short plain-text excerpt (max 200 characters, HTML
// stripped) and a link to read the full post on The Pixels Post.
// Full post content is never copied onto the site.
//
// The feed is cached in memory for 1 hour. If a refresh fails, the last good
// list is shown; with no cached list the page shows "News is taking a break".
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

function fetchFeed() {
  return axios.get(FEED_URL, {
    timeout: FETCH_TIMEOUT,
    responseType: 'text',
    headers: { 'User-Agent': 'PixelsDojoNews/1.0 (+https://www.pixelsdojo.xyz/news)' }
  }).then(function(resp) {
    var posts = parseFeed(resp.data);
    if (!posts.length) throw new Error('feed returned no posts');
    return posts;
  });
}

// Returns { posts, stale } — never rejects
function getPosts() {
  var fresh = cache.posts && (Date.now() - cache.fetchedAt) < CACHE_MS;
  if (fresh) return Promise.resolve({ posts: cache.posts, stale: false });

  if (!inFlight) {
    inFlight = fetchFeed().then(function(posts) {
      cache.posts = posts;
      cache.fetchedAt = Date.now();
      return { posts: posts, stale: false };
    }).catch(function(err) {
      console.error('[news] feed fetch failed:', (err && err.message) ? err.message : err);
      return { posts: cache.posts || [], stale: true };
    }).then(function(result) {
      inFlight = null;
      return result;
    });
  }
  return inFlight;
}

// ── GET /news ─────────────────────────────────────────────────
router.get('/', function(req, res) {
  getPosts().then(function(result) {
    res.render('news', {
      title: 'Pixels News — Pixels Dojo',
      posts: result.posts,
      stale: result.stale,
      user:  (req.session && req.session.user) ? req.session.user : null
    });
  }).catch(function(err) {
    console.error('[news] render failed:', (err && err.message) ? err.message : err);
    res.status(500).send('News is taking a break');
  });
});

module.exports = router;
// Exposed for tests only
module.exports._internal = { parseFeed: parseFeed, makeExcerpt: makeExcerpt, toPlainText: toPlainText, cache: cache };
