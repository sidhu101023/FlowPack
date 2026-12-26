-- FlowPack persistence foundation. This migration creates metadata tables only.
-- Local files and document contents are never stored in these tables.

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  full_name text check (full_name is null or length(full_name) <= 160),
  email text check (email is null or length(email) <= 320),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.workflows (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (length(trim(name)) between 1 and 160),
  description text check (description is null or length(description) <= 4000),
  workflow_definition jsonb not null check (jsonb_typeof(workflow_definition) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id)
);

create table public.executions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  workflow_id uuid references public.workflows(id) on delete set null,
  status text not null default 'pending' check (status in ('pending','planning','awaiting_approval','running','paused','retrying','completed','failed','cancelled')),
  target_path text check (target_path is null or (length(target_path) <= 1024 and target_path !~ '^(?:[A-Za-z]:[\\/]|/|\\\\)')),
  user_instruction text not null check (length(trim(user_instruction)) between 1 and 4000),
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  error_message text check (error_message is null or length(error_message) <= 2000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint executions_workflow_owner_fk foreign key (workflow_id, user_id) references public.workflows(id, user_id) on delete set null (workflow_id)
);

-- The composite owner reference above prevents an execution from linking to another user's workflow.

create table public.execution_steps (
  id uuid primary key default gen_random_uuid(),
  execution_id uuid not null references public.executions(id) on delete cascade,
  step_number integer not null check (step_number > 0),
  tool_name text not null check (length(trim(tool_name)) between 1 and 120),
  tool_arguments jsonb not null default '{}'::jsonb check (jsonb_typeof(tool_arguments) = 'object'),
  status text not null default 'pending' check (status in ('pending','running','awaiting_approval','retrying','completed','failed','cancelled','blocked')),
  result_summary text check (result_summary is null or length(result_summary) <= 1000),
  error_message text check (error_message is null or length(error_message) <= 1000),
  attempt_count integer not null default 0 check (attempt_count between 0 and 100),
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  unique (execution_id, step_number)
);

create table public.execution_events (
  id uuid primary key default gen_random_uuid(),
  execution_id uuid not null references public.executions(id) on delete cascade,
  event_type text not null check (event_type in ('execution_started','planning_started','plan_created','approval_requested','approval_granted','step_started','step_completed','step_failed','retry_started','execution_paused','execution_resumed','execution_cancelled','execution_completed')),
  message text not null check (length(trim(message)) between 1 and 1200),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now()
);

create table public.audit_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  execution_id uuid references public.executions(id) on delete set null,
  action text not null check (length(trim(action)) between 1 and 120),
  resource text not null check (length(trim(resource)) between 1 and 500),
  approval_status text check (approval_status is null or approval_status in ('not_required','pending','approved','denied','blocked')),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz not null default now()
);

create table public.user_workspaces (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  workspace_name text not null check (length(trim(workspace_name)) between 1 and 120),
  workspace_identifier text not null check (workspace_identifier ~ '^[A-Za-z0-9_-]{1,160}$'),
  permissions jsonb not null default '{}'::jsonb check (jsonb_typeof(permissions) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, workspace_identifier)
);

create table public.execution_snapshots (
  id uuid primary key default gen_random_uuid(),
  execution_id uuid not null references public.executions(id) on delete cascade,
  step_number integer not null check (step_number >= 0),
  state_data jsonb not null check (jsonb_typeof(state_data) = 'object'),
  created_at timestamptz not null default now()
);

-- Keep profiles synchronized from Supabase Auth without exposing privileged user admin APIs.
create function public.create_flowpack_profile_for_auth_user()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into public.profiles (id, full_name, email)
  values (
    new.id,
    nullif(left(coalesce(new.raw_user_meta_data ->> 'full_name', new.raw_user_meta_data ->> 'name', ''), 160), ''),
    nullif(left(coalesce(new.email, ''), 320), '')
  )
  on conflict (id) do update set full_name = excluded.full_name, email = excluded.email, updated_at = now();
  return new;
