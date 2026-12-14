// Bulk upload of buildings, units & spaces, equipment and meters from a spreadsheet.
// POST /api/bulk/:entity { rows, commit } checks every row and reports, per row, whether it adds a
// record, updates one, changes nothing or has errors. With commit: true the good rows are written in
// one transaction; rows with errors are skipped and reported. GET /api/bulk/:entity/export gives the
// current records in the same columns, so a sheet can be downloaded, edited and uploaded again.
import { Router, type Request, type RequestHandler } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import {
  BULK_DEFS, BULK_MAX_ROWS, UTILITY_UNIT, assetLabel, isBulkEntity, isMeterManager, parseRow,
  type BulkAction, type BulkEntity, type BulkResult, type BulkRowResult, type CellValue,
} from "@pmd/shared";
import { prisma, audit } from "../db.ts";
import { HttpError, staffOnly } from "../auth.ts";
import { scopedProperties } from "./assets.ts";

export const bulkRouter = Router();
bulkRouter.use(staffOnly);

type Tx = Prisma.TransactionClient;
type Values = Record<string, CellValue>;
type Prop = { id: string; name: string };
type RowIn = { line: number; values: Record<string, string> };

/** Who may upload each sheet: the same people who may add and edit those records by hand. */
function allowed(req: Request, entity: BulkEntity): string | null {
  const u = req.user!;
  if (!isMeterManager(u.role)) return "Only supervisors, engineers and managers can upload records";
  if (entity === "meters") return (u.tabs.mtr ?? 0) >= 2 ? null : "You need edit access to Meter Readings to upload meters";
  return u.role === "Department Head" || (u.tabs.ast ?? 0) >= 2 ? null : "You need edit access to Configuration to upload records";
}
const gate: RequestHandler = (req, _res, next) => {
  const e = req.params.entity;
  if (!isBulkEntity(e)) return next(new HttpError(404, "Unknown sheet"));
  const why = allowed(req, e);
  next(why ? new HttpError(403, why) : undefined);
};

const lower = (s: string) => s.trim().toLowerCase();
const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);
const localToday = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const header = (entity: BulkEntity, key: string) => BULK_DEFS[entity].columns.find((c) => c.key === key)?.header ?? key;

/** A planned row: its result, and for good rows the write to make. */
interface Planned {
  result: BulkRowResult;
  write?: (tx: Tx, ids: Map<string, string>) => Promise<void>;
  /** Runs after every row is written (equipment parents, which may be rows of the same sheet). */
  after?: (tx: Tx, ids: Map<string, string>) => Promise<void>;
}

/** Fields of `next` (non-null ones only) that differ from `cur`. */
function changes(entity: BulkEntity, cur: Record<string, unknown>, next: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(next)) {
    if (v === null || v === undefined) continue;
    const c = cur[k];
    const same = typeof v === "number" ? c != null && Number(c) === v : (c ?? "") === v;
    if (!same) out[k] = v;
  }
  return { data: out, changed: Object.keys(out).map((k) => header(entity, k)) };
}
const noteOf = (changed: string[]) => (changed.length ? [`Changes ${changed.join(", ")}`] : []);
const pick = (v: Values, keys: string[]) => Object.fromEntries(keys.filter((k) => k in v).map((k) => [k, v[k]]));

/** The buildings the user may see, and a resolver for the Building column. */
async function buildingsFor(req: Request) {
  const [scoped, all] = await Promise.all([scopedProperties(req), prisma.property.findMany({ select: { id: true, name: true, archivedAt: true } })]);
  const byName = new Map(scoped.map((p) => [lower(p.name), p]));
  const allBy = new Map(all.map((p) => [lower(p.name), p]));
  const resolve = (name: CellValue): Prop | string => {
    const p = byName.get(lower(String(name ?? "")));
    if (p) return p;
    const other = allBy.get(lower(String(name ?? "")));
    if (other?.archivedAt) return `Building "${other.name}" is archived`;
    if (other) return `Building "${other.name}" is not one of your buildings`;
    return `There is no building called "${name}". Add it on the Buildings sheet first`;
  };
  return { ids: scoped.map((p) => p.id), resolve, propName: new Map(all.map((p) => [p.id, p.name])) };
}

