import fs from "fs";
import path from "path";
import { STATIC_DIR } from "../paths";

// ---------------------------------------------------------------------------
// Providers are data (static/providers.json) + keys from environment variables.
// This file knows how to talk to the two API styles (OpenAI-compatible and
// Gemini) and nothing about any particular model name.
//
// Privacy rules: a key is only ever put in a request header. Errors are reduced
// to a short class ("timeout", "http-429", …) — never the URL, response body or
// key — so nothing that reaches a log or the status page can contain a secret.
// ---------------------------------------------------------------------------

export interface ProviderConfig {
  name:           string;
  kind:           "openai" | "gemini";
  baseUrl:        string;
  keyEnv:         string;
  freeOnly?:      boolean;
  include?:       string[];
  exclude?:       string[];
  maxCandidates?: number;
  /** Most test calls (each easy/hard test is one call) the probe may spend on this provider per run. */
  maxTestCalls?:  number;
}

export type ErrorClass =
  | "timeout" | "http-429" | "http-auth" | "http-4xx" | "http-5xx" | "network" | "empty" | "bad-json" | "aborted";

export class CallError extends Error {
  cls: ErrorClass;
  /** The provider's own error message (4xx only), with anything key-like removed. For the status page. */
  detail?: string;
  constructor(cls: ErrorClass, detail?: string) {
    super(cls);
    this.name = "CallError";
    this.cls = cls;
    if (detail) this.detail = detail;
  }
}

// Make a provider's error message safe to show: the key itself, anything shaped like a key
// or token, and URL query strings are replaced; the text is shortened.
export function sanitizeDetail(text: string, key?: string): string {
  let t = String(text || "").replace(/\s+/g, " ").trim();
  if (key && key.length >= 4) t = t.split(key).join("***");
  t = t.replace(/\b(?:sk|gsk|nvapi|AIza|or|pk|rk)[-_][A-Za-z0-9_-]{8,}/g, "***");
  t = t.replace(/[A-Za-z0-9_-]{28,}/g, "***");
  t = t.replace(/([?&](?:key|api_key|apikey|token|access_token)=)[^&\s"']*/gi, "$1***");
  return t.length > 220 ? t.slice(0, 217) + "…" : t;
}

// Reads the message out of a 4xx answer ({"error":{"message":…}} and similar). Never throws.
async function errorDetail(resp: Response, key?: string): Promise<string | undefined> {
  try {
    const text = await Promise.race([
      resp.text(),
      new Promise<string>((_, reject) => { const t = setTimeout(() => reject(new Error("slow")), 1500); if (t.unref) t.unref(); }),
    ]);
    let msg = "";
    try {
      const j = JSON.parse(text) as Record<string, unknown>;
      const e = j.error;
      if (typeof e === "string") msg = e;
      else if (e && typeof e === "object" && typeof (e as Record<string, unknown>).message === "string") msg = (e as Record<string, string>).message;
      else if (typeof j.message === "string") msg = j.message;
      else if (typeof j.detail === "string") msg = j.detail;
    } catch { /* not JSON: use nothing rather than raw text */ }
    const clean = sanitizeDetail(msg, key);
    return clean || undefined;
  } catch {
    return undefined;
  }
}

async function failFromResponse(resp: Response, key: string): Promise<CallError> {
  const cls = statusClass(resp.status);
  const detail = resp.status >= 400 && resp.status < 500 ? await errorDetail(resp, key) : undefined;
  return new CallError(cls, detail);
}

export interface ModelInfo {
  id:          string;
  created?:    number;
  contextLen?: number;
  freeOk?:     boolean;   // priced at zero (when the provider reports prices)
  priced?:     boolean;   // provider reports prices at all
  textOnly?:   boolean;   // false when it is clearly not a text-in/text-out model
}

const warned = new Set<string>();
function warnOnce(msg: string): void {
  if (warned.has(msg)) return;
  warned.add(msg);
  console.warn("[llm] " + msg);
}

function providersFile(): string {
  const o = process.env.LLM_PROVIDERS_FILE;
  return o && o.trim() !== "" ? path.resolve(o) : path.join(STATIC_DIR, "providers.json");
}

export function loadProviders(): ProviderConfig[] {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(providersFile(), "utf8"));
  } catch (err) {
    warnOnce("could not read providers file (" + ((err as Error).message || "error") + ") — no language model providers");
    return [];
  }
  const list = (raw as { providers?: unknown }).providers;
  if (!Array.isArray(list)) return [];
  const only = (process.env.LLM_PROVIDER ?? "auto").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  const limit = only.length > 0 && !(only.length === 1 && only[0] === "auto") ? new Set(only) : null;

  const out: ProviderConfig[] = [];
  for (const p of list as Array<Record<string, unknown>>) {
    const name = typeof p.name === "string" ? p.name.trim() : "";
    const kind = p.kind === "gemini" ? "gemini" : p.kind === "openai" ? "openai" : null;
    const baseUrl = typeof p.baseUrl === "string" ? p.baseUrl.replace(/\/+$/, "") : "";
    const keyEnv = typeof p.keyEnv === "string" ? p.keyEnv.trim() : "";
    if (!name || !kind || !/^https?:\/\//i.test(baseUrl) || !keyEnv) {
      warnOnce("skipping a provider entry that is missing name, kind, baseUrl or keyEnv");
      continue;
    }
    if (limit && !limit.has(name.toLowerCase())) continue;
    const strs = (v: unknown): string[] | undefined =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x !== "") : undefined;
    out.push({
      name, kind, baseUrl, keyEnv,
      freeOnly: p.freeOnly === true,
      include: strs(p.include), exclude: strs(p.exclude),
      maxCandidates: typeof p.maxCandidates === "number" && p.maxCandidates > 0 ? Math.floor(p.maxCandidates) : undefined,
      maxTestCalls: typeof p.maxTestCalls === "number" && p.maxTestCalls > 0 ? Math.floor(p.maxTestCalls) : undefined,
    });
  }
  return out;
}

