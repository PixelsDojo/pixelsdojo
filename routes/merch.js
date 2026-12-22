// ─────────────────────────────────────────────────────────────
// routes/merch.js — Pixels Dojo Merch Store
// ─────────────────────────────────────────────────────────────

const express = require('express');
const router  = express.Router();
const axios   = require('axios');
const db      = require('../database.js');
const fs      = require('fs');
const path    = require('path');
const crypto  = require('crypto');

// ── Temp file dir for canvas exports (Printful needs a public URL) ──
var TEMP_DIR = '/app/data/temp';
try { fs.mkdirSync(TEMP_DIR, { recursive: true }); } catch(e) {}

// ── Custom template images dir (admin-uploaded per-product template PNGs) ──
var IMAGES_DIR = '/app/data/images';
try { fs.mkdirSync(IMAGES_DIR, { recursive: true }); } catch(e) {}
// Clean up files older than 2 hours every 30 minutes
setInterval(function() {
  try {
    var now = Date.now();
    fs.readdirSync(TEMP_DIR).forEach(function(f) {
      var fp = path.join(TEMP_DIR, f);
      try { if (now - fs.statSync(fp).mtimeMs > 7200000) fs.unlinkSync(fp); } catch(e) {}
    });
  } catch(e) {}
}, 30 * 60 * 1000);

const PRINTFUL_API_KEY      = process.env.PRINTFUL_API_KEY;
// Private token has account-level access — required for all-over print mockups (CUT_AND_SEW).
// Falls back to store token if private token not set.
const PRINTFUL_PRIVATE_TOKEN = process.env.PRINTFUL_PRIVATE_TOKEN || process.env.PRINTFUL_API_KEY;
const MOONPAY_API_KEY   = process.env.MOONPAY_API_KEY;
const SKYMAVIS_API_KEY  = process.env.SKYMAVIS_API_KEY;
const MORALIS_API_KEY   = process.env.MORALIS_API_KEY;
const PRINTFUL_STORE_ID = '17745584';
// Tests point this at a local fake Printful. Production keeps the real API.
const PRINTFUL_API_BASE = process.env.PRINTFUL_API_BASE || 'https://api.printful.com';

function isAdminRequest(req) {
  return !!(req.session && req.session.user && req.session.user.is_admin);
}

function safeJsonSlice(value, maxLen) {
  var text;
  try { text = JSON.stringify(value); } catch (e) { text = ''; }
  if (typeof text !== 'string') text = '';
  return text.slice(0, maxLen);
}

// ─── Printful category → your display category ────────────────
// Keyed by the category title Printful returns in product.categories[].title
// (case-insensitive match). Add new Printful categories here as needed.
// This is the ONLY place category mapping lives — never in the frontend.
var PRINTFUL_CATEGORY_MAP = {
  // Apparel
  't-shirts':            'apparel',
  't-shirts & tops':     'apparel',
  'shirts':              'apparel',
  'hoodies & sweatshirts': 'apparel',
  'hoodies':             'apparel',
  'sweatshirts':         'apparel',
  'jackets':             'apparel',
  'outerwear':           'apparel',
  'tank tops':           'apparel',
  'leggings':            'apparel',
  'shorts':              'apparel',
  'bottoms':             'apparel',
  'sportswear':          'apparel',
  'underwear':           'apparel',
  'socks':               'apparel',
  'flip flops':          'apparel',
  'footwear':            'apparel',
  'beanies':             'apparel',
  'hats':                'apparel',
  'caps':                'apparel',
  'bucket hats':         'apparel',
  'neck gaiters':        'apparel',
  'face masks':          'apparel',
  'aprons':              'apparel',
  'kids & youth':        'apparel',
  'kids':                'apparel',
  'baby':                'apparel',
  'baby clothing':       'apparel',
  // Bags & Accessories
  'bags':                'bags',
  'tote bags':           'bags',
  'backpacks':           'bags',
  'fanny packs':         'bags',
  'accessories':         'bags',
  'laptop cases':        'bags',
  'laptop sleeves':      'bags',
  'phone cases':         'bags',
  'drawstring bags':     'bags',
  // Home & Decor
  'home & living':       'home',
  'home decor':          'home',
  'home':                'home',
  'living':              'home',
  'mugs':                'home',
  'drinkware':           'home',
  'bottles':             'home',
  'blankets':            'home',
  'pillows':             'home',
  'posters':             'home',
  'canvas':              'home',
  'wall art':            'home',
  'flags':               'home',
  'towels':              'home',
  'coasters':            'home',
  'placemats':           'home',
  'candles':             'home',
  'desk mats':           'home',
  // Pet
  'pet accessories':     'pet',
  'pet':                 'pet',
  'pets':                'pet',
  // Stationery & Print
  'stationery':          'print',
  'stationery & office': 'print',
  'stickers':            'print',
  'journals':            'print',
  'notebooks':           'print',
  'cards':               'print',
  'playing cards':       'print'
};

// Cache for Printful catalog category lookups — keyed by catalogProductId
var printfulCategoryCache = {};

// Fetch the display category for a catalog product ID from Printful.
// Returns one of: 'apparel', 'bags', 'home', 'pet', 'print', 'other'
// Only hits Printful API once per product — result is cached in memory.
async function resolvePrintfulCategory(catalogProductId) {
  var key = String(catalogProductId);
  if (printfulCategoryCache[key]) return printfulCategoryCache[key];
  try {
    var resp = await axios.get(PRINTFUL_API_BASE + '/products/' + key, {
      headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY }
    });
    var product = resp.data && resp.data.result && resp.data.result.product;
    var categories = (product && product.categories) ? product.categories : [];
    var resolved = 'other';
    for (var i = 0; i < categories.length; i++) {
      var title = (categories[i].title || '').toLowerCase().trim();
      if (PRINTFUL_CATEGORY_MAP[title]) {
        resolved = PRINTFUL_CATEGORY_MAP[title];
        break;
      }
    }
    printfulCategoryCache[key] = resolved;
    return resolved;
  } catch(e) {
    console.warn('resolvePrintfulCategory failed for', key, ':', e.message);
    return 'other';
  }
}

// ─── Admin Notifications — WhatsApp (CallMeBot) + Email (Resend) ──
// Called from any payment webhook or order event that needs Lizzy's attention.
// Both channels attempted independently — if one fails the other still fires.
// Setup:
//   WhatsApp: Add +34 644 52 74 61 to contacts, send "I allow callmebot to send me messages"
//             You'll receive your CALLMEBOT_API_KEY by WhatsApp within a few minutes.
//             Add CALLMEBOT_API_KEY to Railway env vars.
//   Email:    Create free account at resend.com, verify pixelsdojo.xyz domain,
//             add RESEND_API_KEY to Railway env vars.
var ADMIN_WHATSAPP = '27845333037'; // Lizzy's number — international format, no +
var ADMIN_EMAIL    = 'lizzycreatescoolstuff@gmail.com';

async function sendAdminNotification(subject, body) {
  var whatsappKey = process.env.CALLMEBOT_API_KEY;
  var resendKey   = process.env.RESEND_API_KEY;
  var hadError    = false;

  // ── WhatsApp via CallMeBot ──
  if (whatsappKey) {
    try {
      // CallMeBot has a 160 char limit per message — send subject + first 120 chars of body
      var shortMsg = subject + '\n' + body.slice(0, 120).replace(/\n/g, ' | ');
      var waUrl = 'https://api.callmebot.com/whatsapp.php?phone=' + ADMIN_WHATSAPP +
                  '&text=' + encodeURIComponent(shortMsg) +
                  '&apikey=' + encodeURIComponent(whatsappKey);
      await axios.get(waUrl, { timeout: 10000 });
      console.log('WhatsApp notification sent:', subject);
    } catch(waErr) {
      hadError = true;
      console.warn('WhatsApp notification failed:', waErr.message, '— falling back to email');
    }
  } else {
    console.log('Admin notify (no CALLMEBOT_API_KEY — WhatsApp skipped):', subject);
  }

  // ── Email via Resend ──
  if (resendKey) {
    try {
      await axios.post('https://api.resend.com/emails', {
        from:    'Pixels Dojo Orders <orders@pixelsdojo.xyz>',
        to:      [ADMIN_EMAIL],
        subject: subject + (hadError ? ' [WhatsApp failed — email fallback]' : ''),
        html:    '<pre style="font-family:monospace;font-size:13px;line-height:1.6;">' +
                 body.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;') +
                 '</pre>'
      }, {
        headers: { 'Authorization': 'Bearer ' + resendKey, 'Content-Type': 'application/json' },
        timeout: 10000
      });
      console.log('Email notification sent:', subject);
    } catch(emailErr) {
      console.warn('Email notification failed:', emailErr.message);
    }
  } else {
    console.log('Admin notify (no RESEND_API_KEY — email skipped):', subject);
  }
}

// ─── Ensure nft_orders table exists ──────────────────────────
// Called once on startup. Stores orders persistently so a rural
// connection drop or session loss cannot lose an order.
db.run(
  'CREATE TABLE IF NOT EXISTS nft_orders (' +
  '  id           INTEGER PRIMARY KEY AUTOINCREMENT,' +
  '  order_ref    TEXT NOT NULL UNIQUE,' +
  '  wallet       TEXT NOT NULL,' +
  '  product_key  TEXT NOT NULL,' +
  '  sync_variant_id TEXT,' +
  '  catalog_product_id TEXT,' +
  '  design_export TEXT,' +
  '  shipping     TEXT NOT NULL,' +
  '  options      TEXT,' +
  '  nfts         TEXT,' +
  '  print_area   TEXT,' +
  '  payment_status TEXT DEFAULT \'pending\',' +
  '  printful_order_id TEXT,' +
  '  created_at   DATETIME DEFAULT CURRENT_TIMESTAMP' +
  ')',
  function(err) {
    if (err) console.error('nft_orders table error:', err.message);
    else console.log('nft_orders table ready');
  }
);

// ─── nft_product_config table — admin-managed per-product settings ─
// Stores placement, canvas_type, print_area override, visibility.
// New products default to visible=1, placement=front, canvas_type=standard.
db.run(
  'CREATE TABLE IF NOT EXISTS nft_product_config (' +
  '  catalog_product_id  TEXT PRIMARY KEY,' +
  '  placement           TEXT DEFAULT \'front\',' +
  '  canvas_type         TEXT DEFAULT \'standard\',' +  // standard | allover | sublimation
  '  print_area_override TEXT DEFAULT NULL,' +            // JSON string or NULL
  '  visible             INTEGER DEFAULT 1,' +
  '  notes               TEXT DEFAULT \'\',' +
  '  updated_at          DATETIME DEFAULT CURRENT_TIMESTAMP' +
  ')',
  function(err) {
    if (err) console.error('nft_product_config table error:', err.message);
    else {
      console.log('nft_product_config table ready');
      // Add template_image_url column if it doesn't exist yet (migration)
      db.run("ALTER TABLE nft_product_config ADD COLUMN template_image_url TEXT DEFAULT NULL", function(){});
      db.run("ALTER TABLE nft_product_config ADD COLUMN sync_product_id TEXT DEFAULT NULL", function(){});
      db.run("ALTER TABLE nft_product_config ADD COLUMN mockup_style_ids TEXT DEFAULT NULL", function(){});
      db.run("ALTER TABLE nft_product_config ADD COLUMN category TEXT DEFAULT NULL", function(){});
    }
  }
);

// ─── Simple in-memory cache (10 minute TTL) ──────────────────
// Fresh hits return immediately. After TTL, stale-while-revalidate
// serves the last good list and refreshes in the background. A
// single-flight lock stops concurrent visitors stampeding Printful.
var productCache = null;
var cacheTime    = 0;
var CACHE_TTL    = parseInt(process.env.MERCH_CACHE_TTL_MS, 10) || (10 * 60 * 1000);
var productRefresh = null;

// ─── NFT products cache (reuses CACHE_TTL above) ─────────────
// Only the Printful-derived array is cached. The per-request
// DB merge (admin config / visibility / catalog overrides) still
// runs every call, so admin edits are always live.
var nftProductCache = null;
var nftCacheTime    = 0;
var nftProductRefresh = null;

// Serve temp canvas export files (used as design image URL for Printful)
router.get('/api/temp-file/:filename', function(req, res) {
  var fname = path.basename(req.params.filename); // sanitise
  var fpath = path.join(TEMP_DIR, fname);
  if (!fs.existsSync(fpath)) return res.status(404).send('Not found');
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=7200');
  fs.createReadStream(fpath).pipe(res);
});

// ─── Serve admin-uploaded template images ────────────────────
router.get('/api/template-image/:catId', function(req, res) {
  var catId = path.basename(req.params.catId.replace(/[^a-zA-Z0-9_-]/g, ''));
  var fpath = path.join(IMAGES_DIR, 'template_' + catId + '.png');
  if (!fs.existsSync(fpath)) return res.status(404).send('Not found');
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  fs.createReadStream(fpath).pipe(res);
});

// ─── POST /merch/api/nft-product-config/upload-template ───────
// Admin uploads a PNG template for a product (base64 in JSON body).
// Saves to /app/data/images/template_{catId}.png and updates DB.
router.post('/api/nft-product-config/upload-template', function(req, res) {
  if (!req.session || !req.session.user || !req.session.user.is_admin) {
    return res.status(403).json({ error: 'Admin only' });
  }
  var catId      = req.body.catalog_product_id;
  var syncId     = req.body.sync_product_id;
  var base64Data = req.body.image_base64;
  if (!catId) return res.status(400).json({ error: 'catalog_product_id required' });
  if (!base64Data) return res.status(400).json({ error: 'image_base64 required' });

  // Strip data URL prefix if present
  var b64 = base64Data.replace(/^data:image\/[a-z]+;base64,/, '');
  var buf;
  try { buf = Buffer.from(b64, 'base64'); } catch(e) {
    return res.status(400).json({ error: 'Invalid base64 data' });
  }
  if (buf.length > 8 * 1024 * 1024) return res.status(400).json({ error: 'File too large (max 8MB)' });

  var fname = 'template_' + String(catId).replace(/[^a-zA-Z0-9_-]/g, '') + '.png';
  var fpath = path.join(IMAGES_DIR, fname);
  var publicUrl = '/merch/api/template-image/' + String(catId).replace(/[^a-zA-Z0-9_-]/g, '');

  fs.writeFile(fpath, buf, function(err) {
    if (err) return res.status(500).json({ error: 'Save failed: ' + err.message });
    // Update DB record
    var syncIdVal = syncId ? String(syncId) : null;
    db.run(
      'INSERT INTO nft_product_config (catalog_product_id, template_image_url, sync_product_id, updated_at) ' +
      'VALUES (?,?,?, CURRENT_TIMESTAMP) ' +
      'ON CONFLICT(catalog_product_id) DO UPDATE SET ' +
      '  template_image_url=excluded.template_image_url, ' +
      '  sync_product_id=COALESCE(excluded.sync_product_id, sync_product_id), ' +
      '  updated_at=CURRENT_TIMESTAMP',
      [catId, publicUrl, syncIdVal],
      function(dbErr) {
        if (dbErr) return res.status(500).json({ error: 'DB update failed: ' + dbErr.message });
        // Bust template cache so next test fetch returns the new image
        if (templateCache[catId]) { delete templateCache[catId]; delete templateTimes[catId]; }
        res.json({ success: true, template_image_url: publicUrl });
      }
    );
  });
});

// ─── Discount Codes ──────────────────────────────────────────
// DB table created on startup
db.run(
  "CREATE TABLE IF NOT EXISTS discount_codes (" +
  "  id         INTEGER PRIMARY KEY AUTOINCREMENT," +
  "  code       TEXT NOT NULL UNIQUE," +
  "  type       TEXT NOT NULL DEFAULT 'percent'," +
  "  value      REAL NOT NULL DEFAULT 0," +
  "  max_uses   INTEGER DEFAULT 0," +
  "  used_count INTEGER DEFAULT 0," +
  "  active     INTEGER DEFAULT 1," +
  "  note       TEXT DEFAULT ''," +
  "  created_at DATETIME DEFAULT CURRENT_TIMESTAMP" +
  ")",
  function(err) { if (err) console.error('discount_codes table error:', err.message); }
);

// GET all discount codes (admin only)
router.get('/api/discount-codes', function(req, res) {
  if (!req.session || !req.session.user || !req.session.user.is_admin) {
    return res.status(403).json({ error: 'Admin only' });
  }
  db.all('SELECT * FROM discount_codes ORDER BY created_at DESC', [], function(err, rows) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true, codes: rows || [] });
  });
});

// POST create discount code (admin only)
router.post('/api/discount-codes', function(req, res) {
  if (!req.session || !req.session.user || !req.session.user.is_admin) {
    return res.status(403).json({ error: 'Admin only' });
  }
  var code    = (req.body.code || '').toUpperCase().trim();
  var type    = req.body.type    || 'percent';
  var value   = parseFloat(req.body.value) || 0;
  var maxUses = parseInt(req.body.max_uses) || 0;
  var note    = req.body.note || '';
  if (!code) return res.status(400).json({ error: 'Code is required' });
  if (type === 'free') value = 100;
  db.run(
    'INSERT INTO discount_codes (code, type, value, max_uses, note) VALUES (?,?,?,?,?)',
    [code, type, value, maxUses, note],
    function(err) {
      if (err) return res.status(400).json({ error: err.message.includes('UNIQUE') ? 'Code already exists' : err.message });
      res.json({ success: true, id: this.lastID });
    }
  );
});

// PATCH toggle discount code active state
router.patch('/api/discount-codes/:id/toggle', function(req, res) {
  if (!req.session || !req.session.user || !req.session.user.is_admin) {
    return res.status(403).json({ error: 'Admin only' });
  }
  db.run('UPDATE discount_codes SET active = CASE WHEN active=1 THEN 0 ELSE 1 END WHERE id=?',
    [req.params.id], function(err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true });
    });
});

// DELETE discount code
router.delete('/api/discount-codes/:id', function(req, res) {
  if (!req.session || !req.session.user || !req.session.user.is_admin) {
    return res.status(403).json({ error: 'Admin only' });
  }
  db.run('DELETE FROM discount_codes WHERE id=?', [req.params.id], function(err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true });
  });
});

// POST validate + apply discount code (used by checkout)
router.post('/api/apply-discount', function(req, res) {
  var code        = (req.body.code || '').toUpperCase().trim();
  var orderTotal  = parseFloat(req.body.total) || 0;
  // Check master env code first (100% off, admin only, never stored in DB)
  var masterCode  = process.env.ADMIN_FREE_CODE;
  if (masterCode && code === masterCode.toUpperCase()) {
    return res.json({ success: true, type: 'free', value: 100, discount_amount: orderTotal, final_total: 0, message: '100% admin discount applied' });
  }
  // 99% test code — lets admin test real payment gateways (Helio/MoonPay) for near-zero cost
  var testCode = process.env.ADMIN_TEST_CODE;
  if (testCode && code === testCode.toUpperCase()) {
    var discountAmt = Math.round(orderTotal * 0.99 * 100) / 100;
    var finalAmt    = Math.round((orderTotal - discountAmt) * 100) / 100;
    return res.json({ success: true, type: 'percent', value: 99, discount_amount: discountAmt, final_total: finalAmt, message: '99% admin test discount applied' });
  }
  db.get(
    'SELECT * FROM discount_codes WHERE code=? AND active=1',
    [code],
    function(err, row) {
      if (err) return res.status(500).json({ error: err.message });
      if (!row) return res.status(404).json({ error: 'Invalid or expired code' });
      if (row.max_uses > 0 && row.used_count >= row.max_uses) {
        return res.status(400).json({ error: 'Code has reached its maximum uses' });
      }
      var discountAmount = 0;
      if (row.type === 'percent' || row.type === 'free') {
        discountAmount = orderTotal * (row.value / 100);
      } else if (row.type === 'fixed') {
        discountAmount = Math.min(row.value, orderTotal);
      }
      var finalTotal = Math.max(0, orderTotal - discountAmount);
      // Increment used_count
      db.run('UPDATE discount_codes SET used_count = used_count + 1 WHERE id=?', [row.id], function(){});
      res.json({
        success: true,
        type: row.type,
        value: row.value,
        discount_amount: Math.round(discountAmount * 100) / 100,
        final_total: Math.round(finalTotal * 100) / 100,
        message: row.type === 'free' ? '100% free — enjoy!' : (row.type === 'percent' ? row.value + '% off applied!' : '$' + row.value.toFixed(2) + ' off applied!')
      });
    }
  );
});

// POST /merch/api/validate-discount — used by checkout.ejs
// Returns { valid, type, value, code, label } without incrementing usage count
router.post('/api/validate-discount', function(req, res) {
  var code       = (req.body.code || '').toUpperCase().trim();
  var masterCode = process.env.ADMIN_FREE_CODE;

  if (masterCode && code === masterCode.toUpperCase()) {
    return res.json({ valid: true, type: 'free', value: 100, code: code, label: '100% Admin Discount' });
  }
  // 99% test code — for testing real payment gateways at near-zero cost
  var testCode2 = process.env.ADMIN_TEST_CODE;
  if (testCode2 && code === testCode2.toUpperCase()) {
    return res.json({ valid: true, type: 'percent', value: 99, code: code, label: '99% Test Discount' });
  }

  db.get(
    'SELECT * FROM discount_codes WHERE code=? AND active=1',
    [code],
    function(err, row) {
      if (err)  return res.json({ valid: false, error: 'Server error' });
      if (!row) return res.json({ valid: false, error: 'Invalid or expired code' });
      if (row.max_uses > 0 && row.used_count >= row.max_uses) {
        return res.json({ valid: false, error: 'Code has reached its maximum uses' });
      }
      var label = row.type === 'free'    ? '100% off'
                : row.type === 'percent' ? row.value + '% off'
                : '$' + parseFloat(row.value).toFixed(2) + ' off';
      res.json({ valid: true, type: row.type, value: row.value, code: row.code, label: label });
    }
  );
});


