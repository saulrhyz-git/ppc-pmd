// Bulk upload on the Configuration screen: load buildings, units & spaces, equipment and meters from
// an Excel or CSV sheet. The sheet is read in the browser, checked on the server (nothing is written),
// and only then imported. Rows with errors are skipped and can be downloaded, fixed and uploaded again.
import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  BULK_DEFS, BULK_MAX_ROWS, BULK_ORDER, isMeterManager, readTable, splitDelimited, toCsvTable,
  type BulkAction, type BulkEntity, type BulkResult, type CellIn, type SessionUser, type TableRead,
} from "@pmd/shared";
import { api } from "../api";
import { useAuth } from "../auth";
import { useFilter } from "../state";
import { Table } from "../ui";
import { download, readXlsx, writeXlsx, type Cell } from "../xlsx";

/** Which sheets a user may upload: the same people who may add those records by hand. */
export function canUpload(u: SessionUser | null | undefined, e: BulkEntity) {
  if (!u || !isMeterManager(u.role)) return false;
  if (e === "meters") return (u.tabs.mtr ?? 0) >= 2;
  return u.role === "Department Head" || (u.tabs.ast ?? 0) >= 2;
}

const ACTION: Record<BulkAction, [string, string]> = {
  create: ["New", "g"], update: ["Update", "a"], same: ["No change", "n"], error: ["Error", "r"],
};
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

function templateSheets(entity: BulkEntity, rows: Cell[][] = []) {
  const def = BULK_DEFS[entity];
  const head = def.columns.map((c) => c.header + (c.required ? " *" : ""));
  const lists: Record<number, readonly string[]> = {};
  def.columns.forEach((c, i) => {
    if (c.type === "enum" && c.options) lists[i] = c.options;
    if (c.type === "bool") lists[i] = ["Yes", "No"];
  });
  return [
    { name: def.label, header: true, rows: [head, ...rows], widths: def.columns.map((c) => Math.max(12, c.header.length + 4)), lists },
    {
      name: "How to fill in", header: true, widths: [20, 10, 60, 20],
      rows: [
        ["Column", "Required", "What to enter", "Example"],
        ...def.columns.map((c): Cell[] => [c.header, c.required ? "Yes" : "", c.type === "enum" ? `One of: ${c.options!.join(", ")}` : c.hint, c.example]),
        [],
        ["Matching", "", def.matchNote, ""],
        ["Blank cells", "", "On a new record a blank cell takes the default. On an existing record it keeps the current value.", ""],
        ["Columns", "", "Keep the header row. Column order does not matter, and columns the app does not know are ignored.", ""],
      ],
    },
  ];
}

export default function BulkUpload({ initial }: { initial?: BulkEntity | null }) {
  const { user } = useAuth();
  const allowedList = BULK_ORDER.filter((e) => canUpload(user, e));
  const [entity, setEntity] = useState<BulkEntity>(initial && allowedList.includes(initial) ? initial : allowedList[0] ?? "units");
  if (!allowedList.length) return <div className="card"><h2>Bulk upload</h2><p className="mu">You do not have edit access to any of these records.</p></div>;
  return (
    <div className="card">
      <h2 style={{ marginTop: 0 }}>Bulk upload</h2>
      <p className="mu">Load many records at once from an Excel (.xlsx) or CSV file. For a new site, upload in this order, since each sheet names records from the ones before it: buildings, then units & spaces, then equipment, then meters. Rows are matched to existing records, so you can download the current list, edit it in Excel and upload it again.</p>
      <div className="tabs">
        {BULK_ORDER.map((e, i) => (
          <button key={e} className={entity === e ? "on" : ""} disabled={!allowedList.includes(e)} onClick={() => setEntity(e)} title={allowedList.includes(e) ? undefined : "You do not have edit access to these records"}>
            {i + 1}. {BULK_DEFS[e].label}
          </button>
        ))}
      </div>
      <EntityUpload key={entity} entity={entity} />
    </div>
  );
}

