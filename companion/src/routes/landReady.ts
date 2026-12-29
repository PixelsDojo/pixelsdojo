import { debugKeyMatches } from "../services/debugAuth";
import { Router, Request, Response } from "express";
import { db } from "../db/database";

const router = Router();

// Companion land finder is retired. Pixels now has its own in-game land finder.
router.get("/api/lands/ready", (_req: Request, res: Response) => {
  res.status(410).json({
    error: "Companion land finder has been retired. Use the land finder in Pixels.",
  });
});


// GET /debug/lands?key=<debug_key>&land=<land_number>
// Shows the full decision trail for one land: DB row, live check, filter reasons.
// Protected by DEBUG_KEY env var (default "dev").
router.get("/debug/lands", async (req: Request, res: Response) => {
  if (!debugKeyMatches(req)) {
    res.status(403).json({ error: "Unauthorized" });
    return;
  }

  const rawLand = req.query.land;
  if (!rawLand || typeof rawLand !== "string") {
    res.status(400).json({ error: "land param required (numeric land ID)" });
    return;
  }

  const landId = rawLand.startsWith("pixelsNFTFarm-")
    ? rawLand
    : `pixelsNFTFarm-${rawLand}`;

  type LandDebugRow = {
    land_id: string; name: string | null; land_type: string | null;
    tiers_available: string; entities: string; permissions_use: string; last_crawled: number;
  };

  const row = db.prepare<unknown[]>(
    `SELECT land_id, name, land_type, tiers_available, entities, permissions_use, last_crawled
     FROM land_placements WHERE land_id = ?`
  ).get(landId) as LandDebugRow | undefined;

  if (!row) {
    res.json({ landId, inDB: false, note: "Land not found in crawl index" });
    return;
  }

  const parseArr = (s: string): string[] => {
    try { const p = JSON.parse(s); return Array.isArray(p) ? p.map(String) : []; } catch { return []; }
  };

  const entities       = parseArr(row.entities);
  const tiersAvailable = parseArr(row.tiers_available);
  const permissionsUse = parseArr(row.permissions_use);

  // Live check
  const PIXELS_SERVER = (process.env.PIXELS_SERVER_URL ?? "https://pixels-server.pixels.xyz").replace(/\/$/, "");
  const BROWSER_HEADERS = {
    Origin: "https://play.pixels.xyz", Referer: "https://play.pixels.xyz/",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
  };

  // Fetch farm_details — entity list (no state/timer field confirmed so far)
  let liveData: unknown = null;
  let liveError: string | null = null;
  try {
    const liveUrl = `${PIXELS_SERVER}/v1/infiniportal/farm_details/${landId}`;
    const liveRes = await fetch(liveUrl, { headers: BROWSER_HEADERS, signal: AbortSignal.timeout(10_000) });
    if (liveRes.ok) {
      liveData = await liveRes.json();
    } else {
      liveError = `HTTP ${liveRes.status}`;
    }
  } catch (err) {
    liveError = err instanceof Error ? err.message : String(err);
  }

  // Fetch /v1/map — looking for per-entity state fields (generic.state, utcRefresh,
  // current, trackers, displayInfo) that would let us distinguish ready vs depleted.
  let mapData: unknown = null;
  let mapError: string | null = null;
  try {
    const mapUrl = `${PIXELS_SERVER}/v1/map/${landId}`;
    const mapRes = await fetch(mapUrl, { headers: BROWSER_HEADERS, signal: AbortSignal.timeout(10_000) });
    if (mapRes.ok) {
      mapData = await mapRes.json();
    } else {
      mapError = `HTTP ${mapRes.status}`;
    }
  } catch (err) {
    mapError = err instanceof Error ? err.message : String(err);
  }

  // Filter checks for common query params
  const industry = typeof req.query.industry === "string" ? req.query.industry : null;
  const tier = typeof req.query.tier === "string" ? parseInt(req.query.tier, 10) : null;
  const landType = typeof req.query.landType === "string" ? req.query.landType : null;

  const filterChecks: Record<string, unknown> = {
    land_type_in_db:    row.land_type,
    tiers_available:    tiersAvailable,
    entities_count:     entities.length,
    entities_sample:    entities.slice(0, 20),
    permissions_use:    permissionsUse,
    age_minutes:        Math.round((Date.now() - row.last_crawled) / 60_000),
  };

  if (industry) {
    const entityMatches = entities.filter(e => e.toLowerCase().includes(industry.toLowerCase()));
    filterChecks.industry_filter = { industry, entityMatches, pass: entityMatches.length > 0 };
  }
  if (tier !== null && !isNaN(tier)) {
    const tierSuffix    = `_t${tier}`;
    const tierSuffixPad = `_${String(tier).padStart(2, "0")}`;
    const tierMatches = entities.filter(e => e.endsWith(tierSuffix) || e.endsWith(tierSuffixPad));
    filterChecks.tier_filter = { tier, tierSuffix, tierSuffixPad, tierMatches, pass: tierMatches.length > 0 };
  }
  if (landType) {
    filterChecks.land_type_filter = { required: landType, actual: row.land_type, pass: row.land_type === landType };
  }

  const isPublic = permissionsUse.length === 0 ||
    permissionsUse.some(p => ["public","everyone","all","open","any"].includes(p.toLowerCase()));
  filterChecks.is_public = isPublic;

  res.json({
    landId,
    inDB: true,
    dbRow: { ...row, entities_parsed: entities, tiers_available_parsed: tiersAvailable, permissions_use_parsed: permissionsUse },
    filterChecks,
    // farm_details: entity list with {id, world, entity} — no state/timer field yet confirmed
    liveData: liveData ?? null,
    liveError: liveError ?? null,
    // /v1/map: looking for per-entity state (generic.state, utcRefresh, trackers, etc.)
    mapData: mapData ?? null,
    mapError: mapError ?? null,
  });
});

export default router;
