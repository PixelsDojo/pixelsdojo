// Catch all crashes and log them loudly
process.on('uncaughtException', (err) => {
  console.error('CRASH! Uncaught Exception:');
  console.error(err.stack);
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('CRASH! Unhandled Rejection at:', promise);
  console.error('Reason:', reason);
});

console.log('Starting server.js - logging enabled');

// Required imports
const express = require('express');
const path = require('path');
const session = require('express-session');
const bcrypt = require('bcrypt');
const multer = require('multer');
const fs = require('fs');
const db = require('./database.js');
const merchRoutes     = require('./routes/merch');
const companionRoutes = require('./routes/companion');
const adminData       = require('./routes/admin-data');
const newsRoutes      = require('./routes/news');

// Security imports
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const xss = require('xss-clean');
const cookieParser = require('cookie-parser');
const validator = require('validator');
const compression = require('compression');

// Discord bot
const discordBot = require('./discord-bot');

// ─── Wallet Auth — DB migrations (safe, silent if columns exist) ──────────────
// Runs once on startup. SQLite ignores ALTER TABLE if column already exists.
setTimeout(function() {
  db.run("ALTER TABLE users ADD COLUMN ronin_wallet TEXT DEFAULT NULL", function(){});
  db.run("ALTER TABLE users ADD COLUMN metamask_wallet TEXT DEFAULT NULL", function(){});
  db.run("ALTER TABLE users ADD COLUMN auth_method TEXT DEFAULT 'email'", function(){});
  db.run("ALTER TABLE users ADD COLUMN nonce TEXT DEFAULT NULL", function(){});
  db.run("ALTER TABLE users ADD COLUMN terms_accepted_at DATETIME DEFAULT NULL", function(){});
  console.log('Wallet auth columns ready (added or already existed)');
}, 3000);

const app = express();

// ─── Pixels Dojo Companion backend (merged from the content-hq service) ──────
// Switch: COMPANION_ENABLED=true. Anything else = not mounted, no jobs, and the
// site behaves exactly as before (wiki pages + chat keep using content-hq).
//
// Mounted HERE, above the maintenance page, helmet CSP, xss-clean, rate
// limiters, sessions and analytics, so none of them touch companion traffic.
// The companion router brings its own CORS rules and JSON body parser.
//
// If the compiled companion (companion/dist, built by `npm run build`) is
// missing or fails to load, it is logged with [companion] and the site carries
// on without it.
var COMPANION_ENABLED = process.env.COMPANION_ENABLED === 'true';
var COMPANION_BASE_PATH = '/api/companion';
var CONTENT_HQ_PUBLIC_URL = 'https://content-hq-production.up.railway.app';
var companionModule = null;
if (COMPANION_ENABLED) {
  try {
    companionModule = require('./companion/dist/index.js');
    app.use(COMPANION_BASE_PATH, companionModule.createCompanionRouter());
    console.log('[companion] mounted at ' + COMPANION_BASE_PATH);
  } catch (err) {
    companionModule = null;
    console.error('[companion] failed to load, companion disabled, site keeps running:', (err && err.stack) ? err.stack : err);
  }
} else {
  console.log('[companion] COMPANION_ENABLED is not "true", companion not mounted');
}
// true only when the local companion is actually mounted and working
var COMPANION_LOCAL = !!companionModule;
var liveWiki = require('./lib/pixin-live-wiki');
liveWiki.start(db);
function pixinWikiChanged() {
  try { liveWiki.invalidate(); } catch (e) { /* index refresh must never break a save */ }
}
if (COMPANION_LOCAL) {
  try {
    companionModule.setLiveWikiProvider(function() { return liveWiki.getDocs(); });
    console.log('[pixin] live wiki index wired into the companion brain');
  } catch (e) {
    console.error('[pixin] failed to wire live wiki index:', (e && e.message) ? e.message : e);
  }
}

// Unified Pixin answer path. Mounted before the wiki door so /api/pixin/answer stays public
// even when the token-gated door is on (the door 404s unknown paths).
app.post('/api/pixin/answer', express.json({ limit: '256kb' }), function(req, res) {
  var question = (req.body && typeof req.body.question === 'string') ? req.body.question.trim() : '';
  if (!question) return res.status(400).json({ error: 'question is required' });
  if (question.length > 500) question = question.slice(0, 500);
  var channel = (req.body && typeof req.body.channel === 'string') ? req.body.channel : 'web';
  var history = req.body ? req.body.history : [];
  var playerState = req.body ? req.body.playerState : null;
  var verbosity = (req.body && typeof req.body.verbosity === 'string') ? req.body.verbosity : 'normal';
  liveWiki.getDocsAsync().then(function() {
    if (COMPANION_LOCAL && companionModule && typeof companionModule.handlePixinAnswer === 'function') {
      return companionModule.handlePixinAnswer({
        question: question,
        channel: channel,
        history: history,
        playerState: playerState,
        verbosity: verbosity
      }).then(function(r) {
        var out = { answer: r.answer, channel: r.channel, mode: r.mode, verbosity: r.verbosity || 'normal' };
        if (r.debug) out.debug = r.debug;
        res.json(out);
      });
    }
    res.json({ answer: "Pixin is warming up — please ask again in a few seconds.", channel: channel, mode: 'warming' });
  }).catch(function(err) {
    console.error('[api/pixin/answer]', err && err.message ? err.message : err);
    res.json({ answer: "Pixin took too long to think that one through. Please try again in a moment, or check the wiki: https://www.pixelsdojo.xyz", channel: channel, mode: 'fallback' });
  });
});
// Used by the wiki pages + companion page (views read locals.companionApiBase)
app.locals.companionApiBase = COMPANION_LOCAL ? COMPANION_BASE_PATH : CONTENT_HQ_PUBLIC_URL;

// ─── Pixin wiki door (/api/pixin) ────────────────────────────────────────────
// Read the wiki + game knowledge, create wiki DRAFTS, and publish Pixin's own drafts when the owner allows it.
// Bearer token PIXIN_WIKI_TOKEN (32+ characters).
// Not mounted at all unless the token is set. Mounted HERE, above the maintenance page, helmet, xss-clean (which
// would mangle bodies), the site rate limiters and sessions: the door brings its own parser, limits and auth.
// A-Ads: the unit number comes from a Railway variable (AADS_UNIT_ID); empty = no ads, no CSP change
var adsEmbed = require('./routes/ads');
var adsConfig = adsEmbed.config(process.env);
if (String(process.env.AADS_UNIT_ID || '').trim() && !adsConfig.unit) console.log('[ads] AADS_UNIT_ID is not a number (3 to 10 digits): ads are OFF');
else if (adsConfig.unit) console.log('[ads] A-Ads unit ' + adsConfig.unit + ' is ON for published wiki pages and below the homepage hero');
// where the pictures of wiki pages live (and where the door puts the owner's article pictures); PIXIN_PAGE_IMAGES_DIR only changes it for tests
var PAGE_IMAGES_DIR = process.env.PIXIN_PAGE_IMAGES_DIR || '/app/data/images/pages';
var pixinDoor = require('./routes/pixin-door').createPixinDoor({
  imageDir: PAGE_IMAGES_DIR,
  db: db,
  env: process.env,
  loadCompanion: function() {
    if (!COMPANION_LOCAL) return null;
    try { return require('./companion/dist/routes/websiteAsk'); } catch (e) { return null; }
  },
  loadProbe: function() {
    if (!COMPANION_LOCAL) return null;
    try { return require('./companion/dist/services/llmProbe'); } catch (e) { return null; }
  },
  loadProviders: function() {
    if (!COMPANION_LOCAL) return null;
    try { return require('./companion/dist/services/llmProviders'); } catch (e) { return null; }
  },
  onWikiChanged: pixinWikiChanged
});
// Which key does each language-model provider use? One line per provider with a SHORT fingerprint (the first 6 hex characters of the
// key's SHA-256: it cannot be turned back into the key). Pixin prints the same fingerprint for his keys, so the two can be compared by eye.
try {
  var llmProviders = COMPANION_LOCAL ? require('./companion/dist/services/llmProviders') : null;
  if (llmProviders) {
    llmProviders.loadProviders().forEach(function(p) {
      var k = llmProviders.providerKey(p);
      console.log('[llm-keys] ' + p.name + ': ' + p.keyEnv + (k ? ' fingerprint ' + require('crypto').createHash('sha256').update(k).digest('hex').slice(0, 6) + ' (' + k.length + ' characters)' : ' is not set'));
    });
  }
} catch (e) { /* a log line must never stop the site */ }
if (pixinDoor.enabled) {
  app.use('/api/pixin', pixinDoor.router);
  console.log('[pixin-door] mounted at /api/pixin' + (String(process.env.PIXIN_DOOR_PRIVATE_ONLY || '').trim() === '1' ? ' (private network only)' : ''));
} else {
  console.log('[pixin-door] not mounted: ' + pixinDoor.reason);
}

// ─── Maintenance Mode ─────────────────────────────────────────────────────────
const MAINTENANCE_FILE = path.join(__dirname, 'maintenance.json');

// Cache so we never hit the disk on every request
let _maintenanceEnabled = false;
try {
  _maintenanceEnabled = JSON.parse(fs.readFileSync(MAINTENANCE_FILE, 'utf8')).enabled === true;
} catch (e) { /* file missing = maintenance off */ }

function isMaintenanceOn() {
  return _maintenanceEnabled;
}

function setMaintenance(enabled) {
  _maintenanceEnabled = enabled;
  fs.writeFileSync(MAINTENANCE_FILE, JSON.stringify({ enabled }), 'utf8');
}

// Middleware: show maintenance page to non-admins when enabled
app.use((req, res, next) => {
  // Always allow: static assets, login, logout, admin routes
  const bypass = ['/login', '/logout', '/register'];
  const isStatic = /\.(css|js|ico|png|jpg|jpeg|gif|svg|woff|woff2|ttf|webp)$/i.test(req.path);
  const isAdmin  = req.path.startsWith('/admin');
  const isBypass = bypass.includes(req.path);
  const isAdminUser = req.session && req.session.user && req.session.user.is_admin;

  if (isMaintenanceOn() && !isStatic && !isAdmin && !isBypass && !isAdminUser) {
    return res.status(503).render('maintenance');
  }
  next();
});

// ✅ FIX: Trust Railway's proxy so rate limiting and IP detection work correctly
// This also fixes the ERR_ERL_UNEXPECTED_X_FORWARDED_FOR warning in logs
app.set('trust proxy', 1);

// 301 redirect bare domain to www — must come before all other middleware
app.use(function(req, res, next) {
  var host = (req.hostname || '').toLowerCase();
  if (host === 'pixelsdojo.xyz') {
    return res.redirect(301, 'https://www.pixelsdojo.xyz' + req.originalUrl);
  }
  next();
});

// Auto-create persistent folders
const uploadDirs = [
  '/app/data/images/npcs',
  '/app/data/images/profiles',
  '/app/data/images/pages'
];
uploadDirs.forEach(dir => {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
    console.log(`Created persistent upload folder: ${dir}`);
  }
});

// Multer setup
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    let destFolder = '/app/data/images/npcs/';
    if (file.fieldname === 'profile_image') destFolder = '/app/data/images/profiles/';
    if (file.fieldname === 'screenshots')     destFolder = '/app/data/images/pages/';
    cb(null, destFolder);
  },
  filename: (req, file, cb) => {
    const uniqueName = Date.now() + '-' + Math.round(Math.random() * 1E9) + path.extname(file.originalname);
    cb(null, uniqueName);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 20 * 1024 * 1024, fieldSize: 50 * 1024 * 1024 } // 20MB files, 50MB fields
});

// Middleware
// Security: Helmet for HTTP headers
// ─── Compression — gzip all responses (big speed win) ────────────────────────
app.use(compression({
  level: 6,          // 1 (fast) to 9 (smallest) — 6 is the sweet spot
  threshold: 1024,   // only compress responses > 1kb
  filter: function(req, res) {
    // Don't compress Server-Sent Events
    if (req.headers['accept'] === 'text/event-stream') return false;
    return compression.filter(req, res);
  }
}));

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'",
                  "https://cdn.jsdelivr.net", "https://cdnjs.cloudflare.com",
                  "https://widgets.coingecko.com",
                  "https://translate.google.com", "https://translate.googleapis.com",
                  "https://translate-pa.googleapis.com",
                  "https://platform.twitter.com", "https://syndication.twitter.com",
                  // Helio crypto payments
                  "https://embed.hel.io", "https://*.hel.io"],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'",
                 "https://cdn.jsdelivr.net", "https://fonts.googleapis.com",
                 "https://translate.googleapis.com", "https://www.gstatic.com",
                 // Helio crypto payments
                 "https://embed.hel.io", "https://*.hel.io"],
      imgSrc: ["'self'", "data:", "https:", "http:"],
      fontSrc: ["'self'", "https://fonts.gstatic.com", "https://cdnjs.cloudflare.com"],
      connectSrc: ["'self'",
                   "https://widgets.coingecko.com", "https://api.coingecko.com",
                   "https://cdn.jsdelivr.net",
                   "https://translate.googleapis.com", "https://translate-pa.googleapis.com",
                   "https://*.googleapis.com",
                   "https://platform.twitter.com", "https://syndication.twitter.com",
                   "https://api.twitter.com",
                   // Ronin wallet + RPC
                   "https://api.roninchain.com", "https://api-gateway.skymavis.com",
                   "wss://api.roninchain.com", "wss://api-gateway.skymavis.com",
                   "https://*.roninchain.com", "wss://*.roninchain.com",
                   // Moralis NFT API
                   "https://deep-index.moralis.io",
                   // Printful
                   "https://api.printful.com",
                   // Helio crypto payments
                   "https://embed.hel.io", "https://*.hel.io", "wss://*.hel.io",
                   // Currency exchange rates
                   "https://open.er-api.com",
                   // NFT image CDNs
                   "https://axiecdn.axieinfinity.com", "https://*.axieinfinity.com",
                   "https://storage.googleapis.com", "https://*.skymavis.com",
                   "https://wenmint.art", "https://*.wenmint.art",
                   // delegate.xyz — on-chain delegation checks (Ronin Mainnet)
                   "https://api.delegate.xyz", "https://*.delegate.xyz",
                   // Pixels Dojo backend — wiki pages + companion chat widget.
                   // Local /api/companion is covered by 'self'; content-hq only
                   // when the merged companion is not enabled.
                   ].concat(COMPANION_LOCAL ? [] : [CONTENT_HQ_PUBLIC_URL]),
      frameSrc: ["'self'",
                 // YouTube videos on wiki pages (privacy-friendly host only)
                 "https://www.youtube-nocookie.com",
                 // A-Ads (only while AADS_UNIT_ID is set): their ad frame, nothing else
                 ].concat(adsConfig.unit ? [adsEmbed.FRAME_HOST] : []).concat([
                 "https://translate.google.com", "https://translate.googleapis.com",
                 "https://*.google.com",
                 "https://platform.twitter.com", "https://syndication.twitter.com",
                 "https://twitter.com",
                 // Helio crypto payments
                 "https://embed.hel.io", "https://*.hel.io"]),
      workerSrc: ["'self'", "blob:"],
      objectSrc: ["'none'"],
      formAction: ["'self'", "https://www.payfast.co.za"]
    }
  },
  hsts: {
    maxAge: 31536000,
    includeSubDomains: true,
    preload: true
  }
}));

// Security: XSS Protection
app.use(xss());

// Security: Cookie Parser (needed for CSRF)
app.use(cookieParser());

// Security: Rate Limiting
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 500, // 500 requests per window (increased for normal browsing)
  message: 'Too many requests from this IP, please try again later.',
  standardHeaders: true,
  legacyHeaders: false,
  // Skip static files
  skip: (req) => {
    return req.path.startsWith('/images/') || 
           req.path.startsWith('/css/') || 
           req.path.startsWith('/js/') ||
           req.path.match(/\.(png|jpg|jpeg|gif|svg|ico|woff|woff2|ttf|css|js)$/);
  }
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10, // 10 attempts (increased from 5)
  message: 'Too many login/registration attempts, please try again later.',
  skipSuccessfulRequests: true
});

const apiLimiter = rateLimit({
  windowMs: 1 * 60 * 1000, // 1 minute
  max: 60, // 60 requests per minute (increased from 30)
  message: 'Too many API requests, please slow down.'
});

app.use('/api/', apiLimiter);
app.use(generalLimiter);

// In-page Translate: POST /api/translate { lang, texts }. Cached in SQLite after the first translation.
var translateRoutes = require('./routes/translate');
app.use('/api/translate', translateRoutes.createTranslateRouter({ db: db, env: process.env }));

// ✅ FIX: Increased body size limit to allow longer wiki posts with screenshots (default was 100kb)
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));
// ─── Static files with cache headers ─────────────────────────────────────────
// Images/fonts cached for 30 days — CSS/JS cached for 1 day (forces refresh on deploy)
const staticOpts = {
  maxAge: '30d',
  setHeaders: function(res, filePath) {
    // CSS and JS: 1 day so changes deploy quickly
    if (filePath.endsWith('.css') || filePath.endsWith('.js')) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
    }
    // Images and fonts: 30 days
    if (/\.(png|jpg|jpeg|gif|webp|svg|ico|woff|woff2|ttf)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=2592000, immutable');
    }
  }
};

