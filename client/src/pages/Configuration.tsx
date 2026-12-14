// Configuration: every master data catalog in one place. Buildings, units and spaces, equipment and
// meters are linked records. The registers and logs behind the dashboards are on their own screen (Registers.tsx).
import { useMemo, useState } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import type { MeterDTO } from "@pmd/shared";
import { api } from "../api";
import { useAuth } from "../auth";
import { useFilter } from "../state";
import { ErrorBox, Table } from "../ui";
import { fmtDate } from "./common";
import { AssetSheet, Buildings, Equipment, UnitSheet, Units, useBuildings } from "./Assets";
import { MeterEditor, MeterSheet, useCanManage } from "./Meters";
import BulkUpload, { canUpload } from "./BulkUpload";
import { BULK_ORDER, isBulkEntity } from "@pmd/shared";

type Section = "buildings" | "units" | "equipment" | "meters" | "upload";
const CATALOGS: [Section, string, string][] = [
  ["buildings", "Buildings", "Name, kind, section, address"],
  ["units", "Units & spaces", "Condo units, leased spaces, common areas"],
  ["equipment", "Equipment", "Tagged assets and their history"],
  ["meters", "Meters", "Power and water meters read daily"],
  ["upload", "Bulk upload", "Load records from Excel or CSV"],
];
const isSection = (s: string | null): s is Section =>
  !!s && CATALOGS.some(([k]) => k === s);

export default function Configuration() {
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const access = (k: "ast" | "mtr") => (user?.tabs[k] ?? 0) >= 1;
  const allowed = (s: Section) => (s === "upload" ? BULK_ORDER.some((e) => canUpload(user, e)) : s === "meters" ? access("mtr") : access("ast"));
  const unitId = params.get("unit"), assetId = params.get("asset"), meterId = params.get("meter");
  const s = params.get("s");
  const sheet = params.get("sheet");
  // Old links to a register (?s=reg-b) now open the Registers & logs screen.
  if (s?.startsWith("reg-") && s !== "reg-ar") return <Navigate to={`/registers?ds=${encodeURIComponent(s.slice(4))}`} replace />;
  const asked = s === "reg-ar" ? "equipment" : s; // old asset register link
  const fallback: Section = unitId ? "units" : assetId ? "equipment" : meterId ? "meters" : ((sessionStorage.getItem("pmd.config") as Section) || "buildings");
  let section: Section = isSection(asked) ? asked : isSection(fallback) ? fallback : "buildings";
  if (!allowed(section)) section = CATALOGS.map(([k]) => k).find(allowed) ?? "buildings";
  const go = (s: Section) => { sessionStorage.setItem("pmd.config", s); setParams({ s }); };
  const keep = (extra: Record<string, string>) => setParams({ s: section, ...extra });
  const close = () => setParams({ s: section }, { replace: true });

  return (
    <div className="cfg">
      <aside className="cfgnav" aria-label="Catalogs">
        <h2>Configuration</h2>
        {(access("ast") || access("mtr")) && <div className="nl">Property structure</div>}
        {CATALOGS.filter(([k]) => k !== "upload" && allowed(k)).map(([k, label, hint]) => (
          <button key={k} className={section === k ? "on" : ""} onClick={() => go(k)}><b>{label}</b><small>{hint}</small></button>
        ))}
        {allowed("upload") && <div className="nl">Tools</div>}
        {CATALOGS.filter(([k]) => k === "upload" && allowed(k)).map(([k, label, hint]) => (
          <button key={k} className={section === k ? "on" : ""} onClick={() => go(k)}><b>{label}</b><small>{hint}</small></button>
        ))}
      </aside>
      <section className="cfgbody">
        {section === "buildings" && <Buildings />}
        {section === "units" && <Units onOpen={(id) => keep({ unit: id })} />}
        {section === "equipment" && <Equipment onOpen={(id) => keep({ asset: id })} />}
        {section === "meters" && <MeterCatalog onOpen={(id) => keep({ meter: id })} />}
        {section === "upload" && <BulkUpload key={sheet ?? ""} initial={sheet && isBulkEntity(sheet) ? sheet : null} />}
      </section>
      {unitId && <UnitSheet id={unitId} onClose={close} onOpenAsset={(id) => keep({ asset: id })} />}
      {assetId && <AssetSheet id={assetId} onClose={close} onOpenAsset={(id) => keep({ asset: id })} />}
      {meterId && <MeterSheet id={meterId} onClose={close} />}
    </div>
  );
}

