-- migrations/0001_init.sql  (runs inside the runner's own BEGIN/COMMIT)
set local lock_timeout = '5s';
set local statement_timeout = '30s';

create table examples (
  tenant_id text not null,
  id uuid not null default uuidv7(),
  version bigint not null default 1,
  name text not null, extra text,
  primary key (tenant_id, id)
);
alter table examples enable row level security;
create policy tenant_isolation on examples
  using (tenant_id = current_setting('chassis.tenant_id'))
  with check (tenant_id = current_setting('chassis.tenant_id'));
