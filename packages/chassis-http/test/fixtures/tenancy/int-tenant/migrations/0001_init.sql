-- Broken: the tenant is a uuid, not text.
create table examples (
  tenant_id uuid not null,
  id uuid not null default gen_random_uuid(),
  version bigint not null default 1,
  name text not null,
  primary key (tenant_id, id)
);
alter table examples enable row level security;
alter table examples force row level security;
create policy tenant on examples using (tenant_id::text = current_setting('chassis.tenant_id')) with check (tenant_id::text = current_setting('chassis.tenant_id'));
