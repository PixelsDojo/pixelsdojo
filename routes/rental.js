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
//   Farm Land NFT : 0xf083289535052e8449d69e6dc41c0ae064d8e3f6
//   Pets NFT      : 0xb806028b6ebc35926442770a8a8a7aeab6e2ce5c
//   USDC          : 0x0b7007c13325c48911f73a2dad5fa5dcbf808adc  (6 decimals)
//   $PIXEL        : 0x7eae20d11ef8c779433eb24503def900b9d28ad7  (18 decimals)
//
// DB tables created on startup (safe to redeploy — migrations are no-ops if cols exist):
//   rental_listings         — active + historical listings
//   rental_active           — currently rented lands (mirrors on-chain state)
//   rental_events           — audit log of all listing/rental/expiry events
//   rental_nft_whitelist    — admin-managed list of rentable NFT contracts
// ─────────────────────────────────────────────────────────────

const express = require('express');
const router  = express.Router();
const axios   = require('axios');
const db      = require('../database.js');

// ── Contract addresses (Ronin Mainnet — verified March 2026) ──
var LAND_CONTRACT_ADDRESS  = '0xf083289535052e8449d69e6dc41c0ae064d8e3f6';
var PETS_CONTRACT_ADDRESS  = '0xb806028b6ebc35926442770a8a8a7aeab6e2ce5c';
var USDC_ADDRESS           = '0x0b7007c13325c48911f73a2dad5fa5dcbf808adc';
var PIXEL_ADDRESS          = '0x7eae20d11ef8c779433eb24503def900b9d28ad7';
var PLATFORM_FEE_PERCENT   = 12;

// ── Deployed contract address — set after deployment ──
var RENTAL_CONTRACT_ADDRESS = process.env.RENTAL_CONTRACT_ADDRESS || null;

// ── Dojo delegation hot wallet — lenders delegate TO this address on delegate.xyz ──
// Set DOJO_DELEGATE_WALLET in Railway env vars when you have a dedicated hot wallet.
// Until then, leave it unset and the frontend will show a placeholder prompt.
var DOJO_DELEGATE_WALLET = process.env.DOJO_DELEGATE_WALLET || '';

// ── Ronin RPC for on-chain reads ──
var RONIN_RPC = 'https://api.roninchain.com/rpc';

// ── Notification targets (same as merch.js) ──
var ADMIN_WHATSAPP = '27845333037';
var ADMIN_EMAIL    = 'lizzycreatescoolstuff@gmail.com';

// ─────────────────────────────────────────────────────────────
// SPAM / SCAM NFT FILTER
// Applied to all Moralis results before returning to the frontend.
// Keep in sync with merch.js SCAM_NFT_KEYWORDS / SCAM_NFT_EXACT.
// Rental filter is LESS aggressive than merch — we DO want land keywords
// because Farm Lands are rentable. We only block confirmed spam.
// ─────────────────────────────────────────────────────────────

// Exact name matches (lowercase) — confirmed scam bots
var RENTAL_SCAM_EXACT = [
  'ai.veronica', 'ai veronica', 'ai_veronica',
  'ai.sophia', 'ai.luna', 'ai.nova', 'ai.aria',
  'ai.bella', 'ai.jade', 'ai.mia', 'ai.zoe', 'ai.emma'
];

// Substring matches (lowercase) — phishing / spam keywords
var RENTAL_SCAM_KEYWORDS = [
  'ronin distribution', 'ronin rewards', 'ronin gift', 'roningift',
  'rondrops', 'rondrop', 'claim reward', 'claim your', 'free reward',
  'airdrop reward', 'visit our', 'www.', '.com reward', '$ron reward',
  'you have been selected', 'congratulations',
  'katana', 'counter strike', 'burncoin', 'burn coin',
  'landverse', 'landz', 'runiverse', 'pixiland', 'fablebourne',
  'mystic crew', 'party icon', 'ronin gem'
];

// In-game consumables that are NOT rentable assets
var RENTAL_CONSUMABLE_KEYWORDS = [
  'feather', 'lumi fragment', 'lumi shard', 'fragment', 'shard',
  'scroll', 'seed', 'potion', 'consumable',
  'lumber', 'stone', 'coal', 'iron bar', 'copper bar',
  'fishing bait', 'compost', 'fertilizer',
  'food ', 'berry', 'flour', 'dough', 'bread',
  'upgrade material', 'crafting material',
  'nameserver', 'name server', 'server name', '.pixels', 'land name', 'ronin name',
  'daily reward', 'weekly reward', 'season pass', 'battle pass',
  'energy ', 'stamina ',
  'pickaxe', 'fishing rod', 'watering can', 'bucket',
  'booster', 'loot box', 'lootbox',
  'ticket', 'voucher',
  'stable'
];

function isRentalSpam(item) {
  var name = (item.name || item.symbol || item.normalized_metadata && item.normalized_metadata.name || '').toLowerCase();
  var desc = (item.description || item.normalized_metadata && item.normalized_metadata.description || '').toLowerCase();

  // Moralis possible_spam flag
  if (item.possible_spam) return true;

  // Exact scam names
  for (var i = 0; i < RENTAL_SCAM_EXACT.length; i++) {
    if (name === RENTAL_SCAM_EXACT[i]) return true;
  }

  // AI bot pattern (ai.name, ai_name etc)
  if (/^ai[\._ ][a-z]/i.test(name)) return true;

  // Substring spam keywords
  for (var j = 0; j < RENTAL_SCAM_KEYWORDS.length; j++) {
    if (name.indexOf(RENTAL_SCAM_KEYWORDS[j]) !== -1) return true;
    if (desc.indexOf(RENTAL_SCAM_KEYWORDS[j]) !== -1) return true;
  }

  // In-game consumables — not rentable
  for (var k = 0; k < RENTAL_CONSUMABLE_KEYWORDS.length; k++) {
    if (name.indexOf(RENTAL_CONSUMABLE_KEYWORDS[k]) !== -1) return true;
  }

  return false;
}

// ─────────────────────────────────────────────────────────────
// ADMIN NOTIFICATIONS — matches merch.js pattern exactly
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
        from:    'Pixels Dojo Rentals <orders@pixelsdojo.xyz>',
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
// ─────────────────────────────────────────────────────────────

db.run(
  'CREATE TABLE IF NOT EXISTS rental_listings (' +
  '  id              INTEGER PRIMARY KEY AUTOINCREMENT,' +
  '  token_id        TEXT NOT NULL,' +
  '  lender_address  TEXT NOT NULL,' +
  '  daily_price     TEXT NOT NULL,' +
  '  payment_token   TEXT NOT NULL,' +
  '  max_duration_days INTEGER NOT NULL,' +
  '  status          TEXT DEFAULT \'active\',' +
  '  tx_hash         TEXT,' +
  '  created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,' +
  '  updated_at      DATETIME DEFAULT CURRENT_TIMESTAMP' +
  ')',
  function(err) {
    if (err) console.error('[rental] rental_listings table error:', err.message);
    else     console.log('[rental] rental_listings table ready');
  }
);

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
  '  total_fee       TEXT NOT NULL,' +
  '  platform_cut    TEXT NOT NULL,' +
  '  lender_payout   TEXT NOT NULL,' +
  '  start_timestamp INTEGER NOT NULL,' +
  '  end_timestamp   INTEGER NOT NULL,' +
  '  tx_hash         TEXT,' +
  '  created_at      DATETIME DEFAULT CURRENT_TIMESTAMP' +
  ')',
  function(err) {
    if (err) console.error('[rental] rental_active table error:', err.message);
    else     console.log('[rental] rental_active table ready');
  }
);