function EntityUpload({ entity }: { entity: BulkEntity }) {
  const def = BULK_DEFS[entity];
  const { building } = useFilter();
  const qc = useQueryClient();
  const [source, setSource] = useState<{ name: string; table: CellIn[][] } | null>(null);
  const [paste, setPaste] = useState("");
  const [readErr, setReadErr] = useState("");
  const [show, setShow] = useState<"all" | "error" | "change">("all");
  const [done, setDone] = useState<BulkResult | null>(null);
  const read: TableRead | null = useMemo(() => (source ? readTable(entity, source.table) : null), [entity, source]);
  const tooMany = !!read && read.rows.length > BULK_MAX_ROWS;
  const ready = !!read && !read.missing.length && read.rows.length > 0 && !tooMany;

  const check = useMutation({ mutationFn: (v: { rows: TableRead["rows"]; commit: boolean }) => api.post<BulkResult>(`/bulk/${entity}`, v) });
  const result = check.data;
  const run = () =>
    check.mutate({ rows: read!.rows, commit: true }, {
      onSuccess: (r) => {
        if (!r.committed) return;
        setDone(r);
        for (const k of ["buildings", "units", "unit", "assets", "asset", "asset-lookup", "meter-board", "meta"]) qc.invalidateQueries({ queryKey: [k] });
      },
    });

  const load = async (file: File | undefined) => {
    setReadErr(""); setDone(null); check.reset();
    if (!file) return;
    try {
      let table: CellIn[][];
      if (/\.xlsx$|\.xlsm$/i.test(file.name)) {
        const sheets = readXlsx(await file.arrayBuffer());
        // Prefer a sheet named after this upload (e.g. "Equipment"), else the first one.
        const s = sheets.find((x) => norm(x.name) === norm(def.label) || norm(x.name) === entity) ?? sheets[0];
        if (!s) throw new Error("The workbook has no sheets.");
        table = s.rows;
      } else if (/\.xls$/i.test(file.name)) {
        throw new Error("Old .xls files are not supported. In Excel, use File › Save As › Excel Workbook (.xlsx) or CSV.");
      } else table = splitDelimited(await file.text());
      setSource({ name: file.name, table });
      setShow("all");
      // Check straight away: nothing is written until Import is pressed.
      const r = readTable(entity, table);
      if (!r.missing.length && r.rows.length && r.rows.length <= BULK_MAX_ROWS) check.mutate({ rows: r.rows, commit: false });
      else check.reset();
    } catch (e) {
      setSource(null);
      setReadErr((e as Error).message);
    }
  };

  const exportCurrent = async () => {
    const qs = building === "All" ? "" : `?property=${encodeURIComponent(building)}`;
    const r = await api.get<{ rows: string[][] }>(`/bulk/${entity}/export${qs}`);
    download(writeXlsx(templateSheets(entity, r.rows)), `${entity}-${building === "All" ? "all" : norm(building)}-${new Date().toISOString().slice(0, 10)}.xlsx`);
  };
  const errorRows = () => {
    if (!source || !result || !read) return;
    const bad = new Map(result.rows.filter((r) => r.action === "error").map((r) => [r.line, r.messages.join("; ")]));
    const start = source.table.findIndex((r) => r.some((c) => c != null && String(c).trim() !== ""));
    const head = [...source.table[start].map((c) => (c == null ? "" : String(c))), "Errors"];
    const rows = source.table.map((r, i) => (bad.has(i + 1) ? [...head.slice(0, -1).map((_, j) => r[j] ?? null), bad.get(i + 1)!] : null)).filter(Boolean) as Cell[][];
    download(writeXlsx([{ name: def.label, header: true, rows: [head, ...rows] }]), `${entity}-rows-with-errors.xlsx`);
  };

  const rows = (result?.rows ?? []).filter((r) => show === "all" || (show === "error" ? r.action === "error" : r.action === "create" || r.action === "update"));
  const c = result?.counts;
  const toWrite = c ? c.create + c.update : 0;

  return (
    <>
      <p className="mu"><b>One row per {def.noun}.</b> {def.matchNote}</p>
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        <button className="cta sm sec" onClick={() => download(writeXlsx(templateSheets(entity)), `${entity}-template.xlsx`)}>⬇ Excel template</button>
        <button className="lnk" onClick={() => download(new Blob(["﻿" + toCsvTable([def.columns.map((x) => x.header)])], { type: "text/csv" }), `${entity}-template.csv`)}>CSV template</button>
        <button className="lnk" onClick={() => exportCurrent().catch((e) => setReadErr((e as Error).message))}>Download current {def.label.toLowerCase()}{building === "All" ? "" : ` of ${building}`}</button>
      </div>
      <details style={{ margin: "8px 0" }}>
        <summary className="mu" style={{ cursor: "pointer" }}>Columns ({def.columns.length}): {def.columns.filter((x) => x.required).map((x) => x.header).join(", ")} required</summary>
        <Table head={["Column", "Required", "What to enter"]}>
          {def.columns.map((x) => (
            <tr key={x.key}><td><b>{x.header}</b></td><td>{x.required ? "Yes" : ""}</td><td className="wrap">{x.type === "enum" ? `One of: ${x.options!.join(", ")}` : x.hint}</td></tr>
          ))}
        </Table>
        <p className="mu">A blank cell keeps the current value of an existing record, and takes the default on a new one.</p>
      </details>

      <div className="bulkdrop">
        <label className="cta sm" style={{ cursor: "pointer" }}>
          Choose file…
          <input type="file" accept=".xlsx,.xlsm,.csv,.tsv,.txt,text/csv" style={{ display: "none" }} onChange={(e) => { void load(e.target.files?.[0]); e.target.value = ""; }} />
        </label>
        <span className="mu">{source ? <>Loaded <b>{source.name}</b></> : "Excel .xlsx or CSV. Nothing is saved until you press Import."}</span>
      </div>
      <details style={{ margin: "6px 0 10px" }}>
        <summary className="mu" style={{ cursor: "pointer" }}>Or paste from a spreadsheet</summary>
        <textarea rows={6} value={paste} onChange={(e) => setPaste(e.target.value)} placeholder={"Copy the cells including the header row, then paste here.\n" + def.columns.filter((x) => x.required).map((x) => x.header).join("\t")} />
        <button className="cta sm sec" disabled={!paste.trim()} onClick={() => void load(new File([paste], "pasted rows.txt"))}>Check pasted rows</button>
      </details>

      {readErr && <p className="err">{readErr}</p>}
      {read && (
        <div style={{ margin: "6px 0" }}>
          {read.missing.length > 0 && <p className="err">The header row has no {read.missing.join(", ")} column. Add {read.missing.length > 1 ? "them" : "it"} (see the template) and choose the file again.</p>}
          {!read.rows.length && !read.missing.length && <p className="err">There are no rows under the header.</p>}
          {tooMany && <p className="err">This sheet has {read.rows.length.toLocaleString()} rows. Upload at most {BULK_MAX_ROWS.toLocaleString()} at a time.</p>}
          {read.ignored.length > 0 && <p className="mu">Ignored columns: {read.ignored.join(", ")}.</p>}
        </div>
      )}
      {check.isPending && <p className="mu">Checking {read?.rows.length ?? ""} rows…</p>}
      {check.error && <p className="err">{(check.error as Error).message}</p>}
      {done && (
        <p className="okmsg">
          Imported: {done.counts.create} added, {done.counts.update} updated{done.counts.same ? `, ${done.counts.same} unchanged` : ""}.
          {done.counts.error ? ` ${done.counts.error} row${done.counts.error === 1 ? " was" : "s were"} skipped because of errors.` : ""}
        </p>
      )}
      {result && ready && (
        <>
          <div className="row" style={{ gap: 6, flexWrap: "wrap", margin: "8px 0" }}>
            {(Object.keys(ACTION) as BulkAction[]).map((a) => <span key={a} className={"pill bk-" + ACTION[a][1]}>{ACTION[a][0]}: {c![a]}</span>)}
            <span className="spacer" />
            <div className="tabs" style={{ margin: 0 }}>
              <button className={show === "all" ? "on" : ""} onClick={() => setShow("all")}>All rows</button>
              <button className={show === "change" ? "on" : ""} onClick={() => setShow("change")}>Changes</button>
              <button className={show === "error" ? "on" : ""} onClick={() => setShow("error")}>Errors ({c!.error})</button>
            </div>
          </div>
          {!rows.length ? <p className="mu">No rows to show.</p> : (
            <Table head={["Line", def.columns[0].key === "building" ? "Record" : def.columns[0].header, "Result", "Details"]}>
              {rows.slice(0, 1000).map((r) => (
                <tr key={r.line}>
                  <td>{r.line}</td><td className="wrap"><b>{r.label || "–"}</b></td>
                  <td><span className={"pill bk-" + ACTION[r.action][1]}>{ACTION[r.action][0]}</span></td>
                  <td className="wrap">{r.messages.join(" · ") || ""}</td>
                </tr>
              ))}
            </Table>
          )}
          {rows.length > 1000 && <p className="mu">Showing the first 1,000 of {rows.length.toLocaleString()} rows.</p>}
          <div className="row" style={{ gap: 8, marginTop: 10, flexWrap: "wrap" }}>
            {c!.error > 0 && <button className="lnk" onClick={errorRows}>Download the {c!.error} row{c!.error === 1 ? "" : "s"} with errors</button>}
            <span className="spacer" />
            {result.committed ? (
              <button className="cta sm sec" onClick={() => { setSource(null); setDone(null); check.reset(); setPaste(""); }}>Upload another file</button>
            ) : (
              <button className="cta" disabled={check.isPending || !toWrite} onClick={run}>
                {check.isPending ? "Importing…" : toWrite ? `Import ${toWrite} row${toWrite === 1 ? "" : "s"}${c!.error ? ` and skip ${c!.error} with errors` : ""}` : "Nothing to import"}
              </button>
            )}
          </div>
        </>
      )}
    </>
  );
}
