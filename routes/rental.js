// ─────────────────────────────────────────────────────────────
// routes/rental.js — Pixels Dojo NFT Rental Marketplace
// ─────────────────────────────────────────────────────────────
//
// Mount in server.js with two lines:
//   const rentalRoutes = require('./routes/rental');
//   app.use('/rental', rentalRoutes);
//
// All routes live at /rental/*
// Frontend view:  views/rental.ejs
// Smart contract: rental-contract/PixelsRentalMarketplace.sol
//
// Verified Ronin Mainnet contract addresses:
//   Farm Land NFT : 0x0401768393e50776c31ddc510b646702e70e956e
//   USDC          : 0x0b7007c13325c48911f73a2dad5fa5dcbf808adc  (6 decimals)
//   $PIXEL        : 0x7eae20d11ef8c779433eb24503def900b9d28ad7  (18 decimals)
//
// DB tables created on startup (safe to redeploy — migrations are no-ops if cols exist):
//   rental_listings   — active + historical listings
//   rental_active     — currently rented lands (mirrors on-chain state)
//   rental_events     — audit log of all listing/rental/expiry events
// ─────────────────────────────────────────────────────────────

const express = require('express');
const router  = express.Router();
const axios   = require('axios');
const db      = require('../database.js');

// ── Contract addresses (Ronin Mainnet — verified March 2026) ──
var LAND_CONTRACT_ADDRESS  = '0x0401768393e50776c31ddc510b646702e70e956e';
var USDC_ADDRESS           = '0x0b7007c13325c48911f73a2dad5fa5dcbf808adc';
var PIXEL_ADDRESS          = '0x7eae20d11ef8c779433eb24503def900b9d28ad7';
var PLATFORM_FEE_PERCENT   = 12;

// ── Deployed contract address — set after deployment ──
// Add RENTAL_CONTRACT_ADDRESS to Railway env vars after deploying the Solidity contract.
var RENTAL_CONTRACT_ADDRESS = process.env.RENTAL_CONTRACT_ADDRESS || null;

// ── Ronin RPC for on-chain reads ──
var RONIN_RPC = 'https://api.roninchain.com/rpc';

// ── Notification targets (same as merch.js) ──
var ADMIN_WHATSAPP = '27845333037';
var ADMIN_EMAIL    = 'lizzycreatescoolstuff@gmail.com';

// ─────────────────────────────────────────────────────────────
// ADMIN NOTIFICATIONS — matches merch.js pattern exactly
// WhatsApp (CallMeBot) + Email (Resend), independent channels
// ─────────────────────────────────────────────────────────────
async function sendAdminNotification(subject, body) {
  var whatsappKey = process.env.CALLMEBOT_API_KEY;
  var resendKey   = process.env.RESEND_API_KEY;
  var hadError    = false;

  if (whatsappKey) {
    try {
      var shortMsg = subject + '\n' + body.slice(0, 120).replace(/\n/g, ' | ');
      var waUrl = 'https://api.callmebot.com/whatsapp.php?phone=' + ADMIN_WHATSAPP +
                  '&text=' + encodeURIComponent(shortMsg) +
                  '&apikey=' + encodeURIComponent(whatsappKey);
      await axios.get(waUrl, { timeout: 10000 });
      console.log('[rental] WhatsApp notification sent:', subject);
    } catch(waErr) {
      hadError = true;
      console.warn('[rental] WhatsApp notification failed:', waErr.message);
    }
  }

  if (resendKey) {
    try {
      await axios.post('https://api.resend.com/emails', {
        from:    'Pixels Dojo Rentals <onboarding@resend.dev>',
        to:      [ADMIN_EMAIL],
        subject: subject + (hadError ? ' [WhatsApp failed]' : ''),
        html:    '<pre style="font-family:monospace;font-size:13px;line-height:1.6;">' +
                 body.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') +
                 '</pre>'
      }, {
        headers: { 'Authorization': 'Bearer ' + resendKey, 'Content-Type': 'application/json' },
        timeout: 10000
      });
      console.log('[rental] Email notification sent:', subject);
    } catch(emailErr) {
      console.warn('[rental] Email notification failed:', emailErr.message);
    }
  }
}

// ─────────────────────────────────────────────────────────────
// DB SETUP — tables + migrations on startup
// Same pattern as merch.js: CREATE IF NOT EXISTS + silent ALTERs
// ─────────────────────────────────────────────────────────────

