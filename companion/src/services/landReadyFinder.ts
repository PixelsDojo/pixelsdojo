import { db } from "../db/database";

// ---------------------------------------------------------------------------
// Industry → entity string pattern map
// Entity strings stored in land_placements.entities are in the format:
//   "ent_mine_03", "ent_woodwork_02", "ent_farm_soil_01", "ent_cook_02",
//   "ent_stone_01", "ent_fish_01", "ent_tree_03", "ent_metal_02",
//   "ent_animalcare_01", "ent_yieldgenerator", etc.
// Tier is encoded as a zero-padded 2-digit suffix: _01 = tier 1, _03 = tier 3.
// Note: "woodwork" = crafting station; "tree" = forestry/chopping entities.
// "ent_yieldgenerator" is a Yieldstone Press (Hearth Hall) — NOT a boost.
// ---------------------------------------------------------------------------

export const INDUSTRY_ENTITY_MAP: Record<string, string> = {
  mine:           "mine",
  mining:         "mine",
  woodwork:       "woodwork",
  woodworking:    "woodwork",
  // forestry / tree-chopping → tree entities (NOT woodwork crafting station)
  forestry:       "tree",
  chop:           "tree",
  chopping:       "tree",
  tree:           "tree",
  trees:          "tree",
  log:            "tree",
  logs:           "tree",
  farm:           "farm",
  farming:        "farm",
  // soil/grass are land-type words but imply farming when used in a land query
  soil:           "farm",
  grass:          "farm",
  cook:           "cook",
  cooking:        "cook",
  bbq:            "bbq",
  barbecue:       "bbq",
  stoneshaping:   "stone",
  kiln:           "stone",
  stone:          "stone",
  fish:           "fish",
  fishing:        "fish",
  // fishing pond aliases
  pond:           "fish",
  ponds:          "fish",
  catch:          "fish",
  catching:       "fish",
  metalwork:      "metal",
  metalworking:   "metal",
  forge:          "metal",
  anvil:          "metal",
  animalcare:     "animal",
  animal:         "animal",
  petcare:        "animal",
  // additional industries
  winery:         "wine",
  wine:           "wine",
  windmill:       "windmill",
  textile:        "textile",
  textilemill:    "textile",
  apiary:         "apiary",
  bee:            "apiary",
  coop:           "coop",
  chicken:        "coop",
  slug:           "slug",
  slugranch:      "slug",
};

// Maps "soil" → "land" for land_type column values
const LAND_TYPE_ALIASES: Record<string, string> = {
  soil:  "land",
  grass: "land",
  land:  "land",
  water: "water",
  space: "space",
};

export function resolveIndustry(raw: string): string | null {
  return INDUSTRY_ENTITY_MAP[raw.toLowerCase().trim()] ?? null;
}

export function resolveLandType(raw: string): string | null {
  return LAND_TYPE_ALIASES[raw.toLowerCase().trim()] ?? null;
}

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

export interface ReadyLand {
  landId:          string;
  landNumber:      string;
  name:            string | null;
  landType:        string | null;
  tiersAvailable:  string[];
  entityMatches:   string[];
  boosts:          string[];
  isPublic:        boolean;
  permissionsUse:  string[];
  lastCrawled:     number;
  spotCount:       number;    // count from crawl index
  available:       number;    // confirmed from live check (= spotCount when liveChecked=false)
  liveChecked:     boolean;
  soilTierSource?: "companion" | "labels"; // how the soil tier was determined (farm only)
}

// ---------------------------------------------------------------------------
// In-memory caches + per-player throttle
// ---------------------------------------------------------------------------

const resultCache    = new Map<string, { result: ReadyLand[]; cachedAt: number }>();
const liveCache      = new Map<string, { available: number; total: number; checkedAt: number }>();
const playerThrottle = new Map<string, number>();

