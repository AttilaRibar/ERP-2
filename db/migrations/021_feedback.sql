-- ============================================================
-- 021: Felhasználói visszajelzések (hibajelzés / fejlesztési javaslat)
--
-- A felső sáv „Visszajelzés” gombjával a felhasználók hibát vagy
-- fejlesztési javaslatot küldhetnek leírással és képernyőképekkel.
--
--   feedback              – maga a visszajelzés (ki, mit, mikor, milyen
--                           környezetben; állapot és admin megjegyzés)
--   feedback_attachments  – a csatolt képek metaadatai; maguk a fájlok a
--                           Supabase Storage "budget-files" bucketjében,
--                           a feedback/ előtag alatt vannak
--   v_feedback_overview   – áttekintő nézet közvetlen SQL-lekérdezéshez
--
-- A 020-as migráció szerint minden public tábla RLS-sel védett, és a
-- Data API szerepkörök (anon, authenticated) nem érhetik el.
--
-- Futtatás: DATABASE_URL=... node scripts/migrate-021.mjs
-- Idempotens, bármikor újrafuttatható.
-- ============================================================

BEGIN;

CREATE TABLE IF NOT EXISTS feedback (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',
  user_id TEXT NOT NULL,
  user_email TEXT NOT NULL DEFAULT '',
  user_name TEXT NOT NULL DEFAULT '',
  context JSONB,
  admin_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT feedback_kind_check CHECK (kind IN ('bug', 'improvement')),
  CONSTRAINT feedback_status_check CHECK (status IN ('new', 'in_progress', 'resolved', 'rejected')),
  CONSTRAINT feedback_title_check CHECK (char_length(title) BETWEEN 1 AND 200),
  CONSTRAINT feedback_description_check CHECK (char_length(description) BETWEEN 1 AND 10000)
);

CREATE INDEX IF NOT EXISTS idx_feedback_status_created ON feedback (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feedback_user_created ON feedback (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS feedback_attachments (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  feedback_id BIGINT NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  file_size BIGINT NOT NULL DEFAULT 0,
  content_type TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_feedback_attachments_feedback_id ON feedback_attachments (feedback_id);

COMMENT ON TABLE feedback IS
  'Felhasználói visszajelzések (hibajelzés / fejlesztési javaslat) a felső sáv Visszajelzés gombjáról.';
COMMENT ON COLUMN feedback.kind IS 'bug = hibajelzés, improvement = fejlesztési javaslat';
COMMENT ON COLUMN feedback.status IS 'new = új, in_progress = folyamatban, resolved = megoldva, rejected = elutasítva';
COMMENT ON COLUMN feedback.user_id IS 'Supabase auth.users.id (a beküldő)';
COMMENT ON COLUMN feedback.context IS 'Beküldéskori környezet: aktív fül, URL, böngésző, ablakméret, időzóna.';
COMMENT ON COLUMN feedback_attachments.file_path IS 'Supabase Storage kulcs a budget-files bucketben (feedback/...).';

CREATE OR REPLACE VIEW v_feedback_overview AS
SELECT
  f.id,
  f.created_at,
  CASE f.kind WHEN 'bug' THEN 'Hibajelzés' ELSE 'Fejlesztési javaslat' END AS tipus,
  CASE f.status
    WHEN 'new' THEN 'Új'
    WHEN 'in_progress' THEN 'Folyamatban'
    WHEN 'resolved' THEN 'Megoldva'
    ELSE 'Elutasítva'
  END AS allapot,
  f.title AS cim,
  f.description AS leiras,
  NULLIF(f.user_name, '') AS bekuldo_nev,
  f.user_email AS bekuldo_email,
  f.context ->> 'activeTab' AS aktiv_ful,
  f.admin_note,
  COUNT(a.id)::int AS kepek_szama,
  COALESCE(array_agg(a.file_path ORDER BY a.id) FILTER (WHERE a.id IS NOT NULL), '{}') AS kep_utvonalak
FROM feedback f
LEFT JOIN feedback_attachments a ON a.feedback_id = f.id
GROUP BY f.id;

-- Data API lezárás (lásd 020)
ALTER TABLE feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE feedback_attachments ENABLE ROW LEVEL SECURITY;
ALTER VIEW v_feedback_overview SET (security_invoker = true);

DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON public.feedback, public.feedback_attachments, public.v_feedback_overview FROM %I', r);
    END IF;
  END LOOP;
END $$;

COMMIT;
