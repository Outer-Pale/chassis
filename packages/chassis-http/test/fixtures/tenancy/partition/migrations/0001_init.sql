-- A partition does not take its parent's row-level security.
create table events_log (
  tenant_id text not null,
  id uuid not null default gen_random_uuid(),
  version bigint not null default 1,
  primary key (tenant_id, id)
) partition by list (tenant_id);
alter table events_log enable row level security;
create policy tenant on events_log using (tenant_id = current_setting('chassis.tenant_id')) with check (tenant_id = current_setting('chassis.tenant_id'));
create table events_log_default partition of events_log default;
