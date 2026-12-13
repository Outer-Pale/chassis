-- The template's examples table: tenant first in the key, RLS on and forced, one tenant policy.
create table examples (
  tenant_id text not null,
  id uuid not null default gen_random_uuid(),
  version bigint not null default 1,
  name text not null,
  primary key (tenant_id, id)
);
alter table examples enable row level security;
alter table examples force row level security;
create policy tenant on examples using (tenant_id = current_setting('chassis.tenant_id')) with check (tenant_id = current_setting('chassis.tenant_id'));
-- security_invoker (written as 1): the view reads as the caller, so the tenant policy applies.
create view examples_report with (security_invoker = 1) as select tenant_id, name from examples;
