// ---------------------------------------------------------------------------
// Crash guards for companion background work.
//
// The companion now runs inside the pixelsdojo.xyz site process. The site's
// server.js turns any uncaught exception into process.exit(1), so a single
// error in a companion timer would restart the whole website.
//
// Every companion timer callback and start-up job goes through guardJob():
//   • a synchronous throw is caught and logged
//   • a rejected promise is caught and logged
//   • nothing is re-thrown, nothing calls process.exit
// All logs use the "[companion]" prefix so they are easy to find in Railway.
// ---------------------------------------------------------------------------

function describe(err: unknown): string {
  if (err instanceof Error) return err.stack || err.message;
  try { return String(err); } catch { return "(unprintable error)"; }
}

export function logJobError(name: string, err: unknown): void {
  try {
    console.error("[companion] job '" + name + "' failed (site keeps running): " + describe(err));
  } catch {
    // Logging must never throw either.
  }
}

/**
 * Run fn now, swallowing (and logging) any sync throw or async rejection.
 * Never throws. Returns a promise that always resolves.
 */
export function runGuarded(name: string, fn: () => unknown): Promise<void> {
  try {
    const out = fn();
    if (out && typeof (out as Promise<unknown>).then === "function") {
      return (out as Promise<unknown>).then(
        () => undefined,
        (err: unknown) => { logJobError(name, err); },
      );
    }
  } catch (err) {
    logJobError(name, err);
  }
  return Promise.resolve();
}

/**
 * Wrap fn so it can be handed to setTimeout / setInterval safely.
 */
export function guardJob(name: string, fn: () => unknown): () => void {
  return () => { void runGuarded(name, fn); };
}
