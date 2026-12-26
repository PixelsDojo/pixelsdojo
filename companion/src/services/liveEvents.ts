// Pure helpers for live-event awareness and overlapping-task ("double-dip")
// detection. No I/O, no invented events — callers pass wiki docs and player
// context; this module only filters, matches, and formats what is already there.

export interface LiveEventSourceDoc {
  slug?: string;
  title?: string;
  text?: string;
  url?: string;
  category?: string;
  summary?: string;
  updatedAt?: string;
  expiresOn?: string;
  eventLocation?: string;
}

export interface ActiveLiveEvent {
  id: string;
  title: string;
  summary: string;
  text: string;
  url: string;
  source: "wiki-event" | "ama-note" | "player-context";
  expiresOn: string | null;
  items: string[];
  tasks: string[];
}

export interface PlayerTaskRef {
  source: "taskboard" | "stacked" | "guild" | "seasonal" | "hearth" | "event-quest";
  label: string;
  itemName: string;
  raw: string;
}

export interface TaskOverlap {
  itemName: string;
  sources: string[];
  labels: string[];
  eventTitle: string | null;
  detail: string;
}

export interface StrategyEventContext {
  events: ActiveLiveEvent[];
  overlaps: TaskOverlap[];
  eventsBlock: string;
  overlapsBlock: string;
  promptBlock: string;
  instruction: string;
  fastPathLines: string[];
}

const STRATEGY_EVENT_RE =
  /\b(?:strateg\w*|what\s+should\s+i\s+do|what\s+to\s+do|best\s+(?:strateg\w+|action|move|task|order|way)|what\s+should\s+i\s+(?:farm|craft|buy|focus)|earn(?:ing)?|earnings|focus\s+on|do\s+today|do\s+now|live\s+events?|current\s+events?|active\s+events?|what\s+events?|which\s+events?|event\s+tasks?|double[\s-]?dip|overlap(?:ping)?\s+tasks?)\b/i;

const ENDED_RE =
  /\b(?:has\s+ended|have\s+ended|event\s+(?:is\s+)?(?:over|ended|finished|closed)|no\s+longer\s+(?:active|running|live)|concluded)\b/i;

const CURRENT_EVENT_RE =
  /\b(?:live\s+event|current\s+event|ongoing\s+event|this\s+week'?s?\s+event|event\s+is\s+(?:live|active|running)|limited[\s-]time\s+event)\b/i;

const TASK_VERB_RE =
  /\b(?:harvest|collect|deliver|craft|cook|mine|chop|catch|gather|plant|grow|bake|smelt|make|farm|fish|feed)\s+(?:\d+\s+)?([A-Za-z][A-Za-z0-9'’\- ]{1,40})/gi;

const PLAYER_EVENT_KEYS = [
  "eventQuests", "liveEvents", "seasonalQuests", "seasonalTasks",
  "guildTasks", "hearthHallQuests", "eventTasks", "quests", "activeEvents",
];

const STOP_ITEM_WORDS = new Set([
  "the", "a", "an", "and", "or", "to", "for", "of", "in", "on", "with",
  "your", "you", "item", "items", "task", "tasks", "order", "orders",
  "reward", "rewards", "event", "events", "pixels", "coins", "xp",
]);

export function isStrategyOrEventQuestion(question: string): boolean {
  return STRATEGY_EVENT_RE.test(String(question || ""));
}

export function parseEventDate(raw: unknown): Date | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const d = new Date(raw);
    return isNaN(d.getTime()) ? null : d;
  }
  const s = String(raw).trim();
  if (!s) return null;
  const dmy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (dmy) {
    const d = new Date(parseInt(dmy[3], 10), parseInt(dmy[2], 10) - 1, parseInt(dmy[1], 10));
    return isNaN(d.getTime()) ? null : d;
  }
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    const d = new Date(parseInt(iso[1], 10), parseInt(iso[2], 10) - 1, parseInt(iso[3], 10));
    return isNaN(d.getTime()) ? null : d;
  }
  const parsed = new Date(s);
  return isNaN(parsed.getTime()) ? null : parsed;
}

