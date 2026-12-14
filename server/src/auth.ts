import { Router, type NextFunction, type Request, type Response } from "express";
import bcrypt from "bcryptjs";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { defaultTabs, ROLES, type Role, type SessionUser, type TabAccess, type TabKey } from "@pmd/shared";
import { prisma, audit } from "./db.ts";
import { decrypt, encrypt, hashToken, newRecoveryCodes, newTotpSecret, normRecovery, verifyTotp } from "./portal/security.ts";

declare module "express-session" {
  interface SessionData {
    userId?: string;
    /** Password accepted, two-step code (or its set-up) still to come. Not signed in until then. */
    pendingUserId?: string;
    pendingAt?: number;
    pendingFails?: number;
  }
}
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: SessionUser;
    }
  }
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export function toSessionUser(u: { id: string; email: string; name: string; role: string; section: string | null; properties: string[]; canApprove: boolean; tabs: unknown }): SessionUser {
  const role = (ROLES as readonly string[]).includes(u.role) ? (u.role as Role) : "Admin/Engineer";
  return { id: u.id, email: u.email, name: u.name, role, section: u.section, properties: u.properties, canApprove: u.canApprove, tabs: { ...defaultTabs(role), ...((u.tabs as TabAccess) || {}) } };
}

/** Loads the signed-in user on every request (so role changes apply immediately). */
export async function loadUser(req: Request, _res: Response, next: NextFunction) {
  try {
    if (req.session.userId) {
      const u = await prisma.user.findUnique({ where: { id: req.session.userId } });
      if (u && u.active) req.user = toSessionUser(u);
      else delete req.session.userId;
    }
    next();
  } catch (e) {
    next(e);
  }
}

export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  if (!req.user) return next(new HttpError(401, "Please sign in"));
  next();
}

export const requireRole = (...roles: Role[]) => (req: Request, _res: Response, next: NextFunction) => {
  if (!req.user) return next(new HttpError(401, "Please sign in"));
  if (!roles.includes(req.user.role)) return next(new HttpError(403, "You do not have access to this"));
  next();
};

export const requireTab = (tab: TabKey, level: 1 | 2 = 1) => (req: Request, _res: Response, next: NextFunction) => {
  if (!req.user) return next(new HttpError(401, "Please sign in"));
  if ((req.user.tabs[tab] ?? 0) < level) return next(new HttpError(403, "You do not have access to this"));
  next();
};

export const staffOnly = (req: Request, _res: Response, next: NextFunction) => {
  if (!req.user) return next(new HttpError(401, "Please sign in"));
  if (req.user.role === "Tenant") return next(new HttpError(403, "Staff only"));
  next();
};

const MAX_FAILS = 5, LOCK_MIN = 15;
/** Compared against when the email is unknown, so a wrong email takes as long as a wrong password. */
const DUMMY_HASH = bcrypt.hashSync("not-a-real-password-" + Math.random(), 12);
const BAD_LOGIN = "Wrong email or password. After 5 wrong tries the account is locked for 15 minutes.";

export const authRouter = Router();

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false });

authRouter.post("/login", loginLimiter, async (req, res, next) => {
  try {
    const { email, password } = z.object({ email: z.string().trim().toLowerCase().email(), password: z.string().min(1) }).parse(req.body);
    const u = await prisma.user.findUnique({ where: { email } });
    // Same answer and same time for an unknown, disabled or locked account, so sign-in never reveals which emails exist.
    const usable = !!u && u.active && !(u.lockedUntil && u.lockedUntil > new Date());
    const ok = await bcrypt.compare(password, usable ? u!.passwordHash : DUMMY_HASH);
    if (!u || !usable) {
      await audit(null, "login.failed", { email, reason: u ? (u.active ? "locked" : "disabled") : "unknown" });
      throw new HttpError(401, BAD_LOGIN);
    }
    if (!ok) {
      const fails = u.failedLogins + 1;
      await prisma.user.update({ where: { id: u.id }, data: { failedLogins: fails >= MAX_FAILS ? 0 : fails, lockedUntil: fails >= MAX_FAILS ? new Date(Date.now() + LOCK_MIN * 60e3) : null } });
      await audit(null, "login.failed", { email, ...(fails >= MAX_FAILS ? { locked: true } : {}) });
      throw new HttpError(401, BAD_LOGIN);
    }
    if (u.mfaEnabled || u.mfaRequired) {
      // Password is right, but the person is not signed in until the code step is done.
      await prisma.user.update({ where: { id: u.id }, data: { failedLogins: 0, lockedUntil: null } });
      return req.session.regenerate((err) => {
        if (err) return next(err);
        Object.assign(req.session, { pendingUserId: u.id, pendingAt: Date.now(), pendingFails: 0 });
        req.session.save((err2) => (err2 ? next(err2) : res.json({ user: null, pending: u.mfaEnabled ? "mfa" : "mfa-setup" })));
      });
    }
    await signIn(req, res, next, u.id);
  } catch (e) {
    next(e);
  }
});

/** Finishes sign-in: a fresh session id (no fixation), then the user is signed in. */
async function signIn(req: Request, res: Response, next: NextFunction, userId: string, extra: object = {}, how = "login") {
  const u = await prisma.user.update({ where: { id: userId }, data: { failedLogins: 0, lockedUntil: null, lastLoginAt: new Date() } });
  req.session.regenerate((err) => {
    if (err) return next(err);
    req.session.userId = u.id;
    req.session.save(async (err2) => {
      if (err2) return next(err2);
      const su = toSessionUser(u);
      await audit(su, how);
      res.json({ user: su, ...extra });
    });
  });
}