end;
$$;
revoke all on function public.create_flowpack_profile_for_auth_user() from public, anon, authenticated;
create trigger flowpack_auth_user_profile_created
after insert on auth.users
for each row execute function public.create_flowpack_profile_for_auth_user();
create trigger flowpack_auth_user_profile_updated
after update of email, raw_user_meta_data on auth.users
for each row execute function public.create_flowpack_profile_for_auth_user();

create function public.flowpack_touch_updated_at()
returns trigger language plpgsql set search_path = public, pg_temp
as $$ begin new.updated_at = now(); return new; end; $$;
create trigger profiles_touch_updated_at before update on public.profiles for each row execute function public.flowpack_touch_updated_at();
create trigger workflows_touch_updated_at before update on public.workflows for each row execute function public.flowpack_touch_updated_at();
create trigger executions_touch_updated_at before update on public.executions for each row execute function public.flowpack_touch_updated_at();
create trigger user_workspaces_touch_updated_at before update on public.user_workspaces for each row execute function public.flowpack_touch_updated_at();

create function public.flowpack_enforce_execution_status_transition()
returns trigger language plpgsql set search_path = public, pg_temp
as $$
declare allowed boolean := false;
begin
  if new.status = old.status then return new; end if;
  allowed := case old.status
    when 'pending' then new.status in ('planning','cancelled','failed')
    when 'planning' then new.status in ('awaiting_approval','running','failed','cancelled')
    when 'awaiting_approval' then new.status in ('running','cancelled','failed')
    when 'running' then new.status in ('awaiting_approval','paused','retrying','completed','failed','cancelled')
    when 'paused' then new.status in ('running','cancelled','failed')
    when 'retrying' then new.status in ('running','failed','cancelled')
    else false
  end;
  if not allowed then raise exception 'Invalid execution status transition: % -> %', old.status, new.status using errcode = '23514'; end if;
  return new;
end;
$$;
create trigger executions_status_transition before update of status on public.executions for each row execute function public.flowpack_enforce_execution_status_transition();

create index workflows_user_updated_idx on public.workflows (user_id, updated_at desc);
create index executions_user_created_idx on public.executions (user_id, created_at desc);
create index executions_workflow_idx on public.executions (workflow_id) where workflow_id is not null;
create index executions_user_status_idx on public.executions (user_id, status, created_at desc);
create index execution_steps_execution_number_idx on public.execution_steps (execution_id, step_number);
create index execution_events_execution_created_idx on public.execution_events (execution_id, created_at);
create index audit_logs_user_created_idx on public.audit_logs (user_id, created_at desc);
create index audit_logs_execution_idx on public.audit_logs (execution_id) where execution_id is not null;
create index user_workspaces_user_updated_idx on public.user_workspaces (user_id, updated_at desc);
create index execution_snapshots_execution_step_created_idx on public.execution_snapshots (execution_id, step_number, created_at);

alter table public.profiles enable row level security;
alter table public.workflows enable row level security;
alter table public.executions enable row level security;
alter table public.execution_steps enable row level security;
alter table public.execution_events enable row level security;
alter table public.audit_logs enable row level security;
alter table public.user_workspaces enable row level security;
alter table public.execution_snapshots enable row level security;

create policy profiles_select_own on public.profiles for select to authenticated using (id = (select auth.uid()));
create policy profiles_update_own on public.profiles for update to authenticated using (id = (select auth.uid())) with check (id = (select auth.uid()));

create policy workflows_select_own on public.workflows for select to authenticated using (user_id = (select auth.uid()));
create policy workflows_insert_own on public.workflows for insert to authenticated with check (user_id = (select auth.uid()));
create policy workflows_update_own on public.workflows for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy workflows_delete_own on public.workflows for delete to authenticated using (user_id = (select auth.uid()));

