import { useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock3, FileCheck2, Link2, PackageOpen, Send } from 'lucide-react';
import { Button, Card, CardHead, Checkbox, Field, Input, Textarea, cx, useToast } from '../client/ClientUI';
import { errorMessage, fmtDate, rpc, todayIST, type ContractRow, type DeliverableRow } from '../../lib/sigma';
import { WeekBar } from './ScopeOfWork';

/**
 * Tracking a signed scope until it is closed: per-deliverable schedule signals (week window, first draft,
 * waiting on the client, builds on something not approved yet), the contract's delivery progress with a
 * week-by-week timeline, and the client's final sign-off that closes the contract.
 */

const DONE = ['Completed', 'Ready for Download'];
const NOT_STARTED = ['Draft', 'Pending'];
const BEFORE_REVIEW = ['Pending', 'In Progress', 'Awaiting Client Dependency', 'Under Internal Review'];
const OPEN_DEP = ['Requested', 'Pending', 'Rejected', 'Resubmission Required'];

type Dep = { deliverable_id: string; status: string; name?: string };
type Signal = { tone: 'ok' | 'warn' | 'err' | 'neutral'; icon: typeof Clock3; text: string };

export function scheduleSignals(d: DeliverableRow, all: DeliverableRow[], deps: Dep[], today = todayIST()): Signal[] {
  const out: Signal[] = [];
  if (d.status === 'Draft' || d.status === 'Cancelled') return out;
  const done = DONE.includes(d.status);
  if (d.first_draft_at) out.push({ tone: 'ok', icon: FileCheck2, text: `First draft shared ${fmtDate(d.first_draft_at)}` });
  else if (d.first_draft_due && !done) {
    const late = d.first_draft_due < today && BEFORE_REVIEW.includes(d.status);
    out.push({ tone: late ? 'err' : 'neutral', icon: Clock3, text: late ? `First draft overdue (was due ${fmtDate(d.first_draft_due)})` : `First draft due ${fmtDate(d.first_draft_due)}` });
  }
  if (!done) {
    const waiting = deps.filter((x) => x.deliverable_id === d.id && OPEN_DEP.includes(x.status)).length;
    if (waiting) out.push({ tone: 'warn', icon: PackageOpen, text: `Waiting on client · ${waiting} item${waiting === 1 ? '' : 's'}` });
    const blockers = (d.depends_on ?? []).map((id) => all.find((x) => x.id === id)).filter((x): x is DeliverableRow => !!x && !DONE.includes(x.status) && x.status !== 'Cancelled');
    if (blockers.length) {
      const names = blockers.slice(0, 2).map((x) => x.name).join(', ') + (blockers.length > 2 ? ` +${blockers.length - 2}` : '');
      out.push(NOT_STARTED.includes(d.status)
        ? { tone: 'neutral', icon: Link2, text: `Builds on ${names}` }
        : { tone: 'warn', icon: AlertTriangle, text: `Started before ${names} ${blockers.length === 1 ? 'is' : 'are'} approved` });
    }
  }
  return out;
}

const toneCls: Record<Signal['tone'], string> = {
  ok: 'bg-emerald-50 text-emerald-800', warn: 'bg-amber-50 text-amber-900', err: 'bg-rose-50 text-rose-800', neutral: 'bg-ink-50 text-ink-600',
};

/** Small chips under a deliverable's name: week window + schedule signals. */
export function ScheduleBadges({ d, all, deps, compact }: { d: DeliverableRow; all: DeliverableRow[]; deps: Dep[]; compact?: boolean }) {
  const signals = scheduleSignals(d, all, deps);
  const week = d.week_from != null ? (d.week_to != null && d.week_to !== d.week_from ? `Week ${d.week_from}–${d.week_to}` : `Week ${d.week_from}`) : null;
  if (!week && !signals.length) return null;
  const shown = compact ? signals.filter((s) => s.tone !== 'neutral' && s.tone !== 'ok').slice(0, 2) : signals;
  return (
    <span className="mt-1 flex flex-wrap items-center gap-1">
      {week && <span className="inline-flex items-center rounded-full bg-primary/10 text-primary px-2 py-0.5 text-[11px] font-semibold">{week}</span>}
      {shown.map((s, i) => { const I = s.icon; return (
        <span key={i} className={cx('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold', toneCls[s.tone])}><I className="w-3 h-3" />{s.text}</span>
      ); })}
    </span>
  );
}

/** The current week of the project (1-based) from the contract start date, or null before it starts. */
function currentWeek(start: string | null | undefined, today = todayIST()) {
  if (!start) return null;
  const days = Math.floor((Date.parse(today) - Date.parse(start)) / 86400000);
  return days < 0 ? null : Math.floor(days / 7) + 1;
}

