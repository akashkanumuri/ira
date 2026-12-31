-- Monthly billing per contract: Milestones (unchanged default) · Monthly prepaid (fixed fee) · Monthly postpaid (billed after the
-- month for the work done, amount changes). Each month's bill is a GST invoice with lines, linked to its contract and month.
-- Overdue monthly bills never lock anything on their own: admins and finance are told and decide (remind, more time,
-- lock downloads, pause work). Additive only: existing contracts stay 'milestones', no existing row changes.

-- ============================================================== columns
alter table public.contracts
  add column if not exists billing_mode text not null default 'milestones',
  add column if not exists monthly_fee numeric(14,2),
  add column if not exists monthly_estimate_min numeric(14,2),
  add column if not exists monthly_estimate_max numeric(14,2),
  add column if not exists bill_due_days integer not null default 15,
  add column if not exists billing_start_month date;

alter table public.contracts drop constraint if exists contracts_billing_mode_check;
alter table public.contracts add constraint contracts_billing_mode_check
  check (billing_mode in ('milestones','monthly_prepaid','monthly_postpaid'));
alter table public.contracts drop constraint if exists contracts_bill_due_days_check;
alter table public.contracts add constraint contracts_bill_due_days_check check (bill_due_days between 1 and 90);
alter table public.contracts drop constraint if exists contracts_billing_start_month_check;
alter table public.contracts add constraint contracts_billing_start_month_check
  check (billing_start_month is null or extract(day from billing_start_month) = 1);
alter table public.contracts drop constraint if exists contracts_monthly_amounts_check;
alter table public.contracts add constraint contracts_monthly_amounts_check check (
  (monthly_fee is null or monthly_fee > 0)
  and (monthly_estimate_min is null or monthly_estimate_min > 0)
  and (monthly_estimate_max is null or monthly_estimate_max > 0)
  and (monthly_estimate_min is null or monthly_estimate_max is null or monthly_estimate_max >= monthly_estimate_min));

alter table public.payment_installments add column if not exists bill_month date;
alter table public.payment_installments drop constraint if exists payment_installments_bill_month_check;
alter table public.payment_installments add constraint payment_installments_bill_month_check
  check (bill_month is null or (extract(day from bill_month) = 1 and contract_id is not null));
create unique index if not exists payment_installments_one_bill_per_month
  on public.payment_installments (contract_id, bill_month)
  where bill_month is not null and deleted_at is null and status_override is distinct from 'Cancelled';

alter table public.projects
  add column if not exists work_paused_at timestamptz,
  add column if not exists work_paused_reason text,
  add column if not exists work_paused_by uuid references public.profiles(id) on delete set null,
  add column if not exists work_paused_installment_id uuid references public.payment_installments(id) on delete set null;

-- ============================================================== guards
-- Pausing work is a billing decision: only the monthly-bill action can set or clear it.
create or replace function private.guard_project_work_pause()
 returns trigger language plpgsql set search_path to ''
as $function$
begin
  if coalesce(current_setting('sigma.billing_action', true), '') = 'on' then return new; end if;
  if tg_op = 'INSERT' then
    new.work_paused_at := null; new.work_paused_reason := null; new.work_paused_by := null; new.work_paused_installment_id := null;
    return new;
  end if;
  if new.work_paused_at is distinct from old.work_paused_at or new.work_paused_reason is distinct from old.work_paused_reason
     or new.work_paused_by is distinct from old.work_paused_by or new.work_paused_installment_id is distinct from old.work_paused_installment_id then
    raise exception 'Pause or resume work from the monthly bill in Billing' using errcode = '42501';
  end if;
  return new;
end $function$;
drop trigger if exists trg_guard_project_work_pause on public.projects;
create trigger trg_guard_project_work_pause before insert or update on public.projects
  for each row execute function private.guard_project_work_pause();

-- Same as before, plus: the bill month of a monthly bill can't be set or changed by a direct write.
create or replace function private.guard_installment_direct_write()
 returns trigger language plpgsql set search_path to ''
as $function$
begin
  if current_user <> 'authenticated' then return new; end if;
  if tg_op = 'INSERT' then
    new.amount_paid := 0;
    if new.status is null or new.status not in ('Upcoming', 'Due') then new.status := 'Upcoming'; end if;
    new.paid_on := null; new.payment_reference := null; new.verified_at := null; new.verified_by := null;
    new.invoice_number := null; new.invoice_issued_at := null; new.requested_at := null; new.requested_by := null;
    new.status_override := null; new.status_reason := null; new.deleted_at := null; new.bill_month := null;
    return new;
  end if;
  if new.amount_paid is distinct from old.amount_paid or new.status is distinct from old.status
     or new.paid_on is distinct from old.paid_on or new.payment_reference is distinct from old.payment_reference
     or new.verified_at is distinct from old.verified_at or new.verified_by is distinct from old.verified_by
     or new.invoice_number is distinct from old.invoice_number or new.invoice_issued_at is distinct from old.invoice_issued_at
     or new.requested_at is distinct from old.requested_at or new.requested_by is distinct from old.requested_by
     or new.status_override is distinct from old.status_override or new.status_reason is distinct from old.status_reason
     or new.deleted_at is distinct from old.deleted_at or new.project_id is distinct from old.project_id
     or new.contract_id is distinct from old.contract_id or new.bill_month is distinct from old.bill_month then
    raise exception 'Payments, status, invoices and deletion of a milestone go through Billing, not a direct edit' using errcode = '42501';
  end if;
  return new;
end $function$;

-- ============================================================== helpers
create or replace function private.month_label(p_month date)
 returns text language sql immutable set search_path to ''
as $function$ select to_char(p_month, 'FMMonth YYYY') $function$;

/** Admins and finance admins (not project managers): money decisions. */
create or replace function private.notify_billing_admins(p_type text, p_title text, p_message text, p_action_url text, p_key text)
 returns void language plpgsql security definer set search_path to ''
as $function$
declare r record;
begin
  for r in
    select p.id from public.profiles p where p.role = 'admin'
    union
    select ur.user_id from public.user_roles ur where ur.role_code = 'finance_admin'
  loop
    if r.id is distinct from auth.uid() then
      perform private.notify(r.id, p_type, p_title, p_message, p_action_url, p_key);
    end if;
  end loop;
end $function$;

/** Everyone working on a project: its managers, admins, and people with open tasks on it. */
create or replace function private.notify_project_team(p_project_id uuid, p_type text, p_title text, p_message text, p_action_url text, p_key text)
 returns void language plpgsql security definer set search_path to ''
