create table things (
  tenant_id text not null,
  id uuid not null default gen_random_uuid(),
  version bigint not null default 1,
  name text not null,
  primary key (tenant_id, id)
);
alter table things enable row level security;
alter table things force row level security;
create policy tenant on things using (tenant_id = current_setting('chassis.tenant_id')) with check (tenant_id = current_setting('chassis.tenant_id'));
