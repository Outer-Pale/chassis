-- chassis:no-transaction
-- one statement; an index built concurrently cannot run inside a transaction
create index concurrently t_id_idx on t (id);