export function providerKey(p: ProviderConfig): string | undefined {
  const k = process.env[p.keyEnv];
  return k && k.trim() !== "" ? k.trim() : undefined;
}

export function hostOf(p: ProviderConfig): string {
  try { return new URL(p.baseUrl).host; } catch { return "?"; }
}

// ---------------------------------------------------------------------------
// HTTP with a hard deadline
// ---------------------------------------------------------------------------

async function http(
  url: string, init: RequestInit, timeoutMs: number, outer?: AbortSignal,
): Promise<Response> {
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ac.abort(); }, Math.max(1, timeoutMs));
  const onOuter = () => ac.abort();
  if (outer) {
    if (outer.aborted) { clearTimeout(timer); throw new CallError("aborted"); }
    outer.addEventListener("abort", onOuter, { once: true });
  }
  try {
    return await fetch(url, { ...init, signal: ac.signal });
  } catch {
    throw new CallError(timedOut ? "timeout" : (outer && outer.aborted ? "aborted" : "network"));
  } finally {
    clearTimeout(timer);
    if (outer) outer.removeEventListener("abort", onOuter);
  }
}

// The body is read under the same deadline: a server that answers the headers and
// then drips the body must not hold a request open.
async function readJson(resp: Response, timeoutMs: number, outer?: AbortSignal): Promise<unknown> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new CallError("timeout")), Math.max(1, timeoutMs)); });
  const aborted = new Promise<never>((_, reject) => { if (outer) outer.addEventListener("abort", () => reject(new CallError("aborted")), { once: true }); });
  try {
    return await Promise.race([resp.json(), limit, aborted]);
  } catch (err) {
    if (err instanceof CallError) throw err;
    throw new CallError("bad-json");
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function statusClass(status: number): ErrorClass {
  if (status === 429) return "http-429";
  if (status === 401 || status === 403) return "http-auth";
  if (status >= 500) return "http-5xx";
  return "http-4xx";
}

function authHeaders(p: ProviderConfig, key: string): Record<string, string> {
  return p.kind === "gemini"
    ? { "x-goog-api-key": key, "Content-Type": "application/json" }
    : { "Authorization": "Bearer " + key, "Content-Type": "application/json" };
}

// ---------------------------------------------------------------------------
// Model list
// ---------------------------------------------------------------------------

function num(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" ? parseFloat(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

export async function listModels(p: ProviderConfig, timeoutMs: number, signal?: AbortSignal): Promise<ModelInfo[]> {
  const key = providerKey(p);
  if (!key) throw new CallError("http-auth");
  const url = p.kind === "gemini" ? p.baseUrl + "/models?pageSize=200" : p.baseUrl + "/models";
  const resp = await http(url, { headers: authHeaders(p, key) }, timeoutMs, signal);
  if (!resp.ok) throw await failFromResponse(resp, key);
  const body = await readJson(resp, timeoutMs, signal) as Record<string, unknown>;
  const out: ModelInfo[] = [];

  if (p.kind === "gemini") {
    const models = Array.isArray(body.models) ? body.models as Array<Record<string, unknown>> : [];
    for (const m of models) {
      const name = typeof m.name === "string" ? m.name : "";
      const methods = Array.isArray(m.supportedGenerationMethods) ? m.supportedGenerationMethods as string[] : [];
      if (!name || !methods.includes("generateContent")) continue;
      out.push({ id: name.replace(/^models\//, ""), contextLen: num(m.inputTokenLimit) });
    }
    return out;
  }

  const data = Array.isArray(body.data) ? body.data as Array<Record<string, unknown>> : [];
  for (const m of data) {
    const id = typeof m.id === "string" ? m.id : "";
    if (!id) continue;
    const pricing = m.pricing && typeof m.pricing === "object" ? m.pricing as Record<string, unknown> : null;
    let priced = false;
    let freeOk = false;
    if (pricing) {
      const pp = num(pricing.prompt);
      const pc = num(pricing.completion);
      if (pp !== undefined && pc !== undefined) { priced = true; freeOk = pp === 0 && pc === 0; }
    }
    let textOnly: boolean | undefined;
    const arch = m.architecture && typeof m.architecture === "object" ? m.architecture as Record<string, unknown> : null;
    if (arch) {
      const outMods = Array.isArray(arch.output_modalities) ? arch.output_modalities as string[] : null;
      const inMods = Array.isArray(arch.input_modalities) ? arch.input_modalities as string[] : null;
      if (outMods) textOnly = outMods.length > 0 && outMods.every((x) => x === "text") && (!inMods || inMods.includes("text"));
    }
    out.push({
      id, created: num(m.created), priced, freeOk, textOnly,
      contextLen: num(m.context_length) ?? num(m.context_window) ?? num(m.max_model_len),
    });
  }
  return out;
}

// Ids that are clearly not general chat models: speech in/out, music, embeddings, rerankers, image and
// vision models, safety filters, code-only models, translators, protein/chemistry models …
const NOT_CHAT_RE = new RegExp([
  "embed", "rerank", "retriev", "bge-", "e5-", "gliner", "siglip", "clip",
  "whisper", "tts", "speech", "audio", "voice", "orpheus", "bark", "kokoro", "playai", "xtts", "parakeet", "canary-", "\\briva", "\\basr\\b", "transcri", "lyria", "music",
  "imagen", "image", "diffusion", "flux", "sdxl", "dall", "video", "veo", "maxine", "cosmos",
  "vision", "fuyu", "llava", "paligemma", "pixtral", "kosmos", "florence", "ocr", "-vl\\b", "\\bvl-", "multimodal",
  "starcoder", "coder", "codestral", "codegen", "code-?(?:llama|gemma)", "-code\\b", "\\bcode-",
  "guard", "shield", "safety", "moderation", "classif", "reward", "aqa",
  "translate", "nllb", "opus-mt",
  "robotics", "computer-use", "-live", "^live", "protein", "molecul", "genmol", "diffdock", "boltz", "alphafold", "evo2",
].join("|"), "i");

// "70b" -> 70, "8x7b" -> 56, "foo-3n-e4b" -> 4 (billions of parameters, when the id says so)
export function sizeBillions(id: string): number {
  let best = 0;
  for (const m of id.toLowerCase().matchAll(/(?:(\d+)x)?(\d+(?:\.\d+)?)b(?![a-z])/g)) {
    const v = (m[1] ? parseInt(m[1], 10) : 1) * parseFloat(m[2]);
    if (v > best) best = v;
  }
  return best;
}

// A version number in the id ("…-2.5-…" -> 2.5), used for "newest" only when the provider gives no dates
export function idVersion(id: string): number {
  const m = id.toLowerCase().match(/(?:^|[-_/v])(\d{1,2}(?:\.\d{1,2})?)(?![\d.]*[bmk](?![a-z]))(?=$|[-_/.:a-z])/);
  return m ? parseFloat(m[1]) : 0;
}

const MONTH_S = 30 * 24 * 3600;

// Best candidates first: NEWEST (by month when the provider reports dates, else by version in the id),
// and within the same month the LARGEST (parameters in the id, then context size).
// Free-only providers: strictly newest first. Never alphabetical.
function rankCandidates(models: ModelInfo[], freeOnly: boolean): ModelInfo[] {
  const decorated = models.map((m, i) => ({
    m, i,
    month: m.created ? Math.floor(m.created / MONTH_S) : 0,
    ver: m.created ? 0 : idVersion(m.id),
    size: sizeBillions(m.id),
    ctx: m.contextLen ?? 0,
    created: m.created ?? 0,
  }));
  decorated.sort((a, b) => {
    if (freeOnly) return (b.created - a.created) || (b.ver - a.ver) || (b.size - a.size) || (a.i - b.i);
    return (b.month - a.month) || (b.ver - a.ver) || (b.size - a.size) || (b.ctx - a.ctx) || (b.created - a.created) || (a.i - b.i);
  });
  return decorated.map((d) => d.m);
}

export function pickCandidates(p: ProviderConfig, models: ModelInfo[], maxDefault: number): ModelInfo[] {
  const inc = (p.include ?? []).map((s) => { try { return new RegExp(s, "i"); } catch { return null; } }).filter((r): r is RegExp => !!r);
  const exc = (p.exclude ?? []).map((s) => { try { return new RegExp(s, "i"); } catch { return null; } }).filter((r): r is RegExp => !!r);
  let list = models.filter((m) => !NOT_CHAT_RE.test(m.id));
  list = list.filter((m) => m.textOnly !== false);
  list = list.filter((m) => m.contextLen === undefined || m.contextLen >= 4000);
  if (p.freeOnly) list = list.filter((m) => m.id.endsWith(":free") && (!m.priced || m.freeOk));
  if (inc.length) list = list.filter((m) => inc.some((r) => r.test(m.id)));
  if (exc.length) list = list.filter((m) => !exc.some((r) => r.test(m.id)));
  return rankCandidates(list, !!p.freeOnly).slice(0, p.maxCandidates ?? maxDefault);
}

// ---------------------------------------------------------------------------
// One chat call
// ---------------------------------------------------------------------------

export interface ChatOptions { maxTokens: number; temperature: number; timeoutMs: number; signal?: AbortSignal }

function stripThinking(s: string): string {
  return s.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/\n{3,}/g, "\n\n").trim();
}

export async function chat(p: ProviderConfig, model: string, prompt: string, o: ChatOptions): Promise<string> {
  const key = providerKey(p);
  if (!key) throw new CallError("http-auth");

  if (p.kind === "gemini") {
    const url = p.baseUrl + "/models/" + encodeURIComponent(model) + ":generateContent";
    const body = {
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: Math.max(o.maxTokens, 1024), temperature: o.temperature },
    };
    const resp = await http(url, { method: "POST", headers: authHeaders(p, key), body: JSON.stringify(body) }, o.timeoutMs, o.signal);
    if (!resp.ok) throw await failFromResponse(resp, key);
    const data = await readJson(resp, o.timeoutMs, o.signal) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    const parts = data.candidates?.[0]?.content?.parts ?? [];
    const text = stripThinking(parts.map((x) => x.text ?? "").join(""));
    if (!text) throw new CallError("empty");
    return text;
  }

  const send = async (tokenParam: "max_tokens" | "max_completion_tokens"): Promise<Response> => {
    const body: Record<string, unknown> = {
      model,
      messages: [{ role: "user", content: prompt }],
      temperature: o.temperature,
    };
    body[tokenParam] = o.maxTokens;
    return http(p.baseUrl + "/chat/completions", { method: "POST", headers: authHeaders(p, key), body: JSON.stringify(body) }, o.timeoutMs, o.signal);
  };
  let resp = await send("max_tokens");
  if (resp.status === 400) {
    // Some newer models only accept max_completion_tokens: retry once with it
    let snippet = "";
    try { snippet = (await resp.clone().text()).slice(0, 400); } catch { /* ignore */ }
    if (/max_completion_tokens|max_tokens/i.test(snippet)) resp = await send("max_completion_tokens");
  }
  if (!resp.ok) throw await failFromResponse(resp, key);
  const data = await readJson(resp, o.timeoutMs, o.signal) as { choices?: Array<{ message?: { content?: unknown } }> };
  const content = data.choices?.[0]?.message?.content;
  let text = "";
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) text = (content as Array<{ text?: string }>).map((x) => x.text ?? "").join("");
  text = stripThinking(text);
  if (!text) throw new CallError("empty");
  return text;
}