// ---------- two-step sign-in (staff) ----------
const PENDING_MS = 10 * 60_000;
const mfaLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false });

/** The user who has given the right password and still owes a code. */
async function pendingUser(req: Request) {
  const id = req.session.pendingUserId;
  if (!id || !req.session.pendingAt || Date.now() - req.session.pendingAt > PENDING_MS) throw new HttpError(401, "Your sign-in timed out. Please sign in again.");
  const u = await prisma.user.findUnique({ where: { id } });
  if (!u || !u.active) throw new HttpError(401, "Please sign in again.");
  return u;
}

/** Counts a wrong code; after 5 the half-finished sign-in is thrown away. */
async function wrongCode(req: Request, u: { id: string; email: string }) {
  const fails = (req.session.pendingFails ?? 0) + 1;
  await audit(null, "login.mfa-failed", { email: u.email });
  if (fails >= 5) {
    delete req.session.pendingUserId;
    throw new HttpError(401, "Too many wrong codes. Please sign in again.");
  }
  req.session.pendingFails = fails;
  throw new HttpError(400, "That code is not right. Check the time on your phone and try again.");
}

const STAFF_ISSUER = "PPC PMD";
const staffOtpauth = (secret: string, email: string) =>
  `otpauth://totp/${encodeURIComponent(STAFF_ISSUER + ":" + email)}?secret=${secret}&issuer=${encodeURIComponent(STAFF_ISSUER)}&algorithm=SHA1&digits=6&period=30`;

/** Second step: a 6-digit authenticator code, or one of the recovery codes. */
authRouter.post("/mfa", mfaLimiter, async (req, res, next) => {
  try {
    const { code } = z.object({ code: z.string().trim().min(6).max(20) }).parse(req.body);
    const u = await pendingUser(req);
    if (!u.mfaEnabled || !u.mfaSecret) throw new HttpError(400, "Set up two-step sign-in first");
    let step: number | null = null, usedRecovery = false;
    if (/^\d{6}$/.test(code)) step = verifyTotp(decrypt(u.mfaSecret), code, u.mfaLastStep);
    else usedRecovery = u.recoveryCodes.includes(hashToken(normRecovery(code)));
    if (step == null && !usedRecovery) return await wrongCode(req, u);
    const left = u.recoveryCodes.filter((x) => x !== hashToken(normRecovery(code)));
    await prisma.user.update({ where: { id: u.id }, data: step != null ? { mfaLastStep: step } : { recoveryCodes: left } });
    await signIn(req, res, next, u.id, usedRecovery ? { recoveryCodesLeft: left.length } : {}, usedRecovery ? "login.recovery-code" : "login");
  } catch (e) {
    next(e);
  }
});

/** Set-up at sign-in, for a user the Department Head requires two-step sign-in from. */
authRouter.post("/mfa/setup", mfaLimiter, async (req, res, next) => {
  try {
    const u = await pendingUser(req);
    if (u.mfaEnabled) throw new HttpError(400, "Two-step sign-in is already set up. Enter the code from your app.");
    const secret = newTotpSecret();
    await prisma.user.update({ where: { id: u.id }, data: { mfaSecret: encrypt(secret), mfaLastStep: null } });
    res.json({ secret, otpauthUrl: staffOtpauth(secret, u.email) });
  } catch (e) {
    next(e);
  }
});

authRouter.post("/mfa/enable", mfaLimiter, async (req, res, next) => {
  try {
    const { code } = z.object({ code: z.string().trim().max(20) }).parse(req.body);
    const u = await pendingUser(req);
    if (u.mfaEnabled || !u.mfaSecret) throw new HttpError(400, "Start the set-up again");
    const step = verifyTotp(decrypt(u.mfaSecret), code, null);
    if (step == null) return await wrongCode(req, u);
    const codes = newRecoveryCodes();
    await prisma.user.update({ where: { id: u.id }, data: { mfaEnabled: true, mfaLastStep: step, recoveryCodes: codes.map((c) => hashToken(normRecovery(c))) } });
    await audit(toSessionUser(u), "mfa.enable");
    await signIn(req, res, next, u.id, { recoveryCodes: codes });
  } catch (e) {
    next(e);
  }
});

authRouter.post("/logout", (req, res) => {
  req.session.destroy(() => {
    res.clearCookie("pmd.sid");
    res.json({ ok: true });
  });
});

authRouter.get("/me", async (req, res, next) => {
  try {
    if (req.user || !req.session.pendingUserId) return res.json({ user: req.user ?? null });
    // Half-way through sign-in (e.g. the page was reloaded at the code step): say which step is next.
    const u = await pendingUser(req).catch(() => null);
    res.json({ user: null, ...(u ? { pending: u.mfaEnabled ? "mfa" : "mfa-setup" } : {}) });
  } catch (e) {
    next(e);
  }
});

authRouter.post("/password", requireAuth, async (req, res, next) => {
  try {
    const { current, next: nw } = z.object({ current: z.string(), next: z.string().min(8, "Use at least 8 characters") }).parse(req.body);
    const u = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id } });
    if (!(await bcrypt.compare(current, u.passwordHash))) throw new HttpError(400, "Current password is wrong");
    await prisma.user.update({ where: { id: u.id }, data: { passwordHash: await bcrypt.hash(nw, 12) } });
    // Sign out every other browser that was signed in as this user; this one stays signed in.
    await prisma.$executeRaw`DELETE FROM "session" WHERE sess->>'userId' = ${u.id} AND sid <> ${req.sessionID}`.catch(() => undefined);
    await audit(req.user!, "password.change");
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});
