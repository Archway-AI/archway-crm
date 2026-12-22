DO $$
DECLARE
  backup_role text := COALESCE(NULLIF(current_setting('crm.backup_role', true), ''), 'crm_backup');
  backup_password text := NULLIF(current_setting('crm.backup_password', true), '');
BEGIN
  IF backup_password IS NULL OR length(backup_password) < 16 THEN
    RAISE EXCEPTION 'crm.backup_password must contain at least 16 characters';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = backup_role) THEN
    EXECUTE format('CREATE ROLE %I LOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L', backup_role, backup_password);
  ELSE
    EXECUTE format('ALTER ROLE %I LOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L', backup_role, backup_password);
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), backup_role);
  EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', backup_role);
  EXECUTE format('GRANT SELECT ON ALL TABLES IN SCHEMA public TO %I', backup_role);
END $$;
