-- The template's examples table: tenant first in the key, RLS on (not forced), one tenant policy.
create table examples (
  tenant_id text not null,
  id uuid not null default gen_random_uuid(),
  version bigint not null default 1,
  name text not null,
  primary key (tenant_id, id)
);
alter table examples enable row level security;
create policy tenant on examples using (tenant_id = current_setting('chassis.tenant_id')) with check (tenant_id = current_setting('chassis.tenant_id'));
-- A view runs as its owner, so it reads examples without the tenant policy.
create view examples_report as select tenant_id, name from examples;
create materialized view examples_snapshot as select tenant_id, name from examples;
