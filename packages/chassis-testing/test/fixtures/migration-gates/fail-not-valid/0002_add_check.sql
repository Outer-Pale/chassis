set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table examples add constraint name_not_empty check (name <> '');