/** Marks rows whose key already appeared earlier in the sheet. */
function dupCheck() {
  const seen = new Map<string, number>();
  return (key: string, line: number) => {
    const first = seen.get(key);
    if (first !== undefined) return `Appears twice: also on line ${first}`;
    seen.set(key, line);
    return null;
  };
}

// ---------- buildings ----------
async function planBuildings(req: Request, rows: RowIn[]): Promise<Planned[]> {
  const isDH = req.user!.role === "Department Head";
  const [all, scoped, sections] = await Promise.all([
    prisma.property.findMany({ include: { section: true } }),
    scopedProperties(req, true),
    prisma.section.findMany(),
  ]);
  const inScope = new Set(scoped.map((p) => p.id));
  const byName = new Map(all.map((p) => [lower(p.name), p]));
  const sectionBy = new Map(sections.map((s) => [lower(s.name), s]));
  const dup = dupCheck();
  return rows.map(({ line, values }) => {
    const { values: v, errors } = parseRow("buildings", values);
    const label = String(v.name ?? values.name ?? "");
    const fail = (m: string[]): Planned => ({ result: { line, label, action: "error", messages: m } });
    if (errors.length) return fail(errors);
    const d = dup(lower(label), line);
    if (d) return fail([d]);
    let sectionId: string | null | undefined;
    if (v.section != null) {
      const s = sectionBy.get(lower(String(v.section)));
      if (!s) return fail([`There is no section called "${v.section}". Sections are set up in Settings`]);
      sectionId = s.id;
    }
    const fields = pick(v, ["kind", "code", "address", "floors", "notes"]);
    const have = byName.get(lower(label));
    if (!have) {
      if (!isDH) return fail(["Only the Department Head can add buildings"]);
      const data = { name: label, kind: (v.kind as string) ?? "Commercial", code: (v.code as string) ?? "", address: (v.address as string) ?? "", floors: (v.floors as number) ?? null, notes: (v.notes as string) ?? "", sectionId: sectionId ?? null };
      return { result: { line, label, action: "create", messages: [] }, write: async (tx) => { await tx.property.create({ data }); } };
    }
    if (!inScope.has(have.id)) return fail(["Not one of your buildings"]);
    if (have.archivedAt) return fail([`"${have.name}" is archived. Restore it on the Buildings list before updating it`]);
    const { data, changed } = changes("buildings", have as unknown as Record<string, unknown>, fields);
    if (sectionId !== undefined && sectionId !== have.sectionId) {
      if (!isDH) return fail(["Only the Department Head can change a building's section"]);
      data.sectionId = sectionId;
      changed.push("Section");
    }
    if (!Object.keys(data).length) return { result: { line, label: have.name, action: "same", messages: [] } };
    return { result: { line, label: have.name, action: "update", messages: noteOf(changed) }, write: async (tx) => { await tx.property.update({ where: { id: have.id }, data }); } };
  });
}