export const CACHE_TTL_MS    = 60_000;   // 60 s (both result cache and live cache)
export const THROTTLE_MS     = 30_000;   // 30 s per player
const MAX_CANDIDATES         = 200;      // DB rows to consider
const LIVE_BATCH_SIZE        = 8;        // parallel requests per batch
const MAX_LIVE_CHECKS        = 60;       // hard cap on live requests per search
// After a recent game update, lands have a per-land resource cap.  Lands that were
// placed before the cap are way over it and can no longer be used.  No hard number
// is available in the game library, so we exclude clear statistical outliers:
// - tree_count > 200 (a large land has at most ~80 tree spots normally)
// - entity spot count > 150 (mines/farms/etc. with 500+ are clearly legacy over-cap)
const LAND_SPOT_OUTLIER_CAP_TREES    = 200;
const LAND_SPOT_OUTLIER_CAP_ENTITIES = 150;

// Pixels server base URL — same env var used by crawler
const PIXELS_SERVER =
  process.env.PIXELS_SERVER_URL?.replace(/\/$/, "") ??
  "https://pixels-server.pixels.xyz";

const BROWSER_HEADERS = {
  Origin:       "https://play.pixels.xyz",
  Referer:      "https://play.pixels.xyz/",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
};

// ---------------------------------------------------------------------------
// Throttle helpers
// ---------------------------------------------------------------------------

export function isPlayerThrottled(playerKey: string): boolean {
  const last = playerThrottle.get(playerKey) ?? 0;
  return Date.now() - last < THROTTLE_MS;
}

export function recordPlayerSearch(playerKey: string): void {
  playerThrottle.set(playerKey, Date.now());
}

export function getThrottleSecondsLeft(playerKey: string): number {
  const last = playerThrottle.get(playerKey) ?? 0;
  return Math.max(0, Math.ceil((last + THROTTLE_MS - Date.now()) / 1000));
}

// Industries whose spot count comes from the farm_details treeCount / soilCount fields
// rather than entity strings — tree/soil spots are not in the entities array.
const TREE_INDUSTRY = "tree";
const FARM_INDUSTRY = "farm";

// ---------------------------------------------------------------------------
// Live entity count fetch
// Calls farm_details to get the current entity list for a land.
// For tree industry, reads treeCount directly (tree spots aren't in entities).
// Returns { available, total } where available = total = count of matching spots.
// Returns null on any error — caller falls back to crawl-index count.
// ---------------------------------------------------------------------------