/** Admin: delivery progress for a signed contract, the timeline, and closing it with the client's sign-off. */
export function ContractProgress({ contract, deliverables, deps, reload }: {
  contract: ContractRow; deliverables: DeliverableRow[]; deps: Dep[]; reload: () => Promise<void>;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const rows = useMemo(() => deliverables.filter((d) => d.contract_id === contract.id && !['Draft', 'Cancelled'].includes(d.status)), [deliverables, contract.id]);
  const sections = useMemo(() => {
    const order: string[] = [];
    const m = new Map<string, DeliverableRow[]>();
    for (const d of [...rows].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0))) {
      const s = d.category?.trim() || 'General';
      if (!m.has(s)) { m.set(s, []); order.push(s); }
      m.get(s)!.push(d);
    }
    return order.map((s) => {
      const items = m.get(s)!;
      const froms = items.map((x) => x.week_from).filter((x): x is number => x != null);
      const tos = items.map((x) => x.week_to ?? x.week_from).filter((x): x is number => x != null);
      return { name: s, items, done: items.filter((x) => DONE.includes(x.status)).length, from: froms.length ? Math.min(...froms) : null, to: tos.length ? Math.max(...tos) : null };
    });
  }, [rows]);
  if (contract.status !== 'Accepted' || !rows.length) return null;

  const done = rows.filter((d) => DONE.includes(d.status)).length;
  const open = rows.length - done;
  const weeks = Math.max(0, ...rows.map((d) => d.week_to ?? d.week_from ?? 0));
  const now = currentWeek(contract.start_date);
  const lateDrafts = rows.filter((d) => !d.first_draft_at && d.first_draft_due && d.first_draft_due < todayIST() && BEFORE_REVIEW.includes(d.status)).length;
  const waiting = new Set(deps.filter((x) => OPEN_DEP.includes(x.status) && rows.some((d) => d.id === x.deliverable_id && !DONE.includes(d.status))).map((x) => x.deliverable_id)).size;
  const pct = Math.round((done / rows.length) * 100);

  async function askSignoff() {
    setBusy(true);
    try { await rpc('staff_request_contract_completion', { p_contract_id: contract.id }); toast('Sent to the client for sign-off.'); await reload(); }
    catch (e) { toast(errorMessage(e), 'err'); } finally { setBusy(false); }
  }

  return (
    <Card>
      <CardHead title="Delivery progress" desc="Every deliverable in the signed scope, from start to the client’s final sign-off." />
      <div className="flex flex-wrap items-end gap-x-8 gap-y-3">
        <div>
          <p className="font-display text-3xl font-bold text-ink-950 tabular-nums">{done}<span className="text-ink-300"> / {rows.length}</span></p>
          <p className="text-[12.5px] text-ink-500">deliverables closed</p>
        </div>
        {now != null && weeks > 0 && <div><p className="text-[15px] font-bold text-ink-900">Week {Math.min(now, weeks)}{now > weeks ? '+' : ''} of {weeks}</p><p className="text-[12.5px] text-ink-500">{now > weeks ? 'Past the planned end' : 'Planned timeline'}</p></div>}
        {lateDrafts > 0 && <div><p className="text-[15px] font-bold text-err">{lateDrafts}</p><p className="text-[12.5px] text-ink-500">first draft{lateDrafts === 1 ? '' : 's'} overdue</p></div>}
        {waiting > 0 && <div><p className="text-[15px] font-bold text-amber-700">{waiting}</p><p className="text-[12.5px] text-ink-500">waiting on the client</p></div>}
      </div>
      <div className="mt-3 h-2 rounded-full bg-ink-100 overflow-hidden" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Deliverables closed">
        <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${pct}%` }} />
      </div>

      {/* sections with their week span */}
      <ul className="mt-5 space-y-2.5">
        {sections.map((s) => (
          <li key={s.name} className="grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(140px,220px)_minmax(0,1fr)_64px] items-center gap-x-4 gap-y-1">
            <span className="text-[13px] font-semibold text-ink-800 truncate">{s.name}</span>
            <span className="text-[12px] text-ink-500 tabular-nums sm:order-last text-right">{s.done}/{s.items.length}</span>
            <span className="col-span-2 sm:col-span-1 flex items-center gap-3 min-w-0">
              {weeks > 0 && s.from != null ? <WeekBar from={s.from} to={s.to} weeks={weeks} draft={now != null && now <= weeks ? now : null} /> : <span className="text-[12px] text-ink-400">No weeks set</span>}
              <span className="flex-1 h-1.5 rounded-full bg-ink-100 overflow-hidden hidden md:block"><span className="block h-full bg-emerald-500" style={{ width: `${(s.done / s.items.length) * 100}%` }} /></span>
            </span>
          </li>
        ))}
      </ul>
      {now != null && weeks > 0 && <p className="mt-2 text-[11.5px] text-ink-400 flex items-center gap-1.5"><span className="h-1.5 w-1.5 rounded-full bg-amber-500" />marks the current week</p>}

      {/* closing */}
      <div className="mt-5 pt-4 border-t border-ink-100">
        {contract.completed_at ? (
          <p className="flex items-center gap-2 text-[13.5px] font-semibold text-emerald-800"><CheckCircle2 className="w-4 h-4" />Closed · signed off by {contract.completed_signer} on {fmtDate(contract.completed_at, true)}</p>
        ) : contract.completion_requested_at ? (
          <p className="flex items-center gap-2 text-[13px] text-ink-600"><Clock3 className="w-4 h-4" />Waiting for the client’s sign-off (asked {fmtDate(contract.completion_requested_at, true)}).</p>
        ) : (
          <div className="flex flex-wrap items-center gap-3">
            {contract.completion_returned_reason && <p className="w-full rounded-xl bg-amber-50 px-3 py-2 text-[13px] text-amber-900"><b>Client says something is missing:</b> {contract.completion_returned_reason}</p>}
            <Button variant="primary" icon={Send} loading={busy} disabled={open > 0} onClick={() => void askSignoff()}>Ask client to sign off</Button>
            <span className="text-[12.5px] text-ink-500">{open > 0 ? `${open} deliverable${open === 1 ? ' is' : 's are'} still open.` : 'Everything is complete. The client confirms, and the contract closes.'}</span>
          </div>
        )}
      </div>
    </Card>
  );
}

/** Client: confirm the project is complete (closes the contract), or say what is still missing. */
export function ClientSignoff({ contract, total, reload }: { contract: ContractRow; total: number; reload: () => Promise<void> }) {
  const toast = useToast();
  const [mode, setMode] = useState<'confirm' | 'missing'>('confirm');
  const [agree, setAgree] = useState(false);
  const [name, setName] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  if (contract.completed_at) {
    return (
      <div className="rounded-2xl bg-emerald-50 px-4 py-3 text-[13.5px] text-emerald-900 flex items-center gap-2">
        <CheckCircle2 className="w-4 h-4 shrink-0" />Project complete · signed off by {contract.completed_signer} on {fmtDate(contract.completed_at, true)}.
      </div>
    );
  }
  if (!contract.completion_requested_at) return null;

  async function confirm() {
    setBusy(true);
    try {
      await rpc('client_confirm_contract_completion', { p_contract_id: contract.id, p_signer_name: name.trim(), p_user_agent: navigator.userAgent.slice(0, 400) });
      toast('Thank you. The project is signed off as complete.'); await reload();
    } catch (e) { toast(errorMessage(e), 'err'); } finally { setBusy(false); }
  }
  async function sendBack() {
    setBusy(true);
    try { await rpc('client_return_contract_completion', { p_contract_id: contract.id, p_reason: reason.trim() }); toast('Sent to the team. They’ll follow up.'); await reload(); }
    catch (e) { toast(errorMessage(e), 'err'); } finally { setBusy(false); }
  }

  return (
    <Card>
      <CardHead title="Confirm your project is complete" desc={`The team has finished all ${total} deliverable${total === 1 ? '' : 's'} in your signed scope of work. Signing off closes this contract.`} />
      <div className="flex gap-2 mb-4">
        {(['confirm', 'missing'] as const).map((m) => (
          <button key={m} type="button" onClick={() => setMode(m)}
            className={cx('rounded-full px-3.5 py-1.5 text-[12.5px] font-semibold border', mode === m ? 'border-primary bg-primary/10 text-primary' : 'border-ink-200 text-ink-600 hover:bg-ink-50')}>
            {m === 'confirm' ? 'Everything is received' : 'Something is missing'}
          </button>
        ))}
      </div>
      {mode === 'confirm' ? (
        <div className="space-y-3 max-w-md">
          <Checkbox checked={agree} onChange={setAgree} label="I confirm all deliverables in the scope of work have been received and the project is complete." />
          <Field label="Your full name" required hint="Typing your name signs off the project. The time and your account are recorded.">
            <Input value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Button variant="primary" icon={CheckCircle2} loading={busy} disabled={!agree || name.trim().length < 2} onClick={() => void confirm()}>Sign off project</Button>
        </div>
      ) : (
        <div className="space-y-3 max-w-md">
          <Field label="What is still missing?" required hint="The team is notified and the contract stays open.">
            <Textarea rows={3} maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. We haven’t received the menu master files." />
          </Field>
          <Button icon={Send} loading={busy} disabled={reason.trim().length < 5} onClick={() => void sendBack()}>Send to the team</Button>
        </div>
      )}
    </Card>
  );
}