// Same grace window as the public /events page: still active through the
// expiry day, plus one day and 12 hours (UTC-12 cushion).
export function eventGraceDeadline(expiresOn: unknown): Date | null {
  const expiry = parseEventDate(expiresOn);
  if (!expiry) return null;
  const grace = new Date(expiry.getTime());
  grace.setDate(grace.getDate() + 1);
  grace.setHours(grace.getHours() + 12);
  return grace;
}

export function isEventEnded(expiresOn: unknown, now: Date = new Date(), text = ""): boolean {
  const grace = eventGraceDeadline(expiresOn);
  if (grace && now.getTime() > grace.getTime()) return true;
  if (!grace && ENDED_RE.test(String(text || ""))) return true;
  return false;
}

export function extractDatesFromText(text: string): Date[] {
  const out: Date[] = [];
  const src = String(text || "");
  const patterns = [
    /\b(\d{1,2}\/\d{1,2}\/\d{4})\b/g,
    /\b(\d{4}-\d{2}-\d{2})\b/g,
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      const d = parseEventDate(m[1]);
      if (d) out.push(d);
    }
  }
  return out;
}

function clip(s: string, max: number): string {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length <= max ? t : t.slice(0, max).replace(/\s+\S*$/, "").trim();
}

export function normalizeItemKey(name: string): string {
  return String(name || "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(?:the|a|an)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function singularize(key: string): string {
  if (key.endsWith("ies") && key.length > 4) return key.slice(0, -3) + "y";
  if (key.endsWith("ses") && key.length > 4) return key.slice(0, -2);
  if (key.endsWith("s") && !key.endsWith("ss") && key.length > 3) return key.slice(0, -1);
  return key;
}

export function itemKeysMatch(a: string, b: string): boolean {
  const na = singularize(normalizeItemKey(a));
  const nb = singularize(normalizeItemKey(b));
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.length >= 4 && nb.length >= 4 && (na.indexOf(nb) !== -1 || nb.indexOf(na) !== -1)) return true;
  return false;
}

function phraseInText(itemName: string, text: string): boolean {
  const key = singularize(normalizeItemKey(itemName));
  if (!key || key.length < 3) return false;
  const hay = " " + singularize(normalizeItemKey(text)).replace(/\s+/g, " ") + " ";
  const needle = " " + key + " ";
  if (hay.indexOf(needle) !== -1) return true;
  const plural = " " + key + "s ";
  return hay.indexOf(plural) !== -1;
}

