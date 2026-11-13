// routes/admin-data.js — JSON data for the admin dashboard tabs
//
//   GET /admin/analytics-data   → Analytics tab
//   GET /admin/users-data       → Users tab
//
// Both are mounted in server.js behind requireAdmin (same login check as every
// other /admin route), and both are READ-ONLY: they only run SELECT queries and
// never change how visits are recorded (that stays in server.js).
//
// Privacy: nothing here returns IP addresses, user agents, visitor cookie ids,
// password hashes, wallet nonces or session data. Referrers are reduced to the
// site name (no paths, no query strings). Users are read with an explicit
// column list, never SELECT *.
//
// The values are RAW (not HTML-escaped): the dashboard page escapes them when
// it draws them. Page paths and referrers come from visitors, so never put
// them into HTML without escaping.
//
// Days are UTC days, the same as the existing /admin/analytics page, and the
// date filters are written as created_at >= <date> so the created_at index is
// used.

// Loaded on first use, so the helpers below can be unit-tested without opening the DB file
var db = null;
function getDb() {
  if (!db) db = require('../database');
  return db;
}

var DAY_MS = 24 * 60 * 60 * 1000;
var MAX_REFERRER_GROUPS = 2000;
var MAX_USERS = 1000;

// Our own addresses are not "where visitors come from"
var OWN_HOSTS = ['pixelsdojo.xyz', 'up.railway.app'];

function all(sql, params) {
  return new Promise(function(resolve, reject) {
    getDb().all(sql, params || [], function(err, rows) {
      if (err) return reject(err);
      resolve(rows || []);
    });
  });
}

function one(sql, params) {
  return all(sql, params).then(function(rows) { return rows[0] || {}; });
}

function num(v) { return Number(v) || 0; }

// SQLite stores 'YYYY-MM-DD HH:MM:SS' in UTC. Return a real ISO time so the
// browser does not read it as local time.
function toIso(sqlTime) {
  if (!sqlTime) return '';
  return String(sqlTime).replace(' ', 'T') + 'Z';
}

function isoDay(date) { return date.toISOString().slice(0, 10); }

function isOwnHost(host) {
  return OWN_HOSTS.some(function(own) { return host === own || host.slice(-(own.length + 1)) === '.' + own; });
}

