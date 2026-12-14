-- Contract scope of work → deliverables, upgraded to the agency work-tracker format.
-- Per row: section (category), week window, first-draft week, key team (assigned_team), what the client provides,
-- and which earlier rows it builds on. Signing turns weeks into dates and requests the client's items.
-- A finished contract is closed by the client's sign-off. Nothing existing is removed or rewritten.

alter table public.deliverables
  add column if not exists week_from int,
  add column if not exists week_to int,
  add column if not exists first_draft_week int,
  add column if not exists first_draft_due date,
  add column if not exists first_draft_at timestamptz,
  add column if not exists client_provides text[] not null default '{}',
  add column if not exists depends_on uuid[] not null default '{}';

alter table public.deliverables
  add constraint deliverables_weeks_valid check (
    (week_from is null or week_from between 1 and 104)
    and (week_to is null or (week_to between 1 and 104 and (week_from is null or week_to >= week_from)))
    and (first_draft_week is null or (first_draft_week between 1 and 104 and (week_to is null or first_draft_week <= week_to)))
  );

alter table public.contracts
  add column if not exists completion_requested_at timestamptz,
  add column if not exists completion_requested_by uuid,
  add column if not exists completion_returned_reason text,
  add column if not exists completed_at timestamptz,
  add column if not exists completed_signer text;

-- Reusable scope templates (e.g. "Restaurant brand identity — 7 weeks").
create table if not exists public.scope_templates (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(btrim(name)) between 2 and 120),
  description text check (description is null or length(description) <= 500),
  rows jsonb not null default '[]' check (jsonb_typeof(rows) = 'array'),
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  archived_at timestamptz
);
alter table public.scope_templates enable row level security;
revoke all on public.scope_templates from anon, authenticated;
grant select on public.scope_templates to authenticated;
create policy scope_templates_select on public.scope_templates for select to authenticated
  using (private.has_permission('contract.create') and archived_at is null);
create policy members_only on public.scope_templates as restrictive for all to authenticated
  using ((select private.is_member())) with check ((select private.is_member()));

-- First draft shared with the client: remember when (first time only).
create or replace function private.deliverable_first_draft()
 returns trigger language plpgsql set search_path to ''
as $f$
begin
  if new.status = 'Awaiting Client Review' and old.status is distinct from new.status and new.first_draft_at is null then
    new.first_draft_at := now();
  end if;
  return new;
end $f$;
create trigger trg_deliverable_first_draft before update of status on public.deliverables
  for each row execute function private.deliverable_first_draft();

-- What is frozen into the contract version and shown to the client.
create or replace function private.contract_scope_rows(p_contract_id uuid)
 returns jsonb language sql stable security definer set search_path to ''
as $f$
  select coalesce(jsonb_agg(jsonb_build_object(
           'no', d.deliverable_number, 'task', d.name, 'scope', d.description, 'handover', to_jsonb(d.handover),
           'quantity', d.quantity, 'unit', d.unit, 'timeline', d.timeline, 'drafts', d.included_drafts,
           'section', d.category, 'week_from', d.week_from, 'week_to', d.week_to, 'first_draft_week', d.first_draft_week,
           'team', d.assigned_team, 'client_provides', to_jsonb(d.client_provides),
           'depends_on', (select coalesce(jsonb_agg(x.name order by x.sort_order), '[]'::jsonb)
                            from public.deliverables x where x.id = any(d.depends_on)))
         order by d.sort_order, d.deliverable_number), '[]'::jsonb)
    from public.deliverables d join public.contracts k on k.id = p_contract_id
   where d.project_id = k.project_id and d.status = 'Draft' and d.deleted_at is null
     and (d.contract_id is null or d.contract_id = k.id)
$f$;

create or replace function private.deliverable_scope(d public.deliverables)
 returns jsonb language sql immutable set search_path to ''
as $f$
  select jsonb_build_object('name', d.name, 'description', d.description, 'category', d.category,
    'quantity', d.quantity, 'unit', d.unit, 'timeline', d.timeline, 'start_date', d.start_date,
    'due_date', d.due_date, 'weightage', d.weightage, 'dependencies', d.dependencies,
    'week_from', d.week_from, 'week_to', d.week_to, 'first_draft_week', d.first_draft_week,
    'first_draft_due', d.first_draft_due, 'client_provides', d.client_provides, 'team', d.assigned_team)
$f$;

-- Save the scope rows. Each row may carry a "key" (its id, or a temporary key for a new row) and
-- "depends_on": keys of other rows in this same scope.
create or replace function public.staff_scope_save(p_contract_id uuid, p_rows jsonb)
 returns integer language plpgsql security definer set search_path to ''
as $f$
declare k public.contracts; r jsonb; i int := 0; v_id uuid; v_next int; v_keys jsonb := '{}'; v_wf int; v_wt int; v_fd int;
  v_ids uuid[] := '{}';
