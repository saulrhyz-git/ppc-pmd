// Bulk upload of the master data catalogs (buildings, units & spaces, equipment, meters) from a
// spreadsheet. The browser reads the CSV or Excel file into a table, readTable() maps its header
// row to the columns below, and the server checks every row (parseCell plus the links between
// records) before anything is written. Rows are matched to existing records by their key, so the
// same sheet can be uploaded again after changes: matching records are updated, others are added.
import { ASSET_CATEGORIES, ASSET_STATUSES, BUILDING_KINDS, METER_CLASSES, METER_UTILITIES, UNIT_KINDS, UNIT_OCCUPANCY, UNIT_STATUSES } from "./assets.ts";
import { TRADES, csvSafe, csvUnsafe } from "./datasets.ts";

export const BULK_ENTITIES = ["buildings", "units", "equipment", "meters"] as const;
export type BulkEntity = (typeof BULK_ENTITIES)[number];
export const isBulkEntity = (s: string): s is BulkEntity => (BULK_ENTITIES as readonly string[]).includes(s);

/**
 * text: free text. pick: free text, but a value matching one of the options (any case) is written as the option.
 * enum: must be one of the options. int / number / date / bool: parsed, see parseCell.
 */
export type BulkType = "text" | "pick" | "enum" | "int" | "number" | "date" | "bool";

export interface BulkColumn {
  key: string;
  header: string;
  type: BulkType;
  /** Must have a value in every row. */
  required?: boolean;
  options?: readonly string[];
  max?: number;
  min?: number;
  /** Other header spellings accepted for this column (compared without case, spaces or punctuation). */
  aliases?: string[];
  hint: string;
  example: string;
}

export interface BulkEntityDef {
  key: BulkEntity;
  label: string;
  /** One row in the sheet is one... */
  noun: string;
  /** What a row is matched on. */
  matchNote: string;
  columns: BulkColumn[];
}

const building: BulkColumn = { key: "building", header: "Building", type: "text", required: true, aliases: ["building name", "property"], hint: "The building's name exactly as in Configuration", example: "Tower A" };
const notes: BulkColumn = { key: "notes", header: "Notes", type: "text", max: 4000, aliases: ["remarks"], hint: "Free text", example: "" };

