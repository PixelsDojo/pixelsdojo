import { Router, Request, Response } from "express";
import { listCatalogRows, countCatalogRows } from "../db/database";
import { rebuildCatalogIfNeeded } from "../services/gameCatalog";
import type { CatalogRow } from "../db/database";
import { siteNavHtml, SITE_NAV_CSS, SITE_NAV_JS } from "./navUtils";

const router = Router();

// ---------------------------------------------------------------------------
// Skill metadata — display order, label, emoji
// ---------------------------------------------------------------------------

const SKILL_META: Record<string, { label: string; emoji: string; order: number }> = {
  farming:      { label: "Farming",      emoji: "🌾", order: 1  },
  mining:       { label: "Mining",       emoji: "⛏️", order: 2  },
  forestry:     { label: "Forestry",     emoji: "🌲", order: 3  },
  exploration:  { label: "Fishing",      emoji: "🎣", order: 4  },
  petcare:      { label: "Animal Care",  emoji: "🐄", order: 5  },
  woodwork:     { label: "Woodwork",     emoji: "🌳", order: 6  },
  stoneshaping: { label: "Stoneshaping", emoji: "🗿", order: 7  },
  metalworking: { label: "Metalworking", emoji: "🔨", order: 8  },
  cooking:      { label: "Cooking",      emoji: "🍳", order: 9  },
  business:     { label: "Business",     emoji: "💼", order: 10 },
  overall:      { label: "General",      emoji: "⚗️", order: 11 },
};

const LAND_SHORT: Record<string, string> = {
  WATER: "Water", GRASS: "Grass", SPACE: "Space", LAND: "Grass",
};

const ROMAN: Record<number, string> = { 1: "I", 2: "II", 3: "III", 4: "IV", 5: "V" };
function toRoman(n: number | null | undefined): string {
  return n != null ? (ROMAN[n] ?? String(n)) : "";
}

// ---------------------------------------------------------------------------
// Item icon (emoji, since no sprite URLs are stored)
// ---------------------------------------------------------------------------

function itemIcon(row: CatalogRow): string {
  if (row.category === "crop" || row.category === "seed") {
    if (!row.land_type) return "🌱";
    switch (row.land_type.toUpperCase()) {
      case "WATER":          return "🌊";
      case "GRASS": case "LAND": return "🌿";
      case "SPACE":          return "🌌";
    }
  }
  if (row.category === "gathered") {
    if (row.industry === "mine")           return "⛏️";
    if (row.industry === "forestry")       return "🌳";
    if (row.industry === "fishing")        return "🐟";
    if (row.industry === "animal product") return "🐾";
    if (row.industry === "slug")           return "🐛";
  }
  if (row.category === "crafted") {
    return SKILL_META[row.skill ?? ""]?.emoji ?? "⚒️";
  }
  if (row.category === "tool") {
    if (row.tool_type === "axe")          return "🌳";
    if (row.tool_type === "pickaxe")      return "⛏️";
    if (row.tool_type === "shears")       return "✂️";
    if (row.tool_type === "fishing_rod")  return "🎣";
    return "🔧";
  }
  return "📦";
}

// ---------------------------------------------------------------------------
// Detail column: "Shears T2", "Pickaxe T3", station name, etc.
// ---------------------------------------------------------------------------

