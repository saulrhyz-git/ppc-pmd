// Backup & Restore API. Department Head only. Every action that changes or reveals data also needs the
// person's password again (valid for 10 minutes), and a restore needs it once more plus a typed confirmation.
import { Router, type NextFunction, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import multer from "multer";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { BACKUP_FREQUENCIES } from "@pmd/shared";
import { prisma, audit } from "../db.ts";
import { HttpError, requireRole } from "../auth.ts";
import {
  activity, BACKUP_DIR, BACKUP_TZ, BackupError, backupPath, createSchedule, currentJob, deleteBackup, deleteSchedule, getBackup,
  lastResult, listBackups, MAX_UPLOAD_BYTES, readActivity, schedulesWithNext, setupStatus, startBackup, startImport, startRestore,
  TMP, updateSchedule,
} from "./engine.ts";

declare module "express-session" {
  interface SessionData {
    backupUnlockUntil?: number;
  }
}

const UNLOCK_MS = 10 * 60 * 1000;
export const RESTORE_WORD = "RESTORE";

export const backupsRouter = Router();
backupsRouter.use(requireRole("Department Head"));
backupsRouter.use((_req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) =>
  fn(req, res).catch((e) => next(e instanceof BackupError ? new HttpError(e.status, e.message) : e));

const unlocked = (req: Request) => (req.session.backupUnlockUntil ?? 0) > Date.now();

/** Sensitive actions need the password to have been entered in the last 10 minutes. */
function requireUnlock(req: Request, _res: Response, next: NextFunction) {
  if (!unlocked(req)) return next(new HttpError(403, "Enter your password to manage backups"));
  next();
}

async function passwordOk(req: Request, password: string): Promise<boolean> {
  const u = await prisma.user.findUnique({ where: { id: req.user!.id } });
  return !!u && u.active && (await bcrypt.compare(password, u.passwordHash));
}

const passwordLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false, message: { error: "Too many password attempts. Wait 15 minutes." } });

/** Everything the screen shows. */
backupsRouter.get("/", wrap(async (req, res) => {
  const [setup, backups, schedules, log] = await Promise.all([setupStatus(), listBackups(), schedulesWithNext(), readActivity(40)]);
  let freeBytes: number | null = null;
  try {
    const s = await fsp.statfs(BACKUP_DIR);
    freeBytes = s.bavail * s.bsize;
  } catch {
    /* not available on every platform */
  }
  res.json({
    setup: { ok: setup.ok, problems: setup.problems, keyId: setup.keyId, tools: setup.tools, serverVersion: setup.serverVersion },
    timezone: BACKUP_TZ, dir: BACKUP_DIR, freeBytes, maxUploadBytes: MAX_UPLOAD_BYTES,
    busy: currentJob(), last: lastResult(),
    unlockedUntil: unlocked(req) ? new Date(req.session.backupUnlockUntil!).toISOString() : null,
    backups, schedules, activity: log,
  });
}));

backupsRouter.post("/unlock", passwordLimiter, wrap(async (req, res) => {
  const { password } = z.object({ password: z.string().min(1).max(200) }).parse(req.body);
  if (!(await passwordOk(req, password))) {
    await audit(req.user!, "backup.unlock.failed");
    await activity({ action: "unlock.failed", by: req.user!.name });
    throw new HttpError(401, "Wrong password");
  }
  req.session.backupUnlockUntil = Date.now() + UNLOCK_MS;
  res.json({ unlockedUntil: new Date(req.session.backupUnlockUntil).toISOString() });
}));

backupsRouter.post("/lock", (req, res) => {
  delete req.session.backupUnlockUntil;
  res.json({ ok: true });
});

backupsRouter.post("/", requireUnlock, wrap(async (req, res) => {
  const { note } = z.object({ note: z.string().trim().max(200).optional() }).parse(req.body ?? {});
  await startBackup(req.user!.name, note || undefined);
  await audit(req.user!, "backup.create");
  res.status(202).json({ started: true });
}));

