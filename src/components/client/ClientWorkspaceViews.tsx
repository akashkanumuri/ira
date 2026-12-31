/**
 * SIGMA 1 client portal modules: Dashboard, Contracts, Deliverables,
 * Progress Tracker and Billing & Payment. Every action calls a validated RPC;
 * failures are shown to the user and nothing is reported as done until the
 * server confirms it.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Check,
  CheckCircle2,
  CreditCard,
  Download,
  ExternalLink,
  FileSignature,
  FileText,
  GitPullRequest,
  History,
  Lock,
  Package,
  Paperclip,
  ShieldCheck,
  TrendingUp,
  Upload,
  X,
} from 'lucide-react';
import type { AuthUser } from '../../contexts/AuthContext';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardHead,
  Checkbox,
  DataTable,
  Dialog,
  Empty,
  Field,
  FilterBar,
  Input,
  KV,
  LinkRef,
  PageHeader,
  Progress,
  SearchField,
  Select,
  SidePanel,
  Stat,
  Status,
  Tabs,
  Textarea,
  Timeline,
  cx,
  useToast,
} from './ClientUI';
import {
  ACCEPT_ATTR,
  AWAITING_CLIENT_CONTRACT,
  OPEN_MODIFICATION,
  computeProgress,
  contractPriceLabel,
  errorMessage,
  fmtBytes,
  fmtDate,
  fmtQty,
  idempotencyKey,
  inr,
  installmentTotal,
  isLocked,
  isMonthly,
  latestFiles,
  monthLabel,
  openFile,
  rpc,
  todayIST,
  uploadAndAttach,
  validateFile,
  type ContractRow,
  type DeliverableRow,
  type DependencyRow,
  type FileRow,
  type InstallmentRow,
  type ModificationRow,
  type ProjectWorkspace,
} from '../../lib/sigma';
import { Stat as UiStat } from '../../ui';
import { DELIVERY_STAGES, clientStageLabel, clientStageLine, deliveryStageIndex } from '../../lib/deliveryStages';
import { DeliverableThread } from '../common/DeliverableThread';
import { ScopeTable } from '../contracts/ScopeOfWork';
import { ClientSignoff } from '../contracts/ScopeTracking';
import { ClientVersions } from './ClientVersions';
import { Gauge, Ring } from '../../ui/charts';
import { greeting } from '../../ui/motion';
import { PaymentDetailsBox, usePaymentDetails } from './ClientGate';
import { openForInstallment, openReceipt } from '../accounts/documents';

export type ClientPage = 'dashboard' | 'contracts' | 'deliverables' | 'progress' | 'payments' | 'settings' | 'notifications' | 'support' | 'services' | 'marketing';

export interface WorkspaceProject {
  id: string;
  name: string;
  description: string | null;
  status: string;
  managerName: string;
  startDate: string | null;
  targetDate: string | null;
}

interface ViewProps {
  user: AuthUser;
  project: WorkspaceProject;
  ws: ProjectWorkspace;
  reload: () => Promise<void>;
  go: (p: ClientPage) => void;
}

const LOCK_MESSAGE = 'Download is temporarily unavailable because the associated payment is overdue.';
const MANUAL_LOCK_MESSAGE = 'Download is temporarily unavailable. Please contact the IRA team.';

/** Client-facing label: the underlying status is preserved while access is locked. */
const clientStatus = (d: DeliverableRow) => (isLocked(d.lock_state) && d.status === 'Ready for Download' ? 'Locked' : d.status);

const PAYMENT_PENDING = 'Payment pending: ';

function lockText(d: DeliverableRow) {
  if (d.lock_state === 'locked_manual' && d.lock_reason?.startsWith(PAYMENT_PENDING)) {
    return `Download is paused until ${d.lock_reason.slice(PAYMENT_PENDING.length)} is paid.`;
  }
  return d.lock_state === 'locked_payment' ? LOCK_MESSAGE : MANUAL_LOCK_MESSAGE;
}

function currentContract(ws: ProjectWorkspace): ContractRow | null {
  return ws.contracts[0] ?? null;
}

/* =========================================================================
   Shared: file list & picker
========================================================================= */

