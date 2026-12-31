import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, ArrowRight, Plus, Save, Send, Trash2 } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { BILLING_MODE_LABEL, contractPriceLabel, fmtDate, inr, monthLabel, rpc, type BillingMode, type ContractRow, type ContractVersionRow, type DeliverableRow, type InstallmentRow, todayIST } from '../../lib/sigma';
import { ScopeEditor, ScopeTable, blankScopeRow, saveScope, scopeDrafts, scopePreview, scopeProblem, scopeRowFrom, type EditRow } from '../contracts/ScopeOfWork';
import { Button, Field, Input, Select, SidePanel, Textarea, cx, useToast } from '../client/ClientUI';

const db = supabase as any;

/**
 * Admin writes the whole contract in SIGMA: details → scope of work → terms → payment plan → review & send.
 * The scope rows are the deliverables the client sees and signs; signing turns them into active deliverables.
 * Milestone contracts: the value is final (GST included); accepting requests Term 1 and full access opens once it's verified.
 * Monthly contracts (prepaid fee or postpaid for the work done): work opens on signing and each month is billed from Billing.
 */

type Step = 'details' | 'scope' | 'terms' | 'plan' | 'review';
const STEPS: { id: Step; label: string }[] = [
  { id: 'details', label: 'Details' },
  { id: 'scope', label: 'Scope of work' },
  { id: 'terms', label: 'Terms' },
  { id: 'plan', label: 'Payment plan' },
  { id: 'review', label: 'Review & send' },
];

interface Term { name: string; pct: string }
const QUICK: { label: string; pcts: number[] }[] = [
  { label: '50 / 30 / 20', pcts: [50, 30, 20] },
  { label: '40 / 30 / 30', pcts: [40, 30, 30] },
  { label: '50 / 50', pcts: [50, 50] },
  { label: '100% upfront', pcts: [100] },
];
const termsFrom = (pcts: number[]): Term[] => pcts.map((p, i) => ({ name: i === 0 ? 'Advance' : i === pcts.length - 1 ? 'Final payment' : `Term ${i + 1}`, pct: String(p) }));

const PLACEHOLDERS = ['{client}', '{project}', '{value}', '{start_date}', '{end_date}', '{today}'] as const;

const STARTER = `1. Scope of work
{client} engages us for "{project}". The deliverables, quantities and timelines are listed in the project on SIGMA 1.

2. Fees and payment
The total contract value is {value} (all taxes included). Payment follows the plan in this contract. Work starts after the first payment is received.

3. Drafts and changes
Each deliverable includes up to 3 drafts. Changes requested after the last included draft are charged extra, at a price agreed before the work starts.

4. Timelines
The project runs from {start_date} to {end_date}. Delays in the client's inputs or approvals move the timeline by the same amount.

5. Late payment
If a payment is more than 7 days overdue, access to the project and its files is paused until the payment is received.

6. Ownership
Final files are handed over once all payments are complete.`;

const STARTER_MONTHLY = `1. Scope of work
{client} engages us for "{project}" on a monthly basis. The monthly deliverables are listed in the project on SIGMA 1.

2. Fees and payment
Fees: {value}. Each month is billed with a GST invoice that lists the work it covers. Invoices are due within the days stated in this contract.

3. Drafts and changes
Each deliverable includes up to 3 drafts. Work outside the agreed monthly scope is charged extra, at a price agreed before the work starts.

4. Term
The engagement starts on {start_date} and runs until {end_date}, or until either side gives 30 days' written notice.

5. Late payment
If an invoice is not paid on time, we may pause downloads or work on the project until it is paid.

6. Ownership
Final files for each month are handed over once that month's invoice is paid.`;

const MODES: { id: BillingMode; title: string; desc: string }[] = [
  { id: 'milestones', title: 'Milestones', desc: 'One project, paid in parts (e.g. 50 / 30 / 20).' },
  { id: 'monthly_prepaid', title: 'Monthly · prepaid', desc: 'Fixed fee, billed before each month starts.' },
  { id: 'monthly_postpaid', title: 'Monthly · postpaid', desc: 'Billed after each month for the work done. Amount changes.' },
];
const thisMonth = () => todayIST().slice(0, 7);

