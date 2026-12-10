import React, { useState, useMemo, useEffect, useCallback, useRef, memo } from 'react';
import { useShowroom } from '../../context/ShowroomContext';
import { VisitorRecord, Employee } from '../../types';
import {
  Search,
  FileSpreadsheet,
  PlusCircle,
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
  BadgeCheck,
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
// Most recent entry first, so a visitor who just came back moves to the top like a new arrival.
const latestEntryMs = (v: VisitorRecord): number => {
  const t = v.latestEntryAt ? Date.parse(v.latestEntryAt) : NaN;
  return Number.isNaN(t) ? 0 : t;
};
const byLatestEntry = (a: VisitorRecord, b: VisitorRecord): number =>
  latestEntryMs(b) - latestEntryMs(a) || b.visitorId.localeCompare(a.visitorId, undefined, { numeric: true });

const needsExitReview = (v: { exitTime: string | null; notes?: string }) => {
  const n = v.notes || '';
  return Boolean(v.exitTime) && n.lastIndexOf('Needs Review') > n.lastIndexOf('Exit Match');
};

// How sure the system is that the exit photo is this visitor, in plain words for staff.
// The score is not a probability (a correct body match scored 88% and a wrong one 85%), so the label
// comes from HOW the match was made, and the raw numbers stay in a tooltip.
type ExitLevel = 'confirmed' | 'likely' | 'guess';
interface ExitVerdict {
  level: ExitLevel;
  label: string;
  reason: string;
  byStaff: boolean;
  scoreDetail: string;
}

const getExitVerdict = (v: { exitTime: string | null; exitAvatarUrl?: string; notes?: string }): ExitVerdict | null => {
  // Only camera-recorded exits are matched; a manual checkout or a timeout has no exit photo.
  if (!v.exitTime || !v.exitAvatarUrl) return null;
  const n = v.notes || '';
  const idx = n.lastIndexOf('Exit Match');
  const m = idx >= 0 ? /Exit Match:\s*([0-9.]+)\s*%(?:\s*\(([^)]+)\))?/i.exec(n.slice(idx)) : null;
  const score = m ? Math.round(parseFloat(m[1])) : null;
  const breakdown = m?.[2] || '';
  const scoreDetail = score == null ? 'No score recorded' : `Score ${score}%${breakdown ? ` (${breakdown})` : ''}`;

  if (n.lastIndexOf('Exit confirmed by staff') > idx) {
    return { level: 'confirmed', label: 'Confirmed by staff', byStaff: true, scoreDetail,
      reason: 'A staff member checked the entry and exit photos and confirmed it is the same person.' };
  }
  if (score == null) {
    return { level: 'guess', label: 'Best guess', byStaff: false, scoreDetail,
      reason: 'No match details were recorded for this exit. Please compare the two photos.' };
  }
  const flagged = needsExitReview(v);
  // Moved by the backend's delayed recheck (exit_recheck_service.py, which mirrors these levels).
  if (/Recheck/i.test(breakdown)) {
    return { level: 'likely', label: 'Likely', byStaff: false, scoreDetail,
      reason: 'Corrected by the automatic recheck: a later exit photo matched this visitor better.' };
  }
  if (/Only Candidate/i.test(breakdown)) {
    return { level: 'guess', label: 'Best guess', byStaff: false, scoreDetail,
      reason: '' };
  }
  if (/Continuous Track/i.test(breakdown)) {
    return flagged
      ? { level: 'likely', label: 'Likely', byStaff: false, scoreDetail,
          reason: 'The camera followed this person from entry to exit, but the two photos look different. '
            + 'The camera may have mixed up two people.' }
      : { level: 'confirmed', label: 'Confirmed', byStaff: false, scoreDetail,
          reason: 'The camera followed this person all the way from entry to exit without losing them.' };
  }
  if (/Face Sim/i.test(breakdown)) {
    return score >= 52 && !flagged
      ? { level: 'confirmed', label: 'Confirmed', byStaff: false, scoreDetail,
          reason: 'Their face matched the entry photo.' }
      : { level: 'likely', label: 'Likely', byStaff: false, scoreDetail,
          reason: 'Their face looked somewhat like the entry photo, but not clearly enough to be sure.' };
  }
  return { level: 'likely', label: 'Likely', byStaff: false, scoreDetail,
    reason: '' };
};

const EXIT_LEVEL_STYLE: Record<ExitLevel, { text: string; border: string; badge: string; icon: string }> = {
  confirmed: { text: 'text-emerald-400', border: 'border-emerald-500/40', badge: 'bg-emerald-950/90 border-emerald-400/50 text-emerald-300', icon: '✅' },
  likely: { text: 'text-yellow-300', border: 'border-yellow-500/40', badge: 'bg-yellow-950/90 border-yellow-400/50 text-yellow-200', icon: '🟡' },
  guess: { text: 'text-orange-400', border: 'border-orange-500/50', badge: 'bg-orange-950/90 border-orange-400/50 text-orange-200', icon: '🟠' },
};

