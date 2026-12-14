// Backups of the whole system (database + uploaded files), restores, and the in-process scheduler.
//
// Everything lives under BACKUP_DIR, which only the app's user can read:
//   files/<id>.pmdbak   encrypted backups          files/<id>.json   what each one holds (for the list)
//   schedules.json      backup schedules           activity.log      one JSON line per backup, download, restore …
//   tmp/                scratch space, emptied at start-up
// Schedules and the activity log are kept outside the database on purpose: a restore must not undo them.
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  BACKUP_KIND_LABEL, isDue, isValidTimeZone, nextRun, scheduleProblem,
  type BackupInfo, type BackupKind, type BackupSchedule, type BackupScheduleRule,
} from "@pmd/shared";
import { prisma } from "../db.ts";
import { UPLOAD_DIR } from "../routes/concerns.ts";
import { BackupFormatError, backupKey, inside, keyIdOf, readBackup, readHeader, sha256File, UPLOAD_NAME_RE, writeBackup, type SourceEntry } from "./format.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(here, "../..");
const MIGRATIONS_DIR = path.join(SERVER_DIR, "prisma/migrations");

export const BACKUP_DIR = path.resolve(process.env.BACKUP_DIR || (process.env.NODE_ENV === "production" ? "/var/lib/pmd/backups" : "backups"));
export const BACKUP_TZ = process.env.BACKUP_TIMEZONE && isValidTimeZone(process.env.BACKUP_TIMEZONE) ? process.env.BACKUP_TIMEZONE : "Asia/Manila";
export const MAX_UPLOAD_BYTES = Math.max(1, Number(process.env.BACKUP_MAX_UPLOAD_MB) || 4096) * 1024 * 1024;
const FILES = path.join(BACKUP_DIR, "files");
export const TMP = path.join(BACKUP_DIR, "tmp");
const SCHEDULES = path.join(BACKUP_DIR, "schedules.json");
const ACTIVITY = path.join(BACKUP_DIR, "activity.log");
/** Safety copies made before a restore: keep this many, newest first. */
const KEEP_PRE_RESTORE = 5;

export const ID_RE = /^pmd-\d{8}-\d{6}-(manual|scheduled|pre-restore|uploaded)-[0-9a-f]{8}$/;

export class BackupError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

// ---------- state ----------

export interface Busy { op: "backup" | "restore" | "upload"; startedAt: string; by: string; step: string }
export interface LastResult { op: string; ok: boolean; message: string; at: string }

let busy: Busy | null = null;
let last: LastResult | null = null;
let restoring = false;

/** True while a restore is replacing the database: every other request is turned away. */
export const isRestoring = () => restoring;
export const currentJob = () => busy;
export const lastResult = () => last;

function step(s: string) {
  if (busy) busy.step = s;
}

/** Runs one backup job at a time, in the background. Throws 409 straight away if another is running. */
function startJob(op: Busy["op"], by: string, fn: () => Promise<string>, onDone?: () => void): void {
  if (busy) throw new BackupError(409, `A ${busy.op} is already running. Wait for it to finish.`);
  busy = { op, startedAt: new Date().toISOString(), by, step: "Starting" };
  fn()
    .then((message) => { last = { op, ok: true, message, at: new Date().toISOString() }; })
    .catch((e) => {
      const message = e instanceof BackupError || e instanceof BackupFormatError ? e.message : "Failed: " + (e instanceof Error ? e.message : String(e));
      if (!(e instanceof BackupError || e instanceof BackupFormatError)) console.error(`[backup] ${op} failed`, e);
      last = { op, ok: false, message, at: new Date().toISOString() };
      void activity({ action: `${op}.failed`, by, message });
    })
    .finally(() => {
      busy = null;
      restoring = false;
      onDone?.();
    });
}

// ---------- activity log (survives restores) ----------

export async function activity(e: Record<string, unknown>) {
  const line = JSON.stringify({ at: new Date().toISOString(), ...e }) + "\n";
  await fsp.appendFile(ACTIVITY, line, { mode: 0o600 }).catch((err) => console.error("[backup] cannot write activity log", err));
}