as $function$
declare r record;
begin
  perform private.notify_project_staff(p_project_id, p_type, p_title, p_message, p_action_url, p_key, false);
  for r in
    select distinct e.profile_id from public.tasks t join public.employees e on e.id = t.assigned_to
    left join public.deliverables d on d.id = t.deliverable_id
    where (t.project_id = p_project_id or d.project_id = p_project_id) and t.archived_at is null
      and t.status not in ('completed','cancelled') and e.profile_id is not null and e.status = 'active'
  loop
    if r.profile_id is distinct from auth.uid() then
      perform private.notify(r.profile_id, p_type, p_title, p_message, '/emp-tasks', p_key);
    end if;
  end loop;
end $function$;

-- ============================================================== invoice with lines (shared by manual invoices and monthly bills)
create or replace function private.issue_lines_invoice(p_project_id uuid, p_contract_id uuid, p_bill_month date, p_basis text,
  p_due_date date, p_lines jsonb, p_notes text, p_title text)
 returns jsonb language plpgsql security definer set search_path to ''
as $function$
declare
  c public.company_profile; b public.client_billing_profiles; v_client uuid; v_project text; v_client_name text;
  v_today date := private.today_ist(); v_intra boolean; l jsonb; n int := 0;
  v_desc text; v_sac text; v_qty numeric; v_rate numeric; v_gst numeric; v_taxable numeric; v_tax numeric; v_half numeric;
  t_taxable numeric := 0; t_cgst numeric := 0; t_sgst numeric := 0; t_igst numeric := 0;
  v_no text; v_inv uuid; v_inst uuid; v_name text;
begin
  perform private.require(private.has_permission('invoice.generate'), 'You are not allowed to issue invoices.');
  select p.client_id, p.name into v_client, v_project from public.projects p where p.id = p_project_id and p.deleted_at is null;
  perform private.require(v_client is not null, 'Choose a project that belongs to a client.');
  perform private.require(jsonb_typeof(p_lines) = 'array' and jsonb_array_length(p_lines) between 1 and 50, 'Add 1 to 50 lines.');
  perform private.require(p_due_date is null or p_due_date >= v_today, 'The due date is in the past.');
  select * into c from public.company_profile where id;
  perform private.require(c.legal_name is not null and c.state_code is not null, 'Add your company''s legal name and state in Finance & accounts → Settings first.');
  select * into b from public.client_billing_profiles where client_id = v_client;
  perform private.require(b.client_id is not null, 'Add this client''s billing details (legal name and state) first.');
  select company_name into v_client_name from public.clients where id = v_client;
  v_intra := c.state_code = b.state_code;

  for l in select * from jsonb_array_elements(p_lines) loop
    n := n + 1;
    v_desc := private.clean(l->>'description', 300);
    v_sac := coalesce(nullif(btrim(coalesce(l->>'sac', '')), ''), c.default_sac);
    v_qty := round((l->>'qty')::numeric, 2);
    v_rate := round((l->>'rate')::numeric, 2);
    v_gst := (l->>'gst_rate')::numeric;
    perform private.require(v_desc is not null, 'Line ' || n || ': add a description.');
    perform private.require(v_sac ~ '^[0-9]{4,8}$', 'Line ' || n || ': SAC must be 4–8 digits.');
    perform private.require(v_qty is not null and v_qty > 0 and v_qty <= 100000, 'Line ' || n || ': quantity must be more than 0.');
    perform private.require(v_rate is not null and v_rate >= 0 and v_rate <= 100000000, 'Line ' || n || ': enter the rate.');
    perform private.require(v_gst in (0, 5, 12, 18, 28, 40), 'Line ' || n || ': choose a GST rate.');
    perform private.require(v_gst = 0 or c.gstin is not null, 'Add your GSTIN in Finance & accounts → Settings before charging GST.');
    v_taxable := round(v_qty * v_rate, 2);
    v_tax := round(v_taxable * v_gst / 100, 2);
    v_half := round(v_tax / 2, 2);
    t_taxable := t_taxable + v_taxable;
    if v_intra then t_cgst := t_cgst + v_half; t_sgst := t_sgst + (v_tax - v_half); else t_igst := t_igst + v_tax; end if;
  end loop;
  perform private.require(t_taxable > 0, 'The invoice total is zero.');

  v_no := private.next_doc_no('INV', v_today);
  v_name := left(coalesce(private.clean(p_title, 120), 'Invoice ' || v_no), 200);

  insert into public.payment_installments (project_id, contract_id, bill_month, period_start, period_end, name, basis, basis_type,
    amount, tax_amount, due_date, requested_at, requested_by, invoice_number, invoice_issued_at)
  values (p_project_id, p_contract_id, p_bill_month, p_bill_month, (p_bill_month + interval '1 month' - interval '1 day')::date,
    v_name, p_basis, 'fixed', t_taxable, t_cgst + t_sgst + t_igst, coalesce(p_due_date, v_today + 7), now(), auth.uid(), v_no, now())
  returning id into v_inst;

  insert into public.invoices (invoice_no, fy, title, installment_id, client_id, project_id, contract_id, issue_date, due_date,
    supply_type, place_of_supply, seller, buyer, taxable_total, cgst_total, sgst_total, igst_total, grand_total, notes, created_by, manual)
  values (v_no, private.fy_label(v_today), case when c.gstin is not null then 'Tax Invoice' else 'Invoice' end,
    v_inst, v_client, p_project_id, p_contract_id, v_today, coalesce(p_due_date, v_today + 7),
    case when v_intra then 'intra' else 'inter' end, b.state_code,
    jsonb_build_object('legal_name', c.legal_name, 'trade_name', c.trade_name, 'gstin', c.gstin, 'pan', c.pan, 'state_code', c.state_code,
      'address', c.address, 'city', c.city, 'pincode', c.pincode, 'email', c.email, 'phone', c.phone, 'terms', c.invoice_terms, 'signatory', c.signatory,
      'bank', (select jsonb_build_object('account_name', s.bank_account_name, 'bank_name', s.bank_name, 'account_number', s.bank_account_number,
                 'ifsc', s.bank_ifsc, 'upi_id', s.upi_id) from public.billing_settings s where s.id)),
    jsonb_build_object('legal_name', b.legal_name, 'company_name', v_client_name, 'gstin', b.gstin, 'pan', b.pan, 'state_code', b.state_code,
      'address', b.address, 'city', b.city, 'pincode', b.pincode, 'emails', to_jsonb(b.billing_emails), 'project', v_project),
    t_taxable, t_cgst, t_sgst, t_igst, t_taxable + t_cgst + t_sgst + t_igst, private.clean(p_notes, 2000), auth.uid(), true)
  returning id into v_inv;

  n := 0;
  for l in select * from jsonb_array_elements(p_lines) loop
    n := n + 1;
    v_qty := round((l->>'qty')::numeric, 2); v_rate := round((l->>'rate')::numeric, 2); v_gst := (l->>'gst_rate')::numeric;
    v_taxable := round(v_qty * v_rate, 2); v_tax := round(v_taxable * v_gst / 100, 2); v_half := round(v_tax / 2, 2);
    insert into public.invoice_lines (invoice_id, line_no, description, sac, qty, unit_price, taxable, gst_rate, cgst, sgst, igst, total)
    values (v_inv, n, private.clean(l->>'description', 300), coalesce(nullif(btrim(coalesce(l->>'sac', '')), ''), c.default_sac), v_qty, v_rate, v_taxable, v_gst,
      case when v_intra then v_half else 0 end, case when v_intra then v_tax - v_half else 0 end, case when v_intra then 0 else v_tax end, v_taxable + v_tax);
  end loop;

  perform private.audit('invoice', v_inv::text, case when p_bill_month is null then 'issue_manual' else 'issue_month_bill' end,
    jsonb_build_object('invoice_no', v_no, 'total', t_taxable + t_cgst + t_sgst + t_igst, 'lines', n, 'bill_month', p_bill_month),
    null, v_client, p_project_id, '{}'::jsonb);
  perform private.notify_client(v_client, 'billing', 'New invoice ' || v_no,
    v_name || ': ₹' || to_char(t_taxable + t_cgst + t_sgst + t_igst, 'FM99,99,99,999.00') || ' due ' || to_char(coalesce(p_due_date, v_today + 7), 'DD Mon YYYY'),
    '/client/payments', 'invoice:' || v_inv);
  return jsonb_build_object('invoice_id', v_inv, 'invoice_no', v_no, 'installment_id', v_inst);