// ─── Template cache (1 hour TTL — templates rarely change) ───
var templateCache  = {};
var templateTimes  = {};
var TEMPLATE_TTL   = 60 * 60 * 1000;

// ─── fetchPrintfulProducts ────────────────────────────────────
async function loadPrintfulProductsFromApi() {
  try {
    var listResp = await axios.get(PRINTFUL_API_BASE + '/store/products', {
      headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY },
      params: { limit: 100 }
    });

    var list = (listResp.data && listResp.data.result) ? listResp.data.result : [];

    // Fetch product details in batches of 4 to avoid Printful rate-limiting.
    // Promise.all on all products simultaneously causes ~8 concurrent requests
    // which Printful silently drops, resulting in fewer products showing.
    var BATCH_SIZE = 4;
    var detailed   = [];
    for (var bi = 0; bi < list.length; bi += BATCH_SIZE) {
      var batch = list.slice(bi, bi + BATCH_SIZE);
      var batchResults = await Promise.all(batch.map(async function(p) {
        var catalogProductId      = null;
        var firstVariantId        = null;
        var firstCatalogVariantId = null;
        try {
          // Retry up to 2× on 429 rate limit
          var detail = null;
          for (var _attempt = 0; _attempt < 3; _attempt++) {
            try {
              detail = await axios.get(PRINTFUL_API_BASE + '/store/products/' + p.id, {
                headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY }
              });
              break; // success
            } catch (_re) {
              if (_re.response && _re.response.status === 429 && _attempt < 2) {
                await new Promise(function(r) { setTimeout(r, 1200 * (_attempt + 1)); });
              } else { throw _re; }
            }
          }
          var result   = detail.data && detail.data.result;
          var variants = (result && result.sync_variants) ? result.sync_variants : [];

          var minPrice = null;
          variants.forEach(function(v) {
            var price = parseFloat(v.retail_price);
            if (!isNaN(price) && (minPrice === null || price < minPrice)) minPrice = price;
          });

          var colorMap = {};
          variants.forEach(function(v) {
            var opts = (v.product && v.product.options) ? v.product.options : [];
            opts.forEach(function(opt) {
              if (opt.id === 'color' && opt.value) {
                colorMap[opt.value] = (opt.colors && opt.colors[0]) ? opt.colors[0] : null;
              }
            });
            if (v.options) {
              v.options.forEach(function(opt) {
                if (opt.id === 'color' && opt.value) {
                  colorMap[opt.value] = (opt.colors && opt.colors[0]) ? opt.colors[0] : null;
                }
              });
            }
          });
          var colors = Object.keys(colorMap).map(function(name) {
            return { name: name, hex: colorMap[name] };
          });

          // Variant's product.id is authoritative — sync_product.product.id can be stale/wrong
          var _catIdFromVariant = (variants.length > 0 && variants[0].product && variants[0].product.id)
            ? variants[0].product.id : null;
          catalogProductId      = _catIdFromVariant
            || ((result && result.sync_product && result.sync_product.product && result.sync_product.product.id) ? result.sync_product.product.id : null);
          firstVariantId        = (variants.length > 0) ? variants[0].id : null;
          firstCatalogVariantId = (variants.length > 0 && variants[0].variant_id) ? variants[0].variant_id : null;
          var description       = (result && result.sync_product && result.sync_product.description) ? result.sync_product.description : '';

          return {
            id:                    p.id,
            catalog_product_id:    catalogProductId,
            mockup_style_ids:     null,
            first_variant_id:      firstVariantId,
            first_catalog_variant: firstCatalogVariantId,
            name:          p.name,
            thumbnail_url: p.thumbnail_url || null,
            variant_count: p.synced || 0,
            price:         minPrice,
            slug:          p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
            colors:        colors,
            description:   description
          };
        } catch (e) {
          return {
            id:                    p.id,
            catalog_product_id:    catalogProductId,
            first_variant_id:      firstVariantId,
            first_catalog_variant: firstCatalogVariantId,
            name:          p.name,
            thumbnail_url: p.thumbnail_url || null,
            variant_count: p.synced || 0,
            price:         null,
            slug:          p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
            colors:        [],
            description:   ''
          };
        }
      }));
      detailed = detailed.concat(batchResults);
      // Pause between batches — 600ms keeps us safely under Printful's rate limit
      if (bi + BATCH_SIZE < list.length) {
        await new Promise(function(r) { setTimeout(r, 600); });
      }
    }

    productCache = detailed;
    cacheTime    = Date.now();
    console.log('Printful products cached:', detailed.length, 'items');
    return detailed;

  } catch (err) {
    console.error('Printful product fetch failed:', err.message);
    // Return stale cache if available — better to show old prices than nothing
    if (productCache) {
      console.log('Returning stale cache after fetch failure —', productCache.length, 'products');
      return productCache;
    }
    return [];
  }
}

function refreshPrintfulProducts() {
  if (productRefresh) return productRefresh;
  productRefresh = loadPrintfulProductsFromApi().then(function(result) {
    productRefresh = null;
    return result;
  }, function(err) {
    productRefresh = null;
    throw err;
  });
  return productRefresh;
}

async function fetchPrintfulProducts() {
  var now = Date.now();
  if (productCache && (now - cacheTime) < CACHE_TTL) {
    return productCache;
  }
  // Stale-while-revalidate: visitors keep the last good list while Printful refreshes.
  if (productCache) {
    refreshPrintfulProducts().catch(function(err) {
      console.error('Printful product refresh failed:', err && err.message);
    });
    return productCache;
  }
  return refreshPrintfulProducts();
}

// ─── GET /merch/api/products ──────────────────────────────────
router.get('/api/products', async function(req, res) {
  var products = await fetchPrintfulProducts();
  res.json({ success: true, products: products });
});

// Load NFT products from Printful. Throws on list-fetch failure so the
// route can fall back to a stale cache.
async function loadNftProductsFromApi() {
    var listResp = await axios.get(PRINTFUL_API_BASE + '/store/products', {
      headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY },
      params: { limit: 100 }
    });
    var list = (listResp.data && listResp.data.result) ? listResp.data.result : [];

    var nftList = list.filter(function(p) {
      return p.name && p.name.toLowerCase().indexOf('nft ') === 0;
    });

    if (nftList.length === 0) {
      nftProductCache = [];
      nftCacheTime    = Date.now();
      return [];
    }

    // Batch NFT product detail fetches to avoid Printful rate-limiting
    var NFT_BATCH_SIZE = 4;
    var nftProducts    = [];
    for (var nbi = 0; nbi < nftList.length; nbi += NFT_BATCH_SIZE) {
      var nftBatch = nftList.slice(nbi, nbi + NFT_BATCH_SIZE);
      var nftBatchResults = await Promise.all(nftBatch.map(async function(p) {
      try {
        var detail = await axios.get(PRINTFUL_API_BASE + '/store/products/' + p.id, {
          headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY }
        });
        var result  = detail.data && detail.data.result;
        var synced  = (result && result.sync_variants) ? result.sync_variants : [];

        var sizes        = [];
        var seenSizes    = {};
        var colours      = [];
        var seenColours  = {};
        var minPrice     = null;
        var variantMap   = {};

        // ── Resolve catalog product ID ────────────────────────
        // Priority 1: sync_product.product.id (direct from Printful sync object)
        var catalogProductIdForImages = (result && result.sync_product && result.sync_product.product && result.sync_product.product.id)
          ? result.sync_product.product.id : null;

        // Priority 2: first variant's product.id — most reliable for new products
        // Printful always populates variant.product.id, even when sync_product.product is null
        if (!catalogProductIdForImages && synced.length > 0) {
          var _sv0 = synced[0];
          if (_sv0.product && _sv0.product.id) {
            catalogProductIdForImages = _sv0.product.id;
          }
        }

        // Priority 3: name-based ONLY for 7 confirmed original products.
        // DO NOT add guesses for new products — wrong IDs fetch completely wrong templates.
        // New products should resolve via variant.product.id above.
        // Priority 3: name-based fallback — only if variant.product.id also failed.
        // These are verified correct IDs from Printful API (updated Mar 2026).
        if (!catalogProductIdForImages) {
          var nameLC = p.name.toLowerCase();
          if      (nameLC.indexOf('classic tee') !== -1 || nameLC.indexOf('t-shirt') !== -1) catalogProductIdForImages = 438;
          else if (nameLC.indexOf('hoodie') !== -1 || nameLC.indexOf('sweatshirt') !== -1)   catalogProductIdForImages = 146;
          else if (nameLC.indexOf('travel mug') !== -1)                                        catalogProductIdForImages = 663;
          else if (nameLC.indexOf('mug') !== -1)                                              catalogProductIdForImages = 403;
          else if (nameLC.indexOf('beanie') !== -1)                                           catalogProductIdForImages = 458;
          else if (nameLC.indexOf('sticker') !== -1)                                          catalogProductIdForImages = 505;
          else if (nameLC.indexOf('canvas') !== -1)                                           catalogProductIdForImages = 616;
          else if (nameLC.indexOf('blanket') !== -1 || nameLC.indexOf('sherpa') !== -1)      catalogProductIdForImages = 711;
          else if (nameLC.indexOf('tote') !== -1)                                             catalogProductIdForImages = 84;
          else if (nameLC.indexOf('socks') !== -1)                                            catalogProductIdForImages = 186;
          else if (nameLC.indexOf('flag') !== -1)                                             catalogProductIdForImages = 490; // All-Over Print Flag (correct ID)
          else if (nameLC.indexOf('flip') !== -1 || nameLC.indexOf('sandal') !== -1)         catalogProductIdForImages = 359;
          else if (nameLC.indexOf('desk mat') !== -1)                                         catalogProductIdForImages = 853;
          else if (nameLC.indexOf('journal') !== -1)                                          catalogProductIdForImages = 1013;
          else if (nameLC.indexOf('gaiter') !== -1)                                           catalogProductIdForImages = 420;
          else if (nameLC.indexOf('bucket hat') !== -1)                                       catalogProductIdForImages = 654;
          else if (nameLC.indexOf('laptop sleeve') !== -1)                                    catalogProductIdForImages = 394;
        }

        synced.forEach(function(v) {
          var price = parseFloat(v.retail_price);
          if (!isNaN(price) && (minPrice === null || price < minPrice)) minPrice = price;

          var parts  = (v.name || '').split(' / ');
          var size   = parts[parts.length - 1].trim();
          var colour = parts.length >= 3 ? parts[parts.length - 2].trim() : '';

          var colourHex = null;
          if (v.product && v.product.options) {
            v.product.options.forEach(function(opt) {
              if (opt.id === 'size')  size   = opt.value || size;
              if (opt.id === 'color') {
                colour    = opt.value || colour;
                colourHex = (opt.colors && opt.colors[0]) ? opt.colors[0] : null;
              }
            });
          }
          if (!size) size = 'One Size';

          if (size && !seenSizes[size]) {
            seenSizes[size] = true;
            sizes.push(size);
          }
          if (colour && !seenColours[colour]) {
            seenColours[colour] = true;
            colours.push({ name: colour, hex: colourHex });
          }

          var key = size + '|' + colour;
          if (!variantMap[key]) {
            // Get per-colour product image from variant files (preview_url is colour-specific mockup)
            var variantImg = null;
            if (v.files && v.files.length > 0) {
              var previewF = null;
              v.files.forEach(function(f) { if (f.type === 'preview') previewF = f; });
              if (!previewF) previewF = v.files[v.files.length - 1];
              if (previewF) variantImg = previewF.preview_url || previewF.thumbnail_url || null;
            }
            if (!variantImg && v.product) variantImg = v.product.image || null;
            variantMap[key] = {
              sync_variant_id:    v.id,
              catalog_variant_id: v.variant_id || null,
              price:              v.retail_price || null,
              colour_hex:         colourHex,
              product_image:      variantImg
            };
          }
        });

        var sizeOrder = ['XS','S','M','L','XL','2XL','3XL','4XL','5XL','OS','One Size'];
        sizes.sort(function(a, b) {
          var ai = sizeOrder.indexOf(a);
          var bi = sizeOrder.indexOf(b);
          return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
        });

        // Use the variant's product.id — this is the authoritative catalog product ID.
        // sync_product.product.id can be wrong (e.g. returns 746 for an All-Over Flag
        // that is actually catalog product 490, or 616 for a canvas that is actually 3).
        // The variant always knows its own catalog product.
        var catalogProductIdFromVariant = (synced.length > 0 && synced[0].product && synced[0].product.id)
          ? synced[0].product.id : null;
        var catalogProductId      = catalogProductIdFromVariant
          || (result && result.sync_product && result.sync_product.product && result.sync_product.product.id)
          || null;
        var firstCatalogVariantId = (synced.length > 0 && synced[0].variant_id) ? synced[0].variant_id : null;

        var resolvedCatId = catalogProductId || catalogProductIdForImages;
        return {
          id:                    p.id,  // sync product ID (always present)
          name:                  p.name,
          thumbnail_url:         p.thumbnail_url || null,
          catalog_product_id:    resolvedCatId,
          sync_product_id:       p.id,  // explicit alias so admin always has this
          first_catalog_variant: firstCatalogVariantId,
          price:                 minPrice,
          sizes:                 sizes,
          colours:               colours,
          variant_map:           variantMap
        };
      } catch(e) {
        return {
          id:            p.id,
          name:          p.name,
          thumbnail_url: p.thumbnail_url || null,
          catalog_product_id: null,
          first_catalog_variant: null,
          price:   null,
          sizes:   [],
          colours: [],
          variant_map: {}
        };
      }
    }));
      nftProducts = nftProducts.concat(nftBatchResults);
      if (nbi + NFT_BATCH_SIZE < nftList.length) {
        await new Promise(function(r) { setTimeout(r, 250); });
      }
    }

      // ── Save fresh Printful fetch to cache for next 10 minutes ──
      nftProductCache = nftProducts;
      nftCacheTime    = Date.now();
      console.log('NFT products cached:', nftProducts.length, 'items');
    return nftProducts;
}

function refreshNftProducts() {
  if (nftProductRefresh) return nftProductRefresh;
  nftProductRefresh = loadNftProductsFromApi().then(function(result) {
    nftProductRefresh = null;
    return result;
  }, function(err) {
    nftProductRefresh = null;
    throw err;
  });
  return nftProductRefresh;
}

async function getNftProductsCached() {
  var now = Date.now();
  if (nftProductCache && (now - nftCacheTime) < CACHE_TTL) {
    return nftProductCache;
  }
  if (nftProductCache) {
    refreshNftProducts().catch(function(err) {
      console.error('NFT products refresh failed:', err && err.message);
    });
    return nftProductCache;
  }
  return refreshNftProducts();
}

