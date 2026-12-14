import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BACKUP_HOUR_STEPS, BACKUP_KIND_LABEL, describeSchedule, formatBytes, WEEKDAYS,
  type BackupFrequency, type BackupInfo, type BackupSchedule,
} from "@pmd/shared";
import { api, ApiError } from "../api";
import { Card, ErrorBox, Loading, Sheet, Table } from "../ui";

interface Job { op: "backup" | "restore" | "upload"; startedAt: string; by: string; step: string }
interface Last { op: string; ok: boolean; message: string; at: string }
interface Overview {
  setup: { ok: boolean; problems: string[]; keyId: string | null; tools: Record<string, string>; serverVersion: string | null };
  timezone: string;
  dir: string;
  freeBytes: number | null;
  maxUploadBytes: number;
  busy: Job | null;
  last: Last | null;
  unlockedUntil: string | null;
  backups: BackupInfo[];
  schedules: (BackupSchedule & { nextRunAt: string | null })[];
  activity: Record<string, unknown>[];
}

const OP_LABEL: Record<string, string> = { backup: "Backup", restore: "Restore", upload: "Upload" };

const ACTION_LABEL: Record<string, string> = {
  "backup.create": "Backup made", "backup.download": "Downloaded", "backup.delete": "Deleted", "backup.upload": "Uploaded",
  "backup.prune": "Removed (past what the schedule keeps)", "backup.failed": "Backup failed", "upload.failed": "Upload refused",
  "restore.start": "Restore started", "restore.done": "Restore finished", "restore.failed": "Restore failed", "restore.refused": "Restore refused",
  "unlock.failed": "Wrong password", "schedule.create": "Schedule added", "schedule.update": "Schedule changed", "schedule.delete": "Schedule deleted",
};

