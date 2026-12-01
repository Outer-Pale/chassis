-- chassis:no-transaction
set lock_timeout = '5s';
set statement_timeout = '30s';
create index concurrently examples_name_idx on examples (name);
create index concurrently examples_id_idx on examples (id);
