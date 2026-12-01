create table if not exists widgets (
  tenant_id text not null,
  id uuid not null default gen_random_uuid(),
  primary key (tenant_id, id)
);
