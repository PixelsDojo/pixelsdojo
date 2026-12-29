import { Router, Request, Response } from "express";

const router = Router();

// Companion land search is retired. Pixels now has its own in-game land finder.
router.get("/api/lands/search", (_req: Request, res: Response) => {
  res.status(410).json({
    error: "Companion land search has been retired. Use the land finder in Pixels.",
  });
});

export default router;