begin
  select * into k from public.contracts where id = p_contract_id and deleted_at is null for update;
  perform private.require(found, 'Contract not found');
  perform private.require(private.has_permission('contract.create'), 'You are not allowed to edit contracts');
  perform private.require(k.status in ('Draft','Declined'), 'The scope is locked while the client reviews the contract. Create a revised version to change it.');
  perform private.require(jsonb_typeof(p_rows) = 'array' and jsonb_array_length(p_rows) <= 200, 'Invalid scope');

  select coalesce(max(nullif(regexp_replace(deliverable_number, '\D', '', 'g'), '')::int), 0) into v_next
    from public.deliverables where project_id = k.project_id;

  for r in select * from jsonb_array_elements(p_rows) loop
    i := i + 1;
    perform private.require(length(btrim(coalesce(r->>'task', ''))) between 2 and 200, format('Row %s: give the deliverable a name', i));
    perform private.require(length(coalesce(r->>'scope', '')) <= 5000, format('Row %s: key activities are too long', i));
    perform private.require(coalesce((r->>'quantity')::numeric, 1) >= 0, format('Row %s: quantity cannot be negative', i));
    perform private.require(coalesce((r->>'drafts')::int, 3) between 1 and 20, format('Row %s: drafts must be 1 to 20', i));
    v_wf := nullif(r->>'week_from', '')::int; v_wt := nullif(r->>'week_to', '')::int; v_fd := nullif(r->>'first_draft_week', '')::int;
    if v_wt is null then v_wt := v_wf; end if;
    perform private.require(v_wf is null or v_wf between 1 and 104, format('Row %s: weeks run from 1 to 104', i));
    perform private.require(v_wt is null or (v_wf is not null and v_wt >= v_wf and v_wt <= 104), format('Row %s: the end week must be on or after the start week', i));
    perform private.require(v_fd is null or (v_fd >= 1 and (v_wt is null or v_fd <= v_wt)), format('Row %s: the first draft must fall inside its weeks', i));
    perform private.require(length(coalesce(r->>'section', '')) <= 80 and length(coalesce(r->>'team', '')) <= 300, format('Row %s: section or team is too long', i));
    v_id := nullif(r->>'id', '')::uuid;
    if v_id is not null and exists (select 1 from public.deliverables d where d.id = v_id and d.project_id = k.project_id
                                     and d.status = 'Draft' and d.deleted_at is null) then
      update public.deliverables set
        name = btrim(r->>'task'), description = nullif(btrim(coalesce(r->>'scope', '')), ''),
        handover = coalesce((select array_agg(btrim(x)) from jsonb_array_elements_text(coalesce(r->'handover', '[]'::jsonb)) x where btrim(x) <> ''), '{}'),
        quantity = coalesce((r->>'quantity')::numeric, 1), unit = nullif(btrim(coalesce(r->>'unit', '')), ''),
        timeline = nullif(btrim(coalesce(r->>'timeline', '')), ''), included_drafts = coalesce((r->>'drafts')::int, 3),
        category = nullif(btrim(coalesce(r->>'section', '')), ''), assigned_team = nullif(btrim(coalesce(r->>'team', '')), ''),
        week_from = v_wf, week_to = v_wt, first_draft_week = v_fd,
        client_provides = coalesce((select array_agg(left(btrim(x), 200)) from jsonb_array_elements_text(coalesce(r->'client_provides', '[]'::jsonb)) x where btrim(x) <> ''), '{}'),
        sort_order = i, contract_id = k.id, updated_at = now()
      where id = v_id;
    else
      v_next := v_next + 1;
      insert into public.deliverables (project_id, contract_id, deliverable_number, name, description, handover, quantity, unit,
                                       timeline, included_drafts, sort_order, status, reference_url, dependencies,
                                       category, assigned_team, week_from, week_to, first_draft_week, client_provides)
      values (k.project_id, k.id, 'D-' || lpad(v_next::text, 3, '0'), btrim(r->>'task'), nullif(btrim(coalesce(r->>'scope', '')), ''),
              coalesce((select array_agg(btrim(x)) from jsonb_array_elements_text(coalesce(r->'handover', '[]'::jsonb)) x where btrim(x) <> ''), '{}'),
              coalesce((r->>'quantity')::numeric, 1), nullif(btrim(coalesce(r->>'unit', '')), ''),
              nullif(btrim(coalesce(r->>'timeline', '')), ''), coalesce((r->>'drafts')::int, 3), i, 'Draft', '—', '—',
              nullif(btrim(coalesce(r->>'section', '')), ''), nullif(btrim(coalesce(r->>'team', '')), ''), v_wf, v_wt, v_fd,
              coalesce((select array_agg(left(btrim(x), 200)) from jsonb_array_elements_text(coalesce(r->'client_provides', '[]'::jsonb)) x where btrim(x) <> ''), '{}'))
      returning id into v_id;
    end if;
    v_keys := v_keys || jsonb_build_object(coalesce(nullif(r->>'key', ''), v_id::text), v_id);
    v_ids := v_ids || v_id;
  end loop;

  -- second pass: links between rows of this scope only (never to itself)
  i := 0;
  for r in select * from jsonb_array_elements(p_rows) loop
    i := i + 1;
    update public.deliverables set depends_on = coalesce((
        select array_agg(distinct (v_keys->>x)::uuid) from jsonb_array_elements_text(coalesce(r->'depends_on', '[]'::jsonb)) x
         where v_keys ? x and (v_keys->>x)::uuid <> v_ids[i]), '{}')
     where id = v_ids[i];
  end loop;
  return i;