end $function$;

-- Manual invoices: unchanged behaviour, now through the shared body.
create or replace function public.finance_create_manual_invoice(p_project_id uuid, p_due_date date, p_lines jsonb, p_notes text, p_title text)
 returns jsonb language plpgsql security definer set search_path to ''
as $function$
declare r jsonb;
begin
  r := private.issue_lines_invoice(p_project_id, null, null, null, p_due_date, p_lines, p_notes, p_title);
  return jsonb_build_object('invoice_id', r->'invoice_id', 'invoice_no', r->'invoice_no');
end $function$;

-- ============================================================== contract: choose how it's paid (unsent drafts only)
create or replace function public.staff_set_contract_billing(p_contract_id uuid, p_mode text, p_monthly_fee numeric default null,
  p_estimate_min numeric default null, p_estimate_max numeric default null, p_due_days integer default 15, p_start_month date default null)
 returns void language plpgsql security definer set search_path to ''
as $function$
declare k public.contracts; v_start date := date_trunc('month', p_start_month)::date;
begin
  select * into k from public.contracts where id = p_contract_id and deleted_at is null for update;
  perform private.require(found, 'Contract not found');
  perform private.require(private.has_permission('contract.create'), 'You are not allowed to edit contracts');
  perform private.require(k.status = 'Draft' and k.sent_at is null, 'How the contract is paid can only change before it is sent. Make a new contract instead.');
  perform private.require(p_mode in ('milestones','monthly_prepaid','monthly_postpaid'), 'Choose how this contract is paid.');
  if p_mode = 'milestones' then
    update public.contracts set billing_mode = 'milestones', monthly_fee = null, monthly_estimate_min = null, monthly_estimate_max = null,
      billing_start_month = null, updated_at = now() where id = k.id;
    return;
  end if;
  perform private.require(coalesce(p_due_days, 0) between 1 and 90, 'Bills are due 1 to 90 days after they are issued.');
  perform private.require(v_start is not null, 'Choose the first month that is billed.');
  perform private.require(v_start >= (date_trunc('month', private.today_ist()) - interval '12 months')::date, 'The first billed month is too far in the past.');
  perform private.require(k.end_date is null or v_start <= k.end_date, 'The first billed month is after the contract ends.');
  if p_mode = 'monthly_prepaid' then
    perform private.require(p_monthly_fee is not null and p_monthly_fee > 0 and p_monthly_fee <= 100000000, 'Enter the monthly fee.');
  else
    perform private.require(p_estimate_min is null or (p_estimate_min > 0 and p_estimate_min <= 100000000), 'The usual range must be more than 0.');
    perform private.require(p_estimate_max is null or (p_estimate_max > 0 and p_estimate_max <= 100000000), 'The usual range must be more than 0.');
    perform private.require(p_estimate_min is null or p_estimate_max is null or p_estimate_max >= p_estimate_min, 'The usual range is the wrong way round.');
  end if;
  -- A monthly contract has no percentage plan; an unsent draft never asked for any of it.
  update public.payment_installments set deleted_at = now()
   where contract_id = k.id and term_no is not null and deleted_at is null and requested_at is null and amount_paid = 0;
  update public.contracts set billing_mode = p_mode,
    monthly_fee = case when p_mode = 'monthly_prepaid' then round(p_monthly_fee, 2) end,
    monthly_estimate_min = case when p_mode = 'monthly_postpaid' then round(p_estimate_min, 2) end,
    monthly_estimate_max = case when p_mode = 'monthly_postpaid' then round(p_estimate_max, 2) end,
    bill_due_days = p_due_days, billing_start_month = v_start, updated_at = now()
  where id = k.id;
end $function$;

-- Milestone plans only exist on milestone contracts.
create or replace function public.staff_set_payment_plan(p_contract_id uuid, p_terms jsonb)
 returns integer language plpgsql security definer set search_path to ''
as $function$
declare k public.contracts; v_sum numeric := 0; v_n int := 0; e jsonb; v_pct numeric; v_name text;
begin
  select * into k from public.contracts where id = p_contract_id and deleted_at is null for update;
  perform private.require(found, 'Contract not found');
  perform private.require(private.has_permission('contract.create'), 'You are not allowed to edit contracts');
  perform private.require(k.billing_mode = 'milestones', 'This contract is billed monthly, so it has no milestone plan.');
  perform private.require(k.status not in ('Terminated','Expired'), 'This contract is closed');
  perform private.require(coalesce(k.contract_value, 0) > 0, 'Set the contract value first');
  perform private.require(not exists (select 1 from public.payment_installments i where i.contract_id = k.id and i.term_no is not null
    and i.deleted_at is null and (i.requested_at is not null or i.amount_paid > 0)),
    'Payments have already been requested on this plan. Adjust the remaining terms from Billing.');
  perform private.require(jsonb_typeof(p_terms) = 'array' and jsonb_array_length(p_terms) between 1 and 10, 'Add between 1 and 10 payment terms');
  for e in select value from jsonb_array_elements(p_terms) loop
    v_pct := (e->>'percentage')::numeric;
    perform private.require(v_pct is not null and v_pct > 0 and v_pct <= 100, 'Each term needs a percentage above 0');
    v_sum := v_sum + v_pct;
  end loop;
  perform private.require(abs(v_sum - 100) < 0.01, 'The terms must add up to 100% (now ' || trim_scale(v_sum) || '%)');
  update public.payment_installments set deleted_at = now() where contract_id = k.id and term_no is not null and deleted_at is null;
  for e in select value from jsonb_array_elements(p_terms) loop
    v_n := v_n + 1;
    v_name := nullif(btrim(coalesce(e->>'name', '')), '');
    perform private.require(v_name is null or length(v_name) <= 80, 'Term name is too long');
    insert into public.payment_installments(project_id, contract_id, term_no, name, basis_type, percentage, status)
    values (k.project_id, k.id, v_n, coalesce(v_name, 'Term ' || v_n), 'percentage', (e->>'percentage')::numeric, 'Upcoming');
  end loop;
  return v_n;
