import { Router, Request, Response } from "express";
import { db, WikiEntry, countCatalogRows, getCatalogRow, getCatalogRowsByDisplayName, getMarketPrice } from "../db/database";
import { askLLM, LLMUnavailableError } from "../services/llm";
import { rebuildCatalogIfNeeded, fuzzyResolveName, fuzzyResolveNameStrict, generateFastAnswer } from "../services/gameCatalog";
import { guardJob } from "../services/guard";

const router = Router();

// ---------------------------------------------------------------------------
// In-memory rate limiter: 20 requests per hour per IP
// ---------------------------------------------------------------------------

const ipWindows = new Map<string, { count: number; resetAt: number }>();
const WINDOW_MS = 60 * 60_000;
const MAX_REQS  = 20;

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = ipWindows.get(ip);
  if (!entry || now > entry.resetAt) {
    ipWindows.set(ip, { count: 1, resetAt: now + WINDOW_MS });
    return true;
  }
  if (entry.count >= MAX_REQS) return false;
  entry.count++;
  return true;
}

setInterval(guardJob("website-ask:rate-limit-cleanup", () => {
  const now = Date.now();
  for (const [k, v] of ipWindows) {
    if (now > v.resetAt) ipWindows.delete(k);
  }
}), WINDOW_MS);

// ---------------------------------------------------------------------------
// Personal / in-game-only query detection
// Covers: player stats, inventory, taskboard, strategy for me, morning brief
// "what should I do today/now" → companion (needs game data)
// "I'm new, what should I do first" → NOT caught (legit beginner question)
// ---------------------------------------------------------------------------

const PERSONAL_RE =
  /\b(?:my\s+(?:energy|level|skill|inventory|coins?|pixels?|items?|land|farm|plot|timer|quest|faction|guild|wallet|task|goal|house|chest|storage|taskboard|backpack|bounty|offering)|i\s+have\b|show\s+my|check\s+my|how\s+(?:many|much)\s+(?:do|have|am)\s+i|when\s+(?:will|can)\s+i|my\s+(?:tasks?|orders?)|morning\s+brief|top\s+(?:\d+\s+)?tasks?|what\s+(?:tasks?|orders?)\s+(?:should\s+i|do\s+i)|strategy\s+for\s+me|what\s+should\s+i\s+do\s+(?:today|now))\b/i;

// Beginner / new-player queries — answered with Lizzy's code-written ladder
const BEGINNER_RE =
  /\b(?:i(?:'m|\s+am)\s+(?:new|a\s+new)|just\s+started|new\s+player|beginner|getting\s+started|where\s+(?:do\s+i\s+)?start|what\s+(?:should\s+i\s+do\s+first|to\s+do\s+first|must\s+i\s+do\s+first|do\s+i\s+do\s+first)|the\s+game\s+is\s+(?:confusing|overwhelming)|don(?:'t|ot)\s+know\s+(?:what|where)\s+to|noob(?:ie)?|confused\s+(?:about|by)\s+the\s+game|first\s+(?:steps?|things?\s+to\s+do)|beginner\s+tasks?|how\s+do\s+i\s+(?:begin|start\s+playing)|what\s+are\s+(?:beginner|starter)\s+tasks?|where\s+(?:do\s+i|should\s+i)\s+begin|how\s+do\s+i\s+start\s+playing)\b/i;

// Pixin's beginner ladder (Lizzy's own advice — code-written, never LLM-invented)
const BEGINNER_GUIDE =
  "Weeks 1–2: do ALL the beginner quests. Hit Forestry, Farming and Mining hard — they are the backbone of the game. Build your reputation.\n" +
  "Week 3: craft your tools and stations to keep leveling up — axes, pickaxes, shears, mines, stoves, trees, soils. For coins, sell things everyone buys: Construction Powder and planks.\n" +
  "Week 4: level up Exploration and Animal Care.\n" +
  "After that: once your storage is full of items to sell and your levels are solid, start using the Taskboard and Stacked App — they reward higher-level players much more.";

const COMPANION_REDIRECT =
  "That needs the in-game companion — it can see your Taskboard and storage. Get it free here: https://www.pixelsdojo.xyz/companion";

const WIKI_FALLBACK =
  "I'm not sure about that one — try asking in-game or check the wiki: https://www.pixelsdojo.xyz";

