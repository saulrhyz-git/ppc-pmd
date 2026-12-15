import express, { type NextFunction, type Request, type Response } from "express";
import session from "express-session";
import connectPg from "connect-pg-simple";
import helmet from "helmet";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { ZodError } from "zod";
import { Prisma } from "@prisma/client";
import { authRouter, HttpError, loadUser } from "./auth.ts";
import { dataRouter } from "./routes/data.ts";
import { concernsRouter } from "./routes/concerns.ts";
import { adminRouter } from "./routes/admin.ts";
import { workOrdersRouter } from "./routes/workorders.ts";
import { assetsRouter } from "./routes/assets.ts";
import { metersRouter } from "./routes/meters.ts";
import { bulkRouter } from "./routes/bulk.ts";
import { requireAuth } from "./auth.ts";
import { prisma } from "./db.ts";
import { PORTAL_PATH } from "@pmd/shared";
import { portalRouter } from "./portal/routes.ts";
import { portalAdminRouter } from "./portal/admin.ts";
import { backupsRouter } from "./backup/routes.ts";
import { currentJob, initBackups, isRestoring, lastResult } from "./backup/engine.ts";

const PORT = Number(process.env.PORT || 3000);
const isProd = process.env.NODE_ENV === "production";
const secret = process.env.SESSION_SECRET;
if (!secret || secret.length < 32) {
  if (isProd) throw new Error("SESSION_SECRET must be set to a random string of at least 32 characters");
  console.warn("SESSION_SECRET is not set; using an insecure development secret.");
}

const app = express();
app.set("trust proxy", process.env.TRUST_PROXY === "1" ? 1 : false);
app.use(helmet({ contentSecurityPolicy: { directives: { "img-src": ["'self'", "data:", "blob:"] } } }));
// Some proxies and firewalls in front of the app only let GET and POST through, which broke saving an edited
// register row (nginx answered the PUT with an HTML error page). The clients therefore send PUT, PATCH and DELETE
// as POST with this header, and the method is restored here before any router sees the request. Only the header
// is read (an HTML form cannot set it), and only POST may be turned into these three methods.
const OVERRIDABLE = new Set(["PUT", "PATCH", "DELETE"]);
app.use("/api", (req, _res, next) => {
  const m = String(req.get("x-http-method-override") || "").toUpperCase();
  if (req.method === "POST" && OVERRIDABLE.has(m)) req.method = m;
  next();
});
// While a restore replaces the database, every API call except the restore's own progress check is turned away.
app.use("/api", (req, res, next) => {
  if (!isRestoring() || req.path === "/health" || req.path === "/backups/status") return next();
  res.status(503).setHeader("Retry-After", "30").json({ error: "The system is being restored from a backup. Try again in a few minutes." });
});
// The public owner / tenant portal has its own sign-in, cookie, body limits and rate limits, and is mounted
// before the staff session so staff cookies and staff routes are never involved in portal requests.
app.use("/api/portal", portalRouter);

const PgStore = connectPg(session);
app.use(
  session({
    name: "pmd.sid",
    store: new PgStore({ conString: process.env.DATABASE_URL, createTableIfMissing: true }),
    secret: secret || "dev-only-insecure-secret-change-me-please",
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: { httpOnly: true, sameSite: "lax", secure: process.env.COOKIE_SECURE === "1", maxAge: 8 * 60 * 60 * 1000 },
  }),
);
// Restore progress. Answered before the user is loaded, because user tables are locked during a restore.
app.get("/api/backups/status", (req, res) => {
  if (!req.session.userId) return res.status(401).json({ error: "Please sign in" });
  res.setHeader("Cache-Control", "no-store").json({ busy: currentJob(), last: lastResult() });
});
app.use(loadUser);
// Large bodies (CSV imports, bulk uploads) only for signed-in staff; anyone else gets a small limit.
const jsonSmall = express.json({ limit: "100kb" }), jsonLarge = express.json({ limit: "12mb" });
app.use((req, res, next) => (req.user ? jsonLarge : jsonSmall)(req, res, next));

app.get("/api/health", (_req, res) => res.json({ ok: true }));
app.use("/api/auth", authRouter);
app.use("/api/concerns", concernsRouter);
app.use("/api/work-orders", workOrdersRouter);
app.use("/api/assets", assetsRouter);
app.use("/api/meters", metersRouter);
app.use("/api/bulk", bulkRouter);
app.use("/api/portal-admin", requireAuth, portalAdminRouter);
app.use("/api/backups", requireAuth, backupsRouter);
app.use("/api", adminRouter);
app.use("/api", requireAuth, dataRouter);
app.use("/api", (_req, _res, next) => next(new HttpError(404, "Not found")));

// Serve the built React app in production.
const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, "../../client/dist");
if (fs.existsSync(dist)) {
  app.use(
    express.static(dist, {
      index: false,
      maxAge: "1h",
      setHeaders(res, file) {
        const name = path.basename(file);
        // The service worker and manifests must be re-checked on every visit, so a deploy reaches installed apps.
        if (name === "sw.js" || name.endsWith(".webmanifest") || name === "offline.html") res.setHeader("Cache-Control", "no-cache");
        if (name.endsWith(".webmanifest")) res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
        // Built files have a content hash in their name, so they never change.
        if (file.includes(path.sep + "assets" + path.sep)) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      },
    }),
  );
  // The portal is a separate page with its own small bundle, so the public never downloads the staff app.
  // The pages themselves are never cached, so a new version is picked up straight away.
  app.get([PORTAL_PATH, PORTAL_PATH + "/*"], (_req, res) => res.setHeader("Cache-Control", "no-cache").sendFile(path.join(dist, "portal.html")));
  app.get("*", (_req, res) => res.setHeader("Cache-Control", "no-cache").sendFile(path.join(dist, "index.html")));
}

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof ZodError) return res.status(400).json({ error: err.issues.map((i) => (i.path.length ? i.path.join(".") + ": " : "") + i.message).join("; ") });
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return res.status(409).json({ error: "That name is already in use" });
  if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "LIMIT_FILE_SIZE") return res.status(400).json({ error: "Files can be at most 20 MB" });
  if (err instanceof Error && err.name === "MulterError") return res.status(400).json({ error: "Attach at most 5 files, each a photo, PDF or text file" });
  // Malformed or oversized request bodies: say so without echoing the parser's details.
  const status = err && typeof err === "object" && "status" in err ? Number((err as { status: unknown }).status) : 0;
  if (status >= 400 && status < 500) return res.status(status).json({ error: status === 413 ? "That upload is too large" : "The request could not be read" });
  console.error(err);
  res.status(500).json({ error: "Something went wrong" });
});

await initBackups();
app.listen(PORT, () => console.log(`PMD server listening on http://localhost:${PORT}`));

// The seeded demo accounts (…@example.com) share one well-known password. Warn loudly if any can still sign in on a live server.
if (isProd) {
  prisma.user
    .count({ where: { active: true, email: { endsWith: "@example.com" } } })
    .then((n) => n && console.warn(`SECURITY WARNING: ${n} demo account(s) ending in @example.com are still active. Disable or delete them in Settings > Users.`))
    .catch(() => undefined);
  if (process.env.COOKIE_SECURE !== "1") console.warn("SECURITY WARNING: COOKIE_SECURE is not 1. Serve the app over HTTPS and set COOKIE_SECURE=1.");
}