async function fetchLiveCount(farmId: string, industryPattern: string): Promise<{ available: number; total: number } | null> {
  // Cache key includes industry so tree vs mine counts don't collide.
  const cacheKey = `${farmId}:${industryPattern}`;
  const cached = liveCache.get(cacheKey);
  if (cached && Date.now() - cached.checkedAt < CACHE_TTL_MS) {
    return { available: cached.available, total: cached.total };
  }

  try {
    const url = `${PIXELS_SERVER}/v1/infiniportal/farm_details/${farmId}`;
    const res = await fetch(url, {
      headers: BROWSER_HEADERS,
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;

    const data = await res.json() as {
      entities?: { id: string; world: number; entity: string }[];
      treeCount?: number;
      soilCount?: number;
    };

    let count: number;
    if (industryPattern === FARM_INDUSTRY) {
      // Soil spots come from the soilCount field — not entity strings.
      count = typeof data.soilCount === "number" ? data.soilCount : 0;
    } else if (industryPattern === TREE_INDUSTRY) {
      // Filter entity strings to harvestable tree nodes only — exclude stumps, logs, decorations, etc.
      const entities = Array.isArray(data?.entities) ? data.entities : [];
      const treeEnts = entities.filter(e =>
        typeof e.entity === "string" &&
        e.entity.toLowerCase().includes("tree") &&
        !/(stump|log|deco|ornament|dead|burnt|planter|fallen)/i.test(e.entity)
      );
      count = treeEnts.length > 0 ? treeEnts.length : (typeof data.treeCount === "number" ? data.treeCount : 0);
    } else {
      const entities = Array.isArray(data?.entities) ? data.entities : [];
      const matching = entities.filter(e =>
        typeof e.entity === "string" && e.entity.toLowerCase().includes(industryPattern.toLowerCase())
      );
      count = matching.length;
    }

    liveCache.set(cacheKey, { available: count, total: count, checkedAt: Date.now() });
    return { available: count, total: count };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Main finder
// ---------------------------------------------------------------------------

interface LandRow {
  land_id:         string;
  name:            string | null;
  land_type:       string | null;
  tiers_available: string;
  entities:        string;
  permissions_use: string;
  last_crawled:    number;
  tree_count:      number | null;
  soil_count:      number | null;
  soil_tiers:      string | null; // JSON from land_reports, e.g. '{"4":62,"3":10}'
}

export async function findReadyLands(params: {
  industry:     string;         // entity pattern, e.g. "mine"
  tier?:        number;         // e.g. 3 → filter tiers_available contains "tier3"
  landType?:    string;         // "water", "land", "space"
  guildHandle?: string;
  limit?:       number;
}): Promise<ReadyLand[]> {
  const { industry, tier, landType, guildHandle, limit = 8 } = params;
  const cacheKey = `${industry}:${tier ?? ""}:${landType ?? ""}:${guildHandle ?? ""}`;

  const cached = resultCache.get(cacheKey);
  if (cached && Date.now() - cached.cachedAt < CACHE_TTL_MS) {
    return cached.result.slice(0, limit);
  }

  // Build DB query
  // Tree spots come from the treeCount field in farm_details (not entity strings),
  // so tree industry uses tree_count column + tiers_available for tier filtering.
  const isTreeIndustry = industry === TREE_INDUSTRY;
  const isFarmIndustry = industry === FARM_INDUSTRY;
  const conditions: string[] = [];
  const bindParams: (string | number)[] = [];

  if (isTreeIndustry) {
    conditions.push("lp.tree_count IS NOT NULL AND lp.tree_count > 0");
    if (tier !== undefined) {
      conditions.push("EXISTS (SELECT 1 FROM json_each(lp.tiers_available) WHERE value = ?)");
      bindParams.push(`tier${tier}`);
    }
  } else if (isFarmIndustry) {
    // Soil spots are in the soil_count column — not in the entities array.
    conditions.push("lp.soil_count IS NOT NULL AND lp.soil_count > 0");
    if (tier !== undefined) {
      // Soil tier can only be inferred from tiers_available (no entity suffix available).
      conditions.push("EXISTS (SELECT 1 FROM json_each(lp.tiers_available) WHERE value = ?)");
      bindParams.push(`tier${tier}`);
    }
  } else {
    // Stone industry: also search "kiln" in case entities are named ent_kiln_*
    const entityAliases = industry === "stone" ? ["stone", "kiln"] : [industry];
    const orClauses = entityAliases.map(() => "value LIKE ?").join(" OR ");
    conditions.push(`EXISTS (SELECT 1 FROM json_each(lp.entities) WHERE ${orClauses})`);
    bindParams.push(...entityAliases.map(a => `%${a}%`));
    if (tier !== undefined) {
      // Combine industry pattern WITH tier suffix to avoid false positives
      // (e.g. ent_woodchest_03 matching stoneshaping tier 3 via a plain %_03 pattern).
      // Use substr(value,-3) instead of LIKE '%_03' because _ is a wildcard in SQL LIKE.
      const tierPad = String(tier).padStart(2, "0");
      const tierOrClauses = entityAliases.map(() => "(value LIKE ? AND substr(value, -3) = ?)").join(" OR ");
      conditions.push(`(EXISTS (SELECT 1 FROM json_each(lp.entities) WHERE ${tierOrClauses}) OR EXISTS (SELECT 1 FROM json_each(lp.tiers_available) WHERE value = ?))`);
      for (const a of entityAliases) {
        bindParams.push(`%${a}%`, `_${tierPad}`);
      }
      bindParams.push(`tier${tier}`);
    }
  }

  if (landType) {
    conditions.push("lp.land_type = ?");
    bindParams.push(landType);
  }

  const where = `WHERE ${conditions.join(" AND ")}`;

  const rows = db.prepare<unknown[]>(`
    SELECT lp.land_id, lp.name, lp.land_type, lp.tiers_available, lp.entities,
           lp.permissions_use, lp.last_crawled, lp.tree_count, lp.soil_count,
           lr.soil_tiers
    FROM land_placements lp
    LEFT JOIN land_reports lr ON lr.land_id = lp.land_id
    ${where}
    ORDER BY lp.last_crawled DESC
    LIMIT ?
  `).all(...bindParams, MAX_CANDIDATES) as LandRow[];

  // Build candidate list (public lands with entity matches)
  const candidates: ReadyLand[] = rows
    .map(row => {
      const tiersAvailable: string[] = safeJsonArray(row.tiers_available);
      const entities: string[]       = safeJsonArray(row.entities);
      const permissionsUse: string[] = safeJsonArray(row.permissions_use);

      // Tree/farm spots come from tree_count/soil_count — no entity strings for them.
      // For stone industry, also match "kiln" entities.
      const entityPatterns = (isTreeIndustry || isFarmIndustry) ? [] : (industry === "stone" ? ["stone", "kiln"] : [industry]);

      // For farm, resolve tier using companion soil_tiers data first (most accurate),
      // then fall back to tiers_available labels from the map API.
      const companionSoilTiers: Record<string, number> = isFarmIndustry
        ? (() => { try { return JSON.parse(row.soil_tiers ?? "{}") as Record<string, number>; } catch { return {}; } })()
        : {};
      const companionSoilCount = isFarmIndustry && tier !== undefined
        ? (companionSoilTiers[String(tier)] ?? 0)
        : 0;
      const hasSoilTierData = isFarmIndustry && Object.keys(companionSoilTiers).length > 0;
      let soilTierSource: ReadyLand["soilTierSource"] = undefined;

      // Tier check: for farm, prefer companion data; for others use entity suffix + tiers_available.
      const tierPad2 = tier !== undefined ? String(tier).padStart(2, "0") : null;
      const tierOk = tier === undefined
        ? true
        : isFarmIndustry
          ? hasSoilTierData
            ? companionSoilCount > 0          // companion data exists → trust it
            : tiersAvailable.includes(`tier${tier}`)  // fallback: land-level tier label
          : (tiersAvailable.includes(`tier${tier}`)
             || (tierPad2 !== null && entities.some(e => e.toLowerCase().endsWith(`_${tierPad2}`))));

      if (isFarmIndustry && tier !== undefined) {
        soilTierSource = hasSoilTierData ? "companion" : "labels";
      }

      const entityMatches = (isTreeIndustry || isFarmIndustry) ? [] : (!tierOk ? [] : entities.filter(e => {
        const el = e.toLowerCase();
        if (!entityPatterns.some(p => el.includes(p.toLowerCase()))) return false;
        // When a specific tier is requested, only include entities of that tier.
        if (tier !== undefined && tierPad2 !== null) {
          const m = el.match(/_(\d{2})$/);
          if (m) return m[1] === tierPad2; // entity has tier suffix — must match
        }
        return true;
      }));
      const boosts = entities.filter(e => {
        const el = e.toLowerCase();
        // Exclude Yieldstone Press (Hearth Hall generator) — not a production boost
        if (el.includes("yieldgenerator")) return false;
        return el.includes("boost") || el.includes("speed") || el.includes("yield") || el.includes("production");
      });
      const isPublic = isLandPublic(permissionsUse, guildHandle);
      // For farm: use companion-counted tier-specific count when available;
      // when tierOk=false (tier doesn't match), spotCount must be 0 to filter the land out.
      const spotCount = isTreeIndustry ? (row.tree_count ?? 0)
                      : isFarmIndustry ? (
                          !tierOk ? 0
                          : hasSoilTierData && tier !== undefined ? companionSoilCount
                          : (row.soil_count ?? 0)
                        )
                      : entityMatches.length;

      return {
        landId:         row.land_id,
        landNumber:     row.land_id.replace(/^pixelsNFTFarm-/, ""),
        name:           row.name,
        landType:       row.land_type,
        tiersAvailable,
        entityMatches,
        boosts,
        isPublic,
        permissionsUse,
        lastCrawled:    row.last_crawled,
        spotCount,
        available:      spotCount,  // will be updated from live check
        liveChecked:    false,
        soilTierSource,
      };
    })
    .filter(l => l.isPublic && l.spotCount > 0)
    // Exclude over-cap outliers — these lands existed before the game's resource cap
    // was introduced and can no longer be used (game won't load them for gathering).
    .filter(l => (isTreeIndustry || isFarmIndustry)
      ? (l.spotCount <= LAND_SPOT_OUTLIER_CAP_TREES)
      : (l.spotCount <= LAND_SPOT_OUTLIER_CAP_ENTITIES)
    )
    .sort((a, b) => {
      if (b.spotCount !== a.spotCount) return b.spotCount - a.spotCount;
      if (b.boosts.length !== a.boosts.length) return b.boosts.length - a.boosts.length;
      return a.landNumber.localeCompare(b.landNumber, undefined, { numeric: true });
    });

  // ---------------------------------------------------------------------------
  // Live check: fetch current entity counts in parallel batches of 8.
  // Stop early when 8 available lands found OR 60 total checks done.
  // ---------------------------------------------------------------------------
  const confirmed: ReadyLand[] = [];
  let totalChecked = 0;

  for (let i = 0; i < candidates.length && confirmed.length < limit && totalChecked < MAX_LIVE_CHECKS; i += LIVE_BATCH_SIZE) {
    const batch = candidates.slice(i, i + LIVE_BATCH_SIZE);
    totalChecked += batch.length;

    // Stone entities are ent_kiln_* — use "kiln" for live match, not "stone"
    const livePattern = industry === "stone" ? "kiln" : industry;
    const results = await Promise.all(
      batch.map(land => fetchLiveCount(land.landId, livePattern).then(r => ({ land, liveResult: r })))
    );

    for (const { land, liveResult } of results) {
      if (liveResult !== null) {
        land.available   = liveResult.available;
        land.liveChecked = true;
        if (land.available === 0) continue; // live check confirms no entities — skip
      }
      // liveResult === null: live check failed or no state available — include with crawl count
      confirmed.push(land);
      if (confirmed.length >= limit) break;
    }
  }

  // Sort confirmed: available DESC, then boosted first, then land number
  confirmed.sort((a, b) => {
    if (b.available !== a.available) return b.available - a.available;
    if (b.boosts.length !== a.boosts.length) return b.boosts.length - a.boosts.length;
    return a.landNumber.localeCompare(b.landNumber, undefined, { numeric: true });
  });

  resultCache.set(cacheKey, { result: confirmed, cachedAt: Date.now() });
  return confirmed.slice(0, limit);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function safeJsonArray(json: string): string[] {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as unknown[]).map(String) : [];
  } catch {
    return [];
  }
}

function isLandPublic(permissionsUse: string[], guildHandle?: string): boolean {
  if (permissionsUse.length === 0) return true;
  for (const p of permissionsUse) {
    const lower = p.toLowerCase();
    if (lower === "public" || lower === "everyone" || lower === "all" || lower === "open" || lower === "any") {
      return true;
    }
    if (guildHandle && lower.includes(guildHandle.toLowerCase())) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Text formatter for chat answers
// ---------------------------------------------------------------------------

// Industry → display unit (plural noun for entity count display)
const INDUSTRY_UNIT: Record<string, string> = {
  mine:       "mines",
  tree:       "trees",
  farm:       "farm spots",
  cook:       "cooking stations",
  bbq:        "BBQ stations",
  stone:      "stoneshaping kilns",
  fish:       "fishing ponds",
  metal:      "metalwork stations",
  animal:     "animal pens",
  woodwork:   "woodworking stations",
  wine:       "winery stations",
  windmill:   "windmills",
  textile:    "textile mill stations",
  apiary:     "apiaries",
  coop:       "chicken coops",
  slug:       "slug ranch stations",
};

function industryUnit(industry: string, count: number): string {
  return INDUSTRY_UNIT[industry.toLowerCase()] ?? `${industry.toLowerCase()} spot${count !== 1 ? "s" : ""}`;
}

function displayLandType(landType: string | null): string {
  if (!landType) return "";
  // "land" is the soil/grass land type — call it "grass land" to avoid "land land"
  const label = landType === "land" ? "grass" : landType;
  return ` (${label})`;
}

export function formatReadyLandsAnswer(params: {
  lands:          ReadyLand[];
  industry:       string;     // resolved industry pattern: "mine", "tree", "farm", etc.
  tier?:          number;
  landType?:      string;
  totalInDB:      number;
}): string {
  const { lands, industry, tier, landType, totalInDB } = params;
  // Use resolved industry key so INDUSTRY_UNIT lookup works regardless of what word the player typed.
  const unit       = industryUnit(industry, 0);
  const tierLabel  = tier ? `tier ${tier} ` : "";
  const typeDisplay = landType === "land" ? "grass" : landType;
  const typeLabel  = typeDisplay ? ` on ${typeDisplay} land` : "";

  if (lands.length === 0) {
    if (industry === "farm" && tier === 1) {
      return `Tier 1 soil is usually on players' own specks — you can place tier 1 (and a limited amount of tier 2) soil on your speck.`;
    }
    const broadenHints: string[] = [];
    if (landType) broadenHints.push(`remove the ${typeDisplay} land type filter`);
    if (tier) broadenHints.push(`try without a tier filter`);
    if (broadenHints.length === 0) broadenHints.push(`check back later or try a different industry`);
    return (
      `No public lands with ${tierLabel}${unit}${typeLabel} found right now. ` +
      `The crawler covers ~5,000 lands; try broadening your search — ${broadenHints.join(", or ")}.`
    );
  }

  // Determine soil tier source for the footer note (farm industry only).
  const farmTierSources = industry === "farm" && tier !== undefined
    ? [...new Set(lands.map(l => l.soilTierSource).filter(Boolean))]
    : [];
  const soilTierNote = farmTierSources.length > 0
    ? farmTierSources.includes("companion")
      ? farmTierSources.includes("labels")
        ? `\n(Soil tier counts: some seen by companion users; others from land tier labels only)`
        : `\n(Soil tier counts confirmed by companion users visiting these lands)`
      : `\n(Soil tier from land tier labels — not yet confirmed by companion users)`
    : "";

  // Always "readiness not confirmed" — farm_details has no ready/depleted state field.
  const header = `Public lands with ${tierLabel}${unit}${typeLabel} — top ${lands.length} shown (readiness not confirmed):`;
  const lines: string[] = [header];

  for (let i = 0; i < lands.length; i++) {
    const l = lands[i];
    const num      = l.landNumber;
    const type     = displayLandType(l.landType);
    const count    = l.available;
    const unitStr  = industryUnit(industry, count);
    const availStr = `${count} ${tierLabel}${unitStr}`;

    const boostNames = l.boosts.slice(0, 2).map(b =>
      b.replace(/^ent_/, "").replace(/_/g, " ").replace(/\b\w/g, c => c.toUpperCase())
    );
    const boostNote = boostNames.length > 0 ? ` · boost: ${boostNames.join(", ")}` : "";

    lines.push(`${i + 1}. Land ${num}${type} — ${availStr}${boostNote}`);
  }

  if (soilTierNote) lines.push(soilTierNote);
  lines.push(`\nTo visit: go to Terra Villa (TV1) and use the Infiniportal at the bottom left (just under the main fountain), then enter the land number.`);

  return lines.join("\n");
}