// Mining-starter questions (topic=mining + beginner phrasing)
const MINING_STARTER_RE =
  /\b(?:how\s+(?:do\s+i\s+)?(?:start|begin)\s+mining|start(?:ing)?\s+mining|begin(?:ning)?\s+mining|getting\s+started\s+(?:with\s+)?mining|mining\s+(?:basics?|guide|starter|tips?|beginner)|new\s+to\s+mining|first\s+(?:time\s+)?mining)\b/i;

// Code-written mining starter (never LLM-generated)
const MINING_GUIDE =
  "To start mining: buy a Pickaxe from Buck's shop (in the Tools section). " +
  "Head to a Tier 1 mine on your Speck land, or find a public Speck plot with a mine — anyone can use public mines. " +
  "Each swing costs a small amount of energy, so keep food in your bag to restore it. " +
  "Tier 1 mines drop Pebbles, Dirt, and basic matrix materials used for crafting. " +
  "Upgrade to higher mine tiers by crafting better Mine Kits (Basic Mine Kit needs Stoneshaping level 1; Improved Mine Kit needs Stoneshaping level 20) — place them on your land to unlock better ore deposits.";

// Maps extracted item query terms to lists of catalog display names.
// Used when a single synonym word fails to fuzzy-match a multi-word catalog name.
const SYNONYM_EXPANSIONS: Record<string, string[]> = {
  "soil":      ["Basic Soil", "Enriched Soil", "Fortified Soil", "Lush Soil", "Verdant Soil"],
  "farm plot": ["Basic Soil", "Enriched Soil", "Fortified Soil", "Lush Soil", "Verdant Soil"],
  "farmplot":  ["Basic Soil", "Enriched Soil", "Fortified Soil", "Lush Soil", "Verdant Soil"],
  "plot":      ["Basic Soil", "Enriched Soil", "Fortified Soil", "Lush Soil", "Verdant Soil"],
  "farmland":  ["Basic Soil", "Enriched Soil", "Fortified Soil", "Lush Soil", "Verdant Soil"],
  // "sapling" not in catalog — query misses (reported, not fixed here)
  // "tree" resolves to decorative structures not plantable trees (reported)
  // "mine" alone resolves to Mine Kit tier list below
  "mine kit":  ["Basic Mine Kit", "Improved Mine Kit", "Refined Mine Kit", "Elite Mine Kit", "Master Mine Kit"],
  "stove kit": ["Basic Stove Kit", "Improved Stove Kit", "Refined Stove Kit", "Elite Stove Kit", "Master Stove Kit"],
  // Tree / tree-kit synonyms (in-game catalog names are "Whittlewood Tree" etc., but players say "tree kit")
  "tree":               ["Whittlewood Tree", "Craftbark Tree", "Sawstump Tree", "Borebranch Tree", "Hammeroot Tree"],
  "trees":              ["Whittlewood Tree", "Craftbark Tree", "Sawstump Tree", "Borebranch Tree", "Hammeroot Tree"],
  "sapling":            ["Whittlewood Tree", "Craftbark Tree", "Sawstump Tree", "Borebranch Tree", "Hammeroot Tree"],
  "saplings":           ["Whittlewood Tree", "Craftbark Tree", "Sawstump Tree", "Borebranch Tree", "Hammeroot Tree"],
  "tree kit":           ["Whittlewood Tree", "Craftbark Tree", "Sawstump Tree", "Borebranch Tree", "Hammeroot Tree"],
  "tree kits":          ["Whittlewood Tree", "Craftbark Tree", "Sawstump Tree", "Borebranch Tree", "Hammeroot Tree"],
  // Per-tier kit aliases (players say "craftbark tree kit"; catalog name is "Craftbark Tree")
  "whittlewood tree kit": ["Whittlewood Tree"],
  "craftbark tree kit":   ["Craftbark Tree"],
  "sawstump tree kit":    ["Sawstump Tree"],
  "borebranch tree kit":  ["Borebranch Tree"],
  "hammeroot tree kit":   ["Hammeroot Tree"],
};