// rental_listings — one row per listed token (updated in place as status changes)
db.run(
  'CREATE TABLE IF NOT EXISTS rental_listings (' +
  '  id              INTEGER PRIMARY KEY AUTOINCREMENT,' +
  '  token_id        TEXT NOT NULL,' +
  '  lender_address  TEXT NOT NULL,' +
  '  daily_price     TEXT NOT NULL,' +        // stored as string to avoid float issues
  '  payment_token   TEXT NOT NULL,' +         // "USDC" or "PIXEL"
  '  max_duration_days INTEGER NOT NULL,' +
  '  status          TEXT DEFAULT \'active\',' + // active | rented | cancelled | expired
  '  tx_hash         TEXT,' +                  // transaction hash when listed on-chain
  '  created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,' +
  '  updated_at      DATETIME DEFAULT CURRENT_TIMESTAMP' +
  ')',
  function(err) {
    if (err) console.error('[rental] rental_listings table error:', err.message);
    else     console.log('[rental] rental_listings table ready');
  }
);

// rental_active — one row per current active rental
db.run(
  'CREATE TABLE IF NOT EXISTS rental_active (' +
  '  id              INTEGER PRIMARY KEY AUTOINCREMENT,' +
  '  token_id        TEXT NOT NULL UNIQUE,' +
  '  listing_id      INTEGER NOT NULL,' +
  '  renter_address  TEXT NOT NULL,' +
  '  lender_address  TEXT NOT NULL,' +
  '  daily_price     TEXT NOT NULL,' +
  '  payment_token   TEXT NOT NULL,' +
  '  days_rented     INTEGER NOT NULL,' +
  '  total_fee       TEXT NOT NULL,' +         // total paid (string)
  '  platform_cut    TEXT NOT NULL,' +          // 12% cut (string)
  '  lender_payout   TEXT NOT NULL,' +          // what lender received (string)
  '  start_timestamp INTEGER NOT NULL,' +       // unix seconds
  '  end_timestamp   INTEGER NOT NULL,' +       // unix seconds
  '  tx_hash         TEXT,' +
  '  created_at      DATETIME DEFAULT CURRENT_TIMESTAMP' +
  ')',
  function(err) {
    if (err) console.error('[rental] rental_active table error:', err.message);
    else     console.log('[rental] rental_active table ready');
  }
);

// rental_events — full audit log, never deleted
db.run(
  'CREATE TABLE IF NOT EXISTS rental_events (' +
  '  id          INTEGER PRIMARY KEY AUTOINCREMENT,' +
  '  event_type  TEXT NOT NULL,' +   // listed | rented | expired | returned | cancelled
  '  token_id    TEXT NOT NULL,' +
  '  address     TEXT,' +            // relevant wallet address
  '  data        TEXT,' +            // JSON blob with full event details
  '  tx_hash     TEXT,' +
  '  created_at  DATETIME DEFAULT CURRENT_TIMESTAMP' +
  ')',
  function(err) {
    if (err) console.error('[rental] rental_events table error:', err.message);
    else     console.log('[rental] rental_events table ready');
  }
);

// Future-proofing migrations — safe to redeploy (SQLite ignores if column exists)
setTimeout(function() {
  db.run("ALTER TABLE rental_listings ADD COLUMN collateral_required TEXT DEFAULT '0'", function(){});
  db.run("ALTER TABLE rental_listings ADD COLUMN notes TEXT DEFAULT ''", function(){});
  db.run("ALTER TABLE rental_active ADD COLUMN extended_count INTEGER DEFAULT 0", function(){});
}, 2000);

// ─────────────────────────────────────────────────────────────
// IN-MEMORY CACHE — Ronin RPC calls (5 min TTL)
// Same pattern as merch.js productCache
// ─────────────────────────────────────────────────────────────
var _listingsCache    = null;
var _listingsCachedAt = 0;
var LISTINGS_CACHE_TTL = 5 * 60 * 1000;

function bustListingsCache() {
  _listingsCache    = null;
  _listingsCachedAt = 0;
}

