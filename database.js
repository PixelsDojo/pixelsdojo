const sqlite3 = require('sqlite3').verbose();
const bcrypt  = require('bcrypt');
const fs      = require('fs');
const path    = require('path');

// Ensure the persistent data directory exists BEFORE opening the DB.
// On Railway, /app/data is the mounted volume but the directory may not
// exist on the very first boot — without this, SQLite throws CANTOPEN,
// Node exits, Railway restarts it, and a brand new empty DB is created
// wiping all data on every fresh deploy.
const isProd  = process.env.NODE_ENV === 'production';
const dataDir = '/app/data';
if (isProd && !fs.existsSync(dataDir)) {
  try { fs.mkdirSync(dataDir, { recursive: true }); console.log('Created data dir:', dataDir); }
  catch(e) { console.warn('Could not create data dir:', e.message); }
}

const dbPath = isProd ? '/app/data/pixels-dojo.db' : './pixels-dojo.db';

const db = new sqlite3.Database(dbPath, (err) => {
  if (err) {
    console.error('Database open failed:', err.message);
    process.exit(1);
  }
  console.log(`Connected to DB (${dbPath === '/app/data/pixels-dojo.db' ? 'persistent file on Railway' : 'local file'})`);
});

db.serialize(() => {
  // Users
  db.run(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE,
    email TEXT UNIQUE,
    password TEXT,
    display_name TEXT,
    bio TEXT,
    profile_image TEXT DEFAULT '/images/default-avatar.png',
    is_admin BOOLEAN DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`ALTER TABLE users ADD COLUMN is_contributor BOOLEAN DEFAULT 0;`, (err) => {
    if (err && !err.message.includes('duplicate column name')) {
      console.error('Error adding is_contributor column:', err.message);
    } else { console.log('is_contributor column ready (already exists or added)'); }
  });

  db.run(`ALTER TABLE users ADD COLUMN social_links TEXT;`, (err) => {
    if (err && !err.message.includes('duplicate column name')) {
      console.error('Error adding social_links column:', err.message);
    } else { console.log('social_links column ready (already exists or added)'); }
  });

  db.run(`ALTER TABLE users ADD COLUMN tip_address TEXT;`, (err) => {
    if (err && !err.message.includes('duplicate column name')) {
      console.error('Error adding tip_address column:', err.message);
    } else { console.log('tip_address column ready (already exists or added)'); }
  });

  // Wiki Pages
  db.run(`CREATE TABLE IF NOT EXISTS pages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT UNIQUE,
    title TEXT,
    content TEXT,
    category TEXT,
    difficulty TEXT CHECK(difficulty IN ('Beginner', 'Intermediate', 'Advanced')) DEFAULT 'Beginner',
    screenshots TEXT,
    summary TEXT,
    pro_tips TEXT,
    author_id INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(author_id) REFERENCES users(id)
  )`);

  // Add columns to pages table
  const pageColumns = [
    [`ALTER TABLE pages ADD COLUMN views INTEGER DEFAULT 0;`, 'views'],
    [`ALTER TABLE pages ADD COLUMN upvotes INTEGER DEFAULT 0;`, 'upvotes'],
    [`ALTER TABLE pages ADD COLUMN downvotes INTEGER DEFAULT 0;`, 'downvotes'],
    [`ALTER TABLE pages ADD COLUMN expires_on TEXT;`, 'expires_on'],
    [`ALTER TABLE pages ADD COLUMN event_location TEXT;`, 'event_location'],
    // ✅ Draft/published status
    [`ALTER TABLE pages ADD COLUMN status TEXT DEFAULT 'published';`, 'status'],
    // SEO keywords (used by the Pixin wiki door; shown as <meta name="keywords"> when set)
    ['ALTER TABLE pages ADD COLUMN keywords TEXT;', 'keywords'],
  ];

  pageColumns.forEach(([sql, name]) => {
    db.run(sql, (err) => {
      if (err && !err.message.includes('duplicate column name')) {
        console.error(`Error adding ${name} column:`, err.message);
      } else { console.log(`${name} column ready (already exists or added)`); }
    });
  });

  // Pixin wiki door: one row per call (never the token). Additive only.
  db.run('CREATE TABLE IF NOT EXISTS pixin_door_audit (' +
    'id INTEGER PRIMARY KEY AUTOINCREMENT, ' +
    'ts DATETIME DEFAULT CURRENT_TIMESTAMP, ' +
    'action TEXT, detail TEXT, ip TEXT, ok INTEGER, idem TEXT)');
  db.run('CREATE INDEX IF NOT EXISTS idx_pixin_door_audit_action ON pixin_door_audit(action, ts)');
  db.run('CREATE INDEX IF NOT EXISTS idx_pixin_door_audit_idem ON pixin_door_audit(idem)');

  // Pixin transcript inbox: the owner pastes an AMA transcript in /admin, Pixin collects it through the door and it is deleted. Additive only.
  db.run('CREATE TABLE IF NOT EXISTS pixin_inbox (' +
    'id INTEGER PRIMARY KEY AUTOINCREMENT, ' +
    'created DATETIME DEFAULT CURRENT_TIMESTAMP, ' +
    'kind TEXT, ref TEXT, title TEXT, body TEXT)');
  // files that come with an inbox item (a Word article, its pictures); deleted with the item when Pixin confirms
  db.run('CREATE TABLE IF NOT EXISTS pixin_files (' +
    'id INTEGER PRIMARY KEY AUTOINCREMENT, ' +
    'inbox_id INTEGER, name TEXT, mime TEXT, size INTEGER, data BLOB)');
  db.run('CREATE INDEX IF NOT EXISTS idx_pixin_files_inbox ON pixin_files(inbox_id)');
  // where the owner wants a picture in her article ("under: The new backpack") and its caption; additive only, an existing column is fine
  [['ALTER TABLE pixin_files ADD COLUMN where_text TEXT', 'where_text'], ['ALTER TABLE pixin_files ADD COLUMN caption TEXT', 'caption']].forEach(function(c) {
    db.run(c[0], function(err) {
      if (err && !String(err.message).includes('duplicate column name')) console.error('Error adding pixin_files.' + c[1] + ':', err.message);
    });
  });
  // small key/value state Pixin publishes for the admin page (the AMAs waiting for a transcript)
  db.run('CREATE TABLE IF NOT EXISTS pixin_state (' +
    'key TEXT PRIMARY KEY, value TEXT, updated DATETIME DEFAULT CURRENT_TIMESTAMP)');

  // Suggested edits to existing pages: Pixin proposes (door), the owner approves or rejects in /admin/suggestions. Additive only.
  db.run('CREATE TABLE IF NOT EXISTS page_suggestions (' +
    'id INTEGER PRIMARY KEY AUTOINCREMENT, ' +
    'page_id INTEGER, slug TEXT, kind TEXT, find_text TEXT, replace_text TEXT, anchor_text TEXT, new_text TEXT, new_summary TEXT, reason TEXT, ' +
    "status TEXT DEFAULT 'pending', idem TEXT, note TEXT, " +
    'created_at DATETIME DEFAULT CURRENT_TIMESTAMP, decided_at DATETIME)');
  db.run('CREATE INDEX IF NOT EXISTS idx_page_suggestions_status ON page_suggestions(status, created_at)');

  // In-page Translate cache: each unique English chunk is translated once per language. Additive only.
  db.run('CREATE TABLE IF NOT EXISTS page_translations (' +
    'hash TEXT NOT NULL, lang TEXT NOT NULL, translated_text TEXT NOT NULL, ' +
    'updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (hash, lang))');

  // Verified Pixels creators and their in-game creator codes. Pixin reads the active rows
  // through GET /api/pixin/creator-codes so event wikis can credit every player and code. Additive only.
  db.run('CREATE TABLE IF NOT EXISTS creator_codes (' +
    'id INTEGER PRIMARY KEY AUTOINCREMENT, ' +
    'x_handle TEXT NOT NULL UNIQUE, ' +
    'display_name TEXT, ' +
    'creator_code TEXT, ' +
    "platform TEXT DEFAULT 'x', " +
    "notes TEXT DEFAULT '', " +
    'active INTEGER DEFAULT 1, ' +
    'created_at DATETIME DEFAULT CURRENT_TIMESTAMP, ' +
    'updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)');
  db.run('CREATE INDEX IF NOT EXISTS idx_creator_codes_active ON creator_codes(active, x_handle)');

  // Likes
  db.run(`CREATE TABLE IF NOT EXISTS likes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    page_id INTEGER,
    type TEXT CHECK(type IN ('like', 'dislike')),
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, page_id),
    FOREIGN KEY(user_id) REFERENCES users(id),
    FOREIGN KEY(page_id) REFERENCES pages(id)
  )`);

  // Questions
  db.run(`CREATE TABLE IF NOT EXISTS questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT,
    email TEXT,
    question TEXT,
    page_slug TEXT,
    answered BOOLEAN DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  // NPCs
  db.run(`CREATE TABLE IF NOT EXISTS npcs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,
    location TEXT,
    description TEXT,
    image_path TEXT DEFAULT '/images/npcs/default-npc.png',
    display_order INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  // Analytics
  db.run(`CREATE TABLE IF NOT EXISTS analytics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    visitor_id TEXT,
    page_path TEXT,
    referrer TEXT,
    user_agent TEXT,
    ip_address TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE TABLE IF NOT EXISTS analytics_daily (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT UNIQUE,
    unique_visitors INTEGER DEFAULT 0,
    page_views INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  console.log('Analytics tables created');

  // Performance indexes
  db.run('CREATE INDEX IF NOT EXISTS idx_pages_status ON pages(status)');
  db.run('CREATE INDEX IF NOT EXISTS idx_pages_category ON pages(category)');
  db.run('CREATE INDEX IF NOT EXISTS idx_pages_author ON pages(author_id)');
  db.run('CREATE INDEX IF NOT EXISTS idx_analytics_created ON analytics(created_at)');
  db.run('CREATE INDEX IF NOT EXISTS idx_analytics_path ON analytics(page_path)');
  db.run('CREATE INDEX IF NOT EXISTS idx_analytics_visitor ON analytics(visitor_id)');

  // ─── Site Settings ───────────────────────────────────────────────────────────
  // Simple key/value store for site-wide settings.
  // Used by the announcement bar (key: 'announcement').
  // Value is stored as JSON: { message, link, enabled }
  db.run(`CREATE TABLE IF NOT EXISTS site_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`, (err) => {
    if (err) {
      console.error('Error creating site_settings table:', err.message);
    } else {
      console.log('site_settings table ready');
      // Seed a default announcement row (disabled, empty) if none exists
      db.run(
        `INSERT OR IGNORE INTO site_settings (key, value) VALUES (?, ?)`,
        ['announcement', JSON.stringify({ message: '', link: '/merch-nft', enabled: false })],
        (err) => {
          if (err) console.error('Error seeding announcement setting:', err.message);
          else console.log('announcement setting ready');
        }
      );
      // Pixin site publishing: default is 1-tap Telegram approval. Allowed: off | approval | auto
      db.run(
        `INSERT OR IGNORE INTO site_settings (key, value) VALUES (?, ?)`,
        ['pixin_publish_mode', 'approval'],
        (err) => {
          if (err) console.error('Error seeding pixin_publish_mode setting:', err.message);
          else console.log('pixin_publish_mode setting ready');
        }
      );
    }
  });

  const adminPassword = bcrypt.hashSync('changeme123', 10);
  db.run(`INSERT OR IGNORE INTO users (username, email, password, display_name, bio, profile_image, is_admin)
    VALUES (?, ?, ?, ?, ?, ?, 1)`,
    ['lizzysims', 'lizzylizzysims@gmail.com', adminPassword, 'Lizzy Sims',
     'Lizzy Sims hailing from Lovely Lalaland, loves her family, her dire-bunny Buck and excellent coffee. An avid reader, artist, designer, carpenter and pixel player, she hopes to tame a crow before the end of the year.',
     '/images/lizzysims_profile_1.png']
  );
});

module.exports = db;
console.log('NPCs and tables seeded OK!');
console.log('All tables created without errors');