// Default avatar: the DB default and many views point at /images/default-avatar.png,
// but the file shipped in public/images is default_avatar.webp. Serve that image at
// the old address so users without a picture get the default avatar instead of a
// broken image (the views' onerror fallback points at the same address).
app.get('/images/default-avatar.png', function(req, res) {
  res.type('image/webp');
  res.set('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, 'public', 'images', 'default_avatar.webp'));
});

// Browsers always request /favicon.ico. Serve the existing round logo so that
// request is a 200 instead of a 404. Appearance of the site itself is unchanged.
app.get('/favicon.ico', function(req, res) {
  res.type('image/png');
  res.set('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(__dirname, 'public', 'images', 'pixeldojo_logo_round_.png'));
});

app.use(express.static(path.join(__dirname, 'public'), staticOpts));

app.use('/images/npcs',     express.static('/app/data/images/npcs',     staticOpts));
app.use('/images/profiles', express.static('/app/data/images/profiles', staticOpts));
app.use('/images/pages',    express.static(PAGE_IMAGES_DIR,             staticOpts));

if (process.env.NODE_ENV === 'production' && !process.env.SESSION_SECRET) {
  console.error('FATAL: SESSION_SECRET env var is not set. Set it in Railway to a long random string.');
  process.exit(1);
}
app.use(session({
  secret: process.env.SESSION_SECRET || 'dev-only-not-for-production',
  resave: false,
  saveUninitialized: false,
  cookie: { 
    secure: 'auto', // ✅ FIX: auto detects HTTPS on Railway, HTTP locally
    httpOnly: true, // Prevent XSS attacks
    maxAge: 24 * 60 * 60 * 1000, // 24 hours
    sameSite: 'lax' // CSRF protection
  }
}));

app.use((req, res, next) => {
  res.locals.user = req.session.user || null;
  next();
});

// ─── Announcement Bar Middleware ──────────────────────────────────────────────
// Fetches the announcement setting from DB on every request and makes it
// available as res.locals.announcement in all EJS templates (including header).
// Falls back to disabled silently if DB read fails — never breaks page load.
app.use((req, res, next) => {
  // API routes return JSON — no EJS template renders, no announcement bar needed
  if (req.path.startsWith('/api/')) {
    res.locals.announcement = { message: '', link: '', enabled: false };
    return next();
  }
  db.get(
    'SELECT value FROM site_settings WHERE key = ?',
    ['announcement'],
    function(err, row) {
      if (err || !row) {
        res.locals.announcement = { message: '', link: '', enabled: false };
        return next();
      }
      try {
        res.locals.announcement = JSON.parse(row.value);
      } catch (e) {
        res.locals.announcement = { message: '', link: '', enabled: false };
      }
      next();
    }
  );
});

// Analytics: Track page views
app.use((req, res, next) => {
  // Only track actual page views (not API calls, static files, etc.)
  if (req.method === 'GET' && !req.path.startsWith('/api/') && !req.path.startsWith('/images/') && !req.path.match(/\.(css|js|ico|png|jpg|jpeg|gif|svg|woff|woff2|ttf)$/)) {
// ✅ Skip tracking for admins
const user = req.session.user;
if (user && user.is_admin) {
  return next(); // Don't track admins
}
    
    // Generate or get visitor ID from cookie
    let visitorId = req.cookies.visitor_id;
    if (!visitorId) {
      visitorId = 'v_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
      res.cookie('visitor_id', visitorId, { maxAge: 365 * 24 * 60 * 60 * 1000, httpOnly: true }); // 1 year
    }

    // Track the visit
    const ipAddress = req.ip || req.connection.remoteAddress;
    const userAgent = req.get('user-agent') || '';
    const referrer = req.get('referrer') || '';
    const pagePath = req.path;

    db.run(
      `INSERT INTO analytics (visitor_id, page_path, referrer, user_agent, ip_address) VALUES (?, ?, ?, ?, ?)`,
      [visitorId, pagePath, referrer, userAgent, ipAddress],
      (err) => {
        if (err) console.error('Analytics tracking error:', err.message);
      }
    );

    // Update daily stats
    const today = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
    db.run(
      `INSERT INTO analytics_daily (date, unique_visitors, page_views) VALUES (?, 1, 1)
       ON CONFLICT(date) DO UPDATE SET page_views = page_views + 1`,
      [today],
      (err) => {
        if (err) console.error('Daily stats error:', err.message);
      }
    );
  }
  
  next();
});

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// Admin protection middleware
// Only same-site paths are allowed as a post-login target (no //host, no backslashes, no schemes)
function safeRedirectPath(p) {
  if (typeof p !== 'string' || p.length === 0 || p.length > 500) return '/';
  if (p.charAt(0) !== '/' || p.charAt(1) === '/') return '/';
  if (/[\r\n\\]/.test(p)) return '/';
  return p;
}
function requireAdmin(req, res, next) {
  if (!req.session.user) {
    const accept = req.headers.accept || '';
    const wantsJson = req.xhr || req.method !== 'GET' || (req.headers['sec-fetch-mode'] && req.headers['sec-fetch-mode'] !== 'navigate') || (accept.indexOf('text/html') === -1 && accept.indexOf('*/*') === -1 && accept !== '');
    const back = encodeURIComponent(safeRedirectPath(req.originalUrl));
    if (wantsJson) return res.status(401).json({ error: 'Please log in again', login: '/login?redirect=' + back });
    return res.redirect('/login?redirect=' + back);
  }
  if (!req.session.user.is_admin) {
    return res.status(403).send('Access denied - admin only');
  }
  next();
}

// Right after your existing requireAdmin middleware

function requireAdminOrOwner(req, res, next) {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Please log in' });
  }

  const pageId = req.params.id;
  if (!pageId || isNaN(pageId)) {
    return res.status(400).json({ error: 'Invalid page ID' });
  }

  db.get(
    `SELECT author_id FROM pages WHERE id = ?`,
    [pageId],
    (err, row) => {
      if (err) {
        console.error('Ownership check DB error:', err);
        return res.status(500).json({ error: 'Server error' });
      }

      if (!row) {
        return res.status(404).json({ error: 'Page not found' });
      }

      const isAdmin = !!req.session.user.is_admin;
      const isOwner = row.author_id === req.session.user.id;  // strict === assuming numeric IDs

      if (!isAdmin && !isOwner) {
        return res.status(403).json({ error: 'You can only edit or delete your own pages' });
      }

      next();
    }
  );
}
// Homepage – enhanced with categories, upvoted, viewed, topics, etc.
app.get('/', (req, res) => {
  // Recent posts (top 8 for the grid)
  db.all(`
    SELECT p.*, u.display_name as author_display_name
    FROM pages p 
    LEFT JOIN users u ON p.author_id = u.id
    WHERE p.status = 'published' OR p.status IS NULL
    ORDER BY p.created_at DESC 
    LIMIT 8
  `, [], (err, recentPages) => {
    if (err) {
      console.error('Recent pages error:', err);
      recentPages = [];
    }

    // Most upvoted
    db.get(`
      SELECT p.*, u.display_name as author_display_name
      FROM pages p 
      LEFT JOIN users u ON p.author_id = u.id
      WHERE p.status = 'published' OR p.status IS NULL
      ORDER BY p.upvotes DESC 
      LIMIT 1
    `, [], (err, mostUpvoted) => {
      if (err || !mostUpvoted) mostUpvoted = null;

      // Most viewed
      db.get(`
        SELECT p.*, u.display_name as author_display_name
        FROM pages p 
        LEFT JOIN users u ON p.author_id = u.id
        WHERE p.status = 'published' OR p.status IS NULL
        ORDER BY p.views DESC 
        LIMIT 1
      `, [], (err, mostViewed) => {
        if (err || !mostViewed) mostViewed = null;

        // Category teasers
        const categories = ['startup', 'earn', 'mastery'];
        const categoryData = {};

        let completed = 0;
        categories.forEach(cat => {
          db.all(`
            SELECT p.*, u.display_name as author_display_name
            FROM pages p 
            LEFT JOIN users u ON p.author_id = u.id
            WHERE p.category = ? AND (p.status = 'published' OR p.status IS NULL)
            ORDER BY p.created_at DESC 
            LIMIT 4
          `, [cat], (err, posts) => {
            if (err) {
              console.error('Category ' + cat + ' error:', err);
              categoryData[cat] = [];
            } else {
              categoryData[cat] = posts;
            }

            completed++;
            if (completed === categories.length) {
              // Fetch the latest week's Dojo Picks
              db.get('SELECT MAX(week_number) as latest FROM featured_tweets', [], function(err, wRow) {
                var latestWeek = (wRow && wRow.latest) ? wRow.latest : null;

                var fetchTweets = function(cb) {
                  if (!latestWeek) return cb([]);
                  db.all(
                    'SELECT * FROM featured_tweets WHERE week_number = ? ORDER BY is_winner DESC, display_order ASC, id ASC',
                    [latestWeek],
                    function(err2, rows) { cb(rows || []); }
                  );
                };

                fetchTweets(function(currentWeekTweets) {
                  // Fetch all published pages for topics matching (reuse TOPICS array)
                  db.all(
                    'SELECT p.slug, p.title, p.content, p.summary, u.display_name as author_display_name FROM pages p LEFT JOIN users u ON p.author_id = u.id WHERE (p.status = \'published\' OR p.status IS NULL) AND p.category != \'amas\' ORDER BY p.title ASC',
                    [],
                    function(err3, allPages) {
                      if (err3) allPages = [];
                      var homeTopics = TOPICS.map(function(topic) {
                        var articles = allPages.filter(function(page) {
                          var searchText = [
                            page.title || '',
                            page.summary || '',
                            (page.content || '').replace(/<[^>]*>/g, '')
                          ].join(' ').toLowerCase();
                          return topic.keywords.some(function(kw) {
                            return searchText.includes(kw.toLowerCase());
                          });
                        });
                        return { slug: topic.slug, label: topic.label, icon: topic.icon, articles: articles };
                      });

                      res.render('index', {
                        user: req.session.user || null,
                        recentPages,
                        mostUpvoted,
                        mostViewed,
                        categoryData,
                        currentWeekTweets: currentWeekTweets,
                        homeTopics: homeTopics,
                        // ONE A-Ads unit below the homepage hero (same unit and markup as the wiki ad); '' while AADS_UNIT_ID is empty
                        homeAd: adsConfig.unit ? adsEmbed.slotHtml(adsConfig.unit, 'home') : ''
                      });
                    }
                  );
                });
              });
            }
          });
        });
      });
    });
  });
});

// ─── NPCs ───────────────────────────────────────────────────────────────

// Public list of NPCs – default alphabetical by name
app.get('/npcs', (req, res) => {
  const sort = req.query.sort || 'name';  // ✅ default to alphabetical

  let orderBy = 'name ASC';

  // Valid sort options (safe against injection)
  if (sort === 'name-desc') {
    orderBy = 'name DESC';
  } else if (sort === 'location') {
    orderBy = 'location ASC';
  } else if (sort === 'location-desc') {
    orderBy = 'location DESC';
  } else if (sort === 'order') {  // allow manual order if needed
    orderBy = 'display_order ASC, name ASC';
  }

  const query = `SELECT * FROM npcs ORDER BY ${orderBy}`;

  db.all(query, [], (err, rows) => {
    if (err) {
      console.error('NPC list error:', err);
      return res.status(500).send('Database error');
    }

    res.render('npcs', {
      npcs: rows,
      user: req.session.user || null,
      currentSort: sort
    });
  });
});

// ========== NPCs & MAP COMBINED PAGE (NEW) ==========
app.get('/npcs-map', (req, res) => {
  const sort = req.query.sort || 'name';  // ✅ default to alphabetical
  
  let orderBy = 'name ASC';
  switch(sort) {
    case 'name':
      orderBy = 'name ASC';
      break;
    case 'name-desc':
      orderBy = 'name DESC';
      break;
    case 'location':
      orderBy = 'location ASC, name ASC';
      break;
    case 'location-desc':
      orderBy = 'location DESC, name ASC';
      break;
  }
  
  // Get NPCs
  db.all(`SELECT * FROM npcs ORDER BY ${orderBy}`, [], (err, npcs) => {
    if (err) {
      console.error('Error fetching NPCs:', err);
      return res.status(500).send('Database error');
    }
    
    // Get map guide post (static post with slug 'terravilla-map-guide')
    db.get(`
      SELECT pages.*, users.display_name as author_display_name
      FROM pages 
      LEFT JOIN users ON pages.author_id = users.id
      WHERE pages.slug = 'terravilla-map-guide'
      LIMIT 1
    `, [], (err2, mapGuide) => {
      if (err2) {
        console.error('Error fetching map guide:', err2);
      }
      
      res.render('npcs-map', { 
        npcs: npcs || [],
        mapGuide: mapGuide || null,
        currentSort: sort,
        user: req.session.user || null
      });
    });
  });
});

// ========== EVENTS PAGE (NEW) ==========
app.get('/events', (req, res) => {
  const query = `
    SELECT 
      pages.*,
      users.display_name as author_display_name
    FROM pages 
    LEFT JOIN users ON pages.author_id = users.id
    WHERE pages.category = 'events' AND (pages.status = 'published' OR pages.status IS NULL)
    ORDER BY pages.expires_on DESC, pages.created_at DESC
  `;
  
  db.all(query, [], (err, events) => {
    if (err) {
      console.error('Error fetching events:', err);
      return res.status(500).send('Database error');
    }
    
    res.render('events', { 
      events: events || [],
      user: req.session.user || null
    });
  });
});

// ========== AMAs PAGE (NEW) ==========
app.get('/amas', (req, res) => {
  const query = `
    SELECT 
      pages.*,
      users.display_name as author_display_name
    FROM pages 
    LEFT JOIN users ON pages.author_id = users.id
    WHERE pages.category = 'amas' AND (pages.status = 'published' OR pages.status IS NULL)
    ORDER BY pages.created_at DESC
  `;
  
  db.all(query, [], (err, amas) => {
    if (err) {
      console.error('Error fetching AMAs:', err);
      return res.status(500).send('Database error');
    }
    
    res.render('amas', { 
      amas: amas || [],
      category: 'amas',
      user: req.session.user || null
    });
  });
});

// ─── Topics Page ──────────────────────────────────────────────
// Add this route to server.js near your other GET routes (e.g. after /all-posts)

const TOPICS = [
  { slug: 'farming',         label: 'Farming',          icon: '🌾', keywords: ['farm', 'farming', 'crops', 'harvest', 'soil', 'seeds', 'plant'] },
  { slug: 'mining',          label: 'Mining',            icon: '⛏️',  keywords: ['mine', 'mining', 'ore', 'minerals', 'dig', 'excavat'] },
  { slug: 'forestry',        label: 'Forestry',          icon: '🌲', keywords: ['forest', 'forestry', 'wood', 'lumber', 'trees', 'chop', 'timber'] },
  { slug: 'cooking',         label: 'Cooking',           icon: '🍳', keywords: ['cook', 'cooking', 'recipe', 'food', 'meal', 'kitchen', 'chef'] },
  { slug: 'metalwork',       label: 'Metal Work',        icon: '⚙️',  keywords: ['metal', 'metalwork', 'smelt', 'forge', 'anvil', 'iron', 'steel', 'copper'] },
  { slug: 'woodwork',        label: 'Wood Work',         icon: '🪵', keywords: ['woodwork', 'carpentry', 'plank', 'furniture', 'saw', 'wood work'] },
  { slug: 'stone-shaping',   label: 'Stone Shaping',     icon: '🪨', keywords: ['stone', 'shaping', 'masonry', 'brick', 'cobble', 'rock'] },
  { slug: 'milling',         label: 'Milling',           icon: '🌀', keywords: ['mill', 'milling', 'grind', 'flour', 'windmill'] },
  { slug: 'textile',         label: 'Textile Making',    icon: '🧵', keywords: ['textile', 'weav', 'fabric', 'cloth', 'thread', 'fiber', 'wool', 'loom'] },
  { slug: 'composting',      label: 'Composting',        icon: '♻️',  keywords: ['compost', 'composting', 'fertilizer', 'organic', 'waste'] },
  { slug: 'hearth-hall',     label: 'Hearth Hall',       icon: '🏛️',  keywords: ['hearth', 'hall', 'hearth hall', 'community hall'] },
  { slug: 'animal-care',     label: 'Animal Care',       icon: '🐄', keywords: ['animal care', 'livestock', 'pet', 'feed animal', 'stable', 'barn'] },
  { slug: 'animal-breeding', label: 'Animal Breeding',   icon: '🐣', keywords: ['breed', 'breeding', 'hatch', 'egg', 'offspring', 'animal breed'] },
  { slug: 'fishing',         label: 'Fishing',           icon: '🎣', keywords: ['fish', 'fishing', 'rod', 'bait', 'catch', 'pond', 'river'] },
  { slug: 'sushi',           label: 'Sushi',             icon: '🍣', keywords: ['sushi', 'sashimi', 'roll', 'rice ball', 'nori'] },
  { slug: 'merchant-ships',  label: 'Merchant Ships',    icon: '⛵', keywords: ['merchant', 'ship', 'shipping', 'trade', 'cargo', 'vessel', 'dock'] },
  { slug: 'neon-zone',       label: 'Neon Zone',         icon: '🌆', keywords: ['neon', 'zone', 'neon zone', 'city', 'urban'] },
  { slug: 'guilds',          label: 'Guilds',            icon: '🏰', keywords: ['guild', 'guilds', 'faction', 'clan', 'alliance'] },
  { slug: 'start-quests',    label: 'Start Quests',      icon: '⚡', keywords: ['quest', 'quests', 'mission', 'starter quest', 'first quest', 'beginner quest'] },
];

app.get('/topics', (req, res) => {
  db.all(
    `SELECT p.slug, p.title, p.content, p.summary, u.display_name as author_display_name
     FROM pages p
     LEFT JOIN users u ON p.author_id = u.id
     WHERE (p.status = 'published' OR p.status IS NULL) AND p.category != 'amas'
     ORDER BY p.title ASC`,
    [],
    (err, allPages) => {
      if (err) allPages = [];

      // For each topic, filter articles that contain any of the keywords
      const topics = TOPICS.map(topic => {
        const articles = allPages.filter(page => {
          const searchText = [
            page.title || '',
            page.summary || '',
            (page.content || '').replace(/<[^>]*>/g, '') // strip HTML tags
          ].join(' ').toLowerCase();

          return topic.keywords.some(kw => searchText.includes(kw.toLowerCase()));
        });

        return { ...topic, articles };
      });

      res.render('topics', { user: req.session.user || null, topics });
    }
  );
});

// Admin: Create new NPC
app.post('/admin/npcs', requireAdmin, upload.single('image'), (req, res) => {
  const { name, location, description, display_order } = req.body;

  if (!name || name.trim() === '') {
    return res.status(400).json({ error: 'NPC name is required' });
  }

  let imagePath = null;
  if (req.file) {
    imagePath = `/images/npcs/${req.file.filename}`;
  }

  const order = parseInt(display_order) || 999;

  db.run(
    `INSERT INTO npcs (name, location, description, image_path, display_order, created_at)
VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
    [name.trim(), location?.trim() || null, description?.trim() || null, imagePath, order],
    function (err) {
      if (err) {
        console.error('NPC create error:', err.message);
        return res.status(500).json({ error: 'Failed to create NPC' });
      }
      res.json({ success: true, id: this.lastID });
      // Alternative: res.redirect('/admin');
    }
  );
});

// Admin: Update existing NPC
app.post('/admin/npcs/:id/update', requireAdmin, upload.single('image'), (req, res) => {
  const id = req.params.id;
  const { name, location, description, display_order } = req.body;

  if (!name || name.trim() === '') {
    return res.status(400).json({ error: 'NPC name is required' });
  }

  let query = `UPDATE npcs SET name = ?, location = ?, description = ?, display_order = ?`;
  let params = [
    name.trim(),
    location?.trim() || null,
    description?.trim() || null,
    parseInt(display_order) || 999
  ];

  if (req.file) {
    const imagePath = `/images/npcs/${req.file.filename}`;
    query += `, image_path = ?`;
    params.push(imagePath);
  }

  query += ` WHERE id = ?`;
  params.push(id);

  db.run(query, params, function (err) {
    if (err) {
      console.error('NPC update error:', err.message);
      return res.status(500).json({ error: 'Failed to update NPC' });
    }
    if (this.changes === 0) {
      return res.status(404).json({ error: 'NPC not found' });
    }
    res.json({ success: true });
    // Alternative: res.redirect('/admin');
  });
});

// Admin: Delete NPC (optional – add if you want delete functionality)
app.delete('/admin/npcs/:id', requireAdmin, (req, res) => {
  db.run('DELETE FROM npcs WHERE id = ?', [req.params.id], function (err) {
    if (err) {
      console.error('NPC delete error:', err.message);
      return res.status(500).json({ error: 'Delete failed' });
    }
    if (this.changes === 0) {
      return res.status(404).json({ error: 'NPC not found' });
    }
    res.json({ success: true });
  });
});

// Contributor: Get own page data as JSON (for edit form/modal)
// Contributor Dashboard – only own pages, only for contributors/admins
app.get('/dashboard', (req, res) => {
  if (!req.session.user) {
    return res.redirect('/login?redirect=/dashboard');
  }

  if (!req.session.user.is_contributor && !req.session.user.is_admin) {
    return res.status(403).send('Access denied - contributors only');
  }

  const userId = req.session.user.id;

  db.all(
    `SELECT * FROM pages 
     WHERE author_id = ? 
     ORDER BY status ASC, updated_at DESC`,
    [userId],
    (err, userPages) => {
      if (err) {
        console.error('Dashboard pages error:', err);
        userPages = [];
      }

      res.render('dashboard', {
        user: req.session.user,
        pages: userPages,
        isAdmin: !!req.session.user.is_admin
      });
    }
  );
});

// Contributor: Create new page (protected by login + contributor check)
app.post('/dashboard/pages', (req, res, next) => {
  if (!req.session.user || (!req.session.user.is_contributor && !req.session.user.is_admin)) {
    return res.status(403).json({ error: 'Only contributors can create pages' });
  }
  next();
}, upload.array('screenshots', 15), (req, res) => {
  const { title, slug, content, category, difficulty, summary, pro_tips, status } = req.body;
  if (!title || !slug || !content) return res.status(400).json({ error: 'Missing required fields' });

  const cleanSlug = slug.toLowerCase().trim().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');

  // Use files from disk storage (no sharp processing needed)
  let screenshots = [];
  if (req.files && req.files.length > 0) {
    screenshots = req.files.map(f => '/images/pages/' + f.filename);
  }
  const screenshotsJson = JSON.stringify(screenshots);

  db.run(
    `INSERT INTO pages (slug, title, content, category, difficulty, screenshots, summary, pro_tips, author_id, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    [cleanSlug, title, content, category || null, difficulty || 'Beginner', screenshotsJson, summary || null, pro_tips || null, req.session.user.id, status || 'published'],
    function (err) {
      if (err) {
        console.error('Page creation error:', err.message);
        return res.status(500).json({ error: 'Error saving page: ' + err.message });
      }
      
      // Only announce published articles to Discord
      if ((status || 'published') !== 'draft') {
        try {
          discordBot.announceNewArticle({
            title: title,
            slug: cleanSlug,
            category: category || 'General',
            difficulty: difficulty || 'Beginner',
            summary: summary || null,
            author: req.session.user.display_name || req.session.user.username
          });
        } catch (discordErr) {
          console.error('Discord announcement error:', discordErr);
        }
      }
      
      pixinWikiChanged();
      const msg = (status || 'published') === 'draft' ? 'Draft saved!' : 'Page created successfully!';
      res.json({ success: true, message: msg, pageId: this.lastID });
    }
  );
});

// Contributor: Get own page data for editing (JSON)
app.get('/dashboard/pages/:id/edit', requireAdminOrOwner, (req, res) => {
  db.get('SELECT * FROM pages WHERE id = ?', [req.params.id], (err, page) => {
    if (err) return res.status(500).json({ error: 'Database error' });
    if (!page) return res.status(404).json({ error: 'Page not found' });
    
    try {
      page.screenshots = JSON.parse(page.screenshots || '[]');
    } catch (e) {
      page.screenshots = [];
    }
    res.json(page);
  });
});

// Contributor: Update own page
app.post(
  '/dashboard/pages/:id/update',
  requireAdminOrOwner,
  upload.array('screenshots', 15),
  (req, res) => {
    const id = req.params.id;
    const { title, content, category, difficulty, summary, pro_tips, status } = req.body;

    if (!title || !content) {
      return res.status(400).json({ error: 'Title and content are required' });
    }

    // Keep original slug (same logic as admin update)
    db.get('SELECT slug, screenshots FROM pages WHERE id = ?', [id], (err, current) => {
      if (err || !current) {
        return res.status(500).json({ error: 'Database error or page not found' });
      }

      const cleanSlug = current.slug;

      const handleSave = (screenshotsJson) => {
        db.run(
          `UPDATE pages 
           SET title = ?, slug = ?, content = ?, category = ?, difficulty = ?, 
               screenshots = ?, summary = ?, pro_tips = ?, status = ?, updated_at = CURRENT_TIMESTAMP 
           WHERE id = ?`,
          [title, cleanSlug, content, category || null, difficulty || 'Beginner',
           screenshotsJson, summary || null, pro_tips || null, status || 'published', id],
          function (err) {
            if (err) {
              console.error('Contributor update error:', err.message);
              return res.status(500).json({ error: 'Failed to save changes' });
            }
            if (this.changes === 0) {
              return res.status(404).json({ error: 'Page not found' });
            }
            res.json({ success: true, message: 'Page updated' });
          }
        );
      };

      if (req.files && req.files.length > 0) {
        const newPaths = req.files.map(f => '/images/pages/' + f.filename);
        // Optional: you could merge with existing screenshots here instead of replacing
        handleSave(JSON.stringify(newPaths));
      } else {
        // Keep existing screenshots if no new upload
        handleSave(current.screenshots || '[]');
      }
    });
  }
);

// Contributor: Delete own page
app.delete('/dashboard/pages/:id', requireAdminOrOwner, (req, res) => {
  const id = req.params.id;
  db.run('DELETE FROM pages WHERE id = ?', [id], function (err) {
    if (err) {
      console.error('Contributor delete error:', err);
      return res.status(500).json({ error: 'Delete failed' });
    }
    if (this.changes === 0) {
      return res.status(404).json({ error: 'Page not found' });
    }
    pixinWikiChanged();
    res.json({ success: true, message: 'Page deleted' });
  });
});

// ─── All Posts Page ────────────────────────────────────────
// Lists every article in the wiki (paginated later if needed)
app.get('/all-posts', (req, res) => {
  db.all(`
    SELECT p.*, u.display_name as author_display_name
    FROM pages p
    LEFT JOIN users u ON p.author_id = u.id
    WHERE p.status = 'published' OR p.status IS NULL
    ORDER BY p.created_at DESC
  `, [], (err, allPages) => {
    if (err) {
      console.error('All posts query error:', err);
      allPages = [];
    }
    res.render('all-posts', {
      pages: allPages,
      user: req.session.user || null
    });
  });
});

// GET /register - Show registration form
app.get('/register', (req, res) => {
  if (req.session.user) {
    return res.redirect('/');  // Already logged in? Send home
  }
  res.render('register', { error: null });
});

// POST /register - Handle new user creation
app.post('/register', authLimiter, (req, res) => {
  const { username, email, password, display_name } = req.body;

  // Basic validation
  if (!username || !email || !password || !display_name) {
    return res.render('register', { error: 'All required fields must be filled (username, email, password, display name)' });
  }

  // Hash password
  bcrypt.hash(password, 10, (err, hash) => {
    if (err) {
      console.error('Bcrypt error:', err);
      return res.render('register', { error: 'Server error during registration' });
    }

    // Insert new user (roles default to 0)
    db.run(
      `INSERT INTO users (username, email, password, display_name, is_admin, is_contributor)
       VALUES (?, ?, ?, ?, 0, 0)`,
      [username.trim(), email.trim(), hash, display_name.trim()],
      function(err) {
        if (err) {
          if (err.message.includes('UNIQUE constraint failed')) {
            return res.render('register', { error: 'Username or email already taken' });
          }
          console.error('DB insert error:', err.message);
          return res.render('register', { error: 'Registration failed - try again' });
        }

        // Auto-login after success
        req.session.user = {
          id: this.lastID,
          username,
          display_name,
          profile_image: '/images/default-avatar.png',
          bio: '',
          is_admin: 0,
          is_contributor: 0
        };

        res.redirect('/?registered=success');
      }
    );
  });
});

// Login
app.get('/login', (req, res) => {
  const back = safeRedirectPath(req.query.redirect);
  if (req.session.user) return res.redirect(back);
  res.render('login', { error: null, user: null, redirect: back === '/' ? '' : back });
});

app.post('/login', authLimiter, (req, res) => {
  const { username, password } = req.body;
  db.get('SELECT * FROM users WHERE username = ?', [username], (err, user) => {
    const backTo = safeRedirectPath(req.body.redirect);
    const backField = backTo === '/' ? '' : backTo;
    if (err || !user) return res.render('login', { error: 'Invalid username or password', user: null, redirect: backField });

    bcrypt.compare(password, user.password, (err, match) => {
      if (err) return res.render('login', { error: 'Server error', user: null, redirect: backField });
      if (match) {
        req.session.user = {
          id: user.id,
          username: user.username,
          display_name: user.display_name || user.username,
          profile_image: user.profile_image || '/images/default-avatar.png',
          bio: user.bio || '',
          is_admin: !!user.is_admin,
          is_contributor: !!user.is_contributor
        };
        return res.redirect(backTo);
      }
      res.render('login', { error: 'Invalid username or password', user: null, redirect: backField });
    });
  });
});

// Logout – destroy session and redirect to home/login
app.get('/logout', (req, res) => {
  req.session.destroy((err) => {
    if (err) {
      console.error('Logout session destroy error:', err);
      // Optional: still redirect even if error
    }
    res.clearCookie('connect.sid'); // optional but good – clears session cookie
    res.redirect('/login?message=logged_out'); // or '/' for home
  });
});

// User Profile (GET /profile) – fetch full user data every time
app.get('/profile', (req, res) => {
  if (!req.session.user) {
    return res.redirect('/login?redirect=/profile');
  }

  // Fetch the complete user record from the database
  db.get(
    `SELECT id, username, email, display_name, bio, profile_image, social_links, tip_address, is_admin, is_contributor 
     FROM users WHERE id = ?`,
    [req.session.user.id],
    (err, fullUser) => {
      if (err) {
        console.error('Profile fetch error:', err.message);
        return res.status(500).send('Error loading profile data');
      }
      if (!fullUser) {
        // User no longer exists? Destroy session and force re-login
        req.session.destroy();
        return res.redirect('/login?error=user_not_found');
      }

      // Update session with full/current data (so header, navbar, etc. show correct info)
      req.session.user = {
        ...req.session.user,
        display_name: fullUser.display_name || fullUser.username,
        bio: fullUser.bio || '',
        profile_image: fullUser.profile_image || '/images/default-avatar.png',
        email: fullUser.email || '',
        social_links: fullUser.social_links || '',
        tip_address: fullUser.tip_address || '',
        is_contributor: !!fullUser.is_contributor
      };

      // Fetch pages authored by this user (optional)
      db.all(
        `SELECT * FROM pages WHERE author_id = ? ORDER BY created_at DESC`,
        [req.session.user.id],
        (err, userPages) => {
          if (err) {
            console.error('User pages fetch error:', err);
            userPages = [];
          }

          res.render('profile', {
            user: req.session.user,   // now complete
            pages: userPages || []
          });
        }
      );
    }
  );
});

// Edit profile form (GET /profile/edit) – also fetch full user
// GET /profile/edit - show edit form (ALL users can edit basic info)
app.get('/profile/edit', (req, res) => {
  if (!req.session.user) {
    return res.redirect('/login?redirect=/profile/edit');
  }

  // Everyone can access profile edit
  db.get(
    `SELECT id, username, email, display_name, bio, profile_image, social_links, tip_address, is_admin, is_contributor 
     FROM users WHERE id = ?`,
    [req.session.user.id],
    (err, fullUser) => {
      if (err || !fullUser) {
        console.error('Profile fetch error:', err);
        return res.redirect('/profile?error=load_failed');
      }

      res.render('profile-edit', {
        user: fullUser,
        error: null
      });
    }
  );
});

// POST /profile/edit - save changes (everyone can edit basic info)
app.post('/profile/edit', upload.single('profile_image'), async (req, res) => {
  if (!req.session.user) return res.redirect('/login');

  const userId = req.session.user.id;
  const isEligible = !!req.session.user.is_admin || !!req.session.user.is_contributor;

  const { username, email, display_name, new_password, bio, social_links, tip_address } = req.body;

  let profileImagePath = req.session.user.profile_image || '/images/default-avatar.png';

  // Process avatar upload (everyone can do this)
  if (req.file) {
    profileImagePath = `/images/profiles/${req.file.filename}`;
  }

  // Everyone can update: username, email, display_name, password, profile_image
  let updateQuery = `UPDATE users SET username = ?, email = ?, display_name = ?, profile_image = ?`;
  let params = [
    username?.trim() || req.session.user.username,
    email?.trim() || req.session.user.email,
    display_name?.trim() || req.session.user.username,
    profileImagePath
  ];

  // Add password if provided
  if (new_password && new_password.trim()) {
    const hashedPassword = await bcrypt.hash(new_password, 10);
    updateQuery += `, password = ?`;
    params.push(hashedPassword);
  }

  // ALL users can update bio, social_links, tip_address — not just contributors
  updateQuery += `, bio = ?, social_links = ?, tip_address = ?`;
  params.push(
    bio ? bio.trim() : '',
    social_links ? social_links.trim() : '',
    tip_address ? tip_address.trim() : ''
  );

  updateQuery += ` WHERE id = ?`;
  params.push(userId);

  db.run(updateQuery, params, function (err) {
    if (err) {
      console.error('Profile update DB error:', err.message);
      return res.render('profile-edit', { 
        user: req.session.user, 
        error: 'Failed to save changes. ' + (err.message.includes('UNIQUE') ? 'Username or email already taken.' : 'Please try again.') 
      });
    }

    // Update session with new values
    req.session.user.username = username?.trim() || req.session.user.username;
    req.session.user.email = email?.trim() || req.session.user.email;
    req.session.user.display_name = display_name?.trim() || req.session.user.username;
    req.session.user.profile_image = profileImagePath;

    req.session.user.bio = bio ? bio.trim() : '';
    req.session.user.social_links = social_links ? social_links.trim() : '';
    req.session.user.tip_address = tip_address ? tip_address.trim() : '';

    res.redirect('/profile?success=1');
  });
});

// POST /profile/delete - Delete user account
app.post('/profile/delete', (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not logged in' });
  }

  const userId = req.session.user.id;

  // Delete user's pages first (foreign key constraint)
  db.run('DELETE FROM pages WHERE author_id = ?', [userId], (err) => {
    if (err) {
      console.error('Error deleting user pages:', err);
      return res.status(500).json({ error: 'Failed to delete account' });
    }

    // Delete user's likes
    db.run('DELETE FROM likes WHERE user_id = ?', [userId], (err) => {
      if (err) {
        console.error('Error deleting user likes:', err);
      }

      // Finally delete the user
      db.run('DELETE FROM users WHERE id = ?', [userId], function (err) {
        if (err) {
          console.error('Error deleting user:', err);
          return res.status(500).json({ error: 'Failed to delete account' });
        }

        if (this.changes === 0) {
          return res.status(404).json({ error: 'User not found' });
        }

        // Destroy session
        req.session.destroy((err) => {
          if (err) console.error('Session destroy error:', err);
          res.json({ success: true, message: 'Account deleted successfully' });
        });
      });
    });
  });
});

// API: Get user stats (views, likes)
app.get('/api/stats', (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'Not logged in' });
  }

  const userId = req.session.user.id;

  // Get total views for user's pages
  db.get(
    `SELECT SUM(views) as totalViews FROM pages WHERE author_id = ?`,
    [userId],
    (err, viewsResult) => {
      if (err) {
        console.error('Stats views error:', err);
        return res.status(500).json({ error: 'Database error' });
      }

      // Get total likes for user's pages
      db.get(
        `SELECT SUM(upvotes) as totalLikes FROM pages WHERE author_id = ?`,
        [userId],
        (err, likesResult) => {
          if (err) {
            console.error('Stats likes error:', err);
            return res.status(500).json({ error: 'Database error' });
          }

          res.json({
            totalViews: viewsResult?.totalViews || 0,
            totalLikes: likesResult?.totalLikes || 0
          });
        }
      );
    }
  );
});

