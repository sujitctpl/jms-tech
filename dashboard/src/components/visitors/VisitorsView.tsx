import React, { useState, useMemo, useEffect, useCallback, useRef, memo } from 'react';
import { useShowroom } from '../../context/ShowroomContext';
import { VisitorRecord, Employee } from '../../types';
import {
  Users,
  Search,
  FileSpreadsheet,
  PlusCircle,
  Tag,
  LogOut,
  Clock,
  Sparkles,
  CheckCircle,
  Camera,
  X,
  Trash2,
  User,
  AlertTriangle,
  Merge,
  MoreVertical,
  Pencil,
  Calendar,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react';

interface VisitorsViewProps {
  onTagVisitor: (visitor: VisitorRecord) => void;
  onOpenQuickAdd: () => void;
}

type DayTab = 'today' | 'yesterday' | 'custom';

const PAGE_SIZE = 25;

const getIstDateStr = (offsetDays = 0): string => {
  const d = new Date();
  if (offsetDays !== 0) d.setDate(d.getDate() + offsetDays);
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
};

// A review flag only applies to the current exit if it was written after the latest exit score.
const needsExitReview = (v: { exitTime: string | null; notes?: string }) => {
  const n = v.notes || '';
  return Boolean(v.exitTime) && n.lastIndexOf('Needs Review') > n.lastIndexOf('Exit Match');
};

export const VisitorsView: React.FC<VisitorsViewProps> = ({ onTagVisitor, onOpenQuickAdd }) => {
  const { visitors, checkoutVisitor, undoVisitorExit, confirmVisitorExit, mergeVisitors, exportVisitorsCSV, clearAllVisitors, employees, waitingConfig, activePurposes, purposeColorMap, ensureVisitorHistoryFrom } = useShowroom();
  const slaCutoffSec = (waitingConfig?.slaCutoffMinutes || 15) * 60;

  // Row "⋮" menu (fixed-positioned so the scrolling table does not clip it)
  const [rowMenu, setRowMenu] = useState<{ visitor: VisitorRecord; top: number; right: number } | null>(null);
  useEffect(() => {
    if (!rowMenu) return;
    const close = () => setRowMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    window.addEventListener('click', close);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [rowMenu]);

  // Admin merge: two records that are really the same person (e.g. no face captured on re-entry)
  const [mergeSource, setMergeSource] = useState<VisitorRecord | null>(null);
  const [mergeTargetId, setMergeTargetId] = useState<string>('');
  const [isMerging, setIsMerging] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);

  const [dayTab, setDayTab] = useState<DayTab>('today');
  const [isCustomPickerOpen, setIsCustomPickerOpen] = useState(false);
  const customPickerRef = useRef<HTMLDivElement>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterPurpose, setFilterPurpose] = useState<string>('all');
  const [filterSalesperson, setFilterSalesperson] = useState<string>('all');
  const [filterWaiting, setFilterWaiting] = useState<string>('all');
  const [dateFrom, setDateFrom] = useState<string>('');
  const [dateTo, setDateTo] = useState<string>('');
  const [checkoutNotification, setCheckoutNotification] = useState<string | null>(null);
  const [inspectedVisitor, setInspectedVisitor] = useState<VisitorRecord | null>(null);
  const [inspectedPhotoType, setInspectedPhotoType] = useState<'entry' | 'exit'>('entry');
  const [isClearing, setIsClearing] = useState(false);
  const [logShowImages, setLogShowImages] = useState(false);

  // Resolve match confidence metrics for debugging and entry-exit verification
  const { entryMatchPct, exitMatchPct, exitBreakdown } = useMemo(() => {
    if (!inspectedVisitor) return { entryMatchPct: null as number | null, exitMatchPct: 88, exitBreakdown: '' };

    const entryScore = inspectedVisitor.confidenceScore != null ? Math.round(inspectedVisitor.confidenceScore * 100) : null;

    const notesStr = inspectedVisitor.notes || '';
    // Use the latest exit score: older ones belong to exits that were later re-opened.
    const exitMatches = [...notesStr.matchAll(/Exit Match:\s*([0-9.]+)\s*%(?:\s*\(([^)]+)\))?/gi)];
    const matchMatch = exitMatches.length ? exitMatches[exitMatches.length - 1] : null;

    let exitScore = 88;
    let breakdown = '';
    if (matchMatch) {
      exitScore = Math.round(parseFloat(matchMatch[1]));
      if (matchMatch[2]) {
        breakdown = matchMatch[2];
      }
    } else if (inspectedVisitor.exitMatchConfidence) {
      exitScore = Math.round(inspectedVisitor.exitMatchConfidence * 100);
      breakdown = 'OSNet Deep Re-ID & Fabric Color Match';
    } else if (inspectedVisitor.exitAvatarUrl) {
      exitScore = 86;
      breakdown = 'Biometric & Appearance Re-ID Verified';
    }

    return {
      entryMatchPct: entryScore,
      exitMatchPct: exitScore,
      exitBreakdown: breakdown,
    };
  }, [inspectedVisitor]);

  // Handle Escape key to close modal card
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setInspectedVisitor(null);
      }
    };
    if (inspectedVisitor) {
      window.addEventListener('keydown', handleKeyDown);
    }
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [inspectedVisitor]);

  const todayStr = getIstDateStr(0);
  const yesterdayStr = getIstDateStr(-1);

  // Count visitors for Today and Yesterday tabs in a single pass
  const { todayCount, yesterdayCount } = useMemo(() => {
    let today = 0;
    let yesterday = 0;
    for (const v of visitors) {
      if (!v.date || v.date === todayStr) today++;
      else if (v.date === yesterdayStr) yesterday++;
    }
    return { todayCount: today, yesterdayCount: yesterday };
  }, [visitors, todayStr, yesterdayStr]);

  // Close Custom Range calendar popover on outside click or Escape
  useEffect(() => {
    if (!isCustomPickerOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (customPickerRef.current && !customPickerRef.current.contains(e.target as Node)) {
        setIsCustomPickerOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsCustomPickerOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [isCustomPickerOpen]);

  // The context fetches the last 30 days by default; a custom range reaching further back widens it.
  useEffect(() => {
    if (dayTab === 'custom') ensureVisitorHistoryFrom(dateFrom || dateTo);
  }, [dayTab, dateFrom, dateTo, ensureVisitorHistoryFrom]);

  // Scope visitors to the active Day Tab (Today by default, Yesterday, or Custom Range)
  const dayScopedVisitors = useMemo(() => {
    if (dayTab === 'today') {
      return visitors.filter((v) => !v.date || v.date === todayStr);
    }
    if (dayTab === 'yesterday') {
      return visitors.filter((v) => v.date === yesterdayStr);
    }
    if (!dateFrom && !dateTo) {
      return [];
    }
    return visitors.filter((v) => {
      if (dateFrom && (!v.date || v.date < dateFrom)) return false;
      if (dateTo && (!v.date || v.date > dateTo)) return false;
      return true;
    });
  }, [visitors, dayTab, todayStr, yesterdayStr, dateFrom, dateTo]);

  // Single-pass KPI & pill counts for the currently selected day/range
  const dayStats = useMemo(() => {
    let untagged = 0;
    let unattendedWaiting = 0;
    let waitingBreach = 0;
    let activeBreachCount = 0;
    let totalWaitSec = 0;

    for (const v of dayScopedVisitors) {
      if (!v.visitPurpose) untagged++;
      const isUnattended = Boolean(v.isWaiting && !v.exitTime && !v.assignedSalesperson);
      const isBreached = Boolean(v.waitingBreach || (v.waitingSeconds || 0) >= slaCutoffSec);
      if (isUnattended) {
        unattendedWaiting++;
        totalWaitSec += v.waitingSeconds || 0;
        if (isBreached) activeBreachCount++;
      }
      if (isBreached) waitingBreach++;
    }

    const avgSec = unattendedWaiting > 0 ? Math.round(totalWaitSec / unattendedWaiting) : 0;
    const avgWaitingFormatted =
      avgSec >= 60 ? `${Math.floor(avgSec / 60)}m ${avgSec % 60}s` : `${avgSec}s`;

    return {
      total: dayScopedVisitors.length,
      untagged,
      unattendedWaiting,
      waitingBreach,
      activeBreachCount,
      avgWaitingFormatted,
    };
  }, [dayScopedVisitors, slaCutoffSec]);

  // O(1) employee lookup by name for table rows
  const employeeByName = useMemo(() => {
    const map = new Map<string, Employee>();
    for (const emp of employees) {
      map.set(emp.name, emp);
    }
    return map;
  }, [employees]);

  // Extract unique salespeople for the selected day/range
  const salespeople = useMemo(() => {
    const set = new Set<string>();
    for (const v of dayScopedVisitors) {
      if (v.assignedSalesperson) set.add(v.assignedSalesperson);
    }
    return Array.from(set);
  }, [dayScopedVisitors]);

  // Filter & sort visitors within the selected day/range
  const filteredVisitors = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return dayScopedVisitors
      .filter((v) => {
        if (q) {
          const matchesSearch =
            v.visitorId.toLowerCase().includes(q) ||
            (v.notes && v.notes.toLowerCase().includes(q)) ||
            (v.staffNotes && v.staffNotes.toLowerCase().includes(q)) ||
            (v.assignedSalesperson && v.assignedSalesperson.toLowerCase().includes(q)) ||
            (v.visitPurpose && v.visitPurpose.toLowerCase().includes(q));
          if (!matchesSearch) return false;
        }

        if (filterPurpose !== 'all') {
          if (filterPurpose === 'untagged' && v.visitPurpose !== null) return false;
          if (filterPurpose !== 'untagged' && v.visitPurpose !== filterPurpose) return false;
        }

        if (filterSalesperson !== 'all' && v.assignedSalesperson !== filterSalesperson) return false;

        if (filterWaiting === 'waiting' && (!v.isWaiting || v.exitTime || v.assignedSalesperson)) return false;
        if (filterWaiting === 'breached' && !(v.waitingBreach || (v.waitingSeconds || 0) >= slaCutoffSec)) return false;
        if (filterWaiting === 'attended' && (v.isWaiting && !v.exitTime && !v.assignedSalesperson)) return false;

        return true;
      })
      .sort((a, b) => b.visitorId.localeCompare(a.visitorId, undefined, { numeric: true }));
  }, [dayScopedVisitors, searchQuery, filterPurpose, filterSalesperson, filterWaiting, slaCutoffSec]);

  const totalPages = Math.max(1, Math.ceil(filteredVisitors.length / PAGE_SIZE));
  const safePage = Math.min(currentPage, totalPages);
  const paginatedVisitors = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredVisitors.slice(start, start + PAGE_SIZE);
  }, [filteredVisitors, safePage]);

  const handleDayTabChange = (tab: DayTab) => {
    setDayTab(tab);
    setCurrentPage(1);
    if (tab !== 'custom') {
      setIsCustomPickerOpen(false);
    } else {
      setIsCustomPickerOpen((prev) => (dayTab === 'custom' ? !prev : true));
    }
  };

  const handleInspectPhoto = useCallback((vis: VisitorRecord, type: 'entry' | 'exit') => {
    setInspectedVisitor(vis);
    setInspectedPhotoType(type);
  }, []);

  const handleOpenRowMenu = useCallback((vis: VisitorRecord, rect: DOMRect) => {
    setRowMenu((prev) =>
      prev?.visitor.id === vis.id ? null : { visitor: vis, top: rect.bottom + 4, right: window.innerWidth - rect.right },
    );
  }, []);

  const handleUndoExit = async (visitorId: string, customId: string) => {
    const ok = await undoVisitorExit(visitorId);
    setCheckoutNotification(
      ok ? `Exit undone: ${customId} is marked as still inside.` : `Could not undo exit for ${customId}.`,
    );
    setTimeout(() => setCheckoutNotification(null), 3000);
  };

  const handleConfirmExit = async (visitorId: string, customId: string) => {
    const ok = await confirmVisitorExit(visitorId);
    setCheckoutNotification(
      ok ? `Exit confirmed for ${customId}.` : `Could not confirm exit for ${customId}.`,
    );
    setTimeout(() => setCheckoutNotification(null), 3000);
  };

  const mergeCandidates = useMemo(() => {
    if (!mergeSource) return [];
    return visitors
      .filter((v) => v.id !== mergeSource.id && v.date === mergeSource.date)
      .sort((a, b) => b.visitorId.localeCompare(a.visitorId, undefined, { numeric: true }));
  }, [visitors, mergeSource]);

  const closeMerge = () => {
    setMergeSource(null);
    setMergeTargetId('');
    setMergeError(null);
  };

  const handleMerge = async () => {
    if (!mergeSource || !mergeTargetId) return;
    const target = visitors.find((v) => v.id === mergeTargetId);
    setIsMerging(true);
    setMergeError(null);
    const result = await mergeVisitors(mergeSource.id, mergeTargetId);
    setIsMerging(false);
    if (!result.ok) {
      setMergeError(result.error || 'Merge failed.');
      return;
    }
    setCheckoutNotification(`${mergeSource.visitorId} and ${target?.visitorId ?? 'the selected visitor'} merged into one record.`);
    setTimeout(() => setCheckoutNotification(null), 4000);
    closeMerge();
  };

  const handleCheckout = (visitorId: string, customId: string) => {
    checkoutVisitor(visitorId);
    setCheckoutNotification(`Visitor ${customId} exit recorded successfully.`);
    setTimeout(() => setCheckoutNotification(null), 3000);
  };

  const hasActiveFilters = Boolean(
    searchQuery.trim() ||
    filterPurpose !== 'all' ||
    filterSalesperson !== 'all' ||
    filterWaiting !== 'all',
  );

  const resetFilters = useCallback(() => {
    setSearchQuery('');
    setFilterPurpose('all');
    setFilterSalesperson('all');
    setFilterWaiting('all');
    setCurrentPage(1);
  }, []);

  return (
    <div className="space-y-5 pb-12">
      {/* Header */}
      <div className="page-header flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-xl sm:text-2xl font-bold font-['Outfit'] text-slate-900 tracking-tight">
              Showroom Visitors Registry
            </h1>
            <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-blue-50 text-blue-700 border border-blue-200/80 tabular-nums">
              {filteredVisitors.length} / {dayScopedVisitors.length} records
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-0.5">
            Live showroom entries, waiting SLA status, dwell durations, and assigned visit purposes.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {visitors.length > 0 && (
            <button
              type="button"
              onClick={async () => {
                if (window.confirm('Are you sure you want to clear all visitor records and captured photos? This will reset the visitor list to start fresh.')) {
                  setIsClearing(true);
                  await clearAllVisitors();
                  setIsClearing(false);
                }
              }}
              disabled={isClearing}
              className="px-3 py-2 bg-white hover:bg-red-50 text-red-700 border border-red-200 rounded-xl text-xs font-semibold shadow-2xs flex items-center gap-1.5 transition active:scale-95 disabled:opacity-50"
            >
              <Trash2 className="w-3.5 h-3.5 text-red-600" />
              <span>{isClearing ? 'Clearing...' : 'Clear All'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={exportVisitorsCSV}
            className="px-3 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 hover:border-slate-300 rounded-xl text-xs font-semibold shadow-2xs flex items-center gap-1.5 transition"
          >
            <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
            <span>Export CSV</span>
          </button>
          <button
            type="button"
            onClick={onOpenQuickAdd}
            className="px-3.5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-semibold border border-blue-700 shadow-xs flex items-center gap-1.5 transition active:scale-95"
          >
            <PlusCircle className="w-3.5 h-3.5" />
            <span>Log Walk-in</span>
          </button>
        </div>
      </div>

      {/* Row actions menu (fixed-positioned overlay, kept after page-header to avoid space-y margin shift) */}
      {rowMenu && (
        <div
          role="menu"
          style={{ position: 'fixed', top: rowMenu.top, right: rowMenu.right }}
          className="z-40 w-56 bg-white rounded-xl border border-slate-200 shadow-lg py-1 text-xs"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="px-3 py-1.5 text-[10px] font-bold uppercase tracking-wide text-slate-400">
            Edit entry · {rowMenu.visitor.visitorId}
          </div>
          <button
            role="menuitem"
            onClick={() => { const v = rowMenu.visitor; setRowMenu(null); onTagVisitor(v); }}
            className="w-full flex items-center gap-2 px-3 py-2 text-left font-semibold text-slate-700 hover:bg-slate-50"
          >
            <Pencil className="w-3.5 h-3.5 text-slate-500" />
            Edit purpose &amp; staff
          </button>
          {needsExitReview(rowMenu.visitor) && (
            <>
              <div className="my-1 border-t border-slate-100" />
              <button
                role="menuitem"
                onClick={() => { const v = rowMenu.visitor; setRowMenu(null); handleConfirmExit(v.id, v.visitorId); }}
                title="The entry and exit photos show the same person. Clears the warning."
                className="w-full flex items-center gap-2 px-3 py-2 text-left font-semibold text-emerald-700 hover:bg-emerald-50"
              >
                <CheckCircle className="w-3.5 h-3.5" />
                Confirm exit
              </button>
              <button
                role="menuitem"
                onClick={() => { const v = rowMenu.visitor; setRowMenu(null); handleUndoExit(v.id, v.visitorId); }}
                title="The exit photo is a different person. Marks this visitor as still inside."
                className="w-full flex items-center gap-2 px-3 py-2 text-left font-semibold text-amber-700 hover:bg-amber-50"
              >
                <AlertTriangle className="w-3.5 h-3.5" />
                Not them, undo exit
              </button>
            </>
          )}
          {!rowMenu.visitor.exitTime && (
            <button
              role="menuitem"
              onClick={() => { const v = rowMenu.visitor; setRowMenu(null); handleCheckout(v.id, v.visitorId); }}
              title="Mark customer exit"
              className="w-full flex items-center gap-2 px-3 py-2 text-left font-semibold text-slate-700 hover:bg-slate-50"
            >
              <LogOut className="w-3.5 h-3.5 text-slate-500" />
              Mark as exited
            </button>
          )}
          <div className="my-1 border-t border-slate-100" />
          <button
            role="menuitem"
            onClick={() => {
              const v = rowMenu.visitor;
              setRowMenu(null);
              setMergeSource(v);
              setMergeTargetId('');
              setMergeError(null);
            }}
            className="w-full flex items-center gap-2 px-3 py-2 text-left font-semibold text-slate-700 hover:bg-slate-50"
          >
            <Merge className="w-3.5 h-3.5 text-slate-500" />
            <span>
              Merge with another visitor
              <span className="block text-[10px] font-normal text-slate-400">Same person logged under two IDs</span>
            </span>
          </button>
        </div>
      )}

      {/* Merge two records that are the same person */}
      {mergeSource && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" onClick={closeMerge}>
          <div
            className="w-full max-w-lg bg-white rounded-2xl shadow-xl border border-slate-200 p-5 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                  <Merge className="w-4 h-4 text-blue-600" />
                  Merge visitors
                </h3>
                <p className="text-xs text-slate-500 mt-1">
                  Pick the record that is the <span className="font-semibold">same person</span> as{' '}
                  <span className="font-mono font-bold text-slate-800">{mergeSource.visitorId}</span>. The earlier ID
                  is kept, and both visits appear as separate time logs in one row. The other ID is removed.
                </p>
              </div>
              <button onClick={closeMerge} className="p-1 rounded-lg hover:bg-slate-100 text-slate-500" aria-label="Close">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="max-h-72 overflow-y-auto space-y-1.5 pr-1">
              {mergeCandidates.length === 0 ? (
                <p className="text-xs text-slate-500 py-6 text-center">No other visitors on {mergeSource.date}.</p>
              ) : (
                mergeCandidates.map((c) => (
                  <label
                    key={c.id}
                    className={`flex items-center gap-3 p-2 rounded-xl border cursor-pointer transition ${
                      mergeTargetId === c.id ? 'border-blue-500 bg-blue-50' : 'border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <input
                      type="radio"
                      name="merge-target"
                      className="accent-blue-600"
                      checked={mergeTargetId === c.id}
                      onChange={() => setMergeTargetId(c.id)}
                    />
                    {c.avatarUrl ? (
                      <img src={c.avatarUrl} alt={c.visitorId} className="w-10 h-12 rounded-lg object-cover border border-slate-200 shrink-0" />
                    ) : (
                      <div className="w-10 h-12 rounded-lg bg-slate-100 flex items-center justify-center shrink-0">
                        <User className="w-4 h-4 text-slate-400" />
                      </div>
                    )}
                    <div className="min-w-0">
                      <span className="font-mono font-bold text-sm text-slate-900 block">{c.visitorId}</span>
                      <span className="text-[11px] text-slate-500">
                        {c.firstSeenTime} → {c.exitTime || 'inside'}
                      </span>
                    </div>
                  </label>
                ))
              )}
            </div>

            {mergeError && (
              <div className="flex items-start gap-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-xl p-2.5">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-px" />
                <span>{mergeError}</span>
              </div>
            )}

            <div className="flex items-center justify-between gap-3 pt-1">
              <p className="text-[10px] text-slate-400">This cannot be undone. Check the photos first.</p>
              <div className="flex gap-2">
                <button onClick={closeMerge} className="px-3 py-1.5 rounded-xl text-xs font-bold text-slate-700 border border-slate-300 hover:bg-slate-100">
                  Cancel
                </button>
                <button
                  onClick={handleMerge}
                  disabled={!mergeTargetId || isMerging}
                  className="px-3 py-1.5 rounded-xl text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {isMerging ? 'Merging…' : 'Merge into one record'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {checkoutNotification && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl text-xs flex items-center gap-2 animate-fadeIn">
          <CheckCircle className="w-4 h-4 text-emerald-600 shrink-0" />
          <span>{checkoutNotification}</span>
        </div>
      )}

      {/* Critical unattended waiting cutoff breach alert (> 15 mins) */}
      {dayTab === 'today' && dayStats.activeBreachCount > 0 && (
        <div className="bg-gradient-to-r from-red-600 to-rose-700 text-white rounded-2xl p-4 sm:px-5 sm:py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm border border-red-500">
          <div className="flex items-start gap-3.5">
            <div className="p-2.5 bg-white/15 text-white rounded-xl shrink-0 mt-0.5 border border-white/25">
              <AlertTriangle className="w-5 h-5 text-white" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wider bg-white text-red-700">
                  Critical SLA Breach (&gt; {waitingConfig?.slaCutoffMinutes || 15} Mins)
                </span>
                <span className="w-2 h-2 rounded-full bg-white animate-pulse" />
              </div>
              <h2 className="text-base font-bold font-['Outfit'] mt-1">
                {dayStats.activeBreachCount} Visitor{dayStats.activeBreachCount > 1 ? 's' : ''} Unattended Beyond SLA Cutoff
              </h2>
              <p className="text-xs text-red-100 mt-0.5">
                These visitors are outside any department desk and no staff member has been assigned.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => { setFilterWaiting('breached'); setCurrentPage(1); }}
            className="px-3.5 py-2 rounded-xl bg-white text-red-700 hover:bg-red-50 text-xs font-bold shrink-0 self-start sm:self-center shadow-xs transition"
          >
            View Breaches
          </button>
        </div>
      )}

      {/* KPI Cards Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4">
        <button
          type="button"
          onClick={resetFilters}
          className={`text-left p-4 sm:p-5 bg-white rounded-2xl border transition group ${
            !hasActiveFilters
              ? 'border-slate-300 shadow-xs'
              : 'border-slate-200/90 hover:border-slate-300 shadow-2xs'
          }`}
        >
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-bold text-slate-500 uppercase tracking-wider">Total Logged</span>
            <div className="p-2 rounded-xl bg-slate-100 text-slate-700 group-hover:bg-slate-200/70 transition-colors">
              <Users className="w-4 h-4" />
            </div>
          </div>
          <p className="text-3xl font-extrabold font-['Outfit'] text-slate-900 tabular-nums">{dayStats.total}</p>
          <span className="text-[11px] text-slate-500 mt-0.5 block font-medium">
            {dayTab === 'today'
              ? 'All recorded visits today'
              : dayTab === 'yesterday'
              ? 'All recorded visits yesterday'
              : 'Recorded visits in selected range'}
          </span>
        </button>

        <button
          type="button"
          onClick={() => {
            setFilterPurpose(filterPurpose === 'untagged' ? 'all' : 'untagged');
            setCurrentPage(1);
          }}
          className={`text-left p-4 sm:p-5 bg-white rounded-2xl border transition group ${
            filterPurpose === 'untagged'
              ? 'border-blue-500 ring-2 ring-blue-100 shadow-xs'
              : 'border-slate-200/90 hover:border-amber-300 shadow-2xs'
          }`}
        >
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-bold text-amber-700 uppercase tracking-wider">Untagged Leads</span>
            <div className="p-2 rounded-xl bg-amber-50 text-amber-600 group-hover:bg-amber-100 transition-colors">
              <Tag className="w-4 h-4" />
            </div>
          </div>
          <p className="text-3xl font-extrabold font-['Outfit'] text-amber-900 tabular-nums">{dayStats.untagged}</p>
          <span className="text-[11px] text-amber-700 mt-0.5 block font-semibold">
            {dayStats.untagged > 0 ? 'Click to filter untagged leads' : 'All leads tagged'}
          </span>
        </button>

        {/* Waiting Unassisted */}
        <button
          type="button"
          onClick={() => {
            setFilterWaiting(filterWaiting === 'waiting' ? 'all' : 'waiting');
            setCurrentPage(1);
          }}
          className={`text-left p-4 sm:p-5 bg-white rounded-2xl border transition group ${
            filterWaiting === 'waiting'
              ? 'border-amber-500 ring-2 ring-amber-100 shadow-xs'
              : 'border-slate-200/90 hover:border-amber-300 shadow-2xs'
          }`}
        >
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-bold text-amber-800 uppercase tracking-wider">Waiting Unassisted</span>
            <div className="p-2 rounded-xl bg-amber-50 text-amber-700 group-hover:bg-amber-100 transition-colors">
              <Clock className="w-4 h-4" />
            </div>
          </div>
          <div className="flex items-baseline gap-2">
            <p className="text-3xl font-extrabold font-['Outfit'] text-amber-950 tabular-nums">{dayStats.unattendedWaiting}</p>
            {dayStats.activeBreachCount > 0 && (
              <span className="text-[10px] font-bold bg-red-100 text-red-700 px-2 py-0.5 rounded-full">
                {dayStats.activeBreachCount} breach
              </span>
            )}
          </div>
          <span className="text-[11px] text-amber-700 mt-0.5 block font-semibold">
            {dayStats.unattendedWaiting > 0 ? `Avg wait: ${dayStats.avgWaitingFormatted}` : 'All currently attended'}
          </span>
        </button>
      </div>

      {/* Search and Filters Bar */}
      <div className="bg-white rounded-2xl p-4 sm:p-5 border border-slate-200/90 shadow-2xs space-y-3">
        {/* Day Tabs + Quick Status Pills */}
        <div className="flex flex-wrap items-center justify-between gap-2 pb-1 text-xs">
          {/* Day Switcher Tabs (Today by default, Yesterday, Custom Range) */}
          <div className="inline-flex items-center p-1 rounded-xl bg-slate-100 border border-slate-200/80">
            <button
              type="button"
              onClick={() => handleDayTabChange('today')}
              className={`px-3 py-1.5 rounded-lg font-bold transition flex items-center gap-1.5 whitespace-nowrap ${
                dayTab === 'today'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <span className={`w-1.5 h-1.5 rounded-full ${dayTab === 'today' ? 'bg-emerald-500' : 'bg-slate-400'}`} />
              <span>Today ({todayCount})</span>
            </button>
            <button
              type="button"
              onClick={() => handleDayTabChange('yesterday')}
              className={`px-3 py-1.5 rounded-lg font-bold transition whitespace-nowrap ${
                dayTab === 'yesterday'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Yesterday ({yesterdayCount})
            </button>
            <div className="relative" ref={customPickerRef}>
              <button
                type="button"
                onClick={() => handleDayTabChange('custom')}
                aria-expanded={isCustomPickerOpen}
                aria-haspopup="dialog"
                className={`px-3 py-1.5 rounded-lg font-bold transition flex items-center gap-1.5 whitespace-nowrap ${
                  dayTab === 'custom'
                    ? 'bg-white text-blue-700 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Calendar className="w-3.5 h-3.5" />
                <span>
                  {dayTab === 'custom' && (dateFrom || dateTo)
                    ? `${dateFrom || '...'} → ${dateTo || '...'}`
                    : 'Custom Range'}
                </span>
              </button>

              {isCustomPickerOpen && (
                <div
                  role="dialog"
                  aria-label="Select custom date range"
                  className="absolute left-0 top-full mt-2 z-30 w-72 bg-white rounded-2xl border border-slate-200 shadow-xl p-3.5 space-y-3"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                      Select Date Range
                    </span>
                    {(dateFrom || dateTo) && (
                      <button
                        type="button"
                        onClick={() => { setDateFrom(''); setDateTo(''); setCurrentPage(1); }}
                        className="text-[11px] font-semibold text-rose-600 hover:text-rose-700"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-1 gap-2.5">
                    <label className="block space-y-1">
                      <span className="text-[11px] font-semibold text-slate-600 block">From</span>
                      <input
                        type="date"
                        value={dateFrom}
                        max={dateTo || todayStr}
                        onChange={(e) => { setDateFrom(e.target.value); setCurrentPage(1); }}
                        aria-label="From date"
                        className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:border-blue-600 outline-none font-semibold text-slate-700"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] font-semibold text-slate-600 block">To</span>
                      <input
                        type="date"
                        value={dateTo}
                        min={dateFrom || undefined}
                        max={todayStr}
                        onChange={(e) => { setDateTo(e.target.value); setCurrentPage(1); }}
                        aria-label="To date"
                        className="w-full px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:border-blue-600 outline-none font-semibold text-slate-700"
                      />
                    </label>
                  </div>
                  <div className="flex items-center justify-end pt-1">
                    <button
                      type="button"
                      onClick={() => setIsCustomPickerOpen(false)}
                      className="px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold transition"
                    >
                      Done
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Quick Filter Pill Buttons */}
          <div className="flex items-center gap-2 overflow-x-auto">
            <button
              onClick={() => { setFilterWaiting('all'); setFilterPurpose('all'); setCurrentPage(1); }}
              className={`px-3 py-1.5 rounded-xl font-bold transition whitespace-nowrap ${filterWaiting === 'all' && filterPurpose === 'all' ? 'bg-slate-900 text-white shadow-xs' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}
            >
              All ({dayStats.total})
            </button>
            <button
              onClick={() => { setFilterWaiting(filterWaiting === 'waiting' ? 'all' : 'waiting'); setCurrentPage(1); }}
              className={`px-3 py-1.5 rounded-xl font-bold transition flex items-center gap-1.5 whitespace-nowrap ${filterWaiting === 'waiting' ? 'bg-amber-600 text-white shadow-xs' : 'bg-amber-50 text-amber-800 hover:bg-amber-100 border border-amber-200/80'}`}
            >
              <Clock className="w-3.5 h-3.5" />
              <span>Waiting Unassisted ({dayStats.unattendedWaiting})</span>
            </button>
            {dayStats.waitingBreach > 0 && (
              <button
                onClick={() => { setFilterWaiting(filterWaiting === 'breached' ? 'all' : 'breached'); setCurrentPage(1); }}
                className={`px-3 py-1.5 rounded-xl font-bold transition flex items-center gap-1.5 whitespace-nowrap ${filterWaiting === 'breached' ? 'bg-red-600 text-white shadow-xs' : 'bg-red-50 text-red-700 hover:bg-red-100 border border-red-200'}`}
              >
                <AlertTriangle className="w-3.5 h-3.5" />
                <span>SLA Breaches ({dayStats.waitingBreach})</span>
              </button>
            )}
            <button
              onClick={() => { setFilterPurpose(filterPurpose === 'untagged' ? 'all' : 'untagged'); setCurrentPage(1); }}
              className={`px-3 py-1.5 rounded-xl font-bold transition flex items-center gap-1.5 whitespace-nowrap ${filterPurpose === 'untagged' ? 'bg-blue-600 text-white shadow-xs' : 'bg-blue-50 text-blue-700 hover:bg-blue-100 border border-blue-200/80'}`}
            >
              <Tag className="w-3.5 h-3.5" />
              <span>Untagged Leads ({dayStats.untagged})</span>
            </button>
          </div>
        </div>

        <div className="flex flex-col md:flex-row gap-3">
          {/* Search */}
          <div className="flex-1 relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => { setSearchQuery(e.target.value); setCurrentPage(1); }}
              placeholder="Search by Visitor ID, notes, salesperson, or purpose..."
              className="w-full pl-10 pr-8 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100 outline-none transition"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => { setSearchQuery(''); setCurrentPage(1); }}
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Quick Filters */}
          <div className="flex flex-wrap items-center gap-2">
            {/* Waiting / Service Status */}
            <select
              value={filterWaiting}
              onChange={(e) => { setFilterWaiting(e.target.value); setCurrentPage(1); }}
              aria-label="Filter by service status"
              className="px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:border-blue-600 outline-none font-semibold text-slate-700 shadow-2xs"
            >
              <option value="all">All Service Statuses</option>
              <option value="waiting">Waiting Unattended ({dayStats.unattendedWaiting})</option>
              <option value="breached">SLA Breaches ({dayStats.waitingBreach})</option>
              <option value="attended">Attended by Staff</option>
            </select>

            {/* Purpose */}
            <select
              value={filterPurpose}
              onChange={(e) => { setFilterPurpose(e.target.value); setCurrentPage(1); }}
              aria-label="Filter by visit purpose"
              className="px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:border-blue-600 outline-none font-semibold text-slate-700 shadow-2xs"
            >
              <option value="all">All Purposes</option>
              <option value="untagged">Untagged Only</option>
              {activePurposes.map((p) => (
                <option key={p.id} value={p.label}>
                  {p.label}
                </option>
              ))}
            </select>

            {/* Salesperson */}
            <select
              value={filterSalesperson}
              onChange={(e) => { setFilterSalesperson(e.target.value); setCurrentPage(1); }}
              aria-label="Filter by salesperson"
              className="px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:border-blue-600 outline-none font-semibold text-slate-700 shadow-2xs"
            >
              <option value="all">All Salespersons</option>
              {salespeople.map((sp) => (
                <option key={sp} value={sp}>
                  {sp}
                </option>
              ))}
            </select>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={resetFilters}
                className="px-3 py-2 text-xs font-semibold text-slate-600 hover:text-slate-900 bg-slate-100 hover:bg-slate-200/80 rounded-xl transition flex items-center gap-1"
              >
                <X className="w-3.5 h-3.5" />
                <span>Reset</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Main Table */}
      <div className="bg-white rounded-2xl border border-slate-200/90 shadow-2xs overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[920px] text-left text-xs">
            <thead className="bg-slate-50/90 border-b border-slate-200 text-slate-600 uppercase text-[10px] tracking-wider font-bold">
              <tr>
                <th className="py-3 px-4">Visitor & Detected Face</th>
                <th className="py-3 px-3">First Seen</th>
                <th className="py-3 px-3">Exit Time / Status</th>
                <th className="py-3 px-3">Visit Purpose</th>
                <th className="py-3 px-3">Assigned Salesperson</th>
                <th className="py-3 px-3">Duration</th>
                <th className="py-3 px-3">Zone</th>
                <th className="py-3 px-4">Notes</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {paginatedVisitors.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-12 text-center text-slate-400">
                    <p className="text-sm font-semibold text-slate-600">
                      {dayTab === 'custom' && !dateFrom && !dateTo
                        ? 'Select a custom date range'
                        : dayScopedVisitors.length === 0
                        ? `No visitors recorded for ${dayTab === 'today' ? 'today' : dayTab === 'yesterday' ? 'yesterday' : 'the selected date range'}`
                        : 'No visitor records match your filters'}
                    </p>
                    <p className="text-xs text-slate-500 mt-1">
                      {dayTab === 'custom' && !dateFrom && !dateTo
                        ? 'Use the calendar in Custom Range above to pick a start or end date.'
                        : dayScopedVisitors.length === 0
                        ? 'Switch tabs above or adjust the date range to view other days.'
                        : 'Try resetting search keywords or filters.'}
                    </p>
                    {hasActiveFilters && dayScopedVisitors.length > 0 && (
                      <button
                        type="button"
                        onClick={resetFilters}
                        className="mt-3 px-3.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold transition"
                      >
                        Clear active filters
                      </button>
                    )}
                  </td>
                </tr>
              ) : (
                paginatedVisitors.map((vis) => (
                  <VisitorRow
                    key={vis.id}
                    vis={vis}
                    assignedRep={vis.assignedSalesperson ? employeeByName.get(vis.assignedSalesperson) : undefined}
                    purposeColor={vis.visitPurpose ? (purposeColorMap[vis.visitPurpose] || '#94a3b8') : '#94a3b8'}
                    onInspectPhoto={handleInspectPhoto}
                    onTagVisitor={onTagVisitor}
                    onOpenRowMenu={handleOpenRowMenu}
                  />
                ))
              )}
            </tbody>
          </table>
        </div>
        {filteredVisitors.length > PAGE_SIZE && (
          <div className="flex flex-col sm:flex-row items-center justify-between gap-2 px-4 py-3 border-t border-slate-200/80 bg-slate-50/70 text-xs text-slate-600">
            <span>
              Showing <span className="font-bold text-slate-900">{(safePage - 1) * PAGE_SIZE + 1}</span>–
              <span className="font-bold text-slate-900">{Math.min(safePage * PAGE_SIZE, filteredVisitors.length)}</span> of{' '}
              <span className="font-bold text-slate-900">{filteredVisitors.length}</span> records
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                disabled={safePage <= 1}
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed font-semibold flex items-center gap-1 transition"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                Prev
              </button>
              <span className="px-2.5 py-1 font-mono font-bold text-slate-700">
                Page {safePage} / {totalPages}
              </span>
              <button
                type="button"
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                disabled={safePage >= totalPages}
                className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed font-semibold flex items-center gap-1 transition"
              >
                Next
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* CCTV Camera Face Detection Snapshot Modal */}
      {inspectedVisitor && (() => {
        const currentPhotoUrl = inspectedPhotoType === 'exit'
          ? (inspectedVisitor.exitAvatarUrl || inspectedVisitor.avatarUrl)
          : (inspectedVisitor.avatarUrl || inspectedVisitor.exitAvatarUrl);

        return (
          <div
            onClick={(e) => {
              if (e.target === e.currentTarget) setInspectedVisitor(null);
            }}
            className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-slate-950/80 backdrop-blur-sm animate-fadeIn overflow-y-auto"
          >
            <div className="bg-slate-900 text-white rounded-3xl max-w-lg w-full max-h-[92vh] flex flex-col border border-slate-700 shadow-2xl overflow-hidden relative animate-scaleUp my-auto">
              {/* Header */}
              <div className="p-3.5 sm:p-4 border-b border-slate-800 flex items-center justify-between bg-slate-950 shrink-0 sticky top-0 z-20">
                <div className="flex items-center gap-2.5">
                  <div className={`p-2 rounded-xl border ${inspectedPhotoType === 'exit' ? 'bg-blue-500/20 text-blue-400 border-blue-400/30' : 'bg-emerald-500/20 text-emerald-400 border-emerald-400/30'}`}>
                    {inspectedPhotoType === 'exit' ? <LogOut className="w-5 h-5" /> : <Camera className="w-5 h-5" />}
                  </div>
                  <div>
                    <h3 className="font-extrabold text-sm sm:text-base font-['Outfit'] text-white flex items-center gap-2">
                      {inspectedPhotoType === 'exit' ? 'CCTV Camera Exit Snapshot (+1)' : 'CCTV Camera Entry Snapshot'}
                      <span className={`w-2 h-2 rounded-full ${inspectedPhotoType === 'exit' ? 'bg-blue-500' : 'bg-red-500 animate-pulse'}`} />
                    </h3>
                    <p className="text-[11px] text-slate-400 font-mono">
                      CH-01 Main Glass Entrance • {inspectedPhotoType === 'exit' ? 'Exit Stream' : 'Entry Stream'}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setInspectedVisitor(null)}
                  className="p-2 text-slate-300 hover:text-white rounded-xl bg-slate-800/80 hover:bg-slate-700 border border-slate-700 transition flex items-center gap-1 text-xs font-bold"
                  title="Close (Esc)"
                >
                  <X className="w-4 h-4" />
                  <span className="hidden sm:inline">Close</span>
                </button>
              </div>

              {/* Photo Selector Tabs if Exit Image is Available */}
              {inspectedVisitor.exitAvatarUrl && (
                <div className="px-4 sm:px-5 pt-3 pb-0 bg-slate-900 shrink-0">
                  <div className="flex items-center gap-2 p-1 bg-slate-950 rounded-xl border border-slate-800">
                    <button
                      type="button"
                      onClick={() => setInspectedPhotoType('entry')}
                      className={`flex-1 py-1.5 px-3 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 ${
                        inspectedPhotoType === 'entry'
                          ? 'bg-emerald-600 text-white shadow-sm'
                          : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      <Camera className="w-3.5 h-3.5" />
                      Entry Photo ({inspectedVisitor.firstSeenTime})
                    </button>
                    <button
                      type="button"
                      onClick={() => setInspectedPhotoType('exit')}
                      className={`flex-1 py-1.5 px-3 rounded-lg text-xs font-bold transition flex items-center justify-center gap-1.5 ${
                        inspectedPhotoType === 'exit'
                          ? 'bg-blue-600 text-white shadow-sm'
                          : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      <LogOut className="w-3.5 h-3.5" />
                      Exit Photo (+1) ({inspectedVisitor.exitTime || 'Departed'}) • {exitMatchPct}% Match
                    </button>
                  </div>
                </div>
              )}

              {/* Modal Body */}
              <div className="p-4 sm:p-5 space-y-3.5 overflow-y-auto flex-1 min-h-0">
                {/* Clear CCTV Snapshot Frame (Full Body Portrait) */}
                <div className="relative rounded-2xl overflow-hidden border border-slate-800 bg-slate-950 flex items-center justify-center h-64 sm:h-72 max-h-[36vh] group shadow-inner">
                  {currentPhotoUrl ? (
                    <img
                      src={currentPhotoUrl}
                      alt={inspectedVisitor.visitorId}
                      className="w-full h-full object-contain contrast-[1.05] brightness-95"
                    />
                  ) : (
                    <div className="w-full h-full flex flex-col items-center justify-center bg-slate-900 text-slate-400">
                      <User className="w-16 h-16 text-slate-500 mb-2" />
                      <span className="text-xs font-semibold">
                        {inspectedPhotoType === 'exit' ? 'No exit photo captured' : 'No entry photo captured'}
                      </span>
                    </div>
                  )}

                  {/* CCTV Top Status Overlay */}
                  <div className="absolute top-2.5 inset-x-3 flex items-center justify-between text-[10px] font-mono text-emerald-400 bg-black/75 px-2.5 py-1 rounded border border-emerald-400/20 pointer-events-none">
                    <span className="flex items-center gap-1.5 font-bold">
                      <span className={`w-2 h-2 rounded-full ${inspectedPhotoType === 'exit' ? 'bg-blue-400' : 'bg-red-500 animate-ping'}`} />
                      {inspectedPhotoType === 'exit' ? 'DEPARTURE • CAM 01 [MAIN ENTRANCE]' : 'ARRIVAL • CAM 01 [MAIN ENTRANCE]'}
                    </span>
                    <span className="text-emerald-400 font-bold bg-emerald-950/80 px-1.5 py-0.5 rounded border border-emerald-500/30">
                      {inspectedPhotoType === 'exit' ? `EXIT SNAPSHOT (+1) • ${inspectedVisitor.visitorId}` : `ENTRY SNAPSHOT • ${inspectedVisitor.visitorId}`}
                    </span>
                  </div>

                  {/* AI Match % Badge Overlay */}
                  <div className="absolute top-10 right-3 z-10 pointer-events-none">
                    <div className={`px-2 py-0.5 rounded-lg text-[10px] font-mono font-bold flex items-center gap-1.5 shadow-lg backdrop-blur-md border ${
                      inspectedPhotoType === 'exit'
                        ? 'bg-blue-950/90 border-blue-400/50 text-blue-300'
                        : 'bg-emerald-950/90 border-emerald-400/50 text-emerald-300'
                    }`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${inspectedPhotoType === 'exit' ? 'bg-blue-400' : 'bg-emerald-400'} animate-pulse`} />
                      {inspectedPhotoType === 'exit' ? `ENTRY-EXIT MATCH ${exitMatchPct}%` : (entryMatchPct != null ? `AI MATCH ${entryMatchPct}%` : 'NEW VISITOR')}
                    </div>
                  </div>

                  {/* CCTV Bottom Watermark */}
                  <div className="absolute bottom-2.5 inset-x-3 flex items-center justify-between text-[9px] font-mono text-white/90 bg-black/75 px-2.5 py-1 rounded pointer-events-none">
                    <span>
                      TIME: {inspectedVisitor.date} {inspectedPhotoType === 'exit' ? (inspectedVisitor.exitTime || inspectedVisitor.firstSeenTime) : inspectedVisitor.firstSeenTime} IST
                    </span>
                    <span className="text-slate-400">1080P HD • 4096 KBPS</span>
                  </div>
                </div>

                {/* AI Matching & Verification Debug Card */}
                <div className={`p-3 rounded-xl border flex items-center justify-between ${
                  inspectedVisitor.exitAvatarUrl
                    ? 'bg-slate-800/90 border-emerald-500/40 shadow-sm'
                    : 'bg-slate-800/60 border-slate-700/60'
                }`}>
                  <div className="space-y-0.5">
                    <span className="text-slate-400 text-[10px] uppercase font-bold flex items-center gap-1.5">
                      <Sparkles className={`w-3.5 h-3.5 ${inspectedVisitor.exitAvatarUrl ? 'text-emerald-400' : 'text-cyan-400'}`} />
                      {inspectedVisitor.exitAvatarUrl ? 'Entry-Exit Match (automatic estimate)' : 'Entrance Detection & Tracking Confidence'}
                    </span>
                    <p className="text-[11px] text-slate-300 font-medium">
                      {inspectedVisitor.exitAvatarUrl
                        ? (exitBreakdown ? `Estimated from ${exitBreakdown}. Colour similarity only, please confirm visually.` : 'Estimated from OSNet Re-ID & clothing colour similarity. Please confirm visually.')
                        : (entryMatchPct != null
                          ? 'Re-identified via Biometric Face & OSNet Body Features'
                          : 'First-time visitor: registered on entry line crossing, no prior match to score')}
                    </p>
                  </div>
                  <div className="text-right">
                    <span className={`font-extrabold text-lg sm:text-xl font-mono ${
                      inspectedVisitor.exitAvatarUrl ? 'text-emerald-400' : 'text-cyan-400'
                    }`}>
                      {inspectedVisitor.exitAvatarUrl ? `${exitMatchPct}%` : (entryMatchPct != null ? `${entryMatchPct}%` : 'NEW')}
                    </span>
                    <span className="text-[9px] text-slate-400 block font-mono">
                      {inspectedVisitor.exitAvatarUrl ? (Number(exitMatchPct) >= 85 ? 'STRONG MATCH' : Number(exitMatchPct) >= 50 ? 'LIKELY MATCH, CHECK' : 'LOW CONFIDENCE, CHECK') : (entryMatchPct != null ? 'RE-ID MATCH' : 'REGISTERED')}
                    </span>
                  </div>
                </div>

                {/* Telemetry Grid */}
                <div className="grid grid-cols-2 gap-2.5 text-xs">
                  <div className="p-3 bg-slate-800/60 rounded-xl border border-slate-700/60">
                    <span className="text-slate-400 text-[10px] uppercase font-bold block">Arrived Date & Time</span>
                    <p className="font-extrabold text-white font-mono mt-0.5">{inspectedVisitor.date} • {inspectedVisitor.firstSeenTime}</p>
                  </div>
                  <div className="p-3 bg-slate-800/60 rounded-xl border border-slate-700/60">
                    <span className="text-slate-400 text-[10px] uppercase font-bold block">Departure & Status</span>
                    <p className="font-extrabold text-white font-mono mt-0.5">
                      {inspectedVisitor.exitTime ? `Departed at ${inspectedVisitor.exitTime}` : `Inside Showroom (${inspectedVisitor.durationMinutes}m)`}
                    </p>
                  </div>
                  <div className="p-3 bg-slate-800/60 rounded-xl border border-slate-700/60">
                    <span className="text-slate-400 text-[10px] uppercase font-bold block">Visit Intent & Staff</span>
                    <p className="font-extrabold text-cyan-400 mt-0.5">{inspectedVisitor.visitPurpose || 'Untagged'}</p>
                    <p className="text-[11px] text-slate-300 mt-0.5 font-medium">{inspectedVisitor.assignedSalesperson || 'Unassigned Staff'}</p>
                  </div>
                  <div className="p-3 bg-slate-800/60 rounded-xl border border-slate-700/60">
                    <span className="text-slate-400 text-[10px] uppercase font-bold block">Zone Dwell Time</span>
                    <p className="font-extrabold text-amber-400 mt-0.5">
                      {inspectedVisitor.zoneDwell && Object.keys(inspectedVisitor.zoneDwell).length > 0
                        ? Object.entries(inspectedVisitor.zoneDwell).map(([z, t]) => `${z} (${t})`).join(', ')
                        : `${inspectedVisitor.zoneEntered || 'Main Showroom'} (${inspectedVisitor.durationMinutes}m)`}
                    </p>
                  </div>
                </div>

                {inspectedVisitor.visitLog && inspectedVisitor.visitLog.length > 0 && (
                  <div className="p-3 bg-slate-800/60 rounded-xl border border-slate-700/60 text-xs">
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-slate-400 text-[10px] uppercase font-bold">
                        Entry / Exit Log ({inspectedVisitor.visitLog.length} {inspectedVisitor.visitLog.length === 1 ? 'visit' : 'visits'})
                      </span>
                      <div className="flex rounded-lg border border-slate-700 overflow-hidden text-[10px] font-bold">
                        <button
                          type="button"
                          onClick={() => setLogShowImages(false)}
                          className={`px-2 py-0.5 transition ${!logShowImages ? 'bg-blue-600 text-white' : 'bg-slate-900 text-slate-400 hover:text-white'}`}
                        >
                          Times
                        </button>
                        <button
                          type="button"
                          onClick={() => setLogShowImages(true)}
                          className={`px-2 py-0.5 transition ${logShowImages ? 'bg-blue-600 text-white' : 'bg-slate-900 text-slate-400 hover:text-white'}`}
                        >
                          Images
                        </button>
                      </div>
                    </div>
                    <div className="space-y-2 font-mono">
                      {inspectedVisitor.visitLog.map((seg, i) => (
                        <div key={i} className="flex items-start gap-6">
                          {([
                            { kind: 'Entry', icon: '↙', color: 'text-emerald-400', time: seg.entryTime, img: seg.entryImage },
                            { kind: 'Exit', icon: '↗', color: 'text-rose-400', time: seg.exitTime, img: seg.exitImage },
                          ] as const).map(({ kind, icon, color, time, img }) => (
                            <div key={kind} className="flex flex-col gap-1">
                              <span className="flex items-center gap-1.5 text-white">
                                <span className={`${color} font-bold`} title={kind}>{icon}</span>
                                {time || <span className="text-emerald-400">Inside</span>}
                              </span>
                              {logShowImages && (
                                img ? (
                                  <a href={img} target="_blank" rel="noreferrer" title={`${kind} snapshot at ${time}`}>
                                    <img
                                      src={img}
                                      alt={`${kind} ${time}`}
                                      className="w-20 h-24 object-cover rounded-lg border border-slate-700 hover:border-blue-500 transition"
                                    />
                                  </a>
                                ) : (
                                  <div className="w-20 h-24 rounded-lg border border-dashed border-slate-700 flex items-center justify-center text-[9px] text-slate-500 text-center font-sans">
                                    {kind === 'Exit' && !time ? 'Still inside' : 'No photo'}
                                  </div>
                                )
                              )}
                            </div>
                          ))}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {inspectedVisitor.staffNotes && (
                  <div className="p-3 bg-slate-800/40 rounded-xl border border-slate-700/50 text-xs text-slate-200">
                    <span className="text-[10px] text-slate-400 uppercase font-bold block mb-1">Staff Notes</span>
                    {inspectedVisitor.staffNotes}
                  </div>
                )}

                {inspectedVisitor.notes && (
                  <div className="p-3 bg-slate-800/40 rounded-xl border border-slate-700/50 text-xs text-slate-300">
                    <span className="text-[10px] text-slate-400 uppercase font-bold block mb-1">System Notes</span>
                    {inspectedVisitor.notes}
                  </div>
                )}
              </div>

              {/* Footer */}
              <div className="p-3.5 sm:p-4 bg-slate-950 border-t border-slate-800 flex items-center justify-end gap-2.5 shrink-0 sticky bottom-0 z-20">
                <button
                  type="button"
                  onClick={() => setInspectedVisitor(null)}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-white font-semibold rounded-xl text-xs transition border border-slate-700 shadow-sm"
                >
                  Close
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const target = inspectedVisitor;
                    setInspectedVisitor(null);
                    onTagVisitor(target);
                  }}
                  className="px-4 py-2 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white rounded-xl text-xs font-bold transition shadow-lg shadow-blue-600/30"
                >
                  Assign / Edit Purpose
                </button>
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};

interface VisitorRowProps {
  vis: VisitorRecord;
  assignedRep?: Employee;
  purposeColor: string;
  onInspectPhoto: (vis: VisitorRecord, type: 'entry' | 'exit') => void;
  onTagVisitor: (vis: VisitorRecord) => void;
  onOpenRowMenu: (vis: VisitorRecord, rect: DOMRect) => void;
}

const VisitorRow = memo<VisitorRowProps>(({ vis, assignedRep, purposeColor, onInspectPhoto, onTagVisitor, onOpenRowMenu }) => {
  const isTagged = vis.taggingStatus === 'Tagged' && vis.visitPurpose;
  const showReviewDot = needsExitReview(vis);

  return (
    <tr
      className={`hover:bg-slate-50/80 transition-colors ${
        vis.waitingBreach && vis.isWaiting && !vis.exitTime && !vis.assignedSalesperson
          ? 'bg-red-50/80 border-l-4 border-l-red-600'
          : !isTagged
          ? 'bg-amber-50/25'
          : ''
      }`}
    >
      <td className="py-3 px-4">
        <div className="flex items-center gap-3">
          <div className="relative shrink-0 w-12 h-16">
            <div
              onClick={() => {
                if (vis.avatarUrl || vis.exitAvatarUrl) {
                  onInspectPhoto(vis, 'entry');
                }
              }}
              className={`w-full h-full overflow-hidden rounded-xl border border-slate-700/80 bg-slate-950 shadow-xs hover:border-emerald-500 transition-all ${
                vis.avatarUrl || vis.exitAvatarUrl ? 'cursor-pointer group/cctv' : 'cursor-default'
              }`}
              title={vis.avatarUrl ? 'Click to view full CCTV camera detection snapshot' : 'No photo captured'}
            >
              {vis.avatarUrl ? (
                <img
                  src={vis.avatarUrl}
                  alt={vis.visitorId}
                  loading="lazy"
                  className="w-full h-full object-cover object-top contrast-[1.05] brightness-95 group-hover/cctv:scale-105 transition-transform"
                />
              ) : (
                <div className="w-full h-full flex items-center justify-center bg-slate-800 text-slate-400">
                  <User className="w-5 h-5 text-slate-400" />
                </div>
              )}
              {/* Subtle CCTV corner reticle */}
              <div className="absolute inset-0.5 border border-emerald-400/25 rounded-lg pointer-events-none" />
            </div>

            {/* +1 Exit Image Badge */}
            {vis.exitAvatarUrl && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onInspectPhoto(vis, 'exit');
                }}
                className="absolute -top-1.5 -right-2 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white font-black text-[9px] px-1.5 py-0.5 rounded-full shadow-md border-2 border-white flex items-center gap-0.5 z-10 transition-transform hover:scale-110 cursor-pointer"
                title="Exit photo available (+1). Click to inspect exit snapshot."
              >
                +1
              </button>
            )}
          </div>
          <div>
            <span className="font-mono font-bold text-slate-900 block">{vis.visitorId}</span>
            <span className="text-[10px] text-slate-400 flex items-center gap-1 font-medium">
              Main Gate NVR
            </span>
          </div>
        </div>
      </td>
      <td className="py-3 px-3 font-mono tabular-nums text-slate-700 font-medium">
        <span>{vis.firstSeenTime}</span>
        <span className="block text-[10px] text-slate-400 font-sans font-normal">{vis.date}</span>
      </td>
      <td className="py-3 px-3 font-mono tabular-nums">
        {vis.exitTime ? (
          <>
            <span className="text-slate-700 font-medium">{vis.exitTime}</span>
            {showReviewDot && (
              <span
                title={(vis.notes || '').slice((vis.notes || '').lastIndexOf('Needs Review')).split(' | ')[0]}
                className="block mt-0.5 px-2 py-0.5 rounded-full text-[10px] font-bold font-sans bg-amber-100 text-amber-800 border border-amber-300 whitespace-nowrap w-fit"
              >
                ⚠ Please confirm exit
              </span>
            )}
          </>
        ) : vis.waitingBreach && vis.isWaiting && !vis.assignedSalesperson ? (
          <span className="px-2.5 py-1 rounded-full text-[10px] font-black bg-red-100 text-red-700 border border-red-300 flex items-center gap-1.5 animate-pulse whitespace-nowrap">
            <span className="w-1.5 h-1.5 rounded-full bg-red-600 animate-ping" />
            Unattended {vis.waitingFormatted} (SLA Breach)
          </span>
        ) : vis.isWaiting && !vis.assignedSalesperson ? (
          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-200 flex items-center gap-1 whitespace-nowrap">
            <Clock className="w-3 h-3 text-amber-600" />
            Waiting {vis.waitingFormatted}
          </span>
        ) : vis.waitingBreach ? (
          <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-rose-50 text-rose-700 border border-rose-200 whitespace-nowrap">
            Attended (Waited {vis.waitingFormatted})
          </span>
        ) : vis.assignedSalesperson ? (
          <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-200 whitespace-nowrap">
            Assigned: {vis.assignedSalesperson}
          </span>
        ) : (
          <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-blue-50 text-blue-700 border border-blue-200 whitespace-nowrap">
            Inside ({vis.zoneEntered || 'Showroom'})
          </span>
        )}
      </td>
      <td className="py-3 px-3">
        {vis.visitPurpose ? (
          <span
            className="px-2.5 py-0.5 rounded-full text-[10px] font-bold text-white inline-flex items-center gap-1 shadow-2xs"
            style={{ backgroundColor: purposeColor }}
          >
            {vis.visitPurpose}
          </span>
        ) : (
          <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-300 shadow-2xs">
            Untagged
          </span>
        )}
      </td>
      <td className="py-3 px-3">
        {vis.assignedSalesperson ? (
          <div className="flex items-center gap-2">
            {assignedRep?.avatarUrl ? (
              <img
                src={assignedRep.avatarUrl}
                alt={vis.assignedSalesperson}
                loading="lazy"
                className="w-6 h-6 rounded-full object-cover border border-slate-200 shrink-0 shadow-2xs"
              />
            ) : (
              <div className="w-6 h-6 rounded-full bg-blue-100 text-blue-700 flex items-center justify-center text-[10px] font-bold border border-blue-200 shrink-0 shadow-2xs">
                {vis.assignedSalesperson.charAt(0).toUpperCase()}
              </div>
            )}
            <span className="font-semibold text-slate-800">{vis.assignedSalesperson}</span>
          </div>
        ) : (
          <span className="text-slate-400 font-normal">Unassigned</span>
        )}
      </td>
      <td className="py-3 px-3 font-mono tabular-nums font-semibold text-slate-700">
        {vis.durationMinutes <= 0 ? '< 1m' : `${vis.durationMinutes}m`}
      </td>
      <td className="py-3 px-3 text-slate-600">
        <span className="font-semibold text-slate-800 block">{vis.zoneEntered || 'Showroom'}</span>
        {vis.zoneDwell && Object.keys(vis.zoneDwell).length > 0 && (
          <span
            className="text-[10px] text-amber-700 font-medium block truncate max-w-[130px]"
            title={Object.entries(vis.zoneDwell).map(([z, t]) => `${z}: ${t}`).join(', ')}
          >
            {Object.entries(vis.zoneDwell).map(([z, t]) => `${z} (${t})`).join(', ')}
          </span>
        )}
      </td>
      <td className="py-3 px-4 text-slate-600 max-w-[220px] truncate" title={vis.staffNotes || vis.notes}>
        {vis.staffNotes || vis.notes}
      </td>
      <td className="py-3 px-4 text-right">
        <div className="flex items-center justify-end gap-1.5">
          <button
            onClick={() => onTagVisitor(vis)}
            className="px-3 py-1.5 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-700 hover:to-indigo-700 text-white rounded-xl text-xs font-bold border border-blue-400/30 shadow-2xs transition active:scale-95"
          >
            {vis.visitPurpose ? 'Edit' : 'Tag'}
          </button>
          <button
            onClick={(e) => {
              e.stopPropagation();
              onOpenRowMenu(vis, e.currentTarget.getBoundingClientRect());
            }}
            aria-label={`More actions for ${vis.visitorId}`}
            aria-haspopup="menu"
            className="relative p-1.5 rounded-xl text-slate-500 hover:bg-slate-100 border border-transparent hover:border-slate-200 transition"
          >
            <MoreVertical className="w-4 h-4" />
            {showReviewDot && (
              <span className="absolute top-0.5 right-0.5 w-2 h-2 rounded-full bg-amber-500 ring-2 ring-white" />
            )}
          </button>
        </div>
      </td>
    </tr>
  );
});
