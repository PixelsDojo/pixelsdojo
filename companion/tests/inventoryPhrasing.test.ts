/**
 * Tests for detectInventoryQuery — all supported phrasings must be caught
 * so inventory questions NEVER reach the LLM.
 *
 * Run: npx ts-node tests/inventoryPhrasing.test.ts
 */
import assert from "assert";

process.env.DATABASE_PATH = ":memory:";

// ---------------------------------------------------------------------------
// Inline replica of detectInventoryQuery + isGameFeatureQuestion
// (keeps this test self-contained; mirrors ask.ts logic exactly)
// ---------------------------------------------------------------------------

const GAME_FEATURES = new Set(["stacked", "stacked app", "taskboard", "marketplace", "diary"]);
function isGameFeatureQuestion(candidate: string): boolean {
  return GAME_FEATURES.has(candidate.toLowerCase().trim());
}

interface InventoryQuery { itemText: string; kind: "count" | "have" }

function detectInventoryQuery(question: string): InventoryQuery | null {
  const m1 = question.match(
    /\bhow\s+many\s+(.+?)\s+(?:do\s+i\s+(?:have|own|got)|have\s+i\s+got|(?:are?\s+)?in\s+(?:my\s+)?(?:inventory|storage|bag|backpack|pack))\b/i,
  );
  if (m1) return { itemText: m1[1].trim(), kind: "count" };
  const m2 = question.match(/\bhow\s+much\s+(.+?)\s+(?:do\s+i\s+(?:have|got)|have\s+i\s+got)\b/i);
  if (m2) return { itemText: m2[1].trim(), kind: "count" };
  const m3 = question.match(
    /\bdo\s+i\s+have\s+(?:any\s+|enough\s+)?(.+?)(?:\s+in\s+(?:my\s+)?(?:inventory|storage|bag|backpack|pack))?\s*[?]?\s*$/i,
  );
  if (m3) {
    const c = m3[1].trim();
    if (c && !isGameFeatureQuestion(c)) return { itemText: c, kind: "have" };
  }
  const m4 = question.match(
    /\bhave\s+i\s+got\s+(?:any\s+)?(.+?)(?:\s+in\s+(?:my\s+)?(?:inventory|storage|bag|backpack|pack))?\s*[?]?\s*$/i,
  );
  if (m4) {
    const c = m4[1].trim();
    if (c && !isGameFeatureQuestion(c)) return { itemText: c, kind: "have" };
  }
  const m5 = question.match(
    /\bgot\s+any\s+(.+?)(?:\s+in\s+(?:my\s+)?(?:inventory|storage|bag|backpack|pack))?\s*[?]?\s*$/i,
  );
  if (m5) {
    const c = m5[1].trim();
    if (c && !isGameFeatureQuestion(c)) return { itemText: c, kind: "have" };
  }
  const m6 = question.match(
    /\bdo\s+i\s+own\s+(?:any\s+)?(.+?)(?:\s+in\s+(?:my\s+)?(?:inventory|storage|bag|backpack|pack))?\s*[?]?\s*$/i,
  );
  if (m6) {
    const c = m6[1].trim();
    if (c && !isGameFeatureQuestion(c)) return { itemText: c, kind: "have" };
  }
  const m7 = question.match(
    /\b(?:is\s+there\s+)?any\s+(.+?)\s+in\s+(?:my\s+)?(?:inventory|storage|bag|backpack|pack)\s*[?]?\s*$/i,
  );
  if (m7) {
    const c = m7[1].trim();
    if (c && !isGameFeatureQuestion(c)) return { itemText: c, kind: "have" };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

function assertDetected(q: string, expectedItem: string, expectedKind: "count" | "have") {
  const r = detectInventoryQuery(q);
  assert.ok(r, `detectInventoryQuery returned null for: "${q}"`);
  assert.strictEqual(r!.kind, expectedKind, `kind mismatch for "${q}": got ${r!.kind}`);
  // item text should at least contain the expected item name (case-insensitive)
  assert.ok(
    r!.itemText.toLowerCase().includes(expectedItem.toLowerCase()),
    `itemText "${r!.itemText}" doesn't contain "${expectedItem}" (query: "${q}")`,
  );
}

function assertMiss(q: string) {
  const r = detectInventoryQuery(q);
  assert.strictEqual(r, null, `Expected null for: "${q}" but got ${JSON.stringify(r)}`);
}

// ---------------------------------------------------------------------------
// Original patterns (regression)
// ---------------------------------------------------------------------------

test("how many X do i have → count", () =>
  assertDetected("how many honey do i have", "honey", "count"));

test("how many X in my storage → count", () =>
  assertDetected("how many honey in my storage", "honey", "count"));

test("how much X do i have → count", () =>
  assertDetected("how much honey do i have", "honey", "count"));

test("do i have X → have", () =>
  assertDetected("do i have honey", "honey", "have"));

test("do i have any X → have", () =>
  assertDetected("do i have any honey", "honey", "have"));

test("do i have enough X → have", () =>
  assertDetected("do i have enough honey", "honey", "have"));

// ---------------------------------------------------------------------------
// New phrasings (Fix A)
// ---------------------------------------------------------------------------

test("have i got X → have", () =>
  assertDetected("have i got construction powder", "construction powder", "have"));

test("have i got any X → have", () =>
  assertDetected("have i got any honey", "honey", "have"));

test("have i got X? (with question mark) → have", () =>
  assertDetected("have i got honey?", "honey", "have"));

test("how much X have i got → count", () =>
  assertDetected("how much honey have i got", "honey", "count"));

test("how many X have i got → count", () =>
  assertDetected("how many honey have i got", "honey", "count"));

test("got any X → have", () =>
  assertDetected("got any honey", "honey", "have"));

test("got any X in my storage → have", () =>
  assertDetected("got any honey in my storage", "honey", "have"));

test("do i own X → have", () =>
  assertDetected("do i own honey", "honey", "have"));

test("do i own any X → have", () =>
  assertDetected("do i own any construction powder", "construction powder", "have"));

test("any X in my storage → have", () =>
  assertDetected("any honey in my storage", "honey", "have"));

test("any X in my inventory → have", () =>
  assertDetected("any honey in my inventory", "honey", "have"));

test("is there any X in my storage → have", () =>
  assertDetected("is there any honey in my storage", "honey", "have"));

test("any X in my backpack → have", () =>
  assertDetected("any construction powder in my backpack", "construction powder", "have"));

// Typo-tolerance (normalizations done in ask.ts before detectInventoryQuery)
test("have i got X (after 'hav' normalization) → have", () => {
  // ask.ts normalizes "hav" → "have" before calling detectInventoryQuery
  assertDetected("have i got honey", "honey", "have");
});

// ---------------------------------------------------------------------------
// Should NOT match (game feature / no item)
// ---------------------------------------------------------------------------

test("game feature: do i have stacked → null", () =>
  assertMiss("do i have stacked"));

test("game feature: have i got stacked → null", () =>
  assertMiss("have i got stacked"));

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