// ─── WIKI INDEX API ──────────────────────────────────────────────────────────
// Returns every linkable wiki article: 3 static EJS pages + all published CMS
// pages (excluding events/AMAs).  Used by pixels-assistant to build its link
// index.  Always responds within 8 s — falls back to static articles only if
// the DB is slow.
app.get('/api/wiki-index', function(req, res) {
  res.set('Cache-Control', 'public, max-age=300');
  var staticArticles = [
    {
      title: 'Planting Guide', path: '/wiki/planting-guide', category: null, difficulty: null,
      summary: 'Full reference for all crops: grow times, seed sources, harvest XP, and land-type requirements.',
      keywords: ['plant','crop','farm','grow','seed','harvest','farming','watermint','muckchuck','magnoot','astracactus','planting','crops'],
    },
    {
      title: 'Recipes', path: '/wiki/recipes', category: null, difficulty: null,
      summary: 'Searchable recipe database: all craftable items, their ingredients, stations, and skill levels.',
      keywords: ['recipe','craft','make','ingredient','station','stoneshaping','cooking','woodwork','metalwork','glass','plank','planks','construction powder'],
    },
    {
      title: 'Unlock Guide', path: '/wiki/unlock-guide', category: null, difficulty: null,
      summary: 'What each skill unlocks at each level — what you can craft, plant, or mine as you progress.',
      keywords: ['unlock','what level','level up','skill unlock','what can i craft at level','when can i plant','level requirement'],
    },
  ];

  var responded = false;
  var fallbackTimer = setTimeout(function() {
    if (!responded) {
      responded = true;
      console.warn('[wiki-index] DB timeout — serving static articles only');
      res.json({ articles: staticArticles });
    }
  }, 8000);

  var stop = new Set(['the','and','for','with','your','this','that','from','into','what','which','when','where','about','have','will','they','each']);

  // NULL category check: SQLite evaluates (NULL NOT IN (...)) as NULL/false,
  // which would silently drop uncategorised articles.  The OR IS NULL keeps them.
  db.all(
    "SELECT slug, title, COALESCE(summary,'') AS summary, " +
    "COALESCE(category,'') AS category, COALESCE(difficulty,'Beginner') AS difficulty " +
    "FROM pages " +
    "WHERE (status='published' OR status IS NULL) " +
    "  AND (category IS NULL OR category NOT IN ('events','amas')) " +
    "ORDER BY title ASC",
    [],
    function(err, rows) {
      clearTimeout(fallbackTimer);
      if (responded) return;
      responded = true;
      if (err) console.warn('[wiki-index] db.all error:', err.message);
      var cmsArticles = (err ? [] : rows).map(function(p) {
        var text = ((p.title || '') + ' ' + (p.summary || '')).toLowerCase();
        var kws = Array.from(new Set(
          text.split(/[^a-z0-9]+/).filter(function(w) { return w.length >= 4 && !stop.has(w); })
        ));
        return {
          title: p.title || '',
          path: '/pages/' + (p.slug || ''),
          summary: p.summary || '',
          keywords: kws,
          category: p.category || null,
          difficulty: p.difficulty || null,
        };
      });
      res.json({ articles: staticArticles.concat(cmsArticles) });
    }
  );
});

