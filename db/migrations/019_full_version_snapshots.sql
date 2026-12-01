-- ============================================================
-- 019: Teljes verzió-pillanatképek a delta-tárolás helyett
--
-- Eddig egy gyerekverzió csak a szülőhöz képesti változást tárolta
-- (módosított / új sorok + is_deleted "sírkő" sorok), a teljes tartalmat
-- rekurzív ős-bejárással kellett összerakni.
--
-- A migráció után MINDEN verzió a saját teljes tétel- és fejezetlistáját
-- tárolja. A versions.parent_id csak a származást (melyik verzióból
-- készült) jelöli, a tartalom olvasásához nincs rá szükség.
--
-- Lépések:
--   1. Az örökölt (ős-verzióból jövő) tételek és fejezetek bemásolása
--      minden verzióba – pontosan azzal a tartalommal, amit a régi
--      rekonstrukció adott (legközelebbi ős nyer).
--   2. A sírkő (is_deleted = true) sorok törlése.
--   3. Esetleges duplikátumok kiszűrése, egyedi indexek.
--   4. Az is_deleted oszlopok eldobása, v_version_totals nézet újraépítése.
--
-- Futtatás: DATABASE_URL=... node scripts/migrate-019.mjs
-- FONTOS: a migrációt és az új alkalmazásverzió telepítését együtt kell
-- elvégezni (a régi kód az is_deleted oszlopra hivatkozik).
-- ============================================================

BEGIN;

-- 1a. Örökölt tételek bemásolása --------------------------------
WITH RECURSIVE chain AS (
  -- (cél verzió, ős verzió, távolság)
  SELECT v.id AS target_id, v.id AS ancestor_id, 0 AS depth
  FROM versions v
  UNION ALL
  SELECT c.target_id, p.parent_id, c.depth + 1
  FROM chain c
  JOIN versions p ON p.id = c.ancestor_id
  WHERE p.parent_id IS NOT NULL AND c.depth < 1000
),
ranked AS (
  SELECT
    c.target_id,
    c.depth,
    bi.item_code, bi.sequence_no, bi.item_number, bi.name, bi.quantity, bi.unit,
    bi.material_unit_price, bi.fee_unit_price, bi.notes, bi.section_code,
    bi.alternative_of_item_code, bi.is_deleted,
    ROW_NUMBER() OVER (
      PARTITION BY c.target_id, bi.item_code
      ORDER BY c.depth ASC, bi.id DESC
    ) AS rn
  FROM chain c
  JOIN budget_items bi ON bi.version_id = c.ancestor_id
)
INSERT INTO budget_items (
  version_id, item_code, sequence_no, item_number, name, quantity, unit,
  material_unit_price, fee_unit_price, notes, section_code,
  alternative_of_item_code, is_deleted
)
SELECT
  target_id, item_code, sequence_no, item_number, name, quantity, unit,
  material_unit_price, fee_unit_price, notes, section_code,
  alternative_of_item_code, FALSE
FROM ranked
WHERE rn = 1 AND depth > 0 AND NOT is_deleted;

-- 1b. Örökölt fejezetek bemásolása ------------------------------
WITH RECURSIVE chain AS (
  SELECT v.id AS target_id, v.id AS ancestor_id, 0 AS depth
  FROM versions v
  UNION ALL
  SELECT c.target_id, p.parent_id, c.depth + 1
  FROM chain c
  JOIN versions p ON p.id = c.ancestor_id
  WHERE p.parent_id IS NOT NULL AND c.depth < 1000
),
ranked AS (
  SELECT
    c.target_id,
    c.depth,
    bs.section_code, bs.parent_section_code, bs.name, bs.sequence_no, bs.is_deleted,
    ROW_NUMBER() OVER (
      PARTITION BY c.target_id, bs.section_code
      ORDER BY c.depth ASC, bs.id DESC
    ) AS rn
  FROM chain c
  JOIN budget_sections bs ON bs.version_id = c.ancestor_id
)
INSERT INTO budget_sections (version_id, section_code, parent_section_code, name, sequence_no, is_deleted)
SELECT target_id, section_code, parent_section_code, name, sequence_no, FALSE
FROM ranked
WHERE rn = 1 AND depth > 0 AND NOT is_deleted;

-- 2. Sírkő sorok törlése -----------------------------------------
DELETE FROM budget_items    WHERE is_deleted;
DELETE FROM budget_sections WHERE is_deleted;

-- 3. Duplikátumok (azonos verzión belül azonos kód) – a legutóbbi sor marad
DELETE FROM budget_items a
USING budget_items b
WHERE a.version_id = b.version_id
  AND a.item_code  = b.item_code
  AND a.id < b.id;

DELETE FROM budget_sections a
USING budget_sections b
WHERE a.version_id   = b.version_id
  AND a.section_code = b.section_code
  AND a.id < b.id;

-- 4. Szerkezet: is_deleted eldobása, indexek, nézet ------------------
DROP VIEW IF EXISTS v_version_totals;

ALTER TABLE budget_items    DROP COLUMN IF EXISTS is_deleted;
ALTER TABLE budget_sections DROP COLUMN IF EXISTS is_deleted;

DROP INDEX IF EXISTS idx_budget_items_version_item;
DROP INDEX IF EXISTS idx_budget_items_version_id;
CREATE UNIQUE INDEX IF NOT EXISTS uq_budget_items_version_item
  ON budget_items(version_id, item_code);

DROP INDEX IF EXISTS idx_budget_sections_version_id;
CREATE UNIQUE INDEX IF NOT EXISTS uq_budget_sections_version_section
  ON budget_sections(version_id, section_code);

COMMENT ON TABLE budget_items IS
  'Költségvetési tételek. Minden verzió a saját teljes tétellistáját tárolja; item_code azonosítja ugyanazt a tételt a verziók között.';
COMMENT ON TABLE budget_sections IS
  'Költségvetési fejezetek. Minden verzió a saját teljes fejezetlistáját tárolja.';
COMMENT ON COLUMN versions.parent_id IS
  'Származás: melyik verzióból készült. A tartalom nem öröklődik, minden verzió önálló.';

-- Verzió összesítő nézet (alternatív tételek nélkül)
CREATE VIEW v_version_totals AS
SELECT
    v.id             AS version_id,
    v.version_name,
    b.id             AS budget_id,
    b.name           AS budget_name,
    p.project_code,
    p.name           AS project_name,
    COUNT(bi.id) FILTER (WHERE bi.alternative_of_item_code IS NULL)                       AS item_count,
    SUM((bi.material_unit_price + bi.fee_unit_price) * bi.quantity)
        FILTER (WHERE bi.alternative_of_item_code IS NULL)                                 AS total_price,
    v.version_type,
    SUM(bi.material_unit_price * bi.quantity) FILTER (WHERE bi.alternative_of_item_code IS NULL) AS material_total,
    SUM(bi.fee_unit_price * bi.quantity)      FILTER (WHERE bi.alternative_of_item_code IS NULL) AS fee_total
FROM versions v
JOIN budgets b   ON b.id = v.budget_id
JOIN projects p  ON p.id = b.project_id
LEFT JOIN budget_items bi ON bi.version_id = v.id
GROUP BY v.id, v.version_name, v.version_type, b.id, b.name, p.project_code, p.name;

COMMIT;

ANALYZE budget_items;
ANALYZE budget_sections;
