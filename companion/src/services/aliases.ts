import fs from "fs";
import path from "path";
import { CatalogRow, listCatalogRows, getCatalogRowsByDisplayName } from "../db/database";
import { STATIC_DIR } from "../paths";
import { normalizeText, singularAll, containsPhrase } from "./text";

// ---------------------------------------------------------------------------
// Player words -> real item names.
//
// Players say "iron ore", "planks" or "Clayum"; the game calls them "Irontite
// Ore", "Sawstump Plank" and "Clayum Matrix". static/aliases.json maps the
// first to the second:
//
//   { "curated":   { "iron ore": ["Irontite Ore"] },     <- YOUR words; edit freely
//     "generated": { ... } }                              <- rewritten by `npm run build:aliases`
//
// Curated entries win over generated ones. Values are catalog display names.
// A name that is not in the catalog (typo, removed item) is skipped with one
// warning; a broken JSON file is ignored with one warning. Neither can crash
// the site. The file is re-read when it changes on disk.
// ---------------------------------------------------------------------------

export interface AliasFile {
  curated:   Record<string, string[]>;
  generated: Record<string, string[]>;
}

export interface AliasHit {
  key:     string;       // the alias phrase that matched, e.g. "iron ore"
  rows:    CatalogRow[]; // real catalog rows it points at (usable ones only)
  curated: boolean;      // from the hand-edited "curated" part (true) or built from the catalog (false)
}

function aliasFilePath(): string {
  const override = process.env.COMPANION_ALIASES_FILE;
  return override && override.trim() !== "" ? path.resolve(override) : path.join(STATIC_DIR, "aliases.json");
}

let cache: { file: string; mtimeMs: number; map: Map<string, string[]>; curatedKeys: Set<string>; sizeCurated: number; sizeGenerated: number } | null = null;
const warned = new Set<string>();

function warnOnce(msg: string): void {
  if (warned.has(msg)) return;
  warned.add(msg);
  console.warn("[aliases] " + msg);
}

function cleanList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim());
}

function readSection(obj: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (k.startsWith("_")) continue; // _readme and friends
    const key = normalizeText(k);
    const list = cleanList(v);
    if (key && list.length) out[key] = list;
  }
  return out;
}

export function readAliasFile(): AliasFile {
  const file = aliasFilePath();
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    return { curated: readSection(raw.curated), generated: readSection(raw.generated) };
  } catch (err) {
    warnOnce("could not read " + file + " (" + ((err as Error).message || "error") + ") — aliases are off until it is fixed");
    return { curated: {}, generated: {} };
  }
}

function loadMap(): Map<string, string[]> {
  const file = aliasFilePath();
  let mtimeMs = -1;
  try { mtimeMs = fs.statSync(file).mtimeMs; } catch { /* missing file handled below */ }
  if (cache && cache.file === file && cache.mtimeMs === mtimeMs) return cache.map;

  const parsed = readAliasFile();
  const map = new Map<string, string[]>();
  for (const [k, v] of Object.entries(parsed.generated)) map.set(k, v);
  for (const [k, v] of Object.entries(parsed.curated)) map.set(k, v); // curated wins
  cache = { file, mtimeMs, map, curatedKeys: new Set(Object.keys(parsed.curated)), sizeCurated: Object.keys(parsed.curated).length, sizeGenerated: Object.keys(parsed.generated).length };
  return map;
}

export function aliasStats(): { curated: number; generated: number; file: string } {
  loadMap();
  return { curated: cache ? cache.sizeCurated : 0, generated: cache ? cache.sizeGenerated : 0, file: path.basename(aliasFilePath()) };
}

// Only items a player can actually obtain or make: classified and not retired.
function usable(rows: CatalogRow[]): CatalogRow[] {
  return rows.filter((r) => r.category !== "retired" && (r.category !== null || !!r.kind));
}

// Resolve one alias key to real rows. Unknown names are skipped (and reported once).
export function resolveAlias(key: string): CatalogRow[] {
  const names = loadMap().get(normalizeText(key));
  if (!names) return [];
  const out: CatalogRow[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    const rows = usable(getCatalogRowsByDisplayName(name));
    if (rows.length === 0) {
      warnOnce('alias "' + key + '" points at "' + name + '", which is not an obtainable item in the catalog — skipped');
      continue;
    }
    const r = rows[0];
    if (!seen.has(r.item_id)) { seen.add(r.item_id); out.push(r); }
  }
  return out;
}

// Find the longest alias phrase that appears in the question. Singular and
// plural wording match each other ("planks" finds the "plank" entry and back).
export function findAliasInQuestion(questionNormalized: string): AliasHit | null {
  const map = loadMap();
  const q = singularAll(questionNormalized);
  let bestKey: string | null = null;
  for (const key of map.keys()) {
    if (bestKey !== null && key.length <= bestKey.length) continue;
    if (containsPhrase(q, singularAll(key))) bestKey = key;
  }
  if (bestKey === null) return null;
  const rows = resolveAlias(bestKey);
  return rows.length ? { key: bestKey, rows, curated: !!cache && cache.curatedKeys.has(bestKey) } : null;
}

// All keys, for tests and the status page
export function listAliasKeys(): string[] {
  return [...loadMap().keys()].sort();
}

export function listAllCatalogNamesNormalized(): Set<string> {
  const s = new Set<string>();
  for (const r of listCatalogRows()) s.add(normalizeText(r.display_name));
  return s;
}

export function _resetAliasCacheForTests(): void { cache = null; warned.clear(); }