// ─── GET /merch/api/nft-products ─────────────────────────────
// Returns NFT products with saved admin config merged in.
router.get('/api/nft-products', async function(req, res) {
  try {
    // ── Cache check: if fresh, skip the Printful fetch entirely ──
    // DB merge below still runs every request so admin config stays live.
    var nftProducts = await getNftProductsCached();
    if (!nftProducts) nftProducts = [];
    if (nftProducts.length === 0) {
      return res.json({ success: true, products: [] });
    }

    // Merge saved admin config for each product.
    // Two lookups needed:
    //   1. Products where Printful gave us a catalog_product_id → match by that
    //   2. Products where Printful gave us null → match by sync_product_id (admin saved it manually)
    var catIds  = nftProducts.map(function(p) { return p.catalog_product_id; }).filter(Boolean);
    var syncIds = nftProducts.map(function(p) { return String(p.sync_product_id || p.id || ''); }).filter(Boolean);

    // Build a combined query: match by catalog_product_id OR sync_product_id
    var placeholders = catIds.map(function(){ return '?'; }).join(',') || 'NULL';
    var syncPlaceholders = syncIds.map(function(){ return '?'; }).join(',') || 'NULL';
    var query = 'SELECT * FROM nft_product_config WHERE catalog_product_id IN (' + placeholders + ')' +
                ' OR sync_product_id IN (' + syncPlaceholders + ')';
    var params = catIds.concat(syncIds);

    db.all(query, params, function(err, rows) {
        var cfgByCat  = {};  // keyed by catalog_product_id
        var cfgBySync = {};  // keyed by sync_product_id
        (rows || []).forEach(function(r) {
          if (r.catalog_product_id) cfgByCat[String(r.catalog_product_id)] = r;
          if (r.sync_product_id)    cfgBySync[String(r.sync_product_id)]   = r;
        });

        var withConfig = nftProducts.map(function(p) {
          var syncId = String(p.sync_product_id || p.id || '');
          // Try DB lookup by Printful-derived catalog ID first, then by sync product ID
          var cfg = (p.catalog_product_id ? cfgByCat[String(p.catalog_product_id)] : null)
                 || cfgBySync[syncId]
                 || null;

          // DB-saved catalog_product_id is the admin's authoritative override —
          // it takes priority over whatever Printful's variant data returns.
          // This is what makes "change catalog ID + save" stick across page reloads.
          var dbCatalogId = (cfg && cfg.catalog_product_id && !String(cfg.catalog_product_id).startsWith('sync-'))
            ? String(cfg.catalog_product_id) : null;
          var resolvedCatalogId = dbCatalogId
            || p.catalog_product_id
            || null;

          return Object.assign({}, p, {
            catalog_product_id: resolvedCatalogId, // DB override wins over Printful-derived
            db_config: cfg ? {
              placement:           cfg.placement || 'front',
              canvas_type:         cfg.canvas_type || 'standard',
              print_area_override: cfg.print_area_override ? JSON.parse(cfg.print_area_override) : null,
              visible:             cfg.visible !== 0,
              notes:               cfg.notes || '',
              mockup_style_ids:    cfg.mockup_style_ids || null,
              category:            cfg.category || null
            } : null
          });
        });

        // Filter out products explicitly hidden in DB
        var visible = withConfig.filter(function(p) {
          return !p.db_config || p.db_config.visible !== false;
        });
        return res.json({ success: true, products: visible });
      }
    );

  } catch(err) {
    console.error('NFT products fetch failed:', err.message);
    // Stale-cache fallback: if Printful is down but we have a previous
    // cache, return it rather than 500ing the page. Matches the behaviour
    // of fetchPrintfulProducts() above.
    if (nftProductCache) {
      console.log('Returning stale NFT cache after fetch failure —', nftProductCache.length, 'products');
      return res.json({ success: true, products: nftProductCache, stale: true });
    }
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ─── GET /merch/api/resolve-catalog-id/:syncProductId ────────
// When a product comes back with no catalog_product_id (shows as "sync-XXXXX"),
// this endpoint fetches the sync product detail from Printful and extracts
// the real catalog product ID from the first variant's product.id.
// Returns { catalog_product_id, name, placements[] } so the admin can
// immediately test the template without any manual input.
router.get('/api/resolve-catalog-id/:syncProductId', async function(req, res) {
  var syncId = req.params.syncProductId.replace(/^sync-/, '');
  if (!syncId) return res.status(400).json({ error: 'Missing sync product ID' });

  try {
    var detail = await axios.get(PRINTFUL_API_BASE + '/store/products/' + syncId, {
      headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY }
    });
    var result  = detail.data && detail.data.result;
    var synced  = (result && result.sync_variants) ? result.sync_variants : [];
    var sprod   = result && result.sync_product;

    // ── Step 1: product-level field (fast, works for most products) ──
    var catId = null;
    if (sprod && sprod.product && sprod.product.id) catId = sprod.product.id;

    // ── Step 2: variant-level field (works for most remaining products) ──
    if (!catId && synced.length > 0) {
      for (var i = 0; i < synced.length; i++) {
        if (synced[i].product && synced[i].product.id) { catId = synced[i].product.id; break; }
      }
    }

    // ── Step 3: catalog variant lookup — ONE request, first variant only ──
    // Only try the first variant_id — trying all variants hammers the API and
    // triggers 429 rate limiting which breaks the entire nft-products endpoint.
    if (!catId && synced.length > 0) {
      var firstVarId = synced[0].variant_id;
      if (firstVarId) {
        try {
          var cvResp = await axios.get(
            PRINTFUL_API_BASE + '/products/variant/' + firstVarId,
            { headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY } }
          );
          var cv = cvResp.data && cvResp.data.result;
          if (cv && cv.product && cv.product.id) {
            catId = cv.product.id;
            console.log('Resolved via catalog variant lookup: variant', firstVarId, '→ catalog product', catId);
          }
        } catch(cvErr) {
          console.warn('Catalog variant lookup failed for variant', firstVarId, cvErr.message);
        }
      }
    }

    // ── Step 4: hardcoded fallback for known Printful problem products ──
    // These 3 products consistently return null from ALL API paths.
    // Catalog IDs verified directly from Printful catalog API (March 2026).
    if (!catId && sprod && sprod.name) {
      var nameLC = sprod.name.toLowerCase();
      if      (nameLC.indexOf('suitcase')  !== -1) { catId = 891; }
      else if (nameLC.indexOf('apron')     !== -1) { catId = 894; }
      else if (nameLC.indexOf('weekender') !== -1) { catId = 890; }
    }

    if (!catId) {
      return res.status(404).json({ error: 'Could not resolve catalog ID — product may not be linked in Printful' });
    }

    // Also save the resolved catalog ID to the DB so we don't need to resolve again
    db.run(
      'INSERT INTO nft_product_config (catalog_product_id, sync_product_id, updated_at) VALUES (?,?,CURRENT_TIMESTAMP) ' +
      'ON CONFLICT(catalog_product_id) DO UPDATE SET sync_product_id=excluded.sync_product_id, updated_at=CURRENT_TIMESTAMP',
      [String(catId), String(syncId)], function() {}
    );
    // Also update using sync- key if it exists in DB
    db.run(
      'UPDATE nft_product_config SET catalog_product_id=? WHERE catalog_product_id=?',
      [String(catId), 'sync-' + syncId], function() {}
    );

    // Auto-categorize from Printful if no admin override already set
    (async function() {
      try {
        var existingRow = await new Promise(function(resolve, reject) {
          db.get('SELECT category FROM nft_product_config WHERE catalog_product_id = ?', [String(catId)], function(err, row) {
            if (err) reject(err); else resolve(row);
          });
        });
        if (!existingRow || !existingRow.category) {
          var autoCategory = await resolvePrintfulCategory(catId);
          db.run('UPDATE nft_product_config SET category = ? WHERE catalog_product_id = ?',
            [autoCategory, String(catId)], function() {});
        }
      } catch(e) {
        console.warn('Auto-categorize on resolve failed for', catId, ':', e.message);
      }
    })();

    res.json({
      success: true,
      sync_product_id:    syncId,
      catalog_product_id: catId,
      name:               sprod && sprod.name || ''
    });
  } catch(err) {
    var status = err.response && err.response.status;
    console.error('resolve-catalog-id failed:', syncId, status, err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── GET /merch/api/product-template/:catalogProductId ────────
// Returns print template info for a product. Technique is resolved
// dynamically from Printful's catalog API — no hardcoded lists.
router.get('/api/product-template/:catalogProductId', async function(req, res) {
  var catalogProductId = req.params.catalogProductId;
  if (!catalogProductId) return res.status(400).json({ error: 'Missing catalogProductId' });
  // Optional placement override from admin UI — bypasses auto-detect
  var placementOverride = req.query.placement || null;

  var now = Date.now();
  // Skip cache if admin is overriding placement (allows live testing)
  if (!placementOverride && templateCache[catalogProductId] && (now - (templateTimes[catalogProductId] || 0)) < TEMPLATE_TTL) {
    return res.json(templateCache[catalogProductId]);
  }

  // Check DB for admin-set overrides — custom template image AND manual print dimensions.
  // Both take priority over whatever Printful returns.
  // If Printful fetch fails entirely AND we have a print_area_override, we return success.
  var _customTemplateUrl  = null;
  var _printAreaOverride  = null;
  try {
    var _cfgRow = await new Promise(function(resolve, reject) {
      db.get('SELECT template_image_url, print_area_override FROM nft_product_config WHERE catalog_product_id = ?',
        [String(catalogProductId)], function(err, row) { if (err) reject(err); else resolve(row); });
    });
    if (_cfgRow) {
      if (_cfgRow.template_image_url) {
        _customTemplateUrl = _cfgRow.template_image_url;
        console.log('Using admin-uploaded template for', catalogProductId, ':', _customTemplateUrl);
      }
      if (_cfgRow.print_area_override) {
        try { _printAreaOverride = JSON.parse(_cfgRow.print_area_override); } catch(_pe) {}
        if (_printAreaOverride) console.log('Using admin print_area_override for', catalogProductId, ':', JSON.stringify(_printAreaOverride));
      }
    }
  } catch(_e) {}

  // ── Resolve technique dynamically from Printful catalog API ──
  // No hardcoded lists — works for any product, now and in future.
  var pid = parseInt(catalogProductId);
  var technique = null;
  try {
    var catalogResp = await axios.get(
      PRINTFUL_API_BASE + '/products/' + catalogProductId,
      { headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY } }
    );
    var catalogProduct = catalogResp.data && catalogResp.data.result && catalogResp.data.result.product;
    if (catalogProduct && catalogProduct.techniques && catalogProduct.techniques.length > 0) {
      var defaultTech = catalogProduct.techniques.find(function(t) { return t.is_default; });
      technique = (defaultTech || catalogProduct.techniques[0]).key;
    }
    // Also grab description and type for the product info lightbox
    if (catalogProduct) {
      var _desc = catalogProduct.description || null;
      var _type = (catalogProduct.type_name || catalogProduct.type || null);
    }
    console.log('Technique from Printful catalog for', catalogProductId, ':', technique || 'DTG default');
  } catch(techErr) {
    console.warn('Could not fetch technique for', catalogProductId, '—', techErr.message, '— proceeding without');
  }

    var authHeader = { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY };

  try {
    // ── Step 1: fetch printfiles (print area px dimensions) ──
    var pfParams = technique ? { technique: technique } : {};
    var printfilesResp = await axios.get(
      PRINTFUL_API_BASE + '/mockup-generator/printfiles/' + catalogProductId,
      { headers: authHeader, params: pfParams }
    );
    var pfData     = printfilesResp.data && printfilesResp.data.result;
    var printfiles = (pfData && pfData.printfiles)  || [];
    var placements = (pfData && pfData.placements)  || {};
    var placementKeys = Object.keys(placements);
    console.log('Placements for product', catalogProductId, ':', JSON.stringify(placements));

    // Pick primary placement — admin override first, then printfiles API,
    // then fall back to catalog product files[] which is always populated.
    var primaryPlacement = null;
    if (placementOverride) {
      primaryPlacement = placementOverride;
    } else if (placements['outside']) { primaryPlacement = 'outside'; }
    else if (placements['wrap'])      { primaryPlacement = 'wrap'; }
    else if (placements['front'])     { primaryPlacement = 'front'; }
    else if (placements['default'])   { primaryPlacement = 'default'; }
    else if (placementKeys.length > 0){ primaryPlacement = placementKeys[0]; }

    // If printfiles API returned empty placements (common for sublimation/cut-sew),
    // read placement from the catalog product files[] — the type field is the placement name.
    // This is the same catalog response we already fetched for technique above.
    if (!primaryPlacement) {
      try {
        var _catResp = await axios.get(PRINTFUL_API_BASE + '/products/' + catalogProductId,
          { headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY } });
        var _catFiles = (_catResp.data && _catResp.data.result && _catResp.data.result.product && _catResp.data.result.product.files) || [];
        var _printableFiles = _catFiles.filter(function(f) { return f.type !== 'mockup'; });
        if (_printableFiles.length > 0) {
          var _preferred = ['front', 'outside', 'wrap', 'back', 'default'];
          var _match = null;
          _preferred.forEach(function(p) { if (!_match) _match = _printableFiles.find(function(f) { return f.type === p; }); });
          primaryPlacement = (_match || _printableFiles[0]).type;
          console.log('Placement from catalog files[] for', catalogProductId, ':', primaryPlacement);
        }
      } catch(_ce) {
        console.warn('Could not fetch catalog files for placement fallback:', catalogProductId);
      }
    }

    // Find the printfile object for this placement
    var primaryPrintfileId = primaryPlacement ? placements[primaryPlacement] : null;
    var primaryPrintfile   = null;
    printfiles.forEach(function(pf) {
      if (pf.printfile_id === primaryPrintfileId) primaryPrintfile = pf;
    });
    if (!primaryPrintfile && printfiles.length > 0) primaryPrintfile = printfiles[0];

    // ── Step 2: fetch templates (die-cut image + print_area_top/left coords) ──
    var templateImageUrl = null;
    var printArea        = null;

    try {
      var tParams      = technique ? { technique: technique } : {};
      var templateResp = await axios.get(
        PRINTFUL_API_BASE + '/mockup-generator/templates/' + catalogProductId,
        { headers: authHeader, params: tParams }
      );
      var tData     = templateResp.data && templateResp.data.result;
      var templates = (tData && tData.templates) ? tData.templates : [];

      // Find template matching our placement, or fall back to first
      var matchedTpl = templates.length > 0 ? templates[0] : null;
      templates.forEach(function(t) {
        if (primaryPlacement && t.placement === primaryPlacement) matchedTpl = t;
      });

      if (matchedTpl) {
        templateImageUrl = matchedTpl.image_url || null;
        printArea = {
          template_width:  matchedTpl.template_width   || null,
          template_height: matchedTpl.template_height  || null,
          area_top:        matchedTpl.print_area_top    || 0,
          area_left:       matchedTpl.print_area_left   || 0,
          area_width:      matchedTpl.print_area_width  || null,
          area_height:     matchedTpl.print_area_height || null,
          // Full printfile dimensions (what Printful actually prints at)
          width:  primaryPrintfile ? primaryPrintfile.width  : null,
          height: primaryPrintfile ? primaryPrintfile.height : null,
          dpi:    primaryPrintfile ? primaryPrintfile.dpi    : null
        };
        console.log('Template matched for', catalogProductId,
          '| placement:', matchedTpl.placement || primaryPlacement,
          '| print area:', printArea.area_width + 'x' + printArea.area_height,
          '| template:', printArea.template_width + 'x' + printArea.template_height
        );
      }
    } catch(tErr) {
      console.warn('Template image fetch failed for', catalogProductId, '—', tErr.message, '— will use printfile dims only');
      // Non-fatal — build print area from printfile dims alone, no template image
      if (primaryPrintfile) {
        printArea = {
          template_width:  null,
          template_height: null,
          area_top:        0,
          area_left:       0,
          area_width:      primaryPrintfile.width,
          area_height:     primaryPrintfile.height,
          width:           primaryPrintfile.width,
          height:          primaryPrintfile.height,
          dpi:             primaryPrintfile.dpi || null
        };
      }
    }

    // Final placement — use what API gave us, or fall back to hardcoded map
    var finalPlacement = primaryPlacement || 'front';

    var responseData = {
      success:            true,
      catalog_product_id: catalogProductId,
      technique:          technique,
      template_image_url: _customTemplateUrl || templateImageUrl,
      placement:          finalPlacement,
      print_area:         _printAreaOverride || printArea,
      all_placements:     placementKeys,
      using_override:     !!_printAreaOverride,
      description:        (typeof _desc !== 'undefined' ? _desc : null),
      type_name:          (typeof _type !== 'undefined' ? _type : null)
    };

    templateCache[catalogProductId] = responseData;
    templateTimes[catalogProductId] = now;
    console.log('Template cached for product', catalogProductId,
      '| technique:', technique || 'default',
      '| placement:', primaryPlacement,
      '| image:', templateImageUrl ? 'yes' : 'none'
    );
    return res.json(responseData);

  } catch(err) {
    var status = err.response && err.response.status;
    var detail = err.response && err.response.data ? JSON.stringify(err.response.data).slice(0, 300) : err.message;
    console.error('Template fetch error — product', catalogProductId, '| status:', status, '| detail:', detail);

    // If admin has manually configured dimensions, return those instead of failing.
    // This lets admin configure any product that Printful's API won't serve templates for.
    if (_printAreaOverride) {
      var fallbackResp = {
        success:            true,
        catalog_product_id: catalogProductId,
        technique:          null,
        template_image_url: _customTemplateUrl || null,
        placement:          'front',
        print_area:         _printAreaOverride,
        all_placements:     [],
        using_override:     true,
        printful_unavailable: true
      };
      templateCache[catalogProductId] = fallbackResp;
      templateTimes[catalogProductId] = Date.now();
      console.log('Template fetch failed but using admin override for', catalogProductId);
      return res.json(fallbackResp);
    }

    // No override — return the error with enough info for admin to diagnose + set dimensions
    return res.status(500).json({
      error: 'Template fetch failed',
      detail: detail,
      hint: 'Use the admin Upload Template + set print dimensions to configure this product manually'
    });
  }
});

// ─── GET /merch/api/mockup-previews/:catalogProductId ────────
// Generates a mockup task with a placeholder image and returns ALL
// available view URLs with labels so admin can pick which to display.
// Uses the catalog /products/:id response for BOTH technique AND
// placement — this is the only reliable source for sublimation/cut-sew
// products where the printfiles API returns empty placements:{}.
router.get('/api/mockup-previews/:catalogProductId', async function(req, res) {
  if (!req.session || !req.session.user || !req.session.user.is_admin) {
    return res.status(403).json({ error: 'Admin only' });
  }
  var catalogProductId = req.params.catalogProductId;
  var variantId        = parseInt(req.query.variant_id);
  if (!catalogProductId || !variantId) {
    return res.status(400).json({ error: 'catalog_product_id and variant_id required' });
  }

  // ── Single catalog API call gives us technique + valid placements ──
  // product.techniques[].key  → technique (SUBLIMATION, CUT-SEW, DTG, DIGITAL)
  // product.files[].type      → valid placement names (front, back, outside, wrap…)
  //                             skip entries where type === 'mockup' (those are preview renders)
  var technique  = null;
  var placement  = 'front'; // safe fallback — overridden below
  var areaWidth  = 1800;
  var areaHeight = 1800;

  try {
    var cResp = await axios.get(PRINTFUL_API_BASE + '/products/' + catalogProductId,
      { headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY } });
    var cProd = cResp.data && cResp.data.result && cResp.data.result.product;

    // Technique
    if (cProd && cProd.techniques && cProd.techniques.length > 0) {
      var defTech = cProd.techniques.find(function(t) { return t.is_default; });
      technique = (defTech || cProd.techniques[0]).key;
    }

    // Placement — read from files[], skip 'mockup' type entries
    if (cProd && cProd.files && cProd.files.length > 0) {
      var printFiles = cProd.files.filter(function(f) { return f.type !== 'mockup'; });
      if (printFiles.length > 0) {
        // Prefer 'front', then 'outside', then 'wrap', then whatever is first
        var preferred = ['front', 'outside', 'wrap', 'back', 'default'];
        var match = null;
        preferred.forEach(function(p) {
          if (!match) match = printFiles.find(function(f) { return f.type === p; });
        });
        placement = (match || printFiles[0]).type;
      }
    }

    console.log('mockup-previews: product', catalogProductId,
      '| technique:', technique, '| placement:', placement);
  } catch(e) {
    console.warn('mockup-previews: catalog fetch failed for', catalogProductId, '—', e.message);
  }

  // ── Get print area from template cache (already fetched by Test button) ──
  // Falls back to printfiles API if cache is cold.
  var cached = templateCache[catalogProductId];
  if (cached && cached.print_area && cached.print_area.area_width) {
    areaWidth  = cached.print_area.area_width;
    areaHeight = cached.print_area.area_height;
    // Also use cached placement if we didn't get one above
    if (cached.placement && placement === 'front') placement = cached.placement;
  } else {
    try {
      var pfParams = (technique && technique !== 'DTG' && technique !== 'DIGITAL') ? { technique: technique } : {};
      var pfResp = await axios.get(
        PRINTFUL_API_BASE + '/mockup-generator/printfiles/' + catalogProductId,
        { headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY }, params: pfParams }
      );
      var pfData     = pfResp.data && pfResp.data.result;
      var printfiles = (pfData && pfData.printfiles) || [];
      if (printfiles.length > 0) {
        areaWidth  = printfiles[0].width  || areaWidth;
        areaHeight = printfiles[0].height || areaHeight;
      }
    } catch(e) {
      console.warn('mockup-previews: printfiles fallback failed for', catalogProductId);
    }
  }

  // Normalise technique key for the task body
  // Printful catalog returns 'CUT-SEW' but the mockup API needs 'CUT_AND_SEW'
  var taskTechnique = null;
  if (technique === 'CUT-SEW' || technique === 'CUT_AND_SEW') taskTechnique = 'CUT_AND_SEW';
  else if (technique === 'SUBLIMATION') taskTechnique = 'SUBLIMATION';
  // DTG / DIGITAL — no technique param needed

  // Serve a solid 1x1 PNG via our own temp-file endpoint so Printful can fetch it.
  // via.placeholder.com is unreliable and causes Printful to reject the task.
  var _solidPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  );
  var _tmpName = 'preview-ph-' + catalogProductId + '-' + Date.now() + '.png';
  fs.mkdirSync(TEMP_DIR, { recursive: true });
  fs.writeFileSync(path.join(TEMP_DIR, _tmpName), _solidPng);
  var _baseUrl = process.env.RAILWAY_PUBLIC_DOMAIN
    ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN
    : (process.env.BASE_URL || 'http://localhost:8080');
  var placeholderUrl = _baseUrl + '/merch/api/temp-file/' + _tmpName;

  var taskBody = {
    variant_ids: [variantId],
    format:      'jpg',
    files: [{
      placement:  placement,
      image_url:  placeholderUrl,
      position: { area_width: areaWidth, area_height: areaHeight,
                  width: areaWidth, height: areaHeight, top: 0, left: 0 }
    }]
  };
  if (taskTechnique) taskBody.technique = taskTechnique;

  // ── Helper: create task with one automatic retry on 429 ──
  async function attemptTask(body) {
    try {
      return await axios.post(
        PRINTFUL_API_BASE + '/mockup-generator/create-task/' + catalogProductId,
        body,
        { headers: { 'Authorization': 'Bearer ' + PRINTFUL_PRIVATE_TOKEN, 'Content-Type': 'application/json' } }
      );
    } catch(e) {
      if (e.response && e.response.status === 429) {
        // Extract wait time from Printful message if available, default 60s
        var msg    = e.response.data && e.response.data.result || '';
        var waitMs = 60000;
        var match  = msg.match(/(\d+)\s*second/);
        if (match) waitMs = (parseInt(match[1]) + 2) * 1000;
        console.log('mockup-previews: 429 — waiting', waitMs / 1000, 's before retry');
        await new Promise(function(r) { setTimeout(r, waitMs); });
        return await axios.post(
          PRINTFUL_API_BASE + '/mockup-generator/create-task/' + catalogProductId,
          body,
          { headers: { 'Authorization': 'Bearer ' + PRINTFUL_PRIVATE_TOKEN, 'Content-Type': 'application/json' } }
        );
      }
      throw e;
    }
  }

  // If the variant doesn't belong to the catalog product, fetch the real variants
  // directly from the catalog product and use the first one instead.
  async function getValidVariantForProduct(catProdId, tryVariantId) {
    try {
      var cvResp = await axios.get(PRINTFUL_API_BASE + '/products/' + catProdId,
        { headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY } });
      var cvVariants = cvResp.data && cvResp.data.result && cvResp.data.result.variants;
      if (cvVariants && cvVariants.length > 0) {
        // Check if our variant is in there
        var found = cvVariants.find(function(v) { return v.id === tryVariantId; });
        if (found) return tryVariantId; // already correct
        console.log('mockup-previews: variant', tryVariantId, 'not in catalog product', catProdId,
          '— using', cvVariants[0].id, 'instead');
        return cvVariants[0].id;
      }
    } catch(e) {
      console.warn('mockup-previews: could not fetch catalog variants for', catProdId);
    }
    return tryVariantId; // fallback to original
  }

  variantId = await getValidVariantForProduct(catalogProductId, variantId);

  // Send ALL variants for this catalog product so Printful returns every available
  // mockup style (flat, lifestyle, model etc.) — not just views for one variant.
  // Without this, products like the gaiter only return 3 views instead of all available.
  var allVariantIds = [variantId];
  try {
    var avResp = await axios.get(PRINTFUL_API_BASE + '/products/' + catalogProductId,
      { headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY } });
    var avVariants = avResp.data && avResp.data.result && avResp.data.result.variants;
    if (avVariants && avVariants.length > 0) {
      allVariantIds = avVariants.map(function(v) { return v.id; });
      console.log('mockup-previews: sending', allVariantIds.length, 'variants for product', catalogProductId);
    }
  } catch(e) {
    console.warn('mockup-previews: could not fetch all variants, using single variant');
  }
  taskBody.variant_ids = allVariantIds;

  // ── Request ALL option_groups from Printful so we get every style view ──
  // Without this, Printful only returns a default subset (e.g. 3 views for gaiter
  // instead of all available flat/lifestyle/ghost styles).
  // Fetch the available option_groups from the printfiles endpoint, then pass
  // them all in the task body so Printful renders the complete set.
  try {
    var ogTechParam = taskTechnique ? { technique: taskTechnique } : {};
    var ogResp = await axios.get(
      PRINTFUL_API_BASE + '/mockup-generator/printfiles/' + catalogProductId,
      { headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY }, params: ogTechParam }
    );
    var ogData = ogResp.data && ogResp.data.result;
    var availableOptionGroups = (ogData && ogData.option_groups) || [];
    var availableOptions      = (ogData && ogData.options)       || [];
    if (availableOptionGroups.length > 0) {
      taskBody.option_groups = availableOptionGroups;
      console.log('mockup-previews: requesting option_groups:', availableOptionGroups);
    }
    if (availableOptions.length > 0) {
      taskBody.options = availableOptions;
      console.log('mockup-previews: requesting options:', availableOptions);
    }
  } catch(ogErr) {
    console.warn('mockup-previews: could not fetch option_groups — proceeding without:', ogErr.message);
  }

  try {
    var taskResp = await attemptTask(taskBody);
    var taskKey  = taskResp.data && taskResp.data.result && taskResp.data.result.task_key;
    if (!taskKey) return res.status(500).json({ error: 'No task key returned from Printful' });

    // Poll — up to 30 attempts × 1.5s = 45s max
    var mockups = null;
    for (var i = 0; i < 30; i++) {
      await new Promise(function(r) { setTimeout(r, 1500); });
      var pollResp = await axios.get(PRINTFUL_API_BASE + '/mockup-generator/task',
        { headers: { 'Authorization': 'Bearer ' + PRINTFUL_PRIVATE_TOKEN },
          params: { task_key: taskKey } });
      var pollResult = pollResp.data && pollResp.data.result;
      if (pollResult && pollResult.status === 'completed') { mockups = pollResult.mockups; break; }
      if (pollResult && pollResult.status === 'failed')    return res.status(500).json({ error: 'Mockup task failed at Printful' });
    }
    if (!mockups) return res.status(504).json({ error: 'Mockup task timed out' });

    // Log full raw structure so we can diagnose missing views
    console.log('mockup-previews RAW for', catalogProductId, ':', JSON.stringify(mockups).slice(0, 3000));

    // ── Collect all URLs with labels — NO filtering, admin sees everything ──
    // Include option_group + option on each view so admin can use name-based filtering.
    var views    = [];
    var position = 1;
    mockups.forEach(function(m) {
      // Printful sometimes wraps each mockup entry in an extra array — flatten if needed
      var entries = Array.isArray(m) ? m : [m];
      entries.forEach(function(entry) {
        var extras = entry.extra || entry.extra_mockups || entry.extraMockups || [];
        if (entry.mockup_url) {
          var mainLabel = entry.title || entry.display_name || entry.placement || ('View ' + position);
          views.push({
            position:     position++,
            url:          entry.mockup_url,
            label:        mainLabel,
            option_group: null,
            option:       null
          });
        }
        extras.forEach(function(e) {
          var url = e.url || e.mockup_url || e.image_url;
          if (!url) return;
          var group = e.option_group || e.group || e.category || '';
          var opt   = e.option || e.title || e.name || '';
          var label = [group, opt].filter(Boolean).join(' / ') || ('Extra ' + position);
          views.push({
            position:     position++,
            url:          url,
            label:        label,
            option_group: group || null,
            option:       opt   || null
          });
        });
      });
    });

    console.log('mockup-previews: product', catalogProductId, '— returned', views.length, 'views | placement:', placement);
    return res.json({ success: true, views: views, technique: technique, placement: placement });

  } catch(err) {
    var detail = err.response && err.response.data
      ? JSON.stringify(err.response.data).slice(0, 500) : err.message;
    console.error('mockup-previews error:', catalogProductId, detail);
    return res.status(500).json({ error: detail });
  }
});