function FileList({
  files,
  emptyText,
  lockedMessage,
}: {
  files: FileRow[];
  emptyText: string;
  lockedMessage?: string | null;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  if (files.length === 0) return <p className="text-xs text-ink-3">{emptyText}</p>;
  return (
    <ul className="divide-y divide-line border border-line rounded-md">
      {files.map(f => (
        <li key={f.id} className="flex items-center gap-3 px-3 py-2.5">
          <FileText size={15} className="text-ink-3 shrink-0" />
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium text-ink truncate">{f.name}</div>
            <div className="text-[11px] text-ink-3">
              v{f.version_no} · {fmtBytes(f.size_bytes)} · {fmtDate(f.created_at)}
              {f.is_final && <span className="ml-1.5 text-ok font-medium">Final</span>}
            </div>
          </div>
          {lockedMessage && f.is_final ? (
            <span className="inline-flex items-center gap-1 text-xs text-ink-3" title={lockedMessage}>
              <Lock size={13} /> Locked
            </span>
          ) : (
            <Button
              size="sm"
              icon={Download}
              loading={busy === f.id}
              onClick={async () => {
                setBusy(f.id);
                try {
                  await openFile(f);
                } catch (e) {
                  toast(errorMessage(e), 'err');
                } finally {
                  setBusy(null);
                }
              }}
            >
              Download
            </Button>
          )}
        </li>
      ))}
    </ul>
  );
}

function FilePicker({ files, onChange, label = 'Attach files' }: { files: File[]; onChange: (f: File[]) => void; label?: string }) {
  const ref = useRef<HTMLInputElement>(null);
  const [err, setErr] = useState<string | null>(null);
  return (
    <div>
      <input
        ref={ref}
        type="file"
        multiple
        accept={ACCEPT_ATTR}
        className="sr-only"
        onChange={e => {
          const picked = Array.from(e.target.files ?? []);
          const bad = picked.map(validateFile).find(Boolean) ?? null;
          setErr(bad);
          if (!bad) onChange([...files, ...picked].slice(0, 10));
          e.target.value = '';
        }}
      />
      <Button type="button" icon={Paperclip} onClick={() => ref.current?.click()}>
        {label}
      </Button>
      {err && <p className="text-xs text-err mt-1.5">{err}</p>}
      {files.length > 0 && (
        <ul className="mt-2 space-y-1">
          {files.map((f, i) => (
            <li key={i} className="flex items-center gap-2 text-xs text-ink-2">
              <FileText size={13} className="shrink-0" />
              <span className="truncate flex-1">{f.name}</span>
              <span className="text-ink-3">{fmtBytes(f.size)}</span>
              <button
                type="button"
                aria-label={`Remove ${f.name}`}
                className="h-6 w-6 grid place-items-center rounded hover:bg-bg"
                onClick={() => onChange(files.filter((_, j) => j !== i))}
              >
                <X size={12} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="text-[11px] text-ink-3 mt-1.5">PDF, images, Office documents, ZIP or video · up to 50 MB each.</p>
    </div>
  );
}

/* =========================================================================
   1. Dashboard
========================================================================= */

export function ClientDashboard({ user, project, ws, go }: ViewProps) {
  const contract = currentContract(ws);
  const today = todayIST();
  const prog = computeProgress(ws.deliverables);
  const count = (s: string[]) => ws.deliverables.filter(d => s.includes(d.status)).length;
  const overdueDeliv = ws.deliverables.filter(
    d => d.due_date && d.due_date < today && !['Completed', 'Ready for Download', 'Cancelled'].includes(d.status),
  ).length;
  const openDeps = ws.dependencies.filter(d => ['Requested', 'Pending', 'Rejected', 'Resubmission Required'].includes(d.status));
  const awaitingReview = ws.deliverables.filter(d => d.status === 'Awaiting Client Review');
  const counters = ws.modifications.filter(m => m.status === 'Counter Proposed');
  const ready = ws.deliverables.filter(d => d.status === 'Ready for Download');
  const billable = ws.installments.filter(i => !['Cancelled', 'Waived'].includes(i.status));
  const totalBilled = billable.reduce((s, i) => s + installmentTotal(i), 0);
  const paid = billable.reduce((s, i) => s + Number(i.amount_paid), 0);
  const overdue = billable.filter(i => i.status === 'Overdue');
  const due = billable.filter(i => ['Due', 'Partially Paid'].includes(i.status));
  const next = [...overdue, ...due, ...billable.filter(i => i.status === 'Upcoming')][0];

  const actions: { key: string; icon: typeof CreditCard; title: string; desc: string; to: ClientPage; cta: string; tone?: 'err' }[] = [];
  if (contract && AWAITING_CLIENT_CONTRACT.includes(contract.status)) {
    actions.push({
      key: 'contract', icon: FileSignature, title: `Contract awaiting acceptance — ${contract.title} v${contract.current_version_no}`,
      desc: `Sent ${fmtDate(contract.sent_at)} · ${contract.ref}`, to: 'contracts', cta: 'Review',
    });
  }
  openDeps.forEach(d => {
    const del = ws.deliverables.find(x => x.id === d.deliverable_id);
    actions.push({
      key: 'dep' + d.id, icon: Upload, title: `${d.name} required${del ? ` for ${del.name}` : ''}`,
      desc: d.status === 'Requested' || d.status === 'Pending' ? (d.required_by ? `Needed by ${fmtDate(d.required_by)}` : 'Requested by your project team') : `Please re-submit: ${d.review_comment ?? ''}`,
      to: 'progress', cta: 'Upload',
    });
  });
  awaitingReview.forEach(d =>
    actions.push({ key: 'rev' + d.id, icon: CheckCircle2, title: `${d.name} is ready for your review`, desc: `${d.deliverable_number} · version ${d.version_no}`, to: 'deliverables', cta: 'Review' }),
  );
  counters.forEach(m =>
    actions.push({ key: 'cr' + m.id, icon: GitPullRequest, title: `Counter-proposal on ${m.request_number}`, desc: m.reviewer_comment ?? '', to: 'deliverables', cta: 'Respond' }),
  );
  overdue.forEach(i =>
    actions.push({ key: 'od' + i.id, icon: CreditCard, title: `Payment overdue — ${i.name}`, desc: `${inr(installmentTotal(i) - Number(i.amount_paid))} was due ${fmtDate(i.due_date)}`, to: 'payments', cta: 'Pay', tone: 'err' }),
  );
  due.forEach(i =>
    actions.push({ key: 'due' + i.id, icon: CreditCard, title: `Payment due ${fmtDate(i.due_date)} — ${i.name}`, desc: inr(installmentTotal(i) - Number(i.amount_paid)), to: 'payments', cta: 'View' }),
  );
  ready.forEach(d =>
    actions.push({
      key: 'dl' + d.id, icon: isLocked(d.lock_state) ? Lock : Download,
      title: isLocked(d.lock_state) ? `${d.name} — download locked` : `${d.name} is ready for download`,
      desc: isLocked(d.lock_state) ? lockText(d) : `Completed ${fmtDate(d.ready_at ?? d.completed_at)}`, to: 'deliverables', cta: 'Open',
    }),
  );

  const todayStr = new Intl.DateTimeFormat('en-IN', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Asia/Kolkata' }).format(new Date());
  const awaitingYou = count(['Awaiting Client Dependency', 'Awaiting Client Review']);
  const inProgress = count(['In Progress', 'Under Internal Review', 'Revision In Progress']);
  const paidPct = totalBilled > 0 ? Math.round((paid / totalBilled) * 100) : 0;
  const overdueAmt = overdue.reduce((s, i) => s + installmentTotal(i) - Number(i.amount_paid), 0);

  return (
    <div className="space-y-5">
      <header className="rise" style={{ ['--i' as any]: 0 }}>
        <p className="eyebrow">{todayStr}</p>
        <h1 className="font-display text-[28px] sm:text-[34px] font-bold text-ink-900 leading-tight mt-1">{greeting()}, {(user.primaryContact || user.name || '').split(' ')[0]}</h1>
        <p className="text-[14px] text-ink-500 mt-1">{project.name} · delivered by the IRA team</p>
      </header>

      <div className="grid gap-4 grid-cols-2 lg:grid-cols-4">
        <UiStat index={0} icon={<Package className="w-5 h-5" />} tone="brand" label="Deliverables" value={prog.total} caption={`${prog.done} completed`} onClick={() => go('deliverables')} />
        <UiStat index={1} icon={<TrendingUp className="w-5 h-5" />} tone="sky" label="In progress" value={inProgress} caption={`${count(['Pending'])} not started yet`} onClick={() => go('progress')} />
        <UiStat index={2} icon={<CheckCircle2 className="w-5 h-5" />} tone={awaitingYou ? 'amber' : 'mint'} label="Waiting on you" value={awaitingYou} caption={awaitingYou ? 'Reviews or files needed' : 'Nothing pending'} onClick={() => go('deliverables')} />
        <UiStat index={3} icon={<History className="w-5 h-5" />} tone={overdueDeliv ? 'rose' : 'ink'} label="Running late" value={overdueDeliv} caption="Past planned due date" />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1.35fr_1fr] items-stretch">
        <section className="card p-5 sm:p-6 rise" style={{ ['--i' as any]: 4 }}>
          <div className="flex items-start justify-between gap-3">
            <div><h2 className="font-display font-bold text-[17px] text-ink-900">Project progress</h2><p className="text-[13px] text-ink-500">How far along your deliverables are.</p></div>
            <button type="button" onClick={() => go('progress')} className="btn-ghost btn-sm">Tracker <ArrowRight className="w-3.5 h-3.5" /></button>
          </div>
          <div className="mt-5 flex flex-col sm:flex-row items-center gap-6">
            <Ring value={prog.countPct} size={168} stroke={14}>
              <div className="text-center"><p className="stat-value text-[34px] text-ink-900">{Math.round(prog.countPct)}%</p><p className="text-[11px] text-ink-500 font-semibold">{prog.done} of {prog.total} done</p></div>
            </Ring>
            <ul className="flex-1 w-full space-y-3">
              {[
                { label: 'Completed', n: prog.done, tone: 'bg-brand-600' },
                { label: 'In progress', n: inProgress, tone: 'bg-sky-400' },
                { label: 'Waiting on you', n: awaitingYou, tone: 'bg-amber-300' },
                { label: 'Not started', n: count(['Pending']), tone: 'bg-ink-200' },
              ].map(r => (
                <li key={r.label}>
                  <div className="flex items-center justify-between text-[13px]"><span className="inline-flex items-center gap-2 text-ink-600"><span className={cx('w-2.5 h-2.5 rounded-full', r.tone)} />{r.label}</span><span className="tnum font-bold text-ink-900">{r.n}</span></div>
                  <div className="mt-1.5 h-1.5 rounded-full bg-ink-100 overflow-hidden"><div className={cx('h-full rounded-full grow-x', r.tone)} style={{ width: `${prog.total ? (r.n / prog.total) * 100 : 0}%` }} /></div>
                </li>
              ))}
              {prog.weightedPct != null && <li className="text-[12px] text-ink-500 pt-1">Weighted by effort: <b className="text-ink-800 tnum">{Math.round(prog.weightedPct)}%</b></li>}
            </ul>
          </div>
        </section>

        <section className="card p-5 sm:p-6 rise flex flex-col" style={{ ['--i' as any]: 5 }}>
          <div className="flex items-start justify-between gap-3">
            <div><h2 className="font-display font-bold text-[17px] text-ink-900">Payments</h2><p className="text-[13px] text-ink-500">Verified payments only.</p></div>
            <button type="button" onClick={() => go('payments')} className="btn-ghost btn-sm">Billing <ArrowRight className="w-3.5 h-3.5" /></button>
          </div>
          <div className="mt-2 flex justify-center"><Gauge value={paidPct} size={200} tone={overdue.length ? 'amber' : 'mint'} label={<><span className="block stat-value text-[26px] text-ink-900">{paidPct}%</span><span className="text-[11px] text-ink-500 font-semibold">of billed is paid</span></>} /></div>
          <dl className="mt-auto grid grid-cols-2 gap-3 text-[13px]">
            <div className="inset-tile p-3"><dt className="text-[11px] text-ink-500 font-semibold">Paid</dt><dd className="font-bold text-ink-900 tnum mt-0.5">{inr(paid)}</dd></div>
            <div className="inset-tile p-3"><dt className="text-[11px] text-ink-500 font-semibold">Still due</dt><dd className="font-bold text-ink-900 tnum mt-0.5">{inr(Math.max(0, totalBilled - paid))}</dd></div>
            <div className="inset-tile p-3 col-span-2 flex items-center justify-between gap-3">
              <div><dt className="text-[11px] text-ink-500 font-semibold">{overdue.length ? 'Overdue' : 'Next payment'}</dt><dd className={cx('font-bold tnum mt-0.5', overdue.length ? 'text-rose-700' : 'text-ink-900')}>{overdue.length ? inr(overdueAmt) : next ? `${inr(installmentTotal(next) - Number(next.amount_paid))} · ${fmtDate(next.due_date)}` : 'Nothing scheduled'}</dd></div>
              {(overdue.length > 0 || due.length > 0) && <button type="button" className="btn-primary btn-sm" onClick={() => go('payments')}>Pay</button>}
            </div>
          </dl>
        </section>
      </div>

      <section className="card overflow-hidden rise" style={{ ['--i' as any]: 6 }}>
        <div className="px-5 sm:px-6 py-4 flex items-center justify-between gap-3 border-b border-ink-100">
          <div><h2 className="font-display font-bold text-[17px] text-ink-900">Needs your attention</h2><p className="text-[13px] text-ink-500">Things your project team is waiting on.</p></div>
          <Badge tone={actions.length ? 'primary' : 'ok'} icon={false}>{actions.length ? `${actions.length} item${actions.length > 1 ? 's' : ''}` : 'All clear'}</Badge>
        </div>
        {actions.length === 0 ? (
          <div className="px-5 sm:px-6 py-8 flex items-center gap-3 text-[14px] text-ink-600"><span className="w-10 h-10 rounded-full bg-mint-50 text-mint-600 grid place-items-center"><CheckCircle2 size={18} /></span>You’re all caught up. We’ll let you know when something needs you.</div>
        ) : (
          <ul className="divide-y divide-ink-100">
            {actions.slice(0, 8).map(a => (
              <li key={a.key}>
                <button type="button" onClick={() => go(a.to)} className="w-full text-left flex items-center gap-3 px-5 sm:px-6 py-3.5 hover:bg-ink-50/70 transition-colors group">
                  <span className={cx('w-10 h-10 rounded-full grid place-items-center shrink-0', a.tone === 'err' ? 'bg-rose-50 text-rose-600' : 'bg-brand-50 text-brand-600')}><a.icon size={16} /></span>
                  <span className="flex-1 min-w-0"><span className="block text-[14px] font-semibold text-ink-900 truncate">{a.title}</span><span className="block text-[12px] text-ink-500 truncate">{a.desc}</span></span>
                  <span className={cx('hidden sm:inline-flex items-center gap-1 text-[13px] font-bold', a.tone === 'err' ? 'text-rose-600' : 'text-brand-600')}>{a.cta}<ArrowRight size={14} className="transition-transform group-hover:translate-x-0.5" /></span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 items-start">
        <section className="card p-5 sm:p-6 rise" style={{ ['--i' as any]: 7 }}>
          <div className="flex items-start justify-between gap-3 mb-4">
            <div className="flex items-center gap-3"><span className="w-10 h-10 rounded-full bg-brand-50 text-brand-600 grid place-items-center"><FileSignature size={17} /></span><div><h2 className="font-display font-bold text-[17px] text-ink-900">Contract</h2><p className="text-[12px] text-ink-500">{contract ? `${contract.ref} · v${contract.current_version_no}` : 'Not issued yet'}</p></div></div>
            {contract && <Status s={contract.status} />}
          </div>
          {contract ? (
            <KV cols={2} items={[
              ['Title', contract.title],
              [isMonthly(contract) ? 'Price' : 'Value', isMonthly(contract) ? contractPriceLabel(contract) : contract.contract_value != null ? `${inr(contract.contract_value)}${contract.tax_note ? ' ' + contract.tax_note : ''}` : '—'],
              ['Accepted', contract.accepted_at ? fmtDate(contract.accepted_at) : 'Not yet'],
              ['Runs', `${fmtDate(contract.start_date)} – ${fmtDate(contract.end_date)}`],
              ['Renewal date', fmtDate(contract.renewal_date)],
            ]} />
          ) : <p className="text-[13px] text-ink-500">Your project team will send the contract here for you to review and accept.</p>}
          {contract && <button type="button" onClick={() => go('contracts')} className="btn-secondary btn-sm mt-4">Open contract <ArrowRight className="w-3.5 h-3.5" /></button>}
        </section>

        <section className="card p-5 sm:p-6 rise" style={{ ['--i' as any]: 8 }}>
          <div className="flex items-center gap-3 mb-4"><span className="w-10 h-10 rounded-full bg-mint-50 text-mint-600 grid place-items-center"><Download size={17} /></span><div><h2 className="font-display font-bold text-[17px] text-ink-900">Ready for download</h2><p className="text-[12px] text-ink-500">Finished work you can collect.</p></div></div>
          {ready.length ? (
            <ul className="divide-y divide-ink-100 -mx-1">
              {ready.map(d => (
                <li key={d.id} className="flex items-center justify-between gap-3 py-3 px-1">
                  <div className="min-w-0"><div className="text-[14px] font-semibold text-ink-900 truncate">{d.name}</div><div className="text-[12px] text-ink-500">Completed {fmtDate(d.ready_at ?? d.completed_at)}</div></div>
                  {isLocked(d.lock_state) ? <span className="inline-flex items-center gap-1 text-[12px] font-semibold text-ink-500" title={lockText(d)}><Lock size={13} /> Locked</span> : <Button size="sm" icon={Download} onClick={() => go('deliverables')}>Get files</Button>}
                </li>
              ))}
            </ul>
          ) : <p className="text-[13px] text-ink-500">Nothing yet — completed deliverables will appear here.</p>}
        </section>
      </div>
    </div>
  );
}


/* =========================================================================
   2. Sign Contract
========================================================================= */

export function ClientContracts({ user, project, ws, reload, go }: ViewProps) {
  const toast = useToast();
  const contract = currentContract(ws);
  const [agree, setAgree] = useState(false);
  const [signer, setSigner] = useState('');
  const [dlg, setDlg] = useState<'accept' | 'decline' | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const viewedRef = useRef<string | null>(null);

  const version = contract ? ws.contractVersions.find(v => v.contract_id === contract.id && v.version_no === contract.current_version_no) : null;
  const docFile = version?.document_file_id ? ws.files.find(f => f.id === version.document_file_id) : null;
  const awaiting = contract ? AWAITING_CLIENT_CONTRACT.includes(contract.status) : false;
  const plan = contract ? ws.installments.filter(i => i.contract_id === contract.id && i.term_no != null).sort((a, b) => (a.term_no ?? 0) - (b.term_no ?? 0)) : [];

  useEffect(() => {
    if (contract && contract.status === 'Sent' && viewedRef.current !== contract.id) {
      viewedRef.current = contract.id;
      rpc('client_mark_contract_viewed', { p_contract_id: contract.id }).then(() => reload()).catch(() => undefined);
    }
  }, [contract, reload]);

  if (!contract) {
    return (
      <>
        <PageHeader title="Sign Contract" desc="Review and respond to contracts issued for your project." />
        <Card pad={false}>
          <Empty icon={FileSignature} title="No contract issued yet" desc="When IRA sends a contract for this project it will appear here for your review." />
        </Card>
      </>
    );
  }

  const openDocument = async () => {
    try {
      if (docFile) await openFile(docFile, false);
      else if (version?.document_url || contract.url) window.open(version?.document_url || contract.url, '_blank', 'noopener,noreferrer');
    } catch (e) {
      toast(errorMessage(e), 'err');
    }
  };

  const accept = async () => {
    setBusy(true);
    try {
      await rpc('client_sign_contract', {
        p_contract_id: contract.id,
        p_version_no: contract.current_version_no,
        p_signer_name: signer.trim(),
        p_user_agent: navigator.userAgent.slice(0, 400),
      });
      toast(plan.length > 0 ? 'Contract signed. Next: pay the first payment to start the work.' : 'Contract signed. Your project is open.');
      setDlg(null);
      await reload();
      if (plan.length > 0) go('payments');
    } catch (e) {
      toast(errorMessage(e), 'err');
      await reload();
    } finally {
      setBusy(false);
    }
  };

  const decline = async () => {
    setBusy(true);
    try {
      await rpc('client_decline_contract', {
        p_contract_id: contract.id,
        p_version_no: contract.current_version_no,
        p_reason: reason.trim(),
        p_user_agent: navigator.userAgent.slice(0, 400),
      });
      toast('Your response has been sent to the project team.', 'info');
      setDlg(null);
      setReason('');
      await reload();
    } catch (e) {
      toast(errorMessage(e), 'err');
    } finally {
      setBusy(false);
    }
  };

  const history = ws.acceptances.filter(a => a.contract_id === contract.id);
  const versions = ws.contractVersions.filter(v => v.contract_id === contract.id);
  const hasDocument = Boolean(docFile || version?.document_url || contract.url);

  return (
    <>
      <PageHeader title="Sign Contract" desc="Open and read the contract, then accept or decline. The exact version, time and your account are permanently recorded." />

      <div className="grid grid-cols-1 lg:grid-cols-[1fr_340px] gap-5 items-start">
        <div className="space-y-5">
          <Card>
            <div className="flex items-start justify-between gap-3 mb-5">
              <div className="flex gap-3 min-w-0">
                <div className="w-10 h-10 rounded-md bg-primary-soft text-primary grid place-items-center shrink-0">
                  <FileSignature size={18} />
                </div>
                <div className="min-w-0">
                  <h2 className="text-[17px] font-semibold tracking-[-0.01em] text-ink truncate">{contract.title}</h2>
                  <p className="text-xs text-ink-2 mt-0.5">{project.name} · {contract.ref} · v{contract.current_version_no}</p>
                </div>
              </div>
              <Status s={contract.status} />
            </div>
            <KV
              cols={3}
              items={[
                [isMonthly(contract) ? 'Price' : 'Contract value', contractPriceLabel(contract)],
                ['Start date', fmtDate(contract.start_date)],
                ['End date', fmtDate(contract.end_date)],
                ['Renewal date', fmtDate(contract.renewal_date)],
                ['Sent', fmtDate(contract.sent_at, true)],
                ['Accepted', contract.accepted_at ? fmtDate(contract.accepted_at, true) : '—'],
              ]}
            />
            {version?.terms_summary && (
              <div className="mt-5 pt-5 border-t border-line">
                <div className="text-xs text-ink-3 mb-1">Key terms</div>
                <p className="text-[13px] text-ink-2 whitespace-pre-line leading-relaxed">{version.terms_summary}</p>
              </div>
            )}
            {version?.change_note && contract.current_version_no > 1 && (
              <div className="mt-4">
                <Alert title={`What changed in v${contract.current_version_no}`}>{version.change_note}</Alert>
              </div>
            )}
            {version?.terms_body && (
              <div className="mt-5 pt-5 border-t border-line">
                <div className="text-xs text-ink-3 mb-2">Terms & conditions</div>
                <div className="max-h-[420px] overflow-y-auto rounded-2xl bg-ink-50/60 p-4 text-[13.5px] leading-relaxed text-ink-800 whitespace-pre-line" tabIndex={0} aria-label="Contract terms">
                  {version.terms_body}
                </div>
              </div>
            )}
            {(version?.scope?.length ?? 0) > 0 && (
              <div className="mt-5 pt-5 border-t border-line">
                <div className="text-xs text-ink-3 mb-2">Scope of work · what you will receive</div>
                <ScopeTable rows={version!.scope!} audience="client" />
                <p className="text-[12px] text-ink-3 mt-2">Each row becomes a deliverable you can track and review once you sign. Weeks count from the start date. The items you provide are added to your to-do list when you sign. Changes after signing go through a change request.</p>
              </div>
            )}
            {plan.length > 0 && (
              <div className="mt-5 pt-5 border-t border-line">
                <div className="text-xs text-ink-3 mb-2">Payment plan</div>
                <ul className="divide-y divide-line rounded-2xl border border-line">
                  {plan.map(t => (
                    <li key={t.id} className="px-4 py-2.5 flex items-center justify-between gap-3 text-[13px]">
                      <span className="min-w-0 truncate">{t.term_no}. {t.name} <span className="text-ink-3">· {t.percentage}%</span></span>
                      <span className="font-semibold tabular-nums shrink-0">{inr(t.amount)}</span>
                    </li>
                  ))}
                </ul>
                <p className="text-[12px] text-ink-3 mt-2">
                  {plan[0].name} is due {contract.first_term_due_days ? `within ${contract.first_term_due_days} days of signing` : 'when you sign'}. Work starts once it’s received. The team asks for later payments as the work progresses.
                </p>
              </div>
            )}
            {isMonthly(contract) && (
              <div className="mt-5 pt-5 border-t border-line">
                <div className="text-xs text-ink-3 mb-2">How you pay</div>
                <ul className="rounded-2xl border border-line divide-y divide-line text-[13px]">
                  <li className="px-4 py-2.5 flex justify-between gap-3"><span className="text-ink-3">Billing</span><span className="font-semibold text-right">{contract.billing_mode === 'monthly_prepaid' ? 'Every month, in advance' : 'Every month, after the month ends'}</span></li>
                  <li className="px-4 py-2.5 flex justify-between gap-3"><span className="text-ink-3">Amount</span><span className="font-semibold text-right">{contractPriceLabel(contract)}</span></li>
                  {contract.billing_start_month && <li className="px-4 py-2.5 flex justify-between gap-3"><span className="text-ink-3">First month billed</span><span className="font-semibold text-right">{monthLabel(contract.billing_start_month)}</span></li>}
                  <li className="px-4 py-2.5 flex justify-between gap-3"><span className="text-ink-3">Each bill is due</span><span className="font-semibold text-right">{contract.bill_due_days ?? 15} days after it’s issued</span></li>
                </ul>
                <p className="text-[12px] text-ink-3 mt-2">
                  {contract.billing_mode === 'monthly_prepaid'
                    ? 'Work starts when you sign. Each month’s GST invoice is sent before the month starts.'
                    : 'Work starts when you sign. After each month, you get a GST invoice that lists the work done that month.'}
                </p>
              </div>
            )}
            {hasDocument && (
              <div className="mt-5">
                <Button icon={docFile ? Download : ExternalLink} onClick={openDocument}>
                  {docFile ? 'View contract document' : 'Open contract document'}
                </Button>
              </div>
            )}
          </Card>

          {contract.status === 'Accepted' ? (
            <>
              <ClientSignoff contract={contract} total={ws.deliverables.filter(d => d.contract_id === contract.id && !['Draft', 'Cancelled'].includes(d.status)).length} reload={reload} />
              <Alert tone="ok" title="Contract accepted">
                Accepted on {fmtDate(contract.accepted_at, true)} against version {contract.current_version_no}. If IRA issues a revised version you will be asked to review it; this acceptance remains on record.
              </Alert>
            </>
          ) : contract.status === 'Declined' ? (
            <Alert tone="err" title="Contract declined">
              Reason given: “{contract.decline_reason}”. Your project team has been notified and may send a revised version.
            </Alert>
          ) : contract.status === 'Expired' || contract.status === 'Terminated' ? (
            <Alert tone="warn" title={`Contract ${contract.status.toLowerCase()}`}>Please contact the IRA team.about renewal.</Alert>
          ) : awaiting ? (
            <Card>
              <CardHead title="Sign the contract" desc="Read the terms above, tick the box and type your full name." />
              <Checkbox checked={agree} onChange={setAgree} label={(version?.scope?.length ?? 0) > 0 ? 'I have read and agree to the terms and conditions and the scope of work of this contract.' : 'I have read and agree to the terms and conditions of this contract.'} />
              <div className="mt-3 max-w-sm">
                <Field label="Your full name" required hint="Typing your name signs the contract.">
                  <Input value={signer} onChange={e => setSigner(e.target.value)} autoComplete="name" placeholder={user.name ?? 'Full name'} />
                </Field>
              </div>
              {user.clientRole === 'client_user' && (
                <p className="text-xs text-ink-3 mt-3">Only your organisation’s client admin can accept or decline contracts.</p>
              )}
              <div className="flex flex-wrap gap-2 mt-4">
                <Button variant="primary" icon={CheckCircle2} disabled={!agree || signer.trim().length < 3 || user.clientRole === 'client_user'} onClick={() => setDlg('accept')}>
                  Sign contract
                </Button>
                <Button variant="ghost" disabled={user.clientRole === 'client_user'} onClick={() => setDlg('decline')}>
                  Decline
                </Button>
              </div>
            </Card>
          ) : null}
        </div>

        <div className="space-y-5">
          <Card>
            <CardHead title="Acceptance record" desc="Immutable history of responses to each version." />
            {history.length === 0 ? (
              <p className="text-[13px] text-ink-3">No response recorded yet.</p>
            ) : (
              <Timeline
                items={history.map(a => ({
                  tone: a.event === 'Accepted' ? ('ok' as const) : ('err' as const),
                  title: `${a.version} ${a.event.toLowerCase()}`,
                  meta: `${a.who} · ${fmtDate(a.created_at, true)}`,
                  body: a.note ? <span>“{a.note}”</span> : a.acknowledgement ? <span>{a.acknowledgement}</span> : undefined,
                }))}
              />
            )}
          </Card>
          {versions.length > 1 && (
            <Card>
              <CardHead title="Versions" />
              <Timeline
                items={versions.map(v => ({
                  title: `v${v.version_no}${v.version_no === contract.current_version_no ? ' (current)' : ''}`,
                  meta: fmtDate(v.created_at),
                  body: v.change_note ?? undefined,
                }))}
              />
            </Card>
          )}
        </div>
      </div>

      <Dialog
        open={dlg === 'accept'}
        onClose={() => !busy && setDlg(null)}
        title="Sign this contract?"
        desc={`${signer.trim()} is signing ${contract.ref} version ${contract.current_version_no} on behalf of ${user.companyName ?? 'your organisation'}. Your name, account, the time and your network address are recorded.${plan.length ? ` ${plan[0].name} (${inr(plan[0].amount)}) is then requested.` : ''}`}
        footer={
          <>
            <Button onClick={() => setDlg(null)} disabled={busy}>Review again</Button>
            <Button variant="primary" loading={busy} onClick={accept}>Sign</Button>
          </>
        }
      />
      <Dialog
        open={dlg === 'decline'}
        onClose={() => !busy && setDlg(null)}
        tone="danger"
        title="Decline this contract"
        desc="Please provide a reason for declining this contract. Your project team will be notified."
        footer={
          <>
            <Button onClick={() => setDlg(null)} disabled={busy}>Cancel</Button>
            <Button variant="danger" loading={busy} disabled={reason.trim().length < 5} onClick={decline}>Decline contract</Button>
          </>
        }
      >
        <Field label="Reason" required hint="At least 5 characters.">
          <Textarea value={reason} onChange={e => setReason(e.target.value)} maxLength={2000} placeholder="Which terms need to change?" />
        </Field>
      </Dialog>
    </>
  );
}

/* =========================================================================
   3. Deliverables
========================================================================= */

type ModForm = { type: 'quantity' | 'timeline' | 'scope' | 'other'; quantity: string; date: string; value: string; reason: string };

export function ClientDeliverables(props: ViewProps) {
  const { user, ws, reload } = props;
  const toast = useToast();
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('All');
  // A notification link (?deliverable=<id>) opens that deliverable's detail straight away.
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    try { return new URLSearchParams(window.location.search).get('deliverable'); } catch { return null; }
  });
  const [panel, setPanel] = useState<'detail' | 'modify' | 'review' | null>(() => {
    try { return new URLSearchParams(window.location.search).get('deliverable') ? 'detail' : null; } catch { return null; }
  });
  useEffect(() => {
    try { if (window.location.search.includes('deliverable=')) window.history.replaceState(null, '', window.location.pathname); } catch { /* ignore */ }
  }, []);
  const [form, setForm] = useState<ModForm>({ type: 'quantity', quantity: '', date: '', value: '', reason: '' });
  const [reviewComment, setReviewComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [counterNote, setCounterNote] = useState('');

  const d = ws.deliverables.find(x => x.id === selectedId) ?? null;
  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return ws.deliverables.filter(x =>
      (statusFilter === 'All' || clientStatus(x) === statusFilter) &&
      (!q || `${x.deliverable_number} ${x.name} ${x.description ?? ''} ${x.category ?? ''}`.toLowerCase().includes(q)),
    );
  }, [ws.deliverables, search, statusFilter]);

  const mods = (id: string) => ws.modifications.filter(m => m.deliverable_id === id);
  const openMod = (id: string, type?: string) => mods(id).find(m => OPEN_MODIFICATION.includes(m.status) && (!type || m.modification_type === type));
  const filesFor = (id: string) => latestFiles(ws.files.filter(f => f.parent_type === 'deliverable' && f.parent_id === id && f.visibility === 'client'));
  const versionsFor = (id: string) => ws.versions.filter(v => v.deliverable_id === id);

  const close = () => {
    setPanel(null);
    setSelectedId(null);
  };

  const submitModification = async () => {
    if (!d) return;
    setBusy(true);
    try {
      await rpc('client_request_modification', {
        p_deliverable_id: d.id,
        p_type: form.type,
        p_reason: form.reason.trim(),
        p_requested_quantity: form.type === 'quantity' ? Number(form.quantity) : null,
        p_requested_due_date: form.type === 'timeline' ? form.date : null,
        p_requested_value: form.type === 'scope' || form.type === 'other' ? form.value.trim() : null,
        p_idempotency_key: idempotencyKey('mod'),
      });
      toast('Modification request submitted for review.');
      setPanel('detail');
      setForm({ type: 'quantity', quantity: '', date: '', value: '', reason: '' });
      await reload();
    } catch (e) {
      toast(errorMessage(e), 'err');
    } finally {
      setBusy(false);
    }
  };

  const review = async (approve: boolean) => {
    if (!d) return;
    setBusy(true);
    try {
      await rpc('client_review_deliverable', { p_deliverable_id: d.id, p_approve: approve, p_comment: reviewComment.trim() || null });
      toast(approve ? 'Deliverable approved.' : 'Your feedback has been sent to the team.');
      setReviewComment('');
      setPanel('detail');
      await reload();
    } catch (e) {
      toast(errorMessage(e), 'err');
    } finally {
      setBusy(false);
    }
  };

  const respondCounter = async (m: ModificationRow, accept: boolean) => {
    setBusy(true);
    try {
      await rpc('client_respond_to_counter', { p_request_id: m.id, p_accept: accept, p_note: counterNote.trim() || null });
      toast(accept ? 'Counter-proposal accepted; scope updated.' : 'Counter-proposal declined.');
      setCounterNote('');
      await reload();
    } catch (e) {
      toast(errorMessage(e), 'err');
    } finally {
      setBusy(false);
    }
  };

  const withdraw = async (m: ModificationRow) => {
    setBusy(true);
    try {
      await rpc('client_withdraw_modification', { p_request_id: m.id });
      toast('Request withdrawn.', 'info');
      await reload();
    } catch (e) {
      toast(errorMessage(e), 'err');
    } finally {
      setBusy(false);
    }
  };

  const formValid =
    form.reason.trim().length >= 5 &&
    (form.type === 'quantity'
      ? form.quantity !== '' && Number(form.quantity) >= 0 && d != null && Number(form.quantity) !== Number(d.quantity)
      : form.type === 'timeline'
      ? !!form.date && form.date !== d?.due_date
      : form.value.trim().length >= 3);

  if (ws.deliverables.length === 0) {
    return (
      <>
        <PageHeader title="Deliverables" desc="The agreed scope of work for this project." />
        <Card pad={false}>
          <Empty icon={Package} title="No deliverables yet" desc="Deliverables appear here once your contract is active and the scope is published." />
        </Card>
      </>
    );
  }

  const statusOptions = ['All', ...Array.from(new Set(ws.deliverables.map(clientStatus)))];

  return (
    <>
      <PageHeader
        title="Deliverables"
        desc="Where each piece of work stands, and what needs you. Open one to review it, download it or ask for a change."
      />
      <FilterBar>
        <SearchField value={search} onChange={setSearch} placeholder="Search deliverables" className="w-full sm:w-64" />
        <Select value={statusFilter} onChange={e => setStatusFilter(e.target.value)} className="w-full sm:w-56" aria-label="Filter by status">
          {statusOptions.map(s => <option key={s} value={s}>{s}</option>)}
        </Select>
      </FilterBar>

      {/* One place for deliverables: where each one stands, and everything you can do with it. */}
      <ClientProgress {...props} embedded visibleIds={new Set(rows.map(r => r.id))} onOpen={id => { setSelectedId(id); setPanel('detail'); }} />

      <SidePanel
        open={!!d && panel === 'detail'}
        onClose={close}
        title={d ? `${d.deliverable_number} · ${d.name}` : ''}
        sub={d ? `Version ${d.version_no} · updated ${fmtDate(d.updated_at)}` : undefined}
        footer={
          d && !['Cancelled'].includes(d.status) ? (
            <>
              {d.status === 'Awaiting Client Review' && user.clientRole !== 'client_user' && (
                <Button variant="primary" icon={CheckCircle2} onClick={() => setPanel('review')}>Review work</Button>
              )}
              <Button icon={GitPullRequest} onClick={() => setPanel('modify')}>Request modification</Button>
            </>
          ) : undefined
        }
      >
        {d && (
          <div className="space-y-6">
            <div className="flex gap-2 items-center flex-wrap">
              <Status s={clientStatus(d)} />
              <Badge>{d.priority} priority</Badge>
            </div>
            {isLocked(d.lock_state) && <Alert tone="warn" title="Download locked">{lockText(d)}</Alert>}
            {d.description && <p className="text-[13px] text-ink-2 leading-relaxed whitespace-pre-line">{d.description}</p>}
            <KV
              cols={2}
              items={[
                ['Quantity', fmtQty(d.quantity, d.unit)],
                ['Category', d.category ?? '—'],
                ['Start date', fmtDate(d.start_date)],
                ['Due date', fmtDate(d.due_date)],
                ['Timeline', d.timeline ?? '—'],
                ['Client action', d.client_action ?? '—'],
                ['Reference', d.reference_url && /^https?:\/\//.test(d.reference_url) ? <LinkRef url={d.reference_url} label="Open link" /> : '—'],
              ]}
            />

            <ClientVersions deliverableId={d.id} canReview={user.clientRole !== 'client_user'} onChanged={reload} />

            <section>
              <h3 className="text-[13px] font-semibold mb-2 text-ink">Files</h3>
              <FileList files={filesFor(d.id)} emptyText="No files shared yet." lockedMessage={isLocked(d.lock_state) ? lockText(d) : null} />
              {!isLocked(d.lock_state) && d.status !== 'Ready for Download' && filesFor(d.id).some(f => f.is_final) && (
                <p className="text-[11px] text-ink-3 mt-1.5">Final files become downloadable when the deliverable is marked ready.</p>
              )}
            </section>

            <DeliverableThread deliverableId={d.id} staff={false} />

            {mods(d.id).filter(m => m.status === 'Counter Proposed').map(m => (
              <Card key={m.id} className="!p-4">
                <div className="text-[13px] font-semibold text-ink mb-1">Counter-proposal on {m.request_number}</div>
                <p className="text-xs text-ink-2">
                  You asked for <b>{m.requested_value}</b>. The team proposes{' '}
                  <b>{m.counter_quantity != null ? fmtQty(m.counter_quantity, d.unit) : m.counter_due_date ? fmtDate(m.counter_due_date) : m.counter_value}</b>.
                </p>
                {m.reviewer_comment && <p className="text-xs text-ink-2 mt-1">“{m.reviewer_comment}”</p>}
                {m.billing_note && <p className="text-xs text-warn mt-1">Billing: {m.billing_note}</p>}
                <Field label="Note (optional)" className="mt-3">
                  <Input value={counterNote} onChange={e => setCounterNote(e.target.value)} maxLength={500} />
                </Field>
                <div className="flex gap-2 mt-3">
                  <Button size="sm" variant="primary" loading={busy} onClick={() => respondCounter(m, true)}>Accept</Button>
                  <Button size="sm" variant="ghost" disabled={busy} onClick={() => respondCounter(m, false)}>Decline</Button>
                </div>
              </Card>
            ))}

            <section>
              <h3 className="text-[13px] font-semibold mb-3 flex items-center gap-1.5 text-ink"><History size={14} /> Modification history</h3>
              {mods(d.id).length === 0 ? (
                <p className="text-xs text-ink-3">No modifications requested.</p>
              ) : (
                <Timeline
                  items={mods(d.id).map(m => ({
                    tone: ['Approved', 'Counter Accepted'].includes(m.status) ? ('ok' as const) : ['Rejected', 'Counter Declined', 'Withdrawn'].includes(m.status) ? ('err' as const) : ('warn' as const),
                    title: (
                      <span className="flex items-center gap-2 flex-wrap">
                        <span className="font-medium text-ink">{m.request_number} · {m.field}</span>
                        <Status s={m.status} />
                      </span>
                    ),
                    meta: `${m.requested_by_name ?? 'Client'} · ${fmtDate(m.created_at, true)}`,
                    body: (
                      <div className="space-y-1 text-xs">
                        <div>
                          <span className="line-through text-ink-3">{m.previous_value}</span> → <span className="font-medium text-ink">{m.requested_value}</span>
                          {m.quantity_delta != null && <span className="ml-1 text-ink-3">({m.quantity_delta > 0 ? '+' : ''}{Number(m.quantity_delta)})</span>}
                        </div>
                        {m.reason && <div className="text-ink-2">Reason: {m.reason}</div>}
                        {m.reviewer_comment && <div className="text-ink-3">Decision: {m.reviewer_comment}</div>}
                        {m.status === 'Pending Review' && (
                          <button className="text-info hover:underline" disabled={busy} onClick={() => withdraw(m)}>Withdraw request</button>
                        )}
                      </div>
                    ),
                  }))}
                />
              )}
            </section>

            {versionsFor(d.id).length > 1 && (
              <section>
                <h3 className="text-[13px] font-semibold mb-3 text-ink">Scope versions</h3>
                <Timeline
                  items={versionsFor(d.id).map(v => ({
                    title: `Version ${v.version_no}`,
                    meta: fmtDate(v.created_at, true),
                    body: (
                      <span>
                        Qty {fmtQty(v.snapshot.quantity as number, v.snapshot.unit as string | null)} · Due {fmtDate(v.snapshot.due_date as string | null)}
                        {v.reason ? ` · ${v.reason}` : ''}
                      </span>
                    ),
                  }))}
                />
              </section>
            )}
          </div>
        )}
      </SidePanel>

      <SidePanel
        open={!!d && panel === 'modify'}
        onClose={() => setPanel('detail')}
        title="Request modification"
        sub={d ? `${d.deliverable_number} · ${d.name}` : undefined}
        footer={
          <>
            <Button onClick={() => setPanel('detail')} disabled={busy}>Cancel</Button>
            <Button variant="primary" loading={busy} disabled={!formValid || !!(d && openMod(d.id, form.type))} onClick={submitModification}>Submit request</Button>
          </>
        }
      >
        {d && (
          <div className="space-y-4">
            <Alert title="Your request does not change the scope directly">
              The project team reviews it and may approve, reject or counter-propose. Approved changes create a new version; the original is kept.
            </Alert>
            {openMod(d.id, form.type) && <Alert tone="warn" title="A request of this type is already open for this deliverable." />}
            <Field label="Type of change" required>
              <Select value={form.type} onChange={e => setForm({ ...form, type: e.target.value as ModForm['type'] })}>
                <option value="quantity">Quantity increase / decrease</option>
                <option value="timeline">Timeline (earlier or later delivery)</option>
                <option value="scope">Scope / nature of the deliverable</option>
                <option value="other">Other</option>
              </Select>
            </Field>
            {form.type === 'quantity' && (
              <div className="grid grid-cols-2 gap-3">
                <Field label="Current quantity"><Input value={fmtQty(d.quantity, d.unit)} readOnly disabled /></Field>
                <Field label="Requested quantity" required>
                  <Input type="number" min={0} step="1" inputMode="numeric" value={form.quantity} onChange={e => setForm({ ...form, quantity: e.target.value })} />
                </Field>
                {form.quantity !== '' && Number(form.quantity) !== Number(d.quantity) && (
                  <p className="col-span-2 text-xs text-ink-2">
                    Difference: <b>{Number(form.quantity) - Number(d.quantity) > 0 ? '+' : ''}{Number(form.quantity) - Number(d.quantity)}</b>
                  </p>
                )}
              </div>
            )}
            {form.type === 'timeline' && (
              <div className="grid grid-cols-2 gap-3">
                <Field label="Current due date"><Input value={fmtDate(d.due_date)} readOnly disabled /></Field>
                <Field label="Requested due date" required>
                  <Input type="date" min={todayIST()} value={form.date} onChange={e => setForm({ ...form, date: e.target.value })} />
                </Field>
              </div>
            )}
            {(form.type === 'scope' || form.type === 'other') && (
              <Field label="Describe the change" required>
                <Textarea value={form.value} maxLength={2000} onChange={e => setForm({ ...form, value: e.target.value })} placeholder="e.g. Change 5 static posts to short videos" />
              </Field>
            )}
            <Field label="Reason" required hint="At least 5 characters.">
              <Textarea value={form.reason} maxLength={2000} onChange={e => setForm({ ...form, reason: e.target.value })} />
            </Field>
          </div>
        )}
      </SidePanel>

      <Dialog
        open={!!d && panel === 'review'}
        onClose={() => !busy && setPanel('detail')}
        title="Review delivered work"
        desc="Approve to mark the deliverable complete, or describe what needs to change."
        footer={
          <>
            <Button onClick={() => setPanel('detail')} disabled={busy}>Cancel</Button>
            <Button variant="danger" disabled={busy || reviewComment.trim().length < 5} onClick={() => review(false)}>Request changes</Button>
            <Button variant="primary" loading={busy} onClick={() => review(true)}>Approve</Button>
          </>
        }
      >
        <Field label="Comments" hint="Required when requesting changes.">
          <Textarea value={reviewComment} maxLength={2000} onChange={e => setReviewComment(e.target.value)} />
        </Field>
      </Dialog>
    </>
  );
}

/* =========================================================================
   4. Progress Tracker (with client dependencies)
========================================================================= */

export function ClientProgress({ project, ws, reload, go, embedded, onOpen, visibleIds }: ViewProps & {
  /** Rendered inside the Deliverables page: no page header, and View/Review open the deliverable there. */
  embedded?: boolean;
  onOpen?: (deliverableId: string) => void;
  /** Only these deliverables (search / status filter from the page). */
  visibleIds?: Set<string>;
}) {
  const toast = useToast();
  const prog = computeProgress(ws.deliverables);
  const [depId, setDepId] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [link, setLink] = useState('');
  const [busy, setBusy] = useState(false);
  const dep = ws.dependencies.find(x => x.id === depId) ?? null;
  const linkOk = /^https?:\/\/\S+$/i.test(link.trim());
  const openDeps = (deliverableId: string) =>
    ws.dependencies.filter(x => x.deliverable_id === deliverableId && ['Requested', 'Pending', 'Rejected', 'Resubmission Required'].includes(x.status));

  const submit = async () => {
    if (!dep) return;
    setBusy(true);
    try {
      const body = [linkOk ? `Link: ${link.trim()}` : '', note.trim()].filter(Boolean).join('\n\n');
      await rpc('client_submit_dependency', { p_dependency_id: dep.id, p_note: body || null, p_file_ids: [] });
      toast('Thank you — the IRA team has been notified.');
      setDepId(null);
      setLink('');
      setNote('');
      await reload();
    } catch (e) {
      toast(errorMessage(e), 'err');
      await reload();
    } finally {
      setBusy(false);
    }
  };

  const rows = ws.deliverables.filter(d => d.status !== 'Cancelled' && (!visibleIds || visibleIds.has(d.id)));
  const openItem = (id: string) => (onOpen ? onOpen(id) : go('deliverables'));

  return (
    <>
      {!embedded && <PageHeader title="Progress Tracker" desc={`${project.name} · where each deliverable stands`} />}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
        <Stat label="Completed" value={`${prog.done}/${prog.total}`} sub={`${prog.countPct}% by count`} />
        {prog.weightedPct != null
          ? <Stat label="Weighted progress" value={`${prog.weightedPct}%`} sub="By deliverable weightage" />
          : <Stat label="With our team" value={rows.filter(x => !['Completed', 'Ready for Download', 'Awaiting Client Review', 'Awaiting Client Dependency'].includes(x.status)).length} sub="Being worked on or checked" />}
        <Stat label="Waiting on you" value={ws.dependencies.filter(x => ['Requested', 'Pending', 'Rejected', 'Resubmission Required'].includes(x.status)).length} sub="Requested items" tone="warn" />
        <Stat label="Target completion" value={<span className="text-[18px]">{fmtDate(project.targetDate)}</span>} sub="Managed by the IRA team" />
      </div>
      <Card className="mb-5">
        <Progress value={prog.weightedPct ?? prog.countPct} label="Project completion" />
      </Card>

      {/* One card per deliverable: where it is on the same five-step track the team works to. */}
      {rows.length === 0 ? (
        <Empty icon={TrendingUp} title="Nothing to track yet" desc="Progress appears once deliverables are active." />
      ) : (
        <ul className="space-y-3">
          {rows.map((r, i) => {
            const open = openDeps(r.id);
            const idx = deliveryStageIndex(r.status);
            const finished = r.status === 'Completed' || r.status === 'Ready for Download';
            const yours = r.status === 'Awaiting Client Review' || open.length > 0;
            return (
              <li key={r.id} className="card p-5 sm:p-6 rise" style={{ ['--i' as string]: Math.min(i, 8), position: 'relative', overflow: 'hidden' } as React.CSSProperties}>
                {yours && <span aria-hidden="true" style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: 5, background: '#5b35e8' }} />}
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2.5">
                      <h3 className="font-display font-bold text-[17px] text-ink-900">{r.name}</h3>
                      {clientStatus(r) === 'Locked' ? <Status s="Locked" /> : (
                        <span className={cx('text-[11.5px] font-bold px-2.5 py-1 rounded-full', yours ? 'bg-brand-50 text-brand-700' : finished ? 'bg-mint-50 text-mint-700' : 'bg-ink-100 text-ink-700')}>
                          {open.length ? 'Needs something from you' : clientStageLabel(r.status)}
                        </span>
                      )}
                    </div>
                    <p className="text-[13.5px] text-ink-600 mt-1.5">
                      {open.length ? `Paused: we need ${open.map(x => x.name).join(', ')} from you.` : clientStageLine(r.status)}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {open.length > 0 && <Button size="sm" variant="primary" icon={Upload} onClick={() => setDepId(open[0].id)}>Send it now</Button>}
                    {open.length === 0 && r.status === 'Awaiting Client Review' && <Button size="sm" variant="primary" onClick={() => openItem(r.id)}>Review now</Button>}
                    {open.length === 0 && r.status === 'Ready for Download' && !isLocked(r.lock_state) && <Button size="sm" icon={Download} onClick={() => openItem(r.id)}>Download</Button>}
                    {open.length === 0 && !['Awaiting Client Review', 'Ready for Download'].includes(r.status) && <Button size="sm" variant="ghost" onClick={() => openItem(r.id)}>View</Button>}
                  </div>
                </div>

                <ol className="mt-5 grid grid-cols-5">
                  {DELIVERY_STAGES.map((st, si) => {
                    const done = si < idx || finished;
                    const here = si === idx && !finished;
                    return (
                      <li key={st.id} className="min-w-0 pr-2">
                        <div className="flex items-center">
                          <span className={cx('w-4 h-4 rounded-full shrink-0 grid place-items-center', done ? 'bg-mint-500 text-white' : here ? (yours ? 'bg-brand-600 ring-4 ring-brand-100' : 'bg-sky-400 ring-4 ring-sky-100') : 'bg-ink-200')}>
                            {done && <Check size={10} strokeWidth={3.5} />}
                          </span>
                          <span className={cx('flex-1 h-[3px]', done ? 'bg-mint-500' : 'bg-ink-100')} />
                        </div>
                        <p className={cx('mt-2 text-[11px] sm:text-[12.5px] leading-tight', here ? 'font-extrabold text-ink-950' : done ? 'font-semibold text-ink-700' : 'font-semibold text-ink-400')}>{st.clientName}</p>
                      </li>
                    );
                  })}
                </ol>

                <div className="mt-4 flex flex-wrap gap-x-6 gap-y-1 text-[12.5px] text-ink-500">
                  <span>Due <b className="text-ink-800">{r.timeline ?? fmtDate(r.due_date)}</b></span>
                  <span>Quantity <b className="text-ink-800 tnum">{fmtQty(r.quantity, r.unit)}</b></span>
                  <span>Last updated <b className="text-ink-800">{fmtDate(r.updated_at)}</b></span>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <SidePanel
        open={!!dep}
        onClose={() => !busy && setDepId(null)}
        title={dep?.name ?? ''}
        sub={dep ? `Requested for ${ws.deliverables.find(x => x.id === dep.deliverable_id)?.name ?? 'deliverable'}` : undefined}
        footer={
          <>
            <Button onClick={() => setDepId(null)} disabled={busy}>Cancel</Button>
            <Button variant="primary" loading={busy} disabled={(link.trim() !== '' && !linkOk) || (!linkOk && note.trim().length < 3)} onClick={submit}>Submit</Button>
          </>
        }
      >
        {dep && (
          <div className="space-y-4">
            {dep.description && <p className="text-[13px] text-ink-2 whitespace-pre-line">{dep.description}</p>}
            <KV items={[['Needed by', fmtDate(dep.required_by)], ['Status', <Status key="s" s={dep.status} />]]} />
            {dep.review_comment && <Alert tone="warn" title="Feedback from the team">{dep.review_comment}</Alert>}
            <Alert tone="info" title="Do not upload passwords">
              If access credentials are needed, share them through your organisation’s password manager or ask the IRA team for a secure method.
            </Alert>
            <Field label="Link to the material" hint="Share a Google Drive, Dropbox, WeTransfer or similar link with view access.">
              <Input value={link} inputMode="url" maxLength={1500} onChange={e => setLink(e.target.value)} placeholder="https://" />
            </Field>
            {link.trim() !== '' && !linkOk && <p className="text-xs text-err -mt-2">The link must start with https://</p>}
            <Field label="Note" hint={linkOk ? 'Optional.' : 'Add a link, or describe what you are sending.'}>
              <Textarea value={note} maxLength={2000} onChange={e => setNote(e.target.value)} />
            </Field>
            {ws.files.some(f => f.parent_type === 'dependency' && f.parent_id === dep.id) && (
              <FileList files={latestFiles(ws.files.filter(f => f.parent_type === 'dependency' && f.parent_id === dep.id))} emptyText="" />
            )}
          </div>
        )}
      </SidePanel>
    </>
  );
}

/* =========================================================================
   5. Billing & Payment
========================================================================= */

export function ClientPayments({ user, project, ws, reload }: ViewProps) {
  const toast = useToast();
  const contract = currentContract(ws);
  const [tab, setTab] = useState('schedule');
  const [instId, setInstId] = useState<string | null>(null);
  const [payOpen, setPayOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pay, setPay] = useState({ amount: '', reference: '', paidOn: todayIST(), method: 'bank_transfer' });
  const keyRef = useRef<string>(idempotencyKey('pay'));

  const inst = ws.installments.find(i => i.id === instId) ?? null;
  const billable = ws.installments.filter(i => !['Cancelled', 'Waived'].includes(i.status));
  const total = billable.reduce((s, i) => s + installmentTotal(i), 0);
  const paid = billable.reduce((s, i) => s + Number(i.amount_paid), 0);
  const overdue = billable.filter(i => i.status === 'Overdue');
  const pending = (id: string) => ws.payments.filter(p => p.installment_id === id && p.status === 'Submitted');
  const outstanding = (i: InstallmentRow) =>
    Math.max(0, installmentTotal(i) - Number(i.amount_paid) - pending(i.id).reduce((s, p) => s + Number(p.amount), 0));
  /** Plan terms the team hasn't asked for yet can't be paid (and don't count as billed). */
  const notRequested = (i: InstallmentRow) => i.term_no != null && !i.requested_at && Number(i.amount_paid) === 0;
  const canPay = (i: InstallmentRow) => user.clientRole !== 'client_user' && !notRequested(i) && !['Paid', 'Cancelled', 'Waived'].includes(i.status) && outstanding(i) > 0;
  const payDetails = usePaymentDetails(ws.installments.some(i => canPay(i)));

  const startPay = (i: InstallmentRow) => {
    setInstId(i.id);
    setPay({ amount: String(outstanding(i)), reference: '', paidOn: todayIST(), method: 'bank_transfer' });
    keyRef.current = idempotencyKey('pay');
    setPayOpen(true);
  };

  const submitPayment = async () => {
    if (!inst) return;
    setBusy(true);
    try {
      await rpc('client_submit_payment', {
        p_installment_id: inst.id,
        p_amount: Number(pay.amount),
        p_reference: pay.reference.trim(),
        p_paid_on: pay.paidOn,
        p_method: pay.method,
        p_proof_file_id: null,
        p_idempotency_key: keyRef.current,
      });
      toast('Payment details submitted. The milestone updates once finance verifies the receipt.');
      setPayOpen(false);
      await reload();
    } catch (e) {
      toast(errorMessage(e), 'err');
    } finally {
      setBusy(false);
    }
  };

  if (ws.installments.length === 0) {
    return (
      <>
        <PageHeader title="Billing & Payment" desc={project.name} />
        <Card pad={false}>
          <Empty icon={CreditCard} title="No billing schedule yet" desc="Payment milestones appear here once finance publishes the schedule for your contract." />
        </Card>
      </>
    );
  }

  const amountNum = Number(pay.amount);
  const payValid = inst != null && amountNum > 0 && amountNum <= outstanding(inst) && pay.reference.trim().length >= 3 && !!pay.paidOn && pay.paidOn <= todayIST();

  return (
    <>
      <PageHeader title="Billing & Payment" desc="Milestones are marked paid only after finance verifies the receipt against the bank statement." />
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
        {isMonthly(contract)
          ? <Stat label="Monthly" value={contract?.billing_mode === 'monthly_prepaid' && contract.monthly_fee != null ? inr(contract.monthly_fee) : 'Work done'} sub={contract?.billing_mode === 'monthly_prepaid' ? 'Fixed fee + GST' : 'Billed after each month'} />
          : <Stat label="Contract value" value={contract?.contract_value != null ? inr(contract.contract_value) : '—'} sub="GST included" />}
        <Stat label="Amount paid" value={inr(paid)} sub="Verified receipts" />
        <Stat label="Amount due" value={inr(Math.max(0, total - paid))} sub={`of ${inr(total)} billed`} />
        <Stat label="Overdue" value={inr(overdue.reduce((s, i) => s + installmentTotal(i) - Number(i.amount_paid), 0))} sub={`${overdue.length} milestone${overdue.length === 1 ? '' : 's'}`} tone={overdue.length ? 'err' : undefined} />
      </div>
      {ws.deliverables.some(d => d.lock_state === 'locked_payment') && (
        <div className="mb-4">
          <Alert tone="err" title="Downloads temporarily unavailable">{LOCK_MESSAGE} Access is restored automatically once payment is verified.</Alert>
        </div>
      )}
      {!ws.deliverables.some(d => d.lock_state === 'locked_payment') && ws.deliverables.some(d => d.lock_state === 'locked_manual' && d.lock_reason?.startsWith(PAYMENT_PENDING)) && (
        <div className="mb-4">
          <Alert tone="err" title="Downloads paused">Downloads are paused until the overdue bill is paid. They open again automatically once your payment is verified.</Alert>
        </div>
      )}
      {ws.installments.some(i => canPay(i)) && (
        <Card className="mb-5">
          <CardHead title="How to pay" desc="Pay by bank transfer or UPI, then press “Submit payment” and add the reference number." />
          <PaymentDetailsBox details={payDetails} />
        </Card>
      )}
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'schedule', label: 'Payment milestones', count: ws.installments.length },
          { id: 'history', label: 'Payment history', count: ws.payments.length },
        ]}
      />
      {tab === 'schedule' ? (
        <DataTable
          rows={ws.installments}
          pageSize={12}
          onRow={r => setInstId(r.id)}
          cols={[
            { key: 'n', head: '#', w: '48px', mobile: 'hide', render: r => <span className="tnum text-ink-2 font-mono">{r.installment_number}</span> },
            { key: 'm', head: 'Milestone', mobile: 'title', render: r => <div><div className="font-medium text-ink">{r.name}</div><div className="text-xs text-ink-3">{r.basis ?? (r.basis_type === 'recurring' ? 'Recurring' : 'Fixed amount')}</div></div> },
            { key: 'a', head: 'Amount', align: 'right', render: r => <span className="font-semibold">{inr(installmentTotal(r))}</span> },
            { key: 'p', head: 'Paid', align: 'right', render: r => <span className="tnum text-ink-2">{inr(r.amount_paid)}</span> },
            { key: 'd', head: 'Due', render: r => <span className="text-xs text-ink-2">{fmtDate(r.due_date)}</span> },
            { key: 's', head: 'Status', render: r => <span className="flex gap-1.5 flex-wrap">{notRequested(r) ? <Badge tone="neutral">Later</Badge> : <Status s={r.status} />}{pending(r.id).length > 0 && <Badge tone="info">Verification pending</Badge>}</span> },
            { key: 'i', head: 'Invoice', render: r => <span className="font-mono text-xs text-ink-2">{r.invoice_number ?? '—'}</span> },
          ]}
          actions={r => (canPay(r) ? <Button size="sm" onClick={() => startPay(r)}>Submit payment</Button> : null)}
        />
      ) : (
        <DataTable
          rows={ws.payments}
          pageSize={12}
          empty={<Empty icon={CreditCard} title="No payments yet" desc="Payments you submit or that finance records appear here." />}
          cols={[
            { key: 'd', head: 'Paid on', render: r => <span className="text-xs">{fmtDate(r.paid_on)}</span> },
            { key: 'm', head: 'Milestone', mobile: 'title', render: r => <span className="font-medium">{ws.installments.find(i => i.id === r.installment_id)?.name ?? '—'}</span> },
            { key: 'a', head: 'Amount', align: 'right', render: r => <span className="font-semibold">{inr(r.amount)}</span> },
            { key: 'r', head: 'Reference', render: r => <span className="font-mono text-xs">{r.reference}</span> },
            { key: 's', head: 'Status', render: r => <span className="flex flex-col"><Status s={r.status === 'Submitted' ? 'Pending Verification' : r.status} />{r.rejection_reason && <span className="text-[11px] text-err mt-0.5">{r.rejection_reason}</span>}</span> },
          ]}
        />
      )}
      <p className="text-xs text-ink-3 mt-4 flex items-center gap-1.5">
        <ShieldCheck size={14} className="shrink-0" /> Submitting a reference or receipt does not mark a milestone paid; finance verifies every payment.
      </p>

      <SidePanel
        open={!!inst && !payOpen}
        onClose={() => setInstId(null)}
        title={inst?.name ?? ''}
        sub={inst ? `Milestone ${inst.installment_number}${inst.invoice_number ? ` · ${inst.invoice_number}` : ''}` : undefined}
        footer={inst && (canPay(inst) || inst.invoice_number) ? <>
          {inst.invoice_number && <Button onClick={() => { openForInstallment(inst.id).catch((e: unknown) => toast(e instanceof Error ? e.message : 'Could not open the invoice.', 'err')); }}>Download invoice</Button>}
          {canPay(inst) && <Button variant="primary" onClick={() => startPay(inst)}>Submit payment</Button>}
        </> : undefined}
      >
        {inst && (
          <div className="space-y-5">
            <Status s={inst.status} />
            {inst.status_reason && <Alert tone="warn" title={inst.status}>{inst.status_reason}</Alert>}
            <KV
              items={[
                ['Amount', inr(inst.amount)],
                ['Tax', inr(inst.tax_amount)],
                ['Total', inr(installmentTotal(inst))],
                ['Paid (verified)', inr(inst.amount_paid)],
                ['Due date', fmtDate(inst.due_date)],
                ['Basis', inst.basis ?? '—'],
              ]}
            />
            <section>
              <h3 className="text-[13px] font-semibold mb-2">Payments</h3>
              {ws.payments.filter(p => p.installment_id === inst.id).length === 0 ? (
                <p className="text-xs text-ink-3">No payments yet.</p>
              ) : (
                <Timeline
                  items={ws.payments.filter(p => p.installment_id === inst.id).map(p => ({
                    tone: p.status === 'Verified' ? ('ok' as const) : p.status === 'Rejected' ? ('err' as const) : ('warn' as const),
                    title: `${inr(p.amount)} · ${p.source === 'credit_note' ? 'credit note' : p.source === 'credit' ? 'from your credit' : p.status === 'Submitted' ? 'awaiting verification' : p.status.toLowerCase()}`,
                    meta: `Ref ${p.reference} · ${fmtDate(p.paid_on)}${p.receipt_no ? ` · Receipt ${p.receipt_no}` : ''}`,
                    body: p.rejection_reason ?? (p.receipt_no ? <button type="button" className="text-xs font-semibold underline" onClick={() => { openReceipt(p.receipt_no!).catch((e: unknown) => toast(e instanceof Error ? e.message : 'Could not open the receipt.', 'err')); }}>Download receipt</button> : undefined),
                  }))}
                />
              )}
            </section>
            <FileList files={latestFiles(ws.files.filter(f => (f.parent_type === 'invoice' || f.parent_type === 'payment') && f.parent_id === inst.id))} emptyText="No invoice or receipt files." />
          </div>
        )}
      </SidePanel>

      <SidePanel
        open={!!inst && payOpen}
        onClose={() => !busy && setPayOpen(false)}
        title="Submit payment details"
        sub={inst ? `${inst.name} · outstanding ${inr(outstanding(inst))}` : undefined}
        footer={
          <>
            <Button onClick={() => setPayOpen(false)} disabled={busy}>Cancel</Button>
            <Button variant="primary" loading={busy} disabled={!payValid} onClick={submitPayment}>Submit for verification</Button>
          </>
        }
      >
        <div className="space-y-4">
          <Alert title="Verification required">Enter the details of a payment you have already made. Finance confirms it against the bank statement before the milestone is marked paid.</Alert>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Amount paid (₹)" required>
              <Input type="number" min={1} step="0.01" inputMode="decimal" value={pay.amount} onChange={e => setPay({ ...pay, amount: e.target.value })} error={inst != null && amountNum > outstanding(inst)} />
            </Field>
            <Field label="Payment date" required>
              <Input type="date" max={todayIST()} value={pay.paidOn} onChange={e => setPay({ ...pay, paidOn: e.target.value })} />
            </Field>
          </div>
          <Field label="Method">
            <Select value={pay.method} onChange={e => setPay({ ...pay, method: e.target.value })}>
              <option value="bank_transfer">Bank transfer (NEFT / RTGS / IMPS)</option>
              <option value="upi">UPI</option>
              <option value="cheque">Cheque</option>
              <option value="other">Other</option>
            </Select>
          </Field>
          <Field label="Transaction reference / UTR" required>
            <Input value={pay.reference} maxLength={120} onChange={e => setPay({ ...pay, reference: e.target.value })} placeholder="e.g. UTR 4021 8830 1123" />
          </Field>
        </div>
      </SidePanel>
    </>
  );
}
