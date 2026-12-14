// Small Excel (.xlsx) reader and writer for the bulk upload sheets. An .xlsx file is a zip of XML
// parts; we only need cell values (no formulas, formats or charts), so this stays tiny.
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";

export type Cell = string | number | boolean | null;

const NS_MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const NS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

const parseXml = (s: string) => new DOMParser().parseFromString(s, "application/xml");
const all = (n: Document | Element, name: string) => Array.from(n.getElementsByTagNameNS("*", name));
const textOf = (n: Element) => all(n, "t").map((t) => t.textContent ?? "").join("");

/** "C12" -> column index 2. */
function colIndex(ref: string) {
  let n = 0;
  for (const ch of ref.replace(/\d+$/, "")) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Reads every sheet of a workbook as rows of cells. Dates come back as Excel serial numbers. */
export function readXlsx(buf: ArrayBuffer): { name: string; rows: Cell[][] }[] {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(buf));
  } catch {
    throw new Error("This is not an Excel .xlsx file. Save it as .xlsx or .csv and try again (old .xls files are not supported).");
  }
  const get = (p: string) => (files[p] ? strFromU8(files[p]) : null);
  const wb = get("xl/workbook.xml");
  if (!wb) throw new Error("This file has no workbook in it. Save it as .xlsx or .csv and try again.");
  const rels = parseXml(get("xl/_rels/workbook.xml.rels") ?? "<Relationships/>");
  const target = new Map(all(rels, "Relationship").map((r) => [r.getAttribute("Id"), r.getAttribute("Target") ?? ""]));
  const sst = get("xl/sharedStrings.xml");
  const shared = sst ? all(parseXml(sst), "si").map(textOf) : [];
  return all(parseXml(wb), "sheet").map((s) => {
    const rid = s.getAttributeNS(NS_REL, "id") ?? s.getAttribute("r:id") ?? "";
    let t = target.get(rid) ?? "";
    t = t.startsWith("/") ? t.slice(1) : "xl/" + t.replace(/^\.\//, "");
    const xml = get(t);
    const rows: Cell[][] = [];
    if (xml) {
      for (const r of all(parseXml(xml), "row")) {
        const ri = Number(r.getAttribute("r")) - 1;
        const row: Cell[] = (rows[ri >= 0 ? ri : rows.length] = []);
        all(r, "c").forEach((c, i) => {
          const ref = c.getAttribute("r");
          const ci = ref ? colIndex(ref) : i;
          const type = c.getAttribute("t");
          const v = all(c, "v")[0]?.textContent ?? "";
          let val: Cell = null;
          if (type === "s") val = shared[Number(v)] ?? "";
          else if (type === "inlineStr") val = textOf(c);
          else if (type === "str" || type === "e") val = v;
          else if (type === "b") val = v === "1";
          else if (v !== "") val = Number(v);
          row[ci] = val;
        });
      }
    }
    for (let i = 0; i < rows.length; i++) rows[i] ??= [];
    return { name: s.getAttribute("name") ?? "Sheet", rows: rows.map((r) => Array.from(r, (x) => x ?? null)) };
  });
}

export interface SheetOut {
  name: string;
  rows: Cell[][];
  /** Column widths in characters. */
  widths?: number[];
  /** Makes the first row bold and keeps it in view. */
  header?: boolean;
  /** Drop-down lists: column index -> allowed values. */
  lists?: Record<number, readonly string[]>;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
const colName = (i: number) => { let s = ""; for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; };

function sheetXml(s: SheetOut) {
  const rows = s.rows.map((r, ri) => {
    const cells = r.map((v, ci) => {
      if (v == null || v === "") return "";
      const ref = `${colName(ci)}${ri + 1}`, st = s.header && ri === 0 ? ' s="1"' : "";
      if (typeof v === "number") return `<c r="${ref}"${st}><v>${v}</v></c>`;
      if (typeof v === "boolean") return `<c r="${ref}"${st} t="b"><v>${v ? 1 : 0}</v></c>`;
      return `<c r="${ref}"${st} t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
    }).join("");
    return `<row r="${ri + 1}">${cells}</row>`;
  }).join("");
  const pane = s.header ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' : "";
  const cols = s.widths?.length ? `<cols>${s.widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("")}</cols>` : "";
  const lists = Object.entries(s.lists ?? {}).filter(([, v]) => v.join(",").length < 250);
  const dv = lists.length
    ? `<dataValidations count="${lists.length}">${lists.map(([c, v]) => `<dataValidation type="list" allowBlank="1" showErrorMessage="1" sqref="${colName(+c)}2:${colName(+c)}5001"><formula1>"${esc(v.join(","))}"</formula1></dataValidation>`).join("")}</dataValidations>`
    : "";
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="${NS_MAIN}" xmlns:r="${NS_REL}">${pane}${cols}<sheetData>${rows}</sheetData>${dv}</worksheet>`;
}

/** Builds an .xlsx file. */
export function writeXlsx(sheets: SheetOut[]): Blob {
  const n = sheets.length;
  const ct = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("")}</Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  const wb = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="${NS_MAIN}" xmlns:r="${NS_REL}"><sheets>${sheets.map((s, i) => `<sheet name="${esc(s.name.replace(/[\\/?*[\]:]/g, " ").slice(0, 31))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("")}</sheets></workbook>`;
  const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}<Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="${NS_MAIN}"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf fontId="0"/><xf fontId="1" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(ct), "_rels/.rels": strToU8(rootRels), "xl/workbook.xml": strToU8(wb),
    "xl/_rels/workbook.xml.rels": strToU8(wbRels), "xl/styles.xml": strToU8(styles),
  };
  sheets.forEach((s, i) => (files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(sheetXml(s))));
  return new Blob([zipSync(files)], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
}

export function download(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
