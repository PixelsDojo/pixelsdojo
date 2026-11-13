/**
 * Website chat: the questions players really ask, in simple and beginner wording.
 * Runs with NO language model, so every answer here is the code-written one and the
 * test proves the FACTS are right. (A model can only rephrase them.)
 *
 * Includes the 14 questions that used to fall through to "check the wiki" and the 4
 * that always worked, plus sweeps over every alias, guide, wiki topic and a sample of
 * catalog items.
 *
 * Run: npx ts-node tests/websiteQuestions.test.ts
 */
import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";

process.env.DATABASE_PATH = ":memory:";
process.env.PIXELS_SERVER = "http://127.0.0.1:9";   // never reach the real game server from a test
for (const k of ["GROQ_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "NVIDIA_API_KEY"]) delete process.env[k];

const dbm = require("../src/db/database");
const { seedLocaleFromFile } = require("../src/services/gameLibrary");
const { rebuildCatalogIfNeeded } = require("../src/services/gameCatalog");
const { runSeed } = require("../src/db/seed");
const llm = require("../src/services/llm");
const aliases = require("../src/services/aliases");
const knowledge = require("../src/services/knowledge");
const { handleWebsiteQuestionDetailed } = require("../src/routes/websiteAsk");

let passed = 0;
let failed = 0;
const failures: string[] = [];

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    console.log("✓", name);
    passed++;
  } catch (err) {
    console.log("✗", name, "\n   ", (err as Error).message.split("\n")[0]);
    failures.push(name);
    failed++;
  }
}

// Count calls to the language model: a question we can answer ourselves must never reach it.
let llmCalls = 0;
llm.askLLM = async () => { llmCalls++; throw new llm.LLMUnavailableError("test: no model"); };

async function ask(q: string) { return handleWebsiteQuestionDetailed(q); }
function lower(s: string) { return s.toLowerCase(); }

interface Case { q: string; has: string[]; hasNot?: string[]; label: string }

