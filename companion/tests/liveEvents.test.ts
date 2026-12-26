/**
 * Live-event filtering, overlapping-task detection, and strategy context assembly.
 *
 * Run via npm test (companion unit runner) or:
 *   npx ts-node tests/liveEvents.test.ts
 */
import assert from "assert";
import {
  assembleStrategyEventContext,
  collectActiveLiveEvents,
  detectTaskOverlaps,
  formatActiveLiveEventsBlock,
  isEventEnded,
  parseEventDate,
} from "../src/services/liveEvents";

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

const NOW = new Date(2026, 11, 26, 12, 0, 0); // 26 Dec 2026 local

test("parseEventDate accepts DD/MM/YYYY and YYYY-MM-DD", () => {
  const dmy = parseEventDate("15/01/2027");
  const iso = parseEventDate("2027-01-15");
  assert.ok(dmy && iso);
  assert.strictEqual(dmy!.getFullYear(), 2027);
  assert.strictEqual(dmy!.getMonth(), 0);
  assert.strictEqual(dmy!.getDate(), 15);
  assert.strictEqual(iso!.getDate(), 15);
});

test("ended events with expires_on in the past are filtered out", () => {
  assert.strictEqual(isEventEnded("01/01/2020", NOW), true);
  assert.strictEqual(isEventEnded("2020-01-01", NOW), true);
  const active = collectActiveLiveEvents([
    {
      slug: "old-fair",
      title: "Old Fair",
      category: "events",
      text: "Collect Popberry for the Old Fair.",
      expiresOn: "01/01/2020",
    },
    {
      slug: "harvest-festival",
      title: "Harvest Festival",
      category: "events",
      summary: "Harvest Popberry and deliver them.",
      text: "The Harvest Festival is live. Harvest Popberry and deliver 10 Popberry.",
      expiresOn: "15/01/2027",
      url: "/pages/harvest-festival",
    },
  ], null, NOW);
  assert.strictEqual(active.length, 1);
  assert.strictEqual(active[0].title, "Harvest Festival");
});

test("events with no date stay unless the text clearly says they ended", () => {
  const kept = collectActiveLiveEvents([
    {
      slug: "open-ended",
      title: "Community Cookoff",
      category: "events",
      text: "Cook Popberry Jam for the Community Cookoff.",
    },
    {
      slug: "closed",
      title: "Closed Cup",
      category: "events",
      text: "The Closed Cup event has ended. Thanks for playing.",
    },
  ], null, NOW);
  assert.strictEqual(kept.length, 1);
  assert.strictEqual(kept[0].title, "Community Cookoff");
});

test("overlap detection finds Taskboard + Stacked AP + live event double-dips", () => {
  const events = collectActiveLiveEvents([
    {
      slug: "harvest-festival",
      title: "Harvest Festival",
      category: "events",
      text: "Harvest Popberry and deliver them to the festival board.",
      expiresOn: "2027-01-15",
    },
  ], null, NOW);
  const player = {
    player: {
      taskboard: [{ itemName: "Popberry", quantityNeeded: 10 }],
      stackedOffers: [{ requirementText: "Deliver 10 Popberry", description: "Deliver 10 Popberry" }],
      seasonalTasks: [{ itemName: "Popberry", requirementText: "Gather Popberry for the season" }],
    },
  };
  const overlaps = detectTaskOverlaps(player, events);
  assert.ok(overlaps.length >= 1, "expected at least one overlap");
  const pop = overlaps.find((o) => /popberry/i.test(o.itemName));
  assert.ok(pop, "Popberry overlap missing: " + JSON.stringify(overlaps));
  assert.ok(pop!.sources.some((s) => /Taskboard/i.test(s)));
  assert.ok(pop!.sources.some((s) => /Stacked/i.test(s) || /seasonal/i.test(s) || /live event/i.test(s)));
  assert.ok(/counts for both/i.test(pop!.detail));
});

test("no active events degrades gracefully and never invents names", () => {
  const events = collectActiveLiveEvents([
    {
      slug: "old-fair",
      title: "Old Fair",
      category: "events",
      text: "This was a past event.",
      expiresOn: "01/06/2024",
    },
    {
      slug: "planting-guide",
      title: "Planting Guide",
      category: "farming",
      text: "How to plant crops.",
    },
  ], { player: { taskboard: [{ itemName: "Popberry", quantityNeeded: 4 }] } }, NOW);
  assert.strictEqual(events.length, 0);
  assert.strictEqual(formatActiveLiveEventsBlock(events), "");
  const assembled = assembleStrategyEventContext(
    "what should I do today",
    [{ slug: "old-fair", title: "Old Fair", category: "events", text: "ended", expiresOn: "01/06/2024" }],
    { player: { taskboard: [{ itemName: "Popberry", quantityNeeded: 4 }] } },
    NOW,
    true,
  );
  assert.strictEqual(assembled.events.length, 0);
  assert.ok(!/Harvest Festival|Old Fair|MadeUp Event/i.test(assembled.eventsBlock));
  assert.ok(/never invent/i.test(assembled.instruction) || /No active live events/i.test(assembled.instruction));
  assert.ok(!assembled.fastPathLines.some((l) => /Live events:/i.test(l)));
});

test("strategy prompt assembly includes Active Live Events and double-dip wins", () => {
  const assembled = assembleStrategyEventContext(
    "what is the best strategy for me",
    [{
      slug: "harvest-festival",
      title: "Harvest Festival",
      category: "events",
      summary: "Harvest Popberry this week.",
      text: "Harvest Festival is live. Harvest Popberry and deliver them.",
      expiresOn: "15/01/2027",
      url: "/pages/harvest-festival",
    }],
    {
      player: {
        taskboard: [{ itemName: "Popberry", quantityNeeded: 8 }],
        stackedOffers: [{ requirementText: "Deliver 8 Popberry" }],
      },
    },
    NOW,
    true,
  );
  assert.ok(assembled.events.length === 1);
  assert.ok(assembled.overlaps.length >= 1);
  assert.ok(/Active Live Events/.test(assembled.promptBlock));
  assert.ok(/Harvest Festival/.test(assembled.promptBlock));
  assert.ok(/double-dip|Overlapping tasks/i.test(assembled.promptBlock));
  assert.ok(/Popberry/.test(assembled.promptBlock));
  assert.ok(/marketplace/i.test(assembled.instruction));
  assert.ok(assembled.fastPathLines.some((l) => /Double-dip:/.test(l) && /Popberry/.test(l)));
  assert.ok(assembled.fastPathLines.some((l) => /Live events:/.test(l) && /Harvest Festival/.test(l)));
});

test("non-strategy questions do not assemble event context unless forced", () => {
  const assembled = assembleStrategyEventContext(
    "where do I get Clayum",
    [{
      slug: "harvest-festival",
      title: "Harvest Festival",
      category: "events",
      text: "Harvest Popberry.",
      expiresOn: "15/01/2027",
    }],
    null,
    NOW,
  );
  assert.strictEqual(assembled.events.length, 0);
  assert.strictEqual(assembled.promptBlock, "");
});

console.log("\n" + passed + " passed, " + failed + " failed");
if (failed > 0) process.exit(1);
