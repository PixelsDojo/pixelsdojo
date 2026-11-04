import { Router, Request, Response } from "express";
import { listCatalogRows, countCatalogRows } from "../db/database";
import { rebuildCatalogIfNeeded } from "../services/gameCatalog";
import { siteNavHtml, SITE_NAV_CSS, SITE_NAV_JS } from "./navUtils";

const router = Router();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ROMAN: Record<number, string> = { 1: "I", 2: "II", 3: "III", 4: "IV", 5: "V" };
function toRoman(n: number | null): string { return n != null ? (ROMAN[n] ?? String(n)) : ""; }

function fmtGrowTime(minutes: number | null): string {
  if (minutes == null) return "";
  const totalSec = Math.round(minutes * 60);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const parts: string[] = [];
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  if (s && !h) parts.push(`${s}s`);
  return parts.join(" ") || "<1s";
}

function landLabel(landType: string | null): string {
  if (!landType) return "Any land";
  const map: Record<string, string> = {
    WATER: "Water land",
    GRASS: "Grass land",
    SPACE: "Space land",
    LAND:  "Grass land",
  };
  return map[landType.toUpperCase()] ?? landType;
}

function cropIcon(landType: string | null): string {
  if (!landType) return "🌱";
  switch (landType.toUpperCase()) {
    case "WATER": return "🌊";
    case "GRASS":
    case "LAND":  return "🌿";
    case "SPACE": return "🌌";
    default:      return "🌱";
  }
}

