import React, { useState, useMemo, useEffect, useCallback, useRef, useDeferredValue, memo } from 'react';
import { isBookingPurpose } from '../../data/taggingPresets';
import { useShowroom } from '../../context/ShowroomContext';
import { useAuth } from '../../context/AuthContext';
import { PageTitle } from '../layout/PageTitle';
import { PeriodPicker, usePeriodFilter } from '../layout/PeriodPicker';
import { HeaderActions } from '../layout/HeaderActions';
import { VisitorRecord, VisitPurpose, VisitPurposeOption } from '../../types';
import {
  Tags,
  Search,
  FileSpreadsheet,
  X,
  User,
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Check,
  Pencil,
} from 'lucide-react';

interface VisitPurposeViewProps {
  onTagVisitor: (visitor: VisitorRecord) => void;
}

type StatusFilter = 'all' | 'untagged' | 'tagged';

const PAGE_SIZE = 25;
/** Purposes shown as one-click chips in each row; the rest are reached through "More". */
const QUICK_TAG_LIMIT = 5;
const FALLBACK_COLOR = '#94a3b8';

const istDateStr = (offsetDays = 0): string => {
  const d = new Date();
  if (offsetDays !== 0) d.setDate(d.getDate() + offsetDays);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
};

const latestEntryMs = (v: VisitorRecord): number => {
  const t = v.latestEntryAt ? Date.parse(v.latestEntryAt) : NaN;
  return Number.isNaN(t) ? 0 : t;
};
// Newest arrivals first, matching the Visitors page.
const byLatestEntry = (a: VisitorRecord, b: VisitorRecord): number =>
  latestEntryMs(b) - latestEntryMs(a) || b.visitorId.localeCompare(a.visitorId, undefined, { numeric: true });