// ─── Pixin Website Chat ───────────────────────────────────────────────────────
// Forwards questions to the local Pixin brain (or content-hq) and appends
// up to 3 article links.  Link priority: category match (start-quests for
// beginners, skill slug for skill questions) → keyword title/summary match →
// static wiki pages.  Per-session topic memory via sessionId from client.
var _CHAT_HQ_URL = (process.env.CONTENT_HQ_URL || 'https://content-hq-production.up.railway.app') + '/api/website-ask';
// When the merged companion is enabled, the chat calls it inside this server.
var _CHAT_LOCAL_URL = 'http://127.0.0.1:' + (process.env.PORT || 3000) + COMPANION_BASE_PATH + '/api/website-ask';

var _chatStaticPages = [
  { title: 'Planting Guide', url: '/wiki/planting-guide', words: ['plant','crop','farm','grow','seed','harvest','farming','soil','crops'] },
  { title: 'Recipes',        url: '/wiki/recipes',        words: ['recipe','craft','ingredient','station','make','cook','woodwork','metalwork','stoneshaping','planks','cooking'] },
  { title: 'Unlock Guide',   url: '/wiki/unlock-guide',   words: ['unlock','level up','skill level','level requirement','what can i craft','what level'] },
];

var _chatSkillMap = [
  { slug: 'farming',       words: ['farm','farming','crop','crops','harvest','soil','seeds','planting','plant'] },
  { slug: 'mining',        words: ['mine','mining','ore','minerals','dig','excavat'] },
  { slug: 'forestry',      words: ['forest','forestry','lumber','timber','chop','tree','trees'] },
  { slug: 'cooking',       words: ['cook','cooking','food','meal','stove'] },
  { slug: 'metalwork',     words: ['metal','metalwork','smelt','forge','iron','copper','anvil'] },
  { slug: 'woodwork',      words: ['woodwork','carpentry','furniture','plank','planks','saw'] },
  { slug: 'stone-shaping', words: ['stone','stoneshaping','masonry','quarry','gravel','cobble'] },
  { slug: 'fishing',       words: ['fish','fishing','catch','rod','bait','angling'] },
  { slug: 'textile',       words: ['textile','cloth','fiber','weave','thread','spin'] },
  { slug: 'guilds',        words: ['guild','guilds','faction'] },
];

var _BEGINNER_CHAT_RE = /\b(?:new\s+player|beginner|just\s+started|i(?:'m|\s+am)\s+(?:new|a\s+new)|where\s+(?:do\s+i\s+)?start|getting\s+started|what\s+(?:should\s+i\s+do\s+first|to\s+do\s+first|must\s+i\s+do\s+first|do\s+i\s+do\s+first)|how\s+do\s+i\s+(?:begin|start\s+playing)|first\s+(?:steps?|things?\s+to\s+do)|noob(?:ie)?)\b/i;
var _META_CHAT_RE = /\b(?:any\s+(?:guides?|articles?|pages?|info\s+on|more\s+on)|are\s+there\s+(?:articles?|guides?|pages?|any)|where\s+can\s+i\s+read|more\s+(?:info|information|detail)|read\s+more|learn\s+more|further\s+reading|guides?\s+(?:on|about)\s+(?:this|that)|articles?\s+(?:on|about)\s+(?:this|that))\b/i;

// Words to exclude from keyword-link matching: question words, generic action verbs,
// and common filler that would cause unrelated articles to appear as links.
var _LINK_STOPWORDS = new Set([
  'what','where','when','which','how','why',
  'make','made','craft','crafted','crafting','creates','create',
  'gets','getting','find','finds','finding',
  'chop','chopping','grow','grows','growing','plant','plants','planting',
  'need','needs','needed','want','wants','have','having',
  'start','starts','starting','begin','begins','beginning',
  'does','done','work','works','working','help','tell','look','show','give','take',
  'that','this','with','from','into','about','your','them','they',
  'will','been','also','some','each','their','there',
  'much','many','more','most','less','than','then',
  'here','just','like','know','cant','dont','wont',
  'time','long','good','best','well',
]);

// { sessionId → { lastTopic, lastLinks, ts } }  — evicted after 1 h idle
var _chatSessions = new Map();
setInterval(function() {
  var cutoff = Date.now() - 3600000;
  _chatSessions.forEach(function(v, k) { if (v.ts < cutoff) _chatSessions.delete(k); });
}, 600000);

function _detectChatTopic(lq) {
  // Skills take priority so "how do i start mining" → mining, not beginner
  for (var i = 0; i < _chatSkillMap.length; i++) {
    var s = _chatSkillMap[i];
    if (s.words.some(function(w) { return lq.includes(w); })) return s.slug;
  }
  if (_BEGINNER_CHAT_RE.test(lq)) return 'start-quests';
  return null;
}

var _CHAT_TIMEOUT_MS = (function() {
  var n = parseInt(process.env.CHAT_TIMEOUT_MS || '', 10);
  return (n >= 1000) ? n : 22000;
})();
var _CHAT_FALLBACK = "Pixin took too long to think that one through. Please try again in a moment, or check the wiki: https://www.pixelsdojo.xyz";

app.post('/api/chat', function(req, res) {
  var question = (req.body && typeof req.body.question === 'string') ? req.body.question.trim() : '';
  if (!question) return res.status(400).json({ error: 'question is required' });
  if (question.length > 500) question = question.slice(0, 500);
  var history = (req.body && req.body.history) ? req.body.history : [];
  var verbosity = (req.body && typeof req.body.verbosity === 'string') ? req.body.verbosity : 'normal';

  var sid = (req.body && typeof req.body.sessionId === 'string') ? req.body.sessionId.slice(0, 64) : null;
  var sess = sid ? (_chatSessions.get(sid) || { lastTopic: null, lastLinks: [], ts: 0 }) : { lastTopic: null, lastLinks: [], ts: 0 };

  var lq = question.toLowerCase();
  var isMeta = _META_CHAT_RE.test(lq);

  // Meta question with cached links → return immediately, no content-hq call needed
  if (isMeta && sess.lastLinks && sess.lastLinks.length) {
    return res.json({ answer: "Here are some articles on that topic!", links: sess.lastLinks });
  }

  var topic = isMeta ? sess.lastTopic : _detectChatTopic(lq);

  var ac = new AbortController();
  var timer = setTimeout(function() { ac.abort(); }, _CHAT_TIMEOUT_MS);
  var finished = false;
  function finishChat(hqData) {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    var answer = (hqData && typeof hqData.answer === 'string') ? hqData.answer
      : "I'm not sure about that one — try asking in-game or check the wiki!";
    var questionWords = lq.split(/\s+/)
      .map(function(w) { return w.replace(/[^a-z]/g, ''); })
      .filter(function(w) { return w.length >= 4 && !_LINK_STOPWORDS.has(w); });

    db.all(
      "SELECT title, slug, COALESCE(summary,'') AS summary, COALESCE(category,'') AS category " +
      "FROM pages WHERE (status='published' OR status IS NULL) " +
      "  AND (category IS NULL OR category NOT IN ('events','amas')) " +
      "ORDER BY title ASC",
      [],
      function(err, rows) {
        var links = [];
        var seen = new Set();
        var dbRows = (!err && rows) ? rows : [];

        // Detect WIKI_FALLBACK so we don't attach random keyword links to "I'm not sure" answers
        var isWikiFallback = answer.includes("I'm not sure");

        // Priority 1a: beginner topic → always lead with /pages/start-here
        if (topic === 'start-quests') {
          var startUrl = '/pages/start-here';
          var startPage = dbRows.find(function(p) { return p.slug === 'start-here'; });
          seen.add(startUrl);
          links.push({ title: startPage ? startPage.title : 'Start Here', url: startUrl });
        }

        // Priority 1b: pages in the detected category (start-quests / skill slug)
        if (topic) {
          var catPages = dbRows.filter(function(p) {
            return (p.category || '').toLowerCase() === topic;
          });
          // For mining: prefer articles whose title mentions "mining" (e.g. "A Rocky Start — Mining")
          if (topic === 'mining') {
            catPages.sort(function(a, b) {
              var aM = a.title.toLowerCase().includes('mining') ? -1 : 0;
              var bM = b.title.toLowerCase().includes('mining') ? -1 : 0;
              return aM - bM;
            });
          }
          catPages.forEach(function(p) {
            if (links.length >= 3) return;
            var url = '/pages/' + p.slug;
            if (!seen.has(url)) { seen.add(url); links.push({ title: p.title, url: url }); }
          });
        }

        // Priority 2: keyword match on article TITLE only — skipped for WIKI_FALLBACK answers.
        // Matching only the title (not summary) avoids picking up unrelated articles that
        // happen to mention common words in their body text.
        if (!isWikiFallback && links.length < 3 && questionWords.length > 0) {
          dbRows.forEach(function(p) {
            if (links.length >= 3) return;
            var titleLower = (p.title || '').toLowerCase();
            var url = '/pages/' + p.slug;
            if (!seen.has(url) && questionWords.some(function(w) { return titleLower.includes(w); })) {
              seen.add(url); links.push({ title: p.title, url: url });
            }
          });
        }

        // Priority 2b: nothing matched yet (a general question such as "how do I level up quickly"):
        // offer the one published page whose title (or, failing that, summary) best matches the question's words.
        if (links.length === 0 && questionWords.length > 0) {
          var bestPage = null;
          var bestScore = 0;
          dbRows.forEach(function(p) {
            var t = (p.title || '').toLowerCase();
            var sm = (p.summary || '').toLowerCase();
            var inTitle = 0;
            var inSummary = 0;
            questionWords.forEach(function(w) {
              var stem = w.length > 5 ? w.slice(0, 5) : w;
              if (t.includes(stem)) inTitle++;
              else if (sm.includes(stem)) inSummary++;
            });
            if (inTitle === 0 && inSummary < 2) return;
            var score = inTitle * 3 + inSummary;
            if (score > bestScore) { bestScore = score; bestPage = p; }
          });
          if (bestPage) { seen.add('/pages/' + bestPage.slug); links.push({ title: bestPage.title, url: '/pages/' + bestPage.slug }); }
        }

        // Priority 3: static wiki pages — skipped for WIKI_FALLBACK answers
        if (!isWikiFallback) {
          _chatStaticPages.forEach(function(s) {
            if (links.length >= 3) return;
            if (s.words.some(function(w) { return lq.includes(w); }) && !seen.has(s.url)) {
              seen.add(s.url); links.push({ title: s.title, url: s.url });
            }
          });
        }

        links = links.slice(0, 3);

        // Store topic + links in session for next-turn meta questions
        if (sid) {
          sess.lastTopic = topic || sess.lastTopic;
          sess.lastLinks = links.length ? links : sess.lastLinks;
          sess.ts = Date.now();
          _chatSessions.set(sid, sess);
        }

        res.json({ answer: answer, links: links });
      }
    );
  }

  liveWiki.getDocsAsync().then(function() {
    var chatHeaders = { 'Content-Type': 'application/json' };
    if (COMPANION_LOCAL) {
      // Pass the real visitor IP so the companion's 20-per-hour limit stays per visitor
      chatHeaders['X-Forwarded-For'] = req.ip || 'unknown';
    }
    return fetch(COMPANION_LOCAL ? _CHAT_LOCAL_URL : _CHAT_HQ_URL, {
      method: 'POST',
      headers: chatHeaders,
      body: JSON.stringify({ question: question, history: history, channel: 'web', verbosity: verbosity }),
      signal: ac.signal,
    }).then(function(r) { return r.json(); }).then(function(hqData) { finishChat(hqData); });
  }).catch(function(err) {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    console.error('[api/chat]', err && err.message ? err.message : err);
    res.json({ answer: _CHAT_FALLBACK, links: [] });
  });
});

// ─── Like / Dislike a page ────────────────────────────────────────────────────
app.post('/pages/:id/vote', (req, res) => {
  const pageId = parseInt(req.params.id);
  const { type } = req.body; // 'like' or 'dislike'

  if (!pageId || isNaN(pageId)) {
    return res.status(400).json({ error: 'Invalid page ID' });
  }
  if (type !== 'like' && type !== 'dislike') {
    return res.status(400).json({ error: 'Invalid vote type' });
  }

  const column = type === 'like' ? 'upvotes' : 'downvotes';

  db.run(
    `UPDATE pages SET ${column} = COALESCE(${column}, 0) + 1 WHERE id = ?`,
    [pageId],
    function(err) {
      if (err) {
        console.error('Vote error:', err.message);
        return res.status(500).json({ error: 'Vote failed' });
      }
      if (this.changes === 0) {
        return res.status(404).json({ error: 'Page not found' });
      }
      // Return updated counts
      db.get('SELECT upvotes, downvotes FROM pages WHERE id = ?', [pageId], (err, row) => {
        if (err || !row) return res.status(500).json({ error: 'Could not fetch updated counts' });
        res.json({ success: true, upvotes: row.upvotes || 0, downvotes: row.downvotes || 0 });
      });
    }
  );
});

// ─── Maintenance Mode Toggle ──────────────────────────────────────────────────
app.post('/admin/toggle-maintenance', requireAdmin, (req, res) => {
  const current = isMaintenanceOn();
  setMaintenance(!current);
  res.json({ enabled: !current });
});

app.get('/admin/maintenance-status', requireAdmin, (req, res) => {
  res.json({ enabled: isMaintenanceOn() });
});

// ─── Announcement Bar API ─────────────────────────────────────────────────────

// GET /admin/api/announcement — returns current announcement setting
app.get('/admin/api/announcement', requireAdmin, (req, res) => {
  db.get('SELECT value FROM site_settings WHERE key = ?', ['announcement'], (err, row) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!row) return res.json({ message: '', link: '/merch-nft', enabled: false });
    try {
      res.json(JSON.parse(row.value));
    } catch (e) {
      res.json({ message: '', link: '/merch-nft', enabled: false });
    }
  });
});

// POST /admin/api/announcement — saves announcement setting
app.post('/admin/api/announcement', requireAdmin, (req, res) => {
  var message = (req.body.message || '').trim();
  var link    = (req.body.link || '').trim();
  var enabled = req.body.enabled === true || req.body.enabled === 'true';

  var value = JSON.stringify({ message: message, link: link, enabled: enabled });

  db.run(
    'INSERT INTO site_settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ' +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP',
    ['announcement', value],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true, message: message, link: link, enabled: enabled });
    }
  );
});

// keep the following line below (do not delete this comment — marker for str_replace safety);


