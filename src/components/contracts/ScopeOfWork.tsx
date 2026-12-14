import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle, ArrowDown, ArrowUp, BookmarkPlus, ChevronDown, ChevronRight, Copy, FolderPlus, Link2, ListChecks,
  Lock, PackageOpen, Plus, Save, Trash2, X,
} from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { Button, Card, CardHead, Field, Input, Select, Textarea, cx, useToast } from '../client/ClientUI';
import { errorMessage, rpc, type ContractRow, type DeliverableRow, type ScopeRow } from '../../lib/sigma';

/**
 * Scope of work on a contract, in the agency work-tracker format.
 *
 * Each row is one deliverable (Draft, attached to the contract) with its section, week window, first-draft week,
 * key team, what the client provides and which rows it builds on. Sending freezes a copy into the contract version
 * (what the client sees and signs). Signing turns weeks into dates and the client's items into their to-do list.
 */

const db = supabase as any;

/* ---------------- rows being edited ---------------- */

export interface EditRow {
  id?: string;
  /** Stable key: the deliverable id, or a temporary key for a new row. Links use these keys. */
  key: string;
  section: string;
  task: string;
  scope: string;
  handover: string;
  quantity: string;
  unit: string;
  timeline: string;
  drafts: string;
  week_from: string;
  week_to: string;
  first_draft_week: string;
  team: string;
  client_provides: string;
  depends_on: string[];
}

const newKey = () => `n${Math.random().toString(36).slice(2, 10)}`;
const lines = (s: string) => s.split(/\n/).map((x) => x.trim()).filter(Boolean);
const num = (s: string) => (s.trim() === '' ? null : Number(s));

export const blankScopeRow = (section = ''): EditRow => ({
  key: newKey(), section, task: '', scope: '', handover: '', quantity: '1', unit: '', timeline: '', drafts: '3',
  week_from: '', week_to: '', first_draft_week: '', team: '', client_provides: '', depends_on: [],
});
const blank = blankScopeRow;

export const scopeRowFrom = (d: DeliverableRow): EditRow => ({
  id: d.id, key: d.id, section: d.category ?? '', task: d.name, scope: d.description ?? '', handover: (d.handover ?? []).join('\n'),
  quantity: String(d.quantity ?? 1), unit: d.unit ?? '', timeline: d.timeline ?? '', drafts: String(d.included_drafts ?? 3),
  week_from: d.week_from != null ? String(d.week_from) : '', week_to: d.week_to != null ? String(d.week_to) : '',
  first_draft_week: d.first_draft_week != null ? String(d.first_draft_week) : '', team: d.assigned_team ?? '',
  client_provides: (d.client_provides ?? []).join('\n'), depends_on: d.depends_on ?? [],
});

/** The project's Draft deliverables that belong to this contract (or to no contract yet): the scope. */
export function scopeDrafts(deliverables: DeliverableRow[], contractId: string | null) {
  return deliverables
    .filter((d) => d.status === 'Draft' && !(d as { deleted_at?: string | null }).deleted_at && (!d.contract_id || d.contract_id === contractId))
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || String(a.deliverable_number).localeCompare(String(b.deliverable_number)));
}

/** Rows with anything typed in them. */
export const filledScopeRows = (rows: EditRow[]) =>
  rows.filter((r) => r.task.trim() || r.scope.trim() || r.handover.trim() || r.client_provides.trim());

/** Sections in the order they first appear; rows without one are "General". */
function groupRows<T extends { section: string }>(rows: T[]) {
  const order: string[] = [];
  const map = new Map<string, { row: T; index: number }[]>();
  rows.forEach((row, index) => {
    const s = row.section.trim();
    if (!map.has(s)) { map.set(s, []); order.push(s); }
    map.get(s)!.push({ row, index });
  });
  return order.map((section) => ({ section, items: map.get(section)! }));
}

/** Rows in display order (grouped by section), which is also the order they are saved and numbered in. */
const ordered = (rows: EditRow[]) => groupRows(rows).flatMap((g) => g.items.map((x) => x.row));

/** Problems per row (by key), shown on the row itself. */
export function scopeIssues(rows: EditRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of filledScopeRows(rows)) {
    const wf = num(r.week_from), wt = num(r.week_to), fd = num(r.first_draft_week);
    if (r.task.trim().length < 2) out[r.key] = 'Give the deliverable a name.';
    else if (wt != null && wf == null) out[r.key] = 'Choose the start week.';
    else if (wf != null && wt != null && wt < wf) out[r.key] = 'The end week must be on or after the start week.';
    else if (fd != null && wt != null && fd > wt) out[r.key] = 'The first draft must fall inside its weeks.';
    else if (fd != null && wf != null && wt == null && fd > wf) out[r.key] = 'The first draft must fall inside its weeks.';
    else if (r.drafts !== '' && !(Number(r.drafts) >= 1 && Number(r.drafts) <= 20)) out[r.key] = 'Drafts included must be 1 to 20.';
    else if (r.quantity !== '' && !(Number(r.quantity) >= 0)) out[r.key] = 'Quantity can’t be negative.';
  }
  return out;
}

