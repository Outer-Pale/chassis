create table if not exists widget_notes (
  tenant_id text not null,
  id uuid not null default gen_random_uuid(),
  primary key (tenant_id, id)
);
