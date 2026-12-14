// Backup schedules: shared between the server (which runs them) and the client (which shows them).
// Times are wall-clock times in the backup time zone (BACKUP_TIMEZONE, Asia/Manila by default).

export const BACKUP_FREQUENCIES = ["hourly", "daily", "weekly", "monthly"] as const;
export type BackupFrequency = (typeof BACKUP_FREQUENCIES)[number];

/** Hour steps an "every N hours" schedule may use: each divides the day evenly, so slots fall at the same hours every day. */
export const BACKUP_HOUR_STEPS = [1, 2, 3, 4, 6, 8, 12] as const;

export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

export interface BackupScheduleRule {
  frequency: BackupFrequency;
  /** "HH:MM" (24-hour). For hourly schedules only the minutes are used. */
  time: string;
  /** Hourly: run every this many hours, counted from midnight. */
  everyHours?: number;
  /** Weekly: 0 = Sunday … 6 = Saturday. */
  weekday?: number;
  /** Monthly: day of the month, 1–28 so that every month has it. */
  monthDay?: number;
}

export interface BackupSchedule extends BackupScheduleRule {
  id: string;
  name: string;
  /** How many backups made by this schedule are kept; older ones are deleted. */
  keep: number;
  enabled: boolean;
  createdAt: string;
  lastRunAt?: string | null;
  lastOk?: boolean | null;
  lastMessage?: string | null;
}

export type BackupKind = "manual" | "scheduled" | "pre-restore" | "uploaded";

export const BACKUP_KIND_LABEL: Record<BackupKind, string> = {
  manual: "Made by hand",
  scheduled: "Scheduled",
  "pre-restore": "Safety copy before a restore",
  uploaded: "Uploaded",
};

/** What the server knows about one stored backup file (kept beside it; the file itself is encrypted). */
export interface BackupInfo {
  id: string;
  kind: BackupKind;
  createdAt: string;
  uploadedAt?: string;
  createdBy?: string | null;
  scheduleId?: string | null;
  scheduleName?: string | null;
  /** Size of the encrypted file in bytes. */
  size: number;
  /** SHA-256 of the encrypted file, to check a downloaded copy. */
  sha256: string;
  dbBytes: number;
  uploads: number;
  uploadsBytes: number;
  /** Newest database migration in the backup: which app version it came from. */
  migration: string | null;
  keyId: string;
  note?: string | null;
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Returns a problem with the rule, or null when it is valid. */
export function scheduleProblem(r: BackupScheduleRule): string | null {
  if (!BACKUP_FREQUENCIES.includes(r.frequency)) return "Pick how often";
  if (!TIME_RE.test(r.time)) return "Time must look like 02:00";
  if (r.frequency === "hourly" && !BACKUP_HOUR_STEPS.includes(r.everyHours as (typeof BACKUP_HOUR_STEPS)[number])) return "Pick every 1, 2, 3, 4, 6, 8 or 12 hours";
  if (r.frequency === "weekly" && !(Number.isInteger(r.weekday) && r.weekday! >= 0 && r.weekday! <= 6)) return "Pick a day of the week";
  if (r.frequency === "monthly" && !(Number.isInteger(r.monthDay) && r.monthDay! >= 1 && r.monthDay! <= 28)) return "Pick a day of the month from 1 to 28";
  return null;
}

export function describeSchedule(r: BackupScheduleRule): string {
  const [h, m] = r.time.split(":");
  switch (r.frequency) {
    case "hourly":
      return r.everyHours === 1 ? `Every hour at :${m}` : `Every ${r.everyHours} hours at :${m} (from midnight)`;
    case "daily":
      return `Every day at ${h}:${m}`;
    case "weekly":
      return `Every ${WEEKDAYS[r.weekday ?? 0]} at ${h}:${m}`;
    case "monthly":
      return `Every month on day ${r.monthDay} at ${h}:${m}`;
  }
}

// ---------- time zone arithmetic without libraries ----------

interface Wall { y: number; mo: number; d: number; h: number; mi: number; wd: number }

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", weekday: "short" });
    fmtCache.set(tz, f);
  }
  return f;
}

const WD: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** The wall-clock reading in a time zone at an instant. */
export function wallClock(at: Date, tz: string): Wall & { s: number } {
  const p: Record<string, string> = {};
  for (const x of fmt(tz).formatToParts(at)) p[x.type] = x.value;
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, s: +p.second, wd: WD[p.weekday] };
}

/** The instant at which a time zone's clock reads the given wall time. */
export function fromWallClock(y: number, mo: number, d: number, h: number, mi: number, tz: string): Date {
  const want = Date.UTC(y, mo - 1, d, h, mi);
  let t = want;
  for (let i = 0; i < 3; i++) {
    const w = wallClock(new Date(t), tz);
    const got = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi);
    if (got === want) break;
    t += want - got;
  }
  return new Date(t);
}

export function isValidTimeZone(tz: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock run times ([hour, minute]) of a schedule on one calendar day. */
function slotsOnDay(r: BackupScheduleRule, day: { mo: number; d: number; wd: number }): [number, number][] {
  const [h, m] = r.time.split(":").map(Number);
  switch (r.frequency) {
    case "hourly": {
      const out: [number, number][] = [];
      for (let x = 0; x < 24; x += r.everyHours || 1) out.push([x, m]);
      return out;
    }
    case "daily":
      return [[h, m]];
    case "weekly":
      return day.wd === r.weekday ? [[h, m]] : [];
    case "monthly":
      return day.d === r.monthDay ? [[h, m]] : [];
  }
}

function slotsAround(r: BackupScheduleRule, now: Date, tz: string, fromDay: number, toDay: number): Date[] {
  const w = wallClock(now, tz);
  const out: Date[] = [];
  for (let k = fromDay; k <= toDay; k++) {
    const day = new Date(Date.UTC(w.y, w.mo - 1, w.d + k));
    const dd = { y: day.getUTCFullYear(), mo: day.getUTCMonth() + 1, d: day.getUTCDate(), wd: day.getUTCDay() };
    for (const [h, mi] of slotsOnDay(r, dd)) out.push(fromWallClock(dd.y, dd.mo, dd.d, h, mi, tz));
  }
  return out;
}

/** The most recent time the schedule should have run, at or before now. */
export function previousRun(r: BackupScheduleRule, now: Date, tz: string): Date | null {
  const past = slotsAround(r, now, tz, -32, 0).filter((t) => t.getTime() <= now.getTime());
  return past.length ? past[past.length - 1] : null;
}

/** The next time the schedule will run, after now. */
export function nextRun(r: BackupScheduleRule, now: Date, tz: string): Date | null {
  return slotsAround(r, now, tz, 0, 32).find((t) => t.getTime() > now.getTime()) ?? null;
}

/**
 * Whether a schedule should run now: a run time has passed since it last ran (or since it was made).
 * After the server was down over a run time, this runs one catch-up backup, not one per missed time.
 */
export function isDue(s: Pick<BackupSchedule, keyof BackupScheduleRule | "enabled" | "createdAt" | "lastRunAt">, now: Date, tz: string): boolean {
  if (!s.enabled) return false;
  const prev = previousRun(s, now, tz);
  if (!prev) return false;
  const since = Math.max(Date.parse(s.createdAt) || 0, s.lastRunAt ? Date.parse(s.lastRunAt) || 0 : 0);
  return prev.getTime() > since;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${u[i]}`;
}
