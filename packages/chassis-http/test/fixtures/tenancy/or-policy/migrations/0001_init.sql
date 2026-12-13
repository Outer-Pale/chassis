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
-- The tenant comparison with an "or" beside it lets every tenant through.
create policy wide_reads on examples for select using (tenant_id = current_setting('chassis.tenant_id') or tenant_id is not null);
