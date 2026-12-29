import {
  CallError, ErrorClass, loadProviders, providerKey, chat, ProviderConfig,
  contextFits, knownContextLen, _resetLearnedContextForTests,
} from "./llmProviders";
import {
  runProbe, hasProbed, probeRunning, getTiers, TierEntry, lastProbeAgeMs, _resetProbeForTests,
} from "./llmProbe";

// ---------------------------------------------------------------------------
// Language-model router. Providers come from static/providers.json + keys in
// environment variables; which MODELS are used is decided by the live probe in
// llmProbe.ts (only models that answered a real test correctly). There is no
// model name anywhere in this code, and nothing is run on this machine.
//
// Used by the website chat (tight time budget) and by the in-game companion
// (legacy 20 s budget).
// ---------------------------------------------------------------------------

export class LLMUnavailableError extends Error {
  constructor(reason: string) {
    super(`LLM unavailable: ${reason}`);
    this.name = "LLMUnavailableError";
  }
}

export interface LLMResult {
  text:       string;
  model:      string;      // "provider/model"
  durationMs: number;
}

export interface AskOptions {
  numPredict?: number;
  /** "fast" = quickest verified model; "strong" = best verified model. Default "strong". */
  tier?:       "fast" | "strong";
  /** Absolute time (ms since epoch) by which an answer must exist. */
  deadlineAt?: number;
  /** Alternative to deadlineAt: how long the whole call may take. Default 20 s. */
  budgetMs?:   number;
}

// Callers that run requests serially can reset this before each request and read
// it afterwards to know which model was used.
let _lastUsedModel: string = "none";
export function getLastUsedModel(): string { return _lastUsedModel; }
export function resetLastUsedModel(): void  { _lastUsedModel = "none"; }

const LEGACY_BUDGET_MS = 20_000;
const HEDGE_MS = 1500;                 // start the next candidate if the first has not answered by then
const ATTEMPT_CAP_FAST_MS = 3000;
const ATTEMPT_CAP_STRONG_MS = 4300;

// ---------------------------------------------------------------------------
// Circuit breakers: skip what just failed
// ---------------------------------------------------------------------------

const blockedUntil = new Map<string, { until: number; why: ErrorClass }>();

function providerKeyOf(p: string): string { return "p:" + p; }
function modelKeyOf(p: string, m: string): string { return "m:" + p + "/" + m; }

function isBlocked(e: TierEntry): boolean {
  const now = Date.now();
  for (const k of [providerKeyOf(e.provider), modelKeyOf(e.provider, e.model)]) {
    const b = blockedUntil.get(k);
    if (b && b.until > now) return true;
  }
  return false;
}

function recordFailure(e: TierEntry, cls: ErrorClass): void {
  const minutes = (n: number) => n * 60_000;
  const now = Date.now();
  if (cls === "http-429")      blockedUntil.set(modelKeyOf(e.provider, e.model), { until: now + minutes(5), why: cls });
  else if (cls === "http-auth") blockedUntil.set(providerKeyOf(e.provider), { until: now + minutes(30), why: cls });
  else if (cls === "timeout")   blockedUntil.set(modelKeyOf(e.provider, e.model), { until: now + minutes(3), why: cls });
  else if (cls === "http-5xx" || cls === "network") blockedUntil.set(modelKeyOf(e.provider, e.model), { until: now + minutes(2), why: cls });
  else if (cls === "empty" || cls === "bad-json" || cls === "http-4xx") blockedUntil.set(modelKeyOf(e.provider, e.model), { until: now + minutes(10), why: cls });
}

export function getBreakers(): Array<{ key: string; secondsLeft: number; why: string }> {
  const now = Date.now();
  const out: Array<{ key: string; secondsLeft: number; why: string }> = [];
  for (const [k, v] of blockedUntil) if (v.until > now) out.push({ key: k.slice(2), secondsLeft: Math.ceil((v.until - now) / 1000), why: v.why });
  return out;
}

// ---------------------------------------------------------------------------
// Candidate order: best first, but different providers alternate so that one
// provider being down or limited never uses up the whole budget.
// ---------------------------------------------------------------------------