db.run(
  'CREATE TABLE IF NOT EXISTS rental_events (' +
  '  id          INTEGER PRIMARY KEY AUTOINCREMENT,' +
  '  event_type  TEXT NOT NULL,' +
  '  token_id    TEXT NOT NULL,' +
  '  address     TEXT,' +
  '  data        TEXT,' +
  '  tx_hash     TEXT,' +
  '  created_at  DATETIME DEFAULT CURRENT_TIMESTAMP' +
  ')',
  function(err) {
    if (err) console.error('[rental] rental_events table error:', err.message);
    else     console.log('[rental] rental_events table ready');
  }
);

// ── rental_nft_whitelist — admin-managed list of rentable NFT contracts ──
// asset_type: 'land' | 'pet' | 'pfp' | 'other'
// is_active: 1 = show in profile picker, 0 = hidden
db.run(
  'CREATE TABLE IF NOT EXISTS rental_nft_whitelist (' +
  '  id            INTEGER PRIMARY KEY AUTOINCREMENT,' +
  '  contract_address TEXT NOT NULL UNIQUE,' +
  '  name          TEXT NOT NULL,' +
  '  asset_type    TEXT NOT NULL DEFAULT \'other\',' +
  '  description   TEXT DEFAULT \'\',' +
  '  is_active     INTEGER NOT NULL DEFAULT 1,' +
  '  added_by      TEXT DEFAULT \'admin\',' +
  '  created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,' +
  '  updated_at    DATETIME DEFAULT CURRENT_TIMESTAMP' +
  ')',
  function(err) {
    if (err) { console.error('[rental] rental_nft_whitelist table error:', err.message); return; }
    console.log('[rental] rental_nft_whitelist table ready');

    // Seed core Pixels contracts if table is empty
    db.get('SELECT COUNT(*) as cnt FROM rental_nft_whitelist', [], function(err2, row) {
      if (err2 || (row && row.cnt > 0)) return;
      var seed = [
        [LAND_CONTRACT_ADDRESS, 'Pixels Farm Land', 'land', 'Official Pixels Farm Land NFT — rentable for in-game farming'],
        [PETS_CONTRACT_ADDRESS, 'Pixels Pets',      'pet',  'Official Pixels Pets NFT — rentable for in-game pet bonuses']
      ];
      seed.forEach(function(s) {
        db.run(
          'INSERT OR IGNORE INTO rental_nft_whitelist (contract_address, name, asset_type, description) VALUES (?,?,?,?)',
          s,
          function(seedErr) {
            if (seedErr) console.warn('[rental] seed whitelist error:', seedErr.message);
            else console.log('[rental] Seeded whitelist contract:', s[1]);
          }
        );
      });
    });
  }
);

// Future-proofing migrations
setTimeout(function() {
  db.run("ALTER TABLE rental_listings ADD COLUMN contract_address TEXT DEFAULT ''", function(){});
  db.run("ALTER TABLE rental_listings ADD COLUMN payout_wallet TEXT DEFAULT ''", function(){});
  db.run("ALTER TABLE rental_listings ADD COLUMN nft_image  TEXT DEFAULT ''", function(){});
  db.run("ALTER TABLE rental_listings ADD COLUMN nft_name   TEXT DEFAULT ''", function(){});
  db.run("ALTER TABLE rental_listings ADD COLUMN nft_traits TEXT DEFAULT ''", function(){});
  db.run("ALTER TABLE rental_listings ADD COLUMN asset_type TEXT DEFAULT 'other'", function(){});
  db.run("ALTER TABLE rental_active ADD COLUMN lender_earned TEXT DEFAULT '0'", function(){});
  db.run("ALTER TABLE rental_active ADD COLUMN platform_fee TEXT DEFAULT '0'", function(){});
  db.run("ALTER TABLE rental_active ADD COLUMN payout_wallet TEXT DEFAULT ''", function(){});
  db.run("ALTER TABLE rental_listings ADD COLUMN notes TEXT DEFAULT ''", function(){});
  db.run("ALTER TABLE rental_active ADD COLUMN extended_count INTEGER DEFAULT 0", function(){});
  db.run("ALTER TABLE rental_nft_whitelist ADD COLUMN icon_url TEXT DEFAULT ''", function(){});
}, 2000);

// ─────────────────────────────────────────────────────────────
// IN-MEMORY CACHES
// ─────────────────────────────────────────────────────────────
var _listingsCache    = null;
var _listingsCachedAt = 0;
var LISTINGS_CACHE_TTL = 10 * 60 * 1000; // 10 min — warmed at startup

// Per-wallet NFT cache — avoids hitting Moralis on every profile load
var _nftWalletCache = {};
var NFT_WALLET_TTL  = 2 * 60 * 1000; // 2 minutes

function bustListingsCache() {
  _listingsCache    = null;
  _listingsCachedAt = 0;
}

// Whitelist cache — reloaded from DB when admin updates it
var _whitelistCache    = null;
var _whitelistCachedAt = 0;
var WHITELIST_CACHE_TTL = 2 * 60 * 1000;

function getWhitelist(callback) {
  var now = Date.now();
  if (_whitelistCache && (now - _whitelistCachedAt) < WHITELIST_CACHE_TTL) {
    return callback(null, _whitelistCache);
  }
  db.all(
    'SELECT contract_address, name, asset_type, description, icon_url FROM rental_nft_whitelist WHERE is_active = 1 ORDER BY asset_type, name',
    [],
    function(err, rows) {
      if (err) return callback(err, []);
      _whitelistCache    = rows || [];
      _whitelistCachedAt = now;
      callback(null, _whitelistCache);
    }
  );
}

function bustWhitelistCache() {
  _whitelistCache    = null;
  _whitelistCachedAt = 0;
}

// ─────────────────────────────────────────────────────────────
// RONIN RPC HELPER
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
function formatTokenAmount(amountStr, token) {
  // Demo mode: prices stored as human-readable values (e.g. "1.00" not "1000000")
  // When smart contract is deployed, swap this to divide by 1e6/1e18
  try {
    var amount = parseFloat(amountStr);
    if (isNaN(amount)) return '0';
    if (token === 'USDC')  return amount.toFixed(2);
    return amount.toFixed(4);
  } catch(e) {
    return '0';
  }
}

