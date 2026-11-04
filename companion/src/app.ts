import express, { Application, Router, Request, Response, NextFunction } from "express";
import cors from "cors";
import router from "./routes";

// Origins allowed to call this API.
const ALLOWED_ORIGINS = new Set([
  "https://play.pixels.xyz",       // game page — companion content-script requests arrive here
  "https://www.pixelsdojo.xyz",
  "https://pixelsdojo.xyz",
  // localhost for local development
  "http://localhost:3000",
  "http://localhost:3001",
]);

/**
 * The whole companion backend as one Express Router.
 *
 * The pixelsdojo.xyz site mounts this at /api/companion ABOVE its own
 * middleware (maintenance page, helmet, xss-clean, rate limiters, sessions,
 * analytics), so none of those touch companion traffic. The router therefore
 * brings its own CORS rules and its own JSON body parser.
 */
export function createCompanionRouter(): Router {
  const companion = Router();

  companion.use(cors({
    origin: (origin, callback) => {
      // No origin = same-origin request or curl — allow.
      if (!origin) return callback(null, true);
      // Any chrome-extension:// origin is allowed (unpacked installs get different IDs per machine).
      if (origin.startsWith("chrome-extension://")) return callback(null, true);
      if (ALLOWED_ORIGINS.has(origin)) return callback(null, true);
      callback(new Error(`CORS: origin not allowed: ${origin}`));
    },
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
  }));

  companion.use(express.json());

  // Mount all routes
  companion.use("/", router);

  // Companion errors are answered here as JSON, so they never fall through to
  // the site's HTML error page.
  companion.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    const message = err instanceof Error ? err.message : String(err);
    if (message.startsWith("CORS:")) {
      res.status(403).json({ error: message });
      return;
    }
    const status = (err as { status?: number; statusCode?: number } | null)?.status
      ?? (err as { statusCode?: number } | null)?.statusCode
      ?? 500;
    if (status >= 500) console.error("[companion] request error:", err);
    res.status(status).json({ error: status >= 500 ? "Internal Server Error" : message });
  });

  return companion;
}

/**
 * Stand-alone app (old content-hq layout, local development only).
 */
export function createApp(): Application {
  const app = express();

  // Trust Railway's reverse proxy so req.ip returns the real client IP
  app.set("trust proxy", 1);

  app.use("/", createCompanionRouter());

  return app;
}
