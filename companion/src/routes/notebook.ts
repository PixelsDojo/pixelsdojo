import { Router, Request, Response } from "express";
import * as fs from "fs";
import * as path from "path";
import {
  listNotebookGoals, insertNotebookGoal, updateNotebookGoal, deleteNotebookGoal,
  listShoppingItems, insertShoppingItem, deleteShoppingItem as dbDeleteShoppingItem,
  listTimers, insertTimer, deleteTimer as dbDeleteTimer,
  listDiaryEntries, STATIC_DIR,
  getPlayerStorage, upsertPlayerStorage, deletePlayerStorageChest,
  getPlayerPrefs, setPlayerPref,
} from "../db/database";
import {
  findItemsInQuestion, ItemMatch,
  resolveCraftableRecursive, buildHarvestMap, RecursiveLeaf,
} from "../services/itemLookup";
import { fetchItems, fetchAchievements } from "../services/gameLibrary";

const router = Router();

function validatePlayerId(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : null;
}

// ---------------------------------------------------------------------------
// GET /api/notebook — goals + shopping items + timers in one call
// ---------------------------------------------------------------------------

router.get("/api/notebook", (req: Request, res: Response) => {
  const playerId = validatePlayerId(req.query.playerId);
  if (!playerId) { res.status(400).json({ error: "playerId required" }); return; }
  res.json({
    goals:         listNotebookGoals(playerId),
    shoppingItems: listShoppingItems(playerId),
    timers:        listTimers(playerId),
  });
});

// ---------------------------------------------------------------------------
// Goals CRUD
// ---------------------------------------------------------------------------

router.post("/api/goals", (req: Request, res: Response) => {
  const { playerId: rawId, text: rawText } = req.body as Record<string, unknown>;
  const playerId = validatePlayerId(rawId);
  const text = typeof rawText === "string" && rawText.trim() ? rawText.trim() : null;
  if (!playerId || !text) { res.status(400).json({ error: "playerId and text required" }); return; }
  res.status(201).json(insertNotebookGoal(playerId, text));
});

router.patch("/api/goals/:id", (req: Request, res: Response) => {
  const { playerId: rawId, completed, text: rawText } = req.body as Record<string, unknown>;
  const playerId = validatePlayerId(rawId);
  const id = parseInt(req.params.id, 10);
  if (!playerId || isNaN(id)) { res.status(400).json({ error: "invalid request" }); return; }
  const goal = updateNotebookGoal(id, playerId, {
    completed: typeof completed === "boolean" ? completed : undefined,
    text: typeof rawText === "string" && rawText.trim() ? rawText.trim() : undefined,
  });
  if (!goal) { res.status(404).json({ error: "goal not found" }); return; }
  res.json(goal);
});