function toRawAmount(humanAmount, token) {
  try {
    var amount = parseFloat(humanAmount);
    if (isNaN(amount)) return '0';
    if (token === 'USDC') return String(Math.round(amount * 1e6));
    return String(Math.round(amount * 1e18));
  } catch(e) {
    return '0';
  }
}

// ─────────────────────────────────────────────────────────────
// CRYPTO PRICE CACHE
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
// MORALIS NFT IMAGE RESOLVER
// Matches merch.js resolveImageUrl exactly.
// ─────────────────────────────────────────────────────────────
function resolveImageUrl(url) {
  if (!url) return null;
  if (url.indexOf('data:') === 0) return null; // inline SVG/data — not useful
  if (url.indexOf('ipfs://') === 0) return url.replace('ipfs://', 'https://ipfs.io/ipfs/');
  if (url.indexOf('.mypinata.cloud/ipfs/') !== -1) {
    var hash = url.split('/ipfs/').slice(1).join('/ipfs/');
    return 'https://ipfs.io/ipfs/' + hash;
  }
  if (url.indexOf('ar://') === 0) return url.replace('ar://', 'https://arweave.net/');
  return url;
}

// Normalise a single Moralis item into our rental NFT shape.
// Returns: { id, name, image, contractAddress, token_uri, assetType }
function normaliseRentalItem(item, whitelist) {
  var image = null;

  // Priority 1: normalized_metadata.image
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

  // Priority 3: data URI token_uri
  if (!image && item.token_uri) {
    try {
      if (item.token_uri.indexOf('data:application/json') === 0) {
        var b64 = item.token_uri.split(',')[1];
        var decoded = Buffer.from(b64, 'base64').toString('utf8');
        var parsed = JSON.parse(decoded);
        image = resolveImageUrl(parsed.image || parsed.imageUrl || parsed.image_url || null);
      } else if (item.token_uri.indexOf('{') === 0) {
        var parsed2 = JSON.parse(item.token_uri);
        image = resolveImageUrl(parsed2.image || parsed2.imageUrl || null);
      }
    } catch(e) {}
  }

  var name = (item.normalized_metadata && item.normalized_metadata.name)
    ? item.normalized_metadata.name
    : (item.name || ('NFT #' + (item.token_id || '')));

  var contractAddr = (item.token_address || '').toLowerCase();

  // Determine asset type from whitelist
  var assetType = 'other';
  for (var i = 0; i < whitelist.length; i++) {
    if (whitelist[i].contract_address.toLowerCase() === contractAddr) {
      assetType = whitelist[i].asset_type;
      break;
    }
  }

  var attributes = [];
  try {
    if (item.normalized_metadata && item.normalized_metadata.attributes) {
      attributes = item.normalized_metadata.attributes;
    } else if (item.metadata) {
      var meta3 = typeof item.metadata === 'string' ? JSON.parse(item.metadata) : item.metadata;
      if (meta3 && meta3.attributes) attributes = meta3.attributes;
    }
  } catch(e) {}

  return {
    id:              item.token_id || '',
    name:            name,
    image:           image,
    contractAddress: contractAddr,
    token_uri:       image ? null : (item.token_uri || null),
    assetType:       assetType,
    attributes:      attributes
  };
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
    platformFeePercent:      PLATFORM_FEE_PERCENT,
    userLoggedIn:            !!(req.session && req.session.user)
  });
});

// ─────────────────────────────────────────────────────────────
// GET /rental/api/my-nfts/:address
// ─────────────────────────────────────────────────────────────
// Returns whitelisted, spam-filtered NFTs for the profile "Renting Out" tab.
// SEPARATE from /merch/api/verify-nft — merch filters out lands (not printable),
// rental keeps lands and pets, and only returns whitelisted contracts.
// Ronin chain only (rental market is Ronin-based).
// Response: { success, nfts: [ { id, name, image, contractAddress, token_uri, assetType } ] }
// ─────────────────────────────────────────────────────────────
router.get('/api/my-nfts/:address', async function(req, res) {
  var rawAddress = req.params.address || '';
  if (!rawAddress) return res.status(400).json({ error: 'Address required' });
  // Cache check — same wallet within 2 min skips Moralis
  var _cacheKey = rawAddress.toLowerCase();
  var _cached   = _nftWalletCache[_cacheKey];
  if (_cached && (Date.now() - _cached.cachedAt) < NFT_WALLET_TTL) {
    return res.json({ success: true, nfts: _cached.nfts, count: _cached.nfts.length, cached: true });
  }

  // Strip ronin: prefix, lowercase
  var cleanAddress = rawAddress.replace('ronin:', '0x').toLowerCase();

  var moralisKey = process.env.MORALIS_API_KEY;
  if (!moralisKey) {
    console.warn('[rental] MORALIS_API_KEY not set — cannot fetch NFTs');
    return res.status(500).json({ error: 'NFT service not configured' });
  }

  // Load whitelist first so we can filter + annotate in one pass
  getWhitelist(async function(wlErr, whitelist) {
    if (wlErr) {
      console.warn('[rental] Whitelist load error:', wlErr.message);
      whitelist = [];
    }

    // Build a lookup set of whitelisted contract addresses (lowercase)
    var whitelistSet = {};
    whitelist.forEach(function(w) {
      whitelistSet[w.contract_address.toLowerCase()] = true;
    });

    try {
      var url = 'https://deep-index.moralis.io/api/v2.2/' + cleanAddress + '/nft';
      console.log('[rental] Fetching Ronin NFTs for:', cleanAddress.slice(0, 12) + '...');

      var response = await axios.get(url, {
        headers: { 'X-API-Key': moralisKey, 'Accept': 'application/json' },
        params:  { chain: 'ronin', format: 'decimal', normalizeMetadata: true, limit: 100 },
        timeout: 15000
      });

      var raw   = response.data;
      var items = (raw && raw.result) ? raw.result : [];
      console.log('[rental] Moralis returned', items.length, 'Ronin NFTs for wallet');

      var filtered = [];
      var spamCount = 0;
      var notWhitelistedCount = 0;

      items.forEach(function(item) {
        // 1. Spam / scam filter first
        if (isRentalSpam(item)) { spamCount++; return; }

        // 2. Whitelist filter — only return contracts the admin has approved
        var contractAddr = (item.token_address || '').toLowerCase();
        if (!whitelistSet.hasOwnProperty(contractAddr)) { notWhitelistedCount++; return; }

        // 3. Normalise and add
        filtered.push(normaliseRentalItem(item, whitelist));
      });

      console.log('[rental] Returning', filtered.length, 'rentable NFTs (' + spamCount + ' spam, ' + notWhitelistedCount + ' not whitelisted skipped)');
      return res.json({ success: true, nfts: filtered, total_scanned: items.length });

    } catch(err) {
      var status = err.response && err.response.status;
      var detail = err.response && err.response.data
        ? JSON.stringify(err.response.data).slice(0, 200)
        : err.message;
      console.error('[rental] my-nfts Moralis fetch failed — status:', status, '| detail:', detail);
      return res.status(500).json({ error: 'Could not fetch NFTs. Please try again.' });
    }
  });
});

