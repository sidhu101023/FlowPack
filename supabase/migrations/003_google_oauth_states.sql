-- Phase 2 Google OAuth: persistent single-use OAuth state and encrypted PKCE verifier storage.
-- Ensures replay protection works across multiple backend instances without touching google_connections.
-- Locked down exclusively to backend service_role.

create table public.google_oauth_states (
  nonce text primary key check (length(nonce) >= 16 and length(nonce) <= 128),
  user_id uuid not null references auth.users(id) on delete cascade,
  encrypted_code_verifier text not null check (length(encrypted_code_verifier) > 0),
  encryption_iv text not null check (length(encryption_iv) > 0),
  encryption_auth_tag text not null check (length(encryption_auth_tag) > 0),
  encryption_algorithm text not null default 'aes-256-gcm' check (encryption_algorithm = 'aes-256-gcm'),
  encryption_version integer not null default 1 check (encryption_version > 0),
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create index google_oauth_states_user_expires_idx
  on public.google_oauth_states (user_id, expires_at);

alter table public.google_oauth_states enable row level security;

revoke all on table public.google_oauth_states from public, anon, authenticated;
grant select, insert, delete on table public.google_oauth_states to service_role;