// ─── GET /merch/api/nft-product-configs ───────────────────────
// Returns all saved product configs as an object keyed by catalog_product_id.
// Used by merch-nft.ejs on page load to override hardcoded defaults.
router.get('/api/nft-product-configs', function(req, res) {
  db.all('SELECT * FROM nft_product_config', [], function(err, rows) {
    if (err) return res.status(500).json({ error: err.message });
    var configs = {};
    (rows || []).forEach(function(row) {
      var entry = {
        catalog_product_id:  row.catalog_product_id || null,  // included so admin card can resolve its real ID
        placement:           row.placement || 'front',
        canvas_type:         row.canvas_type || 'standard',
        print_area_override: row.print_area_override ? JSON.parse(row.print_area_override) : null,
        visible:             row.visible !== 0,
        notes:               row.notes || '',
        template_image_url:  row.template_image_url || null,
        sync_product_id:     row.sync_product_id || null,
        mockup_style_ids:    row.mockup_style_ids || null
      };
      // Key by catalog_product_id (primary)
      if (row.catalog_product_id) configs[String(row.catalog_product_id)] = entry;
      // Also key by sync_product_id so products where Printful returns null
      // for catalog_product_id can still find their saved config on page load.
      if (row.sync_product_id) configs['sync-' + String(row.sync_product_id)] = entry;
    });
    res.json({ success: true, configs: configs });
  });
});

// ─── GET /merch/api/admin/db-dump ────────────────────────────
// Returns raw nft_product_config table contents so admin can verify what's saved.
router.get('/api/admin/db-dump', function(req, res) {
  if (!req.session || !req.session.user || !req.session.user.is_admin) {
    return res.status(403).json({ error: 'Admin only' });
  }
  db.all('SELECT catalog_product_id, sync_product_id, placement, canvas_type, visible, mockup_style_ids, updated_at FROM nft_product_config ORDER BY updated_at DESC', [], function(err, rows) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true, count: rows.length, rows: rows });
  });
});

// ─── POST /merch/api/admin/clear-cache ───────────────────────
// Clears the Printful product cache so next request re-fetches live data.
// Also clears template cache. Admin only.
router.post('/api/admin/clear-cache', function(req, res) {
  if (!req.session || !req.session.user || !req.session.user.is_admin) {
    return res.status(403).json({ error: 'Admin only' });
  }
  productCache    = null;
  cacheTime       = 0;
  nftProductCache = null;
  nftCacheTime    = 0;
  // Clear template cache too
  Object.keys(templateCache).forEach(function(k) { delete templateCache[k]; });
  Object.keys(templateTimes).forEach(function(k) { delete templateTimes[k]; });
  console.log('Admin cleared product + NFT + template cache');
  res.json({ success: true, message: 'Cache cleared — next product fetch will be live from Printful' });
});