end $f$;

-- On signing: weeks become dates (from the contract start), and what the client provides becomes their to-do list.
create or replace function private.scope_on_accept()
 returns trigger language plpgsql security definer set search_path to ''
as $f$
declare v_base date; d record; x text; n int := 0;
begin
  if new.status <> 'Accepted' or old.status = 'Accepted' then return null; end if;
  v_base := coalesce(new.start_date, private.today_ist());
  for d in select * from public.deliverables
            where project_id = new.project_id and status = 'Draft' and deleted_at is null
              and (contract_id is null or contract_id = new.id) loop
    if d.week_from is not null then
      update public.deliverables set
        start_date = coalesce(start_date, v_base + (d.week_from - 1) * 7),
        due_date = coalesce(due_date, v_base + coalesce(d.week_to, d.week_from) * 7 - 1),
        first_draft_due = coalesce(first_draft_due, case when d.first_draft_week is not null then v_base + d.first_draft_week * 7 - 1 end)
      where id = d.id;
    end if;
    foreach x in array d.client_provides loop
      insert into public.deliverable_dependencies(deliverable_id, project_id, name, description, required_by, status, requested_by)
      values (d.id, d.project_id, left(x, 200), 'Listed in the signed scope of work',
              greatest(private.today_ist(), case when d.week_from is not null then v_base + (d.week_from - 1) * 7 else private.today_ist() + 7 end),
              'Requested', null);
      n := n + 1;
    end loop;
  end loop;
  if n > 0 then
    perform private.notify_client(new.client_id, 'dependency', 'Items to share for your project',
      n || ' item' || case when n = 1 then '' else 's' end || ' from the signed scope of work are now on your list.',
      '/client/progress', 'scope-deps:' || new.id || ':' || new.current_version_no);
  end if;
  return null;
end $f$;
create trigger trg_scope_on_accept after update of status on public.contracts
  for each row execute function private.scope_on_accept();

-- Scope templates: save (create/replace) and archive.
create or replace function public.staff_scope_template_save(p_id uuid, p_name text, p_description text, p_rows jsonb)
 returns uuid language plpgsql security definer set search_path to ''
as $f$
declare v_id uuid;
begin
  perform private.require(private.has_permission('contract.create'), 'You are not allowed to manage scope templates');
  perform private.require(length(btrim(coalesce(p_name, ''))) between 2 and 120, 'Give the template a name');
  perform private.require(jsonb_typeof(p_rows) = 'array' and jsonb_array_length(p_rows) between 1 and 200, 'A template needs 1 to 200 rows');
  perform private.require(octet_length(p_rows::text) <= 400000, 'Template is too large');
  if p_id is null then
    insert into public.scope_templates(name, description, rows, created_by)
    values (btrim(p_name), nullif(btrim(coalesce(p_description, '')), ''), p_rows, auth.uid()) returning id into v_id;
  else
    update public.scope_templates set name = btrim(p_name), description = nullif(btrim(coalesce(p_description, '')), ''),
      rows = p_rows, updated_at = now() where id = p_id and archived_at is null returning id into v_id;
    perform private.require(v_id is not null, 'Template not found');
  end if;
  return v_id;
end $f$;

create or replace function public.staff_scope_template_archive(p_id uuid)
 returns void language plpgsql security definer set search_path to ''
as $f$
begin
  perform private.require(private.has_permission('contract.create'), 'You are not allowed to manage scope templates');
  update public.scope_templates set archived_at = now(), updated_at = now() where id = p_id and archived_at is null;
  perform private.require(found, 'Template not found');
end $f$;

-- Closing a contract: staff ask for sign-off once every deliverable is complete; the client confirms (or sends it back).
create or replace function public.staff_request_contract_completion(p_contract_id uuid)
 returns void language plpgsql security definer set search_path to ''