export default function Backups() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["backups"], queryFn: () => api.get<Overview>("/backups"), refetchInterval: 60_000, retry: (n, e) => !(e instanceof ApiError && e.status === 503) && n < 2 });
  // While a job runs, follow it with the light status call (it keeps answering during a restore).
  const [job, setJob] = useState<Job | null>(null);
  const [lastSeen, setLastSeen] = useState<Last | null>(null);
  const following = !!(job || q.data?.busy);
  useEffect(() => {
    if (!following) return;
    const t = setInterval(async () => {
      try {
        const s = await api.get<{ busy: Job | null; last: Last | null }>("/backups/status");
        setJob(s.busy);
        if (!s.busy) {
          setLastSeen(s.last);
          qc.invalidateQueries({ queryKey: ["backups"] });
          if (s.last?.op === "restore") qc.invalidateQueries(); // every screen's data changed
        }
      } catch {
        /* keep trying */
      }
    }, 2000);
    return () => clearInterval(t);
  }, [following, qc]);

  if (q.isLoading) return <Loading />;
  if (q.error && !job) return <ErrorBox error={q.error} />;
  const d = q.data;
  if (!d) return null;
  const tz = d.timezone;
  const when = (iso?: string | null) => (iso ? new Date(iso).toLocaleString("en-GB", { timeZone: tz, day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "–");
  const running = job ?? d.busy;
  const last = lastSeen ?? d.last;
  const unlocked = !!d.unlockedUntil && new Date(d.unlockedUntil) > new Date();
  const started = (j: Job["op"]) => setJob({ op: j, startedAt: new Date().toISOString(), by: "you", step: "Starting" });

  return (
    <>
      <Card title="Backup & Restore" sub={<>Each backup holds the whole database and every uploaded photo and file, encrypted with the server's backup key. Times are {tz} time.</>}>
        {!d.setup.ok && (
          <div className="card" style={{ borderColor: "var(--r)", margin: "10px 0" }}>
            <b style={{ color: "var(--r)" }}>Backups are not set up yet</b>
            <ul style={{ margin: "6px 0 0 18px" }}>{d.setup.problems.map((p) => <li key={p}>{p}</li>)}</ul>
          </div>
        )}
        <Unlock unlockedUntil={unlocked ? d.unlockedUntil : null} when={when} />
        {running && (
          <p className="okmsg" role="status"><b>{OP_LABEL[running.op]} in progress</b> · {running.step}…{running.op === "restore" && " Everyone else is paused until it finishes."}</p>
        )}
        {!running && last && Date.now() - Date.parse(last.at) < 6 * 3600e3 && (
          <p className={last.ok ? "okmsg" : "err"} role="status">{OP_LABEL[last.op] ?? last.op} {last.ok ? "finished" : "failed"} {when(last.at)}: {last.message}</p>
        )}
      </Card>

      <BackupList d={d} when={when} unlocked={unlocked} running={!!running} onStarted={started} />
      <Schedules d={d} when={when} unlocked={unlocked} />
      <Activity d={d} when={when} />
    </>
  );
}

function Unlock({ unlockedUntil, when }: { unlockedUntil: string | null; when: (s: string) => string }) {
  const qc = useQueryClient();
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const unlock = useMutation({
    mutationFn: () => api.post("/backups/unlock", { password: pw }),
    onSuccess: () => { setPw(""); setErr(""); qc.invalidateQueries({ queryKey: ["backups"] }); },
    onError: (e) => setErr((e as Error).message),
  });
  const lock = useMutation({ mutationFn: () => api.post("/backups/lock"), onSuccess: () => qc.invalidateQueries({ queryKey: ["backups"] }) });
  if (unlockedUntil)
    return <p className="mu">🔓 Unlocked until {when(unlockedUntil).split(" ").pop()}. <button className="lnk" onClick={() => lock.mutate()}>Lock now</button></p>;
  return (
    <form className="row" style={{ margin: "10px 0", alignItems: "flex-end" }} onSubmit={(e) => { e.preventDefault(); unlock.mutate(); }}>
      <label className="ff" style={{ margin: 0 }}><span className="mu">🔒 Enter your password to make, download, upload, restore or schedule backups (stays unlocked for 10 minutes)</span>
        <input type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />
      </label>
      <button className="cta sm" disabled={!pw || unlock.isPending}>{unlock.isPending ? "Checking…" : "Unlock"}</button>
      {err && <span className="err">{err}</span>}
    </form>
  );
}

function BackupList({ d, when, unlocked, running, onStarted }: { d: Overview; when: (s?: string | null) => string; unlocked: boolean; running: boolean; onStarted: (op: Job["op"]) => void }) {
  const qc = useQueryClient();
  const [note, setNote] = useState("");
  const [err, setErr] = useState("");
  const [restore, setRestore] = useState<BackupInfo | null>(null);
  const [del, setDel] = useState<BackupInfo | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const fail = (e: unknown) => setErr((e as Error).message);
  const make = useMutation({ mutationFn: () => api.post("/backups", { note: note || undefined }), onSuccess: () => { setNote(""); setErr(""); onStarted("backup"); }, onError: fail });
  const up = useMutation({
    mutationFn: (f: File) => {
      const fd = new FormData();
      fd.append("file", f);
      return api.post("/backups/upload", fd);
    },
    onSuccess: () => { setErr(""); onStarted("upload"); },
    onError: fail,
    onSettled: () => { if (file.current) file.current.value = ""; },
  });
  const remove = useMutation({ mutationFn: (id: string) => api.del(`/backups/${id}`), onSuccess: () => { setDel(null); qc.invalidateQueries({ queryKey: ["backups"] }); }, onError: fail });
  const can = unlocked && d.setup.ok && !running;
  const total = d.backups.reduce((a, b) => a + b.size, 0);
  return (
    <Card title="Backups" sub={<>{d.backups.length} stored, {formatBytes(total)} in all{d.freeBytes != null && <>, {formatBytes(d.freeBytes)} free on the server</>}. Stored in <code>{d.dir}</code>, which the web cannot reach.</>}>
      <div className="row" style={{ margin: "8px 0" }}>
        <input className="in" placeholder="Note for this backup (optional)" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} style={{ minWidth: 220 }} />
        <button className="cta sm" disabled={!can || make.isPending} onClick={() => make.mutate()}>Back up now</button>
        <span className="spacer" />
        <button className="cta sm" disabled={!can || up.isPending} onClick={() => file.current?.click()}>{up.isPending ? "Uploading…" : "Upload a backup file"}</button>
        <input ref={file} type="file" accept=".pmdbak" hidden onChange={(e) => e.target.files?.[0] && up.mutate(e.target.files[0])} />
      </div>
      {err && <p className="err">{err}</p>}
      {d.backups.length === 0 ? <p className="mu">No backups yet.</p> : (
        <Table head={["Made", "Type", "Size", "Contents", "Check code", ""]}>
          {d.backups.map((b) => (
            <tr key={b.id}>
              <td><b>{when(b.createdAt)}</b>{b.uploadedAt && <div className="mu">uploaded {when(b.uploadedAt)}</div>}</td>
              <td>{BACKUP_KIND_LABEL[b.kind]}{b.scheduleName && <div className="mu">{b.scheduleName}</div>}{b.note && <div className="mu">{b.note}</div>}</td>
              <td>{formatBytes(b.size)}</td>
              <td className="mu">Database {formatBytes(b.dbBytes)}<br />{b.uploads} file{b.uploads === 1 ? "" : "s"} ({formatBytes(b.uploadsBytes)})</td>
              <td><code title={b.sha256} style={{ fontSize: 12 }}>{b.sha256.slice(0, 12)}…</code></td>
              <td style={{ whiteSpace: "nowrap", lineHeight: 1.9 }}>
                {can ? <a className="lnk" href={`/api/backups/${b.id}/download`} download style={{ fontWeight: 600 }}>Download</a> : <span className="mu">Download</span>}<br />
                <button className="lnk" disabled={!can} onClick={() => setRestore(b)}>Restore…</button><br />
                <button className="lnk" style={{ color: "var(--r)" }} disabled={!can} onClick={() => setDel(b)}>Delete</button>
              </td>
            </tr>
          ))}
        </Table>
      )}
      <p className="mu" style={{ marginTop: 8 }}>
        Downloaded files stay encrypted. To restore one on this or a new server, that server needs the same backup key{d.setup.keyId && <> (key fingerprint <code>{d.setup.keyId}</code>)</>}. Keep a copy of the key somewhere safe and separate from the backup files.
        The check code lets you confirm a downloaded copy is intact (e.g. <code>shasum -a 256 file.pmdbak</code>).
      </p>
      {restore && <RestoreSheet b={restore} when={when} onClose={() => setRestore(null)} onStarted={() => { setRestore(null); onStarted("restore"); }} />}
      {del && (
        <Sheet title="Delete backup" onClose={() => setDel(null)}>
          <p>Delete the backup made <b>{when(del.createdAt)}</b>? It cannot be brought back unless you have a downloaded copy.</p>
          <div className="row">
            <button className="cta sm" style={{ background: "var(--r)" }} disabled={remove.isPending} onClick={() => remove.mutate(del.id)}>{remove.isPending ? "Deleting…" : "Delete backup"}</button>
            <button className="lnk" onClick={() => setDel(null)}>Cancel</button>
          </div>
        </Sheet>
      )}
    </Card>
  );
}

function RestoreSheet({ b, when, onClose, onStarted }: { b: BackupInfo; when: (s?: string | null) => string; onClose: () => void; onStarted: () => void }) {
  const [typed, setTyped] = useState("");
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const m = useMutation({ mutationFn: () => api.post(`/backups/${b.id}/restore`, { password: pw, confirm: typed }), onSuccess: onStarted, onError: (e) => setErr((e as Error).message) });
  return (
    <Sheet title="Restore from backup" onClose={onClose}>
      <div className="card" style={{ borderColor: "var(--r)" }}>
        <b style={{ color: "var(--r)" }}>This replaces everything with the backup made {when(b.createdAt)}.</b>
        <ul style={{ margin: "6px 0 0 18px" }}>
          <li>All data entered since then (work orders, readings, concerns, users, settings) is lost from the live system.</li>
          <li>Uploaded photos and files go back to what the backup holds.</li>
          <li>User accounts and passwords go back to how they were then.</li>
          <li>Everyone else is signed out, and the app is paused for everyone while it runs.</li>
          <li>A safety backup of the system as it is now is made first, so this can be undone by restoring that.</li>
        </ul>
      </div>
      <form onSubmit={(e) => { e.preventDefault(); m.mutate(); }}>
        <label className="ff"><span className="mu">Type RESTORE to confirm</span><input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" /></label>
        <label className="ff"><span className="mu">Your password</span><input type="password" autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} /></label>
        <div className="row">
          <button className="cta sm" style={{ background: "var(--r)" }} disabled={m.isPending || typed.trim() !== "RESTORE" || !pw}>{m.isPending ? "Starting…" : "Restore this backup"}</button>
          <button type="button" className="lnk" onClick={onClose}>Cancel</button>
        </div>
        {err && <p className="err">{err}</p>}
      </form>
    </Sheet>
  );
}

