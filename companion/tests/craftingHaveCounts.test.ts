/**
 * Tests that formatCraftingMathSection shows correct "have" counts when
 * inventory includes items from storage chests (not just backpack).
 *
 * Run: npx ts-node tests/craftingHaveCounts.test.ts
 */
import assert from "assert";

process.env.DATABASE_PATH = ":memory:";

import { computeCraftingBreakdown, formatCraftingMathSection } from "../src/services/itemLookup";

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
// Minimal stub data
// ---------------------------------------------------------------------------

const HONEY_ID = "itm_honey";
const WINE_ID = "itm_blue_grumpkin_wine";

const allItems: Record<string, any> = {
  [HONEY_ID]: { label: "Honey" },
  [WINE_ID]: { label: "Blue Grumpkin Wine" },
};

// Stub achievement that acts as a recipe: Blue Grumpkin Wine requires 3× Honey.
// findCraftableForItem checks allAchievements[id]?.craftable or scans for craftable.result.items[].id.
const allAchievements: Record<string, any> = {
  "ach_wine_recipe": {
    craftable: {
      requiredItems: [{ id: HONEY_ID, quantity: 3 }],
      result: {
        items: [{ id: WINE_ID, quantity: 1 }],
        exps: [],
      },
      energy: 5,
      minutesRequired: 2,
      requiredSkill: "brewing",
      requiredLevel: 1,
    },
  },
};

const harvestMap: Record<string, string[]> = {};
const nameMap: Record<string, string> = {
  [HONEY_ID]: "Honey",
  [WINE_ID]: "Blue Grumpkin Wine",
};

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("formatCraftingMathSection shows 'have 0' when inventory is empty", () => {
  const bd = computeCraftingBreakdown(WINE_ID, 1, allItems, allAchievements, harvestMap, nameMap, {});
  assert.ok(bd.craftable, "should be craftable");
  const section = formatCraftingMathSection(bd, {});
  // No "have N" note when none held
  assert.ok(!section.includes("have "), `should not show 'have N' when empty: ${section}`);
});

test("formatCraftingMathSection shows backpack quantity in 'have' count", () => {
  const inv = { [HONEY_ID]: 10 };
  const bd = computeCraftingBreakdown(WINE_ID, 1, allItems, allAchievements, harvestMap, nameMap, inv);
  const section = formatCraftingMathSection(bd, inv);
  assert.ok(section.includes("have 10"), `should show 'have 10' from backpack: ${section}`);
});

test("formatCraftingMathSection shows combined backpack + storage quantity in 'have' count", () => {
  // Honey: 10 in backpack, 48 in storage = 58 total (the real-world case from the bug report)
  const backpack = { [HONEY_ID]: 10 };
  const storageChests: Record<string, { items: Array<{ itemId: string; qty: number }> }> = {
    "chest_1": { items: [{ itemId: HONEY_ID, qty: 48 }] },
  };

  // Build combined held map the same way ask.ts does after the fix
  const inv: Record<string, number> = { ...backpack };
  for (const chest of Object.values(storageChests)) {
    for (const sl of chest.items) {
      inv[sl.itemId] = (inv[sl.itemId] ?? 0) + sl.qty;
    }
  }

  const bd = computeCraftingBreakdown(WINE_ID, 1, allItems, allAchievements, harvestMap, nameMap, inv);
  const section = formatCraftingMathSection(bd, inv);
  assert.ok(section.includes("have 58"), `should show 'have 58' (10+48): ${section}`);
  assert.ok(section.includes("still need 0") || !section.includes("still need"), `should show no still-need when fully covered: ${section}`);
});

test("formatCraftingMathSection shows still-need when storage partially covers", () => {
  // Need 3 Honey for 1 craft; have 1 in backpack + 1 in storage = 2 total; still need 1
  const inv: Record<string, number> = { [HONEY_ID]: 2 };
  const bd = computeCraftingBreakdown(WINE_ID, 1, allItems, allAchievements, harvestMap, nameMap, inv);
  const section = formatCraftingMathSection(bd, inv);
  assert.ok(section.includes("have 2"), `should show 'have 2': ${section}`);
  assert.ok(section.includes("still need 1"), `should show 'still need 1': ${section}`);
});

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