function MeterCatalog({ onOpen }: { onOpen: (id: string) => void }) {
  const { building } = useFilter();
  const buildings = useBuildings();
  const list = buildings.data ?? [];
  const canManage = useCanManage();
  const nav = useNavigate();
  const [search, setSearch] = useState("");
  const [cls, setCls] = useState("All");
  const [adding, setAdding] = useState(false);
  const current = list.find((b) => b.name === building);
  const [pid, setPid] = useState("");
  const addTo = list.find((b) => b.id === pid) ?? current ?? list[0];
  const qs = building === "All" ? "" : `?property=${encodeURIComponent(building)}`;
  // Keyed under "meter-board" so saving a meter anywhere refreshes this list too.
  const q = useQuery({ queryKey: ["meter-board", "catalog", qs], queryFn: () => api.get<MeterDTO[]>(`/meters${qs}`) });
  const today = new Date().toISOString().slice(0, 10);
  const rows = useMemo(() => {
    const s = search.trim().toLowerCase();
    return (q.data ?? []).filter((m) => (cls === "All" || m.meterClass === cls)
      && (!s || [m.code, m.unitCode ?? "", m.occupant, m.serial, m.location, m.property, m.brand].some((x) => x.toLowerCase().includes(s))));
  }, [q.data, search, cls]);
  if (q.error) return <ErrorBox error={q.error} />;
  const many = building === "All" && list.length > 1;
  return (
    <div className="card">
      <div className="row">
        <h2 style={{ margin: 0 }}>Meters</h2>
        <input className="in" style={{ flex: 1, minWidth: 180 }} value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search meter, unit, occupant, serial or location" />
        <select className="in" value={cls} onChange={(e) => setCls(e.target.value)}><option value="All">All classes</option><option>Tenant</option><option>Common Area</option><option>Utility Main</option></select>
        {canManage && list.length > 0 && (
          <>
            {!current && list.length > 1 && (
              <select className="in" value={addTo?.id ?? ""} onChange={(e) => setPid(e.target.value)} aria-label="Building for new meter">
                {list.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            )}
            <button className="cta sm" onClick={() => setAdding(true)}>+ Meter{!current && list.length > 1 ? " here" : ""}</button>
            <button className="cta sm sec" onClick={() => nav("/configuration?s=upload&sheet=meters")}>Add many</button>
          </>
        )}
      </div>
      <p className="mu">The meters technicians read each day on Meter Readings. Click a meter for its readings, events and settings.</p>
      {q.isLoading ? <p className="mu">Loading…</p> : !rows.length ? <p className="mu">{q.data?.length ? "No meter matches." : "No meters yet."}</p> : (
        <Table head={[...(many ? ["Building"] : []), "Meter", "Class", "Unit / occupant", "Utility", "Location", "Serial", "CT / multiplier", "Active", "Read daily"]}>
          {rows.map((m) => {
            const active = m.activeFrom <= today && (!m.activeTo || m.activeTo >= today);
            return (
              <tr key={m.id} className="click" onClick={() => onOpen(m.id)} style={active ? undefined : { opacity: 0.55 }}>
                {many && <td>{m.property}</td>}
                <td><b>{m.code}</b></td><td>{m.meterClass}</td><td className="wrap">{m.unitCode ? `${m.unitCode}${m.occupant ? " · " + m.occupant : ""}` : "–"}</td>
                <td>{m.utility} ({m.unitOfMeasure})</td><td className="wrap">{m.location || "–"}</td><td>{m.serial || "–"}</td>
                <td>{[m.ctRatio, m.multiplier !== 1 ? `× ${m.multiplier}` : ""].filter(Boolean).join(" ") || "–"}</td>
                <td>{fmtDate(m.activeFrom)}{m.activeTo ? ` – ${fmtDate(m.activeTo)}` : ""}</td><td>{m.expectedDaily ? "Yes" : "No"}</td>
              </tr>
            );
          })}
        </Table>
      )}
      {!!rows.length && <p className="mu">{rows.length} meter{rows.length === 1 ? "" : "s"}.</p>}
      {adding && addTo && <MeterEditor propertyId={addTo.id} property={addTo.name} onClose={() => setAdding(false)} />}
    </div>
  );
}
