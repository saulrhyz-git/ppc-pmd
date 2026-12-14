import { test } from "node:test";
import assert from "node:assert/strict";
import { BULK_DEFS, excelSerialToIso, parseCell, parseDateCell, parseRow, readTable, splitDelimited, toCsvTable } from "./bulk.ts";

const col = (entity: keyof typeof BULK_DEFS, key: string) => BULK_DEFS[entity].columns.find((c) => c.key === key)!;

test("header row is matched by header, key or alias, in any case and order", () => {
  const t = readTable("units", [
    [],
    ["UNIT CODE", "building", "Area (m²)", "Tenant Name", "Colour"],
    ["12-03", "Tower A", 54.5, "B. Cruz", "blue"],
    ["", "", "", "", ""],
    ["12-04", "Tower A", "", "", ""],
  ]);
  assert.deepEqual(t.missing, []);
  assert.deepEqual(t.ignored, ["Colour"]);
  assert.equal(t.rows.length, 2);
  assert.deepEqual(t.rows[0], { line: 3, values: { code: "12-03", building: "Tower A", areaSqm: "54.5", tenantName: "B. Cruz" } });
  assert.equal(t.rows[1].line, 5);
});

test("required columns missing from the header are reported", () => {
  const t = readTable("equipment", [["Building", "Name"], ["Tower A", "Chiller"]]);
  assert.deepEqual(t.missing, ["Tag"]);
});

test("exact header wins over another column's alias", () => {
  // "Code" is the buildings Code column, not the building name.
  const t = readTable("buildings", [["Building name", "Code"], ["Tower A", "TA"]]);
  assert.deepEqual(t.rows[0].values, { name: "Tower A", code: "TA" });
});

test("Excel date serials in date columns become ISO dates", () => {
  assert.equal(excelSerialToIso(46023), "2026-01-01");
  const t = readTable("equipment", [["Building", "Tag", "Name", "Install date"], ["A", "T1", "Pump", 46023]]);
  assert.equal(t.rows[0].values.installDate, "2026-01-01");
});

test("dates in common spellings", () => {
  assert.equal(parseDateCell("2026-01-31"), "2026-01-31");
  assert.equal(parseDateCell("2026/1/5"), "2026-01-05");
  assert.equal(parseDateCell("1/31/2026"), "2026-01-31");
  assert.equal(parseDateCell("31-Jan-2026"), "2026-01-31");
  assert.equal(parseDateCell("Jan 31, 2026"), "2026-01-31");
  assert.equal(parseDateCell("2026-02-30"), null);
  assert.equal(parseDateCell("31/1/2026"), null);
});

test("cells are checked against the column type", () => {
  assert.deepEqual(parseCell(col("units", "kind"), "condominium UNIT"), { ok: true, value: "Condominium unit" });
  assert.equal(parseCell(col("units", "kind"), "Penthouse").ok, false);
  assert.deepEqual(parseCell(col("equipment", "category"), "chiller"), { ok: true, value: "Chiller" });
  assert.deepEqual(parseCell(col("equipment", "category"), "Gondola"), { ok: true, value: "Gondola" });
  assert.deepEqual(parseCell(col("units", "areaSqm"), "1,250.5"), { ok: true, value: 1250.5 });
  assert.equal(parseCell(col("buildings", "floors"), "2.5").ok, false);
  assert.deepEqual(parseCell(col("equipment", "critical"), "y"), { ok: true, value: true });
  assert.equal(parseCell(col("equipment", "critical"), "maybe").ok, false);
  assert.deepEqual(parseCell(col("units", "floor"), ""), { ok: true, value: null });
  assert.equal(parseCell(col("units", "code"), " ").ok, false);
});

test("parseRow collects every error of a row", () => {
  const r = parseRow("meters", { building: "A", code: "", meterClass: "Main", multiplier: "-2" });
  assert.equal(r.errors.length, 3);
});

test("CSV, semicolon and pasted tab-separated text", () => {
  assert.deepEqual(splitDelimited('﻿a,b\r\n"x, y","say ""hi"""\r\n'), [["a", "b"], ["x, y", 'say "hi"']]);
  assert.deepEqual(splitDelimited("a\tb\n1\t2"), [["a", "b"], ["1", "2"]]);
  assert.deepEqual(splitDelimited("a;b\n1;2\n"), [["a", "b"], ["1", "2"]]);
});

test("CSV cells that look like formulas are written as text and read back unchanged", () => {
  const csv = toCsvTable([["Name", "Notes"], ["=HYPERLINK(\"http://x\")", "-5"], ["@SUM(A1)", "+1 call"]]);
  assert.ok(csv.includes("'=HYPERLINK") && csv.includes("'@SUM") && csv.includes("'+1 call") && csv.includes(",-5"));
  assert.deepEqual(splitDelimited(csv), [["Name", "Notes"], ['=HYPERLINK("http://x")', "-5"], ["@SUM(A1)", "+1 call"]]);
});