/** A problem with the rows, or null when they can be saved. */
export function scopeProblem(rows: EditRow[]): string | null {
  const filled = ordered(filledScopeRows(rows));
  if (!filled.length) return 'Add at least one deliverable to the scope of work.';
  const issues = scopeIssues(rows);
  const i = filled.findIndex((r) => issues[r.key]);
  return i >= 0 ? `Row ${i + 1}: ${issues[filled[i].key]}` : null;
}

/** As the client will read it. */
export const scopePreview = (rows: EditRow[]): ScopeRow[] => {
  const filled = ordered(filledScopeRows(rows));
  const name = new Map(filled.map((r) => [r.key, r.task.trim()]));
  return filled.map((r) => ({
    no: '', task: r.task.trim(), scope: r.scope.trim(), handover: lines(r.handover),
    quantity: r.quantity === '' ? 1 : Number(r.quantity), unit: r.unit.trim(), timeline: r.timeline.trim(),
    drafts: r.drafts === '' ? 3 : Number(r.drafts), section: r.section.trim() || null,
    week_from: num(r.week_from), week_to: num(r.week_to) ?? num(r.week_from), first_draft_week: num(r.first_draft_week),
    team: r.team.trim() || null, client_provides: lines(r.client_provides),
    depends_on: r.depends_on.map((k) => name.get(k)).filter((x): x is string => !!x),
  }));
};

const payload = (r: EditRow, keys: Set<string>) => ({
  id: r.id ?? null, key: r.key, task: r.task.trim(), scope: r.scope.trim(), handover: lines(r.handover),
  quantity: r.quantity === '' ? 1 : Number(r.quantity), unit: r.unit.trim(), timeline: r.timeline.trim(),
  drafts: r.drafts === '' ? 3 : Number(r.drafts), section: r.section.trim(), team: r.team.trim(),
  week_from: num(r.week_from), week_to: num(r.week_to), first_draft_week: num(r.first_draft_week),
  client_provides: lines(r.client_provides), depends_on: r.depends_on.filter((k) => keys.has(k) && k !== r.key),
});

/** Save the rows onto the contract: rows taken out (never sent or signed) are archived with a clear reason. */
export async function saveScope(contractId: string, rows: EditRow[], existing: DeliverableRow[]) {
  const filled = ordered(filledScopeRows(rows));
  const keep = new Set(filled.map((r) => r.id).filter(Boolean));
  for (const d of existing) {
    if (!keep.has(d.id)) await rpc('staff_archive_deliverable', { p_deliverable_id: d.id, p_reason: 'Removed from the scope of work before sending' });
  }
  const keys = new Set(filled.map((r) => r.key));
  await rpc('staff_scope_save', { p_contract_id: contractId, p_rows: filled.map((r) => payload(r, keys)) });
}

/* ---------------- templates ---------------- */

export interface ScopeTemplate { id: string; name: string; description: string | null; rows: any[] }

export async function loadScopeTemplates(): Promise<ScopeTemplate[]> {
  const { data } = await db.from('scope_templates').select('id, name, description, rows').order('name');
  return Array.isArray(data) ? data : [];
}

/** Template rows → fresh editable rows (new keys, links re-pointed). */
function rowsFromTemplate(t: ScopeTemplate): EditRow[] {
  const keyMap = new Map<string, string>();
  t.rows.forEach((x: any, i: number) => keyMap.set(String(x.key ?? `r${i + 1}`), newKey()));
  const s = (v: unknown) => (v == null ? '' : String(v));
  const arr = (v: unknown) => (Array.isArray(v) ? v.map(String).join('\n') : s(v));
  return t.rows.map((x: any, i: number) => ({
    key: keyMap.get(String(x.key ?? `r${i + 1}`))!, section: s(x.section), task: s(x.task), scope: s(x.scope), handover: arr(x.handover),
    quantity: s(x.quantity ?? 1), unit: s(x.unit), timeline: s(x.timeline), drafts: s(x.drafts ?? 3),
    week_from: s(x.week_from), week_to: s(x.week_to), first_draft_week: s(x.first_draft_week), team: s(x.team),
    client_provides: arr(x.client_provides),
    depends_on: (Array.isArray(x.depends_on) ? x.depends_on : []).map((k: unknown) => keyMap.get(String(k))).filter(Boolean),
  }));
}

async function saveTemplate(name: string, rows: EditRow[]) {
  const filled = ordered(filledScopeRows(rows));
  const keys = new Set(filled.map((r) => r.key));
  const data = filled.map((r) => { const p = payload(r, keys); delete (p as { id?: unknown }).id; return p; });
  await rpc('staff_scope_template_save', { p_id: null, p_name: name.trim(), p_description: null, p_rows: data });
}

/* ---------------- small pieces ---------------- */

const wk = (from?: number | null, to?: number | null) =>
  from == null ? null : to != null && to !== from ? `Week ${from}–${to}` : `Week ${from}`;

/** A row of week cells: the work window filled, the first-draft week marked. */
export function WeekBar({ from, to, draft, weeks, className }: { from?: number | null; to?: number | null; draft?: number | null; weeks: number; className?: string }) {
  if (from == null || weeks < 1) return null;
  const end = to ?? from;
  return (
    <span className={cx('inline-flex items-center gap-[3px]', className)} aria-hidden>
      {Array.from({ length: weeks }, (_, i) => i + 1).map((w) => (
        <span key={w} className={cx('relative h-2 w-3 rounded-[3px]', w >= from && w <= end ? 'bg-primary' : 'bg-ink-100')}>
          {draft === w && <span className="absolute -top-[3px] left-1/2 -translate-x-1/2 h-1.5 w-1.5 rounded-full bg-amber-500 ring-2 ring-surface" />}
        </span>
      ))}
    </span>
  );
}

