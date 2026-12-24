// ---------------------------------------------------------------------------
// Pixels Dojo Companion — entry point used by the pixelsdojo.xyz site.
//
//   const companion = require("./companion/dist/index.js");
//   app.use("/api/companion", companion.createCompanionRouter());
//   app.listen(PORT, () => companion.startCompanionJobs());
//
// Every start-up job and every timer goes through the crash guards in
// services/guard.ts: an error is logged with a "[companion]" prefix and never
// crashes the site or calls process.exit.
// ---------------------------------------------------------------------------
import { createApp, createCompanionRouter } from "./app";
import { startCrawler } from "./services/crawler";
import { startProbeSchedule } from "./services/llmProbe";
import { startLocaleRefresh } from "./services/gameLibrary";
import { rebuildCatalogIfNeeded } from "./services/gameCatalog";
import { loadStaticData } from "./db/database";
import { runSeed } from "./db/seed";
import { guardJob, runGuarded } from "./services/guard";

export { createCompanionRouter, createApp };
export { setLiveWikiProvider, getLiveWikiDocs } from "./services/liveWiki";
export { handlePixinAnswer } from "./routes/pixinAnswer";
export { sanitizeHistory, sanitizePlayerState, preserveCompanionContext, hasCompanionEconomyState } from "./services/chatHistory";
export { dispatchAskInProcessDetailed } from "./routes/ask";
export { buildPixinSystemPrompt, buildPersonaSystemPrompt, resolveChannel, resolveCompanionPersona, resolveVerbosity } from "./services/pixinPersona";
export { guardJob, runGuarded } from "./services/guard";

const CATALOG_REFRESH_MS = 24 * 60 * 60_000;

let jobsStarted = false;

function logMemory(label: string): void {
  const m = process.memoryUsage();
  console.log(
    "[companion] memory " + label + ": rss=" + Math.round(m.rss / 1048576) +
    "MB heapUsed=" + Math.round(m.heapUsed / 1048576) + "MB"
  );
}

async function rebuildCatalogTimed(label: string): Promise<void> {
  const t0 = Date.now();
  const r = await rebuildCatalogIfNeeded();
  console.log("[catalog] " + r.message);
  console.log("[companion] catalog " + label + " took " + (Date.now() - t0) + "ms");
}

/**
 * Start all companion background work. Safe to call more than once (only the
 * first call does anything). Never throws.
 */
export function startCompanionJobs(): void {
  if (jobsStarted) return;
  jobsStarted = true;
  console.log("[companion] starting background jobs");

  // 1. Wiki seed (was start.sh step 5) — idempotent INSERT OR REPLACE.
  void runGuarded("wiki-seed", runSeed);
  // 2. Tips + guides from static/.
  void runGuarded("load-static-data", loadStaticData);
  // 3. Land crawler (first run after 10 s, then every 4 h) — only when COMPANION_CRAWLER=true.
  void runGuarded("crawler:start", startCrawler);
  // 3b. Language-model probe: list each provider's models, test them, keep the ones that pass (at start, then every 6 h).
  void runGuarded("llm:probe-schedule", startProbeSchedule);
  // 4. Game locale (seed from file, then refresh every 24 h).
  void runGuarded("locale:start", startLocaleRefresh);
  // 5. Game catalog — on start-up, then every 24 h.
  void runGuarded("catalog:startup", () => rebuildCatalogTimed("startup check"))
    .then(() => logMemory("after start-up"));
  setInterval(guardJob("catalog:daily", () => rebuildCatalogTimed("daily check")), CATALOG_REFRESH_MS);

  // Crash-guard self-test (tests only): one synchronous throw and one rejected
  // promise, both inside timers. The site must keep serving.
  if (process.env.COMPANION_CRASH_TEST === "1") {
    setTimeout(guardJob("crash-test:sync", () => {
      throw new Error("crash-test: synchronous throw inside a companion timer");
    }), 50);
    setTimeout(guardJob("crash-test:async", async () => {
      throw new Error("crash-test: rejected promise inside a companion timer");
    }), 100);
  }
}

// Stand-alone mode (old content-hq layout): `node companion/dist/index.js`.
if (require.main === module) {
  const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
  createApp().listen(PORT, () => {
    console.log(`pixels-assistant listening on port ${PORT}`);
    startCompanionJobs();
  });
}
