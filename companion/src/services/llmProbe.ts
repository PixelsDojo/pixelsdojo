import {
  ProviderConfig, CallError, loadProviders, providerKey, hostOf, listModels, pickCandidates, chat,
} from "./llmProviders";

// ---------------------------------------------------------------------------
// Live probe. At start-up and every 6 hours, for every provider that has a key:
//   1. ask it which models it has (/models),
//   2. keep the plausible chat models (filters in llmProviders.ts),
//   3. give each one two small canary jobs made of invented names and numbers
//      (so no model can answer from memory) and check the answers with code,
//   4. rank the ones that passed into two tiers: "fast" and "strong".
// Nothing here names a model: they are whatever the providers offer today.
// ---------------------------------------------------------------------------

export interface ModelResult {
  provider:  string;
  model:     string;
  easyOk:    boolean;
  easyMs:    number;
  hardScore: number;        // 0..HARD_CHECKS
  hardOk:    boolean;
  hardMs:    number;
  error?:    string;        // error class only, never text from the provider
  fast:      boolean;       // in the fast tier
  strong:    boolean;       // in the strong tier
}

export interface ProviderStatus {
  name:        string;
  host:        string;
  configured:  boolean;     // a key is set (the key itself is never shown)
  listed:      number;      // models the provider reported
  tested:      number;
  error?:      string;      // error class
  results:     ModelResult[];
}

export interface TierEntry { provider: string; model: string; ms: number }

interface ProbeState {
  running:    boolean;
  startedAt:  number;
  finishedAt: number;
  providers:  ProviderStatus[];
  fast:       TierEntry[];
  strong:     TierEntry[];
}

const state: ProbeState = { running: false, startedAt: 0, finishedAt: 0, providers: [], fast: [], strong: [] };
let inFlight: Promise<void> | null = null;

function envInt(name: string, def: number, min = 1): number {
  const n = parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n >= min ? n : def;
}
const probeTimeoutMs = () => envInt("LLM_PROBE_TIMEOUT_MS", 8000, 100);
const maxPerProvider = () => envInt("LLM_PROBE_MAX_PER_PROVIDER", 8);
export const FAST_MAX_MS   = () => envInt("LLM_FAST_MAX_MS", 3500, 100);
export const STRONG_MAX_MS = () => envInt("LLM_STRONG_MAX_MS", 4300, 100);
const TIER_SIZE = 6;
const REPROBE_MS = 6 * 60 * 60_000;

// ---------------------------------------------------------------------------
// Canary jobs (all names and numbers are invented)
// ---------------------------------------------------------------------------

export const EASY_PROMPT =
  "You are a helper for a video game. Rephrase the facts below as one or two short sentences in plain text. " +
  "Use only these facts. No lists and no markdown.\n" +
  "Facts: Zorblax Pot is crafted at the Fizzwick Table. It needs 3 Quibble Stones and 2 Mazz Nuts. It requires level 7.";

export const HARD_PROMPT =
  "You are a helper for a video game. Answer the question using only the facts. " +
  "Reply in at most three short sentences of plain text (no lists, no markdown) and do not use any number that is not in the facts.\n" +
  "Facts: The Wibble Axe costs 120 coins, has 40 durability and needs level 5. " +
  "The Grommet Axe costs 300 coins, has 90 durability and needs level 12. New players are between level 3 and level 6.\n" +
  "Question: Which axe should a new player buy first, and why?";

const FACT_NUMBERS_EASY = new Set(["3", "2", "7"]);
const FACT_NUMBERS_HARD = new Set(["120", "40", "5", "300", "90", "12", "3", "6"]);
export const HARD_CHECKS = 6;
const MIN_HARD_SCORE = 5;

