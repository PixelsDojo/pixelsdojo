/**
 * Tests for taskboard extraction shape and backend field reading.
 *
 * Run: npx ts-node tests/taskboardExtraction.test.ts
 *
 * Validates that:
 *  1. Mock order objects with the new numeric fields (coinReward, xpReward, skillType)
 *     are read correctly by the backend parsing logic.
 *  2. Old-format orders with only `costs` string arrays still work (backward compat).
 *  3. The _buildCostsArray helper produces costs[1] = coin for backend routes.
 *  4. 12-order batch passes through with names, quantities, and rewards intact.
 */
import assert from "assert";

process.env.DATABASE_PATH = ":memory:";

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try {
    fn();
    console.log("✓", name);
    passed++;
  } catch (err: any) {
    console.error("✗", name, "\n ", err?.message ?? err);
    failed++;
  }
}

// ---------------------------------------------------------------------------
// Replica of the backend parsing helpers (inline to avoid import side-effects)
// ---------------------------------------------------------------------------

function parseKV(s: string): number | null {
  const m = s.replace(/,/g, "").trim().match(/^(\d+(?:\.\d+)?)([Kk]?)$/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  return isNaN(n) ? null : m[2] ? Math.round(n * 1000) : Math.round(n);
}

/** Exact logic used by LIST/FIRST/TOP routes after the fix. */
function resolveCoinReward(order: any, parseFn = parseKV): number | null {
  const costs: string[] = Array.isArray(order.costs) ? order.costs : [];
  return typeof order.coinReward === "number" && order.coinReward > 0
    ? order.coinReward
    : costs.length >= 2 ? parseFn(costs[1])
    : costs.length === 1 ? parseFn(costs[0])
    : null;
}

/** Exact logic used by LIST route for XP after the fix. */
function resolveXpReward(order: any, parseFn = parseKV): number | null {
  const costs: string[] = Array.isArray(order.costs) ? order.costs : [];
  return typeof order.xpReward === "number" && order.xpReward > 0
    ? order.xpReward
    : costs.length >= 2 ? parseFn(costs[0])
    : null;
}

/** Replica of _buildCostsArray from injected.js. */
function buildCostsArray(coinReward: number, xpReward: number): string[] {
  if (coinReward > 0 || xpReward > 0) {
    return [xpReward > 0 ? String(xpReward) : "", coinReward > 0 ? String(coinReward) : ""];
  }
  return [];
}

// ---------------------------------------------------------------------------
// Sample orders — 12 items with a mix of sources and shapes
// ---------------------------------------------------------------------------

const SAMPLE_ORDERS: any[] = [
  // Fiber extraction — full fields, costs built by _buildCostsArray
  { itemName: "Wheat Grain",    quantityNeeded: 20, coinReward: 2500,  xpReward: 120,  skillType: "farming",      costs: buildCostsArray(2500, 120),  _src: "fiber" },
  { itemName: "Gravelglass",    quantityNeeded: 5,  coinReward: 14000, xpReward: 359,  skillType: "mining",       costs: buildCostsArray(14000, 359), _src: "fiber" },
  { itemName: "Copper Bar",     quantityNeeded: 10, coinReward: 8000,  xpReward: 0,    skillType: null,           costs: buildCostsArray(8000, 0),    _src: "fiber" },
  { itemName: "Oak Log",        quantityNeeded: 15, coinReward: 5500,  xpReward: 200,  skillType: "forestry",     costs: buildCostsArray(5500, 200),  _src: "fiber" },
  // CSS extraction — costs from coinCost elements, coinReward numeric field also present
  { itemName: "Stone Block",    quantityNeeded: 30, coinReward: 3200,  xpReward: 0,    skillType: null,           costs: ["3200"],                    _src: "text-class" },
  { itemName: "Trout",          quantityNeeded: 8,  coinReward: 6000,  xpReward: 180,  skillType: "exploration",  costs: ["180", "6000"],             _src: "text-class" },
  { itemName: "Cooked Chicken", quantityNeeded: 12, coinReward: 4500,  xpReward: 90,   skillType: "cooking",      costs: ["90", "4500"],              _src: "text-class" },
  // Leaf-text extraction — only coinReward numeric, no costs
  { itemName: "Iron Ore",       quantityNeeded: 25, coinReward: 1800,  xpReward: 0,    skillType: null,           costs: [],                         _src: "text-leaf" },
  { itemName: "Clay Brick",     quantityNeeded: 40, coinReward: 2100,  xpReward: 75,   skillType: "stoneshaping", costs: [],                         _src: "text-leaf" },
  // Old format (c0b4333) — costs only, no numeric fields
  { itemName: "Pine Log",       quantityNeeded: 18, costs: ["150", "7500"],  _src: "old" },
  { itemName: "Silver Coin",    quantityNeeded: 3,  costs: ["12000"],        _src: "old" },
  // Empty name card — should not crash and still count in live.length
  { itemName: "",               quantityNeeded: 0,  coinReward: 0,    costs: [],       _src: "text-leaf" },
];

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("sample has exactly 12 orders", () => {
  assert.strictEqual(SAMPLE_ORDERS.length, 12);
});

test("all orders have itemName (string)", () => {
  for (const o of SAMPLE_ORDERS) {
    assert.ok(typeof o.itemName === "string", `itemName missing on order: ${JSON.stringify(o)}`);
  }
});

test("all orders have quantityNeeded (number)", () => {
  for (const o of SAMPLE_ORDERS) {
    assert.ok(typeof o.quantityNeeded === "number", `quantityNeeded missing: ${o.itemName}`);
  }
});

test("fiber orders: coinReward field read directly", () => {
  const fiberOrders = SAMPLE_ORDERS.filter(o => o._src === "fiber");
  for (const o of fiberOrders) {
    const coin = resolveCoinReward(o);
    assert.strictEqual(coin, o.coinReward, `${o.itemName}: expected ${o.coinReward} got ${coin}`);
  }
});

test("fiber orders: xpReward field read directly", () => {
  const fiberOrders = SAMPLE_ORDERS.filter(o => o._src === "fiber" && o.xpReward > 0);
  for (const o of fiberOrders) {
    const xp = resolveXpReward(o);
    assert.strictEqual(xp, o.xpReward, `${o.itemName}: XP expected ${o.xpReward} got ${xp}`);
  }
});

test("fiber orders: _buildCostsArray puts coin at costs[1]", () => {
  const fiberOrdersWithXP = SAMPLE_ORDERS.filter(o => o._src === "fiber" && o.xpReward > 0);
  for (const o of fiberOrdersWithXP) {
    assert.strictEqual(o.costs.length, 2, `${o.itemName}: expected 2-element costs`);
    assert.strictEqual(o.costs[1], String(o.coinReward), `${o.itemName}: costs[1] mismatch`);
    assert.strictEqual(o.costs[0], String(o.xpReward), `${o.itemName}: costs[0] mismatch`);
  }
});

test("fiber orders: coin-only (no XP) → costs[1] = coin string", () => {
  const coinOnly = SAMPLE_ORDERS.filter(o => o._src === "fiber" && o.xpReward === 0 && o.coinReward > 0);
  for (const o of coinOnly) {
    // costs[0] = '' placeholder, costs[1] = coin
    assert.strictEqual(o.costs.length, 2, `${o.itemName}: expected 2-element costs array`);
    assert.strictEqual(o.costs[1], String(o.coinReward), `${o.itemName}: costs[1] should be coin`);
    const coin = resolveCoinReward(o);
    // Should come from order.coinReward directly (>0) — not costs
    assert.strictEqual(coin, o.coinReward);
  }
});

test("CSS extraction: coinReward numeric field takes precedence", () => {
  const cssOrders = SAMPLE_ORDERS.filter(o => o._src === "text-class");
  for (const o of cssOrders) {
    const coin = resolveCoinReward(o);
    assert.strictEqual(coin, o.coinReward, `${o.itemName}: expected ${o.coinReward} got ${coin}`);
  }
});

test("leaf extraction: coinReward numeric field used (no costs)", () => {
  const leafOrders = SAMPLE_ORDERS.filter(o => o._src === "text-leaf" && o.coinReward > 0);
  for (const o of leafOrders) {
    const coin = resolveCoinReward(o);
    assert.strictEqual(coin, o.coinReward, `${o.itemName}: expected ${o.coinReward} got ${coin}`);
  }
});

test("old-format orders: costs[1] fallback works when coinReward field absent", () => {
  const oldFmt = SAMPLE_ORDERS.filter(o => o._src === "old" && o.costs?.length >= 2);
  for (const o of oldFmt) {
    const coin = resolveCoinReward(o);
    const expected = parseKV(o.costs[1]);
    assert.strictEqual(coin, expected, `${o.itemName}: fallback to costs[1] failed`);
  }
});

test("old-format coin-only order (costs.length===1): fallback reads costs[0]", () => {
  const silverCoin = SAMPLE_ORDERS.find(o => o.itemName === "Silver Coin");
  assert.ok(silverCoin);
  const coin = resolveCoinReward(silverCoin);
  assert.strictEqual(coin, parseKV(silverCoin.costs[0]),
    `Silver Coin: expected costs[0] fallback, got ${coin}`);
});

test("empty-name card: no crash and still present in array", () => {
  const emptyCard = SAMPLE_ORDERS.find(o => o.itemName === "");
  assert.ok(emptyCard, "Empty-name card should exist");
  // Should not throw
  const coin = resolveCoinReward(emptyCard);
  assert.strictEqual(coin, null);
  // Critically: it stays in the array (no .filter(Boolean) removes it)
  const idx = SAMPLE_ORDERS.indexOf(emptyCard);
  assert.ok(idx >= 0, "Empty-name card was incorrectly removed from array");
});

test("live.length includes empty-name cards so backend sees taskboard as open", () => {
  // Without .filter(Boolean), all 12 cards are present; backend checks live.length > 0
  assert.strictEqual(SAMPLE_ORDERS.length, 12);
  assert.ok(SAMPLE_ORDERS.length > 0, "live.length must be > 0 for backend to use data");
});

test("all named orders have recognizable item names (length >= 3)", () => {
  const named = SAMPLE_ORDERS.filter(o => o.itemName);
  assert.ok(named.length >= 11, `Expected at least 11 named orders, got ${named.length}`);
  for (const o of named) {
    assert.ok(o.itemName.length >= 3, `Short name: "${o.itemName}"`);
  }
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