export const BULK_DEFS: Record<BulkEntity, BulkEntityDef> = {
  buildings: {
    key: "buildings", label: "Buildings", noun: "building",
    matchNote: "Matched by building name. New names are added as new buildings (Department Head only). To rename a building, use Edit on the Buildings list.",
    columns: [
      { key: "name", header: "Building name", type: "text", required: true, min: 2, max: 100, aliases: ["building", "name", "property"], hint: "Unique name, at least 2 characters", example: "Tower A" },
      { key: "section", header: "Section", type: "text", max: 100, hint: "An existing section; decides which supervisors see the building", example: "North" },
      { key: "kind", header: "Kind", type: "enum", options: BUILDING_KINDS, aliases: ["type"], hint: BUILDING_KINDS.join(", "), example: "Commercial" },
      { key: "code", header: "Code", type: "text", max: 20, aliases: ["building code", "short code"], hint: "Short code, up to 20 characters", example: "TA" },
      { key: "address", header: "Address", type: "text", max: 300, hint: "Street address", example: "1 Example Ave." },
      { key: "floors", header: "Floors", type: "int", min: 0, max: 300, aliases: ["no of floors", "storeys"], hint: "Whole number", example: "12" },
      notes,
    ],
  },
  units: {
    key: "units", label: "Units & spaces", noun: "unit or space",
    matchNote: "Matched by building and unit code. The building must already exist.",
    columns: [
      building,
      { key: "code", header: "Unit code", type: "text", required: true, max: 40, aliases: ["unit", "code", "unit no", "space"], hint: "Unique within the building", example: "12-03" },
      { key: "kind", header: "Kind", type: "enum", options: UNIT_KINDS, aliases: ["type", "unit kind"], hint: UNIT_KINDS.join(", "), example: "Condominium unit" },
      { key: "floor", header: "Floor", type: "text", max: 20, aliases: ["level"], hint: "e.g. 12, GF, B1", example: "12" },
      { key: "areaSqm", header: "Area m²", type: "number", min: 0, max: 1e7, aliases: ["area", "area sqm", "sqm", "floor area"], hint: "Square metres", example: "54.5" },
      { key: "occupancy", header: "Occupancy", type: "enum", options: UNIT_OCCUPANCY, hint: UNIT_OCCUPANCY.join(", "), example: "Leased" },
      { key: "ownerName", header: "Owner", type: "text", max: 200, aliases: ["owner name"], hint: "Owner's name", example: "J. Santos" },
      { key: "tenantName", header: "Tenant", type: "text", max: 200, aliases: ["tenant name", "occupant"], hint: "Tenant's name", example: "B. Cruz" },
      { key: "status", header: "Status", type: "enum", options: UNIT_STATUSES, hint: UNIT_STATUSES.join(", "), example: "Active" },
      notes,
    ],
  },
  equipment: {
    key: "equipment", label: "Equipment", noun: "piece of equipment",
    matchNote: "Matched by tag, which is unique across all buildings. Unit codes must already exist; a parent tag may be another row of the same sheet.",
    columns: [
      building,
      { key: "tag", header: "Tag", type: "text", required: true, max: 60, aliases: ["asset tag", "equipment tag", "asset id", "equipment id"], hint: "Unique across all buildings", example: "TA-CH-01" },
      { key: "name", header: "Name", type: "text", required: true, min: 2, max: 200, aliases: ["equipment", "asset", "asset name", "description"], hint: "At least 2 characters", example: "Chiller 1" },
      { key: "category", header: "Category", type: "pick", options: ASSET_CATEGORIES, max: 60, hint: "e.g. " + ASSET_CATEGORIES.slice(0, 5).join(", ") + "…", example: "Chiller" },
      { key: "trade", header: "Trade", type: "pick", options: TRADES, max: 60, hint: "e.g. HVAC, Electrical, Plumbing", example: "HVAC" },
      { key: "unit", header: "Unit code", type: "text", aliases: ["unit", "space"], hint: "Leave blank for building / common area equipment", example: "" },
      { key: "parent", header: "Part of (tag)", type: "text", aliases: ["parent", "parent tag", "part of"], hint: "Tag of the system it belongs to", example: "" },
      { key: "location", header: "Location", type: "text", max: 200, hint: "e.g. Roof deck", example: "Roof deck" },
      { key: "make", header: "Make", type: "text", max: 100, aliases: ["brand", "manufacturer"], hint: "Manufacturer", example: "Carrier" },
      { key: "model", header: "Model", type: "text", max: 100, hint: "", example: "30XA" },
      { key: "serial", header: "Serial", type: "text", max: 100, aliases: ["serial no", "serial number"], hint: "", example: "" },
      { key: "installDate", header: "Install date", type: "date", aliases: ["installed", "date installed"], hint: "YYYY-MM-DD", example: "2019-06-01" },
      { key: "warrantyUntil", header: "Warranty until", type: "date", aliases: ["warranty", "warranty end"], hint: "YYYY-MM-DD", example: "" },
      { key: "critical", header: "Critical", type: "bool", aliases: ["critical yes no"], hint: "Yes or No", example: "Yes" },
      { key: "status", header: "Status", type: "enum", options: ASSET_STATUSES, hint: ASSET_STATUSES.join(", "), example: "In service" },
      notes,
    ],
  },
  meters: {
    key: "meters", label: "Meters", noun: "meter",
    matchNote: "Matched by meter ID, which is unique across all buildings. Unit codes and equipment tags must already exist in the same building.",
    columns: [
      building,
      { key: "code", header: "Meter ID", type: "text", required: true, max: 40, aliases: ["meter", "meter code", "code", "meter no"], hint: "Unique across all buildings", example: "M-TA-01" },
      { key: "meterClass", header: "Class", type: "enum", options: METER_CLASSES, aliases: ["meter class", "type"], hint: METER_CLASSES.join(", "), example: "Tenant" },
      { key: "utility", header: "Utility", type: "enum", options: METER_UTILITIES, hint: METER_UTILITIES.join(", "), example: "Power" },
      { key: "unitOfMeasure", header: "Unit of measure", type: "text", max: 10, aliases: ["uom"], hint: "Blank = kWh for power, m³ for water", example: "kWh" },
      { key: "unit", header: "Unit code", type: "text", aliases: ["unit", "space"], hint: "The unit it measures (tenant meters)", example: "12-03" },
      { key: "asset", header: "Equipment tag", type: "text", aliases: ["equipment", "asset", "asset tag"], hint: "Equipment it measures, if any", example: "" },
      { key: "serial", header: "Serial", type: "text", max: 100, aliases: ["serial no", "serial number"], hint: "", example: "" },
      { key: "brand", header: "Brand", type: "text", max: 100, aliases: ["make"], hint: "", example: "" },
      { key: "location", header: "Location", type: "text", max: 200, hint: "", example: "12F electrical room" },
      { key: "ctRatio", header: "CT ratio", type: "text", max: 30, aliases: ["ct"], hint: "e.g. 200:5", example: "" },
      { key: "multiplier", header: "Multiplier", type: "number", min: 0.0001, max: 1e6, aliases: ["factor"], hint: "Blank = 1", example: "1" },
      { key: "rolloverAt", header: "Rolls over at", type: "number", min: 0.01, max: 1e12, aliases: ["rollover", "rollover at", "max reading"], hint: "e.g. 999999.9", example: "" },
      { key: "expectedDaily", header: "Read daily", type: "bool", aliases: ["daily", "expected daily"], hint: "Yes or No (blank = Yes)", example: "Yes" },
      { key: "activeFrom", header: "Active from", type: "date", aliases: ["start", "installed"], hint: "YYYY-MM-DD (blank = today for a new meter)", example: "2026-01-01" },
      { key: "activeTo", header: "Active to", type: "date", aliases: ["end", "removed"], hint: "YYYY-MM-DD, blank while in use", example: "" },
      notes,
    ],
  },
};

