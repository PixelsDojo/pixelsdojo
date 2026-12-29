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
  hardTested: boolean;      // the hard test was actually run (not run when the call budget ran out)
  hardScore: number;        // 0..HARD_CHECKS
  hardOk:    boolean;       // 5/6 or better: good enough for the fast tier
  hardFull:  boolean;       // 6/6: the only way into the strong tier
  hardMs:    number;
  error?:    string;        // error class (timeout, wrong-answer, http-429 …)
  detail?:   string;        // the provider's own message for a 4xx, with keys removed (status page only)
  carried?:  boolean;       // result kept from an earlier probe (this run did not re-test it)
  contextLen?: number;      // provider-reported context window, when known
  fast:      boolean;       // in the fast tier
  strong:    boolean;       // in the strong tier
}

export interface ProviderStatus {
  name:        string;
  host:        string;
  configured:  boolean;     // a key is set (the key itself is never shown)
  listed:      number;      // models the provider reported
  tested:      number;
  calls:       number;      // test calls spent in the last run
  error?:      string;      // error class
  detail?:     string;      // provider message for that error, keys removed
  retryAt?:    number;      // a rate-limited provider is probed again at this time
  note?:       string;
  results:     ModelResult[];
}

export interface TierEntry { provider: string; model: string; ms: number; contextLen?: number }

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

const retryMs = () => envInt("LLM_PROBE_RETRY_MS", 10 * 60_000, 50);
const RETRY_CAP_MS = 6 * 60 * 60_000;
// Consecutive 429s back off: 10m -> 30m -> 60m, then doubling, capped at 6h.
const rateLimitStrikes = new Map<string, number>();

function nextRetryDelayMs(provider: string): number {
  const strikes = rateLimitStrikes.get(provider) || 0;
  const base = retryMs();
  let delay: number;
  if (strikes <= 0) delay = base;
  else if (strikes === 1) delay = base * 3;
  else delay = base * 6 * Math.pow(2, strikes - 2);
  rateLimitStrikes.set(provider, strikes + 1);
  return Math.min(delay, RETRY_CAP_MS);
}

function clearRetryBackoff(provider: string): void {
  rateLimitStrikes.delete(provider);
}

function markRateLimited(status: ProviderStatus, provider: string, err: unknown): void {
  status.error = "http-429";
  if (err instanceof CallError && err.detail) status.detail = err.detail;
  status.retryAt = Date.now() + nextRetryDelayMs(provider);
}

function emptyResult(provider: string, model: string, contextLen?: number): ModelResult {
  return { provider, model, easyOk: false, easyMs: 0, hardTested: false, hardScore: 0, hardOk: false, hardFull: false, hardMs: 0, contextLen, fast: false, strong: false };
}

async function probeProvider(p: ProviderConfig, previous: ProviderStatus | undefined): Promise<ProviderStatus> {
  const status: ProviderStatus = { name: p.name, host: hostOf(p), configured: !!providerKey(p), listed: 0, tested: 0, calls: 0, results: [] };
  if (!status.configured) return status;
  const timeoutMs = probeTimeoutMs();
  const prevByModel = new Map<string, ModelResult>((previous ? previous.results : []).map((r) => [r.model, r]));

  let models;
  try {
    models = await listModels(p, timeoutMs);
  } catch (err) {
    status.error = "model list: " + errClass(err);
    if (err instanceof CallError && err.detail) status.detail = err.detail;
    status.results = previous ? previous.results.map((r) => ({ ...r, carried: true })) : [];
    if (err instanceof CallError && err.cls === "http-429") status.retryAt = Date.now() + nextRetryDelayMs(p.name);
    console.warn("[llm] probe " + p.name + ": could not list models (" + errClass(err) + ")");
    return status;
  }
  status.listed = models.length;
  let candidates = pickCandidates(p, models, maxPerProvider());

  // A provider with a call budget (e.g. a tiny free quota) tests the models it has not seen first,
  // so over several probes every candidate gets its turn.
  const budget = p.maxTestCalls ?? Infinity;
  if (budget !== Infinity) {
    const fresh = candidates.filter((m) => !prevByModel.has(m.id));
    const seen = candidates.filter((m) => prevByModel.has(m.id));
    candidates = [...fresh, ...seen];
  }
  const candidateIds = new Set(candidates.map((m) => m.id));
  let stoppedEarly = false;

  const spend = (): boolean => { if (status.calls >= budget) { stoppedEarly = true; return false; } status.calls++; return true; };

  for (const m of candidates) {
    if (stoppedEarly) break;
    const r = emptyResult(p.name, m.id, m.contextLen);

    if (!spend()) break;
    const easy = await timed(() => chat(p, m.id, EASY_PROMPT, { maxTokens: 200, temperature: 0, timeoutMs }));
    r.easyMs = easy.ms;
    if (easy.err) {
      const cls = errClass(easy.err);
      if (cls === "http-429") {                         // rate limited: NOT the model's fault — stop, keep what we knew, retry later
        markRateLimited(status, p.name, easy.err);
        break;
      }
      r.error = cls;
      if (easy.err instanceof CallError && easy.err.detail) r.detail = easy.err.detail;
      status.results.push(r); status.tested++;
      if (cls === "http-auth") { status.error = cls; if (r.detail) status.detail = r.detail; break; }  // a refused key: stop
      continue;
    }
    r.easyOk = scoreEasy(easy.value as string);
    if (!r.easyOk) { r.error = "wrong-answer"; status.results.push(r); status.tested++; continue; }

    if (!spend()) { status.results.push(r); status.tested++; break; }   // passed easy; hard test not affordable this run
    const hard = await timed(() => chat(p, m.id, HARD_PROMPT, { maxTokens: 300, temperature: 0, timeoutMs }));
    r.hardMs = hard.ms;
    if (hard.err) {
      const cls = errClass(hard.err);
      if (cls === "http-429") {
        markRateLimited(status, p.name, hard.err);
        status.results.push(r); status.tested++;       // keep the easy pass; the hard test is simply untested
        break;
      }
      r.error = cls;
      if (hard.err instanceof CallError && hard.err.detail) r.detail = hard.err.detail;
      status.results.push(r); status.tested++;
      continue;
    }
    r.hardTested = true;
    r.hardScore = scoreHard(hard.value as string);
    r.hardOk = r.hardScore >= MIN_HARD_SCORE;
    r.hardFull = r.hardScore >= HARD_CHECKS;
    if (!r.hardOk) r.error = "weak-answer";
    status.results.push(r); status.tested++;
  }

  // Keep what an earlier probe learned about candidates this run did not get to test
  const done = new Set(status.results.map((r) => r.model));
  for (const [id, old] of prevByModel) {
    if (!done.has(id) && (candidateIds.has(id) || status.error === "http-429")) status.results.push({ ...old, carried: true });
  }
  if (stoppedEarly && !status.error) status.note = "call limit of " + budget + " reached; the rest is tested next time";
  if (status.error !== "http-429") clearRetryBackoff(p.name);
  console.log("[llm] probe " + p.name + ": listed=" + status.listed + " tested=" + status.tested + " calls=" + status.calls +
    " passed=" + status.results.filter((x) => x.easyOk).length + (status.error ? " stopped=" + status.error : ""));
  return status;
}

