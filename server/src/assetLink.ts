// Breakdown log and PM sheet rows point at an Equipment record (data.asset_id). This resolves and checks
// that link for rows coming from the grid or a CSV, and keeps the row's asset text equal to the record's label.
import { ASSET_LINKED, assetLabel, type DatasetKey, type Row } from "@pmd/shared";
import { prisma } from "./db.ts";

type Lite = { id: string; tag: string; name: string; property: string };

/**
 * Sets asset_id and the asset label on each row, in place. Returns one error (or null) per row.
 * A row may give asset_id (picked from the list) or only text: an exact tag, name or "TAG · Name" in the same building
 * links it. Other text is kept as is: not every breakdown or PM task is on a piece of equipment (e.g. a clogged drain line).
 */
export async function linkAssets(key: DatasetKey, rows: Row[]): Promise<(string | null)[]> {
  if (!ASSET_LINKED.includes(key)) return rows.map(() => null);
  const props = [...new Set(rows.map((r) => r.property))];
  const list: Lite[] = (await prisma.asset.findMany({ where: { property: { name: { in: props } } }, select: { id: true, tag: true, name: true, property: { select: { name: true } } } }))
    .map((a) => ({ id: a.id, tag: a.tag, name: a.name, property: a.property.name }));
  return rows.map((r) => {
    const text = (r.asset || "").trim();
    if (r.asset_id) {
      const a = list.find((x) => x.id === r.asset_id);
      if (!a || a.property !== r.property) return `that equipment is not in ${r.property}; pick it again`;
      r.asset = assetLabel(a);
      return null;
    }
    delete r.asset_id;
    if (!text) return null;
    const t = text.toLowerCase(), tagPart = t.split(" · ")[0];
    const mine = list.filter((x) => x.property === r.property);
    let hits = mine.filter((x) => x.tag.toLowerCase() === tagPart || assetLabel(x).toLowerCase() === t);
    if (!hits.length) hits = mine.filter((x) => x.name.toLowerCase() === t);
    if (hits.length !== 1) return null; // free text, or a name shared by several items: left unlinked
    r.asset_id = hits[0].id;
    r.asset = assetLabel(hits[0]);
    return null;
  });
}