end $function$;

-- Sending: milestone contracts need a value and a 100% plan; monthly contracts need their monthly settings.
create or replace function public.staff_send_contract(p_contract_id uuid)
 returns void language plpgsql security definer set search_path to ''
as $function$
declare k public.contracts; v_sum numeric;
begin
  select * into k from public.contracts where id = p_contract_id and deleted_at is null for update;
  perform private.require(found, 'Contract not found');
  perform private.require(private.has_permission('contract.send'), 'You are not allowed to send contracts');
  perform private.require(k.status in ('Draft','Declined'), 'Only draft or declined contracts can be sent');
  perform private.require(k.client_id is not null, 'Contract has no client');
  perform private.require(exists (select 1 from public.contract_versions v where v.contract_id = k.id and v.version_no = k.current_version_no
    and (length(btrim(coalesce(v.terms_body, ''))) >= 20 or (v.document_url is not null and v.document_url <> '') or v.document_file_id is not null)),
    'Write the contract terms (or attach the document) before sending');
  if k.billing_mode = 'milestones' then
    perform private.require(coalesce(k.contract_value, 0) > 0, 'Set the contract value before sending');
    select sum(percentage) into v_sum from public.payment_installments where contract_id = k.id and term_no is not null and deleted_at is null;
    perform private.require(v_sum is not null and abs(v_sum - 100) < 0.01, 'Add the payment plan (terms adding up to 100%) before sending');
  else
    perform private.require(k.billing_start_month is not null, 'Choose the first month that is billed before sending');
    perform private.require(k.billing_mode <> 'monthly_prepaid' or coalesce(k.monthly_fee, 0) > 0, 'Enter the monthly fee before sending');
  end if;
  perform private.require(exists (select 1 from public.client_users cu where cu.client_id = k.client_id and cu.status <> 'inactive'),
    'The client has no portal user to receive this contract');
  perform private.require(jsonb_array_length(private.contract_scope_rows(k.id)) > 0, 'Add the scope of work (at least one task) before sending');
  perform set_config('sigma.contract_scope_freeze', 'on', true);
  update public.contract_versions set scope = private.contract_scope_rows(k.id)
   where contract_id = k.id and version_no = k.current_version_no;
  perform set_config('sigma.contract_scope_freeze', '', true);
  update public.contracts set status = 'Sent', sent_at = now(), assigned_date = now(), updated_at = now() where id = k.id;
  perform private.notify_client(k.client_id, 'contract', 'Your contract is ready',
    k.title || ' is ready for you to review and accept.', '/client/contracts',
    'contract-sent:' || k.id || ':' || k.current_version_no);
end $function$;

-- ============================================================== issue one month's bill
create or replace function public.finance_issue_month_bill(p_contract_id uuid, p_month date, p_lines jsonb, p_notes text default null)
 returns jsonb language plpgsql security definer set search_path to ''
as $function$
declare k public.contracts; v_m date := date_trunc('month', p_month)::date; v_today date := private.today_ist();
  v_cur date := date_trunc('month', private.today_ist())::date; v_ended boolean; v_existing text; v_project text; r jsonb;
begin
  perform private.require(private.has_permission('invoice.generate'), 'You are not allowed to issue bills.');
  select * into k from public.contracts where id = p_contract_id and deleted_at is null for update;
  perform private.require(found, 'Contract not found.');
  perform private.require(k.billing_mode in ('monthly_prepaid','monthly_postpaid'), 'This contract is not billed monthly.');
  perform private.require(k.status <> 'Draft' and exists (select 1 from public.contract_acceptances a where a.contract_id = k.id and a.event = 'Accepted'),
    'The client hasn''t signed this contract yet.');
  perform private.require(v_m is not null, 'Choose the month.');
  perform private.require(v_m >= k.billing_start_month, 'Billing starts in ' || private.month_label(k.billing_start_month) || '.');
  perform private.require(k.end_date is null or v_m <= date_trunc('month', k.end_date)::date,
    'The contract ends in ' || private.month_label(date_trunc('month', k.end_date)::date) || '.');
  perform private.require(k.terminated_at is null or v_m <= date_trunc('month', (k.terminated_at at time zone 'Asia/Kolkata'))::date,
    'The contract was ended before this month.');
  v_ended := k.terminated_at is not null or (k.end_date is not null and k.end_date < v_today);
  if k.billing_mode = 'monthly_postpaid' then
    perform private.require(v_m < v_cur or (v_m = v_cur and v_ended),
      private.month_label(v_m) || ' isn''t over yet. Postpaid months are billed after they end.');
  else
    perform private.require(v_m <= (v_cur + interval '1 month')::date, 'Prepaid months can be billed up to one month ahead.');
  end if;
  select i.invoice_number into v_existing from public.payment_installments i
   where i.contract_id = k.id and i.bill_month = v_m and i.deleted_at is null and i.status_override is distinct from 'Cancelled' limit 1;
  perform private.require(not found, private.month_label(v_m) || ' is already billed' || coalesce(' (' || v_existing || ')', '') || '.');
  select name into v_project from public.projects where id = k.project_id;
  r := private.issue_lines_invoice(k.project_id, k.id, v_m,
    case when k.billing_mode = 'monthly_prepaid' then 'Monthly · prepaid' else 'Monthly · postpaid (work done)' end,
    v_today + k.bill_due_days, p_lines, p_notes, private.month_label(v_m) || ' · ' || v_project);
  return r;
end $function$;

-- ============================================================== admin decisions on a monthly bill
create or replace function private.release_bill_locks(p_installment_id uuid, p_reason text)
 returns integer language plpgsql security definer set search_path to ''