as $f$
declare k public.contracts; v_open int; v_total int;
begin
  select * into k from public.contracts where id = p_contract_id and deleted_at is null for update;
  perform private.require(found, 'Contract not found');
  perform private.require(private.has_permission('contract.send'), 'You are not allowed to close contracts');
  perform private.require(k.status = 'Accepted' and k.completed_at is null, 'Only a signed, open contract can be closed');
  select count(*), count(*) filter (where status not in ('Completed','Ready for Download'))
    into v_total, v_open from public.deliverables
   where contract_id = k.id and deleted_at is null and status not in ('Draft','Cancelled');
  perform private.require(v_total > 0, 'This contract has no deliverables');
  perform private.require(v_open = 0, v_open || ' deliverable' || case when v_open = 1 then ' is' else 's are' end || ' not complete yet');
  update public.contracts set completion_requested_at = now(), completion_requested_by = auth.uid(),
    completion_returned_reason = null, updated_at = now() where id = k.id;
  perform private.notify_client(k.client_id, 'contract', 'Please confirm your project is complete',
    'All ' || v_total || ' deliverables of ' || k.title || ' are done. Review and sign off to close it.',
    '/client/contracts', 'contract-close-req:' || k.id || ':' || extract(epoch from now())::bigint);
end $f$;

create or replace function public.client_confirm_contract_completion(p_contract_id uuid, p_signer_name text, p_user_agent text default null)
 returns void language plpgsql security definer set search_path to ''
as $f$
declare k public.contracts; v public.contract_versions;
begin
  select * into k from public.contracts where id = p_contract_id and deleted_at is null for update;
  perform private.require(found and k.client_id = private.current_client_id(), 'Contract not found');
  perform private.require(private.has_permission('client.contract.accept'), 'Your account is not permitted to sign off contracts. Ask your organisation admin.');
  perform private.require(k.completion_requested_at is not null and k.completed_at is null, 'This contract is not waiting for your sign-off');
  perform private.require(length(btrim(coalesce(p_signer_name, ''))) between 2 and 120, 'Type your full name to sign off');
  select * into v from public.contract_versions where contract_id = k.id and version_no = k.current_version_no;
  insert into public.contract_acceptances(contract_id, project_id, version, url, who, event, note, user_id, client_id,
    contract_version_id, version_no, ip_address, user_agent, acknowledgement, signer_name)
  values (k.id, k.project_id, 'v' || k.current_version_no, coalesce(v.document_url, k.url, ''),
          coalesce((select full_name from public.client_users where profile_id = auth.uid()), 'Client user'),
          'Completed', null, auth.uid(), k.client_id, v.id, k.current_version_no, private.request_ip(), left(p_user_agent, 400),
          'I confirm all deliverables in the scope of work have been received and the project is complete.', left(btrim(p_signer_name), 120));
  update public.contracts set completed_at = now(), completed_signer = left(btrim(p_signer_name), 120), updated_at = now() where id = k.id;
  perform private.notify_project_staff(k.project_id, 'contract', 'Project signed off',
    k.title || ' was signed off as complete by ' || left(btrim(p_signer_name), 120) || '.', '/admin/clients',
    'contract-closed:' || k.id);
end $f$;

create or replace function public.client_return_contract_completion(p_contract_id uuid, p_reason text)
 returns void language plpgsql security definer set search_path to ''
as $f$
declare k public.contracts;
begin
  select * into k from public.contracts where id = p_contract_id and deleted_at is null for update;
  perform private.require(found and k.client_id = private.current_client_id(), 'Contract not found');
  perform private.require(private.has_permission('client.contract.accept'), 'Your account is not permitted to sign off contracts.');
  perform private.require(k.completion_requested_at is not null and k.completed_at is null, 'This contract is not waiting for your sign-off');
  perform private.require(length(btrim(coalesce(p_reason, ''))) between 5 and 1000, 'Tell us what is still missing (at least 5 characters)');
  update public.contracts set completion_requested_at = null, completion_returned_reason = btrim(p_reason), updated_at = now() where id = k.id;
  perform private.notify_project_staff(k.project_id, 'contract', 'Client has not signed off yet',
    k.title || ': ' || left(btrim(p_reason), 200), '/admin/clients', 'contract-close-back:' || k.id || ':' || extract(epoch from now())::bigint);
end $f$;

revoke all on function public.staff_scope_template_save(uuid, text, text, jsonb), public.staff_scope_template_archive(uuid),
  public.staff_request_contract_completion(uuid), public.client_confirm_contract_completion(uuid, text, text),
  public.client_return_contract_completion(uuid, text) from public, anon;
grant execute on function public.staff_scope_template_save(uuid, text, text, jsonb), public.staff_scope_template_archive(uuid),
  public.staff_request_contract_completion(uuid), public.client_confirm_contract_completion(uuid, text, text),
  public.client_return_contract_completion(uuid, text) to authenticated;