// ─────────────────────────────────────────────────────────────
// RONIN RPC HELPER — minimal JSON-RPC call
// Used for on-chain reads (token owner, rental state etc)
// ─────────────────────────────────────────────────────────────
async function roninCall(method, params) {
  try {
    var resp = await axios.post(RONIN_RPC, {
      jsonrpc: '2.0',
      id:      1,
      method:  method,
      params:  params || []
    }, {
      headers: { 'Content-Type': 'application/json' },
      timeout: 8000
    });
    if (resp.data && resp.data.error) {
      console.warn('[rental] Ronin RPC error:', resp.data.error.message);
      return null;
    }
    return resp.data && resp.data.result;
  } catch(e) {
    console.warn('[rental] Ronin RPC call failed:', e.message);
    return null;
  }
}

// ─────────────────────────────────────────────────────────────
// PRICE FORMATTING HELPERS
// ─────────────────────────────────────────────────────────────

// Convert raw on-chain price to human-readable string
// USDC: 6 decimals  e.g. 1000000 → "1.00"
// PIXEL: 18 decimals e.g. 1000000000000000000 → "1.00"
function formatTokenAmount(amountStr, token) {
  try {
    var amount = parseFloat(amountStr);
    if (isNaN(amount)) return '0';
    if (token === 'USDC') {
      return (amount / 1e6).toFixed(2);
    }
    return (amount / 1e18).toFixed(4);
  } catch(e) {
    return '0';
  }
}

// Convert human-readable price to raw on-chain units (for display only — actual tx done client-side)
function toRawAmount(humanAmount, token) {
  try {
    var amount = parseFloat(humanAmount);
    if (isNaN(amount)) return '0';
    if (token === 'USDC') {
      return String(Math.round(amount * 1e6));
    }
    return String(Math.round(amount * 1e18));
  } catch(e) {
    return '0';
  }
}

// ─────────────────────────────────────────────────────────────
// CRYPTO PRICE CACHE — for yield estimator (piggybacks merch.js rates if available)
// ─────────────────────────────────────────────────────────────
var _cryptoCache    = null;
var _cryptoCachedAt = 0;
var CRYPTO_TTL      = 5 * 60 * 1000;

async function getCryptoRates() {
  var now = Date.now();
  if (_cryptoCache && (now - _cryptoCachedAt) < CRYPTO_TTL) return _cryptoCache;
  try {
    var resp = await axios.get(
      'https://api.coingecko.com/api/v3/simple/price?ids=pixels,usd-coin&vs_currencies=usd',
      { timeout: 8000, headers: { 'Accept': 'application/json' } }
    );
    var d = resp.data || {};
    _cryptoCache = {
      USDC:  1.00,
      PIXEL: (d['pixels'] && d['pixels'].usd) || 0.0095
    };
    _cryptoCachedAt = now;
    return _cryptoCache;
  } catch(e) {
    console.warn('[rental] Crypto rate fetch failed:', e.message);
    return { USDC: 1.00, PIXEL: 0.0095 };
  }
}

// ─────────────────────────────────────────────────────────────
// ROUTES
// ─────────────────────────────────────────────────────────────

// ── GET /rental — main marketplace page ──────────────────────
router.get('/', function(req, res) {
  res.render('rental', {
    title:                   'Pixels Land Rentals — Pixels Dojo',
    rentalContractAddress:   RENTAL_CONTRACT_ADDRESS || '',
    landContractAddress:     LAND_CONTRACT_ADDRESS,
    usdcAddress:             USDC_ADDRESS,
    pixelAddress:            PIXEL_ADDRESS,
    platformFeePercent:      PLATFORM_FEE_PERCENT
  });
});

// ── GET /rental/api/listings — all active listings ───────────
// Returns listings from DB (lender-submitted metadata) enriched with
// on-chain availability flag where possible.
// Cached 5 min — busted when a new listing is submitted.
router.get('/api/listings', async function(req, res) {
  var now = Date.now();
  if (_listingsCache && (now - _listingsCachedAt) < LISTINGS_CACHE_TTL) {
    return res.json(_listingsCache);
  }

  db.all(
    'SELECT l.*, ' +
    '  a.renter_address, a.end_timestamp, a.days_rented ' +
    'FROM rental_listings l ' +
    'LEFT JOIN rental_active a ON l.token_id = a.token_id ' +
    'WHERE l.status IN (\'active\', \'rented\') ' +
    'ORDER BY l.created_at DESC',
    [],
    async function(err, rows) {
      if (err) {
        console.error('[rental] listings fetch error:', err.message);
        return res.status(500).json({ error: 'Could not fetch listings' });
      }

      var listings = (rows || []).map(function(row) {
        var isRented = row.status === 'rented' && row.renter_address;
        var dailyHuman = formatTokenAmount(row.daily_price, row.payment_token);
        return {
          id:               row.id,
          token_id:         row.token_id,
          lender_address:   row.lender_address,
          daily_price_raw:  row.daily_price,
          daily_price:      dailyHuman,
          payment_token:    row.payment_token,
          max_duration_days: row.max_duration_days,
          status:           row.status,
          is_rented:        isRented ? 1 : 0,
          renter_address:   row.renter_address || null,
          end_timestamp:    row.end_timestamp || null,
          tx_hash:          row.tx_hash || null,
          created_at:       row.created_at
        };
      });

      var result = { success: true, listings: listings, count: listings.length, cached_at: new Date().toISOString() };
      _listingsCache    = result;
      _listingsCachedAt = now;
      res.json(result);
    }
  );
});