// ---------- units ----------
async function planUnits(req: Request, rows: RowIn[]): Promise<Planned[]> {
  const { ids, resolve } = await buildingsFor(req);
  const kinds = new Map((await prisma.property.findMany({ where: { id: { in: ids } }, select: { id: true, kind: true } })).map((p) => [p.id, p.kind]));
  const units = await prisma.unit.findMany({ where: { propertyId: { in: ids } } });
  const unitBy = new Map(units.map((u) => [`${u.propertyId}|${lower(u.code)}`, u]));
  const dup = dupCheck();
  return rows.map(({ line, values }) => {
    const { values: v, errors } = parseRow("units", values);
    let label = [values.building, values.code].filter(Boolean).join(" · ");
    const fail = (m: string[]): Planned => ({ result: { line, label, action: "error", messages: m } });
    if (errors.length) return fail(errors);
    const p = resolve(v.building);
    if (typeof p === "string") return fail([p]);
    const code = String(v.code);
    label = `${p.name} · ${code}`;
    const d = dup(`${p.id}|${lower(code)}`, line);
    if (d) return fail([d]);
    const fields = pick(v, ["kind", "floor", "areaSqm", "occupancy", "ownerName", "tenantName", "status", "notes"]);
    const have = unitBy.get(`${p.id}|${lower(code)}`);
    if (!have) {
      const data = {
        propertyId: p.id, code, kind: (v.kind as string) ?? (kinds.get(p.id) === "Condominium" ? "Condominium unit" : "Commercial space"),
        floor: (v.floor as string) ?? "", areaSqm: (v.areaSqm as number) ?? null,
        occupancy: (v.occupancy as string) ?? (v.tenantName ? "Leased" : v.ownerName ? "Owner-occupied" : "Vacant"),
        ownerName: (v.ownerName as string) ?? "", tenantName: (v.tenantName as string) ?? "", status: (v.status as string) ?? "Active", notes: (v.notes as string) ?? "",
      };
      return { result: { line, label, action: "create", messages: [] }, write: async (tx) => { await tx.unit.create({ data }); } };
    }
    label = `${p.name} · ${have.code}`;
    const { data, changed } = changes("units", have as unknown as Record<string, unknown>, fields);
    if (!Object.keys(data).length) return { result: { line, label, action: "same", messages: [] } };
    return { result: { line, label, action: "update", messages: noteOf(changed) }, write: async (tx) => { await tx.unit.update({ where: { id: have.id }, data }); } };
  });
}