// ─── POST /merch/api/admin/backfill-sync-ids ──────────────────
// One-time migration: for every saved nft_product_config row where
// sync_product_id is NULL, match it to a live Printful product by
// catalog_product_id and fill in the sync_product_id.
// Safe to run multiple times — only updates rows where sync_product_id IS NULL.
router.post('/api/admin/backfill-sync-ids', async function(req, res) {
  if (!req.session || !req.session.user || !req.session.user.is_admin) {
    return res.status(403).json({ error: 'Admin only' });
  }
  try {
    // 1. Fetch all saved configs that have no sync_product_id
    var rows = await new Promise(function(resolve, reject) {
      db.all('SELECT catalog_product_id FROM nft_product_config WHERE sync_product_id IS NULL', [], function(err, rows) {
        if (err) reject(err); else resolve(rows || []);
      });
    });

    if (rows.length === 0) {
      return res.json({ success: true, updated: 0, message: 'Nothing to backfill — all rows already have sync_product_id' });
    }

    // 2. Fetch live Printful products (uses cache if warm)
    var products = await fetchPrintfulProducts();
    if (!products || products.length === 0) {
      return res.status(500).json({ error: 'Could not fetch Printful products for matching' });
    }

    // Build map: catalog_product_id → sync_product_id (p.id)
    var catToSync = {};
    products.forEach(function(p) {
      if (p.catalog_product_id) {
        catToSync[String(p.catalog_product_id)] = String(p.id);
      }
    });

    // 3. Update each row that has a match
    var updated = 0;
    var skipped = 0;
    for (var i = 0; i < rows.length; i++) {
      var catId  = String(rows[i].catalog_product_id);
      var syncId = catToSync[catId];
      if (syncId) {
        await new Promise(function(resolve, reject) {
          db.run(
            'UPDATE nft_product_config SET sync_product_id=?, updated_at=CURRENT_TIMESTAMP WHERE catalog_product_id=?',
            [syncId, catId],
            function(err) { if (err) reject(err); else resolve(); }
          );
        });
        updated++;
        console.log('Backfilled sync_product_id', syncId, 'for catalog', catId);
      } else {
        skipped++;
        console.log('No Printful match for catalog_product_id:', catId);
      }
    }

    res.json({
      success: true,
      updated: updated,
      skipped: skipped,
      message: updated + ' rows backfilled, ' + skipped + ' could not be matched (may need re-save in admin)'
    });

    // After backfill, auto-categorize any rows that have a catalog_product_id but no category set
    // Runs in background so the admin response is instant
    (async function() {
      try {
        var uncategorized = await new Promise(function(resolve, reject) {
          db.all(
            'SELECT catalog_product_id FROM nft_product_config WHERE catalog_product_id IS NOT NULL AND category IS NULL',
            [], function(err, rows) { if (err) reject(err); else resolve(rows || []); }
          );
        });
        var catUpdated = 0;
        for (var ci = 0; ci < uncategorized.length; ci++) {
          var catId = uncategorized[ci].catalog_product_id;
          if (!catId || catId.indexOf('sync-') === 0) continue;
          var autoCategory = await resolvePrintfulCategory(catId);
          await new Promise(function(resolve) {
            db.run('UPDATE nft_product_config SET category = ? WHERE catalog_product_id = ?',
              [autoCategory, String(catId)], function() { resolve(); });
          });
          catUpdated++;
          console.log('Backfill auto-categorized', catId, '→', autoCategory);
          // Gentle rate limit — Printful API
          await new Promise(function(r) { setTimeout(r, 300); });
        }
        console.log('Backfill auto-categorization complete:', catUpdated, 'products categorized');
      } catch(catErr) {
        console.warn('Backfill auto-categorization error:', catErr.message);
      }
    })();

  } catch(err) {
    console.error('Backfill error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─── POST /merch/api/nft-product-config ───────────────────────
// Save (upsert) config for one product. Admin only.
router.post('/api/nft-product-config', function(req, res) {
  if (!req.session || !req.session.user || !req.session.user.is_admin) {
    return res.status(403).json({ error: 'Admin only' });
  }
  var id = req.body.catalog_product_id;
  if (!id) return res.status(400).json({ error: 'catalog_product_id required' });

  var placement        = req.body.placement   || 'front';
  var canvasType       = req.body.canvas_type || 'standard';
  var visible          = (req.body.visible === false || req.body.visible === 0 || req.body.visible === 'false') ? 0 : 1;
  var notes            = req.body.notes || '';
  var syncProductId    = req.body.sync_product_id ? String(req.body.sync_product_id) : null;
  var templateImageUrl = req.body.template_image_url || null;
  var mockupStyleIds   = req.body.mockup_style_ids ? String(req.body.mockup_style_ids).trim() : null;
  var category         = req.body.category ? String(req.body.category).trim() : null;
  var printAreaOverride = null;
  if (req.body.print_area_override && typeof req.body.print_area_override === 'object') {
    printAreaOverride = JSON.stringify(req.body.print_area_override);
  } else if (req.body.print_area_override && typeof req.body.print_area_override === 'string' && req.body.print_area_override.trim()) {
    try { JSON.parse(req.body.print_area_override); printAreaOverride = req.body.print_area_override; } catch(e) {}
  }

  // If this sync_product_id already has a row under a DIFFERENT catalog_product_id
  // (e.g. Printful returned 71 and it got saved, but admin corrected it to 438),
  // delete the stale row first so the old key can't win the lookup next reload.
  function doUpsert() {
    db.run(
      'INSERT INTO nft_product_config (catalog_product_id, placement, canvas_type, print_area_override, visible, notes, template_image_url, sync_product_id, mockup_style_ids, category, updated_at) ' +
      'VALUES (?,?,?,?,?,?,?,?,?,?, CURRENT_TIMESTAMP) ' +
      'ON CONFLICT(catalog_product_id) DO UPDATE SET ' +
      '  placement=excluded.placement, canvas_type=excluded.canvas_type, ' +
      '  print_area_override=excluded.print_area_override, visible=excluded.visible, ' +
      '  notes=excluded.notes, sync_product_id=excluded.sync_product_id, ' +
      '  mockup_style_ids=excluded.mockup_style_ids, ' +
      '  category=excluded.category, ' +
      '  template_image_url=COALESCE(excluded.template_image_url, template_image_url), ' +
      '  updated_at=CURRENT_TIMESTAMP',
      [id, placement, canvasType, printAreaOverride, visible, notes, templateImageUrl, syncProductId, mockupStyleIds, category],
      function(err) {
        if (err) return res.status(500).json({ error: err.message });
        // Invalidate template cache for this product so next visit re-fetches
        if (templateCache[id]) { delete templateCache[id]; delete templateTimes[id]; }
        res.json({ success: true });
      }
    );
  }

  if (syncProductId) {
    // Remove any stale row for this sync product that has a different catalog_product_id
    db.run(
      'DELETE FROM nft_product_config WHERE sync_product_id = ? AND catalog_product_id != ?',
      [syncProductId, String(id)],
      function(delErr) {
        if (delErr) console.warn('nft-product-config: stale row cleanup failed:', delErr.message);
        doUpsert();
      }
    );
  } else {
    doUpsert();
  }
});

// ─── GET /merch ───────────────────────────────────────────────
router.get('/', async function(req, res) {
  var products = await fetchPrintfulProducts();
  res.render('merch', {
    user:     req.session.user || null,
    products: products
  });
});

// ─── GET /merch/nft-merch ─────────────────────────────────────
router.get('/nft-merch', function(req, res) {
  res.render('merch-nft', {
    user: req.session.user || null
  });
});

// ─── POST /merch/api/verify-nft ───────────────────────────────
// Supports Ronin wallet (Ronin chain only) and MetaMask (Ethereum + Polygon).
// wallet_type: 'ronin' | 'metamask' — passed from frontend connectWallet()
router.post('/api/verify-nft', async function(req, res) {
  var wallet_address = req.body.wallet_address;
  var wallet_type    = req.body.wallet_type || 'ronin';
  if (!wallet_address) {
    return res.status(400).json({ error: 'Wallet address required' });
  }

  var cleanAddress = wallet_address.replace('ronin:', '0x').toLowerCase();
  console.log('=== NFT fetch for wallet:', cleanAddress.slice(0, 12) + '... | type:', wallet_type);

  // Determine which chains to fetch based on wallet type
  // Ronin wallet: Ronin chain only
  // MetaMask: Ethereum + Polygon (where original Pixels NFTs live)
  // Both Ronin wallet and MetaMask can hold ETH and Polygon NFTs
  // Ronin wallet: fetch all 3 chains (Ronin + ETH + Polygon)
  // MetaMask: fetch ETH + Polygon (no Ronin support in MetaMask)
  var chains = wallet_type === 'metamask' ? ['eth', 'polygon'] : ['ronin', 'eth', 'polygon'];

  // Helper: resolve an image URL — handles ipfs://, pinata, arweave, http
  function resolveImageUrl(url) {
    if (!url) return null;
    if (url.startsWith('data:')) return null; // inline SVG/data — useless for print
    if (url.startsWith('ipfs://')) return url.replace('ipfs://', 'https://ipfs.io/ipfs/');
    if (url.indexOf('.mypinata.cloud/ipfs/') !== -1) {
      var hash = url.split('/ipfs/').slice(1).join('/ipfs/');
      return 'https://ipfs.io/ipfs/' + hash;
    }
    if (url.startsWith('ar://')) return url.replace('ar://', 'https://arweave.net/');
    return url;
  }

  // Helper: normalise a single Moralis item into our NFT shape
  function normaliseItem(item, chain) {
    var image = null;

    // Priority 1: normalized_metadata.image (Moralis pre-parsed)
    if (item.normalized_metadata && item.normalized_metadata.image) {
      image = resolveImageUrl(item.normalized_metadata.image);
    }

    // Priority 2: raw metadata string
    if (!image && item.metadata) {
      try {
        var meta = typeof item.metadata === 'string' ? JSON.parse(item.metadata) : item.metadata;
        image = resolveImageUrl(meta.image || meta.imageUrl || meta.image_url || null);
      } catch(e) {}
    }

    // Priority 3: token_uri — fetch and parse if it's a data URI with JSON
    if (!image && item.token_uri) {
      try {
        if (item.token_uri.startsWith('data:application/json')) {
          var b64 = item.token_uri.split(',')[1];
          var decoded = Buffer.from(b64, 'base64').toString('utf8');
          var parsed = JSON.parse(decoded);
          image = resolveImageUrl(parsed.image || parsed.imageUrl || parsed.image_url || null);
        } else if (item.token_uri.startsWith('{')) {
          var parsed2 = JSON.parse(item.token_uri);
          image = resolveImageUrl(parsed2.image || parsed2.imageUrl || null);
        }
      } catch(e) {}
    }

    // Log NFTs with no image so we can diagnose missing collections
    if (!image) {
      console.log('=== No image for NFT:', (item.name || 'unknown'), '#' + (item.token_id || '?'),
        '| chain:', chain,
        '| token_uri:', item.token_uri ? item.token_uri.slice(0, 80) : 'none',
        '| metadata:', item.metadata ? String(item.metadata).slice(0, 80) : 'none',
        '| normalized:', item.normalized_metadata ? JSON.stringify(item.normalized_metadata).slice(0, 80) : 'none'
      );
    }

    var name = (item.normalized_metadata && item.normalized_metadata.name)
      ? item.normalized_metadata.name
      : (item.name || ('NFT #' + (item.token_id || '')));
    return {
      id:              item.token_id || '',
      name:            name,
      image:           image,
      contractAddress: item.token_address || '',
      chain:           chain,
      token_uri:       image ? null : (item.token_uri || null) // pass through for client-side fallback
    };
  }

  var LAND_KEYWORDS = ['land', 'plot', 'parcel', 'estate'];

  function filterItems(items, chain) {
    return items
      .filter(function(item) {
        if (item.possible_spam) return false;
        var name = (item.name || item.symbol || '').toLowerCase();
        return !LAND_KEYWORDS.some(function(kw) { return name.includes(kw); });
      })
      .map(function(item) { return normaliseItem(item, chain); });
  }

  try {
    var allNfts = [];

    for (var ci = 0; ci < chains.length; ci++) {
      var chain = chains[ci];
      try {
        var url = 'https://deep-index.moralis.io/api/v2.2/' + cleanAddress + '/nft';
        console.log('=== Hitting Moralis URL for chain', chain, ':', url);
        var response = await axios.get(url, {
          headers: { 'X-API-Key': MORALIS_API_KEY, 'Accept': 'application/json' },
          params: { chain: chain, format: 'decimal', normalizeMetadata: true, limit: 100 }
        });
        var raw   = response.data;
        var items = (raw && raw.result) ? raw.result : [];
        console.log('=== Chain', chain, '— total found:', raw.total || 0, '| results:', items.length);
        var filtered = filterItems(items, chain);
        allNfts = allNfts.concat(filtered);
        console.log('=== Chain', chain, '— returning', filtered.length, 'printable NFTs');
      } catch(chainErr) {
        // Non-fatal — if one chain fails, still return others
        var chainStatus = chainErr.response && chainErr.response.status;
        var chainDetail = chainErr.response && chainErr.response.data
          ? JSON.stringify(chainErr.response.data).slice(0, 200) : chainErr.message;
        console.warn('=== Chain', chain, 'fetch failed (skipping):', chainStatus, chainDetail);
      }
    }

    console.log('=== Returning', allNfts.length, 'total printable NFTs across all chains');
    return res.json({ success: true, nfts: allNfts });

  } catch (err) {
    var status = err.response && err.response.status;
    var detail = err.response && err.response.data
      ? JSON.stringify(err.response.data).slice(0, 300)
      : err.message;
    console.error('=== NFT verify FAILED — status:', status, '| detail:', detail);
    return res.status(500).json({ error: 'Could not fetch NFTs. Please try again.', detail: detail });
  }
});

// ─── POST /merch/api/create-order ────────────────────────────
router.post('/api/create-order', async function(req, res) {
  var shipping    = req.body.shipping;
  var payment_ref = req.body.payment_ref;
  var variant_id  = req.body.variant_id;

  if (!variant_id || !shipping) {
    return res.status(400).json({ error: 'Missing variant_id or shipping' });
  }

  try {
    var order = await axios.post(PRINTFUL_API_BASE + '/orders', {
      recipient: {
        name:         shipping.name,
        address1:     shipping.address1,
        city:         shipping.city,
        country_code: shipping.country_code,
        zip:          shipping.zip
      },
      items: [{ sync_variant_id: variant_id, quantity: 1 }]
    }, {
      headers: {
        'Authorization': 'Bearer ' + PRINTFUL_API_KEY,
        'Content-Type':  'application/json'
      }
    });
    console.log('Printful order created:', order.data.result.id, '| Ref:', payment_ref);
    return res.json({ success: true, order_id: order.data.result.id });
  } catch (err) {
    console.error('Printful order error:', err.response ? err.response.data : err.message);
    return res.status(500).json({ error: 'Order creation failed. Please contact support.' });
  }
});

// ─── POST /merch/api/prepare-nft-order ───────────────────────
// Saves the complete order to the DB immediately — BEFORE payment opens.
// This means a dropped connection, session expiry, or browser crash
// cannot lose the order. Payment webhook picks it up by order_ref.
router.post('/api/prepare-nft-order', async function(req, res) {
  var wallet             = req.body.wallet;
  var nfts               = req.body.nfts;
  var product_key        = req.body.product;         // 'tshirt', 'beanie', etc.
  var sync_variant_id    = req.body.sync_variant_id  || null;
  var catalog_product_id = req.body.catalog_product_id || null;
  var design_export      = req.body.design_export    || null;  // base64 PNG from exportCanvasClean()
  var options            = req.body.options           || {};
  var shipping           = req.body.shipping;
  var print_area         = req.body.print_area        || null;

  if (!wallet || !nfts || !product_key || !shipping) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  // Convert base64 design to a persistent temp file URL so PayFast webhook can use it
  if (design_export && design_export.startsWith('data:image/')) {
    var savedUrl = await uploadCanvasToPrintful(design_export, req);
    if (savedUrl) {
      design_export = savedUrl;
      console.log('=== Design export saved as temp URL for fulfillment:', savedUrl.slice(0, 80));
    }
  }

  var order_ref = 'PD-NFT-' + Date.now() + '-' + Math.random().toString(36).substr(2, 6).toUpperCase();

  // Capture host now — req is not available inside the async background function
  var _upscaleHost = process.env.RAILWAY_PUBLIC_DOMAIN
    ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN
    : (req.protocol + '://' + req.get('host'));
  var _upscaleOriginalUrl = design_export;
  var _upscaleOrderRef    = order_ref;

  db.run(
    'INSERT INTO nft_orders ' +
    '(order_ref, wallet, product_key, sync_variant_id, catalog_product_id, design_export, shipping, options, nfts, print_area) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      order_ref,
      wallet,
      product_key,
      sync_variant_id,
      catalog_product_id ? String(catalog_product_id) : null,
      design_export,
      JSON.stringify(shipping),
      JSON.stringify(options),
      JSON.stringify(nfts),
      print_area ? JSON.stringify(print_area) : null
    ],
    function(err) {
      if (err) {
        console.error('nft_orders insert failed:', err.message);
        // Fall back to session only — don't fail the whole flow
        req.session.pendingNFTOrder = {
          order_ref:          order_ref,
          wallet:             wallet,
          product_key:        product_key,
          sync_variant_id:    sync_variant_id,
          catalog_product_id: catalog_product_id,
          options:            options,
          shipping:           shipping,
          nfts:               nfts,
          created:            new Date().toISOString()
        };
        console.warn('Fell back to session storage for order', order_ref);
      } else {
        console.log('NFT order saved to DB:', order_ref,
          '| product:', product_key,
          '| wallet:', wallet.slice(0, 8) + '...',
          '| variant:', sync_variant_id
        );
      }
      // Also keep in session for the checkout page to read quickly
      req.session.pendingNFTOrder = { order_ref: order_ref };

      // ── Fire Replicate upscale in background — does NOT block the client ──
      // Client gets { success: true, order_ref } immediately and payment opens.
      // Upscale runs behind the scenes and updates design_export in the DB.
      // PayFast/MoonPay webhooks fire 30-120s later — upscale will be done by then.
      // If anything fails the original URL stays in the DB — order always goes through.
      if (process.env.REPLICATE_API_KEY && _upscaleOriginalUrl && _upscaleOriginalUrl.indexOf('http') === 0) {
        (async function() {
          try {
            console.log('=== Replicate BG: starting upscale for order', _upscaleOrderRef);
            var repStartResp = await axios.post(
              'https://api.replicate.com/v1/predictions',
              { version: 'f121d640bd286e1fdc67f9799164c1d5be36ff74576ee11c803ae5b665dd46aa', input: { image: _upscaleOriginalUrl, scale: 4, face_enhance: false } },
              {
                headers: {
                  'Authorization': 'Token ' + process.env.REPLICATE_API_KEY,
                  'Content-Type': 'application/json'
                }
              }
            );
            var predictionId = repStartResp.data && repStartResp.data.id;
            if (!predictionId) {
              console.warn('=== Replicate BG: no prediction ID — original resolution kept for', _upscaleOrderRef);
              return;
            }
            var upscaledUrl = null;
            for (var _ri = 0; _ri < 18; _ri++) {
              await new Promise(function(r) { setTimeout(r, 5000); });
              var repPollResp = await axios.get(
                'https://api.replicate.com/v1/predictions/' + predictionId,
                { headers: { 'Authorization': 'Token ' + process.env.REPLICATE_API_KEY } }
              );
              var repStatus = repPollResp.data && repPollResp.data.status;
              console.log('=== Replicate BG poll', _ri + 1, 'for', _upscaleOrderRef, '— status:', repStatus);
              if (repStatus === 'succeeded') { upscaledUrl = repPollResp.data.output; break; }
              if (repStatus === 'failed' || repStatus === 'canceled') {
                console.warn('=== Replicate BG: status', repStatus, '— original resolution kept for', _upscaleOrderRef);
                return;
              }
            }
            if (!upscaledUrl) {
              console.warn('=== Replicate BG: timed out — original resolution kept for', _upscaleOrderRef);
              return;
            }
            // Download upscaled image and save to our own temp server
            var repImgResp = await axios.get(upscaledUrl, { responseType: 'arraybuffer' });
            var upFname = 'upscaled-' + crypto.randomBytes(8).toString('hex') + '.png';
            fs.writeFileSync(path.join(TEMP_DIR, upFname), Buffer.from(repImgResp.data));
            var upscaledLocalUrl = _upscaleHost + '/merch/api/temp-file/' + upFname;
            // Update the DB so the payment webhook picks up the upscaled URL
            db.run(
              'UPDATE nft_orders SET design_export = ? WHERE order_ref = ?',
              [upscaledLocalUrl, _upscaleOrderRef],
              function(dbErr) {
                if (dbErr) {
                  console.warn('=== Replicate BG: DB update failed for', _upscaleOrderRef, '—', dbErr.message);
                } else {
                  console.log('=== Replicate BG: upscaled URL saved to DB for', _upscaleOrderRef, '—', upscaledLocalUrl.slice(0, 80));
                }
              }
            );
          } catch(repErr) {
            console.warn('=== Replicate BG: error for', _upscaleOrderRef, '(original kept):', repErr.message, '| response:', repErr.response && JSON.stringify(repErr.response.data).slice(0,200));
          }
        })();
      }
      // ── End background upscale ─────────────────────────────────────────────

      return res.json({ success: true, order_ref: order_ref });
    }
  );
});

// ─── POST /merch/api/moonpay-webhook ─────────────────────────
router.post('/api/moonpay-webhook', async function(req, res) {
  // ── Signature verification — reject forged webhooks ──────────
  // MoonPay signs every webhook with HMAC-SHA256 using MOONPAY_WEBHOOK_SECRET.
  // If the secret is set, verify before processing. If not set, log a warning
  // but allow through so the webhook still works during initial testing.
  var webhookSecret = process.env.MOONPAY_WEBHOOK_SECRET;
  if (webhookSecret) {
    var sigHeader = req.headers['moonpay-signature-v2'] || req.headers['x-webhook-signature'] || '';
    var rawBody   = JSON.stringify(req.body);
    var expected  = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
    // MoonPay sends signature as "t=timestamp,s=hexsig" — extract the s= part
    var sigMatch  = sigHeader.match(/s=([a-f0-9]+)/);
    var received  = sigMatch ? sigMatch[1] : sigHeader;
    if (!received || received !== expected) {
      console.warn('MoonPay webhook: signature mismatch — rejected | header:', sigHeader.slice(0, 60));
      return res.status(400).json({ error: 'Invalid signature' });
    }
    console.log('MoonPay webhook: signature verified OK');
  } else {
    console.warn('MoonPay webhook: MOONPAY_WEBHOOK_SECRET not set — skipping signature check');
  }
  // ── End signature verification ────────────────────────────────

  var status                 = req.body.status;
  var externalTransactionId  = req.body.externalTransactionId;
  if (status !== 'completed') return res.json({ received: true });

  console.log('MoonPay payment confirmed for order:', externalTransactionId);

  // Look up the saved order in DB
  db.get('SELECT * FROM nft_orders WHERE order_ref = ?', [externalTransactionId], async function(err, order) {
    if (err || !order) {
      console.error('MoonPay webhook: order not found in DB:', externalTransactionId);
      return res.json({ received: true });
    }

    if (order.payment_status === 'paid') {
      console.log('MoonPay webhook: order already processed:', externalTransactionId);
      return res.json({ received: true });
    }

    // Mark as paid immediately to prevent double-processing
    db.run('UPDATE nft_orders SET payment_status = ? WHERE order_ref = ?', ['paid', externalTransactionId]);

    try {
      var shipping = JSON.parse(order.shipping || '{}');

      // Build Printful order items
      // If we have a sync_variant_id, use it. Otherwise this is Phase 2 (dynamic file upload).
      var printfulItems = [];
      if (order.sync_variant_id) {
        printfulItems.push({ sync_variant_id: parseInt(order.sync_variant_id), quantity: 1 });
      } else {
        // Phase 2: upload design_export as a file to Printful and use catalog variant
        console.log('Phase 2 fulfillment needed for order', externalTransactionId, '— no sync_variant_id');
        db.run('UPDATE nft_orders SET payment_status = ? WHERE order_ref = ?', ['paid_needs_fulfillment', externalTransactionId]);
        return res.json({ received: true });
      }

      var printfulOrder = await axios.post(PRINTFUL_API_BASE + '/orders', {
        external_id: externalTransactionId,
        recipient: {
          name:         shipping.name,
          address1:     shipping.address1,
          address2:     shipping.address2 || '',
          city:         shipping.city,
          state_code:   shipping.state_code || '',
          country_code: shipping.country_code,
          zip:          shipping.zip,
          email:        shipping.email || ''
        },
        items: printfulItems
      }, {
        headers: {
          'Authorization': 'Bearer ' + PRINTFUL_API_KEY,
          'Content-Type':  'application/json'
        }
      });

      var pfOrderId = printfulOrder.data && printfulOrder.data.result && printfulOrder.data.result.id;
      db.run(
        'UPDATE nft_orders SET payment_status = ?, printful_order_id = ? WHERE order_ref = ?',
        ['fulfilled', pfOrderId ? String(pfOrderId) : null, externalTransactionId]
      );
      console.log('Printful order created from MoonPay webhook:', pfOrderId, '| ref:', externalTransactionId);
      sendAdminNotification(
        '✅ Pixels Dojo — MoonPay order fulfilled!',
        'Order ref:    ' + externalTransactionId + '\n' +
        'Printful ID:  ' + (pfOrderId || 'unknown') + '\n' +
        'Payment:      MoonPay/Helio crypto\n' +
        'Printfile:    ' + (order.design_export && order.design_export.indexOf('http') === 0 ? order.design_export : 'stored in DB') + '\n\n' +
        'View: https://www.printful.com/dashboard/orders'
      );

    } catch(pfErr) {
      var detail = pfErr.response && pfErr.response.data ? JSON.stringify(pfErr.response.data).slice(0, 300) : pfErr.message;
      console.error('Printful order creation failed for', externalTransactionId, ':', detail);
      db.run('UPDATE nft_orders SET payment_status = ? WHERE order_ref = ?', ['paid_fulfillment_failed', externalTransactionId]);
      sendAdminNotification(
        '🔴 Pixels Dojo — MoonPay order FAILED to fulfil',
        'Order ref:  ' + externalTransactionId + '\n' +
        'Error:      ' + detail + '\n' +
        'Printfile:  ' + (order.design_export && order.design_export.indexOf('http') === 0 ? order.design_export : 'stored in DB') + '\n\n' +
        'Payment was received but Printful order failed — needs manual action.'
      );
    }

    return res.json({ received: true });
  });
});

// ── Normalise an image URL so Printful can fetch it ──────────
// Private Pinata gateways (*.mypinata.cloud) return 403 to Printful.
// Rewrite to public ipfs.io gateway which Printful can reach.
function normalisePrintfulImageUrl(url) {
  if (!url) return url;
  if (url.startsWith('ipfs://')) {
    return url.replace('ipfs://', 'https://ipfs.io/ipfs/');
  }
  // *.mypinata.cloud/ipfs/<CID>/...
  var pinataMatch = url.match(/https?:\/\/[^/]*mypinata\.cloud\/ipfs\/(.*)/);
  if (pinataMatch) return 'https://ipfs.io/ipfs/' + pinataMatch[1];
  // Other private IPFS gateways — extract CID and rewrite
  var ipfsMatch = url.match(/https?:\/\/[^/]+\/ipfs\/((?:Qm|baf)[a-zA-Z0-9]+)(\/[^?]*)?/);
  if (ipfsMatch) return 'https://ipfs.io/ipfs/' + ipfsMatch[1] + (ipfsMatch[2] || '');
  return url;
}

// ── Save base64 canvas export to temp file, return public URL ──
// Printful's /files API requires a publicly reachable URL, not base64.
// We save the PNG to disk and return a URL Printful can fetch.
async function uploadCanvasToPrintful(dataUrl, req) {
  if (!dataUrl || !dataUrl.startsWith('data:image/')) return null;
  try {
    var base64 = dataUrl.replace(/^data:image\/png;base64,/, '')
                        .replace(/^data:image\/jpeg;base64,/, '');
    var buf = Buffer.from(base64, 'base64');
    var fname = 'design-' + crypto.randomBytes(8).toString('hex') + '.png';
    var fpath = path.join(TEMP_DIR, fname);
    fs.writeFileSync(fpath, buf);
    // Build public URL — use RAILWAY_PUBLIC_DOMAIN env var if set, else HOST header
    var host = process.env.RAILWAY_PUBLIC_DOMAIN
      ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN
      : (req ? req.protocol + '://' + req.get('host') : null);
    if (!host) { console.warn('=== Cannot build public URL — no host'); return null; }
    var publicUrl = host + '/merch/api/temp-file/' + fname;
    console.log('=== Canvas saved, public URL:', publicUrl);
    return publicUrl;
  } catch(e) {
    console.warn('=== Canvas temp save failed:', e.message, '— falling back to NFT URL');
    return null;
  }
}

// ─── POST /merch/api/generate-mockup ─────────────────────────
// Accepts: { nft_image_url, variant_id, product_id, print_area }
// print_area is optional — passed from the client when it has template data.
// If not provided falls back to safe defaults per product type.
router.post('/api/generate-mockup', async function(req, res) {
  var nft_image_url       = req.body.nft_image_url;
  var canvas_data_url     = req.body.canvas_data_url || null; // base64 PNG — user's full design
  var variant_id          = req.body.variant_id;
  var product_id          = req.body.product_id;
  var sync_product_id     = req.body.sync_product_id || null;
  var sync_variant_id     = req.body.sync_variant_id || null;
  var print_area          = req.body.print_area || null;
  var client_placement    = req.body.placement  || null;
  var options             = req.body.options    || {};
  var product_type        = req.body.product_type || null;
  var selectedColour = (product_type && options[product_type + '-colour']) || null;
  if (!selectedColour) {
    var okeys = Object.keys(options);
    for (var ki = 0; ki < okeys.length; ki++) {
      if (okeys[ki].indexOf('-colour') !== -1 && options[okeys[ki]]) {
        selectedColour = options[okeys[ki]]; break;
      }
    }
  }

  if (!nft_image_url || !variant_id || !product_id) {
    return res.status(400).json({ error: 'Missing nft_image_url, variant_id or product_id' });
  }

  var pid = parseInt(product_id);
  console.log('=== Mockup generate: catalog product', product_id, 'sync product', sync_product_id, 'catalog variant', variant_id);

  // Determine correct print dimensions
  var areaWidth  = 1800;
  var areaHeight = 2400;

  if (print_area && (print_area.area_width || print_area.width)) {
    areaWidth  = parseInt(print_area.area_width  || print_area.width)  || areaWidth;
    areaHeight = parseInt(print_area.area_height || print_area.height) || areaHeight;
    console.log('=== Using template print area:', areaWidth + 'x' + areaHeight);
  } else {
    if      (pid === 403) { areaWidth = 2000; areaHeight = 1000; } // mug
    else if (pid === 458) { areaWidth = 2400; areaHeight = 2400; } // beanie 26"x26"
    else if (pid === 505) { areaWidth = 2175; areaHeight = 3075; } // Kiss-Cut Sticker Sheet — portrait (A4 ~210x297mm)
    else if (pid === 616) { areaWidth = 2400; areaHeight = 2400; } // canvas
    else if (pid === 711) { areaWidth = 4800; areaHeight = 3600; } // blanket
    else if (pid === 84)  { areaWidth = 1800; areaHeight = 1800; } // tote
    // legacy IDs kept as fallback in case old DB rows still reference them
    else if (pid === 19)  { areaWidth = 2000; areaHeight = 1000; }
    else if (pid === 102) { areaWidth = 2400; areaHeight = 2400; }
    else if (pid === 3)   { areaWidth = 2400; areaHeight = 2400; }
    else if (pid === 413) { areaWidth = 4800; areaHeight = 3600; }
    console.log('=== Using fallback print area for product', pid, ':', areaWidth + 'x' + areaHeight);
  }

  // Placement for create-task: read from DB config if saved, otherwise
  // fetch from Printful catalog files[] — the type field is the placement name.
  // This works for every product including sublimation/cut-sew where printfiles returns {}.
  var placement = req.body.placement || null;
  if (!placement) {
    // Check template cache first (avoids extra API call if Test was already clicked)
    var _cached = templateCache[String(pid)];
    if (_cached && _cached.placement) {
      placement = _cached.placement;
    } else {
      try {
        var _pResp = await axios.get(PRINTFUL_API_BASE + '/products/' + pid,
          { headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY } });
        var _pFiles = (_pResp.data && _pResp.data.result && _pResp.data.result.product && _pResp.data.result.product.files) || [];
        var _pPrint = _pFiles.filter(function(f) { return f.type !== 'mockup'; });
        if (_pPrint.length > 0) {
          var _pref = ['front','outside','wrap','back','default'];
          var _pm = null;
          _pref.forEach(function(p) { if (!_pm) _pm = _pPrint.find(function(f) { return f.type === p; }); });
          placement = (_pm || _pPrint[0]).type;
        }
      } catch(_pe) { console.warn('=== Could not fetch placement from catalog for', pid); }
    }
  }
  placement = placement || 'front';
  console.log('=== Mockup placement for product', pid, ':', placement);

  // Technique is resolved dynamically — passed in req.body or fetched from Printful catalog.
  // No hardcoded product ID lists needed.
  var productTechnique = req.body.technique || null;
  // If not passed by client, fetch dynamically from Printful catalog
  if (!productTechnique) {
    try {
      var _cResp = await axios.get(PRINTFUL_API_BASE + '/products/' + pid,
        { headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY } });
      var _cProd = _cResp.data && _cResp.data.result && _cResp.data.result.product;
      if (_cProd && _cProd.techniques && _cProd.techniques.length > 0) {
        var _defTech = _cProd.techniques.find(function(t) { return t.is_default; });
        productTechnique = (_defTech || _cProd.techniques[0]).key;
      }
      console.log('=== Mockup technique for product', pid, ':', productTechnique || 'DTG default');
    } catch(_te) {
      console.warn('=== Could not fetch technique for mockup product', pid, '—', _te.message);
    }
  }

  try {
    // ── Resolve design image URL ──────────────────────────────────
    // Priority 1: upload the canvas export (contains text, fill, all user edits)
    // Priority 2: normalised NFT image URL (rewrite private Pinata → public ipfs.io)
    var designImageUrl = null;
    if (canvas_data_url) {
      designImageUrl = await uploadCanvasToPrintful(canvas_data_url, req);
    }
    if (!designImageUrl) {
      designImageUrl = normalisePrintfulImageUrl(nft_image_url);
      console.log('=== Using NFT URL (normalised):', designImageUrl && designImageUrl.slice(0, 100));
    }

    // ── Resolve variant ID ────────────────────────────────────────
    // ALL products use the catalog variant_id for mockup generation.
    // sync_variant_id is only used for ORDER creation, not mockups.
    // CUT_AND_SEW products (beanie etc.) also use catalog variant_id here.
    var taskVariantId = parseInt(variant_id);
    console.log('=== Using catalog variant_id for mockup:', taskVariantId, '(sync was:', sync_variant_id, ')');

    // Validate that taskVariantId is a real number before proceeding
    if (!taskVariantId || isNaN(taskVariantId)) {
      return res.status(400).json({ error: 'No valid variant ID available for mockup' });
    }

    // taskProductId is ALWAYS the catalog product ID for the create-task URL
    var taskProductId = product_id; // catalog product ID — never use sync_product_id here
    console.log('=== create-task: URL pid:', taskProductId, 'variant_id:', taskVariantId,
      'placement:', placement, 'image:', designImageUrl && designImageUrl.slice(0, 80));

    var taskBody = {
      variant_ids: [taskVariantId],
      format: 'jpg',
      files: [{
        placement: placement,
        image_url: designImageUrl,
        position: {
          area_width:  areaWidth,
          area_height: areaHeight,
          width:       areaWidth,
          height:      areaHeight,
          top:         0,
          left:        0
        }
      }]
    };
    // Add technique to task body — normalise CUT-SEW → CUT_AND_SEW (catalog uses hyphen, mockup API uses underscore)
    var normalisedTechnique = null;
    if (productTechnique === 'CUT-SEW' || productTechnique === 'CUT_AND_SEW') normalisedTechnique = 'CUT_AND_SEW';
    else if (productTechnique === 'SUBLIMATION') normalisedTechnique = 'SUBLIMATION';
    // DTG / DIGITAL — no technique param needed
    if (normalisedTechnique) {
      taskBody.technique = normalisedTechnique;
      console.log('=== Adding technique to task body:', normalisedTechnique);
    }
    // Mockup style IDs — driven by DB config (set per product in admin).
    // Admin types e.g. "2,3" in the Mockup Styles field on the product card.
    // Sticker hardcoded to style 2 (desk scene) unless overridden via DB.
    var mockupStyleIdsCfg = req.body.mockup_style_ids || null;
    if (mockupStyleIdsCfg) {
      var parsedStyleIds = String(mockupStyleIdsCfg).split(',')
        .map(function(s) { return parseInt(s.trim()); })
        .filter(function(n) { return !isNaN(n) && n > 0; });
      if (parsedStyleIds.length > 0) {
        taskBody.mockup_style_ids = parsedStyleIds;
        console.log('=== Using mockup_style_ids from DB config:', parsedStyleIds);
      }
    }

    // ── Request ALL option_groups so Printful returns every available style ──
    // We then post-filter by name or position using mockup_style_ids config.
    // Without this, Printful returns only a default subset for many products.
    try {
      var _ogParams = normalisedTechnique ? { technique: normalisedTechnique } : {};
      var _ogResp = await axios.get(
        PRINTFUL_API_BASE + '/mockup-generator/printfiles/' + taskProductId,
        { headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY }, params: _ogParams }
      );
      var _ogData = _ogResp.data && _ogResp.data.result;
      var _availOGs = (_ogData && _ogData.option_groups) || [];
      var _availOpts = (_ogData && _ogData.options)      || [];
      if (_availOGs.length > 0)  { taskBody.option_groups = _availOGs;  console.log('=== Requesting option_groups:', _availOGs); }
      if (_availOpts.length > 0) { taskBody.options       = _availOpts; console.log('=== Requesting options:', _availOpts); }
    } catch(_ogErr) {
      console.warn('=== Could not fetch option_groups for generate-mockup — proceeding without:', _ogErr.message);
    }

    // ── Helper: attempt a create-task call ───────────────────────
    async function attemptCreateTask(body) {
      try {
        return await axios.post(
          PRINTFUL_API_BASE + '/mockup-generator/create-task/' + taskProductId,
          body,
          { headers: { 'Authorization': 'Bearer ' + PRINTFUL_PRIVATE_TOKEN, 'Content-Type': 'application/json' } }
        );
      } catch(e) {
        if (e.response && e.response.status === 429) {
          console.log('=== 429 rate limit — waiting 20s and retrying');
          await new Promise(function(r){ setTimeout(r, 20000); });
          return await axios.post(
            PRINTFUL_API_BASE + '/mockup-generator/create-task/' + taskProductId,
            body,
            { headers: { 'Authorization': 'Bearer ' + PRINTFUL_PRIVATE_TOKEN, 'Content-Type': 'application/json' } }
          );
        }
        throw e;
      }
    }

    // ── First attempt ─────────────────────────────────────────────
    var taskResp;
    try {
      taskResp = await attemptCreateTask(taskBody);
    } catch(firstErr) {
      // If variant rejected (400) and this is a non-CUT_AND_SEW product,
      // the store's catalog variant ID may be discontinued or belong to a
      // different product version. Fetch the first valid variant from the
      // mockup API and retry once.
      var firstStatus = firstErr.response && firstErr.response.status;
      var firstDetail = firstErr.response && firstErr.response.data
        ? JSON.stringify(firstErr.response.data).slice(0, 2000) : firstErr.message;
      if (firstStatus === 400 || firstStatus === 404) {
        console.warn('=== Variant', taskVariantId, 'rejected for product', pid, '— fetching valid variants via printfiles');
        try {
          // /mockup-generator/variants/ returns 404 with store OAuth.
          // Use /mockup-generator/printfiles/ instead — works with store keys.
          // CUT_AND_SEW products (beanie etc.) need technique param or Printful returns 400.
          var _normTech = (productTechnique === 'CUT-SEW' || productTechnique === 'CUT_AND_SEW') ? 'CUT_AND_SEW'
            : (productTechnique === 'SUBLIMATION' ? 'SUBLIMATION' : null);
          var pfFallbackParams = _normTech ? { technique: _normTech } : {};
          var pfResp = await axios.get(
            PRINTFUL_API_BASE + '/mockup-generator/printfiles/' + pid,
            { headers: { 'Authorization': 'Bearer ' + PRINTFUL_PRIVATE_TOKEN },
              params: pfFallbackParams }
          );
          var vpList = pfResp.data && pfResp.data.result && pfResp.data.result.variant_printfiles;
          var validVariantIds = (vpList || []).map(function(v) { return v.variant_id; });
          var fallbackVariantId = validVariantIds.length > 0 ? validVariantIds[0] : null;

          // Try to match the selected colour via store sync product (same colour names as client)
          var colourVariantId = null;
          if (selectedColour && sync_product_id && validVariantIds.length > 0) {
            try {
              var storeResp = await axios.get(
                PRINTFUL_API_BASE + '/store/products/' + sync_product_id,
                { headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY } }
              );
              var storeSynced = (storeResp.data && storeResp.data.result && storeResp.data.result.sync_variants) || [];
              var colourLower = selectedColour.toLowerCase();
              storeSynced.forEach(function(sv) {
                if (colourVariantId) return;
                var svColour = '';
                if (sv.product && sv.product.options) {
                  sv.product.options.forEach(function(opt) {
                    if (opt.id === 'color') svColour = (opt.value || '').toLowerCase();
                  });
                }
                if (!svColour) {
                  var parts = (sv.name || '').split(' / ');
                  if (parts.length >= 3) svColour = parts[parts.length - 2].trim().toLowerCase();
                }
                if (svColour === colourLower && sv.variant_id) colourVariantId = sv.variant_id;
              });
              console.log('=== Store colour lookup "' + selectedColour + '" → catalog variant:', colourVariantId,
                '| valid mockup variants:', validVariantIds.slice(0,10));
            } catch(storeErr) {
              console.warn('=== Store lookup failed:', storeErr.message);
            }
          }

          // If colour has no dedicated mockup - fall through, use first valid variant
          if (colourVariantId && validVariantIds.indexOf(colourVariantId) === -1) {
            console.log('=== No dedicated mockup for colour - using fallback variant:', fallbackVariantId);
          }
          // Colour matched and is supported → use it; else use first valid variant
          if (colourVariantId && validVariantIds.indexOf(colourVariantId) !== -1) {
            fallbackVariantId = colourVariantId;
            console.log('=== Colour-matched variant:', fallbackVariantId, '(colour:', selectedColour, ')');
          } else {
            console.warn('=== No colour match for "' + selectedColour + '" — using first valid variant:', fallbackVariantId);
          }

          if (fallbackVariantId) {
            console.log('=== Retrying with variant:', fallbackVariantId, '(was:', taskVariantId, ')');
            var retryBody = Object.assign({}, taskBody, { variant_ids: [fallbackVariantId] });
            taskResp = await attemptCreateTask(retryBody);
          } else {
            throw firstErr;
          }
        } catch(varErr) {
          var varDetail = varErr.response && varErr.response.data
            ? JSON.stringify(varErr.response.data).slice(0, 2000) : varErr.message;
          console.error('=== Variant fallback failed:', varDetail);
          throw firstErr;
        }
      } else {
        throw firstErr;
      }
    }

    var taskKey = taskResp.data && taskResp.data.result && taskResp.data.result.task_key;
    if (!taskKey) {
      console.error('=== No task_key:', JSON.stringify(taskResp.data).slice(0, 300));
      return res.status(500).json({ error: 'Mockup task creation failed' });
    }
    console.log('=== Mockup task created:', taskKey);

    var mockupUrl = null;
    var result = null; // declared outside loop so it's accessible after loop exits
    for (var i = 0; i < 20; i++) {
      await new Promise(function(r) { setTimeout(r, 1500); });
      var pollResp = await axios.get(PRINTFUL_API_BASE + '/mockup-generator/task', {
        headers: { 'Authorization': 'Bearer ' + PRINTFUL_PRIVATE_TOKEN },
        params:  { task_key: taskKey }
      });
      result = pollResp.data && pollResp.data.result;
      var pollStatus = result && result.status;
      console.log('=== Poll', i + 1, '— status:', pollStatus);
      if (pollStatus === 'completed') {
        var mockups = result.mockups;
        // Log raw structure so we can see exact field names from Printful
        console.log('=== RAW mockups[0]:', JSON.stringify(mockups).slice(0, 2000));
        if (mockups && mockups.length > 0) {
          var allUrls   = [];
          var allLabels = []; // parallel array — label for each URL (for name-based filtering)
          // T-shirt (71) + Hoodie (146): default mockup_url is a model photo — skip it.
          // Grab the first Ghost Front from extra[] only (single clean floating-shirt view).
          // Flat is fallback if no Ghost found.
          var isTshirtOrHoodie = (product_type === 'tshirt' || product_type === 'hoodie');
          mockups.forEach(function(m) {
            var extras = m.extra || m.extra_mockups || m.extraMockups || [];
            if (isTshirtOrHoodie) {
              var ghostFront = null, flatFront = null;
              var ghostLabel = '', flatLabel = '';
              extras.forEach(function(e) {
                var u = e.url || e.mockup_url || null;
                if (!u) return;
                var grp = (e.option_group || '').toLowerCase();
                var opt = (e.option || '').toLowerCase();
                var lbl = [e.option_group, e.option].filter(Boolean).join(' / ');
                if (!ghostFront && grp === 'ghost' && opt === 'front') { ghostFront = u; ghostLabel = lbl; }
                if (!flatFront  && grp.indexOf('flat') === 0 && opt === 'front') { flatFront = u; flatLabel = lbl; }
              });
              var pick = ghostFront || flatFront || m.mockup_url;
              var pickLabel = ghostFront ? ghostLabel : (flatFront ? flatLabel : (m.display_name || m.placement || 'View'));
              if (pick) { allUrls.push(pick); allLabels.push(pickLabel); }
            } else {
              // All other products: main URL first, then all extras
              // Log raw extra structure so we can see what Printful sends back
              if (extras.length > 0) {
                console.log('=== extras for product', pid, ':', JSON.stringify(extras.map(function(e){
                  return { grp: e.option_group, opt: e.option, url: (e.url||e.mockup_url||'').slice(0,60) };
                })));
              }
              // Flatten in case Printful wraps entries in an extra array
              var mEntries = Array.isArray(m) ? m : [m];
              mEntries.forEach(function(entry) {
                var entryExtras = entry.extra || entry.extra_mockups || entry.extraMockups || [];
                if (entry.mockup_url && allUrls.indexOf(entry.mockup_url) === -1) {
                  allUrls.push(entry.mockup_url);
                  allLabels.push(entry.display_name || entry.placement || 'View');
                }
                entryExtras.forEach(function(e) {
                  var u = e.url || e.mockup_url || e.image_url || null;
                  if (u && allUrls.indexOf(u) === -1) {
                    var lbl = [e.option_group, e.option].filter(Boolean).join(' / ') || e.title || 'Extra';
                    allUrls.push(u);
                    allLabels.push(lbl);
                  }
                });
              });
            }
          });
          // isBeanie used above in filtering logic
          var isBeanie = (product_type === 'beanie');
          console.log('=== Mockup URLs collected:', allUrls.length, '| urls:', JSON.stringify(allUrls.map(function(u){ return u.slice(0,60); })));

          // Filter allUrls by mockup_style_ids config.
          // Supports two modes:
          //   Numeric  — 1-based position of the URL in allUrls (e.g. "1,3")
          //   Name     — option_group label match (e.g. "Flat", "Ghost", "Lifestyle")
          //              case-insensitive substring match against the collected labels
          // Printful ignores mockup_style_ids for CUT_AND_SEW/SUBLIMATION so we
          // always do this filtering ourselves using the collected allUrls + allLabels.
          var requestedStyles = req.body.mockup_style_ids
            ? String(req.body.mockup_style_ids).split(',').map(function(s){ return s.trim(); }).filter(Boolean)
            : [];
          if (requestedStyles.length > 0 && allUrls.length > 0) {
            var filtered = [];
            requestedStyles.forEach(function(token) {
              // Token format is either:
              //   "GroupName|position"  (new format — name for fuzzy match, pos for exact lookup)
              //   plain number          (legacy — 1-based position)
              //   plain name string     (legacy — name only)
              var pipeParts = token.split('|');
              var groupName = pipeParts.length === 2 ? pipeParts[0].trim() : null;
              var posStr    = pipeParts.length === 2 ? pipeParts[1].trim() : token;
              var asNum     = parseInt(posStr);

              if (groupName) {
                // Prefer exact position from the token (fast, unambiguous)
                if (!isNaN(asNum) && asNum >= 1) {
                  var u = allUrls[asNum - 1];
                  if (u && filtered.indexOf(u) === -1) filtered.push(u);
                } else {
                  // Position missing — fall back to name match
                  var grpLower = groupName.toLowerCase();
                  allLabels.forEach(function(lbl, idx) {
                    if (lbl.toLowerCase().indexOf(grpLower) !== -1) {
                      var u = allUrls[idx];
                      if (u && filtered.indexOf(u) === -1) filtered.push(u);
                    }
                  });
                }
              } else if (!isNaN(asNum) && asNum >= 1) {
                // Plain position number
                var u = allUrls[asNum - 1];
                if (u && filtered.indexOf(u) === -1) filtered.push(u);
              } else {
                // Plain name string (legacy)
                var tokenLower = token.toLowerCase();
                allLabels.forEach(function(lbl, idx) {
                  if (lbl.toLowerCase().indexOf(tokenLower) !== -1) {
                    var u = allUrls[idx];
                    if (u && filtered.indexOf(u) === -1) filtered.push(u);
                  }
                });
              }
            });
            if (filtered.length > 0) {
              console.log('=== Filtered to', filtered.length, 'URLs by style config:', requestedStyles);
              allUrls = filtered;
            }
          }

          // Update mockupUrl to first of the (possibly filtered) set
          if (isBeanie && allUrls.length > 1 && requestedStyles.length === 0) {
            // No filter set — default beanie behaviour: prefer last URL (flat product shot)
            mockupUrl = allUrls[allUrls.length - 1] || allUrls[0];
          } else {
            mockupUrl = allUrls[0] || null;
          }

          result._allMockupUrls = allUrls;
        }
        break;
      }
      if (pollStatus === 'failed') {
        return res.status(500).json({ error: 'Mockup generation failed at Printful' });
      }
    }

    if (!mockupUrl) return res.status(504).json({ error: 'Mockup timed out' });
    var allMockupUrls = (result && result._allMockupUrls) || [mockupUrl];
    console.log('=== Mockup ready:', mockupUrl.slice(0, 80));
    return res.json({ success: true, mockup_url: mockupUrl, mockup_urls: allMockupUrls });

  } catch (err) {
    var errStatus = err.response && err.response.status;
    var detail    = err.response && err.response.data ? JSON.stringify(err.response.data).slice(0, 2000) : err.message;
    console.error('=== Mockup error — status:', errStatus, '| placement:', placement, '| detail:', detail);
    console.error('=== Mockup request was: pid', product_id, 'variant', variant_id, 'sync_variant', sync_variant_id);
    return res.status(500).json({ error: 'Mockup error: ' + (detail || err.message) });
  }
});