interface Props {
  open: boolean;
  onClose: () => void;
  projectId: string;
  projectName: string;
  clientId: string | null;
  /** Existing unsent draft to edit; omit to create a new contract. */
  contract?: ContractRow | null;
  version?: ContractVersionRow | null;
  plan?: InstallmentRow[];
  /** The project's deliverables: its Draft ones (not on another contract) are this contract's scope. */
  deliverables?: DeliverableRow[];
  onSaved: () => Promise<void>;
}

export function ContractWizard({ open, onClose, projectId, projectName, clientId, contract, version, plan = [], deliverables = [], onSaved }: Props) {
  const toast = useToast();
  const [step, setStep] = useState<Step>('details');
  const [title, setTitle] = useState('');
  const [value, setValue] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [dueDays, setDueDays] = useState('7');
  const [docUrl, setDocUrl] = useState('');
  const [body, setBody] = useState('');
  const [terms, setTerms] = useState<Term[]>(termsFrom([50, 30, 20]));
  const [mode, setMode] = useState<BillingMode>('milestones');
  const [monthlyFee, setMonthlyFee] = useState('');
  const [estMin, setEstMin] = useState('');
  const [estMax, setEstMax] = useState('');
  const [billDue, setBillDue] = useState('15');
  const [startMonth, setStartMonth] = useState(thisMonth());
  const [clientName, setClientName] = useState('the client');
  const [templates, setTemplates] = useState<{ id: string; name: string; body: string }[]>([]);
  const [busy, setBusy] = useState<'draft' | 'send' | 'template' | null>(null);
  const existingScope = useMemo(() => scopeDrafts(deliverables, contract?.id ?? null), [deliverables, contract?.id]);
  const [scopeRows, setScopeRows] = useState<EditRow[]>([blankScopeRow()]);

  const planTerms = plan.filter(i => i.term_no != null).sort((a, b) => (a.term_no ?? 0) - (b.term_no ?? 0));
  /** Once a term was asked for or paid, the plan can only change from Billing. */
  const planLocked = planTerms.some(i => i.requested_at || Number(i.amount_paid) > 0);

  /** Unsent work in this form, kept for this browser tab so a refresh doesn't lose it. */
  const draftKey = `sigma:contract-draft:${projectId}:${contract?.id ?? 'new'}`;
  const [restored, setRestored] = useState(false);

  useEffect(() => {
    if (!open) { try { sessionStorage.removeItem(draftKey); } catch { /* storage unavailable */ } setRestored(false); return; }
    let draft: any = null;
    try { draft = JSON.parse(sessionStorage.getItem(draftKey) ?? 'null'); } catch { draft = null; }
    if (draft && typeof draft === 'object') {
      setStep(STEPS.some(x => x.id === draft.step) ? draft.step : 'details');
      setTitle(String(draft.title ?? '')); setValue(String(draft.value ?? '')); setStart(String(draft.start ?? ''));
      setEnd(String(draft.end ?? '')); setDueDays(String(draft.dueDays ?? '7')); setDocUrl(String(draft.docUrl ?? ''));
      setBody(String(draft.body ?? ''));
      setScopeRows(Array.isArray(draft.scopeRows) && draft.scopeRows.length ? draft.scopeRows : [blankScopeRow()]);
      setTerms(Array.isArray(draft.terms) && draft.terms.length ? draft.terms : termsFrom([50, 30, 20]));
      setMode(MODES.some(m => m.id === draft.mode) ? draft.mode : 'milestones');
      setMonthlyFee(String(draft.monthlyFee ?? '')); setEstMin(String(draft.estMin ?? '')); setEstMax(String(draft.estMax ?? ''));
      setBillDue(String(draft.billDue ?? '15')); setStartMonth(String(draft.startMonth || thisMonth()));
      setRestored(true);
    } else {
    setStep('details');
    setTitle(contract?.title ?? `${projectName} agreement`);
    setValue(contract?.contract_value != null ? String(contract.contract_value) : '');
    setStart(contract?.start_date ?? '');
    setEnd(contract?.end_date ?? '');
    setDueDays(String(contract?.first_term_due_days ?? 7));
    setDocUrl('');
    setBody(version?.terms_body ?? '');
    setScopeRows(existingScope.length ? existingScope.map(scopeRowFrom) : [blankScopeRow()]);
    setTerms(planTerms.length ? planTerms.map(t => ({ name: t.name, pct: String(t.percentage ?? '') })) : termsFrom([50, 30, 20]));
    setMode(contract?.billing_mode ?? 'milestones');
    setMonthlyFee(contract?.monthly_fee != null ? String(contract.monthly_fee) : '');
    setEstMin(contract?.monthly_estimate_min != null ? String(contract.monthly_estimate_min) : '');
    setEstMax(contract?.monthly_estimate_max != null ? String(contract.monthly_estimate_max) : '');
    setBillDue(String(contract?.bill_due_days ?? 15));
    setStartMonth(contract?.billing_start_month ? contract.billing_start_month.slice(0, 7) : thisMonth());
    setRestored(true);
    }
    void (async () => {
      if (clientId) {
        const { data } = await db.from('clients').select('company_name').eq('id', clientId).maybeSingle();
        if (data?.company_name) setClientName(data.company_name);
      }
      const { data: t } = await db.from('contract_templates').select('id, name, body').order('name');
      setTemplates(Array.isArray(t) ? t : []);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, contract?.id]);

  useEffect(() => {
    if (!open || !restored) return;
    try { sessionStorage.setItem(draftKey, JSON.stringify({ step, title, value, start, end, dueDays, docUrl, body, terms, scopeRows, mode, monthlyFee, estMin, estMax, billDue, startMonth })); } catch { /* storage full or unavailable */ }
  }, [open, restored, draftKey, step, title, value, start, end, dueDays, docUrl, body, terms, scopeRows, mode, monthlyFee, estMin, estMax, billDue, startMonth]);

  const monthly = mode !== 'milestones';
  const steps = monthly ? STEPS.filter(x => x.id !== 'plan') : STEPS;
  const amount = Number(value);
  const priceText = contractPriceLabel({
    contract_value: amount > 0 ? amount : null, billing_mode: mode,
    monthly_fee: Number(monthlyFee) > 0 ? Number(monthlyFee) : null,
    monthly_estimate_min: Number(estMin) > 0 ? Number(estMin) : null, monthly_estimate_max: Number(estMax) > 0 ? Number(estMax) : null,
  });
  const pctTotal = terms.reduce((s, t) => s + (Number(t.pct) || 0), 0);
  const fill = (text: string) =>
    text
      .split('{client}').join(clientName)
      .split('{project}').join(projectName)
      .split('{value}').join(monthly ? priceText : amount > 0 ? inr(amount) : '{value}')
      .split('{start_date}').join(start ? fmtDate(start) : 'the agreed start date')
      .split('{end_date}').join(end ? fmtDate(end) : 'the agreed end date')
      .split('{today}').join(fmtDate(todayIST()));

  const problems = useMemo(() => {
    const p: Partial<Record<Step, string>> = {};
    const due = Number(billDue);
    if (title.trim().length < 3) p.details = 'Give the contract a title.';
    else if (!monthly && !(amount > 0)) p.details = 'Enter the contract value (GST included).';
    else if (end && start && end < start) p.details = 'End date can’t be before the start date.';
    else if (!monthly && !(Number(dueDays) >= 0 && Number(dueDays) <= 90)) p.details = 'Term 1 due days must be 0–90.';
    else if (monthly && !/^\d{4}-\d{2}$/.test(startMonth)) p.details = 'Choose the first month that is billed.';
    else if (monthly && end && `${startMonth}-01` > end) p.details = 'The first billed month is after the end date.';
    else if (mode === 'monthly_prepaid' && !(Number(monthlyFee) > 0)) p.details = 'Enter the monthly fee.';
    else if (mode === 'monthly_postpaid' && ((estMin !== '' && !(Number(estMin) > 0)) || (estMax !== '' && !(Number(estMax) > 0)))) p.details = 'The usual range must be more than 0.';
    else if (mode === 'monthly_postpaid' && estMin !== '' && estMax !== '' && Number(estMax) < Number(estMin)) p.details = 'The usual range is the wrong way round.';
    else if (monthly && !(Number.isInteger(due) && due >= 1 && due <= 90)) p.details = 'Bills are due 1 to 90 days after they are issued.';
    else if (docUrl.trim() && !/^https:\/\/\S+$/i.test(docUrl.trim())) p.details = 'The document link must start with https://';
    const sp = scopeProblem(scopeRows);
    if (sp) p.scope = sp;
    if (body.trim().length < 20 && !docUrl.trim() && !version?.document_url) p.terms = 'Write the terms (at least a few lines) or add a document link.';
    if (!planLocked && !monthly) {
      if (terms.length < 1) p.plan = 'Add at least one payment term.';
      else if (terms.some(t => !(Number(t.pct) > 0))) p.plan = 'Each term needs a percentage above 0.';
      else if (Math.abs(pctTotal - 100) >= 0.01) p.plan = `The terms must add up to 100% (now ${Number(pctTotal.toFixed(2))}%).`;
    }
    return p;
  }, [title, amount, start, end, dueDays, docUrl, body, terms, pctTotal, planLocked, version?.document_url, scopeRows, monthly, mode, monthlyFee, estMin, estMax, billDue, startMonth]);

  /** The scope's last week as a date, when the weeks and the start date are known. */
  const scopeWeeks = Math.max(0, ...scopeRows.map(r => Number(r.week_to || r.week_from || 0)));
  const scopeEnd = start && scopeWeeks > 0
    ? (() => { const d = new Date(`${start}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + scopeWeeks * 7 - 1); return d.toISOString().slice(0, 10); })()
    : null;
  const datesNote = scopeWeeks > 0 && !start
    ? <p className="rounded-xl bg-ink-50 px-3.5 py-2.5 text-[12.5px] text-ink-700">The scope runs {scopeWeeks} week{scopeWeeks === 1 ? '' : 's'}. Add a start date in step 1, or the weeks will count from the day the client signs.</p>
    : scopeEnd && end && end < scopeEnd
      ? (
        <div className="flex flex-wrap items-center gap-3 rounded-xl bg-amber-50 px-3.5 py-2.5 text-[12.5px] text-amber-900">
          <span className="flex-1 min-w-[240px]">The scope runs {scopeWeeks} weeks, until <b>{fmtDate(scopeEnd)}</b>, but the contract ends on <b>{fmtDate(end)}</b>.</span>
          <Button size="sm" onClick={() => setEnd(scopeEnd)}>Change end date to {fmtDate(scopeEnd)}</Button>
        </div>
      )
      : null;

  const idx = Math.max(0, steps.findIndex(s => s.id === step));
  const canNext = !problems[step as Exclude<Step, 'review'>];
  const allOk = !problems.details && !problems.scope && !problems.terms && (monthly || !problems.plan);

  /** Switching to monthly while on the plan step: move to the next real step. */
  useEffect(() => { if (monthly && step === 'plan') setStep('review'); }, [monthly, step]);

  const saveTemplate = async () => {
    const name = window.prompt('Template name', `${title.trim() || 'Standard'} terms`);
    if (!name || name.trim().length < 2) return;
    setBusy('template');
    try {
      const { data: me } = await supabase.auth.getUser();
      const { error } = await db.from('contract_templates').insert({ name: name.trim(), body, created_by: me.user?.id ?? null });
      if (error) throw new Error(error.message);
      const { data: t } = await db.from('contract_templates').select('id, name, body').order('name');
      setTemplates(Array.isArray(t) ? t : []);
      toast('Template saved.');
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not save the template.', 'err');
    } finally { setBusy(null); }
  };

  const save = async (send: boolean) => {
    if (!allOk) return;
    setBusy(send ? 'send' : 'draft');
    try {
      let id = contract?.id ?? null;
      if (!id) {
        id = await rpc<string>('staff_create_contract', {
          p_project_id: projectId,
          p_title: title.trim(),
          p_ref: null,
          p_document_url: docUrl.trim() || null,
          p_document_file_id: null,
          p_contract_value: monthly ? null : amount,
          p_tax_note: 'GST included',
          p_start_date: start || null,
          p_end_date: end || null,
          p_renewal_date: null,
          p_terms_summary: null,
        });
      }
      await rpc('staff_update_contract_draft', {
        p_contract_id: id,
        p_title: title.trim(),
        p_contract_value: monthly ? null : amount,
        p_start_date: start || null,
        p_end_date: end || null,
        p_terms_body: body.trim() ? fill(body.trim()) : null,
        p_first_term_due_days: Number(dueDays),
      });
      await rpc('staff_set_contract_billing', {
        p_contract_id: id,
        p_mode: mode,
        p_monthly_fee: mode === 'monthly_prepaid' ? Number(monthlyFee) : null,
        p_estimate_min: mode === 'monthly_postpaid' && estMin !== '' ? Number(estMin) : null,
        p_estimate_max: mode === 'monthly_postpaid' && estMax !== '' ? Number(estMax) : null,
        p_due_days: monthly ? Number(billDue) : 15,
        p_start_month: monthly ? `${startMonth}-01` : null,
      });
      await saveScope(id!, scopeRows, existingScope);
      if (!planLocked && !monthly) {
        await rpc('staff_set_payment_plan', {
          p_contract_id: id,
          p_terms: terms.map(t => ({ name: t.name.trim() || null, percentage: Number(t.pct) })),
        });
      }
      if (send) await rpc('staff_send_contract', { p_contract_id: id });
      toast(send ? 'Contract sent. The client sees it as soon as they sign in.' : 'Contract saved as a draft.');
      onClose();
      await onSaved();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not save the contract.', 'err');
    } finally { setBusy(null); }
  };

  const footer = (
    <>
      {idx > 0 && <Button icon={ArrowLeft} onClick={() => setStep(steps[idx - 1].id)}>Back</Button>}
      <div className="flex-1" />
      {step !== 'review' ? (
        <Button variant="primary" disabled={!canNext} onClick={() => setStep(steps[idx + 1].id)}>
          Next <ArrowRight size={15} />
        </Button>
      ) : (
        <>
          <Button icon={Save} loading={busy === 'draft'} disabled={!allOk || !!busy} onClick={() => void save(false)}>Save draft</Button>
          <Button variant="primary" icon={Send} loading={busy === 'send'} disabled={!allOk || !!busy || !clientId} onClick={() => void save(true)}>Send to client</Button>
        </>
      )}
    </>
  );

  return (
    <SidePanel open={open} onClose={onClose} wide={step === 'scope' || step === 'review'} title={contract ? 'Edit contract draft' : 'New contract'} sub={`${projectName} · ${clientName}`} footer={footer}>
      <ol className="flex items-center gap-1.5 mb-5 max-w-[720px]" aria-label="Steps">
        {steps.map((s, i) => (
          <li key={s.id} className="flex-1">
            <button
              type="button"
              onClick={() => { if (i <= idx || steps.slice(0, i).every(x => !problems[x.id as Exclude<Step, 'review'>])) setStep(s.id); }}
              className={cx('w-full text-left rounded-xl px-2.5 py-2 text-[11.5px] font-semibold transition-colors',
                s.id === step ? 'bg-primary text-white' : i < idx ? 'bg-primary/10 text-primary' : 'bg-ink-50 text-ink-500')}
              aria-current={s.id === step ? 'step' : undefined}
            >
              <span className="block opacity-75">Step {i + 1}</span>{s.label}
            </button>
          </li>
        ))}
      </ol>

      {step === 'details' && (
        <div className="space-y-4">
          <Field label="Contract title" required><Input value={title} onChange={e => setTitle(e.target.value)} placeholder="Brand campaign agreement" /></Field>
          <div>
            <span className="label">How is it paid?</span>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 mt-1" role="radiogroup" aria-label="How is it paid">
              {MODES.map(m => (
                <button key={m.id} type="button" role="radio" aria-checked={mode === m.id} onClick={() => setMode(m.id)}
                  className={cx('text-left rounded-2xl border px-3.5 py-3 transition-colors',
                    mode === m.id ? 'border-primary bg-primary/5 ring-1 ring-primary' : 'border-ink-200 hover:bg-ink-50')}>
                  <span className="block text-[13px] font-semibold text-ink-900">{m.title}</span>
                  <span className="block text-[12px] text-ink-500 mt-0.5 leading-snug">{m.desc}</span>
                </button>
              ))}
            </div>
          </div>
          {!monthly && (
            <Field label="Contract value (₹)" required hint="The final amount the client pays, GST included.">
              <Input type="number" min={0} step="1" inputMode="decimal" value={value} onChange={e => setValue(e.target.value)} placeholder="100000" />
            </Field>
          )}
          {mode === 'monthly_prepaid' && (
            <Field label="Monthly fee (₹, before GST)" required hint="Billed before each month starts. GST is added on the bill.">
              <Input type="number" min={1} step="1" inputMode="decimal" value={monthlyFee} onChange={e => setMonthlyFee(e.target.value)} placeholder="50000" />
            </Field>
          )}
          {mode === 'monthly_postpaid' && (
            <Field label="Usual monthly range (₹, before GST)" hint="Optional. Shown to the client so they know roughly what to expect. Each bill is made from the work actually done.">
              <div className="grid grid-cols-2 gap-3">
                <Input type="number" min={1} step="1" inputMode="decimal" aria-label="From" value={estMin} onChange={e => setEstMin(e.target.value)} placeholder="From, e.g. 40000" />
                <Input type="number" min={1} step="1" inputMode="decimal" aria-label="To" value={estMax} onChange={e => setEstMax(e.target.value)} placeholder="To, e.g. 60000" />
              </div>
            </Field>
          )}
          <div className="grid grid-cols-2 gap-3">
            <Field label="Start date"><Input type="date" value={start} onChange={e => { setStart(e.target.value); if (e.target.value) setStartMonth(e.target.value.slice(0, 7)); }} /></Field>
            <Field label={monthly ? 'End date (optional)' : 'End date'} hint={monthly ? 'Leave empty if it runs until stopped.' : undefined}><Input type="date" value={end} onChange={e => setEnd(e.target.value)} /></Field>
          </div>
          {monthly ? (
            <div className="grid grid-cols-2 gap-3">
              <Field label="First month billed" required hint={mode === 'monthly_postpaid' ? 'Its bill is made after the month ends.' : 'Its bill is made before the month starts.'}>
                <Input type="month" value={startMonth} onChange={e => setStartMonth(e.target.value)} />
              </Field>
              <Field label="Each bill is due" required hint="Days after the bill is issued.">
                <div className="flex items-center gap-1.5">
                  <Input type="number" min={1} max={90} step={1} className="!w-20" aria-label="Days" value={billDue} onChange={e => setBillDue(e.target.value)} />
                  <span className="text-[12.5px] text-ink-500 mr-1">days</span>
                  {[7, 15, 30].map(d => (
                    <button key={d} type="button" onClick={() => setBillDue(String(d))}
                      className={cx('rounded-full border px-2.5 py-1 text-[12px] font-semibold', billDue === String(d) ? 'border-primary bg-primary/10 text-primary' : 'border-ink-200 text-ink-700 hover:bg-ink-50')}>{d}</button>
                  ))}
                </div>
              </Field>
            </div>
          ) : (
            <Field label="Term 1 is due" hint="Days after the client accepts. Full access opens once you verify this payment.">
              <Select value={dueDays} onChange={e => setDueDays(e.target.value)}>
                {[0, 3, 5, 7, 10, 14, 30].map(d => <option key={d} value={d}>{d === 0 ? 'On acceptance' : `${d} days after acceptance`}</option>)}
              </Select>
            </Field>
          )}
          {monthly && <p className="text-[12px] text-ink-500 rounded-xl bg-ink-50 px-3.5 py-2.5">Work starts as soon as the client signs. If a bill isn’t paid on time, you’re notified and decide what happens: remind, give more time, lock downloads or pause work.</p>}
          {!contract && (
            <Field label="Signed document link (optional)" hint="If you also have the contract as a PDF on Drive or Dropbox (https://).">
              <Input value={docUrl} onChange={e => setDocUrl(e.target.value)} placeholder="https://" />
            </Field>
          )}
          {problems.details && <p className="text-[12px] text-warn">{problems.details}</p>}
        </div>
      )}

      {step === 'scope' && (
        <div className="space-y-3">
          <p className="text-[12.5px] text-ink-600">What you’ll deliver, week by week. The client sees this on the contract before signing. Each row becomes a deliverable that’s tracked until the client signs off the project. Start from a template or add sections and rows yourself.</p>
          {datesNote}
          <ScopeEditor rows={scopeRows} onChange={setScopeRows} />
          {problems.scope && <p className="text-[12px] text-warn">{problems.scope}</p>}
        </div>
      )}

      {step === 'terms' && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Select
              aria-label="Start from a template"
              className="!w-auto flex-1 min-w-[180px]"
              value=""
              onChange={e => {
                const v = e.target.value;
                if (!v) return;
                const next = v === '__starter' ? STARTER : v === '__starter_monthly' ? STARTER_MONTHLY : templates.find(t => t.id === v)?.body ?? '';
                if (body.trim() && !window.confirm('Replace the current text with this template?')) return;
                setBody(next);
              }}
            >
              <option value="">Start from a template…</option>
              <option value="__starter">SIGMA standard terms (milestones)</option>
              <option value="__starter_monthly">SIGMA standard terms (monthly)</option>
              {templates.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
            </Select>
            <Button size="sm" loading={busy === 'template'} disabled={body.trim().length < 20} onClick={() => void saveTemplate()}>Save as template</Button>
          </div>
          <Textarea
            value={body}
            onChange={e => setBody(e.target.value)}
            rows={14}
            className="font-[inherit] text-[13px] leading-relaxed min-h-[280px]"
            placeholder="Write the terms and conditions the client will accept…"
          />
          <div className="flex flex-wrap gap-1.5 items-center">
            <span className="text-[11.5px] text-ink-500 mr-1">Insert:</span>
            {PLACEHOLDERS.map(p => (
              <button key={p} type="button" onClick={() => setBody(b => (b ? `${b}${b.endsWith(' ') || b.endsWith('\n') ? '' : ' '}${p}` : p))}
                className="rounded-full border border-ink-200 px-2.5 py-1 text-[11.5px] font-mono text-ink-700 hover:bg-ink-50">{p}</button>
            ))}
          </div>
          <p className="text-[11.5px] text-ink-500">Placeholders are filled in when you save: {'{client}'} → {clientName}, {'{value}'} → {monthly ? priceText : amount > 0 ? inr(amount) : 'the value'}.</p>
          {problems.terms && <p className="text-[12px] text-warn">{problems.terms}</p>}
        </div>
      )}

      {step === 'plan' && (
        <div className="space-y-4">
          {planLocked ? (
            <p className="text-[13px] text-ink-600 rounded-2xl bg-ink-50 p-3.5">Payments were already requested on this plan, so it stays as it is. Adjust the remaining terms from Billing.</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {QUICK.map(q => (
                <button key={q.label} type="button" onClick={() => setTerms(termsFrom(q.pcts))}
                  className={cx('rounded-full border px-3 py-1.5 text-[12.5px] font-semibold',
                    terms.map(t => Number(t.pct)).join('/') === q.pcts.join('/') ? 'border-primary bg-primary/10 text-primary' : 'border-ink-200 text-ink-700 hover:bg-ink-50')}>
                  {q.label}
                </button>
              ))}
            </div>
          )}
          <ul className="space-y-2">
            {(planLocked ? planTerms.map(t => ({ name: t.name, pct: String(t.percentage ?? '') })) : terms).map((t, i) => (
              <li key={i} className="grid grid-cols-[1fr_90px_110px_auto] gap-2 items-center">
                <Input aria-label={`Term ${i + 1} name`} value={t.name} disabled={planLocked}
                  onChange={e => setTerms(ts => ts.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
                <div className="relative">
                  <Input aria-label={`Term ${i + 1} percentage`} type="number" min={1} max={100} value={t.pct} disabled={planLocked} className="pr-7"
                    onChange={e => setTerms(ts => ts.map((x, j) => (j === i ? { ...x, pct: e.target.value } : x)))} />
                  <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[12px] text-ink-400">%</span>
                </div>
                <span className="text-[13px] font-semibold text-ink-900 text-right tabular-nums">{amount > 0 ? inr(Math.round(amount * (Number(t.pct) || 0)) / 100) : '—'}</span>
                {!planLocked && terms.length > 1 ? (
                  <button type="button" className="icon-btn" aria-label={`Remove term ${i + 1}`} onClick={() => setTerms(ts => ts.filter((_, j) => j !== i))}><Trash2 size={15} /></button>
                ) : <span className="w-9" />}
              </li>
            ))}
          </ul>
          {!planLocked && (
            <div className="flex items-center justify-between">
              <Button size="sm" icon={Plus} disabled={terms.length >= 10} onClick={() => setTerms(ts => [...ts, { name: `Term ${ts.length + 1}`, pct: String(Math.max(0, 100 - pctTotal)) }])}>Add term</Button>
              <span className={cx('text-[13px] font-semibold tabular-nums', Math.abs(pctTotal - 100) < 0.01 ? 'text-ok' : 'text-warn')}>Total {Number(pctTotal.toFixed(2))}%</span>
            </div>
          )}
          <p className="text-[11.5px] text-ink-500">Term 1 is requested automatically when the client accepts. You request the other terms from Billing when they’re due.</p>
          {problems.plan && <p className="text-[12px] text-warn">{problems.plan}</p>}
        </div>
      )}

      {step === 'review' && (
        <div className="space-y-4">
          <div className="rounded-2xl border border-ink-100 p-4">
            <p className="font-display text-lg font-bold text-ink-950">{title}</p>
            <p className="text-[13px] text-ink-600 mt-0.5">{clientName} · {projectName}</p>
            <div className="mt-3 grid grid-cols-2 gap-2 text-[13px]">
              <span className="text-ink-500">Paid</span><span className="font-semibold text-right">{BILLING_MODE_LABEL[mode]}</span>
              <span className="text-ink-500">{monthly ? 'Price' : 'Value (GST incl.)'}</span><span className="font-semibold text-right">{monthly ? priceText : inr(amount)}</span>
              <span className="text-ink-500">Dates</span><span className="text-right">{start ? fmtDate(start) : '—'} → {end ? fmtDate(end) : monthly ? 'until stopped' : '—'}</span>
              {monthly ? (
                <>
                  <span className="text-ink-500">First month billed</span><span className="text-right">{/^\d{4}-\d{2}$/.test(startMonth) ? monthLabel(`${startMonth}-01`) : '—'}</span>
                  <span className="text-ink-500">Each bill due</span><span className="text-right">{billDue} days after it’s issued</span>
                </>
              ) : (
                <><span className="text-ink-500">Term 1 due</span><span className="text-right">{Number(dueDays) === 0 ? 'On acceptance' : `${dueDays} days after acceptance`}</span></>
              )}
            </div>
          </div>
          {datesNote}
          <div className="rounded-2xl border border-ink-100 p-4">
            <p className="text-[12px] font-semibold text-ink-500 uppercase tracking-wide mb-2">Scope of work</p>
            <ScopeTable rows={scopePreview(scopeRows)} />
          </div>
          {!monthly && <div className="rounded-2xl border border-ink-100 p-4">
            <p className="text-[12px] font-semibold text-ink-500 uppercase tracking-wide mb-2">Payment plan</p>
            <ul className="space-y-1 text-[13px]">
              {(planLocked ? planTerms.map(t => ({ name: t.name, pct: String(t.percentage ?? '') })) : terms).map((t, i) => (
                <li key={i} className="flex justify-between"><span>{i + 1}. {t.name || `Term ${i + 1}`} · {t.pct}%</span><span className="font-semibold tabular-nums">{inr(Math.round(amount * (Number(t.pct) || 0)) / 100)}</span></li>
              ))}
            </ul>
          </div>}
          <div className="rounded-2xl border border-ink-100 p-4">
            <p className="text-[12px] font-semibold text-ink-500 uppercase tracking-wide mb-2">What the client will read</p>
            <div className="max-h-64 overflow-y-auto whitespace-pre-line text-[13px] leading-relaxed text-ink-800">{body.trim() ? fill(body.trim()) : 'See the attached document.'}</div>
          </div>
          {!clientId && <p className="text-[12px] text-warn">This project has no client yet, so it can only be saved as a draft.</p>}
          <p className="text-[11.5px] text-ink-500">{monthly ? 'After sending, the client sees only the contract and Help until they accept. Work opens as soon as they sign.' : 'After sending, the client sees only the contract and Help until they accept and you verify Term 1.'}</p>
        </div>
      )}
    </SidePanel>
  );
}