router.delete("/api/goals/:id", (req: Request, res: Response) => {
  const playerId = validatePlayerId(req.query.playerId);
  const id = parseInt(req.params.id, 10);
  if (!playerId || isNaN(id)) { res.status(400).json({ error: "invalid request" }); return; }
  deleteNotebookGoal(id, playerId);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Shopping list CRUD
// ---------------------------------------------------------------------------

router.post("/api/shopping-list", (req: Request, res: Response) => {
  const { playerId: rawId, text: rawText, quantity: rawQty } = req.body as Record<string, unknown>;
  const playerId = validatePlayerId(rawId);
  const text = typeof rawText === "string" && rawText.trim() ? rawText.trim() : null;
  const quantity = typeof rawQty === "number" && rawQty >= 1 ? Math.floor(rawQty) : 1;
  if (!playerId || !text) { res.status(400).json({ error: "playerId and text required" }); return; }
  res.status(201).json(insertShoppingItem(playerId, text, quantity));
});

router.delete("/api/shopping-list/:id", (req: Request, res: Response) => {
  const playerId = validatePlayerId(req.query.playerId);
  const id = parseInt(req.params.id, 10);
  if (!playerId || isNaN(id)) { res.status(400).json({ error: "invalid request" }); return; }
  dbDeleteShoppingItem(id, playerId);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// GET /api/shopping-list/craft-totals — aggregate ingredients across the list
// ---------------------------------------------------------------------------

router.get("/api/shopping-list/craft-totals", async (req: Request, res: Response) => {
  const playerId = validatePlayerId(req.query.playerId);
  if (!playerId) { res.status(400).json({ error: "playerId required" }); return; }

  const items = listShoppingItems(playerId);
  if (items.length === 0) { res.json({ totals: [], noRecipeItems: [] }); return; }

  // Fetch library once — all per-item calls below hit the 60 s in-process cache.
  let allItems: Record<string, any>;
  let allAchievements: Record<string, any>;
  try {
    [allItems, allAchievements] = await Promise.all([fetchItems(), fetchAchievements()]);
  } catch (err: any) {
    res.status(502).json({ error: err.message ?? String(err) }); return;
  }
  const harvestMap = buildHarvestMap(allItems);

  const aggregated = new Map<string, RecursiveLeaf>();
  const noRecipeItems: string[] = [];

  for (const item of items) {
    // Name matching — still uses findItemsInQuestion (hits cache, no extra HTTP call).
    let matches: ItemMatch[];
    try { matches = await findItemsInQuestion(item.text); } catch { matches = []; }

    const best = matches[0];
    if (!best) {
      noRecipeItems.push(item.quantity > 1 ? `${item.text} ×${item.quantity}` : item.text);
      continue;
    }

    // craftIngredients === null means no craftable recipe exists in the library.
    if (best.craftIngredients === null) {
      const label = item.quantity > 1 ? `${best.itemName} ×${item.quantity}` : best.itemName;
      noRecipeItems.push(label);
      continue;
    }

    // Full recursive resolution — walks every level until raw ingredients.
    const leafMap = resolveCraftableRecursive(
      best.itemId, item.quantity, allItems, allAchievements, harvestMap,
    );

    for (const [id, leaf] of leafMap) {
      const ex = aggregated.get(id);
      if (ex) { ex.totalQuantity += leaf.totalQuantity; }
      else { aggregated.set(id, { ...leaf }); }
    }
  }

  const totals = [...aggregated.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((leaf) => ({
      id:            leaf.id,
      name:          leaf.name,
      quantity:      leaf.totalQuantity,
      obtainMethod:  leaf.obtainMethod,
      harvestSources: leaf.harvestSources.length > 0 ? leaf.harvestSources : undefined,
    }));

  res.json({ totals, noRecipeItems });
});

// ---------------------------------------------------------------------------
// Timers CRUD
// ---------------------------------------------------------------------------

router.post("/api/timers", (req: Request, res: Response) => {
  const { playerId: rawId, label: rawLabel, fireAt: rawFireAt } = req.body as Record<string, unknown>;
  const playerId = validatePlayerId(rawId);
  const label  = typeof rawLabel  === "string"  && rawLabel.trim() ? rawLabel.trim() : null;
  const fireAt = typeof rawFireAt === "number"  && rawFireAt > 0 ? Math.floor(rawFireAt) : null;
  if (!playerId || !label || !fireAt) { res.status(400).json({ error: "playerId, label and fireAt required" }); return; }
  res.status(201).json(insertTimer(playerId, label, fireAt));
});

router.delete("/api/timers/:id", (req: Request, res: Response) => {
  const playerId = validatePlayerId(req.query.playerId);
  const id = parseInt(req.params.id, 10);
  if (!playerId || isNaN(id)) { res.status(400).json({ error: "invalid request" }); return; }
  dbDeleteTimer(id, playerId);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// GET /api/diary — paginated diary entries, newest first
// ---------------------------------------------------------------------------

router.get("/api/diary", (req: Request, res: Response) => {
  const playerId = validatePlayerId(req.query.playerId);
  if (!playerId) { res.status(400).json({ error: "playerId required" }); return; }
  const page    = Math.max(1, parseInt(String(req.query.page ?? "1"), 10) || 1);
  const perPage = 10;
  const { entries, total } = listDiaryEntries(playerId, page, perPage);
  res.json({ entries, total, page, pages: Math.ceil(total / perPage) || 0 });
});

// ---------------------------------------------------------------------------
// GET  /api/player-storage            — returns all chest snapshots for a player
// POST /api/player-storage/chest      — upsert one chest (body: {playerId, mid, ...fields})
// DELETE /api/player-storage/chest    — remove one chest (?playerId=&mid=)
// ---------------------------------------------------------------------------

router.get("/api/player-storage", (req: Request, res: Response) => {
  const playerId = validatePlayerId(req.query.playerId);
  if (!playerId) { res.status(400).json({ error: "playerId required" }); return; }
  res.json(getPlayerStorage(playerId));
});

router.post("/api/player-storage/chest", (req: Request, res: Response) => {
  const { playerId: rawId, mid: rawMid, ...rest } = req.body as Record<string, unknown>;
  const playerId = validatePlayerId(rawId);
  const mid = typeof rawMid === "string" && rawMid.trim() ? rawMid.trim() : null;
  if (!playerId || !mid) { res.status(400).json({ error: "playerId and mid required" }); return; }
  upsertPlayerStorage(playerId, {
    [mid]: {
      items:       Array.isArray(rest.items)              ? (rest.items as Array<{itemId:string;qty:number}>) : [],
      size:        typeof rest.size === "number"           ? rest.size        : 0,
      entityType:  typeof rest.entityType === "string"    ? rest.entityType  : null,
      storageName: typeof rest.storageName === "string"   ? rest.storageName : null,
      landId:      typeof rest.landId === "string"        ? rest.landId      : null,
      source:      typeof rest.source === "string"        ? rest.source      : null,
      capturedAt:  typeof rest.capturedAt === "number"    ? rest.capturedAt  : Date.now(),
    },
  });
  res.json({ ok: true });
});

router.delete("/api/player-storage/chest", (req: Request, res: Response) => {
  const playerId = validatePlayerId(req.query.playerId);
  const mid = typeof req.query.mid === "string" && req.query.mid.trim() ? req.query.mid.trim() : null;
  if (!playerId || !mid) { res.status(400).json({ error: "playerId and mid required" }); return; }
  deletePlayerStorageChest(playerId, mid);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// GET  /api/player-prefs?playerId=X  — all flags for this player
// POST /api/player-prefs             — upsert one pref {playerId, key, value}
// ---------------------------------------------------------------------------

router.get("/api/player-prefs", (req: Request, res: Response) => {
  const playerId = validatePlayerId(req.query.playerId);
  if (!playerId) { res.status(400).json({ error: "playerId required" }); return; }
  res.json(getPlayerPrefs(playerId));
});

router.post("/api/player-prefs", (req: Request, res: Response) => {
  const { playerId: rawId, key: rawKey, value } = req.body as Record<string, unknown>;
  const playerId = validatePlayerId(rawId);
  const key = typeof rawKey === "string" && rawKey.trim() ? rawKey.trim() : null;
  if (!playerId || !key) { res.status(400).json({ error: "playerId and key required" }); return; }
  if (value === undefined) { res.status(400).json({ error: "value required" }); return; }
  setPlayerPref(playerId, key, value);
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// GET /api/currencies — static currency name + sprite table, built from the
// bundled library and i18n JSON files.  Cached in-process after first read.
// The extension uses this to render friendly names and icons in the Diary.
// ---------------------------------------------------------------------------
let _currencyCache: Record<string, { name: string; sprite: string | null }> | null = null;

router.get("/api/currencies", (_req: Request, res: Response) => {
  if (_currencyCache) { res.json(_currencyCache); return; }
  try {
    const lib  = JSON.parse(fs.readFileSync(path.join(STATIC_DIR, "library_10.5.json"), "utf8"));
    const i18n = JSON.parse(fs.readFileSync(path.join(STATIC_DIR, "i18n_en.json"), "utf8"));
    const currencies: Record<string, { image?: string }> = lib.currencies ?? {};

    // Build name map: prefer currency.* over loyalty_currency.* for the same id.
    const names: Record<string, string> = {};
    for (const [k, v] of Object.entries(i18n as Record<string, unknown>)) {
      if (typeof v !== "string") continue;
      if (k.startsWith("currency.cur_") && k.endsWith("_name")) {
        const id = "cur_" + k.slice("currency.cur_".length, -5);
        names[id] = v;
      }
    }
    // Loyalty names only fill gaps
    for (const [k, v] of Object.entries(i18n as Record<string, unknown>)) {
      if (typeof v !== "string") continue;
      if (k.startsWith("loyalty_currency.cur_") && k.endsWith("_name")) {
        const id = "cur_" + k.slice("loyalty_currency.cur_".length, -5);
        if (!names[id]) names[id] = v;
      }
    }

    const result: Record<string, { name: string; sprite: string | null }> = {};
    const allIds = new Set([...Object.keys(currencies), ...Object.keys(names)]);
    for (const id of allIds) {
      const raw = (currencies[id] as Record<string, unknown> | undefined);
      const spriteRaw = (raw?.sprite as Record<string, unknown> | undefined)?.image;
      const sprite = typeof spriteRaw === "string"
        ? (spriteRaw.startsWith("//") ? "https:" + spriteRaw : spriteRaw)
        : null;
      result[id] = { name: names[id] ?? id, sprite };
    }
    _currencyCache = result;
    res.json(result);
  } catch (err) {
    console.error("[currencies] failed to build currency table:", err);
    res.status(500).json({ error: "failed to load currency data" });
  }
});

// ---------------------------------------------------------------------------
// GET /api/items-meta — item id → { name, imageUrl } for storage pop-up icons
// Cached in-process after first read.
// ---------------------------------------------------------------------------
const CDN_BASE = "https://pixelscdn.xyz";
let _itemsMetaCache: Record<string, { name: string; imageUrl: string | null }> | null = null;

router.get("/api/items-meta", (_req: Request, res: Response) => {
  if (_itemsMetaCache) { res.json(_itemsMetaCache); return; }
  try {
    const lib  = JSON.parse(fs.readFileSync(path.join(STATIC_DIR, "library_10.5.json"), "utf8"));
    const i18n = JSON.parse(fs.readFileSync(path.join(STATIC_DIR, "i18n_en.json"), "utf8"));
    const items: Record<string, unknown> = lib.items ?? {};

    const idToName: Record<string, string> = {};
    for (const [k, v] of Object.entries(i18n as Record<string, unknown>)) {
      if (typeof v !== "string" || !k.endsWith("_name")) continue;
      const id = k.slice(0, -5);
      if (id.startsWith("itm_") && !idToName[id]) idToName[id] = v;
    }

    const result: Record<string, { name: string; imageUrl: string | null }> = {};
    for (const [id, item] of Object.entries(items)) {
      const rawImg = (item as Record<string, unknown>).image;
      const imageUrl = typeof rawImg === "string"
        ? rawImg.replace("cdn:", CDN_BASE)
        : null;
      result[id] = { name: idToName[id] ?? id, imageUrl };
    }
    _itemsMetaCache = result;
    res.json(result);
  } catch (err) {
    console.error("[items-meta] failed:", err);
    res.status(500).json({ error: "failed to load items metadata" });
  }
});

export default router;