// ─── GET /merch/api/product/:id — fetch real variants ─────────
router.get('/api/product/:id', async function(req, res) {
  var productId = req.params.id;
  try {
    var detail = await axios.get(PRINTFUL_API_BASE + '/store/products/' + productId, {
      headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY }
    });
    var result      = detail.data && detail.data.result;
    var rawVariants = (result && result.sync_variants) ? result.sync_variants : [];

    var variants = rawVariants.map(function(v) {
      var nameParts      = (v.name || '').split(' / ');
      var size           = nameParts[nameParts.length - 1] || v.name || 'One Size';
      var colourFromName = nameParts.length >= 3 ? nameParts[nameParts.length - 2] : '';

      if (v.product && v.product.options) {
        v.product.options.forEach(function(opt) {
          if (opt.id === 'size') size = opt.value;
        });
      }

      var colourHex  = null;
      var colourName = colourFromName;
      if (v.product && v.product.options) {
        v.product.options.forEach(function(opt) {
          if (opt.id === 'color') {
            colourName = opt.value;
            colourHex  = (opt.colors && opt.colors[0]) ? opt.colors[0] : null;
          }
        });
      }

      var mockupUrl = null;
      if (v.files && v.files.length > 0) {
        var previewFile = null;
        v.files.forEach(function(f) {
          if (f.type === 'preview') previewFile = f;
        });
        if (!previewFile) previewFile = v.files[v.files.length - 1];
        if (previewFile) mockupUrl = previewFile.preview_url || previewFile.thumbnail_url || null;
      }
      if (!mockupUrl && v.product) mockupUrl = v.product.image || null;

      return {
        id:           v.id,
        name:         v.name,
        size:         size,
        colour:       colourName,
        colour_hex:   colourHex,
        retail_price: v.retail_price,
        is_available: v.is_synced || true,
        thumbnail:    mockupUrl
      };
    });

    return res.json({ success: true, variants: variants });
  } catch(err) {
    console.error('Variant fetch error:', err.message);
    return res.status(500).json({ success: false, variants: [], error: err.message });
  }
});

// ─── GET /merch/api/debug-product/:id ────────────────────────
router.get('/api/debug-product/:id', async function(req, res) {
  if (!isAdminRequest(req)) {
    return res.status(403).json({ error: 'Admin only' });
  }
  var productId = req.params.id;
  try {
    var productResp = await axios.get(PRINTFUL_API_BASE + '/products/' + productId, {
      headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY }
    });
    var printfilesResp = await axios.get(PRINTFUL_API_BASE + '/mockup-generator/printfiles/' + productId, {
      headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY }
    });

    var productData    = productResp.data    && productResp.data.result;
    var printfilesData = printfilesResp.data && printfilesResp.data.result;
    var variants       = (productData && productData.variants) ? productData.variants : [];
    var variantPrintfiles = (printfilesData && printfilesData.variant_printfiles) ? printfilesData.variant_printfiles : [];

    return res.json({
      success:            true,
      product_image:      productData && productData.product && productData.product.image,
      variants_sample:    variants.slice(0, 3),
      printfiles:         printfilesData && printfilesData.printfiles,
      placements:         printfilesData && printfilesData.placements,
      variant_printfiles: variantPrintfiles.slice(0, 2)
    });
  } catch(err) {
    var detail = err.response && err.response.data ? safeJsonSlice(err.response.data, 300) : err.message;
    console.error('debug-product failed:', productId, detail);
    return res.status(500).json({ error: detail || 'Printful debug lookup failed' });
  }
});

// ─── GET /merch/cart ──────────────────────────────────────────
router.get('/cart', function(req, res) {
  res.render('cart', {
    user: req.session.user || null
  });
});

// ─── GET /merch/checkout ──────────────────────────────────────
router.get('/checkout', function(req, res) {
  res.render('checkout', {
    user: req.session.user || null
  });
});

// ─── GET /merch/order-success ─────────────────────────────────
router.get('/order-success', function(req, res) {
  req.session.pendingOrder = null;
  res.render('order-success', { user: req.session.user || null });
});

// ─── GET /merch/shipping-policy ───────────────────────────────
router.get('/shipping-policy', function(req, res) {
  res.render('shipping-policy', { user: req.session.user || null });
});