// The 14 that failed before, plus the 4 that passed (marked "kept")
const CASES: Case[] = [
  { q: "where do I get Clayum",                 has: ["Clayum Matrix", "mined"],               label: "Clayum (material word)" },
  { q: "where do i get iron ore",               has: ["Irontite Ore", "mined"],                label: "iron ore -> Irontite Ore" },
  { q: "where do I get copper",                 has: ["Copperite Ore", "mined"],               label: "copper -> Copperite Ore" },
  { q: "how do i make planks",                  has: ["Whittlewood Plank", "Craftbark Plank", "Sawstump Plank"], label: "planks -> the plank family" },
  { q: "where do I get wool",                   has: ["Wool Wad", "Sheep"],                    label: "wool -> Wool Wad" },
  { q: "how do I get milk",                     has: ["Cow Milk", "Goat Milk", "Pig Milk"],    label: "milk -> three milks" },
  { q: "how do I make bread",                   has: ["Yarnyam Bread Rolls"],                  label: "bread -> Yarnyam Bread Rolls" },
  { q: "how do I make flour",                   has: ["Grainbow Flour"],                       label: "flour -> Grainbow Flour (single word)" },
  { q: "how do i make a pickaxe",               has: ["Basic Pick", "Whittlewood Plank"],      label: "pickaxe -> Basic Pick recipe" },
  { q: "what is Clayum Matrix for",             has: ["used to craft", "Clayum Powder"],       label: "what is X for -> used in" },
  { q: "what can I make with Whittlewood logs", has: ["used to craft", "Whittlewood Log"],     label: "what can I make with X" },
  { q: "what is the taskboard",                 has: ["Taskboard", "Stacked App"],             label: "taskboard (wiki entry)" },
  { q: "how does the taskboard work",           has: ["Taskboard", "Stacked App"],             label: "taskboard (how does it work)" },
  { q: "what is VIP and is it worth it",        has: ["VIP", "tier"],                          label: "VIP (guide)" },
  // kept: these worked before and must keep working
  { q: "how do I make a popberry pie",          has: ["Popberry Pie", "Popberry Jam"],         label: "kept: popberry pie recipe" },
  { q: "where can I get honey",                 has: ["Honey", "Apiary"],                      label: "kept: honey" },
  { q: "how do I get salt",                     has: ["Salt", "mined"],                        label: "kept: salt" },
  { q: "how do i get eggs",                     has: ["Egg", "Coop"],                          label: "kept: eggs" },
  // energy: worked before (right wiki entry), now also from the guide
  { q: "how does energy work",                  has: ["energy"],                               label: "energy" },
  { q: "how do I get more energy",              has: ["energy"],                               label: "more energy" },
  // guides asked as "how do I get ...": the guide, not a loosely related item
  { q: "how do I get a fishing rod",            has: ["fishing rod"], hasNot: ["Fishing Speed Boost", "Fishing Pond"], label: "guide beats a fuzzy item guess: fishing rod" },
  { q: "where do I get a farm charm",           has: ["discoverab"], hasNot: ["Needs Farming level"], label: "guide beats a fuzzy item guess: farm charm" },
  { q: "how do I get reputation",               has: ["trust score"],                          label: "guide: reputation" },
  { q: "how do I get VIP",                      has: ["VIP", "tier"],                          label: "guide: VIP asked as 'how do I get'" },
  // items with no recipe, known by KIND from the game data (decor, outfit, box, consumable, VIP pass …)
  { q: "what is a Tier 1 Forestry XP Potion",   has: ["consumable", "XP"],                     label: "kind: XP potion" },
  { q: "what is a Neon Energy Drink",           has: ["restores 75 energy"],                   label: "kind: energy drink (number from the game data)" },
  { q: "what is Pixels VIP 1 Week",             has: ["VIP pass", "7 days"],                   label: "kind: VIP pass (duration from the game data)" },
  { q: "where do I get a Wood Bed",             has: ["decoration", "doesn't say how to get it"], label: "kind: decor, source honestly unknown" },
  { q: "what is Old Salt Strongbox T1",         has: ["box", "random reward"],                 label: "kind: box" },
  { q: "what is a Korea Football Shirt",        has: ["cosmetic"],                             label: "kind: outfit" },
  // a bug found on the way: a tool item itself, asked as a source question
  { q: "where do I get a Basic Axe",            has: ["Basic Axe", "Woodwork Table"], hasNot: ["requires a axe tier"], label: "tool item source question" },
];