export async function readActivity(limit = 50): Promise<Record<string, unknown>[]> {
  try {
    const fh = await fsp.open(ACTIVITY, "r");
    try {
      const { size } = await fh.stat();
      const len = Math.min(size, 256 * 1024);
      const b = Buffer.alloc(len);
      await fh.read(b, 0, len, size - len);
      const lines = b.toString("utf8").split("\n").filter(Boolean);
      if (len < size) lines.shift();
      return lines.slice(-limit).reverse().flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
    } finally {
      await fh.close();
    }
  } catch {
    return [];
  }
}

// ---------- set-up checks ----------

function pgBin(name: string) {
  return process.env.PG_BIN_DIR ? path.join(process.env.PG_BIN_DIR, name) : name;
}

/** libpq settings from DATABASE_URL, passed in the environment so the password never shows in a process list. */
function pgEnv(): NodeJS.ProcessEnv {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new BackupError(500, "DATABASE_URL is not set");
  const u = new URL(raw);
  const schema = u.searchParams.get("schema");
  if (schema && schema !== "public") throw new BackupError(500, `Backups support the "public" schema only (DATABASE_URL uses "${schema}")`);
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, LANG: "C.UTF-8", PGCONNECT_TIMEOUT: "15", PGAPPNAME: "pmd-backup" };
  const host = u.hostname.replace(/^\[|\]$/g, "") || u.searchParams.get("host") || "";
  if (host) env.PGHOST = decodeURIComponent(host);
  if (u.port) env.PGPORT = u.port;
  if (u.username) env.PGUSER = decodeURIComponent(u.username);
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
  env.PGDATABASE = decodeURIComponent(u.pathname.replace(/^\//, ""));
  const ssl = u.searchParams.get("sslmode");
  if (ssl) env.PGSSLMODE = ssl;
  return env;
}

interface Run { code: number | null; stdout: string; stderr: string }

/** Runs a program without a shell. Output is capped so a chatty failure cannot fill memory. */
function run(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env: opts.env ?? pgEnv(), cwd: opts.cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const cap = (s: string, d: Buffer) => (s.length < 64 * 1024 ? s + d.toString("utf8") : s);
    p.stdout!.on("data", (d) => (stdout = cap(stdout, d)));
    p.stderr!.on("data", (d) => (stderr = cap(stderr, d)));
    p.on("error", (e) => reject((e as NodeJS.ErrnoException).code === "ENOENT" ? new BackupError(500, `${path.basename(cmd)} was not found on the server. Install the PostgreSQL client tools, or set PG_BIN_DIR.`) : e));
    p.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** Keeps only the useful part of a tool's error output, without connection details. */
const tidy = (s: string) => s.split("\n").filter((l) => l.trim() && !/password|PGPASSWORD/i.test(l)).slice(-6).join("\n").slice(0, 800);

export interface SetupStatus { ok: boolean; problems: string[]; keyId: string | null; tools: Record<string, string>; serverVersion: string | null }
let setupCache: { at: number; v: SetupStatus } | null = null;

export async function setupStatus(fresh = false): Promise<SetupStatus> {
  if (!fresh && setupCache && Date.now() - setupCache.at < 5 * 60e3) return setupCache.v;
  const problems: string[] = initError ? [initError] : [];
  const key = backupKey();
  if (!key) problems.push("BACKUP_KEY is not set (or is shorter than 32 characters) in the server's .env file. Backups are encrypted with it.");
  const tools: Record<string, string> = {};
  const majors: Record<string, number> = {};
  for (const t of ["pg_dump", "pg_restore", "psql"]) {
    try {
      const r = await run(pgBin(t), ["--version"], { env: { PATH: process.env.PATH } });
      tools[t] = r.stdout.trim();
      majors[t] = Number(/(\d+)(?:\.\d+)?/.exec(r.stdout)?.[1] || 0);
    } catch (e) {
      problems.push(e instanceof Error ? e.message : `${t} is missing`);
    }
  }
  let serverVersion: string | null = null;
  try {
    const [row] = await prisma.$queryRawUnsafe<{ v: string; n: number }[]>("SELECT current_setting('server_version') AS v, current_setting('server_version_num')::int AS n");
    serverVersion = row.v;
    const major = Math.floor(row.n / 10000);
    for (const [t, m] of Object.entries(majors)) if (m && m < major) problems.push(`${t} is version ${m} but the database is version ${major}. Install the PostgreSQL ${major} client tools.`);
  } catch {
    problems.push("Cannot read the database version");
  }
  try {
    pgEnv();
  } catch (e) {
    problems.push((e as Error).message);
  }
  const v = { ok: problems.length === 0, problems, keyId: key ? keyIdOf(key).toString("hex") : null, tools, serverVersion };
  setupCache = { at: Date.now(), v };
  return v;
}

async function requireSetup(): Promise<Buffer> {
  const s = await setupStatus(true);
  if (!s.ok) throw new BackupError(503, "Backups are not set up: " + s.problems.join(" "));
  return backupKey()!;
}

// ---------- start-up ----------

let initError: string | null = null;

/** Prepares the backup folder and starts the scheduler. A problem here disables backups but never stops the app. */
export async function initBackups() {
  try {
    await init();
  } catch (e) {
    initError = `The backup folder ${BACKUP_DIR} cannot be used: ${(e as Error).message}`;
    console.error("[backup] " + initError);
  }
}

async function init() {
  const bad = (inner: string, outer: string) => inner === outer || inner.startsWith(outer + path.sep);
  if (bad(BACKUP_DIR, UPLOAD_DIR) || bad(UPLOAD_DIR, BACKUP_DIR)) throw new Error("BACKUP_DIR and UPLOAD_DIR must be separate folders");
  if (bad(BACKUP_DIR, path.resolve(SERVER_DIR, "../client"))) throw new Error("BACKUP_DIR must not be inside the web app folder");
  for (const d of [BACKUP_DIR, FILES, TMP]) {
    await fsp.mkdir(d, { recursive: true, mode: 0o700 });
    await fsp.chmod(d, 0o700);
  }
  // Leftovers from a job that was cut off (e.g. the server restarted mid-backup).
  for (const n of await fsp.readdir(TMP)) await fsp.rm(path.join(TMP, n), { recursive: true, force: true });
  for (const n of await fsp.readdir(FILES)) if (n.endsWith(".part")) await fsp.rm(path.join(FILES, n), { force: true });
  startScheduler();
}

// ---------- listing ----------

function newId(kind: BackupKind, at = new Date()) {
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${at.getUTCFullYear()}${p(at.getUTCMonth() + 1)}${p(at.getUTCDate())}-${p(at.getUTCHours())}${p(at.getUTCMinutes())}${p(at.getUTCSeconds())}`;
  return `pmd-${stamp}-${kind}-${crypto.randomBytes(4).toString("hex")}`;
}

export function backupPath(id: string) {
  if (!ID_RE.test(id)) throw new BackupError(404, "Backup not found");
  return path.join(FILES, id + ".pmdbak");
}

export async function listBackups(): Promise<BackupInfo[]> {
  const out: BackupInfo[] = [];
  for (const n of await fsp.readdir(FILES)) {
    if (!n.endsWith(".json") || !ID_RE.test(n.slice(0, -5))) continue;
    try {
      const info = JSON.parse(await fsp.readFile(path.join(FILES, n), "utf8")) as BackupInfo;
      if (info.id === n.slice(0, -5) && fs.existsSync(backupPath(info.id))) out.push(info);
    } catch {
      /* a damaged description file just hides that entry */
    }
  }
  return out.sort((a, b) => (b.uploadedAt ?? b.createdAt).localeCompare(a.uploadedAt ?? a.createdAt));
}

export async function getBackup(id: string): Promise<BackupInfo> {
  const file = backupPath(id);
  try {
    const info = JSON.parse(await fsp.readFile(file.replace(/\.pmdbak$/, ".json"), "utf8")) as BackupInfo;
    await fsp.access(file);
    return info;
  } catch {
    throw new BackupError(404, "Backup not found");
  }
}

async function removeBackup(id: string) {
  const f = backupPath(id);
  await fsp.rm(f.replace(/\.pmdbak$/, ".json"), { force: true });
  await fsp.rm(f, { force: true });
}

// ---------- making a backup ----------

async function appliedMigrations(): Promise<string[]> {
  try {
    const rows = await prisma.$queryRawUnsafe<{ migration_name: string }[]>(`SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name`);
    return rows.map((r) => r.migration_name);
  } catch {
    return [];
  }
}

async function uploadFiles(): Promise<{ name: string; file: string; size: number }[]> {
  const out: { name: string; file: string; size: number }[] = [];
  let ents: fs.Dirent[] = [];
  try {
    ents = await fsp.readdir(UPLOAD_DIR, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of ents) {
    // Regular files only: links are never followed, so a planted link cannot pull other server files into a backup.
    if (!e.isFile() || !UPLOAD_NAME_RE.test(e.name) || e.name.endsWith(".restoring")) continue;
    const file = path.join(UPLOAD_DIR, e.name);
    const st = await fsp.lstat(file);
    if (st.isFile()) out.push({ name: e.name, file, size: st.size });
  }
  return out;
}

interface MakeOpts { kind: BackupKind; by: string; schedule?: BackupSchedule; note?: string }

/** Makes one backup. Call only inside a job (one at a time). */
async function makeBackup(key: Buffer, o: MakeOpts): Promise<BackupInfo> {
  const createdAt = new Date();
  const id = newId(o.kind, createdAt);
  const work = await fsp.mkdtemp(path.join(TMP, "make-"));
  const dest = backupPath(id);
  try {
    step("Exporting the database");
    const dump = path.join(work, "db.dump");
    // The staff sign-in table is left out (restores keep everyone's current sign-in); portal sign-ins are structure only.
    const r = await run(pgBin("pg_dump"), ["--format=custom", "--no-owner", "--no-privileges", "--exclude-table=public.session", '--exclude-table-data=public."PortalSession"', "--file", dump]);
    if (r.code !== 0) throw new BackupError(500, "The database export failed: " + tidy(r.stderr));
    const migrations = await appliedMigrations();
    const uploads = await uploadFiles();
    const dbBytes = (await fsp.stat(dump)).size;
    const manifest = {
      format: 1, app: "ppc-pmd", createdAt: createdAt.toISOString(), kind: o.kind, createdBy: o.by,
      scheduleId: o.schedule?.id ?? null, scheduleName: o.schedule?.name ?? null,
      migrations, uploads: uploads.length, uploadsBytes: uploads.reduce((a, u) => a + u.size, 0), dbBytes, note: o.note ?? null,
    };
    step(`Encrypting the database and ${uploads.length} uploaded file${uploads.length === 1 ? "" : "s"}`);
    const entries: SourceEntry[] = [
      { name: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) },
      { name: "db.dump", file: dump },
      ...uploads.map((u) => ({ name: "uploads/" + u.name, file: u.file })),
    ];
    await writeBackup(dest + ".part", key, entries);
    await fsp.rename(dest + ".part", dest);
    step("Checking the backup");
    const info: BackupInfo = {
      id, kind: o.kind, createdAt: manifest.createdAt, createdBy: o.by, scheduleId: manifest.scheduleId, scheduleName: manifest.scheduleName,
      size: (await fsp.stat(dest)).size, sha256: await sha256File(dest), dbBytes, uploads: uploads.length, uploadsBytes: manifest.uploadsBytes,
      migration: migrations[migrations.length - 1] ?? null, keyId: keyIdOf(key).toString("hex"), note: o.note ?? null,
    };
    // Prove the new file opens and is complete before calling it a backup.
    await readBackup(dest, key, () => null);
    await fsp.writeFile(dest.replace(/\.pmdbak$/, ".json"), JSON.stringify(info, null, 1), { mode: 0o600 });
    await activity({ action: "backup.create", by: o.by, id, kind: o.kind, schedule: o.schedule?.name, size: info.size, sha256: info.sha256 });
    return info;
  } catch (e) {
    await fsp.rm(dest + ".part", { force: true });
    await fsp.rm(dest, { force: true });
    throw e;
  } finally {
    await fsp.rm(work, { recursive: true, force: true });
  }
}

async function prune(filter: (b: BackupInfo) => boolean, keep: number, by: string) {
  const list = (await listBackups()).filter(filter).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const b of list.slice(Math.max(1, keep))) {
    await removeBackup(b.id);
    await activity({ action: "backup.prune", by, id: b.id });
  }
}

export async function startBackup(by: string, note?: string): Promise<void> {
  const key = await requireSetup();
  startJob("backup", by, async () => {
    const b = await makeBackup(key, { kind: "manual", by, note });
    return `Backup made (${b.id})`;
  });
}

// ---------- uploading a backup made elsewhere ----------

interface Manifest { format: number; app: string; createdAt: string; kind: BackupKind; migrations: string[]; uploads: number; uploadsBytes: number; dbBytes: number; createdBy?: string; scheduleName?: string | null; note?: string | null }

async function readManifest(file: string, key: Buffer): Promise<Manifest> {
  const work = await fsp.mkdtemp(path.join(TMP, "check-"));
  try {
    const names = await readBackup(file, key, (n) => (n === "manifest.json" ? path.join(work, "manifest.json") : null));
    if (!names.includes("manifest.json") || !names.includes("db.dump")) throw new BackupFormatError("This backup is missing its database");
    const m = JSON.parse(await fsp.readFile(path.join(work, "manifest.json"), "utf8")) as Manifest;
    if (m.format !== 1 || m.app !== "ppc-pmd") throw new BackupFormatError("This backup is from an unknown format");
    return m;
  } finally {
    await fsp.rm(work, { recursive: true, force: true });
  }
}

/** Takes an uploaded file (already in TMP), checks it fully, and adds it to the list. The temp file is always removed. */
export async function startImport(tmpFile: string, by: string, originalName: string): Promise<void> {
  let key: Buffer;
  try {
    key = await requireSetup();
    await readHeader(tmpFile);
  } catch (e) {
    await fsp.rm(tmpFile, { force: true });
    throw e instanceof BackupFormatError ? new BackupError(400, e.message) : e;
  }
  const job = async () => {
    try {
      step("Checking the uploaded file");
      const m = await readManifest(tmpFile, key);
      const id = newId("uploaded");
      const dest = backupPath(id);
      await fsp.rename(tmpFile, dest);
      await fsp.chmod(dest, 0o600);
      const info: BackupInfo = {
        id, kind: "uploaded", createdAt: m.createdAt, uploadedAt: new Date().toISOString(), createdBy: m.createdBy ?? null, scheduleName: m.scheduleName ?? null,
        size: (await fsp.stat(dest)).size, sha256: await sha256File(dest), dbBytes: m.dbBytes, uploads: m.uploads, uploadsBytes: m.uploadsBytes,
        migration: m.migrations[m.migrations.length - 1] ?? null, keyId: keyIdOf(key).toString("hex"),
        note: `Uploaded by ${by} from "${originalName.slice(0, 120)}"; originally ${BACKUP_KIND_LABEL[m.kind] ?? m.kind}`,
      };
      await fsp.writeFile(dest.replace(/\.pmdbak$/, ".json"), JSON.stringify(info, null, 1), { mode: 0o600 });
      await activity({ action: "backup.upload", by, id, file: originalName.slice(0, 120), sha256: info.sha256 });
      return `Uploaded backup checked and added (${id})`;
    } finally {
      await fsp.rm(tmpFile, { force: true });
    }
  };
  try {
    startJob("upload", by, job);
  } catch (e) {
    await fsp.rm(tmpFile, { force: true });
    throw e;
  }
}

export async function deleteBackup(id: string, by: string) {
  if (busy) throw new BackupError(409, `Wait for the ${busy.op} to finish`);
  const b = await getBackup(id);
  await removeBackup(b.id);
  await activity({ action: "backup.delete", by, id });
}

// ---------- restore ----------

/**
 * Empties the public schema (except the staff sign-in table) inside the same transaction as the restore,
 * so a failed restore leaves the database exactly as it was.
 */
const CLEAR_SCHEMA = `
DO $pmd$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','S','f') AND c.relname <> 'session'
      AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('DROP %s IF EXISTS public.%I CASCADE',
      CASE r.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END, r.relname);
  END LOOP;
  FOR r IN
    SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typtype IN ('e','d') AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = t.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('DROP TYPE IF EXISTS public.%I CASCADE', r.typname);
  END LOOP;
  FOR r IN
    SELECT p.oid::regprocedure AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
  LOOP
    EXECUTE format('DROP ROUTINE IF EXISTS %s CASCADE', r.sig);
  END LOOP;
END
$pmd$;
`;

async function localMigrations(): Promise<Set<string>> {
  const ents = await fsp.readdir(MIGRATIONS_DIR, { withFileTypes: true });
  return new Set(ents.filter((e) => e.isDirectory()).map((e) => e.name));
}

/**
 * Loads the database dump with psql in one transaction. The dump is first turned into a complete SQL script
 * (and that step must succeed), so psql never commits a script that was cut short.
 */
async function loadDump(work: string) {
  const script = path.join(work, "restore.sql"), prelude = path.join(work, "prelude.sql");
  const conv = await run(pgBin("pg_restore"), ["--no-owner", "--no-privileges", "--file", script, path.join(work, "db.dump")]);
  if (conv.code !== 0) throw new BackupError(500, "The database in the backup could not be read, so nothing was changed: " + tidy(conv.stderr));
  await fsp.writeFile(prelude, "SET lock_timeout = '60s';\nSET client_min_messages = warning;\n" + CLEAR_SCHEMA, { mode: 0o600 });
  const r = await run(pgBin("psql"), ["-X", "--quiet", "--single-transaction", "--set=ON_ERROR_STOP=1", "--file", prelude, "--file", script]);
  if (r.code !== 0) throw new BackupError(500, "Restoring the database failed, so nothing was changed: " + tidy(r.stderr));
}

/** Brings an older backup up to this version of the app. */
async function migrate() {
  const cli = createRequire(import.meta.url).resolve("prisma/build/index.js");
  const r = await run(process.execPath, [cli, "migrate", "deploy"], { cwd: SERVER_DIR, env: { PATH: process.env.PATH, DATABASE_URL: process.env.DATABASE_URL, HOME: process.env.HOME, PRISMA_HIDE_UPDATE_MESSAGE: "1" } });
  if (r.code !== 0) throw new BackupError(500, "The backup was restored, but updating it to this version of the app failed: " + tidy(r.stderr || r.stdout));
}

/** Makes the upload folder match the backup: copies its files in, and removes files the backup does not have. */
async function syncUploads(staged: string) {
  await fsp.mkdir(UPLOAD_DIR, { recursive: true });
  const want = new Set<string>();
  for (const n of await fsp.readdir(staged)) {
    if (!UPLOAD_NAME_RE.test(n)) continue;
    want.add(n);
    const tmp = path.join(UPLOAD_DIR, n + ".restoring");
    await fsp.copyFile(path.join(staged, n), tmp);
    await fsp.rename(tmp, path.join(UPLOAD_DIR, n));
  }
  for (const e of await fsp.readdir(UPLOAD_DIR, { withFileTypes: true })) {
    if (e.isFile() && UPLOAD_NAME_RE.test(e.name) && !want.has(e.name)) await fsp.rm(path.join(UPLOAD_DIR, e.name), { force: true });
  }
}

export async function startRestore(id: string, by: { id: string; name: string }, keepSessionId: string): Promise<void> {
  const key = await requireSetup();
  const info = await getBackup(id);
  startJob("restore", by.name, async () => {
    const work = await fsp.mkdtemp(path.join(TMP, "restore-"));
    try {
      step("Opening and checking the backup");
      const staged = path.join(work, "uploads");
      await fsp.mkdir(staged, { mode: 0o700 });
      const names = await readBackup(backupPath(id), key, (n) => (n.startsWith("uploads/") ? inside(staged, n.slice(8)) : inside(work, n)));
      if (!names.includes("db.dump") || !names.includes("manifest.json")) throw new BackupFormatError("This backup is missing its database");
      const m = JSON.parse(await fsp.readFile(path.join(work, "manifest.json"), "utf8")) as Manifest;
      const local = await localMigrations();
      const newer = m.migrations.filter((x) => !local.has(x));
      if (newer.length) throw new BackupError(400, `This backup comes from a newer version of the app (${newer[newer.length - 1]}). Update the app first, then restore.`);

      step("Making a safety backup of the current system");
      const safety = await makeBackup(key, { kind: "pre-restore", by: by.name, note: `Taken automatically before restoring ${id}` });
      await prune((b) => b.kind === "pre-restore", KEEP_PRE_RESTORE, "system");

      await activity({ action: "restore.start", by: by.name, id, safety: safety.id });
      restoring = true;
      step("Replacing the database");
      await loadDump(work);
      await prisma.$disconnect(); // drop pooled connections that remember the old tables
      step("Replacing uploaded files");
      await syncUploads(staged);
      step("Updating the restored data to this version of the app");
      await migrate();
      await prisma.$disconnect();
      // Everyone else signs in again; only the person who ran the restore stays signed in.
      await prisma.$executeRawUnsafe(`DELETE FROM "session" WHERE sid <> $1`, keepSessionId).catch(() => undefined);
      await prisma.auditLog.create({ data: { userId: (await prisma.user.findUnique({ where: { id: by.id } })) ? by.id : null, userName: by.name, action: "backup.restore", detail: { id, backupCreatedAt: info.createdAt, safetyBackup: safety.id } } });
      await activity({ action: "restore.done", by: by.name, id, safety: safety.id });
      return `Restored the backup made ${new Date(info.createdAt).toLocaleString("en-GB", { timeZone: BACKUP_TZ, dateStyle: "medium", timeStyle: "short" })}. A safety backup of the system as it was before is kept as ${safety.id}.`;
    } finally {
      await fsp.rm(work, { recursive: true, force: true });
    }
  });
}

// ---------- schedules ----------

export async function readSchedules(): Promise<BackupSchedule[]> {
  try {
    const j = JSON.parse(await fsp.readFile(SCHEDULES, "utf8")) as { schedules?: BackupSchedule[] };
    return Array.isArray(j.schedules) ? j.schedules : [];
  } catch {
    return [];
  }
}

async function writeSchedules(list: BackupSchedule[]) {
  const tmp = SCHEDULES + "." + crypto.randomBytes(4).toString("hex");
  await fsp.writeFile(tmp, JSON.stringify({ version: 1, schedules: list }, null, 1), { mode: 0o600 });
  await fsp.rename(tmp, SCHEDULES);
}

let scheduleLock: Promise<unknown> = Promise.resolve();
/** Serialises read-modify-write of schedules.json. */
function withSchedules<T>(fn: (list: BackupSchedule[]) => Promise<{ list?: BackupSchedule[]; result: T }>): Promise<T> {
  const p = scheduleLock.then(async () => {
    const r = await fn(await readSchedules());
    if (r.list) await writeSchedules(r.list);
    return r.result;
  });
  scheduleLock = p.catch(() => undefined);
  return p;
}

export interface ScheduleInput extends BackupScheduleRule { name: string; keep: number; enabled: boolean }

function cleanRule(i: ScheduleInput): ScheduleInput {
  const base = { name: i.name.trim().slice(0, 80) || "Backup", keep: i.keep, enabled: i.enabled, frequency: i.frequency, time: i.time };
  const r: ScheduleInput =
    i.frequency === "hourly" ? { ...base, everyHours: i.everyHours } :
    i.frequency === "weekly" ? { ...base, weekday: i.weekday } :
    i.frequency === "monthly" ? { ...base, monthDay: i.monthDay } : base;
  const p = scheduleProblem(r);
  if (p) throw new BackupError(400, p);
  if (!Number.isInteger(r.keep) || r.keep < 1 || r.keep > 365) throw new BackupError(400, "Keep between 1 and 365 backups");
  return r;
}

export function createSchedule(i: ScheduleInput, by: string) {
  const r = cleanRule(i);
  return withSchedules(async (list) => {
    if (list.length >= 20) throw new BackupError(400, "At most 20 schedules");
    const s: BackupSchedule = { ...r, id: crypto.randomUUID(), createdAt: new Date().toISOString(), lastRunAt: null, lastOk: null, lastMessage: null };
    await activity({ action: "schedule.create", by, schedule: s.name, rule: r });
    return { list: [...list, s], result: s };
  });
}

export function updateSchedule(id: string, i: ScheduleInput, by: string) {
  const r = cleanRule(i);
  return withSchedules(async (list) => {
    const old = list.find((s) => s.id === id);
    if (!old) throw new BackupError(404, "Schedule not found");
    const timingChanged = (["frequency", "time", "everyHours", "weekday", "monthDay"] as const).some((k) => old[k] !== r[k]);
    // A changed timing starts counting from now, so editing never sets off an immediate run.
    const s: BackupSchedule = { ...old, everyHours: undefined, weekday: undefined, monthDay: undefined, ...r, ...(timingChanged || (!old.enabled && r.enabled) ? { createdAt: new Date().toISOString() } : {}) };
    await activity({ action: "schedule.update", by, schedule: s.name, rule: r });
    return { list: list.map((x) => (x.id === id ? s : x)), result: s };
  });
}

export function deleteSchedule(id: string, by: string) {
  return withSchedules(async (list) => {
    const old = list.find((s) => s.id === id);
    if (!old) throw new BackupError(404, "Schedule not found");
    await activity({ action: "schedule.delete", by, schedule: old.name });
    return { list: list.filter((s) => s.id !== id), result: true };
  });
}

export async function schedulesWithNext() {
  const now = new Date();
  return (await readSchedules()).map((s) => ({ ...s, nextRunAt: s.enabled ? nextRun(s, now, BACKUP_TZ)?.toISOString() ?? null : null }));
}

// ---------- scheduler ----------

let timer: NodeJS.Timeout | null = null;
let ticking = false;

async function tick() {
  if (ticking || busy) return;
  ticking = true;
  try {
    const now = new Date();
    const due = (await readSchedules()).filter((s) => isDue(s, now, BACKUP_TZ));
    for (const s of due) {
      if (busy) break;
      const key = backupKey();
      let ok = false, message = "";
      // Mark the run before starting it, so a crash mid-backup cannot cause a loop of retries.
      await withSchedules(async (list) => ({ list: list.map((x) => (x.id === s.id ? { ...x, lastRunAt: now.toISOString() } : x)), result: null }));
      const finished = new Promise<void>((resolve) => {
        try {
          if (!key) throw new BackupError(503, "BACKUP_KEY is not set");
          startJob("backup", `Schedule: ${s.name}`, async () => {
            await requireSetup();
            const b = await makeBackup(key, { kind: "scheduled", by: `Schedule: ${s.name}`, schedule: s });
            await prune((x) => x.kind === "scheduled" && x.scheduleId === s.id, s.keep, `Schedule: ${s.name}`);
            ok = true;
            message = `Backup made (${b.id})`;
            return message;
          }, () => {
            if (!ok) message = last?.message ?? "Failed";
            resolve();
          });
        } catch (e) {
          message = (e as Error).message;
          void activity({ action: "backup.failed", by: `Schedule: ${s.name}`, message });
          resolve();
        }
      });
      await finished;
      await withSchedules(async (list) => ({ list: list.map((x) => (x.id === s.id ? { ...x, lastOk: ok, lastMessage: message.slice(0, 500) } : x)), result: null }));
    }
  } catch (e) {
    console.error("[backup] scheduler", e);
  } finally {
    ticking = false;
  }
}

function startScheduler() {
  if (timer) return;
  timer = setInterval(() => void tick(), 30_000);
  timer.unref();
  setTimeout(() => void tick(), 15_000).unref();
}