const upload = multer({
  storage: multer.diskStorage({ destination: TMP, filename: (_r, _f, cb) => cb(null, "upload-" + crypto.randomUUID()) }),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1, fields: 2, parts: 3 },
});

backupsRouter.post("/upload", requireUnlock, (req, res, next) => {
  upload.single("file")(req, res, (err: unknown) => {
    if (err && typeof err === "object" && (err as { code?: string }).code === "LIMIT_FILE_SIZE") return next(new HttpError(400, `The file is larger than the ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB limit (BACKUP_MAX_UPLOAD_MB)`));
    if (err) return next(err);
    const f = req.file;
    if (!f) return next(new HttpError(400, "Choose a backup file"));
    wrap(async () => {
      await startImport(f.path, req.user!.name, path.basename(f.originalname || "backup"));
      await audit(req.user!, "backup.upload", { file: f.originalname, size: f.size });
      res.status(202).json({ started: true });
    })(req, res, next);
  });
});

backupsRouter.get("/:id/download", requireUnlock, wrap(async (req, res) => {
  const b = await getBackup(req.params.id);
  const file = backupPath(b.id);
  const st = await fsp.stat(file);
  await audit(req.user!, "backup.download", { id: b.id });
  await activity({ action: "backup.download", by: req.user!.name, id: b.id, ip: req.ip });
  res.setHeader("Content-Type", "application/octet-stream");
  res.setHeader("Content-Length", String(st.size));
  res.setHeader("Content-Disposition", `attachment; filename="${b.id}.pmdbak"`);
  fs.createReadStream(file).on("error", () => res.destroy()).pipe(res);
}));

backupsRouter.delete("/:id", requireUnlock, wrap(async (req, res) => {
  await deleteBackup(req.params.id, req.user!.name);
  await audit(req.user!, "backup.delete", { id: req.params.id });
  res.json({ ok: true });
}));

backupsRouter.post("/:id/restore", passwordLimiter, requireUnlock, wrap(async (req, res) => {
  const b = z.object({ password: z.string().min(1).max(200), confirm: z.string() }).parse(req.body);
  if (b.confirm.trim() !== RESTORE_WORD) throw new HttpError(400, `Type ${RESTORE_WORD} to confirm`);
  if (!(await passwordOk(req, b.password))) {
    await audit(req.user!, "backup.restore.failed", { id: req.params.id, reason: "wrong password" });
    await activity({ action: "restore.refused", by: req.user!.name, id: req.params.id, reason: "wrong password" });
    throw new HttpError(401, "Wrong password");
  }
  await getBackup(req.params.id);
  await audit(req.user!, "backup.restore.start", { id: req.params.id });
  await startRestore(req.params.id, { id: req.user!.id, name: req.user!.name }, req.sessionID);
  res.status(202).json({ started: true });
}));

// ---------- schedules ----------

const scheduleBody = z.object({
  name: z.string().trim().min(1).max(80),
  frequency: z.enum(BACKUP_FREQUENCIES),
  time: z.string().regex(/^\d{2}:\d{2}$/),
  everyHours: z.number().int().optional(),
  weekday: z.number().int().optional(),
  monthDay: z.number().int().optional(),
  keep: z.number().int(),
  enabled: z.boolean(),
});

backupsRouter.post("/schedules", requireUnlock, wrap(async (req, res) => {
  const s = await createSchedule(scheduleBody.parse(req.body), req.user!.name);
  await audit(req.user!, "backup.schedule.create", { id: s.id, name: s.name });
  res.status(201).json(s);
}));

backupsRouter.put("/schedules/:sid", requireUnlock, wrap(async (req, res) => {
  const s = await updateSchedule(req.params.sid, scheduleBody.parse(req.body), req.user!.name);
  await audit(req.user!, "backup.schedule.update", { id: s.id, name: s.name, enabled: s.enabled });
  res.json(s);
}));

backupsRouter.delete("/schedules/:sid", requireUnlock, wrap(async (req, res) => {
  await deleteSchedule(req.params.sid, req.user!.name);
  await audit(req.user!, "backup.schedule.delete", { id: req.params.sid });
  res.json({ ok: true });
}));
