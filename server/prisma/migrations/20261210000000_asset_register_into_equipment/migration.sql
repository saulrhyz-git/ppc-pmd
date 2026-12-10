-- One equipment list. The old "Asset register" (DatasetRow rows with dataset 'ar') duplicated the
-- Equipment catalog (table "Asset"). Every register row is folded into Equipment:
--   * a row whose tag already exists in Equipment (case ignored) is that asset;
--   * otherwise a row whose building + name match an asset is that asset;
--   * otherwise a new asset is created (a tag is made up when the row had none).
-- Matched assets only get blanks filled in (category, location, critical); nothing is overwritten.
-- The register rows are kept, renamed to dataset 'ar-moved', so nothing is lost.

CREATE TEMP TABLE ar_src AS
SELECT dr.id AS row_id,
       p.id AS property_id,
       NULLIF(btrim(COALESCE(dr.data->>'asset_tag', '')), '') AS tag,
       left(btrim(COALESCE(dr.data->>'asset', '')), 200) AS name,
       left(btrim(COALESCE(dr.data->>'category', '')), 60) AS category,
       left(btrim(COALESCE(dr.data->>'location', '')), 200) AS location,
       (btrim(COALESCE(dr.data->>'critical', '')) ILIKE 'y%') AS critical,
       btrim(COALESCE(dr.data->>'status', '')) AS raw_status,
       COALESCE(NULLIF(btrim(p.code), ''), NULLIF(upper(left(regexp_replace(p.name, '[^A-Za-z0-9]', '', 'g'), 3)), ''), 'EQ') AS prefix,
       dr."createdAt" AS created_at
FROM "DatasetRow" dr
JOIN "Property" p ON p.name = dr.property
WHERE dr.dataset = 'ar' AND btrim(COALESCE(dr.data->>'asset', '')) <> '';

-- 1. Same tag already in Equipment (same building): fill blanks.
UPDATE "Asset" a SET
  category = CASE WHEN a.category = '' THEN s.category ELSE a.category END,
  location = CASE WHEN a.location = '' THEN s.location ELSE a.location END,
  critical = a.critical OR s.critical,
  "updatedAt" = CURRENT_TIMESTAMP
FROM ar_src s
WHERE s.tag IS NOT NULL AND lower(a.tag) = lower(s.tag) AND a."propertyId" = s.property_id;

-- 2. No tag match: same building and same name: fill blanks.
UPDATE "Asset" a SET
  category = CASE WHEN a.category = '' THEN s.category ELSE a.category END,
  location = CASE WHEN a.location = '' THEN s.location ELSE a.location END,
  critical = a.critical OR s.critical,
  "updatedAt" = CURRENT_TIMESTAMP
FROM ar_src s
WHERE a."propertyId" = s.property_id AND lower(a.name) = lower(s.name)
  AND (s.tag IS NULL OR NOT EXISTS (SELECT 1 FROM "Asset" x WHERE lower(x.tag) = lower(s.tag)));

-- 3. Everything else becomes a new asset (one per tag, or per building + name when untagged).
INSERT INTO "Asset" (id, tag, "propertyId", name, category, location, critical, status, notes, "createdAt", "updatedAt")
SELECT DISTINCT ON (COALESCE(lower(s.tag), s.property_id || '|' || lower(s.name)))
       'ar' || s.row_id,
       left(COALESCE(s.tag, s.prefix || '-' || upper(right(s.row_id, 6))), 60),
       s.property_id,
       CASE WHEN length(s.name) < 2 THEN s.name || ' (asset)' ELSE s.name END,
       s.category,
       s.location,
       s.critical,
       CASE lower(s.raw_status) WHEN 'down' THEN 'Down' WHEN 'standby' THEN 'Standby' WHEN 'retired' THEN 'Retired' ELSE 'In service' END,
       CASE WHEN s.raw_status <> '' AND lower(s.raw_status) NOT IN ('in service', 'down', 'standby', 'retired')
            THEN 'Status in the old asset register: ' || s.raw_status ELSE '' END,
       s.created_at,
       CURRENT_TIMESTAMP
FROM ar_src s
WHERE NOT (s.tag IS NOT NULL AND EXISTS (SELECT 1 FROM "Asset" x WHERE lower(x.tag) = lower(s.tag)))
  AND NOT EXISTS (SELECT 1 FROM "Asset" x WHERE x."propertyId" = s.property_id AND lower(x.name) = lower(s.name))
ORDER BY COALESCE(lower(s.tag), s.property_id || '|' || lower(s.name)), s.created_at, s.row_id
ON CONFLICT (tag) DO NOTHING;

-- 4. Retire the register itself (rows kept for the record).
UPDATE "DatasetRow" SET dataset = 'ar-moved' WHERE dataset = 'ar';
DROP TABLE ar_src;
