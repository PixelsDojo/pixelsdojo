import { askOllama, OllamaUnavailableError } from "./ollama";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export class LLMUnavailableError extends Error {
  constructor(reason: string) {
    super(`LLM unavailable: ${reason}`);
    this.name = "LLMUnavailableError";
  }
}

// Read up to maxBytes from a Response body for error diagnostics (never throws).
async function safeBodySnippet(resp: Response, maxBytes = 300): Promise<string> {
  try {
    const text = await resp.clone().text();
    return text.slice(0, maxBytes);
  } catch {
    return "(body unreadable)";
  }
}

export interface LLMResult {
  text:       string;
  model:      string;
  durationMs: number;
}

// ---------------------------------------------------------------------------
// Per-request model tracker (module-level; reset before each serialised call)
// ---------------------------------------------------------------------------

// Callers that run requests serially (e.g. answer-test runner) can reset this
// before each request and read it afterwards to know which provider was used.
let _lastUsedModel: string = "none";
export function getLastUsedModel(): string { return _lastUsedModel; }
export function resetLastUsedModel(): void  { _lastUsedModel = "none"; }

// ---------------------------------------------------------------------------
// Provider chain
// ---------------------------------------------------------------------------

type Provider = "groq" | "gemini" | "local";

function getProviderChain(): Provider[] {
  const setting = (process.env.LLM_PROVIDER ?? "auto").toLowerCase().trim();
  if (setting === "local")  return ["local"];
  if (setting === "groq")   return ["groq"];
  if (setting === "gemini") return ["gemini"];
  return ["groq", "gemini", "local"]; // "auto" default
}

const TIMEOUT_MS       = 20_000;
const LOCAL_TIMEOUT_MS = 45_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("LLM_TIMEOUT")), ms)
    ),
  ]);
}

// ---------------------------------------------------------------------------
// Groq (OpenAI-compatible)
// ---------------------------------------------------------------------------

// IDs matching these patterns are classifiers / non-chat tools — never use for chat
const GROQ_EXCLUDE_RE = /guard|whisper|tts|playai|distil|embedding/i;
// gpt-oss uses the reasoning model API (max_completion_tokens + reasoning_effort)
const GROQ_REASONING_RE = /^openai\/gpt-oss/i;

let _groqModel: string | null = null;   // null = "no suitable model found"
let _groqModelFetchedAt = 0;            // 0 = never fetched
let _groqChatModels: string[] = [];     // filtered chat models from last discovery

export function getGroqChatModels(): string[] { return _groqChatModels; }

// Returns the best available Groq chat model, or null if none qualifies.
// Exported so the llm-health endpoint can reuse the resolved value.
export async function resolveGroqModel(apiKey: string): Promise<string | null> {
  const now = Date.now();
  if (_groqModelFetchedAt > 0 && now - _groqModelFetchedAt < 3_600_000) return _groqModel;

  let chosen: string | null = null;
  try {
    const resp = await withTimeout(
      fetch("https://api.groq.com/openai/v1/models", {
        headers: { "Authorization": `Bearer ${apiKey}` },
      }),
      8_000,
    );
    if (resp.ok) {
      const data = await resp.json() as { data?: Array<{ id: string }> };
      const all  = (data.data ?? []).map((m: { id: string }) => m.id);
      const chat = all.filter(id => !GROQ_EXCLUDE_RE.test(id));
      _groqChatModels = chat;
      console.log(`[llm] groq all models: ${all.join(", ")}`);
      console.log(`[llm] groq chat models: ${chat.join(", ")}`);
      // qwen27b is reliable first choice; gpt-oss requires extra params (see below)
      chosen =
        chat.find(id => /qwen.*27b/i.test(id)) ??
        chat.find(id => id === "openai/gpt-oss-120b") ??
        chat.find(id => id === "llama-3.3-70b-versatile") ??
        chat.find(id => /llama.*\b(405b|90b|70b)\b/i.test(id)) ??
        chat.find(id => /\b(405b|90b|70b)\b/i.test(id)) ??
        chat.find(id => /\b(34b|32b|30b|27b)\b/i.test(id)) ??
        chat[0] ??
        null;
    }
  } catch (err) {
    console.warn(`[llm] groq model discovery failed: ${err instanceof Error ? err.message : err}`);
  }

  _groqModel = chosen;
  _groqModelFetchedAt = now;
  if (chosen) console.log(`[llm] groq model resolved: ${chosen}`);
  else        console.warn("[llm] groq: no suitable chat model found");
  return chosen;
}