function numbersIn(s: string): string[] { return (s.match(/\d+/g) ?? []); }
function hasMarkdown(s: string): boolean { return /[*#`]|^\s*[-•]\s/m.test(s); }
function sentenceCount(s: string): number { return s.split(/(?<=[.!?])\s+/).filter((x) => x.trim() !== "").length; }

export function scoreEasy(reply: string): boolean {
  const l = reply.toLowerCase();
  if (!l.includes("zorblax pot") || !l.includes("fizzwick table")) return false;
  if (!l.includes("quibble") || !l.includes("mazz")) return false;
  const nums = numbersIn(reply);
  for (const n of FACT_NUMBERS_EASY) if (!nums.includes(n)) return false;
  if (nums.some((n) => !FACT_NUMBERS_EASY.has(n))) return false;       // invented number
  if (hasMarkdown(reply) || reply.length > 400) return false;
  return true;
}

export function scoreHard(reply: string): number {
  const l = reply.toLowerCase();
  const nums = numbersIn(reply);
  let score = 0;
  if (l.includes("wibble")) score++;                                    // names the recommended axe
  if (nums.some((n) => n === "5" || n === "120")) score++;              // gives a fact that justifies it (level 5 / cost 120)
  if (l.includes("grommet")) score++;                                   // compares with the other one
  if (nums.every((n) => FACT_NUMBERS_HARD.has(n))) score++;             // no invented numbers
  if (sentenceCount(reply) <= 3 && reply.length <= 500) score++;        // as short as asked
  if (!hasMarkdown(reply)) score++;                                     // plain text
  // A reply that invents numbers can never pass, whatever else it gets right
  return nums.every((n) => FACT_NUMBERS_HARD.has(n)) ? score : Math.min(score, MIN_HARD_SCORE - 1);
}

// ---------------------------------------------------------------------------
// Probe
// ---------------------------------------------------------------------------

function errClass(err: unknown): string {
  return err instanceof CallError ? err.cls : "error";
}

async function timed<T>(fn: () => Promise<T>): Promise<{ value?: T; ms: number; err?: unknown }> {
  const t0 = Date.now();
  try { return { value: await fn(), ms: Date.now() - t0 }; }
  catch (err) { return { ms: Date.now() - t0, err }; }
}

async function probeProvider(p: ProviderConfig): Promise<ProviderStatus> {
  const status: ProviderStatus = { name: p.name, host: hostOf(p), configured: !!providerKey(p), listed: 0, tested: 0, results: [] };
  if (!status.configured) return status;
  const timeoutMs = probeTimeoutMs();

  let models;
  try {
    models = await listModels(p, timeoutMs);
  } catch (err) {
    status.error = "model list: " + errClass(err);
    console.warn("[llm] probe " + p.name + ": could not list models (" + errClass(err) + ")");
    return status;
  }
  status.listed = models.length;
  const candidates = pickCandidates(p, models, maxPerProvider());

  for (const m of candidates) {
    const r: ModelResult = {
      provider: p.name, model: m.id, easyOk: false, easyMs: 0, hardScore: 0, hardOk: false, hardMs: 0, fast: false, strong: false,
    };
    status.results.push(r);
    status.tested++;

    const easy = await timed(() => chat(p, m.id, EASY_PROMPT, { maxTokens: 200, temperature: 0, timeoutMs }));
    r.easyMs = easy.ms;
    if (easy.err) {
      r.error = errClass(easy.err);
      if (r.error === "http-429" || r.error === "http-auth") { status.error = r.error; break; }   // stop hammering a limited or refused key
      continue;
    }
    r.easyOk = scoreEasy(easy.value as string);
    if (!r.easyOk) { r.error = "wrong-answer"; continue; }

    const hard = await timed(() => chat(p, m.id, HARD_PROMPT, { maxTokens: 300, temperature: 0, timeoutMs }));
    r.hardMs = hard.ms;
    if (hard.err) {
      r.error = errClass(hard.err);
      if (r.error === "http-429") { status.error = r.error; break; }
      continue;
    }
    r.hardScore = scoreHard(hard.value as string);
    r.hardOk = r.hardScore >= MIN_HARD_SCORE;
    if (!r.hardOk) r.error = "weak-answer";
  }
  console.log("[llm] probe " + p.name + ": listed=" + status.listed + " tested=" + status.tested +
    " passed=" + status.results.filter((x) => x.easyOk).length + (status.error ? " stopped=" + status.error : ""));
  return status;
}

function rank(providers: ProviderStatus[]): { fast: TierEntry[]; strong: TierEntry[] } {
  const all = providers.flatMap((p) => p.results);
  const fastMax = FAST_MAX_MS();
  const strongMax = STRONG_MAX_MS();
  const fast = all.filter((r) => r.easyOk && r.easyMs <= fastMax).sort((a, b) => a.easyMs - b.easyMs).slice(0, TIER_SIZE);
  const strong = all.filter((r) => r.hardOk && r.hardMs <= strongMax)
    .sort((a, b) => b.hardScore - a.hardScore || a.hardMs - b.hardMs).slice(0, TIER_SIZE);
  for (const r of all) { r.fast = fast.some((f) => f.provider === r.provider && f.model === r.model); r.strong = strong.some((s) => s.provider === r.provider && s.model === r.model); }
  return {
    fast:   fast.map((r) => ({ provider: r.provider, model: r.model, ms: r.easyMs })),
    strong: strong.map((r) => ({ provider: r.provider, model: r.model, ms: r.hardMs })),
  };
}

export function runProbe(): Promise<void> {
  if (inFlight) return inFlight;
  state.running = true;
  state.startedAt = Date.now();
  inFlight = (async () => {
    try {
      const providers = loadProviders();
      const statuses = await Promise.all(providers.map((p) => probeProvider(p).catch((err): ProviderStatus => ({
        name: p.name, host: hostOf(p), configured: !!providerKey(p), listed: 0, tested: 0, error: errClass(err), results: [],
      }))));
      const tiers = rank(statuses);
      state.providers = statuses;
      state.fast = tiers.fast;
      state.strong = tiers.strong;
      state.finishedAt = Date.now();
      console.log("[llm] probe done in " + (state.finishedAt - state.startedAt) + "ms: fast=" + tiers.fast.length + " strong=" + tiers.strong.length);
    } catch (err) {
      console.warn("[llm] probe failed (" + errClass(err) + ")");
      state.finishedAt = Date.now();
    } finally {
      state.running = false;
      inFlight = null;
    }
  })();
  return inFlight;
}

export function hasProbed(): boolean { return state.finishedAt > 0; }
export function probeRunning(): Promise<void> | null { return inFlight; }
export function getTiers(): { fast: TierEntry[]; strong: TierEntry[] } { return { fast: state.fast, strong: state.strong }; }
export function getProbeStatus(): ProbeState { return state; }
export function lastProbeAgeMs(): number { return state.finishedAt ? Date.now() - state.finishedAt : Infinity; }

let timers: NodeJS.Timeout[] = [];

// Called once from startCompanionJobs — never at import time.
export function startProbeSchedule(): void {
  stopProbeSchedule();
  const first = setTimeout(() => { void runProbe(); }, envInt("LLM_PROBE_FIRST_DELAY_MS", 5000, 0));
  const every = setInterval(() => { void runProbe(); }, REPROBE_MS);
  first.unref(); every.unref();
  timers = [first, every];
}
export function stopProbeSchedule(): void { for (const t of timers) { clearTimeout(t); clearInterval(t); } timers = []; }

export function _resetProbeForTests(): void {
  stopProbeSchedule();
  state.running = false; state.startedAt = 0; state.finishedAt = 0; state.providers = []; state.fast = []; state.strong = [];
  inFlight = null;
}