as $function$
declare i public.payment_installments; r record; n int := 0;
begin
  select * into i from public.payment_installments where id = p_installment_id;
  perform set_config('sigma.lock_change', 'on', true);
  for r in update public.deliverables d set lock_state = 'unlocked', locked_at = null, lock_reason = null
           where d.project_id = i.project_id and d.lock_state = 'locked_manual'
             and (select e.installment_id from public.deliverable_lock_events e where e.deliverable_id = d.id order by e.created_at desc, e.id desc limit 1) = i.id
           returning d.id
  loop
    insert into public.deliverable_lock_events(deliverable_id, previous_state, new_state, source, reason, installment_id, actor_id)
    values (r.id, 'locked_manual', 'unlocked', 'manual', left(p_reason, 400), i.id, auth.uid());
    n := n + 1;
  end loop;
  perform set_config('sigma.lock_change', '', true);
  return n;
end $function$;

create or replace function public.finance_month_bill_action(p_installment_id uuid, p_action text, p_days integer default null, p_reason text default null)
 returns text language plpgsql security definer set search_path to ''
as $function$
declare i public.payment_installments; pr public.projects; r record; n int := 0; v_today date := private.today_ist();
  v_left numeric; v_label text; v_reason text := private.clean(p_reason, 300); v_new date; v_url text;
begin
  perform private.require(private.is_admin() or private.has_permission('payment.record'), 'Only an admin or finance can decide this.');
  perform private.require(p_action in ('remind','extend','lock','unlock','pause','resume'), 'Unknown action.');
  select * into i from public.payment_installments where id = p_installment_id and deleted_at is null for update;
  perform private.require(found and i.bill_month is not null, 'Monthly bill not found.');
  select * into pr from public.projects where id = i.project_id for update;
  v_left := i.amount + i.tax_amount - i.amount_paid;
  v_label := coalesce(i.invoice_number || ' · ', '') || i.name;
  v_url := '/admin-clients?project=' || pr.id || '&section=workspace&view=billing';
  if p_action in ('remind','extend','lock','pause') then
    perform private.require(i.status not in ('Paid','Cancelled','Waived') and v_left > 0, 'This bill is already settled.');
  end if;

  if p_action = 'remind' then
    perform private.notify_client(i.client_id, 'billing', 'Payment reminder',
      v_label || ' · ₹' || to_char(v_left, 'FM99,99,99,999.00') ||
      case when i.due_date < v_today then ' was due on ' else ' is due on ' end || to_char(i.due_date, 'DD Mon YYYY') || '.',
      '/client/payments', 'bill-remind:' || i.id || ':' || to_char(now(), 'YYYYMMDDHH24'));
    perform private.audit('installment', i.id::text, 'month_bill_remind', '{}'::jsonb, null, i.client_id, i.project_id, '{}'::jsonb);
    return 'Reminder sent to the client.';

  elsif p_action = 'extend' then
    perform private.require(p_days between 1 and 60, 'Give 1 to 60 more days.');
    v_new := greatest(coalesce(i.due_date, v_today), v_today) + p_days;
    update public.payment_installments set due_date = v_new where id = i.id;
    perform private.notify_client(i.client_id, 'billing', 'More time to pay',
      v_label || ' · ₹' || to_char(v_left, 'FM99,99,99,999.00') || ' is now due on ' || to_char(v_new, 'DD Mon YYYY') || '.',
      '/client/payments', 'bill-extend:' || i.id || ':' || v_new);
    perform private.audit('installment', i.id::text, 'month_bill_extend', jsonb_build_object('from', i.due_date, 'to', v_new), v_reason, i.client_id, i.project_id, '{}'::jsonb);
    return 'Now due on ' || to_char(v_new, 'DD Mon YYYY') || '.';

  elsif p_action = 'lock' then
    perform set_config('sigma.lock_change', 'on', true);
    for r in update public.deliverables set lock_state = 'locked_manual', locked_at = now(),
               lock_reason = left('Payment pending: ' || i.name, 300)
             where project_id = i.project_id and deleted_at is null and lock_state = 'unlocked'
             returning id
    loop
      insert into public.deliverable_lock_events(deliverable_id, previous_state, new_state, source, reason, installment_id, actor_id)
      values (r.id, 'unlocked', 'locked_manual', 'manual', left('Downloads locked for unpaid ' || v_label || coalesce(': ' || v_reason, ''), 400), i.id, auth.uid());
      n := n + 1;
    end loop;
    perform set_config('sigma.lock_change', '', true);
    perform private.require(n > 0, 'There are no open deliverables to lock.');
    perform private.notify_client(i.client_id, 'billing', 'Downloads paused',
      'Downloads for ' || pr.name || ' are paused until ' || v_label || ' is paid.', '/client/payments', 'bill-lock:' || i.id || ':' || extract(epoch from now())::bigint);
    perform private.audit('installment', i.id::text, 'month_bill_lock', jsonb_build_object('deliverables', n), v_reason, i.client_id, i.project_id, '{}'::jsonb);
    return 'Downloads locked on ' || n || ' deliverable' || case when n = 1 then '' else 's' end || '.';

  elsif p_action = 'unlock' then
    n := private.release_bill_locks(i.id, 'Downloads unlocked' || coalesce(': ' || v_reason, ''));
    perform private.require(n > 0, 'Nothing is locked for this bill.');
    perform private.notify_client(i.client_id, 'billing', 'Downloads open again', 'You can download your files for ' || pr.name || ' again.',
      '/client/deliverables', 'bill-unlock:' || i.id || ':' || extract(epoch from now())::bigint);
    perform private.audit('installment', i.id::text, 'month_bill_unlock', jsonb_build_object('deliverables', n), v_reason, i.client_id, i.project_id, '{}'::jsonb);
    return 'Downloads unlocked.';

  elsif p_action = 'pause' then
    perform private.require(pr.work_paused_at is null, 'Work on this project is already paused.');
    perform set_config('sigma.billing_action', 'on', true);
    update public.projects set work_paused_at = now(), work_paused_reason = coalesce(v_reason, 'Payment pending: ' || v_label),
      work_paused_by = auth.uid(), work_paused_installment_id = i.id where id = pr.id;
    perform set_config('sigma.billing_action', '', true);
    perform private.notify_project_team(pr.id, 'billing', 'Stop work: ' || pr.name,
      'Work on ' || pr.name || ' is paused until ' || v_label || ' is paid. Don''t start new work until it''s resumed.',
      v_url, 'work-pause:' || pr.id || ':' || extract(epoch from now())::bigint);
    perform private.audit('project', pr.id::text, 'work_pause', jsonb_build_object('installment_id', i.id), v_reason, i.client_id, pr.id, '{}'::jsonb);
    return 'Work paused. The team has been told.';

  else -- resume
    perform private.require(pr.work_paused_at is not null, 'Work on this project isn''t paused.');
    perform set_config('sigma.billing_action', 'on', true);
    update public.projects set work_paused_at = null, work_paused_reason = null, work_paused_by = null, work_paused_installment_id = null where id = pr.id;
    perform set_config('sigma.billing_action', '', true);
    perform private.notify_project_team(pr.id, 'billing', 'Work can continue: ' || pr.name, 'The pause on ' || pr.name || ' is lifted.',
      v_url, 'work-resume:' || pr.id || ':' || extract(epoch from now())::bigint);
    perform private.audit('project', pr.id::text, 'work_resume', jsonb_build_object('installment_id', i.id), v_reason, i.client_id, pr.id, '{}'::jsonb);
    return 'Work resumed. The team has been told.';
  end if;