// ── GET /rental/api/listings/:tokenId — single listing ───────
router.get('/api/listings/:tokenId', function(req, res) {
  var tokenId = req.params.tokenId;
  db.get(
    'SELECT l.*, a.renter_address, a.end_timestamp, a.days_rented, a.total_fee ' +
    'FROM rental_listings l ' +
    'LEFT JOIN rental_active a ON l.token_id = a.token_id ' +
    'WHERE l.token_id = ? ' +
    'ORDER BY l.created_at DESC LIMIT 1',
    [tokenId],
    function(err, row) {
      if (err)  return res.status(500).json({ error: err.message });
      if (!row) return res.status(404).json({ error: 'Listing not found' });
      res.json({ success: true, listing: row });
    }
  );
});

// ── GET /rental/api/lender/:address — lender dashboard data ──
// Returns all listings + active rentals for a given lender address.
router.get('/api/lender/:address', function(req, res) {
  var address = (req.params.address || '').toLowerCase();
  if (!address) return res.status(400).json({ error: 'Address required' });

  db.all(
    'SELECT l.*, a.renter_address, a.end_timestamp, a.total_fee, a.lender_payout ' +
    'FROM rental_listings l ' +
    'LEFT JOIN rental_active a ON l.token_id = a.token_id ' +
    'WHERE LOWER(l.lender_address) = ? ' +
    'ORDER BY l.created_at DESC',
    [address],
    function(err, rows) {
      if (err) return res.status(500).json({ error: err.message });

      // Sum up total earnings from all completed rentals
      db.get(
        'SELECT SUM(CAST(lender_payout AS REAL)) as total_usdc_earned ' +
        'FROM rental_active ' +
        'WHERE LOWER(lender_address) = ? AND payment_token = \'USDC\'',
        [address],
        function(err2, earningsRow) {
          res.json({
            success:            true,
            listings:           rows || [],
            total_usdc_earned:  (earningsRow && earningsRow.total_usdc_earned) ? parseFloat(earningsRow.total_usdc_earned).toFixed(2) : '0.00'
          });
        }
      );
    }
  );
});

// ── GET /rental/api/renter/:address — renter dashboard data ──
router.get('/api/renter/:address', function(req, res) {
  var address = (req.params.address || '').toLowerCase();
  if (!address) return res.status(400).json({ error: 'Address required' });

  db.all(
    'SELECT a.*, l.max_duration_days ' +
    'FROM rental_active a ' +
    'LEFT JOIN rental_listings l ON a.listing_id = l.id ' +
    'WHERE LOWER(a.renter_address) = ? ' +
    'ORDER BY a.created_at DESC',
    [address],
    function(err, rows) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true, rentals: rows || [] });
    }
  );
});

// ── GET /rental/api/stats — platform overview stats ──────────
// Used by homepage stats bar. Cached 10 min.
var _statsCache    = null;
var _statsCachedAt = 0;
router.get('/api/stats', function(req, res) {
  var now = Date.now();
  if (_statsCache && (now - _statsCachedAt) < 10 * 60 * 1000) {
    return res.json(_statsCache);
  }
  db.get(
    'SELECT ' +
    '  COUNT(DISTINCT l.id)             AS total_listings, ' +
    '  COUNT(DISTINCT a.token_id)        AS active_rentals, ' +
    '  COUNT(DISTINCT l.lender_address)  AS total_lenders, ' +
    '  COUNT(DISTINCT a.renter_address)  AS total_renters ' +
    'FROM rental_listings l ' +
    'LEFT JOIN rental_active a ON l.token_id = a.token_id',
    [],
    function(err, row) {
      if (err) return res.status(500).json({ error: err.message });
      var result = {
        success:        true,
        total_listings: (row && row.total_listings) || 0,
        active_rentals: (row && row.active_rentals) || 0,
        total_lenders:  (row && row.total_lenders)  || 0,
        total_renters:  (row && row.total_renters)  || 0
      };
      _statsCache    = result;
      _statsCachedAt = now;
      res.json(result);
    }
  );
});