// Try a single Groq model; handles reasoning-model param differences.
async function askGroqSingleModel(
  model: string,
  apiKey: string,
  prompt: string,
  options?: { numPredict?: number },
): Promise<LLMResult> {
  const numPredict = options?.numPredict ?? 150;
  const t0 = Date.now();
  const isReasoning = GROQ_REASONING_RE.test(model);

  // Reasoning models (gpt-oss): use max_completion_tokens (reasoning + output combined),
  // reasoning_effort "low" to leave budget for the answer, and temperature must be 1.
  const reqBody: Record<string, unknown> = {
    model,
    messages: [{ role: "user", content: prompt }],
    temperature: isReasoning ? 1 : 0.3,
  };
  if (isReasoning) {
    reqBody.max_completion_tokens = Math.max(numPredict + 900, 1500);
    reqBody.reasoning_effort = "low";
  } else {
    reqBody.max_tokens = numPredict;
  }

  let response: Response;
  try {
    response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${apiKey}`,
      },
      body: JSON.stringify(reqBody),
    });
  } catch (err) {
    throw new LLMUnavailableError(`Groq network error: ${err instanceof Error ? err.message : err}`);
  }

  if (response.status === 429) throw new LLMUnavailableError("Groq rate limit (429)");
  if (!response.ok) {
    const snippet = await safeBodySnippet(response);
    throw new LLMUnavailableError(`Groq ${model} HTTP ${response.status}: ${snippet}`);
  }

  const body = await response.json() as {
    choices?: Array<{ message?: { content?: string | null; reasoning_content?: string | null } }>;
  };
  const raw = body?.choices?.[0]?.message?.content;
  if (typeof raw !== "string" || raw === "") {
    const reasoningLen = body?.choices?.[0]?.message?.reasoning_content?.length ?? 0;
    throw new LLMUnavailableError(
      `Groq ${model}: empty content field (reasoning_content=${reasoningLen} chars)`
    );
  }
  // Strip any stray think blocks
  const text = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/\n{3,}/g, "\n\n").trim();
  if (!text) throw new LLMUnavailableError(`Groq ${model}: reply was all think-block reasoning`);

  return { text, model: `groq/${model}`, durationMs: Date.now() - t0 };
}

async function askGroq(prompt: string, options?: { numPredict?: number }): Promise<LLMResult> {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new LLMUnavailableError("GROQ_API_KEY not set");

  const primaryModel = await resolveGroqModel(apiKey);
  if (!primaryModel) throw new LLMUnavailableError("Groq: no suitable chat model available");

  // Intra-Groq fallback: if primary fails, try a second Groq model before handing
  // off to Gemini/local. Prefer gpt-oss↔qwen as the complementary pair.
  const fallbackModel = _groqChatModels.find(
    id => id !== primaryModel &&
      (id === "openai/gpt-oss-120b" || /qwen.*27b/i.test(id)),
  ) ?? null;

  const modelsToTry = [primaryModel, fallbackModel].filter((m): m is string => m !== null);

  let lastErr: Error = new LLMUnavailableError("no models tried");
  for (let i = 0; i < modelsToTry.length; i++) {
    const model = modelsToTry[i];
    try {
      const result = await askGroqSingleModel(model, apiKey, prompt, options);
      if (i > 0) console.log(`[llm] groq fallback model=${model} succeeded`);
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (i < modelsToTry.length - 1) {
        console.warn(`[llm] groq/${model} fail (${msg}), trying fallback model`);
      }
      lastErr = err instanceof Error ? err : new Error(msg);
    }
  }
  throw lastErr;
}

// ---------------------------------------------------------------------------
// Gemini — test-based Flash model selection (6 h cache)
// ---------------------------------------------------------------------------

function geminiVersionScore(name: string): number {
  const m = name.match(/gemini-(\d+)\.(\d+)/i);
  if (!m) return 0;
  let score = parseInt(m[1]) * 100 + parseInt(m[2]);
  if (!/lite|preview|exp/i.test(name)) score += 2;
  else if (!/lite/i.test(name)) score += 1;
  return score;
}

let _geminiFlashModel: string | null = null;
let _geminiFlashFetchedAt = 0;

// Returns the full "models/..." path of a Gemini Flash model that actually
// responds to a test prompt, or throws LLMUnavailableError if none does.
// Exported so the llm-health endpoint can reuse the verified model.
export async function resolveGeminiFlashModel(apiKey: string): Promise<string> {
  const now = Date.now();
  if (_geminiFlashModel && now - _geminiFlashFetchedAt < 6_000_000) return _geminiFlashModel;

  // Fetch models list; collect flash candidates supporting generateContent
  let candidates: string[] = [];
  try {
    const resp = await withTimeout(
      fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`),
      8_000,
    );
    if (resp.ok) {
      const data = await resp.json() as {
        models?: Array<{ name: string; supportedGenerationMethods?: string[] }>;
      };
      const all = (data.models ?? []);
      const flash = all.filter(
        m => /flash/i.test(m.name) && m.supportedGenerationMethods?.includes("generateContent"),
      );
      console.log(`[llm] gemini all models: ${all.map(m => m.name).join(", ")}`);
      flash.sort((a, b) => geminiVersionScore(b.name) - geminiVersionScore(a.name));
      candidates = flash.map(m => m.name);
      console.log(`[llm] gemini flash candidates (newest-first): ${candidates.join(", ")}`);
    }
  } catch (err) {
    console.warn(`[llm] gemini model list failed: ${err instanceof Error ? err.message : err}`);
  }

  if (candidates.length === 0) candidates = ["models/gemini-2.0-flash"];

  // Test candidates in order; if a 404 body suggests a replacement, try it next
  const toTry = [...candidates];
  const tried = new Set<string>();

  while (toTry.length > 0) {
    const model = toTry.shift()!;
    if (tried.has(model)) continue;
    tried.add(model);

    const url = `https://generativelanguage.googleapis.com/v1beta/${model}:generateContent?key=${apiKey}`;
    try {
      const resp = await withTimeout(
        fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ parts: [{ text: "say ok" }] }],
            generationConfig: { maxOutputTokens: 5, temperature: 0 },
          }),
        }),
        10_000,
      );

      if (resp.ok) {
        const data = await resp.json() as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const reply = data?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (typeof reply === "string" && reply.length > 0) {
          _geminiFlashModel = model;
          _geminiFlashFetchedAt = now;
          console.log(`[llm] gemini model verified: ${model} reply="${reply.trim()}"`);
          return model;
        }
        console.warn(`[llm] gemini model ${model} returned 200 but empty reply — skipping`);
      } else {
        const body = await resp.text();
        if (resp.status === 404) {
          const match = body.match(/use (models\/[\w.-]+)/i);
          if (match && !tried.has(match[1])) {
            console.log(`[llm] gemini 404 for ${model} — API suggests ${match[1]}, trying first`);
            toTry.unshift(match[1]);
          }
        }
        console.warn(`[llm] gemini model ${model} HTTP ${resp.status} — ${body.slice(0, 120)}`);
      }
    } catch (err) {
      console.warn(`[llm] gemini model ${model} test exception: ${err instanceof Error ? err.message : err}`);
    }
  }

  throw new LLMUnavailableError("Gemini: all flash candidates failed test");
}