// Referrer URL → site name. Empty = visitor came straight to us.
function referrerSite(ref) {
  if (!ref) return 'Direct / none';
  var url;
  try { url = new URL(ref); } catch (e) { return 'Other'; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'Other';
  var host = String(url.hostname || '').toLowerCase();
  if (host.slice(0, 4) === 'www.') host = host.slice(4);
  if (!host) return 'Other';
  if (isOwnHost(host)) return null; // internal navigation: not counted
  return host.slice(0, 80);
}

function groupReferrers(rows) {
  var totals = {};
  rows.forEach(function(r) {
    var site = referrerSite(r.referrer);
    if (site === null) return;
    totals[site] = (totals[site] || 0) + num(r.visits);
  });
  return Object.keys(totals).map(function(site) {
    return { referrer: site, visits: totals[site] };
  }).sort(function(a, b) {
    return b.visits - a.visits || (a.referrer < b.referrer ? -1 : 1);
  }).slice(0, 10);
}

// One entry per UTC day for the last N days, zero where nothing happened
function fillDays(rows, days, now) {
  var byDate = {};
  rows.forEach(function(r) { byDate[r.date] = r; });
  var out = [];
  for (var i = days - 1; i >= 0; i--) {
    var d = isoDay(new Date(now.getTime() - i * DAY_MS));
    var row = byDate.hasOwnProperty(d) ? byDate[d] : null;
    out.push({ date: d, page_views: row ? num(row.page_views) : 0, visitors: row ? num(row.visitors) : 0 });
  }
  return out;
}

function analyticsData(req, res) {
  var counts = 'COUNT(DISTINCT visitor_id) AS visitors, COUNT(*) AS views FROM analytics';

  Promise.all([
    one('SELECT COUNT(DISTINCT visitor_id) AS visitors, COUNT(*) AS views, MIN(created_at) AS first, MAX(created_at) AS last FROM analytics'),
    one('SELECT ' + counts + " WHERE created_at >= date('now')"),
    one('SELECT ' + counts + " WHERE created_at >= date('now', '-6 days')"),
    one('SELECT ' + counts + " WHERE created_at >= date('now', 'start of month')"),
    one('SELECT ' + counts + " WHERE created_at >= date('now', '-29 days')"),
    all('SELECT page_path, COUNT(*) AS views FROM analytics GROUP BY page_path ORDER BY views DESC, page_path ASC LIMIT 10'),
    all('SELECT page_path, created_at FROM analytics ORDER BY id DESC LIMIT 20'),
    all("SELECT date(created_at) AS date, COUNT(*) AS page_views, COUNT(DISTINCT visitor_id) AS visitors FROM analytics WHERE created_at >= date('now', '-29 days') GROUP BY date(created_at) ORDER BY date ASC"),
    all("SELECT referrer, COUNT(*) AS visits FROM analytics WHERE created_at >= date('now', '-29 days') GROUP BY referrer ORDER BY visits DESC LIMIT " + MAX_REFERRER_GROUPS)
  ]).then(function(r) {
    var now = new Date();
    res.set('Cache-Control', 'no-store');
    res.json({
      // keys the dashboard tab already reads
      overallStats: { totalUniqueVisitors: num(r[0].visitors), totalPageViews: num(r[0].views) },
      todayStats:   { todayVisitors: num(r[1].visitors),   todayPageViews: num(r[1].views) },
      weeklyStats:  { weeklyVisitors: num(r[2].visitors),  weeklyPageViews: num(r[2].views) },
      monthlyStats: { monthlyVisitors: num(r[3].visitors), monthlyPageViews: num(r[3].views) },
      popularPages: r[5].map(function(p) { return { page_path: String(p.page_path || ''), views: num(p.views) }; }),
      recentActivity: r[6].map(function(a) { return { page_path: String(a.page_path || ''), created_at: toIso(a.created_at) }; }),
      dailyStats: fillDays(r[7], 30, now),
      // added for the dashboard
      last30Stats: { last30Visitors: num(r[4].visitors), last30PageViews: num(r[4].views) },
      topReferrers: groupReferrers(r[8]),
      trackingSince: toIso(r[0].first),
      lastRecorded: toIso(r[0].last),
      timezone: 'UTC',
      generatedAt: now.toISOString()
    });
  }).catch(function(err) {
    console.error('[admin-data] analytics failed:', (err && err.message) ? err.message : err);
    res.status(500).json({ error: 'Could not load analytics' });
  });
}

function usersData(req, res) {
  Promise.all([
    all('SELECT id, username, display_name, email, is_admin, is_contributor, created_at FROM users ORDER BY created_at DESC, id DESC LIMIT ' + MAX_USERS),
    one('SELECT COUNT(*) AS total FROM users')
  ]).then(function(r) {
    res.set('Cache-Control', 'no-store');
    res.json({
      users: r[0].map(function(u) {
        return {
          id: u.id,
          username: String(u.username || ''),
          display_name: u.display_name ? String(u.display_name) : '',
          email: u.email ? String(u.email) : '',
          is_admin: u.is_admin ? 1 : 0,
          is_contributor: u.is_contributor ? 1 : 0,
          created_at: toIso(u.created_at)
        };
      }),
      total: num(r[1].total)
    });
  }).catch(function(err) {
    console.error('[admin-data] users failed:', (err && err.message) ? err.message : err);
    res.status(500).json({ error: 'Could not load users' });
  });
}

module.exports = { analyticsData: analyticsData, usersData: usersData };
// Exposed for tests only
module.exports._internal = { referrerSite: referrerSite, groupReferrers: groupReferrers, fillDays: fillDays };