create policy executions_select_own on public.executions for select to authenticated using (user_id = (select auth.uid()));
create policy executions_insert_own on public.executions for insert to authenticated with check (user_id = (select auth.uid()) and (workflow_id is null or exists (select 1 from public.workflows w where w.id = workflow_id and w.user_id = (select auth.uid()))));
create policy executions_update_own on public.executions for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()) and (workflow_id is null or exists (select 1 from public.workflows w where w.id = workflow_id and w.user_id = (select auth.uid()))));
create policy executions_delete_own on public.executions for delete to authenticated using (user_id = (select auth.uid()));

create policy execution_steps_select_own on public.execution_steps for select to authenticated using (exists (select 1 from public.executions e where e.id = execution_id and e.user_id = (select auth.uid())));
create policy execution_steps_insert_own on public.execution_steps for insert to authenticated with check (exists (select 1 from public.executions e where e.id = execution_id and e.user_id = (select auth.uid())));
create policy execution_steps_update_own on public.execution_steps for update to authenticated using (exists (select 1 from public.executions e where e.id = execution_id and e.user_id = (select auth.uid()))) with check (exists (select 1 from public.executions e where e.id = execution_id and e.user_id = (select auth.uid())));
create policy execution_steps_delete_own on public.execution_steps for delete to authenticated using (exists (select 1 from public.executions e where e.id = execution_id and e.user_id = (select auth.uid())));

create policy execution_events_select_own on public.execution_events for select to authenticated using (exists (select 1 from public.executions e where e.id = execution_id and e.user_id = (select auth.uid())));
create policy execution_events_insert_own on public.execution_events for insert to authenticated with check (exists (select 1 from public.executions e where e.id = execution_id and e.user_id = (select auth.uid())));
create policy execution_events_update_own on public.execution_events for update to authenticated using (exists (select 1 from public.executions e where e.id = execution_id and e.user_id = (select auth.uid()))) with check (exists (select 1 from public.executions e where e.id = execution_id and e.user_id = (select auth.uid())));
create policy execution_events_delete_own on public.execution_events for delete to authenticated using (exists (select 1 from public.executions e where e.id = execution_id and e.user_id = (select auth.uid())));

create policy audit_logs_select_own on public.audit_logs for select to authenticated using (user_id = (select auth.uid()));
create policy audit_logs_insert_own on public.audit_logs for insert to authenticated with check (user_id = (select auth.uid()) and (execution_id is null or exists (select 1 from public.executions e where e.id = execution_id and e.user_id = (select auth.uid()))));
-- Intentionally no authenticated UPDATE or DELETE policy for append-oriented audit records.

create policy user_workspaces_select_own on public.user_workspaces for select to authenticated using (user_id = (select auth.uid()));
create policy user_workspaces_insert_own on public.user_workspaces for insert to authenticated with check (user_id = (select auth.uid()));
create policy user_workspaces_update_own on public.user_workspaces for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy user_workspaces_delete_own on public.user_workspaces for delete to authenticated using (user_id = (select auth.uid()));

create policy execution_snapshots_select_own on public.execution_snapshots for select to authenticated using (exists (select 1 from public.executions e where e.id = execution_id and e.user_id = (select auth.uid())));
create policy execution_snapshots_insert_own on public.execution_snapshots for insert to authenticated with check (exists (select 1 from public.executions e where e.id = execution_id and e.user_id = (select auth.uid())));
create policy execution_snapshots_update_own on public.execution_snapshots for update to authenticated using (exists (select 1 from public.executions e where e.id = execution_id and e.user_id = (select auth.uid()))) with check (exists (select 1 from public.executions e where e.id = execution_id and e.user_id = (select auth.uid())));
create policy execution_snapshots_delete_own on public.execution_snapshots for delete to authenticated using (exists (select 1 from public.executions e where e.id = execution_id and e.user_id = (select auth.uid())));

grant select, update on public.profiles to authenticated;
grant select, insert, update, delete on public.workflows, public.executions, public.execution_steps, public.execution_events, public.user_workspaces, public.execution_snapshots to authenticated;
grant select, insert on public.audit_logs to authenticated;