export const VisitPurposeView: React.FC<VisitPurposeViewProps> = ({ onTagVisitor }) => {
  const {
    visitors,
    tagVisitor,
    exportVisitorsCSV,
    activePurposes,
    purposeColorMap,
  } = useShowroom();
  const { hasPermission } = useAuth();
  const canExport = hasPermission('export_reports');

  const { dateFilter, setDateFilter, customDateRange, setCustomDateRange } = usePeriodFilter();

  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [purposeFilter, setPurposeFilter] = useState<string>('all');
  const [staffFilter, setStaffFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const deferredQuery = useDeferredValue(searchQuery);
  // The page number is tied to the filters it was chosen under, so any filter or period change shows page 1.
  const filterKey = [statusFilter, purposeFilter, staffFilter, deferredQuery, dateFilter, customDateRange.start, customDateRange.end].join('|');
  const [pageState, setPageState] = useState({ key: filterKey, page: 1 });
  const currentPage = pageState.key === filterKey ? pageState.page : 1;
  const setCurrentPage = (page: number) => setPageState({ key: filterKey, page });
  const [previewVisitor, setPreviewVisitor] = useState<VisitorRecord | null>(null);
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [notice, setNotice] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 3500);
    return () => clearTimeout(t);
  }, [notice]);

  useEffect(() => {
    if (!previewVisitor) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setPreviewVisitor(null); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [previewVisitor]);

  // Visitors in the period chosen with the shared period picker (same scope as Overview and Reports).
  const periodVisitors = useMemo(() => {
    const today = istDateStr(0);
    switch (dateFilter) {
      case 'today':
        return visitors.filter((v) => !v.date || v.date === today);
      case 'yesterday': {
        const y = istDateStr(-1);
        return visitors.filter((v) => v.date === y);
      }
      case 'last7':
      case 'last30': {
        const start = istDateStr(dateFilter === 'last7' ? -6 : -29);
        return visitors.filter((v) => !!v.date && v.date >= start && v.date <= today);
      }
      case 'custom': {
        const { start, end } = customDateRange;
        if (!start && !end) return [];
        return visitors.filter((v) => !!v.date && (!start || v.date >= start) && (!end || v.date <= end));
      }
      default:
        return visitors;
    }
  }, [visitors, dateFilter, customDateRange]);

  // One pass: tag counts, per-purpose counts and the staff list for the period.
  const stats = useMemo(() => {
    const byPurpose = new Map<string, number>();
    const staff = new Set<string>();
    let tagged = 0;
    for (const v of periodVisitors) {
      if (v.visitPurpose) {
        tagged++;
        byPurpose.set(v.visitPurpose, (byPurpose.get(v.visitPurpose) || 0) + 1);
      }
      if (v.assignedSalesperson) staff.add(v.assignedSalesperson);
    }
    const total = periodVisitors.length;
    return {
      total,
      tagged,
      untagged: total - tagged,
      taggedPct: total > 0 ? Math.round((tagged / total) * 100) : 0,
      byPurpose,
      staff: Array.from(staff).sort((a, b) => a.localeCompare(b)),
    };
  }, [periodVisitors]);

  // Active purposes first (in configured order), then any retired purpose still present in the data.
  const purposeRows = useMemo(() => {
    const rows: { label: string; color: string; count: number; active: boolean }[] = activePurposes.map((p) => ({
      label: p.label,
      color: purposeColorMap[p.label] || p.color || FALLBACK_COLOR,
      count: stats.byPurpose.get(p.label) || 0,
      active: true,
    }));
    const known = new Set(rows.map((r) => r.label));
    stats.byPurpose.forEach((count, label) => {
      if (!known.has(label)) rows.push({ label, color: purposeColorMap[label] || FALLBACK_COLOR, count, active: false });
    });
    return rows;
  }, [activePurposes, purposeColorMap, stats.byPurpose]);

  const filteredVisitors = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase();
    return periodVisitors
      .filter((v) => {
        if (statusFilter === 'untagged' && v.visitPurpose) return false;
        if (statusFilter === 'tagged' && !v.visitPurpose) return false;
        if (purposeFilter !== 'all' && v.visitPurpose !== purposeFilter) return false;
        if (staffFilter !== 'all' && v.assignedSalesperson !== staffFilter) return false;
        if (q) {
          return (
            v.visitorId.toLowerCase().includes(q) ||
            (v.staffNotes?.toLowerCase().includes(q) ?? false) ||
            (v.customerName?.toLowerCase().includes(q) ?? false) ||
            (v.customerPhone?.toLowerCase().includes(q) ?? false) ||
            (v.assignedSalesperson?.toLowerCase().includes(q) ?? false) ||
            (v.visitPurpose?.toLowerCase().includes(q) ?? false)
          );
        }
        return true;
      })
      .sort(byLatestEntry);
  }, [periodVisitors, statusFilter, purposeFilter, staffFilter, deferredQuery]);

  const totalPages = Math.max(1, Math.ceil(filteredVisitors.length / PAGE_SIZE));
  const safePage = Math.min(currentPage, totalPages);
  const pageVisitors = useMemo(
    () => filteredVisitors.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [filteredVisitors, safePage],
  );

  const quickPurposes = useMemo(() => activePurposes.slice(0, QUICK_TAG_LIMIT), [activePurposes]);
  const hasMorePurposes = activePurposes.length > QUICK_TAG_LIMIT;

  // Refs keep row callbacks stable, so memoized rows only re-render when their own visitor changes.
  const tagVisitorRef = useRef(tagVisitor);
  const onTagVisitorRef = useRef(onTagVisitor);
  useEffect(() => {
    tagVisitorRef.current = tagVisitor;
    onTagVisitorRef.current = onTagVisitor;
  });

  const handleQuickTag = useCallback(async (vis: VisitorRecord, purpose: VisitPurpose) => {
    if (vis.visitPurpose === purpose) return;
    setPendingIds((prev) => new Set(prev).add(vis.id));
    // A booking-type purpose records the Booked outcome; otherwise the stored outcome is kept.
    // Staff notes are omitted (kept); system notes are never sent from the dashboard.
    const result = await tagVisitorRef.current(
      vis.id,
      purpose,
      vis.assignedSalesperson || '',
      undefined,
      isBookingPurpose(purpose) ? 'Booked' : undefined,
    );
    setPendingIds((prev) => {
      const next = new Set(prev);
      next.delete(vis.id);
      return next;
    });
    setNotice(
      result.ok
        ? { tone: 'ok', text: `${vis.visitorId} tagged as ${purpose}.` }
        : { tone: 'error', text: `Could not tag ${vis.visitorId}${result.error ? `: ${result.error}` : '.'}` },
    );
  }, []);

  const handleOpenDetails = useCallback((vis: VisitorRecord) => onTagVisitorRef.current(vis), []);
  const handlePreview = useCallback((vis: VisitorRecord) => setPreviewVisitor(vis), []);

  const hasActiveFilters = Boolean(
    searchQuery.trim() || statusFilter !== 'all' || purposeFilter !== 'all' || staffFilter !== 'all',
  );
  const resetFilters = () => {
    setSearchQuery('');
    setStatusFilter('all');
    setPurposeFilter('all');
    setStaffFilter('all');
  };

  const periodText =
    dateFilter === 'today' ? 'today'
      : dateFilter === 'yesterday' ? 'yesterday'
      : dateFilter === 'last7' ? 'in the last 7 days'
      : dateFilter === 'last30' ? 'in the last 30 days'
      : 'in the selected dates';

  const statusCells: {
    key: StatusFilter; label: string; count: number; tone: string; bar: string; activeBg: string; hint: string;
  }[] = [
    {
      key: 'all', label: 'All visits', count: stats.total, tone: 'text-slate-900',
      bar: 'bg-slate-900', activeBg: 'bg-slate-50',
      hint: stats.total > 0 ? `${stats.taggedPct}% tagged` : `No visits ${periodText}`,
    },
    {
      key: 'untagged', label: 'Needs a purpose', count: stats.untagged, tone: 'text-amber-700',
      bar: 'bg-amber-500', activeBg: 'bg-amber-50',
      hint: stats.untagged > 0 ? 'Tag before end of day' : 'All caught up',
    },
    {
      key: 'tagged', label: 'Tagged', count: stats.tagged, tone: 'text-emerald-700',
      bar: 'bg-emerald-600', activeBg: 'bg-emerald-50',
      hint: `${purposeRows.filter((r) => r.count > 0).length} purposes used`,
    },
  ];

  const emptyMessage = (() => {
    if (dateFilter === 'custom' && !customDateRange.start && !customDateRange.end) {
      return { title: 'Pick a date range', body: 'Use Custom in the period picker to choose dates.' };
    }
    if (periodVisitors.length === 0) {
      return { title: `No visitors ${periodText}`, body: 'New arrivals at the entrance camera appear here for tagging.' };
    }
    const otherFilters = Boolean(searchQuery.trim() || purposeFilter !== 'all' || staffFilter !== 'all');
    if (statusFilter === 'untagged' && !otherFilters) {
      return { title: 'Every visitor has a purpose', body: `Nothing left to tag ${periodText}.` };
    }
    return { title: 'No visitors match these filters', body: 'Try a different search or clear the filters.' };
  })();

  return (
    <div className="space-y-3 pb-6">
      {/* Header */}
      <div className="page-header flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <PageTitle icon={Tags} title="Visit Purpose" />
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <PeriodPicker
            dateFilter={dateFilter}
            setDateFilter={setDateFilter}
            customDateRange={customDateRange}
            setCustomDateRange={setCustomDateRange}
          />
          <HeaderActions className="hidden lg:flex" />
        </div>
      </div>

      {notice && (
        <div
          role="status"
          className={`px-3.5 py-2.5 rounded-xl border text-sm flex items-center gap-2 animate-fadeIn ${
            notice.tone === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-red-50 border-red-200 text-red-800'
          }`}
        >
          {notice.tone === 'ok' ? <Check className="w-4 h-4 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />}
          <span className="flex-1">{notice.text}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss" className="p-0.5 rounded hover:bg-black/5">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Status strip: each cell is a count and the filter for it */}
      <div
        role="group"
        aria-label="Filter by tagging status"
        className="grid grid-cols-3 bg-white rounded-xl border border-slate-200 overflow-hidden divide-x divide-slate-200"
      >
        {statusCells.map((cell) => {
          const active = statusFilter === cell.key;
          return (
            <button
              key={cell.key}
              type="button"
              aria-pressed={active}
              onClick={() => setStatusFilter(cell.key === statusFilter && cell.key !== 'all' ? 'all' : cell.key)}
              className={`relative text-left px-4 py-3 transition focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-600 ${
                active ? cell.activeBg : 'hover:bg-blue-50/70'
              }`}
            >
              <span className={`absolute inset-x-0 top-0 h-0.5 ${active ? cell.bar : 'bg-transparent'}`} />
              <span className="block text-xs font-medium text-slate-500">{cell.label}</span>
              <span className={`block text-2xl font-bold font-['Outfit'] tabular-nums mt-0.5 ${cell.count > 0 ? cell.tone : 'text-slate-300'}`}>
                {cell.count}
              </span>
              <span className="block text-xs text-slate-500 mt-0.5 truncate">{cell.hint}</span>
            </button>
          );
        })}
      </div>

      {/* Breakdown by purpose: a share bar plus one filter chip per purpose */}
      {purposeRows.length > 0 && (
        <section aria-labelledby="purpose-breakdown" className="bg-white rounded-xl border border-slate-200 p-4 space-y-3">
          <div className="flex items-baseline justify-between gap-3">
            <h2 id="purpose-breakdown" className="text-sm font-semibold text-slate-900">By purpose</h2>
            {purposeFilter !== 'all' && (
              <button
                type="button"
                onClick={() => setPurposeFilter('all')}
                className="text-xs font-medium text-blue-700 hover:underline"
              >
                Show all purposes
              </button>
            )}
          </div>

          {stats.total > 0 && (
            <div className="flex h-2 rounded-full overflow-hidden bg-slate-100" aria-hidden>
              {purposeRows.filter((r) => r.count > 0).map((r) => (
                <span
                  key={r.label}
                  className={`h-full transition-opacity ${purposeFilter !== 'all' && purposeFilter !== r.label ? 'opacity-25' : ''}`}
                  style={{ width: `${(r.count / stats.total) * 100}%`, backgroundColor: r.color }}
                  title={`${r.label}: ${r.count}`}
                />
              ))}
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            {purposeRows.map((r) => {
              const selected = purposeFilter === r.label;
              const share = stats.total > 0 ? Math.round((r.count / stats.total) * 100) : 0;
              return (
                <button
                  key={r.label}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setPurposeFilter(selected ? 'all' : r.label)}
                  title={r.active ? undefined : 'No longer an active purpose'}
                  className={`inline-flex items-center gap-2 pl-2.5 pr-3 py-1.5 rounded-lg border text-sm transition focus-visible:outline-2 focus-visible:outline-blue-600 ${
                    selected
                      ? 'border-blue-500 bg-blue-50 ring-1 ring-blue-500'
                      : 'border-slate-200 hover:border-blue-400 hover:bg-blue-50'
                  } ${r.count === 0 && !selected ? 'opacity-60' : ''}`}
                >
                  <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: r.color }} />
                  <span className={`font-medium ${r.active ? 'text-slate-800' : 'text-slate-500 italic'}`}>{r.label}</span>
                  <span className="font-semibold tabular-nums text-slate-900">{r.count}</span>
                  <span className="text-xs tabular-nums text-slate-400">{share}%</span>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {/* Toolbar */}
      <div className="flex flex-col sm:flex-row sm:items-center gap-2.5">
        <div className="w-full sm:flex-1 sm:max-w-sm xl:max-w-md relative min-w-0">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search visitor ID, staff, purpose or notes"
            aria-label="Search visitors"
            className="w-full pl-9 pr-8 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:border-blue-600 focus:ring-2 focus:ring-blue-100 outline-none transition"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Clear search"
              className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded text-slate-400 hover:text-slate-700"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
        {canExport && (
        <button
          type="button"
          onClick={() => exportVisitorsCSV(dateFilter, customDateRange)}
          className="px-3 py-2 bg-white hover:bg-blue-50 hover:border-blue-400 hover:text-blue-700 text-slate-700 border border-slate-300 rounded-lg text-sm font-medium flex items-center gap-1.5 shrink-0 self-start sm:self-auto transition focus-visible:outline-2 focus-visible:outline-blue-600"
        >
          <FileSpreadsheet className="w-4 h-4 text-slate-500" />
          Export
        </button>
        )}
        <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
          {(stats.staff.length > 0 || staffFilter !== 'all') && (
            <select
              value={staffFilter}
              onChange={(e) => setStaffFilter(e.target.value)}
              aria-label="Filter by staff member"
              className={`px-2.5 py-2 text-sm bg-white border rounded-lg focus:border-blue-600 outline-none text-slate-700 ${staffFilter !== 'all' ? 'border-blue-500' : 'border-slate-300'}`}
            >
              <option value="all">Any staff</option>
              {stats.staff.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
          )}
          {hasActiveFilters && (
            <button
              type="button"
              onClick={resetFilters}
              className="px-2.5 py-2 text-sm font-medium text-blue-700 hover:bg-blue-50 rounded-lg transition"
            >
              Clear filters
            </button>
          )}
        </div>
      </div>

      {/* Table */}
      <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        <div className="overflow-auto max-h-[72vh]">
          <table className="w-full min-w-[820px] text-left text-sm">
            <thead className="sticky top-0 z-10 bg-slate-50 border-b border-slate-200 text-xs font-medium text-slate-500">
              <tr>
                <th scope="col" className="py-2.5 px-4 font-medium">Visitor</th>
                <th scope="col" className="py-2.5 px-3 font-medium">Purpose (one click to set)</th>
                <th scope="col" className="py-2.5 px-3 font-medium">Staff</th>
                <th scope="col" className="py-2.5 px-4"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {pageVisitors.length === 0 ? (
                <tr>
                  <td colSpan={4} className="py-14 text-center">
                    <p className="text-sm font-semibold text-slate-600">{emptyMessage.title}</p>
                    <p className="text-xs text-slate-500 mt-1">{emptyMessage.body}</p>
                    {hasActiveFilters && periodVisitors.length > 0 && (
                      <button
                        type="button"
                        onClick={resetFilters}
                        className="mt-3 px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold transition"
                      >
                        Clear filters
                      </button>
                    )}
                  </td>
                </tr>
              ) : (
                pageVisitors.map((vis) => (
                  <PurposeRow
                    key={vis.id}
                    vis={vis}
                    purposeColor={vis.visitPurpose ? purposeColorMap[vis.visitPurpose] || FALLBACK_COLOR : FALLBACK_COLOR}
                    quickPurposes={quickPurposes}
                    purposeColorMap={purposeColorMap}
                    hasMorePurposes={hasMorePurposes}
                    pending={pendingIds.has(vis.id)}
                    showDate={dateFilter !== 'today' && dateFilter !== 'yesterday'}
                    onQuickTag={handleQuickTag}
                    onOpenDetails={handleOpenDetails}
                    onPreview={handlePreview}
                  />
                ))
              )}
            </tbody>
          </table>
        </div>
        {filteredVisitors.length > PAGE_SIZE && (
          <div className="flex flex-col sm:flex-row items-center justify-between gap-2 px-4 py-2.5 border-t border-slate-200 bg-slate-50 text-sm text-slate-600">
            <span>
              <span className="font-semibold text-slate-900 tabular-nums">
                {(safePage - 1) * PAGE_SIZE + 1}–{Math.min(safePage * PAGE_SIZE, filteredVisitors.length)}
              </span>{' '}
              of <span className="font-semibold text-slate-900 tabular-nums">{filteredVisitors.length}</span> visitors
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setCurrentPage(Math.max(1, safePage - 1))}
                disabled={safePage <= 1}
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-blue-50 hover:border-blue-400 hover:text-blue-700 disabled:opacity-40 disabled:cursor-not-allowed font-semibold flex items-center gap-1 transition"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                Prev
              </button>
              <span className="px-2.5 py-1 font-medium text-slate-700 tabular-nums">
                Page {safePage} of {totalPages}
              </span>
              <button
                type="button"
                onClick={() => setCurrentPage(Math.min(totalPages, safePage + 1))}
                disabled={safePage >= totalPages}
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-blue-50 hover:border-blue-400 hover:text-blue-700 disabled:opacity-40 disabled:cursor-not-allowed font-semibold flex items-center gap-1 transition"
              >
                Next
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Photo preview */}
      {previewVisitor && (
        <div
          onClick={() => setPreviewVisitor(null)}
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/70 backdrop-blur-sm animate-fadeIn"
        >
          <div
            role="dialog"
            aria-label={`Photo of ${previewVisitor.visitorId}`}
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl max-w-sm w-full p-4 shadow-xl border border-slate-200 animate-scaleUp"
          >
            <div className="flex items-start justify-between gap-3 mb-3">
              <div>
                <h3 className="text-base font-bold text-slate-900 tabular-nums">{previewVisitor.visitorId}</h3>
                <p className="text-xs text-slate-500 tabular-nums">
                  {previewVisitor.date ? `${previewVisitor.date}, ` : ''}arrived {previewVisitor.firstSeenTime}
                  {previewVisitor.cameraSource ? ` · ${previewVisitor.cameraSource}` : ''}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPreviewVisitor(null)}
                className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100"
                aria-label="Close (Esc)"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="rounded-xl overflow-hidden bg-slate-950 aspect-[3/4] flex items-center justify-center">
              {previewVisitor.avatarUrl ? (
                <img src={previewVisitor.avatarUrl} alt={previewVisitor.visitorId} className="w-full h-full object-contain" />
              ) : (
                <div className="flex flex-col items-center text-slate-400">
                  <User className="w-14 h-14 mb-2" />
                  <span className="text-xs font-medium">No photo captured</span>
                </div>
              )}
            </div>
            <div className="mt-3 flex gap-2">
              <button
                type="button"
                onClick={() => {
                  const v = previewVisitor;
                  setPreviewVisitor(null);
                  onTagVisitor(v);
                }}
                className="flex-1 py-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-lg text-sm transition"
              >
                {previewVisitor.visitPurpose ? 'Edit purpose & staff' : 'Tag this visitor'}
              </button>
              <button
                type="button"
                onClick={() => setPreviewVisitor(null)}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded-lg text-sm transition"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

interface PurposeRowProps {
  vis: VisitorRecord;
  purposeColor: string;
  quickPurposes: VisitPurposeOption[];
  purposeColorMap: Record<string, string>;
  hasMorePurposes: boolean;
  pending: boolean;
  showDate: boolean;
  onQuickTag: (vis: VisitorRecord, purpose: VisitPurpose) => void;
  onOpenDetails: (vis: VisitorRecord) => void;
  onPreview: (vis: VisitorRecord) => void;
}

const PurposeRow = memo<PurposeRowProps>(({
  vis, purposeColor, quickPurposes, purposeColorMap, hasMorePurposes, pending, showDate, onQuickTag, onOpenDetails, onPreview,
}) => {
  const tagged = Boolean(vis.visitPurpose);
  // The current purpose may be outside the quick set (retired, or past the chip limit): show it first.
  const currentInQuick = !vis.visitPurpose || quickPurposes.some((p) => p.label === vis.visitPurpose);

  const chipClass = (active: boolean) =>
    `inline-flex items-center gap-1.5 px-2 py-1 rounded-md text-xs font-medium border transition focus-visible:outline-2 focus-visible:outline-blue-600 disabled:cursor-wait ${
      active
        ? 'text-white border-transparent shadow-xs'
        : 'bg-white text-slate-700 border-slate-200 hover:border-blue-400 hover:bg-blue-50 disabled:opacity-60'
    }`;

  return (
    <tr className="hover:bg-blue-50/70 transition-colors">
      <td className={`py-2.5 px-4 border-l-2 ${tagged ? 'border-l-transparent' : 'border-l-amber-400'}`}>
        <div className="flex items-center gap-3">
          <button
            type="button"
            disabled={!vis.avatarUrl}
            onClick={() => onPreview(vis)}
            className="shrink-0 block w-10 h-12 overflow-hidden rounded-md bg-slate-200 ring-1 ring-slate-300 enabled:hover:ring-2 enabled:hover:ring-blue-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:cursor-default"
            aria-label={vis.avatarUrl ? `Open photo of ${vis.visitorId}` : `No photo for ${vis.visitorId}`}
          >
            {vis.avatarUrl ? (
              <img src={vis.avatarUrl} alt="" loading="lazy" decoding="async" className="w-full h-full object-cover object-top" />
            ) : (
              <User className="w-5 h-5 m-auto text-slate-400" />
            )}
          </button>
          <div className="min-w-0">
            <span className="font-semibold text-slate-900 tabular-nums block">{vis.visitorId}</span>
            <span className="text-xs text-slate-500 tabular-nums">
              In {vis.firstSeenTime}{showDate && vis.date ? `, ${vis.date}` : ''}
              {vis.exitTime ? ` · Left ${vis.exitTime}` : ''}
            </span>
          </div>
        </div>
      </td>

      <td className="py-2.5 px-3">
        <div className="flex flex-wrap items-center gap-1.5 max-w-[460px]">
          {!currentInQuick && vis.visitPurpose && (
            <span className={chipClass(true)} style={{ backgroundColor: purposeColor }}>
              <Check className="w-3 h-3" />
              {vis.visitPurpose}
            </span>
          )}
          {quickPurposes.map((p) => {
            const active = vis.visitPurpose === p.label;
            const color = purposeColorMap[p.label] || p.color || FALLBACK_COLOR;
            return (
              <button
                key={p.id}
                type="button"
                disabled={pending}
                aria-pressed={active}
                onClick={() => onQuickTag(vis, p.label)}
                className={chipClass(active)}
                style={active ? { backgroundColor: color } : undefined}
              >
                {active ? <Check className="w-3 h-3" /> : <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: color }} />}
                {p.label}
              </button>
            );
          })}
          {hasMorePurposes && (
            <button
              type="button"
              onClick={() => onOpenDetails(vis)}
              className="px-2 py-1 rounded-md text-xs font-medium text-blue-700 hover:bg-blue-50 transition"
            >
              More…
            </button>
          )}
          {!tagged && <span className="sr-only">Untagged</span>}
        </div>
      </td>

      <td className="py-2.5 px-3">
        {vis.assignedSalesperson ? (
          <span className="text-slate-800 truncate block max-w-[150px]">{vis.assignedSalesperson}</span>
        ) : (
          <span className="text-slate-400">Not assigned</span>
        )}
      </td>

      <td className="py-2.5 px-4 text-right">
        <button
          type="button"
          onClick={() => onOpenDetails(vis)}
          title={tagged ? 'Edit visit' : 'Tag visit'}
          aria-label={tagged ? `Edit ${vis.visitorId}` : `Tag ${vis.visitorId}`}
          className="p-1.5 rounded-md text-slate-600 border border-slate-200 bg-white hover:bg-blue-50 hover:border-blue-400 hover:text-blue-700 transition focus-visible:outline-2 focus-visible:outline-blue-600"
        >
          <Pencil className="w-3.5 h-3.5" />
        </button>
      </td>
    </tr>
  );
});
PurposeRow.displayName = 'PurposeRow';