end $function$;

-- When a monthly bill is fully paid, whatever was held back for it is released, and admins are told.
create or replace function private.month_bill_paid()
 returns trigger language plpgsql security definer set search_path to ''
as $function$
declare n int; v_pname text; v_paused boolean;
begin
  if new.bill_month is null or new.status <> 'Paid' or old.status = 'Paid' then return new; end if;
  n := private.release_bill_locks(new.id, 'Bill paid: ' || coalesce(new.invoice_number || ' · ', '') || new.name);
  select name, work_paused_installment_id = new.id into v_pname, v_paused from public.projects where id = new.project_id;
  if coalesce(v_paused, false) then
    perform set_config('sigma.billing_action', 'on', true);
    update public.projects set work_paused_at = null, work_paused_reason = null, work_paused_by = null, work_paused_installment_id = null
     where id = new.project_id;
    perform set_config('sigma.billing_action', '', true);
    perform private.notify_project_team(new.project_id, 'billing', 'Work can continue: ' || v_pname,
      new.name || ' is paid, so the pause is lifted.', '/admin-clients?project=' || new.project_id || '&section=workspace&view=billing',
      'work-resume-paid:' || new.id);
  end if;
  if n > 0 then
    perform private.notify_client(new.client_id, 'billing', 'Downloads open again', 'Thank you. Your files for ' || v_pname || ' can be downloaded again.',
      '/client/deliverables', 'bill-unlock-paid:' || new.id);
  end if;
  perform private.notify_billing_admins('billing', 'Paid: ' || new.name,
    coalesce(new.invoice_number || ' · ', '') || new.name || ' is fully paid.'
      || case when n > 0 then ' Downloads were unlocked.' else '' end || case when coalesce(v_paused, false) then ' Work was resumed.' else '' end,
    '/admin-clients?project=' || new.project_id || '&section=workspace&view=billing', 'bill-paid:' || new.id);
  return new;
end $function$;
drop trigger if exists trg_month_bill_paid on public.payment_installments;
create trigger trg_month_bill_paid after update on public.payment_installments
  for each row when (new.bill_month is not null and new.status is distinct from old.status)
  execute function private.month_bill_paid();

-- ============================================================== daily: bills to make, overdue bills to decide, contracts ending
create or replace function private.monthly_billing_tick()
 returns jsonb language plpgsql security definer set search_path to ''
as $function$
declare k record; i record; m date; v_last date; v_today date := private.today_ist(); v_cur date := date_trunc('month', private.today_ist())::date;
  v_from date; v_age int; v_late int; v_url text; n_make int := 0; n_late int := 0; guard int;
begin
  for k in
    select c.*, p.name as pname, coalesce(cl.company_name, 'Client') as cname
    from public.contracts c join public.projects p on p.id = c.project_id left join public.clients cl on cl.id = c.client_id
    where c.deleted_at is null and p.deleted_at is null and c.billing_mode in ('monthly_prepaid','monthly_postpaid')
      and c.billing_start_month is not null and c.status <> 'Draft'
      and exists (select 1 from public.contract_acceptances a where a.contract_id = c.id and a.event = 'Accepted')
  loop
    v_url := '/admin-clients?project=' || k.project_id || '&section=workspace&view=billing';
    if k.billing_mode = 'monthly_postpaid' then
      v_last := case when k.terminated_at is not null or (k.end_date is not null and k.end_date < v_today) then v_cur
                     else (v_cur - interval '1 month')::date end;
    else
      v_last := (v_cur + interval '1 month')::date;
    end if;
    if k.end_date is not null then v_last := least(v_last, date_trunc('month', k.end_date)::date); end if;
    if k.terminated_at is not null then v_last := least(v_last, date_trunc('month', (k.terminated_at at time zone 'Asia/Kolkata'))::date); end if;
    m := greatest(k.billing_start_month, (v_cur - interval '24 months')::date);
    guard := 0;
    while m <= v_last and guard < 40 loop
      guard := guard + 1;
      if not exists (select 1 from public.payment_installments x where x.contract_id = k.id and x.bill_month = m
                       and x.deleted_at is null and x.status_override is distinct from 'Cancelled') then
        v_from := case when k.billing_mode = 'monthly_postpaid' then (m + interval '1 month')::date else m - k.bill_due_days end;
        if v_from <= v_today then
          v_age := v_today - v_from;
          perform private.notify_billing_admins('billing', 'Make the ' || private.month_label(m) || ' bill: ' || k.cname || ' · ' || k.pname,
            case when k.billing_mode = 'monthly_postpaid' then 'The month is over. Add what was done and issue the bill.'
                 else 'Bill this month in advance so it''s paid on time.' end,
            v_url, 'month-bill-due:' || k.id || ':' || m || ':w' || (v_age / 7));
          n_make := n_make + 1;
        end if;
      end if;
      m := (m + interval '1 month')::date;
    end loop;
    if k.end_date is not null and k.end_date - v_today = 15 and k.terminated_at is null then
      perform private.notify_billing_admins('contract', 'Monthly contract ends in 15 days: ' || k.cname,
        k.title || ' ends on ' || to_char(k.end_date, 'DD Mon YYYY') || '. Renew it with a new contract if the work continues.',
        v_url, 'contract-ending:' || k.id || ':' || k.end_date);
    end if;
  end loop;

  for i in
    select x.*, p.name as pname, coalesce(cl.company_name, 'Client') as cname
    from public.payment_installments x join public.projects p on p.id = x.project_id left join public.clients cl on cl.id = x.client_id
    where x.bill_month is not null and x.deleted_at is null and x.status = 'Overdue' and x.due_date is not null
  loop
    v_late := v_today - i.due_date;
    if v_late >= 1 then
      perform private.notify_billing_admins('billing', 'Overdue: ' || i.cname || ' · ' || i.name,
        coalesce(i.invoice_number || ' · ', '') || '₹' || to_char(i.amount + i.tax_amount - i.amount_paid, 'FM99,99,99,999.00') || ' was due on '
          || to_char(i.due_date, 'DD Mon YYYY') || '. Decide what to do: remind, give more time, lock downloads or pause work.',
        '/admin-clients?project=' || i.project_id || '&section=workspace&view=billing',
        'bill-overdue-admin:' || i.id || ':w' || ((v_late - 1) / 7));
      n_late := n_late + 1;
    end if;
  end loop;
  return jsonb_build_object('bills_to_make', n_make, 'overdue', n_late, 'ran_at', now());
