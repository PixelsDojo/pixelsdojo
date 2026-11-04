import path from "path";

// ---------------------------------------------------------------------------
// Single source of truth for the companion's repo-shipped static data
// (tips, guides, library snapshot, i18n seed, staples).
//
// Resolved relative to this file, so it works the same whether the code runs
// from companion/src (ts-node) or companion/dist (compiled), and no matter
// which directory the site server was started from:
//   companion/src/paths.ts   → companion/static
//   companion/dist/paths.js  → companion/static
//
// COMPANION_STATIC_DIR can override it (tests / unusual layouts only).
// ---------------------------------------------------------------------------
export const STATIC_DIR: string =
  process.env.COMPANION_STATIC_DIR && process.env.COMPANION_STATIC_DIR.trim() !== ""
    ? path.resolve(process.env.COMPANION_STATIC_DIR)
    : path.resolve(__dirname, "..", "static");