async function askGemini(prompt: string, options?: { numPredict?: number }): Promise<LLMResult> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new LLMUnavailableError("GEMINI_API_KEY not set");

  const maxTokens = Math.max(options?.numPredict ?? 300, 1024);
  const model = await resolveGeminiFlashModel(apiKey);
  const t0 = Date.now();

  // model is the full "models/..." path; URL is /v1beta/{model}:generateContent
  const url = `https://generativelanguage.googleapis.com/v1beta/${model}:generateContent?key=${apiKey}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: maxTokens, temperature: 0.3 },
        thinkingConfig: { thinkingBudget: 0 },
      }),
    });
  } catch (err) {
    throw new LLMUnavailableError(`Gemini network error: ${err instanceof Error ? err.message : err}`);
  }

  if (response.status === 429) throw new LLMUnavailableError("Gemini rate limit (429)");
  if (!response.ok) {
    // Cached model may have been deprecated — force re-discovery next time
    if (response.status === 404) {
      _geminiFlashModel = null;
      _geminiFlashFetchedAt = 0;
    }
    const snippet = await safeBodySnippet(response);
    throw new LLMUnavailableError(`Gemini HTTP ${response.status}: ${snippet}`);
  }

  const body = await response.json() as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const parts = body?.candidates?.[0]?.content?.parts ?? [];
  const text = parts.map((p: { text?: string }) => p.text ?? "").join("").trim();
  if (!text) throw new LLMUnavailableError("Gemini unexpected response shape");

  return { text, model: `gemini/${model}`, durationMs: Date.now() - t0 };
}

// ---------------------------------------------------------------------------
// Local (Ollama)
// ---------------------------------------------------------------------------

async function askLocal(prompt: string, options?: { numPredict?: number }): Promise<LLMResult> {
  const t0 = Date.now();
  try {
    const text = await askOllama(prompt, options);
    const model = process.env.OLLAMA_MODEL ?? "qwen2.5:3b";
    return { text, model: `local/${model}`, durationMs: Date.now() - t0 };
  } catch (err) {
    if (err instanceof OllamaUnavailableError) throw new LLMUnavailableError(err.message);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Unified entry point
// ---------------------------------------------------------------------------

const PROVIDER_FNS: Record<Provider, (prompt: string, opts?: { numPredict?: number }) => Promise<LLMResult>> = {
  groq:   askGroq,
  gemini: askGemini,
  local:  askLocal,
};

export async function askLLM(
  prompt: string,
  options?: { numPredict?: number },
): Promise<LLMResult> {
  const chain = getProviderChain();
  let lastErr: Error = new LLMUnavailableError("no providers configured");

  for (const provider of chain) {
    const t0 = Date.now();
    try {
      const timeoutMs = provider === "local" ? LOCAL_TIMEOUT_MS : TIMEOUT_MS;
      const result = await withTimeout(PROVIDER_FNS[provider](prompt, options), timeoutMs);
      _lastUsedModel = result.model;
      console.log(`[llm] ${provider} ok model=${result.model} ${Date.now() - t0}ms`);
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Sanitise log — never print key values
      console.warn(`[llm] ${provider} fail ${Date.now() - t0}ms: ${msg.replace(/key[=:\s]\S*/gi, "key=***")}`);
      lastErr = err instanceof Error ? err : new Error(msg);
    }
  }

  throw new LLMUnavailableError(`all providers failed — last: ${lastErr.message}`);
}