/** Order to load a new site in: each sheet refers to records from the ones before it. */
export const BULK_ORDER: readonly BulkEntity[] = ["buildings", "units", "equipment", "meters"];

// ---------- reading a table ----------
const norm = (s: string) => s.toLowerCase().replace(/m²/g, "m2").replace(/[^a-z0-9]/g, "");

/** Excel stores dates as days since 1899-12-30. */
export const excelSerialToIso = (n: number) => new Date(Math.round((n - 25569) * 86400000)).toISOString().slice(0, 10);

export type CellIn = string | number | boolean | Date | null | undefined;

export interface BulkRowIn {
  /** Line number in the sheet, counting the header as line 1. */
  line: number;
  values: Record<string, string>;
}

export interface TableRead {
  rows: BulkRowIn[];
  /** Header cells that matched no column; their values are ignored. */
  ignored: string[];
  /** Required columns not found in the header row. */
  missing: string[];
  /** Columns found, in sheet order. */
  found: string[];
}

function cellText(col: BulkColumn | undefined, v: CellIn): string {
  if (v == null) return "";
  if (v instanceof Date) return isNaN(v.getTime()) ? "" : v.toISOString().slice(0, 10);
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (typeof v === "number") {
    if (col?.type === "date" && v > 1000 && v < 2958466) return excelSerialToIso(v);
    // Avoid 54.50000000001 style float noise from spreadsheets.
    return String(Number.isInteger(v) ? v : Number(v.toPrecision(12)));
  }
  return String(v).trim();
}