function csvEscape(val: string | number | boolean | null | undefined): string {
  if (val == null) return "";
  const s = String(val);
  if (s.includes(",") || s.includes('"') || s.includes("\n")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

// ---------------------------------------------------------------------------
// Data builder
// ---------------------------------------------------------------------------

// Items whose seeds are made only at the Quantum Recombinator (NFT land required)
const NFT_SEED_ITEM_IDS = new Set([
  "itm_60dayflower_land",    // Terra Flower
  "itm_60dayflower_water",   // Aqua Flower
  "itm_60dayflower_space",   // Astra Flower
  "itm_hotato",              // Hotato (seeds only from Quantum Recombinator)
]);

// Woolyweed Seeds don't exist in-game (Wool Wad comes from animals)
const EXCLUDE_CROP_ITEM_IDS = new Set(["itm_woolyweedFruit"]);

interface SeedRow {
  itemId:        string;
  icon:          string;
  cropName:      string;
  seedName:      string;
  tier:          string;
  shearsTier:    string;
  farmingLevel:  string;
  seedShop:      string;  // empty if NFT-only or no store data
  seedPrice:     string;  // empty — prices aren't tracked in static data
  isNftOnly:     boolean; // true = Quantum Recombinator only
  land:          string;
  growTime:      string;
  plantEnergy:   string;
  harvestEnergy: string;
  harvestXp:     string;
}

async function buildSeedRows(): Promise<SeedRow[]> {
  if (countCatalogRows() === 0) await rebuildCatalogIfNeeded();

  const rows = listCatalogRows().filter(
    (r) => r.category === "crop" && !EXCLUDE_CROP_ITEM_IDS.has(r.item_id),
  );

  // Sort: level_required ASC (nulls last for null), then name ASC
  rows.sort((a, b) => {
    const la = a.level_required != null ? a.level_required : 9999;
    const lb = b.level_required != null ? b.level_required : 9999;
    if (la !== lb) return la - lb;
    return (a.display_name ?? "").localeCompare(b.display_name ?? "");
  });

  return rows.map((r): SeedRow => {
    const isNftOnly = NFT_SEED_ITEM_IDS.has(r.item_id);
    return {
      itemId:        r.item_id,
      icon:          cropIcon(r.land_type),
      cropName:      r.display_name,
      seedName:      r.seed_name ?? "",
      tier:          toRoman(r.tier),
      shearsTier:    toRoman(r.tool_min_tier),
      farmingLevel:  r.level_required != null ? String(r.level_required) : "",
      seedShop:      isNftOnly ? "" : (r.seed_name ? "Buck's shop" : ""),
      seedPrice:     "",
      isNftOnly,
      land:          landLabel(r.land_type),
      growTime:      fmtGrowTime(r.grow_time_minutes),
      plantEnergy:   r.plant_energy != null ? String(r.plant_energy) : "",
      harvestEnergy: r.harvest_energy != null ? String(r.harvest_energy) : "",
      harvestXp:     r.harvest_xp != null ? String(r.harvest_xp) : "",
    };
  });
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

function buildHtml(rows: SeedRow[]): string {
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

  const thead = `<tr>
      <th></th><th>Crop</th><th>Seed</th><th>Tier</th>
      <th>Shears tier</th><th>Farming level</th><th>Buy seed at</th>
      <th>Seed price</th><th>Land</th><th>Grow time</th>
      <th>Plant energy</th><th>Harvest energy</th><th>XP / harvest</th>
    </tr>`;

  const tbody = rows.map((r) => `<tr>
      <td class="icon">${r.icon}</td>
      <td class="name">${esc(r.cropName)}</td>
      <td class="seed">${esc(r.seedName)}</td>
      <td class="center">${esc(r.tier)}</td>
      <td class="center">${esc(r.shearsTier)}</td>
      <td class="center lv">${esc(r.farmingLevel)}</td>
      <td>${esc(r.seedShop)}</td>
      <td class="center">${esc(r.seedPrice)}</td>
      <td class="land">${esc(r.land)}</td>
      <td class="center">${esc(r.growTime)}</td>
      <td class="center">${esc(r.plantEnergy)}</td>
      <td class="center">${esc(r.harvestEnergy)}</td>
      <td class="center">${esc(r.harvestXp)}</td>
    </tr>`).join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Seed Table · Pixels Dojo</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Press+Start+2P&display=swap" rel="stylesheet">
<style>
:root{--bg:#0a0e1a;--card:#0f1628;--border:#1e2a4a;--cyan:#00ffff;--yellow:#edff84;--green:#41e114;--text:#e8e9f0;--muted:#8b8fa8;--glow:rgba(0,255,255,0.18)}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,sans-serif;font-size:15px;line-height:1.5}
a{color:var(--cyan);text-decoration:none}
a:hover{text-decoration:underline}
${SITE_NAV_CSS}
.pg-header{background:var(--card);border-bottom:2px solid var(--border);padding:14px 16px}
.pg-title{font-family:"Press Start 2P",monospace;font-size:12px;color:var(--cyan);margin-bottom:6px;line-height:1.5}
.pg-meta{font-size:13px;color:var(--muted)}
.table-wrap{overflow-x:auto;padding:0 0 80px}
table{width:100%;border-collapse:collapse;min-width:900px}
th{background:var(--card);position:sticky;top:0;z-index:1;padding:9px 12px;text-align:left;font-size:12px;color:var(--muted);border-bottom:1px solid var(--border);white-space:nowrap}
td{padding:11px 12px;border-bottom:1px solid var(--border);vertical-align:middle;font-size:14px}
tr:hover td{background:#111726}
.icon{font-size:16px;text-align:center;padding:0 6px}
.name{font-weight:600}
.seed{color:var(--muted)}
.center{text-align:center}
.lv{font-variant-numeric:tabular-nums;font-weight:600;color:var(--green)}
.land{white-space:nowrap}
</style>
</head>
<body>
${siteNavHtml("seed-table")}
<div class="pg-header">
  <div class="pg-title">🌾 Seed Table</div>
  <div class="pg-meta">${rows.length} crops &middot; sorted by farming level, then name &middot; <a href="/api/seed-table?format=csv">&#8659; Download CSV</a></div>
</div>
<div class="table-wrap">
<table>
<thead>${thead}</thead>
<tbody>${tbody}</tbody>
</table>
</div>
<p style="padding:12px 16px;font-size:12px;color:var(--muted)">
  Blank cells = value not in game data. Seed price not stored — check Buck&apos;s shop in-game.
  Data from Pixels Online game library, updated automatically.
</p>
<script>${SITE_NAV_JS}</script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

const CSV_COLS: Array<{ header: string; key: keyof SeedRow }> = [
  { header: "Crop",           key: "cropName"      },
  { header: "Seed",           key: "seedName"       },
  { header: "Tier",           key: "tier"           },
  { header: "Shears Tier",    key: "shearsTier"     },
  { header: "Farming Level",  key: "farmingLevel"   },
  { header: "Buy Seed At",    key: "seedShop"       },
  { header: "Seed Price",     key: "seedPrice"      },
  { header: "Land",           key: "land"           },
  { header: "Grow Time",      key: "growTime"       },
  { header: "Plant Energy",   key: "plantEnergy"    },
  { header: "Harvest Energy", key: "harvestEnergy"  },
  { header: "XP / Harvest",   key: "harvestXp"      },
];

function buildCsv(rows: SeedRow[]): string {
  const header = CSV_COLS.map((c) => csvEscape(c.header)).join(",");
  const body   = rows.map((r) => CSV_COLS.map((c) => csvEscape(r[c.key])).join(",")).join("\n");
  return `${header}\n${body}`;
}

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

router.get("/api/seed-table", async (req: Request, res: Response) => {
  try {
    const rows = await buildSeedRows();
    const fmt  = (req.query.format as string | undefined)?.toLowerCase();

    if (fmt === "json") {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=300");
      return res.json({ seeds: rows });
    }

    if (fmt === "csv") {
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="pixels-seeds.csv"');
      res.setHeader("Cache-Control", "public, max-age=300");
      return res.send(buildCsv(rows));
    }

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.send(buildHtml(rows));
  } catch (err) {
    res.status(500).send(`<pre>${String(err)}</pre>`);
  }
});

export default router;
