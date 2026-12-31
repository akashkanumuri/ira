import { useMemo, useState } from 'react';
import { CheckCircle2, Clock3, FileCheck2, Link2, Plus, Trash2, Undo2 } from 'lucide-react';
import { notify } from '../../lib/toast';
import { fmtDate, todayIST } from '../../lib/sigma';
import { createAssignedTask } from '../../lib/taskCreate';
import { Modal } from '../../ui/Modal';
import type { AssignTarget } from '../tasks/TaskAssignForm';

/**
 * What was agreed with the client for one deliverable, shown where the team writes its tasks
 * (admins and managers only), and a quick way to turn the agreed key activities into tasks.
 * It reads the deliverable as it stands, so it shows the latest agreed version after a change request.
 */

export interface AgreedDeliverable {
  id: string; name: string; deliverable_number: string; description: string | null;
  status: string; version_no?: number | null;
  handover?: string[] | null; client_provides?: string[] | null; assigned_team?: string | null;
  quantity?: number | null; unit?: string | null; included_drafts?: number | null;
  week_from?: number | null; week_to?: number | null; first_draft_due?: string | null;
  start_date?: string | null; due_date?: string | null;
}
export interface AgreedDep { id: string; name: string; status: string; required_by?: string | null }
export interface AgreedPred { id: string; name: string; deliverable_number: string; status: string }

const cap = (x: string) => (x ? x.charAt(0).toUpperCase() + x.slice(1) : x);

/** "Stakeholder discussions, brand audit, objectives" → three activities. */
export function splitActivities(text: string | null | undefined): string[] {
  if (!text) return [];
  return text
    .split(/\n|;|,(?![^(]*\))/)
    .map((s) => s.replace(/^[\s•\-–*]+/, '').trim())
    .filter((s) => s.length >= 2)
    .map(cap);
}

function depState(status: string | undefined) {
  switch (status) {
    case 'Accepted': return { text: 'Received', cls: 'bg-emerald-50 text-emerald-800', Icon: CheckCircle2 };
    case 'Uploaded': return { text: 'Received, to check', cls: 'bg-sky-50 text-sky-800', Icon: FileCheck2 };
    case 'Rejected':
    case 'Resubmission Required': return { text: 'Sent back', cls: 'bg-rose-50 text-rose-700', Icon: Undo2 };
    case 'Requested':
    case 'Pending': return { text: 'Waiting', cls: 'bg-amber-50 text-amber-900', Icon: Clock3 };
    default: return null;
  }
}