export function extractMentionedItems(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const src = String(text || "");
  TASK_VERB_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TASK_VERB_RE.exec(src))) {
    const raw = clip(m[1].replace(/[.,;:!?].*$/, ""), 40);
    const key = normalizeItemKey(raw);
    if (!key || key.length < 3 || STOP_ITEM_WORDS.has(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(raw);
  }
  return found;
}

function firstSentences(text: string, max = 220): string {
  return clip(text, max);
}

function wikiDocToEvent(doc: LiveEventSourceDoc, source: ActiveLiveEvent["source"]): ActiveLiveEvent | null {
  const title = clip(doc.title || doc.slug || "", 120);
  if (!title) return null;
  const text = String(doc.text || doc.summary || "");
  const summary = firstSentences(doc.summary || text, 220);
  const blob = title + " " + summary + " " + text;
  return {
    id: String(doc.slug || title),
    title,
    summary,
    text: clip(text, 800),
    url: String(doc.url || ""),
    source,
    expiresOn: doc.expiresOn ? String(doc.expiresOn) : null,
    items: extractMentionedItems(blob),
    tasks: extractMentionedItems(blob),
  };
}

function latestDate(dates: Date[]): Date | null {
  if (!dates.length) return null;
  return dates.reduce((a, b) => (a.getTime() >= b.getTime() ? a : b));
}

export function collectActiveLiveEvents(
  docs: LiveEventSourceDoc[],
  playerContext?: unknown,
  now: Date = new Date(),
): ActiveLiveEvent[] {
  const events: ActiveLiveEvent[] = [];
  const seen = new Set<string>();

  const list = Array.isArray(docs) ? docs : [];
  for (const doc of list) {
    const cat = String(doc.category || "").toLowerCase();
    const blob = [doc.title, doc.summary, doc.text].filter(Boolean).join(" ");
    if (cat === "events") {
      const expires = doc.expiresOn || null;
      const textDates = extractDatesFromText(blob);
      const inferredEnd = expires || (textDates.length ? latestDate(textDates) : null);
      if (isEventEnded(inferredEnd, now, blob)) continue;
      const ev = wikiDocToEvent(doc, "wiki-event");
      if (!ev) continue;
      const key = normalizeItemKey(ev.title);
      if (seen.has(key)) continue;
      seen.add(key);
      events.push(ev);
      continue;
    }
    if (cat === "amas") {
      if (!CURRENT_EVENT_RE.test(blob)) continue;
      const textDates = extractDatesFromText(blob);
      const inferredEnd = textDates.length ? latestDate(textDates) : null;
      if (inferredEnd && isEventEnded(inferredEnd, now, blob)) continue;
      if (!inferredEnd) {
        const updated = parseEventDate(doc.updatedAt);
        if (updated && (now.getTime() - updated.getTime()) > 21 * 86_400_000) continue;
        if (!updated) continue;
      }
      const ev = wikiDocToEvent(doc, "ama-note");
      if (!ev) continue;
      const key = normalizeItemKey(ev.title);
      if (seen.has(key)) continue;
      seen.add(key);
      events.push(ev);
    }
  }

  for (const ev of collectPlayerContextEvents(playerContext, now)) {
    const key = normalizeItemKey(ev.title);
    if (seen.has(key)) continue;
    seen.add(key);
    events.push(ev);
  }

  return events;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  return v as Record<string, unknown>;
}

function playerRoot(ctx: unknown): Record<string, unknown> | null {
  const rec = asRecord(ctx);
  if (!rec) return null;
  const player = asRecord(rec.player);
  return player || rec;
}

function taskLabelFromUnknown(item: unknown): { label: string; itemName: string; expiresOn: unknown } | null {
  if (typeof item === "string" && item.trim()) {
    return { label: item.trim(), itemName: item.trim(), expiresOn: null };
  }
  const rec = asRecord(item);
  if (!rec) return null;
  const label = String(
    rec.requirementText || rec.description || rec.title || rec.name || rec.itemName || rec.label || rec.text || "",
  ).trim();
  if (!label) return null;
  const itemName = String(rec.itemName || rec.name || rec.item || label).trim();
  const expiresOn = rec.expiresOn ?? rec.expiresAt ?? rec.endsAt ?? rec.endDate ?? null;
  return { label, itemName, expiresOn };
}

export function collectPlayerContextEvents(playerContext: unknown, now: Date = new Date()): ActiveLiveEvent[] {
  const root = playerRoot(playerContext);
  if (!root) return [];
  const events: ActiveLiveEvent[] = [];

  const seasonStart = root.hearthHallSeasonStart;
  if (typeof seasonStart === "number" && Number.isFinite(seasonStart) && seasonStart > 0) {
    const started = new Date(seasonStart);
    if (!isNaN(started.getTime()) && started.getTime() <= now.getTime()) {
      events.push({
        id: "hearth-hall-season",
        title: "Hearth Hall season",
        summary: "A Hearth Hall / Bountyfall season is active (started " + started.toISOString().slice(0, 10) + ").",
        text: "Hearth Hall season started " + started.toISOString().slice(0, 10) + ".",
        url: "",
        source: "player-context",
        expiresOn: null,
        items: [],
        tasks: ["Hearth Hall"],
      });
    }
  }

  for (const key of PLAYER_EVENT_KEYS) {
    const raw = root[key];
    if (!Array.isArray(raw)) continue;
    for (const item of raw) {
      const parsed = taskLabelFromUnknown(item);
      if (!parsed) continue;
      if (parsed.expiresOn !== null && parsed.expiresOn !== undefined && isEventEnded(parsed.expiresOn, now, parsed.label)) {
        continue;
      }
      events.push({
        id: key + ":" + normalizeItemKey(parsed.label),
        title: parsed.label,
        summary: parsed.label,
        text: parsed.label,
        url: "",
        source: "player-context",
        expiresOn: parsed.expiresOn ? String(parsed.expiresOn) : null,
        items: parsed.itemName ? [parsed.itemName] : extractMentionedItems(parsed.label),
        tasks: [parsed.label],
      });
    }
  }
  return events;
}

function taskboardRefs(playerContext: unknown): PlayerTaskRef[] {
  const root = playerRoot(playerContext);
  if (!root || !Array.isArray(root.taskboard)) return [];
  const out: PlayerTaskRef[] = [];
  for (const order of root.taskboard) {
    const rec = asRecord(order);
    if (!rec) continue;
    const itemName = String(rec.itemName || rec.label || rec.name || "").trim();
    if (!itemName) continue;
    const qty = typeof rec.quantityNeeded === "number" ? rec.quantityNeeded
      : typeof rec.quantity === "number" ? rec.quantity : null;
    out.push({
      source: "taskboard",
      label: itemName + (qty !== null ? " ×" + qty : ""),
      itemName,
      raw: itemName,
    });
  }
  return out;
}

function stackedRefs(playerContext: unknown): PlayerTaskRef[] {
  const root = playerRoot(playerContext);
  if (!root || !Array.isArray(root.stackedOffers)) return [];
  const out: PlayerTaskRef[] = [];
  for (const offer of root.stackedOffers) {
    const rec = asRecord(offer);
    if (!rec) continue;
    const raw = String(rec.requirementText || rec.description || "").trim();
    if (!raw) continue;
    const mentioned = extractMentionedItems(raw);
    out.push({
      source: "stacked",
      label: raw,
      itemName: mentioned[0] || raw,
      raw,
    });
  }
  return out;
}

function extraPlayerTaskRefs(playerContext: unknown): PlayerTaskRef[] {
  const root = playerRoot(playerContext);
  if (!root) return [];
  const map: Array<{ key: string; source: PlayerTaskRef["source"] }> = [
    { key: "guildTasks", source: "guild" },
    { key: "seasonalTasks", source: "seasonal" },
    { key: "seasonalQuests", source: "seasonal" },
    { key: "hearthHallQuests", source: "hearth" },
    { key: "eventQuests", source: "event-quest" },
    { key: "eventTasks", source: "event-quest" },
  ];
  const out: PlayerTaskRef[] = [];
  for (const { key, source } of map) {
    const raw = root[key];
    if (!Array.isArray(raw)) continue;
    for (const item of raw) {
      const parsed = taskLabelFromUnknown(item);
      if (!parsed) continue;
      out.push({ source, label: parsed.label, itemName: parsed.itemName, raw: parsed.label });
    }
  }
  return out;
}

function eventTaskRefs(events: ActiveLiveEvent[]): PlayerTaskRef[] {
  const out: PlayerTaskRef[] = [];
  for (const ev of events) {
    for (const item of ev.items) {
      out.push({ source: "event-quest", label: ev.title + ": " + item, itemName: item, raw: ev.text });
    }
    out.push({ source: "event-quest", label: ev.title, itemName: ev.title, raw: ev.title + " " + ev.text });
  }
  return out;
}

function sourceLabel(source: PlayerTaskRef["source"]): string {
  if (source === "taskboard") return "Taskboard order";
  if (source === "stacked") return "Stacked AP offer";
  if (source === "guild") return "guild task";
  if (source === "seasonal") return "seasonal task";
  if (source === "hearth") return "Hearth Hall quest";
  return "live event task";
}

export function detectTaskOverlaps(
  playerContext: unknown,
  events: ActiveLiveEvent[],
): TaskOverlap[] {
  const board = taskboardRefs(playerContext);
  const stacked = stackedRefs(playerContext);
  const extra = extraPlayerTaskRefs(playerContext);
  const eventRefs = eventTaskRefs(events);
  const overlaps: TaskOverlap[] = [];
  const seen = new Set<string>();

  const consider = (itemName: string, hits: PlayerTaskRef[], eventTitle: string | null) => {
    const sources = [...new Set(hits.map((h) => sourceLabel(h.source)))];
    if (sources.length < 2) return;
    const key = singularize(normalizeItemKey(itemName)) + "|" + sources.slice().sort().join(",");
    if (seen.has(key)) return;
    seen.add(key);
    const labels = hits.map((h) => h.label);
    const sourcePhrase = sources.join(" and ");
    const eventBit = eventTitle ? ' live event "' + eventTitle + '"' : "";
    overlaps.push({
      itemName,
      sources,
      labels,
      eventTitle,
      detail: "Do " + itemName + " because it counts for both " + sourcePhrase +
        (eventBit && sources.indexOf("live event task") === -1 ? " and the" + eventBit : "") + ".",
    });
  };

  for (const order of board) {
    const hits: PlayerTaskRef[] = [order];
    let eventTitle: string | null = null;
    for (const offer of stacked) {
      if (itemKeysMatch(order.itemName, offer.itemName) || phraseInText(order.itemName, offer.raw)) {
        hits.push(offer);
      }
    }
    for (const extraTask of extra) {
      if (itemKeysMatch(order.itemName, extraTask.itemName) || phraseInText(order.itemName, extraTask.raw)) {
        hits.push(extraTask);
      }
    }
    for (const ev of events) {
      const blob = ev.title + " " + ev.summary + " " + ev.text + " " + ev.items.join(" ");
      if (phraseInText(order.itemName, blob) || ev.items.some((it) => itemKeysMatch(order.itemName, it))) {
        hits.push({ source: "event-quest", label: ev.title, itemName: order.itemName, raw: blob });
        eventTitle = ev.title;
      }
    }
    consider(order.itemName, hits, eventTitle);
  }

  for (const offer of stacked) {
    const hits: PlayerTaskRef[] = [offer];
    let eventTitle: string | null = null;
    for (const extraTask of extra) {
      if (itemKeysMatch(offer.itemName, extraTask.itemName) || phraseInText(extraTask.itemName, offer.raw)) {
        hits.push(extraTask);
      }
    }
    for (const ev of events) {
      const blob = ev.title + " " + ev.summary + " " + ev.text;
      const matchedItem = ev.items.find((it) => phraseInText(it, offer.raw) || itemKeysMatch(it, offer.itemName));
      if (matchedItem || phraseInText(offer.itemName, blob) || extractMentionedItems(offer.raw).some((it) => phraseInText(it, blob))) {
        hits.push({ source: "event-quest", label: ev.title, itemName: matchedItem || offer.itemName, raw: blob });
        eventTitle = ev.title;
      }
    }
    if (hits.length >= 2) consider(offer.itemName, hits, eventTitle);
  }

  for (const extraTask of extra) {
    const hits: PlayerTaskRef[] = [extraTask];
    let eventTitle: string | null = null;
    for (const ev of events) {
      const blob = ev.title + " " + ev.summary + " " + ev.text;
      if (phraseInText(extraTask.itemName, blob) || ev.items.some((it) => itemKeysMatch(extraTask.itemName, it))) {
        hits.push({ source: "event-quest", label: ev.title, itemName: extraTask.itemName, raw: blob });
        eventTitle = ev.title;
      }
    }
    if (hits.length >= 2) consider(extraTask.itemName, hits, eventTitle);
  }

  void eventRefs;
  return overlaps;
}

export function formatActiveLiveEventsBlock(events: ActiveLiveEvent[]): string {
  if (!events.length) return "";
  const lines = [
    "Active Live Events (ground truth — only these events are currently active; never invent event names, dates, or rewards):",
  ];
  for (const ev of events.slice(0, 8)) {
    const bits = [ev.title];
    if (ev.expiresOn) bits.push("expires " + ev.expiresOn);
    if (ev.summary) bits.push(ev.summary);
    if (ev.items.length) bits.push("mentioned items/actions: " + ev.items.slice(0, 8).join(", "));
    if (ev.url) bits.push(ev.url);
    lines.push("- " + bits.join(" — "));
  }
  return lines.join("\n");
}

export function formatOverlapBlock(overlaps: TaskOverlap[]): string {
  if (!overlaps.length) return "";
  const lines = [
    "Overlapping tasks / double-dip wins (call these out FIRST — one action advances more than one goal):",
  ];
  for (const o of overlaps.slice(0, 8)) {
    lines.push("- " + o.detail + " Sources: " + o.sources.join(" + ") + ". Tasks: " + o.labels.slice(0, 4).join(" | "));
  }
  return lines.join("\n");
}

export function strategyEventInstruction(events: ActiveLiveEvent[], overlaps: TaskOverlap[]): string {
  if (!events.length && !overlaps.length) {
    return "No active live events are on file. Do not invent event names, dates, or rewards. Rank Taskboard, Stacked AP, and marketplace profit as usual.";
  }
  const parts: string[] = [];
  if (overlaps.length) {
    parts.push("Lead with overlapping / double-dip tasks: name the item and say it counts for both goals (for example a Taskboard order and the live event).");
  }
  if (events.length) {
    parts.push("Factor the Active Live Events block into the strategy. Prefer actions that also advance a listed live event when the marketplace cost/profit math still holds.");
  }
  parts.push("Never invent event names, rewards, or requirements that are not in the Active Live Events block.");
  parts.push("Keep the existing marketplace price, Stacked AP, and inventory earnings math intact.");
  return parts.join(" ");
}

export function assembleStrategyEventContext(
  question: string,
  docs: LiveEventSourceDoc[],
  playerContext?: unknown,
  now: Date = new Date(),
  force = false,
): StrategyEventContext {
  const relevant = force || isStrategyOrEventQuestion(question);
  const events = relevant ? collectActiveLiveEvents(docs, playerContext, now) : [];
  const overlaps = relevant ? detectTaskOverlaps(playerContext, events) : [];
  const eventsBlock = formatActiveLiveEventsBlock(events);
  const overlapsBlock = formatOverlapBlock(overlaps);
  const instruction = relevant ? strategyEventInstruction(events, overlaps) : "";
  const promptParts = [overlapsBlock, eventsBlock, instruction].filter(Boolean);
  const fastPathLines: string[] = [];
  if (relevant) {
    for (const o of overlaps.slice(0, 3)) {
      fastPathLines.push("Double-dip: " + o.itemName + " — " + o.detail);
    }
    if (events.length) {
      fastPathLines.push("Live events: " + events.slice(0, 3).map((e) => e.title).join("; "));
    }
  }
  return {
    events,
    overlaps,
    eventsBlock,
    overlapsBlock,
    promptBlock: promptParts.join("\n\n"),
    instruction,
    fastPathLines,
  };
}

export function overlappingItemNames(overlaps: TaskOverlap[]): Set<string> {
  const set = new Set<string>();
  for (const o of overlaps) {
    const key = singularize(normalizeItemKey(o.itemName));
    if (key) set.add(key);
  }
  return set;
}

export function orderMatchesOverlap(itemName: string, overlapKeys: Set<string>): boolean {
  const key = singularize(normalizeItemKey(itemName));
  if (!key) return false;
  if (overlapKeys.has(key)) return true;
  for (const other of overlapKeys) {
    if (itemKeysMatch(key, other)) return true;
  }
  return false;
}
