-- chassis:global
set local lock_timeout = '5s';
set local statement_timeout = '30s';

-- Event tables (design checkpoint 4.2). The outbox column names are the connector's contract (table.fields.additional.placement).
-- Constant attributes are not columns, except ce_specversion (erratum of 26 Nov 2026): no ce_source, no content_type.
create table chassis_outbox (
  seq bigint generated always as identity primary key,
  id uuid not null unique,
  kind text not null check (kind in ('event', 'command', 'audit')),
  topic text not null,
  aggregatetype text,
  aggregateid text not null,
  type text not null,
  payload jsonb not null,
  ce_subject text not null,
  ce_time timestamptz not null default now(),
  ce_dataschema text not null,
  ce_tenantid text not null,
  ce_aggregateversion bigint,
  ce_correlationid text,
  ce_causationid text,
  ce_traceparent text,
  ce_authtype text not null,
  ce_authid text not null,
  ce_authclaims text,
  ce_specversion text not null default '1.0'
);

create unique index chassis_outbox_version on chassis_outbox
  (ce_tenantid, aggregatetype, aggregateid, ce_aggregateversion) where kind = 'event';

create table chassis_heartbeat (
  id int primary key,
  at timestamptz not null
);

create publication chassis_outbox_pub for table chassis_outbox, chassis_heartbeat with (publish = 'insert, update');

create table chassis_inbox (
  subscriber text not null,
  source text not null,
  id text not null,
  received_at timestamptz not null default now(),
  primary key (subscriber, source, id)
);

create table chassis_parked (
  subscriber text not null,
  partition_key text not null,
  topic text not null,
  kafka_partition int not null,
  kafka_offset bigint not null,
  headers jsonb not null,
  body jsonb not null,
  attempts int not null,
  last_error text,
  parked_at timestamptz not null default now(),
  primary key (subscriber, partition_key, topic, kafka_partition, kafka_offset)
);

create table chassis_delivery (
  subscriber text not null,
  topic text not null,
  kafka_partition int not null,
  kafka_offset bigint not null,
  deliveries int not null,
  primary key (subscriber, topic, kafka_partition, kafka_offset)
);

do $$
begin
  -- Debezium's role reads the outbox and writes the heartbeat, and nothing else.
  execute format('grant select on chassis_outbox, chassis_heartbeat to %I', current_database() || '_cdc');
  execute format('grant insert, update on chassis_heartbeat to %I', current_database() || '_cdc');
  -- A published outbox row is never rewritten: Debezium ignores deletes and warns on updates.
  execute format('revoke update, delete, truncate on chassis_outbox from %I', current_database() || '_app');
end $$;
