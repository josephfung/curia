-- 135_drop_executive_profile_skill.sql
--
-- #2838 deletes the `executive-profile` bundle and its two tools (`executive-profile-get`,
-- `executive-profile-update`): the principal's writing voice now lives in the pinned
-- document /shared/principal/writing-style.md (#2837). Every install enrolled the bundle
-- from registry-defaults.yaml, and reconcile enrolled its members, so drop all three
-- registry rows. Otherwise each boot warns about ghosts and the console's Capabilities
-- page lists an entry the operator can only clear by hand (same cleanup as 114 and 134).
-- A fresh install never enrolls them: registry-defaults.yaml no longer lists the bundle.
--
-- The profile tables themselves (executive_profile_current / _versions) are untouched:
-- the #2837 boot migration still reads them, and #2839 drops them.
--
-- The downgrade restores the rows DISABLED, marked installed_by 'migration:135'. The up
-- migration does not keep the operator's prior enablement flags, so restoring them enabled
-- could reopen agent access to the stored profile an operator had turned off. The old code
-- tolerates disabled entries; the operator re-enables them explicitly.

-- Up Migration

DELETE FROM tool_registry WHERE name IN ('executive-profile-get', 'executive-profile-update');
DELETE FROM skill_registry WHERE name = 'executive-profile';

-- Down Migration

INSERT INTO skill_registry (name, enabled, installed_by)
VALUES ('executive-profile', false, 'migration:135')
ON CONFLICT (name) DO NOTHING;

INSERT INTO tool_registry (name, enabled, installed_by)
VALUES
  ('executive-profile-get', false, 'migration:135'),
  ('executive-profile-update', false, 'migration:135')
ON CONFLICT (name) DO NOTHING;