const weekOptions = (max: number) => Array.from({ length: max }, (_, i) => i + 1);

/* ---------------- read-only table (client contract view, review, sent versions) ---------------- */

export function ScopeTable({ rows, caption, audience = 'staff' }: { rows: ScopeRow[]; caption?: React.ReactNode; audience?: 'staff' | 'client' }) {
  if (!rows.length) return <p className="text-[13px] text-ink-3">No scope of work on this version.</p>;
  const tracker = rows.some((r) => r.week_from != null || (r.client_provides?.length ?? 0) > 0 || r.section);
  const weeks = Math.max(0, ...rows.map((r) => r.week_to ?? r.week_from ?? 0));
  const groups = groupRows(rows.map((r) => ({ ...r, section: r.section ?? '' })));
  const youProvide = audience === 'client' ? 'You provide' : 'Client provides';
  const starts = groups.map((_, gi) => groups.slice(0, gi).reduce((a, x) => a + x.items.length, 0));
  const qtyLine = (r: ScopeRow) => [
    r.quantity != null && Number(r.quantity) !== 1 ? `Qty ${Number(r.quantity)}${r.unit ? ` ${r.unit}` : ''}` : r.unit ? `1 ${r.unit}` : null,
    r.drafts != null ? `${r.drafts} drafts` : null, r.timeline || null,
  ].filter(Boolean).join(' · ');

  return (
    <div className="space-y-5">
      {caption && <p className="text-xs text-ink-3">{caption}</p>}
      {tracker && (
        <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-ink-3">
          <span>{rows.length} deliverables</span>
          {weeks > 0 && <span>{weeks} weeks from the start date</span>}
          {weeks > 0 && <span className="inline-flex items-center gap-1.5"><span className="h-2 w-3 rounded-[3px] bg-primary" />Work window</span>}
          {weeks > 0 && <span className="inline-flex items-center gap-1.5"><span className="h-1.5 w-1.5 rounded-full bg-amber-500" />First draft</span>}
        </p>
      )}
      {groups.map((g, gi) => (
        <section key={g.section || '_'}>
          {tracker && g.section && <h4 className="text-[12px] font-bold uppercase tracking-wide text-ink-500 mb-2">{g.section}</h4>}
          {/* phones: one card per row */}
          <ol className="sm:hidden space-y-2.5">
            {g.items.map(({ row: r }, ii) => { const n = starts[gi] + ii + 1; return (
              <li key={n} className="rounded-2xl border border-ink-100 p-3.5">
                <p className="text-[11px] font-bold text-ink-3">{n}{r.no ? ` · ${r.no}` : ''}{wk(r.week_from, r.week_to) ? ` · ${wk(r.week_from, r.week_to)}` : ''}</p>
                <p className="font-bold text-[14px] text-ink-900 mt-0.5">{r.task}</p>
                {r.scope && <p className="text-[13px] text-ink-2 mt-1 whitespace-pre-line">{r.scope}</p>}
                {r.first_draft_week != null && <p className="text-[12.5px] mt-2"><span className="font-semibold text-ink-700">First draft: </span>end of week {r.first_draft_week}</p>}
                {(r.handover?.length ?? 0) > 0 && <p className="text-[12.5px] mt-1"><span className="font-semibold text-ink-700">You receive: </span>{r.handover.join(', ')}</p>}
                {(r.client_provides?.length ?? 0) > 0 && <p className="text-[12.5px] mt-1"><span className="font-semibold text-ink-700">{youProvide}: </span>{r.client_provides!.join(', ')}</p>}
                {(r.depends_on?.length ?? 0) > 0 && <p className="text-[12.5px] mt-1 text-ink-3">Builds on {r.depends_on!.join(', ')}</p>}
                {qtyLine(r) && <p className="text-[12px] text-ink-3 mt-1.5">{qtyLine(r)}</p>}
              </li>
            ); })}
          </ol>
          <div className="hidden sm:block overflow-x-auto rounded-2xl border border-ink-100">
            <table className="w-full text-[13px]">
              <thead className="bg-ink-50 text-left text-[12px] text-ink-600">
                <tr>
                  <th className="px-3 py-2.5 font-semibold w-10">#</th>
                  <th className="px-3 py-2.5 font-semibold min-w-[220px]">Deliverable &amp; key activities</th>
                  {tracker ? (
                    <>
                      <th className="px-3 py-2.5 font-semibold whitespace-nowrap">Weeks</th>
                      <th className="px-3 py-2.5 font-semibold whitespace-nowrap">First draft</th>
                      <th className="px-3 py-2.5 font-semibold min-w-[180px]">{youProvide}</th>
                      {audience === 'staff' && <th className="px-3 py-2.5 font-semibold min-w-[150px]">Key team &amp; builds on</th>}
                    </>
                  ) : (
                    <>
                      <th className="px-3 py-2.5 font-semibold">Deliverables</th>
                      <th className="px-3 py-2.5 font-semibold whitespace-nowrap">Qty · Timeline · Drafts</th>
                    </>
                  )}
                </tr>
              </thead>
              <tbody>
                {g.items.map(({ row: r }, ii) => { const n = starts[gi] + ii + 1; return (
                  <tr key={n} className="border-t border-ink-100 align-top">
                    <td className="px-3 py-3 tabular-nums text-ink-3">{n}</td>
                    <td className="px-3 py-3">
                      <p className="font-semibold text-ink-900">{r.task}</p>
                      {r.scope && <p className="text-ink-2 whitespace-pre-line mt-0.5">{r.scope}</p>}
                      {tracker && (r.handover?.length ?? 0) > 0 && <p className="text-[12px] text-ink-600 mt-1"><span className="font-semibold">You receive:</span> {r.handover.join(', ')}</p>}
                      {tracker && qtyLine(r) && <p className="text-[12px] text-ink-3 mt-1">{qtyLine(r)}</p>}
                    </td>
                    {tracker ? (
                      <>
                        <td className="px-3 py-3 whitespace-nowrap">
                          {r.week_from != null ? (<><p className="font-medium text-ink-800">{wk(r.week_from, r.week_to)}</p><WeekBar className="mt-1.5" from={r.week_from} to={r.week_to} draft={r.first_draft_week} weeks={weeks} /></>) : <span className="text-ink-3">{r.timeline || '—'}</span>}
                        </td>
                        <td className="px-3 py-3 whitespace-nowrap text-ink-700">{r.first_draft_week != null ? `End of week ${r.first_draft_week}` : '—'}</td>
                        <td className="px-3 py-3">{(r.client_provides?.length ?? 0) ? <ul className="space-y-0.5 text-ink-700">{r.client_provides!.map((h, j) => <li key={j}>• {h}</li>)}</ul> : <span className="text-ink-3">—</span>}</td>
                        {audience === 'staff' && (
                          <td className="px-3 py-3 text-ink-700">
                            {r.team && <p>{r.team}</p>}
                            {(r.depends_on?.length ?? 0) > 0 && <p className="text-[12px] text-ink-3 mt-1 flex items-start gap-1"><Link2 className="w-3 h-3 mt-0.5 shrink-0" />{r.depends_on!.join(', ')}</p>}
                            {!r.team && !(r.depends_on?.length) && <span className="text-ink-3">—</span>}
                          </td>
                        )}
                      </>
                    ) : (
                      <>
                        <td className="px-3 py-3">{r.handover?.length ? <ul className="space-y-0.5">{r.handover.map((h, j) => <li key={j}>• {h}</li>)}</ul> : '—'}</td>
                        <td className="px-3 py-3 text-ink-2 whitespace-nowrap">{[r.quantity == null ? '' : `${Number(r.quantity)}${r.unit ? ` ${r.unit}` : ''}`, r.timeline, r.drafts != null ? `${r.drafts} drafts` : null].filter(Boolean).join(' · ') || '—'}</td>
                      </>
                    )}
                  </tr>
                ); })}
              </tbody>
            </table>
          </div>
        </section>
      ))}
    </div>
  );
}

