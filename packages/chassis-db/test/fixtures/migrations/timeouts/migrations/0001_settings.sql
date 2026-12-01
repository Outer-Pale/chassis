create table recorded (name text not null, value text not null);
insert into recorded values ('lock_timeout', current_setting('lock_timeout'));
insert into recorded values ('statement_timeout', current_setting('statement_timeout'));