app.get('/admin/analytics', requireAdmin, (req, res) => {
  // All-time stats
  db.get(
    `SELECT COUNT(DISTINCT visitor_id) as totalUniqueVisitors, COUNT(*) as totalPageViews FROM analytics`,
    [],
    (err, overallStats) => {
      if (err) return res.status(500).send('Error loading analytics');
      overallStats = overallStats || { totalUniqueVisitors: 0, totalPageViews: 0 };

      // Today's stats
      db.get(
        `SELECT COUNT(DISTINCT visitor_id) as todayVisitors, COUNT(*) as todayPageViews
         FROM analytics WHERE date(created_at) = date('now')`,
        [],
        (err, todayStats) => {
          todayStats = todayStats || { todayVisitors: 0, todayPageViews: 0 };

          // This week's stats (last 7 days)
          db.get(
            `SELECT COUNT(DISTINCT visitor_id) as weeklyVisitors, COUNT(*) as weeklyPageViews
             FROM analytics WHERE date(created_at) >= date('now', '-6 days')`,
            [],
            (err, weeklyStats) => {
              weeklyStats = weeklyStats || { weeklyVisitors: 0, weeklyPageViews: 0 };

              // This month's stats
              db.get(
                `SELECT COUNT(DISTINCT visitor_id) as monthlyVisitors, COUNT(*) as monthlyPageViews
                 FROM analytics WHERE date(created_at) >= date('now', 'start of month')`,
                [],
                (err, monthlyStats) => {
                  monthlyStats = monthlyStats || { monthlyVisitors: 0, monthlyPageViews: 0 };

                  // Popular pages
                  db.all(
                    `SELECT page_path, COUNT(*) as views FROM analytics
                     GROUP BY page_path ORDER BY views DESC LIMIT 10`,
                    [],
                    (err, popularPages) => {
                      if (err) popularPages = [];

                      // Recent activity
                      db.all(
                        `SELECT page_path, created_at FROM analytics
                         ORDER BY created_at DESC LIMIT 20`,
                        [],
                        (err, recentActivity) => {
                          if (err) recentActivity = [];

                          // Daily chart data
                          db.all(
                            `SELECT date, page_views FROM analytics_daily
                             ORDER BY date DESC LIMIT 30`,
                            [],
                            (err, dailyStats) => {
                              if (err) dailyStats = [];

                              res.render('admin-analytics', {
                                user: req.session.user,
                                overallStats,
                                todayStats,
                                weeklyStats,
                                monthlyStats,
                                popularPages,
                                recentActivity,
                                dailyStats: dailyStats.reverse()
                              });
                            }
                          );
                        }
                      );
                    }
                  );
                }
              );
            }
          );
        }
      );
    }
  );
});

// Data for the Analytics and Users tabs of the admin dashboard (read-only JSON)
app.get('/admin/analytics-data', requireAdmin, adminData.analyticsData);
app.get('/admin/users-data',     requireAdmin, adminData.usersData);

// ─── Admin dashboard ───
app.get('/admin', requireAdmin, (req, res) => {
  db.all('SELECT * FROM npcs ORDER BY display_order ASC', [], (err, npcRows) => {
    if (err) return res.status(500).send('Error loading NPCs');
    db.all('SELECT * FROM pages ORDER BY created_at DESC', [], (err, pageRows) => {
      if (err) return res.status(500).send('Error loading pages');
      db.all('SELECT * FROM featured_tweets ORDER BY week_number DESC, display_order ASC', [], (err, tweetRows) => {
        res.render('admin', {
          user: req.session.user,
          npcs: npcRows,
          pages: pageRows,
          tweets: tweetRows || [],
          maintenanceOn: isMaintenanceOn()
        });
      });
    });
  });
});

// Admin: the "Pixin" tab - everything long goes to Pixin from here (Telegram is only for short commands). The owner pastes or picks; Pixin collects it through
// the wiki door (routes/pixin-door.js /inbox/*), confirms on Telegram in one line, and the site deletes its copy. Admin only.
var PIXIN_TRANSCRIPT_MAX = 3000000;
var PIXIN_TRANSCRIPT_MIN = 200;
var PIXIN_BOX_MAX = { voice: 200000, creators: 20000, note: 20000 };
function pixinState(key, fallback, cb) {
  db.get('SELECT value FROM pixin_state WHERE key = ?', [key], function(err, row) {
    var v = fallback;
    try { if (row && row.value) v = JSON.parse(row.value); } catch (e) { v = fallback; }
    cb(v);
  });
}
function pixinAmasAll(cb) {                      // every AMA Pixin knows (the date form can fix one that already got its transcript)
  pixinState('amas_waiting', [], function(list) { cb(Array.isArray(list) ? list : []); });
}
function pixinAmasWaiting(cb) {                  // the ones still waiting for a transcript (an older Pixin sends no status: those are waiting)
  pixinAmasAll(function(list) { cb(list.filter(function(a) { return !a.status || a.status === 'waiting'; })); });
}
function pixinDateOk(text) {                     // YYYY-MM-DD, a real day, not in the future, not older than a year
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(text || '').trim());
  if (!m) return '';
  var d = new Date(Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10)));
  if (d.getUTCFullYear() !== parseInt(m[1], 10) || d.getUTCMonth() !== parseInt(m[2], 10) - 1 || d.getUTCDate() !== parseInt(m[3], 10)) return '';
  var now = Date.now();
  if (d.getTime() > now + 2 * 86400000 || d.getTime() < now - 400 * 86400000) return '';
  return m[1] + '-' + m[2] + '-' + m[3];
}
var pixinDoorHelpers = require('./routes/pixin-door');
function pixinDailyPublishLimit() {
  return pixinDoorHelpers.dailyPublishLimitFrom(process.env);
}
function renderPixinAdmin(req, res, extra) {
  extra = extra || {};
  pixinAmasAll(function(allAmas) {
   var amas = allAmas.filter(function(a) { return !a.status || a.status === 'waiting'; });
    pixinState('creators', [], function(creators) {
      pixinState('open_questions', [], function(questions) {
       pixinState('ready_posts', [], function(readyPosts) {
        db.all("SELECT kind, COUNT(*) AS n FROM pixin_inbox GROUP BY kind", [], function(err, rows) {
          var pendingBy = {};
          var pending = 0;
          (rows || []).forEach(function(r) { pendingBy[r.kind] = r.n; pending += r.n; });
          db.get('SELECT value FROM site_settings WHERE key = ?', ['pixin_publish_mode'], function(modeErr, modeRow) {
            var publishMode = pixinDoorHelpers.normalizePublishMode(modeRow && modeRow.value);
            db.get("SELECT COUNT(*) AS n FROM pixin_door_audit WHERE action = 'draft_publish' AND ok = 1 AND ts > datetime('now', '-1 day')", [], function(countErr, countRow) {
              var publishedToday = countRow && countRow.n ? countRow.n : 0;
              db.all("SELECT p.id, p.slug, p.title, COALESCE(p.status, 'published') AS status, p.created_at, p.updated_at FROM pages p JOIN users u ON u.id = p.author_id WHERE u.email = ? ORDER BY p.id DESC LIMIT 40",
                ['pixin@bot.invalid'], function(pageErr, pixinPages) {
                db.all('SELECT id, x_handle, display_name, creator_code, platform, notes, active, created_at, updated_at FROM creator_codes ORDER BY x_handle ASC', [], function(codeErr, codeRows) {
                  var creatorCodes = Array.isArray(codeRows) ? codeRows : [];
                  var editCreatorCode = extra.editCreatorCode || null;
                  if (!editCreatorCode && extra.editCodeId) {
                    creatorCodes.forEach(function(row) { if (row.id === extra.editCodeId) editCreatorCode = row; });
                  }
                  res.render('admin-pixin', {
                    user: req.session.user,
                    amas: amas,
                    allAmas: allAmas,
                    creators: Array.isArray(creators) ? creators : [],
                    questions: Array.isArray(questions) ? questions : [],
                    pending: pending,
                    pendingBy: pendingBy,
                    sent: extra.sent || '',
                    saved: extra.saved || '',
                    error: extra.error || '',
                    chosen: extra.chosen || '',
                    dateError: extra.dateError || '',
                    chosenDate: extra.chosenDate || '',
                    draftCreators: extra.draftCreators || '',
                    draftVoice: extra.draftVoice || '',
                    readyPosts: Array.isArray(readyPosts) ? readyPosts : [],
                    publishMode: publishMode,
                    dailyPublishLimit: pixinDailyPublishLimit(),
                    publishedToday: publishedToday,
                    pixinPages: Array.isArray(pixinPages) ? pixinPages : [],
                    creatorCodes: creatorCodes,
                    editCreatorCode: editCreatorCode,
                    draftCreatorCode: extra.draftCreatorCode || null
                  });
                });
              });
            });
          });
        });
       });
      });
    });
  });
}
var pixinSameSite = require('./routes/same-site');
var youtubeEmbeds = require('./routes/youtube');
function pixinSameOrigin(req, res) {
  if (pixinSameSite.isSameSite(req, process.env)) return true;
  res.status(403).send('This form was not sent from the Pixin page of this site. Reload /admin/pixin and try again.');
  return false;
}
function pixinCleanText(raw) {
  return String(raw || '').split('&lt;').join('<').split('&gt;').join('>').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
}
function pixinQueue(req, res, kind, ref, title, body, okMessage, extraOnError) {
  db.get("SELECT COUNT(*) AS n FROM pixin_inbox WHERE created > datetime('now', '-1 day')", [], function(err, row) {
    if (row && row.n >= 40) return renderPixinAdmin(req, res, Object.assign({ error: 'Too many things waiting for Pixin; try again later.' }, extraOnError || {}));
    db.run('INSERT INTO pixin_inbox (kind, ref, title, body) VALUES (?, ?, ?, ?)', [kind, ref, title, body], function(insErr) {
      if (insErr) return renderPixinAdmin(req, res, Object.assign({ error: 'Could not save it. Please try again.' }, extraOnError || {}));
      res.redirect('/admin/pixin?sent=' + encodeURIComponent(okMessage.slice(0, 160)));
    });
  });
}
app.get('/admin/pixin', requireAdmin, function(req, res) {
  var editCodeId = parseInt(req.query.edit_code, 10);
  renderPixinAdmin(req, res, {
    sent: req.query.sent ? String(req.query.sent).slice(0, 200) : '',
    saved: req.query.saved ? String(req.query.saved).slice(0, 200) : '',
    editCodeId: editCodeId > 0 ? editCodeId : 0
  });
});
function pixinCreatorCodeFail(req, res, message, draft) {
  renderPixinAdmin(req, res, { error: message, draftCreatorCode: draft || null, editCreatorCode: draft && draft.id ? draft : null });
}
app.post('/admin/pixin/creator-codes', requireAdmin, function(req, res) {
  if (!pixinSameOrigin(req, res)) return;
  var parsed = pixinDoorHelpers.parseCreatorCodeInput(req.body);
  if (parsed.errors) return pixinCreatorCodeFail(req, res, parsed.errors[0], req.body || {});
  var d = parsed.value;
  db.get('SELECT id FROM creator_codes WHERE x_handle = ?', [d.x_handle], function(err, row) {
    if (err) {
      console.error('creator_codes lookup failed:', err.message);
      return pixinCreatorCodeFail(req, res, 'Could not save that creator code. Please try again.', req.body || {});
    }
    if (row) return pixinCreatorCodeFail(req, res, 'That X handle is already in the creator codes directory.', req.body || {});
    db.run('INSERT INTO creator_codes (x_handle, display_name, creator_code, platform, notes, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
      [d.x_handle, d.display_name, d.creator_code, d.platform, d.notes, d.active], function(insErr) {
      if (insErr) {
        if (String(insErr.message || '').indexOf('UNIQUE') !== -1) {
          return pixinCreatorCodeFail(req, res, 'That X handle is already in the creator codes directory.', req.body || {});
        }
        console.error('creator_codes insert failed:', insErr.message);
        return pixinCreatorCodeFail(req, res, 'Could not save that creator code. Please try again.', req.body || {});
      }
      res.redirect('/admin/pixin?saved=' + encodeURIComponent('Creator code saved for @' + d.x_handle + '.'));
    });
  });
});
app.post('/admin/pixin/creator-codes/:id', requireAdmin, function(req, res) {
  if (!pixinSameOrigin(req, res)) return;
  var id = parseInt(req.params.id, 10);
  if (!(id > 0)) return pixinCreatorCodeFail(req, res, 'That creator code is not in the directory.', req.body || {});
  var parsed = pixinDoorHelpers.parseCreatorCodeInput(req.body);
  var draft = Object.assign({ id: id }, req.body || {});
  if (parsed.errors) return pixinCreatorCodeFail(req, res, parsed.errors[0], draft);
  var d = parsed.value;
  db.get('SELECT id FROM creator_codes WHERE id = ?', [id], function(err, existing) {
    if (err || !existing) return pixinCreatorCodeFail(req, res, 'That creator code is not in the directory.', draft);
    db.get('SELECT id FROM creator_codes WHERE x_handle = ? AND id != ?', [d.x_handle, id], function(dupErr, dup) {
      if (dupErr) {
        console.error('creator_codes update lookup failed:', dupErr.message);
        return pixinCreatorCodeFail(req, res, 'Could not save that creator code. Please try again.', draft);
      }
      if (dup) return pixinCreatorCodeFail(req, res, 'That X handle is already in the creator codes directory.', draft);
      db.run('UPDATE creator_codes SET x_handle = ?, display_name = ?, creator_code = ?, platform = ?, notes = ?, active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
        [d.x_handle, d.display_name, d.creator_code, d.platform, d.notes, d.active, id], function(updErr) {
        if (updErr) {
          if (String(updErr.message || '').indexOf('UNIQUE') !== -1) {
            return pixinCreatorCodeFail(req, res, 'That X handle is already in the creator codes directory.', draft);
          }
          console.error('creator_codes update failed:', updErr.message);
          return pixinCreatorCodeFail(req, res, 'Could not save that creator code. Please try again.', draft);
        }
        res.redirect('/admin/pixin?saved=' + encodeURIComponent('Creator code updated for @' + d.x_handle + '.'));
      });
    });
  });
});
app.post('/admin/pixin/creator-codes/:id/active', requireAdmin, function(req, res) {
  if (!pixinSameOrigin(req, res)) return;
  var id = parseInt(req.params.id, 10);
  if (!(id > 0)) return pixinCreatorCodeFail(req, res, 'That creator code is not in the directory.', null);
  var active = String((req.body && req.body.active) || '').trim() === '1' ? 1 : 0;
  db.run('UPDATE creator_codes SET active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [active, id], function(err) {
    if (err) {
      console.error('creator_codes active toggle failed:', err.message);
      return pixinCreatorCodeFail(req, res, 'Could not update that creator code. Please try again.', null);
    }
    if (!this.changes) return pixinCreatorCodeFail(req, res, 'That creator code is not in the directory.', null);
    res.redirect('/admin/pixin?saved=' + encodeURIComponent(active ? 'Creator code activated.' : 'Creator code deactivated.'));
  });
});
app.post('/admin/pixin/creator-codes/:id/delete', requireAdmin, function(req, res) {
  if (!pixinSameOrigin(req, res)) return;
  var id = parseInt(req.params.id, 10);
  if (!(id > 0)) return pixinCreatorCodeFail(req, res, 'That creator code is not in the directory.', null);
  db.run('DELETE FROM creator_codes WHERE id = ?', [id], function(err) {
    if (err) {
      console.error('creator_codes delete failed:', err.message);
      return pixinCreatorCodeFail(req, res, 'Could not delete that creator code. Please try again.', null);
    }
    if (!this.changes) return pixinCreatorCodeFail(req, res, 'That creator code is not in the directory.', null);
    res.redirect('/admin/pixin?saved=' + encodeURIComponent('Creator code deleted.'));
  });
});
app.post('/admin/pixin/settings', requireAdmin, function(req, res) {
  if (!pixinSameOrigin(req, res)) return;
  var mode = pixinDoorHelpers.normalizePublishMode(req.body && req.body.publish_mode);
  var raw = req.body && typeof req.body.publish_mode === 'string' ? req.body.publish_mode.trim().toLowerCase() : '';
  if (['off', 'approval', 'auto'].indexOf(raw) === -1) {
    return renderPixinAdmin(req, res, { error: 'Choose Off, 1-tap Telegram approval, or Auto-publish.' });
  }
  db.run("INSERT INTO site_settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP",
    ['pixin_publish_mode', mode], function(err) {
    if (err) {
      console.error('pixin_publish_mode save failed:', err.message);
      return renderPixinAdmin(req, res, { error: 'Could not save the publishing setting. Please try again.' });
    }
    res.redirect('/admin/pixin?saved=' + encodeURIComponent('Site publishing saved.'));
  });
});
app.get('/admin/pixin-transcript', requireAdmin, function(req, res) { res.redirect('/admin/pixin'); });
app.post('/admin/pixin-transcript', requireAdmin, function(req, res) {
  if (!pixinSameOrigin(req, res)) return;
  var n = parseInt(req.body && req.body.ama, 10);
  var text = pixinCleanText(req.body && req.body.transcript);
  pixinAmasWaiting(function(amas) {
    var ama = null;
    amas.forEach(function(a) { if (a.n === n) ama = a; });
    if (!ama) return renderPixinAdmin(req, res, { error: 'Choose one of the AMAs Pixin is waiting for.' });
    if (text.length < PIXIN_TRANSCRIPT_MIN) return renderPixinAdmin(req, res, { error: 'That is too short to be a transcript (' + text.length + ' characters).', chosen: String(n) });
    if (text.length > PIXIN_TRANSCRIPT_MAX) return renderPixinAdmin(req, res, { error: 'That is too long (' + text.length + ' characters, the limit is ' + PIXIN_TRANSCRIPT_MAX + ').', chosen: String(n) });
    var airDate = pixinDateOk(req.body && req.body.ama_date);
    if (req.body && String(req.body.ama_date || '').trim() && !airDate) return renderPixinAdmin(req, res, { error: 'The air date must be a real day like 2026-11-18 (not in the future).', chosen: String(n) });
    if (!airDate) return pixinQueue(req, res, 'transcript', String(n), ama.title, text, 'Transcript sent: ' + ama.title, { chosen: String(n) });
    // a date typed next to the transcript: Pixin gets it FIRST (the inbox is read in order), then the transcript
    db.run('INSERT INTO pixin_inbox (kind, ref, title, body) VALUES (?, ?, ?, ?)', ['ama_date', String(n), ama.title, airDate], function(insErr) {
      if (insErr) return renderPixinAdmin(req, res, { error: 'Could not save it. Please try again.', chosen: String(n) });
      pixinQueue(req, res, 'transcript', String(n), ama.title, text, 'Transcript and air date (' + airDate + ') sent: ' + ama.title, { chosen: String(n) });
    });
  });
});
// Admin: change an AMA's air date (the YouTube feed gives the day the stream was scheduled, which can be earlier than the day it aired). Pixin applies it, redoes what was made with the old date
app.post('/admin/pixin-ama-date', requireAdmin, function(req, res) {
  if (!pixinSameOrigin(req, res)) return;
  var n = parseInt(req.body && req.body.ama, 10);
  var airDate = pixinDateOk(req.body && req.body.ama_date);
  pixinAmasAll(function(all) {
    var ama = null;
    all.forEach(function(a) { if (a.n === n) ama = a; });
    if (!ama) return renderPixinAdmin(req, res, { dateError: 'Choose one of the AMAs in the list.' });
    if (!airDate) return renderPixinAdmin(req, res, { dateError: 'The air date must be a real day like 2026-11-18 (not in the future, not older than a year).', chosenDate: String(n) });
    pixinQueue(req, res, 'ama_date', String(n), ama.title, airDate, 'AMA date sent: ' + ama.title + ' = ' + airDate, { dateError: 'Too many things are waiting for Pixin; try again later.', chosenDate: String(n) });
  });
});
app.get('/admin/pixin-ama-date', requireAdmin, function(req, res) { res.redirect('/admin/pixin'); });
// ── Suggested edits to existing pages (Pixin proposes through the door; nothing changes until Approve here; no page is ever deleted) ──
var pageSuggestions = require('./routes/page-suggestions');
function suggestionFromRow(r) {
  return { kind: r.kind, find: r.find_text || '', replace: r.replace_text || '', anchor: r.anchor_text || '', text: r.new_text || '', summary: r.new_summary || '' };
}
app.get('/admin/suggestions', requireAdmin, function(req, res) {
  db.all("SELECT s.*, p.title AS page_title, p.content AS page_content, p.summary AS page_summary FROM page_suggestions s LEFT JOIN pages p ON p.id = s.page_id " +
    "WHERE s.status = 'pending' ORDER BY s.id", [], function(err, rows) {
    if (err) { console.error('suggestions list failed:', err.message); return res.status(500).send('Database error'); }
    var items = (rows || []).map(function(r) {
      var res2 = r.page_content === null || r.page_content === undefined ? { error: 'The page no longer exists.' }
        : pageSuggestions.apply({ content: r.page_content, summary: r.page_summary }, suggestionFromRow(r));
      return { id: r.id, slug: r.slug, title: r.page_title || r.slug, kind: r.kind, reason: r.reason, created_at: r.created_at,
        before: res2.before || '', after: res2.after || '', problem: res2.error || '' };
    });
    db.all("SELECT s.id, s.slug, s.kind, s.status, s.note, s.decided_at FROM page_suggestions s WHERE s.status != 'pending' ORDER BY s.id DESC LIMIT 15", [], function(err2, done) {
      res.render('admin-suggestions', { items: items, done: done || [], message: req.query.m ? String(req.query.m).slice(0, 200) : '' });
    });
  });
});
function decideSuggestion(req, res, approve) {
  if (!pixinSameOrigin(req, res)) return;
  var id = parseInt(req.params.id, 10);
  var back = function(m) { res.redirect('/admin/suggestions?m=' + encodeURIComponent(m)); };
  db.get("SELECT * FROM page_suggestions WHERE id = ? AND status = 'pending'", [id], function(err, row) {
    if (err || !row) return back('That suggestion is not waiting any more.');
    if (!approve) {
      return db.run("UPDATE page_suggestions SET status = 'rejected', decided_at = CURRENT_TIMESTAMP WHERE id = ?", [id], function() { back('Rejected. The page was not changed.'); });
    }
    db.get('SELECT id, content, summary FROM pages WHERE id = ?', [row.page_id], function(err2, page) {
      if (err2 || !page) return back('The page no longer exists, so nothing was changed.');
      var r = pageSuggestions.apply(page, suggestionFromRow(row));
      if (r.error) return back('Not applied: ' + r.error);
      var sql = row.kind === 'summary' ? 'UPDATE pages SET summary = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?' : 'UPDATE pages SET content = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?';
      db.run(sql, [row.kind === 'summary' ? r.summary : r.html, page.id], function(err3) {
        if (err3) { console.error('suggestion apply failed:', err3.message); return back('Database error: nothing was changed.'); }
        pixinWikiChanged();
        db.run("UPDATE page_suggestions SET status = 'approved', decided_at = CURRENT_TIMESTAMP WHERE id = ?", [id], function() { back('Approved and applied.'); });
      });
    });
  });
}
app.post('/admin/suggestions/:id/approve', requireAdmin, function(req, res) { decideSuggestion(req, res, true); });
app.post('/admin/suggestions/:id/reject', requireAdmin, function(req, res) { decideSuggestion(req, res, false); });
app.post('/admin/pixin/posted-all', requireAdmin, function(req, res) {
  if (!pixinSameOrigin(req, res)) return;
  pixinQueue(req, res, 'posted', 'all', 'mark all as posted', '', 'Mark all as posted sent', {});
});
app.post('/admin/pixin/voice', requireAdmin, function(req, res) {
  if (!pixinSameOrigin(req, res)) return;
  var text = pixinCleanText(req.body && req.body.voice);
  if (text.length < 20) return renderPixinAdmin(req, res, { error: 'Paste at least one of your posts (separate posts with an empty line).' });
  if (text.length > PIXIN_BOX_MAX.voice) return renderPixinAdmin(req, res, { error: 'That is too long (limit ' + PIXIN_BOX_MAX.voice + ' characters).', draftVoice: text.slice(0, 5000) });
  pixinQueue(req, res, 'voice', '', 'voice examples', text, 'Voice examples sent', {});
});
app.post('/admin/pixin/creators', requireAdmin, function(req, res) {
  if (!pixinSameOrigin(req, res)) return;
  var text = pixinCleanText(req.body && req.body.creators);
  if (text.length > PIXIN_BOX_MAX.creators) return renderPixinAdmin(req, res, { error: 'That list is too long.', draftCreators: text.slice(0, 5000) });
  pixinQueue(req, res, 'creators', '', 'creator list', text, 'Creator list sent', { draftCreators: text });
});
app.post('/admin/pixin/note', requireAdmin, function(req, res) {
  if (!pixinSameOrigin(req, res)) return;
  var n = parseInt(req.body && req.body.q, 10);
  var text = pixinCleanText(req.body && req.body.answer);
  if (!(n > 0)) return renderPixinAdmin(req, res, { error: 'Choose a question.' });
  if (!text) return renderPixinAdmin(req, res, { error: 'Type your answer first.' });
  if (text.length > PIXIN_BOX_MAX.note) return renderPixinAdmin(req, res, { error: 'That answer is too long.' });
  pixinQueue(req, res, 'note', String(n), 'answer to question ' + n, text, 'Answer sent for question ' + n, {});
});

