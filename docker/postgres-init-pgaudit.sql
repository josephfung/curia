-- Enable pgAudit extension.
-- This script runs once on first database initialization (via /docker-entrypoint-initdb.d/).
-- pgAudit must already be loaded via shared_preload_libraries (set in compose command args).
--
-- All pgaudit.* runtime settings (log, log_parameter, log_relation, role) are configured
-- via compose command args, not ALTER SYSTEM. This keeps configuration in one place.
-- Only session logging is used (pgaudit.log=write,ddl).
CREATE EXTENSION IF NOT EXISTS pgaudit;

-- Create the role that pgaudit.role (set in compose command args) names. It holds no
-- grants, so pgAudit's object-level auditing is inactive. Tampering with audit_log is
-- caught by its hash chain and immutable trigger, not by pgAudit.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pgaudit_role') THEN
    CREATE ROLE pgaudit_role NOLOGIN;
  END IF;
END
$$;