function buildDetail(row: CatalogRow): string {
  const cat = row.category ?? "";
  if (cat === "crop" || cat === "seed") {
    const t = row.tool_min_tier;
    return t != null ? `Shears T${t}` : "";
  }
  if (cat === "gathered") {
    if (row.tool_type && row.tool_min_tier != null) {
      const name = row.tool_type === "pickaxe" ? "Pickaxe"
                 : row.tool_type === "axe"     ? "Axe"
                 : row.tool_type;
      return `${name} T${row.tool_min_tier}`;
    }
    if (row.recipe_station) return row.recipe_station;
    return "";
  }
  if (cat === "crafted") return row.recipe_station ? (
    {
      windmill: "Windmill", compost: "Compost Bin", textile_mill: "Textile Mill",
      quantum_recombinator: "Quantum Recombinator", woodwork: "Woodwork Table",
      stoneshaping: "Stoneshaping Table", metalworking: "Metalworking Station",
      cooking: "Kitchen", winery: "Winery", landbbq: "Grass BBQ",
      waterbbq: "Water BBQ", spacebbq: "Space BBQ", juicer: "Juicer",
      forge: "Forge", sushi: "Sushi Station",
    } as Record<string, string>
  )[row.recipe_station] ?? row.recipe_station.replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase()) : "";
  if (cat === "tool") {
    const t = row.tool_min_tier;
    const typeLabel = row.tool_type === "fishing_rod" ? "Fishing Rod" :
      row.tool_type ? row.tool_type.charAt(0).toUpperCase() + row.tool_type.slice(1) : "Tool";
    return t != null ? `${typeLabel} T${t}` : typeLabel;
  }
  return "";
}

// ---------------------------------------------------------------------------
// Data types returned by /api/unlock-guide-data
// ---------------------------------------------------------------------------

export interface UnlockItem {
  itemId:   string;
  name:     string;
  icon:     string;
  category: string;
  industry: string | null;
  tier:     string;
  level:    number | null;
  landType: string | null;
  detail:   string;
}

export interface SkillGroup {
  key:   string;
  label: string;
  emoji: string;
  order: number;
  items: UnlockItem[];
}

// ---------------------------------------------------------------------------
// Build groups from catalog
// ---------------------------------------------------------------------------

async function buildSkillGroups(): Promise<SkillGroup[]> {
  if (countCatalogRows() === 0) await rebuildCatalogIfNeeded();

  const rows = listCatalogRows().filter(
    (r) => r.category !== null && r.category !== "retired" && r.skill !== null
       && r.category !== "seed",  // seeds duplicate crops — show only the crop itself
  );

  const grouped = new Map<string, UnlockItem[]>();

  for (const row of rows) {
    const skill = row.skill!;
    if (!grouped.has(skill)) grouped.set(skill, []);
    grouped.get(skill)!.push({
      itemId:   row.item_id,
      name:     row.display_name,
      icon:     itemIcon(row),
      category: row.category ?? "",
      industry: row.industry,
      tier:     toRoman(row.tier),
      level:    row.level_required,
      landType: row.land_type ? (LAND_SHORT[row.land_type.toUpperCase()] ?? row.land_type) : null,
      detail:   buildDetail(row),
    });
  }

  // Sort each skill group: level asc (null→0), then name asc
  for (const items of grouped.values()) {
    items.sort((a, b) => {
      const la = a.level ?? 0, lb = b.level ?? 0;
      if (la !== lb) return la - lb;
      return a.name.localeCompare(b.name);
    });
  }

  return [...grouped.entries()]
    .map(([key, items]) => {
      const m = SKILL_META[key] ?? { label: key, emoji: "📦", order: 99 };
      return { key, label: m.label, emoji: m.emoji, order: m.order, items };
    })
    .sort((a, b) => a.order !== b.order ? a.order - b.order : a.label.localeCompare(b.label));
}

// ---------------------------------------------------------------------------
// GET /api/unlock-guide-data
// ---------------------------------------------------------------------------