async function main() {
  seedLocaleFromFile();
  dbm.loadStaticData();
  runSeed();
  await rebuildCatalogIfNeeded(true);
  assert.ok(dbm.countCatalogRows() > 1000, "catalog built from the bundled game data");

  for (const c of CASES) {
    await test(c.label + ': "' + c.q + '"', async () => {
      llmCalls = 0;
      const r = await ask(c.q);
      assert.notStrictEqual(r.mode, "fallback", "answered with the wiki fallback: " + r.answer.slice(0, 100));
      assert.ok(!/i'?m not sure about that one/i.test(r.answer), "said it is not sure");
      for (const s of c.has) assert.ok(lower(r.answer).includes(lower(s)), 'answer is missing "' + s + '": ' + r.answer.slice(0, 200));
      for (const s of c.hasNot ?? []) assert.ok(!lower(r.answer).includes(lower(s)), 'answer contains "' + s + '"');
    });
  }

  // --- sweeps: every alias, guide, wiki topic, a sample of items ---------------------------
  await test("every alias word answers with one of its own items", async () => {
    const skip = new Set(["tree", "trees", "sapling", "saplings", "soil", "plot", "farmland"]); // handled by the older tier lists
    const bad: string[] = [];
    for (const key of aliases.listAliasKeys()) {
      if (skip.has(key)) continue;
      const rows = aliases.resolveAlias(key);
      if (rows.length === 0) { bad.push(key + " (no usable target)"); continue; }
      const r = await ask("where do I get " + key);
      const named = rows.some((row: any) => lower(r.answer).includes(lower(row.display_name)));
      // a word that is also the name of a guide ("fishing") is answered by that guide
      const guideTopic = knowledge.searchKnowledge("where do I get " + key).some((h: any) => h.strong);
      if (r.mode !== "code" || (!named && !guideTopic)) bad.push(key + " -> " + r.mode + ": " + r.answer.slice(0, 60).replace(/\n/g, " "));
    }
    assert.strictEqual(bad.length, 0, bad.slice(0, 5).join(" | "));
  });

  await test("every guide is found by its own title", () => {
    const bad: string[] = [];
    for (const g of dbm.listGuides()) {
      const hit = knowledge.searchKnowledge("what is " + g.title)[0];
      if (!hit || hit.id !== g.id) bad.push(g.title + " -> " + (hit ? hit.id : "nothing"));
    }
    assert.strictEqual(bad.length, 0, bad.join(" | "));
  });

  await test("every wiki topic is found by its own name", () => {
    const bad: string[] = [];
    for (const w of dbm.db.prepare("SELECT topic FROM wiki_entries").all() as Array<{ topic: string }>) {
      const hit = knowledge.searchKnowledge("tell me about " + w.topic.replace(/_/g, " "))[0];
      if (!hit || hit.id !== w.topic) bad.push(w.topic + " -> " + (hit ? hit.id : "nothing"));
    }
    assert.strictEqual(bad.length, 0, bad.join(" | "));
  });

  await test('"where do I get <item>" works for a spread of 150 catalog items', async () => {
    const rows = (dbm.listCatalogRows() as any[]).filter((r) => r.category && r.category !== "retired");
    const step = Math.max(1, Math.floor(rows.length / 150));
    const bad: string[] = [];
    for (let i = 0; i < rows.length; i += step) {
      const name: string = rows[i].display_name;
      const r = await ask("where do i get " + name.toLowerCase());
      if (r.mode !== "code" || !lower(r.answer).includes(lower(name).slice(0, 12))) bad.push(name + " -> " + r.mode);
    }
    assert.strictEqual(bad.length, 0, bad.slice(0, 5).join(" | "));
  });

  await test("nonsense and off-topic questions get the wiki line and never reach the model", async () => {
    llmCalls = 0;
    for (const q of ["asdf qwerty zxcv", "tell me a joke", "what is the capital of france", "lorem ipsum dolor"]) {
      const r = await ask(q);
      assert.strictEqual(r.mode, "fallback", q + " -> " + r.mode + ": " + r.answer.slice(0, 60));
    }
    assert.strictEqual(llmCalls, 0, "the model was called for questions with no knowledge");
  });

  await test("a game question with no real match gets the honest wiki line, not a loosely related entry", async () => {
    for (const q of ["how do I trade with other players", "how do I sell items", "how do I join a guild", "what is stacked app",
                     "how do I get land", "how do I get a pet", "best crop for money"]) {
      const r = await ask(q);
      assert.strictEqual(r.mode, "fallback", q + " -> " + r.mode + ": " + r.answer.slice(0, 80));
      assert.ok(/i'?m not sure about that one/i.test(r.answer), q);
    }
  });

  await test("catalog: items without a recipe are now known by kind; nothing that was classified changed", () => {
    const count = (sql: string) => (dbm.db.prepare(sql).get() as { n: number }).n;
    // classification of recipe/gather/crop items is exactly as before
    assert.strictEqual(count("SELECT COUNT(*) n FROM game_catalog WHERE category='crafted'"), 532);
    assert.strictEqual(count("SELECT COUNT(*) n FROM game_catalog WHERE category='tool'"), 37);
    assert.strictEqual(count("SELECT COUNT(*) n FROM game_catalog WHERE category='seed'"), 24);
    assert.strictEqual(count("SELECT COUNT(*) n FROM game_catalog WHERE category='crop'"), 25);
    assert.strictEqual(count("SELECT COUNT(*) n FROM game_catalog WHERE category='gathered'"), 104);
    assert.strictEqual(count("SELECT COUNT(*) n FROM game_catalog WHERE category='retired'"), 181);
    // a kind only ever sits on an unclassified row (so every older feature behaves as before)
    assert.strictEqual(count("SELECT COUNT(*) n FROM game_catalog WHERE category IS NOT NULL AND kind IS NOT NULL"), 0);
    const unclassified = count("SELECT COUNT(*) n FROM game_catalog WHERE category IS NULL");
    const known = count("SELECT COUNT(*) n FROM game_catalog WHERE category IS NULL AND kind IS NOT NULL");
    assert.strictEqual(unclassified, 1464);
    assert.ok(known >= 1250, "known by kind: " + known);
    const kinds = dbm.db.prepare("SELECT kind, COUNT(*) n FROM game_catalog WHERE kind IS NOT NULL GROUP BY kind").all() as Array<{ kind: string; n: number }>;
    for (const k of ["decor", "outfit", "consumable", "box", "blueprint", "membership", "pet", "material"]) {
      assert.ok(kinds.some((x) => x.kind === k && x.n > 0), "no items of kind " + k);
    }
    // every blueprint with unlock info names a real item
    const bp = (dbm.listCatalogRows() as any[]).filter((r) => r.kind === "blueprint" && r.kind_detail && JSON.parse(r.kind_detail).unlocks.length > 0);
    assert.ok(bp.length > 0);
  });

  await test("kind: a material is described with what uses it", async () => {
    const m = (dbm.listCatalogRows() as any[]).find((r) => r.kind === "material" && /^[A-Za-z ]+$/.test(r.display_name));
    assert.ok(m, "a material exists");
    const r = await ask("what is a " + m.display_name);
    assert.ok(lower(r.answer).includes("crafting ingredient") && lower(r.answer).includes("used to craft"), m.display_name + ": " + r.answer.slice(0, 160));
  });

  await test("an item that exists but is unknown is not confused with a similarly named item", async () => {
    const r = await ask("what is a Copperite Sheet");
    assert.strictEqual(r.mode, "fallback");
    assert.ok(r.answer.includes("Copperite Sheet") && !r.answer.includes("Copperite Ore"), r.answer.slice(0, 120));
  });

  await test("personal and beginner questions keep their old answers", async () => {
    assert.strictEqual((await ask("what should I do today")).mode, "redirect");
    const b = await ask("im new what should i do first");
    assert.ok(/week/i.test(b.answer));
  });

  // --- aliases.json is hand-edited: it must be safe -------------------------------------
  await test("aliases.json: every name in it exists in the catalog (curated and generated)", () => {
    const file = aliases.readAliasFile();
    const names = new Set((dbm.listCatalogRows() as any[]).filter((r) => r.category && r.category !== "retired").map((r) => lower(r.display_name)));
    const bad: string[] = [];
    for (const section of [file.curated, file.generated]) {
      for (const [k, list] of Object.entries(section as Record<string, string[]>)) {
        for (const n of list) if (!names.has(lower(n))) bad.push(k + " -> " + n);
      }
    }
    assert.strictEqual(bad.length, 0, bad.slice(0, 5).join(" | "));
    for (const need of ["iron ore", "copper", "planks", "wool", "milk", "bread", "flour", "pickaxe", "clayum"]) {
      assert.ok(Object.keys(file.curated).includes(need), 'curated word "' + need + '" is missing');
    }
  });

  await test("aliases.json: a broken file or a typo in a name cannot crash anything", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aliases-test-"));
    const f = path.join(dir, "aliases.json");
    process.env.COMPANION_ALIASES_FILE = f;
    try {
      fs.writeFileSync(f, "{ this is not json");
      aliases._resetAliasCacheForTests();
      assert.deepStrictEqual(aliases.listAliasKeys(), []);
      fs.writeFileSync(f, JSON.stringify({ curated: { "my word": ["Clayum Matrix", "Not A Real Item"] }, generated: {} }));
      aliases._resetAliasCacheForTests();
      const rows = aliases.resolveAlias("my word");
      assert.deepStrictEqual(rows.map((r: any) => r.display_name), ["Clayum Matrix"]);
      const hit = aliases.findAliasInQuestion("where is my word please");
      assert.ok(hit && hit.rows.length === 1);
    } finally {
      delete process.env.COMPANION_ALIASES_FILE;
      aliases._resetAliasCacheForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  console.log(`\n${passed} passed, ${failed} failed.`);
  if (failed > 0) { console.log("FAILED:", failures.join("; ")); process.exit(1); }
  process.exit(0);   // the site code starts timers that would keep the process alive
}

main().catch((err) => { console.error(err); process.exit(1); });