function rank(providers: ProviderStatus[]): { fast: TierEntry[]; strong: TierEntry[] } {
  const all = providers.flatMap((p) => p.results);
  const fastMax = FAST_MAX_MS();
  const strongMax = STRONG_MAX_MS();
  // fast: passed the easy test, and (when the hard test was run) scored 5/6 or better
  const fast = all.filter((r) => r.easyOk && (!r.hardTested || r.hardOk) && r.easyMs <= fastMax)
    .sort((a, b) => a.easyMs - b.easyMs).slice(0, TIER_SIZE);
  // strong: ONLY a perfect 6/6 on the hard test, and quick enough
  const strong = all.filter((r) => r.hardTested && r.hardFull && r.hardMs <= strongMax)
    .sort((a, b) => a.hardMs - b.hardMs).slice(0, TIER_SIZE);
  for (const r of all) { r.fast = fast.some((f) => f.provider === r.provider && f.model === r.model); r.strong = strong.some((s) => s.provider === r.provider && s.model === r.model); }
  return {
    fast:   fast.map((r) => ({ provider: r.provider, model: r.model, ms: r.easyMs, contextLen: r.contextLen })),
    strong: strong.map((r) => ({ provider: r.provider, model: r.model, ms: r.hardMs, contextLen: r.contextLen })),
  };
}

export interface ProbeOptions { only?: string[] }

let retryTimers = new Map<string, NodeJS.Timeout>();

function scheduleRetries(statuses: ProviderStatus[]): void {
  for (const st of statuses) {
    const old = retryTimers.get(st.name);
    if (old) { clearTimeout(old); retryTimers.delete(st.name); }
    if (st.retryAt) {
      const t = setTimeout(() => { retryTimers.delete(st.name); void runProbe({ only: [st.name] }); }, Math.max(0, st.retryAt - Date.now()));
      t.unref();
      retryTimers.set(st.name, t);
    }
  }
}

export function runProbe(options?: ProbeOptions): Promise<void> {
  if (inFlight) return inFlight;
  state.running = true;
  state.startedAt = Date.now();
  inFlight = (async () => {
    try {
      const all = loadProviders();
      const only = options?.only;
      const providers = only ? all.filter((p) => only.includes(p.name)) : all;
      const prevByName = new Map(state.providers.map((p) => [p.name, p]));
      const statuses = await Promise.all(providers.map((p) => probeProvider(p, prevByName.get(p.name)).catch((err): ProviderStatus => ({
        name: p.name, host: hostOf(p), configured: !!providerKey(p), listed: 0, tested: 0, calls: 0, error: errClass(err),
        results: prevByName.get(p.name)?.results.map((r) => ({ ...r, carried: true })) ?? [],
      }))));
      // a partial run (one provider retried) keeps the other providers' latest results
      const merged = only
        ? [...state.providers.filter((p) => !only.includes(p.name)), ...statuses]
        : statuses;
      const tiers = rank(merged);
      state.providers = merged;
      state.fast = tiers.fast;
      state.strong = tiers.strong;
      state.finishedAt = Date.now();
      scheduleRetries(statuses);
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
export function stopProbeSchedule(): void {
  for (const t of timers) { clearTimeout(t); clearInterval(t); }
  timers = [];
  for (const t of retryTimers.values()) clearTimeout(t);
  retryTimers = new Map();
}

export function _resetProbeForTests(): void {
  stopProbeSchedule();
  state.running = false; state.startedAt = 0; state.finishedAt = 0; state.providers = []; state.fast = []; state.strong = [];
  inFlight = null;
  rateLimitStrikes.clear();
}
