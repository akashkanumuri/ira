-- Rows the system creates for the client at signing are not client writes: the payment-pause guard skips them.
-- (Applied with the full private.scope_on_accept() body that sets sigma.system_write around its inserts.)
create or replace function private.client_write_needs_open()
 returns trigger language plpgsql security definer set search_path to ''
as $function$
begin
  if coalesce(current_setting('sigma.system_write', true), '') = 'on' then return new; end if;
  if private.current_client_id() is not null and not private.client_project_open(new.project_id) then
    raise exception 'Your project is paused. Please check Billing & contract.' using errcode = 'P0001';
  end if;
  return new;
end $function$;