// ---------- equipment ----------
async function planEquipment(req: Request, rows: RowIn[]): Promise<Planned[]> {
  const { ids, resolve, propName } = await buildingsFor(req);
  const fileTags = [...new Set(rows.map((r) => lower(r.values.tag ?? "")).filter(Boolean))];
  const [assets, units, elsewhere] = await Promise.all([
    prisma.asset.findMany({ where: { propertyId: { in: ids } } }),
    prisma.unit.findMany({ where: { propertyId: { in: ids } }, select: { id: true, code: true, propertyId: true } }),
    fileTags.length ? prisma.$queryRaw<{ tag: string; propertyId: string }[]>`SELECT "tag", "propertyId" FROM "Asset" WHERE lower("tag") = ANY(${fileTags}) AND NOT ("propertyId" = ANY(${ids}))` : Promise.resolve([]),
  ]);
  const assetBy = new Map(assets.map((a) => [lower(a.tag), a]));
  const otherBy = new Map(elsewhere.map((a) => [lower(a.tag), a]));
  const unitBy = new Map(units.map((u) => [`${u.propertyId}|${lower(u.code)}`, u.id]));
  const dup = dupCheck();

  type Row = { line: number; label: string; errors: string[]; p?: Prop; tag?: string; v?: Values; parentTag?: string };
  const checked: Row[] = rows.map(({ line, values }) => {
    const { values: v, errors } = parseRow("equipment", values);
    const label = String(v.tag ?? values.tag ?? "");
    if (errors.length) return { line, label, errors };
    const p = resolve(v.building);
    if (typeof p === "string") return { line, label, errors: [p] };
    const tag = String(v.tag);
    const d = dup(lower(tag), line);
    if (d) return { line, label, errors: [d] };
    const other = otherBy.get(lower(tag));
    if (other) return { line, label, errors: [`Tag ${tag} is already used by equipment in ${propName.get(other.propertyId) ?? "another building"}`] };
    const have = assetBy.get(lower(tag));
    if (have && have.propertyId !== p.id) return { line, label, errors: [`Tag ${tag} is already used by equipment in ${propName.get(have.propertyId)}. Equipment cannot be moved between buildings by upload`] };
    const errs: string[] = [];
    if (v.unit != null && !unitBy.has(`${p.id}|${lower(String(v.unit))}`)) errs.push(`There is no unit "${v.unit}" in ${p.name}. Upload it on the Units sheet first`);
    if (v.parent != null && lower(String(v.parent)) === lower(tag)) errs.push("Equipment cannot be part of itself");
    return { line, label: have?.tag ?? tag, errors: errs, p, tag: have?.tag ?? tag, v, parentTag: v.parent == null ? undefined : String(v.parent) };
  });

  // Parents: an existing asset in the same building, or a good row of this sheet. A row whose
  // parent row has errors cannot be loaded either, so repeat until nothing changes.
  const rowByTag = new Map(checked.filter((r) => r.tag).map((r) => [lower(r.tag!), r]));
  for (let changed = true; changed;) {
    changed = false;
    for (const r of checked) {
      if (r.errors.length || !r.parentTag) continue;
      const fileRow = rowByTag.get(lower(r.parentTag));
      const db = assetBy.get(lower(r.parentTag));
      let why = "";
      if (fileRow) {
        if (fileRow.errors.length) why = `Its parent ${fileRow.label} (line ${fileRow.line}) has errors`;
        else if (fileRow.p!.id !== r.p!.id) why = `Parent ${r.parentTag} is in ${fileRow.p!.name}, not ${r.p!.name}`;
      } else if (db) {
        if (db.propertyId !== r.p!.id) why = `Parent ${r.parentTag} is in ${propName.get(db.propertyId)}, not ${r.p!.name}`;
      } else why = `There is no equipment tagged ${r.parentTag} in ${r.p!.name} or in this sheet`;
      if (why) { r.errors.push(why); changed = true; }
    }
  }
  // No loops: follow each row's parent chain through the sheet and the existing records.
  const parentOf = (tag: string): string | null => {
    const r = rowByTag.get(lower(tag));
    if (r && !r.errors.length && r.parentTag) return lower(r.parentTag);
    const db = assetBy.get(lower(tag));
    if (!db?.parentId) return null;
    return lower(assets.find((a) => a.id === db.parentId)?.tag ?? "") || null;
  };
  for (const r of checked) {
    if (r.errors.length || !r.parentTag) continue;
    let t: string | null = lower(r.parentTag);
    for (let i = 0; t && i < 100; i++) {
      if (t === lower(r.tag!)) { r.errors.push(`Part of ${r.parentTag} would make a loop: ${r.tag} would be inside itself`); break; }
      t = parentOf(t);
    }
  }

  const keys = ["name", "category", "trade", "location", "make", "model", "serial", "installDate", "warrantyUntil", "critical", "status", "notes"];
  return checked.map((r): Planned => {
    if (r.errors.length) return { result: { line: r.line, label: r.label, action: "error", messages: r.errors } };
    const v = r.v!, p = r.p!, have = assetBy.get(lower(r.tag!));
    const unitId = v.unit == null ? undefined : unitBy.get(`${p.id}|${lower(String(v.unit))}`)!;
    const fields: Record<string, unknown> = pick(v, keys);
    const toDate = (x: unknown) => (x == null ? null : new Date(String(x)));
    const tag = r.tag!;
    // The parent is set once every row is written, since it may be a new row further down the sheet.
    const after = async (tx: Tx, idsByTag: Map<string, string>) => {
      const pid = idsByTag.get(lower(r.parentTag!)) ?? assetBy.get(lower(r.parentTag!))?.id;
      const self = idsByTag.get(lower(tag));
      if (pid && self) await tx.asset.update({ where: { id: self }, data: { parentId: pid } });
    };
    if (!have) {
      const data = {
        propertyId: p.id, tag, name: String(v.name), category: (v.category as string) ?? "", trade: (v.trade as string) ?? "", location: (v.location as string) ?? "",
        make: (v.make as string) ?? "", model: (v.model as string) ?? "", serial: (v.serial as string) ?? "", installDate: toDate(v.installDate),
        warrantyUntil: toDate(v.warrantyUntil), critical: (v.critical as boolean) ?? false, status: (v.status as string) ?? "In service", notes: (v.notes as string) ?? "",
        unitId: unitId ?? null,
      };
      return {
        result: { line: r.line, label: tag, action: "create", messages: [] },
        write: async (tx, idsByTag) => { const a = await tx.asset.create({ data }); idsByTag.set(lower(a.tag), a.id); },
        after: r.parentTag ? after : undefined,
      };
    }
    const cur: Record<string, unknown> = { ...have, installDate: day(have.installDate), warrantyUntil: day(have.warrantyUntil) };
    const { data, changed } = changes("equipment", cur, fields);
    if (unitId !== undefined && unitId !== have.unitId) { data.unitId = unitId; changed.push("Unit code"); }
    const dbParent = r.parentTag ? assetBy.get(lower(r.parentTag)) : undefined;
    const parentChanges = !!r.parentTag && (!dbParent || dbParent.id !== have.parentId);
    if (parentChanges) changed.push("Part of");
    for (const k of ["installDate", "warrantyUntil"]) if (k in data) data[k] = toDate(data[k]);
    if (!changed.length) return { result: { line: r.line, label: have.tag, action: "same", messages: [] } };
    return {
      result: { line: r.line, label: have.tag, action: "update", messages: noteOf(changed) },
      write: async (tx, idsByTag) => {
        idsByTag.set(lower(have.tag), have.id);
        if (!Object.keys(data).length) return;
        const a = await tx.asset.update({ where: { id: have.id }, data });
        // Breakdown and PM rows linked to this equipment show "TAG · Name": keep it current.
        if ("name" in data) await tx.$executeRaw`UPDATE "DatasetRow" SET "data" = jsonb_set("data", '{asset}', to_jsonb(${assetLabel(a)}::text)) WHERE "dataset" IN ('b', 'pm') AND "data"->>'asset_id' = ${a.id}`;
      },
      after: parentChanges ? after : undefined,
    };
  });
}