export function AgreedScopePanel({ d, deps, preds }: {
  d: AgreedDeliverable; deps: AgreedDep[]; preds: AgreedPred[];
}) {
  const activities = splitActivities(d.description);
  const provides = d.client_provides ?? [];
  const handover = d.handover ?? [];
  const weeks = d.week_from != null ? (d.week_to != null && d.week_to !== d.week_from ? `Weeks ${d.week_from}–${d.week_to}` : `Week ${d.week_from}`) : null;
  const facts = [
    weeks,
    d.first_draft_due ? `First draft by ${fmtDate(d.first_draft_due)}` : null,
    d.due_date ? `Due ${fmtDate(d.due_date)}` : null,
    `${d.included_drafts ?? 3} drafts included`,
    d.quantity != null && Number(d.quantity) !== 1 ? `Quantity ${Number(d.quantity)}${d.unit ? ` ${d.unit}` : ''}` : null,
  ].filter(Boolean) as string[];
  const empty = !d.description && !provides.length && !handover.length && !d.assigned_team && !preds.length;

  return (
    <section className="card p-5" aria-label="Agreed with the client">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-[15px] font-bold">Agreed with the client</h3>
          <p className="text-[12.5px] text-ink-500 mt-0.5">
            From the signed scope{d.version_no && d.version_no > 1 ? `, as changed (version ${d.version_no})` : ''}. Read-only: changes go through a change request. Use Add tasks below to turn it into work.
          </p>
        </div>
      </div>

      {empty ? (
        <p className="mt-4 text-[13px] text-ink-500">Nothing was written for this deliverable in the contract beyond its name.</p>
      ) : (
        <div className="mt-4 grid gap-x-8 gap-y-4 md:grid-cols-2">
          {d.description && (
            <div>
              <p className="text-[12px] font-semibold text-ink-500 mb-1">Key activities</p>
              {activities.length > 1
                ? <ul className="space-y-0.5 text-[13.5px] text-ink-900">{activities.map((a, i) => <li key={i}>• {a}</li>)}</ul>
                : <p className="text-[13.5px] text-ink-900 whitespace-pre-line">{d.description}</p>}
            </div>
          )}
          {provides.length > 0 && (
            <div>
              <p className="text-[12px] font-semibold text-ink-500 mb-1">Client provides</p>
              <ul className="space-y-1">
                {provides.map((p, i) => {
                  const dep = deps.find((x) => x.name.trim().toLowerCase() === p.trim().toLowerCase());
                  const st = depState(dep?.status);
                  return (
                    <li key={i} className="flex items-start justify-between gap-3 text-[13.5px] text-ink-900">
                      <span>{cap(p)}</span>
                      {st && <span className={`shrink-0 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold ${st.cls}`}><st.Icon className="w-3 h-3" />{st.text}</span>}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {handover.length > 0 && (
            <div>
              <p className="text-[12px] font-semibold text-ink-500 mb-1">Client receives</p>
              <ul className="space-y-0.5 text-[13.5px] text-ink-900">{handover.map((h, i) => <li key={i}>• {h}</li>)}</ul>
            </div>
          )}
          <div>
            <p className="text-[12px] font-semibold text-ink-500 mb-1">Timing</p>
            <p className="text-[13.5px] text-ink-900">{facts.join(' · ')}</p>
          </div>
          {d.assigned_team && (
            <div>
              <p className="text-[12px] font-semibold text-ink-500 mb-1">Team</p>
              <p className="text-[13.5px] text-ink-900">{d.assigned_team}</p>
            </div>
          )}
          {preds.length > 0 && (
            <div>
              <p className="text-[12px] font-semibold text-ink-500 mb-1">Starts after</p>
              <ul className="space-y-1">
                {preds.map((p) => (
                  <li key={p.id} className="flex items-start justify-between gap-3 text-[13.5px] text-ink-900">
                    <span className="inline-flex items-start gap-1.5"><Link2 className="w-3.5 h-3.5 mt-1 text-ink-400" />{p.deliverable_number} · {p.name}</span>
                    <span className="shrink-0 rounded-full bg-ink-100 px-2 py-0.5 text-[11px] font-semibold text-ink-700">{['Completed', 'Ready for Download'].includes(p.status) ? 'Approved' : p.status}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

interface Row {
  key: string; on: boolean; fromScope: boolean; title: string; assignedTo: string; brief: string;
  start: string; due: string; priority: string; estimate: string; research: string;
}

/**
 * The one way to add tasks to a deliverable. When the deliverable came from a contract, its agreed key
 * activities are listed ready to keep or untick; your own tasks go on extra lines. Every line has the same
 * details as a single task: person, brief, dates, priority, estimate and research time.
 */
export function AddTasksModal({ d, clientName, employees, onClose, onDone }: {
  d: AgreedDeliverable; clientName: string; employees: AssignTarget[]; onClose: () => void; onDone: () => Promise<void> | void;
}) {
  const today = todayIST();
  const start0 = d.start_date && d.start_date > today ? d.start_date : today;
  const due0 = [d.first_draft_due, d.due_date].find((x) => x && x >= start0) ?? start0;
  const context = `Part of ${d.deliverable_number} · ${d.name}${clientName ? ` for ${clientName}` : ''}.`
    + (d.description ? `\nAgreed key activities: ${d.description}` : '')
    + (d.first_draft_due ? `\nFirst draft to the client by ${fmtDate(d.first_draft_due)}.` : '');
  const blankRow = (i: number, title = '', fromScope = false): Row => ({
    key: `${fromScope ? 's' : 'n'}${i}-${Date.now()}`, on: true, fromScope, title, assignedTo: '',
    brief: fromScope ? `${title}\n\n${context}` : '', start: start0, due: due0, priority: 'medium',
    estimate: '', research: '30',
  });
  const activities = splitActivities(d.description);
  const [rows, setRows] = useState<Row[]>(() => (activities.length ? activities.map((a, i) => blankRow(i, a, true)) : [blankRow(0)]));
  // one id per line for this opening, so a retry after a slow network can't create the same task twice
  const requestIds = useMemo(() => new Map<string, string>(), []);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const set = (key: string, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const chosen = rows.filter((r) => r.on);
  const noPeople = employees.length === 0;

  async function create() {
    const errs: Record<string, string> = {};
    for (const r of chosen) {
      const est = r.estimate.trim() === '' ? null : Number(r.estimate);
      const res = Number(r.research);
      if (r.title.trim().length < 2) errs[r.key] = 'Give the task a name.';
      else if (!r.assignedTo) errs[r.key] = 'Choose who does it.';
      else if (!r.brief.trim()) errs[r.key] = 'Write a brief: say what they have to produce.';
      else if (!r.start || !r.due || r.due < r.start) errs[r.key] = 'The due date can’t be before the start date.';
      else if (est != null && !(est >= 0.25 && est <= 999)) errs[r.key] = 'Estimated effort must be 0.25 to 999 hours.';
      else if (!(res >= 5 && res <= 480)) errs[r.key] = 'Research time must be 5 to 480 minutes.';
    }
    setErrors(errs);
    if (Object.keys(errs).length || !chosen.length) return;
    setBusy(true);
    let made = 0;
    try {
      for (const r of chosen) {
        if (!requestIds.has(r.key)) requestIds.set(r.key, crypto.randomUUID());
        const fd = new FormData();
        fd.set('title', r.title.trim()); fd.set('assignedTo', r.assignedTo); fd.set('description', r.brief.trim());
        fd.set('startDate', r.start); fd.set('dueDate', r.due); fd.set('priority', r.priority);
        if (r.estimate.trim()) fd.set('estimateHours', r.estimate.trim());
        fd.set('researchMinutes', r.research);
        await createAssignedTask(fd, { requestId: requestIds.get(r.key)!, deliverableId: d.id });
        made += 1;
        setRows((rs) => rs.map((x) => (x.key === r.key ? { ...x, on: false } : x)));
      }
      notify(`${made} task${made === 1 ? '' : 's'} created and assigned.`, 'success');
      await onDone();
    } catch (e) {
      notify(`${made ? `${made} created. ` : ''}${e instanceof Error ? e.message : 'Could not create the tasks.'}`, 'error', 7000);
      if (made) await onDone();
    } finally { setBusy(false); }
  }

  return (
    <Modal title="Add tasks" onClose={onClose} closeDisabled={busy} wide>
      <div className="rounded-2xl border border-ink-100 bg-ink-50/70 px-4 py-3 mb-4">
        <p className="text-xs font-semibold text-ink-700">Part of</p>
        <p className="text-[13px] text-ink-900 mt-0.5">{clientName ? `${clientName} · ` : ''}{d.deliverable_number} · {d.name}</p>
      </div>
      <p className="text-[13px] text-ink-600 mb-4">
        {activities.length
          ? <>The agreed key activities are listed as tasks. Keep or untick each one, fill in who does it, and add your own tasks below.</>
          : <>Fill in the task. Use “Add another task” to give out several at once.</>}
      </p>
      {noPeople && (
        <div className="mb-4 rounded-2xl border border-amber-200 bg-amber-50/90 p-4 text-xs">
          <p className="font-bold text-amber-950 text-sm">No employees available for assignment</p>
          <p className="text-amber-900 leading-relaxed mt-1">There are currently no active employees you can assign to. Add active employees under <span className="font-semibold">Employees / HR</span>, or check the reporting lines and assignment rules in <span className="font-semibold">Settings</span>.</p>
        </div>
      )}
      <ul className="space-y-4">
        {rows.map((r, i) => (
          <li key={r.key} className={`rounded-2xl border p-4 ${r.on ? 'border-ink-200' : 'border-ink-100 opacity-60'}`}>
            <div className="flex items-center gap-2.5 mb-3">
              <input type="checkbox" className="h-4 w-4" checked={r.on} aria-label={`Create “${r.title || 'this task'}”`} onChange={(e) => set(r.key, { on: e.target.checked })} />
              <span className="text-[13px] font-semibold text-ink-700">Task {i + 1}</span>
              {r.fromScope && <span className="rounded-full bg-brand-50 px-2 py-0.5 text-[11px] font-semibold text-brand-700">From the agreed scope</span>}
              {!r.on && <span className="text-[12px] text-ink-500">Won’t be created</span>}
              {rows.length > 1 && (
                <button type="button" className="btn-ghost btn-sm ml-auto" aria-label="Remove this task" onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}><Trash2 className="w-4 h-4" /></button>
              )}
            </div>
            {r.on && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <label className="md:col-span-2">
                  <span className="label">Task</span>
                  <input className="input" value={r.title} maxLength={200} placeholder="e.g. Design homepage hero banner" disabled={noPeople} onChange={(e) => set(r.key, { title: e.target.value })} />
                </label>
                <label className="md:col-span-2">
                  <span className="label">Brief</span>
                  <textarea className="input min-h-20" value={r.brief} placeholder="What has to be produced, and anything they need to know to start…" disabled={noPeople} onChange={(e) => set(r.key, { brief: e.target.value })} />
                  <span className="block text-xs text-ink-400 mt-1.5">Required. Nobody should get a one-word task.</span>
                </label>
                <label>
                  <span className="label">Assign To</span>
                  <select className="input" value={r.assignedTo} disabled={noPeople} onChange={(e) => set(r.key, { assignedTo: e.target.value })}>
                    <option value="" disabled>Select employee</option>
                    {employees.map((p) => <option key={p.id} value={p.id}>{p.name}{p.designation ? ` · ${p.designation}` : ''}</option>)}
                  </select>
                </label>
                <label>
                  <span className="label">Priority</span>
                  <select className="input" value={r.priority} disabled={noPeople} onChange={(e) => set(r.key, { priority: e.target.value })}>
                    <option value="low">low</option><option value="medium">medium</option><option value="high">high</option><option value="urgent">urgent</option>
                  </select>
                </label>
                <label>
                  <span className="label">Start Date</span>
                  <input type="date" className="input" value={r.start} disabled={noPeople} onChange={(e) => set(r.key, { start: e.target.value, due: r.due < e.target.value ? e.target.value : r.due })} />
                </label>
                <label>
                  <span className="label">Due Date</span>
                  <input type="date" className="input" value={r.due} min={r.start} disabled={noPeople} onChange={(e) => set(r.key, { due: e.target.value })} />
                  {r.fromScope && d.first_draft_due && <span className="block text-xs text-ink-400 mt-1.5">The first draft is due to the client on {fmtDate(d.first_draft_due)}.</span>}
                </label>
                <label>
                  <span className="label">Estimated effort <span className="font-normal text-ink-400">optional · hours</span></span>
                  <input type="number" min={0.25} max={999} step={0.25} className="input" value={r.estimate} placeholder="e.g. 4" disabled={noPeople} onChange={(e) => set(r.key, { estimate: e.target.value })} />
                  <span className="block text-xs text-ink-400 mt-1.5">Compared with the time the assignee tracks.</span>
                </label>
                <label>
                  <span className="label">Research time <span className="font-normal text-ink-400">minutes · before the work starts</span></span>
                  <input type="number" min={5} max={480} step={5} className="input" value={r.research} disabled={noPeople} onChange={(e) => set(r.key, { research: e.target.value })} />
                  <span className="block text-xs text-ink-400 mt-1.5">On top of the effort. They share links, findings and a plan before working.</span>
                </label>
              </div>
            )}
            {errors[r.key] && <p className="mt-2 text-[12.5px] text-rose-700">{errors[r.key]}</p>}
          </li>
        ))}
      </ul>
      <button type="button" className="mt-3 inline-flex items-center gap-1.5 text-[13px] font-semibold text-brand-700 hover:underline disabled:opacity-50"
        disabled={noPeople} onClick={() => setRows((rs) => [...rs, blankRow(rs.length)])}>
        <Plus className="w-4 h-4" />Add another task
      </button>
      <div className="mt-5 flex items-center justify-end gap-2">
        <button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" className="btn-primary disabled:opacity-50 disabled:cursor-not-allowed" onClick={() => void create()} disabled={busy || !chosen.length || noPeople}>
          {busy ? 'Assigning…' : chosen.length === 1 ? 'Assign' : `Assign ${chosen.length} tasks`}
        </button>
      </div>
    </Modal>
  );
}