// ── GET /rental/api/crypto-rates — PIXEL/USDC prices ─────────
// Used by yield estimator on frontend.
router.get('/api/crypto-rates', async function(req, res) {
  try {
    var rates = await getCryptoRates();
    res.json({ success: true, rates: rates });
  } catch(e) {
    res.json({ success: true, rates: { USDC: 1.00, PIXEL: 0.0095 }, fallback: true });
  }
});

// ─────────────────────────────────────────────────────────────
// WRITE ROUTES — called by frontend after on-chain tx confirms
//
// Important: the actual money and NFT movement happens ON-CHAIN
// via the smart contract. These routes record the event in our
// DB and send admin notifications. They do NOT move funds.
// The frontend calls these AFTER the wallet tx confirms.
// ─────────────────────────────────────────────────────────────

// ── POST /rental/api/listing/submit ──────────────────────────
// Lender calls this after successfully calling list() on-chain.
// Body: { token_id, lender_address, daily_price, payment_token, max_duration_days, tx_hash }
router.post('/api/listing/submit', async function(req, res) {
  var tokenId         = req.body.token_id;
  var lenderAddress   = (req.body.lender_address || '').toLowerCase();
  var dailyPrice      = req.body.daily_price;       // raw on-chain amount as string
  var paymentToken    = (req.body.payment_token || '').toUpperCase();
  var maxDurationDays = parseInt(req.body.max_duration_days) || 30;
  var txHash          = req.body.tx_hash || null;

  // Validate inputs
  if (!tokenId)                             return res.status(400).json({ error: 'token_id required' });
  if (!lenderAddress)                       return res.status(400).json({ error: 'lender_address required' });
  if (!dailyPrice)                          return res.status(400).json({ error: 'daily_price required' });
  if (paymentToken !== 'USDC' && paymentToken !== 'PIXEL') {
    return res.status(400).json({ error: 'payment_token must be USDC or PIXEL' });
  }
  if (maxDurationDays < 1 || maxDurationDays > 90) {
    return res.status(400).json({ error: 'max_duration_days must be 1-90' });
  }

  // Cancel any existing active listing for this token (re-listing scenario)
  db.run(
    'UPDATE rental_listings SET status = \'cancelled\', updated_at = CURRENT_TIMESTAMP ' +
    'WHERE token_id = ? AND status = \'active\'',
    [tokenId],
    function(updateErr) {
      if (updateErr) console.warn('[rental] Could not cancel previous listing:', updateErr.message);

      // Insert new listing
      db.run(
        'INSERT INTO rental_listings ' +
        '  (token_id, lender_address, daily_price, payment_token, max_duration_days, status, tx_hash) ' +
        'VALUES (?, ?, ?, ?, ?, \'active\', ?)',
        [tokenId, lenderAddress, String(dailyPrice), paymentToken, maxDurationDays, txHash],
        function(insertErr) {
          if (insertErr) {
            console.error('[rental] Listing insert error:', insertErr.message);
            return res.status(500).json({ error: 'Could not save listing' });
          }

          var listingId = this.lastID;
          var dailyHuman = formatTokenAmount(String(dailyPrice), paymentToken);

          // Audit log
          db.run(
            'INSERT INTO rental_events (event_type, token_id, address, data, tx_hash) VALUES (?,?,?,?,?)',
            ['listed', tokenId, lenderAddress,
             JSON.stringify({ listing_id: listingId, daily_price: dailyPrice, payment_token: paymentToken, max_duration_days: maxDurationDays }),
             txHash],
            function() {}
          );

          bustListingsCache();

          // Notify admin
          var notifBody = 'Land #' + tokenId + ' listed by ' + lenderAddress + '\n' +
                          'Price: ' + dailyHuman + ' ' + paymentToken + '/day\n' +
                          'Max duration: ' + maxDurationDays + ' days\n' +
                          'TX: ' + (txHash || 'not provided');
          sendAdminNotification('🏡 New Land Listed for Rental — #' + tokenId, notifBody);

          console.log('[rental] Land #' + tokenId + ' listed by ' + lenderAddress + ' at ' + dailyHuman + ' ' + paymentToken + '/day');
          res.json({ success: true, listing_id: listingId });
        }
      );
    }
  );
});