export const VisitorsView: React.FC<VisitorsViewProps> = ({ onTagVisitor, onOpenQuickAdd }) => {
  const { visitors, checkoutVisitor, undoVisitorExit, confirmVisitorExit, mergeVisitors, exportVisitorsCSV, clearAllVisitors, clearVisitorsForDay, deleteVisitor, markVisitorAsEmployee, employees, waitingConfig, activePurposes, purposeColorMap, ensureVisitorHistoryFrom } = useShowroom();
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
  // "Clear" dialog: delete everything, or only one IST day
  const [isClearDialogOpen, setIsClearDialogOpen] = useState(false);
  const [clearMode, setClearMode] = useState<'day' | 'all'>('day');
  const [clearDay, setClearDay] = useState<string>(() => getIstDateStr(0));
  const [clearError, setClearError] = useState<string | null>(null);
  const [logShowImages, setLogShowImages] = useState(false);

  // Entry re-ID score, and how sure we are the exit photo is this visitor (plain-language verdict)
  const entryMatchPct = inspectedVisitor?.confidenceScore != null ? Math.round(inspectedVisitor.confidenceScore * 100) : null;
  // Read the verdict from the live list record so the card updates right after a staff confirm.
  const exitVerdict = useMemo(() => {
    if (!inspectedVisitor) return null;
    return getExitVerdict(visitors.find((v) => v.id === inspectedVisitor.id) ?? inspectedVisitor);
  }, [visitors, inspectedVisitor]);
  const [exitActionBusy, setExitActionBusy] = useState(false);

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
    const activeBreaches: VisitorRecord[] = [];

    for (const v of dayScopedVisitors) {
      if (!v.visitPurpose) untagged++;
      const isUnattended = Boolean(v.isWaiting && !v.exitTime && !v.assignedSalesperson);
      const isBreached = Boolean(v.waitingBreach || (v.waitingSeconds || 0) >= slaCutoffSec);
      if (isUnattended) {
        unattendedWaiting++;
        totalWaitSec += v.waitingSeconds || 0;
        if (isBreached) {
          activeBreachCount++;
          activeBreaches.push(v);
        }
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
      activeBreaches: activeBreaches.sort((a, b) => (b.waitingSeconds || 0) - (a.waitingSeconds || 0)),
      avgWaitingFormatted,
    };
  }, [dayScopedVisitors, slaCutoffSec]);

  // Long-wait notice: staff can dismiss it; it comes back only when a NEW
  // visitor crosses the cutoff (dismissed IDs persist for the browser session).
  const [dismissedWaitIds, setDismissedWaitIds] = useState<string[]>(() => {
    try { return JSON.parse(sessionStorage.getItem('visitors.dismissedWaitIds') || '[]'); } catch { return []; }
  });
  const undismissedWaits = useMemo(
    () => dayStats.activeBreaches.filter((v) => !dismissedWaitIds.includes(v.id)),
    [dayStats.activeBreaches, dismissedWaitIds],
  );
  const dismissWaitNotice = () => {
    const ids = Array.from(new Set([...dismissedWaitIds, ...dayStats.activeBreaches.map((v) => v.id)]));
    setDismissedWaitIds(ids);
    try { sessionStorage.setItem('visitors.dismissedWaitIds', JSON.stringify(ids)); } catch { /* storage unavailable */ }
  };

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
            (v.customerName && v.customerName.toLowerCase().includes(q)) ||
            (v.customerPhone && v.customerPhone.toLowerCase().includes(q)) ||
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
      .sort(byLatestEntry);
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

  // Ref keeps the row callback stable so memoized rows don't re-render when the context changes.
  const deleteVisitorRef = useRef(deleteVisitor);
  useEffect(() => { deleteVisitorRef.current = deleteVisitor; }, [deleteVisitor]);
  const handleDeleteVisitor = useCallback(async (vis: VisitorRecord) => {
    if (!window.confirm(`Delete visitor ${vis.visitorId}${vis.date ? ` (${vis.date})` : ''} and its photos? This cannot be undone.`)) return;
    const ok = await deleteVisitorRef.current(vis.id);
    setCheckoutNotification(ok ? `Visitor ${vis.visitorId} deleted.` : `Could not delete ${vis.visitorId}.`);
    setTimeout(() => setCheckoutNotification(null), 3000);
  }, []);

  const openClearDialog = () => {
    setClearMode('day');
    setClearDay(dayTab === 'yesterday' ? yesterdayStr : dayTab === 'custom' && dateFrom && dateFrom === dateTo ? dateFrom : todayStr);
    setClearError(null);
    setIsClearDialogOpen(true);
  };

  const handleConfirmClear = async () => {
    setIsClearing(true);
    setClearError(null);
    if (clearMode === 'all') {
      await clearAllVisitors();
      setIsClearing(false);
      setIsClearDialogOpen(false);
      setCheckoutNotification('All visitor records and photos cleared.');
    } else {
      const n = await clearVisitorsForDay(clearDay);
      setIsClearing(false);
      if (n === null) {
        setClearError('Could not delete visitors for that day. Is the backend running?');
        return;
      }
      setIsClearDialogOpen(false);
      setCheckoutNotification(`Deleted ${n} visitor record${n === 1 ? '' : 's'} from ${clearDay}.`);
    }
    setTimeout(() => setCheckoutNotification(null), 3500);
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

  // Staff correction: this "visitor" is really an employee whose face wasn't recognised at the entry line.
  const [staffSource, setStaffSource] = useState<VisitorRecord | null>(null);
  const [staffEmployeeId, setStaffEmployeeId] = useState('');
  const [staffError, setStaffError] = useState<string | null>(null);
  const [isMarkingStaff, setIsMarkingStaff] = useState(false);

  const closeMarkStaff = () => {
    setStaffSource(null);
    setStaffEmployeeId('');
    setStaffError(null);
  };

  const handleMarkStaff = async () => {
    if (!staffSource || !staffEmployeeId) return;
    const emp = employees.find((e) => e.id === staffEmployeeId);
    setIsMarkingStaff(true);
    setStaffError(null);
    const result = await markVisitorAsEmployee(staffSource.id, staffEmployeeId);
    setIsMarkingStaff(false);
    if (!result.ok) {
      setStaffError(result.error || 'Could not mark as employee.');
      return;
    }
    setCheckoutNotification(`${staffSource.visitorId} marked as ${emp?.name ?? staffEmployeeId}. Removed from visitor counts.`);
    setTimeout(() => setCheckoutNotification(null), 4000);
    closeMarkStaff();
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

  const toggleWaiting = (value: string) => { setFilterWaiting(filterWaiting === value ? 'all' : value); setCurrentPage(1); };
  const statusCells = [
    {
      key: 'all', label: 'All visits', count: dayStats.total, tone: 'text-slate-900',
      bar: 'bg-slate-900', activeBg: 'bg-slate-50', active: !hasActiveFilters,
      hint: dayTab === 'today' ? 'Today' : dayTab === 'yesterday' ? 'Yesterday' : 'Selected dates',
      onClick: resetFilters,
    },
    {
      key: 'waiting', label: 'Waiting for staff', count: dayStats.unattendedWaiting, tone: 'text-amber-700',
      bar: 'bg-amber-500', activeBg: 'bg-amber-50', active: filterWaiting === 'waiting',
      hint: dayStats.unattendedWaiting > 0 ? `Average ${dayStats.avgWaitingFormatted}` : 'Nobody waiting',
      onClick: () => toggleWaiting('waiting'),
    },
    {
      key: 'breached', label: `Waited over ${waitingConfig?.slaCutoffMinutes || 15} min`, count: dayStats.waitingBreach, tone: 'text-red-700',
      bar: 'bg-red-600', activeBg: 'bg-red-50', active: filterWaiting === 'breached',
      hint: dayStats.activeBreachCount > 0 ? `${dayStats.activeBreachCount} still waiting` : null,
      onClick: () => toggleWaiting('breached'),
    },
    {
      key: 'attended', label: 'Attended', count: dayStats.total - dayStats.unattendedWaiting, tone: 'text-emerald-700',
      bar: 'bg-emerald-600', activeBg: 'bg-emerald-50', active: filterWaiting === 'attended',
      hint: null,
      onClick: () => toggleWaiting('attended'),
    },
    {
      key: 'untagged', label: 'No purpose tagged', count: dayStats.untagged, tone: 'text-blue-700',
      bar: 'bg-blue-600', activeBg: 'bg-blue-50', active: filterPurpose === 'untagged',
      hint: dayStats.untagged > 0 ? 'Tag before end of day' : 'All tagged',
      onClick: () => { setFilterPurpose(filterPurpose === 'untagged' ? 'all' : 'untagged'); setCurrentPage(1); },
    },
  ];

  return (
    <div className="space-y-4 pb-12">
      {/* Header */}
      <div className="page-header flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold font-['Outfit'] text-slate-900 tracking-tight">Visitors</h1>
          <p className="text-sm text-slate-500 mt-0.5">
            {dayTab === 'today'
              ? `${dayStats.total} ${dayStats.total === 1 ? 'visit' : 'visits'} today, ${dayStats.unattendedWaiting} waiting for staff right now`
              : `${dayStats.total} ${dayStats.total === 1 ? 'visit' : 'visits'} in this period`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {visitors.length > 0 && (
            <button
              type="button"
              onClick={openClearDialog}
              disabled={isClearing}
              className="px-3 py-2 rounded-lg text-sm font-medium text-slate-600 hover:text-red-700 hover:bg-red-50 transition disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-red-600"
            >
              {isClearing ? 'Clearing…' : 'Clear records…'}
            </button>
          )}
          <button
            type="button"
            onClick={exportVisitorsCSV}
            className="px-3 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-300 rounded-lg text-sm font-medium flex items-center gap-1.5 transition focus-visible:outline-2 focus-visible:outline-blue-600"
          >
            <FileSpreadsheet className="w-4 h-4 text-slate-500" />
            Export CSV
          </button>
          <button
            type="button"
            onClick={onOpenQuickAdd}
            className="px-3.5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-semibold flex items-center gap-1.5 transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
          >
            <PlusCircle className="w-4 h-4" />
            Log walk-in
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
          <div className="px-3 py-1.5 text-xs font-medium text-slate-400">{rowMenu.visitor.visitorId}</div>
          <button
            role="menuitem"
            onClick={() => { const v = rowMenu.visitor; setRowMenu(null); onTagVisitor(v); }}
            className="w-full flex items-center gap-2 px-3 py-2 text-left font-semibold text-slate-700 hover:bg-slate-50"
          >
            <Pencil className="w-3.5 h-3.5 text-slate-500" />
            Edit purpose &amp; staff
          </button>
          {(needsExitReview(rowMenu.visitor) || (getExitVerdict(rowMenu.visitor)?.level ?? 'confirmed') !== 'confirmed') && (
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
          <button
            role="menuitem"
            onClick={() => {
              const v = rowMenu.visitor;
              setRowMenu(null);
              setStaffSource(v);
              setStaffEmployeeId('');
              setStaffError(null);
            }}
            className="w-full flex items-center gap-2 px-3 py-2 text-left font-semibold text-slate-700 hover:bg-slate-50"
          >
            <BadgeCheck className="w-3.5 h-3.5 text-slate-500" />
            <span>
              Mark as employee
              <span className="block text-[10px] font-normal text-slate-400">Staff member counted as a visitor</span>
            </span>
          </button>
          <div className="my-1 border-t border-slate-100" />
          <button
            role="menuitem"
            onClick={() => { const v = rowMenu.visitor; setRowMenu(null); handleDeleteVisitor(v); }}
            className="w-full flex items-center gap-2 px-3 py-2 text-left font-semibold text-red-700 hover:bg-red-50"
          >
            <Trash2 className="w-3.5 h-3.5" />
            Delete visitor
          </button>
        </div>
      )}

      {/* Clear visitors: one day or everything */}
      {isClearDialogOpen && (() => {
        const dayCount = visitors.filter((v) => (v.date || todayStr) === clearDay).length;
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" onClick={() => !isClearing && setIsClearDialogOpen(false)}>
            <div
              role="dialog"
              aria-label="Clear visitors"
              className="w-full max-w-md bg-white rounded-2xl shadow-xl border border-slate-200 p-5 space-y-4"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                    <Trash2 className="w-4 h-4 text-red-600" />
                    Clear visitor records
                  </h3>
                  <p className="text-xs text-slate-500 mt-1">Records and their captured photos are deleted permanently.</p>
                </div>
                <button onClick={() => setIsClearDialogOpen(false)} disabled={isClearing} className="p-1 rounded-lg hover:bg-slate-100 text-slate-500" aria-label="Close">
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="space-y-2">
                <label className={`flex items-start gap-3 p-3 rounded-xl border cursor-pointer transition ${clearMode === 'day' ? 'border-blue-500 bg-blue-50' : 'border-slate-200 hover:bg-slate-50'}`}>
                  <input type="radio" name="clear-mode" className="accent-blue-600 mt-0.5" checked={clearMode === 'day'} onChange={() => setClearMode('day')} />
                  <div className="flex-1 space-y-2">
                    <div>
                      <span className="text-sm font-bold text-slate-900 block">Delete a particular day</span>
                      <span className="text-[11px] text-slate-500">Only visitors whose visit started on the chosen date.</span>
                    </div>
                    <input
                      type="date"
                      value={clearDay}
                      max={todayStr}
                      onChange={(e) => { setClearDay(e.target.value); setClearMode('day'); }}
                      aria-label="Day to delete"
                      className="px-2.5 py-1.5 text-xs bg-white border border-slate-200 rounded-xl focus:border-blue-600 outline-none font-semibold text-slate-700"
                    />
                    {clearDay && (
                      <span className="block text-[11px] text-slate-600">
                        {dayCount} visitor{dayCount === 1 ? '' : 's'} loaded for this day
                      </span>
                    )}
                  </div>
                </label>
                <label className={`flex items-start gap-3 p-3 rounded-xl border cursor-pointer transition ${clearMode === 'all' ? 'border-red-500 bg-red-50' : 'border-slate-200 hover:bg-slate-50'}`}>
                  <input type="radio" name="clear-mode" className="accent-red-600 mt-0.5" checked={clearMode === 'all'} onChange={() => setClearMode('all')} />
                  <div>
                    <span className="text-sm font-bold text-slate-900 block">Delete all visitors</span>
                    <span className="text-[11px] text-slate-500">Every visitor on every day, plus footfall counts and all snapshots.</span>
                  </div>
                </label>
              </div>

              {clearError && (
                <div className="flex items-start gap-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-xl p-2.5">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-px" />
                  <span>{clearError}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                <button onClick={() => setIsClearDialogOpen(false)} disabled={isClearing} className="px-3 py-1.5 rounded-xl text-xs font-bold text-slate-700 border border-slate-300 hover:bg-slate-100">
                  Cancel
                </button>
                <button
                  onClick={handleConfirmClear}
                  disabled={isClearing || (clearMode === 'day' && !clearDay)}
                  className="px-3 py-1.5 rounded-xl text-xs font-bold text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {isClearing ? 'Deleting…' : clearMode === 'all' ? 'Delete all visitors' : `Delete visitors from ${clearDay}`}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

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

      {/* Mark a visitor record as an employee */}
      {staffSource && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" onClick={() => !isMarkingStaff && closeMarkStaff()}>
          <div
            role="dialog"
            aria-label="Mark as employee"
            className="w-full max-w-lg bg-white rounded-2xl shadow-xl border border-slate-200 p-5 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                {staffSource.avatarUrl ? (
                  <img src={staffSource.avatarUrl} alt={staffSource.visitorId} className="w-12 h-16 rounded-lg object-cover border border-slate-200 shrink-0" />
                ) : (
                  <div className="w-12 h-16 rounded-lg bg-slate-100 flex items-center justify-center shrink-0">
                    <User className="w-5 h-5 text-slate-400" />
                  </div>
                )}
                <div>
                  <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                    <BadgeCheck className="w-4 h-4 text-blue-600" />
                    Mark as employee
                  </h3>
                  <p className="text-xs text-slate-500 mt-1">
                    Which employee is <span className="font-mono font-bold text-slate-800">{staffSource.visitorId}</span>{' '}
                    ({staffSource.firstSeenTime} → {staffSource.exitTime || 'inside'})? The record is removed from
                    visitors, footfall and reports. Attendance is not changed.
                  </p>
                </div>
              </div>
              <button onClick={closeMarkStaff} disabled={isMarkingStaff} className="p-1 rounded-lg hover:bg-slate-100 text-slate-500" aria-label="Close">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="max-h-72 overflow-y-auto space-y-1.5 pr-1">
              {employees.length === 0 ? (
                <p className="text-xs text-slate-500 py-6 text-center">No employees registered.</p>
              ) : (
                [...employees]
                  .sort((a, b) => a.name.localeCompare(b.name))
                  .map((emp) => (
                    <label
                      key={emp.id}
                      className={`flex items-center gap-3 p-2 rounded-xl border cursor-pointer transition ${
                        staffEmployeeId === emp.id ? 'border-blue-500 bg-blue-50' : 'border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      <input
                        type="radio"
                        name="staff-employee"
                        className="accent-blue-600"
                        checked={staffEmployeeId === emp.id}
                        onChange={() => setStaffEmployeeId(emp.id)}
                      />
                      {emp.avatarUrl ? (
                        <img src={emp.avatarUrl} alt={emp.name} className="w-10 h-10 rounded-full object-cover border border-slate-200 shrink-0" />
                      ) : (
                        <div className="w-10 h-10 rounded-full bg-slate-100 flex items-center justify-center shrink-0">
                          <User className="w-4 h-4 text-slate-400" />
                        </div>
                      )}
                      <div className="min-w-0">
                        <span className="font-bold text-sm text-slate-900 block">{emp.name}</span>
                        <span className="text-[11px] text-slate-500">{emp.id} · {emp.role}</span>
                      </div>
                    </label>
                  ))
              )}
            </div>

            {staffError && (
              <div className="flex items-start gap-2 text-xs text-red-700 bg-red-50 border border-red-200 rounded-xl p-2.5">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-px" />
                <span>{staffError}</span>
              </div>
            )}

            <div className="flex items-center justify-between gap-3 pt-1">
              <p className="text-[10px] text-slate-400">Can't be undone here. Photos are kept for audit.</p>
              <div className="flex gap-2">
                <button onClick={closeMarkStaff} disabled={isMarkingStaff} className="px-3 py-1.5 rounded-xl text-xs font-bold text-slate-700 border border-slate-300 hover:bg-slate-100">
                  Cancel
                </button>
                <button
                  onClick={handleMarkStaff}
                  disabled={!staffEmployeeId || isMarkingStaff}
                  className="px-3 py-1.5 rounded-xl text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {isMarkingStaff ? 'Saving…' : 'Mark as employee'}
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

      {/* Long-wait notice: compact, names who is waiting, dismissible */}
      {dayTab === 'today' && undismissedWaits.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3.5 py-2.5 rounded-xl border border-amber-300 bg-amber-50 text-amber-900 text-xs">
          <Clock className="w-4 h-4 text-amber-600 shrink-0" />
          <span className="font-semibold">
            {undismissedWaits.length === 1
              ? '1 visitor has'
              : `${undismissedWaits.length} visitors have`}{' '}
            been waiting over {waitingConfig?.slaCutoffMinutes || 15} min with no staff assigned
          </span>
          <span className="text-amber-700 truncate">
            {undismissedWaits.slice(0, 3).map((v) => `${v.visitorId} (${v.waitingFormatted})`).join(', ')}
            {undismissedWaits.length > 3 ? ` +${undismissedWaits.length - 3} more` : ''}
          </span>
          <div className="flex items-center gap-1.5 ml-auto">
            <button
              type="button"
              onClick={() => { setFilterWaiting('breached'); setCurrentPage(1); }}
              className="px-2.5 py-1 rounded-lg bg-amber-600 text-white hover:bg-amber-700 font-bold transition"
            >
              Show them
            </button>
            <button
              type="button"
              onClick={dismissWaitNotice}
              className="px-2.5 py-1 rounded-lg text-amber-800 hover:bg-amber-100 font-semibold transition"
              title="Hide until another visitor passes the wait limit"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Status strip: each cell is a count AND the filter for it */}
      <div
        role="group"
        aria-label="Filter visitors by status"
        className="grid grid-cols-2 sm:grid-cols-5 bg-white rounded-xl border border-slate-200 overflow-hidden divide-x divide-y sm:divide-y-0 divide-slate-200"
      >
        {statusCells.map((cell) => (
          <button
            key={cell.key}
            type="button"
            aria-pressed={cell.active}
            onClick={cell.onClick}
            className={`relative text-left px-4 py-3 transition focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-600 ${
              cell.active ? cell.activeBg : 'hover:bg-slate-50'
            } ${cell.key === 'all' ? 'col-span-2 sm:col-span-1' : ''}`}
          >
            <span className={`absolute inset-x-0 top-0 h-0.5 ${cell.active ? cell.bar : 'bg-transparent'}`} />
            <span className="block text-xs font-medium text-slate-500">{cell.label}</span>
            <span className={`block text-2xl font-bold font-['Outfit'] tabular-nums mt-0.5 ${cell.count > 0 ? cell.tone : 'text-slate-300'}`}>
              {cell.count}
            </span>
            {cell.hint && <span className="block text-xs text-slate-500 mt-0.5 truncate">{cell.hint}</span>}
          </button>
        ))}
      </div>

      {/* Toolbar: period, search, filters */}
      <div className="flex flex-col lg:flex-row lg:items-center gap-2.5">
        <div className="inline-flex items-center p-0.5 rounded-lg bg-slate-100 border border-slate-200 text-sm shrink-0 self-start">
          {(['today', 'yesterday'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              aria-pressed={dayTab === tab}
              onClick={() => handleDayTabChange(tab)}
              className={`px-3 py-1.5 rounded-md font-medium transition whitespace-nowrap focus-visible:outline-2 focus-visible:outline-blue-600 ${
                dayTab === tab ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {tab === 'today' ? 'Today' : 'Yesterday'}
              <span className="ml-1.5 text-slate-400 tabular-nums">{tab === 'today' ? todayCount : yesterdayCount}</span>
            </button>
          ))}
          <div className="relative" ref={customPickerRef}>
            <button
              type="button"
              onClick={() => handleDayTabChange('custom')}
              aria-expanded={isCustomPickerOpen}
              aria-haspopup="dialog"
              className={`px-3 py-1.5 rounded-md font-medium transition flex items-center gap-1.5 whitespace-nowrap focus-visible:outline-2 focus-visible:outline-blue-600 ${
                dayTab === 'custom' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Calendar className="w-3.5 h-3.5" />
              {dayTab === 'custom' && (dateFrom || dateTo) ? `${dateFrom || '…'} to ${dateTo || '…'}` : 'Pick dates'}
            </button>

              {isCustomPickerOpen && (
                <div
                  role="dialog"
                  aria-label="Select custom date range"
                  className="absolute left-0 top-full mt-2 z-30 w-72 bg-white rounded-2xl border border-slate-200 shadow-xl p-3.5 space-y-3"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-semibold text-slate-700">Choose dates</span>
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

        <div className="flex-1 relative min-w-0">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => { setSearchQuery(e.target.value); setCurrentPage(1); }}
            placeholder="Search visitor ID, staff, purpose or notes"
            aria-label="Search visitors"
            className="w-full pl-9 pr-8 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:border-blue-600 focus:ring-2 focus:ring-blue-100 outline-none transition"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => { setSearchQuery(''); setCurrentPage(1); }}
              aria-label="Clear search"
              className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded text-slate-400 hover:text-slate-700"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={filterPurpose}
            onChange={(e) => { setFilterPurpose(e.target.value); setCurrentPage(1); }}
            aria-label="Filter by visit purpose"
            className={`px-2.5 py-2 text-sm bg-white border rounded-lg focus:border-blue-600 outline-none text-slate-700 ${filterPurpose !== 'all' ? 'border-blue-500' : 'border-slate-300'}`}
          >
            <option value="all">Any purpose</option>
            <option value="untagged">Untagged</option>
            {activePurposes.map((p) => (
              <option key={p.id} value={p.label}>{p.label}</option>
            ))}
          </select>
          {(salespeople.length > 0 || filterSalesperson !== 'all') && (
            <select
              value={filterSalesperson}
              onChange={(e) => { setFilterSalesperson(e.target.value); setCurrentPage(1); }}
              aria-label="Filter by staff member"
              className={`px-2.5 py-2 text-sm bg-white border rounded-lg focus:border-blue-600 outline-none text-slate-700 ${filterSalesperson !== 'all' ? 'border-blue-500' : 'border-slate-300'}`}
            >
              <option value="all">Any staff</option>
              {salespeople.map((sp) => (
                <option key={sp} value={sp}>{sp}</option>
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

      {/* Main Table */}
      <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        <div className="overflow-auto max-h-[72vh]">
          <table className="w-full min-w-[860px] text-left text-sm">
            <thead className="sticky top-0 z-10 bg-slate-50 border-b border-slate-200 text-xs font-medium text-slate-500">
              <tr>
                <th scope="col" className="py-2.5 px-4 font-medium">Visitor</th>
                <th scope="col" className="py-2.5 px-3 font-medium">Status</th>
                <th scope="col" className="py-2.5 px-3 font-medium">Purpose</th>
                <th scope="col" className="py-2.5 px-3 font-medium">Staff</th>
                <th scope="col" className="py-2.5 px-3 font-medium text-right">Time inside</th>
                <th scope="col" className="py-2.5 px-3 font-medium">Zone</th>
                <th scope="col" className="py-2.5 px-3 font-medium">Staff notes</th>
                <th scope="col" className="py-2.5 px-4"><span className="sr-only">Actions</span></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {paginatedVisitors.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-14 text-center text-slate-400">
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
                    showDate={dayTab === 'custom'}
                  />
                ))
              )}
            </tbody>
          </table>
        </div>
        {filteredVisitors.length > PAGE_SIZE && (
          <div className="flex flex-col sm:flex-row items-center justify-between gap-2 px-4 py-2.5 border-t border-slate-200 bg-slate-50 text-sm text-slate-600">
            <span>
              <span className="font-semibold text-slate-900 tabular-nums">{(safePage - 1) * PAGE_SIZE + 1}–{Math.min(safePage * PAGE_SIZE, filteredVisitors.length)}</span> of{' '}
              <span className="font-semibold text-slate-900 tabular-nums">{filteredVisitors.length}</span> visitors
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
              <span className="px-2.5 py-1 font-medium text-slate-700 tabular-nums">
                Page {safePage} of {totalPages}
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
                      {inspectedVisitor.visitorId}, {inspectedPhotoType === 'exit' ? 'exit photo' : 'entry photo'}
                    </h3>
                    <p className="text-xs text-slate-400 tabular-nums">
                      {inspectedVisitor.date}, {inspectedPhotoType === 'exit' ? `left ${inspectedVisitor.exitTime || ''}` : `arrived ${inspectedVisitor.firstSeenTime}`}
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
                      Entry {inspectedVisitor.firstSeenTime}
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
                      Exit {inspectedVisitor.exitTime || ''}{exitVerdict ? ` (${exitVerdict.label})` : ''}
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

                  {/* AI Match % Badge Overlay */}
                  <div className="absolute top-3 right-3 z-10 pointer-events-none">
                    <div className={`px-2 py-0.5 rounded-lg text-[11px] font-semibold flex items-center gap-1.5 shadow-lg backdrop-blur-md border ${
                      inspectedPhotoType === 'exit'
                        ? 'bg-blue-600/90 border-blue-400/60 text-white'
                        : 'bg-emerald-950/90 border-emerald-400/50 text-emerald-300'
                    }`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${inspectedPhotoType === 'exit' ? 'bg-current' : 'bg-emerald-400'}`} />
                      {inspectedPhotoType === 'exit'
                        ? (exitVerdict ? `Exit: ${exitVerdict.label}` : 'Exit')
                        : (entryMatchPct != null ? `Returning, ${entryMatchPct}% match` : 'New visitor')}
                    </div>
                  </div>

                </div>

                {/* Entry-exit verdict: how sure we are the exit photo is this visitor, plus staff Yes/No */}
                {exitVerdict ? (
                  <div className={`p-3 rounded-xl border bg-slate-800/90 shadow-sm space-y-2.5 ${EXIT_LEVEL_STYLE[exitVerdict.level].border}`}>
                    <div className="flex items-start justify-between gap-3">
                      <div className="space-y-0.5">
                        <span className="text-slate-400 text-[11px] font-medium block">Is the exit photo this visitor?</span>
                        {exitVerdict.reason && (
                          <p className="text-[11px] text-slate-300 font-medium">{exitVerdict.reason}</p>
                        )}
                      </div>
                      <span
                        title={exitVerdict.scoreDetail}
                        className={`shrink-0 font-extrabold text-sm sm:text-base whitespace-nowrap cursor-help ${EXIT_LEVEL_STYLE[exitVerdict.level].text}`}
                      >
                        {EXIT_LEVEL_STYLE[exitVerdict.level].icon} {exitVerdict.label}
                      </span>
                    </div>
                    {exitVerdict.level === 'likely' ? (
                      <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-700/60">
                        <span className="text-[11px] font-bold text-slate-200">Compare the two photos. Same person?</span>
                        <div className="flex gap-1.5 shrink-0">
                          <button
                            type="button"
                            disabled={exitActionBusy}
                            onClick={async () => {
                              setExitActionBusy(true);
                              await handleConfirmExit(inspectedVisitor.id, inspectedVisitor.visitorId);
                              setExitActionBusy(false);
                            }}
                            title="Yes, same person. Marks this exit as confirmed."
                            className="px-3 py-1 rounded-lg text-xs font-bold bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-50 flex items-center gap-1"
                          >
                            <CheckCircle className="w-3.5 h-3.5" /> Yes
                          </button>
                          <button
                            type="button"
                            disabled={exitActionBusy}
                            onClick={async () => {
                              setExitActionBusy(true);
                              const vis = inspectedVisitor;
                              await handleUndoExit(vis.id, vis.visitorId);
                              setExitActionBusy(false);
                              setInspectedVisitor(null);
                            }}
                            title="No, a different person. Removes this exit and marks the visitor as still inside."
                            className="px-3 py-1 rounded-lg text-xs font-bold bg-slate-700 hover:bg-amber-600 text-white disabled:opacity-50 flex items-center gap-1"
                          >
                            <X className="w-3.5 h-3.5" /> No
                          </button>
                        </div>
                      </div>
                    ) : exitVerdict.level === 'confirmed' && !exitVerdict.byStaff && (
                      <div className="text-right">
                        <button
                          type="button"
                          disabled={exitActionBusy}
                          onClick={async () => {
                            setExitActionBusy(true);
                            const vis = inspectedVisitor;
                            await handleUndoExit(vis.id, vis.visitorId);
                            setExitActionBusy(false);
                            setInspectedVisitor(null);
                          }}
                          className="text-[10px] font-semibold text-slate-400 hover:text-amber-400 underline disabled:opacity-50"
                        >
                          Wrong person? Undo this exit
                        </button>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="p-3 rounded-xl border flex items-center justify-between bg-slate-800/60 border-slate-700/60">
                    <div className="space-y-0.5">
                      <span className="text-slate-400 text-[11px] font-medium flex items-center gap-1.5">
                        <Sparkles className="w-3.5 h-3.5 text-cyan-400" />
                        Entry recognition
                      </span>
                      <p className="text-[11px] text-slate-300 font-medium">
                        {entryMatchPct != null
                          ? 'Matched to an earlier visit by face and clothing.'
                          : 'First visit: no earlier visit to compare with.'}
                      </p>
                    </div>
                    <div className="text-right">
                      <span className="font-extrabold text-lg sm:text-xl tabular-nums text-cyan-400">
                        {entryMatchPct != null ? `${entryMatchPct}%` : 'NEW'}
                      </span>
                      <span className="text-[11px] text-slate-400 block">
                        {entryMatchPct != null ? 'match' : 'visitor'}
                      </span>
                    </div>
                  </div>
                )}

                {/* Telemetry Grid */}
                <div className="grid grid-cols-2 gap-2.5 text-xs">
                  <div className="p-3 bg-slate-800/60 rounded-xl border border-slate-700/60">
                    <span className="text-slate-400 text-[11px] font-medium block">Arrived</span>
                    <p className="font-extrabold text-white tabular-nums mt-0.5">{inspectedVisitor.date}, {inspectedVisitor.firstSeenTime}</p>
                  </div>
                  <div className="p-3 bg-slate-800/60 rounded-xl border border-slate-700/60">
                    <span className="text-slate-400 text-[11px] font-medium block">Left</span>
                    <p className="font-extrabold text-white tabular-nums mt-0.5">
                      {inspectedVisitor.exitTime ? inspectedVisitor.exitTime : `Still inside (${inspectedVisitor.durationMinutes} min)`}
                    </p>
                  </div>
                  <div className="p-3 bg-slate-800/60 rounded-xl border border-slate-700/60">
                    <span className="text-slate-400 text-[11px] font-medium block">Purpose and staff</span>
                    <p className="font-extrabold text-cyan-400 mt-0.5">{inspectedVisitor.visitPurpose || 'Untagged'}</p>
                    <p className="text-[11px] text-slate-300 mt-0.5 font-medium">{inspectedVisitor.assignedSalesperson || 'No staff assigned'}</p>
                  </div>
                  <div className="p-3 bg-slate-800/60 rounded-xl border border-slate-700/60">
                    <span className="text-slate-400 text-[11px] font-medium block">Time in each zone</span>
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
                      <span className="text-slate-400 text-[11px] font-medium">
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
                            { kind: 'Exit', icon: '↗', color: 'text-blue-400', time: seg.exitTime, img: seg.exitImage },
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

                {(inspectedVisitor.customerName || inspectedVisitor.customerPhone) && (
                  <div className="p-3 bg-slate-800/40 rounded-xl border border-slate-700/50 text-xs text-slate-200">
                    <span className="text-[11px] text-slate-400 font-medium block mb-1">Customer</span>
                    {[inspectedVisitor.customerName, inspectedVisitor.customerPhone].filter(Boolean).join(' · ')}
                  </div>
                )}

                {inspectedVisitor.staffNotes && (
                  <div className="p-3 bg-slate-800/40 rounded-xl border border-slate-700/50 text-xs text-slate-200">
                    <span className="text-[11px] text-slate-400 font-medium block mb-1">Staff notes</span>
                    {inspectedVisitor.staffNotes}
                  </div>
                )}

                {inspectedVisitor.notes && (
                  <div className="p-3 bg-slate-800/40 rounded-xl border border-slate-700/50 text-xs text-slate-300">
                    <span className="text-[11px] text-slate-400 font-medium block mb-1">System notes</span>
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
                  className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-xl text-xs font-bold transition"
                >
                  Edit purpose and staff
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
  showDate: boolean;
  onInspectPhoto: (vis: VisitorRecord, type: 'entry' | 'exit') => void;
  onTagVisitor: (vis: VisitorRecord) => void;
  onOpenRowMenu: (vis: VisitorRecord, rect: DOMRect) => void;
}

const formatMinutes = (m: number) => {
  if (m <= 0) return '< 1 min';
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
};

const VisitorRow = memo<VisitorRowProps>(({ vis, assignedRep, purposeColor, showDate, onInspectPhoto, onTagVisitor, onOpenRowMenu }) => {
  const exitVerdict = getExitVerdict(vis);
  // Staff should look at flagged exits and at every best guess (picked by elimination).
  const showReviewDot = needsExitReview(vis) || exitVerdict?.level === 'guess';
  const waitingNow = Boolean(vis.isWaiting && !vis.exitTime && !vis.assignedSalesperson);
  const overLimitNow = waitingNow && vis.waitingBreach;
  const hasPhoto = Boolean(vis.avatarUrl || vis.exitAvatarUrl);
  const reEntry = vis.visitLog && vis.visitLog.length > 1 ? vis.visitLog[vis.visitLog.length - 1] : null;
  const zones = vis.zoneDwell ? Object.entries(vis.zoneDwell) : [];

  return (
    <tr className={`group hover:bg-slate-50 transition-colors ${overLimitNow ? 'bg-red-50/60' : ''}`}>
      <td className={`py-2.5 px-4 border-l-2 ${overLimitNow ? 'border-l-red-600' : waitingNow ? 'border-l-amber-400' : 'border-l-transparent'}`}>
        <div className="flex items-center gap-3">
          <div className="relative shrink-0">
            <button
              type="button"
              disabled={!hasPhoto}
              onClick={() => onInspectPhoto(vis, 'entry')}
              className="block w-10 h-12 overflow-hidden rounded-md bg-slate-200 ring-1 ring-slate-300 enabled:hover:ring-2 enabled:hover:ring-blue-500 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 disabled:cursor-default"
              aria-label={hasPhoto ? `Open photos of ${vis.visitorId}` : `No photo for ${vis.visitorId}`}
            >
              {vis.avatarUrl ? (
                <img src={vis.avatarUrl} alt="" loading="lazy" className="w-full h-full object-cover object-top" />
              ) : (
                <User className="w-5 h-5 m-auto text-slate-400" />
              )}
            </button>
            {vis.exitAvatarUrl && (
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); onInspectPhoto(vis, 'exit'); }}
                className="absolute -bottom-1 -right-1.5 bg-blue-600 text-white text-[10px] font-semibold px-1 rounded ring-1 ring-blue-700 hover:bg-blue-700"
                title="Open exit photo"
                aria-label={`Open exit photo of ${vis.visitorId}`}
              >
                Exit
              </button>
            )}
          </div>
          <div className="min-w-0">
            <span className="font-semibold text-slate-900 tabular-nums block">{vis.visitorId}</span>
            <span className="text-xs text-slate-500 tabular-nums">
              In {vis.firstSeenTime}{showDate && vis.date ? `, ${vis.date}` : ''}
            </span>
            {reEntry && (
              <span className="text-xs text-blue-700 font-medium tabular-nums block" title={`Came back ${vis.visitLog!.length - 1} time(s) today`}>
                Back {reEntry.entryTime}
              </span>
            )}
          </div>
        </div>
      </td>

      <td className="py-2.5 px-3">
        {vis.exitTime ? (
          <div>
            <span className="text-slate-700 tabular-nums">Left {vis.exitTime}</span>
            {showReviewDot && (
              <span
                title={exitVerdict?.reason ? `${exitVerdict.label}: ${exitVerdict.reason}` : 'Compare the entry and exit photos.'}
                className={`block text-xs font-medium ${exitVerdict?.level === 'guess' ? 'text-orange-700' : 'text-amber-700'}`}
              >
                {exitVerdict?.level === 'guess' ? 'Exit is a best guess, check photos' : 'Check exit photos'}
              </span>
            )}
          </div>
        ) : overLimitNow ? (
          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-xs font-semibold bg-red-100 text-red-800 whitespace-nowrap">
            <Clock className="w-3.5 h-3.5" />
            Waiting {vis.waitingFormatted}
          </span>
        ) : waitingNow ? (
          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-xs font-semibold bg-amber-100 text-amber-800 whitespace-nowrap">
            <Clock className="w-3.5 h-3.5" />
            Waiting {vis.waitingFormatted}
          </span>
        ) : (
          <div>
            <span className="inline-flex items-center gap-1.5 text-slate-700">
              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
              Inside
            </span>
            {vis.waitingBreach && (
              <span className="block text-xs text-red-700">Waited {vis.waitingFormatted} first</span>
            )}
          </div>
        )}
      </td>

      <td className="py-2.5 px-3">
        {vis.visitPurpose ? (
          <span className="inline-flex items-center gap-1.5 text-slate-800">
            <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: purposeColor }} />
            {vis.visitPurpose}
          </span>
        ) : (
          <button
            type="button"
            onClick={() => onTagVisitor(vis)}
            className="text-sm font-medium text-blue-700 hover:underline"
          >
            Add purpose
          </button>
        )}
      </td>

      <td className="py-2.5 px-3">
        {vis.assignedSalesperson ? (
          <div className="flex items-center gap-2">
            {assignedRep?.avatarUrl ? (
              <img src={assignedRep.avatarUrl} alt="" loading="lazy" className="w-6 h-6 rounded-full object-cover shrink-0" />
            ) : (
              <span className="w-6 h-6 rounded-full bg-slate-200 text-slate-700 flex items-center justify-center text-[11px] font-semibold shrink-0">
                {vis.assignedSalesperson.charAt(0).toUpperCase()}
              </span>
            )}
            <span className="text-slate-800 truncate max-w-[140px]">{vis.assignedSalesperson}</span>
          </div>
        ) : (
          <span className="text-slate-400">Not assigned</span>
        )}
      </td>

      <td className="py-2.5 px-3 text-right tabular-nums text-slate-700 whitespace-nowrap">
        {formatMinutes(vis.durationMinutes)}
      </td>

      <td className="py-2.5 px-3">
        <span className="text-slate-800 block">{vis.zoneEntered || 'Showroom'}</span>
        {zones.length > 1 && (
          <span
            className="text-xs text-slate-500 block truncate max-w-[150px]"
            title={zones.map(([z, t]) => `${z}: ${t}`).join(', ')}
          >
            +{zones.length - 1} more {zones.length === 2 ? 'zone' : 'zones'}
          </span>
        )}
      </td>

      <td className="py-2.5 px-3 text-slate-600 max-w-[200px] truncate" title={vis.staffNotes || undefined}>
        {vis.staffNotes || <span className="text-slate-300">None</span>}
      </td>

      <td className="py-2.5 px-4">
        <div className="flex items-center justify-end gap-1">
          <button
            type="button"
            onClick={() => onTagVisitor(vis)}
            className="px-2.5 py-1 rounded-md text-sm font-medium text-slate-700 border border-slate-300 bg-white hover:bg-slate-50 hover:border-slate-400 transition focus-visible:outline-2 focus-visible:outline-blue-600"
          >
            {vis.visitPurpose ? 'Edit' : 'Tag'}
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpenRowMenu(vis, e.currentTarget.getBoundingClientRect());
            }}
            aria-label={`More actions for ${vis.visitorId}${showReviewDot ? ' (exit needs checking)' : ''}`}
            aria-haspopup="menu"
            className="relative p-1.5 rounded-md text-slate-500 hover:bg-slate-100 hover:text-slate-800 transition focus-visible:outline-2 focus-visible:outline-blue-600"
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
