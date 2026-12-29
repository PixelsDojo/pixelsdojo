import { Router, Request, Response } from "express";

const router = Router();

// Older Companion versions still POST land reports. Accept them so those
// clients do not error, but never store the payload.
router.post("/api/land-report", (_req: Request, res: Response) => {
  res.status(200).json({ ok: true, stored: false });
});

export default router;
