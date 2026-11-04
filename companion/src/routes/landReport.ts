import { Router, Request, Response } from "express";
import { upsertLandReport } from "../db/database";

const router = Router();

router.post("/api/land-report", (req: Request, res: Response) => {
  const { landId, observedAt, permissions, industries, soilTiers } = req.body as {
    landId?:      unknown;
    observedAt?:  unknown;
    permissions?: unknown;
    industries?:  unknown;
    soilTiers?:   unknown;
  };

  if (typeof landId !== "string" || !landId) {
    res.status(400).json({ error: "landId (string) is required" });
    return;
  }
  if (typeof observedAt !== "number" || !Number.isFinite(observedAt)) {
    res.status(400).json({ error: "observedAt (number) is required" });
    return;
  }

  upsertLandReport({ landId, observedAt, permissions, industries, soilTiers });

  // Log soil tier totals when present so production logs confirm capture.
  const tierTotal = soilTiers && typeof soilTiers === "object"
    ? Object.values(soilTiers as Record<string, number>).reduce((s, n) => s + n, 0)
    : null;
  console.log(`[land-report] upserted land_id=${landId} observed_at=${observedAt}${tierTotal !== null ? ` soil=${tierTotal}` : ""}`);
  res.json({ ok: true });
});

export default router;
