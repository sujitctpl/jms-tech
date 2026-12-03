import React, { useState } from 'react';
import { useShowroom } from '../../context/ShowroomContext';
import { useAuth } from '../../context/AuthContext';
import { AttendanceRecord, AttendanceStatus } from '../../types';
import {
  UserCheck,
  UserPlus,
  Search,
  Filter,
  FileSpreadsheet,
  Clock,
  CheckCircle,
  CheckCircle2,
  AlertCircle,
  Calendar,
  Shield,
  Edit,
  X,
  Camera,
  Sparkles,
  Building2,
  User,
  CameraOff,
} from 'lucide-react';
import { AddEmployeeModal } from '../modals/AddEmployeeModal';
import { AddEmployeePhotosModal } from '../modals/AddEmployeePhotosModal';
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
    attendance,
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

  const [searchQuery, setSearchQuery] = useState('');
  const [departmentFilter, setDepartmentFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [dateFilter, setDateFilter] = useState('');
  const [isAddEmployeeModalOpen, setIsAddEmployeeModalOpen] = useState(false);
  const [addedEmployeeNotification, setAddedEmployeeNotification] = useState<string | null>(null);
  const [isAddPhotosModalOpen, setIsAddPhotosModalOpen] = useState(false);
  const [selectedEmployeeForPhotos, setSelectedEmployeeForPhotos] = useState<string | null>(null);
  const [photosAddedNotification, setPhotosAddedNotification] = useState<{ name: string; count: number } | null>(null);

  // Edit attendance modal
  const [editingRecord, setEditingRecord] = useState<AttendanceRecord | null>(null);
  const [editStatus, setEditStatus] = useState<AttendanceStatus>('Present');
  const [editCheckIn, setEditCheckIn] = useState('');
  const [editCheckOut, setEditCheckOut] = useState('');
  const [previewImage, setPreviewImage] = useState<{ url: string; title: string; subtitle?: string } | null>(null);
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  // Confirm-entry dialog: optional real entry time (blank -> first sighting time)
  const [confirmingRecord, setConfirmingRecord] = useState<AttendanceRecord | null>(null);
  const [confirmTime, setConfirmTime] = useState('');
  const [confirmError, setConfirmError] = useState<string | null>(null);

  const isOwner = user?.role === 'owner';

  const departments = ['all', 'Sales', 'Service', 'Customer Relations', 'Finance & Insurance', 'Accessories & Spares'];

  const filteredAttendance = attendance.filter((a) => {
    const q = searchQuery.toLowerCase();
    const empName = (a.employeeName || '').toLowerCase();
    const role = (a.role || '').toLowerCase();
    const dept = (a.department || '').toLowerCase();
    const matchSearch = empName.includes(q) || role.includes(q) || dept.includes(q);

    if (!matchSearch) return false;
    if (departmentFilter !== 'all' && a.department !== departmentFilter) return false;
    if (statusFilter !== 'all' && a.status !== statusFilter) return false;
    if (dateFilter && (!a.date || !a.date.startsWith(dateFilter))) return false;
    return true;
  });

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

  const entryReviewCount = attendance.filter((a) => a.status === 'Entry Not Captured').length;

  const handleRejectEntry = async (rec: AttendanceRecord) => {
    if (!window.confirm(`Mark ${rec.employeeName} as Absent today? Camera sightings won't flag this day again.`)) {
      return;
    }
    setReviewingId(rec.id);
    try {
      const result = await reviewEntry(rec.id, 'REJECT');
      if (!result.ok) window.alert(result.error || 'Could not save the review. Please try again.');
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
      } else {
        setConfirmError(result.error || 'Could not save the review. Please try again.');
      }
    } finally {
      setReviewingId(null);
    }
  };

  const handleOpenEdit = (rec: AttendanceRecord) => {
    const awaitingReview = rec.status === 'Entry Not Captured';
    setEditingRecord(rec);
    // Editing a flagged day means deciding it: default to Present at the first sighting time.
    setEditStatus(awaitingReview ? 'Present' : rec.status);
    setEditCheckIn(rec.checkInTime || (awaitingReview ? rec.firstSeenTime : null) || '09:30 AM');
    setEditCheckOut(rec.checkOutTime || '');
  };

  const handleSaveEdit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingRecord) return;
    const isCleared = editStatus === 'Absent' || editStatus === 'On Leave';
    markAttendance(
      editingRecord.id,
      editStatus,
      isCleared ? undefined : editCheckIn,
      isCleared ? undefined : (editCheckOut || undefined)
    );
    setEditingRecord(null);
  };

  return (
    <div className="space-y-6 pb-12 relative">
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

      {/* Header */}
      <div className="page-header flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-bold font-['Outfit'] text-slate-900">Employee Attendance & Floor Duty</h1>
            <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800">
              {metrics.employeesOnDuty} / {metrics.employeesTotal} On Duty Today
            </span>
          </div>
          <p className="text-xs text-slate-500 mt-1">
            Real-time dealership staff check-ins, departmental shifts, and manual attendance overrides.
          </p>
        </div>

        <div className="flex items-center gap-2.5 self-start sm:self-auto flex-wrap sm:flex-nowrap">
          <button
            onClick={() => setIsAddEmployeeModalOpen(true)}
            className="px-3.5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-semibold shadow-xs flex items-center gap-1.5 transition active:scale-95"
          >
            <UserPlus className="w-4 h-4" />
            <span>Add Employee</span>
          </button>

          <button
            onClick={exportAttendanceCSV}
            className="px-3.5 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-xl text-xs font-semibold shadow-xs flex items-center gap-1.5 transition"
          >
            <FileSpreadsheet className="w-4 h-4 text-emerald-600" />
            <span>Export Attendance CSV</span>
          </button>
        </div>
      </div>

      {/* 4 Stat KPI Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 sm:gap-4">
        <div className="p-4 sm:p-5 bg-white rounded-3xl border border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.06)] hover:shadow-md transition group">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-bold text-slate-500 uppercase tracking-wider">Total Staff</span>
            <div className="p-2 rounded-xl bg-slate-100 text-slate-700 group-hover:scale-110 transition-transform">
              <UserCheck className="w-4 h-4" />
            </div>
          </div>
          <p className="text-3xl font-extrabold text-slate-900 font-['Outfit'] mt-1">{metrics.employeesTotal}</p>
          <span className="text-[11px] text-slate-400 mt-0.5 block font-medium">dealership employees</span>
        </div>

        <div className="p-4 sm:p-5 bg-white rounded-3xl border border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.06)] hover:shadow-md transition group">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-bold text-emerald-700 uppercase tracking-wider">Present & Active</span>
            <div className="p-2 rounded-xl bg-emerald-50 text-emerald-600 group-hover:scale-110 transition-transform">
              <CheckCircle className="w-4 h-4" />
            </div>
          </div>
          <p className="text-3xl font-extrabold text-emerald-900 font-['Outfit'] mt-1">{metrics.employeesPresent}</p>
          <span className="text-[11px] text-emerald-700 mt-0.5 block font-semibold">
            {metrics.employeesTotal > 0 ? Math.round((metrics.employeesPresent / metrics.employeesTotal) * 100) : 0}% attendance rate
          </span>
        </div>

        <div className="p-4 sm:p-5 bg-white rounded-3xl border border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.06)] hover:shadow-md transition group">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-bold text-amber-700 uppercase tracking-wider">Late Arrivals</span>
            <div className="p-2 rounded-xl bg-amber-50 text-amber-600 group-hover:scale-110 transition-transform">
              <Clock className="w-4 h-4" />
            </div>
          </div>
          <p className="text-3xl font-extrabold text-amber-900 font-['Outfit'] mt-1">{metrics.employeesLate}</p>
          <span className="text-[11px] text-amber-700 mt-0.5 block font-semibold">Checked in &gt; {storeHours.openingTime}</span>
        </div>

        <div className="p-4 sm:p-5 bg-white rounded-3xl border border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.06)] hover:shadow-md transition group">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-bold text-rose-700 uppercase tracking-wider">Absent / On Leave</span>
            <div className="p-2 rounded-xl bg-rose-50 text-rose-600 group-hover:scale-110 transition-transform">
              <AlertCircle className="w-4 h-4" />
            </div>
          </div>
          <p className="text-3xl font-extrabold text-rose-900 font-['Outfit'] mt-1">
            {metrics.employeesAbsent + metrics.employeesOnLeave}
          </p>
          <span className="text-[11px] text-rose-700 mt-0.5 block font-semibold">
            {metrics.employeesAbsent} Absent{metrics.employeesOnLeave > 0 ? `, ${metrics.employeesOnLeave} On Leave` : ''}
          </span>
        </div>
      </div>

      {/* Integration Disclaimer Alert */}
      <div className="p-4 bg-gradient-to-r from-blue-50/90 via-indigo-50/40 to-slate-50 border border-blue-200/80 rounded-3xl flex items-start gap-3.5 shadow-2xs">
        <Shield className="w-5 h-5 text-blue-600 shrink-0 mt-0.5" />
        <div className="text-xs text-blue-950">
          <p className="font-extrabold font-['Outfit'] text-sm">Attendance Synchronization & Security</p>
          <p className="mt-0.5 text-blue-800 font-medium">
            Showroom attendance is logged through showroom biometric readers and verified manual overrides. CCTV automated attendance
            is available as an add-on integration in Settings with staff consent and opt-in badge scanning.
          </p>
        </div>
      </div>

      {/* Floor Department Presence & Live Dwell Tracker */}
      <div className="p-4 sm:p-5 bg-gradient-to-r from-slate-900 via-slate-800 to-indigo-950 rounded-3xl border border-slate-700/80 text-white shadow-md">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-3 pb-3 border-b border-slate-700/70">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-blue-500/20 text-blue-400 border border-blue-500/30">
              <Building2 className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold font-['Outfit'] flex items-center gap-2">
                Floor Department Presence & Staff Dwell Time
                <span className="text-[9px] font-mono px-2 py-0.5 rounded-full bg-blue-500/20 text-blue-300 border border-blue-500/30">
                  LIVE CCTV AI
                </span>
              </h3>
              <p className="text-[11px] text-slate-400 mt-0.5">
                Real-time tracking of employee presence, departmental shifts, and logged time spent per zone.
              </p>
            </div>
          </div>
          <div className="text-[11px] text-slate-300 bg-slate-800/90 px-3 py-1.5 rounded-xl border border-slate-700 flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
            <span>AI Tracker Live</span>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-4 gap-3">
          {(() => {
            const activeDepts = (configuredDepartments || []).filter((d) => d.is_active !== false);
            const deptsToDisplay = activeDepts.length > 0 ? activeDepts : [
              { id: 'ai_department', name: 'AI Department', color: '#3B82F6', is_active: true },
              { id: 'bde', name: 'BDE Department', color: '#10B981', is_active: true },
              { id: 'marketing', name: 'Marketing', color: '#14B8A6', is_active: true },
            ];

            return deptsToDisplay.map((dept) => {
              const assignedStaff = Object.values(staffDepartmentDwell || {}).find(
                (d) => d.department_id?.toLowerCase() === dept.id.toLowerCase() ||
                       d.department_name?.toLowerCase().includes(dept.name.toLowerCase())
              );
              const isLive = assignedStaff && assignedStaff.is_active !== false && assignedStaff.dwell_seconds > 0;
              const hasPastDwell = assignedStaff && assignedStaff.total_seconds && assignedStaff.total_seconds > 0;

              return (
                <div key={dept.id} className="p-3.5 rounded-2xl bg-slate-800/90 border border-slate-700/80 hover:border-slate-600 transition flex flex-col justify-between shadow-inner">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-white flex items-center gap-1.5">
                      <span className="w-2 h-2 rounded-full" style={{ backgroundColor: dept.color || '#3B82F6' }} />
                      {dept.name}
                    </span>
                    <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${isLive ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40 animate-pulse' : 'bg-slate-700 text-slate-300 border-slate-600'}`}>
                      {isLive ? '1 Active' : '0 Active'}
                    </span>
                  </div>
                  <div className="mt-2.5">
                    <div className="flex items-baseline justify-between">
                      <span className="text-xl font-extrabold font-['Outfit'] text-white">
                        {isLive ? assignedStaff.dwell_formatted : hasPastDwell ? assignedStaff.total_formatted : '00:00'}
                      </span>
                      <span className="text-[10px] text-slate-400 font-semibold">{isLive ? 'Active Timer' : hasPastDwell ? "Today's Dwell" : 'Floor Idle'}</span>
                    </div>
                    <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-slate-300">
                      {isLive ? (
                        <>
                          <UserCheck className="w-3.5 h-3.5 text-emerald-400" />
                          <span className="font-semibold text-white">{assignedStaff.name}</span>
                          <span className="text-emerald-300 text-[10px]">
                            (Live: {assignedStaff.dwell_formatted})
                          </span>
                        </>
                      ) : hasPastDwell ? (
                        <>
                          <UserCheck className="w-3.5 h-3.5 text-blue-400" />
                          <span className="font-semibold text-white">{assignedStaff.name}</span>
                          <span className="text-slate-400 text-[10px]">
                            ({assignedStaff.total_formatted} logged)
                          </span>
                        </>
                      ) : (
                        <span className="text-slate-400 text-[10px]">No active staff inside</span>
                      )}
                    </div>
                  </div>
                </div>
              );
            });
          })()}
        </div>
      </div>

      {/* Filter and Search Bar */}
      <div className="bg-white rounded-3xl p-5 border border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.06)] flex flex-col sm:flex-row gap-3">
        <div className="flex-1 relative">
          <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search employee by name, role, or department..."
            className="w-full pl-10 pr-3.5 py-2.5 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-100 outline-none transition"
          />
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
            />
            {dateFilter && (
              <button
                type="button"
                onClick={() => setDateFilter('')}
                className="p-0.5 text-slate-400 hover:text-slate-600 rounded-full hover:bg-slate-200 transition"
                title="Clear date filter"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          <select
            value={departmentFilter}
            onChange={(e) => setDepartmentFilter(e.target.value)}
            className="px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:border-blue-600 outline-none font-semibold text-slate-700 shadow-2xs cursor-pointer"
          >
            {departments.map((d) => (
              <option key={d} value={d}>
                {d === 'all' ? 'All Departments' : d}
              </option>
            ))}
          </select>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:border-blue-600 outline-none font-semibold text-slate-700 shadow-2xs cursor-pointer"
          >
            <option value="all">All Statuses</option>
            <option value="Present">Present Only</option>
            <option value="Late">Late Only</option>
            <option value="On Leave">On Leave Only</option>
            <option value="Absent">Absent Only</option>
            <option value="Entry Not Captured">Entry Not Captured</option>
          </select>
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
      <div className="bg-white rounded-3xl border border-slate-200/80 shadow-[0_4px_24px_-4px_rgba(15,23,42,0.06)] overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50/90 border-b border-slate-200 text-slate-600 uppercase text-[10px] tracking-wider font-bold">
              <tr>
                <th className="py-3 px-4">Employee Name</th>
                <th className="py-3 px-3">Role & Department</th>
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
                  <tr key={rec.id} className="hover:bg-slate-50/80 transition-colors">
                    <td className="py-3 px-4">
                      <div className="flex items-center gap-3">
                        <div className="relative shrink-0">
                          {rec.avatarUrl && !rec.avatarUrl.includes('unsplash.com') ? (
                            <img
                              src={rec.avatarUrl}
                              alt={rec.employeeName}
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
                              <span>🟢 Live in {dwell.department_name} ({dwell.dwell_formatted})</span>
                            </div>
                          );
                        }

                        if (hasDwell) {
                          return (
                            <div className="mt-1 flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-blue-50 text-blue-900 border border-blue-200 text-[10px] font-bold w-fit shadow-2xs">
                              <span className="w-1.5 h-1.5 rounded-full bg-blue-500" />
                              <span>📍 {dwell.department_name}: {dwell.total_formatted}</span>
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
                            const outImg = s.checkOutImageUrl || (isLast ? rec.checkOutImageUrl : null);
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
                            {(rec.checkOutImageUrl || rec.segments?.[0]?.checkOutImageUrl) && (
                              <button
                                type="button"
                                onClick={() => {
                                  const url = (rec.checkOutImageUrl || rec.segments?.[0]?.checkOutImageUrl)!;
                                  setPreviewImage({ url, title: `${rec.employeeName} — Check-out`, subtitle: rec.checkOutTime || undefined });
                                }}
                                title="View check-out detection image"
                                className="shrink-0 rounded-lg overflow-hidden border border-rose-200 hover:border-rose-400 shadow-2xs transition hover:scale-105"
                              >
                                <img
                                  src={(rec.checkOutImageUrl || rec.segments?.[0]?.checkOutImageUrl)!}
                                  alt="Check-out"
                                  className="w-8 h-8 object-cover object-top"
                                />
                              </button>
                            )}
                            {rec.checkOutTime && !(rec.checkOutImageUrl || rec.segments?.[0]?.checkOutImageUrl) && (
                              <NoCheckoutPhoto size="w-8 h-8" />
                            )}
                          </div>
                        </td>
                      </>
                    )}
                    <td className="py-3 px-3 font-mono text-slate-700">
                      <div className="font-bold text-slate-900">
                        {(() => {
                          if (!rec.workHours || rec.workHours <= 0) return '0h 00m';
                          const totalMinutes = Math.round(rec.workHours * 60);
                          const h = Math.floor(totalMinutes / 60);
                          const m = totalMinutes % 60;
                          return `${h}h ${String(m).padStart(2, '0')}m`;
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
                            ⏱️ {timeStr} in {dwell.department_name}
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
                            className="px-3 py-1.5 bg-white hover:bg-slate-100 text-slate-700 rounded-xl text-xs font-bold border border-slate-300 shadow-2xs transition active:scale-95"
                          >
                            Check Out
                          </button>
                        ) : null}

                        <button
                          onClick={() => handleOpenAddPhotos(rec.employeeId)}
                          title={`Add more photos for ${rec.employeeName}`}
                          className="px-2 py-1.5 bg-slate-100 hover:bg-indigo-50 text-slate-700 hover:text-indigo-700 rounded-xl text-xs font-semibold border border-slate-200 hover:border-indigo-200 transition active:scale-95 flex items-center gap-1"
                        >
                          <Camera className="w-3.5 h-3.5 text-indigo-600" />
                          <span className="hidden xl:inline">Add Photos</span>
                        </button>

                        {isOwner && (
                          <button
                            onClick={() => handleOpenEdit(rec)}
                            title="Edit attendance record"
                            className="p-1.5 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-xl transition border border-transparent hover:border-blue-200"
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
                  className="flex-1 py-2 border border-slate-200 text-slate-600 font-semibold rounded-xl text-xs hover:bg-slate-50"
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
                      type="text"
                      value={editCheckIn}
                      onChange={(e) => setEditCheckIn(e.target.value)}
                      placeholder="e.g. 09:22 AM"
                      className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:border-blue-600 outline-none"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1">
                      Check-out Time
                    </label>
                    <input
                      type="text"
                      value={editCheckOut}
                      onChange={(e) => setEditCheckOut(e.target.value)}
                      placeholder="e.g. 07:30 PM (or leave blank if on duty)"
                      className="w-full px-3 py-2 text-xs bg-slate-50 border border-slate-200 rounded-xl focus:border-blue-600 outline-none"
                    />
                  </div>
                </>
              )}

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingRecord(null)}
                  className="flex-1 py-2 border border-slate-200 text-slate-600 font-semibold rounded-xl text-xs hover:bg-slate-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="flex-1 py-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-xl text-xs shadow-md shadow-blue-600/20"
                >
                  Save Override
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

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
                className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg transition"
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
