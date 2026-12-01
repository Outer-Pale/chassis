-- chassis:no-transaction
create index concurrently t_id_idx on t (id);
create index concurrently t_id_idx2 on t (id);
