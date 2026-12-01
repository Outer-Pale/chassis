-- Broken on purpose: a service migration that gives the app role its update right on the outbox back.
do $$
begin
  execute format('grant update on chassis_outbox to %I', current_database() || '_app');
end $$;
