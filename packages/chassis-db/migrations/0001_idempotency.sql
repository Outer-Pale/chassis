-- chassis:global
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Idempotency keys (design checkpoint 4.5). One table per service database; pruned after 24 h, after the skeleton.
create table chassis_idempotency (
  tenant_id text not null,
  caller_sub text not null,
  client_id text not null,
  route text not null,
  key text not null,
  request_hash text not null,
  response_status int,
  response_headers jsonb,
  response_body jsonb,
  created_at timestamptz not null default now(),
  primary key (tenant_id, caller_sub, client_id, route, key)
);
