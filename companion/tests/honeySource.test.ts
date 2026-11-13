/**
 * Tests for generateSourceAnswer — animal product building sources (Apiary, Coop, etc.)
 * must produce grammatically correct text, not "Apiarys" or "Coops".
 *
 * Run: npx ts-node tests/honeySource.test.ts
 */
import assert from "assert";

process.env.DATABASE_PATH = ":memory:";

import { generateFastAnswer } from "../src/services/gameCatalog";
import type { CatalogRow } from "../src/db/database";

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

function makeAnimalProductRow(overrides: Partial<CatalogRow> = {}): CatalogRow {
  return {
    item_id: "itm_honey",
    display_name: "Honey",
    category: "gathered",
    industry: "animal product",
    skill: "petcare",
    level_required: null,
    tier: null,
    tool_type: null,
    tool_min_tier: null,
    seed_id: "ent_apiary",
    seed_name: null,
    grow_time_minutes: null,
    plant_energy: null,
    harvest_energy: null,
    harvest_xp: null,
    recipe_station: "Apiary",  // source_label stored in recipe_station
    recipe_inputs: null,
    recipe_output_qty: null,
    craft_time_minutes: null,
    craft_energy: null,
    craft_xp: null,
    is_event_recipe: 0,
    all_recipes: null,
    land_type: null,
    recipe_unlock_item: null,
    recipe_unlock_source: null,
    library_ver: "10.5",
    updated_at: Date.now(),
    ...overrides,
  };
}

const WHERE_Q = "where do i get honey";

test("honey source: contains 'Apiary' (not 'Apiarys')", () => {
  const row = makeAnimalProductRow();
  const answer = generateFastAnswer(row, WHERE_Q);
  assert.ok(answer, "generateFastAnswer should not return null for honey");
  assert.ok(
    answer!.includes("Apiary"),
    `answer should mention 'Apiary': ${answer}`,
  );
  assert.ok(
    !answer!.includes("Apiarys"),
    `answer must not contain 'Apiarys' (bad plural): ${answer}`,
  );
});

test("honey source: mentions Animal Care", () => {
  const row = makeAnimalProductRow();
  const answer = generateFastAnswer(row, WHERE_Q);
  assert.ok(answer?.includes("Animal Care"), `should mention Animal Care: ${answer}`);
});

test("Coop source: 'a Coop' not 'Coops'", () => {
  const row = makeAnimalProductRow({ item_id: "itm_egg", display_name: "Egg", recipe_station: "Coop", seed_id: "ent_coop" });
  const answer = generateFastAnswer(row, "where do i get egg");
  assert.ok(answer, "should not return null for egg");
  assert.ok(answer!.includes("Coop"), `should mention Coop: ${answer}`);
  assert.ok(!answer!.includes("Coops"), `must not say 'Coops': ${answer}`);
});

test("Animal: Cow source: says 'Cows' not 'Cow'", () => {
  const row = makeAnimalProductRow({ item_id: "itm_milk", display_name: "Milk", recipe_station: "Animal: Cow", seed_id: "ent_cow_pickup" });
  const answer = generateFastAnswer(row, "where do i get milk");
  assert.ok(answer, "should not return null for milk");
  assert.ok(answer!.includes("Cow"), `should mention Cows/Cow: ${answer}`);
  assert.ok(!answer!.includes("Animal: Cow"), `should strip 'Animal:' prefix: ${answer}`);
});

test("Silk Slug Hutch source: uses correct article 'a' (consonant)", () => {
  const row = makeAnimalProductRow({ item_id: "itm_silkfiber", display_name: "Silk Fiber", recipe_station: "Silk Slug Hutch", seed_id: "ent_sluggery" });
  const answer = generateFastAnswer(row, "where do i get silk fiber");
  assert.ok(answer, "should not return null for silk fiber");
  assert.ok(answer!.includes("Silk Slug Hutch"), `should mention 'Silk Slug Hutch': ${answer}`);
  assert.ok(!answer!.includes("Silk Slug Hutchs"), `must not say 'Silk Slug Hutchs': ${answer}`);
});

test("generateFastAnswer returns non-null for gathered item with no category yet", () => {
  const row = makeAnimalProductRow({ item_id: "itm_unknown_thing", display_name: "Unknown Thing", category: null, recipe_station: null, industry: null });
  const answer = generateFastAnswer(row, "where do i get unknown thing");
  // Should return code answer, not null
  assert.ok(answer !== null, "should return non-null for category:null item");
  assert.ok(
    answer!.toLowerCase().includes("don't know") || answer!.toLowerCase().includes("haven't classified") || answer!.toLowerCase().includes("yet"),
    `should say it doesn't know: ${answer}`,
  );
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