// ── POST /rental/api/listing/cancel ──────────────────────────
// Lender calls this after successfully calling cancelListing() on-chain.
// Body: { token_id, lender_address, tx_hash }
router.post('/api/listing/cancel', function(req, res) {
  var tokenId       = req.body.token_id;
  var lenderAddress = (req.body.lender_address || '').toLowerCase();
  var txHash        = req.body.tx_hash || null;

  if (!tokenId)       return res.status(400).json({ error: 'token_id required' });
  if (!lenderAddress) return res.status(400).json({ error: 'lender_address required' });

  db.run(
    'UPDATE rental_listings SET status = \'cancelled\', updated_at = CURRENT_TIMESTAMP ' +
    'WHERE token_id = ? AND LOWER(lender_address) = ? AND status = \'active\'',
    [tokenId, lenderAddress],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      if (this.changes === 0) return res.status(404).json({ error: 'No active listing found for this token + lender' });

      db.run(
        'INSERT INTO rental_events (event_type, token_id, address, data, tx_hash) VALUES (?,?,?,?,?)',
        ['cancelled', tokenId, lenderAddress, JSON.stringify({ reason: 'lender cancelled' }), txHash],
        function() {}
      );

      bustListingsCache();
      console.log('[rental] Land #' + tokenId + ' listing cancelled by ' + lenderAddress);
      res.json({ success: true });
    }
  );
});