end $function$;

-- ============================================================== monthly bills never auto-lock (the admin decides)
create or replace function private.client_project_stage(p_project_id uuid)
 returns text language plpgsql stable security definer set search_path to ''
as $function$
declare pr public.projects; k public.contracts; t1 public.payment_installments; v_enabled boolean; v_grace int; v_today date := private.today_ist();
begin
  select * into pr from public.projects where id = p_project_id;
  if not found then return 'none'; end if;
  select * into k from public.contracts c where c.project_id = p_project_id and c.deleted_at is null
    and (c.status <> 'Draft' or exists (select 1 from public.contract_acceptances a where a.contract_id = c.id and a.event = 'Accepted'))
  order by c.created_at desc limit 1;
  if k.id is null then return 'no_contract'; end if;
  if not exists (select 1 from public.contract_acceptances a where a.contract_id = k.id and a.event = 'Accepted') then return 'contract'; end if;
  select * into t1 from public.payment_installments where contract_id = k.id and term_no = 1 and deleted_at is null limit 1;
  if t1.id is not null and t1.status not in ('Paid','Waived') then return 'pay_first'; end if;
  if pr.access_hold then return 'locked'; end if;
  if pr.access_open_until is not null and pr.access_open_until >= v_today then return 'open'; end if;
  select coalesce(cr.auto_lock_enabled, bs.auto_lock_enabled), coalesce(cr.grace_days, bs.grace_days) into v_enabled, v_grace
  from public.billing_settings bs left join public.client_billing_rules cr on cr.client_id = pr.client_id where bs.id;
  if coalesce(v_enabled, false) and exists (select 1 from public.payment_installments i where i.project_id = p_project_id and i.deleted_at is null
      and i.bill_month is null
      and i.status = 'Overdue' and i.due_date is not null and (v_today - i.due_date) > coalesce(v_grace, 0)) then
    return 'locked';
  end if;
  return 'open';
end $function$;

create or replace function private.evaluate_project_locks(p_project_id uuid)
 returns void language plpgsql security definer set search_path to ''
as $function$
declare
  v_client uuid; v_enabled boolean; v_grace int; v_inst public.payment_installments; r record;
  v_today date := private.today_ist();
begin
  select client_id into v_client from public.projects where id = p_project_id;
  select coalesce(cr.auto_lock_enabled, bs.auto_lock_enabled), coalesce(cr.grace_days, bs.grace_days)
    into v_enabled, v_grace
  from public.billing_settings bs left join public.client_billing_rules cr on cr.client_id = v_client
  where bs.id;
  select * into v_inst from public.payment_installments i
  where i.project_id = p_project_id and i.deleted_at is null and i.status = 'Overdue' and i.bill_month is null
    and i.due_date is not null and (v_today - i.due_date) > coalesce(v_grace, 0)
  order by i.due_date limit 1;
  perform set_config('sigma.lock_change', 'on', true);
  if coalesce(v_enabled, false) and v_inst.id is not null then
    for r in update public.deliverables set lock_state = 'locked_payment', locked_at = now(),
               lock_reason = 'Payment overdue: ' || v_inst.name
             where project_id = p_project_id and deleted_at is null and lock_state = 'unlocked'
             returning id
    loop
      insert into public.deliverable_lock_events(deliverable_id, previous_state, new_state, source, reason, installment_id, actor_id)
      values (r.id, 'unlocked', 'locked_payment', 'payment_rule', 'Payment overdue beyond grace period: ' || v_inst.name, v_inst.id, auth.uid());
    end loop;
    perform private.notify_client(v_client, 'billing', 'Project paused',
      'Your project is paused because ' || v_inst.name || ' is overdue. Pay to restore access to your work.',
      '/client/payments', 'lock:' || p_project_id || ':' || v_inst.id);
    perform private.notify_project_staff(p_project_id, 'billing', 'Client project paused for overdue payment',
      v_inst.name || ' is ' || (v_today - v_inst.due_date) || ' days overdue; the client can only see Billing and Help.', '/admin/clients',
      'lock-staff:' || p_project_id || ':' || v_inst.id, true);
  else
    for r in update public.deliverables set lock_state = 'unlocked', locked_at = null, lock_reason = null
             where project_id = p_project_id and lock_state = 'locked_payment'
             returning id
    loop
      insert into public.deliverable_lock_events(deliverable_id, previous_state, new_state, source, reason, actor_id)
      values (r.id, 'locked_payment', 'unlocked', 'payment_cleared', 'No overdue payment beyond grace period', auth.uid());
    end loop;
    if found then
      perform private.notify_client(v_client, 'billing', 'Project restored', 'Thank you — your project is open again.',
        '/client/deliverables', 'unlock:' || p_project_id || ':' || v_today);
    end if;
  end if;
  perform set_config('sigma.lock_change', '', true);
end $function$;

-- Same as before; monthly bills skip the auto-pause warning and the generic staff note (admins get the decision note instead).
create or replace function private.refresh_billing_state()
 returns jsonb language plpgsql security definer set search_path to ''
as $function$
declare r record; v_changed int := 0; v_today date := private.today_ist(); v_remind int; p uuid; v_due numeric;
  v_late int; v_label text; v_grace int; v_lock boolean; s public.billing_settings;
