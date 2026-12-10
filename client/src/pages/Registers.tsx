// Registers & logs: the dataset registers behind the dashboards (concern slips, breakdown log, PM sheet …),
// each with grid editing and CSV import/export. The catalogs (buildings, units, equipment, meters) are on Configuration.
import { useSearchParams } from "react-router-dom";
import { DATASETS, DATASET_BY_KEY, type DatasetKey } from "@pmd/shared";
import DataEntry from "./DataEntry";

const isKey = (s: string | null): s is DatasetKey => !!s && s !== "ar" && s in DATASET_BY_KEY;

export default function Registers() {
  const [params, setParams] = useSearchParams();
  const asked = params.get("ds");
  const remembered = sessionStorage.getItem("pmd.register");
  const ds: DatasetKey = isKey(asked) ? asked : isKey(remembered) ? remembered : DATASETS[0].key;
  const go = (k: DatasetKey) => { sessionStorage.setItem("pmd.register", k); setParams({ ds: k }); };
  return (
    <div className="cfg">
      <aside className="cfgnav" aria-label="Registers and logs">
        <h2>Registers &amp; logs</h2>
        {DATASETS.map((d) => (
          <button key={d.key} className={"reg" + (ds === d.key ? " on" : "")} onClick={() => go(d.key)}>{d.label}</button>
        ))}
      </aside>
      <section className="cfgbody">
        <DataEntry key={ds} dsKey={ds} />
      </section>
    </div>
  );
}