type Draft = { id?: string; name: string; frequency: BackupFrequency; time: string; everyHours: number; weekday: number; monthDay: number; keep: number; enabled: boolean };
const NEW: Draft = { name: "Nightly", frequency: "daily", time: "02:00", everyHours: 6, weekday: 0, monthDay: 1, keep: 7, enabled: true };

function Schedules({ d, when, unlocked }: { d: Overview; when: (s?: string | null) => string; unlocked: boolean }) {
  const [edit, setEdit] = useState<Draft | null>(null);
  const can = unlocked && d.setup.ok;
  return (
    <Card title="Schedules" right={<button className="cta sm" disabled={!can} onClick={() => setEdit({ ...NEW, name: d.schedules.length ? "Weekly" : "Nightly", ...(d.schedules.length ? { frequency: "weekly", keep: 4 } : {}) })}>+ Add schedule</button>}
      sub={<>The server makes these backups by itself, in {d.timezone} time. Each schedule keeps its own newest backups and deletes older ones; backups made by hand are kept until you delete them. If the server was off at a run time, it makes one catch-up backup when it starts.</>}>
      {d.schedules.length === 0 ? <p className="mu">No schedules yet. A good start: nightly at 02:00 keeping 7, plus weekly on Sunday keeping 4.</p> : (
        <Table head={["Name", "When", "Keeps", "Next run", "Last run", ""]}>
          {d.schedules.map((s) => (
            <tr key={s.id}>
              <td><b>{s.name}</b>{!s.enabled && <div className="mu">Paused</div>}</td>
              <td>{describeSchedule(s)}</td>
              <td>{s.keep}</td>
              <td>{s.enabled ? when(s.nextRunAt) : "–"}</td>
              <td>{s.lastRunAt ? <>{when(s.lastRunAt)}<div className={s.lastOk === false ? "err" : "mu"}>{s.lastOk === false ? s.lastMessage : s.lastOk ? "OK" : "Running…"}</div></> : "Never"}</td>
              <td><button className="lnk" disabled={!can} onClick={() => setEdit({ ...NEW, ...s, everyHours: s.everyHours ?? 6, weekday: s.weekday ?? 0, monthDay: s.monthDay ?? 1 })}>Edit</button></td>
            </tr>
          ))}
        </Table>
      )}
      {!can && d.setup.ok && <p className="mu">Unlock above to add or change schedules.</p>}
      {edit && <ScheduleForm s={edit} onClose={() => setEdit(null)} />}
    </Card>
  );
}

