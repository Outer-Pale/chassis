-- The service's first migration. Once released it is never edited: add 0002_<name>.sql instead.
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- The example aggregate. Every tenant-owned table has `tenant_id text not null` first in its primary key,
-- row-level security, and the tenant policy, all in the migration that creates it.
create table examples (
  tenant_id text not null,
  id uuid not null default uuidv7(),
  version bigint not null default 1,
  name text not null,
  primary key (tenant_id, id)
);
alter table examples enable row level security;
create policy tenant_isolation on examples
  using (tenant_id = current_setting('chassis.tenant_id'))
  with check (tenant_id = current_setting('chassis.tenant_id'));
