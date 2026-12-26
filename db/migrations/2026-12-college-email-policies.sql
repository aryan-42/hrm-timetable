-- Require a real college account wherever a roll number grants access.
-- Before this:
--   * a look-alike domain (uh25001@notxim.edu.in) counted as a college account
--   * uh25001@gmail.com could register a device for UH25001's notifications
-- Gmail could not reach overrides or publish_log, but only because the approvers
-- table has its own rule; these policies now check for themselves.
-- Safe to run more than once.
begin;

create or replace function public.is_xim_email()
returns boolean language sql stable as $$
  -- the @ and dots matter: a bare '%xim.edu.in' also accepts notxim.edu.in
  select coalesce(auth.jwt() ->> 'email', '') ~* '@([a-z0-9-]+\.)*xim\.edu\.in$'
$$;

drop policy if exists "overrides_update" on public.overrides;
create policy "overrides_update" on public.overrides
  for update to authenticated
  using (
    public.is_xim_email()
    and exists (select 1 from public.approvers a
                where a.roll = upper(split_part(coalesce(auth.jwt() ->> 'email',''),'@',1)))
  );

drop policy if exists publish_log_read_approver on public.publish_log;
create policy publish_log_read_approver on public.publish_log
  for select to authenticated
  using (public.is_xim_email()
         and exists (select 1 from public.approvers a
                     where a.roll = upper(split_part(coalesce(auth.jwt() ->> 'email',''),'@',1))));

drop policy if exists push_subs_own on public.push_subscriptions;
create policy push_subs_own on public.push_subscriptions
  for all to authenticated
  using      (public.is_xim_email()
              and roll = upper(split_part(coalesce(auth.jwt() ->> 'email',''),'@',1)))
  with check (public.is_xim_email()
              and roll = upper(split_part(coalesce(auth.jwt() ->> 'email',''),'@',1)));

commit;

-- Expect exactly: overrides_insert, overrides_public_read, overrides_update,
-- publish_log_read_approver, push_subs_own. Any extra row is an older rule that
-- may still allow access.
select tablename, policyname, cmd from pg_policies
where schemaname = 'public' and tablename in ('overrides','publish_log','push_subscriptions')
order by 1, 2;
