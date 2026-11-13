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
}

export type ErrorClass =
  | "timeout" | "http-429" | "http-auth" | "http-4xx" | "http-5xx" | "network" | "empty" | "bad-json" | "aborted";

export class CallError extends Error {
  cls: ErrorClass;
  constructor(cls: ErrorClass) {
    super(cls);
    this.name = "CallError";
    this.cls = cls;
  }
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
  if (!resp.ok) throw new CallError(statusClass(resp.status));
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

// Ids that are clearly not chat models (embeddings, speech, images, safety filters …)
const NOT_CHAT_RE =
  /embed|whisper|tts|speech|audio|imagen|image|vision|moderation|guard|rerank|ocr|transcri|diffusion|video|veo|classif|reward|safety|aqa|lyria|robotics|computer-use|-live|^live|asr|translate/i;

export function pickCandidates(p: ProviderConfig, models: ModelInfo[], maxDefault: number): ModelInfo[] {
  const inc = (p.include ?? []).map((s) => { try { return new RegExp(s, "i"); } catch { return null; } }).filter((r): r is RegExp => !!r);
  const exc = (p.exclude ?? []).map((s) => { try { return new RegExp(s, "i"); } catch { return null; } }).filter((r): r is RegExp => !!r);
  let list = models.filter((m) => !NOT_CHAT_RE.test(m.id));
  list = list.filter((m) => m.textOnly !== false);
  list = list.filter((m) => m.contextLen === undefined || m.contextLen >= 4000);
  if (p.freeOnly) list = list.filter((m) => m.id.endsWith(":free") && (!m.priced || m.freeOk));
  if (inc.length) list = list.filter((m) => inc.some((r) => r.test(m.id)));
  if (exc.length) list = list.filter((m) => !exc.some((r) => r.test(m.id)));
  // Newest first when the provider reports dates; otherwise the provider's own order
  list = list.map((m, i) => ({ m, i })).sort((a, b) => (b.m.created ?? 0) - (a.m.created ?? 0) || a.i - b.i).map((x) => x.m);
  return list.slice(0, p.maxCandidates ?? maxDefault);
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
    if (!resp.ok) throw new CallError(statusClass(resp.status));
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
  if (!resp.ok) throw new CallError(statusClass(resp.status));
  const data = await readJson(resp, o.timeoutMs, o.signal) as { choices?: Array<{ message?: { content?: unknown } }> };
  const content = data.choices?.[0]?.message?.content;
  let text = "";
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) text = (content as Array<{ text?: string }>).map((x) => x.text ?? "").join("");
  text = stripThinking(text);
  if (!text) throw new CallError("empty");
  return text;
}
