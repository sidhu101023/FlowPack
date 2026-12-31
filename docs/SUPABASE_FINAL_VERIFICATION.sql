-- FlowPack live schema verification. Read-only; safe to run in Supabase SQL Editor.
-- This script does not create, alter, or delete database objects or rows.

-- 1. Confirm the ten expected public tables and their RLS flags.
WITH expected(table_name) AS (
  VALUES
    ('profiles'),
    ('workflows'),
    ('executions'),
    ('execution_steps'),
    ('execution_events'),
    ('audit_logs'),
    ('user_workspaces'),
    ('execution_snapshots'),
    ('google_connections'),
    ('google_oauth_states')
)
SELECT
  e.table_name,
  c.relkind,
  c.relrowsecurity AS rls_enabled,
  c.relforcerowsecurity AS force_rls
FROM expected e
LEFT JOIN pg_namespace n ON n.nspname = 'public'
LEFT JOIN pg_class c
  ON c.relnamespace = n.oid
 AND c.relname = e.table_name
ORDER BY e.table_name;

-- 2. Inspect every column, nullability, and default expression.
SELECT table_name, ordinal_position, column_name, data_type,
       is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name IN (
    'profiles', 'workflows', 'executions', 'execution_steps',
    'execution_events', 'audit_logs', 'user_workspaces',
    'execution_snapshots', 'google_connections', 'google_oauth_states'
  )
ORDER BY table_name, ordinal_position;

-- 3. Inspect primary keys, foreign keys, unique constraints, and checks.
SELECT
  tc.table_name,
  tc.constraint_name,
  tc.constraint_type,
  cc.check_clause,
  kcu.column_name,
  ccu.table_name AS referenced_table,
  ccu.column_name AS referenced_column
FROM information_schema.table_constraints tc
LEFT JOIN information_schema.check_constraints cc
  ON cc.constraint_catalog = tc.constraint_catalog
 AND cc.constraint_schema = tc.constraint_schema
 AND cc.constraint_name = tc.constraint_name
LEFT JOIN information_schema.key_column_usage kcu
  ON kcu.constraint_catalog = tc.constraint_catalog
 AND kcu.constraint_schema = tc.constraint_schema
 AND kcu.constraint_name = tc.constraint_name
 AND kcu.table_name = tc.table_name
LEFT JOIN information_schema.constraint_column_usage ccu
  ON ccu.constraint_catalog = tc.constraint_catalog
 AND ccu.constraint_schema = tc.constraint_schema
 AND ccu.constraint_name = tc.constraint_name
WHERE tc.table_schema = 'public'
  AND tc.table_name IN (
    'profiles', 'workflows', 'executions', 'execution_steps',
    'execution_events', 'audit_logs', 'user_workspaces',
    'execution_snapshots', 'google_connections', 'google_oauth_states'
  )
ORDER BY tc.table_name, tc.constraint_name, kcu.ordinal_position;

-- 4. Inspect RLS policy roles, commands, USING expressions, and WITH CHECK expressions.
SELECT schemaname, tablename, policyname, permissive,
       roles, cmd, qual, with_check
FROM pg_policies
WHERE schemaname = 'public'
  AND tablename IN (
    'profiles', 'workflows', 'executions', 'execution_steps',
    'execution_events', 'audit_logs', 'user_workspaces',
    'execution_snapshots', 'google_connections', 'google_oauth_states'
  )
ORDER BY tablename, policyname;

-- 5. Inspect indexes, including primary-key and unique indexes.
SELECT schemaname, tablename, indexname, indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND tablename IN (
    'profiles', 'workflows', 'executions', 'execution_steps',
    'execution_events', 'audit_logs', 'user_workspaces',
    'execution_snapshots', 'google_connections', 'google_oauth_states'
  )
ORDER BY tablename, indexname;

-- 6. Inspect user-defined triggers and the functions each trigger executes.
SELECT
  n.nspname AS schema_name,
  c.relname AS table_name,
  t.tgname AS trigger_name,
  pg_get_triggerdef(t.oid, true) AS trigger_definition,
  pn.nspname AS function_schema,
  p.proname AS function_name,
  pg_get_functiondef(p.oid) AS function_definition
FROM pg_trigger t
JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_proc p ON p.oid = t.tgfoid
JOIN pg_namespace pn ON pn.oid = p.pronamespace
WHERE NOT t.tgisinternal
  AND n.nspname = 'public'
  AND c.relname IN (
    'profiles', 'workflows', 'executions', 'execution_steps',
    'execution_events', 'audit_logs', 'user_workspaces',
    'execution_snapshots', 'google_connections', 'google_oauth_states'
  )
ORDER BY c.relname, t.tgname;

-- 7. Show explicit grants recorded by information_schema.
SELECT table_name, grantee, privilege_type
FROM information_schema.role_table_grants
WHERE table_schema = 'public'
  AND table_name IN (
    'profiles', 'workflows', 'executions', 'execution_steps',
    'execution_events', 'audit_logs', 'user_workspaces',
    'execution_snapshots', 'google_connections', 'google_oauth_states'
  )
  AND grantee IN ('anon', 'authenticated', 'service_role')
ORDER BY table_name, grantee, privilege_type;

-- 8. Report effective table privileges for the three application roles.
WITH expected(table_name) AS (
  VALUES
    ('profiles'), ('workflows'), ('executions'), ('execution_steps'),
    ('execution_events'), ('audit_logs'), ('user_workspaces'),
    ('execution_snapshots'), ('google_connections'), ('google_oauth_states')
), roles(role_name) AS (
  VALUES ('anon'), ('authenticated'), ('service_role')
), privileges(privilege_name) AS (
  VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')
)
SELECT
  e.table_name,
  r.role_name,
  p.privilege_name,
  CASE
    WHEN to_regclass(format('%I.%I', 'public', e.table_name)) IS NULL THEN NULL
    ELSE has_table_privilege(
      r.role_name,
      format('%I.%I', 'public', e.table_name),
      p.privilege_name
    )
  END AS effective_privilege
FROM expected e
CROSS JOIN roles r
CROSS JOIN privileges p
ORDER BY e.table_name, r.role_name, p.privilege_name;
