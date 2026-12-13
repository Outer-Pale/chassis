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
-- Permissive policies are OR-ed: this one lets every tenant read every row.
create policy everyone_reads on examples for select using (true);
-- A restrictive policy only narrows access, so it is fine.
create policy named_only on examples as restrictive using (name <> '');