// ---------- meters ----------
async function planMeters(req: Request, rows: RowIn[]): Promise<Planned[]> {
  const { ids, resolve, propName } = await buildingsFor(req);
  const fileCodes = [...new Set(rows.map((r) => lower(r.values.code ?? "")).filter(Boolean))];
  const [meters, units, assets, elsewhere] = await Promise.all([
    prisma.meter.findMany({ where: { propertyId: { in: ids } } }),
    prisma.unit.findMany({ where: { propertyId: { in: ids } }, select: { id: true, code: true, propertyId: true } }),
    prisma.asset.findMany({ where: { propertyId: { in: ids } }, select: { id: true, tag: true, propertyId: true } }),
    fileCodes.length ? prisma.$queryRaw<{ code: string; propertyId: string }[]>`SELECT "code", "propertyId" FROM "Meter" WHERE lower("code") = ANY(${fileCodes}) AND NOT ("propertyId" = ANY(${ids}))` : Promise.resolve([]),
  ]);
  const meterBy = new Map(meters.map((m) => [lower(m.code), m]));
  const otherBy = new Map(elsewhere.map((m) => [lower(m.code), m]));
  const unitBy = new Map(units.map((u) => [`${u.propertyId}|${lower(u.code)}`, u.id]));
  const assetBy = new Map(assets.map((a) => [lower(a.tag), a]));
  const dup = dupCheck();
  const today = localToday();
  const keys = ["meterClass", "utility", "unitOfMeasure", "serial", "brand", "location", "ctRatio", "multiplier", "rolloverAt", "expectedDaily", "activeFrom", "activeTo", "notes"];
  return rows.map(({ line, values }) => {
    const { values: v, errors } = parseRow("meters", values);
    let label = String(v.code ?? values.code ?? "");
    const fail = (m: string[]): Planned => ({ result: { line, label, action: "error", messages: m } });
    if (errors.length) return fail(errors);
    const p = resolve(v.building);
    if (typeof p === "string") return fail([p]);
    const code = String(v.code);
    const d = dup(lower(code), line);
    if (d) return fail([d]);
    const other = otherBy.get(lower(code));
    if (other) return fail([`Meter ID ${code} is already used in ${propName.get(other.propertyId) ?? "another building"}`]);
    const have = meterBy.get(lower(code));
    if (have && have.propertyId !== p.id) return fail([`Meter ID ${code} is already used in ${propName.get(have.propertyId)}. Meters cannot be moved between buildings by upload`]);
    if (have) label = have.code;
    const errs: string[] = [];
    let unitId: string | undefined, assetId: string | undefined;
    if (v.unit != null) {
      unitId = unitBy.get(`${p.id}|${lower(String(v.unit))}`);
      if (!unitId) errs.push(`There is no unit "${v.unit}" in ${p.name}. Upload it on the Units sheet first`);
    }
    if (v.asset != null) {
      const a = assetBy.get(lower(String(v.asset)));
      if (!a || a.propertyId !== p.id) errs.push(`There is no equipment tagged ${v.asset} in ${p.name}. Upload it on the Equipment sheet first`);
      else assetId = a.id;
    }
    const from = (v.activeFrom as string) ?? (have ? day(have.activeFrom)! : today);
    const to = v.activeTo !== null && v.activeTo !== undefined ? (v.activeTo as string) : have?.activeTo ? day(have.activeTo) : null;
    if (to && to < from) errs.push("Active to is before Active from");
    if (errs.length) return fail(errs);
    const fields: Record<string, unknown> = pick(v, keys);
    if (!have) {
      const utility = (v.utility as "Power" | "Water") ?? "Power";
      const data = {
        propertyId: p.id, code, meterClass: (v.meterClass as string) ?? "Tenant", utility, unitOfMeasure: (v.unitOfMeasure as string) ?? UTILITY_UNIT[utility],
        serial: (v.serial as string) ?? "", brand: (v.brand as string) ?? "", location: (v.location as string) ?? "", ctRatio: (v.ctRatio as string) ?? "",
        multiplier: (v.multiplier as number) ?? 1, rolloverAt: (v.rolloverAt as number) ?? null, expectedDaily: (v.expectedDaily as boolean) ?? true,
        activeFrom: new Date(from), activeTo: to ? new Date(to) : null, notes: (v.notes as string) ?? "", unitId: unitId ?? null, assetId: assetId ?? null,
      };
      return { result: { line, label, action: "create", messages: v.activeFrom == null ? [`Active from set to today (${today})`] : [] }, write: async (tx) => { await tx.meter.create({ data }); } };
    }
    const cur: Record<string, unknown> = { ...have, activeFrom: day(have.activeFrom), activeTo: day(have.activeTo) };
    const { data, changed } = changes("meters", cur, fields);
    if (unitId !== undefined && unitId !== have.unitId) { data.unitId = unitId; changed.push("Unit code"); }
    if (assetId !== undefined && assetId !== have.assetId) { data.assetId = assetId; changed.push("Equipment tag"); }
    for (const k of ["activeFrom", "activeTo"]) if (k in data) data[k] = new Date(String(data[k]));
    if (!Object.keys(data).length) return { result: { line, label, action: "same", messages: [] } };
    return { result: { line, label, action: "update", messages: noteOf(changed) }, write: async (tx) => { await tx.meter.update({ where: { id: have.id }, data }); } };
  });
}

