import { Router, Request, Response } from "express";
import { listCatalogRows, countCatalogRows, getCatalogMeta, getAllMarketPrices } from "../db/database";
import { rebuildCatalogIfNeeded } from "../services/gameCatalog";
import type { CatalogRow, MarketPriceRow } from "../db/database";
import { siteNavHtml, SITE_NAV_CSS, SITE_NAV_JS } from "./navUtils";

const router = Router();

// ---------------------------------------------------------------------------
// Shared: ensure catalog is populated before serving
// ---------------------------------------------------------------------------

async function ensureCatalog(): Promise<void> {
  if (countCatalogRows() === 0) {
    await rebuildCatalogIfNeeded();
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatRecipeInputs(recipeInputsJson: string | null): string {
  if (!recipeInputsJson) return "";
  try {
    const inputs: Array<{ id: string; name: string; qty: number }> = JSON.parse(recipeInputsJson);
    return inputs.map((i) => `${i.qty}x ${i.name}`).join("; ");
  } catch {
    return "";
  }
}

function formatAllRecipes(allRecipesJson: string | null, displayName: string, outputQty: number | null): string {
  if (!allRecipesJson) return "";
  try {
    const recipes: Array<{
      achId: string;
      station: string | null;
      levelRequired: number | null;
      inputs: Array<{ id: string; name: string; qty: number }>;
      outputQty: number;
      isEvent: number;
    }> = JSON.parse(allRecipesJson);
    return recipes.map((r, i) => {
      const ingStr = r.inputs.map((x) => `${x.qty}x ${x.name}`).join("+");
      return `[${i + 1}] ${ingStr} → ${r.outputQty}x${r.station ? ` @${r.station}` : ""}${r.levelRequired ? ` lv${r.levelRequired}` : ""}${r.isEvent ? " [event]" : ""}`;
    }).join(" | ");
  } catch {
    return "";
  }
}

function rowToFlat(row: CatalogRow) {
  const primaryRecipe = formatRecipeInputs(row.recipe_inputs);
  const allRecipes = formatAllRecipes(row.all_recipes, row.display_name, row.recipe_output_qty);
  return {
    item_id:          row.item_id,
    display_name:     row.display_name,
    category:         row.category ?? "",
    industry:         row.industry ?? "",
    tier:             row.tier ?? "",
    skill:            row.skill ?? "",
    level_required:   row.level_required ?? "",
    // Crop fields
    seed_name:        row.seed_name ?? "",
    grow_time_min:    row.grow_time_minutes ?? "",
    plant_energy:     row.plant_energy ?? "",
    harvest_energy:   row.harvest_energy ?? "",
    harvest_xp:       row.harvest_xp ?? "",
    // Tool fields
    tool_type:        row.tool_type ?? "",
    tool_min_tier:    row.tool_min_tier ?? "",
    // Crafting fields
    recipe_station:   row.recipe_station ?? "",
    recipe_inputs:    primaryRecipe,
    recipe_output_qty: row.recipe_output_qty ?? "",
    craft_time_min:   row.craft_time_minutes ?? "",
    craft_energy:     row.craft_energy ?? "",
    craft_xp:         row.craft_xp ?? "",
    is_event_recipe:      row.is_event_recipe ? "yes" : "",
    all_recipes_count:    row.all_recipes ? (JSON.parse(row.all_recipes) as unknown[]).length : "",
    all_recipes:          allRecipes,
    land_type:            row.land_type ?? "",
    recipe_unlock_item:   (row as any).recipe_unlock_item ?? "",
    recipe_unlock_source: (row as any).recipe_unlock_source ?? "",
    library_ver:          row.library_ver ?? "",
    updated_at:           new Date(row.updated_at).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// GET /catalog.json  — excludes unclassified (null-category) items
// ---------------------------------------------------------------------------

router.get("/catalog.json", async (_req: Request, res: Response) => {
  try {
    await ensureCatalog();
    const meta = getCatalogMeta();
    const rows = listCatalogRows().filter((r) => r.category !== null);
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json({
      meta: {
        library_ver: meta?.library_ver ?? null,
        item_count:  meta?.item_count  ?? rows.length,
        generated_at: new Date().toISOString(),
        source: "Pixels Online game library",
      },
      items: rows.map(rowToFlat),
    });
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// ---------------------------------------------------------------------------
// GET /catalog.csv  — excludes unclassified (null-category) items
// ---------------------------------------------------------------------------

const CSV_HEADERS = [
  "item_id", "display_name", "category", "industry", "tier", "skill", "level_required",
  "seed_name", "grow_time_min", "plant_energy", "harvest_energy", "harvest_xp",
  "recipe_station", "recipe_inputs", "recipe_output_qty", "craft_time_min",
  "craft_energy", "craft_xp", "is_event_recipe", "all_recipes_count", "all_recipes",
  "land_type", "library_ver", "updated_at",
];

function csvEscape(val: unknown): string {
  const s = String(val ?? "");
  if (s.includes(",") || s.includes('"') || s.includes("\n")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

router.get("/catalog.csv", async (_req: Request, res: Response) => {
  try {
    await ensureCatalog();
    const rows = listCatalogRows().filter((r) => r.category !== null);
    const lines: string[] = [CSV_HEADERS.join(",")];
    for (const row of rows) {
      const flat = rowToFlat(row);
      lines.push(CSV_HEADERS.map((h) => csvEscape(flat[h as keyof typeof flat])).join(","));
    }
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", "attachment; filename=\"pixels-catalog.csv\"");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.send(lines.join("\n"));
  } catch (err) {
    res.status(500).send(String(err));
  }
});

// ---------------------------------------------------------------------------
// GET /catalog  —  landing grid + category drill-down
// ---------------------------------------------------------------------------

/**
 * Serialize data for safe inline-script embedding.
 * Escapes < so "</script>" sequences can never break out of the script block,
 * and escapes U+2028/U+2029 which are valid in JSON but break JS string literals
 * in some HTML contexts.
 */
function safeJsonForScript(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(new RegExp(" ", "g"), "\\u2028")
    .replace(new RegExp(" ", "g"), "\\u2029");
}

/**
 * Build the catalog HTML page.
 *
 * @param rows       Catalog rows to display (caller may pre-filter).
 * @param meta       Catalog metadata (version, count).
 * @param publicView When true (default), hides items with null category.
 *                   Pass false for the debug view that shows everything.
 *
 * SAFETY RULE: no text value (item name, label, land type, source string)
 * may ever be interpolated directly into a JS string literal inside the
 * <script> block.  All dynamic data goes through safeJsonForScript() so it
 * lives in DATA or LABELS — only CSS class names, HTML tags and DOM selector
 * strings appear as literal JS strings in the static code.
 */
export function buildHtmlPage(
  rows: CatalogRow[],
  meta: { library_ver?: string | null; item_count?: number | null } | null | undefined,
  publicView = true,
  marketPrices?: Map<string, MarketPriceRow>,
): string {
  // Hide unclassified items from the public page/CSV/JSON.
  const displayRows = publicView ? rows.filter((r) => r.category !== null) : rows;

  const updatedAt = new Date().toISOString().slice(0, 10);
  const libVer = meta?.library_ver ?? "?";
  const totalCount = displayRows.length;

  // Collect tiers for the static tier select
  const tiers = [...new Set(displayRows.map((r) => r.tier).filter((t): t is number => t !== null))].sort((a, b) => a - b);

  // Serialize catalog to minimal JS objects for client-side filtering/sort.
  // ALL fields that contain item text go through safeJsonForScript — never
  // interpolated directly into static JS string literals.
  const jsData = displayRows.map((r) => ({
    id:   r.item_id,
    n:    r.display_name,
    cat:  r.category ?? "",
    ind:  r.industry ?? "",
    t:    r.tier ?? 0,
    sk:   r.skill ?? "",
    lv:   r.level_required ?? 0,
    // Primary recipe (text for summary cell)
    rec:  formatRecipeInputs(r.recipe_inputs),
    // Total recipe count: 0=no recipe, 1=single, 2+=multi
    ars:  (() => { try { return r.all_recipes ? (JSON.parse(r.all_recipes) as unknown[]).length : (r.recipe_inputs ? 1 : 0); } catch { return r.recipe_inputs ? 1 : 0; } })(),
    ev:   r.is_event_recipe ? 1 : 0,
    seed: r.seed_name ?? "",
    grow: r.grow_time_minutes ?? 0,
    sta:  r.recipe_station ?? "",
    sid:  r.seed_id ?? "",
    oqty: r.recipe_output_qty ?? 0,
    // Primary recipe stats
    tm:   r.craft_time_minutes ?? 0,
    en:   r.craft_energy ?? 0,
    xp:   r.craft_xp ?? 0,
    // Gathered / tool info
    tt:   r.tool_type ?? "",
    tmt:  r.tool_min_tier ?? 0,
    // Crop fields
    pe:   r.plant_energy ?? 0,
    he:   r.harvest_energy ?? 0,
    hxp:  r.harvest_xp ?? 0,
    // Full all_recipes JSON (raw string, parsed in JS on demand)
    ar:   r.all_recipes ?? null,
    // Land type restriction (WATER / GRASS / SPACE)
    lt:   r.land_type ?? "",
    // Market demand: sold per day from purchasedQty data (null = no data yet)
    s7d:  marketPrices?.get(r.item_id ?? "")?.sold_7d_est ?? null,
  }));

  // Static label strings that may contain apostrophes or other special chars.
  // Stored here so they are NEVER embedded raw in a JS string literal.
  const labelConfig = {
    buckShop: "Buck's shop",
  };

  // HTML-escape for option/attribute values — prevents XSS in dropdown values.
  const escAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pixels Catalog · Pixels Dojo</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Press+Start+2P&display=swap" rel="stylesheet">
<style>
:root{
  --bg:#0a0e1a;--card:#0f1628;--border:#1e2a4a;
  --cyan:#00ffff;--yellow:#edff84;--purple:#7c3aed;--green:#41e114;
  --text:#e8e9f0;--muted:#8b8fa8;--detail:#0d1220;
  --glow:rgba(0,255,255,0.18);
}
*{box-sizing:border-box;margin:0;padding:0}
body{background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,sans-serif;font-size:16px;line-height:1.5}
a{color:var(--cyan);text-decoration:none}
a:hover{text-decoration:underline}
/* ── Header ── */
header{background:var(--card);border-bottom:2px solid var(--border);padding:14px 16px}
.hd-top{display:flex;align-items:baseline;flex-wrap:wrap;gap:12px;margin-bottom:12px}
h1{font-family:"Press Start 2P",monospace;font-size:15px;color:var(--cyan);line-height:1.5}
.hd-meta{font-size:13px;color:var(--muted)}
.hd-ctrl{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
#search{background:var(--bg);border:1px solid var(--border);color:var(--text);padding:10px 14px;border-radius:8px;font-size:16px;flex:2 1 200px;min-width:0;transition:border-color .15s,box-shadow .15s}
#search:focus{outline:none;border-color:var(--cyan);box-shadow:0 0 8px var(--glow)}
.ret-lbl{font-size:14px;color:var(--muted);display:flex;align-items:center;gap:6px;cursor:pointer;white-space:nowrap;flex-shrink:0}
.ret-lbl input{accent-color:var(--cyan)}
/* ── Home view ── */
.sec-lbl{font-family:"Press Start 2P",monospace;font-size:10px;color:var(--yellow);padding:22px 16px 10px;letter-spacing:2px;text-transform:uppercase}
.tile-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:12px;padding:0 16px 4px}
.tile{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:18px 12px 16px;cursor:pointer;text-align:center;transition:border-color .2s,box-shadow .2s,transform .1s;user-select:none}
.tile:hover{border-color:var(--cyan);box-shadow:0 0 18px var(--glow)}
.tile:active{transform:scale(.96)}
.tile-em{font-size:30px;margin-bottom:8px;line-height:1}
.tile-lbl{font-family:"Press Start 2P",monospace;font-size:8px;color:var(--text);line-height:1.7;margin-bottom:6px;word-break:break-word}
.tile-cnt{font-size:13px;color:var(--muted)}
.ret-row{padding:12px 16px 4px}
.tile-ret{max-width:260px;border-color:#2d2d4a;opacity:.65}
.tile-ret:hover{border-color:var(--muted)!important;box-shadow:none!important;opacity:1}
.tile-ret .tile-lbl{color:var(--muted)}
.exp-bar{padding:16px 16px 28px;font-size:14px;color:var(--muted);display:flex;gap:20px;flex-wrap:wrap;align-items:center}
.exp-bar a{color:var(--cyan)}
/* ── Table view ── */
.tbl-top{background:var(--card);border-bottom:1px solid var(--border);padding:10px 16px;display:flex;align-items:center;flex-wrap:wrap;gap:10px;min-height:52px}
.back-btn{font-size:14px;color:var(--cyan);white-space:nowrap;flex-shrink:0}
.tbl-title{font-family:"Press Start 2P",monospace;font-size:9px;color:var(--yellow);flex:1;text-align:center;line-height:1.6;padding:0 8px}
#fTier{background:var(--bg);border:1px solid var(--border);color:var(--text);padding:8px 12px;border-radius:8px;font-size:15px;flex-shrink:0}
#fTier:focus{outline:none;border-color:var(--cyan)}
.count-bar{padding:8px 16px;font-size:14px;color:var(--muted);background:var(--card);border-bottom:1px solid var(--border)}
.error-bar{padding:8px 16px;font-size:14px;font-family:monospace;background:#5a1a1a;color:#ff8080;border-bottom:1px solid #7a3030}
/* ── Table ── */
.table-wrap{overflow-x:auto;padding:0 0 80px}
table{width:100%;border-collapse:collapse;min-width:860px}
th{background:var(--card);position:sticky;top:0;z-index:1;padding:10px 12px;text-align:left;font-size:13px;color:var(--muted);border-bottom:1px solid var(--border);cursor:pointer;user-select:none;white-space:nowrap}
th:hover{color:var(--text)}
th.sorted-asc::after{content:" ▲"}
th.sorted-desc::after{content:" ▼"}
.mr td{padding:13px 12px;border-bottom:1px solid var(--border);font-size:16px;vertical-align:middle;cursor:pointer}
.mr:hover td,.mr.open td{background:#111726}
.dr td{padding:0;border-bottom:2px solid var(--purple)}
.dp{background:var(--detail);padding:16px 20px;font-size:15px;line-height:1.7}
.dp-id{font-family:monospace;font-size:13px;color:var(--muted);margin-bottom:10px}
.rb{background:var(--card);border:1px solid var(--border);border-radius:8px;padding:12px 16px;margin-bottom:10px}
.rb:last-child{margin-bottom:0}
.rl{font-size:12px;font-weight:700;color:var(--cyan);text-transform:uppercase;letter-spacing:.5px;margin-bottom:8px}
.il{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 4px}
.ing{background:var(--bg);border:1px solid var(--border);border-radius:6px;padding:4px 10px;font-size:15px}
.sr{display:flex;flex-wrap:wrap;gap:4px 20px;margin-top:8px;font-size:14px;color:var(--muted)}
.sr b{color:var(--text)}
.ev{font-size:12px;color:#e0a060;background:#3a2a10;padding:2px 7px;border-radius:8px;margin-left:6px}
.ret-note{color:var(--muted);font-style:italic}
.tag{display:inline-block;padding:3px 9px;border-radius:10px;font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:.4px}
.tag-crop{background:#2d5a27;color:#7fd47a}
.tag-mined{background:#5a3d1a;color:#f0b060}
.tag-chopped{background:#2d5a44;color:#60c898}
.tag-crafted{background:#1a3a5a;color:#60a8e0}
.tag-fishing{background:#1a4a5a;color:#60d0e0}
.tag-gathered{background:#3d4d1a;color:#b0d060}
.tag-retired{background:#5a1a2a;color:#e08080}
.tag-other{background:#2d2d3a;color:#9090b0}
.tag-animal{background:#2d3d1a;color:#c8e860}
.tag-seed{background:#1a3d2d;color:#60e8a0}
.iid{font-family:monospace;font-size:13px;color:var(--muted)}
.rs{color:var(--muted);font-size:14px}
.mb{color:var(--cyan);font-size:13px;margin-left:4px}
.lv{font-weight:600;color:var(--green)}
.lv-starter{font-size:12px;color:var(--muted)}
.lt{display:inline-block;font-size:11px;font-weight:700;padding:1px 6px;border-radius:6px;margin-left:5px;text-transform:uppercase;letter-spacing:.5px}
.lt-water{background:#0d3a5c;color:#60d8ff}
.lt-grass{background:#1a3d1a;color:#78e878}
.lt-space{background:#1a0a3a;color:#c878ff}
${SITE_NAV_CSS}
@media(max-width:640px){
  h1{font-size:11px}
  .tile-grid{grid-template-columns:repeat(auto-fill,minmax(110px,1fr));gap:8px}
  .tile{padding:14px 8px 12px}
  .tile-em{font-size:24px}
  .tile-lbl{font-size:7px}
  .mr td{padding:11px 10px;font-size:15px}
  .tbl-title{display:none}
}
</style>
</head>
<body>
${siteNavHtml("catalog")}
<header>
  <div class="hd-top">
    <h1>Pixels Catalog</h1>
    <div class="hd-meta">Library v${escAttr(String(libVer))} &middot; ${updatedAt} &middot; ${totalCount} items</div>
  </div>
  <div class="hd-ctrl">
    <input type="search" id="search" placeholder="Search name or item ID&hellip;" autocomplete="off" spellcheck="false">
    <label class="ret-lbl"><input type="checkbox" id="showRetired"> Show retired &amp; event</label>
  </div>
</header>

<!-- HOME VIEW: category grid -->
<div id="viewHome">
  <div class="sec-lbl">Gathering</div>
  <div class="tile-grid" id="gatherGrid"></div>
  <div class="sec-lbl">Crafting</div>
  <div class="tile-grid" id="craftGrid"></div>
  <div class="ret-row" id="retiredRow"></div>
  <div class="exp-bar">
    <a href="/catalog.json">&#8659; JSON</a>
    <a href="/catalog.csv">&#8659; CSV</a>
    <span>${totalCount} items &middot; Data from Pixels Online &middot; updated automatically</span>
  </div>
</div>

<!-- TABLE VIEW: item list for a selected category or search -->
<div id="viewTable" style="display:none">
  <div class="tbl-top">
    <a class="back-btn" id="backBtn" href="#">&#8592; All categories</a>
    <div class="tbl-title" id="tblTitle"></div>
    <select id="fTier"><option value="0">All tiers</option>${tiers.map((t) => `<option value="${t}">Tier ${t}</option>`).join("")}</select>
  </div>
  <div class="count-bar" id="countBar">Loading&hellip;</div>
  <div class="error-bar" id="errorBar" style="display:none"></div>
  <div class="table-wrap">
  <table id="tbl">
  <thead><tr>
    <th data-col="n">Name</th>
    <th data-col="cat">Category</th>
    <th data-col="ind">Industry</th>
    <th data-col="t">Tier</th>
    <th data-col="lv">Level</th>
    <th data-col="tm">Time</th>
    <th data-col="en">Energy</th>
    <th data-col="xp">XP</th>
    <th data-col="s7d" title="Estimated sales per day from listing purchasedQuantity data">Sold/day</th>
    <th data-col="rec" style="min-width:200px">Recipe / Source</th>
  </tr></thead>
  <tbody id="tbody"></tbody>
  </table>
  </div>
</div>

<script>
/* All item text (names, labels, sources) lives in DATA or LABELS via safeJsonForScript.
   No text values are ever interpolated into JS string literals in this block. */
var DATA=${safeJsonForScript(jsData)};
var LABELS=${safeJsonForScript(labelConfig)};

// ── Sort state ─────────────────────────────────────────────────────────────
var sortCol="t",sortDir=1;

// ── Craft skill config ─────────────────────────────────────────────────────
var CRAFT_SK={
  metalworking:{emoji:"\\u{1F528}",label:"Metalworking", ord:1},
  woodwork:    {emoji:"\\u{1F333}",label:"Woodwork",      ord:2},
  stoneshaping:{emoji:"\\u{1F5FF}",label:"Stoneshaping",  ord:3},
  cooking:     {emoji:"\\u{1F373}",label:"Cooking",       ord:4},
  business:    {emoji:"\\u{1F4BC}",label:"Business",      ord:5},
  overall:     {emoji:"\\u2697\\uFE0F",label:"General",   ord:6},
  crafting:    {emoji:"\\u2692\\uFE0F",label:"Crafting",  ord:7}
};

// ── Gathering tile definitions (static) ────────────────────────────────────
var GTILES=[
  {id:"mining",  emoji:"\\u26CF\\uFE0F",label:"Mining",     m:function(d){return d.cat==="gathered"&&d.ind==="mine";}},
  {id:"forestry",emoji:"\\u{1F332}",    label:"Forestry",   m:function(d){return d.cat==="gathered"&&d.ind==="forestry";}},
  {id:"farming", emoji:"\\u{1F33E}",    label:"Farming",    m:function(d){return d.cat==="crop"||d.cat==="seed";}},
  {id:"fishing", emoji:"\\u{1F3A3}",    label:"Fishing",    m:function(d){return d.cat==="gathered"&&d.ind==="fishing";}},
  {id:"animal",  emoji:"\\u{1F404}",    label:"Animal Care",m:function(d){return d.cat==="gathered"&&d.ind==="animal product";}},
  {id:"tools",   emoji:"\\u{1F527}",    label:"Tools",      m:function(d){return d.cat==="tool";}}
];
var RTILE={id:"retired",emoji:"\\u{1F4E6}",label:"Retired & event",m:function(d){return d.cat==="retired";}};

// ── Craft tiles — built dynamically from skills present in DATA ────────────
var CTILES=(function(){
  var seen={},sks=[];
  for(var i=0;i<DATA.length;i++){
    var d=DATA[i];
    if(d.cat==="crafted"){var k=d.sk||"crafting";if(!seen[k]){seen[k]=true;sks.push(k);}}
  }
  sks.sort(function(a,b){
    var oa=(CRAFT_SK[a]||{ord:99}).ord,ob=(CRAFT_SK[b]||{ord:99}).ord;
    return oa!==ob?oa-ob:a.localeCompare(b);
  });
  return sks.map(function(sk){
    var c=CRAFT_SK[sk]||{emoji:"\\u2692\\uFE0F",label:sk.charAt(0).toUpperCase()+sk.slice(1),ord:99};
    return{id:"craft_"+sk,emoji:c.emoji,label:c.label,
      m:(function(s){return function(d){return d.cat==="crafted"&&(d.sk===s||((!d.sk)&&s==="crafting"));};})(sk)};
  });
})();

// Tile lookup list (includes retired for findTile to work)
var ALLTILES=GTILES.concat(CTILES).concat([RTILE]);
function findTile(id){for(var i=0;i<ALLTILES.length;i++)if(ALLTILES[i].id===id)return ALLTILES[i];return null;}

// ── Cell / tag helpers ─────────────────────────────────────────────────────
function fmtT(m){if(!m)return"—";var s=Math.round(m*60),h=Math.floor(s/3600),mm=Math.floor((s%3600)/60),ss=s%60;var r="";if(h)r+=h+"h ";if(mm||(h&&ss))r+=mm+"m ";if(ss&&!h)r+=ss+"s";return r.trim()||"<1s";}
var SKILL_LBL={exploration:"Exploration",petcare:"Animal Care",farming:"Farming",mining:"Mining",forestry:"Forestry",woodwork:"Woodwork",stoneshaping:"Stoneshaping",metalworking:"Metalworking",cooking:"Cooking",business:"Business",overall:"General",crafting:"Crafting"};
function sklName(sk){return SKILL_LBL[sk]||(sk?(sk.charAt(0).toUpperCase()+sk.slice(1)):"");}
function tagCls(cat,ind){
  if(cat==="gathered"){var im={fishing:"fishing",mine:"mined",forestry:"chopped","animal product":"animal"};return"tag tag-"+(im[ind]||"gathered");}
  var m={crop:"crop",crafted:"crafted",retired:"retired",seed:"seed"};
  return"tag tag-"+(m[cat]||"other");
}
function catLbl(cat,ind){
  if(cat==="gathered"){var lm={fishing:"Fishing",mine:"Mined",forestry:"Chopped","animal product":"Animal"};return lm[ind]||"gathered";}
  if(cat==="retired")return"retired/event";
  if(cat==="seed")return"seed";
  return cat||"—";
}
function rcCell(d){
  if(d.cat==="retired")return'<span class="rs">Retired / event</span>';
  if(d.cat==="seed")return'<span class="rs">Seed · '+LABELS.buckShop+(d.seed?" → "+d.seed:"")+"</span>";
  if(d.cat==="crop"){var s=d.seed?"Grown from "+d.seed:"Farming";if(d.grow)s+=" ("+fmtT(d.grow)+")";var ltag2=d.lt?'<span class="lt lt-'+d.lt.toLowerCase()+'">'+d.lt+'</span>':"";return'<span class="rs">'+s+"</span>"+ltag2;}
  if(d.cat==="gathered"){
    var ltag=d.lt?'<span class="lt lt-'+d.lt.toLowerCase()+'">'+d.lt+'</span>':"";
    if(d.ind==="fishing")return'<span class="rs">Fish · Exploration'+(d.lv?" lv"+d.lv:"")+"</span>";
    if(d.ind==="mine")return'<span class="rs">Mine'+(d.tt?" · "+d.tt+(d.tmt?" tier "+d.tmt+"+":""):"")+"</span>"+ltag;
    if(d.ind==="forestry")return'<span class="rs">Chop'+(d.tt?" · "+d.tt+(d.tmt?" tier "+d.tmt+"+":""):"")+"</span>";
    if(d.ind==="animal product")return'<span class="rs">'+(d.sta||"Animal Care")+(d.lv>0?" · Animal Care lv"+d.lv:"")+"</span>";
    return'<span class="rs">Gather'+(d.ind?" ("+d.ind+")":" ")+"</span>";
  }
  if(d.rec){
    var r="<span>"+d.rec+"</span>";
    if(d.sta)r+='<span class="rs"> @ '+d.sta+"</span>";
    if(d.oqty>1)r+=" → "+d.oqty+"x";
    if(d.ev)r+='<span class="ev">event</span>';
    if(d.ars>1)r+='<span class="mb">+'+(d.ars-1)+" more</span>";
    return r;
  }
  return'<span class="rs">—</span>';
}
function tmCell(d){if(d.cat==="crafted")return d.tm?fmtT(d.tm):"—";if(d.cat==="crop")return d.grow?fmtT(d.grow):"—";return"—";}
function enCell(d){if(d.cat==="crafted")return d.en?d.en:"—";if(d.cat==="crop")return(d.pe||d.he)?(d.pe+d.he):"—";return"—";}
function xpCell(d){if(d.cat==="crafted")return d.xp?d.xp:"—";if(d.cat==="crop")return d.hxp?d.hxp:"—";return"—";}

// ── Expandable row detail (unchanged logic) ────────────────────────────────
function buildDetail(d){
  var h='<div class="dp"><div class="dp-id">'+d.id+'</div>';
  if(d.cat==="retired"){
    h+='<span class="ret-note">Not craftable at the moment — old recipe or event item that may return.</span>';
  }else if(d.cat==="seed"){
    h+='<div class="rb"><div class="sr">';
    h+="<span><b>Source:</b> "+LABELS.buckShop+"</span>";
    if(d.seed)h+="<span><b>Plants:</b> "+d.seed+"</span>";
    if(d.grow)h+="<span><b>Grow time:</b> "+fmtT(d.grow)+"</span>";
    if(d.lv)h+="<span><b>Farming level:</b> "+d.lv+"</span>";
    h+="</div></div>";
  }else if(d.cat==="crop"){
    h+='<div class="rb">';
    if(d.seed)h+="<div><b>Seed:</b> "+d.seed+"</div>";
    h+='<div class="sr">';
    if(d.grow)h+="<span><b>Grow time:</b> "+fmtT(d.grow)+"</span>";
    if(d.pe)h+="<span><b>Plant energy:</b> "+d.pe+"</span>";
    if(d.he)h+="<span><b>Harvest energy:</b> "+d.he+"</span>";
    if(d.hxp)h+="<span><b>XP per harvest:</b> "+d.hxp+"</span>";
    if(d.lv)h+="<span><b>Level required:</b> "+d.lv+"</span>";
    if(d.tt)h+="<span><b>Tool:</b> "+d.tt+(d.tmt?" tier "+d.tmt+"+":"")+"</span>";
    if(d.lt)h+='<span><b>Land required:</b> <span class="lt lt-'+d.lt.toLowerCase()+'">'+d.lt+'</span></span>';
    h+="</div></div>";
  }else if(d.cat==="gathered"){
    h+='<div class="rb"><div class="sr">';
    if(d.sk)h+="<span><b>Skill:</b> "+sklName(d.sk)+"</span>";
    if(d.sta){var isAnimal=d.sta.indexOf("Animal:")===0;h+="<span><b>Source:</b> "+d.sta+(isAnimal?" (placed on land)":"")+"</span>";}
    if(d.lv)h+="<span><b>Level required:</b> "+d.lv+"</span>";
    if(d.tt)h+="<span><b>Tool:</b> "+d.tt+(d.tmt?" tier "+d.tmt+"+":"  (any tier)")+"</span>";
    if(d.ind)h+="<span><b>Type:</b> "+d.ind+"</span>";
    if(d.lt)h+='<span><b>Land required:</b> <span class="lt lt-'+d.lt.toLowerCase()+'">'+d.lt+'</span></span>';
    if(d.sid&&d.ind==="animal product")h+='<span style="font-family:monospace;font-size:12px;color:var(--muted)">entity: '+d.sid+'</span>';
    h+="</div></div>";
  }else if(d.cat==="crafted"){
    if(!d.ar){
      h+='<div class="rb">';
      if(d.sta)h+='<div class="rl">@ '+d.sta+"</div>";
      if(d.rec){h+='<div class="il">';d.rec.split("; ").forEach(function(s){h+='<span class="ing">'+s+'</span>';});h+="</div>";}
      h+='<div class="sr">';
      if(d.oqty>1)h+="<span><b>Output:</b> "+d.oqty+"×</span>";
      if(d.tm)h+="<span><b>Time:</b> "+fmtT(d.tm)+"</span>";
      if(d.en)h+="<span><b>Energy:</b> "+d.en+"</span>";
      if(d.xp)h+="<span><b>XP:</b> "+d.xp+"</span>";
      if(d.lv)h+="<span><b>Level:</b> "+d.lv+"</span>";
      if(d.ev)h+='<span class="ev">event</span>';
      h+="</div></div>";
    }else{
      try{
        var rs=JSON.parse(d.ar);
        for(var i=0;i<rs.length;i++){
          var r=rs[i];
          h+='<div class="rb"><div class="rl">Recipe '+(i+1)+(r.station?" · @ "+r.station:"")+(r.isEvent?'<span class="ev">event</span>':"")+"</div>";
          if(r.inputs&&r.inputs.length){h+='<div class="il">';for(var j=0;j<r.inputs.length;j++)h+='<span class="ing">'+r.inputs[j].qty+"× "+r.inputs[j].name+'</span>';h+="</div>";}
          h+='<div class="sr">';
          if(r.outputQty>1)h+="<span><b>Output:</b> "+r.outputQty+"×</span>";
          if(r.craftTimeMinutes)h+="<span><b>Time:</b> "+fmtT(r.craftTimeMinutes)+"</span>";
          if(r.energy)h+="<span><b>Energy:</b> "+r.energy+"</span>";
          if(r.craftXp)h+="<span><b>XP:</b> "+r.craftXp+"</span>";
          if(r.levelRequired)h+="<span><b>Level:</b> "+r.levelRequired+"</span>";
          h+="</div></div>";
        }
      }catch(e){h+='<span class="rs">Recipe data unavailable.</span>';}
    }
  }else{
    h+='<span class="rs">No details available.</span>';
  }
  h+="</div>";return h;
}

// ── Row rendering ──────────────────────────────────────────────────────────
function renderRows(data){
  var tb=document.getElementById("tbody");
  if(!tb)return;
  var html="";
  for(var i=0;i<data.length;i++){
    try{
      var d=data[i],idx=DATA.indexOf(d);
      html+='<tr class="mr" data-idx="'+idx+'">';
      html+='<td><div>'+d.n+(d.ars>1?'<span class="mb"> · '+(d.ars-1)+" alt</span>":"")+'</div><div class="iid">'+d.id+'</div></td>';
      html+='<td><span class="'+tagCls(d.cat,d.ind)+'">'+catLbl(d.cat,d.ind)+'</span></td>';
      html+="<td>"+(d.ind||"—")+"</td>";
      html+="<td>"+(d.t>0?d.t:"—")+"</td>";
      html+='<td>'+(d.lv>0?'<span class="lv">'+d.lv+'</span>':(d.lv===0?'<span class="lv-starter">Starter</span>':"—"))+'</td>';
      html+="<td>"+tmCell(d)+"</td>";
      html+="<td>"+enCell(d)+"</td>";
      html+="<td>"+xpCell(d)+"</td>";
      html+='<td>'+(d.s7d!=null&&d.s7d>0?'~'+d.s7d.toFixed(d.s7d>=10?0:1)+'/d':"—")+'</td>';
      html+="<td>"+rcCell(d)+"</td>";
      html+="</tr>";
      html+='<tr class="dr" id="dr'+idx+'" style="display:none"><td colspan="10"></td></tr>';
    }catch(e){console.error("[catalog] row render error",data[i]&&data[i].id,e);}
  }
  tb.innerHTML=html;
  document.querySelectorAll(".mr").forEach(function(tr){
    tr.addEventListener("click",function(){
      var idx=parseInt(this.getAttribute("data-idx"),10);
      var dr=document.getElementById("dr"+idx);
      if(!dr)return;
      var wasOpen=dr.style.display!=="none";
      document.querySelectorAll(".dr").forEach(function(r){r.style.display="none";});
      document.querySelectorAll(".mr").forEach(function(r){r.classList.remove("open");});
      if(!wasOpen){try{dr.querySelector("td").innerHTML=buildDetail(DATA[idx]);}catch(e){dr.querySelector("td").textContent="Error: "+e.message;}dr.style.display="";this.classList.add("open");}
    });
  });
}

// ── URL hash helpers ───────────────────────────────────────────────────────
function parseHash(){
  var h=window.location.hash.replace(/^#/,"");
  var p={};
  h.split("&").forEach(function(part){
    if(!part)return;
    var eq=part.indexOf("=");
    if(eq>0)p[decodeURIComponent(part.slice(0,eq))]=decodeURIComponent(part.slice(eq+1));
  });
  return p;
}
function buildHashStr(obj){
  var parts=[];
  var keys=Object.keys(obj);
  for(var i=0;i<keys.length;i++){
    var k=keys[i],v=obj[k];
    if(v&&v!=="0")parts.push(encodeURIComponent(k)+"="+encodeURIComponent(v));
  }
  return parts.length?"#"+parts.join("&"):"";
}

// ── Filtering / sorting ────────────────────────────────────────────────────
function isRetiredShown(){var el=document.getElementById("showRetired");return el?el.checked:false;}

function getFilteredData(cat,q,tier){
  var tile=cat?findTile(cat):null;
  var showRet=isRetiredShown();
  var lq=q?q.toLowerCase():"";
  return DATA.filter(function(d){
    if(d.cat==="retired"&&cat!=="retired"&&!showRet)return false;
    if(tile&&!tile.m(d))return false;
    if(lq&&(d.n||"").toLowerCase().indexOf(lq)<0&&(d.id||"").toLowerCase().indexOf(lq)<0)return false;
    if(tier&&d.t!==tier)return false;
    return true;
  });
}

// Default sort: tier asc (null last) → level asc (null last) → name asc
function defaultSort(data){
  return data.slice().sort(function(a,b){
    var at=a.t>0?a.t:999,bt=b.t>0?b.t:999;
    if(at!==bt)return at-bt;
    var al=a.lv!=null?a.lv:999,bl=b.lv!=null?b.lv:999;
    if(al!==bl)return al-bl;
    return(a.n||"").localeCompare(b.n||"");
  });
}

// User-selected column sort
function colSort(data){
  var c=sortCol,dir=sortDir;
  if(c==="t"){return defaultSort(data);}
  return data.slice().sort(function(a,b){
    var av=a[c],bv=b[c];
    if(av==null)av="";if(bv==null)bv="";
    if(typeof av==="number"&&typeof bv==="number")return(av-bv)*dir;
    return String(av).localeCompare(String(bv))*dir;
  });
}

// Current table state
var _cat="",_q="",_tier=0;

function refreshTable(cat,q,tier){
  _cat=cat||"";_q=q||"";_tier=tier||0;
  var eb=document.getElementById("errorBar");
  try{
    var data=getFilteredData(_cat,_q,_tier);
    var sorted=colSort(data);
    renderRows(sorted);
    var hideNote=(!isRetiredShown()&&_cat!=="retired")?" (retired hidden)":"";
    var cb=document.getElementById("countBar");
    if(cb)cb.textContent="Showing "+sorted.length+" of "+DATA.length+" items"+hideNote;
    if(eb)eb.style.display="none";
  }catch(e){
    if(eb){eb.textContent="Render error: "+e.message;eb.style.display="";}
    console.error("[catalog] refresh error",e);
  }
}

// ── Home view rendering ────────────────────────────────────────────────────
function tileCard(tile){
  var count=0;
  for(var i=0;i<DATA.length;i++)if(tile.m(DATA[i]))count++;
  return'<div class="tile'+(tile.id==="retired"?" tile-ret":"")+'" data-tid="'+tile.id+'">'
    +'<div class="tile-em">'+tile.emoji+'</div>'
    +'<div class="tile-lbl">'+tile.label+'</div>'
    +'<div class="tile-cnt">'+count+' items</div>'
    +'</div>';
}

function renderHomeView(){
  var gg=document.getElementById("gatherGrid");
  if(gg)gg.innerHTML=GTILES.map(tileCard).join("");
  var cg=document.getElementById("craftGrid");
  if(cg)cg.innerHTML=CTILES.map(tileCard).join("");
  var rr=document.getElementById("retiredRow");
  if(rr)rr.innerHTML=tileCard(RTILE);
  document.querySelectorAll(".tile").forEach(function(el){
    el.addEventListener("click",function(){
      var tid=this.getAttribute("data-tid");
      if(!tid)return;
      var h=buildHashStr({cat:tid});
      history.pushState(null,"",h||window.location.pathname);
      renderForHash({cat:tid});
    });
  });
}

// ── Table view rendering ───────────────────────────────────────────────────
function renderTableView(cat,q,tier){
  document.getElementById("viewHome").style.display="none";
  document.getElementById("viewTable").style.display="";
  // Reset user sort when navigating to a new tile (not on search/tier change)
  var titleEl=document.getElementById("tblTitle");
  if(titleEl){
    var tile=cat?findTile(cat):null;
    if(tile)titleEl.innerHTML=tile.emoji+" "+tile.label;
    else if(q)titleEl.textContent='Search: "'+q+'"';
    else titleEl.textContent="All items";
  }
  var fTier=document.getElementById("fTier");
  if(fTier)fTier.value=String(tier||0);
  refreshTable(cat,q,tier||0);
}

// ── Main router: reads URL hash state and renders ──────────────────────────
function renderForHash(p){
  var cat=(p&&p.cat)||"";
  var q=(p&&p.q)||"";
  var tier=parseInt((p&&p.tier)||"0",10)||0;
  // Sync search box to hash q (only when not focused to avoid caret jump)
  var se=document.getElementById("search");
  if(se&&document.activeElement!==se)se.value=q;
  if(cat||q||tier){
    renderTableView(cat,q,tier);
  }else{
    document.getElementById("viewHome").style.display="";
    document.getElementById("viewTable").style.display="none";
    renderHomeView();
  }
}

// ── Event listeners ────────────────────────────────────────────────────────
window.addEventListener("hashchange",function(){renderForHash(parseHash());});

document.getElementById("backBtn").addEventListener("click",function(e){
  e.preventDefault();
  history.pushState(null,"",window.location.pathname);
  renderForHash({});
});

document.getElementById("search").addEventListener("input",function(){
  var q=this.value.trim();
  var p=parseHash();
  var cat=p.cat||"";
  var tier=parseInt(p.tier||"0",10)||0;
  var newH=buildHashStr({cat:cat,q:q,tier:tier||""});
  history.replaceState(null,"",newH||window.location.pathname);
  if(!cat&&!q&&!tier){
    renderForHash({});
  }else{
    renderTableView(cat,q,tier);
  }
});

document.getElementById("fTier").addEventListener("change",function(){
  var tier=parseInt(this.value,10)||0;
  var p=parseHash();
  var newH=buildHashStr({cat:p.cat||_cat,q:p.q||_q,tier:tier||""});
  history.replaceState(null,"",newH||window.location.pathname);
  _tier=tier;
  refreshTable(_cat,_q,tier);
});

document.getElementById("showRetired").addEventListener("change",function(){
  if(document.getElementById("viewTable").style.display!=="none"){
    refreshTable(_cat,_q,_tier);
  }
});

document.querySelectorAll("th[data-col]").forEach(function(th){
  th.addEventListener("click",function(){
    var c=th.getAttribute("data-col");
    if(sortCol===c){sortDir*=-1;}else{sortCol=c;sortDir=1;}
    document.querySelectorAll("th").forEach(function(t){t.className="";});
    th.className=sortDir===1?"sorted-asc":"sorted-desc";
    refreshTable(_cat,_q,_tier);
  });
});

// ── Initial render ─────────────────────────────────────────────────────────
renderForHash(parseHash());
${SITE_NAV_JS}
</script>
</body>
</html>`;
}

router.get("/catalog", async (_req: Request, res: Response) => {
  try {
    await ensureCatalog();
    const meta         = getCatalogMeta();
    const rows         = listCatalogRows();
    const marketPrices = getAllMarketPrices();
    const html         = buildHtmlPage(rows, meta, true, marketPrices);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "public, max-age=300");
    res.send(html);
  } catch (err) {
    res.status(500).send(`<pre>${String(err)}</pre>`);
  }
});

// ---------------------------------------------------------------------------
// GET /debug/catalog  — shows items hidden from the public page.
//   /debug/catalog?category=unknown  → only null-category items
//   /debug/catalog                   → all items (no category filter)
// ---------------------------------------------------------------------------

router.get("/debug/catalog", async (req: Request, res: Response) => {
  try {
    await ensureCatalog();
    const meta = getCatalogMeta();
    const allRows = listCatalogRows();
    const catFilter    = req.query.category as string | undefined;
    const rows         = catFilter === "unknown"
      ? allRows.filter((r) => r.category === null)
      : allRows;
    const marketPrices = getAllMarketPrices();
    const html         = buildHtmlPage(rows, meta, false, marketPrices);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.send(html);
  } catch (err) {
    res.status(500).send(`<pre>${String(err)}</pre>`);
  }
});

export default router;