// ─────────────────────────────────────────────────────────────
// GET /rental/api/whitelist — public, returns active whitelist
// Used by profile.ejs to know which contracts/types to display
// ─────────────────────────────────────────────────────────────
router.get('/api/whitelist', function(req, res) {
  getWhitelist(function(err, whitelist) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true, whitelist: whitelist });
  });
});

// ─────────────────────────────────────────────────────────────
// ADMIN WHITELIST MANAGEMENT ROUTES
// All require admin session.
// ─────────────────────────────────────────────────────────────

// ── GET /rental/api/admin/whitelist — full list (incl inactive) ──
router.get('/api/admin/whitelist', function(req, res) {
  if (!req.session || !req.session.user || !req.session.user.is_admin) {
    return res.status(403).json({ error: 'Admin only' });
  }
  db.all(
    'SELECT * FROM rental_nft_whitelist ORDER BY asset_type, name',
    [],
    function(err, rows) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true, whitelist: rows || [] });
    }
  );
});

// ── POST /rental/api/admin/whitelist — add a contract ────────
// Body: { contract_address, name, asset_type, description }
router.post('/api/admin/whitelist', function(req, res) {
  if (!req.session || !req.session.user || !req.session.user.is_admin) {
    return res.status(403).json({ error: 'Admin only' });
  }

  var contractAddress = (req.body.contract_address || '').toLowerCase().trim();
  var payoutWallet    = (req.body.payout_wallet    || '').toLowerCase().trim() || lenderAddress;
  var name            = (req.body.name || '').trim();
  var assetType       = (req.body.asset_type || 'other').toLowerCase().trim();
  var description     = (req.body.description || '').trim();

  if (!contractAddress || contractAddress.length !== 42 || contractAddress.indexOf('0x') !== 0) {
    return res.status(400).json({ error: 'Invalid contract address — must be 0x... (42 chars)' });
  }
  if (!name) {
    return res.status(400).json({ error: 'Name is required' });
  }
  if (['land', 'pet', 'pfp', 'other'].indexOf(assetType) === -1) {
    return res.status(400).json({ error: 'asset_type must be land, pet, pfp, or other' });
  }

  db.run(
    'INSERT INTO rental_nft_whitelist (contract_address, name, asset_type, description, added_by) VALUES (?,?,?,?,?) ' +
    'ON CONFLICT(contract_address) DO UPDATE SET ' +
    '  name=excluded.name, asset_type=excluded.asset_type, description=excluded.description, ' +
    '  is_active=1, updated_at=CURRENT_TIMESTAMP',
    [contractAddress, name, assetType, description, req.session.user.username || 'admin'],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      bustWhitelistCache();
      console.log('[rental] Admin added whitelist contract:', contractAddress, '(' + name + ')');
      res.json({ success: true, message: name + ' added to whitelist' });
    }
  );
});

// ── PATCH /rental/api/admin/whitelist/:id/toggle — enable/disable ──
router.patch('/api/admin/whitelist/:id/toggle', function(req, res) {
  if (!req.session || !req.session.user || !req.session.user.is_admin) {
    return res.status(403).json({ error: 'Admin only' });
  }
  var id = parseInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid ID' });

  db.run(
    'UPDATE rental_nft_whitelist SET is_active = CASE WHEN is_active = 1 THEN 0 ELSE 1 END, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
    [id],
    function(err) {
      if (err) return res.status(500).json({ error: err.message });
      if (this.changes === 0) return res.status(404).json({ error: 'Contract not found' });
      bustWhitelistCache();
      res.json({ success: true });
    }
  );
});

// ── DELETE /rental/api/admin/whitelist/:id — remove a contract ──
router.delete('/api/admin/whitelist/:id', function(req, res) {
  if (!req.session || !req.session.user || !req.session.user.is_admin) {
    return res.status(403).json({ error: 'Admin only' });
  }
  var id = parseInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid ID' });

  db.run('DELETE FROM rental_nft_whitelist WHERE id = ?', [id], function(err) {
    if (err) return res.status(500).json({ error: err.message });
    if (this.changes === 0) return res.status(404).json({ error: 'Contract not found' });
    bustWhitelistCache();
    console.log('[rental] Admin removed whitelist contract ID:', id);
    res.json({ success: true });
  });
});

// ─────────────────────────────────────────────────────────────
// EXISTING ROUTES — unchanged from original
// ─────────────────────────────────────────────────────────────

// ── GET /rental/api/listings ──────────────────────────────────
router.get('/api/listings', async function(req, res) {
  var now = Date.now();
  if (_listingsCache && (now - _listingsCachedAt) < LISTINGS_CACHE_TTL) {
    return res.json(_listingsCache);
  }

  db.all(
    'SELECT l.*, ' +
    '  a.renter_address, a.end_timestamp, a.days_rented, ' +
    '  COALESCE(l.asset_type, w.asset_type, \'other\') AS resolved_asset_type, ' +
    '  COALESCE(l.contract_address, \'\') AS resolved_contract ' +
    'FROM rental_listings l ' +
    'LEFT JOIN rental_active a ON l.token_id = a.token_id ' +
    'LEFT JOIN rental_nft_whitelist w ON LOWER(l.contract_address) = LOWER(w.contract_address) ' +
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
          created_at:       row.created_at,
          asset_type:       row.resolved_asset_type || 'other',
          contract_address: row.resolved_contract   || '',
          payout_wallet:    row.payout_wallet || row.lender_address || '',
          nft_image:        row.nft_image  || '',
          nft_name:         row.nft_name   || row.token_id || '',
          nft_traits:       row.nft_traits || ''
        };
      });

      // Backfill handled by startup job — not on request path
      if (false && missingImage_disabled) {
        var MORALIS_KEY = process.env.MORALIS_API_KEY || '';
        var backfillPromises = missingImage.map(async function(l) {
          try {
            // If no contract_address, try known contracts from whitelist
            var contractToTry = l.contract_address;
            if (!contractToTry) {
              // Try pets contract first (most common), then land
              var tryContracts = [
                { addr: PETS_CONTRACT_ADDRESS,       type: 'pet',  name: 'Pixels Pet' },
                { addr: LAND_CONTRACT_ADDRESS,       type: 'land', name: 'Pixels Farm Land' }
              ];
              for (var ci = 0; ci < tryContracts.length; ci++) {
                try {
                  var tryUrl = 'https://deep-index.moralis.io/api/v2.2/nft/' + tryContracts[ci].addr + '/' + l.token_id + '?chain=ronin&format=decimal&normalizeMetadata=true';
                  var tryResp = await axios.get(tryUrl, { headers: { 'X-API-Key': MORALIS_KEY }, timeout: 6000 });
                  if (tryResp.data && tryResp.data.token_id) {
                    contractToTry = tryContracts[ci].addr;
                    // Update DB contract_address and asset_type
                    db.run('UPDATE rental_listings SET contract_address=?, asset_type=? WHERE token_id=? AND (contract_address IS NULL OR contract_address=\'\')',
                      [contractToTry, tryContracts[ci].type, l.token_id], function(){});
                    l.contract_address = contractToTry;
                    l.asset_type       = tryContracts[ci].type;
                    l.nft_name         = l.nft_name || tryContracts[ci].name;
                    console.log('[rental] Identified contract for #' + l.token_id + ': ' + tryContracts[ci].type);
                    break;
                  }
                } catch(tryErr) {}
              }
            }
            if (!contractToTry) return; // still unknown
            var url = 'https://deep-index.moralis.io/api/v2.2/nft/' + contractToTry + '/' + l.token_id + '?chain=ronin&format=decimal&normalizeMetadata=true';
            var resp = await axios.get(url, { headers: { 'X-API-Key': MORALIS_KEY }, timeout: 8000 });
            var nftData = resp.data;
            var img = '';
            if (nftData.normalized_metadata && nftData.normalized_metadata.image) {
              img = resolveImageUrl(nftData.normalized_metadata.image);
            }
            var name = (nftData.normalized_metadata && nftData.normalized_metadata.name) || l.nft_name || ('Asset #' + l.token_id);
            var attrs = [];
            if (nftData.normalized_metadata && nftData.normalized_metadata.attributes) attrs = nftData.normalized_metadata.attributes;
            var attrsStr = attrs.length ? JSON.stringify(attrs) : '';
            if (img) {
              l.nft_image  = img;
              l.nft_name   = name;
              l.nft_traits = attrsStr;
              // Persist to DB so we don't fetch again
              db.run('UPDATE rental_listings SET nft_image=?, nft_name=?, nft_traits=?, contract_address=COALESCE(NULLIF(contract_address,\'\'),?), asset_type=CASE WHEN asset_type=\'other\' THEN COALESCE((SELECT asset_type FROM rental_nft_whitelist WHERE LOWER(contract_address)=LOWER(?)),\'other\') ELSE asset_type END WHERE token_id=?',
                [img, name, attrsStr, l.contract_address || '', l.contract_address || '', l.token_id], function(){});
              console.log('[rental] Backfilled image for token #' + l.token_id);
            }
          } catch(e) {
            console.warn('[rental] Image backfill failed for #' + l.token_id + ':', e.message);
          }
        });
      }

      var result = { success: true, listings: listings, count: listings.length, cached_at: new Date().toISOString() };
      _listingsCache    = result;
      _listingsCachedAt = now;
      res.set('Cache-Control', 'public, max-age=60'); // 1 min browser cache
      res.json(result);
    }
  );
});

