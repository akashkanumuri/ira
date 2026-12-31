import { useMemo, useState } from 'react';
import { CheckCircle2, Clock3, FileCheck2, Link2, ListPlus, Plus, Trash2, Undo2 } from 'lucide-react';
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

export function AgreedScopePanel({ d, deps, preds, onCreateTasks }: {
  d: AgreedDeliverable; deps: AgreedDep[]; preds: AgreedPred[]; onCreateTasks: () => void;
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
            From the signed scope{d.version_no && d.version_no > 1 ? `, as changed (version ${d.version_no})` : ''}. Read-only: changes go through a change request.
          </p>
        </div>
        {activities.length > 0 && (
          <button type="button" className="btn-secondary btn-sm" onClick={onCreateTasks}><ListPlus className="w-4 h-4" />Create tasks from the scope</button>
        )}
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

interface Row { key: string; on: boolean; title: string; assignedTo: string; due: string; brief: string }

/** Turn the agreed key activities into tasks: tick, name, person, due date and brief for each. */
export function ScopeTasksModal({ d, clientName, employees, onClose, onDone }: {
  d: AgreedDeliverable; clientName: string; employees: AssignTarget[]; onClose: () => void; onDone: () => Promise<void> | void;
}) {
  const today = todayIST();
  const start = d.start_date && d.start_date > today ? d.start_date : today;
  const defaultDue = [d.first_draft_due, d.due_date].find((x) => x && x >= start) ?? start;
  const briefFor = (activity: string) =>
    `${activity}\n\nPart of ${d.deliverable_number} · ${d.name}${clientName ? ` for ${clientName}` : ''}.`
    + (d.description ? `\nAgreed key activities: ${d.description}` : '')
    + (d.first_draft_due ? `\nFirst draft to the client by ${fmtDate(d.first_draft_due)}.` : '');
  const [rows, setRows] = useState<Row[]>(() => splitActivities(d.description).map((a, i) => ({
    key: `r${i}`, on: true, title: a, assignedTo: '', due: defaultDue, brief: briefFor(a),
  })));
  // one id per row for this opening, so a retry after a slow network can't create the same task twice
  const requestIds = useMemo(() => new Map<string, string>(), []);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const set = (key: string, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const chosen = rows.filter((r) => r.on);

  async function create() {
    const errs: Record<string, string> = {};
    for (const r of chosen) {
      if (r.title.trim().length < 2) errs[r.key] = 'Give the task a name.';
      else if (!r.assignedTo) errs[r.key] = 'Choose who does it.';
      else if (!r.brief.trim()) errs[r.key] = 'Write a brief.';
      else if (!r.due || r.due < start) errs[r.key] = `Due date can't be before ${fmtDate(start)}.`;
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
        fd.set('startDate', start); fd.set('dueDate', r.due); fd.set('priority', 'medium');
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
    <Modal title="Create tasks from the scope" onClose={onClose} closeDisabled={busy} wide>
      <p className="text-[13px] text-ink-600 mb-4">
        One task per agreed key activity of <b>{d.name}</b>. Untick what you don't need, rename, and pick who does each.
        Each brief starts with what the client was promised: edit it freely.
      </p>
      <ul className="space-y-3">
        {rows.map((r) => (
          <li key={r.key} className={`rounded-2xl border p-3.5 ${r.on ? 'border-ink-200' : 'border-ink-100 opacity-60'}`}>
            <div className="flex flex-wrap items-center gap-2.5">
              <input type="checkbox" className="h-4 w-4" checked={r.on} aria-label={`Create “${r.title}”`} onChange={(e) => set(r.key, { on: e.target.checked })} />
              <input className="input flex-1 min-w-[200px]" value={r.title} maxLength={200} aria-label="Task name" onChange={(e) => set(r.key, { title: e.target.value })} />
              <select className="input w-[190px]" value={r.assignedTo} aria-label="Who does it" onChange={(e) => set(r.key, { assignedTo: e.target.value })}>
                <option value="">Who does it…</option>
                {employees.map((p) => <option key={p.id} value={p.id}>{p.name}{p.designation ? ` · ${p.designation}` : ''}</option>)}
              </select>
              <input type="date" className="input w-[160px]" value={r.due} min={start} aria-label="Due date" onChange={(e) => set(r.key, { due: e.target.value })} />
              <button type="button" className="btn-ghost btn-sm" aria-label="Remove" onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}><Trash2 className="w-4 h-4" /></button>
            </div>
            {r.on && (
              <label className="block mt-2.5">
                <span className="label">Brief</span>
                <textarea className="input min-h-[84px]" value={r.brief} onChange={(e) => set(r.key, { brief: e.target.value })} />
              </label>
            )}
            {errors[r.key] && <p className="mt-1.5 text-[12.5px] text-rose-700">{errors[r.key]}</p>}
          </li>
        ))}
      </ul>
      <button type="button" className="mt-3 inline-flex items-center gap-1.5 text-[13px] font-semibold text-brand-700 hover:underline"
        onClick={() => setRows((rs) => [...rs, { key: `n${Date.now()}`, on: true, title: '', assignedTo: '', due: defaultDue, brief: briefFor('') }])}>
        <Plus className="w-4 h-4" />Add another task
      </button>
      <div className="mt-5 flex items-center justify-end gap-2">
        <button type="button" className="btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" className="btn-primary" onClick={() => void create()} disabled={busy || !chosen.length}>
          {busy ? 'Creating…' : `Create ${chosen.length} task${chosen.length === 1 ? '' : 's'}`}
        </button>
      </div>
    </Modal>
  );
}