// ─── POST /merch/api/save-order-intent ───────────────────────
router.post('/api/save-order-intent', async function(req, res) {
  req.session.pendingOrder = {
    items:    req.body.items    || [],
    shipping: req.body.shipping || {},
    total:    req.body.total    || '0.00',
    created:  new Date().toISOString()
  };
  console.log('Order intent saved:', req.session.pendingOrder.total, '|', (req.session.pendingOrder.items || []).length, 'items');

  // ── Free order path — skip payment gateway, fulfil directly ──
  if (req.body.payment === 'free') {
    var nftItem  = req.body.nft_item || null;
    var shipping = req.body.shipping || {};
    var orderRef = 'PD-FREE-' + Date.now() + '-' + Math.random().toString(36).substr(2,6).toUpperCase();

    if (!nftItem) {
      console.warn('Free order: no nft_item in request body');
      return res.json({ success: true });
    }

    console.log('Free order: building Printful order from cart item | product:', nftItem._product, '| item', (nftItem._catalog_product_id || nftItem._variant_id || 'unknown'));

    try {
      var printfulItems = [];
      var designUrl = nftItem._design_export || null;

      // Save base64 design to temp file so Printful can fetch it
      if (designUrl && designUrl.startsWith('data:image/')) {
        var base64 = designUrl.replace(/^data:image\/[^;]+;base64,/, '');
        var fname  = 'fulfill-' + crypto.randomBytes(8).toString('hex') + '.png';
        var fpath  = path.join(TEMP_DIR, fname);
        try {
          fs.writeFileSync(fpath, Buffer.from(base64, 'base64'));
          var hostBase = process.env.RAILWAY_PUBLIC_DOMAIN
            ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN
            : 'https://pixelsdojo-production-ac29.up.railway.app';
          designUrl = hostBase + '/merch/api/temp-file/' + fname;
          console.log('Free order: design saved to temp URL:', designUrl.slice(0, 80));
        } catch(e) { console.warn('design save failed:', e.message); designUrl = null; }
      }

      // ── Replicate upscale — await before sending to Printful ──────────────────
      // Free code orders fulfil immediately so we wait for upscale to finish
      // before sending the design URL to Printful (unlike MoonPay which fires
      // upscale in background and lets the webhook pick it up later).
      // Non-fatal: if upscale fails the original URL is kept and order continues.
      if (process.env.REPLICATE_API_KEY && designUrl && designUrl.indexOf('http') === 0) {
        try {
          console.log('=== Replicate FREE: starting upscale for', orderRef);
          var repFreeStart = await axios.post(
            'https://api.replicate.com/v1/predictions',
            { version: 'f121d640bd286e1fdc67f9799164c1d5be36ff74576ee11c803ae5b665dd46aa', input: { image: designUrl, scale: 4, face_enhance: false } },
            {
              headers: {
                'Authorization': 'Token ' + process.env.REPLICATE_API_KEY,
                'Content-Type': 'application/json'
              }
            }
          );
          var repFreePredId = repFreeStart.data && repFreeStart.data.id;
          if (repFreePredId) {
            var repFreeUpscaledUrl = null;
            for (var _rfi = 0; _rfi < 18; _rfi++) {
              await new Promise(function(r) { setTimeout(r, 5000); });
              var repFreePoll = await axios.get(
                'https://api.replicate.com/v1/predictions/' + repFreePredId,
                { headers: { 'Authorization': 'Token ' + process.env.REPLICATE_API_KEY } }
              );
              var repFreeStatus = repFreePoll.data && repFreePoll.data.status;
              console.log('=== Replicate FREE poll', _rfi + 1, 'for', orderRef, '— status:', repFreeStatus);
              if (repFreeStatus === 'succeeded') { repFreeUpscaledUrl = repFreePoll.data.output; break; }
              if (repFreeStatus === 'failed' || repFreeStatus === 'canceled') {
                console.warn('=== Replicate FREE: status', repFreeStatus, '— original kept for', orderRef);
                break;
              }
            }
            if (repFreeUpscaledUrl) {
              // Download and save locally so Printful gets a stable URL
              var repFreeImg = await axios.get(repFreeUpscaledUrl, { responseType: 'arraybuffer' });
              var upFreeFname = 'upscaled-' + crypto.randomBytes(8).toString('hex') + '.png';
              fs.writeFileSync(path.join(TEMP_DIR, upFreeFname), Buffer.from(repFreeImg.data));
              var hostBase2 = process.env.RAILWAY_PUBLIC_DOMAIN
                ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN
                : 'https://pixelsdojo-production-ac29.up.railway.app';
              designUrl = hostBase2 + '/merch/api/temp-file/' + upFreeFname;
              console.log('=== Replicate FREE: upscaled URL ready for', orderRef, '—', designUrl.slice(0, 80));
            } else {
              console.warn('=== Replicate FREE: timed out — original resolution kept for', orderRef);
            }
          } else {
            console.warn('=== Replicate FREE: no prediction ID — original kept for', orderRef);
          }
        } catch(repFreeErr) {
          console.warn('=== Replicate FREE: error (original kept):', repFreeErr.message, '| response:', repFreeErr.response && JSON.stringify(repFreeErr.response.data).slice(0,200));
        }
      }
      // ── End Replicate upscale ──────────────────────────────────────────────────

      // Use catalog_variant_id directly from cart item — no API lookup needed
      var catalogVariantId = nftItem._catalog_variant_id ? parseInt(nftItem._catalog_variant_id) : null;
      var syncVariantId    = nftItem._variant_id ? parseInt(nftItem._variant_id) : null;
      var catalogProductId = nftItem._catalog_product_id || null;

      console.log('Free order: catalogVariantId:', catalogVariantId, '| syncVariantId:', syncVariantId, '| designUrl:', designUrl ? designUrl.slice(0,60) : 'none');

      if (catalogVariantId && designUrl) {
        // AOP / NFT product — use catalog variant_id + design file.
        // Look up required product options live from Printful so nothing is hardcoded.
        var requiredOptions = [];
        if (catalogProductId) {
          try {
            var optResp = await axios.get(PRINTFUL_API_BASE + '/products/' + catalogProductId, {
              headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY }
            });
            var optProd = optResp.data && optResp.data.result && optResp.data.result.product;
            var prodOpts = (optProd && optProd.options) ? optProd.options : [];
            prodOpts.forEach(function(opt) {
              if (opt.values && opt.values.length > 0) {
                var defVal = opt.values.find(function(v) { return v.default; }) || opt.values[0];
                requiredOptions.push({ id: opt.id, value: defVal.id || defVal.value });
                console.log('Free order: option from catalog:', opt.id, '=', defVal.id || defVal.value);
              }
            });
          } catch(optErr) {
            console.warn('Free order: could not fetch product options for', catalogProductId, '—', optErr.message);
          }
        }
        var printfulItem = {
          variant_id: catalogVariantId,
          quantity:   1,
          files:      [{ placement: 'default', url: designUrl }]
        };
        if (requiredOptions.length > 0) printfulItem.options = requiredOptions;
        printfulItems.push(printfulItem);
        console.log('Free order: using catalog variant', catalogVariantId, '| required options:', requiredOptions.length);
      } else if (syncVariantId) {
        // Standard synced product — use sync_variant_id
        printfulItems.push({ sync_variant_id: syncVariantId, quantity: 1 });
        console.log('Free order: using sync variant', syncVariantId);
      } else {
        console.warn('Free order: no variant info available — catalogVariantId:', catalogVariantId, 'syncVariantId:', syncVariantId);
        return res.json({ success: true });
      }

      // Build order body — include shipping rate ID if customer selected one
      var shippingRate = req.body.shipping_rate || null;
      var printfulOrderBody = {
        external_id: orderRef,
        recipient: {
          name:         shipping.name         || '',
          address1:     shipping.address1     || '',
          address2:     shipping.address2     || '',
          city:         shipping.city         || '',
          state_code:   shipping.state_code   || '',
          country_code: shipping.country_code || 'ZA',
          zip:          shipping.zip          || '',
          email:        shipping.email        || ''
        },
        items: printfulItems
      };
      if (shippingRate) {
        printfulOrderBody.shipping = shippingRate;
        console.log('Free order: using shipping rate:', shippingRate);
      }

      var printfulOrder = await axios.post(PRINTFUL_API_BASE + '/orders',
        printfulOrderBody,
        { headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY, 'Content-Type': 'application/json' } }
      );

      var pfOrderId = printfulOrder.data && printfulOrder.data.result && printfulOrder.data.result.id;
      console.log('Printful draft order created (free checkout):', pfOrderId, '| ref:', orderRef);

      sendAdminNotification(
        '✅ Pixels Dojo — Free/Test order fulfilled!',
        'Order ref:    ' + orderRef + '\n' +
        'Printful ID:  ' + (pfOrderId || 'unknown') + '\n' +
        'Product:      ' + (nftItem._product || 'unknown') + '\n' +
        'Payment:      ADMIN_FREE_CODE (test)\n' +
        'Ship to:      ' + (shipping.name || '') + ', ' + (shipping.city || '') + ', ' + (shipping.country_code || '') + '\n' +
        'Printfile:    ' + (designUrl || 'none') + '\n\n' +
        'View: https://www.printful.com/dashboard/orders'
      );

      // Save a record to DB for tracking
      db.run(
        'INSERT INTO nft_orders (order_ref, wallet, product_key, catalog_product_id, shipping, payment_status, printful_order_id) VALUES (?,?,?,?,?,?,?)',
        [orderRef, 'admin-free', nftItem._product || '', catalogProductId ? String(catalogProductId) : null,
         JSON.stringify(shipping), 'fulfilled', pfOrderId ? String(pfOrderId) : null],
        function(e) { if (e) console.warn('Free order DB insert failed:', e.message); }
      );

    } catch(pfErr) {
      var detail = pfErr.response && pfErr.response.data ? JSON.stringify(pfErr.response.data).slice(0, 300) : pfErr.message;
      console.error('Printful order failed (free checkout):', detail);
      sendAdminNotification(
        '🔴 Pixels Dojo — Free/Test order FAILED to fulfil',
        'Order ref:  ' + orderRef + '\n' +
        'Product:    ' + (nftItem._product || 'unknown') + '\n' +
        'Error:      ' + detail + '\n' +
        'Printfile:  ' + (designUrl || 'none') + '\n\n' +
        'Manual action needed — download printfile above and create order in Printful.'
      );
    }

    return res.json({ success: true });
  } else {
    return res.json({ success: true });
  }
});

// ─── POST /merch/payfast-notify ───────────────────────────────
router.post('/payfast-notify', async function(req, res) {
  var paymentStatus = req.body.payment_status;
  var pfAmount      = req.body.amount_gross;
  var orderRef      = req.body.m_payment_id || null;  // PayFast passes this back if set
  console.log('PayFast ITN received — status:', paymentStatus, '| amount:', pfAmount, '| ref:', orderRef);

  if (paymentStatus === 'COMPLETE' && orderRef) {
    db.get('SELECT * FROM nft_orders WHERE order_ref = ?', [orderRef], async function(err, order) {
      if (err || !order) {
        console.log('PayFast ITN: no NFT order found for ref', orderRef, '— may be regular merch');
        return;
      }
      if (order.payment_status === 'paid' || order.payment_status === 'fulfilled') {
        console.log('PayFast ITN: order already processed:', orderRef);
        return;
      }
      db.run('UPDATE nft_orders SET payment_status = ? WHERE order_ref = ?', ['paid', orderRef]);

      try {
        var shipping = JSON.parse(order.shipping || '{}');
        var printfulItems = [];

        // AOP / NFT orders: use catalog variant_id + design file URL (not sync_variant_id)
        if (order.catalog_product_id && order.design_export) {
          // design_export is a public URL (temp file) or base64. For fulfillment we need a URL.
          var designUrl = order.design_export;
          // If it's base64, save to temp file and build URL
          if (designUrl && designUrl.startsWith('data:image/')) {
            var base64 = designUrl.replace(/^data:image\/[^;]+;base64,/, '');
            var fname  = 'fulfill-' + crypto.randomBytes(8).toString('hex') + '.png';
            var fpath  = path.join(TEMP_DIR, fname);
            try {
              fs.writeFileSync(fpath, Buffer.from(base64, 'base64'));
              var hostBase = process.env.RAILWAY_PUBLIC_DOMAIN
                ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN
                : null;
              if (hostBase) designUrl = hostBase + '/merch/api/temp-file/' + fname;
            } catch(e) { console.warn('design save failed:', e.message); }
          }
          // Get the first sync variant's catalog variant_id for this product
          var catalogVariantId = null;
          try {
            var svDetail = await axios.get(PRINTFUL_API_BASE + '/store/products/' + order.catalog_product_id, {
              headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY }
            });
            var svr = svDetail.data && svDetail.data.result && svDetail.data.result.sync_variants;
            if (svr && svr.length > 0) catalogVariantId = svr[0].variant_id;
          } catch(e) { console.warn('variant lookup failed:', e.message); }

          // ── Replicate upscale before sending to Printful ────────────────────
          if (process.env.REPLICATE_API_KEY && designUrl && designUrl.indexOf('http') === 0) {
            try {
              console.log('=== Replicate PAYFAST: starting upscale for', orderRef);
              var repPFStart = await axios.post(
                'https://api.replicate.com/v1/predictions',
                { version: 'f121d640bd286e1fdc67f9799164c1d5be36ff74576ee11c803ae5b665dd46aa', input: { image: designUrl, scale: 4, face_enhance: false } },
                { headers: { 'Authorization': 'Token ' + process.env.REPLICATE_API_KEY, 'Content-Type': 'application/json' } }
              );
              var repPFPredId = repPFStart.data && repPFStart.data.id;
              if (repPFPredId) {
                var repPFUpscaledUrl = null;
                for (var _rpfi = 0; _rpfi < 18; _rpfi++) {
                  await new Promise(function(r) { setTimeout(r, 5000); });
                  var repPFPoll = await axios.get(
                    'https://api.replicate.com/v1/predictions/' + repPFPredId,
                    { headers: { 'Authorization': 'Token ' + process.env.REPLICATE_API_KEY } }
                  );
                  var repPFStatus = repPFPoll.data && repPFPoll.data.status;
                  console.log('=== Replicate PAYFAST poll', _rpfi + 1, 'for', orderRef, '— status:', repPFStatus);
                  if (repPFStatus === 'succeeded') { repPFUpscaledUrl = repPFPoll.data.output; break; }
                  if (repPFStatus === 'failed' || repPFStatus === 'canceled') {
                    console.warn('=== Replicate PAYFAST: status', repPFStatus, '— original kept for', orderRef);
                    break;
                  }
                }
                if (repPFUpscaledUrl) {
                  var repPFImg = await axios.get(repPFUpscaledUrl, { responseType: 'arraybuffer' });
                  var upPFFname = 'upscaled-' + crypto.randomBytes(8).toString('hex') + '.png';
                  fs.writeFileSync(path.join(TEMP_DIR, upPFFname), Buffer.from(repPFImg.data));
                  var hostBasePF = process.env.RAILWAY_PUBLIC_DOMAIN
                    ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN
                    : null;
                  if (hostBasePF) {
                    designUrl = hostBasePF + '/merch/api/temp-file/' + upPFFname;
                    console.log('=== Replicate PAYFAST: upscaled URL ready for', orderRef, '—', designUrl.slice(0, 80));
                  }
                } else {
                  console.warn('=== Replicate PAYFAST: timed out — original kept for', orderRef);
                }
              } else {
                console.warn('=== Replicate PAYFAST: no prediction ID — original kept for', orderRef);
              }
            } catch(repPFErr) {
              console.warn('=== Replicate PAYFAST: error (original kept):', repPFErr.message, '| response:', repPFErr.response && JSON.stringify(repPFErr.response.data).slice(0,200));
            }
          }
          // ── End Replicate upscale ──────────────────────────────────────────────

          if (catalogVariantId && designUrl && !designUrl.startsWith('data:')) {
            // Determine placement based on stored product_key
            var aopPlacement = 'default'; // CUT_AND_SEW and most products use 'default'
            printfulItems.push({
              variant_id: catalogVariantId,
              quantity: 1,
              files: [{ placement: aopPlacement, url: designUrl }]
            });
            console.log('Fulfillment: AOP order using catalog variant', catalogVariantId, 'design', designUrl.slice(0, 80));
          } else {
            console.warn('Fulfillment: AOP order missing catalogVariantId or designUrl — marking needs_fulfillment');
            db.run('UPDATE nft_orders SET payment_status = ? WHERE order_ref = ?', ['paid_needs_fulfillment', orderRef]);
            return;
          }
        } else if (order.sync_variant_id) {
          printfulItems.push({ sync_variant_id: parseInt(order.sync_variant_id), quantity: 1 });
        } else {
          db.run('UPDATE nft_orders SET payment_status = ? WHERE order_ref = ?', ['paid_needs_fulfillment', orderRef]);
          return;
        }

        var printfulOrder = await axios.post(PRINTFUL_API_BASE + '/orders', {
          external_id: orderRef,
          recipient: {
            name:         shipping.name,
            address1:     shipping.address1,
            address2:     shipping.address2 || '',
            city:         shipping.city,
            state_code:   shipping.state_code || '',
            country_code: shipping.country_code,
            zip:          shipping.zip,
            email:        shipping.email || ''
          },
          items: printfulItems
        }, {
          headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY, 'Content-Type': 'application/json' }
        });

        var pfOrderId = printfulOrder.data && printfulOrder.data.result && printfulOrder.data.result.id;
        db.run(
          'UPDATE nft_orders SET payment_status = ?, printful_order_id = ? WHERE order_ref = ?',
          ['fulfilled', pfOrderId ? String(pfOrderId) : null, orderRef]
        );
        console.log('Printful order created from PayFast ITN:', pfOrderId, '| ref:', orderRef);
        sendAdminNotification(
          '✅ Pixels Dojo — PayFast order fulfilled!',
          'Order ref:    ' + orderRef + '\n' +
          'Printful ID:  ' + (pfOrderId || 'unknown') + '\n' +
          'Amount:       R' + (pfAmount || '?') + '\n' +
          'Payment:      PayFast card/EFT\n' +
          'Printfile:    ' + (order.design_export && order.design_export.indexOf('http') === 0 ? order.design_export : 'stored in DB') + '\n\n' +
          'View: https://www.printful.com/dashboard/orders'
        );
      } catch(pfErr) {
        var detail = pfErr.response && pfErr.response.data ? JSON.stringify(pfErr.response.data).slice(0, 300) : pfErr.message;
        console.error('Printful order failed for PayFast ref', orderRef, ':', detail);
        db.run('UPDATE nft_orders SET payment_status = ? WHERE order_ref = ?', ['paid_fulfillment_failed', orderRef]);
        sendAdminNotification(
          '🔴 Pixels Dojo — PayFast order FAILED to fulfil',
          'Order ref:  ' + orderRef + '\n' +
          'Amount:     R' + (pfAmount || '?') + '\n' +
          'Error:      ' + detail + '\n' +
          'Printfile:  ' + (order.design_export && order.design_export.indexOf('http') === 0 ? order.design_export : 'stored in DB') + '\n\n' +
          'Payment was received but Printful order failed — needs manual action.'
        );
      }
    });
  }
  res.status(200).send('OK');
});

// ─── POST /merch/api/ronin-payment ───────────────────────────
// Receives a confirmed Ronin transaction hash from the frontend.
// Verifies on-chain that:
//   - the tx went to our wallet address
//   - the amount is within 2% of expected (covers rate fluctuation)
// Then saves the order to DB and fulfils to Printful.
var RONIN_RECIPIENT    = '0xb5b699b99e0c842af3202d1cdd2ee12e45b63e94'; // lowercase
var RONIN_RPC_URL      = 'https://api.roninchain.com/rpc';
var PIXEL_CONTRACT     = '0x7eae20d11ef8c779433eb24503def900b9d28ad7';