// Maps question words → TOPICS category slugs for prioritising skill articles.
const TOPIC_KEYWORD_MAP: Array<{ slug: string; words: string[] }> = [
  { slug: "farming",       words: ["farm","farming","crop","crops","harvest","soil","seeds","planting"] },
  { slug: "mining",        words: ["mine","mining","ore","minerals","dig","excavat"] },
  { slug: "forestry",      words: ["forest","forestry","lumber","timber","chop","tree","trees"] },
  { slug: "cooking",       words: ["cook","cooking","food","meal","stove","hearth"] },
  { slug: "metalwork",     words: ["metal","metalwork","smelt","forge","iron","copper","anvil"] },
  { slug: "woodwork",      words: ["woodwork","carpentry","furniture","plank","planks","saw"] },
  { slug: "stone-shaping", words: ["stone","stoneshaping","masonry","quarry","gravel","cobble"] },
  { slug: "fishing",       words: ["fish","fishing","catch","rod","bait","angling"] },
  { slug: "textile",       words: ["textile","cloth","fiber","weave","thread","spin"] },
  { slug: "composting",    words: ["compost","composting"] },
  { slug: "milling",       words: ["mill","milling","flour","grind"] },
  { slug: "guilds",        words: ["guild","guilds","faction"] },
  { slug: "neon-zone",     words: ["neon","neonzone"] },
  { slug: "merchant-ships",words: ["merchant","boats","contracts","buoy"] },
  { slug: "start-quests",  words: ["quest","quests","mission","starter","beginner quest","first quest"] },
];

function detectTopicCategory(q: string): string | undefined {
  const lq = q.toLowerCase();
  for (const { slug, words } of TOPIC_KEYWORD_MAP) {
    if (words.some(w => lq.includes(w))) return slug;
  }
  return undefined;
}


// ---------------------------------------------------------------------------
// Persona + prompt constants
// ---------------------------------------------------------------------------

const PIXIN_INTRO =
  "You are Pixin, a friendly AI companion for the game Pixels Online. You are talking to visitors on the Pixels Dojo website — many are new players. Be warm, clear, and helpful. Use short sentences. One step at a time.";

const STANDING_INSTRUCTIONS = `Standing guidance:
- Respond in plain text only — no markdown, no asterisks, no bullet points, no headers.
- Answer in 2–4 short sentences. Be concise and beginner-friendly.
- Your name is Pixin. Be friendly and encouraging — new players need clarity, not jargon.
- Do not invent item names, recipe steps, drop rates, coin amounts, or game mechanics not in the knowledge base.
- Never claim skills, crafting, farming, or mining directly produce or earn Pixels — only Stacked App, Hearth Hall, and Neon Zone leaderboard grant Pixels.
- Never claim Merchant Boat Contracts pay Pixels. They pay 200–375 Buoy Bucks and 15,000–20,000 Coins per order.
- Never describe Hearth Hall as a steady, reliable, or passive income source.
- Always use "Merchant Boat Contracts", never "Merchant Ships".
- Never claim Coins can be converted into Pixels.
- Never open with a greeting (like "Hi there!" or "Welcome to Pixels Online!") before giving your answer. Start directly with useful information.
- If the knowledge base does not contain a clear answer, reply exactly: I'm not sure about that one — try asking in-game or check the wiki: https://www.pixelsdojo.xyz`;

const CURRENCY_FLOWS = `Currency flows (canonical — never contradict):
- Pixels: earned ONLY via Stacked App offers, Hearth Hall, Neon Zone leaderboard. Pixels can BUY Coins (one-way). Nothing converts INTO Pixels.
- Coins: earned by Taskboard orders, marketplace sales, Merchant Boat Contracts (15,000–20,000 Coins each), or buying with Pixels.
- Buoy Bucks: earned ONLY from Merchant Boat Contracts (200–375 per order). Spent ONLY in Seaside Stash. Cannot be converted.`;

const CURRENCY_RE =
  /\b(?:coins?|pixels?|buoy[\s_]bucks?|earn(?:ing)?|income|currency|currencies|convert|exchange)\b/i;

// ---------------------------------------------------------------------------
// Wiki search
// ---------------------------------------------------------------------------

function extractKeywords(q: string): string[] {
  return [
    ...new Set(
      q.toLowerCase()
        .split(/\s+/)
        .map((w) => w.replace(/[^a-z0-9]/g, ""))
        .filter((w) => w.length >= 3),
    ),
  ];
}