// ── GET /rental/api/listings/:tokenId ────────────────────────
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

// ── GET /rental/api/lender/:address ──────────────────────────
router.get('/api/lender/:address', function(req, res) {
  var address = (req.params.address || '').toLowerCase();
  if (!address) return res.status(400).json({ error: 'Address required' });

  // Active listings
  db.all(
    'SELECT l.*, a.renter_address, a.end_timestamp, a.total_fee, a.lender_earned, a.payout_wallet AS active_payout ' +
    'FROM rental_listings l ' +
    'LEFT JOIN rental_active a ON l.token_id = a.token_id ' +
    'WHERE LOWER(l.lender_address) = ? ' +
    'ORDER BY l.created_at DESC',
    [address],
    function(err, listingRows) {
      if (err) return res.status(500).json({ error: err.message });

      // Full rental history — all completed + active rentals for this lender
      db.all(
        'SELECT a.*, l.token_id, l.payment_token, l.asset_type, l.contract_address, l.payout_wallet ' +
        'FROM rental_active a ' +
        'JOIN rental_listings l ON a.listing_id = l.id ' +
        'WHERE LOWER(l.lender_address) = ? ' +
        'ORDER BY a.created_at DESC',
        [address],
        function(err2, historyRows) {
          if (err2) return res.status(500).json({ error: err2.message });

          // Also pull from rental_events for full audit trail
          db.all(
            'SELECT * FROM rental_events ' +
            'WHERE LOWER(address) = ? AND event_type = \'rented\' ' +
            'ORDER BY created_at DESC',
            [address],
            function(err3, eventRows) {

              // Calculate totals
              var totalUsdc  = 0;
              var totalPixel = 0;
              (historyRows || []).forEach(function(r) {
                var earned = parseFloat(r.lender_earned || r.total_fee || 0);
                if ((r.payment_token || '').toUpperCase() === 'USDC')  totalUsdc  += earned;
                if ((r.payment_token || '').toUpperCase() === 'PIXEL') totalPixel += earned;
              });

              res.json({
                success:           true,
                listings:          listingRows  || [],
                history:           historyRows  || [],
                events:            eventRows    || [],
                total_usdc_earned: totalUsdc.toFixed(2),
                total_pixel_earned: totalPixel.toFixed(4)
              });
            }
          );
        }
      );
    }
  );
});

// ── GET /rental/api/renter/:address ──────────────────────────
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

// ── GET /rental/api/stats ─────────────────────────────────────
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

// ── GET /rental/api/crypto-rates ─────────────────────────────
router.get('/api/crypto-rates', async function(req, res) {
  try {
    var rates = await getCryptoRates();
    res.json({ success: true, rates: rates });
  } catch(e) {
    res.json({ success: true, rates: { USDC: 1.00, PIXEL: 0.0095 }, fallback: true });
  }
});