router.get("/api/unlock-guide-data", async (_req: Request, res: Response) => {
  try {
    const groups = await buildSkillGroups();
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json({ skills: groups });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// ---------------------------------------------------------------------------
// GET /unlock-guide  — HTML page
// Shell only; data fetched client-side from /api/unlock-guide-data.
// ---------------------------------------------------------------------------

const UNLOCK_GUIDE_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Unlock Guide &middot; Pixels Dojo</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Press+Start+2P&display=swap" rel="stylesheet">
<style>
:root{--bg:#0a0e1a;--card:#0f1628;--border:#1e2a4a;--cyan:#00ffff;--yellow:#edff84;--green:#41e114;--text:#e8e9f0;--muted:#8b8fa8;--detail:#0d1220;--glow:rgba(0,255,255,0.18)}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,sans-serif;font-size:16px;line-height:1.5}
a{color:var(--cyan);text-decoration:none}
a:hover{text-decoration:underline}
${SITE_NAV_CSS}

/* ── Page header ── */
.pg-header{background:var(--card);border-bottom:2px solid var(--border);padding:14px 16px}
.pg-title{font-family:"Press Start 2P",monospace;font-size:12px;color:var(--cyan);margin-bottom:10px;line-height:1.5}
.pg-meta{font-size:13px;color:var(--muted);margin-bottom:10px}
#search{background:var(--bg);border:1px solid var(--border);color:var(--text);padding:10px 14px;border-radius:8px;font-size:16px;width:100%;max-width:420px;transition:border-color .15s,box-shadow .15s}
#search:focus{outline:none;border-color:var(--cyan);box-shadow:0 0 8px var(--glow)}

/* ── Skill tabs ── */
.tabs-outer{background:var(--card);border-bottom:2px solid var(--border)}
.tabs-scroll{overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:none}
.tabs-scroll::-webkit-scrollbar{display:none}
.tabs{display:flex;gap:0;padding:0 12px;white-space:nowrap;min-width:max-content}
.tab{background:none;border:none;border-bottom:3px solid transparent;font-size:13px;padding:10px 14px;cursor:pointer;color:var(--muted);transition:color .15s,border-color .15s;font-family:inherit;white-space:nowrap}
.tab:hover{color:var(--text)}
.tab.active{color:var(--cyan);border-bottom-color:var(--cyan)}
.tab-cnt{font-size:11px;color:var(--muted);margin-left:4px}

/* ── Count bar ── */
.count-bar{padding:7px 16px;font-size:13px;color:var(--muted);background:var(--card);border-bottom:1px solid var(--border)}

/* ── Table ── */
.table-wrap{overflow-x:auto;padding:0 0 80px}
table{width:100%;border-collapse:collapse;min-width:480px}
th{background:var(--card);position:sticky;top:0;z-index:1;padding:9px 12px;text-align:left;font-size:12px;color:var(--muted);border-bottom:1px solid var(--border);white-space:nowrap}
.mr td{padding:11px 12px;border-bottom:1px solid var(--border);font-size:15px;vertical-align:middle}
.mr:hover td{background:#111726}
.lv{font-variant-numeric:tabular-nums;font-weight:600;color:var(--green);min-width:40px}
.lv-any{color:var(--muted);font-weight:normal}
.name-cell a{color:var(--text)}
.name-cell a:hover{color:var(--cyan)}
.icon-em{margin-right:6px;font-size:16px}
.tier{text-align:center;color:var(--muted);font-size:13px}
.detail{font-size:13px;color:var(--muted)}
.land-tag{display:inline-block;padding:2px 7px;border-radius:6px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.4px}
.lt-water{background:#0d3a5c;color:#60d8ff}
.lt-grass{background:#1a3d1a;color:#78e878}
.lt-space{background:#1a0a3a;color:#c878ff}
.loading{padding:40px 20px;text-align:center;color:var(--muted)}
.err-msg{padding:20px;color:#f87171}

@media(max-width:640px){
  .pg-title{font-size:9px}
  .mr td{padding:10px 10px;font-size:14px}
}
</style>
</head>
<body>

${siteNavHtml("unlock-guide")}

<div class="pg-header">
  <div class="pg-title">Unlock Guide</div>
  <div class="pg-meta">Every item &amp; recipe, grouped by skill, sorted by unlock level.</div>
  <input type="search" id="search" placeholder="Search items&hellip;" autocomplete="off" spellcheck="false">
</div>

<div class="tabs-outer">
  <div class="tabs-scroll"><div class="tabs" id="tabs"></div></div>
</div>
<div class="count-bar" id="countBar">Loading&hellip;</div>

<div class="table-wrap">
<table id="tbl">
<thead id="thead"><tr><th>Level</th><th>Item</th><th>Tier</th><th>Details</th><th>Land</th></tr></thead>
<tbody id="tbody"><tr><td colspan="5" class="loading">Loading guide data&hellip;</td></tr></tbody>
</table>
</div>

<script>
var ALL = [];
var activeKey = "";
var searchQ = "";

function esc(s){ return String(s||"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;"); }

function landTag(lt){
  if(!lt) return "";
  var cls = "land-tag lt-" + lt.toLowerCase();
  return '<span class="' + cls + '">' + esc(lt) + "</span>";
}

function lvCell(lvl){
  if(lvl == null || lvl === 0) return '<td class="lv lv-any">—</td>';
  return '<td class="lv">' + lvl + "</td>";
}

function renderTable(group, q){
  var items = group ? group.items.slice() : [];
  if(q){ var lq = q.toLowerCase(); items = items.filter(function(it){ return it.name.toLowerCase().indexOf(lq) >= 0; }); }

  var rows = "";
  for(var i = 0; i < items.length; i++){
    var it = items[i];
    var link = "/catalog#q=" + encodeURIComponent(it.name);
    rows += "<tr class='mr'>";
    rows += lvCell(it.level);
    rows += '<td class="name-cell"><a href="' + link + '"><span class="icon-em">' + it.icon + "</span>" + esc(it.name) + "</a></td>";
    rows += '<td class="tier">' + (it.tier ? esc(it.tier) : "—") + "</td>";
    rows += '<td class="detail">' + esc(it.detail || "") + "</td>";
    rows += "<td>" + landTag(it.landType) + "</td>";
    rows += "</tr>";
  }

  document.getElementById("tbody").innerHTML = rows ||
    '<tr><td colspan="5" style="padding:20px;color:var(--muted);text-align:center">No items match.</td></tr>';

  var total = group ? group.items.length : 0;
  document.getElementById("countBar").textContent = q
    ? (items.length + " of " + total + ' items matching "' + q + '"')
    : (total + " items");
}

function switchTab(key){
  activeKey = key;
  var group = null;
  for(var i = 0; i < ALL.length; i++){ if(ALL[i].key === key){ group = ALL[i]; break; } }
  document.querySelectorAll(".tab").forEach(function(t){ t.classList.remove("active"); });
  var btn = document.querySelector('.tab[data-key="' + key + '"]');
  if(btn) btn.classList.add("active");
  renderTable(group, searchQ);
}

document.getElementById("search").addEventListener("input", function(){
  searchQ = this.value.trim();
  var group = null;
  for(var i = 0; i < ALL.length; i++){ if(ALL[i].key === activeKey){ group = ALL[i]; break; } }
  renderTable(group, searchQ);
});

function init(data){
  ALL = data.skills || [];
  var tabsEl = document.getElementById("tabs");
  var html = "";
  for(var i = 0; i < ALL.length; i++){
    var s = ALL[i];
    html += '<button class="tab" data-key="' + s.key + '">' +
      '<span>' + s.emoji + ' ' + esc(s.label) + '</span>' +
      '<span class="tab-cnt">' + s.items.length + '</span>' +
      '</button>';
  }
  tabsEl.innerHTML = html;
  tabsEl.querySelectorAll(".tab").forEach(function(btn){
    btn.addEventListener("click", function(){ switchTab(this.getAttribute("data-key")); });
  });
  if(ALL.length) switchTab(ALL[0].key);
}

fetch("/api/unlock-guide-data")
  .then(function(r){ return r.json(); })
  .then(init)
  .catch(function(err){
    document.getElementById("tbody").innerHTML =
      '<tr><td colspan="5" class="err-msg">Failed to load: ' + esc(String(err)) + "</td></tr>";
  });

${SITE_NAV_JS}
</script>
</body>
</html>`;

router.get("/unlock-guide", (_req: Request, res: Response) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=300");
  res.send(UNLOCK_GUIDE_HTML);
});

export default router;