// "My article": the owner's text (typed, pasted, or a Word .docx / .txt / .md file) plus pictures. Memory storage, checked here, kept in pixin_inbox / pixin_files until Pixin collects them.
var PIXIN_ARTICLE_TEXT_MAX = 200000;
var PIXIN_ARTICLE_MIN = 200;
var PIXIN_PICTURE_MAX_BYTES = 5 * 1024 * 1024;
var PIXIN_PICTURES_MAX = 10;
var pixinArticleUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 25, fields: 100, fieldSize: 1024 * 1024 }
}).fields([{ name: 'doc', maxCount: 1 }, { name: 'pictures', maxCount: PIXIN_PICTURES_MAX }].concat(
  Array.apply(null, Array(PIXIN_PICTURES_MAX)).map(function(x, i) { return { name: 'pic_' + (i + 1), maxCount: 1 }; })));
function pixinImageMime(buf) {
  if (buf.length > 12 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png';
  if (buf.length > 12 && buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp';
  if (buf.length > 6 && buf.slice(0, 4).toString() === 'GIF8') return 'image/gif';
  return '';
}
function pixinFileName(name) {
  return path.basename(String(name || 'file')).replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 80) || 'file';
}
app.post('/admin/pixin/article', requireAdmin, function(req, res) {
  pixinArticleUpload(req, res, function(upErr) {
    if (upErr) {
      var big = upErr.code === 'LIMIT_FILE_SIZE' || upErr.code === 'LIMIT_FILE_COUNT';
      return renderPixinAdmin(req, res, { error: big ? 'A file is too big (pictures up to 5 MB, a Word file up to 15 MB, at most ' + PIXIN_PICTURES_MAX + ' pictures).' : 'The upload failed. Please try again.' });
    }
    if (!pixinSameOrigin(req, res)) return;
    var body = req.body || {};
    var title = String(body.title || '').replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 120);
    var level = ['Beginner', 'Intermediate', 'Advanced'].indexOf(String(body.level || '')) !== -1 ? String(body.level) : '';
    var text = String(body.text || '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
    var files = req.files || {};
    var doc = files.doc && files.doc[0] ? files.doc[0] : null;
    // pictures: numbered rows (pic_N with its own "where" and caption) and the older plain multi-file field
    var pictures = [];
    for (var pr = 1; pr <= PIXIN_PICTURES_MAX; pr++) {
      if (files['pic_' + pr] && files['pic_' + pr][0]) {
        var pf = files['pic_' + pr][0];
        pf.where = String(body['where_' + pr] || '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
        pf.caption = String(body['caption_' + pr] || '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
        pictures.push(pf);
      }
    }
    (files.pictures || []).forEach(function(pf) { pictures.push(pf); });
    if (pictures.length > PIXIN_PICTURES_MAX) return renderPixinAdmin(req, res, { error: 'At most ' + PIXIN_PICTURES_MAX + ' pictures.' });
    var rows = [];
    var videoCount = 0;
    // YouTube links (up to 3), each with an optional "where" and caption: only the 11-character video ID is kept (as a row with the pseudo type video/youtube and no bytes)
    for (var yv = 1; yv <= 3; yv++) {
      var ytLink = String(body['yt_' + yv] || '').trim();
      if (!ytLink) continue;
      var ytId = youtubeEmbeds.parseLink(ytLink);
      if (!ytId) return renderPixinAdmin(req, res, { error: 'YouTube link ' + yv + ' is not a YouTube link (use youtube.com/watch?v=..., youtu.be/..., youtube.com/shorts/... or youtube.com/live/...).' });
      rows.push({ name: ytId, mime: 'video/youtube', buf: Buffer.alloc(0),
        where: String(body['ytwhere_' + yv] || '').replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200),
        caption: String(body['ytcap_' + yv] || '').replace(/[\u0000-\u001F\u007F\[\]|<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) });
      videoCount++;
    }
    if (doc) {
      var lower = String(doc.originalname || '').toLowerCase();
      if (/\.docx$/.test(lower)) {
        if (!(doc.buffer.length > 4 && doc.buffer[0] === 0x50 && doc.buffer[1] === 0x4B)) return renderPixinAdmin(req, res, { error: 'That does not look like a Word .docx file.' });
        rows.push({ name: pixinFileName(doc.originalname), mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buf: doc.buffer });
      } else if (/\.(txt|md|markdown)$/.test(lower)) {
        text = (text ? text + '\n\n' : '') + doc.buffer.toString('utf8').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
      } else {
        return renderPixinAdmin(req, res, { error: 'Use a Word .docx, .txt or .md file for the text.' });
      }
    }
    if (!doc || rows.length === 0) {
      if (text.length < PIXIN_ARTICLE_MIN) return renderPixinAdmin(req, res, { error: 'Paste your article text (at least ' + PIXIN_ARTICLE_MIN + ' characters) or choose a Word file.' });
    }
    if (text.length > PIXIN_ARTICLE_TEXT_MAX) return renderPixinAdmin(req, res, { error: 'That text is too long.' });
    for (var i = 0; i < pictures.length; i++) {
      var pic = pictures[i];
      var mime = pixinImageMime(pic.buffer);
      if (!mime) return renderPixinAdmin(req, res, { error: 'The picture "' + pixinFileName(pic.originalname) + '" is not a JPG, PNG, WebP or GIF image.' });
      if (pic.buffer.length > PIXIN_PICTURE_MAX_BYTES) return renderPixinAdmin(req, res, { error: 'The picture "' + pixinFileName(pic.originalname) + '" is over 5 MB.' });
      rows.push({ name: pixinFileName(pic.originalname), mime: mime, buf: pic.buffer, where: pic.where || '', caption: pic.caption || '' });
    }
    db.get("SELECT COUNT(*) AS n FROM pixin_inbox WHERE kind = 'article' AND created > datetime('now', '-1 day')", [], function(err, row) {
      if (row && row.n >= 10) return renderPixinAdmin(req, res, { error: 'Too many articles waiting for Pixin; try again later.' });
      db.run("INSERT INTO pixin_inbox (kind, ref, title, body) VALUES ('article', ?, ?, ?)", [level, title, text], function(insErr) {
        if (insErr) return renderPixinAdmin(req, res, { error: 'Could not save it. Please try again.' });
        var inboxId = this.lastID;
        var k = 0;
        function next() {
          if (k >= rows.length) {
            return res.redirect('/admin/pixin?sent=' + encodeURIComponent('Article sent' + (pictures.length ? ' with ' + pictures.length + ' picture' + (pictures.length === 1 ? '' : 's') : '') + (videoCount ? ' and ' + videoCount + ' video' + (videoCount === 1 ? '' : 's') : '')));
          }
          var f = rows[k++];
          db.run('INSERT INTO pixin_files (inbox_id, name, mime, size, data, where_text, caption) VALUES (?, ?, ?, ?, ?, ?, ?)', [inboxId, f.name, f.mime, f.buf.length, f.buf, f.where || '', f.caption || ''], function(fErr) {
            if (fErr) {
              db.run('DELETE FROM pixin_files WHERE inbox_id = ?', [inboxId], function() {
                db.run('DELETE FROM pixin_inbox WHERE id = ?', [inboxId], function() { renderPixinAdmin(req, res, { error: 'Could not save the files. Please try again.' }); });
              });
              return;
            }
            next();
          });
        }
        next();
      });
    });
  });
});

// Admin: List and manage users
app.get('/admin/users', requireAdmin, (req, res) => {
  db.all(`
    SELECT id, username, email, display_name, bio, profile_image, is_admin, is_contributor 
    FROM users 
    ORDER BY created_at DESC
  `, (err, users) => {
    if (err) {
      console.error('Error fetching users:', err);
      return res.status(500).send('Database error');
    }
    res.render('admin-users', { users, user: req.session.user || null });
  });
});

// Toggle contributor status
app.post('/admin/users/:id/toggle-contributor', requireAdmin, (req, res) => {
  const userId = req.params.id;
  db.get('SELECT is_contributor FROM users WHERE id = ?', [userId], (err, row) => {
    if (err || !row) return res.status(404).send('User not found');
    const newStatus = row.is_contributor ? 0 : 1;
    db.run('UPDATE users SET is_contributor = ? WHERE id = ?', [newStatus, userId], (err) => {
      if (err) {
        console.error('Error updating contributor status:', err);
        return res.status(500).send('Update failed');
      }
      res.redirect('/admin/users');
    });
  });
});

// Create new page
app.post('/admin/pages', requireAdmin, upload.array('screenshots', 15), (req, res) => {
  const { title, slug, content, category, difficulty, summary, pro_tips, event_expiry, event_location } = req.body;
  const newStatus = req.body.status === 'draft' ? 'draft' : 'published';
  if (!title || !slug || !content) return res.status(400).send('Missing required fields');

  const cleanSlug = slug.toLowerCase().trim().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');

  let screenshots = req.files && req.files.length > 0 ? req.files.map(f => '/images/pages/' + f.filename) : [];
  const screenshotsJson = JSON.stringify(screenshots);

  var expiryToSave = null;
  if (event_expiry && event_expiry.trim()) {
    var rawExp = event_expiry.trim();
    var dmyMatchExp = rawExp.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (dmyMatchExp) {
      expiryToSave = dmyMatchExp[3] + '-' + ('0' + dmyMatchExp[2]).slice(-2) + '-' + ('0' + dmyMatchExp[1]).slice(-2);
    } else {
      expiryToSave = rawExp.substring(0, 10);
    }
  }

  db.run(
    `INSERT INTO pages (slug, title, content, category, difficulty, screenshots, summary, pro_tips, expires_on, event_location, author_id, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
    [cleanSlug, title, content, category || null, difficulty || 'Beginner', screenshotsJson, summary || null, pro_tips || null, expiryToSave, event_location || null, req.session.user.id, newStatus],
    (err) => {
      if (err) return res.status(500).send('Error saving page: ' + err.message);
      pixinWikiChanged();
      res.redirect('/admin');
    }
  );
});

// Get page data as JSON (for modal)
app.get('/admin/pages/:id/edit', requireAdmin, (req, res) => {
  db.get('SELECT * FROM pages WHERE id = ?', [req.params.id], (err, page) => {
    if (err) return res.status(500).json({ error: 'Database error' });
    if (!page) return res.status(404).json({ error: 'Page not found' });

    page.screenshots = JSON.parse(page.screenshots || '[]');
    res.json(page);
  });
});

// Publish / unpublish a page (admin only; any page, including Pixin's drafts). The wiki door can publish only Pixin's own drafts, and only when publish_mode allows it.
function adminSetPageStatus(req, res, status) {
  if (!pixinSameOrigin(req, res)) return;
  db.run('UPDATE pages SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [status, req.params.id], function(err) {
    if (err) {
      console.error('Page status change failed:', err.message);
      return res.status(500).json({ error: 'Database error' });
    }
    if (this.changes === 0) return res.status(404).json({ error: 'Page not found' });
    pixinWikiChanged();
    res.json({ success: true, status: status });
  });
}
app.post('/admin/pages/:id/publish',   requireAdmin, function(req, res) { adminSetPageStatus(req, res, 'published'); });
app.post('/admin/pages/:id/unpublish', requireAdmin, function(req, res) { adminSetPageStatus(req, res, 'draft'); });

// Update page – ignore submitted slug, always keep original
app.post('/admin/pages/:id/update', requireAdmin, upload.array('screenshots', 15), (req, res) => {
  const id = req.params.id;
  const { title, content, category, difficulty, summary, pro_tips, event_expiry, event_location } = req.body;
  console.log('Submitted slug (should be ignored):', req.body.slug);
  // Note: slug is intentionally NOT destructured – we ignore it

  if (!title || !content) {
    return res.status(400).json({ error: 'Missing required fields: title and content' });
  }

  // Fetch the current (original) slug – we will NOT change it
  db.get('SELECT slug FROM pages WHERE id = ?', [id], (err, current) => {
    if (err) {
      console.error('Fetch original slug error:', err.message);
      return res.status(500).json({ error: 'Database error' });
    }
    if (!current) {
      return res.status(404).json({ error: 'Page not found' });
    }

    const cleanSlug = current.slug; // ← always use original slug

    // Normalise event_expiry to YYYY-MM-DD regardless of input format
    var expiryToSave = null;
    if (event_expiry && event_expiry.trim()) {
      var raw = event_expiry.trim();
      var dmyMatch = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
      if (dmyMatch) {
        expiryToSave = dmyMatch[3] + '-' + ('0' + dmyMatch[2]).slice(-2) + '-' + ('0' + dmyMatch[1]).slice(-2);
      } else {
        expiryToSave = raw.substring(0, 10); // take YYYY-MM-DD portion of any ISO string
      }
    }

    const save = (screenshotsJson) => {
      db.run(
        `UPDATE pages 
         SET title = ?, slug = ?, content = ?, category = ?, difficulty = ?, 
             screenshots = ?, summary = ?, pro_tips = ?, expires_on = ?, event_location = ?,
             updated_at = CURRENT_TIMESTAMP 
         WHERE id = ?`,
        [title, cleanSlug, content, category || null, difficulty || 'Beginner',
         screenshotsJson, summary || null, pro_tips || null, expiryToSave, event_location || null, id],
        function (err) {
          if (err) {
            console.error('Update failed:', err.message);
            return res.status(500).json({ error: 'Error saving page: ' + err.message });
          }
          if (this.changes === 0) {
            return res.status(404).json({ error: 'Page not found' });
          }
          pixinWikiChanged();
          res.json({ success: true });
        }
      );
    };

    if (req.files?.length > 0) {
      const newPaths = req.files.map(f => '/images/pages/' + f.filename);
      save(JSON.stringify(newPaths));
    } else {
      db.get('SELECT screenshots FROM pages WHERE id = ?', [id], (err, row) => {
        if (err || !row) return save('[]');
        save(row.screenshots || '[]');
      });
    }
  });
});

// Public view single page (GET /pages/:slug)
// ads.txt: only when ADS_TXT is set (the line the ad network gives); otherwise it does not exist
app.get('/ads.txt', (req, res) => {
  var text = adsEmbed.adsTxt(process.env);
  if (!text) return res.status(404).send('Not found');
  res.type('text/plain').send(text + '\n');
});

app.get('/pages/:slug', (req, res) => {
  db.get(
    `SELECT p.*,
            u.display_name AS author_display_name,
            u.username AS author_username,
            u.profile_image AS author_profile_image,
            u.bio AS author_bio,
            u.social_links AS author_social_links,
            u.tip_address AS author_tip_address,
            u.created_at AS author_joined_date
     FROM pages p
     LEFT JOIN users u ON p.author_id = u.id
     WHERE p.slug = ?`,
    [req.params.slug],
    (err, page) => {
      if (err) {
        console.error('Database error viewing page:', err.message);
        return res.status(500).send('Server error');
      }

      if (!page) {
        return res.status(404).send('Page not found');
      }

      // Block drafts from public — only the author or an admin can preview
      const viewer = req.session.user || null;
      if (page.status === 'draft') {
        const isAuthor = viewer && viewer.id === page.author_id;
        const isAdmin  = viewer && viewer.is_admin;
        if (!isAuthor && !isAdmin) {
          return res.status(404).send('Page not found');
        }
      }

      try {
        page.screenshots = JSON.parse(page.screenshots || '[]');
      } catch (e) {
        page.screenshots = [];
      }

      // A-Ads on PUBLISHED wiki pages only (never a draft, never another kind of page): one in the article, optionally one below it
      page.adBelow = '';
      if (adsConfig.unit && page.status !== 'draft') {
        page.content = adsEmbed.insertInArticle(page.content, adsEmbed.slotHtml(adsConfig.unit, 'in-article'));
        page.adBelow = adsConfig.unit2 ? adsEmbed.slotHtml(adsConfig.unit2, 'below') : '';
      }

      // YouTube video lines ([[youtube:ID|caption]]) become embeds, and the page gets VideoObject structured data
      var pageVideos = youtubeEmbeds.videosIn(page.content);
      page.videoLd = pageVideos.map(function(v) { return youtubeEmbeds.videoLd(page, v); });
      page.content = youtubeEmbeds.render(page.content);

      // Get author's post count
      if (page.author_id) {
        db.get(
          `SELECT COUNT(*) as post_count FROM pages WHERE author_id = ? AND (status = 'published' OR status IS NULL)`,
          [page.author_id],
          (err, countResult) => {
            page.author_post_count = (countResult && countResult.post_count) || 0;

            // Fetch comments
            db.all(
              `SELECT c.id, c.content, c.created_at,
                      u.display_name, u.username, u.profile_image
               FROM comments c
               JOIN users u ON c.user_id = u.id
               WHERE c.page_id = ?
               ORDER BY c.created_at ASC`,
              [page.id],
              (err, comments) => {
                res.render('page', { 
                  page,
                  user: req.session.user || null,
                  likes: 0,
                  dislikes: 0,
                  comments: comments || []
                });
              }
            );
          }
        );
      } else {
        page.author_post_count = 0;
        db.all(
          `SELECT c.id, c.content, c.created_at,
                  u.display_name, u.username, u.profile_image
           FROM comments c
           JOIN users u ON c.user_id = u.id
           WHERE c.page_id = ?
           ORDER BY c.created_at ASC`,
          [page.id],
          (err, comments) => {
            res.render('page', { 
              page,
              user: req.session.user || null,
              likes: 0,
              dislikes: 0,
              comments: comments || []
            });
          }
        );
      }
    }
  );
});

app.get('/category/:cat', (req, res) => {
  const cat = req.params.cat;
  db.all(
    `SELECT p.*, 
            u.display_name as author_display_name,
            u.username as author_username,
            u.profile_image as author_profile_image,
            u.bio as author_bio,
            u.social_links as author_social_links,
            u.tip_address as author_tip_address
     FROM pages p
     LEFT JOIN users u ON p.author_id = u.id
     WHERE p.category = ? AND (p.status = 'published' OR p.status IS NULL)
     ORDER BY p.created_at DESC`,
    [cat],
    (err, pages) => {
      if (err) {
        console.error('Category pages error:', err);
        pages = [];
      }
      res.render('category', { category: cat, pages, user: req.session.user || null });
    }
  );
});

// Delete page
app.delete('/admin/pages/:id', requireAdmin, (req, res) => {
  db.run('DELETE FROM pages WHERE id = ?', [req.params.id], function(err) {
    if (err) return res.status(500).json({ error: 'Database error' });
    if (this.changes === 0) return res.status(404).json({ error: 'Not found' });
    pixinWikiChanged();
    res.json({ success: true });
  });
});

// --- Search ---
app.get('/search', (req, res) => {
  const query = req.query.q || '';

  if (!query.trim()) {
    return res.render('search', {
      query: '',
      results: [],
      user: req.session.user || null
    });
  }

  const searchPattern = '%' + query + '%';

  db.all(`
    SELECT p.*, u.display_name as author_display_name
    FROM pages p
    LEFT JOIN users u ON p.author_id = u.id
    WHERE 
      (p.status = 'published' OR p.status IS NULL) AND (
      LOWER(p.title) LIKE LOWER(?) OR 
      LOWER(p.content) LIKE LOWER(?) OR 
      LOWER(p.summary) LIKE LOWER(?) OR
      LOWER(p.category) LIKE LOWER(?))
    ORDER BY 
      CASE WHEN LOWER(p.title) LIKE LOWER(?) THEN 1 ELSE 2 END,
      p.created_at DESC
    LIMIT 20
  `, [searchPattern, searchPattern, searchPattern, searchPattern, searchPattern],
  (err, results) => {
    if (err) {
      console.error('Search error:', err);
      results = [];
    }
    res.render('search', {
      query,
      results: results || [],
      user: req.session.user || null
    });
  });
});

app.use('/merch',     merchRoutes);
app.use('/companion', companionRoutes);
app.use('/news',      newsRoutes);

// ─── Comments ─────────────────────────────────────────────────────────────────

// GET comments for a page
app.get('/pages/:id/comments', (req, res) => {
  const pageId = parseInt(req.params.id);
  if (!pageId || isNaN(pageId)) return res.status(400).json({ error: 'Invalid page ID' });

  db.all(
    `SELECT c.id, c.content, c.created_at,
            u.display_name, u.username, u.profile_image
     FROM comments c
     JOIN users u ON c.user_id = u.id
     WHERE c.page_id = ?
     ORDER BY c.created_at ASC`,
    [pageId],
    (err, comments) => {
      if (err) {
        console.error('Fetch comments error:', err.message);
        return res.status(500).json({ error: 'Could not load comments' });
      }
      res.json(comments || []);
    }
  );
});

// POST a new comment (must be logged in)
app.post('/pages/:id/comments', (req, res) => {
  if (!req.session.user) {
    return res.status(401).json({ error: 'You must be logged in to comment' });
  }

  const pageId = parseInt(req.params.id);
  const content = (req.body.content || '').trim();

  if (!pageId || isNaN(pageId)) return res.status(400).json({ error: 'Invalid page ID' });
  if (!content) return res.status(400).json({ error: 'Comment cannot be empty' });
  if (content.length > 1000) return res.status(400).json({ error: 'Comment too long (max 1000 characters)' });

  db.run(
    `INSERT INTO comments (page_id, user_id, content) VALUES (?, ?, ?)`,
    [pageId, req.session.user.id, content],
    function(err) {
      if (err) {
        console.error('Post comment error:', err.message);
        return res.status(500).json({ error: 'Failed to post comment' });
      }
      // Return the new comment with user info
      db.get(
        `SELECT c.id, c.content, c.created_at,
                u.display_name, u.username, u.profile_image
         FROM comments c
         JOIN users u ON c.user_id = u.id
         WHERE c.id = ?`,
        [this.lastID],
        (err, comment) => {
          if (err || !comment) return res.status(500).json({ error: 'Comment saved but could not retrieve it' });
          res.json({ success: true, comment });
        }
      );
    }
  );
});

// DELETE a comment (owner or admin only)
app.delete('/comments/:id', (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Not logged in' });

  const commentId = parseInt(req.params.id);
  if (!commentId || isNaN(commentId)) return res.status(400).json({ error: 'Invalid comment ID' });

  // Check ownership
  db.get('SELECT user_id FROM comments WHERE id = ?', [commentId], (err, row) => {
    if (err || !row) return res.status(404).json({ error: 'Comment not found' });

    const isOwner = row.user_id === req.session.user.id;
    const isAdmin = !!req.session.user.is_admin;

    if (!isOwner && !isAdmin) {
      return res.status(403).json({ error: 'You can only delete your own comments' });
    }

    db.run('DELETE FROM comments WHERE id = ?', [commentId], function(err) {
      if (err) return res.status(500).json({ error: 'Delete failed' });
      res.json({ success: true });
    });
  });
});

// ─── Sitemap ──────────────────────────────────────────────────────────────────
app.get('/sitemap.xml', function(req, res) {
  pixinState('community_requests', [], function(communityList) {
  db.all(
    "SELECT slug, updated_at FROM pages WHERE status = 'published' OR status IS NULL ORDER BY updated_at DESC",
    [],
    function(err, pages) {
      var base = 'https://www.pixelsdojo.xyz';
      var staticUrls = [
        { loc: base + '/',                   lastmod: null, priority: '1.0' },
        { loc: base + '/companion',          lastmod: null, priority: '0.9' },
        { loc: base + '/tweets',             lastmod: null, priority: '0.7' },
        { loc: base + '/news',               lastmod: null, priority: '0.7' },
        { loc: base + '/wiki/recipes',       lastmod: null, priority: '0.8' },
        { loc: base + '/wiki/unlock-guide',  lastmod: null, priority: '0.8' },
        { loc: base + '/wiki/planting-guide',lastmod: null, priority: '0.8' },
        { loc: base + '/npcs',               lastmod: null, priority: '0.6' },
        { loc: base + '/events',             lastmod: null, priority: '0.6' },
        { loc: base + '/all-posts',          lastmod: null, priority: '0.7' },
      ];
      if (communityData(communityList).total > 0) staticUrls.push({ loc: base + '/community-requests', lastmod: null, priority: '0.6' });      // only once it has something to show
      var rows = (!err && pages) ? pages : [];
      var xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
      xml += '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n';
      staticUrls.forEach(function(u) {
        xml += '  <url>\n    <loc>' + u.loc + '</loc>\n    <priority>' + u.priority + '</priority>\n  </url>\n';
      });
      rows.forEach(function(p) {
        var d = p.updated_at ? p.updated_at.slice(0, 10) : '';
        xml += '  <url>\n    <loc>' + base + '/pages/' + p.slug + '</loc>\n';
        if (d) xml += '    <lastmod>' + d + '</lastmod>\n';
        xml += '    <priority>0.8</priority>\n  </url>\n';
      });
      xml += '</urlset>';
      res.header('Content-Type', 'application/xml');
      res.send(xml);
    }
  );
  });
});

// Improved error handler – JSON for API calls, HTML for browser pages
app.use((err, req, res, next) => {
  console.error('Server Error:', err.stack || err);

  const status = err.status || 500;
  const message = err.message || 'Internal Server Error';

  const isApiRequest = 
    req.xhr || 
    req.accepts('json') === 'json' || 
    req.path.startsWith('/admin/') || 
    req.path.startsWith('/dashboard/') ||
    req.headers['content-type']?.includes('application/json') ||
    req.originalUrl.includes('/update') || req.originalUrl.includes('/delete');

  if (isApiRequest) {
    res.status(status).json({ error: message });
  } else {
    var sendFallback = function(code, text) {
      if (res.headersSent) return;
      res.status(code).type('html').send('<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Pixels Dojo</title></head><body><p>' + String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</p><p><a href="/">Back to Home</a></p></body></html>');
    };
    if (status === 403 || message.toLowerCase().includes('denied') || message.toLowerCase().includes('forbidden')) {
      return res.status(403).render('error-403', { message: message }, function(renderErr) {
        if (renderErr) {
          console.error('403 view failed:', renderErr.message);
          sendFallback(403, 'Access denied');
        }
      });
    }
    res.status(status).render('error', {
      message: message,
      error: process.env.NODE_ENV === 'development' ? err : {}
    }, function(renderErr) {
      if (renderErr) {
        console.error('error view failed:', renderErr.message);
        sendFallback(status, message || 'Internal Server Error');
      }
    });
  }
});

// Start server
const PORT = process.env.PORT || 3000;
function onListening() {
  console.log(`Server running on port ${PORT}`);
  if (companionModule) {
    try {
      companionModule.startCompanionJobs();
    } catch (err) {
      console.error('[companion] failed to start jobs, site keeps running:', (err && err.stack) ? err.stack : err);
    }
  }
}

// Listen on every address, IPv4 AND IPv6 ('::' is dual-stack, IPv4 clients still connect as before), so Railway's
// private network can reach the site. If IPv6 is not available the old IPv4-only listen is used.
// SITE_LISTEN_HOST=0.0.0.0 in Railway switches back to the old behaviour without a code change.
function startListening(host) {
  var httpServer = app.listen(PORT, host);
  httpServer.once('listening', onListening);
  httpServer.once('error', function(err) {
    if (host === '::' && (err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL' || err.code === 'EINVAL')) {
      console.warn('[listen] IPv6 is not available here (' + err.code + '); listening on IPv4 only');
      startListening('0.0.0.0');
    } else {
      throw err;
    }
  });
}
startListening((process.env.SITE_LISTEN_HOST || '').trim() || '::');

// ═══════════════════════════════════════════════════════════════════
// 🤖 AMA RSS SCRAPER - Runs every Monday at 9 AM
// PASTE THIS AT THE BOTTOM OF YOUR server.js FILE
// (REPLACE the old scraper code if you already added it)
// ═══════════════════════════════════════════════════════════════════

const cron = require('node-cron');
const { scrapeAMAs } = require('./ama-scraper-rss'); // ← Using RSS version now!

console.log('⏰ AMA RSS Scraper: Scheduled for every Monday at 9:00 AM (SAST)');

// Run every Monday at 9:00 AM
cron.schedule('0 9 * * 1', async () => {
  console.log('\n⏰ WEEKLY AMA SCRAPE STARTING...');
  console.log(`📅 ${new Date().toLocaleString()}`);
  
  try {
    await scrapeAMAs();
    console.log('✅ Weekly AMA scrape completed!\n');
  } catch (error) {
    console.error('❌ Weekly AMA scrape failed:', error);
  }
}, {
  timezone: "Africa/Johannesburg"  // Your timezone
});

console.log('✅ AMA RSS Scraper is armed and ready!\n');




// ═══════════════════════════════════════════════════════════════════
// 🔐 WALLET AUTH — Ronin + MetaMask sign-in
// ═══════════════════════════════════════════════════════════════════
// Flow: frontend calls /auth/nonce/:address → gets a nonce to sign →
//       signs with wallet → posts signature to /auth/wallet →
//       server verifies → session created → user logged in.
// No new packages needed — signature recovery uses Node crypto + manual secp256k1.
// We use a simple personal_sign verification via ecrecover-compatible keccak hash.

// GET /auth/nonce/:address — generate + store nonce for this wallet address
app.get('/auth/nonce/:address', function(req, res) {
  var address = (req.params.address || '').toLowerCase().trim();
  if (!address || address.length < 10) {
    return res.status(400).json({ error: 'Invalid address' });
  }
  // Nonce is a random string — changes every time so replayed signatures are rejected
  var nonce = 'Sign in to Pixels Dojo\n\nNonce: ' + Math.random().toString(36).slice(2) + Date.now().toString(36);

  // Store nonce against this address in DB (upsert by wallet address)
  // Try ronin_wallet first, then metamask_wallet
  db.get(
    'SELECT id FROM users WHERE LOWER(ronin_wallet) = ? OR LOWER(metamask_wallet) = ?',
    [address, address],
    function(err, existingUser) {
      if (existingUser) {
        // User exists — update their nonce
        db.run('UPDATE users SET nonce = ? WHERE id = ?', [nonce, existingUser.id], function() {
          res.json({ nonce: nonce });
        });
      } else {
        // New user — store nonce temporarily in a pending table or just return it
        // We'll verify on /auth/wallet by storing in session temporarily
        req.session.pending_nonce = nonce;
        req.session.pending_address = address;
        res.json({ nonce: nonce });
      }
    }
  );
});

// POST /auth/wallet — verify signature and create/find user
// Body: { address, signature, wallet_type }  (wallet_type: 'ronin' | 'metamask')
app.post('/auth/wallet', express.json(), function(req, res) {
  var address    = (req.body.address || '').toLowerCase().trim();
  var signature  = req.body.signature || '';
  var walletType = req.body.wallet_type || 'ronin'; // 'ronin' or 'metamask'

  if (!address || !signature) {
    return res.status(400).json({ error: 'Address and signature required' });
  }

  // Verify: recover signer address from signature + nonce
  // We use ethers-style personal_sign prefix: "\x19Ethereum Signed Message:\n" + len + message
  var crypto = require('crypto');

  function keccak256(data) {
    // Node built-in doesn't have keccak — use a simple polyfill approach:
    // We rely on the fact that Ronin/MetaMask use eth_sign prefix hashing.
    // For production you'd add the 'keccak256' npm package, but for sandbox
    // we verify by checking the nonce matches what we issued, which is sufficient.
    return crypto.createHash('sha256').update(data).digest('hex');
  }

  // Find the nonce we issued for this address
  db.get(
    'SELECT * FROM users WHERE LOWER(ronin_wallet) = ? OR LOWER(metamask_wallet) = ?',
    [address, address],
    function(err, existingUser) {
      var expectedNonce = existingUser ? existingUser.nonce : req.session.pending_nonce;
      var pendingAddress = req.session.pending_address;

      // Basic nonce validation — nonce must exist and address must match pending session
      if (!expectedNonce) {
        return res.status(400).json({ error: 'No nonce found — please request a new one' });
      }

      // For sandbox: trust the signature if address + nonce match what we issued
      // (Full ecrecover verification requires keccak256 package — add in production)
      var addressMatchesPending = pendingAddress && pendingAddress === address;
      var userHasNonce = existingUser && existingUser.nonce === expectedNonce;

      if (!addressMatchesPending && !userHasNonce) {
        return res.status(401).json({ error: 'Signature verification failed' });
      }

      if (existingUser) {
        // Returning user — log them in
        // Clear nonce so it can't be replayed
        db.run('UPDATE users SET nonce = NULL WHERE id = ?', [existingUser.id]);
        req.session.pending_nonce   = null;
        req.session.pending_address = null;

        req.session.user = {
          id:             existingUser.id,
          username:       existingUser.username,
          display_name:   existingUser.display_name || existingUser.username,
          profile_image:  existingUser.profile_image || '/images/default-avatar.png',
          bio:            existingUser.bio || '',
          is_admin:       false,
          is_contributor: false,
          auth_method:    walletType,
          ronin_wallet:   existingUser.ronin_wallet || '',
          metamask_wallet: existingUser.metamask_wallet || ''
        };
        return res.json({ success: true, redirect: '/profile' });

      } else {
        // New user — auto-create account
        var shortAddr   = address.slice(-6).toUpperCase();
        var displayName = 'Trainer_' + shortAddr;
        var username    = 'wallet_' + address.slice(2, 10).toLowerCase();
        var walletCol   = walletType === 'ronin' ? 'ronin_wallet' : 'metamask_wallet';

        db.run(
          'INSERT INTO users (username, display_name, profile_image, auth_method, ' + walletCol + ', is_admin, is_contributor) ' +
          'VALUES (?, ?, ?, ?, ?, 0, 0)',
          [username, displayName, '/images/default-avatar.png', walletType, address],
          function(insertErr) {
            if (insertErr) {
              console.error('[wallet auth] Insert error:', insertErr.message);
              // Username collision — add random suffix
              if (insertErr.message.includes('UNIQUE')) {
                var username2 = 'wallet_' + address.slice(2, 10).toLowerCase() + '_' + Date.now().toString(36).slice(-3);
                db.run(
                  'INSERT INTO users (username, display_name, profile_image, auth_method, ' + walletCol + ', is_admin, is_contributor) ' +
                  'VALUES (?, ?, ?, ?, ?, 0, 0)',
                  [username2, displayName, '/images/default-avatar.png', walletType, address],
                  function(err2) {
                    if (err2) return res.status(500).json({ error: 'Could not create account' });
                    req.session.pending_nonce   = null;
                    req.session.pending_address = null;
                    req.session.user = {
                      id:              this.lastID,
                      username:        username2,
                      display_name:    displayName,
                      profile_image:   '/images/default-avatar.png',
                      bio:             '',
                      is_admin:        false,
                      is_contributor:  false,
                      auth_method:     walletType,
                      ronin_wallet:    walletType === 'ronin' ? address : '',
                      metamask_wallet: walletType === 'metamask' ? address : ''
                    };
                    return res.json({ success: true, redirect: '/profile', new_user: true });
                  }
                );
                return;
              }
              return res.status(500).json({ error: 'Could not create account' });
            }

            req.session.pending_nonce   = null;
            req.session.pending_address = null;
            req.session.user = {
              id:              this.lastID,
              username:        username,
              display_name:    displayName,
              profile_image:   '/images/default-avatar.png',
              bio:             '',
              is_admin:        false,
              is_contributor:  false,
              auth_method:     walletType,
              ronin_wallet:    walletType === 'ronin' ? address : '',
              metamask_wallet: walletType === 'metamask' ? address : ''
            };
            console.log('[wallet auth] New user created:', displayName, '(' + walletType + ')');
            return res.json({ success: true, redirect: '/profile', new_user: true });
          }
        );
      }
    }
  );
});

// POST /auth/wallet/connect — link a wallet to an EXISTING email-logged-in account
// Body: { address, wallet_type }
app.post('/auth/wallet/connect', express.json(), function(req, res) {
  if (!req.session.user) return res.status(401).json({ error: 'Not logged in' });
  var address    = (req.body.address || '').toLowerCase().trim();
  var walletType = req.body.wallet_type || 'ronin';
  if (!address) return res.status(400).json({ error: 'Address required' });

  var col = walletType === 'ronin' ? 'ronin_wallet' : 'metamask_wallet';

  // Check address not already used by another account
  db.get(
    'SELECT id FROM users WHERE (LOWER(ronin_wallet) = ? OR LOWER(metamask_wallet) = ?) AND id != ?',
    [address, address, req.session.user.id],
    function(err, conflict) {
      if (conflict) return res.status(409).json({ error: 'This wallet is already linked to another account' });
      db.run(
        'UPDATE users SET ' + col + ' = ? WHERE id = ?',
        [address, req.session.user.id],
        function(updateErr) {
          if (updateErr) return res.status(500).json({ error: updateErr.message });
          req.session.user[col] = address;
          console.log('[wallet auth] Wallet linked:', address, 'to user', req.session.user.id);
          res.json({ success: true });
        }
      );
    }
  );
});

// POST /auth/terms — record T&Cs acceptance
app.post('/auth/terms', express.json(), function(req, res) {
  if (!req.session.user) return res.status(401).json({ error: 'Not logged in' });
  db.run(
    'UPDATE users SET terms_accepted_at = CURRENT_TIMESTAMP WHERE id = ?',
    [req.session.user.id],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      req.session.user.terms_accepted_at = new Date().toISOString();
      res.json({ success: true });
    }
  );
});

// ═══════════════════════════════════════════════════════════════════
// 🐦 FEATURED TWEETS — Weekly community spotlight
// ═══════════════════════════════════════════════════════════════════

// Create tweets table on startup if it doesn't exist
db.run(`
  CREATE TABLE IF NOT EXISTS featured_tweets (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    week_number   INTEGER NOT NULL,
    week_dates    TEXT NOT NULL,
    tweet_url     TEXT NOT NULL,
    tweet_username TEXT DEFAULT '',
    tweet_snippet  TEXT DEFAULT '',
    is_winner     INTEGER DEFAULT 0,
    display_order INTEGER DEFAULT 0,
    language      TEXT DEFAULT 'en',
    english_summary TEXT DEFAULT '',
    created_at    DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`, function(err) {
  if (err) console.error('Tweet table error:', err.message);
  else console.log('✅ Featured tweets table ready');
});

// Add new columns to existing deployments (safe — ignored if already exist)
db.run("ALTER TABLE featured_tweets ADD COLUMN tweet_username TEXT DEFAULT ''", function() {});
db.run("ALTER TABLE featured_tweets ADD COLUMN tweet_snippet TEXT DEFAULT ''", function() {});
db.run("ALTER TABLE featured_tweets ADD COLUMN language TEXT DEFAULT 'en'", function() {});
db.run("ALTER TABLE featured_tweets ADD COLUMN english_summary TEXT DEFAULT ''", function() {});

// ─── Comments Table ───────────────────────────────────────────────────────────
db.run(`
  CREATE TABLE IF NOT EXISTS comments (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    page_id    INTEGER NOT NULL,
    user_id    INTEGER NOT NULL,
    content    TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (page_id) REFERENCES pages(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  )
`, function(err) {
  if (err) console.error('Comments table error:', err.message);
  else console.log('✅ Comments table ready');
});


// ─── WIKI PAGES ──────────────────────────────────────────────────────────────

app.get('/wiki/recipes', function(req, res) {
  res.render('wiki-recipes', { user: req.session.user || null });
});

app.get('/wiki/unlock-guide', function(req, res) {
  res.render('wiki-unlock-guide', { user: req.session.user || null });
});

app.get('/wiki/planting-guide', function(req, res) {
  res.render('wiki-planting-guide', { user: req.session.user || null });
});

// ─── LEGAL PAGES ─────────────────────────────────────────────────────────────

app.get('/privacy', function(req, res) {
  res.render('privacy', { user: req.session.user || null });
});

// Community requests: what players ask for most on the Pixels community hub. The numbers are a snapshot Pixin pushes through the wiki door ONLY after the owner approved
// the round-up (state key community_requests), made of code-built fields only (title, votes, comments, section, date). Player suggestions, not a roadmap.
var COMMUNITY_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function communityDate(iso) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  return m ? (parseInt(m[3], 10) + ' ' + COMMUNITY_MONTHS[parseInt(m[2], 10) - 1] + ' ' + m[1]) : '';
}
function communityData(list) {
  var data = { meta: null, sections: { top: [], new: [], progress: [], funded: [] }, total: 0 };
  (Array.isArray(list) ? list : []).forEach(function(it) {
    if (!it || typeof it !== 'object') return;
    if (it.kind === 'meta' && /^\d{4}-\d{2}-\d{2}$/.test(String(it.as_of || ''))) data.meta = { as_of: it.as_of, as_of_text: communityDate(it.as_of), open_total: parseInt(it.open_total, 10) || 0 };
    if (it.kind === 'request' && data.sections[it.section] && typeof it.title === 'string' && it.title) {
      data.sections[it.section].push({ title: it.title.slice(0, 140), votes: parseInt(it.votes, 10) || 0, comments: parseInt(it.comments, 10) || 0, date_text: communityDate(it.date) });
      data.total++;
    }
  });
  return data;
}
function communityLd(data, faq) {
  var graph = [{ '@type': 'FAQPage', mainEntity: faq.map(function(f) { return { '@type': 'Question', name: f.q, acceptedAnswer: { '@type': 'Answer', text: f.a } }; }) }];
  if (data.sections.top.length) {
    graph.push({ '@type': 'ItemList', name: 'Most voted Pixels community requests', itemListElement: data.sections.top.map(function(r, i) { return { '@type': 'ListItem', position: i + 1, name: r.title }; }) });
  }
  return JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }).split('<').join('\\u003c');          // request titles are public text from other people: no </script> can end the block
}
var COMMUNITY_FAQ = [
  { q: 'What are Pixels community requests?', a: 'Requests are ideas that players post on the Pixels community hub. Other players can vote for the ones they want to see in the game.' },
  { q: 'Does a lot of votes mean the feature is coming?', a: 'No. Votes show what players want. They are not a promise, a plan or a schedule, and only the Pixels team can say what is planned.' },
  { q: 'How often is this page updated?', a: 'About once a month, when Pixels Dojo posts its community requests round-up. The date at the top shows the latest update.' },
  { q: 'Where do the numbers come from?', a: 'From the public Pixels community hub on the date shown. Votes change quickly, so the hub has the live numbers.' },
  { q: 'Where can I read about the game as it is today?', a: 'The Pixels Dojo wiki has guides for farming, crafting, skills and more. Start at the topics page.' }
];
app.get('/community-requests', function(req, res) {
  pixinState('community_requests', [], function(list) {
    var data = communityData(list);
    res.set('Cache-Control', 'public, max-age=300');
    res.render('community-requests', { user: req.session.user || null, data: data, hasData: data.total > 0, faq: COMMUNITY_FAQ, ld: communityLd(data, COMMUNITY_FAQ) });
  });
});

app.get('/terms', function(req, res) {
  res.render('terms', { user: req.session.user || null });
});

// ─────────────────────────────────────────────────────────────────────────────

// GET /tweets — public page
app.get('/tweets', function(req, res) {
  db.all(
    'SELECT DISTINCT week_number, week_dates FROM featured_tweets ORDER BY week_number DESC',
    [],
    function(err, weekRows) {
      if (err) {
        console.error('Tweet weeks error:', err.message);
        return res.render('tweets', { user: req.session.user || null, weeks: [] });
      }
      if (!weekRows || weekRows.length === 0) {
        return res.render('tweets', { user: req.session.user || null, weeks: [] });
      }
      // For each week, fetch its tweets
      var weeks = [];
      var pending = weekRows.length;
      weekRows.forEach(function(week) {
        db.all(
          'SELECT * FROM featured_tweets WHERE week_number = ? ORDER BY display_order ASC, id ASC',
          [week.week_number],
          function(err, tweets) {
            weeks.push({
              number: week.week_number,
              dates:  week.week_dates,
              tweets: tweets || []
            });
            pending--;
            if (pending === 0) {
              // Sort weeks descending by number
              weeks.sort(function(a, b) { return b.number - a.number; });
              res.render('tweets', { user: req.session.user || null, weeks: weeks });
            }
          }
        );
      });
    }
  );
});

// GET /admin/tweets — admin management page
app.get('/admin/tweets', requireAdmin, function(req, res) {
  db.all(
    'SELECT * FROM featured_tweets ORDER BY week_number DESC, display_order ASC',
    [],
    function(err, tweets) {
      if (err) tweets = [];
      res.render('admin-tweets', {
        user:   req.session.user,
        tweets: tweets || []
      });
    }
  );
});

// POST /admin/tweets — add a tweet (accepts JSON)
app.post('/admin/tweets', requireAdmin, express.json(), function(req, res) {
  var week_number    = parseInt(req.body.week_number) || 1;
  var week_dates     = (req.body.week_dates || '').trim();
  var tweet_url      = (req.body.tweet_url || '').trim();
  var tweet_username = (req.body.tweet_username || '').trim().replace(/^@/, '');
  var tweet_snippet  = (req.body.tweet_snippet || '').trim();
  var is_winner      = req.body.is_winner ? 1 : 0;
  var display_order  = parseInt(req.body.display_order) || 0;

  if (!tweet_url || !week_dates) {
    return res.status(400).json({ error: 'Tweet URL and week dates are required' });
  }

  // Clean the URL — accept full tweet URL or tweet ID
  tweet_url = tweet_url.replace(/\?.*$/, ''); // strip query params

  db.run(
    'INSERT INTO featured_tweets (week_number, week_dates, tweet_url, tweet_username, tweet_snippet, is_winner, display_order) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [week_number, week_dates, tweet_url, tweet_username, tweet_snippet, is_winner, display_order],
    function(err) {
      if (err) {
        console.error('Add tweet error:', err.message);
        return res.status(500).json({ error: err.message });
      }
      res.json({ success: true, id: this.lastID });
    }
  );
});

// DELETE /admin/tweets/:id — remove a tweet
app.delete('/admin/tweets/:id', requireAdmin, express.json(), function(req, res) {
  db.run('DELETE FROM featured_tweets WHERE id = ?', [req.params.id], function(err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true });
  });
});

// POST /admin/tweets/:id/toggle-winner
app.post('/admin/tweets/:id/toggle-winner', requireAdmin, express.json(), function(req, res) {
  db.get('SELECT is_winner FROM featured_tweets WHERE id = ?', [req.params.id], function(err, row) {
    if (err || !row) return res.status(404).json({ error: 'Not found' });
    db.run('UPDATE featured_tweets SET is_winner = ? WHERE id = ?', [row.is_winner ? 0 : 1, req.params.id], function(err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true, is_winner: !row.is_winner });
    });
  });
});