/* ---------------- the editor ---------------- */

export function ScopeEditor({ rows, onChange }: { rows: EditRow[]; onChange: (rows: EditRow[]) => void }) {
  const toast = useToast();
  const [open, setOpen] = useState<string | null>(null);
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const [templates, setTemplates] = useState<ScopeTemplate[]>([]);
  const [tplName, setTplName] = useState<string | null>(null);
  const [savingTpl, setSavingTpl] = useState(false);
  const [newSection, setNewSection] = useState<string | null>(null);

  useEffect(() => { void loadScopeTemplates().then(setTemplates); }, []);

  const issues = useMemo(() => scopeIssues(rows), [rows]);
  const groups = useMemo(() => groupRows(rows), [rows]);
  const sections = groups.map((g) => g.section).filter(Boolean);
  const filled = filledScopeRows(rows);
  const weeks = Math.max(0, ...rows.map((r) => num(r.week_to) ?? num(r.week_from) ?? 0));
  const weekMax = Math.max(12, weeks + 4);
  const clientItems = filled.reduce((s, r) => s + lines(r.client_provides).length, 0);
  const number = new Map(ordered(rows).map((r, i) => [r.key, i + 1]));

  const set = (key: string, patch: Partial<EditRow>) => onChange(rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const remove = (key: string) => {
    const left = rows.filter((r) => r.key !== key).map((r) => ({ ...r, depends_on: r.depends_on.filter((k) => k !== key) }));
    onChange(left.length ? left : [blank()]);
  };
  const duplicate = (key: string) => {
    const i = rows.findIndex((r) => r.key === key);
    const copy = { ...rows[i], id: undefined, key: newKey(), task: `${rows[i].task} (copy)` };
    const n = [...rows]; n.splice(i + 1, 0, copy); onChange(n); setOpen(copy.key);
  };
  /** Move a row up/down within its section. */
  const move = (key: string, by: -1 | 1) => {
    const flat = ordered(rows);
    const i = flat.findIndex((r) => r.key === key);
    const j = i + by;
    if (j < 0 || j >= flat.length || flat[j].section.trim() !== flat[i].section.trim()) return;
    [flat[i], flat[j]] = [flat[j], flat[i]];
    onChange(flat);
  };
  const moveSection = (gi: number, by: -1 | 1) => {
    const gs = groupRows(rows);
    const j = gi + by;
    if (j < 0 || j >= gs.length) return;
    [gs[gi], gs[j]] = [gs[j], gs[gi]];
    onChange(gs.flatMap((g) => g.items.map((x) => x.row)));
  };
  const renameSection = (from: string, to: string) => onChange(rows.map((r) => (r.section.trim() === from ? { ...r, section: to } : r)));
  const addTo = (section: string) => {
    const flat = ordered(rows);
    const lastIdx = flat.map((r) => r.section.trim()).lastIndexOf(section);
    const row = blank(section);
    // fill an empty single blank row instead of adding a second one
    if (flat.length === 1 && !filledScopeRows(flat).length) { onChange([{ ...flat[0], section }]); setOpen(flat[0].key); return; }
    const n = [...flat]; n.splice(lastIdx >= 0 ? lastIdx + 1 : n.length, 0, row); onChange(n); setOpen(row.key);
  };

  const loadTemplate = (id: string) => {
    const t = templates.find((x) => x.id === id);
    if (!t) return;
    if (filled.length && !window.confirm(`Replace the current scope (${filled.length} row${filled.length === 1 ? '' : 's'}) with “${t.name}” (${t.rows.length} rows)?`)) return;
    // keep the ids of existing rows so they are updated, not duplicated
    const fresh = rowsFromTemplate(t);
    const reuse = rows.filter((r) => r.id);
    onChange(fresh.map((r, i) => (reuse[i] ? { ...r, id: reuse[i].id } : r)));
    setOpen(null); setFolded(new Set());
    toast(`Loaded “${t.name}”. Adjust anything for this client, then continue.`);
  };

  async function storeTemplate() {
    if (!tplName || tplName.trim().length < 2) { toast('Give the template a name.', 'err'); return; }
    if (!filled.length) { toast('Add some rows first.', 'err'); return; }
    setSavingTpl(true);
    try { await saveTemplate(tplName, rows); toast('Template saved. It’s available on every new contract.'); setTplName(null); setTemplates(await loadScopeTemplates()); }
    catch (e) { toast(errorMessage(e), 'err'); } finally { setSavingTpl(false); }
  }

  return (
    <div className="space-y-4">
      {/* toolbar */}
      <div className="flex flex-wrap items-center gap-2 rounded-2xl bg-ink-50 p-2.5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1.5 text-[12.5px] text-ink-600 mr-auto">
          <span><b className="text-ink-900">{filled.length}</b> deliverable{filled.length === 1 ? '' : 's'}</span>
          {sections.length > 0 && <span><b className="text-ink-900">{sections.length}</b> section{sections.length === 1 ? '' : 's'}</span>}
          {weeks > 0 && <span><b className="text-ink-900">{weeks}</b> week{weeks === 1 ? '' : 's'}</span>}
          {clientItems > 0 && <span><b className="text-ink-900">{clientItems}</b> client item{clientItems === 1 ? '' : 's'}</span>}
        </div>
        <Select aria-label="Load a template" className="!w-auto !h-9 text-[13px] min-w-[190px]" value="" onChange={(e) => e.target.value && loadTemplate(e.target.value)}>
          <option value="">Load a template…</option>
          {templates.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.rows.length})</option>)}
        </Select>
        <Button size="sm" icon={BookmarkPlus} disabled={!filled.length} onClick={() => setTplName(tplName == null ? '' : null)}>Save as template</Button>
      </div>
      {tplName != null && (
        <div className="flex flex-wrap items-end gap-2 rounded-2xl border border-ink-100 p-3">
          <Field label="Template name" className="flex-1 min-w-[200px]"><Input autoFocus value={tplName} maxLength={120} placeholder="e.g. Social media retainer — 3 months" onChange={(e) => setTplName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void storeTemplate()} /></Field>
          <Button variant="primary" icon={Save} loading={savingTpl} onClick={() => void storeTemplate()}>Save template</Button>
          <Button variant="ghost" onClick={() => setTplName(null)}>Cancel</Button>
        </div>
      )}

      {/* sections */}
      {groups.map((g, gi) => {
        const isFolded = folded.has(g.section);
        const spanFrom = Math.min(...g.items.map((x) => num(x.row.week_from) ?? Infinity));
        const spanTo = Math.max(...g.items.map((x) => num(x.row.week_to) ?? num(x.row.week_from) ?? -Infinity));
        return (
          <section key={g.section || '_general'} className="rounded-2xl border border-ink-100 overflow-hidden">
            <header className="flex items-center gap-2 bg-ink-50/70 px-3 py-2 border-b border-ink-100">
              <button type="button" className="icon-btn !w-7 !h-7" aria-label={isFolded ? 'Expand section' : 'Collapse section'}
                onClick={() => setFolded((f) => { const n = new Set(f); if (n.has(g.section)) n.delete(g.section); else n.add(g.section); return n; })}>
                {isFolded ? <ChevronRight className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
              </button>
              <input
                aria-label="Section name"
                className="flex-1 min-w-0 bg-transparent font-bold text-[13.5px] text-ink-900 rounded-lg px-1.5 py-1 hover:bg-surface focus:bg-surface focus:outline-none focus:ring-2 focus:ring-primary/20"
                defaultValue={g.section}
                key={g.section}
                placeholder="General (name this section)"
                maxLength={80}
                onBlur={(e) => { const v = e.target.value.trim(); if (v !== g.section) renameSection(g.section, v); }}
                onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
              />
              <span className="hidden sm:inline text-[12px] text-ink-500 whitespace-nowrap">
                {g.items.length} item{g.items.length === 1 ? '' : 's'}{Number.isFinite(spanFrom) ? ` · ${wk(spanFrom, spanTo)}` : ''}
              </span>
              <button type="button" className="icon-btn !w-7 !h-7" aria-label="Move section up" disabled={gi === 0} onClick={() => moveSection(gi, -1)}><ArrowUp className="w-3.5 h-3.5" /></button>
              <button type="button" className="icon-btn !w-7 !h-7" aria-label="Move section down" disabled={gi === groups.length - 1} onClick={() => moveSection(gi, 1)}><ArrowDown className="w-3.5 h-3.5" /></button>
            </header>

            {!isFolded && (
              <ul className="divide-y divide-ink-100">
                {g.items.map(({ row: r }, ri) => {
                  const isOpen = open === r.key;
                  const err = issues[r.key];
                  const wf = num(r.week_from), wt = num(r.week_to) ?? wf, fd = num(r.first_draft_week);
                  const items = lines(r.client_provides).length;
                  return (
                    <li key={r.key} className={cx(err && 'bg-rose-50/40', isOpen && 'bg-primary/[0.03]')}>
                      {/* collapsed line */}
                      <div className="flex items-center gap-3 px-3 py-2.5">
                        <button type="button" onClick={() => setOpen(isOpen ? null : r.key)} aria-expanded={isOpen}
                          className="flex-1 min-w-0 grid grid-cols-[28px_minmax(0,1fr)] md:grid-cols-[28px_minmax(0,1fr)_170px_90px_120px] items-center gap-3 text-left">
                          <span className="text-[12px] font-bold text-ink-400 tabular-nums">{number.get(r.key)}</span>
                          <span className="min-w-0">
                            <span className={cx('block truncate text-[13.5px] font-semibold', r.task.trim() ? 'text-ink-900' : 'text-ink-400 italic')}>{r.task.trim() || 'New deliverable'}</span>
                            {err ? <span className="flex items-center gap-1 text-[12px] text-err"><AlertCircle className="w-3 h-3 shrink-0" />{err}</span>
                              : r.scope.trim() && <span className="block truncate text-[12px] text-ink-500">{r.scope.trim().split('\n')[0]}</span>}
                          </span>
                          <span className="hidden md:flex flex-col gap-1">
                            {wf != null ? <><span className="text-[12px] font-medium text-ink-700">{wk(wf, wt)}</span><WeekBar from={wf} to={wt} draft={fd} weeks={Math.max(weeks, 1)} /></> : <span className="text-[12px] text-ink-400">No weeks</span>}
                          </span>
                          <span className="hidden md:block text-[12px] text-ink-600">{fd != null ? `Draft · W${fd}` : <span className="text-ink-400">—</span>}</span>
                          <span className="hidden md:flex items-center gap-2 text-[12px] text-ink-500">
                            {r.depends_on.length > 0 && <span className="inline-flex items-center gap-1" title="Builds on"><Link2 className="w-3.5 h-3.5" />{r.depends_on.length}</span>}
                            {items > 0 && <span className="inline-flex items-center gap-1" title="Client provides"><PackageOpen className="w-3.5 h-3.5" />{items}</span>}
                          </span>
                        </button>
                        <span className="flex items-center gap-0.5 shrink-0">
                          <button type="button" className="icon-btn !w-8 !h-8" aria-label="Move up" disabled={ri === 0} onClick={() => move(r.key, -1)}><ArrowUp className="w-3.5 h-3.5" /></button>
                          <button type="button" className="icon-btn !w-8 !h-8" aria-label="Move down" disabled={ri === g.items.length - 1} onClick={() => move(r.key, 1)}><ArrowDown className="w-3.5 h-3.5" /></button>
                          <button type="button" className="icon-btn !w-8 !h-8 text-rose-700" aria-label={`Remove ${r.task || 'row'}`} onClick={() => remove(r.key)}><Trash2 className="w-3.5 h-3.5" /></button>
                        </span>
                      </div>

                      {/* full editor for this row */}
                      {isOpen && (
                        <RowEditor
                          row={r} rows={ordered(rows)} number={number} sections={sections} weekMax={weekMax}
                          onChange={(p) => set(r.key, p)} onDone={() => setOpen(null)} onDuplicate={() => duplicate(r.key)}
                        />
                      )}
                    </li>
                  );
                })}
                <li className="px-3 py-2">
                  <button type="button" className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[12.5px] font-semibold text-primary hover:bg-primary/5" onClick={() => addTo(g.section)}>
                    <Plus className="w-3.5 h-3.5" />Add deliverable{g.section ? ` to ${g.section}` : ''}
                  </button>
                </li>
              </ul>
            )}
          </section>
        );
      })}

      {/* new section */}
      {newSection == null ? (
        <Button icon={FolderPlus} onClick={() => setNewSection('')}>Add section</Button>
      ) : (
        <div className="flex flex-wrap items-end gap-2 rounded-2xl border border-dashed border-ink-200 p-3">
          <Field label="Section name" className="flex-1 min-w-[200px]">
            <Input autoFocus value={newSection} maxLength={80} placeholder="e.g. Packaging"
              onChange={(e) => setNewSection(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && newSection.trim()) { addTo(newSection.trim()); setNewSection(null); } }} />
          </Field>
          <Button variant="primary" icon={Plus} disabled={!newSection.trim() || sections.includes(newSection.trim())} onClick={() => { addTo(newSection.trim()); setNewSection(null); }}>Add</Button>
          <Button variant="ghost" onClick={() => setNewSection(null)}>Cancel</Button>
          {sections.includes(newSection.trim()) && <p className="w-full text-[12px] text-warn">That section already exists. Use “Add deliverable” inside it.</p>}
        </div>
      )}
    </div>
  );
}

