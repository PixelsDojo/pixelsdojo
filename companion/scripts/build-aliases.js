// Rebuilds the "generated" part of static/aliases.json from the game catalog.
//
//   npm run build && npm run build:aliases
//
// The "curated" part (YOUR words) is never touched: edit it by hand. When the file
// has no curated section yet, the starter words below are written once.
// Every curated name is checked against the catalog; a name that does not exist is
// reported and left in place for you to fix.
process.env.DATABASE_PATH = ":memory:";
process.env.PIXELS_SERVER = "http://127.0.0.1:9";            // use the bundled game data, no network
const fs = require("fs");
const path = require("path");
const dist = path.join(__dirname, "..", "dist");
const db = require(path.join(dist, "db", "database"));
const lib = require(path.join(dist, "services", "gameLibrary"));
const cat = require(path.join(dist, "services", "gameCatalog"));
const { STOPWORDS, normalizeText, singular } = require(path.join(dist, "services", "text"));

// Words players use that are not (part of) any item name. Values are exact catalog names.
const STARTER_CURATED = {
  "iron": ["Irontite Ore"], "iron ore": ["Irontite Ore"], "iron bar": ["Irontite Bar"],
  "copper": ["Copperite Ore"], "copper ore": ["Copperite Ore"], "copper bar": ["Copperite Bar"],
  "bronze": ["Bronzenite Ore"], "bronze ore": ["Bronzenite Ore"], "bronze bar": ["Bronzenite Bar"],
  "plank": ["Whittlewood Plank", "Craftbark Plank", "Sawstump Plank", "Borebranch Plank", "Hammeroot Plank"],
  "planks": ["Whittlewood Plank", "Craftbark Plank", "Sawstump Plank", "Borebranch Plank", "Hammeroot Plank"],
  "wood": ["Whittlewood Log", "Craftbark Log", "Sawstump Log", "Borebranch Log", "Hammeroot Log", "Timberwood Log"],
  "wool": ["Wool Wad"],
  "milk": ["Cow Milk", "Goat Milk", "Pig Milk"],
  "bread": ["Yarnyam Bread Rolls", "Meadow Milk Grilled Bread"],
  "flour": ["Grainbow Flour"],
  "pickaxe": ["Basic Pick"], "pickaxes": ["Basic Pick"], "pick": ["Basic Pick"],
  "axe": ["Basic Axe"], "axes": ["Basic Axe"],
  "shears": ["Basic Shears"],
  "clayum": ["Clayum Matrix"], "clay": ["Clayum Matrix"],
};

const MAX_FAMILY = 12;      // a word shared by more items than this is too generic to be an alias
const TIER_WORDS = new Set(["beginner", "basic", "improved", "refined", "elite", "master", "tier", "more", "durable", "better", "even", "fine", "red", "blue", "green", "pink", "mixed", "small", "large", "giant", "mini", "miniature", "pile", "stack", "batch", "big"]);

(async () => {
  lib.seedLocaleFromFile();
  await cat.rebuildCatalogIfNeeded(true);
  const rows = db.listCatalogRows().filter((r) => r.category && r.category !== "retired" && ["crop", "seed", "gathered", "crafted", "tool"].includes(r.category));
  const exact = new Set(db.listCatalogRows().map((r) => normalizeText(r.display_name)));
  const order = { gathered: 0, crop: 0, seed: 1, crafted: 2, tool: 3 };

  const families = new Map();             // word -> Set(display names)
  const add = (word, name) => { if (!families.has(word)) families.set(word, new Set()); families.get(word).add(name); };
  for (const r of rows) {
    const toks = normalizeText(r.display_name).split(" ").filter(Boolean);
    if (toks.length < 2) continue;
    add(singular(toks[0]), r.display_name);                       // material words: "clayum" -> Clayum Matrix, Clayum Brick …
    add(singular(toks[toks.length - 1]), r.display_name);         // kinds: "plank", "ore", "milk" …
  }

  const generated = {};
  for (const [word, names] of [...families.entries()].sort()) {
    if (word.length < 4 || STOPWORDS.has(word) || TIER_WORDS.has(word) || /^\d+$/.test(word)) continue;
    if (exact.has(word) || exact.has(word + "s")) continue;       // a real item has this exact name already
    const list = [...names];
    if (list.length > MAX_FAMILY) continue;
    const byName = list.map((n) => rows.find((r) => r.display_name === n)).filter(Boolean);
    // For a material word, the raw/gathered item is the one players mean
    const rawOnes = byName.filter((r) => r.category === "gathered" || r.category === "crop");
    const picked = (rawOnes.length ? rawOnes : byName).sort((a, b) => (order[a.category] - order[b.category]) || a.display_name.localeCompare(b.display_name));
    generated[word] = [...new Set(picked.map((r) => r.display_name))].slice(0, 8);
  }

  const file = path.join(__dirname, "..", "static", "aliases.json");
  let existing = {};
  try { existing = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* first run */ }
  const curated = existing.curated && typeof existing.curated === "object" ? existing.curated : STARTER_CURATED;

  const out = {
    _readme: "Player words -> real item names. Add your own words under \"curated\" (key = what players type, value = list of exact in-game item names). \"generated\" is rewritten by `npm run build && npm run build:aliases` from the game catalog; \"curated\" is never touched and wins over \"generated\". A name that is not in the catalog is skipped (and logged) so a typo cannot break anything.",
    curated,
    generated,
  };
  fs.writeFileSync(file, JSON.stringify(out, null, 2) + "\n");

  const names = new Set(db.listCatalogRows().filter((r) => r.category && r.category !== "retired").map((r) => r.display_name.toLowerCase()));
  let bad = 0;
  for (const [k, v] of Object.entries(curated)) for (const n of v) if (!names.has(String(n).toLowerCase())) { console.log("NOT IN CATALOG: \"" + k + "\" -> \"" + n + "\""); bad++; }
  console.log("aliases: " + Object.keys(curated).length + " curated, " + Object.keys(generated).length + " generated, " + bad + " problems");
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
