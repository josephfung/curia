-- 136_drop_executive_profile_tables.sql
--
-- #2839 drops the executive profile tables. The principal's writing voice lives in the
-- pinned document /shared/principal/writing-style.md (ADR-071). v0.46.0 (#2837) shipped a
-- boot step that converted each install's profile into that document, and the tables were
-- kept one release so an install that skipped a release still had its data when that step
-- ran. This ships once every known install has booted on v0.46.0 (confirmed on #2839), so
-- the step and the tables go together.
--
-- The downgrade recreates the tables empty (migration 029's schema): the dropped rows are
-- not restored. An install rolled back to v0.46.0 with no writing style document gets
-- 'no-profile' from the boot step, the same as a fresh install.

-- Up Migration

DROP TABLE IF EXISTS public.executive_profile_current;
DROP TABLE IF EXISTS public.executive_profile_versions;

-- Down Migration

CREATE TABLE IF NOT EXISTS public.executive_profile_versions (
  id          SERIAL PRIMARY KEY,
  version     INTEGER NOT NULL UNIQUE,
  config      JSONB NOT NULL,
  changed_by  TEXT NOT NULL,
  note        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.executive_profile_current (
  singleton   BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton = TRUE),
  version_id  INTEGER NOT NULL REFERENCES public.executive_profile_versions(id),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
