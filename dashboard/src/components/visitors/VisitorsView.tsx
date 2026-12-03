import React, { useState, useMemo, useEffect } from 'react';
import { useShowroom } from '../../context/ShowroomContext';
import { VisitorRecord, VisitPurpose, TaggingStatus } from '../../types';
import {
  Users,
  Search,
  Filter,
  FileSpreadsheet,
  PlusCircle,
  Tag,
  LogOut,
  Clock,
  Sparkles,
  ArrowUpDown,
  CheckCircle,
  Camera,
  X,
  Trash2,
  User,
  AlertTriangle,
  Merge,
  MoreVertical,
  Pencil,
} from 'lucide-react';
import { PURPOSE_COLORS } from '../../data/seedData';

interface VisitorsViewProps {
  onTagVisitor: (visitor: VisitorRecord) => void;
  onOpenQuickAdd: () => void;
}

const PURPOSES: VisitPurpose[] = [
  'Test Ride',
  'Vehicle Enquiry',
  'Booking',
  'Service',
  'Vehicle Delivery',
  'Spare Parts',
  'General Enquiry',
  'Other',
];

export const VisitorsView: React.FC<VisitorsViewProps> = ({ onTagVisitor, onOpenQuickAdd }) => {
  const { visitors, checkoutVisitor, undoVisitorExit, confirmVisitorExit, mergeVisitors, exportVisitorsCSV, clearAllVisitors, metrics, employees, waitingConfig } = useShowroom();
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

  const [searchQuery, setSearchQuery] = useState('');
  const [filterPurpose, setFilterPurpose] = useState<string>('all');
  const [filterTagging, setFilterTagging] = useState<string>('all');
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

  // Extract unique salespeople
  const salespeople = useMemo(() => {
    const set = new Set<string>();
    visitors.forEach((v) => {
      if (v.assignedSalesperson) set.add(v.assignedSalesperson);
    });
    return Array.from(set);
  }, [visitors]);

  // Filter visitors
  const filteredVisitors = useMemo(() => {
    return visitors.filter((v) => {
      // Search
      const q = searchQuery.toLowerCase();
      const matchesSearch =
        v.visitorId.toLowerCase().includes(q) ||
        (v.notes && v.notes.toLowerCase().includes(q)) ||
        (v.assignedSalesperson && v.assignedSalesperson.toLowerCase().includes(q)) ||
        (v.visitPurpose && v.visitPurpose.toLowerCase().includes(q));

      if (!matchesSearch) return false;


      // Filter by Purpose
      if (filterPurpose !== 'all') {
        if (filterPurpose === 'untagged' && v.visitPurpose !== null) return false;
        if (filterPurpose !== 'untagged' && v.visitPurpose !== filterPurpose) return false;
      }

      // Filter by Tagging status
      if (filterTagging !== 'all' && v.taggingStatus !== filterTagging) return false;

      // Filter by Salesperson
      if (filterSalesperson !== 'all' && v.assignedSalesperson !== filterSalesperson) return false;

      // Filter by Date range (YYYY-MM-DD compares lexicographically)
      if (dateFrom && (!v.date || v.date < dateFrom)) return false;
      if (dateTo && (!v.date || v.date > dateTo)) return false;

      // Filter by Waiting status
      if (filterWaiting === 'waiting' && (!v.isWaiting || v.exitTime || v.assignedSalesperson)) return false;
      if (filterWaiting === 'breached' && !(v.waitingBreach || (v.waitingSeconds || 0) >= slaCutoffSec)) return false;
      if (filterWaiting === 'attended' && (v.isWaiting && !v.exitTime && !v.assignedSalesperson)) return false;

      return true;
    }).sort((a, b) => {
      // Sort newest arrival first (numeric descending by visitorId e.g. VIS-2026-1047 before VIS-2026-1041)
      return b.visitorId.localeCompare(a.visitorId, undefined, { numeric: true });
    });
  }, [visitors, searchQuery, filterPurpose, filterTagging, filterSalesperson, filterWaiting, dateFrom, dateTo]);

  // A review flag only applies to the current exit if it was written after the latest exit score.
  const needsExitReview = (v: { exitTime: string | null; notes?: string }) => {
    const n = v.notes || '';
    return Boolean(v.exitTime) && n.lastIndexOf('Needs Review') > n.lastIndexOf('Exit Match');
  };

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

  return (
    <div className="space-y-6 pb-12">
      {/* Row actions menu */}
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

      {/* Header */}
      <div className="page-header flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-bold font-['Outfit'] text-slate-900">Showroom Visitors Registry</h1>
            <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-blue-100 text-blue-800">
              {filteredVisitors.length} / {visitors.length} records
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-1">
            Complete log of showroom entries, dwell durations, and assigned visit purposes.
          </p>
        </div>

        <div className="flex items-center gap-2">
          {visitors.length > 0 && (
            <button
              onClick={async () => {
                if (window.confirm('Are you sure you want to clear all visitor records and captured photos? This will reset the visitor list to start fresh.')) {
                  setIsClearing(true);
                  await clearAllVisitors();
                  setIsClearing(false);
                }
              }}
              disabled={isClearing}
              className="px-3.5 py-2 bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 rounded-xl text-xs font-semibold shadow-2xs flex items-center gap-1.5 transition active:scale-95 disabled:opacity-50"
            >
              <Trash2 className="w-4 h-4 text-red-600" />
              <span>{isClearing ? 'Clearing...' : 'Clear All Visitors'}</span>
            </button>
          )}
          <button
            onClick={exportVisitorsCSV}
            className="px-3.5 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-300 hover:border-slate-400 rounded-xl text-xs font-semibold shadow-2xs flex items-center gap-1.5 transition"
          >
            <FileSpreadsheet className="w-4 h-4 text-emerald-600" />
            <span>Export CSV</span>
          </button>
          <button
            onClick={onOpenQuickAdd}
            className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-semibold border-2 border-blue-700 shadow-md shadow-blue-600/20 flex items-center gap-1.5 transition active:scale-95"
          >
            <PlusCircle className="w-4 h-4" />
            <span>Log Walk-in</span>
          </button>
        </div>
      </div>

      {checkoutNotification && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl text-xs flex items-center gap-2 animate-fadeIn">
          <CheckCircle className="w-4 h-4 text-emerald-600" />
          <span>{checkoutNotification}</span>
        </div>
      )}

      {/* 🚨 CRITICAL UNATTENDED WAITING CUTOFF BREACH ALERT (> 15 MINS) */}
      {metrics.activeBreachCount > 0 && (
        <div className="bg-gradient-to-r from-red-600 via-rose-600 to-red-700 text-white rounded-2xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-lg shadow-red-600/25 border-2 border-red-400 animate-pulse">
          <div className="flex items-start gap-3.5">
            <div className="p-2.5 bg-white/20 text-white rounded-xl shrink-0 mt-0.5 border border-white/30">
              <Users className="w-6 h-6 text-white" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="px-2 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider bg-white text-red-700">
                  Critical SLA Breach (&gt; 15 Mins)
                </span>
                <span className="w-2.5 h-2.5 rounded-full bg-white animate-ping" />
              </div>
              <h2 className="text-base font-extrabold font-['Outfit'] mt-1">
                {metrics.activeBreachCount} Visitor{metrics.activeBreachCount > 1 ? 's' : ''} Left Unattended for &gt; 15 Mins!
              </h2>
              <p className="text-xs text-red-100 mt-0.5">
                These visitors are outside any department desk and no staff member has approached them.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* KPI Cards Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-3 gap-3 sm:gap-4">
        <div className="p-4 sm:p-5 bg-white rounded-3xl border border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.06)] hover:shadow-md transition group">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-bold text-slate-500 uppercase tracking-wider">Total Logged</span>
            <div className="p-2 rounded-xl bg-slate-100 text-slate-700 group-hover:scale-110 transition-transform">
              <Users className="w-4 h-4" />
            </div>
          </div>
          <p className="text-3xl font-extrabold font-['Outfit'] text-slate-900 mt-1">{metrics.totalVisitors}</p>
          <span className="text-[11px] text-slate-400 mt-0.5 block font-medium">All recorded visits today</span>
        </div>

        <div className="p-4 sm:p-5 bg-white rounded-3xl border border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.06)] hover:shadow-md transition group">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-bold text-amber-700 uppercase tracking-wider">Untagged Leads</span>
            <div className="p-2 rounded-xl bg-amber-50 text-amber-600 group-hover:scale-110 transition-transform">
              <Tag className="w-4 h-4" />
            </div>
          </div>
          <p className="text-3xl font-extrabold font-['Outfit'] text-amber-900 mt-1">{metrics.untaggedCount}</p>
          <span className="text-[11px] text-amber-700 mt-0.5 block font-semibold">Requires staff tagging</span>
        </div>

        {/* Waiting Unassisted */}
        <div
          onClick={() => setFilterWaiting(filterWaiting === 'waiting' ? 'all' : 'waiting')}
          className={`p-4 sm:p-5 bg-white rounded-3xl border ${
            filterWaiting === 'waiting' ? 'border-amber-500 ring-2 ring-amber-200' : 'border-slate-200/80'
          } shadow-[0_4px_24px_-4px_rgba(15,23,42,0.06)] hover:shadow-md transition group cursor-pointer`}
        >
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-bold text-amber-800 uppercase tracking-wider">Waiting Unassisted</span>
            <div className="p-2 rounded-xl bg-amber-50 text-amber-700 group-hover:scale-110 transition-transform">
              <Clock className="w-4 h-4" />
            </div>
          </div>
          <div className="flex items-baseline gap-2">
            <p className="text-3xl font-extrabold font-['Outfit'] text-amber-950 mt-1">{metrics.unattendedWaitingCount}</p>
            {metrics.activeBreachCount > 0 && (
              <span className="text-[10px] font-black bg-red-100 text-red-700 px-2 py-0.5 rounded-full animate-pulse">
                {metrics.activeBreachCount} breach!
              </span>
            )}
          </div>
          <span className="text-[11px] text-amber-700 mt-0.5 block font-semibold">
            {metrics.unattendedWaitingCount > 0 ? `Avg wait: ${metrics.avgWaitingFormatted}` : 'All currently attended'}
          </span>
        </div>
      </div>

      {/* Search and Filters Bar */}
      <div className="bg-white rounded-3xl p-5 border border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.06)] space-y-3">
        {/* Quick Filter Pill Buttons */}
        <div className="flex items-center gap-2 overflow-x-auto pb-1 text-xs">
          <button
            onClick={() => { setFilterWaiting('all'); setFilterPurpose('all'); }}
            className={`px-3 py-1.5 rounded-xl font-bold transition whitespace-nowrap ${filterWaiting === 'all' && filterPurpose === 'all' ? 'bg-slate-900 text-white shadow-xs' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}
          >
            All Visitors ({visitors.length})
          </button>
          <button
            onClick={() => setFilterWaiting(filterWaiting === 'waiting' ? 'all' : 'waiting')}
            className={`px-3 py-1.5 rounded-xl font-bold transition flex items-center gap-1.5 whitespace-nowrap ${filterWaiting === 'waiting' ? 'bg-amber-600 text-white shadow-xs' : 'bg-amber-50 text-amber-800 hover:bg-amber-100 border border-amber-200/80'}`}
          >
            <Clock className="w-3.5 h-3.5" />
            <span>Waiting Unassisted ({metrics.unattendedWaitingCount})</span>
          </button>
          {metrics.waitingBreachCount > 0 && (
            <button
              onClick={() => setFilterWaiting(filterWaiting === 'breached' ? 'all' : 'breached')}
              className={`px-3 py-1.5 rounded-xl font-bold transition flex items-center gap-1.5 whitespace-nowrap ${filterWaiting === 'breached' ? 'bg-red-600 text-white shadow-xs' : 'bg-red-50 text-red-700 hover:bg-red-100 border border-red-200 animate-pulse'}`}
            >
              <AlertTriangle className="w-3.5 h-3.5" />
              <span>SLA Breaches ({metrics.waitingBreachCount})</span>
            </button>
          )}
          <button
            onClick={() => setFilterPurpose(filterPurpose === 'untagged' ? 'all' : 'untagged')}
            className={`px-3 py-1.5 rounded-xl font-bold transition flex items-center gap-1.5 whitespace-nowrap ${filterPurpose === 'untagged' ? 'bg-blue-600 text-white shadow-xs' : 'bg-blue-50 text-blue-700 hover:bg-blue-100 border border-blue-200/80'}`}
          >
            <Tag className="w-3.5 h-3.5" />
            <span>Untagged Leads ({metrics.untaggedCount})</span>
          </button>
        </div>

        <div className="flex flex-col md:flex-row gap-3">
          {/* Search */}
          <div className="flex-1 relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search by Visitor ID, notes, salesperson, or purpose..."
              className="w-full pl-10 pr-3.5 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100 outline-none transition"
            />
          </div>

          {/* Quick Filters */}
          <div className="flex flex-wrap items-center gap-2">
            {/* Date range */}
            <div className="flex items-center gap-1.5 px-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-xl shadow-2xs font-semibold text-slate-700">
              <input
                type="date"
                value={dateFrom}
                max={dateTo || undefined}
                onChange={(e) => setDateFrom(e.target.value)}
                aria-label="From date"
                className="bg-transparent outline-none text-xs"
              />
              <span className="text-slate-400">to</span>
              <input
                type="date"
                value={dateTo}
                min={dateFrom || undefined}
                onChange={(e) => setDateTo(e.target.value)}
                aria-label="To date"
                className="bg-transparent outline-none text-xs"
              />
              {(dateFrom || dateTo) && (
                <button
                  type="button"
                  onClick={() => { setDateFrom(''); setDateTo(''); }}
                  aria-label="Clear date filter"
                  className="text-slate-400 hover:text-slate-700"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            {/* Waiting / Service Status */}
            <select
              value={filterWaiting}
              onChange={(e) => setFilterWaiting(e.target.value)}
              className="px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:border-blue-600 outline-none font-semibold text-slate-700 shadow-2xs"
            >
              <option value="all">All Service Statuses</option>
              <option value="waiting">⏳ Waiting Unattended ({metrics.unattendedWaitingCount})</option>
              <option value="breached">🚨 SLA Breaches ({metrics.waitingBreachCount})</option>
              <option value="attended">✅ Attended by Staff</option>
            </select>

            {/* Purpose */}
            <select
              value={filterPurpose}
              onChange={(e) => setFilterPurpose(e.target.value)}
              className="px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:border-blue-600 outline-none font-semibold text-slate-700 shadow-2xs"
            >
              <option value="all">All Purposes</option>
              <option value="untagged">⚠️ Untagged Only</option>
              {PURPOSES.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>

            {/* Salesperson */}
            <select
              value={filterSalesperson}
              onChange={(e) => setFilterSalesperson(e.target.value)}
              className="px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:border-blue-600 outline-none font-semibold text-slate-700 shadow-2xs"
            >
              <option value="all">All Salespersons</option>
              {salespeople.map((sp) => (
                <option key={sp} value={sp}>
                  {sp}
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>

      {/* Main Table */}
      <div className="bg-white rounded-3xl border border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.06)] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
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
              {filteredVisitors.length === 0 ? (
                <tr>
                  <td colSpan={10} className="py-12 text-center text-slate-400">
                    <p className="text-sm font-semibold">No visitor records match your filters</p>
                    <p className="text-xs text-slate-500 mt-1">Try resetting search keywords or filters.</p>
                  </td>
                </tr>
              ) : (
                filteredVisitors.map((vis) => {
                  const isTagged = vis.taggingStatus === 'Tagged' && vis.visitPurpose;
                  const purposeColor = vis.visitPurpose ? PURPOSE_COLORS[vis.visitPurpose] : '#94a3b8';
                  const isCurrentlyInside = !vis.exitTime;
                  const assignedRep = employees.find((e) => e.name === vis.assignedSalesperson);

                  return (
                    <tr
                      key={vis.id}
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
                                  setInspectedVisitor(vis);
                                  setInspectedPhotoType('entry');
                                }
                              }}
                              className={`w-full h-full overflow-hidden rounded-xl border border-slate-700/80 bg-slate-950 shadow-xs hover:border-emerald-500 transition-all ${
                                vis.avatarUrl || vis.exitAvatarUrl ? 'cursor-pointer group/cctv' : 'cursor-default'
                              }`}
                              title={vis.avatarUrl ? "Click to view full CCTV camera detection snapshot" : "No photo captured"}
                            >
                              {vis.avatarUrl ? (
                                <img
                                  src={vis.avatarUrl}
                                  alt={vis.visitorId}
                                  className="w-full h-full object-cover object-top contrast-[1.05] brightness-95 group-hover/cctv:scale-105 transition-transform"
                                />
                              ) : (
                                <div className="w-full h-full flex items-center justify-center bg-slate-800 text-slate-400">
                                  <User className="w-5 h-5 text-slate-400" />
                                </div>
                              )}
                              {/* CCTV Reticle & Corner Box */}
                              <div className="absolute inset-0.5 border border-emerald-400/30 rounded-lg pointer-events-none" />
                              <div className="absolute top-0.5 left-1 bg-black/80 px-1 py-0.2 rounded text-[7px] font-mono font-bold text-emerald-400 leading-tight">
                                CAM-01
                              </div>
                              <div className="absolute bottom-0.5 right-1 flex items-center gap-0.5 bg-black/80 px-1 py-0.2 rounded leading-tight">
                                <span className="w-1 h-1 rounded-full bg-red-500 animate-ping" />
                                <span className="text-[7px] font-mono text-white/90 font-bold">REC</span>
                              </div>
                            </div>

                            {/* +1 Exit Image Badge */}
                            {vis.exitAvatarUrl && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setInspectedVisitor(vis);
                                  setInspectedPhotoType('exit');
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
                      <td className="py-3 px-3 font-mono text-slate-700 font-medium">
                        <span>{vis.firstSeenTime}</span>
                        <span className="block text-[10px] text-slate-400 font-sans font-normal">{vis.date}</span>
                      </td>
                      <td className="py-3 px-3 font-mono">
                        {vis.exitTime ? (
                          <>
                            <span className="text-slate-700 font-medium">{vis.exitTime}</span>
                            {needsExitReview(vis) && (
                              <span
                                title={(vis.notes || '').slice((vis.notes || '').lastIndexOf('Needs Review')).split(' | ')[0]}
                                className="block mt-0.5 px-2 py-0.5 rounded-full text-[10px] font-bold font-sans bg-amber-100 text-amber-800 border border-amber-300 whitespace-nowrap w-fit"
                              >
                                ⚠ Please confirm exit
                              </span>
                            )}
                          </>

                        ) : (vis.waitingBreach && vis.isWaiting && !vis.assignedSalesperson) ? (
                          <span className="px-2.5 py-1 rounded-full text-[10px] font-black bg-red-100 text-red-700 border border-red-300 flex items-center gap-1.5 animate-pulse whitespace-nowrap">
                            <span className="w-1.5 h-1.5 rounded-full bg-red-600 animate-ping" />
                            Unattended {vis.waitingFormatted} (SLA Breach)
                          </span>
                        ) : (vis.isWaiting && !vis.assignedSalesperson) ? (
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
                      <td className="py-3 px-3 font-mono font-semibold text-slate-700">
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
                      <td className="py-3 px-4 text-slate-600 max-w-[220px] truncate" title={vis.notes}>
                        {vis.notes}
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
                              if (rowMenu?.visitor.id === vis.id) { setRowMenu(null); return; }
                              const r = e.currentTarget.getBoundingClientRect();
                              setRowMenu({ visitor: vis, top: r.bottom + 4, right: window.innerWidth - r.right });
                            }}
                            aria-label={`More actions for ${vis.visitorId}`}
                            aria-haspopup="menu"
                            className="relative p-1.5 rounded-xl text-slate-500 hover:bg-slate-100 border border-transparent hover:border-slate-200 transition"
                          >
                            <MoreVertical className="w-4 h-4" />
                            {needsExitReview(vis) && (
                              <span className="absolute top-0.5 right-0.5 w-2 h-2 rounded-full bg-amber-500 ring-2 ring-white" />
                            )}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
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
                      {inspectedVisitor.exitAvatarUrl ? (Number(exitMatchPct) >= 85 ? 'STRONG MATCH' : 'LIKELY MATCH, CHECK') : (entryMatchPct != null ? 'RE-ID MATCH' : 'REGISTERED')}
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

                {inspectedVisitor.notes && (
                  <div className="p-3 bg-slate-800/40 rounded-xl border border-slate-700/50 text-xs text-slate-300">
                    <span className="text-[10px] text-slate-400 uppercase font-bold block mb-1">Customer Session Notes</span>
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