/** Maps a sheet (first non-empty row = header) to rows keyed by column key. */
export function readTable(entity: BulkEntity, table: CellIn[][]): TableRead {
  const def = BULK_DEFS[entity];
  const start = table.findIndex((r) => r.some((c) => cellText(undefined, c) !== ""));
  if (start < 0) return { rows: [], ignored: [], missing: def.columns.filter((c) => c.required).map((c) => c.header), found: [] };
  const head = table[start].map((c) => cellText(undefined, c));
  const lookup = new Map<string, BulkColumn>();
  // Exact headers first, so "Unit code" wins over the alias "code" of another column.
  for (const c of def.columns) { lookup.set(norm(c.header), c); lookup.set(norm(c.key), c); }
  for (const c of def.columns) for (const a of c.aliases ?? []) if (!lookup.has(norm(a))) lookup.set(norm(a), c);
  const map: (BulkColumn | undefined)[] = [];
  const used = new Set<string>(), ignored: string[] = [], found: string[] = [];
  head.forEach((h, i) => {
    const c = h ? lookup.get(norm(h.replace(/\*$/, ""))) : undefined;
    if (c && !used.has(c.key)) { used.add(c.key); map[i] = c; found.push(c.header); }
    else if (h) ignored.push(h);
  });
  const rows: BulkRowIn[] = [];
  for (let r = start + 1; r < table.length; r++) {
    const values: Record<string, string> = {};
    let any = false;
    map.forEach((c, i) => {
      if (!c) return;
      const t = cellText(c, table[r][i]);
      values[c.key] = t;
      if (t) any = true;
    });
    if (any) rows.push({ line: r + 1, values });
  }
  return { rows, ignored, missing: def.columns.filter((c) => c.required && !used.has(c.key)).map((c) => c.header), found };
}

// ---------- checking one cell ----------
export type CellValue = string | number | boolean | null;
export type CellResult = { ok: true; value: CellValue } | { ok: false; error: string };

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** Accepts 2026-01-31, 2026/1/31, 1/31/2026 (month first, as typed in the Philippines and the US), 31-Jan-2026 and Jan 31, 2026. */
export function parseDateCell(s: string): string | null {
  const t = s.trim();
  let y: number, m: number, d: number;
  let x: RegExpMatchArray | null;
  if ((x = t.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T].*)?$/))) [y, m, d] = [+x[1], +x[2], +x[3]];
  else if ((x = t.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/))) [m, d, y] = [+x[1], +x[2], +x[3]];
  else if ((x = t.match(/^(\d{1,2})[- ]([A-Za-z]{3})[A-Za-z]*[- ,]+(\d{4})$/))) [d, m, y] = [+x[1], MONTHS.indexOf(x[2].toLowerCase()) + 1, +x[3]];
  else if ((x = t.match(/^([A-Za-z]{3})[A-Za-z]*\.? (\d{1,2}),? (\d{4})$/))) [m, d, y] = [MONTHS.indexOf(x[1].toLowerCase()) + 1, +x[2], +x[3]];
  else return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (m < 1 || dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d || y < 1900 || y > 2200) return null;
  return dt.toISOString().slice(0, 10);
}