function RowEditor({ row: r, rows, number, sections, weekMax, onChange, onDone, onDuplicate }: {
  row: EditRow; rows: EditRow[]; number: Map<string, number>; sections: string[]; weekMax: number;
  onChange: (p: Partial<EditRow>) => void; onDone: () => void; onDuplicate: () => void;
}) {
  const [more, setMore] = useState(!!(r.unit.trim() || r.timeline.trim() || (r.quantity && r.quantity !== '1') || (r.drafts && r.drafts !== '3') || r.handover.trim()));
  const wf = num(r.week_from);
  const wt = num(r.week_to);
  const others = rows.filter((x) => x.key !== r.key && x.task.trim() && !r.depends_on.includes(x.key));
  const byKey = new Map(rows.map((x) => [x.key, x]));
  const listId = `sections-${r.key}`;

  return (
    <div className="px-3 pb-4 pt-1 sm:pl-[52px]">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 rounded-2xl border border-ink-100 bg-surface p-4">
        {/* what */}
        <div className="space-y-3">
          <Field label="Deliverable" required><Input autoFocus value={r.task} maxLength={200} placeholder="e.g. Colour Palette" onChange={(e) => onChange({ task: e.target.value })} /></Field>
          <Field label="Key activities" hint="What the work covers. The client sees this.">
            <Textarea rows={3} className="!min-h-[84px]" maxLength={5000} value={r.scope} placeholder="Primary, secondary and accent colour system" onChange={(e) => onChange({ scope: e.target.value })} />
          </Field>
          <Field label="Client provides" hint="One item per line. Each becomes a request to the client when they sign, due when this work starts.">
            <Textarea rows={3} className="!min-h-[84px]" value={r.client_provides} placeholder={'Brand guidelines\nExisting property palette'} onChange={(e) => onChange({ client_provides: e.target.value })} />
          </Field>
        </div>

        {/* when / who */}
        <div className="space-y-3">
          <Field label="Section">
            <Input list={listId} value={r.section} maxLength={80} placeholder="e.g. Visual identity" onChange={(e) => onChange({ section: e.target.value })} />
            <datalist id={listId}>{sections.map((s) => <option key={s} value={s} />)}</datalist>
          </Field>
          <div className="grid grid-cols-3 gap-2">
            <Field label="From week">
              <Select value={r.week_from} onChange={(e) => {
                const v = e.target.value; const f = num(v);
                onChange({ week_from: v, week_to: f != null && (wt == null || wt < f) ? v : r.week_to, first_draft_week: f == null ? '' : r.first_draft_week });
              }}>
                <option value="">—</option>
                {weekOptions(weekMax).map((w) => <option key={w} value={w}>Week {w}</option>)}
              </Select>
            </Field>
            <Field label="To week">
              <Select value={r.week_to || r.week_from} disabled={wf == null} onChange={(e) => onChange({ week_to: e.target.value })}>
                {weekOptions(weekMax).filter((w) => wf == null || w >= wf).map((w) => <option key={w} value={w}>Week {w}</option>)}
              </Select>
            </Field>
            <Field label="First draft">
              <Select value={r.first_draft_week} disabled={wf == null} onChange={(e) => onChange({ first_draft_week: e.target.value })}>
                <option value="">—</option>
                {weekOptions(weekMax).filter((w) => w <= (wt ?? wf ?? 0)).map((w) => <option key={w} value={w}>End of week {w}</option>)}
              </Select>
            </Field>
          </div>
          <p className="-mt-1 text-[11.5px] text-ink-3">Weeks count from the contract start date and become real dates when the client signs.</p>
          <Field label="Key team / dependencies" hint="Who's involved or what must be ready (e.g. Chef + F&B, strategy approval).">
            <Input value={r.team} maxLength={300} placeholder="Brand positioning + visual exploration" onChange={(e) => onChange({ team: e.target.value })} />
          </Field>
          <div>
            <span className="block text-xs font-semibold text-ink-600 mb-1.5">Builds on</span>
            <div className="flex flex-wrap gap-1.5">
              {r.depends_on.map((k) => byKey.get(k) && (
                <span key={k} className="inline-flex items-center gap-1 rounded-full bg-primary/10 text-primary pl-2.5 pr-1 py-1 text-[12px] font-semibold">
                  <Link2 className="w-3 h-3" />{number.get(k)}. {byKey.get(k)!.task.trim() || 'Untitled'}
                  <button type="button" aria-label="Remove link" className="rounded-full p-0.5 hover:bg-primary/15" onClick={() => onChange({ depends_on: r.depends_on.filter((x) => x !== k) })}><X className="w-3 h-3" /></button>
                </span>
              ))}
              {others.length > 0 && (
                <Select aria-label="Add a deliverable this builds on" className="!w-auto !h-8 text-[12.5px] min-w-[170px]" value="" onChange={(e) => e.target.value && onChange({ depends_on: [...r.depends_on, e.target.value] })}>
                  <option value="">+ Add…</option>
                  {others.map((x) => <option key={x.key} value={x.key}>{number.get(x.key)}. {x.task.trim()}</option>)}
                </Select>
              )}
            </div>
            <p className="text-[11.5px] text-ink-3 mt-1.5">SIGMA warns the team if this starts before those are approved.</p>
          </div>
        </div>

        {/* extras */}
        <div className="lg:col-span-2 border-t border-ink-100 pt-3">
          <button type="button" className="inline-flex items-center gap-1 text-[12.5px] font-semibold text-ink-600 hover:text-ink-900" onClick={() => setMore((m) => !m)} aria-expanded={more}>
            {more ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}Quantity, drafts &amp; hand-over items
          </button>
          {more && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-3">
              <Field label="Quantity"><Input type="number" min={0} value={r.quantity} onChange={(e) => onChange({ quantity: e.target.value })} /></Field>
              <Field label="Unit"><Input maxLength={40} value={r.unit} placeholder="pieces" onChange={(e) => onChange({ unit: e.target.value })} /></Field>
              <Field label="Drafts included"><Input type="number" min={1} max={20} value={r.drafts} onChange={(e) => onChange({ drafts: e.target.value })} /></Field>
              <Field label="Timeline note"><Input maxLength={80} value={r.timeline} placeholder="10 working days" onChange={(e) => onChange({ timeline: e.target.value })} /></Field>
              <Field label="What the client receives (one per line)" className="col-span-2 sm:col-span-4">
                <Textarea rows={2} className="!min-h-[64px]" value={r.handover} placeholder={'Master files (AI, PDF)\nColour codes sheet'} onChange={(e) => onChange({ handover: e.target.value })} />
              </Field>
            </div>
          )}
        </div>

        <div className="lg:col-span-2 flex items-center justify-end gap-2">
          <Button size="sm" variant="ghost" icon={Copy} onClick={onDuplicate}>Duplicate</Button>
          <Button size="sm" variant="primary" onClick={onDone}>Done</Button>
        </div>
      </div>
    </div>
  );
}