// ── POST /rental/api/listing/submit ──────────────────────────
router.post('/api/listing/submit', async function(req, res) {
  var tokenId         = req.body.token_id;
  var lenderAddress   = (req.body.lender_address || '').toLowerCase();
  var dailyPrice      = req.body.daily_price;
  var paymentToken    = (req.body.payment_token || '').toUpperCase();
  var maxDurationDays = parseInt(req.body.max_duration_days) || 30;
  var txHash          = req.body.tx_hash || null;
  var contractAddress = (req.body.contract_address || '').toLowerCase().trim();
  var payoutWallet    = (req.body.payout_wallet || '').toLowerCase().trim() || lenderAddress;

  if (!tokenId)       return res.status(400).json({ error: 'token_id required' });
  if (!lenderAddress) return res.status(400).json({ error: 'lender_address required' });
  if (!dailyPrice)    return res.status(400).json({ error: 'daily_price required' });
  if (paymentToken !== 'USDC' && paymentToken !== 'PIXEL') {
    return res.status(400).json({ error: 'payment_token must be USDC or PIXEL' });
  }
  if (maxDurationDays < 1 || maxDurationDays > 90) {
    return res.status(400).json({ error: 'max_duration_days must be 1-90' });
  }

  // Look up asset_type from whitelist using contract_address
  db.get(
    'SELECT asset_type, name FROM rental_nft_whitelist WHERE contract_address = ? AND is_active = 1',
    [contractAddress],
    function(wlErr, wlRow) {
      var assetType = wlRow ? wlRow.asset_type : 'other';

      db.run(
        'UPDATE rental_listings SET status = \'cancelled\', updated_at = CURRENT_TIMESTAMP ' +
        'WHERE token_id = ? AND status = \'active\'',
        [tokenId],
        function(updateErr) {
          if (updateErr) console.warn('[rental] Could not cancel previous listing:', updateErr.message);

          var nftImage  = req.body.nft_image  || '';
          var nftName   = req.body.nft_name   || '';
          var nftTraits = req.body.nft_traits || '';
          db.run(
            'INSERT INTO rental_listings ' +
            '  (token_id, lender_address, daily_price, payment_token, max_duration_days, status, tx_hash, contract_address, asset_type, payout_wallet, nft_image, nft_name, nft_traits) ' +
            'VALUES (?, ?, ?, ?, ?, \'active\', ?, ?, ?, ?, ?, ?, ?)',
            [tokenId, lenderAddress, String(dailyPrice), paymentToken, maxDurationDays, txHash, contractAddress || null, assetType, payoutWallet, nftImage, nftName, nftTraits],
        function(insertErr) {
          if (insertErr) {
            console.error('[rental] Listing insert error:', insertErr.message);
            return res.status(500).json({ error: 'Could not save listing' });
          }

          var listingId  = this.lastID;
          var dailyHuman = formatTokenAmount(String(dailyPrice), paymentToken);

          db.run(
            'INSERT INTO rental_events (event_type, token_id, address, data, tx_hash) VALUES (?,?,?,?,?)',
            ['listed', tokenId, lenderAddress,
             JSON.stringify({ listing_id: listingId, daily_price: dailyPrice, payment_token: paymentToken, max_duration_days: maxDurationDays }),
             txHash],
            function() {}
          );

          bustListingsCache();

          var notifBody = 'Land #' + tokenId + ' listed by ' + lenderAddress + '\n' +
                          'Price: ' + dailyHuman + ' ' + paymentToken + '/day\n' +
                          'Max duration: ' + maxDurationDays + ' days\n' +
                          'TX: ' + (txHash || 'not provided');
          sendAdminNotification('🏡 New Asset Listed for Rental — #' + tokenId, notifBody);

          console.log('[rental] Token #' + tokenId + ' listed by ' + lenderAddress + ' at ' + dailyHuman + ' ' + paymentToken + '/day');
          res.json({ success: true, listing_id: listingId });
        }
      );
    }
  );
  } // end whitelist lookup callback
  ); // end db.get whitelist
});

// ── POST /rental/api/listing/cancel ──────────────────────────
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
      console.log('[rental] Token #' + tokenId + ' listing cancelled by ' + lenderAddress);
      res.json({ success: true });
    }
  );
});

