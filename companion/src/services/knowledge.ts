import {
  db, CatalogRow, WikiEntry, listCatalogRows, getCatalogMeta, countCatalogRows, listGuides, listTipsByTopic,
} from "../db/database";
import { findRecipesUsingItem } from "./gameCatalog";
import { STOPWORDS, normalizeText, tokens, singular, singularAll, stem, containsPhrase } from "./text";
import { getLiveWikiDocs, liveWikiFingerprint } from "./liveWiki";

// ---------------------------------------------------------------------------
// What is the player asking? (code decides — never the model)
// ---------------------------------------------------------------------------

export type Intent = "usedFor" | "source" | "make" | "about" | "other";

const USED_FOR_RE =
  /\b(?:used\s+(?:for|in)|uses?\s+(?:of|for)|what\s+can\s+i\s+(?:make|craft|cook|build|do)\s+(?:with|using|from)|(?:make|craft|cook|build)\s+(?:with|using|from)|what\s+(?:does|do|can)\s+.+\s+(?:make|do|craft)|good\s+for|for\s+what)\b|\bwhat(?:\s+is|\s+are|'s|s)\b.*\bfor\s*\??\s*$/i;
const SOURCE_RE =
  /\b(?:where\s+(?:do\s+i\s+|can\s+i\s+|to\s+)?(?:get|find|obtain|buy|farm|mine|collect|gather|catch)|how\s+(?:do\s+i\s+|can\s+i\s+|to\s+)?(?:get|obtain|find|collect|gather|farm|mine|catch)|where\s+does\s+.+\s+come\s+from|where\s+is)\b/i;
const MAKE_RE =
  /\b(?:how\s+(?:do\s+i\s+|can\s+i\s+|to\s+)?(?:make|craft|cook|build|brew)|recipes?|ingredients?|what\s+do\s+i\s+need\s+(?:to\s+)?(?:make|craft))\b/i;
const ABOUT_RE = /^\s*(?:what(?:\s+is|\s+are|'s|s)|whats|tell\s+me\s+about|explain|describe)\b/i;

export function detectIntent(question: string): Intent {
  const q = question.trim();
  if (USED_FOR_RE.test(q)) return "usedFor";
  if (MAKE_RE.test(q)) return "make";
  if (SOURCE_RE.test(q)) return "source";
  if (ABOUT_RE.test(q)) return "about";
  return "other";
}

// ---------------------------------------------------------------------------
// Item lookup by wording in the question
// ---------------------------------------------------------------------------

interface ItemIndex {
  key:      string;
  byName:   Map<string, CatalogRow[]>;      // normalized full name -> rows
  byToken:  Map<string, Set<string>>;       // singular token -> item_ids (obtainable items only)
  rowById:  Map<string, CatalogRow>;
  nameSet:  Set<string>;                    // lowercased display names (for the facts check)
}

let itemIndex: ItemIndex | null = null;

function catalogKey(): string {
  const meta = getCatalogMeta();
  return String(countCatalogRows()) + ":" + (meta ? meta.content_hash : "none");
}

function isObtainable(r: CatalogRow): boolean {
  return r.category !== null && r.category !== "retired";
}

// An item we can say something about: classified, or at least known by kind (decor, outfit, box …)
export function hasFacts(r: CatalogRow): boolean {
  return r.category !== null || !!r.kind;
}

export function getItemIndex(): ItemIndex {
  const key = catalogKey();
  if (itemIndex && itemIndex.key === key) return itemIndex;
  const byName = new Map<string, CatalogRow[]>();
  const byToken = new Map<string, Set<string>>();
  const rowById = new Map<string, CatalogRow>();
  const nameSet = new Set<string>();
  for (const r of listCatalogRows()) {
    rowById.set(r.item_id, r);
    nameSet.add(r.display_name.toLowerCase());
    const n = normalizeText(r.display_name);
    if (!n) continue;
    const list = byName.get(n) || [];
    list.push(r);
    byName.set(n, list);
    if (isObtainable(r)) {
      for (const t of new Set(tokens(r.display_name).map(singular))) {
        if (t.length < 3 || STOPWORDS.has(t) || /^\d+$/.test(t)) continue;
        let set = byToken.get(t);
        if (!set) { set = new Set<string>(); byToken.set(t, set); }
        set.add(r.item_id);
      }
    }
  }
  itemIndex = { key, byName, byToken, rowById, nameSet };
  return itemIndex;
}

export function knownItemNames(): Set<string> { return getItemIndex().nameSet; }

// Prefer obtainable rows; keep a retired/unclassified row only when nothing else has the name.
function bestRowsForName(rows: CatalogRow[]): CatalogRow[] {
  const good = rows.filter(isObtainable);
  if (good.length) return good;
  const kinded = rows.filter((r) => r.category === null && !!r.kind);
  return kinded.length ? kinded : rows.filter(hasFacts);
}

// The longest run of words in the question that is exactly an item's name.
// "what is Clayum Matrix for" -> Clayum Matrix. Plural wording is accepted.
export function findItemByNameInQuestion(question: string): CatalogRow[] {
  const idx = getItemIndex();
  const toks = tokens(question);
  const maxN = Math.min(7, toks.length);
  for (let n = maxN; n >= 1; n--) {
    for (let i = 0; i + n <= toks.length; i++) {
      const slice = toks.slice(i, i + n);
      if (n === 1 && (STOPWORDS.has(slice[0]) || slice[0].length < 3)) continue;
      const phrase = slice.join(" ");
      const variants = [phrase, singularAll(phrase)];
      for (const v of variants) {
        const rows = idx.byName.get(v);
        if (rows) {
          const best = bestRowsForName(rows);
          if (best.length) return [best[0]];
        }
      }
    }
  }
  return [];
}

// The question names an item that exists in the game but that we know nothing about (no recipe, no kind).
// Used to say so honestly instead of answering about a different item with a similar name.
export function findUnknownItemInQuestion(question: string): CatalogRow | null {
  const idx = getItemIndex();
  const toks = tokens(question);
  for (let n = Math.min(7, toks.length); n >= 1; n--) {
    for (let i = 0; i + n <= toks.length; i++) {
      const slice = toks.slice(i, i + n);
      if (n === 1 && (STOPWORDS.has(slice[0]) || slice[0].length < 3)) continue;
      const phrase = slice.join(" ");
      for (const v of [phrase, singularAll(phrase)]) {
        const rows = idx.byName.get(v);
        if (rows && rows.length > 0 && rows.every((r) => r.category === null && !r.kind)) return rows[0];
      }
    }
  }
  return null;
}

// Last resort: a rare word from the question that appears inside a few item names.
// "bread" -> Yarnyam Bread Rolls, Meadow Milk Grilled Bread. Returns at most `max` items.
export function findItemsByWord(question: string, max = 6): { word: string; rows: CatalogRow[] } | null {
  const idx = getItemIndex();
  let best: { word: string; ids: string[] } | null = null;
  for (const t of tokens(question)) {
    const w = singular(t);
    if (w.length < 4 || STOPWORDS.has(w)) continue;
    const ids = idx.byToken.get(w);
    if (!ids || ids.size === 0 || ids.size > max) continue;
    if (best === null || ids.size < best.ids.length) best = { word: w, ids: [...ids] };
  }
  if (!best) return null;
  const rows = best.ids.map((id) => idx.rowById.get(id)).filter((r): r is CatalogRow => !!r);
  rows.sort((a, b) => a.display_name.localeCompare(b.display_name));
  return { word: best.word, rows };
}

// "X is used to craft: A (2 each), B ..." — computed from the recipes, never from a model.
export function usedInSentence(row: CatalogRow, maxItems = 10): string {
  const used = findRecipesUsingItem(row.item_id);
  if (used.length === 0) return "";
  const shown = used.slice(0, maxItems).map((u) => u.consumerName + " (" + u.qty + " each)");
  const more = used.length > maxItems ? ", and " + (used.length - maxItems) + " more" : "";
  return row.display_name + " is used to craft: " + shown.join(", ") + more + ".";
}

// ---------------------------------------------------------------------------
// Guides, wiki entries and tips
// ---------------------------------------------------------------------------

export interface KnowledgeHit {
  source: "guide" | "wiki" | "tip";
  id:     string;
  title:  string;
  text:   string;
  score:  number;
  strong: boolean;     // a keyword/topic phrase from the entry appears in the question
}

interface Doc {
  source: "guide" | "wiki" | "tip";
  id: string;
  title: string;
  text: string;
  phrases: string[];       // normalized, singularised phrases that mean "this entry"
  titleToks: string[];     // content words of the title: all present in the question = a match
  toks: Set<string>;       // content tokens of title + text
  live?: boolean;          // published site wiki page, preferred over seeded wiki_entries
}

let docCache: { key: string; docs: Doc[]; df: Map<string, number> } | null = null;

function contentTokens(s: string): string[] {
  return tokens(s).filter((t) => !STOPWORDS.has(t) && !STOPWORDS.has(singular(t))).map(stem).filter((t) => t.length >= 3 && !/^\d+$/.test(t));
}

function topicKey(s: string): string {
  return singularAll(normalizeText(s.replace(/_/g, " ")));
}

function loadDocs(): { docs: Doc[]; df: Map<string, number> } {
  const wiki = db.prepare<[], WikiEntry>("SELECT * FROM wiki_entries").all();
  const guides = listGuides();
  const tips = ["boosts", "daily-routine", "gameplay"].flatMap((t) => listTipsByTopic(t));
  const live = getLiveWikiDocs();
  const key = wiki.length + ":" + guides.length + ":" + tips.length + ":" + wiki.map((w) => w.topic + w.content.length).join(",").length + ":live:" + liveWikiFingerprint();
  if (docCache && docCache.key === key) return docCache;

  const docs: Doc[] = [];
  const liveKeys = new Set<string>();
  for (const page of live) {
    const title = page.title || page.slug;
    const text = page.text || page.summary || "";
    if (!title || !text) continue;
    liveKeys.add(topicKey(title));
    liveKeys.add(topicKey(page.slug.replace(/-/g, " ")));
    docs.push({
      source: "wiki", id: "live:" + page.slug, title, text,
      phrases: [normalizeText(title), normalizeText(page.slug.replace(/-/g, " "))].filter(Boolean),
      titleToks: [...new Set(contentTokens(title))],
      toks: new Set(contentTokens(title + " " + text)),
      live: true,
    });
  }
  for (const w of wiki) {
    const title = w.topic.replace(/_/g, " ");
    // Live published wiki wins when it covers the same topic as a seeded entry.
    if (liveKeys.has(topicKey(title)) || liveKeys.has(topicKey(w.topic))) continue;
    docs.push({
      source: "wiki", id: w.topic, title, text: w.content,
      phrases: [normalizeText(title)],
      titleToks: [...new Set(contentTokens(title))],
      toks: new Set(contentTokens(title + " " + w.content)),
    });
  }
  for (const g of guides) {
    let kws: string[] = [];
    try { kws = JSON.parse(g.keywords) as string[]; } catch { /* keep empty */ }
    docs.push({
      source: "guide", id: g.id, title: g.title, text: g.content,
      phrases: [normalizeText(g.title), ...kws.map(normalizeText)].filter(Boolean).map((p) => singularAll(p)),
      titleToks: [],
      toks: new Set(contentTokens(g.title + " " + kws.join(" ") + " " + g.content)),
    });
  }
  for (const t of tips) {
    docs.push({
      source: "tip", id: t.id, title: t.topic, text: t.text,
      phrases: [],
      titleToks: [],
      toks: new Set(contentTokens(t.topic + " " + t.text)),
    });
  }
  const df = new Map<string, number>();
  for (const d of docs) for (const t of d.toks) df.set(t, (df.get(t) || 0) + 1);
  docCache = { key, docs, df };
  return docCache;
}

// Guides/wiki/tips that really answer the question. Common words never count:
// a hit needs either a keyword phrase from the entry in the question (strong) or
// at least two meaningful, uncommon words in common with it.
export function searchKnowledge(question: string, limit = 2): KnowledgeHit[] {
  const { docs, df } = loadDocs();
  const qNorm = singularAll(normalizeText(question));
  const qToks = new Set(contentTokens(question));
  const hits: KnowledgeHit[] = [];

  for (const d of docs) {
    let phraseScore = 0;
    for (const p of d.phrases) {
      if (p && containsPhrase(qNorm, p)) phraseScore = Math.max(phraseScore, 5 + p.split(" ").length);
    }
    if (d.titleToks.length > 0 && d.titleToks.every((t) => qToks.has(t))) phraseScore = Math.max(phraseScore, 6 + d.titleToks.length);
    let overlap = 0;
    let shared = 0;
    for (const t of qToks) {
      if (!d.toks.has(t)) continue;
      const freq = df.get(t) || 1;
      if (freq > Math.max(3, docs.length * 0.25)) continue;   // too common to mean anything
      shared++;
      overlap += Math.log(1 + docs.length / freq);
    }
    const strong = phraseScore > 0;
    if (!strong && shared < 2) continue;
    const score = phraseScore * 3 + overlap + (d.source === "tip" ? -1 : 0) + (d.live ? 1.5 : 0);
    hits.push({ source: d.source, id: d.id, title: d.title, text: d.text, score, strong });
  }
  hits.sort((a, b) => b.score - a.score);
  // keep the best entries; weak hits only when nothing strong was found
  const anyStrong = hits.some((h) => h.strong);
  return hits.filter((h) => (anyStrong ? h.strong : true)).slice(0, limit);
}

// Looser search for general gameplay questions ("how do I level up quickly"): any entry that shares
// at least one meaningful word, best first. Only ever used as background for a model, never shown as an answer by itself.
export function searchKnowledgeLoose(question: string, limit = 3): KnowledgeHit[] {
  const { docs, df } = loadDocs();
  const qToks = new Set(contentTokens(question));
  const hits: KnowledgeHit[] = [];
  for (const d of docs) {
    let overlap = 0;
    let shared = 0;
    for (const t of qToks) {
      if (!d.toks.has(t)) continue;
      const freq = df.get(t) || 1;
      if (freq > docs.length * 0.5) continue;
      shared++;
      overlap += Math.log(1 + docs.length / freq) + (d.titleToks.indexOf(t) !== -1 ? 2 : 0);
    }
    if (shared < 1) continue;
    hits.push({ source: d.source, id: d.id, title: d.title, text: d.text, score: overlap + (d.source === "tip" ? -0.5 : 0) + (d.live ? 1 : 0), strong: false });
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, limit);
}

export function _resetKnowledgeCachesForTests(): void { itemIndex = null; docCache = null; }