function ScheduleForm({ s, onClose }: { s: Draft; onClose: () => void }) {
  const qc = useQueryClient();
  const [f, setF] = useState(s);
  const [err, setErr] = useState("");
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setF((x) => ({ ...x, [k]: v }));
  const done = () => { qc.invalidateQueries({ queryKey: ["backups"] }); onClose(); };
  const save = useMutation({
    mutationFn: () => {
      const body = { name: f.name, frequency: f.frequency, time: f.time, keep: f.keep, enabled: f.enabled, everyHours: f.everyHours, weekday: f.weekday, monthDay: f.monthDay };
      return f.id ? api.put(`/backups/schedules/${f.id}`, body) : api.post("/backups/schedules", body);
    },
    onSuccess: done,
    onError: (e) => setErr((e as Error).message),
  });
  const del = useMutation({ mutationFn: () => api.del(`/backups/schedules/${f.id}`), onSuccess: done, onError: (e) => setErr((e as Error).message) });
  return (
    <Sheet title={f.id ? `Edit ${s.name}` : "Add schedule"} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); save.mutate(); }}>
        <label className="ff"><span className="mu">Name</span><input value={f.name} maxLength={80} onChange={(e) => set("name", e.target.value)} /></label>
        <label className="ff"><span className="mu">How often</span>
          <select value={f.frequency} onChange={(e) => set("frequency", e.target.value as BackupFrequency)}>
            <option value="hourly">Every few hours</option><option value="daily">Every day</option><option value="weekly">Every week</option><option value="monthly">Every month</option>
          </select>
        </label>
        {f.frequency === "hourly" && (
          <label className="ff"><span className="mu">Every</span>
            <select value={f.everyHours} onChange={(e) => set("everyHours", +e.target.value)}>{BACKUP_HOUR_STEPS.map((h) => <option key={h} value={h}>{h === 1 ? "hour" : `${h} hours`}</option>)}</select>
          </label>
        )}
        {f.frequency === "weekly" && (
          <label className="ff"><span className="mu">On</span>
            <select value={f.weekday} onChange={(e) => set("weekday", +e.target.value)}>{WEEKDAYS.map((w, i) => <option key={w} value={i}>{w}</option>)}</select>
          </label>
        )}
        {f.frequency === "monthly" && (
          <label className="ff"><span className="mu">On day</span>
            <select value={f.monthDay} onChange={(e) => set("monthDay", +e.target.value)}>{Array.from({ length: 28 }, (_, i) => <option key={i + 1}>{i + 1}</option>)}</select>
          </label>
        )}
        <label className="ff"><span className="mu">{f.frequency === "hourly" ? "Minutes past the hour (only the minutes are used)" : "At (24-hour)"}</span><input type="time" value={f.time} onChange={(e) => set("time", e.target.value)} /></label>
        <label className="ff"><span className="mu">Keep this many of its backups</span><input type="number" min={1} max={365} value={f.keep} onChange={(e) => set("keep", Math.round(+e.target.value))} /></label>
        <label className="row" style={{ margin: "8px 0" }}><input type="checkbox" checked={f.enabled} onChange={(e) => set("enabled", e.target.checked)} /> Active</label>
        <p className="mu">{describeSchedule({ frequency: f.frequency, time: f.time || "00:00", everyHours: f.everyHours, weekday: f.weekday, monthDay: f.monthDay })}, keeping the newest {f.keep}.</p>
        <div className="row">
          <button className="cta sm" disabled={save.isPending}>{save.isPending ? "Saving…" : "Save"}</button>
          <span className="spacer" />
          {f.id && <button type="button" className="lnk" style={{ color: "var(--r)" }} disabled={del.isPending} onClick={() => del.mutate()}>Delete schedule</button>}
        </div>
        {f.id && <p className="mu">Deleting a schedule keeps the backups it already made.</p>}
        {err && <p className="err">{err}</p>}
      </form>
    </Sheet>
  );
}

function Activity({ d, when }: { d: Overview; when: (s?: string | null) => string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="card">
      <button className="lnk" style={{ fontSize: 17, color: "var(--tx)" }} onClick={() => setOpen(!open)}>{open ? "▼" : "▶"} Backup activity</button>
      {open && (
        <div style={{ marginTop: 10 }}>
          <p className="mu">Every backup, download, upload, restore and schedule change. This log is kept outside the database, so a restore does not erase it.</p>
          {d.activity.length === 0 ? <p className="mu">Nothing yet.</p> : (
            <Table head={["When", "What", "Who", "Details"]}>
              {d.activity.map((a, i) => {
                const action = String(a.action ?? "");
                const bad = /failed|refused/.test(action);
                return (
                  <tr key={i}>
                    <td>{when(String(a.at))}</td>
                    <td className={bad ? "err" : undefined}>{ACTION_LABEL[action] ?? action}</td>
                    <td>{String(a.by ?? "")}</td>
                    <td className="mu" style={{ wordBreak: "break-all" }}>{[a.id, a.schedule, a.message, a.file].filter(Boolean).map(String).join(" · ")}</td>
                  </tr>
                );
              })}
            </Table>
          )}
        </div>
      )}
    </div>
  );
}