function searchWiki(keywords: string[]): WikiEntry[] {
  if (!keywords.length) return [];
  const clauses = keywords.map(() => "(topic LIKE ? OR content LIKE ?)").join(" OR ");
  const params  = keywords.flatMap((kw) => [`%${kw}%`, `%${kw}%`]);
  const matches = db
    .prepare<unknown[], WikiEntry>(`SELECT * FROM wiki_entries WHERE ${clauses}`)
    .all(...params);
  const scored = matches.map((e) => {
    const hay   = `${e.topic} ${e.content}`.toLowerCase();
    const score = keywords.filter((kw) => hay.includes(kw)).length;
    return { e, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 2).map((x) => x.e);
}

// ---------------------------------------------------------------------------
// Catalog helpers
// ---------------------------------------------------------------------------

// Strip common question-word prefixes to extract the item name candidate.
function extractItemQuery(q: string): string {
  return q
    .replace(/^(?:how\s+(?:do\s+i|can\s+i|to)\s+(?:make|get|craft|find|buy|farm|grow|use|cook)|where\s+(?:do\s+i|can\s+i)\s+(?:get|find|buy|make|craft|farm|grow)|what(?:'s|\s+is|\s+are)\s+(?:the\s+)?(?:recipe\s+for|ingredients?\s+for|source\s+of)|(?:recipe|ingredients?)\s+for|how\s+much\s+(?:does|do|is|are)|what\s+(?:does|do)\s+\S+\s+cost|can\s+(?:you|i)\s+(?:make|craft|cook|get))\s+/gi, "")
    .replace(/\?$/, "")
    .replace(/\s+/g, " ")
    .replace(/^(?:a|an|the)\s+/i, "")
    .trim();
}

// Look up a synonym expansion and return a combined fast answer, or null if not found.
function lookupSynonymExpansion(candidate: string, q: string): string | null {
  const names = SYNONYM_EXPANSIONS[candidate.toLowerCase()];
  if (!names || names.length === 0) return null;

  const lines: string[] = [];
  for (const name of names) {
    const rows = getCatalogRowsByDisplayName(name);
    if (rows.length > 0) {
      const fast = generateFastAnswer(rows[0], q);
      if (fast) lines.push(fast);
    }
  }
  if (lines.length === 0) return null;
  if (lines.length === 1) return lines[0];
  return `There are ${lines.length} tiers:\n${lines.join("\n")}`;
}

// ---------------------------------------------------------------------------
// Core handler — exported for in-process testing from the debug page
// ---------------------------------------------------------------------------

export async function handleWebsiteQuestion(question: string): Promise<string> {
  const q = question.trim().slice(0, 500);
  if (!q) return WIKI_FALLBACK;

  // Personal / in-game-only queries → companion redirect
  if (PERSONAL_RE.test(q)) return COMPANION_REDIRECT;

  // Detect skill/topic category first — skill-specific queries (e.g. "how do I start mining")
  // must not be swallowed by the beginner check below.
  const topicCategory = detectTopicCategory(q);

  // Beginner / new-player questions → code-written ladder (links added by pixelsdojo /api/chat)
  if (!topicCategory && BEGINNER_RE.test(q)) {
    return BEGINNER_GUIDE;
  }

  // Mining-starter questions → code-written guide
  if (topicCategory === "mining" && MINING_STARTER_RE.test(q)) {
    return MINING_GUIDE;
  }

  if (countCatalogRows() === 0) await rebuildCatalogIfNeeded();

  // Try catalog fast path
  const itemCandidate = extractItemQuery(q);
  let catalogSection = "";

  // Synonym expansion: single-word queries that can't fuzzy-match multi-word catalog names
  if (itemCandidate.length >= 2) {
    const synonymAnswer = lookupSynonymExpansion(itemCandidate, q);
    if (synonymAnswer) return synonymAnswer;
  }

  if (itemCandidate.length >= 2) {
    // Priority: 1) exact display-name, 2) strict full-name fuzzy (typos only),
    // 3) word-level fuzzy only for multi-word queries (avoids "glass" → "Adamaxium Magnifying Glass")
    let matchItemId: string | null = null;
    const exactRows = getCatalogRowsByDisplayName(itemCandidate);
    if (exactRows.length > 0) {
      matchItemId = exactRows[0].item_id;
    } else {
      const strict = fuzzyResolveNameStrict(itemCandidate, 1);
      if (strict) {
        matchItemId = strict.itemId;
      } else if (itemCandidate.split(/\s+/).length >= 2) {
        const loose = fuzzyResolveName(itemCandidate, 2);
        if (loose) matchItemId = loose.itemId;
      }
    }
    if (matchItemId) {
      const row = getCatalogRow(matchItemId);
      // Skip unclassified internal items (category null) — they return unhelpful
      // "I haven't classified this item" messages (e.g. decorative "Land Tree 1")
      if (row && row.category !== null) {
        // generateFastAnswer handles recipe, source, grow time, level questions
        const fast = generateFastAnswer(row, q);
        if (fast) return fast;

        // Build catalog context section for LLM
        let ctx = `Item: ${row.display_name}`;
        if (row.category) ctx += ` (category: ${row.category})`;
        if (row.skill && row.level_required) ctx += `. Requires ${row.skill} level ${row.level_required}`;
        if (row.recipe_inputs) {
          try {
            const inputs = JSON.parse(row.recipe_inputs) as Array<{ name: string; qty: number }>;
            ctx += `. Recipe: ${inputs.map((i) => `${i.qty}× ${i.name}`).join(", ")}`;
            if (row.recipe_station) ctx += ` at ${row.recipe_station}`;
          } catch { /* ignore */ }
        }
        if (row.grow_time_minutes) ctx += `. Grow time: ${row.grow_time_minutes} min`;
        const mp = getMarketPrice(row.item_id);
        if (mp && mp.min_price > 0) ctx += `. Market price: ~${mp.min_price.toLocaleString()} coins`;
        catalogSection = ctx;
      }
    }
  }

  // Wiki search
  const keywords    = extractKeywords(q);
  const wikiEntries = searchWiki(keywords);
  const wikiSection = wikiEntries.map((e) => `[topic: ${e.topic}]\n${e.content}`).join("\n\n");

  const isCurrencyQ     = CURRENCY_RE.test(q);
  const currencySection = isCurrencyQ ? `\n\nCurrency flows:\n${CURRENCY_FLOWS}` : "";

  const knowledgeSection = [catalogSection, wikiSection].filter(Boolean).join("\n\n---\n");
  // Currency questions always reach the LLM even when no catalog/wiki match
  if (!knowledgeSection && !isCurrencyQ) return WIKI_FALLBACK;

  const prompt = [
    PIXIN_INTRO,
    "",
    STANDING_INSTRUCTIONS,
    "",
    "---",
    "Knowledge base:",
    knowledgeSection,
    currencySection,
    "---",
    "",
    `Question: ${q}`,
  ].join("\n");

  try {
    const llmResult = await askLLM(prompt, { numPredict: 300 });
    const answer = llmResult.text.trim();
    if (!answer) return WIKI_FALLBACK;
    // Strip greeting-then-not-sure pattern: "Hi there! ... I'm not sure" → just the not-sure line
    const greetingStripped = answer.replace(/^(?:hi\s+(?:there)?!?\s*|welcome\s+to\s+pixels[^!]*!?\s*)/i, "");
    return greetingStripped;
  } catch (err) {
    if (err instanceof LLMUnavailableError) {
      return "My apologies, I cannot think clearly right now.";
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------

router.post("/api/website-ask", async (req: Request, res: Response) => {
  // Resolve real client IP (behind Railway reverse proxy)
  const ip = (
    (req.headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim() ??
    req.ip ??
    "unknown"
  );

  if (!checkRateLimit(ip)) {
    res.status(429).json({
      answer: "Pixin needs a rest — come back later!",
      rate_limited: true,
    });
    return;
  }

  const { question } = req.body as { question?: unknown };
  if (typeof question !== "string" || !question.trim()) {
    res.status(400).json({ error: "question is required" });
    return;
  }

  try {
    const answer = await handleWebsiteQuestion(question);
    res.json({ answer });
  } catch (err) {
    console.error("[website-ask]", err);
    res.status(500).json({ error: "internal error" });
  }
});

export default router;
