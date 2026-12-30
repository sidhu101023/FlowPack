-- Phase 2 Google Integration: secure encrypted credential storage.
-- Stores AES-256-GCM encrypted OAuth credentials per FlowPack user.
-- Normal authenticated users have NO direct access; only the backend service_role may read/write.

create table public.google_connections (
  user_id uuid primary key references auth.users(id) on delete cascade,
  encrypted_credentials text not null check (length(encrypted_credentials) > 0),
  encryption_iv text not null check (length(encryption_iv) > 0),
  encryption_auth_tag text not null check (length(encryption_auth_tag) > 0),
  encryption_algorithm text not null default 'aes-256-gcm' check (encryption_algorithm = 'aes-256-gcm'),
  encryption_version integer not null default 1 check (encryption_version > 0),
  status text not null default 'connected' check (status in ('connected', 'revoked', 'expired', 'error')),
  scopes text[] not null default '{}'::text[],
  has_refresh_token boolean not null default false,
  token_expires_at timestamptz,
  google_email text check (google_email is null or length(google_email) <= 320),
  google_account_id text check (google_account_id is null or length(google_account_id) <= 128),
  last_refreshed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger google_connections_touch_updated_at
  before update on public.google_connections
  for each row execute function public.flowpack_touch_updated_at();

alter table public.google_connections enable row level security;

-- Lock down encrypted credential records completely from public, anon, and authenticated roles.
-- Intentionally NO RLS policies are created for anon or authenticated users.
revoke all on table public.google_connections from public, anon, authenticated;
grant select, insert, update, delete on table public.google_connections to service_role;
