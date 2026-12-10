-- 029_crm_secure_objects_feed_views.sql
-- crm_secure_objects() (001) revokes service_role from EVERY crm_* object each time a migration calls it, so the
-- brain's read views crm_feed_contacts / crm_feed_deals (020) lost their service_role SELECT after every later
-- migration (028 had to grant it back by hand). From now on the function grants service_role SELECT back on every
-- crm_feed_* VIEW right after its revoke: SELECT only, views only, nothing else changes.
-- brain_* views (027, 028) never match 'crm\_%', so the function never touched them.
-- Safe to run again. Ends by calling the function once, which restores the two feed grants now.

begin;

create or replace function public.crm_secure_objects()
returns void
language plpgsql
set search_path = ''
as $$
declare
  r record;
begin
  for r in
    select c.relname, c.relkind
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relname like 'crm\_%' and c.relkind in ('r', 'p', 'v', 'S')
  loop
    execute format('revoke all on public.%I from public, anon, authenticated, service_role', r.relname);
    if r.relkind in ('r', 'p') then
      execute format('alter table public.%I enable row level security', r.relname);
      execute format('grant select, insert, update, delete on public.%I to crm_app', r.relname);
    elsif r.relkind = 'S' then
      execute format('grant usage, select on sequence public.%I to crm_app', r.relname);
    elsif r.relname like 'crm\_feed\_%' then
      -- The brain's read-only views (020): the brain reads them with the service_role key.
      execute format('grant select on public.%I to service_role', r.relname);
    end if;
  end loop;

  -- Trigger functions fire without EXECUTE; nobody calls crm_* functions directly.
  for r in
    select p.oid::regprocedure as fn
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname like 'crm\_%'
  loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', r.fn);
  end loop;
end;
$$;

select public.crm_secure_objects();

commit;