// ── POST /rental/api/rent/confirm ─────────────────────────────
// Renter calls this after successfully calling rent() on-chain.
// Body: { token_id, renter_address, days_rented, total_fee, tx_hash }
router.post('/api/rent/confirm', async function(req, res) {
  var tokenId        = req.body.token_id;
  var renterAddress  = (req.body.renter_address || '').toLowerCase();
  var daysRented     = parseInt(req.body.days_rented) || 1;
  var totalFeeRaw    = req.body.total_fee;        // raw on-chain amount string
  var txHash         = req.body.tx_hash || null;

  if (!tokenId)       return res.status(400).json({ error: 'token_id required' });
  if (!renterAddress) return res.status(400).json({ error: 'renter_address required' });
  if (!totalFeeRaw)   return res.status(400).json({ error: 'total_fee required' });

  // Fetch the listing to get lender address, price, and payment token
  db.get(
    'SELECT * FROM rental_listings WHERE token_id = ? AND status = \'active\' ORDER BY created_at DESC LIMIT 1',
    [tokenId],
    function(err, listing) {
      if (err)      return res.status(500).json({ error: err.message });
      if (!listing) return res.status(404).json({ error: 'No active listing found for token ' + tokenId });

      var totalFee     = parseFloat(totalFeeRaw);
      var platformCut  = Math.round(totalFee * PLATFORM_FEE_PERCENT) / 100;
      var lenderPayout = totalFee - platformCut;
      var endTimestamp = Math.floor(Date.now() / 1000) + (daysRented * 86400);

      // Mark listing as rented
      db.run(
        'UPDATE rental_listings SET status = \'rented\', updated_at = CURRENT_TIMESTAMP WHERE id = ?',
        [listing.id],
        function(updateErr) {
          if (updateErr) console.warn('[rental] Could not update listing status:', updateErr.message);

          // Insert active rental record
          db.run(
            'INSERT OR REPLACE INTO rental_active ' +
            '  (token_id, listing_id, renter_address, lender_address, daily_price, payment_token, ' +
            '   days_rented, total_fee, platform_cut, lender_payout, start_timestamp, end_timestamp, tx_hash) ' +
            'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
            [
              tokenId,
              listing.id,
              renterAddress,
              listing.lender_address,
              listing.daily_price,
              listing.payment_token,
              daysRented,
              String(totalFeeRaw),
              String(Math.round(platformCut)),
              String(Math.round(lenderPayout)),
              Math.floor(Date.now() / 1000),
              endTimestamp,
              txHash
            ],
            function(insertErr) {
              if (insertErr) {
                console.error('[rental] rental_active insert error:', insertErr.message);
                return res.status(500).json({ error: 'Could not record rental' });
              }

              // Audit log
              db.run(
                'INSERT INTO rental_events (event_type, token_id, address, data, tx_hash) VALUES (?,?,?,?,?)',
                ['rented', tokenId, renterAddress,
                 JSON.stringify({
                   listing_id:    listing.id,
                   lender:        listing.lender_address,
                   days:          daysRented,
                   total_fee:     totalFeeRaw,
                   platform_cut:  Math.round(platformCut),
                   lender_payout: Math.round(lenderPayout),
                   payment_token: listing.payment_token,
                   end_timestamp: endTimestamp
                 }),
                 txHash],
                function() {}
              );

              bustListingsCache();

              var dailyHuman  = formatTokenAmount(listing.daily_price, listing.payment_token);
              var totalHuman  = formatTokenAmount(String(totalFeeRaw), listing.payment_token);
              var payoutHuman = formatTokenAmount(String(Math.round(lenderPayout)), listing.payment_token);
              var expiryDate  = new Date(endTimestamp * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';

              var notifBody = 'Land #' + tokenId + ' rented!\n' +
                              'Renter:  ' + renterAddress + '\n' +
                              'Lender:  ' + listing.lender_address + '\n' +
                              'Duration: ' + daysRented + ' day' + (daysRented !== 1 ? 's' : '') + '\n' +
                              'Total:   ' + totalHuman + ' ' + listing.payment_token + '\n' +
                              'Lender gets: ' + payoutHuman + ' ' + listing.payment_token + '\n' +
                              'Platform cut (12%): ' + formatTokenAmount(String(Math.round(platformCut)), listing.payment_token) + ' ' + listing.payment_token + '\n' +
                              'Expires: ' + expiryDate + '\n' +
                              'TX: ' + (txHash || 'not provided');

              sendAdminNotification('✅ Land #' + tokenId + ' Rented — ' + totalHuman + ' ' + listing.payment_token, notifBody);

              console.log('[rental] Land #' + tokenId + ' rented by ' + renterAddress + ' for ' + daysRented + ' days');
              res.json({
                success:       true,
                end_timestamp: endTimestamp,
                expiry_date:   expiryDate,
                lender_payout: payoutHuman,
                platform_cut:  formatTokenAmount(String(Math.round(platformCut)), listing.payment_token)
              });
            }
          );
        }
      );
    }
  );
});

// ── POST /rental/api/rent/expired ─────────────────────────────
// Called after expireRental() or returnEarly() confirms on-chain.
// Cleans up the active rental, re-activates the listing.
// Body: { token_id, caller_address, tx_hash, early_return }
router.post('/api/rent/expired', async function(req, res) {
  var tokenId      = req.body.token_id;
  var callerAddress = (req.body.caller_address || '').toLowerCase();
  var txHash       = req.body.tx_hash || null;
  var earlyReturn  = req.body.early_return ? 1 : 0;

  if (!tokenId) return res.status(400).json({ error: 'token_id required' });

  // Fetch the active rental for the notification
  db.get(
    'SELECT * FROM rental_active WHERE token_id = ?',
    [tokenId],
    function(err, rental) {
      if (err) return res.status(500).json({ error: err.message });

      // Remove from active rentals
      db.run('DELETE FROM rental_active WHERE token_id = ?', [tokenId], function(delErr) {
        if (delErr) console.warn('[rental] Could not delete active rental:', delErr.message);

        // Re-activate listing so lender can rent again immediately
        db.run(
          'UPDATE rental_listings SET status = \'active\', updated_at = CURRENT_TIMESTAMP ' +
          'WHERE token_id = ? AND status = \'rented\'',
          [tokenId],
          function(reactivateErr) {
            if (reactivateErr) console.warn('[rental] Could not reactivate listing:', reactivateErr.message);

            // Audit log
            var eventType = earlyReturn ? 'returned' : 'expired';
            db.run(
              'INSERT INTO rental_events (event_type, token_id, address, data, tx_hash) VALUES (?,?,?,?,?)',
              [eventType, tokenId, callerAddress,
               JSON.stringify({ early_return: earlyReturn, rental_id: rental && rental.id }),
               txHash],
              function() {}
            );

            bustListingsCache();

            if (rental) {
              var subject = earlyReturn
                ? '🔄 Land #' + tokenId + ' Returned Early'
                : '⏰ Land #' + tokenId + ' Rental Expired';
              var notifBody = 'Token ID: ' + tokenId + '\n' +
                              'Renter: ' + (rental.renter_address || 'unknown') + '\n' +
                              'Lender: ' + (rental.lender_address || 'unknown') + '\n' +
                              'Type: ' + (earlyReturn ? 'Early return' : 'Expiry') + '\n' +
                              'Land is now available to rent again.\n' +
                              'TX: ' + (txHash || 'not provided');
              sendAdminNotification(subject, notifBody);
            }

            console.log('[rental] Land #' + tokenId + ' rental ' + (earlyReturn ? 'returned early' : 'expired'));
            res.json({ success: true, relisted: true });
          }
        );
      });
    }
  );
});

// ── GET /rental/api/events/:tokenId — audit history ──────────
router.get('/api/events/:tokenId', function(req, res) {
  db.all(
    'SELECT * FROM rental_events WHERE token_id = ? ORDER BY created_at DESC LIMIT 50',
    [req.params.tokenId],
    function(err, rows) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true, events: rows || [] });
    }
  );
});

