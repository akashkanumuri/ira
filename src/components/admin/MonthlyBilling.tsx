import { useCallback, useEffect, useMemo, useState } from 'react';
import { BellRing, CalendarPlus, FileText, Lock, PauseCircle, PlayCircle, Plus, Receipt, Unlock, XCircle } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { openForInstallment } from '../accounts/documents';
import {
  BILLING_MODE_LABEL, contractPriceLabel, errorMessage, fmtDate, inr, installmentTotal, monthLabel, rpc, todayIST,
  type ContractRow, type DeliverableRow, type InstallmentRow,
} from '../../lib/sigma';
import { Alert, Button, Card, CardHead, Dialog, Field, Select, SidePanel, Status, Textarea, cx, useToast } from '../client/ClientUI';

/**
 * Monthly contracts (prepaid fee, or postpaid for the work done): one row per month, a bill made from the work
 * delivered that month, and — when a bill is late — the admin decides: remind, more time, lock downloads, pause work.
 * Nothing locks or pauses on its own.
 */

const db = supabase as any;

const addMonths = (iso: string, n: number) => {
  const d = new Date(`${iso.slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 10);
};
const firstOfMonth = (iso: string) => `${iso.slice(0, 7)}-01`;
const addDays = (iso: string, n: number) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };

interface Pause { work_paused_at: string | null; work_paused_reason: string | null; work_paused_installment_id: string | null }

/** Shown on the project when work is paused over an unpaid bill. */
export function WorkPausedBanner({ projectId, refreshKey }: { projectId: string; refreshKey?: unknown }) {
  const [p, setP] = useState<Pause | null>(null);
  useEffect(() => {
    void db.from('projects').select('work_paused_at, work_paused_reason, work_paused_installment_id').eq('id', projectId).maybeSingle()
      .then(({ data }: { data: Pause | null }) => setP(data ?? null));
  }, [projectId, refreshKey]);
  if (!p?.work_paused_at) return null;
  return (
    <div className="mb-4">
      <Alert tone="warn" title={`Work paused since ${fmtDate(p.work_paused_at)}`}>{p.work_paused_reason ?? 'Payment pending.'} Resume it from Billing once it’s sorted out.</Alert>
    </div>
  );
}

type Act = { bill: InstallmentRow; kind: 'extend' | 'lock' | 'pause' } | null;

export function MonthlyBillingCard({ contract, installments, deliverables, projectId, projectName, clientId, reload, onOpen }: {
  contract: ContractRow; installments: InstallmentRow[]; deliverables: DeliverableRow[];
  projectId: string; projectName: string; clientId: string | null; reload: () => Promise<void>;
  /** Opens the bill's details (payments, record a payment, status). */
  onOpen: (installmentId: string) => void;
}) {
  const toast = useToast();
  const [pause, setPause] = useState<Pause | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [billFor, setBillFor] = useState<string | null>(null);
  const [act, setAct] = useState<Act>(null);
  const [days, setDays] = useState('7');
  const [reason, setReason] = useState('');

  const loadPause = useCallback(async () => {
    const { data } = await db.from('projects').select('work_paused_at, work_paused_reason, work_paused_installment_id').eq('id', projectId).maybeSingle();
    setPause(data ?? null);
  }, [projectId]);
  useEffect(() => { void loadPause(); }, [loadPause, installments]);

  const today = todayIST();
  const cur = firstOfMonth(today);
  const prepaid = contract.billing_mode === 'monthly_prepaid';
  const signed = !!contract.accepted_at;
  const ended = !!contract.end_date && contract.end_date < today;

  const months = useMemo(() => {
    if (!contract.billing_start_month) return [] as string[];
    let last = prepaid ? addMonths(cur, 1) : cur;
    if (contract.end_date) last = [last, firstOfMonth(contract.end_date)].sort()[0];
    const out: string[] = [];
    for (let m = contract.billing_start_month, i = 0; m <= last && i < 60; m = addMonths(m, 1), i++) out.push(m);
    return out.reverse();
  }, [contract.billing_start_month, contract.end_date, prepaid, cur]);

  const billOf = (m: string) => installments.find(i => i.contract_id === contract.id && i.bill_month === m && i.status_override !== 'Cancelled');
  const canBill = (m: string) => signed && (prepaid ? m <= addMonths(cur, 1) : (m < cur || (m === cur && ended)));
  const lockedFor = (b: InstallmentRow) => deliverables.some(d => d.lock_state === 'locked_manual' && d.lock_reason === `Payment pending: ${b.name}`);

  const run = async (key: string, fn: () => Promise<string | void>) => {
    setBusy(key);
    try {
      const msg = await fn();
      if (msg) toast(msg);
      await reload(); await loadPause();
      return true;
    } catch (e) { toast(errorMessage(e), 'err'); return false; } finally { setBusy(null); }
  };
  const action = (b: InstallmentRow, a: string, extra: { p_days?: number; p_reason?: string | null } = {}) =>
    run(a + b.id, () => rpc<string>('finance_month_bill_action', { p_installment_id: b.id, p_action: a, p_days: extra.p_days ?? null, p_reason: extra.p_reason ?? null }));

  const pausedHere = (b: InstallmentRow) => pause?.work_paused_at && pause.work_paused_installment_id === b.id;

  return (
    <Card>
      <CardHead
        title={`Monthly billing · ${BILLING_MODE_LABEL[contract.billing_mode ?? 'monthly_postpaid']}`}
        desc={`${contractPriceLabel(contract)} · each bill due ${contract.bill_due_days ?? 15} days after it’s issued`}
      />
      {!signed && <p className="text-[13px] text-ink-600 mb-3">Bills can be made once the client signs the contract.</p>}
      {pause?.work_paused_at && (
        <div className="mb-3 flex flex-wrap items-center gap-3 rounded-xl bg-amber-50 px-3.5 py-2.5 text-[12.5px] text-amber-900">
          <PauseCircle size={16} className="shrink-0" />
          <span className="flex-1 min-w-[200px]">Work paused since {fmtDate(pause.work_paused_at)}: {pause.work_paused_reason}</span>
          {pause.work_paused_installment_id && (
            <Button size="sm" icon={PlayCircle} loading={busy === 'resume'} onClick={() => void run('resume', () => rpc<string>('finance_month_bill_action', { p_installment_id: pause.work_paused_installment_id, p_action: 'resume', p_days: null, p_reason: null }))}>Resume work</Button>
          )}
        </div>
      )}
      {months.length === 0 ? (
        <p className="text-[13px] text-ink-500">No months yet.</p>
      ) : (
        <ul className="divide-y divide-line">
          {months.map(m => {
            const b = billOf(m);
            const late = b?.status === 'Overdue';
            const open = b && !['Paid', 'Cancelled', 'Waived'].includes(b.status);
            return (
              <li key={m} className={cx('py-3 flex flex-wrap items-center gap-x-4 gap-y-2', late && 'bg-rose-50/40 -mx-4 px-4')}>
                <div className="min-w-[150px] flex-1">
                  {b
                    ? <button type="button" className="text-[13.5px] font-semibold text-ink-900 hover:underline" onClick={() => onOpen(b.id)}>{monthLabel(m)}</button>
                    : <div className="text-[13.5px] font-semibold text-ink-900">{monthLabel(m)}</div>}
                  {b ? (
                    <div className="text-xs text-ink-500">
                      <span className="font-mono">{b.invoice_number ?? '—'}</span> · {inr(installmentTotal(b))}
                      {Number(b.amount_paid) > 0 && b.status !== 'Paid' ? ` · ${inr(b.amount_paid)} paid` : ''} · due {fmtDate(b.due_date)}
                    </div>
                  ) : (
                    <div className="text-xs text-ink-500">
                      {!prepaid && m === cur && !ended ? 'In progress. Bill it after the month ends.'
                        : !prepaid && m > cur ? 'Not started'
                        : canBill(m) ? 'Not billed yet' : 'Not billed'}
                    </div>
                  )}
                </div>
                {b ? <Status s={b.status} /> : canBill(m) ? <span className="text-[11.5px] font-semibold rounded-full bg-amber-50 text-amber-800 px-2.5 py-1">To bill</span> : null}
                <div className="flex flex-wrap gap-1.5 justify-end">
                  {!b && canBill(m) && <Button size="sm" variant="primary" icon={Receipt} onClick={() => setBillFor(m)}>Make bill</Button>}
                  {b?.invoice_number && <Button size="sm" icon={FileText} onClick={() => { openForInstallment(b.id).catch((e: unknown) => toast(errorMessage(e), 'err')); }}>Invoice</Button>}
                  {b && open && (
                    <>
                      <Button size="sm" icon={BellRing} loading={busy === 'remind' + b.id} onClick={() => void action(b, 'remind')}>Remind</Button>
                      <Button size="sm" icon={CalendarPlus} onClick={() => { setDays('7'); setReason(''); setAct({ bill: b, kind: 'extend' }); }}>More time</Button>
                      {lockedFor(b)
                        ? <Button size="sm" icon={Unlock} loading={busy === 'unlock' + b.id} onClick={() => void action(b, 'unlock')}>Unlock downloads</Button>
                        : <Button size="sm" icon={Lock} onClick={() => { setReason(''); setAct({ bill: b, kind: 'lock' }); }}>Lock downloads</Button>}
                      {pausedHere(b)
                        ? <Button size="sm" icon={PlayCircle} loading={busy === 'resume' + b.id} onClick={() => void action(b, 'resume')}>Resume work</Button>
                        : !pause?.work_paused_at && <Button size="sm" icon={PauseCircle} onClick={() => { setReason(''); setAct({ bill: b, kind: 'pause' }); }}>Pause work</Button>}
                    </>
                  )}
                  {b && !open && lockedFor(b) && <Button size="sm" icon={Unlock} loading={busy === 'unlock' + b.id} onClick={() => void action(b, 'unlock')}>Unlock downloads</Button>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-[11.5px] text-ink-500 mt-3">You and finance are notified when a month is ready to bill and when a bill is overdue. Nothing locks or pauses on its own. When a bill is fully paid, its download lock and work pause are lifted automatically.</p>

      {billFor && (
        <MakeBillPanel
          contract={contract} month={billFor} deliverables={deliverables} projectName={projectName} clientId={clientId}
          onClose={() => setBillFor(null)} onDone={async () => { setBillFor(null); await reload(); }}
        />
      )}

      <Dialog
        open={act?.kind === 'extend'}
        onClose={() => setAct(null)}
        title={`Give more time · ${act?.bill.name ?? ''}`}
        desc="Moves the due date. The client is told the new date."
        footer={<><Button onClick={() => setAct(null)}>Cancel</Button><Button variant="primary" loading={!!act && busy === 'extend' + act.bill.id} onClick={async () => { if (act && await action(act.bill, 'extend', { p_days: Number(days), p_reason: reason.trim() || null })) setAct(null); }}>Move the due date</Button></>}
      >
        <div className="space-y-3">
          <Field label="More days" hint={act ? `New due date: ${fmtDate(addDays([act.bill.due_date ?? today, today].sort()[1], Number(days)))}` : undefined}>
            <Select value={days} onChange={e => setDays(e.target.value)}>{[3, 7, 10, 15, 30].map(d => <option key={d} value={d}>{d} days</option>)}</Select>
          </Field>
          <Field label="Note (optional)"><Textarea value={reason} onChange={e => setReason(e.target.value)} maxLength={300} placeholder="Client asked till the 10th" /></Field>
        </div>
      </Dialog>
      <Dialog
        open={act?.kind === 'lock'}
        onClose={() => setAct(null)}
        tone="danger"
        title={`Lock downloads · ${act?.bill.name ?? ''}`}
        desc="The client can still see the project, but can’t download any files until this bill is paid or you unlock it."
        footer={<><Button onClick={() => setAct(null)}>Cancel</Button><Button variant="danger" loading={!!act && busy === 'lock' + act.bill.id} onClick={async () => { if (act && await action(act.bill, 'lock', { p_reason: reason.trim() || null })) setAct(null); }}>Lock downloads</Button></>}
      >
        <Field label="Note for the record (optional)"><Textarea value={reason} onChange={e => setReason(e.target.value)} maxLength={300} /></Field>
      </Dialog>
      <Dialog
        open={act?.kind === 'pause'}
        onClose={() => setAct(null)}
        tone="danger"
        title={`Pause work · ${projectName}`}
        desc="The project team and everyone with open tasks here is told to stop until you resume. The client isn’t told."
        footer={<><Button onClick={() => setAct(null)}>Cancel</Button><Button variant="danger" loading={!!act && busy === 'pause' + act.bill.id} onClick={async () => { if (act && await action(act.bill, 'pause', { p_reason: reason.trim() || null })) setAct(null); }}>Pause work</Button></>}
      >
        <Field label="Reason the team sees (optional)"><Textarea value={reason} onChange={e => setReason(e.target.value)} maxLength={300} placeholder={act ? `Payment pending: ${act.bill.name}` : ''} /></Field>
      </Dialog>
    </Card>
  );
}

/* ------------------------------------------------------------------ make one month's bill */

interface Line { key: string; description: string; qty: string; rate: string; gst: string }
const GST_RATES = ['0', '5', '12', '18', '28', '40'];
let lineSeq = 0;
const newLine = (description = '', rate = '', gst = '18'): Line => ({ key: `l${++lineSeq}`, description, qty: '1', rate, gst });
const num = (v: string) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

function MakeBillPanel({ contract, month, deliverables, projectName, clientId, onClose, onDone }: {
  contract: ContractRow; month: string; deliverables: DeliverableRow[]; projectName: string; clientId: string | null;
  onClose: () => void; onDone: () => Promise<void>;
}) {
  const toast = useToast();
  const prepaid = contract.billing_mode === 'monthly_prepaid';
  const [company, setCompany] = useState<{ gstin: string | null; default_gst_rate: number | null; state_code: string | null; legal_name: string | null } | null | undefined>(undefined);
  const [profile, setProfile] = useState<{ state_code: string | null } | null | undefined>(undefined);
  const [lines, setLines] = useState<Line[]>([]);
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const end = addMonths(month, 1);
  const delivered = deliverables.filter(d => {
    const at = (d.ready_at ?? d.completed_at)?.slice(0, 10);
    return !!at && at >= month && at < end;
  });

  useEffect(() => {
    void (async () => {
      const [{ data: c }, { data: p }] = await Promise.all([
        db.from('company_profile').select('gstin, default_gst_rate, state_code, legal_name').maybeSingle(),
        clientId ? db.from('client_billing_profiles').select('state_code').eq('client_id', clientId).maybeSingle() : Promise.resolve({ data: null }),
      ]);
      setCompany(c ?? null); setProfile(p ?? null);
      const gst = String(c?.gstin ? c?.default_gst_rate ?? 18 : 0);
      setLines(prepaid
        ? [newLine(`Monthly fee · ${monthLabel(month)}`, contract.monthly_fee != null ? String(contract.monthly_fee) : '', gst)]
        : [newLine(`${projectName} · ${monthLabel(month)}`, '', gst)]);
    })();
  }, [clientId, contract.monthly_fee, month, prepaid, projectName]);

  const gstDefault = String(company?.gstin ? company?.default_gst_rate ?? 18 : 0);
  const setLine = (key: string, k: keyof Line, v: string) => setLines(ls => ls.map(l => (l.key === key ? { ...l, [k]: v } : l)));
  const calc = lines.map(l => { const taxable = Math.round(num(l.qty) * num(l.rate) * 100) / 100; return { taxable, tax: Math.round(taxable * num(l.gst)) / 100 }; });
  const taxable = calc.reduce((s, x) => s + x.taxable, 0); const tax = calc.reduce((s, x) => s + x.tax, 0);
  const intra = !!profile && profile.state_code === company?.state_code;
  const due = addDays(todayIST(), contract.bill_due_days ?? 15);
  const problem = company === undefined || profile === undefined ? 'Loading…'
    : company === null ? 'Add your company details in Finance & accounts → Settings first.'
    : (!company.legal_name || !company.state_code) ? 'Add your company details in Finance & accounts → Settings first.'
    : profile === null ? 'This client needs billing details (legal name and state) first. Add them in Finance & accounts.'
    : !lines.length ? 'Add a line.'
    : lines.some(l => !l.description.trim()) ? 'Every line needs a description.'
    : lines.some(l => num(l.qty) <= 0) ? 'Quantity must be more than 0.'
    : lines.some(l => num(l.gst) > 0) && !company?.gstin ? 'Add your GSTIN in Settings to charge GST.'
    : taxable <= 0 ? 'The total is zero.' : '';
  const addDelivered = () => setLines(ls => {
    const have = new Set(ls.map(l => l.description));
    const extra = delivered.map(d => `${d.deliverable_number} · ${d.name}`).filter(t => !have.has(t)).map(t => newLine(t, '', gstDefault));
    const keep = ls.filter(l => l.description.trim() || l.rate);
    return [...keep, ...extra].slice(0, 50);
  });

  const issue = async () => {
    setBusy(true);
    try {
      const res = await rpc<{ invoice_no: string; installment_id: string }>('finance_issue_month_bill', {
        p_contract_id: contract.id, p_month: month, p_notes: notes.trim() || null,
        p_lines: lines.map(l => ({ description: l.description.trim(), qty: num(l.qty), rate: num(l.rate), gst_rate: num(l.gst) })),
      });
      toast(`${monthLabel(month)} bill ${res.invoice_no} issued. The client has been told.`);
      await onDone();
    } catch (e) { toast(errorMessage(e), 'err'); } finally { setBusy(false); }
  };

  return (
    <SidePanel
      open
      wide
      onClose={() => { if (!busy) onClose(); }}
      title={`${monthLabel(month)} bill`}
      sub={`${projectName} · ${prepaid ? 'prepaid, fixed fee' : 'postpaid, for the work done'}`}
      footer={<>
        {problem && <span className="text-[12.5px] text-amber-800 mr-auto">{problem}</span>}
        <Button onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant="primary" icon={Receipt} loading={busy} disabled={busy || !!problem} onClick={() => void issue()}>Issue bill · {inr(taxable + tax)}</Button>
      </>}
    >
      <div className="space-y-5">
        <section>
          <h3 className="text-[13px] font-semibold text-ink-900 mb-1.5">Delivered in {monthLabel(month)}</h3>
          {delivered.length ? (
            <>
              <ul className="rounded-2xl border border-line divide-y divide-line text-[13px]">
                {delivered.map(d => (
                  <li key={d.id} className="px-3.5 py-2 flex items-center justify-between gap-3">
                    <span className="min-w-0 truncate"><span className="font-mono text-xs text-ink-500 mr-1.5">{d.deliverable_number}</span>{d.name}</span>
                    <span className="text-xs text-ink-500 shrink-0">{fmtDate(d.ready_at ?? d.completed_at)}</span>
                  </li>
                ))}
              </ul>
              {!prepaid && <Button size="sm" icon={Plus} className="mt-2" onClick={addDelivered}>Add these as bill lines</Button>}
            </>
          ) : (
            <p className="text-[12.5px] text-ink-500">Nothing was approved in this month. You can still bill the work done.</p>
          )}
        </section>

        <section className="rounded-2xl border border-ink-100 overflow-hidden">
          <div className="overflow-x-auto"><table className="data-table">
            <thead><tr><th>Description</th><th className="text-right">Qty</th><th className="text-right">Rate (₹)</th><th>GST</th><th className="text-right">Amount</th><th /></tr></thead>
            <tbody>{lines.map((l, i) => (
              <tr key={l.key}>
                <td className="min-w-[220px]"><input className="input" value={l.description} aria-label={`Line ${i + 1} description`} onChange={e => setLine(l.key, 'description', e.target.value)} maxLength={300} placeholder="22 social media posts" /></td>
                <td><input className="input !w-20 text-right" type="number" min="0" step="0.01" aria-label={`Line ${i + 1} quantity`} value={l.qty} onChange={e => setLine(l.key, 'qty', e.target.value)} /></td>
                <td><input className="input !w-32 text-right" type="number" min="0" step="0.01" aria-label={`Line ${i + 1} rate`} value={l.rate} onChange={e => setLine(l.key, 'rate', e.target.value)} /></td>
                <td><select className="input !w-24" aria-label={`Line ${i + 1} GST`} value={l.gst} onChange={e => setLine(l.key, 'gst', e.target.value)}>{GST_RATES.map(r => <option key={r} value={r}>{r}%</option>)}</select></td>
                <td className="text-right whitespace-nowrap font-semibold">{inr((calc[i]?.taxable ?? 0) + (calc[i]?.tax ?? 0))}<div className="text-[11px] text-ink-400 font-normal">{inr(calc[i]?.taxable ?? 0)} + GST</div></td>
                <td>{lines.length > 1 && <button type="button" className="icon-btn text-rose-700" aria-label="Remove line" onClick={() => setLines(ls => ls.filter(x => x.key !== l.key))}><XCircle className="w-4 h-4" /></button>}</td>
              </tr>
            ))}</tbody>
          </table></div>
          <div className="p-3 border-t border-ink-100 flex flex-wrap items-start justify-between gap-4">
            <button type="button" className="btn-ghost btn-sm" disabled={lines.length >= 50} onClick={() => setLines(ls => [...ls, newLine('', '', gstDefault)])}><Plus className="w-4 h-4" />Add line</button>
            <div className="text-[13px] min-w-[240px] space-y-1">
              <div className="flex justify-between"><span className="text-ink-500">Taxable value</span><span>{inr(taxable)}</span></div>
              {profile ? (intra
                ? <><div className="flex justify-between"><span className="text-ink-500">CGST</span><span>{inr(tax / 2)}</span></div><div className="flex justify-between"><span className="text-ink-500">SGST</span><span>{inr(tax / 2)}</span></div></>
                : <div className="flex justify-between"><span className="text-ink-500">IGST</span><span>{inr(tax)}</span></div>)
                : <div className="flex justify-between"><span className="text-ink-500">GST</span><span>{inr(tax)}</span></div>}
              <div className="flex justify-between border-t border-ink-200 pt-1.5 text-[15px] font-bold"><span>Total</span><span>{inr(taxable + tax)}</span></div>
            </div>
          </div>
        </section>
        <Field label="Notes on the invoice (optional)"><Textarea value={notes} onChange={e => setNotes(e.target.value)} maxLength={2000} placeholder="Work covered, PO number…" /></Field>
        <p className="text-[12px] text-ink-500">Dated today, numbered automatically, and due on <b>{fmtDate(due)}</b> ({contract.bill_due_days ?? 15} days). Once issued it can’t be edited: cancel it while unpaid, or raise a credit or debit note.</p>
      </div>
    </SidePanel>
  );
}