begin
  select * into s from public.billing_settings where id;
  v_remind := coalesce(s.reminder_days_before, 3);
  for r in select i.*, private.installment_status(i) as computed from public.payment_installments i where i.deleted_at is null loop
    if r.computed is distinct from r.status then
      update public.payment_installments set updated_at = now() where id = r.id;
      v_changed := v_changed + 1;
    end if;
    continue when r.term_no is not null and r.requested_at is null;
    continue when r.due_date is null or r.computed in ('Paid','Cancelled','Waived');
    v_due := r.amount + r.tax_amount - r.amount_paid;
    continue when v_due <= 0;
    v_label := coalesce(r.invoice_number || ' · ', '') || r.name;
    v_late := v_today - r.due_date;
    if r.due_date - v_today = v_remind then
      perform private.notify_client(r.client_id, 'billing', 'Payment due in ' || v_remind || ' days',
        v_label || ' · ₹' || to_char(v_due, 'FM99,99,99,999') || ' is due on ' || to_char(r.due_date, 'DD Mon YYYY') || '.', '/client/payments',
        'due-soon:' || r.id || ':' || r.due_date);
    elsif v_late = 0 then
      perform private.notify_client(r.client_id, 'billing', 'Payment due today',
        v_label || ' · ₹' || to_char(v_due, 'FM99,99,99,999') || ' is due today.', '/client/payments', 'due-today:' || r.id || ':' || r.due_date);
    elsif v_late in (1, 3) or (v_late > 3 and v_late % 7 = 0) then
      perform private.notify_client(r.client_id, 'billing', 'Payment overdue',
        v_label || ' · ₹' || to_char(v_due, 'FM99,99,99,999') || ' was due on ' || to_char(r.due_date, 'DD Mon YYYY') || '.', '/client/payments',
        'overdue:' || r.id || ':' || v_today);
      if v_late = 1 and r.bill_month is null then
        perform private.notify_project_staff(r.project_id, 'billing', 'Payment overdue',
          v_label || ' was due on ' || to_char(r.due_date, 'DD Mon YYYY') || '.', '/admin/clients', 'overdue-staff:' || r.id, true);
      end if;
    end if;
    if v_late > 0 and r.bill_month is null then
      select coalesce(cr.auto_lock_enabled, s.auto_lock_enabled), coalesce(cr.grace_days, s.grace_days)
        into v_lock, v_grace
      from (select 1) x left join public.client_billing_rules cr on cr.client_id = r.client_id;
      if coalesce(v_lock, false) and v_grace is not null and v_late = v_grace and v_grace >= 1 then
        perform private.notify_client(r.client_id, 'billing', 'Access pauses tomorrow',
          v_label || ' · ₹' || to_char(v_due, 'FM99,99,99,999') || ' is still due. Pay today to keep your project open.', '/client/payments',
          'grace-warn:' || r.id || ':' || r.due_date);
      end if;
    end if;
  end loop;
  for p in select distinct project_id from public.payment_installments where deleted_at is null
           union select distinct project_id from public.deliverables where lock_state = 'locked_payment' loop
    perform private.evaluate_project_locks(p);
  end loop;
  update public.contracts set status = 'Expired', updated_at = now()
  where status = 'Accepted' and end_date is not null and end_date < v_today and deleted_at is null;
  return jsonb_build_object('installments_changed', v_changed, 'ran_at', now());
end $function$;

-- The staff "Client access" card: a monthly bill never pauses the project on its own.
create or replace function public.client_portal_state(p_project_id uuid)
 returns jsonb language plpgsql stable security definer set search_path to ''
as $function$
declare v_stage text; k public.contracts; t1 public.payment_installments; od public.payment_installments; pr public.projects;
  v_grace int; v_enabled boolean; v_pending_reaccept boolean;
begin
  perform private.require(private.is_client_of_project(p_project_id) or private.can_manage_project(p_project_id) or private.has_permission('payment.record'),
    'Project not found');
  select * into pr from public.projects where id = p_project_id;
  v_stage := private.client_project_stage(p_project_id);
  select * into k from public.contracts c where c.project_id = p_project_id and c.deleted_at is null
    and (c.status <> 'Draft' or exists (select 1 from public.contract_acceptances a where a.contract_id = c.id and a.event = 'Accepted')
         or private.current_client_id() is null)
  order by c.created_at desc limit 1;
  if k.id is not null then
    select * into t1 from public.payment_installments where contract_id = k.id and term_no = 1 and deleted_at is null limit 1;
  end if;
  select coalesce(cr.auto_lock_enabled, bs.auto_lock_enabled), coalesce(cr.grace_days, bs.grace_days) into v_enabled, v_grace
  from public.billing_settings bs left join public.client_billing_rules cr on cr.client_id = pr.client_id where bs.id;
  select * into od from public.payment_installments i where i.project_id = p_project_id and i.deleted_at is null and i.status = 'Overdue'
  order by (i.bill_month is not null), i.due_date limit 1;
  v_pending_reaccept := k.id is not null and k.status in ('Sent','Viewed','Awaiting Acceptance')
    and exists (select 1 from public.contract_acceptances a where a.contract_id = k.id and a.event = 'Accepted');
  return jsonb_build_object(
    'stage', v_stage,
    'contract', case when k.id is null then null else jsonb_build_object('id', k.id, 'title', k.title, 'status', k.status,
      'version_no', k.current_version_no, 'value', k.contract_value, 'sent_at', k.sent_at, 'viewed_at', k.viewed_at,
      'first_term_due_days', k.first_term_due_days, 'reaccept', v_pending_reaccept, 'billing_mode', k.billing_mode) end,
    'term1', case when t1.id is null then null else jsonb_build_object('id', t1.id, 'name', t1.name, 'amount', t1.amount,
      'paid', t1.amount_paid, 'status', t1.status, 'due_date', t1.due_date, 'requested_at', t1.requested_at,
      'submitted', exists (select 1 from public.payments p where p.installment_id = t1.id and p.status = 'Submitted')) end,
    'overdue', case when od.id is null then null else jsonb_build_object('id', od.id, 'name', od.name,
      'amount', od.amount + od.tax_amount - od.amount_paid, 'due_date', od.due_date,
      'monthly', od.bill_month is not null,
      'lock_on', case when od.bill_month is null then (od.due_date + coalesce(v_grace, 0) + 1) end) end,
    'auto_lock', coalesce(v_enabled, false), 'grace_days', coalesce(v_grace, 0),
    'hold_reason', case when pr.access_hold then pr.access_hold_reason end,
    'open_until', pr.access_open_until);
end $function$;

-- ============================================================== grants
revoke all on function public.staff_set_contract_billing(uuid, text, numeric, numeric, numeric, integer, date) from public, anon;
grant execute on function public.staff_set_contract_billing(uuid, text, numeric, numeric, numeric, integer, date) to authenticated;
revoke all on function public.finance_issue_month_bill(uuid, date, jsonb, text) from public, anon;
grant execute on function public.finance_issue_month_bill(uuid, date, jsonb, text) to authenticated;
revoke all on function public.finance_month_bill_action(uuid, text, integer, text) from public, anon;
grant execute on function public.finance_month_bill_action(uuid, text, integer, text) to authenticated;
revoke all on function private.issue_lines_invoice(uuid, uuid, date, text, date, jsonb, text, text) from public, anon, authenticated;
revoke all on function private.monthly_billing_tick() from public, anon, authenticated;
revoke all on function private.notify_billing_admins(text, text, text, text, text) from public, anon, authenticated;
revoke all on function private.notify_project_team(uuid, text, text, text, text, text) from public, anon, authenticated;
revoke all on function private.release_bill_locks(uuid, text) from public, anon, authenticated;

-- ============================================================== schedule (09:35 IST daily)
select cron.unschedule('sigma-monthly-billing') where exists (select 1 from cron.job where jobname = 'sigma-monthly-billing');
select cron.schedule('sigma-monthly-billing', '5 4 * * *', 'select private.monthly_billing_tick();');
