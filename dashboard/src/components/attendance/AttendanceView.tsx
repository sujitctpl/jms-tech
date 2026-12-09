import React, { useState, useMemo, useCallback } from 'react';
import { useShowroom } from '../../context/ShowroomContext';
import { useAuth } from '../../context/AuthContext';
import { PageTitle } from '../layout/PageTitle';
import { AttendanceRecord, AttendanceStatus, Employee } from '../../types';
import {
  UserCheck,
  UserPlus,
  Search,
  FileSpreadsheet,
  Clock,
  CheckCircle,
  CheckCircle2,
  AlertCircle,
  Calendar,
  Edit,
  X,
  Camera,
  Sparkles,
  Building2,
  User,
  CameraOff,
  Settings,
  Users,
} from 'lucide-react';
import { AddEmployeeModal } from '../modals/AddEmployeeModal';
import { AddEmployeePhotosModal } from '../modals/AddEmployeePhotosModal';
import { EditEmployeeModal } from '../modals/EditEmployeeModal';
import { formatLateDuration } from '../../utils/formatters';

/** Shown in place of the check-out photo when the checkout has none (e.g. a manual Check Out). */
const NoCheckoutPhoto: React.FC<{ size: string }> = ({ size }) => (
  <span
    title="No check-out photo: checked out manually or not captured on camera"
    className={`${size} shrink-0 rounded-lg border border-dashed border-slate-300 bg-slate-50 text-slate-400 flex items-center justify-center`}
  >
    <CameraOff className="w-3.5 h-3.5" />
  </span>
);