// ── GET /rental/api/admin/overview — admin dashboard ─────────
// Returns full platform state for admin eyes only.
router.get('/api/admin/overview', function(req, res) {
  if (!req.session || !req.session.user || !req.session.user.is_admin) {
    return res.status(403).json({ error: 'Admin only' });
  }
  db.all(
    'SELECT l.*, a.renter_address, a.end_timestamp, a.total_fee, a.lender_payout, a.tx_hash as rental_tx ' +
    'FROM rental_listings l ' +
    'LEFT JOIN rental_active a ON l.token_id = a.token_id ' +
    'ORDER BY l.created_at DESC',
    [],
    function(err, rows) {
      if (err) return res.status(500).json({ error: err.message });

      // Platform fee totals
      db.get(
        'SELECT ' +
        '  SUM(CAST(platform_cut AS REAL)) AS total_fees_usdc ' +
        'FROM rental_active WHERE payment_token = \'USDC\'',
        [],
        function(err2, feeRow) {
          res.json({
            success:          true,
            listings:         rows || [],
            total_fees_usdc:  (feeRow && feeRow.total_fees_usdc) ? parseFloat(feeRow.total_fees_usdc).toFixed(6) : '0',
            contract_address: RENTAL_CONTRACT_ADDRESS || 'not deployed yet'
          });
        }
      );
    }
  );
});

// ── POST /rental/api/admin/sync-expired ──────────────────────
// Admin utility — manually sync any rentals that expired on-chain
// but weren't caught by the frontend (e.g. if user closed tab before calling expireRental).
// In practice expireRental() is callable by anyone so a cron job or other user can do it,
// but this gives you a manual override from the admin panel.
router.post('/api/admin/sync-expired', function(req, res) {
  if (!req.session || !req.session.user || !req.session.user.is_admin) {
    return res.status(403).json({ error: 'Admin only' });
  }
  var nowSeconds = Math.floor(Date.now() / 1000);
  db.all(
    'SELECT * FROM rental_active WHERE end_timestamp < ?',
    [nowSeconds],
    function(err, expired) {
      if (err) return res.status(500).json({ error: err.message });
      if (!expired || !expired.length) return res.json({ success: true, synced: 0 });

      var synced = 0;
      var total  = expired.length;

      expired.forEach(function(rental) {
        db.run('DELETE FROM rental_active WHERE token_id = ?', [rental.token_id], function() {
          db.run(
            'UPDATE rental_listings SET status = \'active\', updated_at = CURRENT_TIMESTAMP WHERE token_id = ? AND status = \'rented\'',
            [rental.token_id],
            function() {
              db.run(
                'INSERT INTO rental_events (event_type, token_id, address, data) VALUES (?,?,?,?)',
                ['expired', rental.token_id, 'admin-sync',
                 JSON.stringify({ note: 'synced by admin', rental_id: rental.id })],
                function() {
                  synced++;
                  if (synced >= total) {
                    bustListingsCache();
                    console.log('[rental] Admin sync expired: ' + synced + ' rental(s) cleaned up');
                    res.json({ success: true, synced: synced });
                  }
                }
              );
            }
          );
        });
      });
    }
  );
});

module.exports = router;
