import crypto from "crypto";
import type { Request } from "express";

// ---------------------------------------------------------------------------
// The ?key=<DEBUG_KEY> check shared by every debug page.
//
// Hardening against the usual ways a perfectly good key fails to match:
//  - the value saved in Railway often carries a trailing space/newline from
//    copy-and-paste, or is wrapped in quotes: both are removed from the
//    configured key AND from the key in the address;
//  - the key is read from the environment on every request (never cached);
//  - the comparison is constant-time.
// The key itself — or its length — is never logged, echoed or put in a page.
// ---------------------------------------------------------------------------

function clean(v: string): string {
  let s = v.trim();
  if (s.length >= 2) {
    const a = s[0];
    const b = s[s.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'")) s = s.slice(1, -1).trim();
  }
  return s;
}

export function configuredDebugKey(): string {
  return clean(process.env.DEBUG_KEY ?? "");
}

function suppliedDebugKey(req: Request): string | null {
  const k = (req.query as Record<string, unknown>).key;
  return typeof k === "string" ? clean(k) : null;     // a repeated ?key=a&key=b is not a key
}

export type DebugKeyState = "ok" | "unset" | "missing" | "wrong";

function sameSecret(a: string, b: string): boolean {
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function debugKeyState(req: Request): DebugKeyState {
  const expected = configuredDebugKey();
  if (!expected) return "unset";
  const given = suppliedDebugKey(req);
  if (given === null || given === "") return Object.prototype.hasOwnProperty.call(req.query, "key") ? "wrong" : "missing";
  return sameSecret(given, expected) ? "ok" : "wrong";
}

export function debugKeyMatches(req: Request): boolean {
  return debugKeyState(req) === "ok";
}

// Says what is wrong without revealing anything about the key.
export function debugKeyMessage(state: DebugKeyState): string {
  if (state === "unset")   return "DEBUG_KEY is not set on this server — set it in Railway and redeploy";
  if (state === "missing") return "Add ?key=<your DEBUG_KEY> to the address";
  return "That key does not match DEBUG_KEY";
}