export const AttendanceView: React.FC = () => {
  const { user } = useAuth();
  const {
    employees,
    attendance,
    fetchAttendanceForRange,
    markAttendance,
    reviewEntry,
    quickCheckInEmployee,
    quickCheckOutEmployee,
    exportAttendanceCSV,
    metrics,
    staffDepartmentDwell,
    departments: configuredDepartments,
    storeHours,
  } = useShowroom();

  const [activeView, setActiveView] = useState<'attendance' | 'directory'>('attendance');
  const [searchQuery, setSearchQuery] = useState('');
  const [departmentFilter, setDepartmentFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [dateFilter, setDateFilter] = useState('');
  const [selectedDateAttendance, setSelectedDateAttendance] = useState<AttendanceRecord[] | null>(null);
  const [isLoadingDateAttendance, setIsLoadingDateAttendance] = useState(false);
  const [dirSearch, setDirSearch] = useState('');
  const [dirDepartment, setDirDepartment] = useState('all');
  const [isAddEmployeeModalOpen, setIsAddEmployeeModalOpen] = useState(false);
  const [addedEmployeeNotification, setAddedEmployeeNotification] = useState<string | null>(null);
  const [isAddPhotosModalOpen, setIsAddPhotosModalOpen] = useState(false);
  const [selectedEmployeeForPhotos, setSelectedEmployeeForPhotos] = useState<string | null>(null);
  const [photosAddedNotification, setPhotosAddedNotification] = useState<{ name: string; count: number } | null>(null);

  // Edit attendance modal
  const [editingRecord, setEditingRecord] = useState<AttendanceRecord | null>(null);
  const [editingEmployee, setEditingEmployee] = useState<Employee | null>(null);
  const [employeeUpdatedNotification, setEmployeeUpdatedNotification] = useState<string | null>(null);
  const [editStatus, setEditStatus] = useState<AttendanceStatus>('Present');
  const [editCheckIn, setEditCheckIn] = useState('');
  const [editCheckOut, setEditCheckOut] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [isSavingEdit, setIsSavingEdit] = useState(false);
  const [previewImage, setPreviewImage] = useState<{ url: string; title: string; subtitle?: string } | null>(null);
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  // Confirm-entry dialog: optional real entry time (blank -> first sighting time)
  const [confirmingRecord, setConfirmingRecord] = useState<AttendanceRecord | null>(null);
  const [confirmTime, setConfirmTime] = useState('');
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const isOwner = user?.role === 'owner';

  const refreshSelectedDate = React.useCallback(async (targetDate: string) => {
    if (!targetDate) {
      setSelectedDateAttendance(null);
      return;
    }
    setIsLoadingDateAttendance(true);
    try {
      const rows = await fetchAttendanceForRange({ date: targetDate });
      setSelectedDateAttendance(rows);
    } finally {
      setIsLoadingDateAttendance(false);
    }
  }, [fetchAttendanceForRange]);

  React.useEffect(() => {
    if (!dateFilter) {
      setSelectedDateAttendance(null);
      return;
    }
    refreshSelectedDate(dateFilter);
  }, [dateFilter, refreshSelectedDate]);

  const activeAttendance = useMemo(
    () => (dateFilter ? (selectedDateAttendance ?? []) : attendance),
    [dateFilter, selectedDateAttendance, attendance],
  );

  const departmentOptions = useMemo(() => {
    const set = new Set<string>(['Sales', 'Service', 'Customer Relations', 'Finance & Insurance', 'Accessories & Spares']);
    for (const a of activeAttendance) {
      if (a.department) set.add(a.department);
    }
    for (const e of employees) {
      if (e.department) set.add(e.department);
    }
    return ['all', ...Array.from(set)];
  }, [activeAttendance, employees]);

  const filteredEmployees = useMemo(() => {
    const q = dirSearch.trim().toLowerCase();
    return employees.filter((e) => {
      if (q) {
        const match =
          (e.name || '').toLowerCase().includes(q) ||
          (e.role || '').toLowerCase().includes(q) ||
          (e.department || '').toLowerCase().includes(q) ||
          (e.id || '').toLowerCase().includes(q);
        if (!match) return false;
      }
      if (dirDepartment !== 'all' && e.department !== dirDepartment) return false;
      return true;
    });
  }, [employees, dirSearch, dirDepartment]);

  const todayStatusByEmpId = useMemo(() => {
    const map = new Map<string, AttendanceRecord>();
    for (const rec of attendance) {
      if (!map.has(rec.employeeId)) map.set(rec.employeeId, rec);
    }
    return map;
  }, [attendance]);

  const filteredAttendance = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return activeAttendance.filter((a) => {
      if (q) {
        const empName = (a.employeeName || '').toLowerCase();
        const role = (a.role || '').toLowerCase();
        const dept = (a.department || '').toLowerCase();
        if (!empName.includes(q) && !role.includes(q) && !dept.includes(q)) return false;
      }
      if (departmentFilter !== 'all' && a.department !== departmentFilter) return false;
      if (statusFilter === 'absent_or_leave') {
        if (a.status !== 'Absent' && a.status !== 'On Leave') return false;
      } else if (statusFilter !== 'all' && a.status !== statusFilter) {
        return false;
      }
      if (dateFilter && (!a.date || !a.date.startsWith(dateFilter))) return false;
      return true;
    });
  }, [activeAttendance, searchQuery, departmentFilter, statusFilter, dateFilter]);

  const hasActiveFilters = Boolean(
    searchQuery.trim() || departmentFilter !== 'all' || statusFilter !== 'all' || dateFilter,
  );

  const resetFilters = useCallback(() => {
    setSearchQuery('');
    setDepartmentFilter('all');
    setStatusFilter('all');
    setDateFilter('');
  }, []);

  const entryReviewCount = useMemo(
    () => activeAttendance.filter((a) => a.status === 'Entry Not Captured').length,
    [activeAttendance],
  );

  const deptsToDisplay = useMemo(() => {
    const activeDepts = (configuredDepartments || []).filter((d) => d.is_active !== false);
    return activeDepts.length > 0
      ? activeDepts
      : [
          { id: 'ai_department', name: 'AI Department', color: '#3B82F6', is_active: true },
          { id: 'bde', name: 'BDE Department', color: '#10B981', is_active: true },
          { id: 'marketing', name: 'Marketing', color: '#14B8A6', is_active: true },
        ];
  }, [configuredDepartments]);

  const { punctualityStats, biometricStats } = useMemo(() => {
    const total = activeAttendance.length;
    let onTime = 0;
    let late = 0;
    let absentOrLeave = 0;
    let pendingReview = 0;
    let enrolled = 0;
    let totalPhotos = 0;

    for (const rec of activeAttendance) {
      if (rec.status === 'Present') onTime++;
      else if (rec.status === 'Late') late++;
      else if (rec.status === 'Absent' || rec.status === 'On Leave') absentOrLeave++;
      else if (rec.status === 'Entry Not Captured') pendingReview++;

      if (rec.facePhotosCount && rec.facePhotosCount > 0) {
        enrolled++;
        totalPhotos += rec.facePhotosCount;
      }
    }

    const pct = (n: number) => (total > 0 ? Math.round((n / total) * 100) : 0);

    return {
      punctualityStats: {
        total,
        onTime,
        late,
        absentOrLeave,
        pendingReview,
        onTimePct: pct(onTime),
        latePct: pct(late),
        absentPct: pct(absentOrLeave),
        reviewPct: pct(pendingReview),
      },
      biometricStats: {
        total,
        enrolled,
        missing: Math.max(0, total - enrolled),
        totalPhotos,
        enrolledPct: pct(enrolled),
      },
    };
  }, [activeAttendance]);

  const handleEmployeeAdded = (name: string) => {
    setAddedEmployeeNotification(name);
    setTimeout(() => {
      setAddedEmployeeNotification(null);
    }, 5000);
  };

  const handleOpenAddPhotos = (employeeId?: string) => {
    setSelectedEmployeeForPhotos(employeeId || null);
    setIsAddPhotosModalOpen(true);
  };

  const handlePhotosAdded = (name: string, count: number) => {
    setPhotosAddedNotification({ name, count });
    setTimeout(() => {
      setPhotosAddedNotification(null);
    }, 5000);
  };

  const handleRejectEntry = async (rec: AttendanceRecord) => {
    if (!window.confirm(`Mark ${rec.employeeName} as Absent today? Camera sightings won't flag this day again.`)) {
      return;
    }
    setReviewingId(rec.id);
    try {
      const result = await reviewEntry(rec.id, 'REJECT');
      if (!result.ok) window.alert(result.error || 'Could not save the review. Please try again.');
      else if (dateFilter) await refreshSelectedDate(dateFilter);
    } finally {
      setReviewingId(null);
    }
  };

  const handleOpenConfirmEntry = (rec: AttendanceRecord) => {
    setConfirmingRecord(rec);
    setConfirmTime('');
    setConfirmError(null);
  };

  /** "HH:MM" (24h, from <input type="time">) on the record's date -> local Date. */
  const timeOnRecordDate = (rec: AttendanceRecord, hhmm: string): Date | null => {
    const tm = hhmm.match(/^(\d{2}):(\d{2})$/);
    const [y, m, d] = (rec.date || '').split('-').map((n) => parseInt(n, 10));
    if (!tm || !y || !m || !d) return null;
    return new Date(y, m - 1, d, parseInt(tm[1], 10), parseInt(tm[2], 10), 0);
  };

  const toHHMM = (iso?: string | null): string | undefined => {
    if (!iso) return undefined;
    const dt = new Date(iso);
    return `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
  };

  const handleSubmitConfirmEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!confirmingRecord) return;
    const rec = confirmingRecord;
    let checkInIso: string | null = null;
    if (confirmTime.trim()) {
      const entered = timeOnRecordDate(rec, confirmTime.trim());
      if (!entered) {
        setConfirmError('Enter a valid time.');
        return;
      }
      if (rec.firstSeenAt && entered.getTime() > new Date(rec.firstSeenAt).getTime()) {
        setConfirmError(`Entry time can't be later than the first sighting (${rec.firstSeenTime}).`);
        return;
      }
      if (entered.getTime() > Date.now()) {
        setConfirmError("Entry time can't be in the future.");
        return;
      }
      checkInIso = entered.toISOString();
    }
    setReviewingId(rec.id);
    setConfirmError(null);
    try {
      const result = await reviewEntry(rec.id, 'CONFIRM', checkInIso);
      if (result.ok) {
        setConfirmingRecord(null);
        if (dateFilter) await refreshSelectedDate(dateFilter);
      } else {
        setConfirmError(result.error || 'Could not save the review. Please try again.');
      }
    } finally {
      setReviewingId(null);
    }
  };

  const to24hTimeInput = (displayTime?: string | null): string => {
    if (!displayTime) return '';
    const match = displayTime.trim().match(/^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);
    if (!match) return '';
    let hours = parseInt(match[1], 10);
    const minutes = parseInt(match[2], 10);
    const meridiem = match[3]?.toUpperCase();
    if (meridiem === 'PM' && hours < 12) hours += 12;
    if (meridiem === 'AM' && hours === 12) hours = 0;
    if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return '';
    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
  };

  const handleOpenEdit = (rec: AttendanceRecord) => {
    const awaitingReview = rec.status === 'Entry Not Captured';
    setEditingRecord(rec);
    setEditError(null);
    // Editing a flagged day means deciding it: default to Present at the first sighting time.
    setEditStatus(awaitingReview ? 'Present' : rec.status);
    setEditCheckIn(to24hTimeInput(rec.checkInTime || (awaitingReview ? rec.firstSeenTime : null)) || '09:30');
    setEditCheckOut(to24hTimeInput(rec.checkOutTime));
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingRecord || isSavingEdit) return;
    const isCleared = editStatus === 'Absent' || editStatus === 'On Leave';
    setEditError(null);
    setIsSavingEdit(true);
    try {
      const result = await markAttendance(
        editingRecord.id,
        editStatus,
        isCleared ? undefined : editCheckIn,
        isCleared ? undefined : (editCheckOut || undefined)
      );
      if (result.ok) {
        setEditingRecord(null);
        if (dateFilter) await refreshSelectedDate(dateFilter);
      } else {
        setEditError(result.error || 'Could not save attendance override.');
      }
    } finally {
      setIsSavingEdit(false);
    }
  };

  return (
    <div className="space-y-5 pb-12 relative">
      {/* Header */}
      <div className="page-header flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <PageTitle
          icon={UserCheck}
          title="Attendance"
          subtitle={`${metrics.employeesOnDuty} of ${metrics.employeesTotal} staff on duty today`}
        />

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setIsAddEmployeeModalOpen(true)}
            className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-semibold shadow-xs flex items-center gap-1.5 transition active:scale-95"
          >
            <UserPlus className="w-3.5 h-3.5" />
            <span>Add Employee</span>
          </button>

          <button
            type="button"
            onClick={exportAttendanceCSV}
            className="px-3 py-2 bg-white hover:bg-blue-50 text-slate-700 border border-slate-200 hover:border-blue-400 rounded-xl text-xs font-semibold shadow-2xs flex items-center gap-1.5 transition"
          >
            <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
            <span>Export CSV</span>
          </button>
        </div>
      </div>

      {/* Employee Updated Toast */}
      {employeeUpdatedNotification && (
        <div className="fixed top-6 right-6 z-50 max-w-sm w-[92vw] sm:w-auto p-3.5 bg-slate-900 text-white rounded-2xl shadow-xl border border-slate-700 flex items-center justify-between gap-3 animate-fadeIn">
          <div className="flex items-center gap-2.5">
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
            <span className="text-xs font-semibold">
              Updated details for <strong className="text-white">{employeeUpdatedNotification}</strong>
            </span>
          </div>
          <button
            type="button"
            onClick={() => setEmployeeUpdatedNotification(null)}
            className="p-1 text-slate-400 hover:text-white rounded-lg"
            aria-label="Dismiss"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Employee Added Toast / Popup Message */}
      {addedEmployeeNotification && (
        <div className="fixed top-6 right-6 z-50 animate-bounce-short max-w-md w-[92vw] sm:w-auto p-4 bg-emerald-600 text-white rounded-2xl shadow-2xl shadow-emerald-600/40 border border-emerald-400 flex items-center justify-between gap-3.5">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-white/20 flex items-center justify-center shrink-0">
              <CheckCircle2 className="w-6 h-6 text-white" />
            </div>
            <div>
              <span className="text-[10px] font-extrabold uppercase tracking-wider text-emerald-200">
                Staff Registered
              </span>
              <h4 className="text-sm font-extrabold font-['Outfit'] leading-tight">
                Employee <span className="underline decoration-white/70">{addedEmployeeNotification}</span> is added!
              </h4>
              <p className="text-[11px] text-emerald-100 mt-0.5">
                Profile and biometric face photos enrolled. Active on showroom attendance.
              </p>
              <button
                type="button"
                onClick={() => {
                  setAddedEmployeeNotification(null);
                  handleOpenAddPhotos();
                }}
                className="mt-2 px-2.5 py-1 bg-white/20 hover:bg-white/30 text-white rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition active:scale-95 border border-white/30"
              >
                <Camera className="w-3.5 h-3.5" />
                <span>Add More Photos</span>
              </button>
            </div>
          </div>
          <button
            onClick={() => setAddedEmployeeNotification(null)}
            className="p-1.5 text-white/80 hover:text-white rounded-xl hover:bg-white/10 transition shrink-0"
            title="Dismiss popup"
            type="button"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Photos Added Toast / Popup Message */}
      {photosAddedNotification && (
        <div className="fixed top-6 right-6 z-50 animate-bounce-short max-w-md w-[92vw] sm:w-auto p-4 bg-gradient-to-r from-indigo-600 to-indigo-700 text-white rounded-2xl shadow-2xl shadow-indigo-600/40 border border-indigo-400 flex items-center justify-between gap-3.5">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-white/20 flex items-center justify-center shrink-0">
              <Camera className="w-6 h-6 text-white" />
            </div>
            <div>
              <span className="text-[10px] font-extrabold uppercase tracking-wider text-indigo-200 flex items-center gap-1">
                <Sparkles className="w-3 h-3 text-indigo-300" /> Biometrics Updated
              </span>
              <h4 className="text-sm font-extrabold font-['Outfit'] leading-tight">
                {photosAddedNotification.count} Photo{photosAddedNotification.count > 1 ? 's' : ''} Added!
              </h4>
              <p className="text-[11px] text-indigo-100 mt-0.5">
                Gallery updated for <span className="font-semibold underline decoration-white/70">{photosAddedNotification.name}</span>.
              </p>
            </div>
          </div>
          <button
            onClick={() => setPhotosAddedNotification(null)}
            className="p-1.5 text-white/80 hover:text-white rounded-xl hover:bg-white/10 transition shrink-0"
            title="Dismiss popup"
            type="button"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* 4 Interactive Stat KPI Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 sm:gap-4">
        <button
          type="button"
          onClick={() => { resetFilters(); setActiveView('directory'); }}
          className={`text-left p-4 sm:p-5 bg-white rounded-2xl border transition-[border-color,background-color,box-shadow] duration-200 ease-out group ${
            activeView === 'directory'
              ? 'border-indigo-500 ring-2 ring-indigo-100 shadow-xs'
              : 'border-slate-200/90 hover:border-blue-400 hover:bg-blue-50/50 hover:shadow-[0_2px_12px_-4px_rgba(37,99,235,0.25)] shadow-2xs'
          }`}
        >
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-bold text-slate-500 uppercase tracking-wider">Total Staff</span>
            <div className="p-2 rounded-xl bg-slate-100 text-slate-700 group-hover:bg-blue-100 group-hover:text-blue-700 transition-colors duration-200">
              <UserCheck className="w-4 h-4" />
            </div>
          </div>
          <p className="text-3xl font-extrabold text-slate-900 font-['Outfit'] tabular-nums">{employees.length || metrics.employeesTotal}</p>
          <span className="text-[11px] text-slate-500 mt-0.5 block font-medium">View employee directory</span>
        </button>

        <button
          type="button"
          onClick={() => { setActiveView('attendance'); setStatusFilter(statusFilter === 'Present' ? 'all' : 'Present'); }}
          className={`text-left p-4 sm:p-5 bg-white rounded-2xl border transition-[border-color,background-color,box-shadow] duration-200 ease-out group ${
            activeView === 'attendance' && statusFilter === 'Present'
              ? 'border-emerald-500 ring-2 ring-emerald-100 shadow-xs'
              : 'border-slate-200/90 hover:border-blue-400 hover:bg-blue-50/50 hover:shadow-[0_2px_12px_-4px_rgba(37,99,235,0.25)] shadow-2xs'
          }`}
        >
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-bold text-emerald-700 uppercase tracking-wider">Present &amp; Active</span>
            <div className="p-2 rounded-xl bg-emerald-50 text-emerald-600 group-hover:bg-blue-100 group-hover:text-blue-700 transition-colors duration-200">
              <CheckCircle className="w-4 h-4" />
            </div>
          </div>
          <p className="text-3xl font-extrabold text-emerald-900 font-['Outfit'] tabular-nums">{metrics.employeesPresent}</p>
          <span className="text-[11px] text-emerald-700 mt-0.5 block font-semibold tabular-nums">
            {metrics.employeesTotal > 0 ? Math.round((metrics.employeesPresent / metrics.employeesTotal) * 100) : 0}% attendance rate
          </span>
        </button>

        <button
          type="button"
          onClick={() => { setActiveView('attendance'); setStatusFilter(statusFilter === 'Late' ? 'all' : 'Late'); }}
          className={`text-left p-4 sm:p-5 bg-white rounded-2xl border transition-[border-color,background-color,box-shadow] duration-200 ease-out group ${
            activeView === 'attendance' && statusFilter === 'Late'
              ? 'border-amber-500 ring-2 ring-amber-100 shadow-xs'
              : 'border-slate-200/90 hover:border-blue-400 hover:bg-blue-50/50 hover:shadow-[0_2px_12px_-4px_rgba(37,99,235,0.25)] shadow-2xs'
          }`}
        >
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-bold text-amber-700 uppercase tracking-wider">Late Arrivals</span>
            <div className="p-2 rounded-xl bg-amber-50 text-amber-600 group-hover:bg-blue-100 group-hover:text-blue-700 transition-colors duration-200">
              <Clock className="w-4 h-4" />
            </div>
          </div>
          <p className="text-3xl font-extrabold text-amber-900 font-['Outfit'] tabular-nums">{metrics.employeesLate}</p>
          <span className="text-[11px] text-amber-700 mt-0.5 block font-semibold tabular-nums">Checked in &gt; {storeHours.openingTime}</span>
        </button>

        <button
          type="button"
          onClick={() => { setActiveView('attendance'); setStatusFilter(statusFilter === 'absent_or_leave' ? 'all' : 'absent_or_leave'); }}
          className={`text-left p-4 sm:p-5 bg-white rounded-2xl border transition-[border-color,background-color,box-shadow] duration-200 ease-out group ${
            activeView === 'attendance' && statusFilter === 'absent_or_leave'
              ? 'border-rose-500 ring-2 ring-rose-100 shadow-xs'
              : 'border-slate-200/90 hover:border-blue-400 hover:bg-blue-50/50 hover:shadow-[0_2px_12px_-4px_rgba(37,99,235,0.25)] shadow-2xs'
          }`}
        >
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-bold text-rose-700 uppercase tracking-wider">Absent / On Leave</span>
            <div className="p-2 rounded-xl bg-rose-50 text-rose-600 group-hover:bg-blue-100 group-hover:text-blue-700 transition-colors duration-200">
              <AlertCircle className="w-4 h-4" />
            </div>
          </div>
          <p className="text-3xl font-extrabold text-rose-900 font-['Outfit'] tabular-nums">
            {metrics.employeesAbsent + metrics.employeesOnLeave}
          </p>
          <span className="text-[11px] text-rose-700 mt-0.5 block font-semibold tabular-nums">
            {metrics.employeesAbsent} Absent{metrics.employeesOnLeave > 0 ? `, ${metrics.employeesOnLeave} On Leave` : ''}
          </span>
        </button>
      </div>

      {/* Tab Switcher + Biometric Coverage Strip */}
      <div className="bg-white rounded-2xl p-2.5 sm:px-4 sm:py-2.5 border border-slate-200/90 shadow-2xs transition-colors duration-200 hover:border-blue-300 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="inline-flex items-center p-1 rounded-xl bg-slate-100 border border-slate-200/80 self-start sm:self-auto">
          <button
            type="button"
            onClick={() => setActiveView('attendance')}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition flex items-center gap-1.5 ${
              activeView === 'attendance'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-blue-700'
            }`}
          >
            <Clock className="w-3.5 h-3.5 text-blue-600" />
            <span>Daily Attendance</span>
            <span className="px-1.5 py-0.2 rounded-md text-[10px] bg-slate-100 text-slate-700 tabular-nums">
              {filteredAttendance.length}
            </span>
          </button>
          <button
            type="button"
            onClick={() => setActiveView('directory')}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition flex items-center gap-1.5 ${
              activeView === 'directory'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-blue-700'
            }`}
          >
            <Users className="w-3.5 h-3.5 text-indigo-600" />
            <span>Employee Directory</span>
            <span className="px-1.5 py-0.2 rounded-md text-[10px] bg-indigo-50 text-indigo-700 tabular-nums">
              {employees.length}
            </span>
          </button>
        </div>

        <div className="flex items-center gap-3 text-xs">
          <div className="flex items-center gap-2 text-slate-600">
            <Camera className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
            <span className="font-medium tabular-nums">
              Biometrics: <strong className="text-slate-900">{biometricStats.enrolled}/{biometricStats.total}</strong> enrolled ({biometricStats.enrolledPct}%)
            </span>
          </div>
          <button
            type="button"
            onClick={() => handleOpenAddPhotos()}
            className="px-2.5 py-1 rounded-lg bg-indigo-50 hover:bg-blue-100 text-indigo-700 border border-indigo-200 text-[11px] font-bold transition shrink-0"
          >
            Enroll Photos
          </button>
        </div>
      </div>

      {activeView === 'attendance' ? (
        <div className="space-y-4">
          {/* Equal-Height Live Floor & Punctuality Summary Row */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
            {/* Floor Department Presence */}
            <div className="lg:col-span-7 p-4 sm:p-5 bg-slate-900 rounded-2xl border border-slate-700/80 text-white shadow-sm flex flex-col justify-between">
              <div className="flex items-center justify-between gap-2 pb-3 mb-3 border-b border-slate-800">
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="p-2 rounded-xl bg-blue-500/20 text-blue-400 border border-blue-500/30 shrink-0">
                    <Building2 className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <h3 className="text-sm font-bold font-['Outfit'] truncate">Floor Department Presence</h3>
                    <p className="text-[11px] text-slate-400 truncate">Live staff dwell time per zone</p>
                  </div>
                </div>
                <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 flex items-center gap-1.5 shrink-0">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  LIVE AI
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2.5 flex-1">
                {deptsToDisplay.map((dept) => {
                  const assignedStaff = Object.values(staffDepartmentDwell || {}).find(
                    (d) =>
                      d.department_id?.toLowerCase() === dept.id.toLowerCase() ||
                      d.department_name?.toLowerCase().includes(dept.name.toLowerCase()),
                  );
                  const isLive = assignedStaff && assignedStaff.is_active !== false && assignedStaff.dwell_seconds > 0;
                  const hasPastDwell = assignedStaff && assignedStaff.total_seconds && assignedStaff.total_seconds > 0;

                  return (
                    <div
                      key={dept.id}
                      className="p-3 rounded-xl bg-slate-800/80 border border-slate-700/80 flex flex-col justify-between gap-2"
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="text-xs font-bold text-white flex items-center gap-1.5 truncate">
                          <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: dept.color || '#3B82F6' }} />
                          <span className="truncate">{dept.name}</span>
                        </span>
                        <span
                          className={`text-[9px] font-bold px-1.5 py-0.5 rounded border shrink-0 ${
                            isLive
                              ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
                              : 'bg-slate-700/80 text-slate-300 border-slate-600'
                          }`}
                        >
                          {isLive ? '1 Active' : hasPastDwell ? 'Logged' : 'Idle'}
                        </span>
                      </div>
                      <div>
                        <span className="text-lg font-extrabold font-['Outfit'] text-white tabular-nums block leading-tight">
                          {isLive ? assignedStaff.dwell_formatted : hasPastDwell ? assignedStaff.total_formatted : '00:00'}
                        </span>
                        <span className="text-[10px] text-slate-400 truncate block mt-0.5">
                          {isLive
                            ? `${assignedStaff.name} · active`
                            : hasPastDwell
                            ? `${assignedStaff.name} · today`
                            : 'No staff detected'}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Shift Punctuality Breakdown */}
            <div className="lg:col-span-5 p-4 sm:p-5 bg-white rounded-2xl border border-slate-200/90 shadow-2xs transition-colors duration-200 hover:border-blue-300 flex flex-col justify-between gap-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 font-['Outfit']">Shift Punctuality</h3>
                  <p className="text-[11px] text-slate-500">Opening cutoff: {storeHours.openingTime}</p>
                </div>
                <span className="text-xs font-bold text-slate-700 bg-slate-100 px-2.5 py-1 rounded-lg tabular-nums">
                  {punctualityStats.total} records
                </span>
              </div>

              <div className="h-2.5 w-full rounded-full bg-slate-100 overflow-hidden flex">
                {punctualityStats.onTimePct > 0 && (
                  <div style={{ width: `${punctualityStats.onTimePct}%` }} className="bg-emerald-500 h-full" title={`On Time: ${punctualityStats.onTime}`} />
                )}
                {punctualityStats.latePct > 0 && (
                  <div style={{ width: `${punctualityStats.latePct}%` }} className="bg-amber-500 h-full" title={`Late: ${punctualityStats.late}`} />
                )}
                {punctualityStats.reviewPct > 0 && (
                  <div style={{ width: `${punctualityStats.reviewPct}%` }} className="bg-violet-500 h-full" title={`Needs Review: ${punctualityStats.pendingReview}`} />
                )}
                {punctualityStats.absentPct > 0 && (
                  <div style={{ width: `${punctualityStats.absentPct}%` }} className="bg-rose-500 h-full" title={`Absent / Leave: ${punctualityStats.absentOrLeave}`} />
                )}
              </div>

              <div className="grid grid-cols-2 gap-2 text-xs">
                <div className="p-2.5 rounded-xl bg-emerald-50/70 border border-emerald-200/70 flex items-center justify-between">
                  <span className="text-emerald-800 font-semibold flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full bg-emerald-500" />
                    On Time
                  </span>
                  <span className="font-bold text-emerald-950 tabular-nums">{punctualityStats.onTime} ({punctualityStats.onTimePct}%)</span>
                </div>
                <div className="p-2.5 rounded-xl bg-amber-50/70 border border-amber-200/70 flex items-center justify-between">
                  <span className="text-amber-800 font-semibold flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full bg-amber-500" />
                    Late
                  </span>
                  <span className="font-bold text-amber-950 tabular-nums">{punctualityStats.late} ({punctualityStats.latePct}%)</span>
                </div>
                <div className="p-2.5 rounded-xl bg-rose-50/70 border border-rose-200/70 flex items-center justify-between">
                  <span className="text-rose-800 font-semibold flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full bg-rose-500" />
                    Absent
                  </span>
                  <span className="font-bold text-rose-950 tabular-nums">{punctualityStats.absentOrLeave} ({punctualityStats.absentPct}%)</span>
                </div>
                <div className="p-2.5 rounded-xl bg-violet-50/70 border border-violet-200/70 flex items-center justify-between">
                  <span className="text-violet-800 font-semibold flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full bg-violet-500" />
                    Review
                  </span>
                  <span className="font-bold text-violet-950 tabular-nums">{punctualityStats.pendingReview} ({punctualityStats.reviewPct}%)</span>
                </div>
              </div>
            </div>
          </div>

          {/* Filter and Search Bar */}
      <div className="bg-white rounded-2xl p-4 sm:p-5 border border-slate-200/90 shadow-2xs transition-colors duration-200 hover:border-blue-300 flex flex-col md:flex-row gap-3">
        <div className="flex-1 relative">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search employee by name, role, or department..."
            className="w-full pl-10 pr-8 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100 outline-none transition"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Clear search"
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-blue-700"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Calendar Date Filter */}
          <div className="flex items-center gap-1.5 px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus-within:border-blue-600 focus-within:ring-2 focus-within:ring-blue-100 font-semibold text-slate-700 shadow-2xs transition">
            <Calendar className="w-3.5 h-3.5 text-slate-500 shrink-0" />
            <input
              type="date"
              value={dateFilter}
              onChange={(e) => setDateFilter(e.target.value)}
              className="bg-transparent text-xs font-semibold text-slate-700 outline-none cursor-pointer"
              title="Filter attendance by date"
              aria-label="Filter attendance by date"
            />
            {isLoadingDateAttendance && (
              <span className="text-[10px] text-blue-600 font-medium">Loading...</span>
            )}
            {dateFilter && (
              <button
                type="button"
                onClick={() => setDateFilter('')}
                className="p-0.5 text-slate-400 hover:text-blue-700 rounded-full hover:bg-blue-100 transition"
                title="Clear date filter"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          <select
            value={departmentFilter}
            onChange={(e) => setDepartmentFilter(e.target.value)}
            aria-label="Filter by department"
            className="px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:border-blue-600 outline-none font-semibold text-slate-700 shadow-2xs cursor-pointer"
          >
            {departmentOptions.map((d) => (
              <option key={d} value={d}>
                {d === 'all' ? 'All Departments' : d}
              </option>
            ))}
          </select>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            aria-label="Filter by status"
            className="px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:border-blue-600 outline-none font-semibold text-slate-700 shadow-2xs cursor-pointer"
          >
            <option value="all">All Statuses</option>
            <option value="Present">Present Only</option>
            <option value="Late">Late Only</option>
            <option value="On Leave">On Leave Only</option>
            <option value="Absent">Absent Only</option>
            <option value="absent_or_leave">Absent / On Leave</option>
            <option value="Entry Not Captured">Entry Not Captured</option>
          </select>

          {hasActiveFilters && (
            <button
              type="button"
              onClick={resetFilters}
              className="px-3 py-2 text-xs font-semibold text-slate-600 hover:text-blue-700 bg-slate-100 hover:bg-blue-100 rounded-xl transition flex items-center gap-1"
            >
              <X className="w-3.5 h-3.5" />
              <span>Reset</span>
            </button>
          )}
        </div>
      </div>

      {/* Entry-not-captured review banner */}
      {entryReviewCount > 0 && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-2xl border border-violet-200 bg-violet-50 shadow-2xs">
          <div className="flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-violet-600 shrink-0 mt-0.5" />
            <div>
              <p className="text-sm font-bold text-violet-900 font-['Outfit']">
                {entryReviewCount} {entryReviewCount === 1 ? 'employee was' : 'employees were'} seen inside without an entry-line check-in
              </p>
              <p className="text-xs text-violet-700 mt-0.5">
                The entrance camera didn't capture their entry. Check the photo and confirm (check-in at first sighting) or reject (absent).
              </p>
            </div>
          </div>
          {statusFilter !== 'Entry Not Captured' && (
            <button
              type="button"
              onClick={() => setStatusFilter('Entry Not Captured')}
              className="px-3 py-1.5 bg-violet-600 hover:bg-violet-700 text-white rounded-xl text-xs font-bold border border-violet-700 shadow-2xs transition active:scale-95 whitespace-nowrap self-start sm:self-auto"
            >
              Review now
            </button>
          )}
        </div>
      )}

      {/* Attendance Records Table */}
      <div className="bg-white rounded-2xl border border-slate-200/90 shadow-2xs overflow-hidden transition-colors duration-200 hover:border-blue-300">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[880px] text-left text-xs">
            <thead className="bg-slate-50/90 border-b border-slate-200 text-slate-600 uppercase text-[10px] tracking-wider font-bold">
              <tr>
                <th className="py-3 px-4">Employee Name</th>
                <th className="py-3 px-3">Role &amp; Department</th>
                <th className="py-3 px-3">Check-in Time</th>
                <th className="py-3 px-3">Check-out Time</th>
                <th className="py-3 px-3">Work Hours</th>
                <th className="py-3 px-3">Verification Source</th>
                <th className="py-3 px-3">Status</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {filteredAttendance.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-slate-400">
                    <Calendar className="w-8 h-8 text-slate-300 mx-auto mb-2" />
                    <p className="text-sm font-semibold text-slate-600">No attendance records found</p>
                    <p className="text-xs text-slate-400 mt-0.5">Try clearing or adjusting your search, date, or filter criteria.</p>
                    {hasActiveFilters && (
                      <button
                        type="button"
                        onClick={resetFilters}
                        className="mt-3 px-3.5 py-1.5 rounded-xl bg-slate-100 hover:bg-blue-100 text-slate-700 text-xs font-semibold transition"
                      >
                        Clear active filters
                      </button>
                    )}
                  </td>
                </tr>
              ) : (
                filteredAttendance.map((rec) => {
                const isPresent = rec.status === 'Present';
                const isLate = rec.status === 'Late';
                const isOnLeave = rec.status === 'On Leave';
                const isAbsent = rec.status === 'Absent';
                const isReview = rec.status === 'Entry Not Captured';

                return (
                  <tr key={rec.id} className="hover:bg-blue-50/70 transition-colors duration-200">
                    <td className="py-3 px-4">
                      <div className="flex items-center gap-3">
                        <div className="relative shrink-0">
                          {rec.avatarUrl && !rec.avatarUrl.includes('unsplash.com') ? (
                            <img
                              src={rec.avatarUrl}
                              alt={rec.employeeName}
                              loading="lazy"
                              className="w-9 h-9 rounded-full object-cover border border-slate-200 shadow-2xs"
                            />
                          ) : (
                            <div className="w-9 h-9 rounded-full bg-slate-100 border border-slate-200 flex items-center justify-center text-slate-500 font-bold text-xs shadow-2xs">
                              {rec.employeeName ? rec.employeeName.charAt(0).toUpperCase() : <User className="w-4 h-4 text-slate-400" />}
                            </div>
                          )}
                          <span
                            className={`w-2.5 h-2.5 rounded-full absolute bottom-0 right-0 ring-2 ring-white ${
                              isPresent ? 'bg-emerald-500' : isLate ? 'bg-amber-500' : isOnLeave ? 'bg-blue-500' : isReview ? 'bg-violet-500' : 'bg-rose-500'
                            }`}
                          />
                        </div>
                        <div>
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-bold text-slate-900 font-['Outfit'] block text-xs sm:text-sm">{rec.employeeName}</span>
                            {rec.facePhotosCount && rec.facePhotosCount > 0 ? (
                              <span
                                className="px-1.5 py-0.5 rounded-md text-[9px] font-bold bg-indigo-50 text-indigo-700 border border-indigo-200 inline-flex items-center gap-0.5"
                                title={`${rec.facePhotosCount} biometric photo angle(s) enrolled`}
                              >
                                <Camera className="w-2.5 h-2.5 text-indigo-500" />
                                {rec.facePhotosCount} {rec.facePhotosCount === 1 ? 'photo' : 'photos'}
                              </span>
                            ) : null}
                          </div>
                          <span className="text-[10px] text-slate-400 font-mono">ID: {rec.employeeId.toUpperCase()}</span>
                        </div>
                      </div>
                    </td>
                    <td className="py-3 px-3">
                      <p className="text-slate-800 font-semibold">{rec.role}</p>
                      <div className="flex items-center gap-1.5 flex-wrap mt-0.5">
                        <span className="text-[10px] text-slate-400 font-medium">Base: {rec.department}</span>
                      </div>
                      {(() => {
                        const empKey = rec.employeeId?.toUpperCase();
                        const empNameLower = rec.employeeName?.toLowerCase();
                        const dwell = (staffDepartmentDwell && (staffDepartmentDwell[rec.employeeId] || staffDepartmentDwell[empKey])) ||
                          (staffDepartmentDwell && Object.values(staffDepartmentDwell).find(
                            (d) => d.name?.toLowerCase() === empNameLower
                          ));

                        if (!dwell) return null;

                        const isLive = dwell.is_active !== false && dwell.dwell_seconds > 0;
                        const hasDwell = dwell.total_seconds && dwell.total_seconds > 0;

                        if (isLive) {
                          return (
                            <div className="mt-1 flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-900 border border-emerald-300 text-[10px] font-bold w-fit shadow-2xs">
                              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                              <span>Live in {dwell.department_name} ({dwell.dwell_formatted})</span>
                            </div>
                          );
                        }

                        if (hasDwell) {
                          return (
                            <div className="mt-1 flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-blue-50 text-blue-900 border border-blue-200 text-[10px] font-bold w-fit shadow-2xs">
                              <span className="w-1.5 h-1.5 rounded-full bg-blue-500" />
                              <span>{dwell.department_name}: {dwell.total_formatted}</span>
                            </div>
                          );
                        }

                        return null;
                      })()}
                    </td>
                    {rec.segments && rec.segments.length > 1 ? (
                      <td colSpan={2} className="py-3 px-3 font-mono text-xs font-medium text-slate-700">
                        <div className="space-y-1.5">
                          {rec.segments.map((s, i) => {
                            const isLast = i === rec.segments!.length - 1;
                            const inImg = s.checkInImageUrl || (i === 0 ? rec.checkInImageUrl : null);
                            // No check-out yet (On Duty) -> no check-out photo.
                            const outImg = s.checkOut ? s.checkOutImageUrl || (isLast ? rec.checkOutImageUrl : null) : null;
                            return (
                              <div key={i} className="grid grid-cols-2 gap-4 items-center">
                                <div className="flex items-center gap-2">
                                  <span className="text-emerald-600">↙ <span className="text-slate-700">{s.checkIn || 'MISSING'}</span></span>
                                  {inImg && (
                                    <button
                                      type="button"
                                      onClick={() => setPreviewImage({ url: inImg, title: `${rec.employeeName} — Check-in`, subtitle: s.checkIn || undefined })}
                                      title="View check-in detection image"
                                      className="shrink-0 rounded-lg overflow-hidden border border-emerald-200 hover:border-emerald-400 shadow-2xs transition hover:scale-105"
                                    >
                                      <img src={inImg} alt="Check-in" className="w-7 h-7 object-cover object-top" />
                                    </button>
                                  )}
                                </div>
                                <div className="flex items-center gap-2">
                                  <span className="text-rose-500">
                                    ↗ <span className="text-slate-700">{s.checkOut || (isLast && s.checkIn ? 'On Duty' : 'MISSING')}</span>
                                  </span>
                                  {outImg ? (
                                    <button
                                      type="button"
                                      onClick={() => setPreviewImage({ url: outImg, title: `${rec.employeeName} — Check-out`, subtitle: s.checkOut || undefined })}
                                      title="View check-out detection image"
                                      className="shrink-0 rounded-lg overflow-hidden border border-rose-200 hover:border-rose-400 shadow-2xs transition hover:scale-105"
                                    >
                                      <img src={outImg} alt="Check-out" className="w-7 h-7 object-cover object-top" />
                                    </button>
                                  ) : s.checkOut ? (
                                    <NoCheckoutPhoto size="w-7 h-7" />
                                  ) : null}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </td>
                    ) : (
                      <>
                        <td className="py-3 px-3 font-mono font-medium text-slate-700">
                          {isReview ? (
                            <div className="flex items-center gap-2">
                              <div className="leading-tight">
                                <span className="block text-violet-700">Seen {rec.firstSeenTime || '—'}</span>
                                <span className="block text-[10px] font-sans font-semibold text-violet-500">No entry captured</span>
                              </div>
                              {rec.firstSeenImageUrl && (
                                <button
                                  type="button"
                                  onClick={() => setPreviewImage({ url: rec.firstSeenImageUrl!, title: `${rec.employeeName} — First sighting (no entry)`, subtitle: rec.firstSeenTime || undefined })}
                                  title="View first sighting image"
                                  className="shrink-0 rounded-lg overflow-hidden border border-violet-300 hover:border-violet-500 shadow-2xs transition hover:scale-105"
                                >
                                  <img src={rec.firstSeenImageUrl} alt="First sighting" className="w-8 h-8 object-cover object-top" />
                                </button>
                              )}
                            </div>
                          ) : (
                          <div className="flex items-center gap-2">
                            <div className="leading-tight">
                              <span className="block">{rec.checkInTime || '—'}</span>
                              {rec.seenBeforeCheckIn && rec.firstSeenTime && (
                                <span className="block text-[10px] font-sans font-semibold text-violet-500" title="Seen inside on camera before the entry-line check-in">
                                  seen {rec.firstSeenTime}
                                </span>
                              )}
                            </div>
                            {(rec.checkInImageUrl || rec.segments?.[0]?.checkInImageUrl) && (
                              <button
                                type="button"
                                onClick={() => {
                                  const url = (rec.checkInImageUrl || rec.segments?.[0]?.checkInImageUrl)!;
                                  setPreviewImage({ url, title: `${rec.employeeName} — Check-in`, subtitle: rec.checkInTime || undefined });
                                }}
                                title="View check-in detection image"
                                className="shrink-0 rounded-lg overflow-hidden border border-emerald-200 hover:border-emerald-400 shadow-2xs transition hover:scale-105"
                              >
                                <img
                                  src={(rec.checkInImageUrl || rec.segments?.[0]?.checkInImageUrl)!}
                                  alt="Check-in"
                                  className="w-8 h-8 object-cover object-top"
                                />
                              </button>
                            )}
                          </div>
                          )}
                        </td>
                        <td className="py-3 px-3 font-mono font-medium text-slate-700">
                          <div className="flex items-center gap-2">
                            <span>{rec.checkOutTime || (rec.status === 'Absent' || rec.status === 'On Leave' || !rec.checkInTime ? '—' : 'On Duty')}</span>
                            {(() => {
                              // Only a checked-out day has a check-out photo, and it is the LAST visit's
                              // (an "On Duty" row or a manual checkout must not show an older camera photo).
                              if (!rec.checkOutTime) return null;
                              const lastSeg = rec.segments?.[rec.segments.length - 1];
                              const outUrl = rec.checkOutImageUrl || (lastSeg?.checkOut ? lastSeg.checkOutImageUrl : null);
                              if (!outUrl) return <NoCheckoutPhoto size="w-8 h-8" />;
                              return (
                                <button
                                  type="button"
                                  onClick={() => setPreviewImage({ url: outUrl, title: `${rec.employeeName} — Check-out`, subtitle: rec.checkOutTime || undefined })}
                                  title="View check-out detection image"
                                  className="shrink-0 rounded-lg overflow-hidden border border-rose-200 hover:border-rose-400 shadow-2xs transition hover:scale-105"
                                >
                                  <img src={outUrl} alt="Check-out" className="w-8 h-8 object-cover object-top" />
                                </button>
                              );
                            })()}
                          </div>
                        </td>
                      </>
                    )}
                    <td className="py-3 px-3 font-mono text-slate-700">
                      <div className="font-bold text-slate-900">
                        {(() => {
                          if (rec.workHours && rec.workHours > 0) {
                            const totalMinutes = Math.round(rec.workHours * 60);
                            const h = Math.floor(totalMinutes / 60);
                            const m = totalMinutes % 60;
                            return `${h}h ${String(m).padStart(2, '0')}m`;
                          }
                          // Live counter only for today: a past day with no check-out is a missed punch, not still on duty
                          const todayIst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
                          if ((isPresent || isLate) && rec.checkInTime && !rec.checkOutTime && rec.date === todayIst) {
                            const match = rec.checkInTime.trim().match(/^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);
                            const [y, mo, d] = rec.date.split('-').map((n) => parseInt(n, 10));
                            if (match && y && mo && d) {
                              let hrs = parseInt(match[1], 10);
                              const mins = parseInt(match[2], 10);
                              const mer = match[3]?.toUpperCase();
                              if (mer === 'PM' && hrs < 12) hrs += 12;
                              if (mer === 'AM' && hrs === 12) hrs = 0;
                              const start = new Date(y, mo - 1, d, hrs, mins, 0);
                              const diffMins = Math.max(0, Math.floor((Date.now() - start.getTime()) / 60000));
                              const h = Math.floor(diffMins / 60);
                              const m = diffMins % 60;
                              return (
                                <span className="inline-flex items-center gap-1.5">
                                  <span>{h}h {String(m).padStart(2, '0')}m</span>
                                  <span className="text-[9px] font-sans font-bold uppercase px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200">
                                    Live
                                  </span>
                                </span>
                              );
                            }
                          }
                          return '0h 00m';
                        })()}
                      </div>
                      {(() => {
                        const empKey = rec.employeeId?.toUpperCase();
                        const empNameLower = rec.employeeName?.toLowerCase();
                        const dwell = (staffDepartmentDwell && (staffDepartmentDwell[rec.employeeId] || staffDepartmentDwell[empKey])) ||
                          (staffDepartmentDwell && Object.values(staffDepartmentDwell).find(
                            (d) => d.name?.toLowerCase() === empNameLower
                          ));
                        if (!dwell) return null;
                        const isLive = dwell.is_active !== false && dwell.dwell_seconds > 0;
                        const timeStr = isLive ? dwell.dwell_formatted : (dwell.total_seconds && dwell.total_seconds > 0 ? dwell.total_formatted : null);
                        if (!timeStr) return null;
                        return (
                          <span className={`text-[10px] font-semibold block mt-0.5 whitespace-nowrap ${isLive ? 'text-emerald-600 font-bold' : 'text-blue-600'}`}>
                            {timeStr} in {dwell.department_name}
                          </span>
                        );
                      })()}
                    </td>
                    <td className="py-3 px-3 text-[11px] text-slate-500">{rec.method}</td>
                    <td className="py-3 px-3">
                      {(() => {
                        const lateText = isLate ? formatLateDuration(rec.lateMinutes) : null;
                        return (
                          <span
                            title={lateText ? `Late by ${lateText}` : undefined}
                            className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold inline-flex items-center gap-1.5 border shadow-2xs whitespace-nowrap ${
                              isPresent
                                ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                : isLate
                                ? 'bg-amber-50 text-amber-800 border-amber-200'
                                : isOnLeave
                                ? 'bg-blue-50 text-blue-800 border-blue-200'
                                : isReview
                                ? 'bg-violet-50 text-violet-800 border-violet-200'
                                : 'bg-rose-50 text-rose-800 border-rose-200'
                            }`}
                          >
                            <span
                              className={`w-1.5 h-1.5 rounded-full ${
                                isPresent
                                  ? 'bg-emerald-500'
                                  : isLate
                                  ? 'bg-amber-500'
                                  : isOnLeave
                                  ? 'bg-blue-500'
                                  : isReview
                                  ? 'bg-violet-500'
                                  : 'bg-rose-500'
                              }`}
                            />
                            {lateText ? `Late (${lateText})` : rec.status}
                          </span>
                        );
                      })()}
                    </td>
                    <td className="py-3 px-4 text-right">
                      <div className="flex items-center justify-end gap-1.5">
                        {isReview ? (
                          isOwner ? (
                            <>
                              <button
                                type="button"
                                disabled={reviewingId === rec.id}
                                onClick={() => handleOpenConfirmEntry(rec)}
                                title="Confirm entry and set the check-in time"
                                className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white rounded-xl text-xs font-bold border border-emerald-700 shadow-2xs transition active:scale-95"
                              >
                                Confirm
                              </button>
                              <button
                                type="button"
                                disabled={reviewingId === rec.id}
                                onClick={() => handleRejectEntry(rec)}
                                title="Not this employee / not present: mark Absent"
                                className="px-3 py-1.5 bg-white hover:bg-rose-50 disabled:opacity-60 text-rose-700 rounded-xl text-xs font-bold border border-rose-200 shadow-2xs transition active:scale-95"
                              >
                                Reject
                              </button>
                            </>
                          ) : (
                            <span className="text-[10px] font-semibold text-violet-600 whitespace-nowrap">Awaiting owner review</span>
                          )
                        ) : !rec.checkInTime ? (
                          <button
                            onClick={() => quickCheckInEmployee(rec.employeeId)}
                            className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold border border-emerald-700 shadow-2xs transition active:scale-95"
                          >
                            Check In
                          </button>
                        ) : !rec.checkOutTime ? (
                          <button
                            onClick={() => quickCheckOutEmployee(rec.employeeId)}
                            className="px-3 py-1.5 bg-white hover:bg-blue-50 text-slate-700 rounded-xl text-xs font-bold border border-slate-300 shadow-2xs transition active:scale-95"
                          >
                            Check Out
                          </button>
                        ) : null}

                        <button
                          onClick={() => handleOpenAddPhotos(rec.employeeId)}
                          title={`Add more photos for ${rec.employeeName}`}
                          className="px-2 py-1.5 bg-slate-100 hover:bg-blue-50 text-slate-700 hover:text-blue-700 rounded-xl text-xs font-semibold border border-slate-200 hover:border-blue-300 transition active:scale-95 flex items-center gap-1"
                        >
                          <Camera className="w-3.5 h-3.5 text-indigo-600" />
                          <span className="hidden xl:inline">Add Photos</span>
                        </button>

                        {isOwner && (
                          <button
                            onClick={() => handleOpenEdit(rec)}
                            title="Edit attendance record"
                            className="p-1.5 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-xl transition border border-transparent hover:border-blue-300"
                          >
                            <Edit className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              }))}
            </tbody>
          </table>
        </div>
      </div>
        </div>
      ) : (
        /* Employee Directory Tab */
        <div className="space-y-4">
          {/* Directory Search & Filter */}
          <div className="bg-white rounded-2xl p-4 sm:p-5 border border-slate-200/90 shadow-2xs transition-colors duration-200 hover:border-blue-300 flex flex-col sm:flex-row gap-3 items-stretch sm:items-center justify-between">
            <div className="flex-1 relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={dirSearch}
                onChange={(e) => setDirSearch(e.target.value)}
                placeholder="Search employee by name, ID, role, or department..."
                className="w-full pl-10 pr-8 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100 outline-none transition"
              />
              {dirSearch && (
                <button
                  type="button"
                  onClick={() => setDirSearch('')}
                  aria-label="Clear search"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-blue-700"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={dirDepartment}
                onChange={(e) => setDirDepartment(e.target.value)}
                aria-label="Filter directory by department"
                className="px-3 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:border-blue-600 outline-none font-semibold text-slate-700 shadow-2xs cursor-pointer"
              >
                {departmentOptions.map((d) => (
                  <option key={d} value={d}>
                    {d === 'all' ? 'All Departments' : d}
                  </option>
                ))}
              </select>

              {(dirSearch || dirDepartment !== 'all') && (
                <button
                  type="button"
                  onClick={() => { setDirSearch(''); setDirDepartment('all'); }}
                  className="px-3 py-2.5 text-xs font-semibold text-slate-600 hover:text-blue-700 bg-slate-100 hover:bg-blue-100 rounded-xl transition flex items-center gap-1"
                >
                  <X className="w-3.5 h-3.5" />
                  <span>Reset</span>
                </button>
              )}
            </div>
          </div>

          {/* Employee Directory List */}
          <div className="bg-white rounded-2xl border border-slate-200/90 shadow-2xs overflow-hidden transition-colors duration-200 hover:border-blue-300">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[780px] text-left text-xs">
                <thead className="bg-slate-50/90 border-b border-slate-200 text-slate-600 uppercase text-[10px] tracking-wider font-bold">
                  <tr>
                    <th className="py-3 px-4">Employee</th>
                    <th className="py-3 px-3">Role / Designation</th>
                    <th className="py-3 px-3">Department</th>
                    <th className="py-3 px-3">Biometric Face Photos</th>
                    <th className="py-3 px-3">Today&apos;s Status</th>
                    <th className="py-3 px-4 text-right">Settings</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 bg-white">
                  {filteredEmployees.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-12 text-center text-slate-400">
                        <Users className="w-8 h-8 text-slate-300 mx-auto mb-2" />
                        <p className="text-sm font-semibold text-slate-600">No employees match your search</p>
                        <p className="text-xs text-slate-400 mt-0.5">Adjust your filters or add a new employee.</p>
                      </td>
                    </tr>
                  ) : (
                    filteredEmployees.map((emp) => {
                      const todayRec = todayStatusByEmpId.get(emp.id);
                      const photoCount = emp.facePhotosCount ?? 0;

                      return (
                        <tr key={emp.id} className="hover:bg-blue-50/70 transition-colors duration-200">
                          <td className="py-3 px-4">
                            <div className="flex items-center gap-3">
                              {emp.avatarUrl && !emp.avatarUrl.includes('unsplash.com') ? (
                                <img
                                  src={emp.avatarUrl}
                                  alt={emp.name}
                                  loading="lazy"
                                  className="w-10 h-10 rounded-full object-cover border border-slate-200 shrink-0"
                                />
                              ) : (
                                <div className="w-10 h-10 rounded-full bg-slate-100 border border-slate-200 flex items-center justify-center text-slate-600 font-bold text-xs shrink-0">
                                  {emp.name ? emp.name.charAt(0).toUpperCase() : <User className="w-4 h-4 text-slate-400" />}
                                </div>
                              )}
                              <div>
                                <p className="font-bold text-slate-900 font-['Outfit'] text-xs sm:text-sm">{emp.name}</p>
                                <span className="text-[10px] text-slate-400 font-mono">ID: {emp.id.toUpperCase()}</span>
                              </div>
                            </div>
                          </td>
                          <td className="py-3 px-3 font-semibold text-slate-800">{emp.role || 'Staff'}</td>
                          <td className="py-3 px-3">
                            <span className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-slate-100 text-slate-700 border border-slate-200/80">
                              {emp.department || 'Sales'}
                            </span>
                          </td>
                          <td className="py-3 px-3">
                            <div className="flex items-center gap-2">
                              {photoCount > 0 ? (
                                <span className="px-2 py-0.5 rounded-md text-[11px] font-bold bg-indigo-50 text-indigo-700 border border-indigo-200 inline-flex items-center gap-1 tabular-nums">
                                  <Camera className="w-3 h-3" />
                                  {photoCount} {photoCount === 1 ? 'photo' : 'photos'}
                                </span>
                              ) : (
                                <span className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-amber-50 text-amber-700 border border-amber-200">
                                  No photos
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={() => handleOpenAddPhotos(emp.id)}
                                className="text-[11px] font-semibold text-indigo-600 hover:text-blue-800 hover:underline"
                              >
                                + Add
                              </button>
                            </div>
                          </td>
                          <td className="py-3 px-3">
                            {todayRec ? (
                              <span
                                className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold border ${
                                  todayRec.status === 'Present'
                                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                    : todayRec.status === 'Late'
                                    ? 'bg-amber-50 text-amber-700 border-amber-200'
                                    : todayRec.status === 'On Leave'
                                    ? 'bg-blue-50 text-blue-700 border-blue-200'
                                    : todayRec.status === 'Entry Not Captured'
                                    ? 'bg-violet-50 text-violet-700 border-violet-200'
                                    : 'bg-rose-50 text-rose-700 border-rose-200'
                                }`}
                              >
                                {todayRec.status}
                              </span>
                            ) : (
                              <span className="text-[11px] text-slate-400">—</span>
                            )}
                          </td>
                          <td className="py-3 px-4 text-right">
                            <button
                              type="button"
                              onClick={() => setEditingEmployee(emp)}
                              className="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-blue-50 text-slate-700 hover:text-blue-700 border border-slate-200 hover:border-blue-300 text-xs font-semibold inline-flex items-center gap-1.5 transition"
                              title={`Edit settings for ${emp.name}`}
                            >
                              <Settings className="w-3.5 h-3.5" />
                              <span>Settings</span>
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* Confirm Entry Modal: optional real entry time, defaults to the first sighting */}
      {confirmingRecord && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-fadeIn">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-100">
            <h3 className="font-bold text-slate-900 text-base font-['Outfit']">
              Confirm Entry: {confirmingRecord.employeeName}
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              The entrance camera didn't capture this employee's entry.
            </p>

            <div className="mt-4 flex items-center gap-3 p-3 rounded-xl bg-violet-50 border border-violet-200">
              {confirmingRecord.firstSeenImageUrl && (
                <img
                  src={confirmingRecord.firstSeenImageUrl}
                  alt="First sighting"
                  className="w-14 h-14 rounded-lg object-cover object-top border border-violet-300 shrink-0"
                />
              )}
              <div className="text-xs">
                <p className="font-bold text-violet-900">First seen inside</p>
                <p className="font-mono text-violet-700">{confirmingRecord.firstSeenTime || '—'}</p>
              </div>
            </div>

            <form onSubmit={handleSubmitConfirmEntry} className="mt-4 space-y-3">
              <div>
                <label htmlFor="confirm-entry-time" className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1">
                  Actual entry time <span className="normal-case font-semibold text-slate-400">(optional)</span>
                </label>
                <input
                  id="confirm-entry-time"
                  type="time"
                  value={confirmTime}
                  max={toHHMM(confirmingRecord.firstSeenAt)}
                  onChange={(e) => {
                    setConfirmTime(e.target.value);
                    setConfirmError(null);
                  }}
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:border-blue-600 outline-none"
                />
                <p className="text-[11px] text-slate-500 mt-1">
                  Leave blank to use the first sighting time ({confirmingRecord.firstSeenTime || '—'}) as the check-in.
                </p>
              </div>

              {confirmError && (
                <p className="text-xs font-semibold text-rose-600 flex items-center gap-1.5">
                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                  {confirmError}
                </p>
              )}

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setConfirmingRecord(null)}
                  className="flex-1 py-2 border border-slate-200 text-slate-600 font-semibold rounded-xl text-xs hover:bg-blue-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={reviewingId === confirmingRecord.id}
                  className="flex-1 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white font-semibold rounded-xl text-xs shadow-md shadow-emerald-600/20"
                >
                  {confirmTime ? `Check in at ${confirmTime}` : 'Check in at first sighting'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Edit Record Modal (For Authorized Users) */}
      {editingRecord && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-fadeIn">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-100">
            <h3 className="font-bold text-slate-900 text-base font-['Outfit']">
              Adjust Attendance: {editingRecord.employeeName}
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">Override status, check-in, or check-out timestamps</p>

            <form onSubmit={handleSaveEdit} className="mt-4 space-y-3">
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1">Status</label>
                <select
                  value={editStatus}
                  onChange={(e) => setEditStatus(e.target.value as AttendanceStatus)}
                  className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:border-blue-600 outline-none"
                >
                  <option value="Present">Present</option>
                  <option value="Late">Late</option>
                  <option value="Absent">Absent</option>
                  <option value="On Leave">On Leave</option>
                </select>
              </div>

              {editStatus !== 'Absent' && editStatus !== 'On Leave' && (
                <>
                  <div>
                    <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1">
                      Check-in Time
                    </label>
                    <input
                      type="time"
                      value={editCheckIn}
                      onChange={(e) => setEditCheckIn(e.target.value)}
                      required
                      className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:border-blue-600 outline-none"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1">
                      Check-out Time
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        type="time"
                        value={editCheckOut}
                        onChange={(e) => setEditCheckOut(e.target.value)}
                        className="flex-1 px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:border-blue-600 outline-none"
                      />
                      {editCheckOut && (
                        <button
                          type="button"
                          onClick={() => setEditCheckOut('')}
                          className="px-2.5 py-2 text-[11px] font-semibold text-slate-500 hover:text-blue-700 border border-slate-200 rounded-xl hover:bg-blue-50"
                          title="Clear check-out time (mark On Duty)"
                        >
                          Clear
                        </button>
                      )}
                    </div>
                  </div>
                </>
              )}

              {editError && (
                <p className="text-xs text-rose-600 font-semibold bg-rose-50 border border-rose-200 rounded-xl px-3 py-2">
                  {editError}
                </p>
              )}

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingRecord(null)}
                  disabled={isSavingEdit}
                  className="flex-1 py-2 border border-slate-200 text-slate-600 font-semibold rounded-xl text-xs hover:bg-blue-50 disabled:opacity-60"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSavingEdit}
                  className="flex-1 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white font-semibold rounded-xl text-xs shadow-md shadow-blue-600/20"
                >
                  {isSavingEdit ? 'Saving...' : 'Save Override'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Edit Employee Details Modal */}
      <EditEmployeeModal
        employee={editingEmployee}
        onClose={() => setEditingEmployee(null)}
        onSaved={(empName) => {
          setEmployeeUpdatedNotification(empName);
          setTimeout(() => setEmployeeUpdatedNotification(null), 4000);
        }}
        onOpenAddPhotos={(empId) => handleOpenAddPhotos(empId)}
      />

      {/* Add Employee Biometric Enrollment Modal */}
      <AddEmployeeModal
        isOpen={isAddEmployeeModalOpen}
        onClose={() => setIsAddEmployeeModalOpen(false)}
        onEmployeeAdded={handleEmployeeAdded}
      />

      {/* Add Employee Face Photos Modal */}
      <AddEmployeePhotosModal
        isOpen={isAddPhotosModalOpen}
        onClose={() => setIsAddPhotosModalOpen(false)}
        initialEmployeeId={selectedEmployeeForPhotos}
        onPhotosAdded={handlePhotosAdded}
      />

      {/* Detection Snapshot Preview Modal */}
      {previewImage && (
        <div
          className="fixed inset-0 bg-slate-900/75 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-fadeIn"
          onClick={() => setPreviewImage(null)}
        >
          <div
            className="bg-white rounded-2xl max-w-sm w-full overflow-hidden shadow-2xl border border-slate-200"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100">
              <div>
                <h4 className="font-bold text-slate-900 text-sm font-['Outfit']">{previewImage.title}</h4>
                {previewImage.subtitle && (
                  <p className="text-[11px] text-slate-500 font-mono">{previewImage.subtitle}</p>
                )}
              </div>
              <button
                type="button"
                onClick={() => setPreviewImage(null)}
                className="p-1.5 text-slate-400 hover:text-blue-700 hover:bg-blue-50 rounded-lg transition"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-4 bg-slate-950 flex items-center justify-center">
              <img
                src={previewImage.url}
                alt={previewImage.title}
                className="max-h-[65vh] w-auto rounded-xl object-contain"
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