const PLANNERS: Record<BulkEntity, (req: Request, rows: RowIn[]) => Promise<Planned[]>> = {
  buildings: planBuildings, units: planUnits, equipment: planEquipment, meters: planMeters,
};

const body = z.object({
  rows: z.array(z.object({ line: z.number().int().min(1), values: z.record(z.string(), z.string().max(5000)) })).min(1, "The sheet has no rows").max(BULK_MAX_ROWS, `Upload at most ${BULK_MAX_ROWS} rows at a time`),
  commit: z.boolean().default(false),
});

bulkRouter.post("/:entity", gate, async (req, res, next) => {
  try {
    const entity = req.params.entity as BulkEntity;
    const b = body.parse(req.body);
    const plan = await PLANNERS[entity](req, b.rows);
    const good = plan.filter((p) => p.write);
    let committed = false;
    if (b.commit && good.length) {
      await prisma.$transaction(async (tx) => {
        const idsByTag = new Map<string, string>();
        for (const p of good) await p.write!(tx, idsByTag);
        for (const p of good) if (p.after) await p.after(tx, idsByTag);
      }, { timeout: 120_000, maxWait: 10_000 });
      committed = true;
    }
    const counts: Record<BulkAction, number> = { create: 0, update: 0, same: 0, error: 0 };
    for (const p of plan) counts[p.result.action]++;
    if (committed) await audit(req.user!, `bulk.${entity}`, { created: counts.create, updated: counts.update, skipped: counts.error });
    const out: BulkResult = { entity, committed, rows: plan.map((p) => p.result), counts };
    res.json(out);
  } catch (e) {
    next(e);
  }
});

