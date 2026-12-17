/**
 * Service-to-service API keys (ADR 0007). One row per issued key; a consumer
 * (`name`) can hold two live keys while it rotates. The table holds no tenant
 * data and is readable only with RLS bypassed, so a tenant-scoped request can
 * never list or read keys.
 *
 * `secret_digest` is HMAC-SHA256(API_KEY_PEPPER, secret). Secrets are 256-bit
 * random values, so a keyed fast digest is enough; the plaintext is never
 * stored.
 */
export const name = "0006_api_clients";

export const sql = `
create table api_client (
  key_id text primary key check (key_id ~ '^[0-9a-f]{16}$'),
  name text not null check (name ~ '^[a-z0-9][a-z0-9._-]{0,62}$'),
  environment text not null,
  secret_digest bytea not null,
  roles text[] not null check (cardinality(roles) > 0 and roles <@ array['service', 'x3m_admin']),
  allowed_publishers text[],
  allowed_routes text[],
  rate_limit_per_minute integer check (rate_limit_per_minute between 1 and 1000000),
  created_by text not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  last_used_at timestamptz
);
create index api_client_name_idx on api_client (name);

alter table api_client enable row level security;
alter table api_client force row level security;
create policy api_client_system_only on api_client
  using (current_setting('app.bypass_rls', true) = 'on')
  with check (current_setting('app.bypass_rls', true) = 'on');
`;
