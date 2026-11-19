import { Router, Request, Response } from "express";
import { loadProviders, providerKey, hostOf } from "../services/llmProviders";
import { getProbeStatus, runProbe, FAST_MAX_MS, STRONG_MAX_MS } from "../services/llmProbe";
import { getBreakers } from "../services/llm";
import { websiteAskStats } from "./websiteAsk";
import { aliasStats } from "../services/aliases";
import { crawlerEnabled } from "../services/crawler";
import { debugKeyState, debugKeyMessage } from "../services/debugAuth";

const router = Router();

// ---------------------------------------------------------------------------
// Which language models are in use, and what each one showed in its tests.
// Protected by ?key= (DEBUG_KEY env var — closed when it is not set).
// Shows model names, pass/fail, times and error classes. Never keys, URLs with
// keys, or text returned by a provider.
// ---------------------------------------------------------------------------

function allowed(req: Request, res: Response): boolean {
  const state = debugKeyState(req);
  if (state === "ok") return true;
  res.status(403).json({ error: debugKeyMessage(state) });
  return false;
}

function esc(v: unknown): string {
  return String(v == null ? "" : v)
    .split("&").join("&amp;").split("<").join("&lt;").split(">").join("&gt;").split('"').join("&quot;").split("'").join("&#39;");
}

function iso(ms: number): string { return ms ? new Date(ms).toISOString() : "never"; }

function snapshot() {
  const st = getProbeStatus();
  const configured = loadProviders().map((p) => ({ name: p.name, host: hostOf(p), keyEnv: p.keyEnv, keySet: !!providerKey(p) }));
  return {
    checkedAt: new Date().toISOString(),
    probe: { running: st.running, lastStarted: iso(st.startedAt), lastFinished: iso(st.finishedAt), fastLimitMs: FAST_MAX_MS(), strongLimitMs: STRONG_MAX_MS() },
    providers: configured,
    tiers: { fast: st.fast, strong: st.strong },
    results: st.providers,
    breakers: getBreakers(),
    websiteAsk: websiteAskStats(),
    aliases: aliasStats(),
    landCrawler: crawlerEnabled() ? "on" : "off (set COMPANION_CRAWLER=true to turn on)",
  };
}

router.get("/api/debug/llm-health", (req: Request, res: Response) => {
  if (!allowed(req, res)) return;
  if (req.query.reprobe === "1") void runProbe();
  res.set("Cache-Control", "no-store");
  res.json(snapshot());
});

router.get("/api/debug/llm", (req: Request, res: Response) => {
  if (!allowed(req, res)) return;
  if (req.query.reprobe === "1") void runProbe();
  const s = snapshot();
  const rows = s.results.flatMap((p) => p.results.map((r) =>
    "<tr><td>" + esc(r.provider) + "</td><td>" + esc(r.model) + (r.carried ? " <small>(from an earlier probe)</small>" : "") + "</td>" +
    "<td>" + (r.easyOk ? "passed" : "failed") + " · " + r.easyMs + " ms</td>" +
    "<td>" + (r.easyOk ? (r.hardTested ? (r.hardFull ? "6/6" : r.hardScore + "/6") + " · " + r.hardMs + " ms" : "not tested yet") : "–") + "</td>" +
    "<td>" + (r.fast ? "fast " : "") + (r.strong ? "strong" : "") + "</td>" +
    "<td>" + esc(r.error || "") + (r.detail ? " — " + esc(r.detail) : "") + "</td></tr>"));
  const provRows = s.providers.map((p) => {
    const r = s.results.find((x) => x.name === p.name);
    const problem = r ? [r.error ? r.error : "", r.detail ? esc(r.detail) : "", r.note ? esc(r.note) : "",
      r.retryAt ? "retrying at " + esc(iso(r.retryAt)) : ""].filter(Boolean).map((x) => (x === r.error ? esc(x) : x)).join(" — ") : "";
    return "<tr><td>" + esc(p.name) + "</td><td>" + esc(p.host) + "</td><td>" + esc(p.keyEnv) + "</td><td>" + (p.keySet ? "key set" : "no key") + "</td>" +
      "<td>" + (r ? r.listed + " listed, " + r.tested + " tested, " + r.calls + " calls" : "–") + "</td><td>" + problem + "</td></tr>";
  });
  const tier = (list: Array<{ provider: string; model: string; ms: number }>) =>
    list.length ? list.map((e) => esc(e.provider + "/" + e.model) + " (" + e.ms + " ms)").join("<br>") : "none yet";
  const html =
    "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Pixin language models</title>" +
    "<style>body{font-family:system-ui,sans-serif;margin:1.5rem;background:#0a0a15;color:#ddd}h1,h2{color:#a9fe75}table{border-collapse:collapse;margin:0.5rem 0 1.5rem}" +
    "td,th{border:1px solid #333;padding:0.35rem 0.7rem;text-align:left;font-size:0.85rem}th{background:#16213e}</style></head><body>" +
    "<h1>Pixin language models</h1>" +
    "<p>Probe: " + (s.probe.running ? "running now" : "idle") + " · last finished " + esc(s.probe.lastFinished) + " · limits: fast ≤ " + s.probe.fastLimitMs + " ms, strong ≤ " + s.probe.strongLimitMs + " ms · " +
    "add <code>&amp;reprobe=1</code> to the address to run the probe again</p>" +
    "<h2>In use</h2><table><tr><th>Fast tier</th><th>Strong tier</th></tr><tr><td>" + tier(s.tiers.fast) + "</td><td>" + tier(s.tiers.strong) + "</td></tr></table>" +
    "<h2>Providers</h2><table><tr><th>Name</th><th>Host</th><th>Key variable</th><th>Key</th><th>Models</th><th>Problem</th></tr>" + provRows.join("") + "</table>" +
    "<h2>Every model tested</h2><table><tr><th>Provider</th><th>Model</th><th>Easy test</th><th>Hard test</th><th>Tier</th><th>Why not</th></tr>" +
    (rows.join("") || "<tr><td colspan=\"6\">nothing tested yet</td></tr>") + "</table>" +
    "<h2>Paused right now</h2><p>" + (s.breakers.length ? s.breakers.map((b) => esc(b.key) + " (" + esc(b.why) + ", " + b.secondsLeft + " s)").join("<br>") : "nothing") + "</p>" +
    "<h2>Website chat</h2><p>" + Object.entries(s.websiteAsk).filter(([, v]) => typeof v === "number").map(([k, v]) => esc(k) + ": " + v).join(" · ") + "</p>" +
    "<h3>Why it fell back</h3><p>" + (Object.entries((s.websiteAsk.fallbackReasons ?? {}) as Record<string, number>).map(([k, v]) => esc(k) + ": " + v).join("<br>") || "no fallbacks yet") + "</p>" +
    "<p>" + (((s.websiteAsk.recentFallbacks ?? []) as Array<{ at: string; reason: string; q: string }>).map((f) => esc(f.at) + " — " + esc(f.reason) + " — " + esc(f.q)).join("<br>")) + "</p>" +
    "<p>Player-word aliases: " + s.aliases.curated + " yours + " + s.aliases.generated + " generated · Land crawler: " + esc(s.landCrawler) + "</p>" +
    "</body></html>";
  res.set("Cache-Control", "no-store");
  res.type("html").send(html);
});

export default router;
