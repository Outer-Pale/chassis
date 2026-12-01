-- Broken: a unique key without the tenant, so a name in one tenant blocks it in another.
create table examples (
  tenant_id text not null,
  id uuid not null default gen_random_uuid(),
  version bigint not null default 1,
  name text not null,
  primary key (tenant_id, id),
  unique (name)
);
alter table examples enable row level security;
alter table examples force row level security;
create policy tenant on examples using (tenant_id = current_setting('chassis.tenant_id')) with check (tenant_id = current_setting('chassis.tenant_id'));