/* ---------------- the card on the Contract tab ---------------- */

/** Admin: the scope of work for this contract. Editable while the contract is a draft or was declined. */
export function ScopeOfWorkCard({ contract, deliverables, frozen, reload }: {
  contract: ContractRow;
  /** All of the project's deliverables (the Draft ones attached to this contract are the scope). */
  deliverables: DeliverableRow[];
  /** The copy frozen into the current version when it was sent, if any. */
  frozen: ScopeRow[] | null;
  reload: () => Promise<void>;
}) {
  const toast = useToast();
  const editable = contract.status === 'Draft' || contract.status === 'Declined';
  const drafts = useMemo(() => scopeDrafts(deliverables, contract.id), [deliverables, contract.id]);
  const [rows, setRows] = useState<EditRow[]>(() => (drafts.length ? drafts.map(scopeRowFrom) : [blank()]));
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (!dirty) setRows(drafts.length ? drafts.map(scopeRowFrom) : [blank()]); }, [drafts, dirty]);

  async function save() {
    const problem = scopeProblem(rows);
    if (problem) { toast(problem, 'err'); return; }
    setBusy(true);
    try {
      await saveScope(contract.id, rows, drafts);
      toast('Scope of work saved.');
      setDirty(false);
      await reload();
    } catch (e) { toast(errorMessage(e), 'err'); } finally { setBusy(false); }
  }

  if (!editable) {
    return (
      <Card>
        <CardHead title="Scope of work" desc={contract.status === 'Accepted' ? 'Agreed and signed. Changes go through a change request.' : 'Locked while the client reviews the contract.'} />
        <div className="flex items-center gap-2 text-[12.5px] text-ink-3 mb-3"><Lock className="w-3.5 h-3.5" />{contract.status === 'Accepted' ? 'Signed version' : 'Sent version'} · {frozen?.length ?? 0} deliverable{(frozen?.length ?? 0) === 1 ? '' : 's'}</div>
        <ScopeTable rows={frozen ?? []} />
      </Card>
    );
  }

  return (
    <Card>
      <CardHead title="Scope of work" desc="What the client sees and signs. Each row becomes a deliverable, tracked until the client signs off the project." />
      <ScopeEditor rows={rows} onChange={(n) => { setRows(n); setDirty(true); }} />
      <div className="mt-4 flex flex-wrap items-center justify-end gap-3">
        {dirty && <span className="text-[12.5px] text-amber-800 font-semibold">Unsaved changes</span>}
        <Button variant="primary" icon={Save} loading={busy} onClick={() => void save()}>Save scope</Button>
      </div>
      <p className="text-xs text-ink-3 mt-3 flex items-center gap-1.5"><ListChecks className="w-3.5 h-3.5" />The contract can't be sent until the scope has at least one deliverable.</p>
    </Card>
  );
}