// ---------- export: the current records in upload columns ----------
bulkRouter.get("/:entity/export", gate, async (req, res, next) => {
  try {
    const entity = req.params.entity as BulkEntity;
    const scoped = await scopedProperties(req);
    const q = typeof req.query.property === "string" ? req.query.property : "";
    const props = q ? scoped.filter((p) => p.id === q || p.name === q) : scoped;
    const ids = props.map((p) => p.id);
    const name = new Map(props.map((p) => [p.id, p.name]));
    const s = (x: unknown) => (x == null ? "" : x instanceof Date ? day(x)! : typeof x === "boolean" ? (x ? "Yes" : "No") : String(x));
    const cols = BULK_DEFS[entity].columns.map((c) => c.key);
    let recs: Record<string, unknown>[] = [];
    if (entity === "buildings") {
      const rows = await prisma.property.findMany({ where: { id: { in: ids } }, include: { section: true } });
      recs = rows.map((r) => ({ ...r, section: r.section?.name ?? "" }));
    } else if (entity === "units") {
      const rows = await prisma.unit.findMany({ where: { propertyId: { in: ids } }, orderBy: { code: "asc" } });
      recs = rows.map((r) => ({ ...r, building: name.get(r.propertyId) }));
    } else if (entity === "equipment") {
      const rows = await prisma.asset.findMany({ where: { propertyId: { in: ids } }, include: { unit: { select: { code: true } }, parent: { select: { tag: true } } }, orderBy: { tag: "asc" } });
      recs = rows.map((r) => ({ ...r, building: name.get(r.propertyId), unit: r.unit?.code, parent: r.parent?.tag }));
    } else {
      const rows = await prisma.meter.findMany({ where: { propertyId: { in: ids } }, include: { unit: { select: { code: true } }, asset: { select: { tag: true } } }, orderBy: { code: "asc" } });
      recs = rows.map((r) => ({ ...r, building: name.get(r.propertyId), unit: r.unit?.code, asset: r.asset?.tag }));
    }
    const order = new Map(props.map((p, i) => [p.name, i]));
    if (entity !== "buildings") recs.sort((a, b) => (order.get(String(a.building)) ?? 0) - (order.get(String(b.building)) ?? 0));
    else recs.sort((a, b) => (order.get(String(a.name)) ?? 0) - (order.get(String(b.name)) ?? 0));
    res.json({ rows: recs.map((r) => cols.map((k) => s(r[k]))) });
  } catch (e) {
    next(e);
  }
});
