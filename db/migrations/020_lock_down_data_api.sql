-- ============================================================
-- 020: Supabase Data API lezárása
--
-- Az alkalmazás az adatbázist kizárólag szerveroldalról, Drizzle-lel éri el
-- (DATABASE_URL, `postgres` szerepkör: tulajdonos + BYPASSRLS). A böngésző
-- a Supabase klienst csak bejelentkezésre használja, táblát nem olvas.
--
-- Eddig a public séma táblái RLS nélkül, teljes anon/authenticated
-- jogosultsággal voltak kitéve a Data API-n (PostgREST/GraphQL): a
-- böngészőben látható publishable kulccsal bárki olvashatta és írhatta
-- volna őket (pl. settlement_contracts.access_token / password_hash).
--
-- Lépések:
--   1. RLS bekapcsolása minden public táblán (policy nélkül = tiltás az
--      anon / authenticated szerepkörnek; a postgres és service_role
--      szerepkör BYPASSRLS, így az app működése nem változik).
--   2. A nézetek security_invoker módra állítása (a hívó jogaival futnak,
--      nem a tulajdonoséval – különben megkerülnék az RLS-t).
--   3. anon / authenticated jogok visszavonása a public séma tábláin,
--      nézetein, szekvenciáin, és az alapértelmezett jogosultságoké is,
--      hogy új tábla se kerüljön ki automatikusan.
--
-- Futtatás: DATABASE_URL=... node scripts/migrate-020.mjs
-- Idempotens, bármikor újrafuttatható.
-- ============================================================

BEGIN;

-- 1. RLS minden public táblán
DO $$
DECLARE t record;
BEGIN
  FOR t IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t.relname);
  END LOOP;
END $$;

-- 2. Nézetek: a hívó jogaival fussanak
DO $$
DECLARE v record;
BEGIN
  FOR v IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'v'
  LOOP
    EXECUTE format('ALTER VIEW public.%I SET (security_invoker = true)', v.relname);
  END LOOP;
END $$;

-- 3. Data API szerepkörök jogainak visszavonása
REVOKE ALL ON ALL TABLES    IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM anon, authenticated;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON TABLES    FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON FUNCTIONS FROM anon, authenticated;

COMMIT;