function ordered(primary: TierEntry[], secondary: TierEntry[]): TierEntry[] {
  const seen = new Set<string>();
  const merged: TierEntry[] = [];
  for (const e of [...primary, ...secondary]) {
    const k = e.provider + "/" + e.model;
    if (!seen.has(k)) { seen.add(k); merged.push(e); }
  }
  const live = merged.filter((e) => !isBlocked(e));
  const byProvider = new Map<string, TierEntry[]>();
  for (const e of live) { const l = byProvider.get(e.provider) ?? []; l.push(e); byProvider.set(e.provider, l); }
  const out: TierEntry[] = [];
  let more = true;
  for (let round = 0; more; round++) {
    more = false;
    for (const list of byProvider.values()) if (round < list.length) { out.push(list[round]); more = true; }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Ask
// ---------------------------------------------------------------------------

export async function askLLM(prompt: string, options?: AskOptions): Promise<LLMResult> {
  const t0 = Date.now();
  const tier = options?.tier ?? "strong";
  const deadline = options?.deadlineAt ?? (t0 + (options?.budgetMs ?? LEGACY_BUDGET_MS));
  const tight = options?.deadlineAt !== undefined || options?.budgetMs !== undefined;
  const remainingBudget = Math.max(0, deadline - t0);
  const scaledCap = Math.min(10000, Math.max(tier === "fast" ? ATTEMPT_CAP_FAST_MS : ATTEMPT_CAP_STRONG_MS, Math.floor(remainingBudget * 0.55)));
  const attemptCap = tight ? scaledCap : LEGACY_BUDGET_MS;
  const numPredict = options?.numPredict ?? 300;

  // Before the first probe has finished there is nothing verified to use: wait a little for it
  if (!hasProbed()) {
    const running = probeRunning();
    if (!running && loadProviders().some((p) => providerKey(p))) void runProbe();
    const wait = probeRunning();
    if (wait) {
      await Promise.race([wait, new Promise<void>((r) => { const t = setTimeout(r, Math.max(0, Math.min(deadline - Date.now() - 500, 3000))); if (t.unref) t.unref(); })]);
    }
  }

  const tiers = getTiers();
  const ranked = tier === "fast" ? ordered(tiers.fast, tiers.strong) : ordered(tiers.strong, tiers.fast);
  // Skip a model only when the prompt plus the answer itself cannot fit. Reasoning
  // headroom is added later and capped to whatever room the window still has.
  const list = ranked.filter((e) => contextFits(knownContextLen(e.provider, e.model, e.contextLen), prompt, numPredict));
  if (list.length === 0) {
    // Everything blocked or nothing verified: re-test soon (at most every 10 minutes)
    if (hasProbed() && lastProbeAgeMs() > 10 * 60_000) void runProbe();
    throw new LLMUnavailableError(ranked.length === 0 ? "no verified model available" : "no verified model fits this prompt");
  }

  const providers = new Map<string, ProviderConfig>(loadProviders().map((p) => [p.name, p]));

  return new Promise<LLMResult>((resolve, reject) => {
    let launched = 0;
    let finished = 0;
    let settled = false;
    let hedgeTimer: NodeJS.Timeout | null = null;
    const controllers: AbortController[] = [];
    const failures: ErrorClass[] = [];

    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (hedgeTimer) clearTimeout(hedgeTimer);
      clearTimeout(deadlineTimer);
      for (const c of controllers) c.abort();
      fn();
    };
    const deadlineTimer = setTimeout(
      () => settle(() => reject(new LLMUnavailableError("time budget used up"))),
      Math.max(0, deadline - Date.now()),
    );

    const launchNext = (): void => {
      if (settled || launched >= list.length) return;
      const entry = list[launched++];
      const cfg = providers.get(entry.provider);
      if (!cfg) { finished++; failures.push("http-4xx"); afterFailure(); return; }
      const remaining = deadline - Date.now();
      if (remaining < 200) { finished++; afterFailure(); return; }
      const ac = new AbortController();
      controllers.push(ac);
      const started = Date.now();
      chat(cfg, entry.model, prompt, {
        maxTokens: numPredict, temperature: 0.3,
        timeoutMs: Math.max(100, Math.min(attemptCap, remaining - 20)), signal: ac.signal,
        contextLen: knownContextLen(entry.provider, entry.model, entry.contextLen),
      }).then((text) => {
        _lastUsedModel = entry.provider + "/" + entry.model;
        console.log("[llm] " + entry.provider + "/" + entry.model + " ok " + (Date.now() - started) + "ms tier=" + tier);
        settle(() => resolve({ text, model: entry.provider + "/" + entry.model, durationMs: Date.now() - t0 }));
      }, (err: unknown) => {
        const cls: ErrorClass = err instanceof CallError ? err.cls : "network";
        if (cls !== "aborted") {
          console.warn("[llm] " + entry.provider + "/" + entry.model + " failed (" + cls + ") " + (Date.now() - started) + "ms");
          recordFailure(entry, cls);
        }
        failures.push(cls);
        finished++;
        afterFailure();
      });
      // If this one is slow, start the next candidate in parallel
      if (launched < list.length) {
        if (hedgeTimer) clearTimeout(hedgeTimer);
        hedgeTimer = setTimeout(launchNext, HEDGE_MS);
      }
    };

    const afterFailure = (): void => {
      if (settled) return;
      if (finished >= launched) {
        if (launched < list.length) launchNext();
        else settle(() => reject(new LLMUnavailableError("all candidates failed (" + [...new Set(failures)].join(", ") + ")")));
      }
    };

    launchNext();
  });
}

export function _clearBreakersForTests(): void { blockedUntil.clear(); }

export function _resetLlmForTests(): void {
  blockedUntil.clear();
  _lastUsedModel = "none";
  _resetLearnedContextForTests();
  _resetProbeForTests();
}
