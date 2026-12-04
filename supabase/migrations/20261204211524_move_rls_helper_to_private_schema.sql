-- ============================================================
-- Move the RLS helper out of the API-exposed `public` schema.
--
-- public.is_client_member() was SECURITY DEFINER and callable by anyone
-- through /rest/v1/rpc/is_client_member (Supabase security advisor
-- lints 0028 / 0029). RLS policies still need it, so it moves to a
-- `private` schema that PostgREST doesn't expose, executable only by
-- signed-in users (whose RLS checks call it).
-- ============================================================

create schema if not exists private;
revoke all on schema private from public;
grant usage on schema private to authenticated;

create or replace function private.is_client_member(target_client_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.client_members
    where client_id = target_client_id
      and user_id = (select auth.uid())
  );
$$;

revoke all on function private.is_client_member(uuid) from public, anon;
grant execute on function private.is_client_member(uuid) to authenticated;

alter policy "clients_select_member" on public.clients
  using (private.is_client_member(id));

alter policy "events_select_member" on public.events
  using (private.is_client_member(client_id));

alter policy "opt_outs_select_member" on public.opt_outs
  using (private.is_client_member(client_id));

drop function public.is_client_member(uuid);
