-- Breakdown log (b) and PM sheet (pm) rows now link to an Equipment record through data.asset_id.
-- Link existing rows whose Asset text matches exactly one asset in the same building
-- (by tag, by "TAG · Name", or else by name). Rows that match none or several stay as text until edited.
WITH cand AS (
  SELECT r.id AS row_id, a.id AS asset_id, a.tag || ' · ' || a.name AS label,
         CASE WHEN lower(a.tag) = lower(btrim(r.data->>'asset'))
                OR lower(a.tag || ' · ' || a.name) = lower(btrim(r.data->>'asset')) THEN 1 ELSE 2 END AS rank
  FROM "DatasetRow" r
  JOIN "Property" p ON p.name = r.property
  JOIN "Asset" a ON a."propertyId" = p.id
  WHERE r.dataset IN ('b', 'pm')
    AND COALESCE(r.data->>'asset_id', '') = ''
    AND btrim(COALESCE(r.data->>'asset', '')) <> ''
    AND (lower(a.tag) = lower(btrim(r.data->>'asset'))
      OR lower(a.tag || ' · ' || a.name) = lower(btrim(r.data->>'asset'))
      OR lower(a.name) = lower(btrim(r.data->>'asset')))
),
best AS (
  SELECT row_id, min(rank) AS rank FROM cand GROUP BY row_id
),
one AS (
  SELECT c.row_id, min(c.asset_id) AS asset_id, min(c.label) AS label
  FROM cand c JOIN best b ON b.row_id = c.row_id AND b.rank = c.rank
  GROUP BY c.row_id
  HAVING count(*) = 1
)
UPDATE "DatasetRow" r
SET data = jsonb_set(jsonb_set(r.data, '{asset_id}', to_jsonb(one.asset_id)), '{asset}', to_jsonb(one.label)),
    "updatedAt" = CURRENT_TIMESTAMP
FROM one
WHERE r.id = one.row_id;