// ── POST /rental/api/rent/confirm ────────────────────────────
router.post('/api/rent/confirm', async function(req, res) {
  var tokenId        = req.body.token_id;
  var renterAddress  = (req.body.renter_address || '').toLowerCase();
  var daysRented     = parseInt(req.body.days_rented) || 1;
  var totalFeeRaw    = req.body.total_fee;
  var txHash         = req.body.tx_hash || null;

  if (!tokenId)       return res.status(400).json({ error: 'token_id required' });
  if (!renterAddress) return res.status(400).json({ error: 'renter_address required' });
  if (!totalFeeRaw)   return res.status(400).json({ error: 'total_fee required' });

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

      db.run(
        'UPDATE rental_listings SET status = \'rented\', updated_at = CURRENT_TIMESTAMP WHERE id = ?',
        [listing.id],
        function(updateErr) {
          if (updateErr) console.warn('[rental] Could not update listing status:', updateErr.message);

          db.run(
            'INSERT OR REPLACE INTO rental_active ' +
            '  (token_id, listing_id, renter_address, lender_address, daily_price, payment_token, ' +
            '   days_rented, total_fee, platform_cut, lender_payout, start_timestamp, end_timestamp, tx_hash) ' +
            'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
            [
              tokenId, listing.id, renterAddress, listing.lender_address,
              listing.daily_price, listing.payment_token, daysRented,
              String(totalFeeRaw), String(Math.round(platformCut)), String(Math.round(lenderPayout)),
              Math.floor(Date.now() / 1000), endTimestamp, txHash
            ],
            function(insertErr) {
              if (insertErr) {
                console.error('[rental] rental_active insert error:', insertErr.message);
                return res.status(500).json({ error: 'Could not record rental' });
              }

              db.run(
                'INSERT INTO rental_events (event_type, token_id, address, data, tx_hash) VALUES (?,?,?,?,?)',
                ['rented', tokenId, renterAddress,
                 JSON.stringify({
                   listing_id: listing.id, lender: listing.lender_address, days: daysRented,
                   total_fee: totalFeeRaw, platform_cut: Math.round(platformCut),
                   lender_payout: Math.round(lenderPayout), payment_token: listing.payment_token,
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

              var notifBody = 'Token #' + tokenId + ' rented!\n' +
                              'Renter:  ' + renterAddress + '\n' +
                              'Lender:  ' + listing.lender_address + '\n' +
                              'Duration: ' + daysRented + ' day' + (daysRented !== 1 ? 's' : '') + '\n' +
                              'Total:   ' + totalHuman + ' ' + listing.payment_token + '\n' +
                              'Lender gets: ' + payoutHuman + ' ' + listing.payment_token + '\n' +
                              'Platform cut (12%): ' + formatTokenAmount(String(Math.round(platformCut)), listing.payment_token) + ' ' + listing.payment_token + '\n' +
                              'Expires: ' + expiryDate + '\n' +
                              'TX: ' + (txHash || 'not provided');

              sendAdminNotification('✅ Token #' + tokenId + ' Rented — ' + totalHuman + ' ' + listing.payment_token, notifBody);

              console.log('[rental] Token #' + tokenId + ' rented by ' + renterAddress + ' for ' + daysRented + ' days');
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

// ── POST /rental/api/rent/expired ────────────────────────────
router.post('/api/rent/expired', async function(req, res) {
  var tokenId       = req.body.token_id;
  var callerAddress = (req.body.caller_address || '').toLowerCase();
  var txHash        = req.body.tx_hash || null;
  var earlyReturn   = req.body.early_return ? 1 : 0;

  if (!tokenId) return res.status(400).json({ error: 'token_id required' });

  db.get('SELECT * FROM rental_active WHERE token_id = ?', [tokenId], function(err, rental) {
    if (err) return res.status(500).json({ error: err.message });

    db.run('DELETE FROM rental_active WHERE token_id = ?', [tokenId], function(delErr) {
      if (delErr) console.warn('[rental] Could not delete active rental:', delErr.message);

      db.run(
        'UPDATE rental_listings SET status = \'active\', updated_at = CURRENT_TIMESTAMP ' +
        'WHERE token_id = ? AND status = \'rented\'',
        [tokenId],
        function(reactivateErr) {
          if (reactivateErr) console.warn('[rental] Could not reactivate listing:', reactivateErr.message);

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
            var subject   = earlyReturn ? '🔄 Token #' + tokenId + ' Returned Early' : '⏰ Token #' + tokenId + ' Rental Expired';
            var notifBody = 'Token ID: ' + tokenId + '\n' +
                            'Renter: ' + (rental.renter_address || 'unknown') + '\n' +
                            'Lender: ' + (rental.lender_address || 'unknown') + '\n' +
                            'Type: ' + (earlyReturn ? 'Early return' : 'Expiry') + '\n' +
                            'Asset is now available to rent again.\n' +
                            'TX: ' + (txHash || 'not provided');
            sendAdminNotification(subject, notifBody);
          }

          console.log('[rental] Token #' + tokenId + ' rental ' + (earlyReturn ? 'returned early' : 'expired'));
          res.json({ success: true, relisted: true });
        }
      );
    });
  });
});

// ── GET /rental/api/events/:tokenId ──────────────────────────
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

// ── GET /rental/api/admin/overview ───────────────────────────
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

      db.get(
        'SELECT SUM(CAST(platform_cut AS REAL)) AS total_fees_usdc FROM rental_active WHERE payment_token = \'USDC\'',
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


// ─────────────────────────────────────────────────────────────
// DELEGATE RENTAL ROUTES
// delegate.xyz Registry V2 — deployed on Ronin Mainnet
// Contract: 0x00000000000000447e69651d841bD8D104Bed493
// Ronin chainId: 2020
// Public read API — no API key required.
// ─────────────────────────────────────────────────────────────

var DELEGATE_REGISTRY = '0x00000000000000447e69651d841bD8D104Bed493';
var RONIN_CHAIN_ID    = 2020;
var DELEGATE_API_BASE = 'https://api.delegate.xyz/registry/v2';

// ── GET /rental/delegate ──────────────────────────────────────
router.get('/delegate', function(req, res) {
  res.render('rental-delegate', {
    title:               'Pixels Delegate Rentals — Pixels Dojo',
    landContractAddress: LAND_CONTRACT_ADDRESS,
    petsContractAddress: PETS_CONTRACT_ADDRESS,
    delegateRegistry:    DELEGATE_REGISTRY,
    roninChainId:        RONIN_CHAIN_ID,
    platformFeePercent:  PLATFORM_FEE_PERCENT,
    dojoDelegateWallet:  DOJO_DELEGATE_WALLET,
    userLoggedIn:        !!(req.session && req.session.user)
  });
});

// ─────────────────────────────────────────────────────────────
// GET /rental/api/delegate/check/:vault/:delegate
// Verifies delegation exists on Ronin via delegate.xyz public API.
// Query: ?contract=0x...  &token_id=1234  (both optional but recommended)
// Hierarchy: ERC721 (token) > CONTRACT > ALL — first match wins.
// Returns: { success, delegated, delegation_type, details }
// ─────────────────────────────────────────────────────────────
router.get('/api/delegate/check/:vault/:delegate', async function(req, res) {
  var vault    = (req.params.vault    || '').toLowerCase().replace('ronin:', '0x');
  var delegate = (req.params.delegate || '').toLowerCase().replace('ronin:', '0x');
  var contract = (req.query.contract  || '').toLowerCase();
  var tokenId  = req.query.token_id   || null;

  if (!vault    || vault.length    !== 42) return res.status(400).json({ error: 'Invalid vault address' });
  if (!delegate || delegate.length !== 42) return res.status(400).json({ error: 'Invalid delegate address' });

  try {
    var apiUrl = DELEGATE_API_BASE + '/' + vault + '?chainId=' + RONIN_CHAIN_ID;
    console.log('[rental/delegate] Checking delegations for vault:', vault.slice(0,12) + '...');
    var resp = await axios.get(apiUrl, { headers: { 'Accept': 'application/json' }, timeout: 10000 });
    var delegations = Array.isArray(resp.data) ? resp.data : [];
    console.log('[rental/delegate] Found', delegations.length, 'total delegations from vault');

    // Filter to delegations pointing TO our renter
    var matching = delegations.filter(function(d) {
      return (d.delegate || d.to || '').toLowerCase() === delegate;
    });

    if (!matching.length) {
      return res.json({ success: true, delegated: false, delegation_type: null, message: 'No delegation found from this vault to the renter address' });
    }

    // Check specificity: token > contract > all
    if (contract && tokenId) {
      var tokenMatch = matching.find(function(d) {
        return (d.type||'').toUpperCase() === 'ERC721' &&
               (d.contract||d.contractAddress||'').toLowerCase() === contract &&
               String(d.tokenId||d.token_id||'') === String(tokenId);
      });
      if (tokenMatch) return res.json({ success: true, delegated: true, delegation_type: 'ERC721', details: tokenMatch });
    }
    if (contract) {
      var contractMatch = matching.find(function(d) {
        return (d.type||'').toUpperCase() === 'CONTRACT' &&
               (d.contract||d.contractAddress||'').toLowerCase() === contract;
      });
      if (contractMatch) return res.json({ success: true, delegated: true, delegation_type: 'CONTRACT', details: contractMatch });
    }
    var walletMatch = matching.find(function(d) { return (d.type||'').toUpperCase() === 'ALL'; });
    if (walletMatch) return res.json({ success: true, delegated: true, delegation_type: 'ALL', details: walletMatch });

    return res.json({ success: true, delegated: false, delegation_type: null, message: 'Delegations exist but none cover the required contract/token', found_count: matching.length });

  } catch(err) {
    var status = err.response && err.response.status;
    if (status === 404) return res.json({ success: true, delegated: false, delegation_type: null, message: 'No delegations found for this vault' });
    console.error('[rental/delegate] Check failed:', err.message);
    return res.status(500).json({ error: 'Could not check delegation status. Please try again.' });
  }
});


// ─────────────────────────────────────────────────────────────
// STARTUP JOBS — run after DB is ready
// 1. Warm the listings cache
// 2. Backfill missing NFT images/traits for old listings
// ─────────────────────────────────────────────────────────────
setTimeout(async function() {
  console.log('[rental] Running startup jobs...');

  // 1. Warm listings cache
  try {
    db.all(
      'SELECT l.*, COALESCE(l.asset_type, w.asset_type, \'other\') AS resolved_asset_type, ' +
      'COALESCE(l.contract_address, \'\') AS resolved_contract ' +
      'FROM rental_listings l ' +
      'LEFT JOIN rental_nft_whitelist w ON LOWER(l.contract_address) = LOWER(w.contract_address) ' +
      'WHERE l.status IN (\'active\', \'rented\') ORDER BY l.created_at DESC',
      [], function(err, rows) {
        if (err || !rows) return;
        var listings = (rows || []).map(function(row) {
          var isRented   = row.status === 'rented' && row.renter_address;
          var dailyHuman = formatTokenAmount(row.daily_price, row.payment_token);
          return {
            id: row.id, token_id: row.token_id, lender_address: row.lender_address,
            daily_price_raw: row.daily_price, daily_price: dailyHuman,
            payment_token: row.payment_token, max_duration_days: row.max_duration_days,
            status: row.status, is_rented: isRented ? 1 : 0,
            renter_address: row.renter_address || null, end_timestamp: row.end_timestamp || null,
            tx_hash: row.tx_hash || null, created_at: row.created_at,
            asset_type: row.resolved_asset_type || 'other',
            contract_address: row.resolved_contract || '',
            payout_wallet: row.payout_wallet || row.lender_address || '',
            nft_image: row.nft_image || '', nft_name: row.nft_name || '',
            nft_traits: row.nft_traits || ''
          };
        });
        var result = { success: true, listings: listings, count: listings.length, cached_at: new Date().toISOString() };
        _listingsCache    = result;
        _listingsCachedAt = Date.now();
        console.log('[rental] Listings cache warmed: ' + listings.length + ' listings');

        // 2. Backfill images for listings missing them
        var MORALIS_KEY = process.env.MORALIS_API_KEY || '';
        if (!MORALIS_KEY) return;
        var needsBackfill = listings.filter(function(l) { return !l.nft_image || !l.contract_address || l.asset_type === 'other'; });
        if (!needsBackfill.length) { console.log('[rental] All listings have images — no backfill needed'); return; }
        console.log('[rental] Backfilling images for ' + needsBackfill.length + ' listing(s)...');

        needsBackfill.forEach(async function(l) {
          try {
            var contractToTry = l.contract_address;
            if (!contractToTry || l.asset_type === 'other') {
              var tryContracts = [
                { addr: PETS_CONTRACT_ADDRESS, type: 'pet',  name: 'Pixels Pet' },
                { addr: LAND_CONTRACT_ADDRESS, type: 'land', name: 'Pixels Farm Land' }
              ];
              for (var ci = 0; ci < tryContracts.length; ci++) {
                try {
                  var tryUrl = 'https://deep-index.moralis.io/api/v2.2/nft/' + tryContracts[ci].addr + '/' + l.token_id + '?chain=ronin&format=decimal&normalizeMetadata=true';
                  var tryResp = await axios.get(tryUrl, { headers: { 'X-API-Key': MORALIS_KEY }, timeout: 8000 });
                  if (tryResp.data && tryResp.data.token_id) {
                    contractToTry = tryContracts[ci].addr;
                    l.contract_address = contractToTry;
                    l.asset_type       = tryContracts[ci].type;
                    db.run('UPDATE rental_listings SET contract_address=?, asset_type=? WHERE token_id=? AND (contract_address IS NULL OR contract_address=\'\') ',
                      [contractToTry, tryContracts[ci].type, l.token_id], function(){});
                    break;
                  }
                } catch(e) {}
              }
            }
            if (!contractToTry) return;

            var url = 'https://deep-index.moralis.io/api/v2.2/nft/' + contractToTry + '/' + l.token_id + '?chain=ronin&format=decimal&normalizeMetadata=true';
            var resp = await axios.get(url, { headers: { 'X-API-Key': MORALIS_KEY }, timeout: 8000 });
            var nftData = resp.data;
            var img = '';
            if (nftData.normalized_metadata && nftData.normalized_metadata.image) {
              img = resolveImageUrl(nftData.normalized_metadata.image);
            }
            if (!img) return;
            var name   = (nftData.normalized_metadata && nftData.normalized_metadata.name) || l.nft_name || ('Asset #' + l.token_id);
            var attrs  = (nftData.normalized_metadata && nftData.normalized_metadata.attributes) || [];
            var attrsStr = attrs.length ? JSON.stringify(attrs) : '';
            l.nft_image  = img;
            l.nft_name   = name;
            l.nft_traits = attrsStr;
            db.run('UPDATE rental_listings SET nft_image=?, nft_name=?, nft_traits=? WHERE token_id=?',
              [img, name, attrsStr, l.token_id], function(){});
            console.log('[rental] Backfilled: #' + l.token_id + ' (' + l.asset_type + ')');
            bustListingsCache();
          } catch(e) {
            console.warn('[rental] Backfill failed for #' + l.token_id + ':', e.message);
          }
        });
      }
    );
  } catch(e) {
    console.warn('[rental] Startup job failed:', e.message);
  }
}, 12000); // 12s after boot — let DB fully settle first

module.exports = router;



// ── DELETE /rental/api/listing/:tokenId ──────────────────────
router.delete('/api/listing/:tokenId', function(req, res) {
  var tokenId       = req.params.tokenId;
  var lenderAddress = (req.body.lender_address || '').toLowerCase();
  if (!tokenId || !lenderAddress) return res.status(400).json({ error: 'token_id and lender_address required' });

  db.get(
    "SELECT * FROM rental_listings WHERE token_id = ? AND LOWER(lender_address) = LOWER(?) AND status IN ('active','rented')",
    [tokenId, lenderAddress],
    function(err, row) {
      if (err)  return res.status(500).json({ error: err.message });
      if (!row) return res.status(404).json({ error: 'Listing not found or not yours' });
      if (row.status === 'rented') return res.status(400).json({ error: 'Cannot delete while actively rented' });

      db.run(
        "UPDATE rental_listings SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE token_id = ? AND LOWER(lender_address) = LOWER(?)",
        [tokenId, lenderAddress],
        function(delErr) {
          if (delErr) return res.status(500).json({ error: delErr.message });
          bustListingsCache();
          console.log('[rental] Listing #' + tokenId + ' deleted by ' + lenderAddress);
          res.json({ success: true });
        }
      );
    }
  );
});

// ── PATCH /rental/api/listing/:tokenId ───────────────────────
router.patch('/api/listing/:tokenId', function(req, res) {
  var tokenId       = req.params.tokenId;
  var lenderAddress = (req.body.lender_address || '').toLowerCase();
  var dailyPrice    = req.body.daily_price;
  var maxDuration   = parseInt(req.body.max_duration_days) || null;
  var payoutWallet  = (req.body.payout_wallet || '').toLowerCase().trim();

  if (!tokenId || !lenderAddress) return res.status(400).json({ error: 'token_id and lender_address required' });

  db.get(
    "SELECT * FROM rental_listings WHERE token_id = ? AND LOWER(lender_address) = LOWER(?) AND status = 'active'",
    [tokenId, lenderAddress],
    function(err, row) {
      if (err)  return res.status(500).json({ error: err.message });
      if (!row) return res.status(404).json({ error: 'Active listing not found or not yours' });

      var updates = [];
      var params  = [];
      if (dailyPrice)  { updates.push('daily_price = ?');       params.push(String(dailyPrice)); }
      if (maxDuration) { updates.push('max_duration_days = ?'); params.push(maxDuration); }
      if (payoutWallet){ updates.push('payout_wallet = ?');     params.push(payoutWallet); }
      if (!updates.length) return res.status(400).json({ error: 'Nothing to update' });
      updates.push('updated_at = CURRENT_TIMESTAMP');
      params.push(tokenId, lenderAddress);

      db.run(
        'UPDATE rental_listings SET ' + updates.join(', ') + ' WHERE token_id = ? AND LOWER(lender_address) = LOWER(?)',
        params,
        function(upErr) {
          if (upErr) return res.status(500).json({ error: upErr.message });
          bustListingsCache();
          res.json({ success: true });
        }
      );
    }
  );
});