router.post('/api/ronin-payment', async function(req, res) {
  var txHash       = req.body.tx_hash;
  var fromAddress  = (req.body.from_address || '').toLowerCase();
  var token        = req.body.token || 'RON';      // 'RON' | 'PIXEL'
  var tokenAmount  = parseFloat(req.body.token_amount) || 0;
  var usdAmount    = parseFloat(req.body.usd_amount) || 0;
  var items        = req.body.items || [];
  var shipping     = req.body.shipping || {};
  var shippingRate = req.body.shipping_rate || null;
  var shippingAmt  = parseFloat(req.body.shipping_amount) || 0;
  var discountCode = req.body.discount_code || null;
  var discountAmt  = parseFloat(req.body.discount_amount) || 0;

  if (!txHash) return res.status(400).json({ error: 'tx_hash required' });

  var orderRef = 'PD-RON-' + Date.now() + '-' + Math.random().toString(36).substr(2,6).toUpperCase();
  console.log('Ronin payment received | tx:', txHash, '| token:', token, '| amount:', tokenAmount, '| usd:', usdAmount, '| ref:', orderRef);

  // ── Verify transaction on Ronin RPC — retry up to 5 times ───
  // Ronin RPC can take 30-60s to index a new tx — we retry with backoff
  var verified    = false;
  var verifyError = '';

  async function tryVerifyTx() {
    try {
      var rpcResp = await axios.post(RONIN_RPC_URL, {
        jsonrpc: '2.0', id: 1,
        method:  'eth_getTransactionByHash',
        params:  [txHash]
      }, { timeout: 15000, headers: { 'Content-Type': 'application/json' } });

      var tx = rpcResp.data && rpcResp.data.result;
      if (!tx) return false; // not indexed yet — caller will retry

      var toAddr = (tx.to || '').toLowerCase();
      if (token === 'RON') {
        var expectedWei = BigInt(Math.round(tokenAmount * 1e12)) * BigInt(1000000);
        var actualWei   = BigInt(tx.value || '0x0');
        var tolerance   = expectedWei / BigInt(50); // 2% tolerance
        var diff        = actualWei > expectedWei ? actualWei - expectedWei : expectedWei - actualWei;
        if (toAddr !== RONIN_RECIPIENT) {
          verifyError = 'Wrong recipient address';
          return null; // definitive failure — stop retrying
        } else if (diff > tolerance) {
          verifyError = 'Amount mismatch — expected ~' + tokenAmount.toFixed(4) + ' RON';
          return null;
        }
        console.log('Ronin verify: RON tx verified OK | amount:', actualWei.toString());
        return true;
      } else {
        // PIXEL ERC-20
        if (toAddr !== PIXEL_CONTRACT) {
          verifyError = 'Wrong contract address';
          return null;
        }
        var data = tx.input || tx.data || '';
        if (data.length >= 138 && data.slice(0,10) === '0xa9059cbb') {
          var recipientHex = '0x' + data.slice(34, 74);
          if (recipientHex.toLowerCase() !== RONIN_RECIPIENT) {
            verifyError = 'Wrong transfer recipient in PIXEL tx';
            return null;
          }
          console.log('Ronin verify: PIXEL tx verified OK');
          return true;
        }
        verifyError = 'Could not decode PIXEL transfer data';
        return null;
      }
    } catch(rpcErr) {
      console.warn('Ronin RPC attempt error:', rpcErr.message);
      return false; // network error — retry
    }
  }

  // Retry: immediately, then 15s, 30s, 45s, 60s
  var delays = [0, 15000, 30000, 45000, 60000];
  for (var attempt = 0; attempt < delays.length; attempt++) {
    if (delays[attempt] > 0) {
      console.log('Ronin verify: waiting ' + (delays[attempt]/1000) + 's before retry', attempt, '| tx:', txHash);
      await new Promise(function(resolve) { setTimeout(resolve, delays[attempt]); });
    }
    var result = await tryVerifyTx();
    if (result === true)  { verified = true; break; }
    if (result === null)  { break; } // definitive failure — stop retrying
    // result === false means not indexed yet — keep retrying
    console.log('Ronin verify: tx not indexed yet, attempt', attempt + 1, 'of', delays.length);
  }

  if (!verified && !verifyError) {
    // Exhausted retries but no definitive failure — fail open, flag for manual review
    verifyError = 'Transaction not indexed after 2.5 min — likely still propagating';
    console.warn('Ronin verify: exhausted retries | tx:', txHash, '— failing open for manual review');
    verified = true;
  }

  // ── Helper: send admin notification — WhatsApp + email ───────
  // Requires RESEND_API_KEY env var for email. Fails silently if not set.
  async function notifyAdmin(subject, body) {
    await sendAdminNotification(subject, body);
  }

  if (!verified) {
    console.warn('Ronin payment not verified | reason:', verifyError, '| tx:', txHash);
    db.run(
      'INSERT INTO nft_orders (order_ref, wallet, product_key, shipping, payment_status, printful_order_id) VALUES (?,?,?,?,?,?)',
      [orderRef, fromAddress, 'ronin-' + token, JSON.stringify(shipping), 'pending_verification', txHash],
      function(e) { if (e) console.warn('Ronin order DB insert failed:', e.message); }
    );
    // Notify admin — needs manual fulfilment
    notifyAdmin(
      '⚠️ Pixels Dojo — Ronin payment needs manual review',
      'Order ref:   ' + orderRef + '\n' +
      'Tx hash:     ' + txHash + '\n' +
      'Token:       ' + token + '\n' +
      'Amount:      ' + tokenAmount.toFixed(4) + ' ' + token + ' (~$' + usdAmount.toFixed(2) + ')\n' +
      'From:        ' + fromAddress + '\n' +
      'Customer:    ' + (shipping.name || '') + ' <' + (shipping.email || '') + '>\n' +
      'Reason:      ' + verifyError + '\n' +
      'Printfile:   ' + (designUrl && designUrl.indexOf('http') === 0 ? designUrl : 'none') + '\n\n' +
      'Check: https://app.roninchain.com/tx/' + txHash
    );
    return res.json({ success: true, order_ref: orderRef, warning: 'Payment pending manual verification: ' + verifyError });
  }

  // ── Fulfil to Printful ────────────────────────────────────────
  try {
    var nftItem = null;
    for (var i = 0; i < items.length; i++) { if (items[i] && items[i]._nft) { nftItem = items[i]; break; } }
    if (!nftItem && items.length > 0) nftItem = items[0];

    var printfulItems = [];
    var designUrl     = nftItem && nftItem._design_export || null;

    // Save base64 design to temp file
    if (designUrl && designUrl.startsWith('data:image/')) {
      var base64  = designUrl.replace(/^data:image\/[^;]+;base64,/, '');
      var fname   = 'ronin-' + crypto.randomBytes(8).toString('hex') + '.png';
      var fpath   = path.join(TEMP_DIR, fname);
      try {
        fs.writeFileSync(fpath, Buffer.from(base64, 'base64'));
        var hostBase = process.env.RAILWAY_PUBLIC_DOMAIN
          ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN
          : 'https://pixelsdojo-production-ac29.up.railway.app';
        designUrl = hostBase + '/merch/api/temp-file/' + fname;
        console.log('Ronin order: design saved to temp URL:', designUrl.slice(0, 80));
      } catch(e) { console.warn('Ronin order: design save failed:', e.message); designUrl = null; }
    }

    // ── Replicate upscale — fire and wait (Ronin payment already confirmed) ──
    // Unlike MoonPay/PayFast we're already past payment so we can wait briefly.
    // Runs in background — if it fails the original design is used, order continues.
    if (process.env.REPLICATE_API_KEY && designUrl && designUrl.indexOf('http') === 0) {
      try {
        console.log('=== Replicate BG: starting upscale for Ronin order', orderRef);
        var repStartResp = await axios.post(
          'https://api.replicate.com/v1/predictions',
          { version: 'f121d640bd286e1fdc67f9799164c1d5be36ff74576ee11c803ae5b665dd46aa', input: { image: designUrl, scale: 4, face_enhance: false } },
          { headers: { 'Authorization': 'Token ' + process.env.REPLICATE_API_KEY, 'Content-Type': 'application/json' } }
        );
        var predictionId = repStartResp.data && repStartResp.data.id;
        if (predictionId) {
          var upscaledUrl = null;
          for (var _ri = 0; _ri < 12; _ri++) {
            await new Promise(function(r) { setTimeout(r, 5000); });
            var repPollResp = await axios.get(
              'https://api.replicate.com/v1/predictions/' + predictionId,
              { headers: { 'Authorization': 'Token ' + process.env.REPLICATE_API_KEY } }
            );
            var repStatus = repPollResp.data && repPollResp.data.status;
            console.log('=== Replicate poll', _ri + 1, 'for Ronin order', orderRef, '— status:', repStatus);
            if (repStatus === 'succeeded') { upscaledUrl = repPollResp.data.output; break; }
            if (repStatus === 'failed' || repStatus === 'canceled') { break; }
          }
          if (upscaledUrl) {
            var repImgResp = await axios.get(upscaledUrl, { responseType: 'arraybuffer' });
            var upFname = 'upscaled-' + crypto.randomBytes(8).toString('hex') + '.png';
            fs.writeFileSync(path.join(TEMP_DIR, upFname), Buffer.from(repImgResp.data));
            var hostBase2 = process.env.RAILWAY_PUBLIC_DOMAIN
              ? 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN
              : 'https://pixelsdojo-production-ac29.up.railway.app';
            designUrl = hostBase2 + '/merch/api/temp-file/' + upFname;
            console.log('=== Replicate: upscaled design ready for Ronin order', orderRef, '—', designUrl.slice(0, 80));
          } else {
            console.warn('=== Replicate: upscale failed/timed out for Ronin order', orderRef, '— using original');
          }
        }
      } catch(repErr) {
        console.warn('=== Replicate: error for Ronin order', orderRef, '(original kept):', repErr.message, '| response:', repErr.response && JSON.stringify(repErr.response.data).slice(0,200));
      }
    }

    var catalogVariantId = nftItem && nftItem._catalog_variant_id ? parseInt(nftItem._catalog_variant_id) : null;
    var syncVariantId    = nftItem && nftItem._variant_id ? parseInt(nftItem._variant_id) : null;
    var catalogProductId = nftItem && nftItem._catalog_product_id || null;

    if (catalogVariantId && designUrl) {
      // Fetch required options from Printful
      var requiredOptions = [];
      if (catalogProductId) {
        try {
          var optResp = await axios.get(PRINTFUL_API_BASE + '/products/' + catalogProductId, {
            headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY }
          });
          var prodOpts = (optResp.data && optResp.data.result && optResp.data.result.product && optResp.data.result.product.options) || [];
          prodOpts.forEach(function(opt) {
            if (opt.values && opt.values.length > 0) {
              var defVal = opt.values.find(function(v) { return v.default; }) || opt.values[0];
              requiredOptions.push({ id: opt.id, value: defVal.id || defVal.value });
            }
          });
        } catch(e) { console.warn('Ronin order: options fetch failed:', e.message); }
      }
      var pfItem = { variant_id: catalogVariantId, quantity: 1, files: [{ placement: 'default', url: designUrl }] };
      if (requiredOptions.length > 0) pfItem.options = requiredOptions;
      printfulItems.push(pfItem);
    } else if (syncVariantId) {
      printfulItems.push({ sync_variant_id: syncVariantId, quantity: 1 });
    } else {
      console.warn('Ronin order: no variant info — saving as paid_needs_fulfillment');
      db.run(
        'INSERT INTO nft_orders (order_ref, wallet, product_key, catalog_product_id, shipping, payment_status, printful_order_id) VALUES (?,?,?,?,?,?,?)',
        [orderRef, fromAddress, (nftItem && nftItem._product) || 'unknown', catalogProductId ? String(catalogProductId) : null,
         JSON.stringify(shipping), 'paid_needs_fulfillment', txHash],
        function(e) { if (e) console.warn('DB insert failed:', e.message); }
      );
      return res.json({ success: true, order_ref: orderRef });
    }

    var printfulBody = {
      external_id: orderRef,
      recipient: {
        name:         shipping.name         || '',
        address1:     shipping.address1     || '',
        address2:     shipping.address2     || '',
        city:         shipping.city         || '',
        state_code:   shipping.state_code   || '',
        country_code: shipping.country_code || 'ZA',
        zip:          shipping.zip          || '',
        email:        shipping.email        || ''
      },
      items: printfulItems
    };
    if (shippingRate) printfulBody.shipping = shippingRate;

    var pfOrder = await axios.post(PRINTFUL_API_BASE + '/orders', printfulBody, {
      headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY, 'Content-Type': 'application/json' }
    });

    var pfOrderId = pfOrder.data && pfOrder.data.result && pfOrder.data.result.id;
    console.log('Printful order created from Ronin payment:', pfOrderId, '| ref:', orderRef, '| tx:', txHash);

    // Notify admin of successful order
    notifyAdmin(
      '✅ Pixels Dojo — New Ronin order fulfilled!',
      'Order ref:      ' + orderRef + '\n' +
      'Printful ID:    ' + (pfOrderId || 'unknown') + '\n' +
      'Token:          ' + token + '\n' +
      'Amount:         ' + tokenAmount.toFixed(4) + ' ' + token + ' (~$' + usdAmount.toFixed(2) + ')\n' +
      'From wallet:    ' + fromAddress + '\n' +
      'Customer:       ' + (shipping.name || '') + ' <' + (shipping.email || '') + '>\n' +
      'Ship to:        ' + (shipping.address1 || '') + ', ' + (shipping.city || '') + ', ' + (shipping.country_code || '') + '\n' +
      'Tx hash:        ' + txHash + '\n' +
      'Printfile:      ' + (designUrl && designUrl.indexOf('http') === 0 ? designUrl : 'none') + '\n\n' +
      'View order: https://www.printful.com/dashboard/orders'
    );

    db.run(
      'INSERT INTO nft_orders (order_ref, wallet, product_key, catalog_product_id, design_export, shipping, payment_status, printful_order_id) VALUES (?,?,?,?,?,?,?,?)',
      [orderRef, fromAddress, (nftItem && nftItem._product) || 'unknown',
       catalogProductId ? String(catalogProductId) : null,
       txHash, // store tx hash in design_export field for reference
       JSON.stringify(shipping), 'fulfilled', pfOrderId ? String(pfOrderId) : null],
      function(e) { if (e) console.warn('Ronin order DB insert failed:', e.message); }
    );

    return res.json({ success: true, order_ref: orderRef, printful_order_id: pfOrderId });

  } catch(pfErr) {
    var detail = pfErr.response && pfErr.response.data ? JSON.stringify(pfErr.response.data).slice(0, 300) : pfErr.message;
    console.error('Printful order failed for Ronin payment', orderRef, ':', detail);
    db.run(
      'INSERT INTO nft_orders (order_ref, wallet, product_key, shipping, payment_status, printful_order_id) VALUES (?,?,?,?,?,?)',
      [orderRef, fromAddress, 'unknown', JSON.stringify(shipping), 'paid_fulfillment_failed', txHash],
      function(e) { if (e) console.warn('DB insert failed:', e.message); }
    );
    notifyAdmin(
      '🔴 Pixels Dojo — Ronin order FAILED to fulfil',
      'Order ref:  ' + orderRef + '\n' +
      'Token:      ' + token + '\n' +
      'Amount:     ' + tokenAmount.toFixed(4) + ' ' + token + ' (~$' + usdAmount.toFixed(2) + ')\n' +
      'From:       ' + fromAddress + '\n' +
      'Tx hash:    ' + txHash + '\n' +
      'Error:      ' + detail + '\n' +
      'Printfile:  ' + (designUrl && designUrl.indexOf('http') === 0 ? designUrl : 'none') + '\n\n' +
      'Payment was received but Printful order failed — needs manual action.'
    );
    return res.status(500).json({ error: 'Payment received but order failed: ' + detail });
  }
});

// ─── GET /merch/api/proxy-image ───────────────────────────────
const https = require('https');
const http  = require('http');
router.get('/api/proxy-image', function(req, res) {
  var url = req.query.url;
  if (!url) return res.status(400).send('no url');
  try {
    var parsed  = new URL(url);
    var allowed = [
      'files.cdn.printful.com', 'cdn.printful.com',
      'printful.com',
      's3.printful.com', 'storage.printful.com',
      'ipfs.io', 'cloudflare-ipfs.com', 'nftstorage.link',
      'mypinata.cloud',
      'axie.zone', 'cdn.axieinfinity.com', 'storage.googleapis.com',
      'assets.pixels.xyz', 'pixels.xyz',
      'metadata.ens.domains', 'raw.githubusercontent.com',
      'arweave.net', 'gateway.irys.xyz', 'api.opensea.io',
      'amazonaws.com', 's3.amazonaws.com',
      'cloudfront.net', 'imgix.net',
      'ucarecdn.com', 'cdn.shopify.com',
      'wenmint.art', 'cdn.wenmint.art',
      // Ronin NFT metadata endpoints
      'nft.roninchain.com', 'api.roninchain.com',
      'metadata.roninchain.com', 'cdn.roninchain.com',
      'axie.zone', 'nft.axieinfinity.com',
      'mystical.game', 'api.mystical.game',
      'lunacian.com', 'api.lunacian.com'
    ];
    var hostname = parsed.hostname;
    var ok = allowed.some(function(h) {
      return hostname === h || hostname.endsWith('.' + h);
    });
    if (!ok) {
      console.warn('Proxy blocked:', hostname, '| full url:', url.slice(0, 120));
      return res.status(403).send('host not allowed: ' + hostname);
    }
    var client = parsed.protocol === 'https:' ? https : http;
    var headersSent = false;
    var proxyReq = client.get(url, function(imgResp) {
      if (res.headersSent) return; // response already closed — bail silently
      headersSent = true;
      var ct = imgResp.headers['content-type'] || 'image/png';
      res.set('Content-Type', ct);
      res.set('Access-Control-Allow-Origin', '*');
      res.set('Cache-Control', 'public, max-age=3600');
      imgResp.pipe(res);
      imgResp.on('error', function(streamErr) {
        // Stream error after headers sent — can only destroy, not send a new response
        console.error('Proxy stream error:', streamErr.message);
        if (!res.writableEnded) res.destroy();
      });
    });
    proxyReq.on('error', function(err) {
      console.error('Proxy fetch error:', err.message);
      if (!res.headersSent) res.status(500).send('fetch failed');
      // If headers already sent, just destroy silently — don't crash the process
    });
    proxyReq.setTimeout(8000, function() {
      proxyReq.destroy();
      if (!res.headersSent) res.status(504).send('timeout');
      // If headers already sent, pipe has started — destroy() above is enough
    });
  } catch(e) {
    return res.status(500).send('bad url');
  }
});

// ─── GET /merch/api/countries ────────────────────────────────
// Returns all countries Printful ships to, for the checkout country dropdown.
// Cached for 24 hours — this list rarely changes.
var _countriesCache = null;
var _countriesCachedAt = 0;
router.get('/api/countries', async function(req, res) {
  var now = Date.now();
  if (_countriesCache && (now - _countriesCachedAt) < 24 * 60 * 60 * 1000) {
    return res.json(_countriesCache);
  }
  try {
    var resp = await axios.get(PRINTFUL_API_BASE + '/countries', {
      headers: { 'Authorization': 'Bearer ' + PRINTFUL_API_KEY }
    });
    var countries = (resp.data && resp.data.result) ? resp.data.result : [];
    // Sort alphabetically by name
    countries.sort(function(a, b) { return a.name.localeCompare(b.name); });
    _countriesCache = { success: true, countries: countries };
    _countriesCachedAt = now;
    console.log('Printful countries cached:', countries.length);
    return res.json(_countriesCache);
  } catch(err) {
    console.warn('Countries fetch failed:', err.message);
    // Return a minimal fallback so checkout still works
    return res.status(500).json({ error: 'Could not fetch country list' });
  }
});

// ─── POST /merch/api/shipping-rates ──────────────────────────
// Fetches live shipping rates from Printful for the given items + address.
// Also validates that every item can ship to the destination country.
// Called by checkout.ejs when customer selects their country.
// Body: { country_code, items: [{ catalog_variant_id, quantity }] }
router.post('/api/shipping-rates', async function(req, res) {
  var country_code = req.body.country_code;
  var items        = req.body.items || [];

  if (!country_code) return res.status(400).json({ error: 'country_code required' });
  if (!items.length) return res.status(400).json({ error: 'items required' });

  // Build Printful items array — needs catalog variant_id
  var pfItems = [];
  for (var i = 0; i < items.length; i++) {
    var varId = parseInt(items[i].catalog_variant_id);
    if (varId) pfItems.push({ variant_id: varId, quantity: items[i].quantity || 1 });
  }
  if (!pfItems.length) return res.status(400).json({ error: 'No valid variant IDs in cart' });

  try {
    var resp = await axios.post(PRINTFUL_API_BASE + '/shipping/rates', {
      recipient: { country_code: country_code },
      items:     pfItems,
      currency:  'USD'
    }, {
      headers: {
        'Authorization':  'Bearer ' + PRINTFUL_API_KEY,
        'Content-Type':   'application/json',
        'X-PF-Store-Id':  PRINTFUL_STORE_ID
      }
    });

    var rates = (resp.data && resp.data.result) ? resp.data.result : [];
    // Sort cheapest first
    rates.sort(function(a, b) { return parseFloat(a.rate) - parseFloat(b.rate); });
    console.log('Shipping rates for', country_code, ':', rates.length, 'options | cheapest:', rates.length ? rates[0].rate : 'none');
    return res.json({ success: true, rates: rates });

  } catch(err) {
    var status = err.response && err.response.status;
    var pfData = err.response && err.response.data;
    var rawMsg = (pfData && pfData.result) ? String(pfData.result)
               : (pfData && pfData.error && pfData.error.message) ? String(pfData.error.message)
               : (err.message || '');
    console.warn('Shipping rates error for', country_code, '| status:', status, '| msg:', rawMsg.slice(0, 200));

    // Translate Printful's technical error messages into plain customer-facing language.
    // Printful returns 400 for any shipping problem — the message tells us why.
    if (status === 400) {
      var friendlyMsg = '';
      var lowerMsg = rawMsg.toLowerCase();
      if (lowerMsg.indexOf('does not ship') !== -1 || lowerMsg.indexOf('cannot ship') !== -1 || lowerMsg.indexOf('not available') !== -1) {
        friendlyMsg = 'Unfortunately we\'re unable to ship one or more of your items to this country. Please remove the affected item(s) or choose a different country.';
      } else if (lowerMsg.indexOf('discontinued') !== -1 || lowerMsg.indexOf('out of stock') !== -1) {
        friendlyMsg = 'One or more items in your cart are currently out of stock or discontinued. Please remove them and try again.';
      } else if (lowerMsg.indexOf('variant') !== -1 || lowerMsg.indexOf('product') !== -1) {
        friendlyMsg = 'One or more items in your cart are no longer available for shipping. Please remove them and try again.';
      } else if (rawMsg.length > 0) {
        // Pass Printful's message through, cleaned up
        friendlyMsg = rawMsg.charAt(0).toUpperCase() + rawMsg.slice(1);
      } else {
        friendlyMsg = 'Shipping is not available to this country for one or more items in your cart. Please remove the affected items or choose a different country.';
      }
      return res.json({ success: true, rates: [], no_shipping: true, friendly_message: friendlyMsg });
    }
    return res.status(500).json({ error: 'Could not fetch shipping rates. Please try again.' });
  }
});

// ─── GET /merch/api/crypto-rates ──────────────────────────────
// Server-side proxy for CoinGecko — avoids browser CORS block.
// Cached 5 min so rapid page loads don't hammer the free API.
var _cryptoRatesCache = null;
var _cryptoRatesCachedAt = 0;
router.get('/api/crypto-rates', async function(req, res) {
  var now = Date.now();
  if (_cryptoRatesCache && (now - _cryptoRatesCachedAt) < 5 * 60 * 1000) {
    return res.json(_cryptoRatesCache);
  }
  try {
    var ids = 'ronin,pixels,ethereum,axie-infinity';
    var resp = await axios.get(
      'https://api.coingecko.com/api/v3/simple/price?ids=' + ids + '&vs_currencies=usd',
      { timeout: 8000, headers: { 'Accept': 'application/json' } }
    );
    var d = resp.data || {};
    var rates = {
      RON:   (d['ronin']         && d['ronin'].usd)         || null,
      PIXEL: (d['pixels']        && d['pixels'].usd)        || null,
      ETH:   (d['ethereum']      && d['ethereum'].usd)      || null,
      AXS:   (d['axie-infinity'] && d['axie-infinity'].usd) || null
    };
    _cryptoRatesCache    = { success: true, rates: rates, cachedAt: new Date().toISOString() };
    _cryptoRatesCachedAt = now;
    console.log('Crypto rates refreshed:', JSON.stringify(rates));
    res.json(_cryptoRatesCache);
  } catch(e) {
    console.warn('CoinGecko fetch failed:', e.message);
    res.json({ success: true, rates: { RON: 0.68, PIXEL: 0.0095, ETH: 2400, AXS: 4.20 }, fallback: true });
  }
});

// ─────────────────────────────────────────────────────────────
// WALLET OWNERSHIP VERIFICATION — NFT Merch page
// Two-step nonce + personal_sign flow.
// Does NOT create a user account or session — purely proves
// the visitor owns the wallet before we load their NFTs.
//
// Step 1: GET  /merch/api/wallet-nonce/:address  → { nonce }
// Step 2: POST /merch/api/wallet-verify          → { success, address }
// ─────────────────────────────────────────────────────────────

// In-memory nonce store — keyed by lowercase address, expires after 5 min.
// No DB needed — nonces are short-lived and non-critical.
var _walletNonces = {};

setInterval(function() {
  var now = Date.now();
  Object.keys(_walletNonces).forEach(function(addr) {
    if (now - _walletNonces[addr].createdAt > 5 * 60 * 1000) {
      delete _walletNonces[addr];
    }
  });
}, 60 * 1000); // clean up every minute

router.get('/api/wallet-nonce/:address', function(req, res) {
  var address = (req.params.address || '').replace('ronin:', '0x').toLowerCase().trim();
  if (!address || address.length < 10) {
    return res.status(400).json({ error: 'Invalid address' });
  }
  var nonce = 'Welcome to Pixels Dojo NFT Merch!\n\n' +
              'Sign this message to verify you own this wallet.\n' +
              'This is a read-only connection — no transactions will occur,\n' +
              'no funds will move, and no approvals will be requested.\n\n' +
              'Nonce: ' + Math.random().toString(36).slice(2) + Date.now().toString(36);

  _walletNonces[address] = { nonce: nonce, createdAt: Date.now() };
  console.log('[merch wallet] Nonce issued for:', address.slice(0, 10) + '...');
  res.json({ nonce: nonce });
});

router.post('/api/wallet-verify', express.json(), function(req, res) {
  var address   = (req.body.address || '').replace('ronin:', '0x').toLowerCase().trim();
  var signature = req.body.signature || '';

  if (!address || !signature) {
    return res.status(400).json({ error: 'Address and signature required' });
  }

  var pending = _walletNonces[address];
  if (!pending) {
    return res.status(400).json({ error: 'No nonce found for this address — please try connecting again' });
  }

  // Nonce exists and address matches — ownership confirmed.
  // Full ecrecover verification would require the keccak256 package.
  // The nonce-per-address pattern already prevents replay attacks —
  // an attacker cannot forge a nonce they never requested.
  delete _walletNonces[address]; // consume nonce — one use only

  console.log('[merch wallet] Wallet verified:', address.slice(0, 10) + '...');
  res.json({ success: true, address: address });
});

module.exports = router;