/** Checks one cell. A blank cell gives null: on a new record the default is used, on an update the current value is kept. */
export function parseCell(col: BulkColumn, raw: string | undefined): CellResult {
  const s = (raw ?? "").trim();
  if (!s) return col.required ? { ok: false, error: `${col.header} is required` } : { ok: true, value: null };
  switch (col.type) {
    case "text":
    case "pick": {
      if (col.max && s.length > col.max) return { ok: false, error: `${col.header} is longer than ${col.max} characters` };
      if (col.min && s.length < col.min) return { ok: false, error: `${col.header} needs at least ${col.min} characters` };
      const o = col.type === "pick" ? col.options?.find((x) => x.toLowerCase() === s.toLowerCase()) : undefined;
      return { ok: true, value: o ?? s };
    }
    case "enum": {
      const o = col.options!.find((x) => norm(x) === norm(s));
      return o ? { ok: true, value: o } : { ok: false, error: `${col.header} "${s}" is not one of: ${col.options!.join(", ")}` };
    }
    case "int":
    case "number": {
      const n = Number(s.replace(/,/g, ""));
      if (!isFinite(n)) return { ok: false, error: `${col.header} "${s}" is not a number` };
      if (col.type === "int" && !Number.isInteger(n)) return { ok: false, error: `${col.header} must be a whole number` };
      if (col.min != null && n < col.min) return { ok: false, error: `${col.header} must be at least ${col.min}` };
      if (col.max != null && n > col.max) return { ok: false, error: `${col.header} must be at most ${col.max}` };
      return { ok: true, value: n };
    }
    case "date": {
      const d = parseDateCell(s);
      return d ? { ok: true, value: d } : { ok: false, error: `${col.header} "${s}" is not a date; use YYYY-MM-DD` };
    }
    case "bool": {
      const v = s.toLowerCase();
      if (["yes", "y", "true", "1", "x", "✓"].includes(v)) return { ok: true, value: true };
      if (["no", "n", "false", "0", "-"].includes(v)) return { ok: true, value: false };
      return { ok: false, error: `${col.header} "${s}" should be Yes or No` };
    }
  }
}

/** Parses every cell of a row. Returns the values (null = blank) and the errors. */
export function parseRow(entity: BulkEntity, values: Record<string, string>) {
  const out: Record<string, CellValue> = {};
  const errors: string[] = [];
  for (const c of BULK_DEFS[entity].columns) {
    if (!(c.key in values)) { if (c.required) errors.push(`${c.header} is required`); continue; }
    const r = parseCell(c, values[c.key]);
    if (r.ok) out[c.key] = r.value; else errors.push(r.error);
  }
  return { values: out, errors };
}

// ---------- what the server sends back ----------
export type BulkAction = "create" | "update" | "same" | "error";

export interface BulkRowResult {
  line: number;
  /** The row's key as shown to the user, e.g. "Tower A · 12-03" or "TA-CH-01". */
  label: string;
  action: BulkAction;
  /** Errors when action is "error"; otherwise notes such as the fields that change. */
  messages: string[];
}

export interface BulkResult {
  entity: BulkEntity;
  committed: boolean;
  rows: BulkRowResult[];
  counts: Record<BulkAction, number>;
}

/** Most rows accepted in one upload. */
export const BULK_MAX_ROWS = 5000;

// ---------- writing a sheet ----------
export function toCsvTable(table: (string | number)[][]): string {
  const esc = (v: string | number) => { const s = typeof v === "number" ? String(v) : csvSafe(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  return table.map((r) => r.map(esc).join(",")).join("\r\n") + "\r\n";
}

/** Splits CSV text, or tab-separated text pasted from a spreadsheet, into cells. */
export function splitDelimited(text: string): string[][] {
  const body = text.replace(/^﻿/, "");
  const firstLine = body.split(/\r?\n/, 1)[0] ?? "";
  const sep = firstLine.includes("\t") ? "\t" : firstLine.split(";").length > firstLine.split(",").length ? ";" : ",";
  const rows: string[][] = [];
  let w: string[] = [], c = "", q = false;
  for (let i = 0; i < body.length; i++) {
    const h = body[i];
    if (q) {
      if (h === '"') { if (body[i + 1] === '"') { c += '"'; i++; } else q = false; } else c += h;
    } else if (h === '"' && c === "") q = true;
    else if (h === sep) { w.push(c); c = ""; }
    else if (h === "\n" || h === "\r") { if (h === "\r" && body[i + 1] === "\n") i++; w.push(c); rows.push(w); w = []; c = ""; }
    else c += h;
  }
  if (c !== "" || w.length) { w.push(c); rows.push(w); }
  return rows.map((r) => r.map(csvUnsafe));
}
